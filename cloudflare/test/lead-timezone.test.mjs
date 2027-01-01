// Lead timezone detection tests: pure detection fixtures, DST-correct
// local-time scheduling, and route tests against an in-memory SQLite
// D1 stand-in. No network, no real sends.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createLeadTimezone, detectTimezone, normalizeTimezone,
  isValidTimezone, timezoneFromPhone, mapTimezoneColumns,
  detectForImportRows, nextLeadSendTime, nextStepAtForLead,
  resolveSendTimezone,
} from "../src/p0/lead-timezone.js";

// ---------- Pure detection ----------

test("explicit IANA timezone wins and is validated via Intl", () => {
  const hit = detectTimezone({ timezone: "America/Chicago",
    city: "London", country: "GB" });
  assert.equal(hit.timezone, "America/Chicago");
  assert.equal(hit.source, "explicit");
  assert.equal(hit.confidence, "high");
  assert.ok(hit.reasons.length >= 1);
  assert.equal(isValidTimezone("Europe/London"), true);
  assert.equal(isValidTimezone("Mars/Olympus"), false);
});

test("abbreviations map to DST-aware zones, not fixed offsets", () => {
  assert.equal(normalizeTimezone("EST"), "America/New_York");
  assert.equal(normalizeTimezone("Pacific Time"), "America/Los_Angeles");
  assert.equal(normalizeTimezone("utc+2"), "Etc/GMT-2");
  assert.equal(normalizeTimezone("Not/AZone"), null);
  const hit = detectTimezone({ timezone: "PST" });
  assert.equal(hit.timezone, "America/Los_Angeles");
});

test("invalid explicit timezone falls through to location signals", () => {
  const hit = detectTimezone({ timezone: "Mars/Olympus",
    city: "Austin", state: "TX" });
  assert.equal(hit.timezone, "America/Chicago");
  assert.equal(hit.source, "location");
  assert.match(hit.reasons[0], /not a valid IANA zone/);
});

test("city and state detection, including split-state cities", () => {
  assert.equal(detectTimezone({ city: "Seattle", state: "WA" }).timezone,
    "America/Los_Angeles");
  assert.equal(detectTimezone({ city: "El Paso", state: "TX" }).timezone,
    "America/Denver");
  assert.equal(detectTimezone({ location: "Portland, ME" }).timezone,
    "America/New_York");
  assert.equal(detectTimezone({ location: "Portland, OR" }).timezone,
    "America/Los_Angeles");
  const stateOnly = detectTimezone({ state: "California" });
  assert.equal(stateOnly.timezone, "America/Los_Angeles");
  assert.equal(stateOnly.confidence, "medium");
  const split = detectTimezone({ state: "Texas" });
  assert.equal(split.timezone, "America/Chicago");
  assert.ok(split.confidence_score < stateOnly.confidence_score);
});

test("country detection only for single-zone countries", () => {
  assert.equal(detectTimezone({ country: "United Kingdom" }).timezone,
    "Europe/London");
  assert.equal(detectTimezone({ country: "IN" }).timezone, "Asia/Kolkata");
  const us = detectTimezone({ country: "United States" });
  assert.equal(us.timezone, null);
  assert.equal(us.detected, false);
});

test("company location is used after lead location, capped confidence", () => {
  const hit = detectTimezone({ company_location: "London, United Kingdom" });
  assert.equal(hit.timezone, "Europe/London");
  assert.equal(hit.source, "company_location");
  assert.equal(hit.confidence, "medium");
  const ownWins = detectTimezone({ city: "Denver", state: "CO",
    company_city: "London", company_country: "GB" });
  assert.equal(ownWins.timezone, "America/Denver");
  assert.equal(ownWins.source, "location");
});

test("phone area code detection with state fallback", () => {
  assert.equal(detectTimezone({ phone: "+1 (212) 555-0100" }).timezone,
    "America/New_York");
  assert.equal(detectTimezone({ phone: "4155550100" }).timezone,
    "America/Los_Angeles");
  assert.equal(detectTimezone({ phone: "+44 20 7946 0958" }).timezone,
    "Europe/London");
  const fallback = timezoneFromPhone("(999) 555-0100", "WA");
  assert.equal(fallback.timezone, "America/Los_Angeles");
  assert.equal(fallback.source, "phone_state_fallback");
  assert.equal(timezoneFromPhone("(999) 555-0100"), null);
});

