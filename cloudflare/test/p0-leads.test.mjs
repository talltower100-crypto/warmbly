// S2+S3 (tags, leads, labels) unit/integration tests against an in-memory
// SQLite D1 stand-in. No network, no real email.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createTags, validateVariables } from "../src/p0/tags.js";
import { createLeads } from "../src/p0/leads.js";
import { createLabels, applyLabel, classifyAndLabel, parseReturnDate } from "../src/p0/labels.js";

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

const BASE_SCHEMA = [
  `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL)`,
  `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, provider TEXT NOT NULL DEFAULT 'smtp', status TEXT NOT NULL DEFAULT 'connected', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(list_id, contact_id))`,
  `CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'manual', source TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE campaign_steps (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_order INTEGER NOT NULL DEFAULT 1, subject TEXT NOT NULL, body TEXT, delay_days INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE campaign_mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(campaign_id, mailbox_id))`,
  `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT NOT NULL, subject TEXT, status TEXT NOT NULL DEFAULT 'queued', scheduled_at TEXT NOT NULL, sent_at TEXT, tracking_token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)`,
  `CREATE TABLE org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
  `CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT NOT NULL)`,
];

async function setup() {
  const env = { DB: fakeD1() };
  for (const sql of BASE_SCHEMA) await env.DB.prepare(sql).run();
  const events = [];
  const deps = {
    all: async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).all()).results,
    one: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).first(),
    run: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).run(),
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    isEmail: (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim()),
    domainOf: (email) => String(email || "").split("@")[1] || "",
    fireEvent: async (e, orgId, event, payload) => { events.push({ orgId, event, payload }); },
    fireWebhooks: async (e, orgId, event, payload) => { events.push({ orgId, event, payload }); },
  };
  const modules = [createTags(deps), createLeads(deps), createLabels(deps)];
  // Mimic p0.js migrate: tables, then additive columns.
  for (const m of modules) {
    for (const sql of m.tables || []) await deps.run(env, sql);
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const have = new Set((await deps.all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
      for (const [col, type] of cols) {
        if (!have.has(col)) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
      }
    }
  }
  const org = "org1", otherOrg = "org2";
  const t = new Date().toISOString();
  await deps.run(env, `INSERT INTO organizations VALUES (?,?,?)`, org, "Acme", t);
  await deps.run(env, `INSERT INTO organizations VALUES (?,?,?)`, otherOrg, "Other", t);
  await deps.run(env, `INSERT INTO users VALUES (?,?,?,?,?,?,?)`, "u1", org, "one@acme.test", "One", "x", "owner", t);
  await deps.run(env, `INSERT INTO users VALUES (?,?,?,?,?,?,?)`, "u2", org, "two@acme.test", "Two", "x", "member", t);
  const auth = { org_id: org, user_id: "u1", email: "one@acme.test", role: "owner", via: "session" };
  async function call(method, path, body, authOverride) {
    const url = new URL("https://example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const req = new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const m of modules) {
      const res = await m.routes(req, env, url, seg, authOverride || auth);
      if (res) return { status: res.status, body: await res.json() };
    }
    return { status: 404, body: { ok: false, error: "no route" } };
  }
  async function addLead(email, extra = {}) {
    const id = crypto.randomUUID();
    await deps.run(env,
      `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      id, extra.org_id || org, email, extra.first_name || "Lead", extra.last_name || "Person",
      extra.company || "Acme Co", extra.status || "not_contacted",
      extra.created_at || t, t);
    return id;
  }
  return { env, deps, modules, events, org, otherOrg, auth, call, addLead };
}

test("tags seed ESP/SEG defaults and CRUD is org-scoped", async () => {
  const { call, org, otherOrg } = await setup();
  const list = await call("GET", "/api/tags");
  assert.equal(list.status, 200);
  const names = list.body.data.data.map((t) => t.name);
  assert.ok(names.includes("ESP: Gmail") && names.includes("SEG: Proofpoint") && names.includes("Hot lead"));
  const created = await call("POST", "/api/tags", { name: "Enterprise", color: "#111111" });
  assert.equal(created.status, 201);
  const dupe = await call("POST", "/api/tags", { name: "enterprise" });
  assert.equal(dupe.status, 409);
  const other = await call("GET", "/api/tags/" + created.body.data.id, undefined,
    { org_id: otherOrg, user_id: "x", role: "owner", via: "session" });
  assert.equal(other.status, 404);
  const system = list.body.data.data.find((t) => t.name === "ESP: Gmail");
  const delSystem = await call("DELETE", "/api/tags/" + system.id);
  assert.equal(delSystem.status, 400);
});

