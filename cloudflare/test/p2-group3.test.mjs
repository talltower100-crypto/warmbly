// P2 group 3 (S33 enterprise identity + S34 lifecycle) tests.
// Fixture IdP only: a generated RSA key signs a SAML assertion the same way
// a real IdP would (exc-c14n + SHA-256 digest + RSA-SHA256). No network,
// no real email: mailbox transport is simulated.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  createEnterpriseIdentity, parseSamlMetadata, parseSamlResponse,
  validateSamlAssertion, verifySamlSignature, canonicalizeXml, parseXml,
  findFirst, laneCheck, isPersonalDomain, buildAuthnRequest,
} from "../src/p0/enterprise-identity.js";
import {
  createLifecycle, evaluateSegment, evaluateRule, validateSegmentRules,
} from "../src/p0/lifecycle.js";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  function prepare(sql) {
    let binds = [];
    const stmt = {
      bind(...args) { binds = args.map(norm); return stmt; },
      async all() { return { results: db.prepare(sql).all(...binds) }; },
      async first() { return db.prepare(sql).get(...binds) ?? null; },
      async run() {
        const info = db.prepare(sql).run(...binds);
        return { meta: { changes: Number(info.changes) } };
      },
    };
    return stmt;
  }
  return { prepare, async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; }, _db: db };
}
const ENC_KEY = "22".repeat(32);
function makeEnv() {
  const env = { DB: fakeD1(), ENCRYPTION_KEY: ENC_KEY, SESSION_SECRET: "test-secret" };
  env.DB._db.exec(`
    CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'growth');
    CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL);
    CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email));
    CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'manual', source TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, email));
    CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, provider TEXT NOT NULL DEFAULT 'smtp', status TEXT NOT NULL DEFAULT 'connected', transport TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT NOT NULL, subject TEXT, status TEXT NOT NULL DEFAULT 'queued', scheduled_at TEXT NOT NULL, sent_at TEXT, tracking_token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
    CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT NOT NULL);
    CREATE TABLE tags (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, name_lower TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE taggables (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, tag_id TEXT NOT NULL, record_type TEXT NOT NULL, record_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tag_id, record_type, record_id));
    INSERT INTO organizations VALUES ('org1','Acme','2026-01-01T00:00:00Z','growth');
    INSERT INTO organizations VALUES ('org2','Beta','2026-01-02T00:00:00Z','starter');
    INSERT INTO users VALUES ('user1','org1','owner@acme.example','Owner','x','owner','2026-01-01T00:00:00Z');
    INSERT INTO mailboxes VALUES ('mb1','org1','sender@acme.example','Sender','smtp','connected','simulated','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
  `);
  return env;
}
const all = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
const one = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).first()) || null;
const run = (env, sql, ...b) => env.DB.prepare(sql).bind(...b).run();
const b64 = (buf) => Buffer.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).toString("base64");
async function encryptCredential(plaintext, env) {
  const key = await crypto.subtle.importKey("raw", Buffer.from(env.ENCRYPTION_KEY, "hex"),
    "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key,
    new TextEncoder().encode(plaintext));
  return b64(iv) + ":" + b64(ct);
}
async function decryptText(stored, env) {
  const [ivB64, ctB64] = String(stored).split(":");
  const key = await crypto.subtle.importKey("raw", Buffer.from(env.ENCRYPTION_KEY, "hex"),
    "AES-GCM", false, ["decrypt"]);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(ivB64, "base64") },
    key, Buffer.from(ctB64, "base64"));
  return new TextDecoder().decode(pt);
}
function makeDeps() {
  return {
    all, one, run,
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(JSON.stringify(data),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async (env, orgId, action, entityType, entityId, detail, actor = "system") => {
      await run(env, `INSERT INTO activity (id, org_id, actor, action, entity_type, entity_id, detail, created_at)
        VALUES (?,?,?,?,?,?,?,?)`, crypto.randomUUID(), orgId, actor, action, entityType, entityId,
        detail, new Date().toISOString());
    },
    encryptCredential,
    hashPassword: async (pw) => "hash:" + pw.length,
    verifyPassword: async () => false,
    signJWT: async () => "jwt", verifyJWT: async () => null,
    signToken: async () => "t", verifyToken: async () => null,
    fireWebhooks: async () => {}, runAutomations: async () => 0, seedWorkspace: async () => ({}),
    isEmail: (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s || ""),
    domainOf: (e) => String(e || "").split("@")[1] || "",
    clampInt: (v, d, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || d)),
    sha256Hex: async (t) => Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))).toString("hex"),
    b64url: (buf) => Buffer.from(buf).toString("base64url"),
    unb64: (s) => new Uint8Array(Buffer.from(s, "base64")),
    dec: new TextDecoder(), esc: (s) => String(s ?? ""),
    rampFor: () => 10, authenticate: async () => null, version: "3.0.0",
    v2: {
      emit: async () => {}, notifyIntegrations: async () => {},
      instanceSettings: async () => ({}), orgSettings: async () => ({}),
      isInstanceAdmin: async (env, auth) => auth.org_id === "org1",
      decryptText, deliverSend: async () => "sent",
      issueToken: async (env, user) => "token-for-" + user.id,
      PLANS: {},
    },
  };
}
async function migrate(env, modules) {
  for (const m of modules) {
    for (const sql of m.tables || []) await run(env, sql);
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const existing = new Set((await all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
      for (const [col, type] of cols) {
        if (!existing.has(col)) await run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
      }
    }
  }
}
const ownerAuth = { org_id: "org1", user_id: "user1", email: "owner@acme.example", role: "owner", via: "session" };
let currentEnv;
async function setup() {
  currentEnv = makeEnv();
  const deps = makeDeps();
  const mods = { identity: createEnterpriseIdentity(deps), lifecycle: createLifecycle(deps) };
  await migrate(currentEnv, Object.values(mods));
  return { env: currentEnv, deps, mods };
}
function req(method, path, body, headers = {}) {
  return new Request("https://warmbly.example" + path, {
    method, headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const segOf = (path) => new URL("https://warmbly.example" + path).pathname.split("/").filter(Boolean);
async function call(mod, method, path, auth, body, headers) {
  const url = new URL("https://warmbly.example" + path);
  const res = await mod.routes(req(method, path, body, headers), currentEnv, url, segOf(path), auth);
  assert.ok(res, `no route matched ${method} ${path}`);
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers, text };
}
async function callPublic(mod, request, path) {
  const url = new URL("https://warmbly.example" + path);
  const res = await mod.publicRoutes(request, currentEnv, url, segOf(path));
  assert.ok(res, `no public route matched ${path}`);
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers, text };
}

// ---------- fixture IdP ----------
const SAML_NS = "urn:oasis:names:tc:SAML:2.0:assertion";
const SAMLP_NS = "urn:oasis:names:tc:SAML:2.0:protocol";
const DS_NS = "http://www.w3.org/2000/09/xmldsig#";
function derLen(n) {
  if (n < 128) return [n];
  const bytes = []; let v = n;
  while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
  return [0x80 | bytes.length, ...bytes];
}
const tlv = (tag, content) => new Uint8Array([tag, ...derLen(content.length), ...content]);
const seq = (...parts) => tlv(0x30, parts.flatMap((p) => [...p]));
async function fixtureIdp() {
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
  // Minimal X.509 certificate wrapping the SPKI (fixture only; the verifier
  // pins this cert, so chain validation is out of scope by design).
  const oid = tlv(0x06, [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]);
  const alg = seq(oid, tlv(0x05, []));
  const utc = (s) => tlv(0x17, [...new TextEncoder().encode(s)]);
  const tbs = seq(
    tlv(0xa0, [...tlv(0x02, [2])]), tlv(0x02, [1]), alg, seq(),
    seq(utc("260101000000Z"), utc("360101000000Z")), seq(), spki);
  const certDer = seq(tbs, alg, tlv(0x03, [0, 1, 2, 3]));
  const certPem = "-----BEGIN CERTIFICATE-----\n"
    + Buffer.from(certDer).toString("base64").replace(/(.{64})/g, "$1\n")
    + "\n-----END CERTIFICATE-----";
  return { keys, certPem, certB64: Buffer.from(certDer).toString("base64") };
}
async function signedSamlResponse(idp, { email = "jane@acme.example", name = "Jane Doe",
  inResponseTo = "_req1", issuer = "https://idp.example.com",
  audience = "https://warmbly.example/api/sso/metadata?org_id=org1",
  destination = "https://warmbly.example/api/sso/acs" } = {}) {
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60000).toISOString();
  const notAfter = new Date(now.getTime() + 600000).toISOString();
  const assertionBody = `<saml:Issuer>${issuer}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">`
    + `<saml:SubjectConfirmationData NotOnOrAfter="${notAfter}" Recipient="${destination}" InResponseTo="${inResponseTo}"/>`
    + `</saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notAfter}">`
    + `<saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AttributeStatement>`
    + `<saml:Attribute Name="email"><saml:AttributeValue>${email}</saml:AttributeValue></saml:Attribute>`
    + `<saml:Attribute Name="displayName"><saml:AttributeValue>${name}</saml:AttributeValue></saml:Attribute>`
    + `</saml:AttributeStatement>`;
  const unsigned = `<saml:Assertion xmlns:saml="${SAML_NS}" ID="_assert1" Version="2.0" IssueInstant="${now.toISOString()}">${assertionBody}</saml:Assertion>`;
  const canonicalAssertion = canonicalizeXml(parseXml(unsigned), { samlp: SAMLP_NS, saml: SAML_NS });
  const digest = Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(canonicalAssertion))).toString("base64");
  const signedInfo = `<ds:SignedInfo><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>`
    + `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>`
    + `<ds:Reference URI="#_assert1"><ds:Transforms>`
    + `<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>`
    + `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/></ds:Transforms>`
    + `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>`
    + `<ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const canonicalSignedInfo = canonicalizeXml(parseXml(
    `<ds:Signature xmlns:ds="${DS_NS}">${signedInfo}</ds:Signature>`).children[0],
    { samlp: SAMLP_NS, saml: SAML_NS, ds: DS_NS });
  const signature = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", idp.keys.privateKey,
    new TextEncoder().encode(canonicalSignedInfo))).toString("base64");
  const assertion = `<saml:Assertion xmlns:saml="${SAML_NS}" ID="_assert1" Version="2.0" IssueInstant="${now.toISOString()}">`
    + `<saml:Issuer>${issuer}</saml:Issuer>`
    + `<ds:Signature xmlns:ds="${DS_NS}">${signedInfo}<ds:SignatureValue>${signature}</ds:SignatureValue></ds:Signature>`
    + assertionBody.slice(`<saml:Issuer>${issuer}</saml:Issuer>`.length)
    + `</saml:Assertion>`;
  return `<samlp:Response xmlns:samlp="${SAMLP_NS}" xmlns:saml="${SAML_NS}" ID="_resp1" Version="2.0" `
    + `IssueInstant="${now.toISOString()}" InResponseTo="${inResponseTo}" Destination="${destination}">`
    + `<saml:Issuer>${issuer}</saml:Issuer>`
    + `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
    + assertion + `</samlp:Response>`;
}

