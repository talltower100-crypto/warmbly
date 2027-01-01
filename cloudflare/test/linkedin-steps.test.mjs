// LinkedIn sequence steps QA: simulated end to end (import URLs, mixed
// email + LinkedIn plan, connection accepted then message, no-reply
// follow-up, reply stops, daily caps, 300 character note limit) plus the
// gated partner provider adapter and webhook. No real LinkedIn actions.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createLinkedInSteps, normalizeLinkedInUrl, mapLinkedInColumns, validateSteps,
} from "../src/p0/linkedin-steps.js";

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
  return { prepare, _db: db };
}

const BASE_SCHEMA = [
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(list_id, contact_id))`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE inbox_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, mailbox_id TEXT, contact_id TEXT, campaign_id TEXT, from_email TEXT NOT NULL, from_name TEXT, subject TEXT, body TEXT, classification TEXT NOT NULL DEFAULT 'unclassified', is_read INTEGER NOT NULL DEFAULT 0, snoozed_until TEXT, direction TEXT NOT NULL DEFAULT 'inbound', received_at TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
];

async function setup(fetchImpl) {
  const env = { DB: fakeD1() };
  for (const sql of BASE_SCHEMA) await env.DB.prepare(sql).run();
  const deps = {
    all: async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).all()).results,
    one: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).first(),
    run: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).run(),
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(
      JSON.stringify({ ok: status < 400, ...(status < 400 ? { data } : { error: data }) }),
      { status, headers: { "content-type": "application/json" } }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    encryptCredential: async (text) => "enc:" + Buffer.from(text).toString("base64"),
    v2: { decryptText: async (stored) => Buffer.from(String(stored).slice(4), "base64").toString() },
    fetchImpl: fetchImpl || (async () => { throw new Error("network disabled in tests"); }),
  };
  const mod = createLinkedInSteps(deps);
  for (const sql of mod.tables) await deps.run(env, sql);
  for (const [table, cols] of Object.entries(mod.columns)) {
    for (const [col, type] of cols) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
  const auth = { org_id: "org1", user_id: "u1", role: "owner", via: "session" };
  async function call(method, path, body, authOverride, headers = {}) {
    const url = new URL("https://example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean);
    const req = new Request(url, { method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await mod.routes(req, env, url, seg, authOverride || auth);
    assert.ok(res, "no route for " + method + " " + path);
    return { status: res.status, body: await res.json() };
  }
  async function publicCall(method, path, body, headers = {}) {
    const url = new URL("https://example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean);
    const req = new Request(url, { method,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body) });
    const res = await mod.publicRoutes(req, env, url, seg);
    assert.ok(res, "no public route for " + path);
    return { status: res.status, body: await res.json() };
  }
  return { env, deps, mod, auth, call, publicCall };
}

const START = "2027-01-04T15:00:00.000Z"; // inside a 09:00-17:00 UTC window
const plusDays = (iso, days) => new Date(new Date(iso).getTime() + days * 86400000).toISOString();

async function seedSenderAndLeads(ctx, { connectCap = 20 } = {}) {
  const sender = await ctx.call("POST", "/api/linkedin/senders", {
    name: "Aidan Sowa", linkedin_url: "linkedin.com/in/aidan-sowa",
    daily_connect_cap: connectCap, daily_message_cap: 50,
    window_start: "09:00", window_end: "17:00", timezone: "UTC" });
  assert.equal(sender.status, 201, JSON.stringify(sender.body));
  const imported = await ctx.call("POST", "/api/linkedin/import-urls", {
    create_list_name: "Founders",
    csv: "email,first_name,last_name,company,linkedin_url\n"
      + "jane@acme.test,Jane,Doe,Acme,https://www.linkedin.com/in/jane-doe/?utm_source=x\n"
      + "bob@beta.test,Bob,Ray,Beta,linkedin.com/in/bob-ray\n"
      + "bad@gamma.test,Bad,Row,Gamma,https://www.linkedin.com/company/gamma\n" });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  return { sender: sender.body.data, imported: imported.body.data };
}

test("profile URL normalization and import column mapping", () => {
  assert.equal(normalizeLinkedInUrl("linkedin.com/in/Jane-Doe/"), "https://www.linkedin.com/in/jane-doe");
  assert.equal(normalizeLinkedInUrl("https://uk.linkedin.com/in/jane-doe?trk=1"), "https://www.linkedin.com/in/jane-doe");
  assert.equal(normalizeLinkedInUrl("https://www.linkedin.com/company/acme"), null);
  assert.equal(normalizeLinkedInUrl("https://example.com/in/jane"), null);
  assert.equal(normalizeLinkedInUrl("jane-doe"), null);
  for (const header of ["linkedin_url", "LinkedIn", "profile_url", "LinkedIn Profile URL"]) {
    const mapped = mapLinkedInColumns(["Email", header], [["a@b.test", "https://www.linkedin.com/in/abc"]]);
    assert.equal(mapped.linkedin_index, 1, header);
    assert.equal(mapped.mapping.email, 0);
  }
  const sniffed = mapLinkedInColumns(["Email", "Social"], [["a@b.test", "https://www.linkedin.com/in/abc"]]);
  assert.equal(sniffed.linkedin_index, 1);
});

test("step validation enforces order and the 300 character note limit", () => {
  assert.match(validateSteps([{ kind: "linkedin_message", body: "hi" }]), /connection request step must come before/);
  assert.match(validateSteps([{ kind: "linkedin_connect", body: "x".repeat(301) }]), /300 character/);
  assert.equal(validateSteps([
    { kind: "linkedin_connect", body: "Hi {{first_name}}" },
    { kind: "linkedin_message", body: "Thanks for connecting" },
    { kind: "linkedin_followup", body: "Floating this up", delay_days: 3 },
  ]), null);
});

test("import URLs, coverage, and a mixed simulated sequence end to end", async () => {
  const ctx = await setup();
  const { sender, imported } = await seedSenderAndLeads(ctx);
  assert.equal(imported.updated, 2);
  assert.equal(imported.created, 2);
  assert.equal(imported.skipped, 1);
  assert.equal(imported.mapping.linkedin_column, "linkedin_url");

  const coverage = await ctx.call("GET", "/api/linkedin/coverage?list_id=" + imported.list_id);
  assert.deepEqual(
    { total: coverage.body.data.total_leads, withUrl: coverage.body.data.with_linkedin_url },
    { total: 2, withUrl: 2 });

  const campaign = "camp1";
  await ctx.deps.run(ctx.env,
    `INSERT INTO campaigns (id, org_id, name, status, list_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
    campaign, "org1", "Founders Q1", "draft", imported.list_id, START, START);

  const plan = await ctx.call("POST", "/api/linkedin/plans", {
    name: "Email plus LinkedIn", campaign_id: campaign, sender_id: sender.id,
    provider: "simulated",
    settings: { simulation: { connection_outcome: "accepted", accept_delay_days: 0 } },
    steps: [
      { kind: "email", subject: "Quick intro", body: "Hi {{first_name}}, quick intro from us.", delay_days: 0 },
      { kind: "linkedin_connect", body: "{Hi|Hello} {{first_name}}, I work with teams like {{company}}. Open to connecting?", delay_days: 1 },
      { kind: "linkedin_message", body: "Thanks for connecting, {{first_name}}. Worth a short look?", delay_days: 0 },
      { kind: "linkedin_followup", body: "Floating this back up, {{first_name}}.", delay_days: 3 },
    ] });
  assert.equal(plan.status, 201, JSON.stringify(plan.body));
  const planId = plan.body.data.id;
  assert.equal(plan.body.data.simulated, true);

  const launch = await ctx.call("POST", "/api/linkedin/plans/" + planId + "/launch",
    { start_at: START });
  assert.equal(launch.status, 200, JSON.stringify(launch.body));
  assert.equal(launch.body.data.enrolled, 2);
  assert.equal(launch.body.data.simulated, true);

  // Email step fired at launch; connect waits a day.
  let actions = (await ctx.call("GET", "/api/linkedin/actions?plan_id=" + planId)).body.data;
  assert.equal(actions.filter((a) => a.kind === "email" && a.status === "simulated_sent").length, 2);
  assert.equal(actions.filter((a) => a.kind === "linkedin_connect").length, 0);

  // Day 1: connection requests fire, simulated acceptance, message fires.
  const day1 = await ctx.call("POST", "/api/linkedin/plans/" + planId + "/advance", { now: plusDays(START, 1) });
  assert.equal(day1.status, 200, JSON.stringify(day1.body));
  actions = (await ctx.call("GET", "/api/linkedin/actions?plan_id=" + planId)).body.data;
  const connects = actions.filter((a) => a.kind === "linkedin_connect");
  assert.equal(connects.length, 2);
  assert.ok(connects.every((a) => a.simulated && !a.body.includes("{{") && a.body.length <= 300));
  assert.ok(connects.some((a) => a.body.includes("Jane")));
  assert.equal(actions.filter((a) => a.kind === "linkedin_connection_accepted").length, 2);
  assert.equal(actions.filter((a) => a.kind === "linkedin_message" && a.status === "simulated_sent").length, 2);
  assert.equal(actions.filter((a) => a.kind === "linkedin_followup").length, 0);

  // One lead replies: sequence stops, reply lands in Unibox.
  const enrollments = (await ctx.call("GET", "/api/linkedin/plans/" + planId + "/enrollments")).body.data;
  const jane = enrollments.find((e) => e.email === "jane@acme.test");
  const reply = await ctx.call("POST", "/api/linkedin/plans/" + planId + "/simulate",
    { enrollment_id: jane.id, action: "reply", body: "Happy to chat next week.", now: plusDays(START, 2) });
  assert.equal(reply.body.data.enrollment.status, "stopped_replied");
  const inbox = await ctx.deps.all(ctx.env, `SELECT * FROM inbox_messages WHERE org_id=?`, "org1");
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].subject, /LinkedIn reply \(simulated\)/);

  // Day 4 (3 days after the message): follow-up fires only for the silent lead.
  await ctx.call("POST", "/api/linkedin/plans/" + planId + "/advance", { now: plusDays(START, 4) });
  actions = (await ctx.call("GET", "/api/linkedin/actions?plan_id=" + planId)).body.data;
  const followups = actions.filter((a) => a.kind === "linkedin_followup" && a.status === "simulated_sent");
  assert.equal(followups.length, 1);
  assert.equal(followups[0].contact_id, enrollments.find((e) => e.email === "bob@beta.test").contact_id);

  const analytics = (await ctx.call("GET", "/api/linkedin/plans/" + planId + "/analytics")).body.data;
  assert.equal(analytics.connection_requests_sent, 2);
  assert.equal(analytics.connections_accepted, 2);
  assert.equal(analytics.acceptance_rate_percent, 100);
  assert.equal(analytics.messages_sent, 2);
  assert.equal(analytics.followups_sent, 1);
  assert.equal(analytics.replies, 1);
});

