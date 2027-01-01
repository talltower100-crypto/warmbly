// node --test test/playbooks.test.mjs   (from cloudflare/)
// Auto-Sales Playbooks and Smart Campaigns. Real SQLite stands in for D1;
// Workers AI is stubbed through env.AI. Nothing is ever sent or launched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Script } from "node:vm";

import { createPlaybooks, PLAYBOOK_LIBRARY, buildDeterministicPlan,
  normalizeGenerateInput, suggestMailboxes } from "../src/p0/playbooks.js";
import { validateSpintax, expandSpintax } from "../src/p0/copy.js";
import { TRIGGER_TYPES } from "../src/p0/subsequences.js";

const CORE_TABLES = [
  `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, provider TEXT NOT NULL DEFAULT 'smtp', status TEXT NOT NULL DEFAULT 'connected', daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, warmup_enabled INTEGER NOT NULL DEFAULT 1, health_score INTEGER NOT NULL DEFAULT 90, bounces INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, track_opens INTEGER NOT NULL DEFAULT 1, track_clicks INTEGER NOT NULL DEFAULT 1, launched_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, send_window_start TEXT, send_window_end TEXT, timezone TEXT)`,
  `CREATE TABLE campaign_steps (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_order INTEGER NOT NULL DEFAULT 1, subject TEXT NOT NULL, body TEXT, delay_days INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE campaign_mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(campaign_id, mailbox_id))`,
  `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, status TEXT NOT NULL DEFAULT 'queued', scheduled_at TEXT NOT NULL, created_at TEXT NOT NULL)`,
];
const AUTH = { org_id: "org1", user_id: "u1", role: "owner" };
const OTHER = { org_id: "org2", user_id: "u2", role: "owner" };
const T = "2027-01-01T00:00:00.000Z";