test("enrichment data in custom JSON is the last signal", () => {
  const hit = detectTimezone({
    custom: { enrichment: { timezone: "Asia/Tokyo" } } });
  assert.equal(hit.timezone, "Asia/Tokyo");
  assert.equal(hit.source, "enrichment");
  const nested = detectTimezone({
    enrichment: JSON.stringify({ city: "Berlin", country: "DE" }) });
  assert.equal(nested.timezone, "Europe/Berlin");
  const phoneWins = detectTimezone({ phone: "2125550100",
    enrichment: { timezone: "Asia/Tokyo" } });
  assert.equal(phoneWins.timezone, "America/New_York");
});

test("unknown stays null with an explanation", () => {
  const hit = detectTimezone({});
  assert.equal(hit.timezone, null);
  assert.equal(hit.source, null);
  assert.equal(hit.confidence, null);
  assert.match(hit.reasons.join(" "), /stays unknown/);
});

// ---------- Import mapping ----------

test("import columns map by alias and override, rows annotate", () => {
  const headers = ["Email Address", "Town", "Region", "Mobile",
    "Time Zone", "Company HQ City"];
  const mapping = mapTimezoneColumns(headers);
  assert.equal(mapping.email, 0);
  assert.equal(mapping.city, 1);
  assert.equal(mapping.state, 2);
  assert.equal(mapping.phone, 3);
  assert.equal(mapping.timezone, 4);
  assert.equal(mapping.company_city, 5);
  const overridden = mapTimezoneColumns(headers, { city: "Region" });
  assert.equal(overridden.city, 2);

  const out = detectForImportRows(
    ["email", "city", "state", "phone"],
    [["a@example.com", "Austin", "TX", ""],
     ["b@example.com", "", "", "2125550100"],
     ["c@example.com", "", "", ""]]);
  assert.deepEqual(out.counts, {
    total: 3, detected: 2, unknown: 1,
    by_source: { location: 1, phone_area_code: 1 },
    by_confidence: { high: 1, medium: 1 },
  });
  assert.equal(out.rows[2].timezone, null);
});

// ---------- Local-time scheduling ----------

const CAMPAIGN = { send_window_start: "09:00", send_window_end: "17:00",
  timezone: "UTC", send_in_lead_local_time: 1 };

test("leads in different zones get different UTC send times", () => {
  const at = "2026-01-15T04:00:00.000Z";
  const ny = nextLeadSendTime({ at, campaign: CAMPAIGN,
    lead: { timezone: "America/New_York" } });
  const chi = nextLeadSendTime({ at, campaign: CAMPAIGN,
    lead: { timezone: "America/Chicago" } });
  const la = nextLeadSendTime({ at, campaign: CAMPAIGN,
    lead: { timezone: "America/Los_Angeles" } });
  const lon = nextLeadSendTime({ at, campaign: CAMPAIGN,
    lead: { timezone: "Europe/London" } });
  assert.equal(ny.scheduled_at, "2026-01-15T14:00:00.000Z");
  assert.equal(chi.scheduled_at, "2026-01-15T15:00:00.000Z");
  assert.equal(la.scheduled_at, "2026-01-15T17:00:00.000Z");
  assert.equal(lon.scheduled_at, "2026-01-15T09:00:00.000Z");
  assert.equal(new Set([ny, chi, la, lon]
    .map((r) => r.scheduled_at)).size, 4);
  for (const r of [ny, chi, la, lon]) {
    assert.equal(r.timezone_basis, "lead_local");
    assert.match(r.local_time, /09:00/);
  }
});

test("scheduling is DST correct across the spring transition", () => {
  const winter = nextLeadSendTime({ at: "2026-01-12T04:00:00.000Z",
    campaign: CAMPAIGN, lead: { timezone: "America/New_York" } });
  const summer = nextLeadSendTime({ at: "2026-03-09T04:00:00.000Z",
    campaign: CAMPAIGN, lead: { timezone: "America/New_York" } });
  // 09:00 EST is 14:00 UTC; after 8 March 2026, 09:00 EDT is 13:00 UTC.
  assert.equal(winter.scheduled_at, "2026-01-12T14:00:00.000Z");
  assert.equal(summer.scheduled_at, "2026-03-09T13:00:00.000Z");
});

