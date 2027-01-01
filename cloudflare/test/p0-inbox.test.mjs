// S17-S20 tests: Unibox, AI Reply Agent, notifications/PWA, Copilot.
// In-memory SQLite D1 stand-in; simulated mailboxes only, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createInbox2, threadKeyFor } from "../src/p0/inbox2.js";
import { createReplyAgent, agentExclusions, agentStopReason } from "../src/p0/reply-agent.js";
import { createNotifications, encryptPushPayload, decryptPushPayload } from "../src/p0/notifications.js";
import { createCopilot, validateGraph, isWhitelistedAction } from "../src/p0/copilot.js";

const BASE_TABLES = [
  `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL)`,
  `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, provider TEXT NOT NULL DEFAULT 'smtp', status TEXT NOT NULL DEFAULT 'connected', daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, warmup_enabled INTEGER NOT NULL DEFAULT 1, health_score INTEGER NOT NULL DEFAULT 90, spam_reports INTEGER NOT NULL DEFAULT 0, bounces INTEGER NOT NULL DEFAULT 0, sends_total INTEGER NOT NULL DEFAULT 0, credential_encrypted TEXT, transport TEXT NOT NULL DEFAULT 'simulated', last_synced_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, track_opens INTEGER NOT NULL DEFAULT 1, track_clicks INTEGER NOT NULL DEFAULT 1, launched_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT NOT NULL, subject TEXT, status TEXT NOT NULL DEFAULT 'queued', scheduled_at TEXT NOT NULL, sent_at TEXT, tracking_token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, body_key TEXT, provider_message_id TEXT, message_id TEXT, error TEXT, step_order INTEGER)`,
  `CREATE TABLE inbox_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, mailbox_id TEXT, contact_id TEXT, campaign_id TEXT, from_email TEXT NOT NULL, from_name TEXT, subject TEXT, body TEXT, body_key TEXT, classification TEXT NOT NULL DEFAULT 'unclassified', is_read INTEGER NOT NULL DEFAULT 0, snoozed_until TEXT, direction TEXT NOT NULL DEFAULT 'inbound', received_at TEXT NOT NULL, created_at TEXT NOT NULL, provider_id TEXT, provider_folder TEXT, message_id TEXT, in_reply_to TEXT)`,
  `CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'manual', source TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE tracking_events (id TEXT PRIMARY KEY, org_id TEXT, send_id TEXT, contact_id TEXT, campaign_id TEXT, event_type TEXT NOT NULL, url TEXT, user_agent TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE tasks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT, contact_id TEXT, deal_id TEXT, due_at TEXT, status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'normal', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE attachments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT, size INTEGER NOT NULL DEFAULT 0, hash TEXT, blob_key TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE instance_settings (key TEXT PRIMARY KEY, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL)`,
  `CREATE TABLE credit_balances (org_id TEXT PRIMARY KEY, balance REAL NOT NULL DEFAULT 0, low_balance_threshold REAL NOT NULL DEFAULT 100, plan_allotment REAL, allotment_period TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE credit_ledger (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, amount REAL NOT NULL, balance_after REAL NOT NULL, kind TEXT NOT NULL, reason TEXT, meta TEXT, expires_at TEXT, expired_at TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE webhooks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, event_type TEXT NOT NULL DEFAULT 'reply_classified', secret TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
];

function makeHarness() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const env = {
    DB: {
      prepare(sql) {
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
      },
      async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
    },
    JOBS: { sent: [], async send(m) { this.sent.push(m); } },
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    APP_NAME: "Warmbly",
  };
  const events = [];
  const notificationsSent = [];
  const deps = {
    all: async (e, sql, ...binds) => (await e.DB.prepare(sql).bind(...binds).all()).results || [],
    one: async (e, sql, ...binds) => (await e.DB.prepare(sql).bind(...binds).first()) || null,
    run: (e, sql, ...binds) => e.DB.prepare(sql).bind(...binds).run(),
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(
      JSON.stringify({ ok: status < 400, ...(status < 400 ? { data } : { error: data }) }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => deps.json(msg, status),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async (e, orgId, action, entityType, entityId, detail) => {
      await deps.run(e, `INSERT INTO activity (id, org_id, actor, action, entity_type, entity_id, detail, created_at)
        VALUES (?,?,?,?,?,?,?,?)`, deps.uid(), orgId, "system", action, entityType, entityId, detail, deps.nowISO());
    },
    encryptCredential: async (plaintext) => "enc:" + Buffer.from(plaintext, "utf8").toString("base64"),
    hashPassword: async () => "hash", verifyPassword: async () => true,
    signJWT: async () => "jwt", verifyJWT: async () => null,
    signToken: async () => "tok", verifyToken: async () => null,
    fireWebhooks: async () => {}, runAutomations: async () => 0, seedWorkspace: async () => {},
    isEmail: (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim()),
    domainOf: (email) => String(email || "").split("@")[1]?.toLowerCase() || "",
    clampInt: (v, d, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; },
    sha256Hex: async (t) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))).toString("hex"),
    b64url: (buf) => Buffer.from(buf).toString("base64url"),
    unb64: (s) => new Uint8Array(Buffer.from(s, "base64")),
    dec: new TextDecoder(),
    esc: (s) => String(s ?? ""),
    rampFor: () => 10,
    authenticate: async () => null,
    version: "2.0.0",
    v2: {
      emit: async (e, orgId, event, data) => { events.push({ orgId, event, data }); },
      notifyIntegrations: async (e, orgId, event, payload) => { notificationsSent.push({ orgId, event, payload }); },
      enforceLimit: async () => ({ ok: true }),
      processDueSends: async () => 0, launchCampaign: async () => ({}),
      syncOneMailbox: async () => ({}), hydrateInbox: async (e, m) => m, hydrateStep: async (e, s) => s,
      mailboxCreds: async () => ({}),
      decryptText: async (stored) => stored && stored.startsWith("enc:")
        ? Buffer.from(stored.slice(4), "base64").toString("utf8") : null,
      instanceSettings: async () => ({}), orgSettings: async () => ({}),
      isInstanceAdmin: async () => false,
      deliverSend: async () => { throw new Error("deliverSend must not be called for simulated mailboxes"); },
      PLANS: {},
    },
  };
  const modules = {
    inbox2: createInbox2(deps),
    replyAgent: createReplyAgent(deps),
    notifications: createNotifications(deps),
    copilot: createCopilot(deps),
  };
  const auth = { org_id: "org1", user_id: "user1", email: "owner@example.com", role: "owner", via: "session" };

  async function migrate() {
    for (const sql of BASE_TABLES) await deps.run(env, sql);
    for (const m of Object.values(modules)) {
      for (const sql of m.tables || []) await deps.run(env, sql);
      for (const [table, cols] of Object.entries(m.columns || {})) {
        const existing = new Set((await deps.all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
        for (const [col, type] of cols) {
          if (!existing.has(col)) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
        }
      }
    }
  }
  async function seed() {
    const now = deps.nowISO();
    await deps.run(env, `INSERT INTO organizations VALUES ('org1','Acme',?)`, now);
    await deps.run(env, `INSERT INTO organizations VALUES ('org2','Other',?)`, now);
    await deps.run(env, `INSERT INTO users VALUES ('user1','org1','owner@example.com','Owner','x','owner',?)`, now);
    await deps.run(env, `INSERT INTO users VALUES ('user2','org1','teammate@example.com','Mate','x','member',?)`, now);
    await deps.run(env, `INSERT INTO mailboxes (id,org_id,email,transport,health_score,bounces,sends_total,created_at,updated_at)
      VALUES ('mb1','org1','sender@acme.example','simulated',92,1,100,?,?)`, now, now);
    await deps.run(env, `INSERT INTO mailboxes (id,org_id,email,transport,health_score,bounces,spam_reports,sends_total,created_at,updated_at)
      VALUES ('mb2','org1','weak@acme.example','simulated',35,20,4,100,?,?)`, now, now);
    await deps.run(env, `INSERT INTO contacts (id,org_id,email,first_name,last_name,company,status,created_at,updated_at)
      VALUES ('c1','org1','lead@prospect.example','Lena','Lead','Prospect Co','active',?,?)`, now, now);
    await deps.run(env, `INSERT INTO campaigns (id,org_id,name,status,created_at,updated_at)
      VALUES ('camp1','org1','Spring outreach','active',?,?)`, now, now);
  }
  async function call(module, method, path, body, authOverride) {
    const url = new URL("https://warmbly.example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const req = new Request(url, { method, headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await modules[module].routes(req, env, url, seg, authOverride || auth);
    assert.ok(res, `${module} ${method} ${path} returned no response`);
    const parsed = await res.json().catch(() => ({}));
    return { status: res.status, json: parsed, data: parsed.data, error: parsed.error };
  }
  async function publicCall(module, method, path, body, headers = {}) {
    const url = new URL("https://warmbly.example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const req = new Request(url, { method, headers, body });
    return modules[module].publicRoutes(req, env, url, seg);
  }
  async function insertMessage(fields) {
    const id = fields.id || deps.uid();
    const now = fields.received_at || deps.nowISO();
    await deps.run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email,
      subject, body, classification, is_read, direction, received_at, created_at, message_id, in_reply_to,
      references_header, cc, is_others, folder)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, fields.org_id || "org1", fields.mailbox_id ?? "mb1", fields.contact_id ?? null,
      fields.campaign_id ?? null, fields.from_email, fields.subject || null, fields.body || "",
      fields.classification || "unclassified", fields.is_read ? 1 : 0, fields.direction || "inbound",
      now, now, fields.message_id || null, fields.in_reply_to || null,
      fields.references_header || null, fields.cc || null, fields.is_others ? 1 : 0, fields.folder || null);
    return id;
  }
  return { env, deps, modules, auth, events, notificationsSent, migrate, seed, call, publicCall, insertMessage };
}

test("threading: references root, in-reply-to, message-id, subject fallback", () => {
  assert.equal(threadKeyFor({ message_id: "<b@x>", references: "<a@x> <b@x>" }), "mid:a@x");
  assert.equal(threadKeyFor({ message_id: "<c@x>", in_reply_to: "<a@x>" }), "mid:a@x");
  assert.equal(threadKeyFor({ message_id: "<a@x>" }), "mid:a@x");
  assert.equal(
    threadKeyFor({ from_email: "Lead@Prospect.example", subject: "Re: Fwd: Quick   idea" }),
    "subj:lead@prospect.example:quick idea");
  assert.equal(
    threadKeyFor({ direction: "outbound", to_email: "lead@prospect.example", subject: "Quick idea" }),
    "subj:lead@prospect.example:quick idea");
});

test("inbox2: folders, Others promotion, draft replace, scheduled cancel, bulk idempotent", async () => {
  const h = makeHarness();
  await h.migrate(); await h.seed();

  // Tracked reply -> inbox; untracked -> others.
  await h.insertMessage({ id: "m1", from_email: "lead@prospect.example", contact_id: "c1", campaign_id: "camp1",
    subject: "Re: Spring outreach", body: "Sounds interesting, tell me more.", classification: "interested",
    message_id: "<reply1@prospect.example>", references_header: "<send1@acme.example>" });
  await h.insertMessage({ id: "m2", from_email: "stranger@elsewhere.example",
    subject: "Hello there", body: "Who is this?" });

  let res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=inbox");
  assert.equal(res.status, 200);
  assert.equal(res.data.data.length, 1);
  assert.equal(res.data.unread_count, 1);
  const threadId = res.data.data[0].id;

  res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=others");
  assert.equal(res.data.data.length, 1);
  const othersId = res.data.data[0].id;

  // Others promotion via associate marks the lead replied.
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${othersId}/associate`, {});
  assert.equal(res.status, 200);
  assert.equal(res.data.marked_replied, true);
  const created = await h.deps.one(h.env, `SELECT * FROM contacts WHERE email='stranger@elsewhere.example'`);
  assert.equal(created.status, "replied");
  res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=others");
  assert.equal(res.data.data.length, 0);

  // Thread detail + timeline.
  res = await h.call("inbox2", "GET", `/api/inbox2/threads/${threadId}`);
  assert.equal(res.data.messages.length, 1);
  assert.equal(res.data.lead.email, "lead@prospect.example");

  // Draft replace keeps one draft per thread.
  res = await h.call("inbox2", "PUT", `/api/inbox2/threads/${threadId}/draft`, { body: "First draft" });
  assert.equal(res.status, 201);
  res = await h.call("inbox2", "PUT", `/api/inbox2/threads/${threadId}/draft`, { body: "Replaced draft" });
  assert.equal(res.status, 200);
  assert.equal(res.data.body, "Replaced draft");
  const drafts = await h.deps.all(h.env, `SELECT * FROM inbox_drafts WHERE thread_id=?`, threadId);
  assert.equal(drafts.length, 1);
  res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=drafts");
  assert.equal(res.data.data.length, 1);

  // Scheduled reply validation + cancel.
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/scheduled-replies`,
    { body: "Too soon", send_at: new Date(Date.now() + 5000).toISOString() });
  assert.equal(res.status, 400);
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/scheduled-replies`,
    { body: "Later reply", send_at: new Date(Date.now() + 3600000).toISOString(), timezone: "America/New_York" });
  assert.equal(res.status, 201);
  assert.equal(res.data.status, "scheduled");
  const scheduledId = res.data.id;
  res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=scheduled");
  assert.equal(res.data.data.length, 1);
  res = await h.call("inbox2", "POST", `/api/inbox2/scheduled/${scheduledId}/cancel`, {});
  assert.equal(res.data.status, "cancelled");

  // Reply with cc/bcc through simulated mailbox; draft cleared.
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/reply`,
    { body: "Great, let us talk Thursday.", cc: ["teammate@example.com"], bcc: ["archive@acme.example"] });
  assert.equal(res.status, 201);
  assert.equal(res.data.status, "simulated_sent");
  assert.equal(res.data.simulated, true);
  const outbound = await h.deps.one(h.env,
    `SELECT * FROM inbox_messages WHERE thread_id=? AND direction='outbound_simulated'`, threadId);
  assert.equal(outbound.cc, "teammate@example.com");
  assert.equal((await h.deps.all(h.env, `SELECT * FROM inbox_drafts WHERE thread_id=?`, threadId)).length, 0);

  // Star/archive/trash/restore lifecycle.
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/action`, { action: "star" });
  assert.equal(res.data.starred, true);
  res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=starred");
  assert.equal(res.data.data.length, 1);
  await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/action`, { action: "trash" });
  res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=trash");
  assert.equal(res.data.data.length, 1);
  await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/action`, { action: "restore" });
  res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=inbox");
  assert.ok(res.data.data.some((t) => t.id === threadId));

  // Notes, reminders, templates, filter profiles, ignore phrases, settings.
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/notes`, { body: "Warm lead" });
  assert.equal(res.status, 201);
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/reminders`,
    { title: "Follow up", due_at: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(res.status, 201);
  res = await h.call("inbox2", "POST", "/api/inbox2/templates",
    { name: "Intro", subject: "Hi {{first_name}}", body: "Hi {{first_name}} at {{company}}" });
  const templateId = res.data.id;
  res = await h.call("inbox2", "POST", `/api/inbox2/templates/${templateId}/render`, { contact_id: "c1" });
  assert.equal(res.data.body, "Hi Lena at Prospect Co");
  res = await h.call("inbox2", "POST", "/api/inbox2/filter-profiles",
    { name: "Interested", filters: { folder: "inbox", classification: "interested" } });
  const profileId = res.data.id;
  res = await h.call("inbox2", "GET", `/api/inbox2/threads?filter_profile_id=${profileId}`);
  assert.equal(res.data.data.length, 1);
  await h.call("inbox2", "POST", "/api/inbox2/ignore-phrases", { phrase: "delivery status notification", scope: "subject" });
  res = await h.call("inbox2", "POST", "/api/inbox2/ignore-phrases/test",
    { subject: "Delivery Status Notification (Failure)", body: "", from_email: "mailer@x.example" });
  assert.equal(res.data.ignored, true);
  const ignore = await h.modules.inbox2.shouldIgnore(h.env, "org1",
    { subject: "Hi", body: "", from_email: "a@b.example", warmup_token: "tok" });
  assert.equal(ignore.reason, "warmup_mail");
  res = await h.call("inbox2", "PUT", "/api/inbox2/settings/sync-every-email", { enabled: true });
  assert.equal(res.data.sync_every_email, true);

  // Compose one-off + bulk job idempotency through the queue handler.
  res = await h.call("inbox2", "POST", "/api/inbox2/compose",
    { to: "new@prospect.example", subject: "Hello", body: "One-off note" });
  assert.equal(res.status, 201);
  assert.equal(res.data.status, "simulated_sent");

  res = await h.call("inbox2", "POST", "/api/inbox2/bulk",
    { action: "archive", thread_ids: [threadId, othersId], idempotency_key: "bulk-1" });
  assert.equal(res.status, 202);
  assert.equal(res.data.queued, true);
  assert.equal(h.env.JOBS.sent[0].type, "inbox_bulk");
  const replay = await h.call("inbox2", "POST", "/api/inbox2/bulk",
    { action: "archive", thread_ids: [threadId], idempotency_key: "bulk-1" });
  assert.equal(replay.data.id, res.data.id);
  assert.equal(replay.data.idempotent_replay, true);
  assert.equal(await h.modules.inbox2.queue(h.env, h.env.JOBS.sent[0]), true);
  // Second delivery is a no-op (job already completed).
  assert.equal(await h.modules.inbox2.queue(h.env, h.env.JOBS.sent[0]), true);
  const job = await h.call("inbox2", "GET", `/api/inbox2/bulk/${res.data.id}`);
  assert.equal(job.data.status, "completed");
  assert.equal(job.data.succeeded, 2);
  assert.ok(h.events.some((e) => e.event === "inbox_bulk_progress"));

  // Org isolation.
  const other = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=inbox", undefined,
    { org_id: "org2", user_id: "user9", role: "owner" });
  assert.equal(other.data.data.length, 0);
});

