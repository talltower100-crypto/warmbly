// P2 group 4 fixture tests (S36-S38, S40, S41): fake D1 (node:sqlite),
// injected DNS-over-HTTPS, no network, no real email, no charges.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createTemplates, SEQUENCE_TEMPLATES, PROMPT_TEMPLATES, spamCheck,
  buildSignature, checkDomainAuth } from "../src/p0/templates.js";
import { createScoring, scoreLead, bestSendWindow, DEFAULT_WEIGHTS } from "../src/p0/scoring.js";
import { createBenchmarks, aggregateBenchmark, commissionCents, K_ANONYMITY } from "../src/p0/benchmarks.js";
import { createPackaging, AGENCY_BUCKETS, computeOverage, softLimitCheck, bucketById } from "../src/p0/packaging.js";

const DKIM_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA" + "A".repeat(340);
const DNS = {
  "good.example.com|TXT": ['"v=spf1 include:_spf.google.com -all"'],
  "_dmarc.good.example.com|TXT": ['"v=DMARC1; p=reject; rua=mailto:dmarc@good.example.com"'],
  "google._domainkey.good.example.com|TXT": ['"v=DKIM1; k=rsa; p=' + DKIM_KEY + '"'],
  "good.example.com|MX": ["10 aspmx.l.google.com."],
  "bad.example.com|TXT": ['"v=spf1 +all"'],
  "_dmarc.bad.example.com|TXT": ['"v=DMARC1; p=none"'],
};
async function fixtureDns(url) {
  const u = new URL(url);
  const answers = DNS[u.searchParams.get("name") + "|" + u.searchParams.get("type")] || [];
  return { ok: true, status: 200, json: async () => ({
    Status: answers.length ? 0 : 3,
    Answer: answers.map((data) => ({ name: u.searchParams.get("name"), type: 0, TTL: 300, data })),
  }) };
}

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const prepare = (sql) => {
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
  };
  return { prepare, _db: db };
}

const CORE = [
  `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT, plan TEXT DEFAULT 'growth', plan_status TEXT DEFAULT 'active', created_at TEXT)`,
  `CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, name TEXT, role TEXT DEFAULT 'admin', created_at TEXT)`,
  `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT DEFAULT 'active', created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT, name TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT, name TEXT, status TEXT DEFAULT 'draft', list_id TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE campaign_steps (id TEXT PRIMARY KEY, org_id TEXT, campaign_id TEXT, step_order INTEGER DEFAULT 1, subject TEXT, body TEXT, delay_days INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE tracking_events (id TEXT PRIMARY KEY, org_id TEXT, send_id TEXT, contact_id TEXT, campaign_id TEXT, event_type TEXT, url TEXT, created_at TEXT)`,
  `CREATE TABLE inbox_messages (id TEXT PRIMARY KEY, org_id TEXT, contact_id TEXT, campaign_id TEXT, from_email TEXT, classification TEXT DEFAULT 'unclassified', direction TEXT DEFAULT 'inbound', received_at TEXT, created_at TEXT)`,
  `CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT, actor TEXT, action TEXT, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT)`,
];