test("pending connection blocks the message until simulated acceptance; decline stops", async () => {
  const ctx = await setup();
  const { sender, imported } = await seedSenderAndLeads(ctx);
  const plan = await ctx.call("POST", "/api/linkedin/plans", {
    name: "Pending flow", sender_id: sender.id, provider: "simulated",
    settings: { simulation: { connection_outcome: "pending" } },
    steps: [
      { kind: "linkedin_connect", body: "Hi {{first_name}}, open to connecting?" },
      { kind: "linkedin_message", body: "Thanks for connecting, {{first_name}}." },
    ] });
  const planId = plan.body.data.id;
  await ctx.call("POST", "/api/linkedin/plans/" + planId + "/launch",
    { list_id: imported.list_id, start_at: START });
  let actions = (await ctx.call("GET", "/api/linkedin/actions?plan_id=" + planId)).body.data;
  assert.equal(actions.filter((a) => a.kind === "linkedin_connect").length, 2);
  assert.equal(actions.filter((a) => a.kind === "linkedin_message").length, 0);

  // Advancing time alone never sends the message while pending.
  await ctx.call("POST", "/api/linkedin/plans/" + planId + "/advance", { now: plusDays(START, 5) });
  actions = (await ctx.call("GET", "/api/linkedin/actions?plan_id=" + planId)).body.data;
  assert.equal(actions.filter((a) => a.kind === "linkedin_message").length, 0);

  const enrollments = (await ctx.call("GET", "/api/linkedin/plans/" + planId + "/enrollments")).body.data;
  const jane = enrollments.find((e) => e.email === "jane@acme.test");
  const bob = enrollments.find((e) => e.email === "bob@beta.test");
  await ctx.call("POST", "/api/linkedin/plans/" + planId + "/simulate",
    { enrollment_id: jane.id, action: "accept", now: plusDays(START, 5) });
  await ctx.call("POST", "/api/linkedin/plans/" + planId + "/simulate",
    { enrollment_id: bob.id, action: "decline", now: plusDays(START, 5) });
  actions = (await ctx.call("GET", "/api/linkedin/actions?plan_id=" + planId)).body.data;
  const messages = actions.filter((a) => a.kind === "linkedin_message" && a.status === "simulated_sent");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].contact_id, jane.contact_id);
  const after = (await ctx.call("GET", "/api/linkedin/plans/" + planId + "/enrollments")).body.data;
  assert.equal(after.find((e) => e.id === bob.id).status, "stopped_declined");
});