// ---------- S33: SAML ----------
test("saml: metadata parse, fixture assertion verifies, tampering is rejected", async () => {
  const idp = await fixtureIdp();
  const metadata = `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example.com">`
    + `<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">`
    + `<md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="${DS_NS}"><ds:X509Data>`
    + `<ds:X509Certificate>${idp.certB64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`
    + `<md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>`
    + `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.example.com/post"/>`
    + `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.com/sso"/>`
    + `</md:IDPSSODescriptor></md:EntityDescriptor>`;
  const parsedMeta = parseSamlMetadata(metadata);
  assert.equal(parsedMeta.entity_id, "https://idp.example.com");
  assert.equal(parsedMeta.sso_url, "https://idp.example.com/sso"); // redirect binding preferred
  assert.equal(parsedMeta.certificate, idp.certB64);

  const xml = await signedSamlResponse(idp);
  const parsed = parseSamlResponse(xml);
  assert.equal(parsed.name_id, "jane@acme.example");
  assert.equal(parsed.attributes.displayName, "Jane Doe");
  assert.equal(parsed.in_response_to, "_req1");

  const config = { entity_id: "https://idp.example.com",
    sp_entity_id: "https://warmbly.example/api/sso/metadata?org_id=org1" };
  const ok = await validateSamlAssertion(xml, config, idp.certPem,
    { acsUrl: "https://warmbly.example/api/sso/acs" });
  assert.equal(ok.ok, true, ok.reason || "");

  // Tampered identity breaks the digest.
  const tampered = xml.replaceAll("jane@acme.example", "attacker@acme.example");
  const bad = await validateSamlAssertion(tampered, config, idp.certPem,
    { acsUrl: "https://warmbly.example/api/sso/acs" });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "digest_mismatch");

  // A different IdP key cannot verify the signature.
  const other = await fixtureIdp();
  const wrongKey = await verifySamlSignature(xml, other.certPem);
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.reason, "signature_invalid");

  // Unsigned assertion is denied.
  const unsigned = xml.replace(/<ds:Signature[\s\S]*?<\/ds:Signature>/, "");
  assert.equal((await verifySamlSignature(unsigned, idp.certPem)).reason, "unsigned_assertion");

  // Wrong issuer / audience / destination are denied before signature trust.
  assert.equal((await validateSamlAssertion(xml,
    { ...config, entity_id: "https://evil.example.com" }, idp.certPem)).reason, "issuer_mismatch");
  assert.equal((await validateSamlAssertion(xml, config, idp.certPem,
    { acsUrl: "https://warmbly.example/api/sso/other" })).reason, "destination_mismatch");

  const authn = buildAuthnRequest({ id: "_r1", issueInstant: "2026-01-01T00:00:00Z",
    destination: "https://idp.example.com/sso", acsUrl: "https://warmbly.example/api/sso/acs",
    issuer: "sp-entity" });
  assert.match(authn, /AuthnRequest/);
  assert.match(authn, /AssertionConsumerServiceURL="https:\/\/warmbly\.example\/api\/sso\/acs"/);
});