test("tag attach single+bulk fires one webhook per changed record; skip_webhooks silences", async () => {
  const { call, events, addLead } = await setup();
  const a = await addLead("a@x.test"), b = await addLead("b@x.test"), c = await addLead("c@x.test");
  const tag = (await call("POST", "/api/tags", { name: "Warm" })).body.data;
  const one = await call("POST", `/api/tags/${tag.id}/attach`, { record_type: "lead", record_id: a });
  assert.equal(one.body.data.changed, 1);
  assert.equal(events.filter((e) => e.event === "tag.attached").length, 1);
  const bulk = await call("POST", `/api/tags/${tag.id}/attach`, { record_type: "lead", record_ids: [a, b, c] });
  assert.equal(bulk.body.data.changed, 2, "already-tagged record does not re-fire");
  assert.equal(events.filter((e) => e.event === "tag.attached").length, 3);
  const records = await call("GET", `/api/tags/${tag.id}/records?record_type=lead`);
  assert.equal(records.body.data.data.length, 3);
  const removed = await call("POST", `/api/tags/${tag.id}/remove`,
    { record_type: "lead", record_ids: [a, b], skip_webhooks: true });
  assert.equal(removed.body.data.changed, 2);
  assert.equal(events.filter((e) => e.event === "tag.removed").length, 0);
  const removedLoud = await call("POST", `/api/tags/${tag.id}/remove`, { record_type: "lead", record_id: c });
  assert.equal(removedLoud.body.data.changed, 1);
  assert.equal(events.filter((e) => e.event === "tag.removed").length, 1);
  // Campaign/mailbox/list record types validate against their tables.
  const bad = await call("POST", `/api/tags/${tag.id}/attach`, { record_type: "mailbox", record_id: "nope" });
  assert.equal(bad.body.data.results[0].ok, false);
});

test("custom variables: reserved blocked, case-insensitive, defaults, validation", async () => {
  const { call, env, org, addLead } = await setup();
  const reserved = await call("POST", "/api/custom-variables", { name: "First_Name" });
  assert.equal(reserved.status, 400);
  assert.equal(reserved.body.code, "reserved_variable");
  const created = await call("POST", "/api/custom-variables",
    { name: "Pain Point", default_value: "pipeline" });
  assert.equal(created.status, 201);
  assert.equal(created.body.data.name, "pain_point");
  const dupe = await call("POST", "/api/custom-variables", { name: "PAIN_POINT" });
  assert.equal(dupe.status, 409);
  assert.deepEqual(await validateVariables(env, org, "Hi {{first_name}}, about {{PAIN_POINT}} and {{unknown_thing}}"),
    ["unknown_thing"]);
  const viaApi = await call("POST", "/api/custom-variables/validate",
    { subject: "For {{company}}", body: "{{pain_point}} {{mystery}}" });
  assert.equal(viaApi.body.data.valid, false);
  assert.deepEqual(viaApi.body.data.unknown, ["mystery"]);
  const lead = await addLead("cv@x.test");
  const defaults = await call("GET", `/api/leads/${lead}/custom-values`);
  assert.equal(defaults.body.data.values.pain_point, "pipeline");
  await call("PATCH", `/api/leads/${lead}/custom-values`, { values: { Pain_Point: "churn" } });
  const after = await call("GET", `/api/leads/${lead}/custom-values`);
  assert.equal(after.body.data.values.pain_point, "churn");
});

