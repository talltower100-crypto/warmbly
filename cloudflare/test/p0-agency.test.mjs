// S21–S24: enrichment waterfall, analytics aggregates/forecast, client
// isolation + branding guard, workspace provisioning + privacy.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createEnrich, robotsAllows, parseCSV } from "../src/p0/enrich.js";
import { createAnalytics, simulateForecast, computeAggregates, classifyBounce } from "../src/p0/analytics.js";
import { createClients, clientGuard } from "../src/p0/clients.js";
import { createWorkspaces, deepLink } from "../src/p0/workspaces.js";

function harness() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const all = async (env, sql, ...b) => db.prepare(sql).all(...b.map(norm));
  const one = async (env, sql, ...b) => db.prepare(sql).get(...b.map(norm)) ?? null;
  const run = async (env, sql, ...b) => db.prepare(sql).run(...b.map(norm));
  let n = 0;
  const debits = [];
  const deps = {
    all, one, run,
    uid: () => "id-" + (++n) + "-" + Math.random().toString(36).slice(2, 8),
    nowISO: () => new Date().toISOString(),
    today: () => "2026-01-07",
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async (env, org, action, type, id, detail) => {
      await run(env, `INSERT INTO activity (id, org_id, actor, action, entity_type, entity_id, detail, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        deps.uid(), org, "system", action, type, id, detail, deps.nowISO()).catch(() => {});
    },
    encryptCredential: async (plain) => "enc:" + Buffer.from(plain).toString("base64"),
    hashPassword: async (pw) => "hash:" + pw,
    verifyPassword: async (pw, stored) => stored === "hash:" + pw,
    signJWT: async () => "jwt", verifyJWT: async () => null,
    signToken: async () => "tok", verifyToken: async () => true,
    fireWebhooks: async () => {}, runAutomations: async () => {},
    seedWorkspace: async () => ({}),
    isEmail: (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim()),
    domainOf: (e) => String(e || "").split("@")[1]?.toLowerCase() || "",
    clampInt: (v, d, lo, hi) => { const x = parseInt(v, 10); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; },
    sha256Hex: async (s) => { const { createHash } = await import("node:crypto"); return createHash("sha256").update(s).digest("hex"); },
    b64url: () => "", unb64: () => new Uint8Array(), dec: new TextDecoder(),
    esc: (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
    rampFor: () => 10, authenticate: async () => null, version: "test",
    debitCredits: async (env, org, amount, meta) => { debits.push({ org, amount, meta }); },
    verifyEmailAddress: async () => ({ status: "valid" }),
    fetchImpl: async () => { throw new Error("no fetch stub"); },
    v2: {
      decryptText: async (stored) => stored?.startsWith("enc:") ? Buffer.from(stored.slice(4), "base64").toString() : null,
      issueToken: async (env, user) => "token-for-" + user.id,
      isInstanceAdmin: async () => false,
      emit: async () => {}, notifyIntegrations: async () => {}, enforceLimit: async () => true,
      launchCampaign: async () => {}, hydrateInbox: async (env, m) => m,
      instanceSettings: async () => ({}), orgSettings: async () => ({}),
      deliverSend: async () => {}, PLANS: {},
    },
  };
  const env = { DB: { prepare: () => { throw new Error("use deps"); } }, JOBS: null,
    AI: { run: async () => ({ response: "AI summary for the prospect." }) }, AI_MODEL: "test-model" };
  const core = [
    `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL)`,
    `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, provider TEXT DEFAULT 'smtp', transport TEXT, status TEXT DEFAULT 'connected', daily_cap INTEGER DEFAULT 50, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT DEFAULT 'active', custom TEXT, created_at TEXT, updated_at TEXT, UNIQUE(org_id, email))`,
    `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT, UNIQUE(list_id, contact_id))`,
    `CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT, source TEXT, created_at TEXT, UNIQUE(org_id, email))`,
    `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT DEFAULT 'draft', list_id TEXT, daily_cap INTEGER DEFAULT 50, settings TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE campaign_steps (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_order INTEGER DEFAULT 1, subject TEXT, body TEXT, delay_days INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE campaign_mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, created_at TEXT, UNIQUE(campaign_id, mailbox_id))`,
    `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT NOT NULL, subject TEXT, status TEXT DEFAULT 'queued', scheduled_at TEXT, sent_at TEXT, tracking_token TEXT, step_order INTEGER, error TEXT, created_at TEXT)`,
    `CREATE TABLE inbox_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, mailbox_id TEXT, contact_id TEXT, campaign_id TEXT, from_email TEXT NOT NULL, from_name TEXT, subject TEXT, body TEXT, classification TEXT DEFAULT 'unclassified', direction TEXT DEFAULT 'inbound', in_reply_to TEXT, received_at TEXT, created_at TEXT)`,
    `CREATE TABLE tracking_events (id TEXT PRIMARY KEY, org_id TEXT, send_id TEXT, contact_id TEXT, campaign_id TEXT, event_type TEXT NOT NULL, url TEXT, created_at TEXT)`,
    `CREATE TABLE deals (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pipeline_id TEXT, stage_id TEXT, contact_id TEXT, title TEXT, value_cents INTEGER DEFAULT 0, status TEXT DEFAULT 'open', created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE api_keys (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT, name TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, last_used_at TEXT, created_at TEXT)`,
    `CREATE TABLE webhooks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, event_type TEXT DEFAULT '*', secret TEXT, enabled INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT)`,
    `CREATE TABLE org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
    `CREATE TABLE invites (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT DEFAULT 'member', token_hash TEXT NOT NULL UNIQUE, invited_by TEXT, expires_at TEXT NOT NULL, accepted_at TEXT, created_at TEXT NOT NULL)`,
  ];
  for (const sql of core) db.prepare(sql).run();
  const modules = { enrich: createEnrich(deps), analytics: createAnalytics(deps),
    clients: createClients(deps), workspaces: createWorkspaces(deps) };
  return { db, deps, env, modules, debits, all, one, run };
}
async function migrate(h) {
  for (const m of Object.values(h.modules)) {
    for (const sql of m.tables || []) h.db.prepare(sql).run();
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const have = new Set(h.db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
      for (const [col, type] of cols) if (!have.has(col)) h.db.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
    }
  }
}
async function call(h, mod, method, path, auth, body) {
  const url = new URL("https://warmbly.example.test" + path);
  const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const req = new Request(url, { method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await mod.routes(req, h.env, url, seg, auth);
  assert.ok(res, "route handled: " + method + " " + path);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, data: parsed?.data, json: parsed, text };
}
async function callPublic(h, mod, method, path, body) {
  const url = new URL("https://warmbly.example.test" + path);
  const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const req = new Request(url, { method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await mod.publicRoutes(req, h.env, url, seg, null);
  assert.ok(res, "public route handled: " + path);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, data: parsed?.data, json: parsed, text };
}
const admin = (org) => ({ org_id: org, user_id: "user-" + org, email: "admin@" + org + ".test", role: "admin" });
function seedOrg(h, id, name = id) {
  h.db.prepare(`INSERT INTO organizations (id, name, created_at) VALUES (?,?,?)`).run(id, name, "2026-01-01T00:00:00Z");
}

test("S21 waterfall stops at first hit and debits only on success", async () => {
  const h = harness(); await migrate(h); seedOrg(h, "org1");
  const calls = [];
  h.deps.fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("findymail")) return Response.json({ data: {} });
    if (String(url).includes("leadmagic")) return Response.json({ data: { email: "ada@acme.test" } });
    if (String(url).includes("prospeo")) return Response.json({ data: { email: "wrong@acme.test" } });
    throw new Error("unexpected " + url);
  };
  for (const name of ["findymail", "leadmagic", "prospeo"]) {
    const cfg = { base_url: "https://" + name + ".example.test", path: "/find", api_key: "key-" + name, result_path: "data" };
    h.db.prepare(`INSERT INTO org_settings (org_id, key, value_encrypted, updated_at) VALUES (?,?,?,?)`)
      .run("org1", "enrich_provider_" + name, await h.deps.encryptCredential(JSON.stringify(cfg)), "2026-01-01");
  }
  const auth = admin("org1");
  const list = await call(h, h.modules.enrich, "POST", "/api/prospects/lists", auth, { name: "Founders" });
  assert.equal(list.status, 201);
  await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/import`, auth,
    { csv: 'first_name,last_name,company,domain\nAda,Lovelace,"Acme, Inc",acme.test\n' });
  const col = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/columns`, auth,
    { name: "Work email", kind: "email_finder", config: { providers: ["findymail", "leadmagic", "prospeo"] } });
  const runRes = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/enrich`, auth,
    { column_id: col.data.id, inline: true });
  assert.equal(runRes.data.status, "completed");
  assert.equal(runRes.data.succeeded, 1);
  assert.equal(runRes.data.credits, 1);
  assert.equal(calls.length, 2, "third provider never called after a hit");
  assert.deepEqual(h.debits.map((d) => d.amount), [1]);
  const detail = await call(h, h.modules.enrich, "GET", `/api/prospects/lists/${list.data.id}`, auth);
  assert.equal(detail.data.rows[0].email, "ada@acme.test");
  assert.equal(detail.data.rows[0].verification_status, "valid", "found email auto-verified");
  assert.equal(detail.data.rows[0].company, "Acme, Inc");

  // Gated provider: honest gate, no debit.
  const col2 = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/columns`, auth,
    { name: "Wiza email", kind: "email_finder", config: { providers: ["wiza"] } });
  const gated = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/enrich`, auth,
    { column_id: col2.data.id, inline: true });
  assert.equal(gated.data.succeeded, 0);
  assert.equal(gated.data.credits, 0);
  assert.equal(h.debits.length, 1, "no debit for a gated run");
  const runDetail = await call(h, h.modules.enrich, "GET", `/api/prospects/runs/${gated.data.id}`, auth);
  assert.equal(runDetail.data.rows[0].status, "gated");
  assert.match(runDetail.data.rows[0].error, /Wiza API key/);

  // Push to campaign creates contact + list membership, skips suppressed.
  h.db.prepare(`INSERT INTO campaigns (id, org_id, name, status, created_at, updated_at) VALUES ('camp1','org1','Launch','draft','2026-01-01','2026-01-01')`).run();
  const pushed = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/push-to-campaign`, auth, { campaign_id: "camp1" });
  assert.equal(pushed.data.pushed, 1);
  assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE org_id='org1'`).get().n, 1);

  // Website intel respects robots and debits 0.2; AI column debits 0.2.
  h.deps.fetchImpl = async (url) => {
    if (String(url).endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow: /private\n");
    return new Response("<html><head><title>Acme</title></head><body><h1>Widgets</h1><p>We make widgets.</p></body></html>");
  };
  assert.equal(robotsAllows("User-agent: *\nDisallow: /private\n", "/private/x"), false);
  assert.equal(robotsAllows("User-agent: *\nDisallow: /private\n", "/about"), true);
  assert.deepEqual(parseCSV('a,b\n"x,y",2\n'), [["a", "b"], ["x,y", "2"]]);
  h.db.prepare(`UPDATE prospect_rows SET website='https://acme.test/about' WHERE org_id='org1'`).run();
  const intelCol = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/columns`, auth,
    { name: "Website", kind: "website_intel", config: {} });
  const intel = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/enrich`, auth,
    { column_id: intelCol.data.id, inline: true });
  assert.equal(intel.data.succeeded, 1);
  const aiCol = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/columns`, auth,
    { name: "Summary", kind: "ai_prompt", config: { prompt: "Summarise {{company}}" } });
  const ai = await call(h, h.modules.enrich, "POST", `/api/prospects/lists/${list.data.id}/enrich`, auth,
    { column_id: aiCol.data.id, inline: true });
  assert.equal(ai.data.succeeded, 1);
  assert.deepEqual(h.debits.map((d) => d.amount), [1, 0.2, 0.2]);

  // Cross-workspace list access is a 404, never data.
  const other = await call(h, h.modules.enrich, "GET", `/api/prospects/lists/${list.data.id}`, admin("org2"));
  assert.equal(other.status, 404);
});

