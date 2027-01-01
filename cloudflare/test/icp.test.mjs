// ICP generation and lead suggestions tests against an in-memory SQLite
// D1 stand-in. No network, no real email, no AI binding unless a test
// injects a fake one.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createIcp, normalizeCriteria, normalizeWeights, deriveSeniority,
  parseSizeRange, sizeMatches, scoreAgainstIcp, buildCriteriaFromEvidence,
  applyFeedback, sampleSuggestions, DEFAULT_ICP_WEIGHTS,
} from "../src/p0/icp.js";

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
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(list_id, contact_id))`,
  `CREATE TABLE suppressions (id TEXT NOT NULL, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT, source TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, contact_id TEXT, to_email TEXT, status TEXT, created_at TEXT)`,
  `CREATE TABLE inbox_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, contact_id TEXT, campaign_id TEXT, from_email TEXT, classification TEXT, direction TEXT, received_at TEXT, created_at TEXT)`,
  `CREATE TABLE deals (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, contact_id TEXT, title TEXT, company TEXT, value_cents INTEGER, status TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE prospect_rows (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT, email TEXT, first_name TEXT, last_name TEXT, company TEXT, domain TEXT, website TEXT, linkedin_url TEXT, title TEXT, data TEXT, verification_status TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE lead_custom_values (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, name_lower TEXT NOT NULL, value TEXT, created_at TEXT, updated_at TEXT)`,
];

async function setup(envExtra = {}) {
  const env = { DB: fakeD1(), ...envExtra };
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
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    isEmail: (s) => /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(String(s || "").trim()),
    domainOf: (email) => String(email || "").split("@")[1] || "",
  };
  const mod = createIcp(deps);
  for (const sql of mod.tables) await deps.run(env, sql);
  const org = "org1", otherOrg = "org2";
  const t = new Date().toISOString();
  const auth = { org_id: org, user_id: "u1", email: "one@acme.test", role: "owner", via: "session" };
  async function call(method, path, body, authOverride) {
    const url = new URL("https://example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const req = new Request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await mod.routes(req, env, url, seg, authOverride || auth);
    if (!res) return { status: 404, body: { ok: false, error: "no route" } };
    return { status: res.status, body: await res.json() };
  }
  async function addContact(email, extra = {}) {
    const id = extra.id || crypto.randomUUID();
    await deps.run(env,
      `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, custom, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      id, extra.org_id || org, email, extra.first_name || "Lead", extra.last_name || "Person",
      extra.company || "Acme Co", extra.title || "VP of Operations", extra.status || "active",
      extra.custom ? JSON.stringify(extra.custom) : null, t, t);
    return id;
  }
  return { env, deps, mod, org, otherOrg, auth, call, addContact, t };
}

test("normalizeCriteria accepts aliases, comma lists and dedupes", () => {
  const criteria = normalizeCriteria({
    industry: "Software, Logistics, software",
    company_size: ["51-200"],
    job_titles: "VP of Operations",
    seniority: "VP",
    locations: ["Austin, TX"],
    tech: "HubSpot",
    intent: "Hiring",
    exclude: "competitor.com",
    min_employees: 25,
  });
  assert.deepEqual(criteria.industries, ["Software", "Logistics"]);
  assert.deepEqual(criteria.company_sizes, ["51-200"]);
  assert.deepEqual(criteria.roles, ["VP of Operations"]);
  assert.deepEqual(criteria.seniorities, ["VP"]);
  assert.deepEqual(criteria.technologies, ["HubSpot"]);
  assert.deepEqual(criteria.signals, ["Hiring"]);
  assert.deepEqual(criteria.exclusions, ["competitor.com"]);
  assert.equal(criteria.min_employees, 25);
  assert.equal(normalizeWeights({ roles: 99 }).roles, 40);
  assert.equal(normalizeWeights({}).roles, DEFAULT_ICP_WEIGHTS.roles);
});

test("seniority and company size parsing", () => {
  assert.equal(deriveSeniority("VP of Operations"), "VP");
  assert.equal(deriveSeniority("Founder"), "Owner or founder");
  assert.equal(deriveSeniority("Chief Revenue Officer"), "C-level");
  assert.equal(deriveSeniority("Head of Growth"), "Director");
  assert.equal(deriveSeniority(""), null);
  assert.deepEqual(parseSizeRange("51-200"), { min: 51, max: 200 });
  assert.equal(parseSizeRange("1000+").max, Infinity);
  assert.ok(sizeMatches("51-200", 120));
  assert.ok(sizeMatches("51-200", "100-500"));
  assert.ok(!sizeMatches("51-200", 20));
});

