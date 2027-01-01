// Salesforce slice contract tests. Every Salesforce HTTP call is mocked
// through deps.fetchFn; no real org, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createSalesforce, buildAuthorizeUrl, buildLeadPayload,
  mapSalesforcePerson, mergeFieldMapping, DEFAULT_FIELD_MAPPING,
} from "../src/p0/salesforce.js";

const KEY_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const INSTANCE = "https://acme.my.salesforce.com";

function parseEncryptionKey(raw) {
  if (!raw || !/^[0-9a-fA-F]{64}$/.test(String(raw).trim())) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(String(raw).slice(i * 2, i * 2 + 2), 16);
  return out;
}
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
async function encryptCredential(plaintext, env) {
  const raw = parseEncryptionKey(env.ENCRYPTION_KEY);
  if (!raw) return null;
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return b64(iv) + ":" + b64(ct);
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function jsonRes(status, data) {
  return { ok: status >= 200 && status < 300, status,
    json: async () => data, text: async () => JSON.stringify(data) };
}

// Mock Salesforce org. Records every call; handlers keyed by URL shape.
function mockSalesforce() {
  const calls = [];
  const state = { leadCreates: 0, taskCreates: 0, failNextApiWith401: false, revoked: false };
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET", headers: init.headers || {}, body: init.body });
    if (u.endsWith("/services/oauth2/token")) {
      const form = new URLSearchParams(init.body);
      if (form.get("grant_type") === "authorization_code") {
        assert.equal(form.get("code"), "auth-code-1");
        assert.ok(form.get("code_verifier"), "PKCE verifier sent");
        return jsonRes(200, { access_token: "access-1", refresh_token: "refresh-1",
          instance_url: INSTANCE, id: "https://login.salesforce.com/id/00Dxx0000001/005xx0000001",
          token_type: "Bearer" });
      }
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "refresh-1");
        return jsonRes(200, { access_token: "access-2", instance_url: INSTANCE });
      }
      return jsonRes(400, { error: "unsupported_grant_type" });
    }
    if (u.endsWith("/services/oauth2/revoke")) {
      state.revoked = true;
      assert.equal(new URLSearchParams(init.body).get("token"), "refresh-1");
      return jsonRes(200, {});
    }
    if (u === "https://login.salesforce.com/id/00Dxx0000001/005xx0000001") {
      return jsonRes(200, { username: "admin@acme.example", display_name: "Acme Admin" });
    }
    if (u.startsWith(INSTANCE + "/services/data/")) {
      if (state.failNextApiWith401) {
        state.failNextApiWith401 = false;
        return jsonRes(401, [{ message: "Session expired or invalid", errorCode: "INVALID_SESSION_ID" }]);
      }
      const parsed = new URL(u);
      const path = parsed.pathname;
      if (path.endsWith("/query")) {
        const q = parsed.searchParams.get("q") || "";
        if (q.includes("FROM Organization")) {
          return jsonRes(200, { totalSize: 1, done: true, records: [{ Id: "00Dxx0000001", Name: "Acme Inc" }] });
        }
        if (q.includes("FROM Account")) {
          return jsonRes(200, { totalSize: 1, done: true, records: [
            { Id: "001A", Name: "Acme Inc", Website: "acme.example", Industry: "Software" }] });
        }
        if (q.includes("FROM Contact")) {
          return jsonRes(200, { totalSize: 2, done: false,
            nextRecordsUrl: "/services/data/v62.0/query/01g-page-2",
            records: [{ Id: "003A", FirstName: "Ada", LastName: "Lovelace",
              Email: "ADA@acme.example", Title: "CTO", AccountId: "001A",
              Account: { Name: "Acme Inc" } }] });
        }
        if (q.includes("FROM Lead") && q.includes("WHERE Email =")) {
          return jsonRes(200, { totalSize: 0, done: true, records: [] });
        }
        if (q.includes("FROM Lead")) {
          return jsonRes(200, { totalSize: 2, done: true, records: [
            { Id: "00QA", FirstName: "Grace", LastName: "Hopper", Email: "grace@navy.example",
              Title: "Admiral", Company: "Navy", Status: "Open - Not Contacted" },
            { Id: "00QB", FirstName: "No", LastName: "Email", Email: null, Company: "Nowhere" }] });
        }
        if (q.includes("FROM Opportunity")) {
          return jsonRes(200, { totalSize: 1, done: true, records: [
            { Id: "006A", Name: "Acme expansion", Amount: 12500.5, StageName: "Qualification",
              CloseDate: "2027-03-01", AccountId: "001A", IsClosed: false, IsWon: false,
              Account: { Name: "Acme Inc" } }] });
        }
        return jsonRes(400, [{ message: "unexpected query: " + q, errorCode: "MALFORMED_QUERY" }]);
      }
      if (path.includes("/query/01g-page-2")) {
        return jsonRes(200, { totalSize: 2, done: true, records: [
          { Id: "003B", FirstName: "Alan", LastName: "Turing", Email: "alan@acme.example",
            Title: "Scientist", AccountId: "001A", Account: { Name: "Acme Inc" } }] });
      }
      if (path.endsWith("/sobjects/Lead") && init.method === "POST") {
        state.leadCreates += 1;
        return jsonRes(201, { id: "00QNEW" + state.leadCreates, success: true, errors: [] });
      }
      if (path.includes("/sobjects/Lead/") && init.method === "PATCH") return jsonRes(204, null);
      if (path.endsWith("/sobjects/Task") && init.method === "POST") {
        state.taskCreates += 1;
        return jsonRes(201, { id: "00TNEW" + state.taskCreates, success: true, errors: [] });
      }
      return jsonRes(404, [{ message: "not mocked: " + path, errorCode: "NOT_FOUND" }]);
    }
    return jsonRes(404, { error: "unmocked url " + u });
  };
  fetchFn.calls = calls;
  fetchFn.state = state;
  return fetchFn;
}