test("per-sender daily connect cap defers extra leads to the next day", async () => {
  const ctx = await setup();
  const { sender, imported } = await seedSenderAndLeads(ctx, { connectCap: 1 });
  const plan = await ctx.call("POST", "/api/linkedin/plans", {
    name: "Capped", sender_id: sender.id, provider: "simulated",
    settings: { simulation: { connection_outcome: "accepted", accept_delay_days: 0 } },
    steps: [
      { kind: "linkedin_connect", body: "Hi {{first_name}}" },
      { kind: "linkedin_message", body: "Thanks {{first_name}}" },
    ] });
  const planId = plan.body.data.id;
  await ctx.call("POST", "/api/linkedin/plans/" + planId + "/launch",
    { list_id: imported.list_id, start_at: START });
  let actions = (await ctx.call("GET", "/api/linkedin/actions?plan_id=" + planId)).body.data;
  assert.equal(actions.filter((a) => a.kind === "linkedin_connect").length, 1);
  await ctx.call("POST", "/api/linkedin/plans/" + planId + "/advance", { now: plusDays(START, 1) });
  actions = (await ctx.call("GET", "/api/linkedin/actions?plan_id=" + planId)).body.data;
  assert.equal(actions.filter((a) => a.kind === "linkedin_connect").length, 2);
});