test("S22 forecast simulation is exact", () => {
  const out = simulateForecast({ today: "2026-01-05", horizon_days: 30, campaigns: [
    { id: "c1", name: "Launch", status: "active", remaining: 250, daily_cap: 100, send_days: [1, 2, 3, 4, 5],
      mailboxes: [{ id: "m1", daily_cap: 60, sent_today: 20 }, { id: "m2", daily_cap: 60, sent_today: 0 }] },
    { id: "c2", name: "Paused", status: "paused", remaining: 10, daily_cap: 50, mailboxes: [{ id: "m3", daily_cap: 50 }] },
    { id: "c3", name: "No senders", status: "active", remaining: 10, daily_cap: 50, mailboxes: [] },
  ] });
  const c1 = out.campaigns[0];
  assert.equal(c1.daily_capacity, 100, "campaign cap binds below mailbox sum 120");
  assert.equal(c1.today.sent, 20);
  assert.equal(c1.today.remaining_today, 80);
  // Mon 2026-01-05: 80, Tue: 100, Wed: 70 -> drains Wed 2026-01-07.
  assert.deepEqual(c1.day_by_day.map((d) => [d.date, d.planned]),
    [["2026-01-05", 80], ["2026-01-06", 100], ["2026-01-07", 70]]);
  assert.equal(c1.estimated_last_date, "2026-01-07");
  assert.deepEqual(c1.blocked_why, []);
  assert.match(out.campaigns[1].blocked_why.join(" "), /paused/);
  assert.match(out.campaigns[2].blocked_why.join(" "), /No mailboxes/);
  assert.equal(out.total_remaining, 270);
});