test("saml: full SP-initiated flow with JIT provisioning and enforced policy", async () => {
  const { env, mods } = await setup();
  const idp = await fixtureIdp();
  const saved = await call(mods.identity, "PUT", "/api/enterprise/sso", ownerAuth, {
    name: "Acme SSO", entity_id: "https://idp.example.com",
    sso_url: "https://idp.example.com/sso", certificate: idp.certPem,
    sp_entity_id: "https://warmbly.example/api/sso/metadata?org_id=org1",
    allowed_domains: ["acme.example"], jit_enabled: true, jit_role: "member",
    enabled: true, enforced: true, lane: "b2b", block_personal_domains: true,
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.config.has_certificate, true);
  assert.equal(saved.body.config.certificate, undefined); // write-only
  const stored = await one(env, `SELECT idp_cert_encrypted FROM sso_configs WHERE org_id='org1'`);
  assert.ok(!stored.idp_cert_encrypted.includes("BEGIN CERTIFICATE")); // encrypted at rest

  const discover = await callPublic(mods.identity,
    req("GET", "/api/sso/discover?email=jane@acme.example"),
    "/api/sso/discover?email=jane@acme.example");
  assert.equal(discover.body.sso_available, true);
  assert.equal(discover.body.enforced, true);
  const passwordGate = await mods.identity.checkPasswordLoginAllowed(env, "jane@acme.example");
  assert.equal(passwordGate.allowed, false);
  assert.equal(passwordGate.reason, "sso_enforced");
  assert.equal((await mods.identity.checkPasswordLoginAllowed(env, "x@other.example")).allowed, true);

  const login = await callPublic(mods.identity,
    req("GET", "/api/sso/login?email=jane@acme.example"), "/api/sso/login?email=jane@acme.example");
  assert.equal(login.status, 302);
  const location = new URL(login.headers.get("location"));
  assert.equal(location.origin + location.pathname, "https://idp.example.com/sso");
  const attempt = await one(env, `SELECT * FROM sso_login_attempts WHERE org_id='org1'`);
  assert.equal(location.searchParams.get("RelayState"), attempt.relay_state);
  const inflated = await new Response(new Blob([
    Buffer.from(location.searchParams.get("SAMLRequest"), "base64"),
  ]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
  assert.match(inflated, new RegExp(`ID="${attempt.request_id}"`));

  const xml = await signedSamlResponse(idp, { inResponseTo: attempt.request_id });
  const form = new URLSearchParams({
    SAMLResponse: Buffer.from(xml).toString("base64"), RelayState: attempt.relay_state,
  });
  const acs = await callPublic(mods.identity, new Request("https://warmbly.example/api/sso/acs", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }), "/api/sso/acs");
  assert.equal(acs.status, 200, acs.text);
  assert.match(acs.body.token, /^token-for-/);
  assert.equal(acs.body.user.email, "jane@acme.example");
  assert.equal(acs.body.user.role, "member");
  const jitUser = await one(env, `SELECT * FROM users WHERE email='jane@acme.example'`);
  assert.equal(jitUser.provisioned_via, "saml_jit");
  assert.equal(jitUser.name, "Jane Doe");

  // Replay of the same response is denied (attempt already consumed).
  const replay = await callPublic(mods.identity, new Request("https://warmbly.example/api/sso/acs", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }), "/api/sso/acs");
  assert.equal(replay.status, 401);
  assert.equal(replay.body.reason, "replayed_response");
});

// ---------- S33: SCIM + lane ----------
test("scim: bearer auth, Users/Groups CRUD, personal-domain guard", async () => {
  const { env, mods } = await setup();
  const created = await call(mods.identity, "POST", "/api/enterprise/scim-tokens", ownerAuth,
    { name: "Okta provisioning" });
  assert.equal(created.status, 201);
  const token = created.body.token;
  assert.match(token, /^scim_/);
  const auth = { authorization: `Bearer ${token}` };
  const scim = (method, path, body, headers = auth) =>
    callPublic(mods.identity, req(method, path, body, headers), path);

  assert.equal((await scim("GET", "/scim/v2/Users", undefined, {})).status, 401);
  assert.equal((await scim("GET", "/scim/v2/Users", undefined,
    { authorization: "Bearer wrong" })).status, 401);

  const user = await scim("POST", "/scim/v2/Users", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    userName: "sam@acme.example", displayName: "Sam Rivera", externalId: "ext-1", active: true,
  });
  assert.equal(user.status, 201, user.text);
  assert.equal(user.body.userName, "sam@acme.example");
  assert.equal(user.body.active, true);
  const userId = user.body.id;

  const dupe = await scim("POST", "/scim/v2/Users", { userName: "sam@acme.example" });
  assert.equal(dupe.status, 409);
  const personal = await scim("POST", "/scim/v2/Users", { userName: "someone@gmail.com" });
  assert.equal(personal.status, 400); // B2B lane blocks personal domains by default

  const filtered = await scim("GET",
    `/scim/v2/Users?filter=${encodeURIComponent('userName eq "sam@acme.example"')}`);
  assert.equal(filtered.body.totalResults, 1);
  assert.equal(filtered.body.Resources[0].id, userId);

  const patched = await scim("PATCH", `/scim/v2/Users/${userId}`, {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
    Operations: [{ op: "replace", path: "active", value: false }],
  });
  assert.equal(patched.body.active, false);
  const reactivated = await scim("PATCH", `/scim/v2/Users/${userId}`, {
    Operations: [{ op: "replace", value: { active: true } }],
  });
  assert.equal(reactivated.body.active, true);

  const group = await scim("POST", "/scim/v2/Groups",
    { displayName: "Sales", externalId: "g1", members: [{ value: userId }] });
  assert.equal(group.status, 201, group.text);
  assert.equal(group.body.members.length, 1);
  const groupId = group.body.id;
  const emptied = await scim("PATCH", `/scim/v2/Groups/${groupId}`, {
    Operations: [{ op: "remove", path: `members[value eq "${userId}"]` }],
  });
  assert.equal(emptied.body.members.length, 0);
  const refilled = await scim("PATCH", `/scim/v2/Groups/${groupId}`, {
    Operations: [{ op: "add", path: "members", value: [{ value: userId }] }],
  });
  assert.equal(refilled.body.members.length, 1);

  // Org scoping: another workspace's user is invisible.
  await run(env, `INSERT INTO users (id, org_id, email, name, password_hash, role, created_at)
    VALUES ('other1','org2','other@beta.example','Other','x','member','2026-01-01T00:00:00Z')`);
  assert.equal((await scim("GET", "/scim/v2/Users/other1")).status, 404);

  assert.equal((await scim("DELETE", `/scim/v2/Users/${userId}`)).status, 204);
  const after = await scim("GET", `/scim/v2/Users/${userId}`);
  assert.equal(after.body.active, false);
  assert.equal((await scim("DELETE", `/scim/v2/Groups/${groupId}`)).status, 204);
  assert.equal((await scim("GET", "/scim/v2/ServiceProviderConfig")).body.patch.supported, true);

  // Revoked token stops working.
  const tokens = await call(mods.identity, "GET", "/api/enterprise/scim-tokens", ownerAuth);
  await call(mods.identity, "DELETE", `/api/enterprise/scim-tokens/${tokens.body.data[0].id}`, ownerAuth);
  assert.equal((await scim("GET", "/scim/v2/Users")).status, 401);
});