test("lead list filters, cursor paging and summary", async () => {
  const { call, deps, env, org, addLead } = await setup();
  for (let i = 0; i < 5; i++) {
    await addLead(`lead${i}@x.test`, { created_at: new Date(Date.now() - i * 1000).toISOString() });
  }
  const paused = await addLead("paused@x.test", { status: "paused" });
  await deps.run(env, `UPDATE contacts SET esp='gmail', seg='proofpoint' WHERE id=?`, paused);
  const page1 = await call("GET", "/api/leads?limit=2");
  assert.equal(page1.body.data.data.length, 2);
  assert.equal(page1.body.data.has_more, true);
  const page2 = await call("GET", "/api/leads?limit=2&starting_after=" + page1.body.data.next_starting_after);
  assert.equal(page2.body.data.data.length, 2);
  assert.notEqual(page2.body.data.data[0].id, page1.body.data.data[0].id);
  const filtered = await call("GET", "/api/leads?status=paused&esp=gmail&seg=proofpoint");
  assert.deepEqual(filtered.body.data.data.map((l) => l.email), ["paused@x.test"]);
  const search = await call("GET", "/api/leads?search=lead3@");
  assert.deepEqual(search.body.data.data.map((l) => l.email), ["lead3@x.test"]);
  const summary = await call("GET", "/api/leads/summary");
  assert.equal(summary.body.data.total, 6);
  assert.equal(summary.body.data.by_status.paused, 1);
  assert.equal(summary.body.data.by_esp.gmail, 1);
  void org;
});