async function harness() {
  const env = { DB: fakeD1() };
  for (const sql of CORE) env.DB._db.exec(sql);
  let n = 0;
  const all = async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).all()).results || [];
  const one = async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).first()) || null;
  const run = (e, sql, ...b) => e.DB.prepare(sql).bind(...b).run();
  const deps = {
    all, one, run,
    uid: () => "id-" + (++n),
    nowISO: () => "2026-12-31T12:00:00.000Z",
    today: () => "2026-12-31",
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }),
      { status, headers: { "content-type": "application/json" } }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    isEmail: (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(s || "")),
    domainOf: (email) => String(email || "").split("@")[1] || "",
    clampInt: (v, d, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || d)),
    esc: (s) => String(s ?? ""),
    dnsFetch: fixtureDns,
    v2: {
      instanceSettings: async () => ({}),
      orgSettings: async () => ({}),
      enforceLimit: async (e, orgId, resource) => ({ ok: true, limit: 100, resource, plan: "growth" }),
      isInstanceAdmin: async () => false,
      PLANS: {},
    },
  };
  const modules = {
    templates: createTemplates(deps), scoring: createScoring(deps),
    benchmarks: createBenchmarks(deps), packaging: createPackaging(deps),
  };
  for (const m of Object.values(modules)) {
    for (const sql of m.tables || []) await run(env, sql);
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const have = new Set((await all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
      for (const [col, type] of cols) {
        if (!have.has(col)) await run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
      }
    }
  }
  const auth = { org_id: "org1", user_id: "u1", role: "owner", email: "owner@example.com" };
  await run(env, `INSERT INTO organizations (id, name, created_at) VALUES ('org1','Org One','2026-01-01')`);
  await run(env, `INSERT INTO organizations (id, name, created_at) VALUES ('org2','Org Two','2026-01-01')`);
  const call = async (mod, method, path, body, who = auth) => {
    const url = new URL("https://x" + path);
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const req = new Request(url, { method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await modules[mod].routes(req, env, url, seg, who);
    assert.ok(res, mod + " " + method + " " + path + " returned null");
    return { status: res.status, body: await res.json() };
  };
  return { env, deps, modules, auth, call, run, one, all };
}

// ---------- S36 templates / checkers / signatures ----------
test("S36 seeded library, apply to campaign (replace + append), org scope", async () => {
  const h = await harness();
  assert.ok(SEQUENCE_TEMPLATES.length >= 6);
  assert.ok(new Set(SEQUENCE_TEMPLATES.map((t) => t.use_case)).size >= 6);
  assert.ok(PROMPT_TEMPLATES.length >= 5);
  await h.run(h.env, `INSERT INTO campaigns (id, org_id, name, created_at, updated_at) VALUES ('c1','org1','Camp','2026-01-01','2026-01-01')`);
  await h.run(h.env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, created_at, updated_at) VALUES ('old','org1','c1',1,'Old','Old body','2026-01-01','2026-01-01')`);
  const list = await h.call("templates", "GET", "/api/templates?use_case=saas");
  assert.equal(list.body.data.templates.length, 1);
  const applied = await h.call("templates", "POST", "/api/templates/seed%3Asaas-demo/apply",
    { campaign_id: "c1", mode: "replace" });
  assert.equal(applied.status, 201);
  assert.equal(applied.body.data.steps_created, 3);
  let steps = await h.all(h.env, `SELECT * FROM campaign_steps WHERE campaign_id='c1' ORDER BY step_order`);
  assert.equal(steps.length, 3);
  assert.match(steps[0].subject, /Quick idea/);
  const appended = await h.call("templates", "POST", "/api/templates/seed%3Abreakup/apply",
    { campaign_id: "c1", mode: "append" });
  assert.equal(appended.body.data.steps_created, 2);
  steps = await h.all(h.env, `SELECT * FROM campaign_steps WHERE campaign_id='c1' ORDER BY step_order`);
  assert.equal(steps.length, 5);
  assert.equal(steps[4].step_order, 5);
  // Another org cannot apply into org1's campaign.
  const cross = await h.call("templates", "POST", "/api/templates/seed%3Asaas-demo/apply",
    { campaign_id: "c1" }, { ...h.auth, org_id: "org2" });
  assert.equal(cross.status, 404);
  // Library templates are read-only; custom templates round-trip.
  const ro = await h.call("templates", "DELETE", "/api/templates/seed%3Asaas-demo");
  assert.equal(ro.status, 403);
  const custom = await h.call("templates", "POST", "/api/templates",
    { name: "Mine", use_case: "custom", steps: [{ subject: "Hi", body: "Hello {{first_name}}", delay_days: 0 }] });
  assert.equal(custom.status, 201);
  const prompt = await h.call("templates", "POST", "/api/templates/prompts/seed%3Aprompt-pain/render",
    { variables: { title: "VP Sales", company: "Acme" } });
  assert.match(prompt.body.data.prompt, /VP Sales/);
  assert.ok(prompt.body.data.missing.includes("pain"));
});

test("S36 checkers: DNS fixtures and spam fixtures", async () => {
  const dns = (name, type) => import("../src/p0/deliverability.js")
    .then((m) => m.dnsQuery(name, type, fixtureDns));
  const good = await checkDomainAuth("good.example.com", dns);
  assert.equal(good.score, 100);
  assert.ok(good.checks.every((c) => c.pass));
  assert.deepEqual(good.dkim_selectors_found, ["google"]);
  const bad = await checkDomainAuth("bad.example.com", dns);
  assert.ok(bad.score < 50);
  assert.equal(bad.checks.find((c) => c.name === "SPF").pass, false);
  assert.equal(bad.checks.find((c) => c.name === "DMARC").pass, false);
  assert.equal(bad.checks.find((c) => c.name === "DKIM").pass, false);

  const clean = spamCheck("Quick idea for Acme",
    "Hi Sam,\n\nNoticed Acme is hiring. Teams your size usually save a few hours a week here. Worth a short look?\n\nThanks, Jo");
  assert.equal(clean.grade, "clean");
  const spammy = spamCheck("Re: FREE MONEY!!! Act now",
    "CONGRATULATIONS dear friend, you have won a cash bonus! Click here http://a.example http://b.example http://c.example to claim your guaranteed risk free prize. Order now!!!");
  assert.ok(spammy.score >= 60, "spammy score " + spammy.score);
  assert.ok(spammy.findings.some((f) => f.rule === "spam_phrases"));
  assert.ok(spammy.findings.some((f) => f.rule === "fake_thread"));

  const h = await harness();
  const viaApi = await h.call("templates", "POST", "/api/templates/checkers/dns", { domain: "good.example.com" });
  assert.equal(viaApi.body.data.score, 100);
  const spamApi = await h.call("templates", "POST", "/api/templates/checkers/spam",
    { subject: "Act now", body: "Free money, click here!" });
  assert.ok(spamApi.body.data.score > 0);
});

test("S36 signature builder escapes and applies to a mailbox", async () => {
  const built = buildSignature({ name: "Jo <script>", title: "Founder", company: "Acme",
    email: "jo@acme.example", booking_url: "https://cal.example/jo" }, "branded");
  assert.ok(!built.html.includes("<script>"));
  assert.match(built.text, /Founder at Acme/);
  const h = await harness();
  await h.run(h.env, `INSERT INTO mailboxes (id, org_id, email, created_at, updated_at) VALUES ('m1','org1','jo@acme.example','2026-01-01','2026-01-01')`);
  const saved = await h.call("templates", "POST", "/api/templates/signatures",
    { name: "Jo", fields: { name: "Jo", title: "Founder", company: "Acme", email: "jo@acme.example" } });
  assert.equal(saved.status, 201);
  const applied = await h.call("templates", "POST",
    "/api/templates/signatures/" + saved.body.data.id + "/apply", { mailbox_id: "m1" });
  assert.equal(applied.body.data.applied, true);
  const mb = await h.one(h.env, `SELECT signature_text FROM mailboxes WHERE id='m1'`);
  assert.match(mb.signature_text, /Jo/);
});

// ---------- S37 scoring ----------
test("S37 scoring math is transparent and explained", () => {
  const hot = scoreLead({ opens: 3, clicks: 2, replies: 1, positive_replies: 1,
    last_engaged_at: "2026-12-30T10:00:00Z", now: "2026-12-31T12:00:00Z",
    title: "VP of Sales", company: "Acme" });
  // 10 base + 12 opens + 18 clicks + 18 reply + 15 positive + 10 recency + 6 senior + 3 company
  assert.equal(hot.score, 92);
  assert.equal(hot.band, "hot");
  const sum = hot.factors.reduce((a, f) => a + f.points, 0);
  assert.equal(sum, hot.score);
  assert.match(hot.explanation, /\+18 replies/);
  const capped = scoreLead({ opens: 100, clicks: 100, replies: 100 });
  assert.ok(capped.score <= 100);
  assert.equal(capped.factors.find((f) => f.key === "opens").points, DEFAULT_WEIGHTS.open_cap);
  const dead = scoreLead({ bounces: 1, unsubscribed: true, complaints: 1 });
  assert.equal(dead.score, 0);
  assert.equal(dead.band, "cold");
  const plain = scoreLead({});
  assert.equal(plain.score, DEFAULT_WEIGHTS.base);
});

test("S37 send-time window from engagement hours", () => {
  const win = bestSendWindow([{ hour: 14, weight: 5 }, { hour: 15, weight: 3 }, { hour: 9, weight: 1 }]);
  assert.equal(win.start_hour, 14);
  assert.equal(win.label, "14:00-16:00");
  assert.equal(win.basis, "engagement");
  const fallback = bestSendWindow([]);
  assert.equal(fallback.label, "09:00-11:00");
  assert.equal(fallback.confidence, "low");
});

test("S37 recompute writes score columns and ranks leads", async () => {
  const h = await harness();
  await h.run(h.env, `INSERT INTO contacts (id, org_id, email, first_name, company, title, created_at, updated_at)
    VALUES ('ct1','org1','a@acme.example','A','Acme','CEO','2026-01-01','2026-01-01')`);
  await h.run(h.env, `INSERT INTO contacts (id, org_id, email, created_at, updated_at)
    VALUES ('ct2','org1','b@acme.example','2026-01-01','2026-01-01')`);
  for (const [id, type, at] of [["e1", "open", "2026-12-30T14:00:00Z"],
      ["e2", "click", "2026-12-30T14:30:00Z"], ["e3", "reply", "2026-12-30T15:00:00Z"]]) {
    await h.run(h.env, `INSERT INTO tracking_events (id, org_id, contact_id, event_type, created_at)
      VALUES (?,'org1','ct1',?,?)`, id, type, at);
  }
  const out = await h.call("scoring", "POST", "/api/scoring/recompute", {});
  assert.equal(out.body.data.recomputed, 2);
  const leads = await h.call("scoring", "GET", "/api/scoring/leads");
  assert.equal(leads.body.data[0].id, "ct1");
  assert.ok(leads.body.data[0].lead_score > leads.body.data[1].lead_score);
  assert.equal(leads.body.data[0].best_send_window, "14:00-16:00");
  const detail = await h.call("scoring", "GET", "/api/scoring/leads/ct1");
  assert.ok(detail.body.data.factors.length >= 4);
  assert.match(detail.body.data.explanation, /points|\+/);
  await h.modules.scoring.cron(h.env); // cron path runs clean
});

// ---------- S40 benchmarks + referral ----------
test("S40 k-anonymity threshold hides small pools", () => {
  const row = (i) => ({ org_id: "org" + i, sends: 1000, open_rate: 40 + i,
    click_rate: 5, reply_rate: 3, bounce_rate: 1 });
  const small = aggregateBenchmark([row(1), row(2), row(3)], "org1");
  assert.equal(small.pool, null);
  assert.equal(small.contributors, 3);
  assert.equal(small.threshold, K_ANONYMITY);
  assert.equal(small.own.open_rate, 41); // own numbers always visible
  const rows = Array.from({ length: K_ANONYMITY }, (_, i) => row(i + 1));
  const big = aggregateBenchmark(rows, "org1");
  assert.ok(big.pool);
  assert.equal(big.pool.open_rate.median, 45.5);
  assert.equal(big.pool.open_rate.own_vs_median, -4.5);
  assert.ok(!JSON.stringify(big).includes("org2")); // nobody identifiable
  // Zero-send workspaces do not count toward the threshold.
  const padded = aggregateBenchmark([...rows.slice(0, K_ANONYMITY - 1),
    { org_id: "empty", sends: 0, open_rate: 99, click_rate: 0, reply_rate: 0, bounce_rate: 0 }], "org1");
  assert.equal(padded.pool, null);
});

test("S40 opt-in flow and referral attribution + payout ledger", async () => {
  const h = await harness();
  const before = await h.call("benchmarks", "GET", "/api/benchmarks");
  assert.equal(before.body.data.opted_in, false);
  assert.equal(before.body.data.pool, null);
  const opt = await h.call("benchmarks", "POST", "/api/benchmarks/opt-in",
    { opted_in: true, industry: "software", company_size: "11-50" });
  assert.equal(opt.body.data.opted_in, true);

  const code = await h.call("benchmarks", "POST", "/api/referrals/code", { code: "acme-partner" });
  assert.equal(code.status, 201);
  assert.equal(code.body.data.commission_pct, 20);
  // Self-referral refused; first touch wins.
  const self = await h.call("benchmarks", "POST", "/api/referrals/attribute", { code: "acme-partner" });
  assert.equal(self.status, 422);
  const attr = await h.call("benchmarks", "POST", "/api/referrals/attribute",
    { code: "acme-partner", referred_org_id: "org2" });
  assert.equal(attr.status, 201);
  const again = await h.call("benchmarks", "POST", "/api/referrals/attribute",
    { code: "acme-partner", referred_org_id: "org2" });
  assert.equal(again.body.data.attributed, false);
  assert.equal(commissionCents(10000, 20), 2000);
  const converted = await h.call("benchmarks", "POST", "/api/referrals/convert",
    { attribution_id: attr.body.data.attribution_id, revenue_cents: 10000 });
  assert.equal(converted.body.data.amount_cents, 2000);
  assert.equal(converted.body.data.status, "pending");
  const dup = await h.call("benchmarks", "POST", "/api/referrals/convert",
    { attribution_id: attr.body.data.attribution_id, revenue_cents: 10000 });
  assert.equal(dup.status, 409);
  const summary = await h.call("benchmarks", "GET", "/api/referrals");
  assert.equal(summary.body.data.payout_totals.pending_cents, 2000);
  // Public landing counts a click and redirects with the code.
  const url = new URL("https://x/r/acme-partner");
  const res = await h.modules.benchmarks.publicRoutes(
    new Request(url), h.env, url, ["r", "acme-partner"]);
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location"), /ref=acme-partner/);
});

// ---------- S41 packaging ----------
test("S41 bucket and overage math", () => {
  const bucket = bucketById("agency-100k");
  assert.ok(bucket);
  const under = computeOverage(80000, bucket);
  assert.equal(under.status, "warning"); // exactly 80%
  assert.equal(under.overage_cents, 0);
  assert.equal(under.remaining, 20000);
  const over = computeOverage(102500, bucket);
  assert.equal(over.overage_sends, 2500);
  assert.equal(over.overage_blocks, 3); // ceil to whole thousands
  assert.equal(over.overage_cents, 3 * bucket.overage_cents_per_1000);
  assert.equal(over.status, "over");
  assert.equal(computeOverage(0, null).status, "unmetered");
  // Bigger buckets are cheaper per send.
  const perSend = AGENCY_BUCKETS.map((b) => b.price_cents / b.sends_per_month);
  assert.ok(perSend[perSend.length - 1] < perSend[0]);
});

test("S41 soft limits never hard-block; raise flow works", async () => {
  const verdict = softLimitCheck("mailboxes", 5000);
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.needs_raise, true);
  assert.equal(softLimitCheck("seats", 10).status, "ok");
  assert.equal(softLimitCheck("workspaces", 99999).allowed, true);

  const h = await harness();
  const check = await h.call("packaging", "POST", "/api/packaging/check",
    { resource: "mailboxes", count: 1500 });
  assert.equal(check.body.data.allowed, true);
  assert.equal(check.body.data.needs_raise, true);
  assert.ok(check.body.data.plan_check); // cross-checked with plan limiter
  const raise = await h.call("packaging", "POST", "/api/packaging/raise-requests",
    { resource: "mailboxes", requested_limit: 2500, reason: "Client growth" });
  assert.equal(raise.status, 201);
  const decided = await h.call("packaging", "PATCH",
    "/api/packaging/raise-requests/" + raise.body.data.id, { status: "approved" });
  assert.equal(decided.body.data.status, "approved");
  const after = await h.call("packaging", "POST", "/api/packaging/check",
    { resource: "mailboxes", count: 1500 });
  assert.equal(after.body.data.limit, 2500);
  assert.equal(after.body.data.needs_raise, false);
});

test("S41 selection is gated on Stripe config; metering records overage", async () => {
  const h = await harness();
  const info = await h.call("packaging", "GET", "/api/packaging");
  assert.equal(info.body.data.stripe.configured, false);
  assert.ok(info.body.data.unlimited.includes("seats"));
  const selected = await h.call("packaging", "POST", "/api/packaging/select",
    { bucket_id: "agency-100k" });
  assert.equal(selected.status, 202); // pending billing, nothing charged
  assert.equal(selected.body.data.status, "pending_billing");
  assert.match(selected.body.data.instructions, /Stripe/);
  // Meter a period with sends past the bucket via direct events.
  for (let i = 0; i < 5; i++) {
    await h.run(h.env, `INSERT INTO tracking_events (id, org_id, event_type, created_at)
      VALUES (?,'org1','sent','2026-12-15T10:00:00Z')`, "send-" + i);
  }
  const metered = await h.call("packaging", "POST", "/api/packaging/meter", { period: "2026-12" });
  assert.equal(metered.body.data.metering.sends, 5);
  assert.equal(metered.body.data.metering.included, 100000);
  const usage = await h.call("packaging", "GET", "/api/packaging/usage");
  assert.equal(usage.body.data.history.length, 1);
  await h.modules.packaging.cron(h.env);
});

// ---------- S38 extension ----------
test("S38 extension manifest is valid MV3 and files exist", () => {
  const dir = new URL("../extension/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", dir), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.name && manifest.version && manifest.description);
  assert.equal(manifest.action.default_popup, "popup.html");
  assert.ok(manifest.permissions.includes("activeTab"));
  assert.ok(manifest.permissions.includes("storage"));
  assert.ok(!manifest.permissions.includes("tabs")); // no broad tab access
  const scripts = manifest.content_scripts.flatMap((c) => c.js);
  assert.ok(scripts.includes("content.js"));
  for (const file of ["popup.html", "popup.js", "content.js", "README.md"]) {
    assert.ok(existsSync(new URL(file, dir)), file + " exists");
  }
  const popup = readFileSync(new URL("popup.js", dir), "utf8");
  assert.match(popup, /\/api\/contacts\/import/);
  assert.match(popup, /x-api-key/);
  const content = readFileSync(new URL("content.js", dir), "utf8");
  assert.match(content, /warmbly:extract/);
  assert.ok(!/setInterval|MutationObserver/.test(content)); // no background scraping
});

// ---------- contract ----------
test("modules expose the P0 contract, UI sections and openapi", async () => {
  const h = await harness();
  for (const [name, m] of Object.entries(h.modules)) {
    assert.ok(Array.isArray(m.tables), name + " tables");
    assert.equal(typeof m.routes, "function", name + " routes");
    assert.ok(Array.isArray(m.openapi) && m.openapi.length >= 5, name + " openapi");
    for (const entry of m.openapi) {
      assert.ok(entry.method && entry.path.startsWith("/api/") && entry.summary, name + " openapi entry");
    }
    if (m.ui) {
      assert.ok(m.ui.trim().startsWith("<script>"), name + " ui script open");
      assert.ok(m.ui.trim().endsWith("</script>"), name + " ui script close");
      assert.ok(!/position:\s*(fixed|absolute)/.test(m.ui), name + " ui no floating buttons");
    }
  }
  assert.match(h.modules.templates.ui, /registerSection\("templates", "Templates"/);
  assert.match(h.modules.benchmarks.ui, /registerSection\("benchmarks", "Benchmarks"/);
  // Unknown paths fall through to the coordinator.
  const url = new URL("https://x/api/unknown");
  assert.equal(await h.modules.templates.routes(
    new Request(url), h.env, url, ["api", "unknown"], h.auth), null);
});