test("unknown lead timezone and flag off fall back to campaign zone", () => {
  const unknown = nextLeadSendTime({ at: "2026-01-15T04:00:00.000Z",
    campaign: { ...CAMPAIGN, timezone: "America/Chicago" },
    lead: { timezone: null } });
  assert.equal(unknown.timezone_basis, "fallback_campaign");
  assert.equal(unknown.timezone_used, "America/Chicago");
  assert.equal(unknown.scheduled_at, "2026-01-15T15:00:00.000Z");

  const off = nextLeadSendTime({ at: "2026-01-15T04:00:00.000Z",
    campaign: { ...CAMPAIGN, send_in_lead_local_time: 0 },
    lead: { timezone: "America/Los_Angeles" } });
  assert.equal(off.timezone_basis, "campaign");
  assert.equal(off.timezone_used, "UTC");
  assert.equal(resolveSendTimezone(CAMPAIGN,
    { timezone: "Europe/London" }).basis, "lead_local");
});

test("step delays respect the lead local window", () => {
  const out = nextStepAtForLead({
    sentAt: "2026-01-15T20:00:00.000Z",
    step: { delay_days: 2 },
    campaign: CAMPAIGN,
    lead: { timezone: "America/Los_Angeles" },
  });
  // Due 17 Jan 20:00 UTC is 12:00 in Los Angeles, inside the window.
  assert.equal(out.scheduled_at, "2026-01-17T20:00:00.000Z");
  const clamped = nextStepAtForLead({
    sentAt: "2026-01-15T04:00:00.000Z",
    step: { delay_days: 1 },
    campaign: CAMPAIGN,
    lead: { timezone: "America/Los_Angeles" },
  });
  assert.equal(clamped.scheduled_at, "2026-01-16T17:00:00.000Z");
});

// ---------- Routes against a fake D1 ----------

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null
    : typeof v === "boolean" ? (v ? 1 : 0) : v);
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
  return { prepare,
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    }, _db: db };
}