test("lane: B2B blocks personal domains, B2C allows them", async () => {
  const { mods } = await setup();
  assert.equal(isPersonalDomain("gmail.com"), true);
  assert.equal(laneCheck("a@gmail.com", "b2b").ok, false);
  assert.equal(laneCheck("a@gmail.com", "b2c").ok, true);
  assert.equal(laneCheck("a@acme.example", "b2b").ok, true);
  await call(mods.identity, "PUT", "/api/enterprise/lane", ownerAuth,
    { lane: "b2c", block_personal_domains: false });
  const check = await call(mods.identity, "POST", "/api/enterprise/lane/check", ownerAuth,
    { email: "a@gmail.com" });
  assert.equal(check.body.ok, true);
  assert.equal(check.body.personal, true);
});

// ---------- S34: segments / consent / broadcasts ----------
async function seedContacts(mods) {
  const mk = (body) => call(mods.lifecycle, "POST", "/api/lifecycle/contacts", ownerAuth, body);
  const a = await mk({ email: "ada@acme.example", first_name: "Ada", company: "Acme",
    consent_status: "subscribed", consent_source: "signup" });
  const b = await mk({ email: "ben@beta.example", first_name: "Ben", company: "Beta" });
  const c = await mk({ email: "cy@acme.example", first_name: "Cy", company: "Acme",
    consent_status: "subscribed" });
  return { ada: a.body.contact, ben: b.body.contact, cy: c.body.contact };
}

