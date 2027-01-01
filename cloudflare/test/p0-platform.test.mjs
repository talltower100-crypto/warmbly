// P0 M1 (S1+S4+S5+S6) unit/integration tests: platform, credits, webhooks2,
// security. Fake D1 via node:sqlite; no network (webhook fetch is injected).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  createPlatform, checkRateLimit, createJob, updateJob, withIdempotency,
  validateKeyInput, buildOpenApi, buildLlmsTxt, ROUTE_INVENTORY,
} from "../src/p0/platform.js";
import {
  createCredits, debitCredits, creditBalance, grantCredits, hasByok, fulfillTopup, PLAN_CREDITS,
} from "../src/p0/credits.js";
import {
  createWebhooks2, signPayload, verifySignature, validateWebhookUrl,
  deliverWebhook, fireEvent, hookMatches, samplePayload, MAX_CONSECUTIVE_FAILURES,
} from "../src/p0/webhooks2.js";
import {
  createSecurity, totp, hotp, verifyTotp, base32Encode, base32Decode,
  generateRecoveryCodes, verifyRecoveryCode, checkTwoFactorPolicy, isSessionRevoked,
} from "../src/p0/security.js";
import { encodeCursor, decodeCursor, cursorWhere, pageLimit, pageResult, hasAbility, WEBHOOK_EVENTS } from "../src/p0/shared.js";