test("scoring is itemised, skips empty dimensions and honours exclusions", () => {
  const criteria = {
    industries: ["Logistics"], company_sizes: ["51-200"],
    roles: ["VP of Operations"], geographies: ["Austin"],
  };
  const lead = {
    email: "sarah@brightpath.test", company: "Brightpath Logistics",
    title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200", geography: "Austin, TX" },
  };
  const scored = scoreAgainstIcp(lead, criteria);
  assert.equal(scored.score, 100);
  assert.equal(scored.band, "strong");
  assert.equal(scored.reasons.length, 4);
  assert.ok(scored.reasons.every((r) => r.matched && r.points > 0 && r.detail));
  assert.deepEqual(scored.matched.sort(), ["company_sizes", "geographies", "industries", "roles"]);

  const partial = scoreAgainstIcp({ ...lead, title: "Intern", custom: { industry: "Retail" } }, criteria);
  assert.ok(partial.score < 100);
  assert.ok(partial.reasons.some((r) => !r.matched && r.points === 0));

  const excluded = scoreAgainstIcp(lead, { ...criteria, exclusions: ["brightpath.test"] });
  assert.equal(excluded.disqualified, true);
  assert.ok(excluded.score <= 10);
  assert.ok(excluded.reasons.some((r) => r.key === "exclusions"));

  const noCriteria = scoreAgainstIcp(lead, {});
  assert.ok(noCriteria.score > 0 && noCriteria.score < 55);
  assert.ok(noCriteria.reasons.some((r) => r.key === "criteria"));
});

test("generation fallback leans on positive replies and deals, manual inputs merge in", () => {
  const contacts = [
    { id: "c1", email: "a@one.test", company: "One Logistics", title: "VP of Operations",
      custom: { industry: "Logistics", company_size: "51-200", geography: "Austin, TX" } },
    { id: "c2", email: "b@two.test", company: "Two Logistics", title: "VP of Operations",
      custom: { industry: "Logistics", company_size: "51-200", geography: "Austin, TX" } },
    { id: "c3", email: "c@three.test", company: "Three Retail", title: "Store Manager",
      custom: { industry: "Retail", company_size: "11-50", geography: "Miami, FL" } },
  ];
  const built = buildCriteriaFromEvidence({
    contacts,
    positiveContactIds: ["c1"],
    dealContactIds: ["c2"],
    manual: { technologies: "HubSpot", exclusions: "competitor.com" },
  });
  assert.ok(built.criteria.industries.includes("Logistics"));
  assert.ok(built.criteria.roles.includes("VP of Operations"));
  assert.ok(built.criteria.seniorities.includes("VP"));
  assert.ok(built.criteria.technologies.includes("HubSpot"));
  assert.ok(built.criteria.exclusions.includes("competitor.com"));
  assert.equal(built.evidence.contacts_analysed, 3);
  assert.equal(built.evidence.strong_contacts, 2);
  assert.match(built.summary, /Best fit/);
  assert.ok(!built.summary.includes("—"));

  const empty = buildCriteriaFromEvidence({ contacts: [], manual: {} });
  assert.match(empty.summary, /Not enough/);
});

test("feedback adjusts matched weights, repeats are no-ops, flips reverse", () => {
  const base = { ...DEFAULT_ICP_WEIGHTS };
  const good = applyFeedback(base, ["roles", "industries"], "good", null);
  assert.equal(good.roles, base.roles + 2);
  assert.equal(good.industries, base.industries + 2);
  assert.equal(good.geographies, base.geographies);
  const repeat = applyFeedback(good, ["roles"], "good", "good");
  assert.equal(repeat.roles, good.roles);
  const flipped = applyFeedback(good, ["roles", "industries"], "bad", "good");
  assert.equal(flipped.roles, base.roles - 2);
});

test("sample suggestions are labelled and scored", () => {
  const samples = sampleSuggestions({ industries: ["Logistics"], roles: ["VP of Operations"] }, {});
  assert.equal(samples.length, 3);
  assert.ok(samples.every((s) => s.is_sample && s.source === "sample"));
  assert.ok(samples[0].score >= samples[1].score);
  assert.ok(samples.every((s) => s.reasons.length > 0));
});

