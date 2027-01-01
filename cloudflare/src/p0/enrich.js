// S21 — Prospect lists + enrichment waterfall (P1-2).
// Provider keys are BYOK, stored encrypted in org_settings, never returned.
// Credits debit only on a successful result; gated providers never debit.
import { failCode, ok, requireRole, requireWrite, pageLimit } from "./shared.js";

export const ENRICH_CREDIT_COSTS = { email_finder: 1, verify: 0.5, website_intel: 0.2, ai_prompt: 0.2, blank: 0 };

// Config shapes per provider. base_url/path/auth are overridable per workspace
// so an operator can point a named provider at their contracted endpoint.
export const PROVIDER_REGISTRY = {
  generic: { label: "Generic HTTP provider", kind: "http", auth_header: "Authorization", auth_prefix: "Bearer ",
    fields: ["base_url", "path", "method", "api_key", "result_path", "body_template", "headers"],
    gate: "Set a base URL and API key for the generic provider." },
  findymail: { label: "FindyMail", kind: "http", auth_header: "Authorization", auth_prefix: "Bearer ",
    fields: ["base_url", "path", "api_key", "result_path"], gate: "Add your FindyMail API key to enable email finding." },
  leadmagic: { label: "LeadMagic", kind: "http", auth_header: "X-API-Key", auth_prefix: "",
    fields: ["base_url", "path", "api_key", "result_path"], gate: "Add your LeadMagic API key to enable email finding." },
  prospeo: { label: "Prospeo", kind: "http", auth_header: "X-KEY", auth_prefix: "",
    fields: ["base_url", "path", "api_key", "result_path"], gate: "Add your Prospeo API key to enable email finding." },
  wiza: { label: "Wiza", kind: "http", auth_header: "Authorization", auth_prefix: "Bearer ",
    fields: ["base_url", "path", "api_key", "result_path"], gate: "Add your Wiza API key to enable email finding." },
  contactout: { label: "ContactOut", kind: "http", auth_header: "Authorization", auth_prefix: "Bearer ",
    fields: ["base_url", "path", "api_key", "result_path"], gate: "Add your ContactOut API key to enable email finding." },
  bettercontact: { label: "BetterContact", kind: "http", auth_header: "Authorization", auth_prefix: "Bearer ",
    fields: ["base_url", "path", "api_key", "result_path"], gate: "Add your BetterContact API key to enable email finding." },
};

const TABLES = [
  `CREATE TABLE IF NOT EXISTS prospect_folders (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS prospect_lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, folder_id TEXT, name TEXT NOT NULL, description TEXT, source TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS prospect_rows (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, email TEXT, first_name TEXT, last_name TEXT, company TEXT, domain TEXT, website TEXT, linkedin_url TEXT, title TEXT, data TEXT, verification_status TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS enrichment_columns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'blank', config TEXT, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS enrichment_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, column_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', total INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, succeeded INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, credits REAL NOT NULL DEFAULT 0, error TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS enrichment_run_rows (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, run_id TEXT NOT NULL, row_id TEXT NOT NULL, column_id TEXT, status TEXT NOT NULL DEFAULT 'pending', value TEXT, provider TEXT, credits REAL NOT NULL DEFAULT 0, attempts TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(run_id, row_id))`,
  `CREATE TABLE IF NOT EXISTS enrichment_values (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, row_id TEXT NOT NULL, column_id TEXT NOT NULL, value TEXT, provider TEXT, status TEXT NOT NULL DEFAULT 'done', updated_at TEXT NOT NULL, UNIQUE(row_id, column_id))`,
  `CREATE TABLE IF NOT EXISTS enrichment_credit_debits (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, run_row_id TEXT NOT NULL UNIQUE, amount REAL NOT NULL, reason TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_prospect_rows_list ON prospect_rows(org_id, list_id)`,
  `CREATE INDEX IF NOT EXISTS idx_enrich_runs_org ON enrichment_runs(org_id, created_at)`,
];
const COLUMNS = { lists: [["kind", "TEXT NOT NULL DEFAULT 'contacts'"], ["folder_id", "TEXT"]] };

function parseJSON(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }
export function parseCSV(text) {
  const rows = []; let row = [], cell = "", quoted = false;
  const src = String(text || "").replace(/\r\n/g, "\n");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}
export function robotsAllows(robotsText, path = "/") {
  // Minimal robots.txt evaluation for * and WarmblyBot groups.
  let applies = false, blocked = false, best = -1;
  for (const raw of String(robotsText || "").split("\n")) {
    const line = raw.split("#")[0].trim();
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase(), value = m[2].trim();
    if (key === "user-agent") applies = value === "*" || /warmbly/i.test(value);
    else if (applies && (key === "disallow" || key === "allow") && value) {
      const pattern = value.replace(/\*/g, ".*").replace(/\$$/, "$");
      let hit = false;
      try { hit = new RegExp("^" + pattern).test(path); } catch { hit = path.startsWith(value); }
      if (hit && value.length >= best) { best = value.length; blocked = key === "disallow"; }
    }
  }
  return !blocked;
}
export function extractWebsiteIntel(html, url) {
  const text = String(html || "");
  const pick = (re) => { const m = text.match(re); return m ? m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : ""; };
  const title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const description = pick(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']*)["']/i)
    || pick(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["'](?:description|og:description)["']/i);
  const headings = [...text.matchAll(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/gi)].slice(0, 8)
    .map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean);
  const body = text.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 4000);
  return { url, title, description, headings, excerpt: body.slice(0, 1200) };
}
function digPath(obj, path) {
  if (!path) return undefined;
  return String(path).split(".").reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}
