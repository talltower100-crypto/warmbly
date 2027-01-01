// node --test test/p0-campaigns.test.mjs   (from cloudflare/)
// S7-S11 campaign depth: copy renderer/variants, subsequences, safety
// guards, mailbox controls, manual tasks + follow-up. Real SQLite stands
// in for D1; transport/AI/DNS are stubs — nothing is ever sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { createCopy, renderTemplate, renderTemplateDetailed, missingVariables,
  pickVariant, pickFollowupVariant, evaluateWinner, qualityScore,
  expandSpintax, validateSpintax } from "../src/p0/copy.js";
import { createSubsequences, matchTrigger } from "../src/p0/subsequences.js";
import { createSafety, bounceGuard, emptyVariableGuard, emptyVariables, domainReplyGuard,
  oooDecision, parseReturnDate, sendingSplitQuota, prioritizeSends, fallbackSender,
  normalizeSettings } from "../src/p0/safety.js";
import { createMailboxControls, computeLimits, nextIntervalMinutes, computeHealthScores,
  healthScore, espOf, ejectionDecision, parseCsv } from "../src/p0/mailbox-controls.js";
import { createTasksSteps, shouldAutoFollowup, nextFollowupDue } from "../src/p0/tasks-steps.js";

// ---------- harness ----------
const CORE_TABLES = [
  `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL)`,
  `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, provider TEXT NOT NULL DEFAULT 'smtp', status TEXT NOT NULL DEFAULT 'connected', daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, warmup_enabled INTEGER NOT NULL DEFAULT 1, health_score INTEGER NOT NULL DEFAULT 90, spam_reports INTEGER NOT NULL DEFAULT 0, bounces INTEGER NOT NULL DEFAULT 0, sends_total INTEGER NOT NULL DEFAULT 0, credential_encrypted TEXT, last_synced_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'simulated', smtp_host TEXT, smtp_port INTEGER, imap_host TEXT, imap_port INTEGER, username TEXT, pool_enrolled INTEGER NOT NULL DEFAULT 0, pool_tier TEXT NOT NULL DEFAULT 'regular', last_error TEXT)`,
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(list_id, contact_id))`,
  `CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'manual', source TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, track_opens INTEGER NOT NULL DEFAULT 1, track_clicks INTEGER NOT NULL DEFAULT 1, launched_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, send_window_start TEXT, send_window_end TEXT, timezone TEXT)`,
  `CREATE TABLE campaign_steps (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_order INTEGER NOT NULL DEFAULT 1, subject TEXT NOT NULL, body TEXT, delay_days INTEGER NOT NULL DEFAULT 0, delay_minutes INTEGER, body_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE campaign_mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(campaign_id, mailbox_id))`,
  `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT NOT NULL, subject TEXT, status TEXT NOT NULL DEFAULT 'queued', scheduled_at TEXT NOT NULL, sent_at TEXT, tracking_token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, provider_message_id TEXT, message_id TEXT, error TEXT, step_order INTEGER)`,
  `CREATE TABLE warmup_participants (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pool_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', ramp_start INTEGER NOT NULL DEFAULT 10, ramp_increment INTEGER NOT NULL DEFAULT 1, ramp_ceiling INTEGER NOT NULL DEFAULT 40, joined_at TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(pool_id, mailbox_id))`,
  `CREATE TABLE warmup_tasks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, to_org_id TEXT, pool_id TEXT, from_mailbox_id TEXT NOT NULL, to_mailbox_id TEXT NOT NULL, task_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', token TEXT, subject TEXT, created_at TEXT NOT NULL, completed_at TEXT, sent_at TEXT, verified_at TEXT, reply_status TEXT)`,
  `CREATE TABLE inbox_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, mailbox_id TEXT, contact_id TEXT, campaign_id TEXT, from_email TEXT NOT NULL, from_name TEXT, subject TEXT, body TEXT, classification TEXT NOT NULL DEFAULT 'unclassified', is_read INTEGER NOT NULL DEFAULT 0, direction TEXT NOT NULL DEFAULT 'inbound', received_at TEXT NOT NULL, created_at TEXT NOT NULL, message_id TEXT, in_reply_to TEXT, provider_id TEXT)`,
  `CREATE TABLE tracking_events (id TEXT PRIMARY KEY, org_id TEXT, send_id TEXT, contact_id TEXT, campaign_id TEXT, event_type TEXT NOT NULL, url TEXT, user_agent TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT NOT NULL)`,
];

