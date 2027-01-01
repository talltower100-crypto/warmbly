// S33 — Enterprise identity (PRD P2-5): SAML 2.0 SSO, SCIM 2.0 provisioning,
// B2B/B2C lane flag + personal-domain guard.
//
// Deny-by-default throughout: SSO login only succeeds with an enabled config,
// a valid enveloped XML signature verified against the configured IdP
// certificate, matching issuer/audience/destination, a live time window, and
// (when the flow was SP-initiated) a matching, unconsumed InResponseTo.
// SCIM requires a bearer token (stored hashed, shown once). The IdP
// certificate is stored encrypted and never returned.
//
// XML signature verification implements exclusive canonicalization
// (exc-c14n, no InclusiveNamespaces) + SHA-256 digest + RSA/ECDSA verify via
// WebCrypto. It is proven against a generated fixture IdP in tests; a real
// IdP's metadata must still be pasted in Settings and a live login verified
// before enforced SSO is switched on (gate: SAML IdP metadata).
import { failCode, requireWrite, requireAbility, requireRole } from "./shared.js";

export const PERSONAL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.uk", "ymail.com",
  "hotmail.com", "hotmail.co.uk", "outlook.com", "live.com", "msn.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com",
  "gmx.com", "gmx.net", "mail.com", "yandex.com", "zoho.com", "fastmail.com",
  "tutanota.com", "hey.com", "qq.com", "163.com", "126.com", "naver.com",
  "rediffmail.com", "inbox.com", "hushmail.com", "duck.com",
]);

export function isPersonalDomain(domain) {
  return PERSONAL_DOMAINS.has(String(domain || "").trim().toLowerCase());
}

// Lane guard: in a B2B lane, personal-mail domains are refused; B2C allows
// them; "both" allows everything. Returns {ok, lane, personal, reason}.
export function laneCheck(email, lane = "b2b", blockPersonal = null) {
  const domain = String(email || "").split("@")[1]?.toLowerCase() || "";
  const personal = isPersonalDomain(domain);
  const block = blockPersonal != null ? !!blockPersonal : lane === "b2b";
  if (personal && block) {
    return { ok: false, lane, personal, domain,
      reason: "Personal email domains are not allowed in this workspace. Use your work email address." };
  }
  return { ok: true, lane, personal, domain, reason: null };
}

// ---------------- minimal XML parser (elements/attrs/text/CDATA) ----------
export function parseXml(xml) {
  const s = String(xml || "");
  let i = 0;
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const decode = (t) => t.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e === "amp") return "&"; if (e === "lt") return "<"; if (e === "gt") return ">";
    if (e === "quot") return '"'; if (e === "apos") return "'";
    return String.fromCodePoint(e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) { stack[stack.length - 1].text += decode(s.slice(i)); break; }
    if (lt > i) stack[stack.length - 1].text += decode(s.slice(i, lt));
    if (s.startsWith("<!--", lt)) { const e = s.indexOf("-->", lt); i = e === -1 ? s.length : e + 3; continue; }
    if (s.startsWith("<![CDATA[", lt)) {
      const e = s.indexOf("]]>", lt);
      stack[stack.length - 1].text += s.slice(lt + 9, e === -1 ? s.length : e);
      i = e === -1 ? s.length : e + 3; continue;
    }
    if (s.startsWith("<?", lt) || s.startsWith("<!", lt)) {
      const e = s.indexOf(">", lt); i = e === -1 ? s.length : e + 1; continue;
    }
    const gt = s.indexOf(">", lt);
    if (gt === -1) break;
    let tag = s.slice(lt + 1, gt);
    i = gt + 1;
    if (tag.startsWith("/")) { if (stack.length > 1) stack.pop(); continue; }
    const selfClose = tag.endsWith("/");
    if (selfClose) tag = tag.slice(0, -1);
    const sp = tag.search(/\s/);
    const name = (sp === -1 ? tag : tag.slice(0, sp)).trim();
    const attrSrc = sp === -1 ? "" : tag.slice(sp);
    const attrs = {};
    for (const m of attrSrc.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[m[1]] = decode(m[2] ?? m[3] ?? "");
    }
    const node = { name, attrs, children: [], text: "", parent: stack[stack.length - 1] };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root.children[0] || null;
}
const localName = (n) => String(n || "").split(":").pop();
const prefixOf = (n) => (String(n || "").includes(":") ? String(n).split(":")[0] : "");
export function findAll(node, local, out = []) {
  if (!node) return out;
  if (localName(node.name) === local) out.push(node);
  for (const c of node.children || []) findAll(c, local, out);
  return out;
}
export function findFirst(node, local) { return findAll(node, local)[0] || null; }
function textOf(node) {
  if (!node) return "";
  return (node.text || "") + (node.children || []).map(textOf).join("");
}

// Exclusive canonicalization (subset: no InclusiveNamespaces, no comments).
export function canonicalizeXml(node, inheritedNs = {}, renderedNs = {}) {
  const ns = { ...inheritedNs };
  for (const [k, v] of Object.entries(node.attrs)) {
    if (k === "xmlns") ns[""] = v;
    else if (k.startsWith("xmlns:")) ns[k.slice(6)] = v;
  }
  // Namespaces visibly utilized by this element and its attributes.
  const utilized = new Set();
  const ep = prefixOf(node.name);
  if (ep) utilized.add(ep); else if (ns[""]) utilized.add("");
  for (const k of Object.keys(node.attrs)) {
    if (k === "xmlns" || k.startsWith("xmlns:")) continue;
    const p = prefixOf(k);
    if (p) utilized.add(p);
  }
  const rendered = { ...renderedNs };
  const nsDecls = [];
  for (const p of [...utilized].sort()) {
    const uri = ns[p];
    if (uri === undefined) continue;
    if (rendered[p] !== uri) { nsDecls.push([p, uri]); rendered[p] = uri; }
  }
  if (!ep && !ns[""] && rendered[""]) { nsDecls.push(["", ""]); rendered[""] = ""; }
  const escAttr = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/"/g, "&quot;").replace(/\t/g, "&#x9;").replace(/\n/g, "&#xA;").replace(/\r/g, "&#xD;");
  const escText = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/\r/g, "&#xD;");
  let out = "<" + node.name;
  for (const [p, uri] of nsDecls) out += ` xmlns${p ? ":" + p : ""}="${escAttr(uri)}"`;
  const attrs = Object.entries(node.attrs)
    .filter(([k]) => k !== "xmlns" && !k.startsWith("xmlns:"))
    .sort(([a], [b]) => {
      const na = prefixOf(a) ? (ns[prefixOf(a)] || "") : "";
      const nb = prefixOf(b) ? (ns[prefixOf(b)] || "") : "";
      return na === nb ? localName(a).localeCompare(localName(b)) : na.localeCompare(nb);
    });
  for (const [k, v] of attrs) out += ` ${k}="${escAttr(v)}"`;
  out += ">";
  out += escText(node.text || "");
  for (const c of node.children) out += canonicalizeXml(c, ns, rendered);
  out += `</${node.name}>`;
  return out;
}
function inheritedNamespaces(node) {
  const chain = [];
  for (let n = node.parent; n && n.name !== "#root"; n = n.parent) chain.unshift(n);
  const ns = {};
  for (const n of chain) {
    for (const [k, v] of Object.entries(n.attrs)) {
      if (k === "xmlns") ns[""] = v;
      else if (k.startsWith("xmlns:")) ns[k.slice(6)] = v;
    }
  }
  return ns;
}