async function setup() {
  const env = { DB: fakeD1() };
  const base = [
    `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
    `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(list_id, contact_id))`,
    `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, send_window_start TEXT, send_window_end TEXT, timezone TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT NOT NULL, subject TEXT, status TEXT NOT NULL DEFAULT 'queued', scheduled_at TEXT NOT NULL, sent_at TEXT, tracking_token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)`,
    `CREATE TABLE prospect_rows (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, email TEXT, first_name TEXT, last_name TEXT, company TEXT, domain TEXT, website TEXT, linkedin_url TEXT, title TEXT, data TEXT, verification_status TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE lead_custom_values (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, variable_id TEXT, name_lower TEXT NOT NULL, value TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(lead_id, name_lower))`,
  ];
  for (const sql of base) await env.DB.prepare(sql).run();
  const deps = {
    all: async (e, sql, ...b) =>
      (await e.DB.prepare(sql).bind(...b).all()).results,
    one: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).first(),
    run: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).run(),
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(
      JSON.stringify({ ok: status < 400,
        ...(status < 400 ? { data } : { error: data }) }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(
      JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => {
      try { return await req.json(); } catch { return {}; }
    },
    logActivity: async () => {},
  };
  const mod = createLeadTimezone(deps);
  for (const sql of mod.tables) await deps.run(env, sql);
  for (const [table, cols] of Object.entries(mod.columns)) {
    const have = new Set((await deps.all(env,
      `PRAGMA table_info(${table})`)).map((r) => r.name));
    for (const [col, type] of cols) {
      if (!have.has(col)) {
        await deps.run(env,
          `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
      }
    }
  }
  const t = "2026-01-01T00:00:00.000Z";
  const seedContact = (id, org, email, custom) => deps.run(env,
    `INSERT INTO contacts (id, org_id, email, first_name, company, status,
       custom, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    id, org, email, "Lead", "Acme", "active",
    custom ? JSON.stringify(custom) : null, t, t);
  await seedContact("c1", "org1", "austin@example.com",
    { city: "Austin", state: "TX" });
  await seedContact("c2", "org1", "nyc@example.com",
    { phone: "+1 212 555 0100" });
  await seedContact("c3", "org1", "mystery@example.com", {});
  await seedContact("c4", "org1", "london@example.com",
    { company_location: "London, United Kingdom" });
  await seedContact("c9", "org2", "other@example.com",
    { city: "Denver", state: "CO" });
  await deps.run(env,
    `INSERT INTO lists (id, org_id, name, created_at, updated_at)
     VALUES ('list1','org1','Main',?,?)`, t, t);
  for (const id of ["c1", "c2", "c3"]) {
    await deps.run(env,
      `INSERT INTO list_contacts (id, org_id, list_id, contact_id,
         created_at) VALUES (?,?,?,?,?)`,
      "lc-" + id, "org1", "list1", id, t);
  }
  await deps.run(env,
    `INSERT INTO campaigns (id, org_id, name, status, list_id,
       send_window_start, send_window_end, timezone, created_at,
       updated_at)
     VALUES ('camp1','org1','Launch','draft','list1','09:00','17:00',
       'UTC',?,?)`, t, t);
  await deps.run(env,
    `INSERT INTO prospect_rows (id, org_id, list_id, email, data,
       created_at, updated_at) VALUES ('p1','org1','plist',
       'prospect@example.com',?,?,?)`,
    JSON.stringify({ city: "Toronto", country: "CA" }), t, t);

  const auth = { org_id: "org1", user_id: "u1", role: "owner",
    via: "session" };
  async function call(method, path, body, authOverride) {
    const url = new URL("https://example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean)
      .map(decodeURIComponent);
    const req = new Request(url, {
      method, headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await mod.routes(req, env, url, seg,
      authOverride || auth);
    if (!res) return { status: 404, body: { ok: false } };
    return { status: res.status, body: await res.json() };
  }
  return { env, deps, mod, call, auth };
}

test("backfill detects existing leads with counts, unknown stays null",
  async () => {
    const { call, deps, env } = await setup();
    const res = await call("POST", "/api/lead-timezones/backfill",
      { include_prospects: true });
    assert.equal(res.status, 200);
    const data = res.body.data;
    assert.equal(data.scanned, 4);
    assert.equal(data.detected, 3);
    assert.equal(data.unknown, 1);
    assert.equal(data.by_source.location, 1);
    assert.equal(data.by_source.phone_area_code, 1);
    assert.equal(data.by_source.company_location, 1);
    assert.equal(data.prospects.detected, 1);

    const rows = await deps.all(env,
      `SELECT id, timezone, timezone_source FROM contacts
       WHERE org_id='org1' ORDER BY id`);
    assert.equal(rows.find((r) => r.id === "c1").timezone,
      "America/Chicago");
    assert.equal(rows.find((r) => r.id === "c3").timezone, null);
    const prospect = await deps.one(env,
      `SELECT timezone FROM prospect_rows WHERE id='p1'`);
    assert.equal(prospect.timezone, "America/Toronto");
    // Other org untouched.
    const other = await deps.one(env,
      `SELECT timezone FROM contacts WHERE id='c9'`);
    assert.equal(other.timezone, null);
  });

test("manual override is high confidence and survives backfill",
  async () => {
    const { call } = await setup();
    await call("POST", "/api/lead-timezones/backfill", {});
    const set = await call("PUT", "/api/lead-timezones/leads/c3",
      { timezone: "Asia/Kolkata" });
    assert.equal(set.status, 200);
    assert.equal(set.body.data.lead.timezone_source, "manual");
    assert.equal(set.body.data.lead.timezone_confidence, "high");

    const bad = await call("PUT", "/api/lead-timezones/leads/c3",
      { timezone: "Nowhere/Special" });
    assert.equal(bad.status, 400);

    const again = await call("POST", "/api/lead-timezones/backfill",
      { only_missing: false });
    assert.equal(again.body.data.unchanged_manual, 1);
    const profile = await call("GET", "/api/lead-timezones/leads/c3");
    assert.equal(profile.body.data.lead.timezone, "Asia/Kolkata");
    assert.ok(profile.body.data.history.length >= 1);

    const cleared = await call("PUT", "/api/lead-timezones/leads/c3",
      { timezone: null });
    assert.equal(cleared.body.data.lead.timezone, null);
  });

test("coverage, lead list and org scoping", async () => {
    const { call } = await setup();
    await call("POST", "/api/lead-timezones/backfill", {});
    const cov = await call("GET", "/api/lead-timezones/coverage");
    assert.equal(cov.body.data.total_leads, 4);
    assert.equal(cov.body.data.detected, 3);
    assert.equal(cov.body.data.unknown, 1);
    assert.equal(cov.body.data.coverage_percent, 75);

    const unknown = await call("GET",
      "/api/lead-timezones/leads?filter=unknown");
    assert.equal(unknown.body.data.leads.length, 1);
    assert.equal(unknown.body.data.leads[0].email,
      "mystery@example.com");

    const crossOrg = await call("GET", "/api/lead-timezones/leads/c9");
    assert.equal(crossOrg.status, 404);
    const readOnly = await call("POST", "/api/lead-timezones/backfill",
      {}, { org_id: "org1", role: "member", access_level: "read" });
    assert.equal(readOnly.status, 403);
  });

test("import preview maps CSV columns and can apply by email",
  async () => {
    const { call, deps, env } = await setup();
    const csv = "email,city,state,phone\n"
      + "mystery@example.com,Seattle,WA,\n"
      + "new@example.com,,,4155550100\n"
      + "blank@example.com,,,\n";
    const preview = await call("POST",
      "/api/lead-timezones/import-preview", { csv });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.data.counts.detected, 2);
    assert.equal(preview.body.data.counts.unknown, 1);
    assert.equal(preview.body.data.mapping.city.header, "city");
    assert.equal(preview.body.data.applied, null);

    const applied = await call("POST",
      "/api/lead-timezones/import-preview", { csv, apply: true });
    assert.equal(applied.body.data.matched_existing_leads, 1);
    assert.equal(applied.body.data.applied, 1);
    const row = await deps.one(env,
      `SELECT timezone FROM contacts WHERE id='c3'`);
    assert.equal(row.timezone, "America/Los_Angeles");
  });

test("campaign local-time setting, simulation and analytics",
  async () => {
    const { call, deps, env } = await setup();
    await call("POST", "/api/lead-timezones/backfill", {});

    const before = await call("GET", "/api/lead-timezones/analytics");
    assert.equal(before.body.data.simulated, true);
    assert.match(before.body.data.note, /simulated/i);

    const set = await call("PUT",
      "/api/lead-timezones/campaigns/camp1",
      { send_in_lead_local_time: true });
    assert.equal(set.status, 200);
    assert.equal(set.body.data.send_in_lead_local_time, true);

    const sim = await call("POST",
      "/api/lead-timezones/campaigns/camp1/simulate",
      { at: "2026-01-15T04:00:00.000Z" });
    assert.equal(sim.status, 200);
    assert.equal(sim.body.data.simulated, true);
    const byEmail = Object.fromEntries(sim.body.data.rows
      .map((r) => [r.email, r]));
    assert.equal(byEmail["austin@example.com"].scheduled_at,
      "2026-01-15T15:00:00.000Z");
    assert.equal(byEmail["nyc@example.com"].scheduled_at,
      "2026-01-15T14:00:00.000Z");
    assert.equal(byEmail["mystery@example.com"].timezone_basis,
      "fallback_campaign");
    assert.notEqual(byEmail["austin@example.com"].scheduled_at,
      byEmail["nyc@example.com"].scheduled_at);

    // Stamped sends switch analytics from estimate to exact counts.
    await deps.run(env,
      `INSERT INTO scheduled_sends (id, org_id, campaign_id, contact_id,
         to_email, status, scheduled_at, tracking_token, created_at,
         timezone_basis, timezone_used)
       VALUES ('s1','org1','camp1','c1','austin@example.com','sent',
         '2026-01-15T15:00:00.000Z','tok1','2026-01-15T00:00:00.000Z',
         'lead_local','America/Chicago')`);
    const after = await call("GET", "/api/lead-timezones/analytics");
    assert.equal(after.body.data.simulated, false);
    assert.equal(after.body.data.sends.lead_local, 1);
  });

test("module contract: section, openapi, no em dashes in UI", async () => {
  const { mod } = await setup();
  assert.ok(mod.ui.includes(
    'registerSection("lead-timezones", "Lead Timezones"'));
  assert.ok(!mod.ui.includes("—"));
  assert.ok(mod.openapi.length >= 10);
  assert.ok(mod.columns.contacts.some(([c]) => c === "timezone"));
  assert.ok(mod.columns.campaigns
    .some(([c]) => c === "send_in_lead_local_time"));
  assert.equal(typeof mod.cron, "function");
  assert.equal(typeof mod.hooks.lead_created, "function");
});
