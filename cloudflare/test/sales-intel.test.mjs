// Sales Intel tests: SSRF guard, robots parsing, signal fallback,
// source labelling, provider reuse, variables, org scoping. No network.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createSalesIntel, validatePublicHttpsUrl, isPrivateOrReservedHost,
  parseRobots, robotsAllowsPath, extractSignals, fallbackSummary,
  simulatedSample, normalizeProviderIntel, buildVariables, sourceLabel,
} from "../src/p0/sales-intel.js";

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
  return { prepare, _db: db };
}
const BASE_SCHEMA = [
  `CREATE TABLE org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE prospect_rows (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, email TEXT, first_name TEXT, last_name TEXT, company TEXT, domain TEXT, website TEXT, linkedin_url TEXT, title TEXT, data TEXT, verification_status TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT NOT NULL)`,
];
const HOME_HTML = `<html><head><title>Acme Widgets</title>
<meta name="description" content="Acme Widgets builds warehouse automation for mid-size distributors."></head>
<body><h1>Warehouse automation that pays for itself</h1>
<p>We are hiring across engineering and sales. Join our team to build the next release.</p>
<p>Acme raised $12 million in a Series A funding round this year.</p>
<p>Our platform integrates with Salesforce and HubSpot out of the box.</p>
<p>We are opening a new office in Austin and expanding into Europe.</p>
<p>Acme welcomes Jane Roe as our new Chief Revenue Officer.</p>
</body></html>`;
function htmlResponse(body, { status = 200, type = "text/html", location = null } = {}) {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (name) => name.toLowerCase() === "content-type" ? type
      : name.toLowerCase() === "location" ? location : null },
    text: async () => body,
  };
}
async function setup(fetchImpl) {
  const env = { DB: fakeD1() };
  for (const sql of BASE_SCHEMA) await env.DB.prepare(sql).run();
  const deps = {
    all: async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).all()).results,
    one: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).first(),
    run: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).run(),
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    encryptCredential: async (plain) => "enc:" + Buffer.from(plain).toString("base64"),
    isEmail: (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim()),
    clampInt: (v, d, lo, hi) => {
      const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
    },
    v2: { decryptText: async (stored) => Buffer.from(String(stored).slice(4), "base64").toString() },
    fetchImpl,
  };
  const mod = createSalesIntel(deps);
  for (const sql of mod.tables) await deps.run(env, sql);
  const call = async (method, path, body, auth = { org_id: "org1", user_id: "u1", role: "admin" }) => {
    const url = new URL("https://warmbly.test" + path);
    const seg = url.pathname.split("/").filter(Boolean);
    const req = new Request(url, { method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await mod.routes(req, env, url, seg, auth);
    return { status: res.status, body: await res.json() };
  };
  return { env, deps, mod, call };
}
function siteFetch(robots = "User-agent: *\nAllow: /\n") {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).endsWith("/robots.txt")) return htmlResponse(robots, { type: "text/plain" });
    if (String(url).endsWith("/about")) {
      return htmlResponse("<html><head><title>About Acme</title></head><body><h1>About us</h1><p>Founded in 2019.</p></body></html>");
    }
    return htmlResponse(HOME_HTML);
  };
  return { fetchImpl, seen };
}

test("SSRF guard blocks private, reserved, obfuscated, and non-https targets", () => {
  const blocked = [
    "http://example.com", "ftp://example.com", "https://localhost/admin",
    "https://127.0.0.1/", "https://10.0.0.5/", "https://192.168.1.1/",
    "https://172.16.0.1/", "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/", "https://[fe80::1]/", "https://2130706433/",
    "https://0x7f000001/", "https://127.1/", "https://metadata.google.internal/",
    "https://intranet/", "https://app.local/", "https://db.internal/",
    "https://user:pass@example.com/", "https://example.com:8443/",
    "https://www.linkedin.com/company/acme", "https://x.com/acme",
    "https://twitter.com/acme", "", "not a url",
  ];
  for (const target of blocked) {
    assert.equal(validatePublicHttpsUrl(target).ok, false, target);
  }
  assert.equal(isPrivateOrReservedHost("8.8.8.8"), true, "IP literals are never fetched");
  const good = validatePublicHttpsUrl("www.acme-widgets.com/about");
  assert.equal(good.ok, true);
  assert.equal(good.domain, "acme-widgets.com");
  assert.equal(validatePublicHttpsUrl("acme-widgets.com").url, "https://acme-widgets.com/");
});

