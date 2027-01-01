// P2 group 1 (S29 provisioning, S30 lead finder, S35 partner API) tests.
// Mocked fetch only: no real registrar, tenant, DNS, provider, or charges.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createProvisioning, dnsPlanFor } from "../src/p0/provisioning.js";
import { createLeadFinder } from "../src/p0/lead-finder.js";
import { createPartnerApi } from "../src/p0/partner-api.js";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  function prepare(sql) {
    let binds = [];
    const stmt = {
      bind(...args) { binds = args.map(norm); return stmt; },
      async all() { return { results: db.prepare(sql).all(...binds) }; },
      async first() { return db.prepare(sql).get(...binds) ?? null; },
      async run() { const info = db.prepare(sql).run(...binds); return { meta: { changes: Number(info.changes) } }; },
    };
    return stmt;
  }
  return { prepare, _db: db };
}
const BASE = [
  `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, name TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL)`,
  `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, provider TEXT NOT NULL DEFAULT 'smtp', status TEXT NOT NULL DEFAULT 'connected', daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, warmup_enabled INTEGER NOT NULL DEFAULT 1, credential_encrypted TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(list_id, contact_id))`,
  `CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
];
const enc = async (s) => "enc:" + Buffer.from(String(s)).reverse().toString("base64");
const dec = async (s) => Buffer.from(String(s).slice(4), "base64").reverse().toString();

async function setup(fetchImpl, envExtra = {}) {
  const env = { DB: fakeD1(), ...envExtra };
  for (const sql of BASE) await env.DB.prepare(sql).run();
  const debits = [], calls = [];
  const deps = {
    all: async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).all()).results,
    one: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).first(),
    run: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).run(),
    uid: () => crypto.randomUUID(), nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {}, encryptCredential: enc,
    isEmail: (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim()),
    domainOf: (email) => String(email || "").split("@")[1] || "",
    clampInt: (v, d, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || d)),
    sha256Hex: async (s) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))).toString("hex"),
    debitCredits: async (e, orgId, amount, reason) => { debits.push({ orgId, amount, reason }); return { debited: amount }; },
    fetchImpl: async (url, opts = {}) => { calls.push({ url: String(url), opts }); return fetchImpl(String(url), opts); },
    v2: { decryptText: dec },
  };
  const modules = [createProvisioning(deps), createLeadFinder(deps), createPartnerApi(deps)];
  for (const m of modules) {
    for (const sql of m.tables || []) await deps.run(env, sql);
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const have = new Set((await deps.all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
      for (const [col, type] of cols) if (!have.has(col)) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
  }
  const t = new Date().toISOString();
  for (const [id, name] of [["org1", "Acme"], ["org2", "Customer Co"], ["org3", "Stranger Inc"]])
    await deps.run(env, `INSERT INTO organizations VALUES (?,?,?)`, id, name, t);
  await deps.run(env, `INSERT INTO users VALUES (?,?,?,?,?,?,?)`, "u1", "org1", "owner@acme.test", "Owner", "x", "owner", t);
  await deps.run(env, `INSERT INTO users VALUES (?,?,?,?,?,?,?)`, "u1b", "org2", "owner@acme.test", "Owner", "x", "admin", t);
  const auth = { org_id: "org1", user_id: "u1", email: "owner@acme.test", role: "owner", via: "session" };
  async function call(method, path, body, authOverride, headers = {}) {
    const url = new URL("https://example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const mk = () => new Request(url, { method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    for (const m of modules) { const res = await m.publicRoutes(mk(), env, url, seg); if (res) return { status: res.status, body: await res.json() }; }
    for (const m of modules) { const res = await m.routes(mk(), env, url, seg, authOverride || auth); if (res) return { status: res.status, body: await res.json() }; }
    return { status: 404, body: { ok: false, error: "no route" } };
  }
  return { env, deps, modules, debits, calls, auth, call };
}
const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

test("S29 gates honestly without registrar config; order needs explicit purchase confirmation", async () => {
  const { call, calls } = await setup(async () => { throw new Error("network must not be called"); });
  const search = await call("POST", "/api/provisioning/domains/search", { query: "acme" });
  assert.equal(search.status, 503); assert.equal(search.body.code, "provider_not_configured");
  const order = await call("POST", "/api/provisioning/orders", { domain: "acme-outreach.com", local_parts: ["hello", "team"] });
  assert.equal(order.status, 201); assert.equal(order.body.data.status, "draft");
  const noConfirm = await call("POST", `/api/provisioning/orders/${order.body.data.id}/purchase`, {});
  assert.equal(noConfirm.status, 400); assert.equal(noConfirm.body.code, "confirmation_required");
  const gated = await call("POST", `/api/provisioning/orders/${order.body.data.id}/purchase`,
    { confirm: true, confirm_domain: "acme-outreach.com" });
  assert.equal(gated.status, 503);
  assert.equal(calls.length, 0, "no registrar call without config or confirmation");
});

test("S29 full order flow with mocked registrar, DNS apply, tenant mailboxes, warmup on", async () => {
  const { call, deps, env, calls } = await setup(async (url, opts) => {
    if (url.includes("/registrar/domains") && opts.method === "POST") return jsonRes({ success: true, result: { id: "reg1" } });
    if (url.includes("/dns_records")) return jsonRes({ success: true, result: { id: "dns1" } });
    if (url.includes("admin.googleapis.com")) return jsonRes({ primaryEmail: JSON.parse(opts.body).primaryEmail }, 201);
    return jsonRes({ success: false }, 404);
  });
  await call("PUT", "/api/provisioning/config/registrar", { provider: "cloudflare", account_id: "acct1", api_token: "tok-secret" });
  await call("PUT", "/api/provisioning/config/cloudflare_dns", { zone_id: "zone1", api_token: "dns-secret" });
  await call("PUT", "/api/provisioning/config/google_admin", { access_token: "g-secret", dkim_value: "v=DKIM1; k=rsa; p=ABC" });
  const stored = await deps.one(env, `SELECT value_encrypted FROM org_settings WHERE key='provisioning_registrar'`);
  assert.ok(!stored.value_encrypted.includes("tok-secret"), "credential stored encrypted");
  const order = (await call("POST", "/api/provisioning/orders",
    { domain: "acme-outreach.com", local_parts: ["hello", "team"], quoted_price: 12 })).body.data;
  const bought = await call("POST", `/api/provisioning/orders/${order.id}/purchase`, { confirm: true, confirm_domain: "acme-outreach.com" });
  assert.equal(bought.body.data.status, "dns_pending");
  const plan = await call("GET", `/api/provisioning/orders/${order.id}/dns/plan`);
  const types = plan.body.data.records.map((r) => r.type + ":" + r.name);
  assert.ok(types.some((x) => x.startsWith("MX:")) && plan.body.data.records.some((r) => r.content.includes("_spf.google.com")));
  assert.ok(plan.body.data.records.some((r) => r.name.startsWith("_dmarc.")));
  const applied = await call("POST", `/api/provisioning/orders/${order.id}/dns/apply`, { confirm: true });
  assert.ok(applied.body.data.applied >= 3);
  assert.equal(applied.body.data.order.status, "mailbox_pending");
  const made = await call("POST", `/api/provisioning/orders/${order.id}/mailboxes`, { confirm: true });
  assert.equal(made.status, 201); assert.equal(made.body.data.created.length, 2);
  assert.equal(made.body.data.order.status, "completed");
  const boxes = await deps.all(env, `SELECT email, warmup_enabled, provisioning_order_id FROM mailboxes ORDER BY email`);
  assert.deepEqual(boxes.map((b) => b.email), ["hello@acme-outreach.com", "team@acme-outreach.com"]);
  assert.ok(boxes.every((b) => b.warmup_enabled === 1 && b.provisioning_order_id === order.id), "warmup auto-enabled");
  assert.ok(calls.every((c) => !JSON.stringify(c.opts.headers || {}).includes("undefined")));
});

test("S29 DNS plan shapes for Microsoft and DKIM placeholder", () => {
  const ms = dnsPlanFor("brand.com", "microsoft", { tenant_prefix: "brand", tenant_domain: "brand.onmicrosoft.com" });
  assert.ok(ms.some((r) => r.content === "brand.mail.protection.outlook.com"));
  assert.ok(ms.some((r) => r.name.startsWith("selector1._domainkey")));
  const g = dnsPlanFor("brand.com", "google", {});
  assert.ok(g.find((r) => r.name.startsWith("google._domainkey")).needs_value);
});

test("S30 gate without provider, fixture search debits once, saved search + push to campaign", async () => {
  const gated = await setup(async () => jsonRes({}), {});
  const noKey = await gated.call("POST", "/api/lead-finder/search", { type: "people", filters: { query: "VP" } });
  assert.equal(noKey.status, 503); assert.equal(noKey.body.code, "provider_not_configured");
  assert.equal(gated.debits.length, 0, "gated search never debits");

  const { call, deps, env, debits } = await setup(async () => jsonRes({}), { LEAD_FINDER_FIXTURE: "1" });
  const found = await call("POST", "/api/lead-finder/search",
    { type: "people", provider: "fixture", filters: { intent_topics: "hiring" }, save_as: "Hiring VPs", alert_enabled: true });
  assert.equal(found.status, 200);
  assert.equal(found.body.data.results.length, 2);
  assert.equal(found.body.data.credits_charged, 2);
  assert.equal(debits.length, 1); assert.equal(debits[0].amount, 2);
  assert.ok(found.body.data.results[0].intent, "intent signal carried through");
  const saved = await call("GET", "/api/lead-finder/saved");
  assert.equal(saved.body.data[0].alert_enabled, true);
  const t = new Date().toISOString();
  await deps.run(env, `INSERT INTO campaigns VALUES (?,?,?,?,?,?,?)`, "camp1", "org1", "Q1", "draft", null, t, t);
  const pushed = await call("POST", "/api/lead-finder/enrich-to-campaign",
    { result_ids: found.body.data.results.map((r) => r.id), campaign_id: "camp1" });
  assert.equal(pushed.body.data.added, 2);
  const contacts = await deps.all(env, `SELECT email FROM contacts WHERE org_id='org1' ORDER BY email`);
  assert.equal(contacts.length, 2);
  // Cross-org isolation: another workspace cannot read the run or saved search.
  const other = { org_id: "org2", user_id: "u1b", email: "owner@acme.test", role: "admin", via: "session" };
  assert.equal((await call("GET", "/api/lead-finder/runs/" + found.body.data.run_id, undefined, other)).status, 404);
  assert.equal((await call("GET", "/api/lead-finder/saved", undefined, other)).body.data.length, 0);
});

test("S30 generic provider search via mocked fetch", async () => {
  const { call, calls } = await setup(async (url) => {
    assert.ok(url.startsWith("https://provider.example.test/search"));
    return jsonRes({ results: [{ name: "Pat Lee", email: "pat@co.test", title: "COO", company_name: "Co" }] });
  });
  await call("PUT", "/api/lead-finder/providers/generic", { base_url: "https://provider.example.test", api_key: "lf-secret" });
  const found = await call("POST", "/api/lead-finder/search", { type: "people", filters: { job_titles: "COO" } });
  assert.equal(found.body.data.results[0].email, "pat@co.test");
  assert.equal(found.body.data.results[0].first_name, "Pat");
  assert.ok(!JSON.stringify(found.body).includes("lf-secret"));
  assert.equal(calls.length, 1);
});

test("S35 partner guard: deny-by-default, scopes, isolation, oauth + bulk SMTP", async () => {
  const { call, deps, env } = await setup(async () => jsonRes({}));
  // No key and session-only both denied on provider endpoints.
  assert.equal((await call("GET", "/api/partner/customers")).status, 403);
  const provider = (await call("POST", "/api/partner/providers", { name: "Infra Partner" })).body.data;
  // Cannot link a workspace the login does not administer.
  const badLink = await call("POST", `/api/partner/providers/${provider.id}/customers`, { customer_org_id: "org3" });
  assert.equal(badLink.status, 403);
  const link = await call("POST", `/api/partner/providers/${provider.id}/customers`, { customer_org_id: "org2", external_ref: "cust-9" });
  assert.equal(link.status, 201);
  const keyRes = await call("POST", `/api/partner/providers/${provider.id}/keys`,
    { name: "main", scopes: ["customers:read", "email:check", "oauth:initiate", "smtp:write", "bogus"] });
  assert.equal(keyRes.status, 201);
  assert.deepEqual(keyRes.body.data.scopes, ["customers:read", "email:check", "oauth:initiate", "smtp:write"]);
  const key = keyRes.body.data.key, hdr = { "x-partner-key": key };
  const listed = await call("GET", "/api/partner/customers", undefined, undefined, hdr);
  assert.deepEqual(listed.body.data.customers.map((c) => c.customer_org_id), ["org2"]);
  assert.equal((await call("GET", "/api/partner/customers/org3", undefined, undefined, hdr)).status, 404, "unlinked customer invisible");
  assert.equal((await call("GET", "/api/partner/customers", undefined, undefined, { "x-partner-key": "pk_wrong" })).status, 403);
  // check-email only sees linked workspaces
  const t = new Date().toISOString();
  await deps.run(env, `INSERT INTO contacts (id, org_id, email, status, created_at, updated_at) VALUES (?,?,?,?,?,?)`, "c1", "org2", "lead@customer.test", "active", t, t);
  await deps.run(env, `INSERT INTO contacts (id, org_id, email, status, created_at, updated_at) VALUES (?,?,?,?,?,?)`, "c2", "org3", "hidden@stranger.test", "active", t, t);
  assert.equal((await call("POST", "/api/partner/check-email", { email: "lead@customer.test" }, undefined, hdr)).body.data.exists, true);
  assert.equal((await call("POST", "/api/partner/check-email", { email: "hidden@stranger.test" }, undefined, hdr)).body.data.exists, false);
  // oauth connect with defaults + start link
  const connect = await call("POST", "/api/partner/oauth-connect",
    { customer_org_id: "org2", provider: "google", defaults: { daily_cap: 30, warmup_enabled: true, tags: ["partner"] } }, undefined, hdr);
  assert.equal(connect.status, 201); assert.equal(connect.body.data.defaults.daily_cap, 30);
  const started = await call("GET", connect.body.data.connect_url);
  assert.equal(started.body.data.status, "started");
  assert.ok(started.body.data.gate.includes("OAuth app"), "honest gate without workspace OAuth app");
  assert.equal((await call("GET", `/api/partner/oauth-connect/${connect.body.data.connect_id}/start?state=wrong`)).status, 403);
  // bulk SMTP: encrypted, warmup default on, per-row results, no password echo
  const bulk = await call("POST", "/api/partner/bulk-smtp", { customer_org_id: "org2", defaults: { daily_cap: 25 },
    mailboxes: [{ email: "a@customer.test", password: "smtp-pass-1", smtp_host: "smtp.customer.test" },
      { email: "bad", password: "x", smtp_host: "smtp.customer.test" }] }, undefined, hdr);
  assert.equal(bulk.body.data.created, 1); assert.equal(bulk.body.data.failed, 1);
  assert.ok(!JSON.stringify(bulk.body).includes("smtp-pass-1"));
  const box = await deps.one(env, `SELECT * FROM mailboxes WHERE org_id='org2' AND email='a@customer.test'`);
  assert.ok(box.credential_encrypted && !box.credential_encrypted.includes("smtp-pass-1"));
  assert.equal(box.warmup_enabled, 1); assert.equal(box.daily_cap, 25);
  // Scope enforcement: read-only key cannot bulk upload.
  const roKey = (await call("POST", `/api/partner/providers/${provider.id}/keys`, { name: "ro", scopes: ["customers:read"] })).body.data.key;
  const deniedBulk = await call("POST", "/api/partner/bulk-smtp",
    { customer_org_id: "org2", mailboxes: [{ email: "b@customer.test", password: "x", smtp_host: "h" }] }, undefined, { "x-partner-key": roKey });
  assert.equal(deniedBulk.status, 403); assert.equal(deniedBulk.body.code, "missing_scope");
  // Revoked key denied; member role cannot manage providers.
  const keys = await call("GET", `/api/partner/providers/${provider.id}/keys`);
  await call("DELETE", `/api/partner/providers/${provider.id}/keys/${keys.body.data.find((k) => k.name === "main").id}`);
  assert.equal((await call("GET", "/api/partner/customers", undefined, undefined, hdr)).status, 403);
  const member = { org_id: "org1", user_id: "m1", email: "m@acme.test", role: "member", via: "session" };
  assert.equal((await call("POST", "/api/partner/providers", { name: "Nope" }, member)).status, 403);
});

test("UI snippets are complete scripts with the required sections, no floating buttons", async () => {
  const { modules } = await setup(async () => jsonRes({}));
  const [prov, lf, partner] = modules;
  for (const [mod, label] of [[prov, "Provisioning"], [lf, "Lead Finder"]]) {
    assert.ok(mod.ui.startsWith("<script>") && mod.ui.trimEnd().endsWith("</script>"));
    assert.ok(mod.ui.includes(`registerSection(`) && mod.ui.includes(`"${label}"`));
    assert.ok(!/position\s*:\s*(fixed|absolute)/.test(mod.ui));
    assert.ok(!mod.ui.includes("[object Object]"));
  }
  assert.equal(partner.ui, "");
  for (const m of modules) assert.ok(m.openapi.length >= 12 && m.openapi.every((o) => o.method && o.path && o.summary && o.tag));
});