// ---------- harness ----------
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
const ENC_KEY = "11".repeat(32);
function makeEnv() {
  const env = { DB: fakeD1(), ENCRYPTION_KEY: ENC_KEY, SESSION_SECRET: "test-secret" };
  const db = env.DB._db;
  db.exec(`
    CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, plan TEXT NOT NULL DEFAULT 'growth');
    CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL);
    CREATE TABLE api_keys (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT, name TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, last_used_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE webhooks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, event_type TEXT NOT NULL DEFAULT 'reply_classified', secret TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE webhook_deliveries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, webhook_id TEXT NOT NULL, event_type TEXT, payload TEXT, status_code INTEGER, status TEXT NOT NULL DEFAULT 'pending', error TEXT, created_at TEXT NOT NULL);
    CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT NOT NULL);
    CREATE TABLE org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key));
    CREATE TABLE instance_settings (key TEXT PRIMARY KEY, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL);
    CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, mailbox_id TEXT, contact_id TEXT, to_email TEXT NOT NULL, subject TEXT, status TEXT NOT NULL DEFAULT 'queued', error TEXT, scheduled_at TEXT, sent_at TEXT, created_at TEXT NOT NULL);
    INSERT INTO organizations VALUES ('org1','Acme','2026-01-01T00:00:00Z','growth');
    INSERT INTO organizations VALUES ('org2','Beta','2026-01-02T00:00:00Z','starter');
    INSERT INTO users VALUES ('user1','org1','owner@acme.example','Owner','x','owner','2026-01-01T00:00:00Z');
  `);
  return env;
}
const all = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
const one = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).first()) || null;
const run = (env, sql, ...b) => env.DB.prepare(sql).bind(...b).run();
const b64 = (buf) => Buffer.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).toString("base64");
async function encryptCredential(plaintext, env) {
  const raw = Buffer.from(env.ENCRYPTION_KEY, "hex");
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  return b64(iv) + ":" + b64(ct);
}
async function decryptText(stored, env) {
  if (!stored) return null;
  const [ivB64, ctB64] = String(stored).split(":");
  const key = await crypto.subtle.importKey("raw", Buffer.from(env.ENCRYPTION_KEY, "hex"), "AES-GCM", false, ["decrypt"]);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(ivB64, "base64") }, key, Buffer.from(ctB64, "base64"));
  return new TextDecoder().decode(pt);
}
function makeDeps(overrides = {}) {
  return {
    all, one, run,
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, ...(status < 400 ? { data } : { error: data }) }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async (env, orgId, action, entityType, entityId, detail, actor = "system") => {
      await run(env, `INSERT INTO activity (id, org_id, actor, action, entity_type, entity_id, detail, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        crypto.randomUUID(), orgId, actor, action, entityType, entityId, detail, new Date().toISOString());
    },
    encryptCredential,
    parseEncryptionKey: (raw) => (/^[0-9a-fA-F]{64}$/.test(raw || "") ? new Uint8Array(Buffer.from(raw, "hex")) : null),
    hashPassword: async () => "hash",
    verifyPassword: async (pw) => pw === "correct-password",
    signJWT: async () => "jwt", verifyJWT: async () => null,
    signToken: async () => "t", verifyToken: async () => null,
    fireWebhooks: async () => {}, runAutomations: async () => 0, seedWorkspace: async () => ({}),
    isEmail: (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s || ""),
    domainOf: (e) => String(e || "").split("@")[1] || "",
    clampInt: (v, d, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || d)),
    sha256Hex: async (t) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))).toString("hex"),
    b64url: (buf) => Buffer.from(buf).toString("base64url"),
    unb64: (s) => new Uint8Array(Buffer.from(s, "base64")),
    dec: new TextDecoder(), esc: (s) => String(s ?? ""),
    rampFor: () => 10, authenticate: async () => null, version: "2.0.0",
    v2: {
      emit: async () => {}, notifyIntegrations: async () => {}, enforceLimit: async () => ({ ok: true }),
      instanceSettings: async () => ({}), orgSettings: async () => ({}), putSettings: async () => {},
      isInstanceAdmin: async (env, auth) => auth.org_id === "org1" && ["owner", "admin"].includes(auth.role),
      decryptText, PLANS: {},
    },
    ...overrides,
  };
}
async function migrate(env, modules) {
  for (const m of modules) {
    for (const sql of m.tables || []) await run(env, sql);
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const existing = new Set((await all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
      for (const [col, type] of cols) if (!existing.has(col)) await run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
    if (m.seed) await m.seed(env);
  }
}
const ownerAuth = { org_id: "org1", user_id: "user1", email: "owner@acme.example", role: "owner", via: "session" };
function req(method, path, body, headers = {}) {
  return new Request("https://warmbly.example" + path, {
    method, headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const segOf = (path) => new URL("https://warmbly.example" + path).pathname.split("/").filter(Boolean);
async function call(mod, method, path, auth, body) {
  const url = new URL("https://warmbly.example" + path);
  const res = await mod.routes(req(method, path, body), currentEnv, url, segOf(path), auth);
  assert.ok(res, `no route matched ${method} ${path}`);
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers, text };
}
let currentEnv;
async function setup() {
  currentEnv = makeEnv();
  const deps = makeDeps();
  const mods = {
    platform: createPlatform(deps),
    credits: createCredits(deps),
    webhooks: createWebhooks2(deps),
    security: createSecurity(deps),
  };
  await migrate(currentEnv, Object.values(mods));
  return { env: currentEnv, deps, mods };
}

// ---------- shared: cursor paging ----------
test("cursor paging: encode/decode, keyset walk has no dupes or gaps", async () => {
  const { env, mods } = await setup();
  assert.deepEqual(decodeCursor(encodeCursor({ id: "a", created_at: "2026-01-01" })), { id: "a", c: "2026-01-01" });
  assert.equal(pageLimit(new URL("https://x/?limit=9999")), 500);
  assert.equal(pageResult([1, 2, 3], 2).has_more, true);

  for (let i = 0; i < 7; i++) {
    await run(env, `INSERT INTO background_jobs (id, org_id, type, status, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
      `job${i}`, "org1", "import", "queued", `2026-01-0${i + 1}T00:00:00.000Z`, `2026-01-0${i + 1}T00:00:00.000Z`);
  }
  const seen = [];
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const { body } = await call(mods.platform, "GET", `/api/jobs?limit=3${cursor ? "&starting_after=" + cursor : ""}`, ownerAuth);
    seen.push(...body.data.data.map((j) => j.id));
    if (!body.data.has_more) break;
    cursor = body.data.next_starting_after;
    assert.ok(cursor);
  }
  assert.deepEqual(seen, ["job6", "job5", "job4", "job3", "job2", "job1", "job0"]);
  // workspace scoping
  const other = await call(mods.platform, "GET", "/api/jobs", { ...ownerAuth, org_id: "org2" });
  assert.equal(other.body.data.data.length, 0);
  const cw = cursorWhere(new URL("https://x/?cursor=" + encodeCursor({ id: "job3", created_at: "2026-01-04T00:00:00.000Z" })));
  assert.match(cw.sql, /created_at </);
});

