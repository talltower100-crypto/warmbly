// Sales Intel: provider-fed company and contact intelligence plus website
// intel from public company pages the user supplies. No social-network
// scraping and no crawler tricks: website fetches are https only, SSRF
// guarded, robots aware, size and rate capped, and every record carries a
// data source label (provider, website, or simulated sample). Simulated
// data exists only when a sample is explicitly requested, and it is
// labelled in the API and the UI.
import { failCode, requireRole, requireWrite, pageLimit } from "./shared.js";

export const SALES_INTEL_UA = "WarmblyBot/1.0";
export const SALES_INTEL_PROVIDERS = {
  generic: { label: "Generic HTTP provider", auth_header: "Authorization", auth_prefix: "Bearer ",
    gate: "Connect a data provider (base URL and API key) to pull company and contact intel from your provider account." },
  apollo: { label: "Apollo-style provider", auth_header: "X-Api-Key", auth_prefix: "",
    gate: "Add your provider API key and base URL to enable provider-fed sales intel." },
  clearbit: { label: "Clearbit-style provider", auth_header: "Authorization", auth_prefix: "Bearer ",
    gate: "Add your provider API key and base URL to enable provider-fed sales intel." },
  zoominfo: { label: "ZoomInfo-style provider", auth_header: "Authorization", auth_prefix: "Bearer ",
    gate: "Add your provider API key and base URL to enable provider-fed sales intel." },
};
export const SIGNAL_KINDS = ["hiring", "funding", "tech_stack", "expansion", "leadership"];
export const INTEL_VARIABLES = [
  ["company_name", "Company name"],
  ["company_domain", "Company domain"],
  ["company_summary", "One or two sentence company summary"],
  ["company_signal", "Strongest buying signal as a ready to use sentence"],
  ["company_signals", "All buying signals, separated by semicolons"],
  ["company_industry", "Industry, when a provider supplied it"],
  ["company_employees", "Employee count or range, when a provider supplied it"],
  ["company_location", "Headquarters location, when a provider supplied it"],
  ["intel_source", "Where the intel came from: provider, website, or simulated sample"],
  ["intel_updated_at", "When the intel was last refreshed"],
];
const MAX_PAGE_BYTES = 512000;
const MAX_ROBOTS_BYTES = 65536;
const MAX_PROVIDER_BYTES = 262144;
const FETCH_TIMEOUT_MS = 8000;
const PROVIDER_TIMEOUT_MS = 15000;
const WEBSITE_RUNS_PER_HOUR = 30;
const BLOCKED_SOCIAL = ["linkedin.com", "x.com", "twitter.com", "facebook.com", "instagram.com"];

function parseJSON(s, fallback) {
  if (s && typeof s === "object") return s;
  try { return s ? JSON.parse(s) : fallback; } catch { return fallback; }
}
function cleanText(s, max = 2000) {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}
export function sourceLabel(dataSource) {
  return {
    provider: "Provider data",
    website: "Company website",
    "provider+website": "Provider data and company website",
    simulated_sample: "Simulated sample",
    manual: "Added manually, not enriched yet",
  }[dataSource] || "Added manually, not enriched yet";
}

// ---------- SSRF guard ----------
// Only public https domain names are fetchable. IP literals (including
// obfuscated numeric forms), private or reserved names, credentials in the
// URL, non-standard ports, and social networks are all refused. Redirects
// are revalidated with this same check before they are followed.
export function isIpLiteralHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h.includes(":")) return true; // any IPv6 literal
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true; // decimal or hex integer form
  const parts = h.split(".");
  if (parts.length >= 1 && parts.every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) return true;
  return false;
}
export function isPrivateOrReservedHost(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h === "metadata" || h.endsWith(".localhost")) return true;
  if (/\.(local|internal|intranet|home|corp|lan)$/.test(h)) return true;
  if (!h.includes(".")) return true; // single label names are never public sites
  if (isIpLiteralHost(h)) return true;
  return false;
}
export function validatePublicHttpsUrl(raw) {
  const input = String(raw || "").trim();
  if (!input) return { ok: false, error: "Enter a company domain or website address." };
  if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^https:\/\//i.test(input)) {
    return { ok: false, error: "Only https website addresses can be fetched." };
  }
  let url;
  try { url = new URL(/^https:\/\//i.test(input) ? input : "https://" + input); }
  catch { return { ok: false, error: "That website address is not valid." }; }
  if (url.protocol !== "https:") return { ok: false, error: "Only https website addresses can be fetched." };
  if (url.username || url.password) return { ok: false, error: "Website addresses with embedded credentials cannot be fetched." };
  if (url.port && url.port !== "443") return { ok: false, error: "Only the standard https port can be fetched." };
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isPrivateOrReservedHost(hostname)) {
    return { ok: false, error: "That address is not a public company website, so it cannot be fetched." };
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(hostname)
      || !/(\.[a-z]{2,}|\.xn--[a-z0-9-]+)$/.test(hostname)) {
    return { ok: false, error: "That website address is not valid." };
  }
  if (BLOCKED_SOCIAL.some((d) => hostname === d || hostname.endsWith("." + d))) {
    return { ok: false, error: "Social network pages are never fetched. Use the company website or a data provider instead." };
  }
  url.hostname = hostname;
  url.hash = "";
  return { ok: true, url: url.toString(), hostname, domain: hostname.replace(/^www\./, "") };
}
export function normalizeDomain(raw) {
  const v = validatePublicHttpsUrl(raw);
  return v.ok ? v.domain : null;
}

// ---------- robots.txt ----------
// Group-aware parsing: a WarmblyBot group wins over the wildcard group,
// the longest matching rule wins, and Allow wins ties.
export function parseRobots(text, uaToken = "WarmblyBot") {
  const groups = [];
  let agents = [], rules = [], crawlDelay = null, sawRule = false;
  const flush = () => {
    if (agents.length) groups.push({ agents, rules, crawlDelay });
    agents = []; rules = []; crawlDelay = null; sawRule = false;
  };
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.split("#")[0].trim();
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase(), value = m[2].trim();
    if (key === "user-agent") {
      if (sawRule) flush();
      agents.push(value.toLowerCase());
    } else if (agents.length && (key === "disallow" || key === "allow")) {
      sawRule = true;
      if (value) rules.push({ type: key, pattern: value });
    } else if (agents.length && key === "crawl-delay") {
      sawRule = true;
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) crawlDelay = n;
    }
  }
  flush();
  const token = String(uaToken).toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a && a !== "*" && token.includes(a) || a.includes(token)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes("*"));
  return {
    rules: chosen.flatMap((g) => g.rules),
    crawlDelay: chosen.map((g) => g.crawlDelay).find((n) => n != null) ?? null,
  };
}
function robotsPatternMatches(pattern, path) {
  let p = pattern, anchored = false;
  if (p.endsWith("$")) { anchored = true; p = p.slice(0, -1); }
  const re = "^" + p.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")
    + (anchored ? "$" : "");
  try { return new RegExp(re).test(path); } catch { return path.startsWith(pattern); }
}
export function robotsAllowsPath(robots, path = "/", uaToken = "WarmblyBot") {
  const parsed = typeof robots === "string" ? parseRobots(robots, uaToken) : (robots || { rules: [] });
  let best = -1, allowed = true;
  for (const rule of parsed.rules || []) {
    if (!robotsPatternMatches(rule.pattern, path)) continue;
    const len = rule.pattern.length;
    if (len > best || (len === best && rule.type === "allow")) {
      best = len;
      allowed = rule.type === "allow";
    }
  }
  return allowed;
}