test("segments: rule evaluation, members, eligibility counts", async () => {
  const { env, mods } = await setup();
  const { ada, ben, cy } = await seedContacts(mods);
  assert.equal(evaluateRule({ email: "ada@acme.example", company: "Acme" },
    { field: "domain", op: "eq", value: "acme.example" }), true);
  assert.equal(evaluateSegment({ email: "ada@acme.example", consent_status: "subscribed" },
    { match: "all", rules: [{ field: "consent_status", op: "eq", value: "subscribed" },
      { field: "domain", op: "ends_with", value: "example" }] }), true);
  assert.match(validateSegmentRules([{ field: "nope", op: "eq", value: "x" }]), /Unknown segment field/);

  const created = await call(mods.lifecycle, "POST", "/api/lifecycle/segments", ownerAuth, {
    name: "Subscribed Acme", match: "all",
    rules: [{ field: "consent_status", op: "eq", value: "subscribed" },
      { field: "company", op: "eq", value: "Acme" }],
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.segment.cached_count, 2);
  const segmentId = created.body.segment.id;
  const members = await call(mods.lifecycle, "GET",
    `/api/lifecycle/segments/${segmentId}/members`, ownerAuth);
  assert.deepEqual(members.body.data.map((m) => m.email).sort(),
    ["ada@acme.example", "cy@acme.example"]);

  // Suppress Cy: still a member, no longer eligible.
  await run(env, `INSERT INTO suppressions (id, org_id, email, reason, created_at)
    VALUES ('s1','org1','cy@acme.example','manual','2026-01-01T00:00:00Z')`);
  const evaluated = await call(mods.lifecycle, "POST",
    `/api/lifecycle/segments/${segmentId}/evaluate`, ownerAuth, {});
  assert.deepEqual(
    { count: evaluated.body.count, eligible: evaluated.body.eligible,
      suppressed: evaluated.body.skipped_suppressed },
    { count: 2, eligible: 1, suppressed: 1 });
  assert.ok(ada.id && ben.id && cy.id);
});

test("broadcasts: consent + suppression guard, simulated mailbox send, attribution", async () => {
  const { env, mods } = await setup();
  await seedContacts(mods);
  await run(env, `INSERT INTO suppressions (id, org_id, email, reason, created_at)
    VALUES ('s1','org1','cy@acme.example','manual','2026-01-01T00:00:00Z')`);
  const segment = await call(mods.lifecycle, "POST", "/api/lifecycle/segments", ownerAuth, {
    name: "Everyone at example", match: "any",
    rules: [{ field: "domain", op: "ends_with", value: "example" }],
  });
  const template = await call(mods.lifecycle, "POST", "/api/lifecycle/templates", ownerAuth, {
    name: "Launch", subject: "Hi {{first_name}}", body: "Hello {{first_name}} at {{company}}.",
  });
  const broadcast = await call(mods.lifecycle, "POST", "/api/lifecycle/broadcasts", ownerAuth, {
    name: "Launch broadcast", segment_id: segment.body.segment.id,
    template_id: template.body.template.id,
  });
  assert.equal(broadcast.status, 201, broadcast.text);
  const broadcastId = broadcast.body.broadcast.id;
  assert.equal(broadcast.body.broadcast.subject, "Hi {{first_name}}");

  const preview = await call(mods.lifecycle, "GET",
    `/api/lifecycle/broadcasts/${broadcastId}/preview`, ownerAuth);
  assert.deepEqual(
    { audience: preview.body.audience, eligible: preview.body.eligible,
      noConsent: preview.body.skipped_no_consent, suppressed: preview.body.skipped_suppressed },
    { audience: 3, eligible: 1, noConsent: 1, suppressed: 1 });

  const sent = await call(mods.lifecycle, "POST",
    `/api/lifecycle/broadcasts/${broadcastId}/send`, ownerAuth, {});
  assert.equal(sent.status, 200, sent.text);
  assert.equal(sent.body.stats.simulated_sent, 1);
  assert.equal(sent.body.stats.skipped_no_consent, 1);
  assert.equal(sent.body.stats.skipped_suppressed, 1);
  const sends = await all(env, `SELECT * FROM scheduled_sends WHERE kind='broadcast'`);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].to_email, "ada@acme.example");
  assert.equal(sends[0].status, "simulated_sent");
  assert.equal(sends[0].subject, "Hi Ada");
  assert.match(sends[0].body, /Hello Ada at Acme/);
  // Re-send is refused.
  assert.equal((await call(mods.lifecycle, "POST",
    `/api/lifecycle/broadcasts/${broadcastId}/send`, ownerAuth, {})).status, 409);

  // Conversion after the broadcast attributes back to it (last-touch).
  const event = await call(mods.lifecycle, "POST", "/api/lifecycle/events", ownerAuth, {
    email: "ada@acme.example", event_name: "purchase", value_cents: 12900, source: "checkout",
  });
  assert.equal(event.status, 201, event.text);
  assert.equal(event.body.event.attributed_broadcast_id, broadcastId);
  const attribution = await call(mods.lifecycle, "GET",
    "/api/lifecycle/attribution?days=30", ownerAuth);
  assert.equal(attribution.body.by_broadcast[0].broadcast_id, broadcastId);
  assert.equal(attribution.body.by_broadcast[0].conversions, 1);
  assert.equal(Number(attribution.body.by_broadcast[0].value_cents), 12900);
  assert.equal(attribution.body.daily[0].event_name, "purchase");
  assert.equal(attribution.body.daily[0].event_count, 1);
});