test("generate ICP without AI, then suggestions exclude campaign and suppressed leads", async () => {
  const { env, deps, org, call, addContact, t } = await setup();
  const a = await addContact("sarah@brightpath.test", {
    company: "Brightpath Logistics", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200", geography: "Austin, TX" },
  });
  const b = await addContact("marcus@northgate.test", {
    company: "Northgate Logistics", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200", geography: "Austin, TX" },
  });
  const inCampaign = await addContact("incampaign@brightpath.test", {
    company: "Brightpath Logistics", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200", geography: "Austin, TX" },
  });
  const suppressed = await addContact("suppressed@brightpath.test", {
    company: "Brightpath Logistics", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200", geography: "Austin, TX" },
  });
  await deps.run(env,
    `INSERT INTO inbox_messages (id, org_id, contact_id, from_email, classification, direction, received_at, created_at)
     VALUES (?,?,?,?,?,?,?,?)`, crypto.randomUUID(), org, a, "sarah@brightpath.test", "interested", "inbound", t, t);
  await deps.run(env,
    `INSERT INTO deals (id, org_id, contact_id, title, company, value_cents, status, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`, crypto.randomUUID(), org, b, "Outreach program", "Northgate Logistics", 500000, "won", t, t);
  await deps.run(env, `INSERT INTO lists VALUES (?,?,?,?,?,?)`, "list1", org, "Campaign list", null, t, t);
  await deps.run(env, `INSERT INTO campaigns VALUES (?,?,?,?,?,?,?)`, "camp1", org, "Q1 outreach", "active", "list1", t, t);
  await deps.run(env, `INSERT INTO list_contacts VALUES (?,?,?,?,?)`, crypto.randomUUID(), org, "list1", inCampaign, t);
  await deps.run(env, `INSERT INTO suppressions VALUES (?,?,?,?,?,?)`,
    crypto.randomUUID(), org, "suppressed@brightpath.test", "unsubscribe", "manual", t);

  const generated = await call("POST", "/api/icp/generate", { name: "Logistics ICP" });
  assert.equal(generated.status, 201);
  assert.equal(generated.body.data.source, "generated");
  assert.equal(generated.body.data.ai_used, false);
  assert.ok(generated.body.data.criteria.industries.includes("Logistics"));
  assert.equal(generated.body.data.evidence.strong_contacts, 2);
  const icpId = generated.body.data.id;

  const scored = await call("POST", "/api/icp/" + icpId + "/score", { limit: 10 });
  assert.equal(scored.status, 200);
  assert.ok(scored.body.data.results.length >= 2);
  assert.ok(scored.body.data.results[0].reasons.length > 0);

  const suggestions = await call("POST", "/api/lead-suggestions/generate", { icp_id: icpId, min_score: 25 });
  assert.equal(suggestions.status, 201);
  assert.equal(suggestions.body.data.sample, false);
  const emails = suggestions.body.data.suggestions.map((s) => s.email);
  assert.ok(emails.includes("sarah@brightpath.test"));
  assert.ok(!emails.includes("incampaign@brightpath.test"));
  assert.ok(!emails.includes("suppressed@brightpath.test"));
  assert.ok(suggestions.body.data.suggestions.every((s) => s.reasons.length > 0 && !s.is_sample));

  // Regeneration refreshes pending rows instead of duplicating them.
  const again = await call("POST", "/api/lead-suggestions/generate", { icp_id: icpId, min_score: 25 });
  assert.equal(again.body.data.created, 0);
  assert.ok(again.body.data.updated >= 1);
});

