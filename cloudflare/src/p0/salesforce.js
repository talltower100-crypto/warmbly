// Salesforce integration (full OAuth slice, supersedes the catalog stub in
// integrations2.js for this provider; that stub is left untouched and the
// coordinator should hide or repoint its Salesforce card at this section).
//
// Connected app client ID/secret and OAuth access/refresh tokens are
// AES-GCM encrypted via deps.encryptCredential (same helper and storage
// pattern as HubSpot/Pipedrive tokens) and are write-only: never returned
// in any response, never logged, never rendered in the UI. Decryption
// reuses deps.v2.decryptText when present, otherwise the identical AES-GCM
// routine from v2.js built on deps.parseEncryptionKey/unb64/dec.
//
// All Salesforce HTTP goes through one injectable wrapper
// (deps.fetchFn || globalThis.fetch) so QA mocks the whole org; there is
// no real Salesforce org in tests. REST base is
// {instance_url}/services/data/v{api_version} with a configurable version.
//
// Routes: /api/integrations/salesforce/* plus the public OAuth callback
// GET /api/integrations/salesforce/oauth/callback (state is a single-use,
// hashed, org-bound CSRF token; PKCE S256 is used for the code exchange).

import { failCode, requireRole, requireWrite } from "./shared.js";

export const DEFAULT_API_VERSION = "62.0";
export const DEFAULT_LOGIN_URL = "https://login.salesforce.com";
export const CALLBACK_PATH = "/api/integrations/salesforce/oauth/callback";
export const OAUTH_SCOPES = "api refresh_token offline_access";

export const DEFAULT_FIELD_MAPPING = {
  contact: { email: "Email", first_name: "FirstName", last_name: "LastName", title: "Title", company: "Account.Name" },
  lead: { email: "Email", first_name: "FirstName", last_name: "LastName", title: "Title", company: "Company" },
  account: { company: "Name", domain: "Website", industry: "Industry" },
  opportunity: { title: "Name", value: "Amount", stage: "StageName", close_date: "CloseDate", company: "Account.Name" },
};

export const DEFAULT_SYNC_SETTINGS = {
  pull_enabled: true,
  push_enabled: true,
  pull_contacts: true,
  pull_leads: true,
  pull_accounts: true,
  pull_opportunities: true,
  push_leads: true,
  push_events: true,
  push_as: "lead",
  auto_sync: false,
  auto_sync_hours: 24,
  lead_source: "Warmbly",
  default_lead_status: "",
  event_lead_status: {},
};

const TABLES = [
  `CREATE TABLE IF NOT EXISTS salesforce_connections (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'not_connected',
    login_url TEXT NOT NULL DEFAULT 'https://login.salesforce.com',
    api_version TEXT NOT NULL DEFAULT '62.0',
    client_id_encrypted TEXT, client_secret_encrypted TEXT,
    access_token_encrypted TEXT, refresh_token_encrypted TEXT,
    instance_url TEXT, sf_org_id TEXT, sf_user_id TEXT, sf_username TEXT,
    token_issued_at TEXT, connected_at TEXT, last_sync_at TEXT, last_error TEXT,
    field_mapping_json TEXT, sync_settings_json TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS salesforce_oauth_states (
    state_hash TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT,
    redirect_uri TEXT NOT NULL, code_verifier_encrypted TEXT,
    expires_at TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS salesforce_sync_logs (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
    direction TEXT NOT NULL, trigger_source TEXT NOT NULL DEFAULT 'manual',
    status TEXT NOT NULL DEFAULT 'running',
    pulled_contacts INTEGER NOT NULL DEFAULT 0, pulled_leads INTEGER NOT NULL DEFAULT 0,
    pulled_accounts INTEGER NOT NULL DEFAULT 0, pulled_opportunities INTEGER NOT NULL DEFAULT 0,
    pushed_leads INTEGER NOT NULL DEFAULT 0, pushed_tasks INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0, errors_json TEXT,
    started_at TEXT NOT NULL, finished_at TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_sf_logs_org ON salesforce_sync_logs(org_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS salesforce_links (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
    warmbly_type TEXT NOT NULL, warmbly_id TEXT NOT NULL,
    sf_object TEXT NOT NULL, sf_id TEXT NOT NULL, email TEXT,
    last_synced_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(org_id, warmbly_type, warmbly_id), UNIQUE(org_id, sf_object, sf_id))`,
  `CREATE INDEX IF NOT EXISTS idx_sf_links_org ON salesforce_links(org_id, sf_object)`,
];

const enc = new TextEncoder();
const decFallback = new TextDecoder();