test("consent: unsubscribe suppresses, resubscribe clears the suppression", async () => {
  const { env, mods } = await setup();
  const { ada } = await seedContacts(mods);
  await call(mods.lifecycle, "POST", `/api/lifecycle/contacts/${ada.id}/consent`, ownerAuth,
    { status: "unsubscribed", source: "preference_center" });
  assert.ok(await one(env, `SELECT id FROM suppressions WHERE org_id='org1' AND email='ada@acme.example'`));
  await call(mods.lifecycle, "POST", `/api/lifecycle/contacts/${ada.id}/consent`, ownerAuth,
    { status: "subscribed", source: "preference_center" });
  assert.equal(await one(env,
    `SELECT id FROM suppressions WHERE org_id='org1' AND email='ada@acme.example'`), null);
});

// ---------- S34: journeys + in-app ----------
test("journeys: enrollment, condition branch, delay, cron completion", async () => {
  const { env, mods } = await setup();
  const { ada, ben } = await seedContacts(mods);
  const journey = await call(mods.lifecycle, "POST", "/api/lifecycle/journeys", ownerAuth, {
    name: "Welcome", trigger_type: "manual", status: "active",
    graph: { nodes: [
      { id: "start", type: "trigger", next: "check" },
      { id: "check", type: "condition",
        config: { rule: { field: "consent_status", op: "eq", value: "subscribed" } },
        next: "welcome", else_next: "done" },
      { id: "welcome", type: "send_email",
        config: { subject: "Welcome {{first_name}}", body: "Glad you are here." }, next: "wait" },
      { id: "wait", type: "delay", config: { hours: 2 }, next: "stage" },
      { id: "stage", type: "set_stage", config: { stage: "engaged" }, next: "done" },
      { id: "done", type: "exit" },
    ] },
  });
  assert.equal(journey.status, 201, journey.text);
  const journeyId = journey.body.journey.id;
  const enrolled = await call(mods.lifecycle, "POST",
    `/api/lifecycle/journeys/${journeyId}/enroll`, ownerAuth,
    { contact_ids: [ada.id, ben.id] });
  assert.equal(enrolled.body.enrolled, 2);
  // Duplicate enrollment while active is a no-op.
  assert.equal((await call(mods.lifecycle, "POST",
    `/api/lifecycle/journeys/${journeyId}/enroll`, ownerAuth,
    { contact_ids: [ada.id] })).body.enrolled, 0);

  const ran = await call(mods.lifecycle, "POST", `/api/lifecycle/journeys/${journeyId}/run`,
    ownerAuth, {});
  assert.equal(ran.body.processed, 2);
  const adaEnrollment = await one(env,
    `SELECT * FROM lc_journey_enrollments WHERE journey_id=? AND contact_id=?`, journeyId, ada.id);
  assert.equal(adaEnrollment.status, "active"); // waiting on the delay
  assert.equal(adaEnrollment.current_node, "wait");
  assert.ok(adaEnrollment.next_run_at > new Date().toISOString());
  const benEnrollment = await one(env,
    `SELECT * FROM lc_journey_enrollments WHERE journey_id=? AND contact_id=?`, journeyId, ben.id);
  assert.equal(benEnrollment.status, "completed"); // no consent -> else branch -> exit
  const journeySends = await all(env, `SELECT * FROM scheduled_sends WHERE kind='journey'`);
  assert.equal(journeySends.length, 1);
  assert.equal(journeySends[0].to_email, "ada@acme.example");
  assert.equal(journeySends[0].status, "simulated_sent");

  // Fast-forward the delay; cron finishes the journey and sets the stage.
  const past = new Date(Date.now() - 60000).toISOString();
  await run(env, `UPDATE lc_journey_enrollments SET next_run_at=?,
    context=? WHERE id=?`, past, JSON.stringify({ wait_until: past, node: "wait" }),
    adaEnrollment.id);
  await mods.lifecycle.cron(env);
  const finished = await one(env, `SELECT * FROM lc_journey_enrollments WHERE id=?`, adaEnrollment.id);
  assert.equal(finished.status, "completed");
  const adaRow = await one(env, `SELECT lifecycle_stage FROM contacts WHERE id=?`, ada.id);
  assert.equal(adaRow.lifecycle_stage, "engaged");
  const log = await all(env, `SELECT action FROM lc_journey_log WHERE journey_id=?`, journeyId);
  assert.ok(log.some((r) => r.action === "email_simulated_sent"));
  assert.ok(log.some((r) => r.action === "completed"));
});