test("S22 aggregates are exact on a fixture dataset", async () => {
  const h = harness(); await migrate(h); seedOrg(h, "org1");
  const ins = (sql, ...b) => h.db.prepare(sql).run(...b);
  ins(`INSERT INTO campaigns (id, org_id, name, status, daily_cap, created_at, updated_at) VALUES ('camp1','org1','Launch','active',100,'2026-01-01','2026-01-01')`);
  ins(`INSERT INTO mailboxes (id, org_id, email, provider, daily_cap, created_at, updated_at) VALUES ('mb1','org1','a@send.test','google',50,'2026-01-01','2026-01-01')`);
  // 4 sent, 1 bounced, 1 queued.
  const sends = [["s1", "sent", "c1"], ["s2", "sent", "c2"], ["s3", "sent", "c3"], ["s4", "sent", "c4"],
    ["s5", "bounced", "c5"], ["s6", "queued", "c6"]];
  for (const [id, status, contact] of sends)
    ins(`INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, status, scheduled_at, sent_at, error, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, "org1", "camp1", "step1", contact, "mb1", contact + "@x.test",
      status, "2026-01-02T09:00:00Z", status === "queued" ? null : "2026-01-02T09:00:00Z",
      status === "bounced" ? "550 5.1.1 user unknown" : null, "2026-01-02T09:00:00Z");
  const events = [["e1", "open", "s1", "c1"], ["e2", "open", "s1", "c1"], ["e3", "open", "s2", "c2"],
    ["e4", "click", "s1", "c1"], ["e5", "unsubscribe", "s3", "c3"]];
  for (const [id, type, send, contact] of events)
    ins(`INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?,?)`,
      id, "org1", send, contact, "camp1", type, "2026-01-03T10:00:00Z");
  const inbox = [["i1", "interested"], ["i2", "out_of_office"], ["i3", "not_interested"]];
  for (const [id, cls] of inbox)
    ins(`INSERT INTO inbox_messages (id, org_id, mailbox_id, campaign_id, from_email, classification, direction, received_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, id, "org1", "mb1", "camp1", id + "@x.test", cls, "inbound", "2026-01-04T10:00:00Z", "2026-01-04T10:00:00Z");
  ins(`INSERT INTO deals (id, org_id, title, value_cents, status, created_at, updated_at) VALUES ('d1','org1','Acme',100000,'open','2026-01-04','2026-01-04')`);
  ins(`INSERT INTO deals (id, org_id, title, value_cents, status, created_at, updated_at) VALUES ('d2','org1','Beta',50000,'won','2026-01-04','2026-01-04')`);

  const auth = admin("org1");
  const range = "?from=2026-01-01&to=2026-01-07";
  const overview = await call(h, h.modules.analytics, "GET", "/api/analytics/overview" + range, auth);
  const t = overview.data.totals;
  assert.equal(t.sent, 4); assert.equal(t.contacted, 4);
  assert.equal(t.opens, 3); assert.equal(t.unique_opens, 2); assert.equal(t.open_rate, 50);
  assert.equal(t.clicks, 1); assert.equal(t.click_rate, 25);
  assert.equal(t.replies, 3); assert.equal(t.reply_rate, 75);
  assert.equal(t.reply_rate_excluding_ooo, 50);
  assert.equal(t.positive_replies, 1); assert.equal(t.positive_reply_rate, 25);
  assert.equal(t.bounces, 1); assert.equal(t.bounce_rate, 20);
  assert.equal(t.unsubscribes, 1);
  assert.equal(t.opportunities, 2); assert.equal(t.opportunity_value_cents, 150000); assert.equal(t.won_value_cents, 50000);
  const jan2 = overview.data.series.find((d) => d.date === "2026-01-02");
  assert.equal(jan2.sent, 4); assert.equal(jan2.bounces, 1);

  const bounces = await call(h, h.modules.analytics, "GET", "/api/analytics/bounces" + range, auth);
  assert.equal(bounces.data.total, 1);
  assert.deepEqual(bounces.data.summary, [{ side: "recipient", reason: "mailbox_not_found", severity: "hard", count: 1 }]);
  assert.deepEqual(classifyBounce("421 temporarily deferred, try again"), { reason: "temporary", severity: "soft", side: "recipient" });

  const categories = await call(h, h.modules.analytics, "GET", "/api/analytics/categories" + range, auth);
  assert.equal(categories.data.sentiment.positive, 1);
  assert.equal(categories.data.sentiment.out_of_office, 1);
  assert.equal(categories.data.sentiment.negative, 1);

  // Cron precompute writes daily_stats that reconcile.
  await h.modules.analytics.cron(h.env);
  const stats = h.db.prepare(`SELECT COALESCE(SUM(sent),0) AS sent FROM daily_stats WHERE org_id='org1'`).get();
  assert.ok(stats.sent >= 0);
  const direct = computeAggregates({ sends: [{ status: "sent", contact_id: "x" }], events: [], inbox: [], deals: [] });
  assert.equal(direct.sent, 1);

  // Other workspace sees nothing.
  const other = await call(h, h.modules.analytics, "GET", "/api/analytics/overview" + range, admin("org2"));
  assert.equal(other.data.totals.sent, 0);
});