// ---------- S1 platform ----------
test("api keys: create with type/abilities/expiry, list, revoke, abilities enforced", async () => {
  const { env, mods } = await setup();
  const created = await call(mods.platform, "POST", "/api/api-keys", ownerAuth, {
    name: "Read-only reporting", key_type: "workspace", access_level: "read",
    abilities: ["campaigns:read", "analytics:read"], expires_in_days: 30,
  });
  assert.equal(created.status, 201);
  assert.match(created.body.data.key, /^wmb_/);
  assert.equal(created.body.data.access_level, "read");
  assert.deepEqual(created.body.data.abilities, ["campaigns:read", "analytics:read"]);
  assert.ok(created.body.data.expires_at > new Date().toISOString());
  const stored = await one(env, `SELECT * FROM api_keys WHERE id=?`, created.body.data.id);
  assert.ok(!stored.key_hash.includes(created.body.data.key), "raw key must not be stored");

  const list = await call(mods.platform, "GET", "/api/api-keys", ownerAuth);
  assert.ok(Array.isArray(list.body.data), "legacy list shape stays an array");
  assert.equal(list.body.data.length, 1);
  assert.equal(list.body.data[0].key, undefined);

  // read key cannot create keys; ability checks
  const readAuth = { org_id: "org1", user_id: "user1", role: "admin", via: "api_key", key_id: created.body.data.id, access_level: "read", key_type: "workspace", abilities: ["campaigns:read"] };
  assert.equal(hasAbility(readAuth, "campaigns:read"), true);
  assert.equal(hasAbility(readAuth, "campaigns:write"), false);
  assert.equal(hasAbility({ ...readAuth, abilities: ["campaigns:*"] }, "campaigns:write"), true);
  const denied = await call(mods.platform, "POST", "/api/api-keys", readAuth, { name: "Nope" });
  assert.equal(denied.status, 403);

  // client keys are forced read-only; super_admin needs instance admin
  const client = validateKeyInput({ key_type: "client", access_level: "full", abilities: ["*"] });
  assert.equal(client.access, "read");
  assert.ok(!client.abilities.includes("*"));
  const notAdmin = await call(mods.platform, "POST", "/api/api-keys",
    { org_id: "org2", user_id: "u2", role: "owner", via: "session" }, { name: "SA", key_type: "super_admin" });
  assert.equal(notAdmin.status, 403);
  const sa = await call(mods.platform, "POST", "/api/api-keys", ownerAuth, { name: "SA", key_type: "super_admin" });
  assert.equal(sa.status, 201);

  const revoked = await call(mods.platform, "POST", `/api/api-keys/${created.body.data.id}/revoke`, ownerAuth, {});
  assert.equal(revoked.body.data.revoked, true);
  assert.ok((await one(env, `SELECT revoked_at FROM api_keys WHERE id=?`, created.body.data.id)).revoked_at);
});

test("authenticate lists reachable workspaces; openapi + llms.txt served", async () => {
  const { env, mods } = await setup();
  const mine = await call(mods.platform, "GET", "/api/authenticate", ownerAuth);
  assert.equal(mine.body.data.workspaces.length, 1);
  assert.equal(mine.body.data.current_workspace_id, "org1");
  const account = await call(mods.platform, "GET", "/api/authenticate",
    { org_id: "org1", role: "admin", via: "api_key", key_id: "k1", key_type: "account", access_level: "full", abilities: ["*"] });
  assert.equal(account.body.data.workspaces.length, 2);

  const spec = buildOpenApi(ROUTE_INVENTORY);
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(spec.paths["/api/campaigns"].get);
  assert.ok(spec.paths["/api/api-keys"].post);
  const llms = buildLlmsTxt(ROUTE_INVENTORY);
  assert.match(llms, /GET \/api\/authenticate/);

  const pub = await mods.platform.publicRoutes(req("GET", "/api/openapi.json"), env,
    new URL("https://warmbly.example/api/openapi.json"), ["api", "openapi.json"]);
  assert.equal(pub.status, 200);
  assert.equal((await pub.json()).openapi, "3.1.0");
  const llmsRes = await mods.platform.publicRoutes(req("GET", "/llms.txt"), env,
    new URL("https://warmbly.example/llms.txt"), ["llms.txt"]);
  assert.match(await llmsRes.text(), /Warmbly API/);
});