test("accept into list and campaign, dismiss, restore, feedback tunes weights", async () => {
  const { env, deps, org, call, addContact, t } = await setup();
  await addContact("one@brightpath.test", {
    company: "Brightpath Logistics", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200" },
  });
  await addContact("two@northgate.test", {
    company: "Northgate Logistics", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200" },
  });
  await addContact("three@cloudhaven.test", {
    company: "Cloudhaven Logistics", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200" },
  });
  await deps.run(env, `INSERT INTO lists VALUES (?,?,?,?,?,?)`, "target", org, "Target list", null, t, t);
  await deps.run(env, `INSERT INTO campaigns VALUES (?,?,?,?,?,?,?)`, "camp9", org, "New campaign", "draft", null, t, t);

  const created = await call("POST", "/api/icp", {
    name: "Manual ICP", industries: "Logistics", roles: "VP of Operations", company_sizes: "51-200",
  });
  assert.equal(created.status, 201);
  const icpId = created.body.data.id;
  const beforeWeights = created.body.data.weights;

  const generated = await call("POST", "/api/icp/" + icpId + "/suggestions/generate", { min_score: 25 });
  assert.equal(generated.status, 201);
  const queue = generated.body.data.suggestions;
  assert.equal(queue.length, 3);

  const accepted = await call("POST", "/api/lead-suggestions/" + queue[0].id + "/accept", { list_id: "target" });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.data.status, "accepted");
  assert.equal(accepted.body.data.list_id, "target");
  const member = await deps.one(env,
    `SELECT * FROM list_contacts WHERE org_id=? AND list_id=? AND contact_id=?`,
    org, "target", accepted.body.data.contact_id);
  assert.ok(member);

  const acceptedCampaign = await call("POST", "/api/lead-suggestions/" + queue[1].id + "/accept",
    { campaign_id: "camp9" });
  assert.equal(acceptedCampaign.status, 200);
  assert.equal(acceptedCampaign.body.data.campaign_id, "camp9");
  const campaign = await deps.one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, "camp9", org);
  assert.ok(campaign.list_id);
  assert.equal(acceptedCampaign.body.data.list_id, campaign.list_id);

  const feedback = await call("POST", "/api/lead-suggestions/" + queue[2].id + "/feedback",
    { feedback: "good", note: "Right profile" });
  assert.equal(feedback.status, 200);
  assert.equal(feedback.body.data.feedback, "good");
  assert.ok(feedback.body.data.weights.roles > beforeWeights.roles);

  const dismissed = await call("POST", "/api/lead-suggestions/" + queue[2].id + "/dismiss", {});
  assert.equal(dismissed.body.data.status, "dismissed");
  const pending = await call("GET", "/api/lead-suggestions?status=pending&icp_id=" + icpId);
  assert.equal(pending.body.data.length, 0);
  const restored = await call("POST", "/api/lead-suggestions/" + queue[2].id + "/restore", {});
  assert.equal(restored.body.data.status, "pending");

  // Dismissed suggestions are not resurrected by regeneration.
  await call("POST", "/api/lead-suggestions/" + queue[2].id + "/dismiss", {});
  const regen = await call("POST", "/api/lead-suggestions/generate", { icp_id: icpId, min_score: 25 });
  assert.ok(!regen.body.data.suggestions.some((s) => s.id === queue[2].id));
});