// ---------------- IdP metadata + AuthnRequest ------------------------------
export function parseSamlMetadata(xml) {
  const root = parseXml(xml);
  if (!root) return null;
  const entity = localName(root.name) === "EntityDescriptor" ? root : findFirst(root, "EntityDescriptor");
  if (!entity) return null;
  const services = findAll(entity, "SingleSignOnService");
  const pick = services.find((s) => /HTTP-Redirect/.test(s.attrs.Binding || ""))
    || services.find((s) => /HTTP-POST/.test(s.attrs.Binding || "")) || services[0];
  const certNode = findFirst(entity, "X509Certificate");
  const nameId = findFirst(entity, "NameIDFormat");
  return {
    entity_id: entity.attrs.entityID || "",
    sso_url: pick?.attrs?.Location || "",
    binding: pick?.attrs?.Binding || "",
    certificate: certNode ? textOf(certNode).replace(/\s+/g, "") : "",
    name_id_format: nameId ? textOf(nameId).trim() : "",
  };
}

const xmlEsc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export function buildAuthnRequest({ id, issueInstant, destination, acsUrl, issuer, nameIdFormat }) {
  return `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${xmlEsc(id)}" Version="2.0" IssueInstant="${xmlEsc(issueInstant)}" Destination="${xmlEsc(destination)}" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" AssertionConsumerServiceURL="${xmlEsc(acsUrl)}"><saml:Issuer>${xmlEsc(issuer)}</saml:Issuer>${nameIdFormat ? `<samlp:NameIDPolicy Format="${xmlEsc(nameIdFormat)}" AllowCreate="true"/>` : ""}</samlp:AuthnRequest>`;
}
export async function deflateB64(text) {
  const stream = new Blob([new TextEncoder().encode(text)]).stream()
    .pipeThrough(new CompressionStream("deflate-raw"));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = ""; for (const b of buf) bin += String.fromCharCode(b);
  return btoa(bin);
}
export function spMetadata({ entityId, acsUrl, name }) {
  return `<?xml version="1.0" encoding="UTF-8"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${xmlEsc(entityId)}"><md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat><md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${xmlEsc(acsUrl)}" index="0" isDefault="true"/><md:Organization><md:OrganizationName xml:lang="en">${xmlEsc(name || "Warmbly")}</md:OrganizationName></md:Organization></md:SPSSODescriptor></md:EntityDescriptor>`;
}

// ---------------- assertion parsing + signature verification ---------------
export function parseSamlResponse(xml) {
  const root = parseXml(xml);
  if (!root) return null;
  const assertion = findFirst(root, "Assertion");
  const status = findFirst(root, "StatusCode");
  const conditions = assertion ? findFirst(assertion, "Conditions") : null;
  const audience = assertion ? findFirst(assertion, "Audience") : null;
  const subjectConfirmation = assertion ? findFirst(assertion, "SubjectConfirmationData") : null;
  const attributes = {};
  for (const attr of assertion ? findAll(assertion, "Attribute") : []) {
    const vals = findAll(attr, "AttributeValue").map((v) => textOf(v).trim());
    if (attr.attrs.Name) attributes[attr.attrs.Name] = vals.length === 1 ? vals[0] : vals;
  }
  const nameId = assertion ? findFirst(assertion, "NameID") : null;
  return {
    root, assertion,
    status: status?.attrs?.Value || "",
    issuer: textOf(findFirst(assertion || root, "Issuer")).trim(),
    response_issuer: textOf(findFirst(root, "Issuer")).trim(),
    name_id: nameId ? textOf(nameId).trim() : "",
    name_id_format: nameId?.attrs?.Format || "",
    audience: audience ? textOf(audience).trim() : "",
    not_before: conditions?.attrs?.NotBefore || "",
    not_on_or_after: conditions?.attrs?.NotOnOrAfter || subjectConfirmation?.attrs?.NotOnOrAfter || "",
    in_response_to: root.attrs.InResponseTo || subjectConfirmation?.attrs?.InResponseTo || "",
    destination: root.attrs.Destination || subjectConfirmation?.attrs?.Recipient || "",
    assertion_id: assertion?.attrs?.ID || "",
    attributes,
  };
}