test("rate limit: fixed window, heavy bucket, headers, 429 shape", async () => {
  const { env } = await setup();
  const auth = { org_id: "org1", via: "api_key", key_id: "k-rate" };
  const url = new URL("https://warmbly.example/api/campaigns");
  const opts = { limit: 3, nowMs: 1_700_000_000_000 };
  let last;
  for (let i = 0; i < 4; i++) last = await checkRateLimit(env, auth, url, opts);
  assert.equal(last.limited, true);
  assert.equal(last.headers["X-RateLimit-Limit"], "3");
  assert.equal(last.headers["X-RateLimit-Remaining"], "0");
  assert.ok(Number(last.headers["Retry-After"]) >= 1);
  const heavy = await checkRateLimit(env, auth, new URL("https://warmbly.example/api/contacts/import"), opts);
  assert.equal(heavy.bucket, "heavy");
  assert.equal(heavy.limited, false);
  const nextWindow = await checkRateLimit(env, auth, url, { limit: 3, nowMs: 1_700_000_061_000 });
  assert.equal(nextWindow.limited, false);
});

test("jobs + idempotency replay", async () => {
  const { env, mods } = await setup();
  const job = await createJob(env, "org1", "lead_import", { list_id: "l1" });
  await updateJob(env, job.id, { status: "running", progress: 40 });
  const done = await updateJob(env, job.id, { status: "completed", progress: 100, result: { imported: 5 } });
  assert.equal(done.status, "completed");
  const fetched = await call(mods.platform, "GET", `/api/jobs/${job.id}`, ownerAuth);
  assert.equal(fetched.body.data.result.imported, 5);
  assert.equal((await call(mods.platform, "GET", `/api/jobs/${job.id}`, { ...ownerAuth, org_id: "org2" })).status, 404);

  let runs = 0;
  const handler = async () => { runs++; return { status: 201, body: { ok: true, data: { n: runs } } }; };
  const r1 = await withIdempotency(env, "org1", req("POST", "/api/campaigns", {}, { "idempotency-key": "abc-1" }), handler);
  const r2 = await withIdempotency(env, "org1", req("POST", "/api/campaigns", {}, { "idempotency-key": "abc-1" }), handler);
  assert.equal(runs, 1);
  assert.equal(r2.replayed, true);
  assert.deepEqual(r2.body, r1.body);
});

// ---------- S4 credits ----------
test("credits: allotment seeded on first read, fractional debit, ledger", async () => {
  const { env, mods } = await setup();
  assert.equal(await creditBalance(env, "org1"), PLAN_CREDITS.growth);
  assert.equal(await creditBalance(env, "org1"), PLAN_CREDITS.growth, "allotment granted once");
  const debit = await debitCredits(env, "org1", 0.5, "Email verification", { email: "a@b.example" });
  assert.equal(debit.balance, PLAN_CREDITS.growth - 0.5);
  const summary = await call(mods.credits, "GET", "/api/credits", ownerAuth);
  assert.equal(summary.body.data.balance, PLAN_CREDITS.growth - 0.5);
  assert.equal(summary.body.data.usage.by_reason[0].reason, "Email verification");
  assert.ok(summary.body.data.ledger.data.length >= 2);
});