test("prospect rows become suggestions and accept creates the contact", async () => {
  const { env, deps, org, call, t } = await setup();
  await deps.run(env,
    `INSERT INTO prospect_rows (id, org_id, list_id, email, first_name, last_name, company, title, data, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    "prospect1", org, "plist", "prospect@brightpath.test", "Pat", "Prospect",
    "Brightpath Logistics", "VP of Operations",
    JSON.stringify({ industry: "Logistics", company_size: "51-200" }), t, t);
  const created = await call("POST", "/api/icp", {
    name: "Prospect ICP", industries: "Logistics", roles: "VP of Operations",
  });
  const generated = await call("POST", "/api/lead-suggestions/generate",
    { icp_id: created.body.data.id, min_score: 25 });
  assert.equal(generated.body.data.suggestions.length, 1);
  assert.equal(generated.body.data.suggestions[0].source, "prospect");
  const accepted = await call("POST",
    "/api/lead-suggestions/" + generated.body.data.suggestions[0].id + "/accept", {});
  assert.equal(accepted.status, 200);
  const contact = await deps.one(env,
    `SELECT * FROM contacts WHERE org_id=? AND email=?`, org, "prospect@brightpath.test");
  assert.ok(contact);
  assert.equal(accepted.body.data.contact_id, contact.id);
  assert.ok(accepted.body.data.list_id);
});

test("empty workspace gets labelled samples that cannot be accepted", async () => {
  const { call } = await setup();
  const noIcp = await call("POST", "/api/lead-suggestions/generate", {});
  assert.equal(noIcp.status, 400);
  const created = await call("POST", "/api/icp", { name: "Starter ICP", industries: "Logistics" });
  const generated = await call("POST", "/api/lead-suggestions/generate",
    { icp_id: created.body.data.id });
  assert.equal(generated.status, 201);
  assert.equal(generated.body.data.sample, true);
  assert.match(generated.body.data.note, /sample/);
  assert.ok(generated.body.data.suggestions.length > 0);
  assert.ok(generated.body.data.suggestions.every((s) => s.is_sample));
  const accept = await call("POST",
    "/api/lead-suggestions/" + generated.body.data.suggestions[0].id + "/accept", {});
  assert.equal(accept.status, 409);
  const dismiss = await call("POST",
    "/api/lead-suggestions/" + generated.body.data.suggestions[0].id + "/dismiss", {});
  assert.equal(dismiss.status, 200);
});

test("Workers AI enhances generation and AI failure falls back cleanly", async () => {
  const aiEnv = {
    AI: {
      run: async () => ({
        response: JSON.stringify({
          summary: "Operations leaders at mid-size logistics companies.",
          criteria: { industries: ["Logistics"], roles: ["VP of Operations"], signals: ["Hiring"] },
        }),
      }),
    },
  };
  const withAi = await setup(aiEnv);
  await withAi.addContact("sarah@brightpath.test", {
    company: "Brightpath Logistics", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200" },
  });
  const enhanced = await withAi.call("POST", "/api/icp/generate", { name: "AI ICP" });
  assert.equal(enhanced.status, 201);
  assert.equal(enhanced.body.data.source, "ai_assisted");
  assert.equal(enhanced.body.data.ai_used, true);
  assert.match(enhanced.body.data.summary, /Operations leaders/);
  assert.ok(enhanced.body.data.criteria.signals.includes("Hiring"));

  const broken = await setup({ AI: { run: async () => { throw new Error("AI unavailable"); } } });
  await broken.addContact("sarah@brightpath.test", {
    company: "Brightpath Logistics", title: "VP of Operations",
    custom: { industry: "Logistics" },
  });
  const fallback = await broken.call("POST", "/api/icp/generate", { name: "Fallback ICP" });
  assert.equal(fallback.status, 201);
  assert.equal(fallback.body.data.source, "generated");
  assert.equal(fallback.body.data.ai_used, false);
});

test("CRUD is org-scoped and read-only keys cannot write", async () => {
  const { call, auth, otherOrg } = await setup();
  const created = await call("POST", "/api/icp", { name: "Scoped ICP", industries: "Software" });
  const id = created.body.data.id;
  const otherAuth = { ...auth, org_id: otherOrg, user_id: "u2" };
  assert.equal((await call("GET", "/api/icp/" + id, undefined, otherAuth)).status, 404);
  assert.equal((await call("GET", "/api/icp", undefined, otherAuth)).body.data.length, 0);
  assert.equal((await call("DELETE", "/api/icp/" + id, undefined, otherAuth)).status, 404);

  const patched = await call("PATCH", "/api/icp/" + id, {
    name: "Renamed ICP", criteria: { industries: "Logistics", roles: "Founder" },
  });
  assert.equal(patched.body.data.name, "Renamed ICP");
  assert.deepEqual(patched.body.data.criteria.industries, ["Logistics"]);

  const readOnly = { ...auth, access_level: "read" };
  assert.equal((await call("POST", "/api/icp", { name: "Nope" }, readOnly)).status, 403);
  assert.equal((await call("POST", "/api/lead-suggestions/generate", {}, readOnly)).status, 403);

  const deleted = await call("DELETE", "/api/icp/" + id);
  assert.equal(deleted.status, 200);
  assert.equal((await call("GET", "/api/icp/" + id)).status, 404);
  assert.equal((await call("GET", "/api/icp/does-not-exist")).status, 404);
  assert.equal((await call("POST", "/api/icp", {})).status, 400);
});

test("module contract: tables, openapi routes and UI section", async () => {
  const { mod } = await setup();
  assert.ok(mod.tables.some((sql) => sql.includes("icp_profiles")));
  assert.ok(mod.tables.some((sql) => sql.includes("lead_suggestions")));
  assert.deepEqual(mod.columns, {});
  const paths = mod.openapi.map((entry) => entry.method + " " + entry.path);
  for (const expected of [
    "GET /api/icp", "POST /api/icp", "POST /api/icp/generate",
    "GET /api/icp/{id}", "PATCH /api/icp/{id}", "DELETE /api/icp/{id}",
    "POST /api/icp/{id}/score", "GET /api/lead-suggestions",
    "POST /api/lead-suggestions/generate",
    "POST /api/lead-suggestions/{id}/accept",
    "POST /api/lead-suggestions/{id}/dismiss",
    "POST /api/lead-suggestions/{id}/feedback",
  ]) assert.ok(paths.includes(expected), expected);
  assert.ok(mod.ui.startsWith("<script>") && mod.ui.endsWith("</script>"));
  assert.ok(mod.ui.includes('registerSection("icp", "ICP & Lead Suggestions"'));
  assert.ok(!mod.ui.includes("—"));
  assert.ok(!mod.ui.includes("${"));
});