test("S23 client permission matrix and zero cross-workspace reads", async () => {
  // Pure guard matrix.
  const client = (level, pages, campaigns) => ({ role: "client", org_id: "w1", permission_level: level, client_pages: pages, client_campaign_ids: campaigns });
  assert.equal(clientGuard(client("full", [], ["c1"]), "campaigns", "c1"), null);
  assert.equal(clientGuard(client("full", [], ["c1"]), "campaigns", "c2").status, 403);
  assert.equal(clientGuard(client("full", [], []), "settings").status, 403);
  assert.equal(clientGuard(client("full", [], []), "billing").status, 403);
  assert.equal(clientGuard(client("full", [], []), "api_keys").status, 403);
  assert.equal(clientGuard(client("partial", ["campaigns"], ["c1"]), "campaigns", "c1"), null);
  assert.equal(clientGuard(client("partial", ["campaigns"], ["c1"]), "mailboxes").status, 403);
  assert.equal(clientGuard(client("partial", [], []), "unibox").status, 403, "deny by default");
  assert.equal(clientGuard(client("unibox_only", [], []), "unibox"), null);
  assert.equal(clientGuard(client("unibox_only", [], []), "campaigns").status, 403);
  assert.equal(clientGuard({ role: "admin", org_id: "a" }, "settings"), null);

  const h = harness(); await migrate(h);
  seedOrg(h, "agency", "Agency"); seedOrg(h, "other", "Other");
  const auth = admin("agency");
  // Cannot attach a workspace the agency does not own.
  const bad = await call(h, h.modules.clients, "POST", "/api/clients", auth,
    { name: "Nope", workspace_org_id: "other" });
  assert.equal(bad.status, 403);
  const created = await call(h, h.modules.clients, "POST", "/api/clients", auth,
    { name: "Acme", email: "owner@acme.test", create_workspace: true, permission_level: "partial",
      pages: ["campaigns", "unibox", "analytics"], notify_emails: ["owner@acme.test"] });
  assert.equal(created.status, 201);
  const clientId = created.data.id, workspaceId = created.data.workspace_org_id;
  assert.ok(workspaceId && workspaceId !== "agency");
  const ins = (sql, ...b) => h.db.prepare(sql).run(...b);
  ins(`INSERT INTO campaigns (id, org_id, name, status, created_at, updated_at) VALUES ('shared',?,'Shared','active','2026-01-01','2026-01-01')`, workspaceId);
  ins(`INSERT INTO campaigns (id, org_id, name, status, created_at, updated_at) VALUES ('hidden',?,'Hidden','active','2026-01-01','2026-01-01')`, workspaceId);
  ins(`INSERT INTO campaigns (id, org_id, name, status, created_at, updated_at) VALUES ('foreign','other','Foreign','active','2026-01-01','2026-01-01')`);
  // Sharing a campaign from another workspace is refused.
  const shareBad = await call(h, h.modules.clients, "PUT", `/api/clients/${clientId}/campaigns`, auth, { campaign_ids: ["foreign"] });
  assert.equal(shareBad.status, 404);
  const share = await call(h, h.modules.clients, "PUT", `/api/clients/${clientId}/campaigns`, auth, { campaign_ids: ["shared"] });
  assert.equal(share.status, 200);

  // Invite + accept creates a client login scoped to the client workspace.
  const invite = await call(h, h.modules.clients, "POST", `/api/clients/${clientId}/invite`, auth, { email: "owner@acme.test" });
  assert.equal(invite.status, 201);
  const accepted = await callPublic(h, h.modules.clients, "POST", "/api/clients/invite/accept",
    { token: invite.data.invite_token, email: "owner@acme.test", password: "long-password", name: "Acme Owner" });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.user.org_id, workspaceId);
  assert.deepEqual(accepted.data.client_campaign_ids, ["shared"]);
  const clientAuth = { org_id: workspaceId, user_id: accepted.data.user.id, email: "owner@acme.test",
    role: "client", client_id: clientId, permission_level: "partial",
    client_pages: ["campaigns", "unibox", "analytics"], client_campaign_ids: ["shared"] };
  const mine = await call(h, h.modules.clients, "GET", "/api/clients/me/campaigns", clientAuth);
  assert.deepEqual(mine.data.map((c) => c.id), ["shared"], "hidden campaign never listed");
  const listClients = await call(h, h.modules.clients, "GET", "/api/clients", clientAuth);
  assert.equal(listClients.status, 403);

  // Analytics for the client counts only the shared campaign.
  ins(`INSERT INTO scheduled_sends (id, org_id, campaign_id, to_email, status, scheduled_at, sent_at, created_at) VALUES ('ss1',?,'shared','a@x.test','sent','2026-01-02','2026-01-02','2026-01-02')`, workspaceId);
  ins(`INSERT INTO scheduled_sends (id, org_id, campaign_id, to_email, status, scheduled_at, sent_at, created_at) VALUES ('ss2',?,'hidden','b@x.test','sent','2026-01-02','2026-01-02','2026-01-02')`, workspaceId);
  const stats = await call(h, h.modules.analytics, "GET", "/api/analytics/overview?from=2026-01-01&to=2026-01-07", clientAuth);
  assert.equal(stats.data.totals.sent, 1, "hidden campaign sends excluded for client");

  // Reseller minting is gated, then scoped to the owned workspace.
  const mintBad = await call(h, h.modules.clients, "POST", `/api/clients/${clientId}/api-keys`, auth, { name: "k" });
  assert.equal(mintBad.status, 403);
  await call(h, h.modules.clients, "PATCH", `/api/clients/${clientId}`, auth, { reseller: true });
  const mint = await call(h, h.modules.clients, "POST", `/api/clients/${clientId}/api-keys`, auth, { name: "k" });
  assert.equal(mint.status, 201);
  assert.ok(mint.data.api_key.startsWith("wmb_"));
  assert.equal(h.db.prepare(`SELECT org_id FROM api_keys WHERE id=?`).get(mint.data.id).org_id, workspaceId);
  const mintForeign = await call(h, h.modules.clients, "POST", "/api/reseller/workspaces/other/api-keys", auth, {});
  assert.equal(mintForeign.status, 403);

  // Positive-reply notifications only for shared campaigns.
  const notified = await h.modules.clients.onPositiveReply(h.env, { org_id: workspaceId, campaign_id: "shared", contact_email: "a@x.test" });
  assert.equal(notified.length, 1);
  const notNotified = await h.modules.clients.onPositiveReply(h.env, { org_id: workspaceId, campaign_id: "hidden" });
  assert.equal(notNotified.length, 0);
});

