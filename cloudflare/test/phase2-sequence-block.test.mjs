// Phase 2 QA: multi-step campaign sequences and Unibox-level blocking,
// exercised end-to-end through the real Worker handlers against an
// in-memory SQLite D1 stand-in (same harness pattern as integration.test).
// Run: node --test test/phase2-sequence-block.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { WorkspaceRoom } from "../src/index.js";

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
function fakeKV() {
  const map = new Map();
  return {
    _map: map,
    async put(key, value) { map.set(key, value instanceof Uint8Array ? value : new Uint8Array(value)); },
    async get(key, opts) {
      const v = map.get(key);
      if (!v) return null;
      if (opts?.type === "arrayBuffer") return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
      if (opts?.type === "json") return JSON.parse(new TextDecoder().decode(v));
      return new TextDecoder().decode(v);
    },
    async delete(key) { map.delete(key); },
    async list({ prefix = "" } = {}) {
      return { keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
  };
}
function fakeRooms() {
  const rooms = new Map();
  return {
    idFromName(name) { return name; },
    get(id) {
      if (!rooms.has(id)) {
        const sockets = [];
        const ctx = { acceptWebSocket(ws) { sockets.push(ws); }, getWebSockets() { return sockets; } };
        rooms.set(id, { room: new WorkspaceRoom(ctx, {}), sockets });
      }
      const entry = rooms.get(id);
      return { fetch: (req) => entry.room.fetch(req), _entry: entry };
    },
  };
}
function makeEnv() {
  const jobs = [];
  return {
    DB: fakeD1(), BODIES: fakeKV(), ROOMS: fakeRooms(),
    AI: { async run() { return { response: "ok" }; } },
    JOBS: { async send(m) { jobs.push(m); } }, _jobs: jobs,
    SESSION_SECRET: "phase2-test-session-secret",
    SETUP_TOKEN: "phase2-test-setup-token",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    APP_NAME: "Warmbly", TRANSPORT: "live", APP_URL: "https://warmbly.example.test",
    AI_MODEL: "@cf/ibm-granite/granite-4.0-h-micro",
  };
}
async function call(env, method, path, { token, body } = {}) {
  const res = await worker.fetch(new Request("https://warmbly.example.test" + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, {});
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, json: parsed, data: parsed?.data, text };
}
async function drainJobs(env) {
  for (const job of env._jobs.splice(0)) {
    await worker.queue({ messages: [{ body: job, ack() {}, retry() {} }] }, env, {});
  }
}
async function signupWithMailbox(env, suffix) {
  const a = await call(env, "POST", "/api/auth/signup", {
    body: { email: `owner-${suffix}@example.com`, password: "password-12345", name: "Owner", org_name: "Org " + suffix },
  });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const token = a.data.token;
  const mb = await call(env, "POST", "/api/mailboxes", {
    token, body: { email: `sender-${suffix}@alpha.example.com`, display_name: "Sender", provider: "gmail", transport: "simulated", daily_cap: 50, spacing_minutes: 0 },
  });
  assert.equal(mb.status, 201, JSON.stringify(mb.json));
  return { token, orgId: a.data.user.org_id, mailboxId: mb.data.id };
}

const sharedEnv = makeEnv();

test("sequence: 3 steps with delays persist, edit, reorder, delete, and send in order", async () => {
  const env = sharedEnv; // migration runs once per process; orgs isolate tests
  const suffix = "seq" + Date.now().toString(36);
  const { token, mailboxId } = await signupWithMailbox(env, suffix);

  const list = await call(env, "POST", "/api/lists", { token, body: { name: "Sequence list" } });
  const contact = await call(env, "POST", "/api/contacts", {
    token, body: { email: `lead-${suffix}@prospect.example.com`, first_name: "Lead", company: "Prospect Co", list_id: list.data.id },
  });
  assert.equal(contact.status, 201, JSON.stringify(contact.json));
  const campaign = await call(env, "POST", "/api/campaigns", {
    token, body: { name: "Three step sequence", list_id: list.data.id, daily_cap: 50, spacing_minutes: 0, mailbox_ids: [mailboxId] },
  });
  assert.equal(campaign.status, 201, JSON.stringify(campaign.json));
  const cid = campaign.data.id;

  // Create Step 1, Step 2 (wait 3 days) and Step 3 (wait 5 days).
  const s1 = await call(env, "POST", `/api/campaigns/${cid}/steps`, {
    token, body: { subject: "Step 1 subject", body: "Hi {{first_name}}, first email.", delay_days: 0 },
  });
  const s2 = await call(env, "POST", `/api/campaigns/${cid}/steps`, {
    token, body: { subject: "Step 2 follow-up", body: "Floating this back up.", delay_days: 3 },
  });
  const s3 = await call(env, "POST", `/api/campaigns/${cid}/steps`, {
    token, body: { subject: "Step 3 last note", body: "Should I close the loop?", delay_days: 5 },
  });
  for (const s of [s1, s2, s3]) assert.equal(s.status, 201, JSON.stringify(s.json));

  // Read back: order, per-step subject/body and delays all persisted.
  let steps = (await call(env, "GET", `/api/campaigns/${cid}/steps`, { token })).data;
  assert.equal(steps.length, 3);
  assert.deepEqual(steps.map((s) => s.step_order), [1, 2, 3]);
  assert.deepEqual(steps.map((s) => s.subject), ["Step 1 subject", "Step 2 follow-up", "Step 3 last note"]);
  assert.deepEqual(steps.map((s) => s.delay_days), [0, 3, 5]);
  assert.match(steps[1].body, /Floating this back up/);
  assert.match(steps[2].body, /close the loop/);

  // Edit Step 2 subject, body and wait through the builder's PATCH.
  const edited = await call(env, "PATCH", `/api/campaigns/${cid}/steps/${s2.data.id}`, {
    token, body: { subject: "Step 2 edited", body: "Edited follow-up body.", delay_days: 2 },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  steps = (await call(env, "GET", `/api/campaigns/${cid}/steps`, { token })).data;
  assert.equal(steps[1].subject, "Step 2 edited");
  assert.match(steps[1].body, /Edited follow-up/);
  assert.equal(steps[1].delay_days, 2);

  // Reorder: move Step 3 above Step 2 (builder renumbers step_order), verify, restore.
  await call(env, "PATCH", `/api/campaigns/${cid}/steps/${s3.data.id}`, { token, body: { step_order: 2 } });
  await call(env, "PATCH", `/api/campaigns/${cid}/steps/${s2.data.id}`, { token, body: { step_order: 3 } });
  steps = (await call(env, "GET", `/api/campaigns/${cid}/steps`, { token })).data;
  assert.deepEqual(steps.map((s) => s.id), [s1.data.id, s3.data.id, s2.data.id], "reorder persisted");
  await call(env, "PATCH", `/api/campaigns/${cid}/steps/${s2.data.id}`, { token, body: { step_order: 2 } });
  await call(env, "PATCH", `/api/campaigns/${cid}/steps/${s3.data.id}`, { token, body: { step_order: 3 } });

  // Add then remove a Step 4; the sequence is back to exactly 3 steps.
  const s4 = await call(env, "POST", `/api/campaigns/${cid}/steps`, {
    token, body: { subject: "Step 4", body: "One more.", delay_days: 7 },
  });
  assert.equal(s4.status, 201);
  const removed = await call(env, "DELETE", `/api/campaigns/${cid}/steps/${s4.data.id}`, { token });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  steps = (await call(env, "GET", `/api/campaigns/${cid}/steps`, { token })).data;
  assert.equal(steps.length, 3);

  // Accelerate follow-up waits (delay_minutes wins over delay_days) and send
  // the whole chain: launch sends Step 1, Step 2 auto-schedules, then Step 3.
  await call(env, "PATCH", `/api/campaigns/${cid}/steps/${s2.data.id}`, { token, body: { delay_minutes: 1 } });
  await call(env, "PATCH", `/api/campaigns/${cid}/steps/${s3.data.id}`, { token, body: { delay_minutes: 1 } });
  const launch = await call(env, "POST", `/api/campaigns/${cid}/launch`, { token, body: {} });
  assert.equal(launch.status, 200, JSON.stringify(launch.json));
  assert.equal(launch.data.scheduled, 1);
  await drainJobs(env);

  let sends = (await call(env, "GET", `/api/campaigns/${cid}/sends`, { token })).data;
  const sendFor = (stepId) => sends.find((s) => s.step_id === stepId);
  assert.equal(sendFor(s1.data.id).status, "simulated_sent", "step 1 sent at launch");
  assert.equal(sendFor(s2.data.id).status, "queued", "step 2 auto-scheduled after step 1");
  assert.ok(new Date(sendFor(s2.data.id).scheduled_at) > new Date(Date.now() - 5000), "step 2 waits before sending");
  assert.equal(sendFor(s3.data.id), undefined, "step 3 not scheduled until step 2 sends");

  env.DB._db.prepare("UPDATE scheduled_sends SET scheduled_at=? WHERE id=?")
    .run(new Date(Date.now() - 1000).toISOString(), sendFor(s2.data.id).id);
  await worker.scheduled({}, env, {});
  await drainJobs(env);
  sends = (await call(env, "GET", `/api/campaigns/${cid}/sends`, { token })).data;
  assert.equal(sendFor(s2.data.id).status, "simulated_sent", "step 2 sent after its wait");
  assert.equal(sendFor(s3.data.id).status, "queued", "step 3 auto-scheduled after step 2");

  env.DB._db.prepare("UPDATE scheduled_sends SET scheduled_at=? WHERE id=?")
    .run(new Date(Date.now() - 1000).toISOString(), sendFor(s3.data.id).id);
  await worker.scheduled({}, env, {});
  await drainJobs(env);
  sends = (await call(env, "GET", `/api/campaigns/${cid}/sends`, { token })).data;
  assert.equal(sendFor(s3.data.id).status, "simulated_sent", "step 3 sent, sequence complete");
  const campaigns = (await call(env, "GET", "/api/campaigns", { token })).data;
  assert.equal(campaigns.find((c) => c.id === cid).status, "completed");
  assert.equal(campaigns.find((c) => c.id === cid).step_count, 3);
});

test("blocking: domain block + suppression stop sends; unblock restores them", async () => {
  const env = sharedEnv; // migration runs once per process; orgs isolate tests
  const suffix = "blk" + Date.now().toString(36);
  const { token, orgId, mailboxId } = await signupWithMailbox(env, suffix);

  const list = await call(env, "POST", "/api/lists", { token, body: { name: "Block list QA" } });
  for (const email of ["blocked@bad.example", "other@bad.example", "ok@good.example"]) {
    const c = await call(env, "POST", "/api/contacts", { token, body: { email, list_id: list.data.id } });
    assert.equal(c.status, 201, JSON.stringify(c.json));
  }

  // Unibox Block action, domain scope: Block List entry + sender suppression.
  const block = await call(env, "POST", "/api/blocklist", {
    token, body: { kind: "domain", value: "bad.example", reason: "Blocked from Unibox", source: "unibox" },
  });
  assert.equal(block.status, 201, JSON.stringify(block.json));
  assert.equal(block.data.kind, "domain");
  const suppression = await call(env, "POST", "/api/suppressions", {
    token, body: { email: "blocked@bad.example", reason: "manual", source: "unibox_block" },
  });
  assert.equal(suppression.status, 201, JSON.stringify(suppression.json));

  // Check endpoint sees the domain block for a different person at the domain.
  const check = await call(env, "POST", "/api/blocklist/check", { token, body: { email: "other@bad.example" } });
  assert.equal(check.data.blocked, true);
  assert.equal(check.data.match.kind, "domain");

  // Launch skips everyone at the blocked domain; only the good contact sends.
  const campaign = await call(env, "POST", "/api/campaigns", {
    token, body: { name: "Block QA campaign", list_id: list.data.id, daily_cap: 50, spacing_minutes: 0, mailbox_ids: [mailboxId] },
  });
  const cid = campaign.data.id;
  await call(env, "POST", `/api/campaigns/${cid}/steps`, { token, body: { subject: "Hello", body: "Hi there.", delay_days: 0 } });
  const launch = await call(env, "POST", `/api/campaigns/${cid}/launch`, { token, body: {} });
  assert.equal(launch.status, 200, JSON.stringify(launch.json));
  assert.equal(launch.data.scheduled, 1, "only the unblocked contact is scheduled");
  await drainJobs(env);
  let sends = (await call(env, "GET", `/api/campaigns/${cid}/sends`, { token })).data;
  assert.deepEqual(sends.map((s) => s.to_email), ["ok@good.example"]);

  // Send-time enforcement: a queued send to the blocked domain is cancelled.
  const step = (await call(env, "GET", `/api/campaigns/${cid}/steps`, { token })).data[0];
  env.DB._db.prepare(`INSERT INTO scheduled_sends
    (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("queued-blocked-" + suffix, orgId, cid, step.id, null, mailboxId, "other@bad.example", "Hello",
      "queued", new Date(Date.now() - 1000).toISOString(), "tok" + suffix, new Date().toISOString());
  await worker.scheduled({}, env, {});
  await drainJobs(env);
  sends = (await call(env, "GET", `/api/campaigns/${cid}/sends`, { token })).data;
  const stopped = sends.find((s) => s.id === "queued-blocked-" + suffix);
  assert.equal(stopped.status, "cancelled", "queued send to blocked domain cancelled at send time");
  assert.ok(String(stopped.error).startsWith("blocked"), stopped.error);

  // Unblock from the Block List + remove suppression; sends resume.
  const entries = (await call(env, "GET", "/api/blocklist", { token })).data;
  const entry = entries.find((e) => e.kind === "domain" && e.value === "bad.example");
  assert.ok(entry, "blocklist entry listed");
  assert.equal(entry.source, "unibox");
  const unblock = await call(env, "DELETE", "/api/blocklist/" + entry.id, { token });
  assert.equal(unblock.status, 200, JSON.stringify(unblock.json));
  const suppressions = (await call(env, "GET", "/api/suppressions", { token })).data;
  const sup = suppressions.find((s) => s.email === "blocked@bad.example");
  assert.ok(sup, "sender suppression listed");
  await call(env, "DELETE", "/api/suppressions/" + sup.id, { token });
  const recheck = await call(env, "POST", "/api/blocklist/check", { token, body: { email: "other@bad.example" } });
  assert.equal(recheck.data.blocked, false);

  const campaign2 = await call(env, "POST", "/api/campaigns", {
    token, body: { name: "After unblock", list_id: list.data.id, daily_cap: 50, spacing_minutes: 0, mailbox_ids: [mailboxId] },
  });
  await call(env, "POST", `/api/campaigns/${campaign2.data.id}/steps`, { token, body: { subject: "Hello again", body: "Hi.", delay_days: 0 } });
  const relaunch = await call(env, "POST", `/api/campaigns/${campaign2.data.id}/launch`, { token, body: {} });
  assert.equal(relaunch.data.scheduled, 3, "all contacts schedulable again after unblock");
});

test("blocking: Unibox bulk block creates Block List entry and suppression", async () => {
  const env = sharedEnv; // migration runs once per process; orgs isolate tests
  const suffix = "bulk" + Date.now().toString(36);
  const { token, orgId, mailboxId } = await signupWithMailbox(env, suffix);

  env.DB._db.prepare(`INSERT INTO inbox_messages
    (id, org_id, mailbox_id, contact_id, campaign_id, from_email, from_name, subject, body, classification, is_read, direction, received_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("msg-" + suffix, orgId, mailboxId, null, null, "bulk@spam.example", "Bulk Sender",
      "Buy now", "Spammy pitch.", "unclassified", 0, "inbound",
      new Date().toISOString(), new Date().toISOString());

  let thread = null;
  for (const folder of ["inbox", "others"]) {
    const threads = (await call(env, "GET", `/api/inbox2/threads?folder=${folder}&limit=50&search=bulk@spam.example`, { token })).data;
    thread = (threads.data || []).find((t) => t.lead_email === "bulk@spam.example") || thread;
  }
  assert.ok(thread, "inbound message backfilled into a Unibox thread");

  const bulk = await call(env, "POST", "/api/inbox2/bulk", {
    token, body: { action: "blocklist", thread_ids: [thread.id] },
  });
  assert.equal(bulk.status, 202, JSON.stringify(bulk.json));
  await drainJobs(env);

  const entries = (await call(env, "GET", "/api/blocklist", { token })).data;
  assert.ok(entries.some((e) => e.kind === "email" && e.value === "bulk@spam.example" && e.source === "unibox"),
    "bulk block recorded on the Block List");
  const suppressions = (await call(env, "GET", "/api/suppressions", { token })).data;
  assert.ok(suppressions.some((s) => s.email === "bulk@spam.example"), "bulk block suppressed the sender");
  const check = await call(env, "POST", "/api/blocklist/check", { token, body: { email: "bulk@spam.example" } });
  assert.equal(check.data.blocked, true);
});

test("UI: Phase 2 surfaces present, Phase 2 scripts parse, no raw code visible", async () => {
  const env = sharedEnv;
  const ui = await call(env, "GET", "/");
  assert.equal(ui.status, 200);
  const scripts = [...ui.text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length > 10, "dashboard plus section snippets served, got " + scripts.length);
  // Parse-assert the Phase 2 scripts (main shell, Prospects, Unibox,
  // Placement). Other sections belong to other phases; log, do not fail.
  const phase2Markers = ["warmbly_token", "viewProspects", "viewUnibox", "dpPlacement"];
  let phase2Scripts = 0;
  for (const [i, script] of scripts.entries()) {
    const isPhase2 = phase2Markers.some((m) => script.includes(m));
    try { new Function(script); } catch (e) {
      if (isPhase2) throw new Error("Phase 2 script block " + i + " does not parse: " + e.message);
      console.log("note: non-Phase-2 script block " + i + " does not parse (" + e.message + "): " + script.trim().slice(0, 60));
      continue;
    }
    if (isPhase2) {
      phase2Scripts++;
      assert.ok(!script.includes("${"), "Phase 2 script block " + i + " uses string concatenation only");
    }
  }
  assert.equal(phase2Scripts, 4, "main, Prospects, Unibox and Placement scripts all present and parse");
  const visible = ui.text
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  for (const pattern of [/function\s*\(/, /window\./, /\+\s*esc\(/, /\[object Object\]/, /\bundefined\b/, /\bNaN\b/, /registerSection/, /onclick=/]) {
    assert.ok(!pattern.test(visible), "no visible code fragment " + pattern);
  }
  for (const marker of [
    // Campaigns + sequence builder
    "Campaign analytics summary", "Sequence builder", "Add another step", "no step limit",
    "Spintax generator", "New subsequence",
    "Add follow-up step", "Step-level analytics", "Move up", "Move down", "Remove step",
    // Contacts / Prospects
    "Total contacts", "Prospect lists", "Email finder providers", "Verification",
    // Inbox / Unibox + blocking
    "Open Unibox", "Blocked senders", "Block List", "Unblock", "Block this person",
    "Block the whole domain", "Archive this thread",
    // Placement
    "Placement tests", "Average inbox rate", "View results", "Placement by provider",
    "Per-seed results", "Run history", "New placement test", "Seed inboxes",
    // Shared list patterns
    "Clear all", "Clear selection", "Clear filters",
  ]) {
    assert.ok(ui.text.includes(marker), "UI marker present: " + marker);
  }
  assert.ok(!/freemium/i.test(ui.text), "no freemium gating copy");
});