test("robots parsing honors groups, longest match, and Allow ties", () => {
  const robots = [
    "User-agent: *",
    "Disallow: /private/",
    "Allow: /private/public",
    "",
    "User-agent: WarmblyBot",
    "Disallow: /about",
    "Crawl-delay: 5",
  ].join("\n");
  const parsed = parseRobots(robots, "WarmblyBot");
  assert.equal(parsed.crawlDelay, 5);
  assert.equal(robotsAllowsPath(parsed, "/about"), false, "specific group wins over wildcard");
  assert.equal(robotsAllowsPath(parsed, "/private/secret"), true, "wildcard rules do not apply to the specific group");
  const wildcardOnly = "User-agent: *\nDisallow: /private/\nAllow: /private/public\nDisallow: /tmp$\n";
  assert.equal(robotsAllowsPath(wildcardOnly, "/private/secret"), false);
  assert.equal(robotsAllowsPath(wildcardOnly, "/private/public/page"), true, "longer Allow wins");
  assert.equal(robotsAllowsPath(wildcardOnly, "/tmp"), false, "$ anchors the rule");
  assert.equal(robotsAllowsPath(wildcardOnly, "/tmpfile"), true);
  assert.equal(robotsAllowsPath("", "/anything"), true, "empty robots allows");
  assert.equal(robotsAllowsPath("User-agent: *\nDisallow:\n", "/anything"), true, "empty Disallow allows all");
});

test("keyword fallback extracts all five signal kinds with source and confidence", () => {
  const signals = extractSignals(
    "We are hiring now. The company raised $5 million in a seed round. " +
    "It runs on Salesforce and Snowflake. A new office opens in Denver as we are expanding into the west. " +
    "The board appoints Sam Lee as chief executive.",
    { source: "website", source_url: "https://acme.example.com", detected_at: "2027-01-01T00:00:00Z" });
  assert.deepEqual(new Set(signals.map((s) => s.kind)),
    new Set(["hiring", "funding", "tech_stack", "expansion", "leadership"]));
  for (const s of signals) {
    assert.equal(s.source, "website");
    assert.equal(s.source_url, "https://acme.example.com");
    assert.equal(s.detected_at, "2027-01-01T00:00:00Z");
    assert.ok(s.confidence > 0.4 && s.confidence <= 0.95);
    assert.ok(s.detail.length > 0);
  }
  assert.equal(extractSignals("A quiet brochure page about widgets.", {}).length, 0);
  const summary = fallbackSummary({ companyName: "Acme", description: "Acme builds widgets.", signals });
  assert.match(summary, /Acme builds widgets/);
  assert.match(summary, /Signals spotted/);
});

test("simulated sample is labelled and forced onto a sample domain", () => {
  const sample = simulatedSample("Acme Widgets");
  assert.equal(sample.domain, "acme-widgets.example");
  assert.match(sample.company_name, /simulated sample/i);
  assert.match(sample.summary, /^Simulated sample:/);
  assert.ok(sample.signals.every((s) => s.source === "simulated_sample"));
  assert.equal(sourceLabel("simulated_sample"), "Simulated sample");
  assert.equal(sourceLabel("provider+website"), "Provider data and company website");
});

test("provider normalization keeps only supplied facts", () => {
  const intel = normalizeProviderIntel({
    company: { name: "Acme", industry: "Logistics", employee_count: 240, city: "Austin", country: "US",
      description: "Warehouse automation." },
    signals: [{ type: "jobs", title: "Hiring SDRs", confidence: 82 },
      { type: "unknown_thing", title: "Ignored" }],
    people: [{ name: "Jane Roe", email: "JANE@acme-widgets.com", title: "VP Sales" }],
  });
  assert.equal(intel.company_name, "Acme");
  assert.equal(intel.employees, "240");
  assert.equal(intel.location, "Austin, US");
  assert.equal(intel.signals.length, 1);
  assert.equal(intel.signals[0].kind, "hiring");
  assert.equal(intel.signals[0].confidence, 0.82);
  assert.equal(intel.signals[0].source, "provider");
  assert.equal(intel.contacts[0].email, "jane@acme-widgets.com");
  const vars = buildVariables(
    { company_name: "Acme", domain: "acme.com", summary: "S", data_source: "provider", updated_at: "t" },
    intel.signals);
  assert.match(vars.company_signal, /Hiring SDRs/);
  assert.equal(vars.intel_source, "Provider data");
});