// DER walk: extract SubjectPublicKeyInfo from an X.509 certificate.
export function spkiFromCertificate(der) {
  const readLen = (buf, i) => {
    let len = buf[i++];
    if (len & 0x80) { const n = len & 0x7f; len = 0; for (let k = 0; k < n; k++) len = (len << 8) | buf[i++]; }
    return [len, i];
  };
  const readTlv = (buf, i) => {
    const start = i; const tag = buf[i++];
    const [len, afterLen] = readLen(buf, i);
    return { tag, start, headerEnd: afterLen, end: afterLen + len };
  };
  const cert = readTlv(der, 0);
  const tbs = readTlv(der, cert.headerEnd);
  let i = tbs.headerEnd;
  let field = readTlv(der, i);
  if (field.tag === 0xa0) { i = field.end; field = readTlv(der, i); } // version [0]
  // serial, signature alg, issuer, validity, subject, then SPKI
  for (let k = 0; k < 5; k++) { i = field.end; field = readTlv(der, i); }
  return der.slice(field.start, field.end);
}
function pemToDer(pem) {
  const body = String(pem || "").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  if (!body) return null;
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64ToBytes = (b64) => {
  const bin = atob(String(b64 || "").replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const bytesToB64 = (buf) => {
  let bin = ""; for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin);
};

// Verify the enveloped signature on the Assertion (or Response if that is
// what is signed). certPem may be a PEM certificate, a bare base64 cert from
// IdP metadata, or a PEM public key. Returns {ok, reason}.
export async function verifySamlSignature(xml, certPem) {
  const parsed = parseSamlResponse(xml);
  if (!parsed) return { ok: false, reason: "unparseable_response" };
  const signedNode = [parsed.assertion, parsed.root].find((n) =>
    n && n.children.some((c) => localName(c.name) === "Signature"));
  if (!signedNode) return { ok: false, reason: "unsigned_assertion" };
  const signature = signedNode.children.find((c) => localName(c.name) === "Signature");
  const signedInfo = findFirst(signature, "SignedInfo");
  const signatureValue = textOf(findFirst(signature, "SignatureValue")).replace(/\s+/g, "");
  const digestValue = textOf(findFirst(signature, "DigestValue")).replace(/\s+/g, "");
  const reference = findFirst(signature, "Reference");
  const sigMethod = findFirst(signature, "SignatureMethod")?.attrs?.Algorithm || "";
  const digestMethod = findFirst(signature, "DigestMethod")?.attrs?.Algorithm || "";
  if (!signedInfo || !signatureValue || !digestValue) return { ok: false, reason: "incomplete_signature" };
  if (reference?.attrs?.URI && reference.attrs.URI !== "#" + (signedNode.attrs.ID || "")) {
    return { ok: false, reason: "reference_mismatch" };
  }
  if (!/sha256/i.test(digestMethod)) return { ok: false, reason: "unsupported_digest" };
  // Digest over the signed node with the Signature element removed.
  const stripped = { ...signedNode, children: signedNode.children.filter((c) => c !== signature) };
  const canonical = canonicalizeXml(stripped, inheritedNamespaces(signedNode));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  if (bytesToB64(digest) !== digestValue) return { ok: false, reason: "digest_mismatch" };
  // Import the IdP key.
  const der = pemToDer(certPem);
  if (!der) return { ok: false, reason: "missing_certificate" };
  const isPublicKeyPem = /BEGIN PUBLIC KEY/.test(String(certPem));
  let spki;
  try { spki = isPublicKeyPem ? der : spkiFromCertificate(der); }
  catch { return { ok: false, reason: "bad_certificate" }; }
  const ecdsa = /ecdsa/i.test(sigMethod);
  let key;
  try {
    key = await crypto.subtle.importKey("spki", spki,
      ecdsa ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false, ["verify"]);
  } catch { return { ok: false, reason: "bad_certificate" }; }
  const signedInfoCanonical = canonicalizeXml(signedInfo, inheritedNamespaces(signedInfo));
  let sigBytes = b64ToBytes(signatureValue);
  if (ecdsa && sigBytes[0] === 0x30) sigBytes = derEcdsaToRaw(sigBytes); // DER -> raw r||s
  const valid = await crypto.subtle.verify(
    ecdsa ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" },
    key, sigBytes, new TextEncoder().encode(signedInfoCanonical));
  return valid ? { ok: true, reason: null } : { ok: false, reason: "signature_invalid" };
}
function derEcdsaToRaw(der) {
  let i = 2;
  if (der[1] & 0x80) i = 2 + (der[1] & 0x7f);
  const readInt = () => {
    i++; // tag
    let len = der[i++];
    if (len & 0x80) { const n = len & 0x7f; len = 0; for (let k = 0; k < n; k++) len = (len << 8) | der[i++]; }
    let bytes = der.slice(i, i + len); i += len;
    while (bytes.length > 32 && bytes[0] === 0) bytes = bytes.slice(1);
    const out = new Uint8Array(32); out.set(bytes, 32 - bytes.length);
    return out;
  };
  const r = readInt(), s = readInt();
  const raw = new Uint8Array(64); raw.set(r); raw.set(s, 32);
  return raw;
}

// Full assertion validation against a stored config. Deny-by-default.
export async function validateSamlAssertion(xml, config, certPem, opts = {}) {
  const parsed = parseSamlResponse(xml);
  if (!parsed || !parsed.assertion) return { ok: false, reason: "no_assertion" };
  if (parsed.status && !/status:Success$/.test(parsed.status)) return { ok: false, reason: "idp_status_not_success" };
  if (config.entity_id && parsed.issuer !== config.entity_id) return { ok: false, reason: "issuer_mismatch" };
  if (config.sp_entity_id && parsed.audience && parsed.audience !== config.sp_entity_id) {
    return { ok: false, reason: "audience_mismatch" };
  }
  if (opts.acsUrl && parsed.destination && parsed.destination !== opts.acsUrl) {
    return { ok: false, reason: "destination_mismatch" };
  }
  const now = opts.now ? new Date(opts.now).getTime() : Date.now();
  const skew = 5 * 60 * 1000;
  if (parsed.not_before && now + skew < Date.parse(parsed.not_before)) return { ok: false, reason: "not_yet_valid" };
  if (parsed.not_on_or_after && now - skew > Date.parse(parsed.not_on_or_after)) return { ok: false, reason: "expired" };
  if (!parsed.name_id) return { ok: false, reason: "missing_name_id" };
  const sig = await verifySamlSignature(xml, certPem);
  if (!sig.ok) return { ok: false, reason: sig.reason };
  return { ok: true, parsed };
}

const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

export function createEnterpriseIdentity(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, encryptCredential,
    hashPassword, sha256Hex, isEmail, domainOf } = deps;
  const v2 = deps.v2 || {};

  const tables = [
    `CREATE TABLE IF NOT EXISTS sso_configs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL UNIQUE,
      name TEXT, entity_id TEXT, sso_url TEXT, sp_entity_id TEXT, idp_cert_encrypted TEXT,
      name_id_format TEXT, attribute_map TEXT, jit_enabled INTEGER NOT NULL DEFAULT 0,
      jit_role TEXT NOT NULL DEFAULT 'member', enforced INTEGER NOT NULL DEFAULT 0,
      allowed_domains TEXT, lane TEXT NOT NULL DEFAULT 'b2b',
      block_personal_domains INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 0,
      last_login_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sso_login_attempts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      config_id TEXT, request_id TEXT NOT NULL UNIQUE, relay_state TEXT, status TEXT NOT NULL DEFAULT 'pending',
      email TEXT, error TEXT, expires_at TEXT, created_at TEXT NOT NULL, completed_at TEXT)`,
    `CREATE INDEX IF NOT EXISTS idx_sso_attempts_org ON sso_login_attempts(org_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS scim_tokens (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT,
      token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT, last_used_at TEXT, expires_at TEXT,
      revoked_at TEXT, created_by TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS scim_groups (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      display_name TEXT NOT NULL, external_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS scim_group_members (org_id TEXT NOT NULL, group_id TEXT NOT NULL,
      user_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (group_id, user_id))`,
  ];
  const columns = {
    users: [["sso_subject", "TEXT"], ["scim_external_id", "TEXT"], ["provisioned_via", "TEXT"],
      ["deactivated_at", "TEXT"], ["lane", "TEXT"]],
    organizations: [["lane", "TEXT NOT NULL DEFAULT 'b2b'"]],
  };

  const parseJson = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
  const presentConfig = (r) => r && ({
    id: r.id, org_id: r.org_id, name: r.name, entity_id: r.entity_id, sso_url: r.sso_url,
    sp_entity_id: r.sp_entity_id, has_certificate: !!r.idp_cert_encrypted,
    name_id_format: r.name_id_format, attribute_map: parseJson(r.attribute_map, {}),
    jit_enabled: !!r.jit_enabled, jit_role: r.jit_role, enforced: !!r.enforced,
    allowed_domains: parseJson(r.allowed_domains, []), lane: r.lane,
    block_personal_domains: !!r.block_personal_domains, enabled: !!r.enabled,
    last_login_at: r.last_login_at, created_at: r.created_at, updated_at: r.updated_at,
  });
  const configForOrg = (env, orgId) => one(env, `SELECT * FROM sso_configs WHERE org_id=?`, orgId);
  async function configForEmail(env, email) {
    const domain = domainOf(String(email || "").toLowerCase());
    if (!domain) return null;
    const rows = await all(env, `SELECT * FROM sso_configs WHERE enabled=1`);
    return rows.find((r) => parseJson(r.allowed_domains, []).map((d) => String(d).toLowerCase()).includes(domain)) || null;
  }
  // Coordinator hook: call before password login. Enforced SSO blocks it.
  async function checkPasswordLoginAllowed(env, email) {
    const config = await configForEmail(env, email).catch(() => null);
    if (config && config.enforced) {
      return { allowed: false, reason: "sso_enforced", org_id: config.org_id,
        login_url: `/api/sso/login?email=${encodeURIComponent(email)}`,
        message: "Your workspace requires single sign-on. Continue with your identity provider." };
    }
    return { allowed: true, reason: null, org_id: config?.org_id || null };
  }

  async function upsertConfig(env, orgId, body, auth) {
    const existing = await configForOrg(env, orgId);
    const t = nowISO();
    const fields = {
      name: body.name ?? existing?.name ?? "Company SSO",
      entity_id: body.entity_id ?? existing?.entity_id ?? null,
      sso_url: body.sso_url ?? existing?.sso_url ?? null,
      sp_entity_id: body.sp_entity_id ?? existing?.sp_entity_id ?? null,
      name_id_format: body.name_id_format ?? existing?.name_id_format ?? null,
      attribute_map: JSON.stringify(body.attribute_map ?? parseJson(existing?.attribute_map, {})),
      jit_enabled: body.jit_enabled != null ? (body.jit_enabled ? 1 : 0) : (existing?.jit_enabled ?? 0),
      jit_role: ["admin", "member"].includes(body.jit_role) ? body.jit_role : (existing?.jit_role || "member"),
      enforced: body.enforced != null ? (body.enforced ? 1 : 0) : (existing?.enforced ?? 0),
      allowed_domains: JSON.stringify((body.allowed_domains ?? parseJson(existing?.allowed_domains, []))
        .map((d) => String(d).trim().toLowerCase().replace(/^@/, "")).filter(Boolean)),
      lane: ["b2b", "b2c", "both"].includes(body.lane) ? body.lane : (existing?.lane || "b2b"),
      block_personal_domains: body.block_personal_domains != null
        ? (body.block_personal_domains ? 1 : 0) : (existing?.block_personal_domains ?? 1),
      enabled: body.enabled != null ? (body.enabled ? 1 : 0) : (existing?.enabled ?? 0),
    };
    let certEncrypted = existing?.idp_cert_encrypted || null;
    if (body.certificate) certEncrypted = await encryptCredential(String(body.certificate).trim(), env);
    if (fields.enabled && (!fields.entity_id || !fields.sso_url || !certEncrypted)) {
      return { error: failCode("SSO cannot be enabled until the IdP entity ID, sign-on URL and certificate are saved.", 400, "sso_incomplete") };
    }
    if (fields.enforced && !fields.enabled) {
      return { error: failCode("Enable SSO before enforcing it.", 400, "sso_not_enabled") };
    }
    if (existing) {
      await run(env, `UPDATE sso_configs SET name=?, entity_id=?, sso_url=?, sp_entity_id=?,
        idp_cert_encrypted=?, name_id_format=?, attribute_map=?, jit_enabled=?, jit_role=?,
        enforced=?, allowed_domains=?, lane=?, block_personal_domains=?, enabled=?, updated_at=?
        WHERE id=? AND org_id=?`,
        fields.name, fields.entity_id, fields.sso_url, fields.sp_entity_id, certEncrypted,
        fields.name_id_format, fields.attribute_map, fields.jit_enabled, fields.jit_role,
        fields.enforced, fields.allowed_domains, fields.lane, fields.block_personal_domains,
        fields.enabled, t, existing.id, orgId);
    } else {
      await run(env, `INSERT INTO sso_configs (id, org_id, name, entity_id, sso_url, sp_entity_id,
        idp_cert_encrypted, name_id_format, attribute_map, jit_enabled, jit_role, enforced,
        allowed_domains, lane, block_personal_domains, enabled, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        uid(), orgId, fields.name, fields.entity_id, fields.sso_url, fields.sp_entity_id,
        certEncrypted, fields.name_id_format, fields.attribute_map, fields.jit_enabled,
        fields.jit_role, fields.enforced, fields.allowed_domains, fields.lane,
        fields.block_personal_domains, fields.enabled, t, t);
    }
    await run(env, `UPDATE organizations SET lane=? WHERE id=?`, fields.lane, orgId).catch(() => {});
    await logActivity(env, orgId, "sso_config_saved", "sso_config", orgId,
      `${fields.enabled ? "enabled" : "disabled"}${fields.enforced ? ", enforced" : ""}`, auth?.email || "system").catch(() => {});
    return { config: presentConfig(await configForOrg(env, orgId)) };
  }

  // ---- SCIM helpers ----
  const scimError = (status, detail, scimType) => new Response(JSON.stringify({
    schemas: [SCIM_ERROR_SCHEMA], status: String(status), detail, ...(scimType ? { scimType } : {}),
  }), { status, headers: { "content-type": "application/scim+json" } });
  const scimJson = (data, status = 200) => new Response(JSON.stringify(data),
    { status, headers: { "content-type": "application/scim+json" } });
  async function scimAuth(env, req) {
    const header = req.headers.get("authorization") || "";
    const token = header.replace(/^Bearer\s+/i, "").trim();
    if (!token) return null;
    const row = await one(env, `SELECT * FROM scim_tokens WHERE token_hash=?`, await sha256Hex(token));
    if (!row || row.revoked_at) return null;
    if (row.expires_at && row.expires_at < nowISO()) return null;
    await run(env, `UPDATE scim_tokens SET last_used_at=? WHERE id=?`, nowISO(), row.id).catch(() => {});
    return row;
  }
  const presentScimUser = (u) => ({
    schemas: [SCIM_USER_SCHEMA], id: u.id, externalId: u.scim_external_id || undefined,
    userName: u.email, displayName: u.name || u.email,
    name: { formatted: u.name || u.email },
    emails: [{ value: u.email, primary: true, type: "work" }],
    active: !u.deactivated_at,
    meta: { resourceType: "User", created: u.created_at, location: `/scim/v2/Users/${u.id}` },
  });
  async function presentScimGroup(env, g) {
    const members = await all(env,
      `SELECT u.id, u.email FROM scim_group_members m JOIN users u ON u.id=m.user_id
       WHERE m.group_id=? AND m.org_id=?`, g.id, g.org_id);
    return {
      schemas: [SCIM_GROUP_SCHEMA], id: g.id, externalId: g.external_id || undefined,
      displayName: g.display_name,
      members: members.map((m) => ({ value: m.id, display: m.email, $ref: `/scim/v2/Users/${m.id}` })),
      meta: { resourceType: "Group", created: g.created_at, lastModified: g.updated_at,
        location: `/scim/v2/Groups/${g.id}` },
    };
  }
  function parseScimFilter(filter) {
    const m = String(filter || "").match(/^(\w+)\s+eq\s+"([^"]*)"$/i);
    return m ? { field: m[1], value: m[2] } : null;
  }
  const listResponse = (resources, total, startIndex) => ({
    schemas: [SCIM_LIST_SCHEMA], totalResults: total, startIndex,
    itemsPerPage: resources.length, Resources: resources,
  });

  async function scimRoutes(req, env, url, seg) {
    if (seg[0] !== "scim" || seg[1] !== "v2") return null;
    const method = req.method;
    const token = await scimAuth(env, req);
    if (!token) return scimError(401, "A valid SCIM bearer token is required.");
    const orgId = token.org_id;
    const resource = seg[2];
    const id = seg[3] ? decodeURIComponent(seg[3]) : null;

    if (resource === "ServiceProviderConfig" && method === "GET") {
      return scimJson({
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
        patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
        filter: { supported: true, maxResults: 200 }, changePassword: { supported: false },
        sort: { supported: false }, etag: { supported: false },
        authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token",
          description: "SCIM token created in Enterprise SSO settings." }],
      });
    }
    if (resource === "ResourceTypes" && method === "GET") {
      return scimJson(listResponse([
        { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "User", name: "User",
          endpoint: "/Users", schema: SCIM_USER_SCHEMA },
        { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "Group", name: "Group",
          endpoint: "/Groups", schema: SCIM_GROUP_SCHEMA },
      ], 2, 1));
    }
    if (resource === "Schemas" && method === "GET") {
      return scimJson(listResponse([
        { id: SCIM_USER_SCHEMA, name: "User", attributes: [] },
        { id: SCIM_GROUP_SCHEMA, name: "Group", attributes: [] },
      ], 2, 1));
    }

    if (resource === "Users") {
      if (method === "GET" && !id) {
        const startIndex = Math.max(1, parseInt(url.searchParams.get("startIndex") || "1", 10) || 1);
        const count = Math.min(200, Math.max(1, parseInt(url.searchParams.get("count") || "100", 10) || 100));
        const filter = parseScimFilter(url.searchParams.get("filter"));
        let where = "org_id=?"; const binds = [orgId];
        if (filter?.field === "userName") { where += " AND email=?"; binds.push(filter.value.toLowerCase()); }
        if (filter?.field === "externalId") { where += " AND scim_external_id=?"; binds.push(filter.value); }
        const total = (await one(env, `SELECT COUNT(*) AS n FROM users WHERE ${where}`, ...binds))?.n || 0;
        const rows = await all(env,
          `SELECT * FROM users WHERE ${where} ORDER BY created_at ASC LIMIT ? OFFSET ?`,
          ...binds, count, startIndex - 1);
        return scimJson(listResponse(rows.map(presentScimUser), total, startIndex));
      }
      if (method === "POST" && !id) {
        const body = await bodyJSON(req);
        const email = String(body.userName || body.emails?.[0]?.value || "").trim().toLowerCase();
        if (!isEmail(email)) return scimError(400, "userName must be a valid email address.", "invalidValue");
        const dupe = await one(env, `SELECT id FROM users WHERE email=?`, email);
        if (dupe) return scimError(409, "A user with this userName already exists.", "uniqueness");
        const config = await configForOrg(env, orgId);
        const lane = laneCheck(email, config?.lane || "b2b", config ? !!config.block_personal_domains : true);
        if (!lane.ok) return scimError(400, lane.reason, "invalidValue");
        const userId = uid();
        const name = body.displayName || body.name?.formatted
          || [body.name?.givenName, body.name?.familyName].filter(Boolean).join(" ") || email;
        await run(env, `INSERT INTO users (id, org_id, email, name, password_hash, role, created_at,
          scim_external_id, provisioned_via, deactivated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
          userId, orgId, email, name, await hashPassword(uid() + uid()), "member", nowISO(),
          body.externalId || null, "scim", body.active === false ? nowISO() : null);
        await logActivity(env, orgId, "scim_user_created", "user", userId, email, "scim").catch(() => {});
        return scimJson(presentScimUser(await one(env, `SELECT * FROM users WHERE id=?`, userId)), 201);
      }
      const user = id ? await one(env, `SELECT * FROM users WHERE id=? AND org_id=?`, id, orgId) : null;
      if (!user) return scimError(404, "User not found.");
      if (method === "GET") return scimJson(presentScimUser(user));
      if (method === "DELETE") {
        if (user.role === "owner") return scimError(400, "The workspace owner cannot be deprovisioned.");
        await run(env, `UPDATE users SET deactivated_at=? WHERE id=? AND org_id=?`, nowISO(), id, orgId);
        await logActivity(env, orgId, "scim_user_deactivated", "user", id, user.email, "scim").catch(() => {});
        return new Response(null, { status: 204 });
      }
      if (method === "PUT" || method === "PATCH") {
        const body = await bodyJSON(req);
        let { name, deactivated_at: deactivatedAt, scim_external_id: externalId } = user;
        const apply = (path, value) => {
          const p = String(path || "").toLowerCase();
          if (p === "active") deactivatedAt = value === false || value === "false" ? nowISO() : null;
          if (p === "displayname" || p === "name.formatted") name = String(value || name);
          if (p === "externalid") externalId = value || null;
        };
        if (method === "PUT") {
          if (body.active !== undefined) apply("active", body.active);
          if (body.displayName) apply("displayName", body.displayName);
          if (body.externalId !== undefined) apply("externalId", body.externalId);
        } else {
          for (const op of body.Operations || body.operations || []) {
            const kind = String(op.op || "").toLowerCase();
            if (kind === "replace" || kind === "add") {
              if (op.path) apply(op.path, op.value);
              else if (op.value && typeof op.value === "object") {
                for (const [k, v] of Object.entries(op.value)) apply(k, v);
              }
            }
            if (kind === "remove" && String(op.path || "").toLowerCase() === "active") deactivatedAt = nowISO();
          }
        }
        await run(env, `UPDATE users SET name=?, deactivated_at=?, scim_external_id=? WHERE id=? AND org_id=?`,
          name, deactivatedAt, externalId, id, orgId);
        return scimJson(presentScimUser(await one(env, `SELECT * FROM users WHERE id=?`, id)));
      }
      return scimError(405, "Method not allowed.");
    }

    if (resource === "Groups") {
      if (method === "GET" && !id) {
        const filter = parseScimFilter(url.searchParams.get("filter"));
        let where = "org_id=?"; const binds = [orgId];
        if (filter?.field === "displayName") { where += " AND display_name=?"; binds.push(filter.value); }
        if (filter?.field === "externalId") { where += " AND external_id=?"; binds.push(filter.value); }
        const rows = await all(env, `SELECT * FROM scim_groups WHERE ${where} ORDER BY created_at ASC LIMIT 200`, ...binds);
        const resources = [];
        for (const g of rows) resources.push(await presentScimGroup(env, g));
        return scimJson(listResponse(resources, rows.length, 1));
      }
      if (method === "POST" && !id) {
        const body = await bodyJSON(req);
        if (!body.displayName) return scimError(400, "displayName is required.", "invalidValue");
        const groupId = uid(); const t = nowISO();
        await run(env, `INSERT INTO scim_groups (id, org_id, display_name, external_id, created_at, updated_at)
          VALUES (?,?,?,?,?,?)`, groupId, orgId, String(body.displayName), body.externalId || null, t, t);
        for (const m of body.members || []) {
          const member = await one(env, `SELECT id FROM users WHERE id=? AND org_id=?`, m.value, orgId);
          if (member) await run(env, `INSERT OR IGNORE INTO scim_group_members (org_id, group_id, user_id, created_at)
            VALUES (?,?,?,?)`, orgId, groupId, m.value, t);
        }
        return scimJson(await presentScimGroup(env, await one(env, `SELECT * FROM scim_groups WHERE id=?`, groupId)), 201);
      }
      const group = id ? await one(env, `SELECT * FROM scim_groups WHERE id=? AND org_id=?`, id, orgId) : null;
      if (!group) return scimError(404, "Group not found.");
      if (method === "GET") return scimJson(await presentScimGroup(env, group));
      if (method === "DELETE") {
        await run(env, `DELETE FROM scim_group_members WHERE group_id=? AND org_id=?`, id, orgId);
        await run(env, `DELETE FROM scim_groups WHERE id=? AND org_id=?`, id, orgId);
        return new Response(null, { status: 204 });
      }
      if (method === "PUT" || method === "PATCH") {
        const body = await bodyJSON(req);
        let displayName = group.display_name;
        const setMembers = async (members) => {
          await run(env, `DELETE FROM scim_group_members WHERE group_id=? AND org_id=?`, id, orgId);
          for (const m of members || []) {
            const member = await one(env, `SELECT id FROM users WHERE id=? AND org_id=?`, m.value, orgId);
            if (member) await run(env, `INSERT OR IGNORE INTO scim_group_members (org_id, group_id, user_id, created_at)
              VALUES (?,?,?,?)`, orgId, id, m.value, nowISO());
          }
        };
        if (method === "PUT") {
          if (body.displayName) displayName = String(body.displayName);
          if (body.members) await setMembers(body.members);
        } else {
          for (const op of body.Operations || body.operations || []) {
            const kind = String(op.op || "").toLowerCase();
            const path = String(op.path || "").toLowerCase();
            if ((kind === "replace" || kind === "add") && path === "displayname") displayName = String(op.value);
            if (kind === "replace" && path === "members") await setMembers(op.value);
            if (kind === "add" && path === "members") {
              for (const m of op.value || []) {
                const member = await one(env, `SELECT id FROM users WHERE id=? AND org_id=?`, m.value, orgId);
                if (member) await run(env, `INSERT OR IGNORE INTO scim_group_members (org_id, group_id, user_id, created_at)
                  VALUES (?,?,?,?)`, orgId, id, m.value, nowISO());
              }
            }
            if (kind === "remove" && path.startsWith("members")) {
              const match = path.match(/value eq "([^"]+)"/);
              const targets = match ? [match[1]] : (op.value || []).map((m) => m.value);
              for (const userId of targets) {
                await run(env, `DELETE FROM scim_group_members WHERE group_id=? AND user_id=? AND org_id=?`,
                  id, userId, orgId);
              }
            }
          }
        }
        await run(env, `UPDATE scim_groups SET display_name=?, updated_at=? WHERE id=? AND org_id=?`,
          displayName, nowISO(), id, orgId);
        return scimJson(await presentScimGroup(env, await one(env, `SELECT * FROM scim_groups WHERE id=?`, id)));
      }
      return scimError(405, "Method not allowed.");
    }
    return scimError(404, "Unknown SCIM resource.");
  }

  // ---- public SAML flow ----
  async function publicRoutes(req, env, url, seg) {
    const scim = await scimRoutes(req, env, url, seg);
    if (scim) return scim;
    if (seg[0] !== "api" || seg[1] !== "sso") return null;
    const method = req.method;
    const origin = url.origin;
    const acsUrl = `${origin}/api/sso/acs`;

    if (seg[2] === "discover" && method === "GET") {
      const email = url.searchParams.get("email") || "";
      const config = await configForEmail(env, email);
      if (!config) return json({ sso_available: false, enforced: false });
      return json({ sso_available: true, enforced: !!config.enforced, org_id: config.org_id,
        name: config.name, login_url: `/api/sso/login?email=${encodeURIComponent(email)}` });
    }
    if (seg[2] === "metadata" && method === "GET") {
      const orgId = url.searchParams.get("org_id");
      const config = orgId ? await configForOrg(env, orgId) : null;
      const entityId = config?.sp_entity_id || `${origin}/api/sso/metadata${orgId ? "?org_id=" + orgId : ""}`;
      return new Response(spMetadata({ entityId, acsUrl, name: config?.name }),
        { headers: { "content-type": "application/samlmetadata+xml" } });
    }
    if (seg[2] === "login" && method === "GET") {
      const email = url.searchParams.get("email") || "";
      const orgId = url.searchParams.get("org_id");
      const config = orgId ? await configForOrg(env, orgId) : await configForEmail(env, email);
      if (!config || !config.enabled || !config.sso_url) {
        return failCode("Single sign-on is not enabled for this workspace.", 404, "sso_not_enabled");
      }
      const requestId = "_" + uid().replace(/-/g, "");
      const relayState = url.searchParams.get("relay_state") || uid();
      await run(env, `INSERT INTO sso_login_attempts (id, org_id, config_id, request_id, relay_state,
        status, email, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        uid(), config.org_id, config.id, requestId, relayState, "pending",
        email || null, new Date(Date.now() + 10 * 60 * 1000).toISOString(), nowISO());
      const xml = buildAuthnRequest({
        id: requestId, issueInstant: nowISO(), destination: config.sso_url, acsUrl,
        issuer: config.sp_entity_id || `${origin}/api/sso/metadata?org_id=${config.org_id}`,
        nameIdFormat: config.name_id_format,
      });
      const target = new URL(config.sso_url);
      target.searchParams.set("SAMLRequest", await deflateB64(xml));
      target.searchParams.set("RelayState", relayState);
      return new Response(null, { status: 302, headers: { location: target.toString() } });
    }
    if (seg[2] === "acs" && method === "POST") {
      const contentType = req.headers.get("content-type") || "";
      let samlResponse = "", relayState = "";
      if (contentType.includes("application/json")) {
        const body = await bodyJSON(req);
        samlResponse = body.SAMLResponse || body.saml_response || "";
        relayState = body.RelayState || body.relay_state || "";
      } else {
        const form = await req.formData().catch(() => null);
        samlResponse = form?.get("SAMLResponse") || "";
        relayState = form?.get("RelayState") || "";
      }
      if (!samlResponse) return failCode("Missing SAML response.", 400, "missing_saml_response");
      let xml;
      try { xml = new TextDecoder().decode(b64ToBytes(samlResponse)); }
      catch { return failCode("SAML response could not be decoded.", 400, "bad_saml_response"); }
      const parsed = parseSamlResponse(xml);
      if (!parsed?.assertion) return failCode("SAML response has no assertion.", 400, "no_assertion");
      // Resolve config: SP-initiated attempt first, then issuer match.
      let attempt = null, config = null;
      if (parsed.in_response_to) {
        attempt = await one(env, `SELECT * FROM sso_login_attempts WHERE request_id=?`, parsed.in_response_to);
        if (attempt) config = await one(env, `SELECT * FROM sso_configs WHERE id=?`, attempt.config_id);
      }
      if (!config) {
        config = await one(env, `SELECT * FROM sso_configs WHERE entity_id=? AND enabled=1`, parsed.issuer);
      }
      const deny = async (reason, status = 401) => {
        if (attempt) await run(env, `UPDATE sso_login_attempts SET status='failed', error=? WHERE id=?`,
          reason, attempt.id).catch(() => {});
        return failCode("Single sign-on could not be verified. Contact your workspace admin.",
          status, "sso_verification_failed", { reason });
      };
      if (!config || !config.enabled) return deny("sso_not_enabled", 404);
      if (attempt) {
        if (attempt.status !== "pending") return deny("replayed_response");
        if (attempt.expires_at && attempt.expires_at < nowISO()) return deny("login_attempt_expired");
        if (relayState && attempt.relay_state && relayState !== attempt.relay_state) return deny("relay_state_mismatch");
      }
      const cert = config.idp_cert_encrypted && v2.decryptText
        ? await v2.decryptText(config.idp_cert_encrypted, env).catch(() => null) : null;
      if (!cert) return deny("certificate_unavailable", 503);
      const result = await validateSamlAssertion(xml, config, cert, { acsUrl });
      if (!result.ok) return deny(result.reason);
      const attrs = result.parsed.attributes;
      const map = parseJson(config.attribute_map, {});
      const pickAttr = (key, fallbacks) => {
        const mapped = map[key] ? attrs[map[key]] : null;
        if (mapped) return Array.isArray(mapped) ? mapped[0] : mapped;
        for (const f of fallbacks) if (attrs[f]) return Array.isArray(attrs[f]) ? attrs[f][0] : attrs[f];
        return null;
      };
      const email = String(pickAttr("email", ["email", "mail",
        "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"]) || parsed.name_id)
        .trim().toLowerCase();
      if (!isEmail(email)) return deny("missing_email");
      const allowed = parseJson(config.allowed_domains, []).map((d) => String(d).toLowerCase());
      if (allowed.length && !allowed.includes(domainOf(email))) return deny("domain_not_allowed", 403);
      const lane = laneCheck(email, config.lane, !!config.block_personal_domains);
      if (!lane.ok) return deny("personal_domain_blocked", 403);
      const name = pickAttr("name", ["displayName", "name",
        "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name"]) || email;
      let user = await one(env, `SELECT * FROM users WHERE email=?`, email);
      if (user && user.org_id !== config.org_id) return deny("user_in_other_workspace", 403);
      if (user && user.deactivated_at) return deny("user_deactivated", 403);
      if (!user) {
        if (!config.jit_enabled) return deny("user_not_provisioned", 403);
        const userId = uid();
        await run(env, `INSERT INTO users (id, org_id, email, name, password_hash, role, created_at,
          sso_subject, provisioned_via, lane) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          userId, config.org_id, email, String(name), await hashPassword(uid() + uid()),
          config.jit_role || "member", nowISO(), parsed.name_id, "saml_jit", config.lane);
        user = await one(env, `SELECT * FROM users WHERE id=?`, userId);
        await logActivity(env, config.org_id, "sso_jit_user_created", "user", userId, email, "sso").catch(() => {});
      } else if (!user.sso_subject) {
        await run(env, `UPDATE users SET sso_subject=? WHERE id=?`, parsed.name_id, user.id).catch(() => {});
      }
      if (attempt) await run(env, `UPDATE sso_login_attempts SET status='completed', email=?, completed_at=? WHERE id=?`,
        email, nowISO(), attempt.id);
      await run(env, `UPDATE sso_configs SET last_login_at=? WHERE id=?`, nowISO(), config.id).catch(() => {});
      await logActivity(env, config.org_id, "sso_login", "user", user.id, email, "sso").catch(() => {});
      const token = v2.issueToken ? await v2.issueToken(env, user) : null;
      return json({ token, relay_state: relayState || null,
        user: { id: user.id, org_id: user.org_id, email: user.email, name: user.name, role: user.role } });
    }
    return null;
  }

  // ---- authenticated admin routes ----
  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "enterprise") return null;
    const method = req.method;
    const orgId = auth.org_id;
    const adminGate = () => requireRole(auth, ["owner", "admin"]) || requireWrite(auth)
      || requireAbility(auth, "enterprise:write");

    if (seg[2] === "sso" && !seg[3]) {
      if (method === "GET") {
        const config = await configForOrg(env, orgId);
        const attempts = await all(env,
          `SELECT status, email, error, created_at FROM sso_login_attempts WHERE org_id=?
           ORDER BY created_at DESC LIMIT 10`, orgId).catch(() => []);
        return json({ config: presentConfig(config), recent_attempts: attempts,
          acs_url: `${url.origin}/api/sso/acs`,
          sp_metadata_url: `${url.origin}/api/sso/metadata?org_id=${orgId}`,
          scim_base_url: `${url.origin}/scim/v2` });
      }
      if (method === "PUT" || method === "POST") {
        const gate = adminGate(); if (gate) return gate;
        const result = await upsertConfig(env, orgId, await bodyJSON(req), auth);
        return result.error || json({ config: result.config });
      }
      if (method === "DELETE") {
        const gate = adminGate(); if (gate) return gate;
        await run(env, `DELETE FROM sso_configs WHERE org_id=?`, orgId);
        await logActivity(env, orgId, "sso_config_deleted", "sso_config", orgId, "", auth.email).catch(() => {});
        return json({ deleted: true });
      }
    }
    if (seg[2] === "sso" && seg[3] === "metadata" && method === "POST") {
      const gate = adminGate(); if (gate) return gate;
      const body = await bodyJSON(req);
      const parsed = parseSamlMetadata(body.metadata_xml || body.xml || "");
      if (!parsed || !parsed.entity_id || !parsed.sso_url) {
        return failCode("That metadata could not be read. Paste the full IdP metadata XML from your identity provider.",
          400, "bad_metadata");
      }
      const result = await upsertConfig(env, orgId, {
        ...body, entity_id: parsed.entity_id, sso_url: parsed.sso_url,
        name_id_format: parsed.name_id_format || body.name_id_format,
        certificate: parsed.certificate
          ? `-----BEGIN CERTIFICATE-----\n${parsed.certificate}\n-----END CERTIFICATE-----`
          : body.certificate,
      }, auth);
      return result.error || json({ config: result.config, parsed: {
        entity_id: parsed.entity_id, sso_url: parsed.sso_url, has_certificate: !!parsed.certificate } });
    }
    if (seg[2] === "lane" && !seg[3]) {
      if (method === "GET") {
        const config = await configForOrg(env, orgId);
        const org = await one(env, `SELECT lane FROM organizations WHERE id=?`, orgId).catch(() => null);
        return json({ lane: config?.lane || org?.lane || "b2b",
          block_personal_domains: config ? !!config.block_personal_domains : true });
      }
      if (method === "PUT" || method === "POST") {
        const gate = adminGate(); if (gate) return gate;
        const body = await bodyJSON(req);
        const result = await upsertConfig(env, orgId, body, auth);
        return result.error || json({ lane: result.config.lane,
          block_personal_domains: result.config.block_personal_domains });
      }
    }
    if (seg[2] === "lane" && seg[3] === "check" && method === "POST") {
      const body = await bodyJSON(req);
      const config = await configForOrg(env, orgId);
      return json(laneCheck(body.email || "", config?.lane || "b2b",
        config ? !!config.block_personal_domains : true));
    }
    if (seg[2] === "scim-tokens") {
      if (method === "GET" && !seg[3]) {
        const rows = await all(env,
          `SELECT id, name, token_prefix, last_used_at, expires_at, revoked_at, created_at
           FROM scim_tokens WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json({ data: rows });
      }
      if (method === "POST" && !seg[3]) {
        const gate = adminGate(); if (gate) return gate;
        const body = await bodyJSON(req);
        const token = "scim_" + uid().replace(/-/g, "") + uid().replace(/-/g, "");
        const id = uid();
        const expires = body.expires_in_days
          ? new Date(Date.now() + Number(body.expires_in_days) * 86400000).toISOString() : null;
        await run(env, `INSERT INTO scim_tokens (id, org_id, name, token_hash, token_prefix,
          expires_at, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)`,
          id, orgId, body.name || "SCIM provisioning", await sha256Hex(token),
          token.slice(0, 12), expires, auth.user_id || null, nowISO());
        await logActivity(env, orgId, "scim_token_created", "scim_token", id, body.name || "", auth.email).catch(() => {});
        return json({ id, name: body.name || "SCIM provisioning", token,
          scim_base_url: `${url.origin}/scim/v2`,
          note: "Copy this token now. It will not be shown again." }, 201);
      }
      if (method === "DELETE" && seg[3]) {
        const gate = adminGate(); if (gate) return gate;
        const r = await run(env, `UPDATE scim_tokens SET revoked_at=? WHERE id=? AND org_id=? AND revoked_at IS NULL`,
          nowISO(), seg[3], orgId);
        if (!r?.meta?.changes) return failCode("Token not found.", 404, "not_found");
        return json({ revoked: true, id: seg[3] });
      }
    }
    if (seg[2] === "provisioned-users" && method === "GET") {
      const rows = await all(env,
        `SELECT id, email, name, role, provisioned_via, deactivated_at, created_at FROM users
         WHERE org_id=? AND provisioned_via IS NOT NULL ORDER BY created_at DESC LIMIT 200`, orgId);
      const groups = await all(env, `SELECT * FROM scim_groups WHERE org_id=? ORDER BY created_at DESC`, orgId);
      const presented = [];
      for (const g of groups) presented.push(await presentScimGroup(env, g));
      return json({ users: rows, groups: presented });
    }
    return null;
  }

  const ui = `<script>
function viewEnterpriseSso() {
  loading("Enterprise SSO");
  Promise.all([safe(api("/api/enterprise/sso"), null), safe(api("/api/enterprise/scim-tokens"), null),
    safe(api("/api/enterprise/provisioned-users"), null)]).then(function (r) {
    var data = r[0] || {}, config = data.config || {};
    var tokens = (r[1] && r[1].data) || [];
    var provisioned = r[2] || { users: [], groups: [] };
    var status = config.enabled
      ? badge(config.enforced ? "SSO enforced" : "SSO enabled", "green")
      : badge("SSO not enabled", "gray");
    var summary = '<div class="card"><h2>Single sign-on</h2><p>' + status + '</p>'
      + '<p class="muted">Let your team sign in through your identity provider with SAML. '
      + 'Paste the IdP metadata from Okta, Entra ID, Google Workspace or another SAML provider, '
      + 'then enable SSO. Enforcing SSO blocks password sign-in for your allowed domains.</p>'
      + '<p class="muted">Assertion consumer service URL: ' + esc(data.acs_url || "") + '<br>'
      + 'Service provider metadata: ' + esc(data.sp_metadata_url || "") + '<br>'
      + 'SCIM base URL: ' + esc(data.scim_base_url || "") + '</p>'
      + '<div class="row" style="gap:10px;flex-wrap:wrap">'
      + '<button class="btn" onclick="ssoPasteMetadata()">Paste IdP metadata</button>'
      + '<button class="btn-ghost" onclick="ssoEditConfig()">SSO settings</button>'
      + '<button class="btn-ghost" onclick="ssoLaneSettings()">Workspace lane</button>'
      + (config.id ? '<button class="btn-ghost" onclick="ssoRemove()">Remove SSO</button>' : "")
      + '</div></div>';
    var tokenRows = tokens.map(function (t) {
      return '<tr><td><span class="strong">' + esc(t.name || "SCIM token") + '</span><div class="muted">'
        + esc(t.token_prefix || "") + '...</div></td><td>' + (t.revoked_at ? badge("Revoked", "gray") : badge("Active", "green"))
        + '</td><td>' + esc(t.last_used_at ? fmtDate(t.last_used_at) : "Never used") + '</td><td>'
        + (t.revoked_at ? "" : '<button class="btn-ghost" onclick="ssoRevokeToken(\\'' + esc(t.id) + '\\')">Revoke</button>')
        + '</td></tr>';
    });
    var userRows = (provisioned.users || []).map(function (u) {
      return '<tr><td><span class="strong">' + esc(u.name || u.email) + '</span><div class="muted">' + esc(u.email)
        + '</div></td><td>' + esc(u.role) + '</td><td>' + esc(String(u.provisioned_via || "").replace(/_/g, " "))
        + '</td><td>' + (u.deactivated_at ? badge("Deactivated", "gray") : badge("Active", "green")) + '</td></tr>';
    });
    var attemptRows = (data.recent_attempts || []).map(function (a) {
      return '<tr><td>' + esc(a.email || "Unknown") + '</td><td>' + badge(a.status, a.status === "completed" ? "green" : "gray")
        + '</td><td>' + esc(fmtDate(a.created_at)) + '</td></tr>';
    });
    shell(head("Enterprise SSO", "SAML single sign-on, SCIM provisioning and workspace lane rules for your team.",
      '<button class="btn" onclick="ssoCreateToken()">New SCIM token</button>')
      + summary
      + '<div class="card"><h2>SCIM provisioning tokens</h2><p class="muted">Give one token to your identity provider '
      + 'so it can create, update and deactivate users and groups automatically.</p></div>'
      + table(["Token", "Status", "Last used", ""], tokenRows)
      + '<div class="card"><h2>Provisioned users</h2></div>'
      + table(["User", "Role", "Provisioned via", "Status"], userRows)
      + '<div class="card"><h2>Recent sign-in attempts</h2></div>'
      + table(["Email", "Result", "When"], attemptRows));
    window._ssoConfig = config;
  }).catch(function (e) { failView("Enterprise SSO", e); });
}
function ssoPasteMetadata() {
  openForm("Paste IdP metadata", [
    { name: "metadata_xml", label: "Identity provider metadata XML", type: "textarea", rows: 10,
      help: "Copy the full metadata XML from your identity provider. The certificate is stored encrypted and never shown again." },
    { name: "allowed_domains", label: "Allowed email domains", placeholder: "company.com, subsidiary.com",
      help: "Separate domains with commas. Sign-in is limited to these domains." },
  ], function (d) {
    d.allowed_domains = String(d.allowed_domains || "").split(",").map(function (x) { return x.trim(); }).filter(Boolean);
    return api("/api/enterprise/sso/metadata", { method: "POST", body: d }).then(function () {
      toast("Identity provider saved. Enable SSO when you are ready.", "success");
    });
  }, "Save metadata");
}
function ssoEditConfig() {
  var c = window._ssoConfig || {};
  openForm("SSO settings", [
    { name: "name", label: "Display name", value: c.name || "Company SSO" },
    { name: "allowed_domains", label: "Allowed email domains", value: (c.allowed_domains || []).join(", "),
      help: "Separate domains with commas." },
    { name: "jit_role", label: "New user role", type: "select", value: c.jit_role || "member",
      options: [["member", "Member"], ["admin", "Admin"]] },
    { name: "jit_enabled", label: "Create users automatically on first sign-in", type: "checkbox", value: !!c.jit_enabled },
    { name: "enabled", label: "Enable single sign-on", type: "checkbox", value: !!c.enabled },
    { name: "enforced", label: "Require SSO (block password sign-in)", type: "checkbox", value: !!c.enforced,
      help: "Only turn this on after a successful test sign-in." },
  ], function (d) {
    d.allowed_domains = String(d.allowed_domains || "").split(",").map(function (x) { return x.trim(); }).filter(Boolean);
    return api("/api/enterprise/sso", { method: "PUT", body: d }).then(function () {
      toast("SSO settings saved.", "success");
    });
  }, "Save settings");
}
function ssoLaneSettings() {
  var c = window._ssoConfig || {};
  openForm("Workspace lane", [
    { name: "lane", label: "Who is this workspace for?", type: "select", value: c.lane || "b2b",
      options: [["b2b", "Business customers (B2B)"], ["b2c", "Consumers (B2C)"], ["both", "Both"]] },
    { name: "block_personal_domains", label: "Block personal email domains (Gmail, Yahoo, Outlook)",
      type: "checkbox", value: c.block_personal_domains !== false },
  ], function (d) {
    return api("/api/enterprise/lane", { method: "PUT", body: d }).then(function () {
      toast("Workspace lane saved.", "success");
    });
  }, "Save lane");
}
function ssoRemove() {
  confirmModal("Remove single sign-on?", "Team members will sign in with their password again. Provisioned users are kept.",
    "Remove SSO", function () {
      api("/api/enterprise/sso", { method: "DELETE" }).then(function () {
        toast("Single sign-on removed.", "success"); render();
      }).catch(function (e) { toast(e.message || "Could not remove SSO.", "error"); });
    });
}
function ssoCreateToken() {
  openForm("New SCIM token", [{ name: "name", label: "Token name", placeholder: "Okta provisioning" }],
    function (d) {
      return api("/api/enterprise/scim-tokens", { method: "POST", body: d }).then(function (r) {
        toast("Copy this token now, it will not be shown again: " + r.token, "success");
      });
    }, "Create token");
}
function ssoRevokeToken(id) {
  confirmModal("Revoke this SCIM token?", "Your identity provider will stop provisioning until you give it a new token.",
    "Revoke token", function () {
      api("/api/enterprise/scim-tokens/" + id, { method: "DELETE" }).then(function () {
        toast("Token revoked.", "success"); render();
      }).catch(function (e) { toast(e.message || "Could not revoke the token.", "error"); });
    });
}
registerSection("enterprise-sso", "Enterprise SSO", viewEnterpriseSso);
</script>`;

  const openapi = [
    ["GET", "/api/enterprise/sso", "SSO config, ACS/SP metadata URLs, recent attempts"],
    ["PUT", "/api/enterprise/sso", "Create or update SAML SSO config (certificate write-only)"],
    ["DELETE", "/api/enterprise/sso", "Remove SSO config"],
    ["POST", "/api/enterprise/sso/metadata", "Import IdP metadata XML"],
    ["GET", "/api/enterprise/lane", "Workspace B2B/B2C lane and personal-domain guard"],
    ["PUT", "/api/enterprise/lane", "Set workspace lane and personal-domain guard"],
    ["POST", "/api/enterprise/lane/check", "Check an email against the lane guard"],
    ["GET", "/api/enterprise/scim-tokens", "List SCIM tokens"],
    ["POST", "/api/enterprise/scim-tokens", "Create a SCIM bearer token (shown once)"],
    ["DELETE", "/api/enterprise/scim-tokens/{id}", "Revoke a SCIM token"],
    ["GET", "/api/enterprise/provisioned-users", "SCIM/JIT provisioned users and groups"],
    ["GET", "/api/sso/discover", "Public: is SSO available/enforced for an email domain"],
    ["GET", "/api/sso/login", "Public: redirect to IdP with a SAML AuthnRequest"],
    ["POST", "/api/sso/acs", "Public: SAML assertion consumer service (verified, JIT)"],
    ["GET", "/api/sso/metadata", "Public: SP metadata XML"],
    ["GET", "/scim/v2/Users", "SCIM list/filter users"],
    ["POST", "/scim/v2/Users", "SCIM create user"],
    ["GET", "/scim/v2/Users/{id}", "SCIM get user"],
    ["PUT", "/scim/v2/Users/{id}", "SCIM replace user"],
    ["PATCH", "/scim/v2/Users/{id}", "SCIM patch user (activate/deactivate)"],
    ["DELETE", "/scim/v2/Users/{id}", "SCIM deactivate user"],
    ["GET", "/scim/v2/Groups", "SCIM list/filter groups"],
    ["POST", "/scim/v2/Groups", "SCIM create group"],
    ["GET", "/scim/v2/Groups/{id}", "SCIM get group"],
    ["PUT", "/scim/v2/Groups/{id}", "SCIM replace group"],
    ["PATCH", "/scim/v2/Groups/{id}", "SCIM patch group members"],
    ["DELETE", "/scim/v2/Groups/{id}", "SCIM delete group"],
    ["GET", "/scim/v2/ServiceProviderConfig", "SCIM service provider config"],
    ["GET", "/scim/v2/ResourceTypes", "SCIM resource types"],
    ["GET", "/scim/v2/Schemas", "SCIM schemas"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Enterprise identity" }));

  return {
    tables, columns, routes, publicRoutes,
    cron: async (env) => {
      await run(env, `UPDATE sso_login_attempts SET status='expired'
        WHERE status='pending' AND expires_at IS NOT NULL AND expires_at < ?`, nowISO()).catch(() => {});
    },
    queue: async () => false,
    hooks: { before_password_login: async (env, ctx = {}) => checkPasswordLoginAllowed(env, ctx.email || "") },
    ui, openapi,
    checkPasswordLoginAllowed, laneCheck, configForEmail,
  };
}