test("note limit is enforced on save and preview; org scoping holds", async () => {
  const ctx = await setup();
  const tooLong = await ctx.call("POST", "/api/linkedin/plans", {
    name: "Too long", steps: [{ kind: "linkedin_connect", body: "x".repeat(301) }] });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.body.error, /300 character/);
  const preview = await ctx.call("POST", "/api/linkedin/preview",
    { kind: "linkedin_connect", body: "Hi {{first_name}} at {{company}}" });
  assert.equal(preview.body.data.rendered, "Hi Alex at Acme");
  assert.equal(preview.body.data.within_limit, true);

  const { imported } = await seedSenderAndLeads(ctx);
  const other = { org_id: "org2", user_id: "u2", role: "owner", via: "session" };
  const coverage = await ctx.call("GET", "/api/linkedin/coverage", undefined, other);
  assert.equal(coverage.body.data.total_leads, 0);
  const plan = await ctx.call("POST", "/api/linkedin/plans", {
    name: "Mine", steps: [{ kind: "linkedin_connect", body: "Hi" }] });
  const stolen = await ctx.call("GET", "/api/linkedin/plans/" + plan.body.data.id, undefined, other);
  assert.equal(stolen.status, 404);
  assert.ok(imported.list_id);
});

test("partner provider is gated until credentials are saved, then runs via its API and webhook", async () => {
  const calls = [];
  const ctx = await setup(async (url, opts) => {
    calls.push({ url: String(url), opts });
    return { ok: true, status: 200, json: async () => ({ id: "ext1", connection_status: "pending" }) };
  });
  const { sender, imported } = await seedSenderAndLeads(ctx);
  const plan = await ctx.call("POST", "/api/linkedin/plans", {
    name: "Live partner", sender_id: sender.id, provider: "partner",
    steps: [
      { kind: "linkedin_connect", body: "Hi {{first_name}}, open to connecting?" },
      { kind: "linkedin_message", body: "Thanks for connecting, {{first_name}}." },
    ] });
  const planId = plan.body.data.id;
  const gated = await ctx.call("POST", "/api/linkedin/plans/" + planId + "/launch",
    { list_id: imported.list_id, start_at: START });
  assert.equal(gated.status, 409);
  assert.match(gated.body.error, /not configured/);
  assert.equal(calls.length, 0);

  const settings = await ctx.call("PUT", "/api/linkedin/settings/partner", {
    base_url: "https://api.partner.example.com", api_key: "secret-key-123", webhook_secret: "hook-secret" });
  assert.equal(settings.body.data.configured, true);
  assert.ok(!JSON.stringify(settings.body).includes("secret-key-123"), "key is write-only");
  const stored = await ctx.deps.one(ctx.env,
    `SELECT value_encrypted, value_plain FROM org_settings WHERE org_id=? AND key=?`,
    "org1", "linkedin_provider_partner");
  assert.ok(stored.value_encrypted.startsWith("enc:"));
  assert.equal(stored.value_plain, null);

  const launch = await ctx.call("POST", "/api/linkedin/plans/" + planId + "/launch",
    { list_id: imported.list_id, start_at: START });
  assert.equal(launch.status, 200, JSON.stringify(launch.body));
  assert.equal(launch.body.data.simulated, false);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.url === "https://api.partner.example.com/linkedin/connection-requests"));
  assert.ok(calls.every((c) => c.opts.headers.Authorization === "Bearer secret-key-123"));
  assert.ok(!calls.some((c) => c.url.includes("linkedin.com")), "never calls LinkedIn directly");

  const enrollments = (await ctx.call("GET", "/api/linkedin/plans/" + planId + "/enrollments")).body.data;
  const jane = enrollments.find((e) => e.email === "jane@acme.test");
  const badHook = await ctx.publicCall("POST", "/api/linkedin/webhooks/partner",
    { org_id: "org1", enrollment_id: jane.id, event: "connection_accepted" },
    { "x-warmbly-webhook-secret": "wrong" });
  assert.equal(badHook.status, 401);
  const hook = await ctx.publicCall("POST", "/api/linkedin/webhooks/partner",
    { org_id: "org1", enrollment_id: jane.id, event: "connection_accepted" },
    { "x-warmbly-webhook-secret": "hook-secret" });
  assert.equal(hook.status, 200, JSON.stringify(hook.body));
  assert.ok(calls.some((c) => c.url.endsWith("/linkedin/messages")), "message sent after acceptance");

  const replyHook = await ctx.publicCall("POST", "/api/linkedin/webhooks/partner",
    { org_id: "org1", enrollment_id: jane.id, event: "reply", body: "Sounds good, send details." },
    { "x-warmbly-webhook-secret": "hook-secret" });
  assert.equal(replyHook.status, 200);
  assert.ok(replyHook.body.data.inbox_message_id);
  const after = (await ctx.call("GET", "/api/linkedin/plans/" + planId + "/enrollments")).body.data;
  assert.equal(after.find((e) => e.id === jane.id).status, "stopped_replied");
});

test("UI section is registered, labelled simulated, and free of em dashes", async () => {
  const ctx = await setup();
  assert.match(ctx.mod.ui, /registerSection\("linkedin-steps", "LinkedIn Steps"/);
  assert.match(ctx.mod.ui, /Simulated by default/);
  assert.match(ctx.mod.ui, /Simulate accept/);
  assert.ok(!ctx.mod.ui.includes("—"), "no em dashes in UI");
  const js = ctx.mod.ui.replace(/^<script>/, "").replace(/<\/script>$/, "");
  assert.doesNotThrow(() => new Function(js));
});
