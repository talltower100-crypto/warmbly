// Block List enforcement QA: a blocked email AND a blocked domain are
// skipped at campaign launch and cancelled at send time (deliverSend),
// through the real Worker handlers against in-memory SQLite. Also covers
// the Unibox block/unblock/list-search API shapes.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { WorkspaceRoom } from "../src/index.js";
import { blocklistMatch, findBlock } from "../src/blocklist.js";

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
    SESSION_SECRET: "blocklist-qa-session-secret",
    SETUP_TOKEN: "blocklist-qa-setup-token",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    APP_NAME: "Warmbly", TRANSPORT: "live", APP_URL: "https://warmbly.example.test",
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

test("blocklistMatch: exact email, domain, *@domain suppression", () => {
  const entries = [
    { kind: "email", value: "Bad@Example.com" },
    { kind: "domain", value: "blocked.example" },
    { email: "*@labelled.example" },
  ];
  assert.equal(blocklistMatch(entries, "bad@example.com").kind, "email");
  assert.equal(blocklistMatch(entries, "anyone@blocked.example").kind, "domain");
  assert.equal(blocklistMatch(entries, "x@labelled.example").kind, "domain");
  assert.equal(blocklistMatch(entries, "fine@other.example"), null);
  assert.equal(blocklistMatch(entries, "bad@sub.blocked.example"), null, "domain match is exact, not subdomain");
});

test("blocked email and domain are never emailed (launch + send time)", async () => {
  const env = makeEnv();
  const suffix = Date.now().toString(36);
  const signup = await call(env, "POST", "/api/auth/signup", {
    body: { email: `owner-${suffix}@example.com`, password: "password-12345", name: "Owner", org_name: "Block QA" },
  });
  assert.equal(signup.status, 201, signup.text);
  const token = signup.data.token;

  const mailbox = await call(env, "POST", "/api/mailboxes", {
    token, body: { email: `sender-${suffix}@alpha.example.com`, display_name: "Sender", provider: "gmail", transport: "simulated", daily_cap: 50, spacing_minutes: 0 },
  });
  assert.equal(mailbox.status, 201, mailbox.text);

  // Unibox-shaped blocks: by email, and by domain, source=unibox.
  const blockEmail = await call(env, "POST", "/api/blocklist", {
    token, body: { email: "blocked-person@prospect.example.com", source: "unibox", reason: "Asked to stop" },
  });
  assert.equal(blockEmail.status, 201, blockEmail.text);
  assert.equal(blockEmail.data.kind, "email");
  assert.equal(blockEmail.data.source, "unibox");
  const blockDomain = await call(env, "POST", "/api/blocklist", {
    token, body: { domain: "never.example.com", source: "unibox" },
  });
  assert.equal(blockDomain.status, 201, blockDomain.text);
  assert.equal(blockDomain.data.kind, "domain");

  // List + search.
  const listed = await call(env, "GET", "/api/blocklist?q=never", { token });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.map((r) => r.value), ["never.example.com"]);
  const check = await call(env, "POST", "/api/blocklist/check", { token, body: { email: "someone@never.example.com" } });
  assert.equal(check.data.blocked, true);
  assert.equal(check.data.kind, "domain");

  const list = await call(env, "POST", "/api/lists", { token, body: { name: "Block QA list" } });
  for (const email of ["blocked-person@prospect.example.com", "anyone@never.example.com", "welcome@prospect.example.com"]) {
    const c = await call(env, "POST", "/api/contacts", { token, body: { email, first_name: "Lead", list_id: list.data.id } });
    assert.equal(c.status, 201, c.text);
  }
  const campaign = await call(env, "POST", "/api/campaigns", {
    token, body: { name: "Block QA campaign", list_id: list.data.id, daily_cap: 50, spacing_minutes: 0, mailbox_ids: [mailbox.data.id] },
  });
  assert.equal(campaign.status, 201, campaign.text);
  const step = await call(env, "POST", `/api/campaigns/${campaign.data.id}/steps`, {
    token, body: { subject: "Hello", body: "Hi there.", delay_days: 0 },
  });
  assert.equal(step.status, 201, step.text);

  const launch = await call(env, "POST", `/api/campaigns/${campaign.data.id}/launch`, { token, body: {} });
  assert.equal(launch.status, 200, launch.text);
  assert.equal(launch.data.scheduled, 1, "only the unblocked contact is scheduled");
  assert.equal(launch.data.skipped_suppressed_or_enrolled, 2, "blocked email + blocked domain skipped at launch");
  await drainJobs(env);
  let sends = await call(env, "GET", `/api/campaigns/${campaign.data.id}/sends`, { token });
  assert.deepEqual(sends.data.map((s) => s.to_email), ["welcome@prospect.example.com"]);
  assert.equal(sends.data[0].status, "simulated_sent");

  // Send-time guard: queue sends directly (as if scheduled before the block),
  // then process due sends. Both must cancel, never send.
  const orgId = signup.data.user.org_id;
  const now = new Date().toISOString();
  const insertSend = env.DB._db.prepare(
    `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, created_at)
     VALUES (?,?,?,?,NULL,?,?,?,'queued',?,?,1,?)`);
  insertSend.run("qa-send-email", orgId, campaign.data.id, step.data.id, mailbox.data.id,
    "blocked-person@prospect.example.com", "Hello", now, "tok-email-" + suffix, now);
  insertSend.run("qa-send-domain", orgId, campaign.data.id, step.data.id, mailbox.data.id,
    "other@never.example.com", "Hello", now, "tok-domain-" + suffix, now);
  await worker.scheduled({}, env, {});
  await drainJobs(env);
  sends = await call(env, "GET", `/api/campaigns/${campaign.data.id}/sends`, { token });
  const byId = Object.fromEntries(sends.data.map((s) => [s.id, s]));
  assert.equal(byId["qa-send-email"].status, "cancelled");
  assert.match(byId["qa-send-email"].error, /^blocked:email:/);
  assert.equal(byId["qa-send-domain"].status, "cancelled");
  assert.match(byId["qa-send-domain"].error, /^blocked:domain:/);
  assert.equal(sends.data.filter((s) => s.status === "simulated_sent").length, 1, "no blocked recipient was sent");

  // Unblock by email (Unibox shape) and by domain; check clears.
  const unblock = await call(env, "POST", "/api/blocklist/unblock", {
    token, body: { email: "blocked-person@prospect.example.com" },
  });
  assert.equal(unblock.status, 200, unblock.text);
  assert.equal(unblock.data.deleted, true);
  assert.equal(unblock.data.remaining_suppression, false);
  const unblockDomain = await call(env, "DELETE", "/api/blocklist?kind=domain&value=never.example.com", { token });
  assert.equal(unblockDomain.data.deleted, true);
  const recheck = await call(env, "POST", "/api/blocklist/check", { token, body: { email: "someone@never.example.com" } });
  assert.equal(recheck.data.blocked, false);

  // Import/export round-trip.
  const imported = await call(env, "POST", "/api/blocklist/import", {
    token, body: { csv: "kind,value,reason\nemail,imported@prospect.example.com,csv\ndomain,imported.example.com,csv\n" },
  });
  assert.equal(imported.data.added, 2, imported.text);
  const exported = await call(env, "GET", "/api/blocklist/export", { token });
  assert.match(exported.text, /imported@prospect\.example\.com/);
  assert.match(exported.text, /imported\.example\.com/);
});