function makeWorld() {
  const db = new DatabaseSync(":memory:");
  for (const sql of CORE_TABLES) db.exec(sql);
  let n = 0;
  const calls = { webhooks: [], delivered: [], activity: [] };
  const deps = {
    all: async (env, sql, ...binds) => db.prepare(sql).all(...binds.map((b) => b ?? null)),
    one: async (env, sql, ...binds) => db.prepare(sql).get(...binds.map((b) => b ?? null)) || null,
    run: async (env, sql, ...binds) => {
      const r = db.prepare(sql).run(...binds.map((b) => b ?? null));
      return { meta: { changes: Number(r.changes) } };
    },
    uid: () => "id-" + (++n),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async (env, orgId, action) => { calls.activity.push(action); },
    fireWebhooks: async (env, orgId, event, payload) => { calls.webhooks.push({ event, payload }); },
    isEmail: (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim()),
    domainOf: (email) => String(email || "").split("@")[1]?.toLowerCase() || "",
    clampInt: (v, d, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || d)),
    encryptCredential: async (plaintext) => "enc:" + plaintext.length,
    fetch: async (url) => ({
      json: async () => ({ Answer: [{ type: 15, data: "10 mail.example.com." }, { type: 15, data: "20 mail2.example.com." }] }),
    }),
    v2: {
      deliverSend: async (env, send) => {
        calls.delivered.push(send.id);
        await deps.run(env, `UPDATE scheduled_sends SET status='simulated_sent', sent_at=? WHERE id=?`, deps.nowISO(), send.id);
        return "simulated_sent";
      },
      testOneMailbox: async () => ({ ok: true }),
      notifyIntegrations: async (env, orgId, event, payload) => { calls.webhooks.push({ event, payload }); },
      hydrateStep: async (env, step) => step,
    },
  };
  const modules = {
    copy: createCopy(deps),
    subsequences: createSubsequences(deps),
    safety: createSafety(deps),
    mailbox: createMailboxControls(deps),
    tasks: createTasksSteps(deps),
  };
  const env = {};
  return { db, deps, modules, env, calls,
    async migrate() {
      for (const m of Object.values(modules)) {
        for (const sql of m.tables || []) await deps.run(env, sql);
        for (const [table, cols] of Object.entries(m.columns || {})) {
          const have = new Set((await deps.all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
          for (const [col, type] of cols) {
            if (!have.has(col)) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
          }
        }
      }
    },
    async call(mod, method, path, body, auth = AUTH) {
      const url = new URL("https://example.com" + path);
      const seg = url.pathname.split("/").filter(Boolean);
      const req = new Request(url, { method,
        headers: { "content-type": "application/json" },
        body: body == null || method === "GET" ? undefined : JSON.stringify(body) });
      const res = await modules[mod].routes(req, env, url, seg, auth);
      if (!res) return { status: 0, body: null };
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      return { status: res.status, body: parsed, text, data: parsed?.data };
    },
  };
}
const AUTH = { org_id: "org1", user_id: "u1", email: "owner@acme.com", role: "owner" };
const T = "2026-12-01T00:00:00.000Z";

async function seed(w) {
  await w.migrate();
  const run = (sql, ...b) => w.deps.run(w.env, sql, ...b);
  await run(`INSERT INTO organizations VALUES ('org1','Acme',?)`, T);
  await run(`INSERT INTO organizations VALUES ('org2','Other',?)`, T);
  await run(`INSERT INTO mailboxes (id,org_id,email,display_name,status,daily_cap,spacing_minutes,warmup_enabled,created_at,updated_at)
    VALUES ('mb1','org1','sam@acme.com','Sam','connected',50,10,1,?,?)`, T, T);
  await run(`INSERT INTO contacts (id,org_id,email,first_name,last_name,company,title,custom,created_at,updated_at)
    VALUES ('c1','org1','ada@northwind.com','Ada','Lovelace','Northwind','VP Sales','{"pain":"follow-up"}',?,?)`, T, T);
  await run(`INSERT INTO contacts (id,org_id,email,first_name,company,created_at,updated_at)
    VALUES ('c2','org1','ben@northwind.com','Ben','Northwind',?,?)`, T, T);
  await run(`INSERT INTO campaigns (id,org_id,name,status,daily_cap,spacing_minutes,created_at,updated_at)
    VALUES ('camp1','org1','Q1 Outreach','active',50,10,?,?)`, T, T);
  await run(`INSERT INTO campaign_steps (id,org_id,campaign_id,step_order,subject,body,delay_days,created_at,updated_at)
    VALUES ('step1','org1','camp1',1,'Quick idea for {{company}}','Hi {{first_name}}, idea for {{company}}.',0,?,?)`, T, T);
  await run(`INSERT INTO campaign_steps (id,org_id,campaign_id,step_order,subject,body,delay_days,created_at,updated_at)
    VALUES ('step2','org1','camp1',2,'Re: quick idea','Hi {{first_name}}, floating this up.',3,?,?)`, T, T);
  await run(`INSERT INTO campaign_mailboxes VALUES ('cm1','org1','camp1','mb1',?)`, T);
}

// ---------- S7 renderer ----------
test("renderer: variables, fallbacks, filters, system vars, signature", () => {
  const lead = { first_name: "Ada", company: "Northwind", email: "ada@northwind.com", title: "VP Sales" };
  assert.equal(renderTemplate("Hi {{first_name}}, idea for {{company}}", { lead }),
    "Hi Ada, idea for Northwind");
  assert.equal(renderTemplate("Hi {{first_name|there}}", { lead: {} }), "Hi there");
  assert.equal(renderTemplate('Hi {{ first_name | default: "there" | upcase }}', { lead: {} }), "Hi THERE");
  assert.equal(renderTemplate("{{company | downcase}} {{company | capitalize}}", { lead }),
    "northwind Northwind");
  assert.equal(renderTemplate("{{day}} {{today}}", { timezone: "America/New_York", now: "2026-12-31T15:00:00Z" }),
    "Thursday December 31, 2026");
  assert.equal(renderTemplate("Best,\n{{signature}}", { signature: "Sam<br>Acme" }), "Best,\nSam<br>Acme");
  assert.deepEqual(missingVariables("Hi {{first_name}} at {{company|your team}}", { lead: {} }), ["first_name"]);
  const detailed = renderTemplateDetailed("{{pain}}", { lead: { custom: '{"pain":"slow follow-up"}' } });
  assert.equal(detailed.text, "slow follow-up");
});

test("renderer: Liquid subset and injection neutralization", () => {
  assert.equal(renderTemplate('{% if title contains "VP" %}Exec note{% elsif title %}Team note{% else %}Hello{% endif %}',
    { variables: { title: "VP Sales" } }), "Exec note");
  assert.equal(renderTemplate('{% if title contains "VP" %}Exec{% else %}Hello{% endif %}',
    { variables: { title: "Manager" } }), "Hello");
  assert.equal(renderTemplate("{% if not first_name %}Hi there{% endif %}", { variables: {} }), "Hi there");
  assert.equal(renderTemplate("{% assign x = first_name %}Hi {{x}}", { variables: { first_name: "Ada" } }), "Hi Ada");
  // Lead data is escaped and never re-scanned as template logic.
  const evil = { first_name: "{{company}} {% if true %}pwned{% endif %} <script>alert(1)</script>",
    company: "Northwind", email: "e@x.com" };
  const out = renderTemplate("Hi {{first_name}}", { lead: evil });
  assert.ok(!out.includes("Northwind"), out);
  assert.ok(!out.includes("<script>"), out);
  assert.ok(out.includes("&lt;script&gt;"), out);
  // Unknown tags are dropped, body text survives; no eval surface.
  assert.equal(renderTemplate("{% capture x %}kept{% endcapture %}", {}), "kept");
});

test("renderer: spintax is deterministic per lead seed", () => {
  const tpl = "{Hi|Hello|Hey} {{first_name}}, {{random|quick|brief|short}} idea";
  const a = renderTemplate(tpl, { lead: { first_name: "Ada", email: "ada@x.com" } });
  const b = renderTemplate(tpl, { lead: { first_name: "Ada", email: "ada@x.com" } });
  assert.equal(a, b);
  const seen = new Set();
  for (let i = 0; i < 60; i++) seen.add(renderTemplate(tpl, { seed: "lead-" + i, variables: { first_name: "Ada" } }));
  assert.ok(seen.size >= 4, "spintax varies across leads: " + [...seen].join(" / "));
});

test("quality score: 8 checks, spam and personalization move the score", () => {
  const good = qualityScore("Quick idea for {{company}}",
    "Hi {{first_name}}, noticed {{company}} is growing and follow-up usually slips first. " +
    "We help teams keep every reply moving without extra headcount or another dashboard to check. " +
    "Worth a short look this week?\n\nSam");
  assert.equal(good.checks.length, 8);
  assert.ok(good.score >= 80, JSON.stringify(good));
  const bad = qualityScore("FREE MONEY!!! ACT NOW GUARANTEE WINNER",
    "BUY NOW click here http://a.example http://b.example http://c.example " +
    '<img src="x"><img src="y"> limited time prize cash bonus');
  assert.ok(bad.score < good.score - 30, JSON.stringify(bad));
  assert.equal(bad.checks.find((c) => c.key === "spam_words").pass, false);
  assert.equal(bad.checks.find((c) => c.key === "personalization").pass, false);
});

// ---------- S7 variants ----------
test("variants: CRUD, split accounting, toggle, auto-winner promotion", async () => {
  const w = makeWorld(); await seed(w);
  let r = await w.call("copy", "GET", "/api/campaigns/camp1/steps/step1/variants");
  assert.equal(r.data.variants.length, 1);
  assert.equal(r.data.variants[0].is_main, 1);
  r = await w.call("copy", "POST", "/api/campaigns/camp1/steps/step1/variants",
    { subject: "Idea for {{company}}", preheader: "Two minutes", body: "Hi {{first_name}}" });
  assert.equal(r.status, 201);
  const variantB = r.data.variant.id;
  assert.equal(r.data.variants.reduce((a, v) => a + v.traffic_split, 0), 100);

  r = await w.call("copy", "POST", "/api/campaigns/camp1/steps/step1/variants/split",
    { splits: { [r.data.variants[0].id]: 70, [variantB]: 30 } });
  assert.equal(r.status, 200);
  r = await w.call("copy", "POST", "/api/campaigns/camp1/steps/step1/variants/split",
    { splits: { [variantB]: 10 } });
  assert.equal(r.status, 400);

  // Split accounting: 70/30 pick distribution within tolerance.
  const variants = [{ id: "a", traffic_split: 70, is_active: 1 }, { id: "b", traffic_split: 30, is_active: 1 }];
  let aCount = 0;
  for (let i = 0; i < 2000; i++) if (pickVariant(variants, "lead-" + i).id === "a") aCount++;
  assert.ok(aCount / 2000 > 0.64 && aCount / 2000 < 0.76, "a share " + aCount / 2000);
  assert.equal(pickFollowupVariant(
    [{ id: "a", name: "A", is_active: 1 }, { id: "b", name: "B", is_active: 1 }],
    { mode: "matched_path", matchedName: "B" }).id, "b");

  // Auto-winner: B replies at 10% vs A 2%, both past min sample.
  const mainId = (await w.call("copy", "GET", "/api/campaigns/camp1/steps/step1/variants")).data.variants[0].id;
  const ins = (vid, sent, replied) => w.deps.run(w.env,
    `INSERT INTO variant_stats (id,org_id,campaign_id,step_id,variant_id,sent,opened,clicked,replied,positive,bounced,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,0,?)`, "vs-" + vid, "org1", "camp1", "step1", vid, sent, 0, 0, replied, replied, T);
  await ins(mainId, 200, 4);
  await ins(variantB, 200, 20);
  await w.call("copy", "PUT", "/api/campaigns/camp1/steps/step1/variants/auto-winner",
    { enabled: true, metric: "reply", min_sample: 100 });
  r = await w.call("copy", "POST", "/api/campaigns/camp1/steps/step1/variants/evaluate", {});
  assert.equal(r.data.winner_id, variantB);
  const after = (await w.call("copy", "GET", "/api/campaigns/camp1/steps/step1/variants")).data.variants;
  assert.equal(after.find((v) => v.id === variantB).traffic_split, 100);
  assert.equal(after.find((v) => v.id === mainId).is_active, 0);
  // Pure evaluator: tie / small sample keeps collecting.
  assert.equal(evaluateWinner(variants, { a: { sent: 50, replied: 5 }, b: { sent: 500, replied: 5 } },
    { minSample: 100 }), null);

  r = await w.call("copy", "GET", "/api/campaigns/camp1/step-analytics");
  assert.equal(r.data.steps.length, 2);
  assert.equal(r.data.steps[0].variants.length, 2);
});

test("copy endpoints: render preview, AI fallback, guarded test-send", async () => {
  const w = makeWorld(); await seed(w);
  let r = await w.call("copy", "POST", "/api/copy/render",
    { subject: "Hi {{first_name}}", body: "{Hi|Hello} {{first_name}} at {{company}}", contact_id: "c1", samples: 3 });
  assert.equal(r.data.subject, "Hi Ada");
  assert.ok(r.data.body.includes("Northwind"));
  assert.equal(r.data.variations.length, 3);
  r = await w.call("copy", "POST", "/api/copy/ai/sequence", { offer: "reply tracking", steps: 2 });
  assert.equal(r.data.steps.length, 2);
  assert.equal(r.data.source, "builtin");
  r = await w.call("copy", "POST", "/api/copy/test-send",
    { to: "someone@gmail.com", subject: "Hi", body: "Body" });
  assert.equal(r.status, 400);
  r = await w.call("copy", "POST", "/api/copy/test-send",
    { to: "other@elsewhere.com", subject: "Hi", body: "Body" });
  assert.equal(r.status, 403);
  r = await w.call("copy", "POST", "/api/copy/test-send",
    { to: "sam@acme.com", subject: "Hi {{first_name}}", body: "Body", variables: { first_name: "Sam" } });
  assert.equal(r.status, 201);
  assert.equal(r.data.status, "simulated_sent"); // stub transport only
});

// ---------- S8 subsequences ----------
test("subsequence triggers: every type matches and rejects correctly", () => {
  const rule = (trigger_type, config = {}) => ({ trigger_type, config });
  assert.ok(matchTrigger(rule("label", { labels: ["Interested"] }), { type: "label", label: "interested" }));
  assert.ok(!matchTrigger(rule("label", { labels: ["Interested"] }), { type: "label", label: "Not interested" }));
  assert.ok(matchTrigger(rule("reply_contains", { contains: "pricing", not_contains: "not interested" }),
    { type: "reply", body: "Send pricing please" }));
  assert.ok(!matchTrigger(rule("reply_contains", { contains: "pricing", not_contains: "not interested" }),
    { type: "reply", body: "Pricing? Not interested" }));
  assert.ok(matchTrigger(rule("any_reply"), { type: "reply", body: "ok" }));
  assert.ok(!matchTrigger(rule("reply_except_ooo"), { type: "reply", classification: "out_of_office", body: "away" }));
  assert.ok(matchTrigger(rule("reply_except_ooo"), { type: "reply", body: "Sounds good" }));
  assert.ok(matchTrigger(rule("activity_click"), { type: "click" }));
  assert.ok(matchTrigger(rule("completed_no_reply"), { type: "completed", replied: false }));
  assert.ok(!matchTrigger(rule("completed_no_reply"), { type: "completed", replied: true }));
  assert.ok(matchTrigger(rule("no_reply_days", { days: 3 }), { type: "no_reply", days_since_last_send: 4 }));
  assert.ok(!matchTrigger(rule("no_reply_days", { days: 3 }), { type: "no_reply", days_since_last_send: 2 }));
});

test("subsequences: create, enroll after first wait, uniqueness, loop guard, analytics", async () => {
  const w = makeWorld(); await seed(w);
  let r = await w.call("subsequences", "POST", "/api/campaigns/camp1/subsequences", {
    name: "Interested follow-up", trigger_type: "reply_contains",
    config: { contains: "pricing", not_contains: "unsubscribe" },
    first_wait_days: 2, settings: { plain_text: true },
    steps: [{ subject: "Pricing details", body: "Hi {{first_name}}, here is pricing." }],
  });
  assert.equal(r.status, 201);
  const subId = r.data.subsequence_campaign_id;

  const before = Date.now();
  const evalRes = await w.modules.subsequences.evaluateTriggers(w.env, {
    org_id: "org1", campaign_id: "camp1", contact_id: "c1", type: "reply",
    body: "Can you send pricing?", mailbox_id: "mb1" });
  assert.equal(evalRes.enrolled.length, 1);
  const send = await w.deps.one(w.env, `SELECT * FROM scheduled_sends WHERE campaign_id=?`, subId);
  assert.ok(send);
  const waitDays = (new Date(send.scheduled_at).getTime() - before) / 86400000;
  assert.ok(waitDays >= 1.99 && waitDays <= 2.01, "first wait " + waitDays);
  assert.equal(send.plain_text, 1);

  // Uniqueness: same lead again does not re-enroll.
  const again = await w.modules.subsequences.evaluateTriggers(w.env, {
    org_id: "org1", campaign_id: "camp1", contact_id: "c1", type: "reply", body: "pricing again" });
  assert.equal(again.enrolled.length, 0);
  assert.equal(again.skipped[0].reason, "already_enrolled");

  // Loop guard: a subsequence under the child cannot re-enroll a lead who
  // is already inside the chain.
  r = await w.call("subsequences", "POST", "/api/campaigns/" + subId + "/subsequences", {
    name: "Nested", trigger_type: "any_reply",
    steps: [{ subject: "Nested", body: "Hi" }] });
  assert.equal(r.status, 201);
  const loop = await w.modules.subsequences.evaluateTriggers(w.env, {
    org_id: "org1", campaign_id: subId, contact_id: "c1", type: "reply", body: "hello" });
  assert.equal(loop.enrolled.length, 0);
  assert.equal(loop.skipped[0].reason, "loop_guard_already_in_chain");

  // Manual add + analytics + pause/resume + duplicate.
  r = await w.call("subsequences", "POST", "/api/campaigns/camp1/subsequences/" + subId + "/leads",
    { contact_ids: ["c2", "missing"] });
  assert.equal(r.data.enrolled, 1);
  r = await w.call("subsequences", "GET", "/api/campaigns/camp1/subsequences/" + subId + "/analytics");
  assert.equal(r.data.enrolled, 2);
  r = await w.call("subsequences", "POST", "/api/campaigns/camp1/subsequences/" + subId + "/pause", {});
  assert.equal(r.data.status, "paused");
  r = await w.call("subsequences", "POST", "/api/campaigns/camp1/subsequences/" + subId + "/resume", {});
  assert.equal(r.data.status, "active");
  r = await w.call("subsequences", "POST", "/api/campaigns/camp1/subsequences/" + subId + "/duplicate", {});
  assert.equal(r.status, 201);
  assert.equal(r.data.status, "draft");
});

test("subsequence cron: no-reply enrollment", async () => {
  const w = makeWorld(); await seed(w);
  const r = await w.call("subsequences", "POST", "/api/campaigns/camp1/subsequences", {
    name: "Silent leads", trigger_type: "no_reply_days", config: { days: 3 },
    steps: [{ subject: "Still interested?", body: "Hi {{first_name}}" }] });
  const subId = r.data.subsequence_campaign_id;
  const sentAt = new Date(Date.now() - 5 * 86400000).toISOString();
  await w.deps.run(w.env, `INSERT INTO scheduled_sends (id,org_id,campaign_id,step_id,contact_id,mailbox_id,to_email,subject,status,scheduled_at,sent_at,tracking_token,created_at)
    VALUES ('s-old','org1','camp1','step1','c1','mb1','ada@northwind.com','Hi','sent',?,?, 'tok-old',?)`, sentAt, sentAt, sentAt);
  await w.modules.subsequences.cron(w.env);
  const enrollment = await w.deps.one(w.env,
    `SELECT * FROM subsequence_enrollments WHERE subsequence_campaign_id=? AND contact_id='c1'`, subId);
  assert.ok(enrollment, "cron enrolled silent lead");
});

// ---------- S9 safety ----------
test("safety guards: bounce, empty variable, domain reply, OOO fixtures", () => {
  const settings = normalizeSettings({});
  assert.equal(settings.open_tracking, false);
  assert.equal(bounceGuard({ sent: 50, bounced: 20, settings }).pause, false); // below min sent
  assert.equal(bounceGuard({ sent: 200, bounced: 8, settings }).pause, false); // 4% within 5%
  assert.equal(bounceGuard({ sent: 200, bounced: 20, settings }).pause, true); // 10%
  assert.equal(bounceGuard({ sent: 200, bounced: 20, settings,
    lastPausedAt: new Date(Date.now() - 86400000).toISOString() }).reason, "grace_period");
  assert.equal(bounceGuard({ sent: 200, bounced: 20, settings,
    lastPausedAt: new Date(Date.now() - 8 * 86400000).toISOString() }).pause, true);

  assert.deepEqual(emptyVariables("Hi {{first_name}} at {{company|your team}} {{pain}}",
    { first_name: "Ada" }), ["pain"]);
  const ev = emptyVariableGuard({ template: "{{pain}}", variables: {}, pausedLeadCount: 4, settings });
  assert.equal(ev.pause_lead, true);
  assert.equal(ev.pause_campaign, true); // 5th paused lead pauses campaign
  assert.equal(emptyVariableGuard({ template: "{{pain|follow-up}}", variables: {}, settings }).pause_lead, false);

  const domSettings = normalizeSettings({ stop_on_domain_reply: { enabled: true, exceptions: ["partner.com"] } });
  assert.equal(domainReplyGuard({ replyEmail: "ada@northwind.com", leadEmail: "ben@northwind.com", settings: domSettings }).stop, true);
  assert.equal(domainReplyGuard({ replyEmail: "ada@gmail.com", leadEmail: "ben@gmail.com", settings: domSettings }).reason, "free_domain_exempt");
  assert.equal(domainReplyGuard({ replyEmail: "ada@partner.com", leadEmail: "ben@partner.com", settings: domSettings }).stop, false);
  assert.equal(domainReplyGuard({ replyEmail: "ada@northwind.com", leadEmail: "ada@northwind.com", settings: domSettings }).stop, false);

  const ooo = oooDecision({ classification: "out_of_office",
    body: "I am out of office and will return on January 12, 2027.", settings,
    now: new Date("2026-12-31T00:00:00Z") });
  assert.equal(ooo.continue_sequence, true);
  assert.equal(ooo.source, "parsed_return_date");
  assert.ok(ooo.resume_at > "2027-01-12");
  assert.ok(parseReturnDate("back on 2027-02-03"));
  const fixed = oooDecision({ classification: "out_of_office", body: "away", settings,
    now: new Date("2026-12-31T00:00:00Z") });
  assert.equal(fixed.source, "fixed_wait");

  const quota = sendingSplitQuota({ dailyCap: 100, settings: normalizeSettings({ sending_split: { new_pct: 70 } }) });
  assert.equal(quota.new_quota, 70);
  assert.equal(quota.followup_quota, 30);
  const ordered = prioritizeSends(
    [{ id: "new", step_order: 1, scheduled_at: "2027-01-01" }, { id: "fu", step_order: 2, scheduled_at: "2027-01-02" }],
    settings);
  assert.equal(ordered[0].id, "fu");
  assert.equal(fallbackSender(
    [{ id: "a", status: "quarantined" }, { id: "b", status: "connected" }], "a").id, "b");
});

test("safety routes: settings, folders, bulk, duplicate, bounce auto-pause", async () => {
  const w = makeWorld(); await seed(w);
  let r = await w.call("safety", "PUT", "/api/campaigns/camp1/settings",
    { settings: { plain_text: true, opportunity_value_cents: 50000 } });
  assert.equal(r.data.settings.plain_text, true);
  assert.equal(r.data.settings.version, 2);
  r = await w.call("safety", "GET", "/api/campaigns/camp1/settings");
  assert.equal(r.data.settings.opportunity_value_cents, 50000);

  r = await w.call("safety", "POST", "/api/campaign-folders", { name: "Q1", color: "#f60" });
  assert.equal(r.status, 201);
  const folderId = r.data.id;
  r = await w.call("safety", "POST", "/api/campaigns/bulk",
    { action: "edit", ids: ["camp1", "nope"], patch: { folder_id: folderId } });
  assert.equal(r.data.results[0].ok, true);
  assert.equal(r.data.results[1].ok, false);
  r = await w.call("safety", "POST", "/api/campaigns/bulk", { action: "tag", ids: ["camp1"], tag: "priority" });
  assert.equal(r.data.updated, 1);

  r = await w.call("safety", "POST", "/api/campaigns/camp1/duplicate", {});
  assert.equal(r.status, 201);
  assert.equal(r.data.status, "draft");
  const dupSteps = await w.deps.all(w.env, `SELECT * FROM campaign_steps WHERE campaign_id=?`, r.data.id);
  assert.equal(dupSteps.length, 2);

  // Bounce spike: 100 sent, 10 bounced -> campaign auto-pauses.
  for (let i = 0; i < 100; i++) {
    await w.deps.run(w.env, `INSERT INTO scheduled_sends (id,org_id,campaign_id,step_id,contact_id,mailbox_id,to_email,subject,status,scheduled_at,tracking_token,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, "bs-" + i, "org1", "camp1", "step1", "c1", "mb1",
      "x" + i + "@northwind.com", "Hi", i < 10 ? "bounced" : "sent", T, "tok-bs-" + i, T);
  }
  r = await w.call("safety", "POST", "/api/campaigns/camp1/guards/evaluate", {});
  assert.equal(r.data.decisions.bounce.pause, true);
  const campaign = await w.deps.one(w.env, `SELECT * FROM campaigns WHERE id='camp1'`);
  assert.equal(campaign.status, "paused");
  assert.equal(campaign.paused_reason, "bounce_auto_pause");
});

// ---------- S10 mailbox controls ----------
test("mailbox limits: fixed ramp, randomized seeded, rest, adaptive, interval floor", () => {
  const mb = { id: "mb1", email: "sam@acme.com", daily_cap: 50, warmup_enabled: 1, created_at: "2026-12-01T00:00:00Z" };
  const fixed = { campaign_daily_limit: 50, ramp: { mode: "fixed", start: 10, increment: 2, ceiling: 50, started_at: "2026-12-01" } };
  assert.equal(computeLimits(mb, fixed, new Date("2026-12-01T12:00:00Z")).campaign_limit_today, 10);
  assert.equal(computeLimits(mb, fixed, new Date("2026-12-11T12:00:00Z")).campaign_limit_today, 30);
  assert.equal(computeLimits(mb, fixed, new Date("2027-02-01T12:00:00Z")).campaign_limit_today, 50);

  const randomized = { ...fixed, randomized_daily_limit_pct: 50 };
  const day = new Date("2027-02-01T12:00:00Z");
  const r1 = computeLimits(mb, randomized, day).campaign_limit_today;
  const r2 = computeLimits(mb, randomized, day).campaign_limit_today;
  assert.equal(r1, r2); // deterministic under seed
  assert.ok(r1 >= 25 && r1 <= 50, "randomized limit " + r1);

  const rest = { ...fixed, ramp: { mode: "none" }, rest: { enabled: true, cycle_days: 7, rest_days: 2, anchor: "2026-12-01" } };
  const active = computeLimits(mb, rest, new Date("2026-12-01T12:00:00Z"));
  assert.equal(active.campaign_limit_today, 50);
  const resting = computeLimits(mb, rest, new Date("2026-12-06T12:00:00Z"));
  assert.equal(resting.campaign_limit_today, 0);
  assert.equal(resting.rest_phase, "rest");
  assert.ok(resting.warmup_limit_today > 0, "warmup continues during rest");

  const adaptive = { campaign_daily_limit: 40, ramp: { mode: "adaptive", started_at: "2026-12-01" } };
  const d0 = computeLimits(mb, adaptive, new Date("2026-12-01T12:00:00Z")).campaign_limit_today;
  const d5 = computeLimits(mb, adaptive, new Date("2026-12-06T12:00:00Z")).campaign_limit_today;
  const d30 = computeLimits(mb, adaptive, new Date("2026-12-31T12:00:00Z")).campaign_limit_today;
  assert.ok(d0 >= 1 && d0 <= 3, "adaptive day0 ~2: " + d0);
  assert.ok(d5 > d0 && d5 <= 40, "adaptive grows: " + d5);
  assert.ok(d30 <= 40 && d30 >= 32, "adaptive capped with variance: " + d30);
  assert.equal(computeLimits(mb, adaptive, new Date("2026-12-06T12:00:00Z")).campaign_limit_today, d5);

  assert.ok(nextIntervalMinutes(mb, { min_interval_minutes: 1 }) >= 2);
  assert.equal(computeLimits({ ...mb, daily_cap: 0 }, { campaign_daily_limit: 0 }).zero_limit, true);
});

test("warmup health score math: windows and per-ESP", () => {
  const now = new Date("2026-12-31T00:00:00Z");
  const task = (status, to, daysAgo) => ({ status, to_email: to,
    created_at: new Date(now.getTime() - daysAgo * 86400000).toISOString() });
  const tasks = [
    task("verified", "a@gmail.com", 1), task("replied", "b@gmail.com", 1),
    task("rescued", "c@gmail.com", 1), task("verified", "d@outlook.com", 2),
    task("verified", "e@gmail.com", 20), task("queued", "f@gmail.com", 1),
  ];
  const scores = computeHealthScores(tasks, { now });
  assert.equal(scores[3].inbox, 3);
  assert.equal(scores[3].spam, 1);
  assert.equal(scores[3].score, 75);
  assert.equal(scores[3].per_esp.gmail.score, 66.7);
  assert.equal(scores[3].per_esp.outlook.score, 100);
  assert.equal(scores[30].inbox, 4);
  assert.equal(healthScore({ inbox: 0, spam: 0 }), null);
  assert.equal(espOf("x@yahoo.com"), "yahoo");
  assert.equal(ejectionDecision({ spam_reports: 3, sends_total: 10, bounces: 0 }).eject, true);
  assert.equal(ejectionDecision({ spam_reports: 0, sends_total: 200, bounces: 20 }).reason, "bounce_rate");
  assert.equal(ejectionDecision({ spam_reports: 0, sends_total: 50, bounces: 20 }).eject, false);
});

test("mailbox fleet ops: bulk per-row, CSV import/export, MX, ejection webhook, move", async () => {
  const w = makeWorld(); await seed(w);
  await w.deps.run(w.env, `INSERT INTO mailboxes (id,org_id,email,status,daily_cap,spacing_minutes,warmup_enabled,created_at,updated_at)
    VALUES ('mb2','org1','lee@acme.com','connected',50,10,1,?,?)`, T, T);
  // Health data for mb1: 9 inbox, 1 spam in the last day.
  await w.deps.run(w.env, `INSERT INTO mailboxes (id,org_id,email,status,daily_cap,spacing_minutes,warmup_enabled,created_at,updated_at)
    VALUES ('peer','org1','peer@gmail.com','connected',50,10,1,?,?)`, T, T);
  for (let i = 0; i < 10; i++) {
    await w.deps.run(w.env, `INSERT INTO warmup_tasks (id,org_id,from_mailbox_id,to_mailbox_id,task_date,status,created_at)
      VALUES (?,?,?,?,?,?,?)`, "wt-" + i, "org1", "mb1", "peer", "2026-12-31", i === 0 ? "rescued" : "verified",
      new Date().toISOString());
  }
  let r = await w.call("mailbox", "GET", "/api/mailboxes/fleet?window=7&min_score=80");
  assert.equal(r.data.length, 1);
  assert.equal(r.data[0].id, "mb1");
  assert.equal(r.data[0].health.score, 90);
  assert.ok(r.data[0].campaign_limit_today >= 0);

  r = await w.call("mailbox", "POST", "/api/mailboxes/bulk",
    { action: "limits", ids: ["mb1", "mb2", "missing"], patch: { daily_cap: 25, warmup_daily_limit: 20 } });
  assert.deepEqual(r.data.results.map((x) => x.ok), [true, true, false]);
  r = await w.call("mailbox", "GET", "/api/mailboxes/mb1/controls");
  assert.equal(r.data.daily_cap, 25);

  r = await w.call("mailbox", "POST", "/api/mailboxes/import-csv", { csv:
    "email,display_name,smtp_host,smtp_port,imap_host,imap_port,username,password,daily_cap\n" +
    "new@acme.com,New Person,smtp.acme.com,587,imap.acme.com,993,new@acme.com,secret-value,30\n" +
    "bad-email,Bad,,,,,,,\n" });
  assert.equal(r.data.created, 1);
  assert.ok(!JSON.stringify(r.data).includes("secret-value"));
  const imported = await w.deps.one(w.env, `SELECT * FROM mailboxes WHERE email='new@acme.com'`);
  assert.equal(imported.transport, "smtp_imap");
  assert.ok(imported.credential_encrypted && !imported.credential_encrypted.includes("secret-value"));

  r = await w.call("mailbox", "GET", "/api/mailboxes/export.csv");
  assert.ok(r.text.includes("sam@acme.com"));
  assert.ok(r.text.includes("health_score_7d"));

  r = await w.call("mailbox", "POST", "/api/mailboxes/mb1/mx-check", {});
  assert.equal(r.data.has_mx, true);
  assert.equal(r.data.records[0].host, "mail.example.com");
  r = await w.call("mailbox", "POST", "/api/mailboxes/mx-check/bulk", { ids: ["mb1", "mb2"] });
  assert.equal(r.data.results.length, 1); // same domain deduped

  // Signature apply-to-domain covers both acme mailboxes.
  r = await w.call("mailbox", "POST", "/api/mailboxes/mb1/signature/apply-domain", { signature: "Sam\nAcme" });
  assert.ok(r.data.updated >= 2);

  // Ejection fires warmup.disabled.
  await w.deps.run(w.env, `UPDATE mailboxes SET spam_reports=3 WHERE id='mb2'`);
  r = await w.call("mailbox", "POST", "/api/mailboxes/mb2/eject-check", {});
  assert.equal(r.data.eject, true);
  assert.ok(w.calls.webhooks.some((h) => h.event === "warmup.disabled"));
  const mb2 = await w.deps.one(w.env, `SELECT * FROM mailboxes WHERE id='mb2'`);
  assert.equal(mb2.warmup_enabled, 0);

  // Move is owner-only and preserves the mailbox.
  r = await w.call("mailbox", "POST", "/api/mailboxes/mb1/move", { target_org_id: "org2" },
    { ...AUTH, role: "admin" });
  assert.equal(r.status, 403);
  r = await w.call("mailbox", "POST", "/api/mailboxes/mb1/move", { target_org_id: "org2" });
  assert.equal(r.data.moved, true);
  assert.equal(parseCsv("a,b\n1,2")[0].a, "1");
});

// ---------- S11 tasks + follow-up ----------
test("manual task step: scan creates task + webhook, completion resumes and branches", async () => {
  const w = makeWorld(); await seed(w);
  let r = await w.call("tasks", "POST", "/api/campaigns/camp1/steps/step2/manual",
    { title: "Call Ada", action_type: "call", branches: { interested: 2 } });
  assert.equal(r.data.kind, "manual");
  await w.deps.run(w.env, `INSERT INTO scheduled_sends (id,org_id,campaign_id,step_id,contact_id,mailbox_id,to_email,subject,status,scheduled_at,tracking_token,step_order,created_at)
    VALUES ('send-manual','org1','camp1','step2','c1','mb1','ada@northwind.com','Call','queued',?,'tok-manual',2,?)`, T, T);
  r = await w.call("tasks", "POST", "/api/manual-tasks/scan", {});
  assert.equal(r.data.created, 1);
  assert.ok(w.calls.webhooks.some((h) => h.event === "campaign.manual_step_reached"));
  const held = await w.deps.one(w.env, `SELECT status FROM scheduled_sends WHERE id='send-manual'`);
  assert.equal(held.status, "paused");
  // Idempotent scan.
  r = await w.call("tasks", "POST", "/api/manual-tasks/scan", {});
  assert.equal(r.data.created, 0);

  const tasks = (await w.call("tasks", "GET", "/api/manual-tasks")).data;
  assert.equal(tasks.length, 1);
  // Add a third email step; completion resumes into it.
  await w.deps.run(w.env, `INSERT INTO campaign_steps (id,org_id,campaign_id,step_order,subject,body,delay_days,created_at,updated_at)
    VALUES ('step3','org1','camp1',3,'After the call','Hi {{first_name}}',1,?,?)`, T, T);
  r = await w.call("tasks", "POST", "/api/manual-tasks/" + tasks[0].id + "/complete", { result: "done" });
  assert.equal(r.data.resumed.step_id, "step3");
  const resumedSend = await w.deps.one(w.env, `SELECT * FROM scheduled_sends WHERE id=?`, r.data.resumed.send_id);
  assert.equal(resumedSend.status, "queued");
  assert.equal(resumedSend.mailbox_id, "mb1");
  // Completing again is a conflict.
  r = await w.call("tasks", "POST", "/api/manual-tasks/" + tasks[0].id + "/complete", {});
  assert.equal(r.status, 409);
});

test("follow-up push is idempotent and keeps thread + sender", async () => {
  const w = makeWorld(); await seed(w);
  await w.deps.run(w.env, `INSERT INTO inbox_messages (id,org_id,mailbox_id,contact_id,campaign_id,from_email,subject,body,classification,direction,received_at,created_at,message_id)
    VALUES ('reply1','org1','mb1','c1','camp1','ada@northwind.com','Quick idea','Interested','interested','inbound',?,?, '<reply-1@northwind.com>')`, T, T);
  let r = await w.call("tasks", "POST", "/api/followup-campaigns/push",
    { reply_message_id: "reply1", campaign_id: "camp1" });
  assert.equal(r.status, 201);
  const sendId = r.data.push.scheduled_send_id;
  r = await w.call("tasks", "POST", "/api/followup-campaigns/push",
    { reply_message_id: "reply1", campaign_id: "camp1" });
  assert.equal(r.data.idempotent, true);
  assert.equal(r.data.push.scheduled_send_id, sendId);
  const send = await w.deps.one(w.env, `SELECT * FROM scheduled_sends WHERE id=?`, sendId);
  assert.equal(send.mailbox_id, "mb1");
  assert.equal(send.in_reply_to, "<reply-1@northwind.com>");
  assert.ok(send.subject.startsWith("Re:"));
});

test("auto follow-up: silent thread decision, weekend skip, stop on reply, evaluation", async () => {
  assert.equal(nextFollowupDue("2026-12-31T00:00:00Z", 2, true).slice(0, 10), "2027-01-04"); // Thu +2 = Sat -> Mon
  const rule = { wait_days: 3, skip_weekends: 1, stop_on_reply: 1, hold_during_subsequence: 1, enabled: 1 };
  assert.equal(shouldAutoFollowup({ rule, lastOutgoingAt: "2026-12-20T00:00:00Z",
    now: new Date("2026-12-31T00:00:00Z") }).follow_up, true);
  assert.equal(shouldAutoFollowup({ rule, lastOutgoingAt: "2026-12-20T00:00:00Z",
    lastReplyAt: "2026-12-21T00:00:00Z", now: new Date("2026-12-31T00:00:00Z") }).reason, "replied");
  assert.equal(shouldAutoFollowup({ rule, lastOutgoingAt: "2026-12-20T00:00:00Z",
    inSubsequence: true, now: new Date("2026-12-31T00:00:00Z") }).reason, "held_during_subsequence");
  assert.equal(shouldAutoFollowup({ rule, lastOutgoingAt: "2026-12-20T00:00:00Z",
    optedOut: true, now: new Date("2026-12-31T00:00:00Z") }).reason, "opted_out");

  const w = makeWorld(); await seed(w);
  let r = await w.call("tasks", "POST", "/api/auto-followup-rules",
    { name: "Silent threads", wait_days: 3, sequence: [{ subject: "Re: quick idea" }] });
  assert.equal(r.status, 201);
  const sentAt = new Date(Date.now() - 6 * 86400000).toISOString();
  await w.deps.run(w.env, `INSERT INTO inbox_messages (id,org_id,mailbox_id,contact_id,from_email,subject,body,classification,direction,received_at,created_at,message_id)
    VALUES ('out1','org1','mb1','c1','sam@acme.com','Quick idea','Hi Ada','unclassified','outbound',?,?, '<out-1@acme.com>')`, sentAt, sentAt);
  r = await w.call("tasks", "POST", "/api/auto-followup-rules/evaluate", {});
  assert.equal(r.data.scheduled, 1);
  // Second evaluation does not double-schedule for the same outgoing mail.
  r = await w.call("tasks", "POST", "/api/auto-followup-rules/evaluate", {});
  assert.equal(r.data.scheduled, 0);
  const sends = await w.deps.all(w.env, `SELECT * FROM scheduled_sends WHERE contact_id='c1' AND campaign_id IS NULL`);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].in_reply_to, "<out-1@acme.com>");
});

test("module contracts: openapi entries and UI sections present", () => {
  const w = makeWorld();
  for (const [name, m] of Object.entries(w.modules)) {
    assert.ok(Array.isArray(m.tables) && m.tables.length, name + " tables");
    assert.ok(m.columns && typeof m.columns === "object", name + " columns");
    assert.equal(typeof m.routes, "function", name + " routes");
    assert.ok(Array.isArray(m.openapi) && m.openapi.length >= 10, name + " openapi");
    for (const e of m.openapi) assert.ok(e.method && e.path && e.summary && e.tag, name + " openapi shape");
  }
  assert.ok(w.modules.copy.ui.includes("Campaign Tools"));
  assert.ok(w.modules.mailbox.ui.includes("Mailbox Fleet"));
  assert.ok(!/simulated|warmup mail/i.test(w.modules.copy.ui));
});

test("spintax: nested groups expand, variables preserved, invalid rejected", () => {
  const tpl = "{Hi|Hello|Hey} {{first_name}}, {quick|{brief|short}} idea for {{company}}";
  const seen = new Set();
  for (let i = 0; i < 80; i++) {
    const out = expandSpintax(tpl, "lead-" + i + "@x.com");
    assert.ok(!out.includes("{Hi") && !out.includes("|"), out);
    assert.ok(out.includes("{{first_name}}") && out.includes("{{company}}"), out);
    seen.add(out);
  }
  assert.ok(seen.size >= 4, "nested rotations vary: " + [...seen].join(" / "));
  assert.equal(expandSpintax(tpl, "ada@x.com"), expandSpintax(tpl, "ada@x.com"));
  const rendered = renderTemplate(tpl, { lead: { first_name: "Ada", company: "Acme", email: "ada@x.com" } });
  assert.ok(!rendered.includes("|") && rendered.includes("Ada") && rendered.includes("Acme"), rendered);
  assert.ok(validateSpintax("{Hi|Hello} {{first_name}}") === null);
  assert.ok(validateSpintax("{Hi|Hello") !== null);
  assert.ok(validateSpintax("{Hi|} there") !== null);
  assert.ok(validateSpintax("Hello } there") !== null);
});

test("subsequences: no step cap on create or edit, steps editable by id diff", async () => {
  const w = makeWorld(); await seed(w);
  const steps = Array.from({ length: 25 }, (_, i) => ({
    subject: "Step " + (i + 1), body: "Body " + (i + 1), delay_days: i === 0 ? 0 : 2 }));
  let r = await w.call("subsequences", "POST", "/api/campaigns/camp1/subsequences", {
    name: "Long subsequence", trigger_type: "any_reply", steps });
  assert.equal(r.status, 201);
  const subId = r.data.subsequence_campaign_id;
  r = await w.call("subsequences", "GET", "/api/campaigns/camp1/subsequences/" + subId);
  assert.equal(r.data.steps.length, 25);
  const edited = r.data.steps.map((s, i) => ({ id: s.id, subject: "Edited " + (i + 1),
    body: s.body, delay_days: s.delay_days }));
  edited.push({ subject: "Step 26", body: "One more", delay_days: 2 });
  r = await w.call("subsequences", "PATCH", "/api/campaigns/camp1/subsequences/" + subId, {
    trigger_type: "label", config: { label: "interested" }, steps: edited });
  assert.equal(r.data.trigger_type, "label");
  assert.equal(r.data.steps.length, 26);
  assert.equal(r.data.steps[0].subject, "Edited 1");
  assert.equal(r.data.steps[25].subject, "Step 26");
});