function makeWorld(env = {}) {
  const db = new DatabaseSync(":memory:");
  for (const sql of CORE_TABLES) db.exec(sql);
  let n = 0;
  const activity = [];
  const deps = {
    all: async (e, sql, ...binds) => db.prepare(sql).all(...binds.map((b) => b ?? null)),
    one: async (e, sql, ...binds) => db.prepare(sql).get(...binds.map((b) => b ?? null)) || null,
    run: async (e, sql, ...binds) => {
      const r = db.prepare(sql).run(...binds.map((b) => b ?? null));
      return { meta: { changes: Number(r.changes) } };
    },
    uid: () => "id-" + (++n),
    nowISO: () => T,
    today: () => "2027-01-01",
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async (e, orgId, action) => { activity.push(action); },
  };
  const mod = createPlaybooks(deps);
  return { db, deps, mod, env, activity,
    async migrate() {
      for (const sql of mod.tables) await deps.run(env, sql);
      for (const [table, cols] of Object.entries(mod.columns)) {
        const have = new Set((await deps.all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
        for (const [col, type] of cols) {
          if (!have.has(col)) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
        }
      }
    },
    async call(method, path, body, auth = AUTH) {
      const url = new URL("https://example.com" + path);
      const seg = url.pathname.split("/").filter(Boolean)
        .map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
      const req = new Request(url, { method, headers: { "content-type": "application/json" },
        body: body == null || method === "GET" ? undefined : JSON.stringify(body) });
      const res = await mod.routes(req, env, url, seg, auth);
      if (!res) return { status: 0, body: null, data: null };
      const parsed = await res.json().catch(() => null);
      return { status: res.status, body: parsed, data: parsed && parsed.data };
    },
    count(table, where = "", ...binds) {
      return db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get(...binds).n;
    },
  };
}

async function seed(w) {
  await w.migrate();
  const run = (sql, ...b) => w.deps.run(w.env, sql, ...b);
  await run(`INSERT INTO mailboxes (id, org_id, email, status, daily_cap, health_score, bounces, created_at, updated_at)
    VALUES ('mb-good','org1','alex@acme.example','connected',50,95,0,?,?)`, T, T);
  await run(`INSERT INTO mailboxes (id, org_id, email, status, daily_cap, health_score, bounces, created_at, updated_at)
    VALUES ('mb-ok','org1','sam@acme.example','connected',40,80,2,?,?)`, T, T);
  await run(`INSERT INTO mailboxes (id, org_id, email, status, daily_cap, health_score, bounces, created_at, updated_at)
    VALUES ('mb-bad','org1','bad@acme.example','quarantined',100,99,0,?,?)`, T, T);
  await run(`INSERT INTO mailboxes (id, org_id, email, status, daily_cap, health_score, bounces, created_at, updated_at)
    VALUES ('mb-other','org2','other@else.example','connected',100,99,0,?,?)`, T, T);
  await run(`INSERT INTO lists (id, org_id, name, created_at, updated_at) VALUES ('list1','org1','Q1 targets',?,?)`, T, T);
}

test("library seeds the required playbooks and custom CRUD is org scoped", async () => {
  const w = makeWorld();
  await seed(w);
  const categories = PLAYBOOK_LIBRARY.map((p) => p.category);
  for (const c of ["new_market", "re_engagement", "event_follow_up",
    "competitor_displacement", "expansion", "webinar"]) {
    assert.ok(categories.includes(c), "missing seeded category " + c);
  }
  const list = await w.call("GET", "/api/playbooks");
  assert.equal(list.status, 200);
  assert.ok(list.data.playbooks.length >= 6);
  assert.ok(list.data.playbooks.every((p) => p.source === "library"));

  const created = await w.call("POST", "/api/playbooks", {
    name: "Q1 partner push", category: "partnerships", goal: "Agree a first joint step",
    audience: "partnership leads", offer: "a one page joint outline", tone: "consultative",
    step_count: 6, daily_cap: 30, send_window_start: "08:30", send_window_end: "16:30",
    timezone: "Europe/London", angles: ["Overlap", "First step"],
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.source, "workspace");
  assert.deepEqual(created.data.angles, ["Overlap", "First step"]);
  const id = created.data.id;

  const otherList = await w.call("GET", "/api/playbooks", null, OTHER);
  assert.ok(!otherList.data.playbooks.some((p) => p.id === id));
  assert.equal((await w.call("GET", "/api/playbooks/" + id, null, OTHER)).status, 404);
  assert.equal((await w.call("PATCH", "/api/playbooks/" + id, { name: "Hijack" }, OTHER)).status, 404);
  assert.equal((await w.call("DELETE", "/api/playbooks/" + id, null, OTHER)).status, 404);

  const patched = await w.call("PATCH", "/api/playbooks/" + id, { name: "Q1 partner push v2", step_count: 8 });
  assert.equal(patched.data.name, "Q1 partner push v2");
  assert.equal(patched.data.step_count, 8);
  assert.equal(patched.data.timezone, "Europe/London");

  const seedEdit = await w.call("PATCH", "/api/playbooks/seed:webinar-invite", { name: "Nope" });
  assert.equal(seedEdit.status, 403);
  const copy = await w.call("POST", "/api/playbooks/seed:webinar-invite/duplicate", {});
  assert.equal(copy.status, 201);
  assert.equal(copy.data.source, "workspace");
  assert.match(copy.data.name, /copy/);

  assert.equal((await w.call("DELETE", "/api/playbooks/" + id)).status, 200);
  assert.equal((await w.call("GET", "/api/playbooks/" + id)).status, 404);
  const readOnly = { ...AUTH, access_level: "read" };
  assert.equal((await w.call("POST", "/api/playbooks", { name: "No" }, readOnly)).status, 403);
});

test("deterministic generation fallback: unlimited steps, valid spintax, variants, mailbox pick", async () => {
  const w = makeWorld(); // no env.AI binding
  await seed(w);
  const res = await w.call("POST", "/api/playbooks/generate", {
    playbook_id: "seed:new-market-outreach",
    goal: "Book first meetings in healthcare",
    audience: "clinic operations leaders",
    offer: "a short teardown of patient follow-up",
    tone: "direct", step_count: 12,
    send_window_start: "09:00", send_window_end: "17:00",
    timezone: "America/Chicago", daily_cap: 80, spacing_minutes: 12, list_id: "list1",
  });
  assert.equal(res.status, 200);
  const plan = res.data.plan;
  assert.equal(plan.source, "builtin");
  assert.equal(plan.steps.length, 12);
  assert.equal(plan.status, "draft");
  assert.equal(plan.timezone, "America/Chicago");
  assert.equal(plan.daily_cap, 80);
  assert.equal(plan.steps[0].delay_days, 0);
  for (const step of plan.steps) {
    assert.equal(validateSpintax(step.subject), null, step.subject);
    assert.equal(validateSpintax(step.body), null, step.body);
    assert.match(step.body, /\{\{first_name\}\}/);
    assert.match(step.body, /\{\{company\}\}/);
    assert.equal(step.variants.length, 2);
    assert.equal(step.variants[0].is_main, 1);
    assert.equal(step.variants[0].traffic_split + step.variants[1].traffic_split, 100);
    assert.equal(validateSpintax(step.variants[1].body), null);
    const expanded = expandSpintax(step.body, "lead@example.com");
    assert.ok(!/\{[^{}]*\|[^{}]*\}/.test(expanded), "spintax expands: " + expanded);
    assert.ok(!step.body.includes("\u2014") && !step.subject.includes("\u2014"));
  }
  assert.ok(plan.subsequence_suggestions.length >= 3);
  for (const s of plan.subsequence_suggestions) {
    assert.ok(TRIGGER_TYPES.includes(s.trigger_type), s.trigger_type);
    assert.ok(s.steps.length >= 1);
  }
  // Healthiest connected mailboxes first, quarantined and other-org excluded,
  // enough picked to cover the 80 per day cap (50 + 40).
  assert.deepEqual(plan.mailbox_suggestion.mailbox_ids, ["mb-good", "mb-ok"]);
  assert.ok(plan.mailbox_suggestion.mailboxes[0].reason.includes("Health 95"));
  assert.equal(w.count("campaigns"), 0, "preview creates no campaign");
  assert.equal(w.count("playbook_generations"), 1);
  const gen = await w.call("GET", "/api/playbooks/generations/" + res.data.generation_id);
  assert.equal(gen.data.status, "preview");
  assert.equal(gen.data.plan.steps.length, 12);
});

test("pure helpers: plan shape and mailbox suggestion edges", () => {
  const input = normalizeGenerateInput({ goal: "Meetings", step_count: 1 }, null);
  const plan = buildDeterministicPlan(input, null);
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].delay_days, 0);
  const none = suggestMailboxes([], 50);
  assert.deepEqual(none.mailbox_ids, []);
  assert.ok(none.warnings[0].includes("No mailboxes"));
  const low = suggestMailboxes(
    [{ id: "a", email: "a@x.example", status: "connected", health_score: 90, daily_cap: 10 }], 50);
  assert.deepEqual(low.mailbox_ids, ["a"]);
  assert.ok(low.warnings.some((x) => x.includes("below the campaign cap")));
});

test("Workers AI generation is used when bound, invalid AI falls back", async () => {
  const aiSteps = [1, 2, 3].map((i) => ({
    subject: "AI subject " + i + " for {{company}}",
    body: "{Hi|Hello} {{first_name}}, AI step " + i + " for {{company}}. {Worth a look|Open to it}?",
    delay_days: i === 1 ? 0 : 3,
    variant_subject: "AI variant " + i,
    variant_body: "Hi {{first_name}}, variant " + i + " for {{company}}.",
  }));
  const w = makeWorld({ AI: { run: async () => ({ response: JSON.stringify(
    { name: "AI named campaign", steps: aiSteps }) }) } });
  await seed(w);
  const res = await w.call("POST", "/api/playbooks/seed:re-engagement/generate", {
    goal: "Restart quiet conversations", audience: "past leads",
    offer: "a fresh look", step_count: 3,
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.plan.source, "workers_ai");
  assert.equal(res.data.plan.name, "AI named campaign");
  assert.match(res.data.plan.steps[0].subject, /AI subject 1/);
  assert.match(res.data.plan.steps[0].variants[1].subject, /AI variant 1/);

  const broken = makeWorld({ AI: { run: async () => ({ response: "not json at all" }) } });
  await seed(broken);
  const fallback = await broken.call("POST", "/api/playbooks/generate", {
    goal: "Meetings", audience: "operators", offer: "a teardown", step_count: 2,
  });
  assert.equal(fallback.data.plan.source, "builtin");
  assert.equal(fallback.data.plan.steps.length, 2);
});

test("explicit save creates a real draft campaign with steps, variants, mailboxes and inactive subsequences", async () => {
  const w = makeWorld();
  await seed(w);
  const gen = await w.call("POST", "/api/playbooks/generate", {
    playbook_id: "seed:event-follow-up", goal: "Book follow-up calls",
    audience: "event attendees", offer: "the slides and one tailored idea",
    step_count: 5, daily_cap: 60, timezone: "Europe/London",
    send_window_start: "08:00", send_window_end: "16:00", list_id: "list1",
  });
  const plan = gen.data.plan;
  plan.steps[0].subject = "Edited subject for {{company}}";
  plan.steps[0].variants[0].subject = plan.steps[0].subject;
  plan.subsequence_suggestions[2].include = false; // drop clicked path
  const saved = await w.call("POST", "/api/playbooks/save-draft", {
    plan, generation_id: gen.data.generation_id, mailbox_ids: plan.mailbox_ids,
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const r = saved.data;
  assert.equal(r.status, "draft");
  assert.equal(r.steps_created, 5);
  assert.equal(r.variants_created, 10);
  assert.deepEqual(r.mailbox_ids, ["mb-good", "mb-ok"]);
  assert.equal(r.subsequences_created.length, 3);

  const campaign = w.db.prepare(`SELECT * FROM campaigns WHERE id=?`).get(r.campaign_id);
  assert.equal(campaign.status, "draft");
  assert.equal(campaign.launched_at, null);
  assert.equal(campaign.list_id, "list1");
  assert.equal(campaign.daily_cap, 60);
  assert.equal(campaign.send_window_start, "08:00");
  assert.equal(campaign.timezone, "Europe/London");
  assert.equal(campaign.playbook_id, "seed:event-follow-up");
  const storedPlan = JSON.parse(campaign.playbook_plan);
  assert.equal(storedPlan.saved_as, "draft");
  assert.equal(storedPlan.subsequence_suggestions.length, 3);

  const steps = w.db.prepare(
    `SELECT * FROM campaign_steps WHERE campaign_id=? ORDER BY step_order`).all(r.campaign_id);
  assert.equal(steps.length, 5);
  assert.equal(steps[0].subject, "Edited subject for {{company}}");
  assert.equal(steps[0].delay_days, 0);
  const variants = w.db.prepare(
    `SELECT * FROM step_variants WHERE campaign_id=?`).all(r.campaign_id);
  assert.equal(variants.length, 10);
  assert.equal(variants.filter((v) => v.is_main).length, 5);
  assert.equal(w.count("campaign_mailboxes", "WHERE campaign_id=?", r.campaign_id), 2);

  const rules = w.db.prepare(
    `SELECT * FROM subsequence_rules WHERE parent_campaign_id=?`).all(r.campaign_id);
  assert.equal(rules.length, 3);
  for (const rule of rules) {
    assert.equal(rule.is_active, 0, "subsequence rule stays inactive until reviewed");
    assert.equal(rule.activated_at, null);
    const child = w.db.prepare(`SELECT * FROM campaigns WHERE id=?`).get(rule.subsequence_campaign_id);
    assert.equal(child.status, "draft");
    assert.equal(child.kind, "subsequence");
    assert.equal(child.parent_id, r.campaign_id);
    assert.ok(w.count("campaign_steps", "WHERE campaign_id=?", child.id) >= 1);
    assert.equal(w.count("campaign_mailboxes", "WHERE campaign_id=?", child.id), 2);
  }
  assert.equal(w.count("scheduled_sends"), 0, "saving never schedules sends");
  assert.equal(w.count("subsequence_enrollments"), 0);
  const generation = w.db.prepare(`SELECT * FROM playbook_generations WHERE id=?`)
    .get(gen.data.generation_id);
  assert.equal(generation.status, "saved");
  assert.equal(generation.campaign_id, r.campaign_id);
  assert.ok(w.activity.includes("playbook_draft_created"));

  // Saving another org mailbox is refused and creates nothing.
  const before = w.count("campaigns");
  const bad = await w.call("POST", "/api/playbooks/save-draft",
    { plan, mailbox_ids: ["mb-other"] });
  assert.equal(bad.status, 404);
  assert.equal(w.count("campaigns"), before);
});

test("validation: bad schedule, bad spintax and read-only writes are refused cleanly", async () => {
  const w = makeWorld();
  await seed(w);
  const badTz = await w.call("POST", "/api/playbooks/generate",
    { goal: "Meetings", timezone: "Not/AZone" });
  assert.equal(badTz.status, 400);
  assert.match(badTz.body.error, /timezone/i);
  const badWindow = await w.call("POST", "/api/playbooks/generate",
    { goal: "Meetings", send_window_start: "9am" });
  assert.equal(badWindow.status, 400);
  const empty = await w.call("POST", "/api/playbooks/generate", {});
  assert.equal(empty.status, 400);

  const plan = buildDeterministicPlan(
    normalizeGenerateInput({ goal: "Meetings", audience: "operators", offer: "a teardown", step_count: 2 }, null), null);
  plan.steps[1].body = "Hi {{first_name}}, {broken|spintax";
  const badSave = await w.call("POST", "/api/playbooks/save-draft", { plan, mailbox_ids: [] });
  assert.equal(badSave.status, 400);
  assert.match(badSave.body.error, /Step 2/);
  assert.equal(w.count("campaigns"), 0);

  const readOnly = { ...AUTH, access_level: "read" };
  assert.equal((await w.call("POST", "/api/playbooks/generate", { goal: "x" }, readOnly)).status, 403);
  assert.equal((await w.call("POST", "/api/playbooks/save-draft", { plan }, readOnly)).status, 403);
  assert.equal((await w.call("GET", "/api/playbooks", null, readOnly)).status, 200);
});

test("ui registers the Playbooks section with generator, preview and draft save", () => {
  const w = makeWorld();
  const ui = w.mod.ui;
  assert.ok(ui.includes('registerSection("playbooks", "Playbooks", viewPlaybooks)'));
  assert.ok(ui.includes("Smart campaign generator"));
  assert.ok(ui.includes("Generate preview"));
  assert.ok(ui.includes("Save as draft campaign"));
  assert.ok(ui.includes("/api/playbooks/generate"));
  assert.ok(ui.includes("/api/playbooks/save-draft"));
  assert.ok(!ui.includes("\u2014"), "no em dashes in UI");
  // The embedded dashboard script must parse as plain browser JavaScript.
  new Script(ui.replace(/^<script>/, "").replace(/<\/script>$/, ""));
  const paths = w.mod.openapi.map((e) => e.method + " " + e.path);
  assert.ok(paths.includes("POST /api/playbooks/generate"));
  assert.ok(paths.includes("POST /api/playbooks/save-draft"));
  assert.ok(w.mod.openapi.every((e) => e.tag === "Playbooks"));
});