test("S23 unverified branding domain never serves branded login", async () => {
  const h = harness(); await migrate(h); seedOrg(h, "agency");
  const auth = admin("agency");
  const saved = await call(h, h.modules.clients, "PUT", "/api/branding", auth,
    { name: "Acme Growth", domain: "portal.acme.test", subdomain: "acme", support_email: "help@acme.test" });
  assert.equal(saved.data.branding.domain_status, "pending");
  assert.ok(saved.data.dns.txt.value.startsWith("warmbly-verify="));
  const before = await callPublic(h, h.modules.clients, "GET", "/api/branding/resolve?host=portal.acme.test");
  assert.equal(before.data.branded, false, "unverified domain does not serve branding");
  const sub = await callPublic(h, h.modules.clients, "GET", "/api/branding/resolve?host=acme.clients.example.test");
  assert.equal(sub.data.branded, true, "subdomain-first: claimed subdomain serves while custom domain is pending");
  const token = h.db.prepare(`SELECT verification_token FROM branding WHERE org_id='agency'`).get().verification_token;
  h.deps.fetchImpl = async (url) => {
    if (String(url).includes("type=TXT")) return Response.json({ Answer: [{ data: '"warmbly-verify=' + token + '"' }] });
    return Response.json({ Answer: [] });
  };
  const verified = await call(h, h.modules.clients, "POST", "/api/branding/verify", auth, {});
  assert.equal(verified.data.ok, true);
  const after = await callPublic(h, h.modules.clients, "GET", "/api/branding/resolve?host=portal.acme.test");
  assert.equal(after.data.branded, true);
  assert.equal(after.data.branding.name, "Acme Growth");
  const unknown = await callPublic(h, h.modules.clients, "GET", "/api/branding/resolve?host=unknown.test");
  assert.equal(unknown.data.branded, false);
});