test("inbox2: Others 7-day retention cron and due scheduled send", async () => {
  const h = makeHarness();
  await h.migrate(); await h.seed();
  const old = new Date(Date.now() - 8 * 86400000).toISOString();
  await h.insertMessage({ id: "old1", from_email: "old@elsewhere.example", subject: "Old", body: "stale", received_at: old });
  await h.call("inbox2", "GET", "/api/inbox2/threads?folder=others");
  await h.modules.inbox2.cron(h.env);
  const res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=others");
  assert.equal(res.data.data.length, 0);
});

test("reply-agent: rule to draft, approve sends, stops, exclusions, budget", async () => {
  const h = makeHarness();
  await h.migrate(); await h.seed();
  await h.insertMessage({ id: "m1", from_email: "lead@prospect.example", contact_id: "c1", campaign_id: "camp1",
    subject: "Re: Spring outreach", body: "Sounds interesting, tell me more.", classification: "interested",
    message_id: "<r1@prospect.example>", references_header: "<s1@acme.example>" });
  const threads = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=inbox");
  const threadId = threads.data.data[0].id;

  // Default send mode is draft (approval-first).
  let res = await h.call("replyAgent", "POST", "/api/reply-agent/rules",
    { name: "Interested replies", labels: ["interested"], response_type: "template",
      template_body: "Hi {{first_name}}, thanks for your interest in {{company}}.",
      calendar_link: "https://cal.example/acme" });
  assert.equal(res.status, 201);
  assert.equal(res.data.send_mode, "draft");

  res = await h.call("replyAgent", "POST", "/api/reply-agent/evaluate", { thread_id: threadId });
  assert.equal(res.status, 201);
  assert.equal(res.data.status, "pending");
  assert.match(res.data.reply.body, /Hi Lena/);
  assert.match(res.data.reply.body, /cal\.example/);
  assert.ok(h.notificationsSent.some((n) => n.event === "agent_reply_pending"));
  const replyId = res.data.reply.id;

  // Edit then approve: simulated send in-thread, 5 credits debited.
  res = await h.call("replyAgent", "POST", `/api/reply-agent/replies/${replyId}/edit-send`,
    { body: "Hi Lena, edited and approved." });
  assert.equal(res.status, 200);
  assert.equal(res.data.status, "sent");
  assert.equal(res.data.simulated, true);
  assert.equal(res.data.credits_charged, 5);
  const outbound = await h.deps.one(h.env,
    `SELECT * FROM inbox_messages WHERE thread_id=? AND direction='outbound_simulated'`, threadId);
  assert.equal(outbound.body, "Hi Lena, edited and approved.");

  const ledger = await h.deps.all(h.env, `SELECT * FROM credit_ledger WHERE org_id='org1' AND kind='debit'`);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].amount, -5);
  res = await h.call("replyAgent", "GET", "/api/reply-agent/analytics");
  assert.equal(res.data.sent, 1);
  assert.equal(res.data.credits_used_this_month, 5);

  // Stop conditions (pure + fixture evaluate).
  assert.equal(agentStopReason("Not interested, remove me", ""), "rejection_or_stop_request");
  assert.equal(agentStopReason("Meeting booked for Tuesday", ""), "booking_completed");
  assert.deepEqual(agentExclusions({ inboundText: "What is your pricing?", confidence: 0.9 }), ["pricing_or_legal"]);
  res = await h.call("replyAgent", "POST", "/api/reply-agent/evaluate",
    { message: { from_email: "no@prospect.example", subject: "Re: hi", body: "Not interested, stop emailing me.",
      classification: "not_interested" } });
  assert.equal(res.data.status, "stopped");
  assert.equal(res.data.stop_reason, "rejection_or_stop_request");

  // Pricing question forces draft even for an immediate rule.
  await h.call("replyAgent", "POST", "/api/reply-agent/rules",
    { name: "Fast lane", priority: 1, labels: ["question"], response_type: "template",
      template_body: "Happy to help.", send_mode: "immediate" });
  res = await h.call("replyAgent", "POST", "/api/reply-agent/evaluate",
    { message: { from_email: "buyer@prospect.example", subject: "Question",
      body: "What is your pricing for 50 seats?", classification: "question" } });
  assert.equal(res.data.status, "pending");
  assert.ok(res.data.exclusions.includes("pricing_or_legal"));

  // Reject stops the agent on that thread.
  const pendingId = res.data.reply.id;
  const pendingThread = res.data.thread_id;
  res = await h.call("replyAgent", "POST", `/api/reply-agent/replies/${pendingId}/reject`, {});
  assert.equal(res.data.status, "rejected");
  const thread = await h.deps.one(h.env, `SELECT * FROM threads WHERE id=?`, pendingThread);
  assert.equal(thread.ai_agent_enabled, 0);

  // Monthly budget: 5 credits already used, budget 5 -> next draft is held.
  await h.call("replyAgent", "PUT", "/api/reply-agent/settings", { monthly_credit_budget: 5 });
  await h.call("replyAgent", "POST", "/api/reply-agent/rules",
    { name: "Budget lane", priority: 0, labels: ["budget_test"], response_type: "template",
      template_body: "Hello there.", send_mode: "immediate" });
  res = await h.call("replyAgent", "POST", "/api/reply-agent/evaluate",
    { message: { from_email: "budget@prospect.example", subject: "Hi", body: "Tell me more.",
      classification: "budget_test" } });
  assert.equal(res.data.status, "pending");
  assert.ok(res.data.exclusions.includes("monthly_budget_exceeded"));

  // Blocklist covers agent sends.
  await h.deps.run(h.env, `INSERT INTO suppressions (id, org_id, email, reason, source, created_at)
    VALUES ('sup1','org1','blocked@prospect.example','manual','test',?)`, h.deps.nowISO());
  res = await h.call("replyAgent", "POST", "/api/reply-agent/evaluate",
    { message: { from_email: "blocked@prospect.example", subject: "Hi", body: "Interested!",
      classification: "interested" } });
  assert.equal(res.data.status, "stopped");
  assert.equal(res.data.stop_reason, "blocklisted");
});