function findEmailIn(value, isEmail) {
  if (typeof value === "string" && isEmail(value.trim())) return value.trim().toLowerCase();
  if (Array.isArray(value)) { for (const v of value) { const e = findEmailIn(v, isEmail); if (e) return e; } }
  if (value && typeof value === "object") {
    for (const k of ["email", "work_email", "found_email", "value"]) { const e = findEmailIn(value[k], isEmail); if (e) return e; }
    for (const v of Object.values(value)) { const e = findEmailIn(v, isEmail); if (e) return e; }
  }
  return null;
}
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|::1|\[::1\]|metadata\.)/i;
function isPrivateHost(host) {
  if (PRIVATE_HOST.test(host)) return true;
  const m = host.match(/^172\.(\d+)\./);
  return !!(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

export function createEnrich(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, encryptCredential,
    isEmail, domainOf, clampInt } = deps;
  const fetchImpl = (...args) => (deps.fetchImpl || fetch)(...args);
  const domainLastFetch = new Map();

  async function debit(env, orgId, amount, reason, runRowId) {
    if (!amount || amount <= 0) return 0;
    // Idempotent local record first: a replayed queue message cannot double-debit.
    const existing = await one(env, `SELECT id FROM enrichment_credit_debits WHERE run_row_id=?`, runRowId);
    if (existing) return 0;
    await run(env, `INSERT INTO enrichment_credit_debits (id, org_id, run_row_id, amount, reason, created_at) VALUES (?,?,?,?,?,?)`,
      uid(), orgId, runRowId, amount, reason, nowISO());
    try {
      if (deps.debitCredits) await deps.debitCredits(env, orgId, amount, reason, { ref: runRowId, source: "enrichment" });
      else {
        const mod = await import("./credits.js").catch(() => null);
        if (mod && mod.debitCredits) await mod.debitCredits(env, orgId, amount, reason, { ref: runRowId, source: "enrichment" });
      }
    } catch (e) {
      // Ledger refused (e.g. insufficient balance): roll back the local marker.
      await run(env, `DELETE FROM enrichment_credit_debits WHERE run_row_id=?`, runRowId).catch(() => {});
      throw e;
    }
    return amount;
  }
  async function verifyFound(env, orgId, email) {
    try {
      let result = null;
      if (deps.verifyEmailAddress) result = await deps.verifyEmailAddress(env, orgId, email);
      else {
        const mod = await import("./verify.js").catch(() => null);
        if (mod && mod.verifyEmailAddress) result = await mod.verifyEmailAddress(env, orgId, email);
      }
      if (result) return { ...result, status: String(result.status || "not_checked").toLowerCase() };
    } catch { /* verification failure never discards a found email */ }
    if (!isEmail(email)) return { status: "invalid" };
    const local = email.split("@")[0].toLowerCase();
    if (["info", "sales", "support", "admin", "hello", "contact"].includes(local)) return { status: "risky", reason: "role_address" };
    return { status: "not_checked", reason: "verification_provider_not_configured" };
  }
  async function providerConfig(env, orgId, name) {
    const row = await one(env, `SELECT value_encrypted, value_plain FROM org_settings WHERE org_id=? AND key=?`,
      orgId, "enrich_provider_" + name).catch(() => null);
    if (!row) return null;
    if (row.value_encrypted && deps.v2 && deps.v2.decryptText) {
      const plain = await deps.v2.decryptText(row.value_encrypted, env);
      return parseJSON(plain, null);
    }
    return parseJSON(row.value_plain, null);
  }
  async function callProvider(env, orgId, name, input) {
    const spec = PROVIDER_REGISTRY[name];
    if (!spec) return { ok: false, gated: true, error: "Unknown provider: " + name };
    const cfg = await providerConfig(env, orgId, name);
    if (!cfg || !cfg.api_key || !cfg.base_url) return { ok: false, gated: true, error: spec.gate };
    const path = cfg.path || "/find-email";
    const url = String(cfg.base_url).replace(/\/$/, "") + (path.startsWith("/") ? path : "/" + path);
    let host; try { host = new URL(url).hostname; } catch { return { ok: false, error: "Provider base URL is not valid." }; }
    if (isPrivateHost(host)) return { ok: false, error: "Provider base URL must be a public address." };
    const headers = { "Content-Type": "application/json", ...(cfg.headers || {}) };
    headers[spec.auth_header] = (cfg.auth_prefix ?? spec.auth_prefix) + cfg.api_key;
    let payload = { first_name: input.first_name || "", last_name: input.last_name || "",
      domain: input.domain || "", company: input.company || "", linkedin_url: input.linkedin_url || "" };
    if (cfg.body_template) {
      try {
        payload = JSON.parse(String(cfg.body_template).replace(/\{\{(\w+)\}\}/g, (_, k) => JSON.stringify(payload[k] || "").slice(1, -1)));
      } catch { return { ok: false, error: "Provider body template is not valid JSON." }; }
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetchImpl(url, { method: cfg.method || "POST", headers, body: JSON.stringify(payload), signal: ctrl.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: "Provider returned HTTP " + res.status };
      const email = findEmailIn(cfg.result_path ? digPath(data, cfg.result_path) : data, isEmail);
      return email ? { ok: true, email, byok_bypass: !!cfg.byok_bypass } : { ok: false, not_found: true, error: "No email found" };
    } catch (e) { return { ok: false, error: "Provider request failed: " + String(e.message || e).slice(0, 160) }; }
    finally { clearTimeout(timer); }
  }
  // Waterfall: providers in order, stop at the first hit. Exported for tests.
  async function runWaterfall(env, orgId, providers, input) {
    const attempts = [];
    for (const name of providers) {
      const result = await callProvider(env, orgId, name, input);
      attempts.push({ provider: name, ok: !!result.ok, gated: !!result.gated, error: result.error || null });
      if (result.ok) return { email: result.email, provider: name, attempts, byok_bypass: result.byok_bypass };
    }
    const gated = attempts.length > 0 && attempts.every((a) => a.gated);
    return { email: null, provider: null, attempts, gated,
      error: gated ? attempts[0].error : "No provider found an email for this prospect." };
  }
  async function websiteIntel(env, rawUrl) {
    let url;
    try { url = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : "https://" + rawUrl); }
    catch { return { ok: false, error: "Website address is not valid." }; }
    if (isPrivateHost(url.hostname)) return { ok: false, error: "That website address cannot be fetched." };
    const wait = 1000 - (Date.now() - (domainLastFetch.get(url.hostname) || 0));
    if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 1000)));
    domainLastFetch.set(url.hostname, Date.now());
    try {
      const robots = await fetchImpl(url.origin + "/robots.txt", { headers: { "User-Agent": "WarmblyBot/1.0" } })
        .then((r) => (r.ok ? r.text() : "")).catch(() => "");
      if (!robotsAllows(robots, url.pathname)) return { ok: false, error: "The site robots rules do not allow fetching this page." };
      const res = await fetchImpl(url.toString(), { headers: { "User-Agent": "WarmblyBot/1.0" }, redirect: "follow" });
      if (!res.ok) return { ok: false, error: "Website returned HTTP " + res.status };
      const html = (await res.text()).slice(0, 512000);
      const intel = extractWebsiteIntel(html, url.toString());
      if (!intel.title && !intel.excerpt) return { ok: false, error: "No readable content found on that page." };
      return { ok: true, intel };
    } catch (e) { return { ok: false, error: "Website fetch failed: " + String(e.message || e).slice(0, 160) }; }
  }
  async function aiPrompt(env, template, context) {
    const prompt = String(template || "").replace(/\{\{\s*([\w ]+)\s*\}\}/g, (_, k) => String(context[k.trim()] ?? ""));
    if (env.AI && env.AI.run) {
      try {
        const out = await env.AI.run(env.AI_MODEL || "@cf/ibm-granite/granite-4.0-h-micro",
          { messages: [{ role: "system", content: "Answer concisely using only the supplied prospect data." },
            { role: "user", content: prompt.slice(0, 6000) }] });
        const text = String(out?.response || out?.result?.response || "").trim();
        if (text) return { ok: true, value: text.slice(0, 4000), source: "workers_ai" };
      } catch { /* fall through to extractive fallback */ }
    }
    const filled = prompt.replace(/\s+/g, " ").trim();
    return filled ? { ok: true, value: filled.slice(0, 1000), source: "template_fallback" }
      : { ok: false, error: "AI prompt is empty." };
  }

  async function processRun(env, runId) {
    const job = await one(env, `SELECT * FROM enrichment_runs WHERE id=?`, runId);
    if (!job || job.status === "completed") return job;
    await run(env, `UPDATE enrichment_runs SET status='running', updated_at=? WHERE id=?`, nowISO(), runId);
    const column = job.column_id ? await one(env, `SELECT * FROM enrichment_columns WHERE id=? AND org_id=?`, job.column_id, job.org_id) : null;
    const config = parseJSON(column?.config, {});
    const pending = await all(env, `SELECT * FROM enrichment_run_rows WHERE run_id=? AND status='pending' ORDER BY created_at ASC`, runId);
    let done = job.done, succeeded = job.succeeded, failed = job.failed, credits = job.credits;
    for (const rr of pending) {
      const prospect = await one(env, `SELECT * FROM prospect_rows WHERE id=? AND org_id=?`, rr.row_id, job.org_id);
      let status = "failed", value = null, provider = null, error = null, attempts = null, cost = 0;
      try {
        if (!prospect) throw new Error("Prospect row no longer exists.");
        const data = parseJSON(prospect.data, {});
        if (job.kind === "blank") { status = "done"; value = ""; }
        else if (job.kind === "email_finder") {
          const providers = config.providers?.length ? config.providers : ["generic"];
          const input = { first_name: prospect.first_name, last_name: prospect.last_name,
            domain: prospect.domain || domainOf(prospect.email || "") || (prospect.website ? new URL(/^https?:/.test(prospect.website) ? prospect.website : "https://" + prospect.website).hostname.replace(/^www\./, "") : ""),
            company: prospect.company, linkedin_url: prospect.linkedin_url };
          const found = await runWaterfall(env, job.org_id, providers, input);
          attempts = found.attempts;
          if (found.email) {
            status = "done"; value = found.email; provider = found.provider;
            cost = found.byok_bypass ? 0 : ENRICH_CREDIT_COSTS.email_finder;
            const verification = await verifyFound(env, job.org_id, found.email);
            await run(env, `UPDATE prospect_rows SET email=?, verification_status=?, updated_at=? WHERE id=?`,
              found.email, verification.status || "not_checked", nowISO(), prospect.id);
          } else { status = found.gated ? "gated" : "not_found"; error = found.error; }
        } else if (job.kind === "website_intel") {
          const target = prospect.website || prospect.domain || data.website || "";
          if (!target) { status = "not_found"; error = "No website on this prospect."; }
          else {
            const intel = await websiteIntel(env, target);
            if (intel.ok) { status = "done"; value = JSON.stringify(intel.intel); cost = ENRICH_CREDIT_COSTS.website_intel; }
            else { status = "failed"; error = intel.error; }
          }
        } else if (job.kind === "ai_prompt") {
          const values = await all(env, `SELECT c.name, v.value FROM enrichment_values v JOIN enrichment_columns c ON c.id=v.column_id WHERE v.row_id=? AND v.org_id=?`, prospect.id, job.org_id);
          const context = { ...data, first_name: prospect.first_name || "", last_name: prospect.last_name || "",
            company: prospect.company || "", domain: prospect.domain || "", email: prospect.email || "", title: prospect.title || "" };
          for (const v of values) context[v.name] = v.value;
          const ai = await aiPrompt(env, config.prompt || "", context);
          if (ai.ok) { status = "done"; value = ai.value; provider = ai.source; cost = ENRICH_CREDIT_COSTS.ai_prompt; }
          else error = ai.error;
        } else error = "Unknown enrichment column type.";
        if (status === "done" && cost > 0) credits += await debit(env, job.org_id, cost, "enrichment_" + job.kind, rr.id);
      } catch (e) { status = "failed"; error = String(e.message || e).slice(0, 300); }
      await run(env, `UPDATE enrichment_run_rows SET status=?, value=?, provider=?, credits=?, attempts=?, error=?, updated_at=? WHERE id=?`,
        status, value, provider, status === "done" ? cost : 0, attempts ? JSON.stringify(attempts) : null, error, nowISO(), rr.id);
      if (status === "done" && job.column_id) {
        await run(env, `INSERT INTO enrichment_values (id, org_id, list_id, row_id, column_id, value, provider, status, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT(row_id, column_id) DO UPDATE SET value=excluded.value, provider=excluded.provider, status='done', updated_at=excluded.updated_at`,
          uid(), job.org_id, job.list_id, rr.row_id, job.column_id, value, provider, "done", nowISO());
      }
      done++; if (status === "done") succeeded++; else failed++;
      await run(env, `UPDATE enrichment_runs SET done=?, succeeded=?, failed=?, credits=?, updated_at=? WHERE id=?`,
        done, succeeded, failed, credits, nowISO(), runId);
    }
    await run(env, `UPDATE enrichment_runs SET status='completed', completed_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), runId);
    await logActivity(env, job.org_id, "enrichment_run_completed", "enrichment_run", runId,
      `${succeeded} succeeded, ${failed} did not, ${credits} credits`);
    return one(env, `SELECT * FROM enrichment_runs WHERE id=?`, runId);
  }

  function guard(auth, write) {
    if (!auth) return failCode("Sign in required.", 401, "unauthorized");
    if (auth.role === "client" && write) return failCode("Client access cannot change prospect lists.", 403, "client_read_only");
    if (write) { const w = requireWrite(auth); if (w) return w; }
    return null;
  }
  const presentList = (l) => ({ ...l, row_count: l.row_count ?? 0 });

  async function routes(req, env, url, seg, auth) {
    if (seg[1] !== "prospects") return null;
    const method = req.method, orgId = auth?.org_id;
    const write = method !== "GET";
    const denied = guard(auth, write); if (denied) return denied;

    if (seg[2] === "providers") {
      if (method === "GET" && !seg[3]) {
        const out = [];
        for (const [name, spec] of Object.entries(PROVIDER_REGISTRY)) {
          const cfg = await providerConfig(env, orgId, name);
          out.push({ name, label: spec.label, fields: spec.fields, gate: spec.gate,
            configured: !!(cfg && cfg.api_key && cfg.base_url), base_url: cfg?.base_url || null,
            path: cfg?.path || null, result_path: cfg?.result_path || null, byok_bypass: !!cfg?.byok_bypass });
        }
        return json({ providers: out, credit_costs: ENRICH_CREDIT_COSTS });
      }
      const name = seg[3];
      if (!PROVIDER_REGISTRY[name]) return failCode("Unknown provider.", 404, "not_found");
      const roleDenied = requireRole(auth, ["owner", "admin"]); if (roleDenied) return roleDenied;
      if (method === "PUT" || method === "POST") {
        const d = await bodyJSON(req);
        const existing = (await providerConfig(env, orgId, name)) || {};
        const cfg = { ...existing };
        for (const k of ["base_url", "path", "method", "result_path", "body_template", "auth_prefix"]) if (d[k] !== undefined) cfg[k] = d[k];
        if (d.headers !== undefined) cfg.headers = d.headers;
        if (d.byok_bypass !== undefined) cfg.byok_bypass = !!d.byok_bypass;
        if (d.api_key) cfg.api_key = String(d.api_key);
        const encrypted = encryptCredential ? await encryptCredential(JSON.stringify(cfg), env) : null;
        if (!encrypted) return failCode("Encryption is not configured, so provider keys cannot be stored.", 503, "encryption_not_configured");
        await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(org_id, key) DO UPDATE SET value_encrypted=excluded.value_encrypted, value_plain=NULL, updated_at=excluded.updated_at`,
          orgId, "enrich_provider_" + name, encrypted, null, nowISO());
        return json({ name, configured: !!(cfg.api_key && cfg.base_url) });
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM org_settings WHERE org_id=? AND key=?`, orgId, "enrich_provider_" + name);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[2] === "folders") {
      if (method === "GET") return json(await all(env, `SELECT * FROM prospect_folders WHERE org_id=? ORDER BY name`, orgId));
      if (method === "POST") {
        const d = await bodyJSON(req);
        if (!d.name) return failCode("Folder name is required.");
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO prospect_folders (id, org_id, name, created_at, updated_at) VALUES (?,?,?,?,?)`, id, orgId, String(d.name).slice(0, 120), t, t);
        return json({ id, name: d.name }, 201);
      }
      if (seg[3] && method === "PATCH") {
        const d = await bodyJSON(req);
        await run(env, `UPDATE prospect_folders SET name=?, updated_at=? WHERE id=? AND org_id=?`, String(d.name || "").slice(0, 120), nowISO(), seg[3], orgId);
        return json({ updated: true });
      }
      if (seg[3] && method === "DELETE") {
        await run(env, `UPDATE prospect_lists SET folder_id=NULL WHERE folder_id=? AND org_id=?`, seg[3], orgId);
        await run(env, `DELETE FROM prospect_folders WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[2] === "runs" && seg[3] && method === "GET") {
      const job = await one(env, `SELECT * FROM enrichment_runs WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!job) return failCode("Enrichment run not found.", 404, "not_found");
      const rows = await all(env, `SELECT * FROM enrichment_run_rows WHERE run_id=? AND org_id=? ORDER BY created_at ASC LIMIT 1000`, seg[3], orgId);
      return json({ ...job, progress: job.total ? Math.round((job.done / job.total) * 100) : 100,
        rows: rows.map((r) => ({ ...r, attempts: parseJSON(r.attempts, null) })) });
    }
    if (seg[2] === "find" && method === "POST") {
      const d = await bodyJSON(req);
      const providers = Array.isArray(d.providers) && d.providers.length ? d.providers : ["generic"];
      const found = await runWaterfall(env, orgId, providers, d);
      if (!found.email) return json({ found: false, gated: !!found.gated, error: found.error, attempts: found.attempts });
      const verification = await verifyFound(env, orgId, found.email);
      return json({ found: true, email: found.email, provider: found.provider, attempts: found.attempts, verification });
    }

    if (seg[2] !== "lists") return failCode("Not found.", 404, "not_found");
    if (!seg[3]) {
      if (method === "GET") {
        const rows = await all(env, `SELECT l.*, (SELECT COUNT(*) FROM prospect_rows r WHERE r.list_id=l.id AND r.org_id=l.org_id) AS row_count
          FROM prospect_lists l WHERE l.org_id=? ORDER BY l.created_at DESC`, orgId);
        return json(rows.map(presentList));
      }
      if (method === "POST") {
        const d = await bodyJSON(req);
        if (!d.name) return failCode("List name is required.");
        if (d.folder_id && !(await one(env, `SELECT id FROM prospect_folders WHERE id=? AND org_id=?`, d.folder_id, orgId)))
          return failCode("Folder not found.", 404, "not_found");
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO prospect_lists (id, org_id, folder_id, name, description, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
          id, orgId, d.folder_id || null, String(d.name).slice(0, 160), d.description || null, d.source || "manual", t, t);
        return json({ id, name: d.name, folder_id: d.folder_id || null }, 201);
      }
      return failCode("Not found.", 404, "not_found");
    }
    const list = await one(env, `SELECT * FROM prospect_lists WHERE id=? AND org_id=?`, seg[3], orgId);
    if (!list) return failCode("Prospect list not found.", 404, "not_found");
    if (!seg[4]) {
      if (method === "GET") {
        const limit = pageLimit(url, 100, 1000);
        const rows = await all(env, `SELECT * FROM prospect_rows WHERE list_id=? AND org_id=? ORDER BY created_at ASC LIMIT ?`, list.id, orgId, limit);
        const columns = await all(env, `SELECT * FROM enrichment_columns WHERE list_id=? AND org_id=? ORDER BY position ASC, created_at ASC`, list.id, orgId);
        const values = await all(env, `SELECT * FROM enrichment_values WHERE list_id=? AND org_id=?`, list.id, orgId);
        const byRow = {};
        for (const v of values) (byRow[v.row_id] ||= {})[v.column_id] = v.value;
        return json({ ...list, columns: columns.map((c) => ({ ...c, config: parseJSON(c.config, {}) })),
          rows: rows.map((r) => ({ ...r, data: parseJSON(r.data, {}), values: byRow[r.id] || {} })) });
      }
      if (method === "PATCH") {
        const d = await bodyJSON(req);
        await run(env, `UPDATE prospect_lists SET name=?, description=?, folder_id=?, updated_at=? WHERE id=? AND org_id=?`,
          String(d.name || list.name).slice(0, 160), d.description ?? list.description,
          d.folder_id === undefined ? list.folder_id : d.folder_id, nowISO(), list.id, orgId);
        return json({ updated: true });
      }
      if (method === "DELETE") {
        for (const t of ["enrichment_values", "enrichment_columns", "prospect_rows"])
          await run(env, `DELETE FROM ${t} WHERE list_id=? AND org_id=?`, list.id, orgId);
        await run(env, `DELETE FROM prospect_lists WHERE id=? AND org_id=?`, list.id, orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[4] === "rows") {
      if (method === "POST" && !seg[5]) {
        const d = await bodyJSON(req);
        const items = Array.isArray(d.rows) ? d.rows : [d];
        let added = 0;
        for (const item of items.slice(0, 5000)) {
          const t = nowISO();
          await run(env, `INSERT INTO prospect_rows (id, org_id, list_id, email, first_name, last_name, company, domain, website, linkedin_url, title, data, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, uid(), orgId, list.id,
            item.email && isEmail(item.email) ? item.email.toLowerCase() : null,
            item.first_name || null, item.last_name || null, item.company || null,
            item.domain || domainOf(item.email || "") || null, item.website || null,
            item.linkedin_url || null, item.title || null, JSON.stringify(item.data || item), t, t);
          added++;
        }
        return json({ added }, 201);
      }
      if (seg[5] && method === "PATCH") {
        const d = await bodyJSON(req);
        const row = await one(env, `SELECT * FROM prospect_rows WHERE id=? AND list_id=? AND org_id=?`, seg[5], list.id, orgId);
        if (!row) return failCode("Prospect not found.", 404, "not_found");
        await run(env, `UPDATE prospect_rows SET email=?, first_name=?, last_name=?, company=?, domain=?, website=?, linkedin_url=?, title=?, updated_at=? WHERE id=?`,
          d.email === undefined ? row.email : (isEmail(d.email) ? d.email.toLowerCase() : null),
          d.first_name ?? row.first_name, d.last_name ?? row.last_name, d.company ?? row.company,
          d.domain ?? row.domain, d.website ?? row.website, d.linkedin_url ?? row.linkedin_url,
          d.title ?? row.title, nowISO(), row.id);
        return json({ updated: true });
      }
      if (seg[5] && method === "DELETE") {
        await run(env, `DELETE FROM prospect_rows WHERE id=? AND list_id=? AND org_id=?`, seg[5], list.id, orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[4] === "import" && method === "POST") {
      const d = await bodyJSON(req);
      const parsed = parseCSV(d.csv || "");
      if (parsed.length < 2) return failCode("CSV needs a header row and at least one prospect row.");
      const headers = parsed[0].map((h) => String(h).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_"));
      let added = 0, skipped = 0;
      for (const cells of parsed.slice(1, 10001)) {
        const item = {};
        headers.forEach((h, i) => { item[h] = (cells[i] || "").trim(); });
        if (!item.email && !item.first_name && !item.company && !item.linkedin_url) { skipped++; continue; }
        const t = nowISO();
        await run(env, `INSERT INTO prospect_rows (id, org_id, list_id, email, first_name, last_name, company, domain, website, linkedin_url, title, data, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, uid(), orgId, list.id,
          item.email && isEmail(item.email) ? item.email.toLowerCase() : null,
          item.first_name || null, item.last_name || null, item.company || null,
          item.domain || domainOf(item.email || "") || null, item.website || item.company_website || null,
          item.linkedin_url || item.linkedin || null, item.title || item.job_title || null,
          JSON.stringify(item), t, t);
        added++;
      }
      return json({ added, skipped }, 201);
    }
    if (seg[4] === "columns") {
      if (method === "GET") return json(await all(env, `SELECT * FROM enrichment_columns WHERE list_id=? AND org_id=? ORDER BY position`, list.id, orgId));
      if (method === "POST" && !seg[5]) {
        const d = await bodyJSON(req);
        const kind = ["blank", "email_finder", "website_intel", "ai_prompt"].includes(d.kind) ? d.kind : null;
        if (!d.name || !kind) return failCode("Column name and a valid column type are required.");
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO enrichment_columns (id, org_id, list_id, name, kind, config, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
          id, orgId, list.id, String(d.name).slice(0, 120), kind, JSON.stringify(d.config || {}),
          clampInt(d.position, 0, 0, 1000), t, t);
        return json({ id, name: d.name, kind, credit_cost: ENRICH_CREDIT_COSTS[kind] }, 201);
      }
      if (seg[5] && method === "PATCH") {
        const d = await bodyJSON(req);
        const col = await one(env, `SELECT * FROM enrichment_columns WHERE id=? AND list_id=? AND org_id=?`, seg[5], list.id, orgId);
        if (!col) return failCode("Column not found.", 404, "not_found");
        await run(env, `UPDATE enrichment_columns SET name=?, config=?, position=?, updated_at=? WHERE id=?`,
          String(d.name || col.name).slice(0, 120),
          d.config === undefined ? col.config : JSON.stringify(d.config),
          d.position === undefined ? col.position : clampInt(d.position, col.position, 0, 1000), nowISO(), col.id);
        return json({ updated: true });
      }
      if (seg[5] && method === "DELETE") {
        await run(env, `DELETE FROM enrichment_values WHERE column_id=? AND org_id=?`, seg[5], orgId);
        await run(env, `DELETE FROM enrichment_columns WHERE id=? AND list_id=? AND org_id=?`, seg[5], list.id, orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[4] === "enrich" && method === "POST") {
      const d = await bodyJSON(req);
      const column = d.column_id
        ? await one(env, `SELECT * FROM enrichment_columns WHERE id=? AND list_id=? AND org_id=?`, d.column_id, list.id, orgId) : null;
      if (d.column_id && !column) return failCode("Column not found.", 404, "not_found");
      const kind = column ? column.kind : d.kind;
      if (!ENRICH_CREDIT_COSTS.hasOwnProperty(kind)) return failCode("Choose a valid enrichment column type.");
      let rows = await all(env, `SELECT id FROM prospect_rows WHERE list_id=? AND org_id=? ORDER BY created_at ASC`, list.id, orgId);
      if (Array.isArray(d.row_ids) && d.row_ids.length) rows = rows.filter((r) => d.row_ids.includes(r.id));
      if (!rows.length) return failCode("This list has no prospects to enrich yet.");
      const runId = uid(), t = nowISO();
      await run(env, `INSERT INTO enrichment_runs (id, org_id, list_id, column_id, kind, status, total, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        runId, orgId, list.id, column?.id || null, kind, "queued", rows.length, auth.user_id || null, t, t);
      for (const r of rows)
        await run(env, `INSERT INTO enrichment_run_rows (id, org_id, run_id, row_id, column_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
          uid(), orgId, runId, r.id, column?.id || null, "pending", t, t);
      let queued = false;
      if (env.JOBS && env.JOBS.send && !d.inline) {
        try { await env.JOBS.send({ type: "enrichment_run", run_id: runId, org_id: orgId }); queued = true; } catch { queued = false; }
      }
      const job = queued ? await one(env, `SELECT * FROM enrichment_runs WHERE id=?`, runId) : await processRun(env, runId);
      return json({ ...job, queued }, 202);
    }
    if (seg[4] === "runs" && method === "GET") {
      return json(await all(env, `SELECT * FROM enrichment_runs WHERE list_id=? AND org_id=? ORDER BY created_at DESC LIMIT 50`, list.id, orgId));
    }
    if (seg[4] === "push-to-campaign" && method === "POST") {
      const d = await bodyJSON(req);
      let targetListId = d.list_id || null;
      if (d.campaign_id) {
        const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, d.campaign_id, orgId);
        if (!campaign) return failCode("Campaign not found.", 404, "not_found");
        targetListId = targetListId || campaign.list_id;
        if (!targetListId) {
          targetListId = uid(); const t = nowISO();
          await run(env, `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
            targetListId, orgId, list.name + " prospects", "Pushed from prospect list", t, t);
          await run(env, `UPDATE campaigns SET list_id=?, updated_at=? WHERE id=? AND org_id=?`, targetListId, t, campaign.id, orgId);
        }
      }
      if (!targetListId) return failCode("Choose a campaign or a contact list to push prospects into.");
      const target = await one(env, `SELECT id FROM lists WHERE id=? AND org_id=?`, targetListId, orgId);
      if (!target) return failCode("Contact list not found.", 404, "not_found");
      const prospects = await all(env, `SELECT * FROM prospect_rows WHERE list_id=? AND org_id=? AND email IS NOT NULL`, list.id, orgId);
      let pushed = 0, skipped = 0;
      for (const p of prospects) {
        if (d.only_verified && p.verification_status !== "valid") { skipped++; continue; }
        const suppressed = await one(env, `SELECT id FROM suppressions WHERE org_id=? AND email=?`, orgId, p.email);
        if (suppressed) { skipped++; continue; }
        let contact = await one(env, `SELECT id FROM contacts WHERE org_id=? AND email=?`, orgId, p.email);
        if (!contact) {
          const cid = uid(), t = nowISO();
          await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, custom, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`, cid, orgId, p.email, p.first_name, p.last_name, p.company, p.title,
            "active", JSON.stringify({ prospect_list_id: list.id, linkedin_url: p.linkedin_url || undefined }), t, t);
          contact = { id: cid };
        }
        await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
          uid(), orgId, targetListId, contact.id, nowISO());
        pushed++;
      }
      await logActivity(env, orgId, "prospects_pushed", "prospect_list", list.id, `${pushed} prospects pushed, ${skipped} skipped`);
      return json({ pushed, skipped, list_id: targetListId });
    }
    return failCode("Not found.", 404, "not_found");
  }

  const ui = `<script>
window._prospectLists = [];
window._prospectProviders = [];
window._prospectSearch = "";
window._prospectChecked = {};
window._prospectDetail = null;
window._prospectRowChecked = {};
function filteredProspectLists() {
  var needle = window._prospectSearch.toLowerCase();
  return window._prospectLists.filter(function (l) {
    if (!needle) return true;
    var hay = [l.name, l.description, l.source].join(" ").toLowerCase();
    return hay.indexOf(needle) >= 0;
  });
}
function viewProspects() {
  loading("Prospects");
  Promise.all([safe(api("/api/prospects/lists"), []), safe(api("/api/prospects/providers"), { providers: [] })]).then(function (r) {
    var lists = r[0] || [], providers = (r[1] && r[1].providers) || [];
    window._prospectLists = lists;
    window._prospectProviders = providers;
    var total = lists.reduce(function (n, l) { return n + (Number(l.row_count) || 0); }, 0);
    var withRows = lists.filter(function (l) { return (Number(l.row_count) || 0) > 0; }).length;
    var connected = providers.filter(function (p) { return p.configured; }).length;
    var provRows = providers.map(function (p) {
      return '<tr><td><span class="strong">' + esc(p.label) + "</span></td><td>"
        + (p.configured ? badge("Connected", "badge-green") : badge("Needs key", "badge-amber")) + "</td>"
        + '<td class="muted">' + esc(p.configured ? (p.base_url || "") : p.gate) + "</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="configureProvider(' + q(p.name) + "," + q(p.label) + ')">Configure</button></td></tr>';
    });
    shell(head("Prospects", "Build prospect lists, find emails with a provider waterfall, and push verified people into campaigns.",
      '<button class="btn" onclick="newProspectList()">New prospect list</button><button class="btn-ghost" onclick="go(' + q("contacts") + ')">Import contacts instead</button>')
      + kpiRow([
        kpiCard("Prospect lists", lists.length, withRows + " lists have prospects", ""),
        kpiCard("Total prospects", total, lists.length ? "Average " + Math.round(total / lists.length) + " per list" : "Import a CSV to get started", "blue"),
        kpiCard("Finder providers", connected + " of " + providers.length, "Connected for the email waterfall", connected ? "green" : "amber"),
        kpiCard("Credit costs", "1 / 0.2", "Email find 1 credit · website summary and AI column 0.2 each, charged only on a result", "rose")
      ])
      + '<div class="toolbar">' + searchBox("prospect-search", "Search prospect lists", window._prospectSearch, "prospectSearchInput(this)", "clearProspectSearch()")
      + '<span class="result-count" id="prospect-count"></span></div>'
      + '<div id="prospect-chips"></div><div id="prospect-bulk"></div><div id="prospect-results"></div>'
      + '<div class="card"><h2>Email finder providers</h2><p class="muted" style="margin:0">Providers run in the order you choose on a column and stop at the first email found. '
      + "Credits are charged only when a result is found: find 1, website summary 0.2, AI column 0.2. Browsing and importing stay available even at zero credits.</p></div>"
      + (provRows.length ? table(["Provider", "Status", "Detail", "Actions"], provRows)
          : emptyState("No finder providers", "Connect a provider to run email-finder waterfall columns on your prospect lists.", "")));
    paintProspects();
  }).catch(function (e) { failView("Prospects", e); });
}
function prospectSearchInput(node) {
  window._prospectSearch = String(node.value || "").trim();
  paintProspects();
}
function clearProspectSearch() {
  window._prospectSearch = "";
  var node = el("prospect-search");
  if (node) node.value = "";
  paintProspects();
}
function prospectToggle(id, box) {
  window._prospectChecked[id] = !!box.checked;
  paintProspectBulk();
}
function prospectToggleAll(box) {
  filteredProspectLists().forEach(function (l) { window._prospectChecked[l.id] = !!box.checked; });
  paintProspects();
}
function clearProspectSelection() {
  window._prospectChecked = {};
  paintProspects();
}
function paintProspectBulk() {
  var node = el("prospect-bulk");
  if (!node) return;
  var ids = selectedIds(window._prospectChecked);
  node.innerHTML = bulkBar(ids.length, ids.length === 1 ? "list" : "lists",
    '<button class="btn-ghost btn-sm" onclick="exportProspectLists()">Export CSV</button>'
    + '<button class="btn-danger btn-sm" onclick="bulkDeleteProspectLists()">Delete lists</button>',
    "clearProspectSelection()");
}
function paintProspects() {
  var results = el("prospect-results");
  if (!results) return;
  var lists = filteredProspectLists();
  var count = el("prospect-count");
  if (count) count.textContent = "Showing " + lists.length + " of " + window._prospectLists.length + " lists";
  var chips = [];
  if (window._prospectSearch) chips.push({ label: "Search: " + window._prospectSearch, clear: "clearProspectSearch()" });
  el("prospect-chips").innerHTML = filterChips(chips, "clearProspectSearch()");
  paintProspectBulk();
  if (!window._prospectLists.length) {
    results.innerHTML = emptyState("No prospect lists yet", "Create a list, import a CSV of names and companies, then enrich it with email-finder, website and AI columns before pushing verified people into a campaign.",
      '<button class="btn" onclick="newProspectList()">New prospect list</button>');
    return;
  }
  if (!lists.length) {
    results.innerHTML = emptyState("No lists match", "No prospect list matches your search. Clear it to see every list again.",
      '<button class="btn-ghost" onclick="clearProspectSearch()">Clear search</button>');
    return;
  }
  var allChecked = lists.every(function (l) { return window._prospectChecked[l.id]; });
  var rows = lists.map(function (l) {
    return '<tr><td class="check-cell"><input type="checkbox" aria-label="Select list ' + esc(l.name) + '"'
      + (window._prospectChecked[l.id] ? " checked" : "") + ' onchange="prospectToggle(' + q(l.id) + ',this)"></td>'
      + '<td><span class="strong">' + esc(l.name) + '</span><div class="muted">' + esc(l.description || "") + "</div></td>"
      + "<td>" + (l.row_count || 0) + ' prospects</td>'
      + "<td>" + badge(String(l.source || "manual").replace(/_/g, " "), "badge-gray") + "</td>"
      + '<td class="muted">' + fmtDate(l.created_at) + "</td>"
      + '<td><div class="row-tight"><button class="btn btn-sm" onclick="openProspectList(' + q(l.id) + ')">Open</button>'
      + '<button class="btn-ghost btn-sm" onclick="importProspects(' + q(l.id) + ')">Import CSV</button>'
      + '<button class="btn-ghost btn-sm" onclick="addEnrichColumn(' + q(l.id) + ')">Add column</button>'
      + '<button class="btn-ghost btn-sm" onclick="pushProspects(' + q(l.id) + ')">Push to campaign</button>'
      + '<button class="btn-ghost btn-sm" onclick="renameProspectList(' + q(l.id) + ')">Rename</button>'
      + '<button class="btn-danger btn-sm" onclick="deleteProspectList(' + q(l.id) + ')">Delete</button></div></td></tr>';
  });
  results.innerHTML = '<div class="table-wrap"><table><thead><tr>'
    + '<th class="check-cell"><input type="checkbox" aria-label="Select all shown lists"' + (allChecked ? " checked" : "") + ' onchange="prospectToggleAll(this)"></th>'
    + "<th>List</th><th>Size</th><th>Source</th><th>Created</th><th>Actions</th>"
    + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
}
function exportProspectLists() {
  var ids = selectedIds(window._prospectChecked);
  var rows = [["List", "Description", "Prospects", "Source", "Created"]];
  window._prospectLists.filter(function (l) { return ids.indexOf(String(l.id)) >= 0; }).forEach(function (l) {
    rows.push([l.name, l.description || "", l.row_count || 0, l.source || "", l.created_at || ""]);
  });
  downloadCsv("prospect-lists.csv", rows);
}
function bulkDeleteProspectLists() {
  var ids = selectedIds(window._prospectChecked);
  if (!ids.length) return;
  confirmModal("Delete " + ids.length + (ids.length === 1 ? " prospect list?" : " prospect lists?"),
    "Their prospect rows and enrichment columns will be removed. Contacts already pushed into campaigns stay put.",
    "Delete " + ids.length + (ids.length === 1 ? " list" : " lists"), function () {
      window._prospectChecked = {};
      return runBulk(ids, function (id) {
        return api("/api/prospects/lists/" + id, { method: "DELETE" });
      }, "Prospect lists deleted");
    });
}
function renameProspectList(id) {
  var list = window._prospectLists.filter(function (l) { return String(l.id) === String(id); })[0];
  openForm("Rename prospect list", [
    { name: "name", label: "List name", value: list ? list.name : "" },
    { name: "description", label: "Description", value: list ? (list.description || "") : "" }
  ], function (d) {
    return api("/api/prospects/lists/" + id, { method: "PATCH", body: d }).then(function () { toast("List updated.", "success"); });
  }, "Save list");
}
function deleteProspectList(id) {
  var list = window._prospectLists.filter(function (l) { return String(l.id) === String(id); })[0];
  confirmModal("Delete this prospect list?",
    (list ? list.name + " and its " + (list.row_count || 0) + " prospects will be removed." : "Its prospects will be removed.")
    + " Contacts already pushed into campaigns stay put.",
    "Delete list", function () {
      return api("/api/prospects/lists/" + id, { method: "DELETE" }).then(function () {
        toast("Prospect list deleted.", "success");
        render();
      });
    });
}
function verificationBadge(status) {
  var s = String(status || "").toLowerCase();
  if (!s) return badge("Not verified", "badge-gray");
  if (s === "valid") return badge("Verified", "badge-green");
  if (s === "invalid") return badge("Invalid", "badge-red");
  return badge(s.replace(/_/g, " "), "badge-amber");
}
function openProspectList(id) {
  api("/api/prospects/lists/" + id + "?limit=300").then(function (detail) {
    window._prospectDetail = detail;
    window._prospectRowChecked = {};
    var rows = detail.rows || [];
    var columns = detail.columns || [];
    var withEmail = rows.filter(function (r) { return r.email; }).length;
    var verified = rows.filter(function (r) { return String(r.verification_status || "").toLowerCase() === "valid"; }).length;
    var headers = ["Select", "Prospect", "Company", "Verification"].concat(columns.map(function (c) { return c.name; }));
    var bodyRows = rows.slice(0, 200).map(function (r) {
      var name = ((r.first_name || "") + " " + (r.last_name || "")).trim() || r.email || "Prospect";
      var cells = columns.map(function (c) {
        var value = r.values ? r.values[c.id] : "";
        return "<td>" + esc(value == null || value === "" ? "—" : value) + "</td>";
      }).join("");
      return '<tr><td class="check-cell"><input type="checkbox" aria-label="Select prospect ' + esc(r.email || name) + '" onchange="prospectRowToggle(' + q(r.id) + ',this)"></td>'
        + '<td><span class="strong">' + esc(name) + '</span><div class="muted">' + esc(r.email || "No email yet") + "</div></td>"
        + "<td>" + esc(r.company || "—") + '<div class="muted">' + esc(r.title || r.domain || "") + "</div></td>"
        + "<td>" + verificationBadge(r.verification_status) + "</td>" + cells + "</tr>";
    });
    openModal(detail.name || "Prospect list",
      kpiRow([
        kpiCard("Prospects", rows.length, rows.length > 200 ? "Showing the first 200 rows" : "In this list", ""),
        kpiCard("With email", withEmail, pct(withEmail, rows.length) + " of prospects", "blue"),
        kpiCard("Verified", verified, pct(verified, withEmail) + " of emailed prospects", "green"),
        kpiCard("Enrichment columns", columns.length, columns.length ? columns.map(function (c) { return c.name; }).join(", ") : "Add a finder, website or AI column", "amber")
      ])
      + '<div id="prospect-row-bulk"></div>'
      + (bodyRows.length ? '<div class="table-wrap"><table><thead><tr>' + headers.map(function (h) { return "<th>" + esc(h) + "</th>"; }).join("") + "</tr></thead><tbody>" + bodyRows.join("") + "</tbody></table></div>"
          : emptyState("No prospects in this list", "Import a CSV with names, companies and domains, then run enrichment columns to find and verify emails.",
              '<button class="btn" onclick="importProspects(' + q(id) + ')">Import CSV</button>'))
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="importProspects(' + q(id) + ')">Import CSV</button>'
      + '<button class="btn-ghost" onclick="addEnrichColumn(' + q(id) + ')">Add enrichment column</button>'
      + '<button class="btn-ghost" onclick="pushProspects(' + q(id) + ')">Push to campaign</button>'
      + '<button class="btn-ghost" onclick="exportProspectRows()">Export CSV</button>'
      + '<button class="btn-ghost" onclick="closeForm()">Close</button></div>', true);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function prospectRowToggle(id, box) {
  window._prospectRowChecked[id] = !!box.checked;
  var node = el("prospect-row-bulk");
  if (!node) return;
  var ids = selectedIds(window._prospectRowChecked);
  node.innerHTML = bulkBar(ids.length, ids.length === 1 ? "prospect" : "prospects",
    '<button class="btn-ghost btn-sm" onclick="exportProspectRows()">Export selected</button>'
    + '<button class="btn-ghost btn-sm" onclick="suppressProspectRows()">Suppress selected</button>',
    "clearProspectRowSelection()");
}
function clearProspectRowSelection() {
  window._prospectRowChecked = {};
  if (window._prospectDetail) openProspectList(window._prospectDetail.id);
}
function exportProspectRows() {
  var detail = window._prospectDetail;
  if (!detail) return;
  var ids = selectedIds(window._prospectRowChecked);
  var columns = detail.columns || [];
  var rows = [["Email", "First name", "Last name", "Company", "Title", "Domain", "Verification"].concat(columns.map(function (c) { return c.name; }))];
  (detail.rows || []).filter(function (r) { return !ids.length || ids.indexOf(String(r.id)) >= 0; }).forEach(function (r) {
    rows.push([r.email || "", r.first_name || "", r.last_name || "", r.company || "", r.title || "", r.domain || "", r.verification_status || ""]
      .concat(columns.map(function (c) { return (r.values && r.values[c.id]) || ""; })));
  });
  downloadCsv(String(detail.name || "prospects").split(" ").join("-").toLowerCase() + ".csv", rows);
}
function suppressProspectRows() {
  var detail = window._prospectDetail;
  if (!detail) return;
  var ids = selectedIds(window._prospectRowChecked);
  var targets = (detail.rows || []).filter(function (r) { return ids.indexOf(String(r.id)) >= 0 && r.email; });
  if (!targets.length) { toast("Selected prospects have no email address to suppress yet.", "error"); return; }
  confirmModal("Suppress " + targets.length + (targets.length === 1 ? " address?" : " addresses?"),
    "Suppressed addresses are never enrolled in a campaign and are skipped when prospects are pushed.",
    "Suppress " + targets.length + (targets.length === 1 ? " address" : " addresses"), function () {
      var chain = Promise.resolve();
      var done = 0;
      targets.forEach(function (r) {
        chain = chain.then(function () {
          return api("/api/suppressions", { method: "POST", body: { email: r.email, reason: "manual" } })
            .then(function () { done += 1; }).catch(function () {});
        });
      });
      return chain.then(function () {
        window._prospectRowChecked = {};
        toast(done + (done === 1 ? " address" : " addresses") + " suppressed.", "success");
        openProspectList(detail.id);
      });
    });
}
function newProspectList() {
  openForm("New prospect list", [{ name: "name", label: "List name" }, { name: "description", label: "Description" }], function (d) {
    return api("/api/prospects/lists", { method: "POST", body: d }).then(function () { toast("Prospect list created.", "success"); });
  }, "Create list");
}
function importProspects(id) {
  openForm("Import prospects", [{ name: "csv", label: "CSV with a header row", type: "textarea", rows: 8,
    help: "Columns such as first_name, last_name, company, domain, website, linkedin_url and email are recognised. Invalid, duplicate and suppressed rows are reported after import." }], function (d) {
    return api("/api/prospects/lists/" + id + "/import", { method: "POST", body: d }).then(function (r) {
      toast("Imported " + (r.added || 0) + " prospects" + (r.skipped ? ", skipped " + r.skipped : "") + ".", "success");
    });
  }, "Import");
}
function addEnrichColumn(id) {
  openForm("Add enrichment column", [
    { name: "name", label: "Column name" },
    { name: "kind", label: "Column type", type: "select", options: [["email_finder", "Email finder (1 credit per result)"], ["website_intel", "Website summary (0.2 credits per result)"], ["ai_prompt", "AI prompt (0.2 credits per result)"], ["blank", "Blank column"]] },
    { name: "providers", label: "Providers in waterfall order", help: "Comma separated, for email finder columns. Example: findymail, leadmagic, generic" },
    { name: "prompt", label: "AI prompt", type: "textarea", rows: 3, help: "Use {{company}} style placeholders for prospect fields." }
  ], function (d) {
    var config = {};
    if (d.providers) config.providers = d.providers.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (d.prompt) config.prompt = d.prompt;
    return api("/api/prospects/lists/" + id + "/columns", { method: "POST", body: { name: d.name, kind: d.kind, config: config } })
      .then(function (col) {
        return api("/api/prospects/lists/" + id + "/enrich", { method: "POST", body: { column_id: col.id } });
      }).then(function (run) {
        toast(run.status === "completed" ? "Enrichment finished: " + run.succeeded + " succeeded." : "Enrichment is running in the background.", "success");
      });
  }, "Add and run");
}
function pushProspects(id) {
  safe(api("/api/campaigns"), []).then(function (campaigns) {
    if (!campaigns.length) { toast("Create a campaign first, then push prospects into it.", "error"); return; }
    openForm("Push to campaign", [{ name: "campaign_id", label: "Campaign", type: "select",
      options: campaigns.map(function (c) { return [c.id, c.name]; }) },
      { name: "only_verified", label: "Only push verified emails", type: "checkbox", help: "Suppressed addresses are always skipped and counted in the result." }], function (d) {
      return api("/api/prospects/lists/" + id + "/push-to-campaign", { method: "POST", body: d }).then(function (r) {
        toast("Pushed " + r.pushed + " prospects, skipped " + r.skipped + ".", "success");
      });
    }, "Push prospects");
  });
}
function configureProvider(name, label) {
  openForm("Configure " + label, [
    { name: "base_url", label: "Provider base URL", placeholder: "https://api.example.com" },
    { name: "path", label: "Finder path", placeholder: "/find-email" },
    { name: "api_key", label: "API key", type: "password", help: "Stored encrypted and never shown again. Leave blank to keep the current key." },
    { name: "result_path", label: "Result path in the response", placeholder: "data.email" }
  ], function (d) {
    return api("/api/prospects/providers/" + name, { method: "PUT", body: d }).then(function () {
      toast(label + " settings saved.", "success");
    });
  }, "Save provider");
}
registerSection("prospects", "Prospects", viewProspects);
</script>`;

  const openapi = [
    ["GET", "/api/prospects/lists", "List prospect lists"], ["POST", "/api/prospects/lists", "Create a prospect list"],
    ["GET", "/api/prospects/lists/{id}", "Prospect list with rows, columns and values"],
    ["PATCH", "/api/prospects/lists/{id}", "Update a prospect list"], ["DELETE", "/api/prospects/lists/{id}", "Delete a prospect list"],
    ["GET", "/api/prospects/folders", "List prospect folders"], ["POST", "/api/prospects/folders", "Create a prospect folder"],
    ["POST", "/api/prospects/lists/{id}/rows", "Add prospects"], ["POST", "/api/prospects/lists/{id}/import", "Import prospects from CSV"],
    ["GET", "/api/prospects/lists/{id}/columns", "List enrichment columns"],
    ["POST", "/api/prospects/lists/{id}/columns", "Add an enrichment column"],
    ["POST", "/api/prospects/lists/{id}/enrich", "Run enrichment for a column"],
    ["GET", "/api/prospects/runs/{id}", "Enrichment run progress and per-row status"],
    ["POST", "/api/prospects/lists/{id}/push-to-campaign", "Push prospects into a campaign"],
    ["GET", "/api/prospects/providers", "Email finder provider registry and status"],
    ["PUT", "/api/prospects/providers/{name}", "Configure a provider key"],
    ["DELETE", "/api/prospects/providers/{name}", "Remove a provider key"],
    ["POST", "/api/prospects/find", "Find one email through the waterfall"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Prospects" }));

  return { tables: TABLES, columns: COLUMNS, routes, publicRoutes: async () => null,
    queue: async (env, body) => {
      if (body && body.type === "enrichment_run" && body.run_id) { await processRun(env, body.run_id); return true; }
      return false;
    },
    cron: async (env) => {
      const stale = await all(env, `SELECT id FROM enrichment_runs WHERE status IN ('queued','running') ORDER BY created_at ASC LIMIT 5`).catch(() => []);
      for (const r of stale) await processRun(env, r.id).catch(() => {});
    },
    hooks: {}, ui, openapi, processRun, runWaterfall };
}