function makeHarness(fetchFn) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL,
    first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active',
    custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`);
  db.exec(`CREATE TABLE deals (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pipeline_id TEXT, stage_id TEXT,
    contact_id TEXT, title TEXT NOT NULL, company TEXT, value_cents INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', expected_close TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const deps = {
    all: async (env, sql, ...binds) => db.prepare(sql).all(...binds.map(norm)),
    one: async (env, sql, ...binds) => db.prepare(sql).get(...binds.map(norm)) ?? null,
    run: async (env, sql, ...binds) => db.prepare(sql).run(...binds.map(norm)),
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    json: (data, status = 200) => new Response(
      JSON.stringify({ ok: status < 400, ...(status < 400 ? { data } : { error: data }) }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => deps.json(msg, status),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    encryptCredential, parseEncryptionKey, unb64, sha256Hex,
    dec: new TextDecoder(),
    isEmail: (s) => typeof s === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s.trim()),
    clampInt: (v, d, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; },
    fetchFn,
    // No deps.v2: exercises the built-in AES-GCM decrypt fallback.
  };
  const mod = createSalesforce(deps);
  for (const sql of mod.tables) db.exec(sql);
  const env = { ENCRYPTION_KEY: KEY_HEX, APP_URL: "https://warmbly.example.test" };
  const auth = { org_id: "org1", user_id: "user1", role: "admin", via: "session" };
  async function call(method, path, body, who = auth) {
    const url = new URL("https://warmbly.example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean);
    const req = new Request(url, { method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await mod.routes(req, env, url, seg, who);
    assert.ok(res, `route ${method} ${path} returned null`);
    return { status: res.status, json: await res.json() };
  }
  async function callPublic(path) {
    const url = new URL("https://warmbly.example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean);
    const res = await mod.publicRoutes(new Request(url), env, url, seg);
    assert.ok(res, "public callback returned null");
    return { status: res.status, headers: res.headers, json: await res.clone().json().catch(() => null) };
  }
  return { db, mod, env, auth, call, callPublic };
}

async function connect(h) {
  await h.call("PUT", "/api/integrations/salesforce",
    { client_id: "consumer-key-1", client_secret: "consumer-secret-1" });
  const start = await h.call("POST", "/api/integrations/salesforce/oauth/start", {});
  const state = new URL(start.json.data.authorize_url).searchParams.get("state");
  const cb = await h.callPublic(
    `/api/integrations/salesforce/oauth/callback?format=json&code=auth-code-1&state=${encodeURIComponent(state)}`);
  assert.equal(cb.status, 200, JSON.stringify(cb.json));
  return start.json.data;
}

test("settings store client id and secret encrypted and write-only", async () => {
  const h = makeHarness(mockSalesforce());
  const before = await h.call("GET", "/api/integrations/salesforce");
  assert.equal(before.json.data.status, "not_connected");
  assert.equal(before.json.data.redirect_uri,
    "https://warmbly.example.test/api/integrations/salesforce/oauth/callback");
  const saved = await h.call("PUT", "/api/integrations/salesforce",
    { client_id: "consumer-key-1", client_secret: "consumer-secret-1", api_version: "v62.0" });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.data.status, "configured");
  assert.equal(saved.json.data.has_client_id, true);
  assert.equal(saved.json.data.has_client_secret, true);
  assert.equal(saved.json.data.api_version, "62.0");
  const text = JSON.stringify(saved.json);
  assert.ok(!text.includes("consumer-key-1") && !text.includes("consumer-secret-1"),
    "secrets must never be returned");
  const row = h.db.prepare("SELECT * FROM salesforce_connections WHERE org_id='org1'").get();
  assert.ok(row.client_id_encrypted && !row.client_id_encrypted.includes("consumer-key-1"));
  assert.ok(row.client_secret_encrypted && !row.client_secret_encrypted.includes("consumer-secret-1"));
  // Org scoping: another org sees nothing.
  const other = await h.call("GET", "/api/integrations/salesforce", undefined,
    { org_id: "org2", user_id: "u2", role: "admin", via: "session" });
  assert.equal(other.json.data.status, "not_connected");
  // Members cannot change credentials.
  const member = await h.call("PUT", "/api/integrations/salesforce",
    { client_secret: "nope" }, { org_id: "org1", user_id: "u3", role: "member", via: "session" });
  assert.equal(member.status, 403);
});

test("oauth start builds authorize URL with state and PKCE; callback exchanges code", async () => {
  const fetchFn = mockSalesforce();
  const h = makeHarness(fetchFn);
  const start = await connect(h);
  const url = new URL(start.authorize_url);
  assert.equal(url.origin + url.pathname, "https://login.salesforce.com/services/oauth2/authorize");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "consumer-key-1");
  assert.equal(url.searchParams.get("redirect_uri"),
    "https://warmbly.example.test/api/integrations/salesforce/oauth/callback");
  assert.ok(url.searchParams.get("scope").includes("refresh_token"));
  assert.ok(url.searchParams.get("state").length >= 32);
  assert.ok(url.searchParams.get("code_challenge"));
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  // State was stored hashed and consumed.
  const states = h.db.prepare("SELECT * FROM salesforce_oauth_states").all();
  assert.equal(states.length, 0, "state is single use");
  const tokenCall = fetchFn.calls.find((c) => c.url.endsWith("/services/oauth2/token"));
  const form = new URLSearchParams(tokenCall.body);
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("client_secret"), "consumer-secret-1");
  assert.equal(form.get("redirect_uri"), start.redirect_uri);
  const status = await h.call("GET", "/api/integrations/salesforce/status");
  assert.equal(status.json.data.status, "connected");
  assert.equal(status.json.data.instance_url, INSTANCE);
  assert.equal(status.json.data.sf_username, "admin@acme.example");
  assert.ok(!JSON.stringify(status.json).includes("refresh-1"));
  const row = h.db.prepare("SELECT * FROM salesforce_connections WHERE org_id='org1'").get();
  assert.ok(row.refresh_token_encrypted && !row.refresh_token_encrypted.includes("refresh-1"));
  assert.ok(row.access_token_encrypted && !row.access_token_encrypted.includes("access-1"));
  // Replayed or forged state is rejected without a token exchange.
  const before = fetchFn.calls.length;
  const bad = await h.callPublic(
    "/api/integrations/salesforce/oauth/callback?format=json&code=auth-code-1&state=forged-state");
  assert.equal(bad.status, 400);
  assert.equal(fetchFn.calls.length, before);
});

test("buildAuthorizeUrl and mapping helpers are pure and correct", () => {
  const u = new URL(buildAuthorizeUrl({ loginUrl: "https://test.salesforce.com",
    clientId: "k", redirectUri: "https://app/cb", state: "s", codeChallenge: "c" }));
  assert.equal(u.hostname, "test.salesforce.com");
  const person = mapSalesforcePerson(
    { Id: "003A", Email: "ADA@acme.example", FirstName: "Ada", Account: { Name: "Acme" } },
    "contact", DEFAULT_FIELD_MAPPING);
  assert.equal(person.email, "ada@acme.example");
  assert.equal(person.company, "Acme");
  const payload = buildLeadPayload({ email: "x@y.example" }, DEFAULT_FIELD_MAPPING, {});
  assert.equal(payload.Company, "y.example");
  assert.equal(payload.LeadSource, "Warmbly");
  const merged = mergeFieldMapping({ lead: { company: "Company__c", email: "not a field!" } });
  assert.equal(merged.lead.company, "Company__c");
  assert.equal(merged.lead.email, "Email", "invalid field names are ignored");
});

test("pull sync paginates SOQL and maps contacts, leads, accounts, opportunities", async () => {
  const fetchFn = mockSalesforce();
  const h = makeHarness(fetchFn);
  await connect(h);
  const res = await h.call("POST", "/api/integrations/salesforce/sync", { direction: "pull" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const sync = res.json.data.sync;
  assert.equal(sync.status, "success", JSON.stringify(sync.errors));
  assert.equal(sync.pulled_contacts, 2, "both SOQL pages");
  assert.equal(sync.pulled_leads, 1, "lead without email is skipped by the query result handling");
  assert.equal(sync.pulled_accounts, 1);
  assert.equal(sync.pulled_opportunities, 1);
  const ada = h.db.prepare("SELECT * FROM contacts WHERE org_id='org1' AND email='ada@acme.example'").get();
  assert.equal(ada.first_name, "Ada");
  assert.equal(ada.company, "Acme Inc");
  assert.equal(ada.title, "CTO");
  assert.equal(JSON.parse(ada.custom).salesforce.id, "003A");
  const grace = h.db.prepare("SELECT * FROM contacts WHERE email='grace@navy.example'").get();
  assert.equal(grace.company, "Navy");
  const deal = h.db.prepare("SELECT * FROM deals WHERE org_id='org1'").get();
  assert.equal(deal.title, "Acme expansion");
  assert.equal(deal.value_cents, 1250050);
  assert.equal(deal.status, "open");
  assert.equal(deal.expected_close, "2027-03-01");
  const links = h.db.prepare("SELECT * FROM salesforce_links WHERE org_id='org1'").all();
  assert.ok(links.some((l) => l.sf_object === "Account" && l.sf_id === "001A"));
  assert.ok(links.some((l) => l.sf_object === "Opportunity" && l.warmbly_type === "deal"));
  // Sync log persisted with counts.
  const logs = await h.call("GET", "/api/integrations/salesforce/sync-logs");
  assert.equal(logs.json.data.logs.length, 1);
  assert.equal(logs.json.data.logs[0].status, "success");
  assert.equal(logs.json.data.logs[0].pulled_contacts, 2);
  // Re-pull updates in place instead of duplicating.
  await h.call("POST", "/api/integrations/salesforce/sync", { direction: "pull" });
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE org_id='org1'").get().n, 3);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM deals WHERE org_id='org1'").get().n, 1);
});

test("push creates then updates a Lead; event push adds a Task", async () => {
  const fetchFn = mockSalesforce();
  const h = makeHarness(fetchFn);
  await connect(h);
  h.db.prepare(`INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, created_at, updated_at)
    VALUES ('c1','org1','sam@beta.example','Sam','Reyes','Beta LLC','VP Sales','2027-01-01','2027-01-01')`).run();
  const first = await h.call("POST", "/api/integrations/salesforce/push", { contact_id: "c1" });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.data.sf_object, "Lead");
  const create = fetchFn.calls.find((c) => c.url.endsWith("/sobjects/Lead") && c.method === "POST");
  const payload = JSON.parse(create.body);
  assert.deepEqual(payload, { Email: "sam@beta.example", FirstName: "Sam", LastName: "Reyes",
    Title: "VP Sales", Company: "Beta LLC", LeadSource: "Warmbly" });
  assert.equal(create.headers.authorization, "Bearer access-1");
  const second = await h.call("POST", "/api/integrations/salesforce/push", { contact_id: "c1" });
  assert.equal(second.status, 200);
  assert.ok(fetchFn.calls.some((c) => c.method === "PATCH" && c.url.includes("/sobjects/Lead/00QNEW1")),
    "second push updates via the stored link");
  const event = await h.call("POST", "/api/integrations/salesforce/events",
    { event: "lead.interested", contact_id: "c1", campaign_name: "Q1 outbound", snippet: "Sounds good, tell me more." });
  assert.equal(event.status, 200, JSON.stringify(event.json));
  const task = fetchFn.calls.find((c) => c.url.endsWith("/sobjects/Task"));
  const taskBody = JSON.parse(task.body);
  assert.equal(taskBody.WhoId, "00QNEW1");
  assert.equal(taskBody.Priority, "High");
  assert.ok(taskBody.Subject.includes("interested"));
  assert.ok(taskBody.Description.includes("Q1 outbound"));
});