test("notifications: center, preferences, push subscribe, PWA, payload encryption", async () => {
  const h = makeHarness();
  await h.migrate(); await h.seed();

  const created = await h.modules.notifications.notifyUser(h.env, "org1", "user1",
    { type: "positive_reply", title: "Positive reply from Lena", body: "Sounds interesting", link: "/#unibox" });
  assert.equal(created.created, true);

  let res = await h.call("notifications", "GET", "/api/notifications");
  assert.equal(res.data.unread_count, 1);
  assert.equal(res.data.data[0].title, "Positive reply from Lena");
  res = await h.call("notifications", "POST", `/api/notifications/${created.id}/read`, {});
  assert.equal(res.data.is_read, true);
  res = await h.call("notifications", "GET", "/api/notifications/unread-count");
  assert.equal(res.data.unread_count, 0);

  // Preference off suppresses creation.
  await h.call("notifications", "PUT", "/api/notifications/preferences", { bounce: false });
  const suppressed = await h.modules.notifications.notifyUser(h.env, "org1", "user1",
    { type: "bounce", title: "Bounced" });
  assert.equal(suppressed.created, false);

  // VAPID key generation + subscription + dry-run test push.
  res = await h.call("notifications", "GET", "/api/notifications/push/vapid-public-key");
  assert.equal(res.status, 200);
  assert.ok(res.data.public_key.length > 40);
  const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
  res = await h.call("notifications", "POST", "/api/notifications/push/subscribe",
    { endpoint: "https://push.example.test/sub/1",
      keys: { p256dh: b64url(uaPublic), auth: b64url(authSecret) } });
  assert.equal(res.status, 201);
  res = await h.call("notifications", "POST", "/api/notifications/push/test", {});
  assert.equal(res.data.sent, 1);
  assert.equal(res.data.results[0].dry_run, true);
  res = await h.call("notifications", "POST", "/api/notifications/push/unsubscribe",
    { endpoint: "https://push.example.test/sub/1" });
  assert.equal(res.data.unsubscribed, true);

  // RFC 8291 payload encryption round-trip.
  const { body } = await encryptPushPayload(
    { keys: { p256dh: b64url(uaPublic), auth: b64url(authSecret) } },
    JSON.stringify({ title: "Positive reply", body: "Lena replied" }));
  const plain = await decryptPushPayload(body, ua.privateKey, uaPublic, authSecret);
  assert.deepEqual(JSON.parse(plain), { title: "Positive reply", body: "Lena replied" });

  // PWA manifest + service worker public routes.
  let pub = await h.publicCall("notifications", "GET", "/manifest.webmanifest");
  assert.equal(pub.status, 200);
  const manifest = await pub.json();
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  pub = await h.publicCall("notifications", "GET", "/sw.js");
  assert.equal(pub.status, 200);
  const sw = await pub.text();
  assert.match(sw, /addEventListener\("push"/);
  assert.match(sw, /addEventListener\("fetch"/);
});

test("copilot: chat, confirmed-action guard, KB, agents, graph validation", async () => {
  const h = makeHarness();
  await h.migrate(); await h.seed();

  let res = await h.call("copilot", "POST", "/api/copilot/chat",
    { question: "How are campaigns doing?" });
  assert.equal(res.status, 200);
  assert.match(res.data.answer, /Spring outreach/);
  assert.ok(res.data.links.length > 0);
  assert.equal(res.data.proposed_action, null);

  // Imperative -> proposed action only; campaign unchanged until confirm.
  res = await h.call("copilot", "POST", "/api/copilot/chat",
    { question: "Pause campaign Spring outreach" });
  assert.ok(res.data.proposed_action);
  let campaign = await h.deps.one(h.env, `SELECT * FROM campaigns WHERE id='camp1'`);
  assert.equal(campaign.status, "active");
  const actionId = res.data.proposed_action.id;
  res = await h.call("copilot", "POST", `/api/copilot/actions/${actionId}/confirm`, {});
  assert.equal(res.data.status, "executed");
  campaign = await h.deps.one(h.env, `SELECT * FROM campaigns WHERE id='camp1'`);
  assert.equal(campaign.status, "paused");
  // Double-confirm is rejected.
  res = await h.call("copilot", "POST", `/api/copilot/actions/${actionId}/confirm`, {});
  assert.equal(res.status, 409);

  // Non-whitelisted actions are refused outright.
  assert.equal(isWhitelistedAction("delete_campaign"), false);
  res = await h.call("copilot", "POST", "/api/copilot/actions/propose",
    { action_type: "delete_campaign", params: { campaign_id: "camp1" } });
  assert.equal(res.status, 403);
  assert.equal(res.json.code, "action_not_whitelisted");
  res = await h.call("copilot", "POST", "/api/copilot/chat",
    { question: "Delete campaign Spring outreach" });
  assert.match(res.data.answer, /cannot do that/i);
  assert.equal(res.data.proposed_action, null);

  // Knowledge base ingest + search + chat grounding.
  res = await h.call("copilot", "POST", "/api/copilot/kb/sources",
    { name: "Product notes", source_type: "text",
      text: "Warmbly helps agencies book more meetings with deliverability-safe outreach. " +
        "The onboarding call takes thirty minutes and covers mailbox setup." });
  assert.equal(res.status, 201);
  assert.ok(res.data.chunk_count >= 1);
  res = await h.call("copilot", "GET", "/api/copilot/kb/search?q=onboarding%20mailbox");
  assert.ok(res.data.results.length >= 1);
  assert.match(res.data.results[0].text, /onboarding/);
  res = await h.call("copilot", "POST", "/api/copilot/chat",
    { question: "What does onboarding cover?" });
  assert.match(res.data.answer, /onboarding/i);

  // Deliverability agent proposes, never executes; budget cap is hard.
  res = await h.call("copilot", "GET", "/api/copilot/agents/templates");
  assert.equal(res.data.length, 2);
  res = await h.call("copilot", "POST", "/api/copilot/agents", { agent_type: "deliverability" });
  const agentId = res.data.id;
  res = await h.call("copilot", "POST", `/api/copilot/agents/${agentId}/run`, {});
  assert.equal(res.data.status, "completed");
  assert.match(res.data.summary, /weak@acme\.example/);
  assert.ok(res.data.proposed_actions.length >= 1);
  const weak = await h.deps.one(h.env, `SELECT * FROM mailboxes WHERE id='mb2'`);
  assert.equal(weak.warmup_enabled, 1, "agent must not change mailboxes without approval");
  await h.call("copilot", "PATCH", `/api/copilot/agents/${agentId}`, { budget_credits: 1 });
  res = await h.call("copilot", "POST", `/api/copilot/agents/${agentId}/run`, {});
  assert.equal(res.data.status, "blocked_budget");

  // Graph validation: cycle, unknown node, non-whitelisted action, SSRF.
  const cyclic = validateGraph({ nodes: [
    { id: "a", type: "trigger", config: {} }, { id: "b", type: "delay", config: { minutes: 5 } }],
    edges: [{ from: "a", to: "b" }, { from: "b", to: "a" }] });
  assert.equal(cyclic.valid, false);
  assert.ok(cyclic.errors.some((e) => /cycle/i.test(e)));
  const badAction = validateGraph({ nodes: [
    { id: "a", type: "trigger", config: {} },
    { id: "b", type: "action", config: { action_type: "send_email" } }],
    edges: [{ from: "a", to: "b" }] });
  assert.equal(badAction.valid, false);
  const ssrf = validateGraph({ nodes: [
    { id: "a", type: "trigger", config: {} },
    { id: "b", type: "http", config: { url: "https://169.254.169.254/latest" } }],
    edges: [{ from: "a", to: "b" }] });
  assert.equal(ssrf.valid, false);

  // Fixture test run: IF + AI fixture + HTTP fixture + approval + action.
  res = await h.call("copilot", "POST", "/api/copilot/automations", {
    name: "Interested follow-up",
    graph: { nodes: [
      { id: "start", type: "trigger", config: { trigger_type: "reply_received" } },
      { id: "check", type: "if", config: { field: "classification", operator: "eq", value: "interested" } },
      { id: "draft", type: "ai", config: { prompt: "Summarize {{classification}}", fixture_response: "Warm lead" } },
      { id: "hook", type: "http", config: { url: "https://hooks.example.com/in", fixture_response: { status: 200 } } },
      { id: "gate", type: "approval", config: {} },
      { id: "task", type: "action", config: { action_type: "create_task", params: { title: "Follow up" } } },
    ], edges: [
      { from: "start", to: "check" }, { from: "check", to: "draft", condition: true },
      { from: "draft", to: "hook" }, { from: "hook", to: "gate" }, { from: "gate", to: "task" },
    ] },
  });
  assert.equal(res.status, 201);
  const graphId = res.data.id;
  res = await h.call("copilot", "POST", `/api/copilot/automations/${graphId}/test-run`,
    { context: { classification: "interested", approved: true } });
  assert.equal(res.data.status, "completed");
  assert.equal(res.data.steps.length, 6);
  assert.equal(res.data.steps[5].result.would_execute, "create_task");
  const tasks = await h.deps.all(h.env, `SELECT * FROM tasks WHERE org_id='org1'`);
  assert.equal(tasks.length, 0, "test run must not execute actions");
  res = await h.call("copilot", "POST", `/api/copilot/automations/${graphId}/test-run`,
    { context: { classification: "interested" } });
  assert.equal(res.data.status, "waiting_approval");

  // Slack endpoint is gated without configuration.
  const slack = await h.publicCall("copilot", "POST", "/api/copilot/slack", "text=hello",
    { "content-type": "application/x-www-form-urlencoded" });
  assert.equal(slack.status, 503);
});

test("extra: attach, reply-all/forward, cursor, scheduled cron, delayed agent, hooks, lead-finder, website KB", async () => {
  const h = makeHarness();
  await h.migrate(); await h.seed();

  // Untracked reply attaches to the matching send/lead.
  await h.deps.run(h.env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, contact_id, mailbox_id,
    to_email, subject, status, scheduled_at, tracking_token, created_at)
    VALUES ('send1','org1','camp1','c1','mb1','lead@prospect.example','Spring outreach','sent',?,'tok1',?)`,
    h.deps.nowISO(), h.deps.nowISO());
  await h.insertMessage({ id: "u1", from_email: "lead@prospect.example", subject: "Re: Spring outreach",
    body: "Interested!", classification: "interested", cc: "boss@prospect.example" });
  let res = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=others");
  // No contact/campaign on the message, so it starts in Others.
  assert.equal(res.data.data.length, 1);
  const threadId = res.data.data[0].id;
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/attach`, {});
  assert.equal(res.status, 200);
  assert.equal(res.data.contact_id, "c1");
  assert.equal(res.data.matched_send_id, "send1");
  assert.equal(res.data.marked_replied, true);

  // Reply-all pulls in cc; forward needs and uses its recipient.
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/reply`,
    { mode: "reply_all", body: "Looping everyone in." });
  assert.equal(res.status, 201);
  assert.ok(res.data.cc.includes("boss@prospect.example"));
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/reply`,
    { mode: "forward", to: "teammate@example.com", body: "FYI" });
  assert.equal(res.status, 201);
  assert.deepEqual(res.data.to, ["teammate@example.com"]);

  // Cursor paging walks without duplicates.
  for (let i = 0; i < 5; i++) {
    await h.insertMessage({ id: "p" + i, from_email: `pager${i}@prospect.example`, contact_id: "c1",
      subject: "Page " + i, body: "x", received_at: new Date(Date.now() - i * 60000).toISOString() });
  }
  const page1 = await h.call("inbox2", "GET", "/api/inbox2/threads?folder=inbox&limit=3");
  assert.equal(page1.data.data.length, 3);
  assert.equal(page1.data.has_more, true);
  const page2 = await h.call("inbox2", "GET",
    `/api/inbox2/threads?folder=inbox&limit=3&cursor=${encodeURIComponent(page1.data.next_starting_after)}`);
  const ids = new Set([...page1.data.data, ...page2.data.data].map((t) => t.id));
  assert.equal(ids.size, page1.data.data.length + page2.data.data.length);

  // Due scheduled reply is delivered (simulated) by cron.
  res = await h.call("inbox2", "POST", `/api/inbox2/threads/${threadId}/scheduled-replies`,
    { body: "Scheduled hello", send_at: new Date(Date.now() + 120000).toISOString() });
  const schedId = res.data.id;
  await h.deps.run(h.env, `UPDATE scheduled_sends SET scheduled_at=? WHERE id=?`,
    new Date(Date.now() - 1000).toISOString(), schedId);
  await h.modules.inbox2.cron(h.env);
  const sched = await h.deps.one(h.env, `SELECT * FROM scheduled_sends WHERE id=?`, schedId);
  assert.equal(sched.status, "simulated_sent");

  // Per-thread agent toggle + manual-reply stop + delayed mode + cron send.
  await h.call("replyAgent", "POST", "/api/reply-agent/rules",
    { name: "Delayed lane", labels: ["delayed_test"], response_type: "template",
      template_body: "Delayed hello {{first_name}}", send_mode: "delayed", delay_minutes: 30 });
  res = await h.call("replyAgent", "POST", "/api/reply-agent/evaluate",
    { message: { from_email: "delayed@prospect.example", subject: "Hi", body: "Tell me more",
      classification: "delayed_test", contact_id: "c1" } });
  assert.equal(res.data.status, "scheduled");
  const delayedReplyId = res.data.reply.id;
  await h.deps.run(h.env, `UPDATE agent_replies SET scheduled_at=? WHERE id=?`,
    new Date(Date.now() - 1000).toISOString(), delayedReplyId);
  await h.modules.replyAgent.cron(h.env);
  const delayed = await h.deps.one(h.env, `SELECT * FROM agent_replies WHERE id=?`, delayedReplyId);
  assert.equal(delayed.status, "sent");
  assert.equal(delayed.credits_charged, 5);

  res = await h.call("inbox2", "PATCH", `/api/inbox2/threads/${threadId}`, { ai_agent_enabled: false });
  assert.equal(res.data.ai_agent_enabled, false);
  res = await h.call("replyAgent", "POST", "/api/reply-agent/evaluate", { thread_id: threadId });
  assert.equal(res.data.status, "stopped");
  assert.equal(res.data.stop_reason, "per_thread_disabled");

  // Notification hook creates a positive-reply notification for the org.
  await h.modules.notifications.hooks.positive_reply(h.env,
    { org_id: "org1", from_email: "lead@prospect.example", subject: "Interested" });
  res = await h.call("notifications", "GET", "/api/notifications");
  assert.ok(res.data.data.some((n) => n.type === "positive_reply"));

  // Lead-finder top-up agent proposes a task for a short campaign.
  res = await h.call("copilot", "POST", "/api/copilot/agents",
    { agent_type: "lead_finder", config: { min_leads_per_campaign: 500 } });
  const lfId = res.data.id;
  res = await h.call("copilot", "POST", `/api/copilot/agents/${lfId}/run`, {});
  assert.equal(res.data.status, "completed");
  assert.match(res.data.summary, /below the 500-lead floor/);
  assert.ok(res.data.proposed_actions.length >= 1);

  // Website KB ingest extracts text (fetch stubbed; no network).
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    "<html><head><title>Acme</title><style>x{}</style></head><body><h1>Acme Growth</h1>" +
    "<p>We help agencies book meetings.</p><script>evil()</script></body></html>",
    { status: 200, headers: { "content-type": "text/html" } });
  try {
    res = await h.call("copilot", "POST", "/api/copilot/kb/sources",
      { name: "Website", source_type: "website", url: "https://acme.example/about" });
    assert.equal(res.status, 201);
    assert.ok(res.data.chunk_count >= 1);
    res = await h.call("copilot", "GET", "/api/copilot/kb/search?q=agencies%20meetings");
    assert.ok(res.data.results.length >= 1);
    assert.doesNotMatch(res.data.results[0].text, /evil/);
    // SSRF guard.
    res = await h.call("copilot", "POST", "/api/copilot/kb/sources",
      { name: "Bad", source_type: "website", url: "https://127.0.0.1/admin" });
    assert.equal(res.status, 400);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