// ---------- Page extraction and signal detection ----------
function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch { return " "; } });
}
export function extractPage(html, url) {
  const text = String(html || "");
  const strip = (s) => cleanText(decodeEntities(String(s || "").replace(/<[^>]+>/g, " ")), 500);
  const pick = (re) => { const m = text.match(re); return m ? strip(m[1]) : ""; };
  const title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const description = pick(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']*)["']/i)
    || pick(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["'](?:description|og:description)["']/i);
  const headings = [...text.matchAll(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/gi)].slice(0, 10)
    .map((m) => strip(m[1])).filter(Boolean);
  const body = cleanText(decodeEntities(text
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ")), 20000);
  return { url, title, description, headings, text: body, excerpt: body.slice(0, 1200) };
}
const SIGNAL_RULES = [
  { kind: "hiring", label: "Hiring", patterns: [
    /we(?:'re| are) hiring/i, /now hiring/i, /join our team/i, /open (?:roles|positions|jobs)/i,
    /careers? (?:page|at|with)/i, /job openings/i, /hiring (?:for|across|in)/i, /growing (?:our|the) team/i] },
  { kind: "funding", label: "Funding", patterns: [
    /raised \$?[\d.,]+\s*(?:million|billion|m\b|k\b)/i, /series [a-e]\b/i, /seed (?:round|funding)/i,
    /funding round/i, /venture (?:capital|funding|backed)/i, /announces? (?:its )?funding/i, /pre-seed/i] },
  { kind: "expansion", label: "Expansion", patterns: [
    /new (?:office|location|headquarters|hq)\b/i, /expand(?:ing|s|ed)? (?:into|to|our|the|in)\b/i,
    /expansion\b/i, /opening (?:a|our|its|in)\b/i, /now (?:open|available) in\b/i,
    /international (?:expansion|growth|offices)/i, /second (?:office|location)/i] },
  { kind: "leadership", label: "Leadership change", patterns: [
    /welcomes? .{0,60} as (?:our )?(?:new )?(?:ceo|cto|cfo|coo|cmo|chief|vp|vice president|head|director)/i,
    /appoint(?:s|ed|ment)? .{0,60}(?:ceo|cto|cfo|coo|cmo|chief|president)/i,
    /new (?:ceo|cto|cfo|coo|cmo|chief executive|president)\b/i,
    /joins? (?:us )?as (?:our )?(?:new )?(?:ceo|cto|cfo|coo|cmo|chief|vp|head)/i] },
];
const TECH_NAMES = ["Salesforce", "HubSpot", "Shopify", "WordPress", "Snowflake", "Databricks",
  "Amazon Web Services", "Microsoft Azure", "Google Cloud", "Kubernetes", "React", "Angular",
  "Vue", "Stripe", "Zendesk", "Intercom", "Marketo", "Pardot", "Outreach", "Salesloft",
  "Workday", "NetSuite", "SAP", "Oracle", "Slack", "Notion", "Figma", "Segment", "Amplitude"];
function snippetFor(text, index) {
  const start = Math.max(0, text.lastIndexOf(". ", Math.max(0, index - 1)) + 1);
  let end = text.indexOf(". ", index);
  if (end === -1) end = Math.min(text.length, index + 220);
  return cleanText(text.slice(start, end + 1), 260);
}
// Deterministic keyword fallback. Every signal carries its source, a
// confidence, and the date it was detected.
export function extractSignals(text, meta = {}) {
  const source = meta.source || "website";
  const sourceUrl = meta.source_url || null;
  const detectedAt = meta.detected_at || new Date().toISOString();
  const hay = String(text || "");
  const signals = [];
  for (const rule of SIGNAL_RULES) {
    let hits = 0, firstIndex = -1;
    for (const pattern of rule.patterns) {
      const m = hay.match(pattern);
      if (m) { hits++; if (firstIndex === -1 || m.index < firstIndex) firstIndex = m.index; }
    }
    if (!hits) continue;
    signals.push({ kind: rule.kind, label: rule.label,
      detail: snippetFor(hay, firstIndex),
      source, source_url: sourceUrl,
      confidence: Math.min(0.9, 0.55 + 0.1 * (hits - 1) + (hits > 2 ? 0.05 : 0)),
      detected_at: detectedAt });
  }
  const tech = TECH_NAMES.filter((name) =>
    new RegExp("\\b" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i").test(hay));
  if (tech.length) {
    const idx = hay.toLowerCase().indexOf(tech[0].toLowerCase());
    signals.push({ kind: "tech_stack", label: "Tech stack mentions: " + tech.slice(0, 6).join(", "),
      detail: snippetFor(hay, Math.max(0, idx)),
      source, source_url: sourceUrl,
      confidence: Math.min(0.85, 0.6 + 0.05 * tech.length), detected_at: detectedAt });
  }
  return signals.sort((a, b) => b.confidence - a.confidence);
}
export function fallbackSummary({ companyName, description, text, signals }) {
  let base = cleanText(description || "", 400);
  if (!base && text) {
    const sentences = cleanText(text, 1200).split(/(?<=[.!?])\s+/).filter((s) => s.length > 40);
    base = sentences.slice(0, 2).join(" ").slice(0, 400);
  }
  if (!base) base = (companyName || "This company") + " has a public website, but no readable summary text was found on it.";
  if (signals && signals.length) {
    const kinds = [...new Set(signals.map((s) => s.label.toLowerCase()))].slice(0, 3).join(", ");
    base = base.replace(/\s+$/, "") + " Signals spotted: " + kinds + ".";
  }
  return cleanText(base, 600);
}
// Explicitly requested sample only. The domain is forced onto .example so a
// sample can never be mistaken for, or merged into, a real company record.
export function simulatedSample(name, detectedAt = new Date().toISOString()) {
  const label = cleanText(name || "Sample Company", 80) || "Sample Company";
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "sample-company";
  return {
    company_name: label + " (simulated sample)",
    domain: slug + ".example",
    website_url: "https://" + slug + ".example",
    industry: "Simulated sample industry",
    employees: "51 to 200 (simulated)",
    location: "Sample City (simulated)",
    summary: "Simulated sample: this record was generated on request to show how sales intel looks. It is not real company data.",
    signals: [
      { kind: "hiring", label: "Hiring", detail: "Simulated sample signal: the sample company is shown as hiring for sales roles.",
        source: "simulated_sample", source_url: null, confidence: 0.5, detected_at: detectedAt },
      { kind: "expansion", label: "Expansion", detail: "Simulated sample signal: the sample company is shown as opening a second office.",
        source: "simulated_sample", source_url: null, confidence: 0.5, detected_at: detectedAt },
    ],
  };
}
const KIND_ALIASES = { job: "hiring", jobs: "hiring", headcount: "hiring", finance: "funding",
  investment: "funding", technology: "tech_stack", tech: "tech_stack", stack: "tech_stack",
  growth: "expansion", office: "expansion", executive: "leadership", management: "leadership" };
export function normalizeSignalKind(kind) {
  const k = String(kind || "").toLowerCase().replace(/[^a-z_]+/g, "_").replace(/^_|_$/g, "");
  if (SIGNAL_KINDS.includes(k)) return k;
  return KIND_ALIASES[k] || null;
}
// Normalize a provider response into company fields, signals, and contacts.
// Unknown shapes yield empty fields rather than invented values.
export function normalizeProviderIntel(data, detectedAt = new Date().toISOString()) {
  const root = (data && typeof data === "object") ? data : {};
  const c = root.company || root.organization || root.account || root;
  const str = (...vals) => { for (const v of vals) if (v != null && String(v).trim()) return cleanText(v, 300); return null; };
  const location = typeof c.location === "string" ? c.location
    : [c.city, c.state, c.country].filter(Boolean).join(", ") || c.headquarters || null;
  const rawSignals = root.signals || c.signals || root.buying_signals || c.buying_signals || [];
  const signals = (Array.isArray(rawSignals) ? rawSignals : []).map((s) => {
    const kind = normalizeSignalKind(s.kind || s.type || s.category);
    if (!kind) return null;
    const conf = Number(s.confidence);
    return { kind,
      label: str(s.label, s.title) || kind.replace(/_/g, " "),
      detail: str(s.detail, s.description, s.summary) || "",
      source: "provider",
      source_url: typeof (s.url || s.source_url) === "string" ? (s.url || s.source_url).slice(0, 500) : null,
      confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf > 1 ? conf / 100 : conf)) : 0.7,
      detected_at: typeof (s.detected_at || s.date) === "string" ? (s.detected_at || s.date) : detectedAt };
  }).filter(Boolean);
  const rawContacts = root.contacts || c.contacts || root.people || [];
  const contacts = (Array.isArray(rawContacts) ? rawContacts : []).map((p) => ({
    email: typeof (p.email || p.work_email) === "string" ? (p.email || p.work_email).toLowerCase() : null,
    name: str(p.name, [p.first_name, p.last_name].filter(Boolean).join(" ")),
    title: str(p.title, p.job_title),
  })).filter((p) => p.email || p.name);
  return {
    company_name: str(c.name, c.company_name, c.company),
    industry: str(c.industry, c.sector),
    employees: c.employees != null ? String(c.employees)
      : (c.employee_count != null ? String(c.employee_count)
        : (c.headcount != null ? String(c.headcount) : str(c.employee_range, c.company_size))),
    location: location ? cleanText(location, 200) : null,
    description: str(c.description, c.summary),
    signals, contacts,
  };
}
export function buildVariables(company, signals = []) {
  const sorted = [...signals].sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
  const top = sorted[0];
  const signalSentence = top
    ? cleanText((top.label ? top.label + ": " : "") + (top.detail || ""), 300)
    : "";
  return {
    company_name: company.company_name || "",
    company_domain: company.domain || "",
    company_summary: company.summary || "",
    company_signal: signalSentence,
    company_signals: sorted.map((s) => cleanText(s.label + (s.detail ? ": " + s.detail : ""), 200)).join("; "),
    company_industry: company.industry || "",
    company_employees: company.employees || "",
    company_location: company.location || "",
    intel_source: sourceLabel(company.data_source),
    intel_updated_at: company.updated_at || "",
  };
}

export function createSalesIntel(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, encryptCredential } = deps;
  const isEmail = deps.isEmail || ((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim()));
  const clampInt = deps.clampInt || ((v, d, lo, hi) => {
    const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  });
  const fetchImpl = (...args) => (deps.fetchImpl || fetch)(...args);

  const tables = [
    `CREATE TABLE IF NOT EXISTS sales_intel_companies (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, domain TEXT NOT NULL, website_url TEXT, company_name TEXT, industry TEXT, employees TEXT, location TEXT, summary TEXT, summary_source TEXT, data_source TEXT NOT NULL DEFAULT 'manual', provider TEXT, status TEXT NOT NULL DEFAULT 'pending', error TEXT, website_title TEXT, website_description TEXT, headings TEXT, excerpt TEXT, provider_data TEXT, last_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, domain))`,
    `CREATE TABLE IF NOT EXISTS sales_intel_signals (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, company_id TEXT NOT NULL, kind TEXT NOT NULL, label TEXT, detail TEXT, source TEXT NOT NULL, source_url TEXT, confidence REAL NOT NULL DEFAULT 0.5, detected_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sales_intel_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, company_id TEXT, contact_id TEXT, prospect_row_id TEXT, email TEXT, name TEXT, title TEXT, summary TEXT, data_source TEXT NOT NULL DEFAULT 'manual', provider TEXT, status TEXT NOT NULL DEFAULT 'pending', error TEXT, provider_data TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sales_intel_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, company_id TEXT, status TEXT NOT NULL DEFAULT 'running', sources TEXT, error TEXT, created_by TEXT, created_at TEXT NOT NULL, completed_at TEXT)`,
    `CREATE INDEX IF NOT EXISTS idx_sales_intel_companies_org ON sales_intel_companies(org_id, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sales_intel_signals_company ON sales_intel_signals(org_id, company_id, confidence DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sales_intel_contacts_company ON sales_intel_contacts(org_id, company_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sales_intel_runs_org ON sales_intel_runs(org_id, created_at DESC)`,
  ];

  // Provider keys: this module's own encrypted settings first, then the
  // existing enrichment and lead finder provider settings, so a provider
  // connected there is reused here. Keys are write-only, never returned.
  async function readSetting(env, orgId, key) {
    const row = await one(env, `SELECT value_encrypted, value_plain FROM org_settings WHERE org_id=? AND key=?`,
      orgId, key).catch(() => null);
    if (!row) return null;
    if (row.value_encrypted && deps.v2 && deps.v2.decryptText) {
      try { return parseJSON(await deps.v2.decryptText(row.value_encrypted, env), null); } catch { return null; }
    }
    return parseJSON(row.value_plain, null);
  }
  async function providerConfig(env, orgId, name) {
    for (const [prefix, source] of [["sales_intel_provider_", "sales_intel"],
        ["enrich_provider_", "enrichment"], ["lead_finder_provider_", "lead_finder"]]) {
      const cfg = await readSetting(env, orgId, prefix + name);
      if (cfg && cfg.api_key && cfg.base_url) return { cfg, config_source: source };
    }
    return null;
  }
  async function providerStatus(env, orgId) {
    const out = [];
    for (const [name, spec] of Object.entries(SALES_INTEL_PROVIDERS)) {
      const found = await providerConfig(env, orgId, name);
      out.push({ name, label: spec.label, gate: spec.gate,
        configured: !!found, config_source: found ? found.config_source : null,
        base_url: found ? found.cfg.base_url : null });
    }
    return out;
  }
  async function readCapped(res, cap) {
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = []; let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > cap) { try { await reader.cancel(); } catch {} break; }
        chunks.push(value);
      }
      const buf = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.length; }
      return new TextDecoder().decode(buf);
    }
    return String(await res.text()).slice(0, cap);
  }
  async function timedFetch(url, init, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try { return await fetchImpl(url, { ...init, signal: ctrl.signal }); }
    finally { clearTimeout(timer); }
  }
  async function callProvider(env, orgId, name, input) {
    const spec = SALES_INTEL_PROVIDERS[name];
    if (!spec) return { ok: false, gated: true, error: "Unknown data provider: " + name };
    const found = await providerConfig(env, orgId, name);
    if (!found) return { ok: false, gated: true, error: spec.gate };
    const cfg = found.cfg;
    const path = cfg.intel_path || (found.config_source === "sales_intel" ? (cfg.path || "/company-intel") : "/company-intel");
    const target = String(cfg.base_url).replace(/\/$/, "") + (String(path).startsWith("/") ? path : "/" + path);
    const valid = validatePublicHttpsUrl(target);
    if (!valid.ok) return { ok: false, error: "Provider base URL must be a public https address." };
    const headers = { "Content-Type": "application/json", ...(cfg.headers || {}) };
    headers[spec.auth_header] = (cfg.auth_prefix ?? spec.auth_prefix) + cfg.api_key;
    try {
      const res = await timedFetch(valid.url, { method: "POST", headers, redirect: "manual",
        body: JSON.stringify({ domain: input.domain || "", website: input.website_url || "",
          company_name: input.company_name || "", email: input.email || "" }) }, PROVIDER_TIMEOUT_MS);
      if (res.status >= 300 && res.status < 400) return { ok: false, error: "Provider endpoint redirected, which is not followed for credential safety." };
      const text = await readCapped(res, MAX_PROVIDER_BYTES);
      if (!res.ok) return { ok: false, error: "Provider returned HTTP " + res.status };
      const data = parseJSON(text, null);
      if (!data || typeof data !== "object") return { ok: false, error: "Provider returned an unreadable response." };
      return { ok: true, provider: name, config_source: found.config_source, data,
        intel: normalizeProviderIntel(data, nowISO()) };
    } catch (e) {
      return { ok: false, error: "Provider request failed: " + String(e.message || e).slice(0, 160) };
    }
  }
  // Fetch one public page with manual, revalidated redirects.
  async function fetchPage(startUrl, cap = MAX_PAGE_BYTES) {
    let current = startUrl;
    for (let hop = 0; hop <= 3; hop++) {
      const valid = validatePublicHttpsUrl(current);
      if (!valid.ok) return { ok: false, error: valid.error };
      let res;
      try {
        res = await timedFetch(valid.url, { redirect: "manual",
          headers: { "User-Agent": SALES_INTEL_UA + " (company website intel, respects robots.txt)",
            Accept: "text/html,application/xhtml+xml" } }, FETCH_TIMEOUT_MS);
      } catch (e) {
        return { ok: false, error: "Website fetch failed: " + String(e.message || e).slice(0, 160) };
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers && res.headers.get ? res.headers.get("location") : null;
        if (!location) return { ok: false, error: "Website redirected without a destination." };
        let next;
        try { next = new URL(location, valid.url).toString(); } catch { return { ok: false, error: "Website redirect was not valid." }; }
        const check = validatePublicHttpsUrl(next);
        if (!check.ok) return { ok: false, error: "Website redirected to an address that cannot be fetched." };
        current = check.url;
        continue;
      }
      if (!res.ok) return { ok: false, status: res.status, error: "Website returned HTTP " + res.status };
      const type = (res.headers && res.headers.get ? res.headers.get("content-type") : "") || "";
      if (type && !/text\/html|application\/xhtml|text\/plain/i.test(type)) {
        return { ok: false, error: "That address did not return a readable web page." };
      }
      return { ok: true, url: valid.url, html: await readCapped(res, cap) };
    }
    return { ok: false, error: "Website redirected too many times." };
  }
  // Homepage (or the exact page supplied) plus /about when the supplied
  // address is the site root. Robots rules are checked before every page.
  async function fetchWebsiteIntel(websiteUrl) {
    const valid = validatePublicHttpsUrl(websiteUrl);
    if (!valid.ok) return { ok: false, error: valid.error };
    const origin = new URL(valid.url).origin;
    let robots = { rules: [], crawlDelay: null };
    const robotsPage = await fetchPage(origin + "/robots.txt", MAX_ROBOTS_BYTES);
    if (robotsPage.ok) robots = parseRobots(robotsPage.html, "WarmblyBot");
    else if (robotsPage.status && robotsPage.status >= 500) {
      return { ok: false, error: "The site robots file returned a server error, so no pages were fetched." };
    }
    const path = new URL(valid.url).pathname || "/";
    if (!robotsAllowsPath(robots, path)) {
      return { ok: false, error: "The site robots rules do not allow fetching this page." };
    }
    const main = await fetchPage(valid.url);
    if (!main.ok) return main;
    const pages = [extractPage(main.html, main.url)];
    if ((path === "/" || path === "") && !robots.crawlDelay && robotsAllowsPath(robots, "/about")) {
      const about = await fetchPage(origin + "/about");
      if (about.ok) pages.push(extractPage(about.html, about.url));
    }
    const first = pages[0];
    const text = pages.map((p) => [p.title, p.description, p.headings.join(". "), p.text].filter(Boolean).join(". ")).join("\n");
    if (!first.title && !first.excerpt) return { ok: false, error: "No readable content found on that page." };
    return { ok: true, url: main.url, title: first.title,
      description: first.description || pages.map((p) => p.description).find(Boolean) || "",
      headings: [...new Set(pages.flatMap((p) => p.headings))].slice(0, 10),
      excerpt: first.excerpt, text: text.slice(0, 24000),
      pages_fetched: pages.map((p) => p.url) };
  }
  async function aiSummarize(env, { companyName, domain, text, source }) {
    if (!env.AI || typeof env.AI.run !== "function" || !text) return null;
    try {
      const out = await env.AI.run(env.AI_MODEL || "@cf/ibm-granite/granite-4.0-h-micro", {
        messages: [
          { role: "system", content: "You summarize company intel using only the supplied text. Reply with JSON only: {\"summary\":\"one or two sentences\",\"signals\":[{\"kind\":\"hiring|funding|tech_stack|expansion|leadership\",\"label\":\"short label\",\"detail\":\"evidence from the text\",\"confidence\":0.0}]}. Only include signals the text supports. Never invent facts." },
          { role: "user", content: ("Company: " + (companyName || domain) + " (" + domain + ")\nSource: " + source + "\n\n" + text).slice(0, 7000) },
        ],
      });
      const raw = String(out?.response || out?.result?.response || "").trim();
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return null;
      const parsed = parseJSON(match[0], null);
      if (!parsed || !parsed.summary) return null;
      const detectedAt = nowISO();
      const signals = (Array.isArray(parsed.signals) ? parsed.signals : []).map((s) => {
        const kind = normalizeSignalKind(s.kind);
        if (!kind) return null;
        const conf = Number(s.confidence);
        return { kind, label: cleanText(s.label || kind.replace(/_/g, " "), 120),
          detail: cleanText(s.detail || "", 300), source, source_url: null,
          confidence: Number.isFinite(conf) ? Math.min(0.95, Math.max(0.3, conf > 1 ? conf / 100 : conf)) : 0.65,
          detected_at: detectedAt };
      }).filter(Boolean);
      return { summary: cleanText(parsed.summary, 600), signals, summary_source: "workers_ai" };
    } catch { return null; }
  }
  async function companySignals(env, orgId, companyId) {
    return all(env, `SELECT * FROM sales_intel_signals WHERE org_id=? AND company_id=? ORDER BY confidence DESC, created_at DESC`,
      orgId, companyId).catch(() => []);
  }
  async function companyContacts(env, orgId, companyId) {
    const rows = await all(env, `SELECT * FROM sales_intel_contacts WHERE org_id=? AND company_id=? ORDER BY created_at DESC`,
      orgId, companyId).catch(() => []);
    return rows.map(presentContact);
  }
  function presentContact(row) {
    if (!row) return row;
    const { provider_data, ...rest } = row;
    return { ...rest, source_label: sourceLabel(row.data_source), is_simulated: row.data_source === "simulated_sample" };
  }
  function presentCompany(row, signals = [], contacts = null) {
    if (!row) return null;
    const { provider_data, ...rest } = row;
    const out = { ...rest,
      headings: parseJSON(row.headings, []),
      source_label: sourceLabel(row.data_source),
      is_simulated: row.data_source === "simulated_sample",
      signals,
      variables: buildVariables(row, signals) };
    if (contacts) out.contacts = contacts;
    return out;
  }
  async function replaceSignals(env, orgId, companyId, source, signals) {
    await run(env, `DELETE FROM sales_intel_signals WHERE org_id=? AND company_id=? AND source=?`, orgId, companyId, source);
    for (const s of signals) {
      await run(env, `INSERT INTO sales_intel_signals (id, org_id, company_id, kind, label, detail, source, source_url, confidence, detected_at, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`, uid(), orgId, companyId, s.kind, s.label || null,
        s.detail || null, s.source, s.source_url || null, s.confidence ?? 0.5,
        s.detected_at || nowISO(), nowISO());
    }
  }
  // Store variables on matching contacts and prospect rows where those
  // tables allow it, so campaign personalisation can use them.
  async function applyToRecords(env, orgId, company, signals) {
    const variables = buildVariables(company, signals);
    let contactsUpdated = 0, prospectsUpdated = 0;
    const contacts = await all(env, `SELECT id, custom FROM contacts WHERE org_id=? AND lower(email) LIKE ?`,
      orgId, "%@" + company.domain).catch(() => []);
    for (const c of contacts) {
      const custom = parseJSON(c.custom, {});
      const merged = { ...(custom && typeof custom === "object" ? custom : {}), ...variables,
        sales_intel_company_id: company.id, sales_intel_source: company.data_source };
      await run(env, `UPDATE contacts SET custom=?, updated_at=? WHERE id=? AND org_id=?`,
        JSON.stringify(merged), nowISO(), c.id, orgId).catch(() => {});
      contactsUpdated++;
    }
    const prospects = await all(env, `SELECT id, data FROM prospect_rows WHERE org_id=? AND (domain=? OR lower(email) LIKE ?)`,
      orgId, company.domain, "%@" + company.domain).catch(() => []);
    for (const p of prospects) {
      const data = parseJSON(p.data, {});
      const merged = { ...(data && typeof data === "object" ? data : {}), ...variables,
        sales_intel_company_id: company.id, sales_intel_source: company.data_source };
      await run(env, `UPDATE prospect_rows SET data=?, updated_at=? WHERE id=? AND org_id=?`,
        JSON.stringify(merged), nowISO(), p.id, orgId).catch(() => {});
      prospectsUpdated++;
    }
    return { contacts_updated: contactsUpdated, prospects_updated: prospectsUpdated, variables };
  }
  async function upsertProviderContacts(env, orgId, companyId, provider, contacts) {
    let added = 0;
    for (const p of contacts || []) {
      if (p.email && !isEmail(p.email)) continue;
      const existing = p.email
        ? await one(env, `SELECT id FROM sales_intel_contacts WHERE org_id=? AND company_id=? AND email=?`, orgId, companyId, p.email)
        : null;
      const t = nowISO();
      if (existing) {
        await run(env, `UPDATE sales_intel_contacts SET name=?, title=?, data_source='provider', provider=?, status='ready', updated_at=? WHERE id=?`,
          p.name || null, p.title || null, provider, t, existing.id);
      } else {
        await run(env, `INSERT INTO sales_intel_contacts (id, org_id, company_id, email, name, title, data_source, provider, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?, 'provider', ?, 'ready', ?, ?)`,
          uid(), orgId, companyId, p.email || null, p.name || null, p.title || null, provider, t, t);
        added++;
      }
    }
    return added;
  }

  async function runIntel(env, orgId, company, opts = {}) {
    const sources = Array.isArray(opts.sources) && opts.sources.length
      ? opts.sources.filter((s) => ["provider", "website"].includes(s))
      : ["provider", "website"];
    if (company.data_source === "simulated_sample") {
      return { ok: false, status: 409,
        error: "This is a simulated sample record. Delete it and add the real company to run live intel." };
    }
    if (sources.includes("website")) {
      const since = new Date(Date.now() - 3600000).toISOString();
      const recent = await one(env, `SELECT COUNT(*) AS n FROM sales_intel_runs WHERE org_id=? AND created_at>? AND sources LIKE '%website%'`,
        orgId, since).catch(() => null);
      if (recent && recent.n >= WEBSITE_RUNS_PER_HOUR) {
        return { ok: false, status: 429,
          error: "Website intel rate limit reached for this workspace (30 runs per hour). Try again later." };
      }
    }
    const runId = uid(), started = nowISO();
    await run(env, `INSERT INTO sales_intel_runs (id, org_id, company_id, status, sources, created_by, created_at)
      VALUES (?,?,?,?,?,?,?)`, runId, orgId, company.id, "running", JSON.stringify(sources), opts.user_id || null, started);
    const result = { provider: null, website: null };
    let providerIntel = null, website = null;
    const errors = [];
    if (sources.includes("provider")) {
      const statuses = await providerStatus(env, orgId);
      const chosen = opts.provider && SALES_INTEL_PROVIDERS[opts.provider]
        ? opts.provider
        : (statuses.find((p) => p.configured) || {}).name;
      if (!chosen) {
        result.provider = { status: "gated", gate: SALES_INTEL_PROVIDERS.generic.gate };
      } else {
        const called = await callProvider(env, orgId, chosen, company);
        if (called.ok) {
          providerIntel = called;
          result.provider = { status: "ready", provider: chosen, config_source: called.config_source,
            signals: called.intel.signals.length, contacts: called.intel.contacts.length };
        } else if (called.gated) {
          result.provider = { status: "gated", provider: chosen, gate: called.error };
        } else {
          result.provider = { status: "failed", provider: chosen, error: called.error };
          errors.push(called.error);
        }
      }
    }
    if (sources.includes("website")) {
      if (!company.website_url) {
        result.website = { status: "skipped", error: "No website address on this company." };
      } else {
        const fetched = await fetchWebsiteIntel(company.website_url);
        if (fetched.ok) {
          website = fetched;
          result.website = { status: "ready", pages_fetched: fetched.pages_fetched };
        } else {
          result.website = { status: "failed", error: fetched.error };
          errors.push(fetched.error);
        }
      }
    }
    const succeeded = !!(providerIntel || website);
    const t = nowISO();
    if (!succeeded) {
      const gatedOnly = result.provider && result.provider.status === "gated"
        && (!result.website || result.website.status === "skipped");
      const message = gatedOnly ? result.provider.gate : (errors.join(" ") || "No intel source produced data.");
      await run(env, `UPDATE sales_intel_runs SET status=?, error=?, completed_at=? WHERE id=?`,
        gatedOnly ? "gated" : "failed", message, t, runId);
      await run(env, `UPDATE sales_intel_companies SET status=?, error=?, last_run_at=?, updated_at=? WHERE id=? AND org_id=?`,
        company.summary ? "ready" : (gatedOnly ? "gated" : "failed"), message, t, t, company.id, orgId);
      const fresh = await one(env, `SELECT * FROM sales_intel_companies WHERE id=? AND org_id=?`, company.id, orgId);
      return { ok: false, gated: gatedOnly, error: message, sources: result,
        company: presentCompany(fresh, await companySignals(env, orgId, company.id)) };
    }
    // Merge successful sources into the record. Signals are replaced per
    // source so a website refresh never erases provider signals, or the
    // other way round.
    const detectedAt = t;
    if (providerIntel) {
      await replaceSignals(env, orgId, company.id, "provider", providerIntel.intel.signals);
      await upsertProviderContacts(env, orgId, company.id, providerIntel.provider, providerIntel.intel.contacts);
    }
    let websiteSignals = [];
    if (website) {
      websiteSignals = extractSignals(website.text,
        { source: "website", source_url: website.url, detected_at: detectedAt });
    }
    const combinedText = [providerIntel?.intel.description || "", website?.text || ""].filter(Boolean).join("\n");
    const ai = await aiSummarize(env, {
      companyName: providerIntel?.intel.company_name || company.company_name,
      domain: company.domain, text: combinedText,
      source: providerIntel && website ? "provider+website" : providerIntel ? "provider" : "website" });
    if (website) {
      const aiWebsiteSignals = ai ? ai.signals.filter((s) => s.source.includes("website")) : [];
      const merged = aiWebsiteSignals.length
        ? [...aiWebsiteSignals.map((s) => ({ ...s, source: "website", source_url: website.url })),
           ...websiteSignals.filter((s) => !aiWebsiteSignals.some((a) => a.kind === s.kind))]
        : websiteSignals;
      await replaceSignals(env, orgId, company.id, "website", merged);
      result.website.signals = merged.length;
    }
    const allSignals = await companySignals(env, orgId, company.id);
    const hasProvider = allSignals.some((s) => s.source === "provider") || !!providerIntel
      || company.data_source === "provider" || company.data_source === "provider+website";
    const hasWebsite = allSignals.some((s) => s.source === "website") || !!website
      || company.data_source === "website" || company.data_source === "provider+website";
    const dataSource = hasProvider && hasWebsite ? "provider+website" : hasProvider ? "provider" : "website";
    const summary = ai ? ai.summary : fallbackSummary({
      companyName: providerIntel?.intel.company_name || company.company_name || website?.title,
      description: providerIntel?.intel.description || website?.description,
      text: website?.text || providerIntel?.intel.description, signals: allSignals });
    await run(env, `UPDATE sales_intel_companies SET
        company_name=?, industry=?, employees=?, location=?, summary=?, summary_source=?,
        data_source=?, provider=?, status='ready', error=NULL,
        website_title=?, website_description=?, headings=?, excerpt=?, provider_data=?,
        last_run_at=?, updated_at=? WHERE id=? AND org_id=?`,
      providerIntel?.intel.company_name || company.company_name || website?.title || null,
      providerIntel?.intel.industry || company.industry || null,
      providerIntel?.intel.employees || company.employees || null,
      providerIntel?.intel.location || company.location || null,
      summary, ai ? "workers_ai" : "keyword_fallback", dataSource,
      providerIntel ? providerIntel.provider : company.provider || null,
      website ? website.title : company.website_title || null,
      website ? website.description : company.website_description || null,
      website ? JSON.stringify(website.headings) : company.headings || null,
      website ? website.excerpt : company.excerpt || null,
      providerIntel ? JSON.stringify(providerIntel.data).slice(0, 20000) : company.provider_data || null,
      t, t, company.id, orgId);
    await run(env, `UPDATE sales_intel_runs SET status='completed', completed_at=? WHERE id=?`, t, runId);
    const fresh = await one(env, `SELECT * FROM sales_intel_companies WHERE id=? AND org_id=?`, company.id, orgId);
    const applied = await applyToRecords(env, orgId, fresh, allSignals).catch(() => null);
    if (logActivity) await logActivity(env, orgId, "sales_intel_run", "sales_intel_company", company.id,
      company.domain + " via " + dataSource).catch(() => {});
    return { ok: true, sources: result, applied,
      company: presentCompany(fresh, allSignals, await companyContacts(env, orgId, company.id)) };
  }
  async function createSample(env, orgId, name) {
    const sample = simulatedSample(name, nowISO());
    const existing = await one(env, `SELECT * FROM sales_intel_companies WHERE org_id=? AND domain=?`, orgId, sample.domain);
    const t = nowISO();
    const id = existing ? existing.id : uid();
    if (existing) {
      await run(env, `UPDATE sales_intel_companies SET company_name=?, summary=?, summary_source='simulated_sample',
        data_source='simulated_sample', status='ready', error=NULL, industry=?, employees=?, location=?,
        last_run_at=?, updated_at=? WHERE id=? AND org_id=?`,
        sample.company_name, sample.summary, sample.industry, sample.employees, sample.location, t, t, id, orgId);
    } else {
      await run(env, `INSERT INTO sales_intel_companies (id, org_id, domain, website_url, company_name, industry,
          employees, location, summary, summary_source, data_source, status, last_run_at, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,'simulated_sample','simulated_sample','ready',?,?,?)`,
        id, orgId, sample.domain, sample.website_url, sample.company_name, sample.industry,
        sample.employees, sample.location, sample.summary, t, t, t);
    }
    await replaceSignals(env, orgId, id, "simulated_sample", sample.signals);
    const row = await one(env, `SELECT * FROM sales_intel_companies WHERE id=? AND org_id=?`, id, orgId);
    return presentCompany(row, await companySignals(env, orgId, id));
  }
  async function getCompany(env, orgId, id) {
    return one(env, `SELECT * FROM sales_intel_companies WHERE id=? AND org_id=?`, id, orgId);
  }
  const variablesCatalog = () => INTEL_VARIABLES.map(([name, description]) =>
    ({ name, placeholder: "{{" + name + "}}", description }));

  async function routes(req, env, url, seg, auth) {
    if (seg[1] !== "sales-intel") return null;
    if (!auth || !auth.org_id) return failCode("Sign in required.", 401, "unauthorized");
    const method = req.method, orgId = auth.org_id;
    if (method !== "GET") { const denied = requireWrite(auth); if (denied) return denied; }

    if (seg[2] === "providers") {
      if (method === "GET" && !seg[3]) return json({ providers: await providerStatus(env, orgId) });
      const name = seg[3];
      if (!SALES_INTEL_PROVIDERS[name]) return failCode("Unknown data provider.", 404, "not_found");
      const roleDenied = requireRole(auth, ["owner", "admin"]); if (roleDenied) return roleDenied;
      if (method === "PUT" || method === "POST") {
        const d = await bodyJSON(req);
        const existing = (await readSetting(env, orgId, "sales_intel_provider_" + name)) || {};
        const cfg = { ...existing };
        for (const k of ["base_url", "path", "intel_path", "auth_prefix"]) if (d[k] !== undefined) cfg[k] = d[k];
        if (d.headers !== undefined) cfg.headers = d.headers;
        if (d.api_key) cfg.api_key = String(d.api_key);
        if (cfg.base_url) {
          const check = validatePublicHttpsUrl(cfg.base_url);
          if (!check.ok) return failCode("Provider base URL must be a public https address.");
        }
        const encrypted = encryptCredential ? await encryptCredential(JSON.stringify(cfg), env) : null;
        if (!encrypted) return failCode("Encryption is not configured, so provider keys cannot be stored.", 503, "encryption_not_configured");
        await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(org_id, key) DO UPDATE SET value_encrypted=excluded.value_encrypted, value_plain=NULL, updated_at=excluded.updated_at`,
          orgId, "sales_intel_provider_" + name, encrypted, null, nowISO());
        return json({ name, configured: !!(cfg.api_key && cfg.base_url), config_source: "sales_intel" });
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM org_settings WHERE org_id=? AND key=?`, orgId, "sales_intel_provider_" + name);
        return json({ deleted: true, note: "Only the Sales Intel key was removed. Enrichment and Lead Finder provider settings are unchanged." });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[2] === "variables" && method === "GET") {
      const domainParam = url.searchParams.get("domain");
      const emailParam = url.searchParams.get("email");
      const companyId = url.searchParams.get("company_id");
      const contactId = url.searchParams.get("contact_id");
      if (!domainParam && !emailParam && !companyId && !contactId) {
        return json({ variables: variablesCatalog(),
          usage: "Use these placeholders in campaign copy. Fetch values with ?domain=, ?email=, ?company_id=, or ?contact_id=." });
      }
      let company = null;
      if (companyId) company = await getCompany(env, orgId, companyId);
      if (!company && contactId) {
        const contact = await one(env, `SELECT * FROM sales_intel_contacts WHERE id=? AND org_id=?`, contactId, orgId).catch(() => null);
        if (contact && contact.company_id) company = await getCompany(env, orgId, contact.company_id);
        if (!company && contact && contact.email) {
          company = await one(env, `SELECT * FROM sales_intel_companies WHERE org_id=? AND domain=?`,
            orgId, contact.email.split("@")[1] || "");
        }
      }
      const domain = normalizeDomain(domainParam || (emailParam ? emailParam.split("@")[1] : ""));
      if (!company && domain) {
        company = await one(env, `SELECT * FROM sales_intel_companies WHERE org_id=? AND domain=?`, orgId, domain);
      }
      if (!company) return failCode("No sales intel record for that company yet. Add the company and run intel first.", 404, "not_found");
      const signals = await companySignals(env, orgId, company.id);
      const variables = buildVariables(company, signals);
      return json({ company_id: company.id, domain: company.domain,
        data_source: company.data_source, source_label: sourceLabel(company.data_source),
        is_simulated: company.data_source === "simulated_sample",
        variables,
        placeholders: Object.fromEntries(Object.entries(variables).map(([k, v]) => ["{{" + k + "}}", v])),
        catalog: variablesCatalog() });
    }

    if (seg[2] === "sample" && method === "POST") {
      const d = await bodyJSON(req);
      if (d.confirm_sample !== true && d.sample !== true) {
        return failCode("Sample data is only created when explicitly requested. Send {\"sample\": true} to confirm.");
      }
      const company = await createSample(env, orgId, d.company_name || d.name);
      return json({ company, is_simulated: true,
        note: "Simulated sample record. It is labelled everywhere and never merged with real company data." }, 201);
    }

    if (seg[2] === "contacts" && seg[3]) {
      const contact = await one(env, `SELECT * FROM sales_intel_contacts WHERE id=? AND org_id=?`, seg[3], orgId).catch(() => null);
      if (!contact) return failCode("Contact intel record not found.", 404, "not_found");
      if (method === "DELETE" && !seg[4]) {
        await run(env, `DELETE FROM sales_intel_contacts WHERE id=? AND org_id=?`, contact.id, orgId);
        return json({ deleted: true });
      }
      if (method === "POST" && seg[4] === "run") {
        if (contact.data_source === "simulated_sample") {
          return failCode("This is a simulated sample contact, so live intel cannot be run on it.", 409, "simulated_sample");
        }
        const company = contact.company_id ? await getCompany(env, orgId, contact.company_id) : null;
        const statuses = await providerStatus(env, orgId);
        const chosen = (statuses.find((p) => p.configured) || {}).name;
        if (!chosen) {
          await run(env, `UPDATE sales_intel_contacts SET status='gated', error=?, updated_at=? WHERE id=?`,
            SALES_INTEL_PROVIDERS.generic.gate, nowISO(), contact.id);
          return json({ status: "gated", gate: SALES_INTEL_PROVIDERS.generic.gate,
            contact: presentContact({ ...contact, status: "gated" }) });
        }
        const called = await callProvider(env, orgId, chosen, {
          domain: company?.domain || (contact.email ? contact.email.split("@")[1] : ""),
          website_url: company?.website_url, company_name: company?.company_name, email: contact.email });
        if (!called.ok) {
          await run(env, `UPDATE sales_intel_contacts SET status=?, error=?, updated_at=? WHERE id=?`,
            called.gated ? "gated" : "failed", called.error, nowISO(), contact.id);
          return json({ status: called.gated ? "gated" : "failed", error: called.error, gate: called.gated ? called.error : null });
        }
        const person = called.intel.contacts.find((p) => p.email && contact.email && p.email === contact.email)
          || called.intel.contacts[0] || {};
        const summary = [person.title, called.intel.company_name].filter(Boolean).join(" at ")
          || called.intel.description || null;
        await run(env, `UPDATE sales_intel_contacts SET name=?, title=?, summary=?, data_source='provider',
          provider=?, status='ready', error=NULL, provider_data=?, updated_at=? WHERE id=? AND org_id=?`,
          person.name || contact.name, person.title || contact.title, summary, chosen,
          JSON.stringify(called.data).slice(0, 20000), nowISO(), contact.id, orgId);
        const fresh = await one(env, `SELECT * FROM sales_intel_contacts WHERE id=? AND org_id=?`, contact.id, orgId);
        return json({ status: "ready", provider: chosen, contact: presentContact(fresh) });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[2] !== "companies") return failCode("Not found.", 404, "not_found");
    if (!seg[3]) {
      if (method === "GET") {
        const limit = pageLimit(url, 100, 500);
        const search = (url.searchParams.get("search") || "").trim();
        const rows = search
          ? await all(env, `SELECT * FROM sales_intel_companies WHERE org_id=? AND (domain LIKE ? OR company_name LIKE ? OR industry LIKE ?)
              ORDER BY updated_at DESC LIMIT ?`, orgId, "%" + search + "%", "%" + search + "%", "%" + search + "%", limit)
          : await all(env, `SELECT * FROM sales_intel_companies WHERE org_id=? ORDER BY updated_at DESC LIMIT ?`, orgId, limit);
        const companies = [];
        for (const row of rows) companies.push(presentCompany(row, await companySignals(env, orgId, row.id)));
        return json({ companies, variables: variablesCatalog() });
      }
      if (method === "POST") {
        const d = await bodyJSON(req);
        if (d.sample === true) {
          const company = await createSample(env, orgId, d.company_name || d.name);
          return json({ company, is_simulated: true }, 201);
        }
        const valid = validatePublicHttpsUrl(d.website_url || d.website || d.domain || "");
        if (!valid.ok) return failCode(valid.error);
        const existing = await one(env, `SELECT * FROM sales_intel_companies WHERE org_id=? AND domain=?`, orgId, valid.domain);
        const t = nowISO();
        let company = existing;
        if (existing && existing.data_source === "simulated_sample") {
          return failCode("A simulated sample uses that domain. Delete the sample before adding the real company.", 409, "simulated_sample");
        }
        if (existing) {
          await run(env, `UPDATE sales_intel_companies SET website_url=?, company_name=?, updated_at=? WHERE id=? AND org_id=?`,
            valid.url, d.company_name || existing.company_name, t, existing.id, orgId);
          company = await getCompany(env, orgId, existing.id);
        } else {
          const id = uid();
          await run(env, `INSERT INTO sales_intel_companies (id, org_id, domain, website_url, company_name, data_source, status, created_at, updated_at)
            VALUES (?,?,?,?,?,'manual','pending',?,?)`,
            id, orgId, valid.domain, valid.url, d.company_name ? cleanText(d.company_name, 160) : null, t, t);
          company = await getCompany(env, orgId, id);
        }
        if (d.run === true || d.run_now === true) {
          const ran = await runIntel(env, orgId, company, { sources: d.sources, provider: d.provider, user_id: auth.user_id });
          return json({ company: ran.company, run: { ok: ran.ok, gated: !!ran.gated, error: ran.error || null, sources: ran.sources },
            existed: !!existing }, existing ? 200 : 201);
        }
        return json({ company: presentCompany(company, await companySignals(env, orgId, company.id)),
          existed: !!existing }, existing ? 200 : 201);
      }
      return failCode("Not found.", 404, "not_found");
    }
    const company = await getCompany(env, orgId, seg[3]);
    if (!company) return failCode("Company intel record not found.", 404, "not_found");
    if (!seg[4]) {
      if (method === "GET") {
        return json({ company: presentCompany(company, await companySignals(env, orgId, company.id),
          await companyContacts(env, orgId, company.id)) });
      }
      if (method === "PATCH") {
        const d = await bodyJSON(req);
        let websiteUrl = company.website_url;
        if (d.website_url || d.website || d.domain) {
          const valid = validatePublicHttpsUrl(d.website_url || d.website || d.domain);
          if (!valid.ok) return failCode(valid.error);
          if (valid.domain !== company.domain) {
            return failCode("The domain identifies this record and cannot be changed. Add the other company as its own record.");
          }
          websiteUrl = valid.url;
        }
        await run(env, `UPDATE sales_intel_companies SET company_name=?, website_url=?, updated_at=? WHERE id=? AND org_id=?`,
          d.company_name === undefined ? company.company_name : cleanText(d.company_name, 160),
          websiteUrl, nowISO(), company.id, orgId);
        const fresh = await getCompany(env, orgId, company.id);
        return json({ company: presentCompany(fresh, await companySignals(env, orgId, company.id)) });
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM sales_intel_signals WHERE org_id=? AND company_id=?`, orgId, company.id);
        await run(env, `DELETE FROM sales_intel_contacts WHERE org_id=? AND company_id=?`, orgId, company.id);
        await run(env, `DELETE FROM sales_intel_runs WHERE org_id=? AND company_id=?`, orgId, company.id);
        await run(env, `DELETE FROM sales_intel_companies WHERE id=? AND org_id=?`, company.id, orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[4] === "run" || seg[4] === "refresh") {
      if (method !== "POST") return failCode("Not found.", 404, "not_found");
      const d = await bodyJSON(req);
      if (d.sample === true) {
        return failCode("Sample data is created separately and never merged into a real company record. Use POST /api/sales-intel/sample.");
      }
      const ran = await runIntel(env, orgId, company,
        { sources: d.sources, provider: d.provider, user_id: auth.user_id });
      if (ran.status === 429 || ran.status === 409) return failCode(ran.error, ran.status, ran.status === 429 ? "rate_limited" : "simulated_sample");
      return json({ ok: ran.ok, gated: !!ran.gated, error: ran.error || null,
        sources: ran.sources, applied: ran.applied || null, company: ran.company });
    }
    if (seg[4] === "variables" && method === "GET") {
      const signals = await companySignals(env, orgId, company.id);
      const variables = buildVariables(company, signals);
      return json({ company_id: company.id, domain: company.domain,
        data_source: company.data_source, source_label: sourceLabel(company.data_source),
        is_simulated: company.data_source === "simulated_sample", variables,
        placeholders: Object.fromEntries(Object.entries(variables).map(([k, v]) => ["{{" + k + "}}", v])),
        catalog: variablesCatalog() });
    }
    if (seg[4] === "apply" && method === "POST") {
      const signals = await companySignals(env, orgId, company.id);
      const applied = await applyToRecords(env, orgId, company, signals);
      return json({ applied, note: "Variables were stored on matching contacts and prospect rows for campaign personalisation." });
    }
    if (seg[4] === "contacts") {
      if (method === "GET") return json({ contacts: await companyContacts(env, orgId, company.id) });
      if (method === "POST") {
        const d = await bodyJSON(req);
        const email = d.email ? String(d.email).trim().toLowerCase() : null;
        if (email && !isEmail(email)) return failCode("Enter a valid email address.");
        if (!email && !d.name) return failCode("Add at least a name or an email address.");
        if (d.contact_id) {
          const owned = await one(env, `SELECT id FROM contacts WHERE id=? AND org_id=?`, d.contact_id, orgId).catch(() => null);
          if (!owned) return failCode("Contact not found.", 404, "not_found");
        }
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO sales_intel_contacts (id, org_id, company_id, contact_id, prospect_row_id,
            email, name, title, data_source, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?, 'manual', 'pending', ?, ?)`,
          id, orgId, company.id, d.contact_id || null, d.prospect_row_id || null,
          email, d.name ? cleanText(d.name, 160) : null, d.title ? cleanText(d.title, 160) : null, t, t);
        if (d.run === true) {
          const ran = await routes(new Request(req.url, { method: "POST" }), env,
            new URL(url.origin + "/api/sales-intel/contacts/" + id + "/run"),
            ["api", "sales-intel", "contacts", id, "run"], auth);
          const payload = await ran.clone().json().catch(() => null);
          return json({ contact: payload?.data?.contact || null, run: payload?.data || null }, 201);
        }
        const row = await one(env, `SELECT * FROM sales_intel_contacts WHERE id=? AND org_id=?`, id, orgId);
        return json({ contact: presentContact(row) }, 201);
      }
      return failCode("Not found.", 404, "not_found");
    }
    return failCode("Not found.", 404, "not_found");
  }

  // Refresh a few stale records per cron tick. Simulated samples and
  // records without a website are never touched.
  async function cron(env) {
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
    const stale = await all(env, `SELECT * FROM sales_intel_companies
      WHERE status='ready' AND data_source != 'simulated_sample' AND website_url IS NOT NULL
        AND (last_run_at IS NULL OR last_run_at < ?) ORDER BY last_run_at ASC LIMIT 5`, cutoff).catch(() => []);
    for (const company of stale) {
      try { await runIntel(env, company.org_id, company, { sources: ["website"] }); } catch {}
    }
  }

  const openapi = [
    ["GET", "/api/sales-intel/companies", "List company intel records with source labels and signals", "Sales Intel"],
    ["POST", "/api/sales-intel/companies", "Add a company by domain or website URL, optionally run intel now", "Sales Intel"],
    ["GET", "/api/sales-intel/companies/{id}", "Company intel detail with signals, contacts, and variables", "Sales Intel"],
    ["PATCH", "/api/sales-intel/companies/{id}", "Update company name or website URL", "Sales Intel"],
    ["DELETE", "/api/sales-intel/companies/{id}", "Delete a company intel record", "Sales Intel"],
    ["POST", "/api/sales-intel/companies/{id}/run", "Run provider and website intel (refresh)", "Sales Intel"],
    ["POST", "/api/sales-intel/companies/{id}/refresh", "Refresh company intel", "Sales Intel"],
    ["GET", "/api/sales-intel/companies/{id}/variables", "Personalisation variables for one company", "Sales Intel"],
    ["POST", "/api/sales-intel/companies/{id}/apply", "Store variables on matching contacts and prospect rows", "Sales Intel"],
    ["GET", "/api/sales-intel/companies/{id}/contacts", "Contact intel records for a company", "Sales Intel"],
    ["POST", "/api/sales-intel/companies/{id}/contacts", "Add a contact intel record", "Sales Intel"],
    ["POST", "/api/sales-intel/contacts/{id}/run", "Run provider intel for one contact", "Sales Intel"],
    ["DELETE", "/api/sales-intel/contacts/{id}", "Delete a contact intel record", "Sales Intel"],
    ["GET", "/api/sales-intel/variables", "Variable catalog, or values by domain, email, company_id, or contact_id", "Sales Intel"],
    ["GET", "/api/sales-intel/providers", "Data provider status, including reused enrichment and lead finder keys", "Sales Intel"],
    ["PUT", "/api/sales-intel/providers/{name}", "Connect a data provider, key stored encrypted and never returned", "Sales Intel"],
    ["DELETE", "/api/sales-intel/providers/{name}", "Remove the Sales Intel provider key", "Sales Intel"],
    ["POST", "/api/sales-intel/sample", "Create an explicitly requested, labelled simulated sample record", "Sales Intel"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  const ui = `<script>
window._siCompanies = [];
window._siProviders = [];
window._siVariables = [];
function siSourceBadge(c) {
  if (c.is_simulated || c.data_source === "simulated_sample") return badge("Simulated sample", "badge-amber");
  if (c.data_source === "provider") return badge("Provider data", "badge-blue");
  if (c.data_source === "website") return badge("Company website", "badge-green");
  if (c.data_source === "provider+website") return badge("Provider and website", "badge-blue");
  return badge("Not enriched yet", "badge-gray");
}
function siStatusBadge(c) {
  if (c.status === "ready") return badge("Ready", "badge-green");
  if (c.status === "gated") return badge("Needs provider", "badge-amber");
  if (c.status === "failed") return badge("Failed", "badge-red");
  return badge("Pending", "badge-gray");
}
function siTopSignal(c) {
  var s = (c.signals || [])[0];
  if (!s) return '<span class="muted">No signals yet</span>';
  return '<span class="strong">' + esc(s.label || s.kind) + '</span>'
    + '<div class="muted" style="overflow-wrap:anywhere">' + esc(s.detail || "") + "</div>"
    + '<div class="muted">Source: ' + esc(String(s.source || "").replace(/_/g, " "))
    + " · Confidence " + Math.round((Number(s.confidence) || 0) * 100) + "%"
    + (s.detected_at ? " · " + esc(fmtDate(s.detected_at)) : "") + "</div>";
}
function viewSalesIntel() {
  loading("Sales Intel");
  Promise.all([api("/api/sales-intel/companies"), api("/api/sales-intel/providers")]).then(function (r) {
    window._siCompanies = (r[0] && r[0].companies) || [];
    window._siVariables = (r[0] && r[0].variables) || [];
    window._siProviders = (r[1] && r[1].providers) || [];
    var connected = window._siProviders.filter(function (p) { return p.configured; });
    var rows = window._siCompanies.map(function (c) {
      return '<tr><td style="overflow-wrap:anywhere"><span class="strong">' + esc(c.company_name || c.domain) + "</span>"
        + '<div class="muted">' + esc(c.domain) + "</div>"
        + (c.summary ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(c.summary) + "</div>" : "")
        + (c.error ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(c.error) + "</div>" : "") + "</td>"
        + "<td>" + siSourceBadge(c) + '<div style="margin-top:4px">' + siStatusBadge(c) + "</div></td>"
        + '<td style="overflow-wrap:anywhere">' + siTopSignal(c) + "</td>"
        + '<td class="muted">' + esc(fmtDate(c.updated_at)) + "</td>"
        + '<td><div class="row-tight"><button class="btn btn-sm" onclick="siView(' + q(c.id) + ')">View</button>'
        + (c.is_simulated ? "" : '<button class="btn-ghost btn-sm" onclick="siRun(' + q(c.id) + ')">Run intel</button>')
        + '<button class="btn-danger btn-sm" onclick="siDelete(' + q(c.id) + "," + q(c.company_name || c.domain) + ')">Delete</button></div></td></tr>';
    });
    var provRows = window._siProviders.map(function (p) {
      return "<tr><td><span class=\\"strong\\">" + esc(p.label) + "</span></td><td>"
        + (p.configured ? badge("Connected", "badge-green") : badge("Needs key", "badge-amber")) + "</td>"
        + '<td class="muted" style="overflow-wrap:anywhere">' + esc(p.configured
          ? ((p.base_url || "") + (p.config_source && p.config_source !== "sales_intel"
              ? " (reusing your " + String(p.config_source).replace(/_/g, " ") + " provider settings)" : ""))
          : p.gate) + "</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="siConfigureProvider(' + q(p.name) + "," + q(p.label) + ')">Configure</button></td></tr>';
    });
    var varRows = window._siVariables.map(function (v) {
      return "<tr><td>" + esc(v.placeholder) + '</td><td class="muted" style="overflow-wrap:anywhere">' + esc(v.description) + "</td></tr>";
    });
    shell(head("Sales Intel",
      "Company and contact intelligence from your data provider and from public company websites you add. Every record shows where its data came from.",
      '<button class="btn" onclick="siAddCompany()">Add company</button>'
      + '<button class="btn-ghost" onclick="siLoadSample()">Load labelled sample</button>')
      + '<div class="card"><p class="muted" style="margin:0">Website intel only reads the public homepage and about page of a site you supply, respects robots rules, and never scrapes social networks. '
      + "Provider intel uses your own provider account. " + (connected.length
          ? connected.length + " provider connection is available, including any reused from Enrichment or Lead Finder settings."
          : "No data provider is connected yet, so provider intel is gated until you add a key below. Website intel still works.")
      + " Simulated data only appears when you explicitly load a labelled sample.</p></div>"
      + (rows.length ? table(["Company", "Source", "Top buying signal", "Updated", "Actions"], rows)
          : emptyState("No company intel yet",
              "Add a company by domain or website address, then run intel to build a summary and buying signals you can use in campaign copy.",
              '<button class="btn" onclick="siAddCompany()">Add company</button>'))
      + "<h2>Data providers</h2>"
      + table(["Provider", "Status", "Detail", "Actions"], provRows)
      + "<h2>Personalisation variables</h2>"
      + '<div class="card"><p class="muted" style="margin:0">Use these placeholders in campaign copy. After intel runs, values are also stored on matching contacts and prospect rows.</p></div>'
      + table(["Variable", "Meaning"], varRows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function siAddCompany() {
  openForm("Add company", [
    { name: "website", label: "Company domain or website address", placeholder: "example.com" },
    { name: "company_name", label: "Company name (optional)" },
    { name: "run_now", label: "Run intel now", type: "checkbox", value: true,
      help: "Reads the public homepage and about page, and your data provider when one is connected." }
  ], function (d) {
    return api("/api/sales-intel/companies", { method: "POST",
      body: { website: d.website, company_name: d.company_name || null, run: !!d.run_now } })
      .then(function (r) {
        if (r.run && !r.run.ok) toast(r.run.error || "Intel could not be completed yet.", "error");
        else toast(d.run_now ? "Company added and intel updated." : "Company added.", "success");
      });
  }, "Add company");
}
function siLoadSample() {
  confirmModal("Load a simulated sample?",
    "This creates a clearly labelled simulated sample record so you can see how sales intel looks. It is not real company data, it uses a sample domain, and it is never merged with real records.",
    "Load simulated sample", function () {
      return api("/api/sales-intel/sample", { method: "POST", body: { sample: true } })
        .then(function () { toast("Simulated sample loaded and labelled.", "success"); render(); });
    });
}
function siRun(id) {
  toast("Running intel. Website pages and your provider can take a few seconds.", "success");
  api("/api/sales-intel/companies/" + id + "/run", { method: "POST", body: {} }).then(function (r) {
    if (r.ok) toast("Intel updated from " + ((r.company && r.company.source_label) || "available sources") + ".", "success");
    else toast(r.error || "Intel could not be completed.", "error");
    siView(id);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function siDelete(id, name) {
  confirmModal("Delete this intel record?",
    (name || "This company") + " and its signals and contact intel will be removed. Contacts and campaigns are not affected.",
    "Delete record", function () {
      return api("/api/sales-intel/companies/" + id, { method: "DELETE" }).then(function () {
        toast("Intel record deleted.", "success");
        go("sales-intel");
      });
    });
}
function siView(id) {
  loading("Sales Intel");
  api("/api/sales-intel/companies/" + id).then(function (r) {
    var c = r.company || {};
    var signalRows = (c.signals || []).map(function (s) {
      return '<tr><td><span class="strong">' + esc(s.label || s.kind) + '</span><div class="muted">'
        + esc(String(s.kind || "").replace(/_/g, " ")) + "</div></td>"
        + '<td style="overflow-wrap:anywhere">' + esc(s.detail || "") + "</td>"
        + "<td>" + badge(String(s.source || "").replace(/_/g, " "),
            s.source === "simulated_sample" ? "badge-amber" : s.source === "provider" ? "badge-blue" : "badge-green")
        + (s.source_url ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(s.source_url) + "</div>" : "") + "</td>"
        + "<td>" + Math.round((Number(s.confidence) || 0) * 100) + "%</td>"
        + '<td class="muted">' + esc(fmtDate(s.detected_at)) + "</td></tr>";
    });
    var contactRows = (c.contacts || []).map(function (p) {
      return '<tr><td style="overflow-wrap:anywhere"><span class="strong">' + esc(p.name || p.email || "Contact") + "</span>"
        + '<div class="muted">' + esc([p.title, p.email].filter(Boolean).join(" · ")) + "</div>"
        + (p.summary ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(p.summary) + "</div>" : "")
        + (p.error ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(p.error) + "</div>" : "") + "</td>"
        + "<td>" + badge(p.source_label || p.data_source || "Manual",
            p.is_simulated ? "badge-amber" : p.data_source === "provider" ? "badge-blue" : "badge-gray") + "</td>"
        + "<td>" + badge(String(p.status || "pending").replace(/_/g, " "),
            p.status === "ready" ? "badge-green" : p.status === "gated" ? "badge-amber" : "badge-gray") + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="siRunContact(' + q(p.id) + "," + q(c.id) + ')">Run provider intel</button>'
        + '<button class="btn-danger btn-sm" onclick="siDeleteContact(' + q(p.id) + "," + q(c.id) + ')">Delete</button></div></td></tr>';
    });
    var vars = c.variables || {};
    var varRows = Object.keys(vars).map(function (k) {
      return "<tr><td>{{" + esc(k) + '}}</td><td style="overflow-wrap:anywhere">' + esc(vars[k] || "Not available yet") + "</td></tr>";
    });
    var facts = [["Domain", c.domain], ["Website", c.website_url], ["Industry", c.industry],
      ["Employees", c.employees], ["Location", c.location], ["Data source", c.source_label],
      ["Summary source", c.summary_source ? String(c.summary_source).replace(/_/g, " ") : ""],
      ["Provider", c.provider], ["Last run", c.last_run_at ? fmtDate(c.last_run_at) : ""]]
      .filter(function (pair) { return pair[1]; })
      .map(function (pair) {
        return "<tr><td>" + esc(pair[0]) + '</td><td style="overflow-wrap:anywhere">' + esc(pair[1]) + "</td></tr>";
      });
    shell(head(c.company_name || c.domain || "Company intel",
      c.is_simulated ? "Simulated sample record. This is not real company data." : "Signals, sources, and personalisation variables for this company.",
      '<button class="btn-ghost" onclick="go(' + q("sales-intel") + ')">Back to Sales Intel</button>'
      + (c.is_simulated ? "" : '<button class="btn" onclick="siRun(' + q(c.id) + ')">Refresh intel</button>'
        + '<button class="btn-ghost" onclick="siApply(' + q(c.id) + ')">Apply variables to contacts</button>')
      + '<button class="btn-danger" onclick="siDelete(' + q(c.id) + "," + q(c.company_name || c.domain) + ')">Delete</button>')
      + '<div class="card"><div class="row-tight">' + siSourceBadge(c) + siStatusBadge(c) + "</div>"
      + '<p style="overflow-wrap:anywhere">' + esc(c.summary || "No summary yet. Run intel to build one from your provider and the company website.") + "</p>"
      + (c.error ? '<p class="muted" style="overflow-wrap:anywhere">' + esc(c.error) + "</p>" : "")
      + (c.website_title ? '<p class="muted" style="overflow-wrap:anywhere">Website title: ' + esc(c.website_title) + "</p>" : "")
      + (c.website_description ? '<p class="muted" style="overflow-wrap:anywhere">' + esc(c.website_description) + "</p>" : "")
      + "</div>"
      + "<h2>Company facts</h2>" + table(["Field", "Value"], facts)
      + "<h2>Buying signals</h2>"
      + (signalRows.length ? table(["Signal", "Evidence", "Source", "Confidence", "Detected"], signalRows)
          : emptyState("No buying signals yet", "Run intel to look for hiring, funding, tech stack, expansion, and leadership signals.", ""))
      + "<h2>Contact intel</h2>"
      + '<div class="card"><button class="btn-ghost" onclick="siAddContact(' + q(c.id) + ')">Add contact</button>'
      + '<p class="muted">Contact intel comes from your data provider. Without a connected provider, contacts stay as manual records and nothing is invented.</p></div>'
      + (contactRows.length ? table(["Contact", "Source", "Status", "Actions"], contactRows)
          : emptyState("No contact intel yet", "Add a contact, or run provider intel to import contacts your provider returns for this company.", ""))
      + "<h2>Personalisation variables</h2>" + table(["Variable", "Current value"], varRows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function siApply(id) {
  api("/api/sales-intel/companies/" + id + "/apply", { method: "POST", body: {} }).then(function (r) {
    var a = r.applied || {};
    toast("Variables stored on " + (a.contacts_updated || 0) + " contacts and " + (a.prospects_updated || 0) + " prospect rows.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function siAddContact(companyId) {
  openForm("Add contact intel", [
    { name: "name", label: "Name" },
    { name: "email", label: "Work email", placeholder: "person@company.com" },
    { name: "title", label: "Title (optional)" },
    { name: "run", label: "Run provider intel now", type: "checkbox",
      help: "Uses your connected data provider. Without one, the contact is saved as a manual record." }
  ], function (d) {
    return api("/api/sales-intel/companies/" + companyId + "/contacts",
      { method: "POST", body: { name: d.name, email: d.email, title: d.title, run: !!d.run } })
      .then(function () {
        toast("Contact intel saved.", "success");
        setTimeout(function () { siView(companyId); }, 80);
      });
  }, "Add contact");
}
function siRunContact(contactId, companyId) {
  api("/api/sales-intel/contacts/" + contactId + "/run", { method: "POST", body: {} }).then(function (r) {
    if (r.status === "ready") toast("Contact intel updated from your provider.", "success");
    else toast(r.gate || r.error || "Contact intel could not be completed.", "error");
    siView(companyId);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function siDeleteContact(contactId, companyId) {
  confirmModal("Delete this contact intel record?", "The contact intel record will be removed. The underlying contact is not affected.",
    "Delete record", function () {
      return api("/api/sales-intel/contacts/" + contactId, { method: "DELETE" }).then(function () {
        toast("Contact intel deleted.", "success");
        siView(companyId);
      });
    });
}
function siConfigureProvider(name, label) {
  openForm("Connect " + label, [
    { name: "base_url", label: "Provider base URL", placeholder: "https://api.provider.example" },
    { name: "intel_path", label: "Intel path (optional)", placeholder: "/company-intel" },
    { name: "api_key", label: "API key (stored encrypted, never shown again)" }
  ], function (d) {
    return api("/api/sales-intel/providers/" + name, { method: "PUT", body: d })
      .then(function () { toast("Provider settings saved. The key is stored encrypted and never shown again.", "success"); });
  }, "Save provider");
}
if (window.registerSection) registerSection("sales-intel", "Sales Intel", viewSalesIntel);
</script>`;

  return { tables, columns: {}, routes, ui, openapi, cron,
    _internals: { runIntel, fetchWebsiteIntel, callProvider, providerStatus, createSample, applyToRecords } };
}