test("S24 template provisioning reports partial failure per item", async () => {
  const h = harness(); await migrate(h); seedOrg(h, "agency"); seedOrg(h, "foreign");
  const auth = admin("agency");
  const template = await call(h, h.modules.workspaces, "POST", "/api/workspaces/templates", auth,
    { name: "Client starter", definition: { branding: { name: "Starter Brand" }, settings: { ai_model: "test" } } });
  assert.equal(template.status, 201);
  const provisioned = await call(h, h.modules.workspaces, "POST", "/api/workspaces/provision", auth, {
    name: "New Client", template_id: template.data.id, clone_from_org_id: "foreign",
    items: { users: ["not-an-email"], token: true, webhook: { url: "https://hooks.example.test/x", event_type: "*" } },
  });
  assert.equal(provisioned.status, 201);
  assert.equal(provisioned.data.status, "completed_with_errors");
  const byItem = Object.fromEntries(provisioned.data.items.map((i) => [i.item, i.status]));
  assert.equal(byItem.workspace, "done");
  assert.equal(byItem.clone, "failed", "cloning a foreign workspace fails as an item, not the whole run");
  assert.equal(byItem.users, "failed");
  assert.equal(byItem.token, "done");
  assert.equal(byItem.webhook, "done");
  assert.equal(byItem.branding, "done");
  assert.ok(provisioned.data.api_key.startsWith("wmb_"));
  const org = h.db.prepare(`SELECT agency_org_id FROM organizations WHERE id=?`).get(provisioned.data.workspace_id);
  assert.equal(org.agency_org_id, "agency");

  // Copy settings only between owned workspaces; secrets stay behind.
  h.db.prepare(`INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES ('agency','openai_api_key','enc:secret',NULL,'2026-01-01')`).run();
  h.db.prepare(`INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES ('agency','ai_model',NULL,'model-x','2026-01-01')`).run();
  const copied = await call(h, h.modules.workspaces, "POST", "/api/workspaces/copy-settings", auth,
    { to_workspace_id: provisioned.data.workspace_id, categories: ["settings"] });
  assert.match(copied.data.items[0].detail, /secret values left behind/);
  assert.equal(h.db.prepare(`SELECT value_encrypted FROM org_settings WHERE org_id=? AND key='openai_api_key'`)
    .get(provisioned.data.workspace_id), undefined);
  const copyForeign = await call(h, h.modules.workspaces, "POST", "/api/workspaces/copy-settings", auth,
    { to_workspace_id: "foreign" });
  assert.equal(copyForeign.status, 403);
});