test("website run labels source, stores signals, and applies variables", async () => {
  const { fetchImpl, seen } = siteFetch();
  const { env, deps, call } = await setup(fetchImpl);
  const t = new Date().toISOString();
  await deps.run(env, `INSERT INTO contacts (id, org_id, email, custom, created_at, updated_at)
    VALUES ('c1','org1','jane@acme-widgets.com','{}',?,?)`, t, t);
  const created = await call("POST", "/api/sales-intel/companies",
    { website: "acme-widgets.com", run: true });
  assert.equal(created.status, 201);
  const company = created.body.data.company;
  assert.equal(company.data_source, "website");
  assert.equal(company.source_label, "Company website");
  assert.equal(company.is_simulated, false);
  assert.equal(company.summary_source, "keyword_fallback", "no Workers AI binding in tests");
  assert.match(company.summary, /warehouse automation/i);
  const kinds = new Set(company.signals.map((s) => s.kind));
  for (const kind of ["hiring", "funding", "tech_stack", "expansion", "leadership"]) {
    assert.ok(kinds.has(kind), kind);
  }
  assert.ok(company.signals.every((s) => s.source === "website" && s.detected_at));
  assert.ok(seen.some((u) => u.endsWith("/robots.txt")));
  assert.ok(seen.some((u) => u.endsWith("/about")), "about page fetched from root");
  assert.match(company.variables.company_signal, /Hiring|Funding|Tech stack|Expansion|Leadership/);
  const contact = await deps.one(env, `SELECT custom FROM contacts WHERE id='c1'`);
  const custom = JSON.parse(contact.custom);
  assert.equal(custom.company_domain, "acme-widgets.com");
  assert.ok(custom.company_signal);
  assert.equal(custom.sales_intel_source, "website");
  const vars = await call("GET", "/api/sales-intel/variables?domain=acme-widgets.com");
  assert.equal(vars.body.data.is_simulated, false);
  assert.ok(vars.body.data.placeholders["{{company_signal}}"]);
  const catalog = await call("GET", "/api/sales-intel/variables");
  assert.ok(catalog.body.data.variables.some((v) => v.placeholder === "{{company_summary}}"));
});

test("robots disallow and redirect to private host are refused", async () => {
  const blocked = siteFetch("User-agent: WarmblyBot\nDisallow: /\n");
  const a = await setup(blocked.fetchImpl);
  const created = await a.call("POST", "/api/sales-intel/companies",
    { website: "acme-widgets.com", run: true, sources: ["website"] });
  assert.equal(created.body.data.run.ok, false);
  assert.match(created.body.data.run.error, /robots/i);
  assert.equal(created.body.data.company.signals.length, 0);

  const redirecting = async (url) => {
    if (String(url).endsWith("/robots.txt")) return htmlResponse("User-agent: *\nAllow: /\n", { type: "text/plain" });
    return htmlResponse("", { status: 302, location: "https://169.254.169.254/latest/meta-data/" });
  };
  const b = await setup(redirecting);
  const second = await b.call("POST", "/api/sales-intel/companies",
    { website: "acme-widgets.com", run: true, sources: ["website"] });
  assert.equal(second.body.data.run.ok, false);
  assert.match(second.body.data.run.error, /redirected to an address that cannot be fetched/i);
});