test("credits: insufficient throws 402 shape and charges nothing; double-spend guard", async () => {
  const { env } = await setup();
  await grantCredits(env, "org2", 10, "Test grant"); // starter allotment 1000 + 10
  const before = await creditBalance(env, "org2");
  await assert.rejects(
    () => debitCredits(env, "org2", before + 1, "Too much"),
    (e) => e.code === "insufficient_credits" && e.status === 402 && e.balance === before);
  assert.equal(await creditBalance(env, "org2"), before, "failed debit charges nothing");

  // Two concurrent debits that together exceed the balance: exactly one wins.
  const amount = before - 1;
  const results = await Promise.allSettled([
    debitCredits(env, "org2", amount, "Race A"),
    debitCredits(env, "org2", amount, "Race B"),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected" && r.reason.code === "insufficient_credits").length, 1);
  assert.equal(await creditBalance(env, "org2"), 1);
});

test("credits: grant is instance-admin only, topup gates honestly, BYOK, fulfilment idempotent", async () => {
  const { env, mods } = await setup();
  const denied = await call(mods.credits, "POST", "/api/credits/grant",
    { org_id: "org2", user_id: "u2", role: "owner", via: "session" }, { amount: 100 });
  assert.equal(denied.status, 403);
  const granted = await call(mods.credits, "POST", "/api/credits/grant", ownerAuth, { org_id: "org2", amount: 250, reason: "Goodwill" });
  assert.equal(granted.status, 200);

  const topup = await call(mods.credits, "POST", "/api/credits/topup", ownerAuth, { credits: 1000 });
  assert.equal(topup.status, 503);
  assert.equal(topup.body.code, "billing_not_configured");

  const threshold = await call(mods.credits, "PUT", "/api/credits/settings", ownerAuth, { low_balance_threshold: 999999 });
  assert.equal(threshold.body.data.low_balance, true);

  assert.equal(await hasByok(env, "org1", "openai"), false);
  await run(env, `INSERT INTO org_settings VALUES ('org1','openai_api_key','enc','',?)`, new Date().toISOString());
  assert.equal(await hasByok(env, "org1", "openai"), true);
  assert.equal(await hasByok(env, "org1", "verification"), false);

  const before = await creditBalance(env, "org1");
  const first = await fulfillTopup(env, { sessionId: "cs_test_1", orgId: "org1", credits: 500 });
  const again = await fulfillTopup(env, { sessionId: "cs_test_1", orgId: "org1", credits: 500 });
  assert.equal(first.balance, before + 500);
  assert.equal(again.already_fulfilled, true);
  assert.equal(await creditBalance(env, "org1"), before + 500);
});

// ---------- S5 webhooks ----------
test("webhook HMAC signing + verification", async () => {
  const body = JSON.stringify({ id: "evt_1", event: "email.replied" });
  const sig = await signPayload("whsec_test", body, 1700000000);
  assert.match(sig, /^[0-9a-f]{64}$/);
  assert.equal(await verifySignature("whsec_test", body, `t=1700000000,v1=${sig}`), true);
  assert.equal(await verifySignature("whsec_test", body + "x", `t=1700000000,v1=${sig}`), false);
  assert.equal(await verifySignature("whsec_other", body, `t=1700000000,v1=${sig}`), false);
  // Known-answer: HMAC-SHA256("key", "The quick brown fox jumps over the lazy dog")
  assert.equal(await signPayload("key", "The quick brown fox jumps over the lazy dog"),
    "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
});

test("webhook SSRF guard", () => {
  for (const bad of [
    "http://hooks.example.com/x", "https://localhost/x", "https://127.0.0.1/x",
    "https://10.0.0.5/x", "https://172.16.1.1/x", "https://192.168.1.1/x",
    "https://169.254.169.254/latest/meta-data", "https://[::1]/x",
    "https://user:pass@hooks.example.com/x", "https://internal/x",
    "https://hooks.example.com:22/x", "not a url",
  ]) {
    assert.equal(validateWebhookUrl(bad).ok, false, bad);
  }
  assert.equal(validateWebhookUrl("https://hooks.example.com/warmbly").ok, true);
  assert.equal(validateWebhookUrl("https://8.8.8.8/hook").ok, true);
});

test("webhooks: CRUD, secret shown once, test delivery signed, replay, rotate", async () => {
  const { env, mods } = await setup();
  const events = await call(mods.webhooks, "GET", "/api/webhooks-v2/events", ownerAuth);
  assert.equal(events.body.data.count, WEBHOOK_EVENTS.length);
  assert.ok(events.body.data.count >= 35);

  const bad = await call(mods.webhooks, "POST", "/api/webhooks-v2", ownerAuth,
    { name: "Bad", url: "http://127.0.0.1/hook", events: ["email.replied"] });
  assert.equal(bad.status, 400);

  const created = await call(mods.webhooks, "POST", "/api/webhooks-v2", ownerAuth,
    { name: "CRM", url: "https://hooks.example.com/warmbly", events: ["email.replied", "lead.interested"], ignore_ooo: true });
  assert.equal(created.status, 201);
  assert.match(created.body.data.signing_secret, /^whsec_/);
  const hookId = created.body.data.id;
  const listed = await call(mods.webhooks, "GET", "/api/webhooks-v2", ownerAuth);
  assert.equal(listed.body.data[0].signing_secret, undefined);
  assert.equal(listed.body.data[0].has_signing_secret, true);
  assert.deepEqual(listed.body.data[0].events, ["email.replied", "lead.interested"]);

  // Signed delivery through the standalone helper with an injected receiver.
  const hook = await one(env, `SELECT * FROM webhooks WHERE id=?`, hookId);
  let received = null;
  const okFetch = async (url, opts) => { received = { url, opts }; return { status: 200 }; };
  const delivery = await deliverWebhook(env, hook, "email.replied", { email: "jane@acme.example" }, { fetchFn: okFetch });
  assert.equal(delivery.status, "delivered");
  assert.ok(received.opts.headers.Signature.startsWith("t="));
  assert.equal(await verifySignature(created.body.data.signing_secret, received.opts.body, received.opts.headers.Signature), true);
  assert.equal(received.opts.headers["X-Event-Id"], delivery.event_id);

  // Matching rules: event list, ignore OOO, category filter.
  assert.equal(hookMatches(hook, "email.replied", {}), true);
  assert.equal(hookMatches(hook, "email.opened", {}), false);
  assert.equal(hookMatches(hook, "email.replied", { category: "out_of_office" }), false);

  const rotated = await call(mods.webhooks, "POST", `/api/webhooks-v2/${hookId}/rotate-secret`, ownerAuth, {});
  assert.match(rotated.body.data.signing_secret, /^whsec_/);
  assert.notEqual(rotated.body.data.signing_secret, created.body.data.signing_secret);

  const sample = await call(mods.webhooks, "GET", `/api/webhooks-v2/${hookId}/sample?event=lead.interested`, ownerAuth);
  assert.equal(sample.body.data.payload.data.category, "interested");
  assert.ok(samplePayload("email.sent").message_id);
});

test("webhooks: failures schedule retries and auto-disable with owner notify", async () => {
  const { env, mods } = await setup();
  const created = await call(mods.webhooks, "POST", "/api/webhooks-v2", ownerAuth,
    { name: "Flaky", url: "https://hooks.example.com/flaky", events: ["*"] });
  const hookId = created.body.data.id;
  const failFetch = async () => ({ status: 500 });
  let notified = 0;
  const notify = async () => { notified++; };

  let hook = await one(env, `SELECT * FROM webhooks WHERE id=?`, hookId);
  const first = await deliverWebhook(env, hook, "email.sent", {}, { fetchFn: failFetch, notify });
  assert.equal(first.status, "failed");
  assert.ok(first.next_retry_at > new Date().toISOString(), "retry scheduled");

  for (let i = 1; i < MAX_CONSECUTIVE_FAILURES; i++) {
    hook = await one(env, `SELECT * FROM webhooks WHERE id=?`, hookId);
    await deliverWebhook(env, hook, "email.sent", {}, { fetchFn: failFetch, notify });
  }
  hook = await one(env, `SELECT * FROM webhooks WHERE id=?`, hookId);
  assert.equal(hook.enabled, 0);
  assert.ok(hook.disabled_at);
  assert.equal(notified, 1);
  const activity = await one(env, `SELECT * FROM activity WHERE org_id='org1' AND action='webhook_auto_disabled'`);
  assert.ok(activity);

  // fireEvent skips disabled hooks entirely.
  const deliveries = await fireEvent(env, "org1", "email.sent", {}, { fetchFn: async () => ({ status: 200 }) });
  assert.equal(deliveries.length, 0);

  // Re-enabling clears the disable state.
  const reenabled = await call(mods.webhooks, "PATCH", `/api/webhooks-v2/${hookId}`, ownerAuth, { enabled: true });
  assert.equal(reenabled.body.data.enabled, true);
  assert.equal(reenabled.body.data.disabled_at, null);
  assert.equal(reenabled.body.data.failure_count, 0);
});

// ---------- S6 security ----------
test("TOTP RFC 6238 vectors and window verification", async () => {
  const secretBytes = new TextEncoder().encode("12345678901234567890");
  const secret = base32Encode(secretBytes);
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.deepEqual([...base32Decode(secret)], [...secretBytes]);
  // RFC 6238 Appendix B (SHA-1, 8 digits)
  assert.equal(await totp(secret, 59000, 8), "94287082");
  assert.equal(await totp(secret, 1111111109000, 8), "07081804");
  assert.equal(await totp(secret, 1234567890000, 8), "89005924");
  assert.equal(await hotp(secret, 0, 6), "755224"); // RFC 4226 counter 0
  const now = Date.now();
  const code = await totp(secret, now);
  assert.equal(await verifyTotp(secret, code, now), true);
  assert.equal(await verifyTotp(secret, code, now + 30000), true, "±1 window");
  assert.equal(await verifyTotp(secret, "000000", now), code === "000000");
  assert.equal(await verifyTotp(secret, "12ab56", now), false);
});

test("security: enroll/verify/disable, recovery codes single-use, enforcement, logout-all", async () => {
  const { env, mods } = await setup();
  const enroll = await call(mods.security, "POST", "/api/security/2fa/enroll", ownerAuth, { method: "totp" });
  assert.equal(enroll.status, 200);
  assert.match(enroll.body.data.otpauth_url, /^otpauth:\/\/totp\//);
  const code = await totp(enroll.body.data.secret);
  const wrong = await call(mods.security, "POST", "/api/security/2fa/verify", ownerAuth, { code: "000000" === code ? "111111" : "000000" });
  assert.equal(wrong.status, 400);
  const verified = await call(mods.security, "POST", "/api/security/2fa/verify", ownerAuth, { code });
  assert.equal(verified.body.data.totp_enabled, true);
  assert.equal(verified.body.data.recovery_codes.length, 10);

  const recovery = verified.body.data.recovery_codes[0];
  assert.equal(await verifyRecoveryCode(env, "user1", recovery), true);
  assert.equal(await verifyRecoveryCode(env, "user1", recovery), false, "recovery codes are single-use");
  const status = await call(mods.security, "GET", "/api/security/status", ownerAuth);
  assert.equal(status.body.data.recovery_codes_remaining, 9);

  // Enforcement policy blocks disable and reports not-ok for unenrolled users.
  await call(mods.security, "PUT", "/api/security/policy", ownerAuth, { require_2fa: true });
  const policy = await checkTwoFactorPolicy(env, "org1", "user1");
  assert.deepEqual([policy.required, policy.enrolled, policy.ok], [true, true, true]);
  const otherPolicy = await checkTwoFactorPolicy(env, "org1", "someone-else");
  assert.equal(otherPolicy.ok, false);
  const blocked = await call(mods.security, "POST", "/api/security/2fa/disable", ownerAuth, { password: "correct-password" });
  assert.equal(blocked.status, 403);
  await call(mods.security, "PUT", "/api/security/policy", ownerAuth, { require_2fa: false });

  // API keys cannot manage security.
  const keyAuth = { org_id: "org1", user_id: "user1", role: "admin", via: "api_key", key_id: "k1", access_level: "full", abilities: ["*"] };
  assert.equal((await call(mods.security, "POST", "/api/security/logout-all", keyAuth, {})).status, 403);

  // Logout-all revokes earlier sessions.
  const issuedAt = Math.floor(Date.now() / 1000) - 60;
  assert.equal(await isSessionRevoked(env, { sub: "user1", iat: issuedAt }), false);
  const logout = await call(mods.security, "POST", "/api/security/logout-all", ownerAuth, {});
  assert.equal(logout.body.data.logged_out_everywhere, true);
  assert.equal(await isSessionRevoked(env, { sub: "user1", iat: issuedAt }), true);
  const activity = await call(mods.security, "GET", "/api/security/login-activity", ownerAuth);
  assert.ok(activity.body.data.data.some((a) => a.event === "logout_all"));

  const disabled = await call(mods.security, "POST", "/api/security/2fa/disable", ownerAuth, { password: "correct-password" });
  assert.equal(disabled.body.data.totp_enabled, false);
  assert.equal(generateRecoveryCodes(3).length, 3);
});

test("security: passkey ceremony, audit log filter/export, failed sends", async () => {
  const { env, mods } = await setup();
  const options = await call(mods.security, "POST", "/api/security/passkeys/register/options", ownerAuth, {});
  assert.ok(options.body.data.challenge);
  const registered = await call(mods.security, "POST", "/api/security/passkeys/register/verify", ownerAuth, {
    credential_id: "cred-1", public_key: "pub", transports: ["internal"], name: "MacBook", challenge: options.body.data.challenge,
  });
  assert.equal(registered.status, 201);
  const replay = await call(mods.security, "POST", "/api/security/passkeys/register/verify", ownerAuth, {
    credential_id: "cred-2", challenge: options.body.data.challenge,
  });
  assert.equal(replay.status, 400, "challenge is single-use");

  const authOptions = await call(mods.security, "POST", "/api/security/passkeys/auth/options", ownerAuth, {});
  assert.equal(authOptions.body.data.allowCredentials[0].id, "cred-1");
  const authVerify = await call(mods.security, "POST", "/api/security/passkeys/auth/verify", ownerAuth, {
    credential_id: "cred-1", challenge: authOptions.body.data.challenge, counter: 1,
  });
  assert.equal(authVerify.body.data.verified, true);
  assert.equal(authVerify.body.data.user_id, "user1");
  const removed = await call(mods.security, "DELETE", `/api/security/passkeys/${registered.body.data.id}`, ownerAuth);
  assert.equal(removed.body.data.deleted, true);

  await run(env, `INSERT INTO scheduled_sends (id, org_id, to_email, status, error, created_at) VALUES ('s1','org1','x@y.example','failed','SMTP timeout','2026-01-03T00:00:00Z')`);
  await run(env, `INSERT INTO scheduled_sends (id, org_id, to_email, status, error, created_at) VALUES ('s2','org1','z@y.example','bounced','Mailbox full','2026-01-04T00:00:00Z')`);
  await run(env, `INSERT INTO scheduled_sends (id, org_id, to_email, status, created_at) VALUES ('s3','org2','q@y.example','failed','2026-01-05T00:00:00Z')`);
  const failed = await call(mods.security, "GET", "/api/failed-sends", ownerAuth);
  assert.equal(failed.body.data.data.length, 2);
  const onlyBounced = await call(mods.security, "GET", "/api/failed-sends?status=bounced", ownerAuth);
  assert.equal(onlyBounced.body.data.data.length, 1);

  const audit = await call(mods.security, "GET", "/api/audit-logs?action=passkey_registered", ownerAuth);
  assert.equal(audit.body.data.data.length, 1);
  const exported = await call(mods.security, "GET", "/api/audit-logs/export", ownerAuth);
  assert.match(exported.headers.get("content-type"), /text\/csv/);
  assert.match(exported.text, /created_at,actor_email,action/);
  assert.match(exported.text, /passkey_registered/);
  const memberDenied = await call(mods.security, "GET", "/api/audit-logs", { ...ownerAuth, role: "member" });
  assert.equal(memberDenied.status, 403);
});

test("cron + queue run clean; unrelated routes fall through as null", async () => {
  const { env, mods } = await setup();
  await creditBalance(env, "org1");
  for (const mod of Object.values(mods)) await mod.cron(env);
  assert.equal(await mods.webhooks.queue(env, { type: "something_else" }), false);
  assert.equal(await mods.webhooks.queue(env, { type: "webhook_event", org_id: "org1", event: "email.sent", payload: {} }), true);
  for (const mod of Object.values(mods)) {
    const res = await mod.routes(req("GET", "/api/campaigns"), env,
      new URL("https://warmbly.example/api/campaigns"), ["api", "campaigns"], ownerAuth);
    assert.equal(res, null, "must not shadow other modules");
    const pub = await mod.publicRoutes(req("GET", "/"), env, new URL("https://warmbly.example/"), []);
    assert.equal(pub, null);
  }
});

test("module contract: tables, columns, openapi, ui snippets parse", async () => {
  const { mods } = await setup();
  for (const [name, mod] of Object.entries(mods)) {
    assert.ok(Array.isArray(mod.tables), name);
    assert.ok(mod.columns && typeof mod.columns === "object", name);
    assert.equal(typeof mod.routes, "function", name);
    assert.equal(typeof mod.publicRoutes, "function", name);
    assert.equal(typeof mod.cron, "function", name);
    assert.ok(mod.openapi.length >= 5, name);
    for (const entry of mod.openapi) {
      assert.ok(entry.method && entry.path && entry.summary && entry.tag, `${name}: ${JSON.stringify(entry)}`);
    }
    assert.match(mod.ui, /^<script>/, name);
    const code = mod.ui.replace(/^<script>/, "").replace(/<\/script>$/, "");
    new Function(code); // parses as valid JS
    assert.match(code, /registerSection/, name);
  }
});