test("expired access token refreshes once and retries", async () => {
  const fetchFn = mockSalesforce();
  const h = makeHarness(fetchFn);
  await connect(h);
  fetchFn.state.failNextApiWith401 = true;
  const res = await h.call("POST", "/api/integrations/salesforce/test", {});
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.data.organization, "Acme Inc");
  const refresh = fetchFn.calls.filter((c) => c.url.endsWith("/services/oauth2/token"))
    .map((c) => new URLSearchParams(c.body).get("grant_type"));
  assert.deepEqual(refresh, ["authorization_code", "refresh_token"]);
});

test("direction toggles and editable field mapping are honored", async () => {
  const fetchFn = mockSalesforce();
  const h = makeHarness(fetchFn);
  await connect(h);
  const mapping = await h.call("PUT", "/api/integrations/salesforce/field-mapping",
    { field_mapping: { lead: { company: "Company__c" } } });
  assert.equal(mapping.json.data.field_mapping.lead.company, "Company__c");
  assert.equal(mapping.json.data.field_mapping.lead.email, "Email", "defaults fill the rest");
  await h.call("PUT", "/api/integrations/salesforce/sync-settings",
    { sync_settings: { pull_enabled: false } });
  const res = await h.call("POST", "/api/integrations/salesforce/sync", { direction: "pull" });
  assert.equal(res.json.data.sync.pulled_contacts, 0);
  assert.ok(res.json.data.sync.errors.some((e) => e.includes("Pull is turned off")));
  const logs = await h.call("GET", "/api/integrations/salesforce/sync-logs");
  assert.equal(logs.json.data.logs[0].status, "failed");
});