function b64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function b64url(bytes) {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
export function soqlEscape(value) {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]*(__c|__r)?(\.[A-Za-z][A-Za-z0-9_]*(__c|__r)?)?$/;
export function isSalesforceField(name) {
  return typeof name === "string" && FIELD_RE.test(name.trim());
}
function getPath(record, path) {
  if (!record || !path) return undefined;
  let cur = record;
  for (const part of String(path).split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}
export function mapSalesforcePerson(record, object, mapping) {
  const m = (mapping && mapping[object]) || {};
  const out = { salesforce_id: record?.Id || null, salesforce_object: object };
  for (const [warmblyField, sfField] of Object.entries(m)) {
    const v = getPath(record, sfField);
    if (v != null && v !== "") out[warmblyField] = typeof v === "string" ? v.trim() : v;
  }
  if (out.email) out.email = String(out.email).trim().toLowerCase();
  if (record?.AccountId) out.salesforce_account_id = record.AccountId;
  if (record?.Status) out.salesforce_status = record.Status;
  return out;
}
export function buildLeadPayload(contact, mapping, settings = {}) {
  const m = (mapping && mapping.lead) || DEFAULT_FIELD_MAPPING.lead;
  const payload = {};
  for (const [warmblyField, sfField] of Object.entries(m)) {
    if (!isSalesforceField(sfField) || sfField.includes(".")) continue;
    const v = contact?.[warmblyField];
    if (v != null && v !== "") payload[sfField] = v;
  }
  if (!payload.Email && contact?.email) payload.Email = String(contact.email).trim().toLowerCase();
  if (!payload.LastName) {
    payload.LastName = contact?.last_name || contact?.first_name ||
      String(contact?.email || "lead").split("@")[0] || "Lead";
  }
  if (!payload.Company) {
    payload.Company = contact?.company ||
      (contact?.email ? String(contact.email).split("@")[1] : "") || "Unknown";
  }
  payload.LeadSource = settings.lead_source || "Warmbly";
  if (settings.default_lead_status) payload.Status = settings.default_lead_status;
  return payload;
}
export function buildContactPayload(contact, mapping) {
  const m = (mapping && mapping.contact) || DEFAULT_FIELD_MAPPING.contact;
  const payload = {};
  for (const [warmblyField, sfField] of Object.entries(m)) {
    if (!isSalesforceField(sfField) || sfField.includes(".")) continue;
    const v = contact?.[warmblyField];
    if (v != null && v !== "") payload[sfField] = v;
  }
  if (!payload.Email && contact?.email) payload.Email = String(contact.email).trim().toLowerCase();
  if (!payload.LastName) payload.LastName = contact?.last_name || contact?.first_name || "Lead";
  return payload;
}
export function buildAuthorizeUrl({ loginUrl, clientId, redirectUri, state, codeChallenge }) {
  const u = new URL(String(loginUrl).replace(/\/$/, "") + "/services/oauth2/authorize");
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("scope", OAUTH_SCOPES);
  u.searchParams.set("state", state);
  if (codeChallenge) {
    u.searchParams.set("code_challenge", codeChallenge);
    u.searchParams.set("code_challenge_method", "S256");
  }
  return u.toString();
}
function validSalesforceHost(urlString, { loginOnly = false } = {}) {
  try {
    const u = new URL(urlString);
    if (u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    const ok = loginOnly
      ? ["login.salesforce.com", "test.salesforce.com"].includes(host) || host.endsWith(".my.salesforce.com")
      : host === "salesforce.com" || host.endsWith(".salesforce.com") ||
        host === "force.com" || host.endsWith(".force.com");
    return ok ? u.origin : null;
  } catch { return null; }
}
function sanitizeError(data, status, label = "Salesforce") {
  let msg = "";
  if (Array.isArray(data) && data[0]) msg = data[0].message || data[0].errorCode || "";
  else if (data && typeof data === "object") {
    msg = data.error_description || data.message ||
      (typeof data.error === "string" ? data.error : data.error?.message) || "";
  }
  const clean = String(msg || "").replace(/\s+/g, " ").slice(0, 200);
  return clean ? `${label} request failed (${status}): ${clean}` : `${label} request failed (${status})`;
}
function parseJSON(text, fallback) {
  try { const v = JSON.parse(text || ""); return v && typeof v === "object" ? v : fallback; }
  catch { return fallback; }
}
export function mergeFieldMapping(input) {
  const out = JSON.parse(JSON.stringify(DEFAULT_FIELD_MAPPING));
  if (!input || typeof input !== "object") return out;
  // Flat mapping (integrations2 shape) applies to both people objects.
  const flat = Object.entries(input).filter(([, v]) => typeof v === "string");
  for (const [k, v] of flat) {
    if (isSalesforceField(v)) { out.lead[k] = v.trim(); out.contact[k] = v.trim(); }
  }
  for (const object of Object.keys(out)) {
    const section = input[object];
    if (!section || typeof section !== "object") continue;
    for (const [k, v] of Object.entries(section)) {
      if (v === "" || v == null) { delete out[object][k]; continue; }
      if (typeof v === "string" && isSalesforceField(v)) out[object][k] = v.trim();
    }
  }
  return out;
}
export function mergeSyncSettings(input) {
  const out = { ...DEFAULT_SYNC_SETTINGS, event_lead_status: {} };
  if (!input || typeof input !== "object") return out;
  for (const key of ["pull_enabled", "push_enabled", "pull_contacts", "pull_leads",
    "pull_accounts", "pull_opportunities", "push_leads", "push_events", "auto_sync"]) {
    if (input[key] !== undefined) out[key] = !!input[key];
  }
  if (["lead", "contact"].includes(input.push_as)) out.push_as = input.push_as;
  const hours = parseInt(input.auto_sync_hours, 10);
  if (Number.isFinite(hours)) out.auto_sync_hours = Math.min(168, Math.max(1, hours));
  if (typeof input.lead_source === "string") out.lead_source = input.lead_source.slice(0, 80) || "Warmbly";
  if (typeof input.default_lead_status === "string") out.default_lead_status = input.default_lead_status.slice(0, 80);
  if (input.event_lead_status && typeof input.event_lead_status === "object") {
    for (const [k, v] of Object.entries(input.event_lead_status)) {
      if (typeof v === "string" && v.trim()) out.event_lead_status[k] = v.trim().slice(0, 80);
    }
  }
  return out;
}

export function createSalesforce(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity } = deps;
  const isEmail = deps.isEmail || ((s) => typeof s === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s.trim()));
  const clampInt = deps.clampInt || ((v, d, lo, hi) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  });
  // Single injectable fetch wrapper for every Salesforce HTTP call.
  const fetchFn = () => deps.fetchFn || globalThis.fetch;

  async function encrypt(env, plaintext) {
    if (typeof deps.encryptCredential === "function") return deps.encryptCredential(plaintext, env);
    const raw = deps.parseEncryptionKey ? deps.parseEncryptionKey(env.ENCRYPTION_KEY) : null;
    if (!raw) return null;
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext));
    return b64(iv) + ":" + b64(new Uint8Array(ct));
  }
  async function decrypt(env, stored) {
    if (!stored) return null;
    if (deps.v2 && typeof deps.v2.decryptText === "function") return deps.v2.decryptText(stored, env);
    const raw = deps.parseEncryptionKey ? deps.parseEncryptionKey(env.ENCRYPTION_KEY) : null;
    if (!raw) return null;
    try {
      const [ivB64, ctB64] = String(stored).split(":");
      const unb64 = deps.unb64 || ((s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
      const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(ivB64) }, key, unb64(ctB64));
      return (deps.dec || decFallback).decode(pt);
    } catch { return null; }
  }
  async function sha256Hex(text) {
    if (typeof deps.sha256Hex === "function") return deps.sha256Hex(text);
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  const appOrigin = (env, req) => {
    if (req) { try { return new URL(req.url).origin; } catch {} }
    return String(env.APP_URL || "https://warmbly.talltower100.workers.dev").replace(/\/$/, "");
  };
  const redirectUriFor = (env, req) => appOrigin(env, req) + CALLBACK_PATH;

  async function rowFor(env, orgId) {
    return one(env, `SELECT * FROM salesforce_connections WHERE org_id=?`, orgId).catch(() => null);
  }
  async function ensureRow(env, orgId) {
    let row = await rowFor(env, orgId);
    if (!row) {
      const now = nowISO();
      await run(env, `INSERT INTO salesforce_connections (id, org_id, status, login_url, api_version,
        field_mapping_json, sync_settings_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        uid(), orgId, "not_connected", DEFAULT_LOGIN_URL, DEFAULT_API_VERSION,
        JSON.stringify(DEFAULT_FIELD_MAPPING), JSON.stringify(DEFAULT_SYNC_SETTINGS), now, now);
      row = await rowFor(env, orgId);
    }
    return row;
  }
  const mappingOf = (row) => mergeFieldMapping(parseJSON(row?.field_mapping_json, null));
  const settingsOf = (row) => mergeSyncSettings(parseJSON(row?.sync_settings_json, null));
  function statusOf(row) {
    if (!row) return "not_connected";
    if (row.refresh_token_encrypted || row.access_token_encrypted) {
      return row.status === "error" ? "error" : "connected";
    }
    if (row.client_id_encrypted && row.client_secret_encrypted) return "configured";
    return "not_connected";
  }
  function present(env, req, row) {
    return {
      provider: "salesforce",
      status: statusOf(row),
      has_client_id: !!row?.client_id_encrypted,
      has_client_secret: !!row?.client_secret_encrypted,
      connected: !!(row?.refresh_token_encrypted || row?.access_token_encrypted),
      login_url: row?.login_url || DEFAULT_LOGIN_URL,
      api_version: row?.api_version || DEFAULT_API_VERSION,
      instance_url: row?.instance_url || null,
      sf_org_id: row?.sf_org_id || null,
      sf_username: row?.sf_username || null,
      connected_at: row?.connected_at || null,
      last_sync_at: row?.last_sync_at || null,
      last_error: row?.last_error || null,
      redirect_uri: redirectUriFor(env, req),
      scopes: OAUTH_SCOPES.split(" "),
      field_mapping: mappingOf(row),
      sync_settings: settingsOf(row),
      setup_steps: [
        "In Salesforce Setup, open App Manager and create a Connected App (or External Client App) with OAuth enabled.",
        "Add the callback URL shown here exactly as the Connected App callback URL.",
        "Select OAuth scopes: Manage user data via APIs (api) and Perform requests at any time (refresh_token, offline_access).",
        "Save, then copy the Consumer Key and Consumer Secret into Warmbly below. They are stored encrypted and never shown again.",
        "Select Connect with Salesforce and approve access as a Salesforce admin or API-enabled user.",
      ],
    };
  }
  function guardWrite(auth, { admin = false } = {}) {
    const denied = requireWrite(auth);
    if (denied) return denied;
    if (admin && auth && auth.via !== "api_key") return requireRole(auth, ["owner", "admin"]);
    return null;
  }

  // ---- Salesforce HTTP (single wrapper, timeout, no secret logging) ----
  async function httpRequest(url, init = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetchFn()(url, { ...init, signal: ctrl.signal });
      let data = null;
      try { data = await res.json(); }
      catch { try { const t = await res.text(); data = t ? JSON.parse(t) : null; } catch { data = null; } }
      return { ok: res.status >= 200 && res.status < 300, status: res.status, data };
    } catch {
      return { ok: false, status: 0, data: null, network_error: true };
    } finally { clearTimeout(timer); }
  }
  async function clientCreds(env, row) {
    return {
      clientId: await decrypt(env, row?.client_id_encrypted),
      clientSecret: await decrypt(env, row?.client_secret_encrypted),
    };
  }
  async function storeTokens(env, row, tokenData) {
    const accessEnc = tokenData.access_token ? await encrypt(env, tokenData.access_token) : row.access_token_encrypted;
    const refreshEnc = tokenData.refresh_token ? await encrypt(env, tokenData.refresh_token) : row.refresh_token_encrypted;
    if ((tokenData.access_token && !accessEnc) || (tokenData.refresh_token && !refreshEnc)) return false;
    let sfOrgId = row.sf_org_id || null;
    let sfUserId = row.sf_user_id || null;
    const idMatch = String(tokenData.id || "").match(/\/id\/([^/]+)\/([^/]+)/);
    if (idMatch) { sfOrgId = idMatch[1]; sfUserId = idMatch[2]; }
    await run(env, `UPDATE salesforce_connections SET status='connected',
      access_token_encrypted=?, refresh_token_encrypted=?, instance_url=?,
      sf_org_id=?, sf_user_id=?, token_issued_at=?, connected_at=COALESCE(connected_at, ?),
      last_error=NULL, updated_at=? WHERE id=?`,
      accessEnc, refreshEnc,
      validSalesforceHost(tokenData.instance_url || "") || row.instance_url || null,
      sfOrgId, sfUserId, nowISO(), nowISO(), nowISO(), row.id);
    return true;
  }
  async function refreshAccessToken(env, row) {
    const refreshToken = await decrypt(env, row.refresh_token_encrypted);
    const { clientId, clientSecret } = await clientCreds(env, row);
    if (!refreshToken || !clientId || !clientSecret) return null;
    const body = new URLSearchParams({
      grant_type: "refresh_token", client_id: clientId,
      client_secret: clientSecret, refresh_token: refreshToken,
    });
    const res = await httpRequest(String(row.login_url || DEFAULT_LOGIN_URL).replace(/\/$/, "") + "/services/oauth2/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(),
    });
    if (!res.ok || !res.data?.access_token) return null;
    await storeTokens(env, row, res.data);
    return res.data.access_token;
  }
  // Authenticated REST call with one refresh-and-retry on 401.
  async function sfApi(env, row, method, path, body, retried = false) {
    if (!row?.instance_url) return { ok: false, status: 0, error: "Salesforce is not connected yet. Connect it in Settings, then try again." };
    let accessToken = await decrypt(env, row.access_token_encrypted);
    if (!accessToken && !retried) accessToken = await refreshAccessToken(env, row);
    if (!accessToken) return { ok: false, status: 401, error: "Salesforce session expired. Reconnect Salesforce in Settings." };
    const base = String(row.instance_url).replace(/\/$/, "") +
      `/services/data/v${row.api_version || DEFAULT_API_VERSION}`;
    const url = path.startsWith("http") ? path
      : path.startsWith("/services/") ? String(row.instance_url).replace(/\/$/, "") + path
      : base + (path.startsWith("/") ? path : "/" + path);
    const res = await httpRequest(url, {
      method,
      headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401 && !retried) {
      const fresh = await refreshAccessToken(env, await rowFor(env, row.org_id) || row);
      if (fresh) {
        const nextRow = await rowFor(env, row.org_id) || row;
        return sfApi(env, nextRow, method, path, body, true);
      }
    }
    if (res.network_error) return { ok: false, status: 0, error: "Salesforce could not be reached. Try again in a moment." };
    if (!res.ok) return { ok: false, status: res.status, data: res.data, error: sanitizeError(res.data, res.status) };
    return { ok: true, status: res.status, data: res.data };
  }
  async function soqlQuery(env, row, soql, maxRecords) {
    const records = [];
    let path = "/query?q=" + encodeURIComponent(soql);
    let pages = 0;
    while (path && records.length < maxRecords && pages < 50) {
      const res = await sfApi(env, row, "GET", path);
      if (!res.ok) return { ok: false, error: res.error, records };
      const batch = Array.isArray(res.data?.records) ? res.data.records : [];
      records.push(...batch);
      path = res.data?.done === false && res.data?.nextRecordsUrl ? res.data.nextRecordsUrl : null;
      pages += 1;
    }
    return { ok: true, records: records.slice(0, maxRecords) };
  }
  function selectFields(object, mapping, extra = []) {
    const fields = new Set(["Id", ...extra]);
    for (const sfField of Object.values(mapping[object] || {})) {
      if (isSalesforceField(sfField)) fields.add(sfField);
    }
    return [...fields].join(", ");
  }

  // ---- Links + local upserts ----
  async function upsertLink(env, orgId, warmblyType, warmblyId, sfObject, sfId, email) {
    const now = nowISO();
    await run(env, `INSERT INTO salesforce_links (id, org_id, warmbly_type, warmbly_id, sf_object, sf_id, email, last_synced_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(org_id, warmbly_type, warmbly_id) DO UPDATE SET
        sf_object=excluded.sf_object, sf_id=excluded.sf_id, email=excluded.email,
        last_synced_at=excluded.last_synced_at, updated_at=excluded.updated_at`,
      uid(), orgId, warmblyType, warmblyId, sfObject, sfId, email || null, now, now, now).catch(() => {});
  }
  async function linkFor(env, orgId, warmblyType, warmblyId) {
    return one(env, `SELECT * FROM salesforce_links WHERE org_id=? AND warmbly_type=? AND warmbly_id=?`,
      orgId, warmblyType, warmblyId).catch(() => null);
  }
  async function linkBySf(env, orgId, sfObject, sfId) {
    return one(env, `SELECT * FROM salesforce_links WHERE org_id=? AND sf_object=? AND sf_id=?`,
      orgId, sfObject, sfId).catch(() => null);
  }
  async function upsertContact(env, orgId, person) {
    const email = String(person.email || "").trim().toLowerCase();
    if (!isEmail(email)) return null;
    const existing = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, email).catch(() => null);
    const custom = parseJSON(existing?.custom, {});
    custom.salesforce = {
      object: person.salesforce_object, id: person.salesforce_id,
      account_id: person.salesforce_account_id || custom.salesforce?.account_id || null,
      status: person.salesforce_status || custom.salesforce?.status || null,
      synced_at: nowISO(),
    };
    const now = nowISO();
    if (existing) {
      await run(env, `UPDATE contacts SET
        first_name=COALESCE(NULLIF(?, ''), first_name), last_name=COALESCE(NULLIF(?, ''), last_name),
        company=COALESCE(NULLIF(?, ''), company), title=COALESCE(NULLIF(?, ''), title),
        custom=?, updated_at=? WHERE id=? AND org_id=?`,
        person.first_name || "", person.last_name || "", person.company || "",
        person.title || "", JSON.stringify(custom), now, existing.id, orgId);
      return { id: existing.id, created: false };
    }
    const id = uid();
    await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, custom, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,'active',?,?,?)`,
      id, orgId, email, person.first_name || null, person.last_name || null,
      person.company || null, person.title || null, JSON.stringify(custom), now, now);
    return { id, created: true };
  }

  // ---- Pull ----
  async function pullObject(env, row, object, limit, counts, errors) {
    const mapping = mappingOf(row);
    const sfObject = { contact: "Contact", lead: "Lead", account: "Account", opportunity: "Opportunity" }[object];
    const extra = object === "contact" ? ["AccountId"]
      : object === "lead" ? ["Status", "IsConverted"]
      : object === "opportunity" ? ["AccountId", "IsClosed", "IsWon"] : [];
    let where = "";
    if (object === "contact" || object === "lead") where = " WHERE Email != null";
    if (object === "lead") where += " AND IsConverted = false";
    const soql = `SELECT ${selectFields(object, mapping, extra)} FROM ${sfObject}${where} ORDER BY LastModifiedDate DESC LIMIT ${limit}`;
    const res = await soqlQuery(env, row, soql, limit);
    if (!res.ok) { errors.push(`${sfObject} pull: ${res.error}`); return; }
    for (const record of res.records) {
      try {
        if (object === "contact" || object === "lead") {
          const person = mapSalesforcePerson(record, object, mapping);
          const saved = await upsertContact(env, row.org_id, person);
          if (!saved) { counts.skipped += 1; continue; }
          await upsertLink(env, row.org_id, "contact", saved.id, sfObject, record.Id, person.email);
          counts[object === "contact" ? "pulled_contacts" : "pulled_leads"] += 1;
        } else if (object === "account") {
          // Warmbly has no companies table; the link records the account and
          // contact pulls carry the account name as the contact company.
          await upsertLink(env, row.org_id, "account", record.Id, "Account", record.Id, null);
          counts.pulled_accounts += 1;
        } else if (object === "opportunity") {
          const m = mapping.opportunity;
          const title = getPath(record, m.title) || "Salesforce opportunity";
          const amount = Number(getPath(record, m.value)) || 0;
          const status = record.IsClosed ? (record.IsWon ? "won" : "lost") : "open";
          const company = getPath(record, m.company) || null;
          const closeDate = getPath(record, m.close_date) || null;
          const link = await linkBySf(env, row.org_id, "Opportunity", record.Id);
          const now = nowISO();
          let dealId = link?.warmbly_id;
          if (dealId) {
            await run(env, `UPDATE deals SET title=?, company=?, value_cents=?, status=?, expected_close=?, updated_at=?
              WHERE id=? AND org_id=?`,
              String(title).slice(0, 200), company, Math.round(amount * 100), status, closeDate, now, dealId, row.org_id);
          } else {
            dealId = uid();
            await run(env, `INSERT INTO deals (id, org_id, title, company, value_cents, status, expected_close, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?)`,
              dealId, row.org_id, String(title).slice(0, 200), company,
              Math.round(amount * 100), status, closeDate, now, now);
          }
          await upsertLink(env, row.org_id, "deal", dealId, "Opportunity", record.Id, null);
          counts.pulled_opportunities += 1;
        }
      } catch {
        counts.skipped += 1;
        if (errors.length < 20) errors.push(`${sfObject} ${record.Id || ""} could not be saved in Warmbly.`);
      }
    }
  }

  // ---- Push ----
  async function pushPerson(env, row, contact) {
    const mapping = mappingOf(row);
    const settings = settingsOf(row);
    const sfObject = settings.push_as === "contact" ? "Contact" : "Lead";
    const payload = sfObject === "Lead"
      ? buildLeadPayload(contact, mapping, settings)
      : buildContactPayload(contact, mapping);
    const email = String(contact.email || "").trim().toLowerCase();
    let sfId = null;
    const link = contact.id ? await linkFor(env, row.org_id, "contact", contact.id) : null;
    if (link && link.sf_object === sfObject) sfId = link.sf_id;
    if (!sfId && email) {
      const found = await soqlQuery(env, row,
        `SELECT Id FROM ${sfObject} WHERE Email = '${soqlEscape(email)}' LIMIT 1`, 1);
      if (found.ok && found.records[0]?.Id) sfId = found.records[0].Id;
    }
    let res;
    if (sfId) {
      res = await sfApi(env, row, "PATCH", `/sobjects/${sfObject}/${encodeURIComponent(sfId)}`, payload);
      if (!res.ok && res.status === 404) {
        sfId = null;
        res = await sfApi(env, row, "POST", `/sobjects/${sfObject}`, payload);
      }
    } else {
      res = await sfApi(env, row, "POST", `/sobjects/${sfObject}`, payload);
    }
    if (!res.ok) return { ok: false, error: res.error, payload };
    const savedId = sfId || res.data?.id || null;
    if (contact.id && savedId) await upsertLink(env, row.org_id, "contact", contact.id, sfObject, savedId, email);
    return { ok: true, sf_object: sfObject, sf_id: savedId, created: !sfId, payload };
  }
  const EVENT_LABELS = {
    "email.replied": "Replied to a Warmbly campaign",
    "email.positive_reply": "Positive reply in Warmbly",
    "lead.interested": "Marked interested in Warmbly",
    "lead.meeting_booked": "Meeting booked from Warmbly",
    "lead.meeting_completed": "Meeting completed from Warmbly",
    reply: "Replied to a Warmbly campaign",
    interested: "Marked interested in Warmbly",
    meeting_booked: "Meeting booked from Warmbly",
  };
  async function pushEvent(env, row, event, contact, detail = {}) {
    const settings = settingsOf(row);
    if (!settings.push_events) return { ok: false, skipped: true, error: "Event push is turned off in Salesforce sync settings." };
    const person = await pushPerson(env, row, contact);
    if (!person.ok) return person;
    const label = EVENT_LABELS[event] || "Warmbly activity";
    const who = [contact.first_name, contact.last_name].filter(Boolean).join(" ") || contact.email;
    const lines = [`${label}: ${who} (${contact.email}).`];
    if (detail.campaign_name) lines.push(`Campaign: ${String(detail.campaign_name).slice(0, 120)}`);
    if (detail.subject) lines.push(`Subject: ${String(detail.subject).slice(0, 200)}`);
    if (detail.snippet) lines.push(String(detail.snippet).slice(0, 500));
    const task = {
      Subject: `${label} - ${who}`.slice(0, 255),
      Description: lines.join("\n"),
      Status: event.includes("meeting_booked") || event.includes("meeting_completed") ? "Completed" : "Not Started",
      Priority: event.includes("interested") || event.includes("meeting") ? "High" : "Normal",
      ActivityDate: nowISO().slice(0, 10),
    };
    if (person.sf_id) task.WhoId = person.sf_id;
    const res = await sfApi(env, row, "POST", "/sobjects/Task", task);
    if (!res.ok) return { ok: false, error: res.error, sf_object: person.sf_object, sf_id: person.sf_id };
    const wantedStatus = settings.event_lead_status?.[event];
    if (wantedStatus && person.sf_object === "Lead" && person.sf_id) {
      await sfApi(env, row, "PATCH", `/sobjects/Lead/${encodeURIComponent(person.sf_id)}`, { Status: wantedStatus });
    }
    return { ok: true, sf_object: person.sf_object, sf_id: person.sf_id, task_id: res.data?.id || null };
  }
  async function resolveContact(env, orgId, input) {
    if (input?.contact_id) {
      const c = await one(env, `SELECT * FROM contacts WHERE org_id=? AND id=?`, orgId, input.contact_id).catch(() => null);
      if (c) return c;
    }
    const email = String(input?.email || input?.contact?.email || input?.contact_email || "").trim().toLowerCase();
    if (email && isEmail(email)) {
      const c = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, email).catch(() => null);
      if (c) return c;
      return { id: null, email, first_name: input?.first_name || input?.contact?.first_name || null,
        last_name: input?.last_name || input?.contact?.last_name || null,
        company: input?.company || input?.contact?.company || null,
        title: input?.title || input?.contact?.title || null };
    }
    if (input?.contact && isEmail(input.contact.email || "")) return { id: null, ...input.contact };
    return null;
  }

  // ---- Sync runner with log ----
  async function runSync(env, row, { direction = "both", objects = null, limit = 500, trigger = "manual" } = {}) {
    const settings = settingsOf(row);
    const counts = { pulled_contacts: 0, pulled_leads: 0, pulled_accounts: 0,
      pulled_opportunities: 0, pushed_leads: 0, pushed_tasks: 0, skipped: 0 };
    const errors = [];
    const logId = uid();
    const started = nowISO();
    await run(env, `INSERT INTO salesforce_sync_logs (id, org_id, direction, trigger_source, status, started_at, created_at)
      VALUES (?,?,?,?, 'running', ?, ?)`, logId, row.org_id, direction, trigger, started, started);
    const wantPull = (direction === "pull" || direction === "both") && settings.pull_enabled;
    const wantPush = (direction === "push" || direction === "both") && settings.push_enabled;
    if (direction !== "push" && !settings.pull_enabled) errors.push("Pull is turned off in Salesforce sync settings.");
    if (direction !== "pull" && !settings.push_enabled) errors.push("Push is turned off in Salesforce sync settings.");
    if (wantPull) {
      const wanted = objects && objects.length ? objects
        : [["account", "pull_accounts"], ["contact", "pull_contacts"],
           ["lead", "pull_leads"], ["opportunity", "pull_opportunities"]]
            .filter(([, key]) => settings[key]).map(([object]) => object);
      for (const object of wanted) {
        if (["contact", "lead", "account", "opportunity"].includes(object)) {
          await pullObject(env, row, object, limit, counts, errors);
        }
      }
    }
    if (wantPush && settings.push_leads) {
      const contacts = await all(env,
        `SELECT id, email, first_name, last_name, company, title, status FROM contacts
         WHERE org_id=? ORDER BY updated_at DESC LIMIT ?`, row.org_id, Math.min(limit, 200)).catch(() => []);
      for (const contact of contacts) {
        const res = await pushPerson(env, row, contact);
        if (res.ok) counts.pushed_leads += 1;
        else {
          counts.skipped += 1;
          if (errors.length < 20) errors.push(`Push ${contact.email}: ${res.error}`);
        }
      }
    }
    const moved = counts.pulled_contacts + counts.pulled_leads + counts.pulled_accounts +
      counts.pulled_opportunities + counts.pushed_leads + counts.pushed_tasks;
    const status = errors.length === 0 ? "success" : moved > 0 ? "partial" : "failed";
    await run(env, `UPDATE salesforce_sync_logs SET status=?, pulled_contacts=?, pulled_leads=?,
      pulled_accounts=?, pulled_opportunities=?, pushed_leads=?, pushed_tasks=?, skipped=?,
      errors_json=?, finished_at=? WHERE id=?`,
      status, counts.pulled_contacts, counts.pulled_leads, counts.pulled_accounts,
      counts.pulled_opportunities, counts.pushed_leads, counts.pushed_tasks, counts.skipped,
      JSON.stringify(errors.slice(0, 20)), nowISO(), logId);
    await run(env, `UPDATE salesforce_connections SET last_sync_at=?, last_error=?, updated_at=? WHERE id=?`,
      nowISO(), status === "success" ? null : errors[0] || null, nowISO(), row.id).catch(() => {});
    if (logActivity) await logActivity(env, row.org_id, "salesforce_sync", "integration", "salesforce", status);
    return { id: logId, direction, status, ...counts, errors: errors.slice(0, 20) };
  }
  function requireConnected(row) {
    if (!row || !(row.refresh_token_encrypted || row.access_token_encrypted) || !row.instance_url) {
      return failCode("Salesforce is not connected. Save your connected app details, then select Connect with Salesforce.", 503, "salesforce_not_connected");
    }
    return null;
  }

  // ---- Public OAuth callback ----
  async function publicRoutes(req, env, url, seg) {
    if (!(seg[0] === "api" && seg[1] === "integrations" && seg[2] === "salesforce" &&
          seg[3] === "oauth" && seg[4] === "callback")) return null;
    const wantsJson = url.searchParams.get("format") === "json";
    const finish = (ok, message, orgId) => {
      if (wantsJson) return json({ connected: ok, message, org_id: orgId || null }, ok ? 200 : 400);
      const target = appOrigin(env, req) + "/?section=salesforce&salesforce=" +
        (ok ? "connected" : "error&message=" + encodeURIComponent(message.slice(0, 160)));
      return new Response(null, { status: 302, headers: { location: target } });
    };
    const sfError = url.searchParams.get("error");
    if (sfError) return finish(false, "Salesforce did not approve the connection. Try connecting again.");
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    if (!code || !state) return finish(false, "The Salesforce callback was missing its code or state. Start the connection again.");
    const stateHash = await sha256Hex(state);
    const stateRow = await one(env, `SELECT * FROM salesforce_oauth_states WHERE state_hash=?`, stateHash).catch(() => null);
    if (stateRow) await run(env, `DELETE FROM salesforce_oauth_states WHERE state_hash=?`, stateHash).catch(() => {});
    if (!stateRow || stateRow.expires_at < nowISO()) {
      return finish(false, "This Salesforce connection link expired or was already used. Start the connection again.");
    }
    const row = await rowFor(env, stateRow.org_id);
    if (!row) return finish(false, "The workspace for this connection no longer exists.");
    const { clientId, clientSecret } = await clientCreds(env, row);
    const verifier = await decrypt(env, stateRow.code_verifier_encrypted);
    if (!clientId || !clientSecret) return finish(false, "Connected app details are missing. Save them, then connect again.", row.org_id);
    const body = new URLSearchParams({
      grant_type: "authorization_code", code, client_id: clientId,
      client_secret: clientSecret, redirect_uri: stateRow.redirect_uri,
    });
    if (verifier) body.set("code_verifier", verifier);
    const res = await httpRequest(String(row.login_url || DEFAULT_LOGIN_URL).replace(/\/$/, "") + "/services/oauth2/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(),
    });
    if (!res.ok || !res.data?.access_token || !validSalesforceHost(res.data.instance_url || "")) {
      const message = res.network_error
        ? "Salesforce could not be reached. Try connecting again."
        : "Salesforce rejected the connection. Check the connected app callback URL and scopes, then try again.";
      await run(env, `UPDATE salesforce_connections SET last_error=?, updated_at=? WHERE id=?`,
        message, nowISO(), row.id).catch(() => {});
      return finish(false, message, row.org_id);
    }
    if (!(await storeTokens(env, row, res.data))) {
      return finish(false, "Server is not configured: ENCRYPTION_KEY is missing, so Salesforce tokens cannot be stored.", row.org_id);
    }
    // Best effort identity lookup for the status card. Never blocks connect.
    if (res.data.id) {
      const identity = await httpRequest(res.data.id, {
        headers: { authorization: "Bearer " + res.data.access_token },
      });
      const username = identity.data?.username || identity.data?.display_name;
      if (identity.ok && username) {
        await run(env, `UPDATE salesforce_connections SET sf_username=?, updated_at=? WHERE id=?`,
          String(username).slice(0, 200), nowISO(), row.id).catch(() => {});
      }
    }
    if (logActivity) await logActivity(env, row.org_id, "salesforce_connected", "integration", "salesforce", "connected");
    return finish(true, "Salesforce connected.", row.org_id);
  }

  // ---- Authenticated routes ----
  async function routes(req, env, url, seg, auth) {
    if (!(seg[0] === "api" && seg[1] === "integrations" && seg[2] === "salesforce")) return null;
    const method = req.method;
    const sub = seg[3] || "";
    const row = await rowFor(env, auth.org_id);

    if (!sub && method === "GET") return json(present(env, req, row));
    if (sub === "status" && method === "GET") return json(present(env, req, row));

    if (!sub && method === "PUT") {
      const denied = guardWrite(auth, { admin: true });
      if (denied) return denied;
      const d = await bodyJSON(req);
      const current = await ensureRow(env, auth.org_id);
      let loginUrl = current.login_url || DEFAULT_LOGIN_URL;
      if (d.login_url !== undefined && String(d.login_url).trim() !== "") {
        const valid = validSalesforceHost(String(d.login_url).trim(), { loginOnly: true });
        if (!valid) return fail("Login URL must be https://login.salesforce.com, https://test.salesforce.com, or your My Domain login URL.");
        loginUrl = valid;
      }
      let apiVersion = current.api_version || DEFAULT_API_VERSION;
      if (d.api_version !== undefined && String(d.api_version).trim() !== "") {
        const v = String(d.api_version).trim().replace(/^v/i, "");
        if (!/^\d{2}\.0$/.test(v)) return fail("API version must look like 62.0.");
        apiVersion = v;
      }
      let clientIdEnc = current.client_id_encrypted;
      let clientSecretEnc = current.client_secret_encrypted;
      if (d.client_id != null && String(d.client_id).trim() !== "") {
        clientIdEnc = await encrypt(env, String(d.client_id).trim());
        if (!clientIdEnc) return failCode("Server is not configured: ENCRYPTION_KEY is missing, so credentials cannot be stored.", 503, "encryption_not_configured");
      }
      if (d.client_secret != null && String(d.client_secret).trim() !== "") {
        clientSecretEnc = await encrypt(env, String(d.client_secret).trim());
        if (!clientSecretEnc) return failCode("Server is not configured: ENCRYPTION_KEY is missing, so credentials cannot be stored.", 503, "encryption_not_configured");
      }
      const mapping = d.field_mapping ? mergeFieldMapping(d.field_mapping) : mappingOf(current);
      const settings = d.sync_settings ? mergeSyncSettings({ ...settingsOf(current), ...d.sync_settings }) : settingsOf(current);
      const nextStatus = current.refresh_token_encrypted || current.access_token_encrypted
        ? current.status : clientIdEnc && clientSecretEnc ? "configured" : "not_connected";
      await run(env, `UPDATE salesforce_connections SET status=?, login_url=?, api_version=?,
        client_id_encrypted=?, client_secret_encrypted=?, field_mapping_json=?, sync_settings_json=?,
        last_error=NULL, updated_at=? WHERE id=?`,
        nextStatus, loginUrl, apiVersion, clientIdEnc, clientSecretEnc,
        JSON.stringify(mapping), JSON.stringify(settings), nowISO(), current.id);
      if (logActivity) await logActivity(env, auth.org_id, "salesforce_configured", "integration", "salesforce", "settings saved");
      return json(present(env, req, await rowFor(env, auth.org_id)));
    }

    if (sub === "oauth" && seg[4] === "start" && method === "POST") {
      const denied = guardWrite(auth, { admin: true });
      if (denied) return denied;
      if (!row?.client_id_encrypted || !row?.client_secret_encrypted) {
        return failCode("Save your Salesforce connected app Consumer Key and Consumer Secret first.", 503, "salesforce_not_configured");
      }
      const { clientId } = await clientCreds(env, row);
      if (!clientId) return failCode("Stored Salesforce credentials could not be read. Save them again.", 503, "salesforce_not_configured");
      const state = randomToken(32);
      const verifier = randomToken(48);
      const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
      const verifierEnc = await encrypt(env, verifier);
      if (!verifierEnc) return failCode("Server is not configured: ENCRYPTION_KEY is missing, so OAuth cannot start.", 503, "encryption_not_configured");
      const redirectUri = redirectUriFor(env, req);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      await run(env, `DELETE FROM salesforce_oauth_states WHERE org_id=? AND expires_at<?`, auth.org_id, nowISO()).catch(() => {});
      await run(env, `INSERT INTO salesforce_oauth_states (state_hash, org_id, user_id, redirect_uri, code_verifier_encrypted, expires_at, created_at)
        VALUES (?,?,?,?,?,?,?)`,
        await sha256Hex(state), auth.org_id, auth.user_id || null, redirectUri, verifierEnc, expiresAt, nowISO());
      return json({
        authorize_url: buildAuthorizeUrl({
          loginUrl: row.login_url || DEFAULT_LOGIN_URL, clientId, redirectUri, state, codeChallenge: challenge,
        }),
        redirect_uri: redirectUri, expires_at: expiresAt,
      });
    }

    if ((sub === "disconnect" && method === "POST") || (!sub && method === "DELETE")) {
      const denied = guardWrite(auth, { admin: true });
      if (denied) return denied;
      if (!row) return json({ provider: "salesforce", status: "not_connected", disconnected: true, revoked: false });
      let revoked = false;
      const token = (await decrypt(env, row.refresh_token_encrypted)) ||
        (await decrypt(env, row.access_token_encrypted));
      if (token) {
        const { clientId, clientSecret } = await clientCreds(env, row);
        const body = new URLSearchParams({ token });
        if (clientId) body.set("client_id", clientId);
        if (clientSecret) body.set("client_secret", clientSecret);
        const host = validSalesforceHost(row.instance_url || "") || row.login_url || DEFAULT_LOGIN_URL;
        const res = await httpRequest(String(host).replace(/\/$/, "") + "/services/oauth2/revoke", {
          method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(),
        });
        revoked = res.ok;
      }
      await run(env, `UPDATE salesforce_connections SET status=?, access_token_encrypted=NULL,
        refresh_token_encrypted=NULL, instance_url=NULL, sf_org_id=NULL, sf_user_id=NULL,
        sf_username=NULL, token_issued_at=NULL, connected_at=NULL, last_error=NULL, updated_at=? WHERE id=?`,
        row.client_id_encrypted && row.client_secret_encrypted ? "configured" : "not_connected",
        nowISO(), row.id);
      await run(env, `DELETE FROM salesforce_oauth_states WHERE org_id=?`, auth.org_id).catch(() => {});
      if (logActivity) await logActivity(env, auth.org_id, "salesforce_disconnected", "integration", "salesforce", revoked ? "revoked" : "local only");
      return json({ provider: "salesforce", status: statusOf(await rowFor(env, auth.org_id)), disconnected: true, revoked });
    }

    if (sub === "test" && method === "POST") {
      const denied = guardWrite(auth);
      if (denied) return denied;
      const gate = requireConnected(row);
      if (gate) return gate;
      const res = await sfApi(env, row, "GET", "/query?q=" + encodeURIComponent("SELECT Id, Name FROM Organization LIMIT 1"));
      if (!res.ok) {
        await run(env, `UPDATE salesforce_connections SET status='error', last_error=?, updated_at=? WHERE id=?`,
          res.error, nowISO(), row.id).catch(() => {});
        return failCode(res.error, 502, "salesforce_test_failed");
      }
      await run(env, `UPDATE salesforce_connections SET status='connected', last_error=NULL, updated_at=? WHERE id=?`,
        nowISO(), row.id).catch(() => {});
      return json({ provider: "salesforce", ok: true, instance_url: row.instance_url,
        organization: res.data?.records?.[0]?.Name || null });
    }

    if (sub === "field-mapping" && method === "GET") {
      return json({ provider: "salesforce", field_mapping: mappingOf(row), defaults: DEFAULT_FIELD_MAPPING });
    }
    if (sub === "field-mapping" && method === "PUT") {
      const denied = guardWrite(auth, { admin: true });
      if (denied) return denied;
      const d = await bodyJSON(req);
      if (!d.field_mapping || typeof d.field_mapping !== "object") return fail("field_mapping object is required");
      const current = await ensureRow(env, auth.org_id);
      const mapping = mergeFieldMapping(d.field_mapping);
      await run(env, `UPDATE salesforce_connections SET field_mapping_json=?, updated_at=? WHERE id=?`,
        JSON.stringify(mapping), nowISO(), current.id);
      return json({ provider: "salesforce", field_mapping: mapping });
    }
    if (sub === "sync-settings" && method === "GET") {
      return json({ provider: "salesforce", sync_settings: settingsOf(row), defaults: DEFAULT_SYNC_SETTINGS });
    }
    if (sub === "sync-settings" && method === "PUT") {
      const denied = guardWrite(auth, { admin: true });
      if (denied) return denied;
      const d = await bodyJSON(req);
      const input = d.sync_settings && typeof d.sync_settings === "object" ? d.sync_settings : d;
      const current = await ensureRow(env, auth.org_id);
      const settings = mergeSyncSettings({ ...settingsOf(current), ...input });
      await run(env, `UPDATE salesforce_connections SET sync_settings_json=?, updated_at=? WHERE id=?`,
        JSON.stringify(settings), nowISO(), current.id);
      return json({ provider: "salesforce", sync_settings: settings });
    }

    if (sub === "sync" && method === "POST") {
      const denied = guardWrite(auth, { admin: true });
      if (denied) return denied;
      const gate = requireConnected(row);
      if (gate) return gate;
      const d = await bodyJSON(req);
      const direction = ["pull", "push", "both"].includes(d.direction) ? d.direction : "both";
      const objects = Array.isArray(d.objects)
        ? d.objects.filter((o) => ["contact", "lead", "account", "opportunity"].includes(o)) : null;
      const result = await runSync(env, row, {
        direction, objects, limit: clampInt(d.limit, 500, 1, 2000), trigger: "manual",
      });
      // Always 200: the run outcome (success, partial, failed) is in the body
      // and the sync log, so the UI can show counts and errors either way.
      return json({ provider: "salesforce", sync: result });
    }

    if (sub === "push" && method === "POST") {
      const denied = guardWrite(auth);
      if (denied) return denied;
      const gate = requireConnected(row);
      if (gate) return gate;
      if (!settingsOf(row).push_enabled) return failCode("Push is turned off in Salesforce sync settings.", 409, "salesforce_push_disabled");
      const d = await bodyJSON(req);
      const contact = await resolveContact(env, auth.org_id, d);
      if (!contact) return fail("Provide a contact_id or a valid email to push to Salesforce.");
      const result = d.event
        ? await pushEvent(env, row, String(d.event), contact, d)
        : await pushPerson(env, row, contact);
      if (!result.ok) return failCode(result.error || "Salesforce push failed.", 502, "salesforce_push_failed");
      return json({ provider: "salesforce", ...result, payload: undefined });
    }

    if (sub === "events" && method === "POST") {
      const denied = guardWrite(auth);
      if (denied) return denied;
      const gate = requireConnected(row);
      if (gate) return gate;
      const d = await bodyJSON(req);
      const event = String(d.event || "email.replied");
      const contact = await resolveContact(env, auth.org_id, d);
      if (!contact) return fail("Provide a contact_id or a valid email for this Salesforce event.");
      const result = await pushEvent(env, row, event, contact, d);
      if (!result.ok) {
        return failCode(result.error || "Salesforce event push failed.",
          result.skipped ? 409 : 502, "salesforce_event_failed");
      }
      return json({ provider: "salesforce", event, ...result });
    }

    if (sub === "sync-logs" && method === "GET") {
      const limit = clampInt(url.searchParams.get("limit"), 25, 1, 100);
      const rows = await all(env, `SELECT * FROM salesforce_sync_logs WHERE org_id=? ORDER BY created_at DESC LIMIT ?`,
        auth.org_id, limit).catch(() => []);
      return json({ logs: rows.map((r) => ({ ...r, errors: parseJSON(r.errors_json, []) , errors_json: undefined })) });
    }
    if (sub === "links" && method === "GET") {
      const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);
      const rows = await all(env, `SELECT warmbly_type, warmbly_id, sf_object, sf_id, email, last_synced_at
        FROM salesforce_links WHERE org_id=? ORDER BY updated_at DESC LIMIT ?`, auth.org_id, limit).catch(() => []);
      return json({ links: rows });
    }
    return null;
  }

  async function onEvent(event, env, ctx = {}) {
    const orgId = ctx.org_id || ctx.workspace_org_id;
    if (!orgId) return null;
    const row = await rowFor(env, orgId);
    if (!row || requireConnected(row)) return null;
    const contact = await resolveContact(env, orgId, ctx);
    if (!contact) return null;
    return pushEvent(env, row, event, contact, ctx);
  }
  const hooks = {
    "email.replied": (env, ctx) => onEvent("email.replied", env, ctx),
    "email.positive_reply": (env, ctx) => onEvent("email.positive_reply", env, ctx),
    "lead.interested": (env, ctx) => onEvent("lead.interested", env, ctx),
    "lead.meeting_booked": (env, ctx) => onEvent("lead.meeting_booked", env, ctx),
    "lead.meeting_completed": (env, ctx) => onEvent("lead.meeting_completed", env, ctx),
  };

  async function cron(env) {
    const rows = await all(env, `SELECT * FROM salesforce_connections
      WHERE refresh_token_encrypted IS NOT NULL AND instance_url IS NOT NULL`).catch(() => []);
    for (const row of rows) {
      const settings = settingsOf(row);
      if (!settings.auto_sync) continue;
      const last = row.last_sync_at ? Date.parse(row.last_sync_at) : 0;
      if (Date.now() - last < settings.auto_sync_hours * 3600000) continue;
      await runSync(env, row, { direction: "both", limit: 500, trigger: "scheduled" }).catch(() => {});
    }
  }

  const ui = `<script>
(function () {
  if (!window.registerSection) return;
  var sfState = null;
  function sfLoad() {
    loading("Salesforce");
    Promise.all([
      api("/api/integrations/salesforce"),
      api("/api/integrations/salesforce/sync-logs?limit=10").catch(function () { return { logs: [] }; })
    ]).then(function (r) {
      sfState = r[0] || {};
      sfRender((r[1] && r[1].logs) || []);
    }).catch(function (e) {
      shell(head("Salesforce", "Something needs attention") + '<div class="error">' + esc(e.message || e) + "</div>");
    });
  }
  function sfRender(logs) {
    var s = sfState || {};
    var params = new URLSearchParams(location.search);
    var notice = "";
    if (params.get("salesforce") === "connected") notice = '<div class="notice">Salesforce connected. Run a sync when you are ready.</div>';
    if (params.get("salesforce") === "error") notice = '<div class="error">' + esc(params.get("message") || "Salesforce connection did not finish. Try again.") + "</div>";
    var statusText = { connected: "Connected", configured: "Ready to connect", error: "Needs attention", not_connected: "Not connected" }[s.status] || s.status;
    var steps = (s.setup_steps || []).map(function (step, i) {
      return "<li style=\\"margin-bottom:6px;overflow-wrap:anywhere\\">" + esc(step) + "</li>";
    }).join("");
    var sync = s.sync_settings || {};
    var direction = "Pull " + (sync.pull_enabled ? "on" : "off") + ", push " + (sync.push_enabled ? "on" : "off")
      + ", events " + (sync.push_events ? "on" : "off") + ", push as " + esc(sync.push_as || "lead") + "s";
    var rows = logs.map(function (log) {
      var counts = "Pulled " + (log.pulled_contacts + log.pulled_leads + log.pulled_accounts + log.pulled_opportunities)
        + ", pushed " + (log.pushed_leads + log.pushed_tasks) + ", skipped " + log.skipped;
      var errors = (log.errors || []).join(" ");
      return "<tr><td>" + esc(String(log.direction || "").replace(/_/g, " ")) + "<div class=\\"muted\\">" + esc(log.trigger_source || "") + "</div></td>"
        + "<td>" + badge(String(log.status || "").replace(/_/g, " "), log.status === "success" ? "badge-green" : log.status === "partial" ? "badge-amber" : "badge-red") + "</td>"
        + "<td style=\\"overflow-wrap:anywhere\\">" + esc(counts) + (errors ? '<div class="muted">' + esc(errors) + "</div>" : "") + "</td>"
        + "<td class=\\"muted\\">" + esc(log.finished_at ? new Date(log.finished_at).toLocaleString() : "Running") + "</td></tr>";
    });
    shell(head("Salesforce", "Connect Salesforce to sync contacts, leads, accounts and opportunities with Warmbly. Credentials are encrypted, write-only and never shown again.",
        '<button class="btn-ghost" onclick="sfTest()">Test connection</button> <button class="btn" onclick="sfSync()">Sync now</button>')
      + notice
      + '<div class="card"><div class="row"><h2 style="margin:0">Connection</h2><span class="spacer"></span>'
      + badge(statusText, s.status === "connected" ? "badge-green" : s.status === "error" ? "badge-red" : "badge-gray") + "</div>"
      + '<div class="kv"><span class="muted">Salesforce org</span><span style="overflow-wrap:anywhere">' + esc(s.instance_url || "Not connected yet") + "</span></div>"
      + '<div class="kv"><span class="muted">Connected user</span><span>' + esc(s.sf_username || "Not connected yet") + "</span></div>"
      + '<div class="kv"><span class="muted">Connected app</span><span>' + (s.has_client_id && s.has_client_secret ? "Consumer Key and Secret saved" : "Not saved yet") + "</span></div>"
      + '<div class="kv"><span class="muted">Last sync</span><span>' + esc(s.last_sync_at ? new Date(s.last_sync_at).toLocaleString() : "Never") + "</span></div>"
      + '<div class="kv"><span class="muted">Sync direction</span><span>' + direction + "</span></div>"
      + (s.last_error ? '<p class="muted" style="overflow-wrap:anywhere">Last error: ' + esc(s.last_error) + "</p>" : "")
      + '<div class="row" style="margin-top:14px;flex-wrap:wrap">'
      + '<button class="btn" onclick="sfConnect()">' + (s.connected ? "Reconnect with Salesforce" : "Connect with Salesforce") + "</button>"
      + '<button class="btn-ghost" onclick="sfCredentials()">Connected app settings</button>'
      + '<button class="btn-ghost" onclick="sfSyncSettings()">Sync settings</button>'
      + '<button class="btn-ghost" onclick="sfMapping()">Field mapping</button>'
      + (s.connected ? '<button class="btn-danger" onclick="sfDisconnect()">Disconnect</button>' : "")
      + "</div></div>"
      + '<div class="card"><h2 style="margin-top:0">Connected app setup</h2>'
      + '<p class="muted">Add this exact callback URL to your Salesforce Connected App. It must match character for character.</p>'
      + '<p style="overflow-wrap:anywhere;word-break:break-all"><strong>' + esc(s.redirect_uri || "") + "</strong></p>"
      + "<ol style=\\"padding-left:20px\\">" + steps + "</ol></div>"
      + "<h2 class=\\"section-title\\">Sync history</h2>"
      + table(["Direction", "Status", "Result", "Finished"], rows,
          { title: "No syncs yet", desc: "Connect Salesforce, then select Sync now. Each run and any errors will appear here." }));
  }
  window.sfCredentials = function () {
    var s = sfState || {};
    openForm("Salesforce connected app", [
      { name: "client_id", label: "Consumer Key (client ID)", type: "password", autocomplete: "new-password",
        placeholder: s.has_client_id ? "Saved, leave blank to keep" : "Paste the Consumer Key",
        help: "Stored encrypted and never shown again. Leave blank to keep the saved value." },
      { name: "client_secret", label: "Consumer Secret (client secret)", type: "password", autocomplete: "new-password",
        placeholder: s.has_client_secret ? "Saved, leave blank to keep" : "Paste the Consumer Secret",
        help: "Stored encrypted and never shown again. Leave blank to keep the saved value." },
      { name: "login_url", label: "Login URL", type: "select", value: s.login_url || "https://login.salesforce.com",
        options: [["https://login.salesforce.com", "Production (login.salesforce.com)"],
          ["https://test.salesforce.com", "Sandbox (test.salesforce.com)"]] },
      { name: "api_version", label: "Salesforce API version", value: s.api_version || "62.0",
        help: "For example 62.0. Leave as is unless your org needs a different version." }
    ], function (d) {
      return api("/api/integrations/salesforce", { method: "PUT", body: d })
        .then(function () { toast("Salesforce connected app settings saved.", "success"); });
    }, "Save settings");
  };
  window.sfConnect = function () {
    api("/api/integrations/salesforce/oauth/start", { method: "POST", body: {} })
      .then(function (r) { location.href = r.authorize_url; })
      .catch(function (e) { toast(e.message || e, "error"); });
  };
  window.sfTest = function () {
    api("/api/integrations/salesforce/test", { method: "POST", body: {} })
      .then(function (r) { toast("Salesforce connection works" + (r.organization ? " for " + r.organization : "") + ".", "success"); render(); })
      .catch(function (e) { toast(e.message || e, "error"); });
  };
  window.sfSync = function () {
    openForm("Sync with Salesforce", [
      { name: "direction", label: "Direction", type: "select", value: "both",
        options: [["both", "Pull and push"], ["pull", "Pull from Salesforce only"], ["push", "Push to Salesforce only"]] },
      { name: "limit", label: "Maximum records per object", type: "number", value: 500 }
    ], function (d) {
      toast("Syncing with Salesforce. This can take a moment.");
      return api("/api/integrations/salesforce/sync", { method: "POST", body: d })
        .then(function (r) {
          var sync = r.sync || {};
          toast("Salesforce sync " + sync.status + ". Pulled " + (sync.pulled_contacts + sync.pulled_leads + sync.pulled_accounts + sync.pulled_opportunities)
            + ", pushed " + (sync.pushed_leads + sync.pushed_tasks) + ".", sync.status === "success" ? "success" : "error");
        });
    }, "Sync now");
  };
  window.sfSyncSettings = function () {
    var sync = (sfState && sfState.sync_settings) || {};
    openForm("Salesforce sync settings", [
      { name: "pull_enabled", label: "Pull from Salesforce", type: "checkbox", value: !!sync.pull_enabled },
      { name: "pull_contacts", label: "Pull contacts", type: "checkbox", value: !!sync.pull_contacts },
      { name: "pull_leads", label: "Pull leads", type: "checkbox", value: !!sync.pull_leads },
      { name: "pull_accounts", label: "Pull accounts", type: "checkbox", value: !!sync.pull_accounts },
      { name: "pull_opportunities", label: "Pull opportunities as deals", type: "checkbox", value: !!sync.pull_opportunities },
      { name: "push_enabled", label: "Push to Salesforce", type: "checkbox", value: !!sync.push_enabled },
      { name: "push_leads", label: "Push Warmbly leads", type: "checkbox", value: !!sync.push_leads },
      { name: "push_events", label: "Push reply, interested and meeting events as Tasks", type: "checkbox", value: !!sync.push_events },
      { name: "push_as", label: "Create Warmbly leads in Salesforce as", type: "select", value: sync.push_as || "lead",
        options: [["lead", "Leads"], ["contact", "Contacts"]] },
      { name: "auto_sync", label: "Sync automatically on a schedule", type: "checkbox", value: !!sync.auto_sync },
      { name: "auto_sync_hours", label: "Automatic sync every (hours)", type: "number", value: sync.auto_sync_hours || 24 },
      { name: "lead_source", label: "Lead source for pushed leads", value: sync.lead_source || "Warmbly" },
      { name: "default_lead_status", label: "Default lead status (optional)", value: sync.default_lead_status || "",
        help: "Must match a Lead Status value in your org, for example Open - Not Contacted. Leave blank to use the Salesforce default." }
    ], function (d) {
      return api("/api/integrations/salesforce/sync-settings", { method: "PUT", body: { sync_settings: d } })
        .then(function () { toast("Salesforce sync settings saved.", "success"); });
    }, "Save sync settings");
  };
  window.sfMapping = function () {
    var m = (sfState && sfState.field_mapping) || {};
    var lead = m.lead || {}, contact = m.contact || {};
    openForm("Salesforce field mapping", [
      { name: "lead_email", label: "Lead email field", value: lead.email || "Email" },
      { name: "lead_first_name", label: "Lead first name field", value: lead.first_name || "FirstName" },
      { name: "lead_last_name", label: "Lead last name field", value: lead.last_name || "LastName" },
      { name: "lead_company", label: "Lead company field", value: lead.company || "Company" },
      { name: "lead_title", label: "Lead title field", value: lead.title || "Title" },
      { name: "contact_email", label: "Contact email field", value: contact.email || "Email" },
      { name: "contact_first_name", label: "Contact first name field", value: contact.first_name || "FirstName" },
      { name: "contact_last_name", label: "Contact last name field", value: contact.last_name || "LastName" },
      { name: "contact_company", label: "Contact company field", value: contact.company || "Account.Name",
        help: "Use Account.Name for the related account, or a custom field on Contact." },
      { name: "contact_title", label: "Contact title field", value: contact.title || "Title" }
    ], function (d) {
      var mapping = {
        lead: { email: d.lead_email, first_name: d.lead_first_name, last_name: d.lead_last_name, company: d.lead_company, title: d.lead_title },
        contact: { email: d.contact_email, first_name: d.contact_first_name, last_name: d.contact_last_name, company: d.contact_company, title: d.contact_title }
      };
      return api("/api/integrations/salesforce/field-mapping", { method: "PUT", body: { field_mapping: mapping } })
        .then(function () { toast("Salesforce field mapping saved.", "success"); });
    }, "Save field mapping");
  };
  window.sfDisconnect = function () {
    confirmModal("Disconnect Salesforce?", "Warmbly will revoke access with Salesforce where possible and delete the stored tokens. Synced contacts and deals stay in Warmbly.", "Disconnect Salesforce", function () {
      return api("/api/integrations/salesforce/disconnect", { method: "POST", body: {} })
        .then(function () { toast("Salesforce disconnected.", "success"); });
    });
  };
  registerSection("salesforce", "Salesforce", sfLoad);
})();
</script>`;

  return {
    tables: TABLES,
    columns: {},
    routes,
    publicRoutes,
    cron,
    queue: null,
    hooks,
    ui,
    openapi: [
      { method: "GET", path: "/api/integrations/salesforce", summary: "Salesforce connection status, setup guidance and settings (secrets write-only)", tag: "Integrations" },
      { method: "PUT", path: "/api/integrations/salesforce", summary: "Save connected app client ID/secret (encrypted, write-only), login URL and API version", tag: "Integrations" },
      { method: "DELETE", path: "/api/integrations/salesforce", summary: "Disconnect Salesforce (revoke best effort, delete tokens)", tag: "Integrations" },
      { method: "GET", path: "/api/integrations/salesforce/status", summary: "Salesforce connection status", tag: "Integrations" },
      { method: "POST", path: "/api/integrations/salesforce/oauth/start", summary: "Start Salesforce OAuth authorization code flow", tag: "Integrations" },
      { method: "GET", path: "/api/integrations/salesforce/oauth/callback", summary: "Salesforce OAuth callback (public, state protected)", tag: "Integrations" },
      { method: "POST", path: "/api/integrations/salesforce/disconnect", summary: "Disconnect Salesforce (revoke best effort, delete tokens)", tag: "Integrations" },
      { method: "POST", path: "/api/integrations/salesforce/test", summary: "Test the Salesforce connection", tag: "Integrations" },
      { method: "GET", path: "/api/integrations/salesforce/field-mapping", summary: "Get Salesforce field mapping", tag: "Integrations" },
      { method: "PUT", path: "/api/integrations/salesforce/field-mapping", summary: "Save Salesforce field mapping", tag: "Integrations" },
      { method: "GET", path: "/api/integrations/salesforce/sync-settings", summary: "Get Salesforce sync direction settings", tag: "Integrations" },
      { method: "PUT", path: "/api/integrations/salesforce/sync-settings", summary: "Save Salesforce sync direction settings", tag: "Integrations" },
      { method: "POST", path: "/api/integrations/salesforce/sync", summary: "Run a Salesforce sync now (pull, push or both)", tag: "Integrations" },
      { method: "POST", path: "/api/integrations/salesforce/push", summary: "Push one Warmbly lead to Salesforce", tag: "Integrations" },
      { method: "POST", path: "/api/integrations/salesforce/events", summary: "Push a reply, interested or meeting event to Salesforce as a Task", tag: "Integrations" },
      { method: "GET", path: "/api/integrations/salesforce/sync-logs", summary: "List Salesforce sync runs with counts and errors", tag: "Integrations" },
      { method: "GET", path: "/api/integrations/salesforce/links", summary: "List Warmbly to Salesforce record links", tag: "Integrations" },
    ],
    // Exposed for contract tests and coordinator wiring checks.
    runSync, pushPerson, pushEvent,
  };
}