test("lead pause/resume keeps the same step; bulk pause/resume works", async () => {
  const { call, deps, env, org, addLead } = await setup();
  const lead = await addLead("pause@x.test", { status: "contacted" });
  const sendId = crypto.randomUUID();
  await deps.run(env,
    `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, to_email, status, scheduled_at, tracking_token, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    sendId, org, "camp1", "step2", lead, "pause@x.test", "queued",
    new Date(Date.now() - 3600000).toISOString(), crypto.randomUUID(), new Date().toISOString());
  const paused = await call("POST", `/api/leads/${lead}/pause`, { reason: "Holiday" });
  assert.equal(paused.body.data.status, "paused");
  assert.equal(paused.body.data.paused_sends, 1);
  let send = await deps.one(env, `SELECT * FROM scheduled_sends WHERE id=?`, sendId);
  assert.equal(send.status, "paused");
  const resumed = await call("POST", `/api/leads/${lead}/resume`, {});
  assert.equal(resumed.body.data.status, "contacted", "restores pre-pause status");
  assert.equal(resumed.body.data.resumed_sends, 1);
  send = await deps.one(env, `SELECT * FROM scheduled_sends WHERE id=?`, sendId);
  assert.equal(send.status, "queued");
  assert.equal(send.step_id, "step2", "resumes at the same step");
  assert.ok(send.scheduled_at >= new Date(Date.now() - 5000).toISOString(), "past schedule bumped to now");
  const other = await addLead("bulk@x.test");
  const bulkPause = await call("POST", "/api/leads/pause", { ids: [lead, other] });
  assert.equal(bulkPause.body.data.changed, 2);
  const bulkResume = await call("POST", "/api/leads/resume", { ids: [lead, other] });
  assert.equal(bulkResume.body.data.changed, 2);
  const timeline = await call("GET", `/api/leads/${lead}/activities`);
  assert.ok(timeline.body.data.data.some((a) => a.type === "paused"));
  assert.ok(timeline.body.data.data.some((a) => a.type === "resumed"));
});

test("bulk upsert PUT replaces, PATCH merges; import options matrix", async () => {
  const { call } = await setup();
  const put = await call("PUT", "/api/leads/bulk", { leads: [
    { email: "up@x.test", first_name: "Up", company: "Co" },
    { email: "bad-email" },
  ] });
  assert.equal(put.body.data.created, 1);
  assert.equal(put.body.data.failed, 1);
  const patch = await call("PATCH", "/api/leads/bulk", { leads: [{ email: "up@x.test", title: "VP" }] });
  assert.equal(patch.body.data.updated, 1);
  let lead = (await call("GET", "/api/leads?search=up@x.test")).body.data.data[0];
  assert.equal(lead.company, "Co", "PATCH keeps untouched fields");
  assert.equal(lead.title, "VP");
  await call("PUT", "/api/leads/bulk", { leads: [{ email: "up@x.test", first_name: "Up" }] });
  lead = (await call("GET", "/api/leads?search=up@x.test")).body.data.data[0];
  assert.equal(lead.company, null, "PUT replaces missing fields with null");

  // Import: mapping + skip-if-active + verify flag + custom column auto-map.
  const imp = await call("POST", "/api/leads/import", {
    rows: [
      { "Email Address": "new@x.test", "First": "New", "Pain": "hiring" },
      { "Email Address": "up@x.test", "First": "Changed" },
    ],
    mapping: { email: "Email Address", first_name: "First" },
    skip_if_active: true, verify_on_upload: true,
  });
  assert.equal(imp.status, 201);
  assert.equal(imp.body.data.stats.created, 1);
  assert.equal(imp.body.data.stats.skipped, 1);
  const created = (await call("GET", "/api/leads?search=new@x.test")).body.data.data[0];
  assert.equal(created.verification_status, "pending");
  const values = await call("GET", `/api/leads/${created.id}/custom-values`);
  assert.equal(values.body.data.values.pain, "hiring");
  const job = await call("GET", "/api/leads/import/" + imp.body.data.import_id);
  assert.equal(job.body.data.options.verify_on_upload, true);

  // Overwrite + resume-completed.
  await call("PATCH", `/api/leads/${created.id}`, { status: "completed" });
  const imp2 = await call("POST", "/api/leads/import", {
    rows: [{ email: "new@x.test", first_name: "Renamed" }],
    overwrite: true, resume_completed: true,
  });
  assert.equal(imp2.body.data.stats.updated, 1);
  assert.equal(imp2.body.data.stats.resumed, 1);
  const after = (await call("GET", "/api/leads?search=new@x.test")).body.data.data[0];
  assert.equal(after.first_name, "Renamed");
  assert.equal(after.status, "contacted");
});

test("assign round-robin, associates, replace lead, campaign move/stop", async () => {
  const { call, deps, env, org, addLead } = await setup();
  const a = await addLead("rr1@x.test"), b = await addLead("rr2@x.test");
  const assigned = await call("POST", "/api/leads/assign", { ids: [a, b], round_robin: true });
  const assignees = assigned.body.data.results.map((r) => r.assigned_to);
  assert.deepEqual(new Set(assignees), new Set(["u1", "u2"]), "round-robin spreads across members");

  const assoc = await call("POST", `/api/leads/${a}/associates`, { email: "assistant@x.test", name: "Assistant" });
  assert.equal(assoc.status, 201);
  const assocList = await call("GET", `/api/leads/${a}/associates`);
  assert.equal(assocList.body.data.data.length, 1);

  // Campaign move/stop with pending sends.
  const t = new Date().toISOString();
  await deps.run(env, `INSERT INTO lists VALUES (?,?,?,?,?,?)`, "list1", org, "L1", null, t, t);
  await deps.run(env, `INSERT INTO lists VALUES (?,?,?,?,?,?)`, "list2", org, "L2", null, t, t);
  await deps.run(env, `INSERT INTO campaigns (id, org_id, name, status, list_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
    "campA", org, "A", "active", "list1", t, t);
  await deps.run(env, `INSERT INTO campaigns (id, org_id, name, status, list_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
    "campB", org, "B", "active", "list2", t, t);
  await deps.run(env, `INSERT INTO list_contacts VALUES (?,?,?,?,?)`, crypto.randomUUID(), org, "list1", a, t);
  const sendId = crypto.randomUUID();
  await deps.run(env,
    `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, to_email, status, scheduled_at, tracking_token, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    sendId, org, "campA", "s1", a, "rr1@x.test", "queued", t, crypto.randomUUID(), t);
  const moved = await call("POST", `/api/leads/${a}/campaigns/campA/move`, { to_campaign_id: "campB" });
  assert.equal(moved.body.data.cancelled_sends, 1);
  const inB = await deps.one(env, `SELECT * FROM list_contacts WHERE list_id='list2' AND contact_id=?`, a);
  assert.ok(inB);
  const inCampaign = await call("GET", "/api/leads?campaign=campB");
  assert.ok(inCampaign.body.data.data.some((l) => l.id === a));

  // Replace transfers pending sends to the new address.
  const send2 = crypto.randomUUID();
  await deps.run(env,
    `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, to_email, status, scheduled_at, tracking_token, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    send2, org, "campB", "s1", a, "rr1@x.test", "queued", t, crypto.randomUUID(), t);
  const replaced = await call("POST", `/api/leads/${a}/replace`, { email: "rr1-new@x.test" });
  assert.equal(replaced.status, 201);
  assert.equal(replaced.body.data.transferred_sends, 1);
  const send = await deps.one(env, `SELECT * FROM scheduled_sends WHERE id=?`, send2);
  assert.equal(send.to_email, "rr1-new@x.test");
  const old = await deps.one(env, `SELECT status FROM contacts WHERE id=?`, a);
  assert.equal(old.status, "skipped");
});

test("labels seed system set; manual apply fires actions exactly once; undo restores", async () => {
  const { call, deps, env, addLead } = await setup();
  const list = await call("GET", "/api/labels");
  const names = list.body.data.data.map((l) => l.name);
  for (const n of ["Interested", "Not Interested", "Out of Office", "Automatic Reply", "Meeting Booked",
    "Meeting Completed", "Wrong Person", "Closed", "Do Not Contact"]) assert.ok(names.includes(n), n);
  const lead = await addLead("dnc@x.test");
  const applied = await call("POST", `/api/leads/${lead}/label`, { label: "Do Not Contact" });
  assert.equal(applied.body.data.changed, true);
  assert.ok(applied.body.data.actions.some((a) => a.action === "auto_blocklist"));
  const again = await call("POST", `/api/leads/${lead}/label`, { label: "Do Not Contact" });
  assert.equal(again.body.data.changed, false, "re-applying current label is a no-op");
  const suppressions = await deps.all(env, `SELECT * FROM suppressions WHERE org_id='org1'`);
  assert.equal(suppressions.length, 1, "blocklist written exactly once");
  const history = await call("GET", `/api/leads/${lead}/labels`);
  assert.equal(history.body.data.data.length, 1);
  const undone = await call("POST", `/api/leads/${lead}/label/undo`, {});
  assert.equal(undone.body.data.label, null);
  const after = await deps.one(env, `SELECT label_id FROM contacts WHERE id=?`, lead);
  assert.equal(after.label_id, null);
});

test("manual label does not auto-assign; AI label round-robin assigns", async () => {
  const { call, env, org, deps, addLead } = await setup();
  await call("GET", "/api/labels"); // seed
  const manual = await addLead("manual@x.test");
  const appliedManual = await applyLabel(env, org, manual, "Interested", "manual", null, { fireEvent: deps.fireEvent });
  assert.equal(appliedManual.changed, true);
  assert.ok(!appliedManual.actions.some((a) => a.action === "auto_assign"), "manual change must not auto-assign");
  let row = await deps.one(env, `SELECT assigned_to FROM contacts WHERE id=?`, manual);
  assert.equal(row.assigned_to, null);

  const ai1 = await addLead("ai1@x.test"), ai2 = await addLead("ai2@x.test");
  const r1 = await applyLabel(env, org, ai1, "Interested", "ai", 0.9, { fireEvent: deps.fireEvent });
  const r2 = await applyLabel(env, org, ai2, "Interested", "ai", 0.9, { fireEvent: deps.fireEvent });
  const a1 = r1.actions.find((a) => a.action === "auto_assign");
  const a2 = r2.actions.find((a) => a.action === "auto_assign");
  assert.ok(a1 && a2, "AI-applied label auto-assigns");
  assert.notEqual(a1.assigned_to, a2.assigned_to, "round-robin rotates");
  row = await deps.one(env, `SELECT assigned_to FROM contacts WHERE id=?`, ai1);
  assert.equal(row.assigned_to, a1.assigned_to);
});

test("label actions: forward, subsequence intent, notify, CRM flag, domain blocklist", async () => {
  const { call, deps, env, org, addLead } = await setup();
  const created = await call("POST", "/api/labels", {
    name: "Escalate", sentiment: "positive",
    actions: {
      auto_blocklist: { domain: true },
      auto_forward: { to: "boss@acme.test" },
      enroll_subsequence: { subsequence_id: "sub1" },
      notify: true, crm_sync: true,
    },
  });
  assert.equal(created.status, 201);
  const lead = await addLead("esc@bigco.test");
  const result = await applyLabel(env, org, lead, "Escalate", "ai", 0.95, { fireEvent: deps.fireEvent });
  const kinds = result.actions.map((a) => a.action);
  for (const k of ["auto_blocklist", "auto_blocklist_domain", "auto_forward", "enroll_subsequence", "notify", "crm_sync"]) {
    assert.ok(kinds.includes(k), k);
  }
  const domainRow = await deps.one(env, `SELECT * FROM suppressions WHERE email='*@bigco.test'`);
  assert.ok(domainRow);
  const fwd = await deps.one(env, `SELECT * FROM label_forwards WHERE lead_id=?`, lead);
  assert.equal(fwd.to_email, "boss@acme.test");
  assert.equal(fwd.status, "pending");
  const pending = await deps.one(env, `SELECT * FROM subsequence_enrollments_pending WHERE lead_id=?`, lead);
  assert.equal(pending.subsequence_id, "sub1");
  const contact = await deps.one(env, `SELECT crm_sync_pending FROM contacts WHERE id=?`, lead);
  assert.equal(contact.crm_sync_pending, 1);
  // Idempotent replay does not duplicate intent rows.
  const lead2 = await addLead("esc2@bigco.test");
  await applyLabel(env, org, lead2, "Escalate", "ai", 0.95, { idempotency_key: "k1", fireEvent: deps.fireEvent });
  const replay = await applyLabel(env, org, lead2, "Interested", "ai", 0.95, { idempotency_key: "k1", fireEvent: deps.fireEvent });
  assert.equal(replay.replayed, true);
  const forwards = await deps.all(env, `SELECT * FROM label_forwards WHERE lead_id=?`, lead2);
  assert.equal(forwards.length, 1);
});

test("OOO date parsing and auto-resume scheduling", async () => {
  const now = new Date("2026-12-31T12:00:00Z");
  assert.equal(parseReturnDate("I am out of office and will return on January 5, 2027.", now), "2027-01-05T09:00:00.000Z");
  assert.equal(parseReturnDate("Back on 2027-01-12.", now), "2027-01-12T09:00:00.000Z");
  assert.equal(parseReturnDate("Out until 5 January.", now), "2027-01-05T09:00:00.000Z");
  assert.equal(parseReturnDate("Returning in two weeks.", now), "2027-01-14T09:00:00.000Z");
  assert.equal(parseReturnDate("No date mentioned here.", now), null);

  const { call, deps, env, org, modules, addLead } = await setup();
  await call("GET", "/api/labels");
  const lead = await addLead("ooo@x.test", { status: "contacted" });
  const sendId = crypto.randomUUID();
  await deps.run(env,
    `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, to_email, status, scheduled_at, tracking_token, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    sendId, org, "camp1", "s2", lead, "ooo@x.test", "queued",
    new Date().toISOString(), crypto.randomUUID(), new Date().toISOString());
  const future = new Date(Date.now() + 7 * 86400000);
  const text = `Thanks for your email. I am out of office and will return on ${future.toISOString().slice(0, 10)}.`;
  const result = await classifyAndLabel(env, org, lead, text, { fireEvent: deps.fireEvent });
  assert.equal(result.labeled, true);
  assert.equal(result.label.name, "Out of Office");
  assert.ok(result.paused_until);
  let contact = await deps.one(env, `SELECT status, paused_until FROM contacts WHERE id=?`, lead);
  assert.equal(contact.status, "paused");
  assert.equal(contact.paused_until, result.paused_until);
  let send = await deps.one(env, `SELECT status FROM scheduled_sends WHERE id=?`, sendId);
  assert.equal(send.status, "paused");
  // Move the return date into the past and run cron: lead resumes same step.
  await deps.run(env, `UPDATE contacts SET paused_until=? WHERE id=?`,
    new Date(Date.now() - 3600000).toISOString(), lead);
  for (const m of modules) if (m.cron) await m.cron(env);
  contact = await deps.one(env, `SELECT status, paused_until FROM contacts WHERE id=?`, lead);
  assert.equal(contact.status, "contacted");
  assert.equal(contact.paused_until, null);
  send = await deps.one(env, `SELECT status, step_id FROM scheduled_sends WHERE id=?`, sendId);
  assert.equal(send.status, "queued");
  assert.equal(send.step_id, "s2");
});

test("classifyAndLabel keyword rules, threshold and trigger scope", async () => {
  const { call, env, org, deps, addLead } = await setup();
  await call("GET", "/api/labels");
  const lead = await addLead("cls@x.test");
  const interested = await classifyAndLabel(env, org, lead,
    "This sounds good, please send me more details.", { fireEvent: deps.fireEvent });
  assert.equal(interested.labeled, true);
  assert.equal(interested.label.name, "Interested");
  const vague = await addLead("vague@x.test");
  const none = await classifyAndLabel(env, org, vague, "Hmm, ok.", { fireEvent: deps.fireEvent });
  assert.equal(none.labeled, false);
  assert.equal(none.reason, "no_match");

  // Raise the threshold above the keyword confidence: stays unlabeled.
  const labels = (await call("GET", "/api/labels")).body.data.data;
  const notInterested = labels.find((l) => l.name === "Not Interested");
  await call("PATCH", `/api/labels/${notInterested.id}`, { confidence_threshold: 0.99 });
  const picky = await addLead("picky@x.test");
  const low = await classifyAndLabel(env, org, picky, "Not interested, thanks.", { fireEvent: deps.fireEvent });
  assert.equal(low.labeled, false);
  assert.equal(low.reason, "low_confidence");

  // First-reply-only scope: second classification is skipped.
  const meeting = labels.find((l) => l.name === "Meeting Booked");
  await call("PATCH", `/api/labels/${meeting.id}`, { trigger_scope: "first" });
  const first = await classifyAndLabel(env, org, lead, "Booked — see you then.", { fireEvent: deps.fireEvent });
  assert.equal(first.labeled, false);
  assert.equal(first.reason, "first_reply_only");
});

test("classifyAndLabel uses Workers AI when bound and honours the workspace prompt", async () => {
  const { call, env, org, deps, addLead } = await setup();
  await call("GET", "/api/labels");
  await call("PUT", "/api/labels/settings", { label_prompt: "Treat pricing questions as Interested." });
  const settings = await call("GET", "/api/labels/settings");
  assert.equal(settings.body.data.label_prompt, "Treat pricing questions as Interested.");
  let seenPrompt = "";
  env.AI = {
    async run(model, input) {
      seenPrompt = input.messages.map((m) => m.content).join("\n");
      return { response: '{"label":"Interested","confidence":0.91}' };
    },
  };
  const lead = await addLead("ai-cls@x.test");
  const result = await classifyAndLabel(env, org, lead, "What does it cost?", { fireEvent: deps.fireEvent });
  assert.equal(result.labeled, true);
  assert.equal(result.provider, "workers_ai");
  assert.ok(seenPrompt.includes("Treat pricing questions as Interested."));
  assert.ok(seenPrompt.includes("Interested"));
});

test("read-only API keys cannot write; openapi covers routes; UI registers one section", async () => {
  const { call, modules } = await setup();
  const readOnly = { org_id: "org1", user_id: null, role: "member", via: "api_key", access_level: "read", abilities: ["*"] };
  const denied = await call("POST", "/api/tags", { name: "Nope" }, readOnly);
  assert.equal(denied.status, 403);
  const noAbility = { org_id: "org1", user_id: null, role: "member", via: "api_key", access_level: "full", abilities: ["campaigns:read"] };
  const denied2 = await call("GET", "/api/leads", undefined, noAbility);
  assert.equal(denied2.status, 403);
  const entries = modules.flatMap((m) => m.openapi || []);
  assert.ok(entries.length >= 40, `openapi entries: ${entries.length}`);
  for (const path of ["/api/tags", "/api/custom-variables", "/api/leads", "/api/leads/bulk",
    "/api/leads/import", "/api/labels", "/api/leads/{id}/label"]) {
    assert.ok(entries.some((e) => e.path === path), path);
  }
  const ui = modules.map((m) => m.ui || "").join("\n");
  assert.equal((ui.match(/registerSection/g) || []).length, 1);
  assert.ok(ui.includes('"Tags & Labels"'));
});