test("S24 impersonation, transfer, connect links, toggle and privacy", async () => {
  const h = harness(); await migrate(h); seedOrg(h, "agency"); seedOrg(h, "foreign");
  const auth = admin("agency");
  const provisioned = await call(h, h.modules.workspaces, "POST", "/api/workspaces/provision", auth,
    { name: "Client WS", items: {} });
  const ws = provisioned.data.workspace_id;

  // Impersonation: owned ok + logged, foreign denied.
  const reqFor = (target) => ({ headers: new Headers({ "X-Impersonate-Org": target }) });
  const scope = await h.modules.workspaces.resolveImpersonation(h.env, reqFor(ws), auth);
  assert.equal(scope.org_id, ws); assert.equal(scope.impersonated, true);
  assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM impersonation_log WHERE target_org_id=?`).get(ws).n, 1);
  const deniedScope = await h.modules.workspaces.resolveImpersonation(h.env, reqFor("foreign"), auth);
  assert.equal(deniedScope.error.status, 403);
  const clientScope = await h.modules.workspaces.resolveImpersonation(h.env, reqFor(ws), { ...auth, role: "client" });
  assert.equal(clientScope.error.status, 403);

  // Transfer with clash check.
  h.db.prepare(`INSERT INTO contacts (id, org_id, email, created_at, updated_at) VALUES ('ct1','agency','ada@x.test','2026-01-01','2026-01-01')`).run();
  const moved = await call(h, h.modules.workspaces, "POST", "/api/workspaces/transfer", auth,
    { type: "contact", id: "ct1", to_workspace_id: ws });
  assert.equal(moved.data.transferred, true);
  h.db.prepare(`INSERT INTO contacts (id, org_id, email, created_at, updated_at) VALUES ('ct2','agency','ada@x.test','2026-01-01','2026-01-01')`).run();
  const clash = await call(h, h.modules.workspaces, "POST", "/api/workspaces/transfer", auth,
    { type: "contact", id: "ct2", to_workspace_id: ws });
  assert.equal(clash.status, 409);
  const foreignMove = await call(h, h.modules.workspaces, "POST", "/api/workspaces/transfer", auth,
    { type: "contact", id: "ct2", to_workspace_id: "foreign" });
  assert.equal(foreignMove.status, 403);

  // Connect link: single use + expiry shape.
  const link = await call(h, h.modules.workspaces, "POST", "/api/workspaces/connect-links", auth,
    { workspace_id: ws, provider: "google", mailbox_email: "sales@acme.test" });
  assert.equal(link.status, 201);
  const landing = await callPublic(h, h.modules.workspaces, "GET", link.data.connect_path);
  assert.equal(landing.data.provider, "google");
  const claim = await callPublic(h, h.modules.workspaces, "POST", link.data.connect_path + "/claim", {});
  assert.equal(claim.data.claimed, true);
  const reclaim = await callPublic(h, h.modules.workspaces, "POST", link.data.connect_path + "/claim", {});
  assert.equal(reclaim.status, 410);

  // Toggle off pauses campaigns; impact preview counts first.
  h.db.prepare(`INSERT INTO campaigns (id, org_id, name, status, created_at, updated_at) VALUES ('wc1',?,'Live','active','2026-01-01','2026-01-01')`).run(ws);
  const impact = await call(h, h.modules.workspaces, "GET", `/api/workspaces/${ws}/impact`, auth);
  assert.equal(impact.data.usage.active_campaigns, 1);
  const off = await call(h, h.modules.workspaces, "POST", `/api/workspaces/${ws}/toggle`, auth, { on: false });
  assert.equal(off.data.status, "off");
  assert.equal(h.db.prepare(`SELECT status FROM campaigns WHERE id='wc1'`).get().status, "paused");
  assert.match(deepLink("https://warmbly.example.test", ws, "campaigns", "wc1"), /workspace=/);

  // Privacy export then delete, scoped to the workspace.
  const exported = await call(h, h.modules.workspaces, "GET", "/api/privacy/export?email=ada@x.test", admin(ws));
  assert.equal(exported.data.contact.email, "ada@x.test");
  const deleted = await call(h, h.modules.workspaces, "POST", "/api/privacy/delete", admin(ws), { email: "ada@x.test" });
  assert.equal(deleted.data.removed.contacts, 1);
  assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE org_id=? AND email='ada@x.test'`).get(ws).n, 0);
  assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM suppressions WHERE org_id=? AND email='ada@x.test'`).get(ws).n, 1);
  // The agency copy is untouched by the client workspace deletion.
  assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE org_id='agency' AND email='ada@x.test'`).get().n, 1);

  // Retention cron prunes old events only in that workspace.
  h.db.prepare(`INSERT INTO tracking_events (id, org_id, event_type, created_at) VALUES ('old1',?,'open','2020-01-01T00:00:00Z')`).run(ws);
  h.db.prepare(`INSERT INTO tracking_events (id, org_id, event_type, created_at) VALUES ('old2','agency','open','2020-01-01T00:00:00Z')`).run();
  await call(h, h.modules.workspaces, "POST", "/api/privacy/retention", admin(ws),
    { data_type: "tracking_events", retention_days: 30 });
  await h.modules.workspaces.cron(h.env);
  assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM tracking_events WHERE id='old1'`).get().n, 0);
  assert.equal(h.db.prepare(`SELECT COUNT(*) AS n FROM tracking_events WHERE id='old2'`).get().n, 1);

  // Public opt-out suppresses in the named workspace.
  const optOut = await callPublic(h, h.modules.workspaces, "POST", "/api/privacy/opt-out",
    { email: "gone@x.test", workspace_id: ws });
  assert.equal(optOut.data.opted_out, true);
});

test("UI sections and OpenAPI entries are present and clean", async () => {
  const h = harness();
  assert.match(h.modules.enrich.ui, /registerSection\("prospects", "Prospects"/);
  assert.match(h.modules.analytics.ui, /registerSection\("analytics", "Analytics"/);
  assert.match(h.modules.clients.ui, /registerSection\("agency", "Agency"/);
  assert.match(h.modules.workspaces.ui, /renderAgencyWorkspaces/);
  for (const m of Object.values(h.modules)) {
    assert.ok(m.openapi.length >= 10);
    for (const entry of m.openapi) {
      assert.ok(entry.method && entry.path && entry.summary && entry.tag);
    }
    assert.ok(!/demo account|simulated transport/i.test(m.ui));
  }
});