test("provider is gated without keys and reused from enrichment settings with keys", async () => {
  const { fetchImpl } = siteFetch();
  const calls = [];
  const combined = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith("https://api.provider.example")) {
      return htmlResponse(JSON.stringify({
        company: { name: "Acme Widgets Inc", industry: "Logistics", employee_count: 240,
          city: "Austin", country: "US", description: "Provider description of Acme." },
        signals: [{ kind: "funding", label: "Series A announced", detail: "Provider saw a Series A.", confidence: 0.9 }],
        people: [{ name: "Jane Roe", email: "jane@acme-widgets.com", title: "VP Sales" }],
      }), { type: "application/json" });
    }
    return fetchImpl(url, init);
  };
  const { env, deps, call } = await setup(combined);
  const gated = await call("POST", "/api/sales-intel/companies",
    { website: "acme-widgets.com", run: true, sources: ["provider"] });
  assert.equal(gated.body.data.run.gated, true);
  assert.match(gated.body.data.run.error, /Connect a data provider/);
  const companyId = gated.body.data.company.id;

  const cfg = JSON.stringify({ base_url: "https://api.provider.example", api_key: "secret-key-123" });
  await deps.run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at)
    VALUES ('org1','enrich_provider_generic',?,NULL,?)`,
    await deps.encryptCredential(cfg), new Date().toISOString());
  const status = await call("GET", "/api/sales-intel/providers");
  const generic = status.body.data.providers.find((p) => p.name === "generic");
  assert.equal(generic.configured, true);
  assert.equal(generic.config_source, "enrichment");
  assert.ok(!JSON.stringify(status.body).includes("secret-key-123"), "keys are never returned");

  const ran = await call("POST", "/api/sales-intel/companies/" + companyId + "/run", {});
  assert.equal(ran.body.data.ok, true);
  assert.equal(ran.body.data.company.data_source, "provider+website");
  assert.equal(ran.body.data.company.industry, "Logistics");
  assert.equal(ran.body.data.company.employees, "240");
  const providerSignal = ran.body.data.company.signals.find((s) => s.source === "provider");
  assert.equal(providerSignal.kind, "funding");
  assert.equal(ran.body.data.company.contacts.length, 1);
  assert.equal(ran.body.data.company.contacts[0].source_label, "Provider data");
  const providerCall = calls.find((c) => c.url.startsWith("https://api.provider.example"));
  assert.equal(providerCall.url, "https://api.provider.example/company-intel");
  assert.equal(providerCall.init.headers.Authorization, "Bearer secret-key-123");
});

test("sample requires explicit confirmation and stays labelled", async () => {
  const { fetchImpl } = siteFetch();
  const { call } = await setup(fetchImpl);
  const refused = await call("POST", "/api/sales-intel/sample", {});
  assert.equal(refused.status, 400);
  const made = await call("POST", "/api/sales-intel/sample", { sample: true, company_name: "Demo Co" });
  assert.equal(made.status, 201);
  assert.equal(made.body.data.company.is_simulated, true);
  assert.equal(made.body.data.company.source_label, "Simulated sample");
  assert.equal(made.body.data.company.domain, "demo-co.example");
  const run = await call("POST",
    "/api/sales-intel/companies/" + made.body.data.company.id + "/run", {});
  assert.equal(run.status, 409, "live intel never runs on a sample");
  const vars = await call("GET", "/api/sales-intel/variables?domain=demo-co.example");
  assert.equal(vars.body.data.is_simulated, true);
  assert.equal(vars.body.data.variables.intel_source, "Simulated sample");
});

test("org scoping, write guard, contact intel, and delete", async () => {
  const { fetchImpl } = siteFetch();
  const { call } = await setup(fetchImpl);
  const created = await call("POST", "/api/sales-intel/companies", { website: "acme-widgets.com" });
  const id = created.body.data.company.id;
  const other = await call("GET", "/api/sales-intel/companies/" + id, undefined,
    { org_id: "org2", user_id: "u2", role: "admin" });
  assert.equal(other.status, 404);
  const readOnly = await call("POST", "/api/sales-intel/companies", { website: "other.com" },
    { org_id: "org1", user_id: "u1", role: "admin", access_level: "read" });
  assert.equal(readOnly.status, 403);
  const contact = await call("POST", "/api/sales-intel/companies/" + id + "/contacts",
    { name: "Jane Roe", email: "jane@acme-widgets.com", title: "VP Sales" });
  assert.equal(contact.status, 201);
  assert.equal(contact.body.data.contact.data_source, "manual");
  const contactRun = await call("POST",
    "/api/sales-intel/contacts/" + contact.body.data.contact.id + "/run", {});
  assert.equal(contactRun.body.data.status, "gated", "no provider, nothing invented");
  const deleted = await call("DELETE", "/api/sales-intel/companies/" + id);
  assert.equal(deleted.body.data.deleted, true);
  const gone = await call("GET", "/api/sales-intel/companies/" + id);
  assert.equal(gone.status, 404);
});

test("module contract: ui section, openapi, no em dashes", async () => {
  const { fetchImpl } = siteFetch();
  const { mod } = await setup(fetchImpl);
  assert.ok(mod.tables.length >= 4);
  assert.deepEqual(mod.columns, {});
  assert.equal(typeof mod.routes, "function");
  assert.equal(typeof mod.cron, "function");
  assert.match(mod.ui, /registerSection\("sales-intel", "Sales Intel"/);
  assert.match(mod.ui, /Simulated sample/);
  assert.match(mod.ui, /Run intel/);
  assert.ok(!mod.ui.includes("—"), "no em dashes in UI");
  assert.ok(mod.openapi.some((e) => e.path === "/api/sales-intel/variables"));
  assert.ok(mod.openapi.every((e) => e.method && e.path && e.summary && e.tag));
});