test("disconnect revokes best effort and deletes tokens", async () => {
  const fetchFn = mockSalesforce();
  const h = makeHarness(fetchFn);
  await connect(h);
  const res = await h.call("POST", "/api/integrations/salesforce/disconnect", {});
  assert.equal(res.status, 200);
  assert.equal(res.json.data.disconnected, true);
  assert.equal(res.json.data.revoked, true);
  assert.equal(fetchFn.state.revoked, true);
  const row = h.db.prepare("SELECT * FROM salesforce_connections WHERE org_id='org1'").get();
  assert.equal(row.access_token_encrypted, null);
  assert.equal(row.refresh_token_encrypted, null);
  assert.equal(row.instance_url, null);
  const status = await h.call("GET", "/api/integrations/salesforce");
  assert.equal(status.json.data.status, "configured", "connected app settings remain for reconnect");
  const sync = await h.call("POST", "/api/integrations/salesforce/sync", { direction: "both" });
  assert.equal(sync.status, 503);
});

test("ui registers the Salesforce section with setup guidance and no secrets", () => {
  const h = makeHarness(mockSalesforce());
  assert.ok(h.mod.ui.includes('registerSection("salesforce", "Salesforce"'));
  assert.ok(h.mod.ui.includes("Connected app setup"));
  assert.ok(h.mod.ui.includes("callback URL"));
  assert.ok(h.mod.ui.includes("Connect with Salesforce"));
  assert.ok(h.mod.ui.includes("Sync history"));
  assert.ok(!h.mod.ui.includes("—"), "no em dashes in UI");
  assert.ok(h.mod.openapi.some((e) => e.path === "/api/integrations/salesforce/oauth/callback"));
  assert.ok(h.mod.hooks["lead.interested"] && h.mod.hooks["lead.meeting_booked"]);
});
