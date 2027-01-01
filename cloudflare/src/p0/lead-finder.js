// S30 — Lead Finder search UI/API (P2-2). Provider-pluggable search over a
// contracted/BYOK data provider; Warmbly holds no proprietary lead database.
// Credits debit only after a successful provider response with results.
import { failCode, requireRole, requireWrite, pageLimit } from "./shared.js";
import { debitCredits } from "./credits.js";
import { verifyEmailAddress } from "./verify.js";

export const LEAD_FINDER_TYPES = ["people", "company", "local", "creator"];
export const LEAD_FINDER_PROVIDERS = {
  generic: { label: "Generic HTTP provider", auth_header: "Authorization", auth_prefix: "Bearer ",
    gate: "Connect a lead data provider with its base URL and API key to search people, companies, local businesses, and creators." },
  apollo: { label: "Apollo-style provider", auth_header: "X-Api-Key", auth_prefix: "",
    gate: "Add your provider API key and base URL to enable Lead Finder search." },
  zoominfo: { label: "ZoomInfo-style provider", auth_header: "Authorization", auth_prefix: "Bearer ",
    gate: "Add your provider API key and base URL to enable Lead Finder search." },
  fixture: { label: "Fixture provider", auth_header: "Authorization", auth_prefix: "Bearer ",
    gate: "The fixture provider is only available in test environments." },
};
export const LEAD_FINDER_CREDIT_PER_RESULT = 1;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS lead_finder_saved_searches (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'generic', search_type TEXT NOT NULL DEFAULT 'people', filters TEXT, alert_enabled INTEGER NOT NULL DEFAULT 0, alert_cadence TEXT NOT NULL DEFAULT 'daily', last_run_at TEXT, last_result_count INTEGER, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS lead_finder_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, saved_search_id TEXT, provider TEXT NOT NULL, search_type TEXT NOT NULL, filters TEXT, status TEXT NOT NULL DEFAULT 'running', result_count INTEGER NOT NULL DEFAULT 0, credits REAL NOT NULL DEFAULT 0, error TEXT, created_by TEXT, created_at TEXT NOT NULL, completed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS lead_finder_results (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, run_id TEXT NOT NULL, search_type TEXT NOT NULL, email TEXT, first_name TEXT, last_name TEXT, title TEXT, company TEXT, domain TEXT, website TEXT, linkedin_url TEXT, location TEXT, intent TEXT, data TEXT, pushed_contact_id TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS lead_finder_credit_debits (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE, amount REAL NOT NULL, reason TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_lf_runs_org ON lead_finder_runs(org_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_lf_results_run ON lead_finder_results(run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_lf_saved_org ON lead_finder_saved_searches(org_id, created_at)`,
];

function parseJSON(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }
const FILTER_KEYS = ["query", "keywords", "job_titles", "seniorities", "industries", "company_size", "locations",
  "technologies", "revenue_range", "intent_topics", "intent", "category", "radius_km", "platform", "min_followers",
  "max_followers", "niche", "exclude_domains", "verified_email_only"];
export function normalizeFilters(input = {}) {
  const out = {};
  for (const k of FILTER_KEYS) if (input[k] !== undefined && input[k] !== "" && input[k] !== null) out[k] = input[k];
  return out;
}
export function normalizeResult(raw, type, isEmail) {
  const r = raw || {};
  const name = String(r.name || "").trim().split(/\s+/);
  const email = r.email || r.work_email || null;
  return {
    email: email && isEmail(email) ? String(email).toLowerCase() : null,
    first_name: r.first_name || name[0] || null,
    last_name: r.last_name || (name.length > 1 ? name.slice(1).join(" ") : null),
    title: r.title || r.job_title || null,
    company: r.company || r.company_name || r.organization || null,
    domain: r.domain || r.company_domain || null,
    website: r.website || r.company_website || null,
    linkedin_url: r.linkedin_url || r.linkedin || null,
    location: r.location || [r.city, r.state, r.country].filter(Boolean).join(", ") || null,
    intent: r.intent || (Array.isArray(r.intent_signals) ? r.intent_signals.join(", ") : r.intent_signals) || null,
    data: r,
  };
}
// Deterministic fixture rows, only reachable when the environment opts in.
export function fixtureResults(type, filters, limit) {
  const base = {
    people: [{ first_name: "Ada", last_name: "Fixture", email: "ada@fixture-company.test", title: "VP Sales", company: "Fixture Company", domain: "fixture-company.test", location: "Austin, TX", intent: "Hiring SDRs" },
      { first_name: "Ben", last_name: "Sample", email: "ben@sample-org.test", title: "Head of Growth", company: "Sample Org", domain: "sample-org.test", location: "Denver, CO", intent: "Evaluating outreach tools" }],
    company: [{ company: "Fixture Company", domain: "fixture-company.test", website: "https://fixture-company.test", location: "Austin, TX", intent: "Funding announced" }],
    local: [{ company: "Fixture Dental", domain: "fixturedental.test", website: "https://fixturedental.test", location: "Austin, TX" }],
    creator: [{ first_name: "Casey", last_name: "Creator", email: "casey@creator.test", title: "Creator", company: "Creator Channel", location: "Remote", intent: "Sponsorship inquiries open" }],
  }[type] || [];
  return base.slice(0, limit);
}

export function createLeadFinder(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, encryptCredential, isEmail, domainOf, clampInt } = deps;
  const fetchImpl = (...args) => (deps.fetchImpl || fetch)(...args);

  async function providerConfig(env, orgId, name) {
    const row = await one(env, `SELECT value_encrypted, value_plain FROM org_settings WHERE org_id=? AND key=?`,
      orgId, "lead_finder_provider_" + name).catch(() => null);
    if (!row) return null;
    if (row.value_encrypted && deps.v2 && deps.v2.decryptText) {
      try { return parseJSON(await deps.v2.decryptText(row.value_encrypted, env), null); } catch { return null; }
    }
    return parseJSON(row.value_plain, null);
  }
  const fixtureEnabled = (env) => env && (env.LEAD_FINDER_FIXTURE === "1" || env.LEAD_FINDER_FIXTURE === true);
  async function providerStatus(env, orgId) {
    const out = [];
    for (const [name, spec] of Object.entries(LEAD_FINDER_PROVIDERS)) {
      if (name === "fixture" && !fixtureEnabled(env)) continue;
      const cfg = await providerConfig(env, orgId, name);
      out.push({ name, label: spec.label, gate: spec.gate, base_url: cfg?.base_url || null,
        configured: name === "fixture" ? true : !!(cfg && cfg.api_key && cfg.base_url),
        credit_per_result: cfg?.credit_per_result ?? LEAD_FINDER_CREDIT_PER_RESULT });
    }
    return out;
  }
  async function callProvider(env, orgId, name, type, filters, limit) {
    const spec = LEAD_FINDER_PROVIDERS[name];
    if (!spec) return { ok: false, gated: true, error: "Unknown lead data provider." };
    if (name === "fixture") {
      if (!fixtureEnabled(env)) return { ok: false, gated: true, error: spec.gate };
      return { ok: true, results: fixtureResults(type, filters, limit), credit_per_result: LEAD_FINDER_CREDIT_PER_RESULT };
    }
    const cfg = await providerConfig(env, orgId, name);
    if (!cfg || !cfg.api_key || !cfg.base_url) return { ok: false, gated: true, error: spec.gate };
    const path = cfg.path || "/search";
    const url = String(cfg.base_url).replace(/\/$/, "") + (path.startsWith("/") ? path : "/" + path);
    let host; try { host = new URL(url).hostname; } catch { return { ok: false, error: "Provider base URL is not valid." }; }
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|::1)/i.test(host)) return { ok: false, error: "Provider base URL must be a public address." };
    const headers = { "Content-Type": "application/json", ...(cfg.headers || {}) };
    headers[spec.auth_header] = (cfg.auth_prefix ?? spec.auth_prefix) + cfg.api_key;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetchImpl(url, { method: "POST", headers, signal: ctrl.signal,
        body: JSON.stringify({ type, search_type: type, filters, limit, intent_signals: !!filters.intent || !!filters.intent_topics }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: "Provider returned HTTP " + res.status + ". No credits were charged." };
      const rows = Array.isArray(data) ? data : (data.results || data.people || data.companies || data.data || []);
      return { ok: true, results: rows.slice(0, limit), credit_per_result: cfg.credit_per_result ?? LEAD_FINDER_CREDIT_PER_RESULT,
        byok_bypass: !!cfg.byok_bypass };
    } catch (e) { return { ok: false, error: "Provider request failed: " + String(e.message || e).slice(0, 160) }; }
    finally { clearTimeout(timer); }
  }
  async function debit(env, orgId, runId, amount) {
    if (!amount || amount <= 0) return 0;
    const existing = await one(env, `SELECT id FROM lead_finder_credit_debits WHERE run_id=?`, runId);
    if (existing) return 0;
    await run(env, `INSERT INTO lead_finder_credit_debits (id, org_id, run_id, amount, reason, created_at) VALUES (?,?,?,?,?,?)`,
      uid(), orgId, runId, amount, "lead_finder_search", nowISO());
    try {
      const fn = deps.debitCredits || debitCredits;
      await fn(env, orgId, amount, "lead_finder_search", { ref: runId, source: "lead_finder" });
    } catch (e) {
      await run(env, `DELETE FROM lead_finder_credit_debits WHERE run_id=?`, runId).catch(() => {});
      throw e;
    }
    return amount;
  }
  async function runSearch(env, orgId, { provider, type, filters, limit, savedSearchId, userId }) {
    const runId = uid(), t = nowISO();
    await run(env, `INSERT INTO lead_finder_runs (id, org_id, saved_search_id, provider, search_type, filters, status, created_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, runId, orgId, savedSearchId || null, provider, type, JSON.stringify(filters), "running", userId || null, t);
    const found = await callProvider(env, orgId, provider, type, filters, limit);
    if (!found.ok) {
      await run(env, `UPDATE lead_finder_runs SET status=?, error=?, completed_at=? WHERE id=?`,
        found.gated ? "gated" : "failed", found.error, nowISO(), runId);
      return { run_id: runId, gated: !!found.gated, error: found.error, results: [] };
    }
    const results = found.results.map((r) => normalizeResult(r, type, isEmail));
    const cost = found.byok_bypass ? 0 : Math.round(results.length * (found.credit_per_result ?? LEAD_FINDER_CREDIT_PER_RESULT) * 100) / 100;
    let charged = 0;
    try { charged = await debit(env, orgId, runId, cost); }
    catch (e) {
      await run(env, `UPDATE lead_finder_runs SET status='failed', error=?, completed_at=? WHERE id=?`,
        "Insufficient credits for this search. No results were released.", nowISO(), runId);
      return { run_id: runId, error: "Insufficient credits for this search. Top up in Credits to continue.", status: 402, results: [] };
    }
    const stored = [];
    for (const r of results) {
      const id = uid();
      await run(env, `INSERT INTO lead_finder_results (id, org_id, run_id, search_type, email, first_name, last_name, title, company, domain, website, linkedin_url, location, intent, data, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, runId, type, r.email, r.first_name, r.last_name, r.title,
        r.company, r.domain || domainOf(r.email || "") || null, r.website, r.linkedin_url, r.location, r.intent,
        JSON.stringify(r.data || {}), nowISO());
      stored.push({ id, ...r, data: undefined });
    }
    await run(env, `UPDATE lead_finder_runs SET status='completed', result_count=?, credits=?, completed_at=? WHERE id=?`,
      stored.length, charged, nowISO(), runId);
    if (savedSearchId)
      await run(env, `UPDATE lead_finder_saved_searches SET last_run_at=?, last_result_count=?, updated_at=? WHERE id=? AND org_id=?`,
        nowISO(), stored.length, nowISO(), savedSearchId, orgId);
    await logActivity(env, orgId, "lead_finder_search", "lead_finder_run", runId,
      stored.length + " " + type + " results via " + provider + ", " + charged + " credits");
    return { run_id: runId, provider, search_type: type, filters, results: stored, credits_charged: charged };
  }
  const presentSaved = (s) => s && ({ ...s, filters: parseJSON(s.filters, {}), alert_enabled: !!s.alert_enabled });

  function guard(auth, write) {
    if (!auth) return failCode("Sign in required.", 401, "unauthorized");
    if (auth.role === "client" && write) return failCode("Client access cannot run Lead Finder searches.", 403, "client_read_only");
    if (write) { const w = requireWrite(auth); if (w) return w; }
    return null;
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[1] !== "lead-finder") return null;
    const method = req.method, orgId = auth?.org_id;
    const denied = guard(auth, method !== "GET"); if (denied) return denied;

    if (seg[2] === "providers") {
      if (method === "GET" && !seg[3]) return json({ providers: await providerStatus(env, orgId), types: LEAD_FINDER_TYPES });
      const name = seg[3];
      if (!LEAD_FINDER_PROVIDERS[name] || name === "fixture") return failCode("Unknown lead data provider.", 404, "not_found");
      const roleDenied = requireRole(auth, ["owner", "admin"]); if (roleDenied) return roleDenied;
      if (method === "PUT" || method === "POST") {
        const d = await bodyJSON(req);
        const existing = (await providerConfig(env, orgId, name)) || {};
        const cfg = { ...existing };
        for (const k of ["base_url", "path", "auth_prefix", "credit_per_result"]) if (d[k] !== undefined) cfg[k] = d[k];
        if (d.headers !== undefined) cfg.headers = d.headers;
        if (d.byok_bypass !== undefined) cfg.byok_bypass = !!d.byok_bypass;
        if (d.api_key) cfg.api_key = String(d.api_key);
        if (!encryptCredential) return failCode("Encryption is not configured, so provider keys cannot be stored.", 503, "encryption_not_configured");
        const encrypted = await encryptCredential(JSON.stringify(cfg), env);
        await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(org_id, key) DO UPDATE SET value_encrypted=excluded.value_encrypted, value_plain=NULL, updated_at=excluded.updated_at`,
          orgId, "lead_finder_provider_" + name, encrypted, null, nowISO());
        return json({ name, configured: !!(cfg.api_key && cfg.base_url) });
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM org_settings WHERE org_id=? AND key=?`, orgId, "lead_finder_provider_" + name);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[2] === "search" && method === "POST") {
      const d = await bodyJSON(req);
      const type = LEAD_FINDER_TYPES.includes(d.type || d.search_type) ? (d.type || d.search_type) : "people";
      const provider = d.provider || "generic";
      const filters = normalizeFilters(d.filters || d);
      const limit = clampInt(d.limit, 25, 1, 100);
      const outcome = await runSearch(env, orgId, { provider, type, filters, limit, userId: auth.user_id });
      if (outcome.gated) return failCode(outcome.error, 503, "provider_not_configured", { gate: provider, run_id: outcome.run_id });
      if (outcome.error) return failCode(outcome.error, outcome.status || 502, outcome.status === 402 ? "insufficient_credits" : "provider_error", { run_id: outcome.run_id });
      if (d.save_as) {
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO lead_finder_saved_searches (id, org_id, name, provider, search_type, filters, alert_enabled, last_run_at, last_result_count, created_by, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, String(d.save_as).slice(0, 160), provider, type, JSON.stringify(filters),
          d.alert_enabled ? 1 : 0, t, outcome.results.length, auth.user_id || null, t, t);
        outcome.saved_search_id = id;
      }
      return json(outcome);
    }

    if (seg[2] === "saved") {
      if (!seg[3]) {
        if (method === "GET") {
          const rows = await all(env, `SELECT * FROM lead_finder_saved_searches WHERE org_id=? ORDER BY created_at DESC LIMIT ?`, orgId, pageLimit(url, 50, 200));
          return json(rows.map(presentSaved));
        }
        if (method === "POST") {
          const d = await bodyJSON(req);
          if (!d.name) return failCode("Saved search name is required.");
          const type = LEAD_FINDER_TYPES.includes(d.search_type || d.type) ? (d.search_type || d.type) : "people";
          const id = uid(), t = nowISO();
          await run(env, `INSERT INTO lead_finder_saved_searches (id, org_id, name, provider, search_type, filters, alert_enabled, alert_cadence, created_by, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, String(d.name).slice(0, 160), d.provider || "generic", type,
            JSON.stringify(normalizeFilters(d.filters || d)), d.alert_enabled ? 1 : 0,
            d.alert_cadence === "weekly" ? "weekly" : "daily", auth.user_id || null, t, t);
          return json(presentSaved(await one(env, `SELECT * FROM lead_finder_saved_searches WHERE id=?`, id)), 201);
        }
        return failCode("Not found.", 404, "not_found");
      }
      const saved = await one(env, `SELECT * FROM lead_finder_saved_searches WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!saved) return failCode("Saved search not found.", 404, "not_found");
      if (seg[4] === "run" && method === "POST") {
        const d = await bodyJSON(req);
        const outcome = await runSearch(env, orgId, { provider: saved.provider, type: saved.search_type,
          filters: parseJSON(saved.filters, {}), limit: clampInt(d.limit, 25, 1, 100), savedSearchId: saved.id, userId: auth.user_id });
        if (outcome.gated) return failCode(outcome.error, 503, "provider_not_configured", { gate: saved.provider, run_id: outcome.run_id });
        if (outcome.error) return failCode(outcome.error, outcome.status || 502, "provider_error", { run_id: outcome.run_id });
        return json(outcome);
      }
      if (!seg[4] && method === "PATCH") {
        const d = await bodyJSON(req);
        await run(env, `UPDATE lead_finder_saved_searches SET name=?, filters=?, alert_enabled=?, alert_cadence=?, updated_at=? WHERE id=? AND org_id=?`,
          String(d.name || saved.name).slice(0, 160),
          d.filters === undefined ? saved.filters : JSON.stringify(normalizeFilters(d.filters)),
          d.alert_enabled === undefined ? saved.alert_enabled : (d.alert_enabled ? 1 : 0),
          d.alert_cadence === "weekly" ? "weekly" : d.alert_cadence === "daily" ? "daily" : saved.alert_cadence,
          nowISO(), saved.id, orgId);
        return json(presentSaved(await one(env, `SELECT * FROM lead_finder_saved_searches WHERE id=?`, saved.id)));
      }
      if (!seg[4] && method === "DELETE") {
        await run(env, `DELETE FROM lead_finder_saved_searches WHERE id=? AND org_id=?`, saved.id, orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[2] === "runs" && method === "GET") {
      if (seg[3]) {
        const runRow = await one(env, `SELECT * FROM lead_finder_runs WHERE id=? AND org_id=?`, seg[3], orgId);
        if (!runRow) return failCode("Search run not found.", 404, "not_found");
        const results = await all(env, `SELECT * FROM lead_finder_results WHERE run_id=? AND org_id=? ORDER BY created_at ASC LIMIT 500`, seg[3], orgId);
        return json({ ...runRow, filters: parseJSON(runRow.filters, {}), results: results.map((r) => ({ ...r, data: parseJSON(r.data, {}) })) });
      }
      return json(await all(env, `SELECT * FROM lead_finder_runs WHERE org_id=? ORDER BY created_at DESC LIMIT ?`, orgId, pageLimit(url, 50, 200)));
    }

    if (seg[2] === "enrich-to-campaign" && method === "POST") {
      const d = await bodyJSON(req);
      const ids = Array.isArray(d.result_ids) ? d.result_ids.slice(0, 500) : [];
      if (!ids.length) return failCode("Choose at least one result to add.");
      let targetListId = d.list_id || null;
      if (d.campaign_id) {
        const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, d.campaign_id, orgId);
        if (!campaign) return failCode("Campaign not found.", 404, "not_found");
        targetListId = targetListId || campaign.list_id;
        if (!targetListId) {
          targetListId = uid(); const t = nowISO();
          await run(env, `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
            targetListId, orgId, "Lead Finder results", "Added from Lead Finder", t, t);
          await run(env, `UPDATE campaigns SET list_id=?, updated_at=? WHERE id=? AND org_id=?`, targetListId, t, campaign.id, orgId);
        }
      }
      if (!targetListId) return failCode("Choose a campaign or a contact list.");
      const target = await one(env, `SELECT id FROM lists WHERE id=? AND org_id=?`, targetListId, orgId);
      if (!target) return failCode("Contact list not found.", 404, "not_found");
      let added = 0, skipped = 0;
      for (const id of ids) {
        const r = await one(env, `SELECT * FROM lead_finder_results WHERE id=? AND org_id=?`, id, orgId);
        if (!r || !r.email) { skipped++; continue; }
        const suppressed = await one(env, `SELECT id FROM suppressions WHERE org_id=? AND email=?`, orgId, r.email).catch(() => null);
        if (suppressed) { skipped++; continue; }
        if (d.verify) {
          try {
            const v = deps.verifyEmailAddress ? await deps.verifyEmailAddress(env, orgId, r.email) : await verifyEmailAddress(env, orgId, r.email);
            if (v && String(v.status || "").toLowerCase() === "invalid") { skipped++; continue; }
          } catch { /* verification failure never blocks the add */ }
        }
        let contact = await one(env, `SELECT id FROM contacts WHERE org_id=? AND email=?`, orgId, r.email);
        if (!contact) {
          const cid = uid(), t = nowISO();
          await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, custom, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`, cid, orgId, r.email, r.first_name, r.last_name, r.company, r.title, "active",
            JSON.stringify({ source: "lead_finder", intent: r.intent || undefined, linkedin_url: r.linkedin_url || undefined }), t, t);
          contact = { id: cid };
        }
        await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
          uid(), orgId, targetListId, contact.id, nowISO());
        await run(env, `UPDATE lead_finder_results SET pushed_contact_id=? WHERE id=? AND org_id=?`, contact.id, r.id, orgId);
        added++;
      }
      await logActivity(env, orgId, "lead_finder_pushed", "list", targetListId, added + " leads added, " + skipped + " skipped");
      return json({ added, skipped, list_id: targetListId });
    }
    return failCode("Not found.", 404, "not_found");
  }

  const ui = `<script>
window._lfResults = window._lfResults || [];
function viewLeadFinder() {
  loading("Lead Finder");
  Promise.all([safe(api("/api/lead-finder/providers"), { providers: [] }), safe(api("/api/lead-finder/saved"), [])]).then(function (r) {
    var providers = (r[0] && r[0].providers) || [], saved = r[1] || [];
    var provRows = providers.map(function (p) {
      return "<tr><td><span class=\\"strong\\">" + esc(p.label) + "</span></td><td>" + (p.configured ? badge("Connected", "badge-green") : badge("Needs key", "badge-amber")) + "</td>"
        + "<td class=\\"muted\\">" + esc(p.configured ? (p.base_url || "Ready") : p.gate) + "</td>"
        + "<td><button class=\\"btn-ghost\\" onclick=\\"lfConfigure(" + q(p.name) + "," + q(p.label) + ")\\">Configure</button></td></tr>";
    });
    var savedRows = saved.map(function (s) {
      return "<tr><td><span class=\\"strong\\">" + esc(s.name) + "</span></td><td>" + esc(s.search_type) + "</td>"
        + "<td>" + (s.alert_enabled ? badge("Alert " + s.alert_cadence, "badge-green") : badge("No alert", "badge-amber")) + "</td>"
        + "<td class=\\"muted\\">" + (s.last_run_at ? fmtDate(s.last_run_at) + " · " + esc(s.last_result_count || 0) + " results" : "Not run yet") + "</td>"
        + "<td><button class=\\"btn-ghost\\" onclick=\\"lfRunSaved(" + q(s.id) + ")\\">Run now</button> "
        + "<button class=\\"btn-ghost\\" onclick=\\"lfToggleAlert(" + q(s.id) + "," + (s.alert_enabled ? "false" : "true") + ")\\">" + (s.alert_enabled ? "Turn alert off" : "Turn alert on") + "</button> "
        + "<button class=\\"btn-ghost\\" onclick=\\"lfDeleteSaved(" + q(s.id) + "," + q(s.name) + ")\\">Delete</button></td></tr>";
    });
    var resultRows = (window._lfResults || []).map(function (x) {
      var who = [x.first_name, x.last_name].filter(Boolean).join(" ") || x.company || "Result";
      return "<tr><td><span class=\\"strong\\">" + esc(who) + "</span></td><td>" + esc(x.title || "") + "</td><td>" + esc(x.company || "") + "</td>"
        + "<td>" + esc(x.email || "No email returned") + "</td><td>" + esc(x.location || "") + "</td><td>" + esc(x.intent || "") + "</td>"
        + "<td>" + (x.email ? '<button class="btn-ghost" onclick="lfPushOne(' + q(x.id) + ')">Add to campaign</button>' : "") + "</td></tr>";
    });
    shell(head("Lead Finder", "Search people, companies, local businesses, and creators through your connected data provider. Credits are charged only for results returned.",
      '<button class="btn" onclick="lfSearch()">New search</button>')
      + "<h2>Data providers</h2>" + table(["Provider", "Status", "Detail", ""], provRows)
      + (resultRows.length ? "<h2>Latest results</h2>" + table(["Name", "Title", "Company", "Email", "Location", "Intent signal", ""], resultRows) : "")
      + "<h2>Saved searches and alerts</h2>" + table(["Search", "Type", "Alert", "Last run", "Actions"], savedRows));
  }).catch(function (e) { failView("Lead Finder", e); });
}
function lfConfigure(name, label) {
  openForm("Configure " + label, [{ name: "base_url", label: "Provider base URL", placeholder: "https://api.example.com" },
    { name: "path", label: "Search path", placeholder: "/search" },
    { name: "api_key", label: "API key", type: "password", help: "Stored encrypted and never shown again. Leave blank to keep the current key." },
    { name: "credit_per_result", label: "Credits per result", type: "number" }], function (d) {
    return api("/api/lead-finder/providers/" + name, { method: "PUT", body: d }).then(function () { toast(label + " settings saved.", "success"); });
  }, "Save provider");
}
function lfSearch() {
  openForm("Search Lead Finder", [
    { name: "type", label: "Search for", type: "select", options: [["people", "People"], ["company", "Companies"], ["local", "Local businesses"], ["creator", "Creators"]] },
    { name: "provider", label: "Provider", type: "select", options: [["generic", "Generic HTTP provider"], ["apollo", "Apollo-style provider"], ["zoominfo", "ZoomInfo-style provider"]] },
    { name: "query", label: "Keywords", placeholder: "VP Sales, SaaS" },
    { name: "job_titles", label: "Job titles", placeholder: "VP Sales, Head of Growth" },
    { name: "industries", label: "Industries", placeholder: "Software, Healthcare" },
    { name: "locations", label: "Locations", placeholder: "Austin, Texas" },
    { name: "intent_topics", label: "Intent topics", placeholder: "Hiring, evaluating outreach tools", help: "Intent signals come from your provider when it supports them." },
    { name: "limit", label: "Maximum results", type: "number", value: 25 },
    { name: "save_as", label: "Save this search as", placeholder: "Optional name" },
    { name: "alert_enabled", label: "Alert me to new results", type: "checkbox" }
  ], function (d) {
    var filters = {};
    ["query", "job_titles", "industries", "locations", "intent_topics"].forEach(function (k) { if (d[k]) filters[k] = d[k]; });
    if (d.intent_topics) filters.intent = true;
    return api("/api/lead-finder/search", { method: "POST", body: { type: d.type, provider: d.provider, filters: filters,
      limit: d.limit || 25, save_as: d.save_as || undefined, alert_enabled: !!d.alert_enabled } }).then(function (r) {
      window._lfResults = r.results || [];
      toast("Found " + window._lfResults.length + " results. " + (r.credits_charged || 0) + " credits charged.", "success");
    });
  }, "Search");
}
function lfRunSaved(id) {
  api("/api/lead-finder/saved/" + id + "/run", { method: "POST", body: {} }).then(function (r) {
    window._lfResults = r.results || [];
    toast("Found " + window._lfResults.length + " results.", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function lfToggleAlert(id, on) {
  api("/api/lead-finder/saved/" + id, { method: "PATCH", body: { alert_enabled: on } })
    .then(function () { toast(on ? "Alert turned on." : "Alert turned off.", "success"); render(); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function lfDeleteSaved(id, name) {
  confirmModal("Delete saved search?", "The saved search \\"" + name + "\\" and its alert will be removed. Past results stay in your runs.", "Delete search", function () {
    return api("/api/lead-finder/saved/" + id, { method: "DELETE" }).then(function () { toast("Saved search deleted.", "success"); render(); });
  });
}
function lfPushOne(id) {
  safe(api("/api/campaigns"), []).then(function (campaigns) {
    if (!campaigns.length) { toast("Create a campaign first, then add leads to it.", "error"); return; }
    openForm("Add to campaign", [{ name: "campaign_id", label: "Campaign", type: "select",
      options: campaigns.map(function (c) { return [c.id, c.name]; }) },
      { name: "verify", label: "Verify the email before adding", type: "checkbox" }], function (d) {
      return api("/api/lead-finder/enrich-to-campaign", { method: "POST", body: { result_ids: [id], campaign_id: d.campaign_id, verify: !!d.verify } })
        .then(function (r) { toast("Added " + r.added + " lead, skipped " + r.skipped + ".", "success"); });
    }, "Add lead");
  });
}
registerSection("lead-finder", "Lead Finder", viewLeadFinder);
</script>`;

  const openapi = [
    ["GET", "/api/lead-finder/providers", "Lead data provider registry and status"],
    ["PUT", "/api/lead-finder/providers/{name}", "Configure a lead data provider key"],
    ["DELETE", "/api/lead-finder/providers/{name}", "Remove a lead data provider key"],
    ["POST", "/api/lead-finder/search", "Search people, companies, local businesses, or creators"],
    ["GET", "/api/lead-finder/saved", "List saved searches and alerts"],
    ["POST", "/api/lead-finder/saved", "Save a search, optionally with an alert"],
    ["PATCH", "/api/lead-finder/saved/{id}", "Update a saved search or its alert"],
    ["DELETE", "/api/lead-finder/saved/{id}", "Delete a saved search"],
    ["POST", "/api/lead-finder/saved/{id}/run", "Run a saved search now"],
    ["GET", "/api/lead-finder/runs", "List Lead Finder search runs"],
    ["GET", "/api/lead-finder/runs/{id}", "Search run with stored results"],
    ["POST", "/api/lead-finder/enrich-to-campaign", "Add search results to a campaign or contact list"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Lead Finder" }));

  return { tables: TABLES, columns: {}, routes, publicRoutes: async () => null,
    queue: async (env, body) => {
      if (body && body.type === "lead_finder_saved_run" && body.saved_search_id) {
        const saved = await one(env, `SELECT * FROM lead_finder_saved_searches WHERE id=?`, body.saved_search_id).catch(() => null);
        if (saved) await runSearch(env, saved.org_id, { provider: saved.provider, type: saved.search_type,
          filters: parseJSON(saved.filters, {}), limit: 25, savedSearchId: saved.id });
        return true;
      }
      return false;
    },
    cron: async (env) => {
      const due = await all(env, `SELECT * FROM lead_finder_saved_searches WHERE alert_enabled=1 AND
        (last_run_at IS NULL OR last_run_at < ?) ORDER BY last_run_at ASC LIMIT 10`,
        new Date(Date.now() - 23 * 3600e3).toISOString()).catch(() => []);
      for (const saved of due) {
        if (saved.alert_cadence === "weekly" && saved.last_run_at &&
            Date.now() - Date.parse(saved.last_run_at) < 6.5 * 86400e3) continue;
        const outcome = await runSearch(env, saved.org_id, { provider: saved.provider, type: saved.search_type,
          filters: parseJSON(saved.filters, {}), limit: 25, savedSearchId: saved.id }).catch(() => null);
        if (outcome && outcome.results && outcome.results.length && deps.v2 && deps.v2.emit)
          await deps.v2.emit(env, saved.org_id, "lead_finder.alert", { saved_search_id: saved.id, result_count: outcome.results.length }).catch(() => {});
      }
    },
    hooks: {}, ui, openapi, runSearch };
}