test("in-app messages: segment targeting, public fetch and ack", async () => {
  const { mods } = await setup();
  await seedContacts(mods);
  const segment = await call(mods.lifecycle, "POST", "/api/lifecycle/segments", ownerAuth, {
    name: "Subscribed", rules: [{ field: "consent_status", op: "eq", value: "subscribed" }],
  });
  const message = await call(mods.lifecycle, "POST", "/api/lifecycle/inapp-messages", ownerAuth, {
    title: "New reports are live", body: "See your latest numbers.",
    cta_label: "Open reports", cta_url: "https://warmbly.example/reports",
    segment_id: segment.body.segment.id, status: "active",
  });
  assert.equal(message.status, 201, message.text);
  const messageId = message.body.message.id;

  const forAda = await callPublic(mods.lifecycle,
    req("GET", "/api/lifecycle/inapp?org_id=org1&email=ada@acme.example"),
    "/api/lifecycle/inapp?org_id=org1&email=ada@acme.example");
  assert.equal(forAda.body.messages.length, 1);
  const forBen = await callPublic(mods.lifecycle,
    req("GET", "/api/lifecycle/inapp?org_id=org1&email=ben@beta.example"),
    "/api/lifecycle/inapp?org_id=org1&email=ben@beta.example");
  assert.equal(forBen.body.messages.length, 0); // not in the target segment
  const unknown = await callPublic(mods.lifecycle,
    req("GET", "/api/lifecycle/inapp?org_id=org1&email=nobody@acme.example"),
    "/api/lifecycle/inapp?org_id=org1&email=nobody@acme.example");
  assert.equal(unknown.body.messages.length, 0);

  const ack = await callPublic(mods.lifecycle,
    req("POST", `/api/lifecycle/inapp/${messageId}/ack`,
      { org_id: "org1", email: "ada@acme.example", action: "dismissed" }),
    `/api/lifecycle/inapp/${messageId}/ack`);
  assert.equal(ack.body.acknowledged, true);
  const afterDismiss = await callPublic(mods.lifecycle,
    req("GET", "/api/lifecycle/inapp?org_id=org1&email=ada@acme.example"),
    "/api/lifecycle/inapp?org_id=org1&email=ada@acme.example");
  assert.equal(afterDismiss.body.messages.length, 0);
});

test("ui + openapi: both sections register cleanly with honest route counts", async () => {
  const { mods } = await setup();
  for (const [mod, section] of [[mods.identity, "Enterprise SSO"], [mods.lifecycle, "Lifecycle"]]) {
    assert.ok(mod.ui.startsWith("<script>") && mod.ui.endsWith("</script>"));
    assert.ok(mod.ui.includes(`registerSection(`) && mod.ui.includes(`"${section}"`));
    assert.ok(!/position\s*:\s*(fixed|absolute)/.test(mod.ui), "no floating buttons");
    assert.ok(!mod.ui.includes("[object Object]"));
    assert.ok(mod.openapi.length >= 20);
    for (const op of mod.openapi) {
      assert.ok(op.method && op.path.startsWith("/") && op.summary && op.tag);
    }
  }
  assert.equal(mods.lifecycle.openapi.length, 46);
  assert.equal(mods.identity.openapi.length, 30);
});
