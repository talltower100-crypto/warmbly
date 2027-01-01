// Automated ICP generation and lead suggestions.
//
// An ICP profile is built from this workspace's own evidence (contacts,
// interested or positive replies, CRM deals) plus manual inputs, with
// Workers AI used only to summarise and tidy criteria when env.AI is
// present. A deterministic generator always runs underneath, so the
// feature works with no AI binding at all and never fails because AI is
// absent. Existing contacts and prospects are scored against a profile
// with itemised reasons. The suggestion queue is drawn from contacts and
// prospects that are not in any campaign yet; clearly labelled sample
// suggestions are created only when the workspace has no lead data at
// all, and sample rows can never be accepted into a real list.
import { failCode, requireWrite, pageLimit } from "./shared.js";
import { aiComplete } from "../ai.js";

const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const round1 = (n) => Math.round(n * 10) / 10;
const cleanText = (v, max = 200) => String(v == null ? "" : v).trim().slice(0, max);
const norm = (v) => String(v == null ? "" : v).toLowerCase().replace(/[^a-z0-9+]+/g, " ").trim();

export const DEFAULT_ICP_WEIGHTS = {
  industries: 20,
  company_sizes: 15,
  roles: 20,
  seniorities: 10,
  geographies: 10,
  technologies: 10,
  signals: 10,
  keywords: 5,
};

const CRITERIA_KEYS = Object.keys(DEFAULT_ICP_WEIGHTS);
const CRITERIA_LABELS = {
  industries: "Industry",
  company_sizes: "Company size",
  roles: "Role",
  seniorities: "Seniority",
  geographies: "Geography",
  technologies: "Technology",
  signals: "Buying signal",
  keywords: "Keyword",
};

const ALIASES = {
  industries: ["industries", "industry", "verticals", "vertical"],
  company_sizes: ["company_sizes", "company_size", "sizes", "size", "employee_ranges", "employees"],
  roles: ["roles", "role", "titles", "title", "job_titles", "job_title", "personas", "persona"],
  seniorities: ["seniorities", "seniority", "levels", "level"],
  geographies: ["geographies", "geography", "locations", "location", "regions", "region", "countries", "country"],
  technologies: ["technologies", "technology", "tech", "tech_stack", "tools"],
  signals: ["signals", "signal", "intent", "intent_signals", "triggers"],
  keywords: ["keywords", "keyword"],
  exclusions: ["exclusions", "exclusion", "exclude", "excluded", "exclude_industries", "exclude_companies", "exclude_domains"],
};

function toList(value) {
  if (value == null || value === "") return [];
  const raw = Array.isArray(value) ? value : String(value).split(/[,\n;]+/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const v = cleanText(item, 120);
    if (!v) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
    if (out.length >= 25) break;
  }
  return out;
}

export function normalizeCriteria(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const nested = src.criteria && typeof src.criteria === "object" ? src.criteria : {};
  const out = {};
  for (const key of [...CRITERIA_KEYS, "exclusions"]) {
    let values = [];
    for (const alias of ALIASES[key]) {
      values = values.concat(toList(src[alias]), toList(nested[alias]));
    }
    out[key] = [...new Map(values.map((v) => [v.toLowerCase(), v])).values()].slice(0, 25);
  }
  const min = Number(src.min_employees ?? nested.min_employees);
  const max = Number(src.max_employees ?? nested.max_employees);
  out.min_employees = Number.isFinite(min) && min > 0 ? Math.round(min) : null;
  out.max_employees = Number.isFinite(max) && max > 0 ? Math.round(max) : null;
  return out;
}

export function normalizeWeights(input = {}) {
  const out = { ...DEFAULT_ICP_WEIGHTS };
  if (input && typeof input === "object") {
    for (const key of CRITERIA_KEYS) {
      const n = Number(input[key]);
      if (Number.isFinite(n)) out[key] = clamp(Math.round(n * 10) / 10, 0, 40);
    }
  }
  return out;
}

export function deriveSeniority(title) {
  const t = " " + norm(title) + " ";
  if (!t.trim()) return null;
  if (/\b(founder|co founder|owner|principal|partner)\b/.test(t)) return "Owner or founder";
  if (/\b(ceo|cto|cfo|coo|cmo|cro|chief|president)\b/.test(t)) return "C-level";
  if (/\b(vp|vice president|svp|evp)\b/.test(t)) return "VP";
  if (/\b(director|head of)\b/.test(t)) return "Director";
  if (/\b(manager|lead|supervisor)\b/.test(t)) return "Manager";
  return "Individual contributor";
}

// Parse "11-50", "51 to 200", "1000+", "250" into a numeric range.
export function parseSizeRange(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return { min: value, max: value };
  const s = String(value).toLowerCase().replace(/,/g, "");
  const nums = (s.match(/\d+(?:\.\d+)?\s*k?/g) || []).map((x) => {
    const n = parseFloat(x);
    return /k/.test(x) ? n * 1000 : n;
  }).filter((n) => Number.isFinite(n) && n > 0);
  if (!nums.length) return null;
  if (/\+|plus|over|more than|at least/.test(s) && nums.length === 1) return { min: nums[0], max: Infinity };
  if (/under|less than|up to|below/.test(s) && nums.length === 1) return { min: 1, max: nums[0] };
  if (nums.length >= 2) return { min: Math.min(nums[0], nums[1]), max: Math.max(nums[0], nums[1]) };
  return { min: nums[0], max: nums[0] };
}

export function sizeMatches(criterion, leadSize) {
  const want = parseSizeRange(criterion);
  const have = parseSizeRange(leadSize);
  if (!want || !have) return false;
  return have.min <= want.max && want.min <= have.max;
}

function pick(obj, names) {
  for (const name of names) {
    const v = obj && obj[name];
    if (v != null && String(v).trim() !== "") return v;
  }
  return null;
}

// Flatten a contact, prospect row or plain object into the fields scoring
// understands. Custom JSON and custom values carry most firmographics,
// because the core contacts table only stores company and title.
export function extractLeadFields(row = {}) {
  const custom = typeof row.custom === "string" ? parseJSON(row.custom, {}) : (row.custom || {});
  const data = typeof row.data === "string" ? parseJSON(row.data, {}) : (row.data || {});
  const values = row.custom_values && typeof row.custom_values === "object" ? row.custom_values : {};
  const merged = { ...data, ...custom, ...values, ...row };
  const title = pick(merged, ["title", "job_title", "role"]);
  const location = pick(merged, ["location", "geography", "region"])
    || [pick(merged, ["city"]), pick(merged, ["state"]), pick(merged, ["country"])].filter(Boolean).join(", ")
    || null;
  const employees = pick(merged, ["employees", "employee_count", "company_employees", "headcount"]);
  const companySize = pick(merged, ["company_size", "size", "employee_range"]) || employees;
  const blobParts = [
    row.email, row.company, title, location,
    pick(merged, ["industry", "vertical"]), pick(merged, ["website", "domain"]),
    pick(merged, ["technologies", "technology", "tech_stack", "tools"]),
    pick(merged, ["signals", "signal", "intent", "intent_signals"]),
    pick(merged, ["notes", "description", "keywords"]),
    typeof row.custom === "string" ? row.custom : "",
    typeof row.data === "string" ? row.data : "",
  ];
  return {
    email: row.email ? String(row.email).toLowerCase() : null,
    first_name: row.first_name || null,
    last_name: row.last_name || null,
    company: row.company || pick(merged, ["company_name", "organization"]) || null,
    title: title || null,
    industry: pick(merged, ["industry", "vertical"]),
    company_size: companySize || null,
    employees: employees ? Number(employees) || null : null,
    seniority: pick(merged, ["seniority", "level"]) || deriveSeniority(title),
    geography: location,
    technologies: toList(pick(merged, ["technologies", "technology", "tech_stack", "tools"])),
    signals: toList(pick(merged, ["signals", "signal", "intent", "intent_signals", "triggers"])),
    keywords: toList(pick(merged, ["keywords", "keyword"])),
    domain: pick(merged, ["domain", "website"]) || (row.email ? String(row.email).split("@")[1] || null : null),
    blob: blobParts.filter(Boolean).join(" "),
  };
}

function valueMatches(criterion, leadValues, blob) {
  const want = norm(criterion);
  if (!want) return false;
  for (const value of leadValues || []) {
    const have = norm(value);
    if (!have) continue;
    if (have === want || have.includes(want) || want.includes(have)) return true;
    const wantTokens = want.split(" ").filter((t) => t.length > 2);
    const haveTokens = new Set(have.split(" "));
    if (wantTokens.length && wantTokens.every((t) => haveTokens.has(t))) return true;
  }
  const haystack = " " + norm(blob) + " ";
  return want.length > 2 && haystack.includes(want);
}

export function icpBand(score) {
  return score >= 75 ? "strong" : score >= 55 ? "good" : score >= 35 ? "possible" : "weak";
}

// Score one lead against criteria. Every point is itemised, dimensions
// with no criterion are skipped rather than counted against the lead,
// and an exclusion match caps the score and flags the lead disqualified.
export function scoreAgainstIcp(leadInput = {}, criteriaInput = {}, weightsInput = {}) {
  const criteria = normalizeCriteria(criteriaInput);
  const weights = normalizeWeights(weightsInput);
  const lead = leadInput && leadInput.blob !== undefined && leadInput.seniority !== undefined
    ? leadInput : extractLeadFields(leadInput);
  const leadValues = {
    industries: [lead.industry].filter(Boolean),
    company_sizes: [lead.company_size].filter(Boolean),
    roles: [lead.title].filter(Boolean),
    seniorities: [lead.seniority].filter(Boolean),
    geographies: [lead.geography].filter(Boolean),
    technologies: lead.technologies || [],
    signals: lead.signals || [],
    keywords: lead.keywords || [],
  };
  const reasons = [];
  const matched = [];
  let earned = 0;
  let possible = 0;

  for (const key of CRITERIA_KEYS) {
    const wanted = criteria[key] || [];
    if (!wanted.length) continue;
    const weight = weights[key];
    if (!(weight > 0)) continue;
    possible += weight;
    let hit = null;
    for (const criterion of wanted) {
      const ok = key === "company_sizes"
        ? sizeMatches(criterion, lead.company_size)
        : valueMatches(criterion, leadValues[key], lead.blob);
      if (ok) { hit = criterion; break; }
    }
    if (hit) {
      earned += weight;
      matched.push(key);
      reasons.push({ key, label: CRITERIA_LABELS[key], matched: true, weight,
        detail: CRITERIA_LABELS[key] + " matches \"" + hit + "\"." });
    } else {
      const known = leadValues[key].length ? leadValues[key].join(", ") : "not on file";
      reasons.push({ key, label: CRITERIA_LABELS[key], matched: false, weight,
        detail: CRITERIA_LABELS[key] + " is " + known + ", outside " + wanted.join(", ") + "." });
    }
  }

  if (criteria.min_employees != null || criteria.max_employees != null) {
    const weight = weights.company_sizes;
    possible += weight;
    const range = parseSizeRange(lead.company_size);
    const lo = criteria.min_employees ?? 1;
    const hi = criteria.max_employees ?? Infinity;
    const ok = !!range && range.min <= hi && lo <= range.max;
    if (ok) {
      earned += weight;
      if (!matched.includes("company_sizes")) matched.push("company_sizes");
      reasons.push({ key: "company_sizes", label: "Company size", matched: true, weight,
        detail: "Company size falls inside " + lo + " to " + (hi === Infinity ? "any" : hi) + " employees." });
    } else {
      reasons.push({ key: "company_sizes", label: "Company size", matched: false, weight,
        detail: "Company size is " + (lead.company_size || "not on file") + ", outside the target employee range." });
    }
  }

  let score;
  if (possible > 0) {
    score = (earned / possible) * 100;
    for (const reason of reasons) {
      reason.points = reason.matched ? round1((reason.weight / possible) * 100) : 0;
      reason.max_points = round1((reason.weight / possible) * 100);
      delete reason.weight;
    }
  } else {
    // No criteria yet: fall back to profile completeness so the queue
    // still ranks reachable, identifiable leads first.
    score = 0;
    const checks = [
      ["email", "Reachable email", !!lead.email, 15],
      ["company", "Known company", !!lead.company, 15],
      ["roles", "Known title", !!lead.title, 15],
    ];
    for (const [key, label, ok, points] of checks) {
      if (ok) { score += points; matched.push(key); }
      reasons.push({ key, label, matched: ok, points: ok ? points : 0, max_points: points,
        detail: ok ? label + " on file." : label + " is missing." });
    }
    reasons.push({ key: "criteria", label: "ICP criteria", matched: false, points: 0, max_points: 55,
      detail: "This profile has no criteria yet. Add industries, roles or sizes for a sharper score." });
  }

  const exclusion = (criteria.exclusions || []).find((x) =>
    valueMatches(x, [lead.company, lead.industry, lead.domain, lead.email].filter(Boolean), lead.blob));
  let disqualified = false;
  if (exclusion) {
    disqualified = true;
    score = Math.min(score, 10);
    reasons.push({ key: "exclusions", label: "Exclusion", matched: false, points: 0, max_points: 0,
      detail: "Matches the exclusion \"" + exclusion + "\", so this lead is disqualified." });
  }

  score = round1(clamp(score, 0, 100));
  return { score, band: icpBand(score), reasons, matched, disqualified,
    explanation: reasons.filter((r) => r.matched).map((r) => r.label.toLowerCase()).join(", ")
      || "No ICP criteria matched." };
}

function topValues(entries, max = 5) {
  // entries: [{value, weight}] aggregated case-insensitively.
  const counts = new Map();
  for (const entry of entries) {
    const value = cleanText(entry.value, 120);
    if (!value) continue;
    const key = value.toLowerCase();
    const current = counts.get(key) || { value, count: 0 };
    current.count += entry.weight || 1;
    counts.set(key, current);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).slice(0, max);
}

// Deterministic ICP generation from workspace evidence. Contacts who
// replied with interest or sit on a CRM deal count three times as much
// as an ordinary contact, so the profile leans toward proven fit.
export function buildCriteriaFromEvidence({ contacts = [], positiveContactIds = [], dealContactIds = [], manual = {} } = {}) {
  const positive = new Set(positiveContactIds.map(String));
  const deals = new Set(dealContactIds.map(String));
  const leads = contacts.map((row) => {
    const fields = extractLeadFields(row);
    const strong = positive.has(String(row.id)) || deals.has(String(row.id));
    return { row, fields, strong, weight: strong ? 3 : 1 };
  });
  const strongCount = leads.filter((l) => l.strong).length;
  const pickTop = (getter, max = 5) => {
    const ranked = topValues(leads.flatMap((l) => {
      const values = getter(l.fields);
      return (Array.isArray(values) ? values : [values]).filter(Boolean)
        .map((value) => ({ value, weight: l.weight }));
    }), max);
    // Keep values seen more than once, values backed by a strong contact,
    // or everything when the workspace is still small.
    return ranked
      .filter((r) => r.count >= 2 || leads.length <= 5 || strongCount > 0 && r.count >= 3)
      .map((r) => r.value);
  };
  const derived = {
    industries: pickTop((f) => f.industry),
    company_sizes: pickTop((f) => f.company_size),
    roles: pickTop((f) => f.title),
    seniorities: pickTop((f) => f.seniority, 3),
    geographies: pickTop((f) => f.geography),
    technologies: pickTop((f) => f.technologies),
    signals: pickTop((f) => f.signals),
    keywords: [],
    exclusions: [],
  };
  const manualCriteria = normalizeCriteria(manual);
  const merged = {};
  for (const key of [...CRITERIA_KEYS, "exclusions"]) {
    merged[key] = [...new Map(
      [...(manualCriteria[key] || []), ...(derived[key] || [])]
        .map((v) => [v.toLowerCase(), v]),
    ).values()].slice(0, 25);
  }
  merged.min_employees = manualCriteria.min_employees;
  merged.max_employees = manualCriteria.max_employees;

  const evidence = {
    contacts_analysed: leads.length,
    positive_reply_contacts: positive.size,
    deal_contacts: deals.size,
    strong_contacts: strongCount,
    top_titles: topValues(leads.map((l) => ({ value: l.fields.title, weight: l.weight })), 5),
    top_companies: topValues(leads.map((l) => ({ value: l.fields.company, weight: l.weight })), 5),
    top_industries: topValues(leads.map((l) => ({ value: l.fields.industry, weight: l.weight })), 5),
  };
  const parts = [];
  if (merged.roles.length) parts.push(merged.roles.slice(0, 3).join(", "));
  if (merged.seniorities.length) parts.push(merged.seniorities.slice(0, 2).join(" and ") + " level");
  if (merged.industries.length) parts.push("in " + merged.industries.slice(0, 3).join(", "));
  if (merged.company_sizes.length) parts.push("at companies of " + merged.company_sizes.slice(0, 2).join(" or ") + " employees");
  if (merged.geographies.length) parts.push("based in " + merged.geographies.slice(0, 3).join(", "));
  const summary = parts.length
    ? "Best fit looks like " + parts.join(", ") + ". Built from " + leads.length
      + " contact(s), including " + strongCount + " with an interested reply or a CRM deal."
    : "Not enough firmographic detail yet to describe a sharp profile. Add industries, roles, "
      + "company sizes or geographies, or import contacts with those fields, then generate again.";
  return { criteria: merged, derived, evidence, summary };
}

// Feedback nudges the weights of the dimensions that matched. Repeating
// the same verdict is a no-op; flipping a verdict reverses the old nudge
// before applying the new one.
export function applyFeedback(weightsInput, matched = [], feedback, previous = null) {
  const weights = normalizeWeights(weightsInput);
  const step = 2;
  const adjust = (verdict, direction) => {
    if (verdict !== "good" && verdict !== "bad") return;
    const delta = (verdict === "good" ? step : -step) * direction;
    for (const key of matched || []) {
      if (key in weights) weights[key] = clamp(round1(weights[key] + delta), 0, 40);
    }
  };
  if (previous && previous !== feedback) adjust(previous, -1);
  if (previous !== feedback) adjust(feedback, 1);
  return weights;
}

const SAMPLE_LEADS = [
  { first_name: "Sample", last_name: "Operations Lead", email: "sample.ops@example.com",
    company: "Sample Logistics Co", title: "VP of Operations",
    custom: { industry: "Logistics", company_size: "51-200", geography: "Austin, TX", signals: "Hiring" } },
  { first_name: "Sample", last_name: "Growth Lead", email: "sample.growth@example.com",
    company: "Sample Software Co", title: "Head of Growth",
    custom: { industry: "Software", company_size: "11-50", geography: "Denver, CO", technologies: "HubSpot" } },
  { first_name: "Sample", last_name: "Founder", email: "sample.founder@example.com",
    company: "Sample Agency Co", title: "Founder",
    custom: { industry: "Marketing services", company_size: "11-50", geography: "Remote" } },
];

export function sampleSuggestions(criteria, weights) {
  return SAMPLE_LEADS.map((lead) => {
    const fields = extractLeadFields(lead);
    const scored = scoreAgainstIcp(fields, criteria, weights);
    return { ...lead, fields, ...scored, is_sample: true, source: "sample" };
  }).sort((a, b) => b.score - a.score);
}

const TABLES = [
  `CREATE TABLE IF NOT EXISTS icp_profiles (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
     name TEXT NOT NULL, description TEXT, summary TEXT, criteria TEXT, weights TEXT,
     evidence TEXT, source TEXT NOT NULL DEFAULT 'manual', is_default INTEGER NOT NULL DEFAULT 0,
     created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_icp_profiles_org ON icp_profiles(org_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS lead_suggestions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
     icp_id TEXT NOT NULL, contact_id TEXT, prospect_row_id TEXT, email TEXT,
     first_name TEXT, last_name TEXT, company TEXT, title TEXT,
     score REAL NOT NULL DEFAULT 0, band TEXT, reasons TEXT, matched TEXT,
     status TEXT NOT NULL DEFAULT 'pending', is_sample INTEGER NOT NULL DEFAULT 0,
     source TEXT NOT NULL DEFAULT 'contact', feedback TEXT, feedback_note TEXT,
     accepted_list_id TEXT, accepted_campaign_id TEXT, accepted_contact_id TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL, decided_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_lead_suggestions_org ON lead_suggestions(org_id, status, score)`,
  `CREATE INDEX IF NOT EXISTS idx_lead_suggestions_icp ON lead_suggestions(org_id, icp_id, status)`,
];

export function createIcp(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity } = deps;
  const safeAll = async (env, sql, ...binds) => { try { return await all(env, sql, ...binds); } catch { return []; } };
  const safeOne = async (env, sql, ...binds) => { try { return await one(env, sql, ...binds); } catch { return null; } };
  const log = async (env, orgId, action, id, detail) => {
    try { if (logActivity) await logActivity(env, orgId, action, "icp_profile", id, detail); } catch {}
  };

  function presentProfile(row) {
    if (!row) return null;
    return {
      id: row.id, name: row.name, description: row.description || null,
      summary: row.summary || null,
      criteria: normalizeCriteria(parseJSON(row.criteria, {})),
      weights: normalizeWeights(parseJSON(row.weights, {})),
      evidence: parseJSON(row.evidence, {}),
      source: row.source || "manual",
      is_default: !!row.is_default,
      created_at: row.created_at, updated_at: row.updated_at,
    };
  }
  function presentSuggestion(row) {
    if (!row) return null;
    return {
      id: row.id, icp_id: row.icp_id, contact_id: row.contact_id || null,
      prospect_row_id: row.prospect_row_id || null, email: row.email || null,
      first_name: row.first_name || null, last_name: row.last_name || null,
      company: row.company || null, title: row.title || null,
      score: row.score, band: row.band || icpBand(row.score || 0),
      reasons: parseJSON(row.reasons, []), matched: parseJSON(row.matched, []),
      status: row.status, is_sample: !!row.is_sample,
      sample: !!row.is_sample,
      source: row.source || "contact",
      feedback: row.feedback || null, feedback_note: row.feedback_note || null,
      accepted_list_id: row.accepted_list_id || null,
      accepted_campaign_id: row.accepted_campaign_id || null,
      accepted_contact_id: row.accepted_contact_id || null,
      created_at: row.created_at, updated_at: row.updated_at, decided_at: row.decided_at || null,
    };
  }
  const getProfile = (env, orgId, id) =>
    one(env, `SELECT * FROM icp_profiles WHERE id=? AND org_id=?`, id, orgId);
  const getSuggestion = (env, orgId, id) =>
    one(env, `SELECT * FROM lead_suggestions WHERE id=? AND org_id=?`, id, orgId);

  async function resolveProfile(env, orgId, id) {
    if (id) return getProfile(env, orgId, id);
    return one(env, `SELECT * FROM icp_profiles WHERE org_id=? ORDER BY is_default DESC, updated_at DESC LIMIT 1`, orgId);
  }

  async function insertProfile(env, orgId, auth, fields) {
    const existing = await safeOne(env, `SELECT COUNT(*) AS n FROM icp_profiles WHERE org_id=?`, orgId);
    const makeDefault = fields.is_default || !existing || !existing.n;
    const id = uid();
    const t = nowISO();
    if (makeDefault) {
      await run(env, `UPDATE icp_profiles SET is_default=0 WHERE org_id=?`, orgId).catch(() => {});
    }
    await run(env,
      `INSERT INTO icp_profiles (id, org_id, name, description, summary, criteria, weights,
         evidence, source, is_default, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, fields.name, fields.description || null, fields.summary || null,
      JSON.stringify(fields.criteria), JSON.stringify(fields.weights),
      JSON.stringify(fields.evidence || {}), fields.source || "manual",
      makeDefault ? 1 : 0, (auth && auth.user_id) || null, t, t);
    return presentProfile(await getProfile(env, orgId, id));
  }

  // Gather workspace evidence. Every optional table is guarded so a
  // workspace without deals, prospects or custom values still works.
  async function gatherEvidence(env, orgId) {
    const contacts = await safeAll(env,
      `SELECT * FROM contacts WHERE org_id=? ORDER BY created_at DESC LIMIT 1000`, orgId);
    const customValues = await safeAll(env,
      `SELECT lead_id, name_lower, value FROM lead_custom_values WHERE org_id=? LIMIT 5000`, orgId);
    const byLead = new Map();
    for (const row of customValues) {
      if (!byLead.has(row.lead_id)) byLead.set(row.lead_id, {});
      byLead.get(row.lead_id)[row.name_lower] = row.value;
    }
    for (const contact of contacts) {
      if (byLead.has(contact.id)) contact.custom_values = byLead.get(contact.id);
    }
    const positiveRows = await safeAll(env,
      `SELECT DISTINCT contact_id FROM inbox_messages
        WHERE org_id=? AND contact_id IS NOT NULL
          AND classification IN ('interested','positive','meeting_booked')
          AND COALESCE(direction,'inbound')='inbound' LIMIT 1000`, orgId);
    const dealRows = await safeAll(env,
      `SELECT DISTINCT contact_id, status FROM deals
        WHERE org_id=? AND contact_id IS NOT NULL LIMIT 1000`, orgId);
    return {
      contacts,
      positiveContactIds: positiveRows.map((r) => r.contact_id),
      dealContactIds: dealRows.map((r) => r.contact_id),
      wonDealContacts: dealRows.filter((r) => r.status === "won").length,
    };
  }

  // Workers AI tidies the deterministic result when available. Only
  // aggregates and manual inputs are sent, never contact emails. Any
  // failure returns null and the deterministic profile stands.
  async function aiEnhance(env, built, manual) {
    try {
      const result = await aiComplete(env, {
        system: "You describe an ideal customer profile for outbound email. Reply with JSON only, no commentary. Never invent facts that are not in the evidence or the manual inputs.",
        prompt: "Evidence aggregates: " + JSON.stringify(built.evidence)
          + "\nDeterministic criteria: " + JSON.stringify(built.criteria)
          + "\nManual inputs: " + JSON.stringify(normalizeCriteria(manual))
          + "\nReturn JSON exactly like {\"summary\":\"one or two plain sentences\","
          + "\"criteria\":{\"industries\":[],\"company_sizes\":[],\"roles\":[],\"seniorities\":[],"
          + "\"geographies\":[],\"technologies\":[],\"signals\":[],\"keywords\":[],\"exclusions\":[]}}",
        maxTokens: 700,
      });
      if (!result || !result.ok || !result.text) return null;
      const text = String(result.text).replace(/```(?:json)?/gi, "").trim();
      const start = text.indexOf("{"), end = text.lastIndexOf("}");
      if (start < 0 || end <= start) return null;
      const parsed = JSON.parse(text.slice(start, end + 1));
      const criteria = normalizeCriteria(parsed.criteria || parsed);
      const hasAny = CRITERIA_KEYS.some((k) => criteria[k].length);
      if (!hasAny && !parsed.summary) return null;
      const merged = {};
      for (const key of [...CRITERIA_KEYS, "exclusions"]) {
        merged[key] = [...new Map(
          [...(built.criteria[key] || []), ...(criteria[key] || [])]
            .map((v) => [v.toLowerCase(), v]),
        ).values()].slice(0, 25);
      }
      merged.min_employees = built.criteria.min_employees;
      merged.max_employees = built.criteria.max_employees;
      return {
        criteria: merged,
        summary: cleanText(parsed.summary, 600) || built.summary,
        provider: result.provider || "workers_ai",
      };
    } catch {
      return null;
    }
  }

  async function campaignContactIds(env, orgId) {
    const ids = new Set();
    const viaLists = await safeAll(env,
      `SELECT DISTINCT lc.contact_id AS id FROM list_contacts lc
         JOIN campaigns c ON c.list_id = lc.list_id
        WHERE lc.org_id=? AND c.org_id=? LIMIT 10000`, orgId, orgId);
    const viaSends = await safeAll(env,
      `SELECT DISTINCT contact_id AS id FROM scheduled_sends
        WHERE org_id=? AND campaign_id IS NOT NULL AND contact_id IS NOT NULL LIMIT 10000`, orgId);
    for (const row of [...viaLists, ...viaSends]) if (row.id) ids.add(String(row.id));
    return ids;
  }

  // Candidate pool: contacts plus prospect rows whose email is not
  // already a contact. Suppressed and opted-out leads never enter.
  async function candidatePool(env, orgId) {
    const { contacts } = await gatherEvidence(env, orgId);
    const suppressedRows = await safeAll(env,
      `SELECT email FROM suppressions WHERE org_id=? LIMIT 10000`, orgId);
    const suppressed = new Set(suppressedRows.map((r) => String(r.email || "").toLowerCase()));
    const inCampaign = await campaignContactIds(env, orgId);
    const blockedStatus = new Set(["unsubscribed", "bounced", "complained", "suppressed"]);
    const pool = [];
    const contactEmails = new Set();
    for (const contact of contacts) {
      const email = String(contact.email || "").toLowerCase();
      if (email) contactEmails.add(email);
      pool.push({
        kind: "contact", contact_id: contact.id, prospect_row_id: null,
        row: contact, fields: extractLeadFields(contact),
        in_campaign: inCampaign.has(String(contact.id)),
        blocked: blockedStatus.has(String(contact.status || "").toLowerCase()) || suppressed.has(email),
      });
    }
    const prospects = await safeAll(env,
      `SELECT * FROM prospect_rows WHERE org_id=? ORDER BY created_at DESC LIMIT 1000`, orgId);
    for (const prospect of prospects) {
      const email = String(prospect.email || "").toLowerCase();
      if (email && contactEmails.has(email)) continue;
      pool.push({
        kind: "prospect", contact_id: null, prospect_row_id: prospect.id,
        row: prospect, fields: extractLeadFields(prospect),
        in_campaign: false,
        blocked: blockedStatus.has(String(prospect.verification_status || "").toLowerCase())
          || (email ? suppressed.has(email) : false),
      });
    }
    return pool;
  }

  async function generateSuggestions(env, orgId, profile, options = {}) {
    const presented = presentProfile(profile);
    const limit = clamp(parseInt(options.limit, 10) || 25, 1, 100);
    const minScore = Number.isFinite(Number(options.min_score)) ? Number(options.min_score) : 25;
    const pool = await candidatePool(env, orgId);
    const eligible = pool.filter((c) => !c.in_campaign && !c.blocked && c.fields.email);
    const scored = eligible
      .map((candidate) => ({ candidate, ...scoreAgainstIcp(candidate.fields, presented.criteria, presented.weights) }))
      .filter((s) => !s.disqualified && s.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const existing = await safeAll(env,
      `SELECT * FROM lead_suggestions WHERE org_id=? AND icp_id=?`, orgId, profile.id);
    const existingByKey = new Map();
    for (const row of existing) {
      const key = row.contact_id ? "c:" + row.contact_id
        : row.prospect_row_id ? "p:" + row.prospect_row_id
        : "e:" + String(row.email || "").toLowerCase();
      existingByKey.set(key, row);
    }

    const created = [], updated = [], skipped = [];
    const t = nowISO();
    const upsert = async (item) => {
      const prior = existingByKey.get(item.key);
      if (prior && prior.status !== "pending") { skipped.push(prior.id); return; }
      if (prior) {
        await run(env,
          `UPDATE lead_suggestions SET score=?, band=?, reasons=?, matched=?, updated_at=?
            WHERE id=? AND org_id=?`,
          item.score, item.band, JSON.stringify(item.reasons), JSON.stringify(item.matched),
          t, prior.id, orgId);
        updated.push(prior.id);
        return;
      }
      const id = uid();
      await run(env,
        `INSERT INTO lead_suggestions (id, org_id, icp_id, contact_id, prospect_row_id, email,
           first_name, last_name, company, title, score, band, reasons, matched, status,
           is_sample, source, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, profile.id, item.contact_id, item.prospect_row_id, item.email,
        item.first_name, item.last_name, item.company, item.title, item.score, item.band,
        JSON.stringify(item.reasons), JSON.stringify(item.matched), "pending",
        item.is_sample ? 1 : 0, item.source, t, t);
      created.push(id);
    };

    for (const s of scored) {
      const f = s.candidate.fields;
      await upsert({
        key: s.candidate.contact_id ? "c:" + s.candidate.contact_id : "p:" + s.candidate.prospect_row_id,
        contact_id: s.candidate.contact_id, prospect_row_id: s.candidate.prospect_row_id,
        email: f.email, first_name: f.first_name, last_name: f.last_name,
        company: f.company, title: f.title, score: s.score, band: s.band,
        reasons: s.reasons, matched: s.matched, is_sample: false, source: s.candidate.kind,
      });
    }

    let sample = false;
    if (!pool.length && options.include_sample !== false) {
      sample = true;
      for (const s of sampleSuggestions(presented.criteria, presented.weights)) {
        await upsert({
          key: "e:" + s.email, contact_id: null, prospect_row_id: null,
          email: s.email, first_name: s.first_name, last_name: s.last_name,
          company: s.company, title: s.title, score: s.score, band: s.band,
          reasons: s.reasons, matched: s.matched, is_sample: true, source: "sample",
        });
      }
    }

    const ids = [...created, ...updated];
    const rows = [];
    for (const id of ids) rows.push(presentSuggestion(await getSuggestion(env, orgId, id)));
    rows.sort((a, b) => b.score - a.score);
    return {
      icp_id: profile.id,
      created: created.length, updated: updated.length, skipped_decided: skipped.length,
      candidates_considered: eligible.length,
      pool_size: pool.length,
      sample,
      note: sample
        ? "This workspace has no contacts or prospects yet, so these are clearly labelled sample suggestions. Import or add real leads, then generate again. Sample suggestions cannot be added to a list or campaign."
        : eligible.length
          ? "Suggestions come from contacts and prospects who are not in any campaign yet."
          : "No contacts or prospects are waiting outside a campaign, so nothing new was suggested.",
      suggestions: rows,
    };
  }

  async function resolveTargetList(env, orgId, profile, body) {
    let listId = body.list_id || null;
    let campaignId = body.campaign_id || null;
    if (campaignId) {
      const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, campaignId, orgId);
      if (!campaign) return { error: failCode("Campaign not found.", 404, "not_found") };
      if (!listId) listId = campaign.list_id || null;
      if (!listId) {
        listId = uid();
        const t = nowISO();
        await run(env,
          `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
          listId, orgId, cleanText(campaign.name + " leads", 120) || "Campaign leads",
          "Leads accepted from ICP suggestions", t, t);
        await run(env, `UPDATE campaigns SET list_id=?, updated_at=? WHERE id=? AND org_id=?`,
          listId, t, campaign.id, orgId);
      }
    }
    if (!listId && body.create_list_name) {
      listId = uid();
      const t = nowISO();
      await run(env,
        `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
        listId, orgId, cleanText(body.create_list_name, 120), "Leads accepted from ICP suggestions", t, t);
    }
    if (!listId) {
      const name = cleanText("ICP suggestions: " + (profile ? profile.name : "profile"), 120);
      const found = await safeOne(env,
        `SELECT id FROM lists WHERE org_id=? AND name=? ORDER BY created_at ASC LIMIT 1`, orgId, name);
      if (found) listId = found.id;
      else {
        listId = uid();
        const t = nowISO();
        await run(env,
          `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
          listId, orgId, name, "Leads accepted from ICP suggestions", t, t);
      }
    }
    const list = await one(env, `SELECT id, name FROM lists WHERE id=? AND org_id=?`, listId, orgId);
    if (!list) return { error: failCode("Contact list not found.", 404, "not_found") };
    return { list_id: list.id, list_name: list.name, campaign_id: campaignId };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || (seg[1] !== "icp" && seg[1] !== "lead-suggestions") || !auth) return null;
    const method = req.method;
    const orgId = auth.org_id;

    if (seg[1] === "icp") {
      if (method === "GET" && !seg[2]) {
        const rows = await all(env,
          `SELECT * FROM icp_profiles WHERE org_id=? ORDER BY is_default DESC, updated_at DESC LIMIT ?`,
          orgId, pageLimit(url, 50, 200));
        const counts = await safeAll(env,
          `SELECT icp_id, status, COUNT(*) AS n FROM lead_suggestions WHERE org_id=? GROUP BY icp_id, status`, orgId);
        return json(rows.map((row) => {
          const presented = presentProfile(row);
          presented.suggestion_counts = {};
          for (const c of counts.filter((x) => x.icp_id === row.id)) {
            presented.suggestion_counts[c.status] = c.n;
          }
          return presented;
        }));
      }

      if (method === "POST" && seg[2] === "generate" && !seg[3]) {
        const w = requireWrite(auth); if (w) return w;
        const body = await bodyJSON(req);
        const gathered = await gatherEvidence(env, orgId);
        const built = buildCriteriaFromEvidence({ ...gathered, manual: body });
        let criteria = built.criteria;
        let summary = built.summary;
        let source = "generated";
        let aiProvider = null;
        if (body.use_ai !== false) {
          const enhanced = await aiEnhance(env, built, body);
          if (enhanced) {
            criteria = enhanced.criteria;
            summary = enhanced.summary;
            source = "ai_assisted";
            aiProvider = enhanced.provider;
          }
        }
        const profile = await insertProfile(env, orgId, auth, {
          name: cleanText(body.name, 120) || "Generated ICP",
          description: cleanText(body.description, 500) || null,
          summary, criteria,
          weights: normalizeWeights(body.weights),
          evidence: { ...built.evidence, won_deal_contacts: gathered.wonDealContacts, ai_provider: aiProvider },
          source,
          is_default: !!body.is_default,
        });
        await log(env, orgId, "icp_generated", profile.id,
          profile.name + " from " + built.evidence.contacts_analysed + " contacts (" + source + ")");
        return json({ ...profile, ai_used: source === "ai_assisted" }, 201);
      }

      if (method === "POST" && !seg[2]) {
        const w = requireWrite(auth); if (w) return w;
        const body = await bodyJSON(req);
        const name = cleanText(body.name, 120);
        if (!name) return failCode("Give the ICP profile a name.");
        const profile = await insertProfile(env, orgId, auth, {
          name,
          description: cleanText(body.description, 500) || null,
          summary: cleanText(body.summary, 600) || null,
          criteria: normalizeCriteria(body),
          weights: normalizeWeights(body.weights),
          evidence: {},
          source: "manual",
          is_default: !!body.is_default,
        });
        await log(env, orgId, "icp_created", profile.id, profile.name);
        return json(profile, 201);
      }

      if (seg[2]) {
        const profile = await getProfile(env, orgId, seg[2]);
        if (!profile) return failCode("ICP profile not found.", 404, "not_found");
        const presented = presentProfile(profile);

        if (method === "GET" && !seg[3]) return json(presented);

        if ((method === "PATCH" || method === "PUT") && !seg[3]) {
          const w = requireWrite(auth); if (w) return w;
          const body = await bodyJSON(req);
          const name = body.name !== undefined ? cleanText(body.name, 120) : profile.name;
          if (!name) return failCode("Give the ICP profile a name.");
          const criteria = body.criteria !== undefined || CRITERIA_KEYS.some((k) => body[k] !== undefined)
            || body.exclusions !== undefined
            ? normalizeCriteria(body.criteria !== undefined ? { ...body, criteria: body.criteria } : body)
            : presented.criteria;
          const weights = body.weights !== undefined ? normalizeWeights(body.weights) : presented.weights;
          if (body.is_default) {
            await run(env, `UPDATE icp_profiles SET is_default=0 WHERE org_id=?`, orgId);
          }
          await run(env,
            `UPDATE icp_profiles SET name=?, description=?, summary=?, criteria=?, weights=?,
               is_default=?, updated_at=? WHERE id=? AND org_id=?`,
            name,
            body.description !== undefined ? cleanText(body.description, 500) || null : profile.description,
            body.summary !== undefined ? cleanText(body.summary, 600) || null : profile.summary,
            JSON.stringify(criteria), JSON.stringify(weights),
            body.is_default ? 1 : profile.is_default, nowISO(), profile.id, orgId);
          return json(presentProfile(await getProfile(env, orgId, profile.id)));
        }

        if (method === "DELETE" && !seg[3]) {
          const w = requireWrite(auth); if (w) return w;
          await run(env, `DELETE FROM lead_suggestions WHERE org_id=? AND icp_id=?`, orgId, profile.id);
          await run(env, `DELETE FROM icp_profiles WHERE id=? AND org_id=?`, profile.id, orgId);
          await log(env, orgId, "icp_deleted", profile.id, profile.name);
          return json({ deleted: true, id: profile.id });
        }

        if (method === "POST" && seg[3] === "default") {
          const w = requireWrite(auth); if (w) return w;
          await run(env, `UPDATE icp_profiles SET is_default=0 WHERE org_id=?`, orgId);
          await run(env, `UPDATE icp_profiles SET is_default=1, updated_at=? WHERE id=? AND org_id=?`,
            nowISO(), profile.id, orgId);
          return json(presentProfile(await getProfile(env, orgId, profile.id)));
        }

        if (method === "POST" && seg[3] === "score") {
          const body = await bodyJSON(req);
          const pool = await candidatePool(env, orgId);
          const wanted = Array.isArray(body.contact_ids) && body.contact_ids.length
            ? new Set(body.contact_ids.map(String)) : null;
          const minScore = Number.isFinite(Number(body.min_score)) ? Number(body.min_score) : null;
          const results = pool
            .filter((c) => !wanted || (c.contact_id && wanted.has(String(c.contact_id))))
            .map((candidate) => ({
              contact_id: candidate.contact_id,
              prospect_row_id: candidate.prospect_row_id,
              source: candidate.kind,
              in_campaign: candidate.in_campaign,
              blocked: candidate.blocked,
              email: candidate.fields.email,
              first_name: candidate.fields.first_name,
              last_name: candidate.fields.last_name,
              company: candidate.fields.company,
              title: candidate.fields.title,
              ...scoreAgainstIcp(candidate.fields, presented.criteria, presented.weights),
            }))
            .filter((r) => minScore == null || r.score >= minScore)
            .sort((a, b) => b.score - a.score)
            .slice(0, clamp(parseInt(body.limit, 10) || 100, 1, 500));
          return json({ icp_id: profile.id, scored: results.length, results });
        }

        if (method === "POST" && seg[3] === "suggestions" && seg[4] === "generate") {
          const w = requireWrite(auth); if (w) return w;
          const body = await bodyJSON(req);
          const result = await generateSuggestions(env, orgId, profile, body);
          await log(env, orgId, "lead_suggestions_generated", profile.id,
            result.created + " new, " + result.updated + " refreshed");
          return json(result, 201);
        }
      }
      return failCode("Not found.", 404, "not_found");
    }

    // Lead suggestions queue.
    if (method === "GET" && !seg[2]) {
      const status = url.searchParams.get("status") || "pending";
      const icpId = url.searchParams.get("icp_id");
      const minScore = parseFloat(url.searchParams.get("min_score") || "");
      let sql = `SELECT * FROM lead_suggestions WHERE org_id=?`;
      const binds = [orgId];
      if (status !== "all") { sql += " AND status=?"; binds.push(status); }
      if (icpId) { sql += " AND icp_id=?"; binds.push(icpId); }
      if (Number.isFinite(minScore)) { sql += " AND score>=?"; binds.push(minScore); }
      sql += " ORDER BY score DESC, created_at DESC LIMIT ?";
      binds.push(pageLimit(url, 100, 500));
      const rows = await all(env, sql, ...binds);
      return json(rows.map(presentSuggestion));
    }

    if (method === "POST" && seg[2] === "generate" && !seg[3]) {
      const w = requireWrite(auth); if (w) return w;
      const body = await bodyJSON(req);
      const profile = await resolveProfile(env, orgId, body.icp_id || body.profile_id);
      if (!profile) {
        return failCode("Create or generate an ICP profile first, then generate suggestions.", 400, "no_icp_profile");
      }
      const result = await generateSuggestions(env, orgId, profile, body);
      await log(env, orgId, "lead_suggestions_generated", profile.id,
        result.created + " new, " + result.updated + " refreshed");
      return json(result, 201);
    }

    if (seg[2]) {
      const suggestion = await getSuggestion(env, orgId, seg[2]);
      if (!suggestion) return failCode("Lead suggestion not found.", 404, "not_found");

      if (method === "GET" && !seg[3]) return json(presentSuggestion(suggestion));

      if (method === "POST" && seg[3] === "accept") {
        const w = requireWrite(auth); if (w) return w;
        if (suggestion.is_sample) {
          return failCode(
            "This is a sample suggestion, so it cannot be added to a list or campaign. Import real leads, then generate suggestions again.",
            409, "sample_suggestion");
        }
        if (suggestion.status === "accepted") return json(presentSuggestion(suggestion));
        const body = await bodyJSON(req);
        const profile = await getProfile(env, orgId, suggestion.icp_id);
        const target = await resolveTargetList(env, orgId, profile, body);
        if (target.error) return target.error;

        let contactId = suggestion.contact_id || null;
        if (contactId) {
          const contact = await one(env, `SELECT id FROM contacts WHERE id=? AND org_id=?`, contactId, orgId);
          if (!contact) contactId = null;
        }
        if (!contactId) {
          if (!suggestion.email) return failCode("This suggestion has no email address to add.");
          const suppressed = await safeOne(env,
            `SELECT id FROM suppressions WHERE org_id=? AND email=?`, orgId, suggestion.email);
          if (suppressed) {
            return failCode("This lead is suppressed or unsubscribed, so it cannot be added.", 409, "suppressed");
          }
          const existingContact = await one(env,
            `SELECT id FROM contacts WHERE org_id=? AND email=?`, orgId, suggestion.email);
          if (existingContact) contactId = existingContact.id;
          else {
            contactId = uid();
            const t = nowISO();
            await run(env,
              `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, custom, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
              contactId, orgId, suggestion.email, suggestion.first_name, suggestion.last_name,
              suggestion.company, suggestion.title, "active",
              JSON.stringify({ source: "icp_suggestion", icp_id: suggestion.icp_id }), t, t);
          }
        }
        await run(env,
          `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
          uid(), orgId, target.list_id, contactId, nowISO());
        const t = nowISO();
        await run(env,
          `UPDATE lead_suggestions SET status='accepted', accepted_list_id=?, accepted_campaign_id=?,
             accepted_contact_id=?, decided_at=?, updated_at=? WHERE id=? AND org_id=?`,
          target.list_id, target.campaign_id, contactId, t, t, suggestion.id, orgId);
        await log(env, orgId, "lead_suggestion_accepted", suggestion.icp_id,
          (suggestion.email || contactId) + " added to " + target.list_name);
        return json({
          ...presentSuggestion(await getSuggestion(env, orgId, suggestion.id)),
          list_id: target.list_id, list_name: target.list_name,
          campaign_id: target.campaign_id, contact_id: contactId,
        });
      }

      if (method === "POST" && seg[3] === "dismiss") {
        const w = requireWrite(auth); if (w) return w;
        const t = nowISO();
        await run(env,
          `UPDATE lead_suggestions SET status='dismissed', decided_at=?, updated_at=? WHERE id=? AND org_id=?`,
          t, t, suggestion.id, orgId);
        return json(presentSuggestion(await getSuggestion(env, orgId, suggestion.id)));
      }

      if (method === "POST" && seg[3] === "restore") {
        const w = requireWrite(auth); if (w) return w;
        if (suggestion.status === "accepted") {
          return failCode("An accepted suggestion stays accepted. Remove the lead from its list if needed.", 409, "already_accepted");
        }
        await run(env,
          `UPDATE lead_suggestions SET status='pending', decided_at=NULL, updated_at=? WHERE id=? AND org_id=?`,
          nowISO(), suggestion.id, orgId);
        return json(presentSuggestion(await getSuggestion(env, orgId, suggestion.id)));
      }

      if (method === "POST" && seg[3] === "feedback") {
        const w = requireWrite(auth); if (w) return w;
        const body = await bodyJSON(req);
        const raw = String(body.feedback || body.verdict || "").toLowerCase();
        const feedback = ["good", "good_fit", "positive"].includes(raw) ? "good"
          : ["bad", "bad_fit", "negative"].includes(raw) ? "bad" : null;
        if (!feedback) return failCode("Feedback must be good or bad fit.");
        const profile = await getProfile(env, orgId, suggestion.icp_id);
        let weights = null;
        if (profile) {
          const presented = presentProfile(profile);
          weights = applyFeedback(presented.weights, parseJSON(suggestion.matched, []),
            feedback, suggestion.feedback || null);
          await run(env, `UPDATE icp_profiles SET weights=?, updated_at=? WHERE id=? AND org_id=?`,
            JSON.stringify(weights), nowISO(), profile.id, orgId);
        }
        await run(env,
          `UPDATE lead_suggestions SET feedback=?, feedback_note=?, updated_at=? WHERE id=? AND org_id=?`,
          feedback, cleanText(body.note, 500) || null, nowISO(), suggestion.id, orgId);
        await log(env, orgId, "lead_suggestion_feedback", suggestion.icp_id,
          feedback + " fit: " + (suggestion.email || suggestion.id));
        return json({
          ...presentSuggestion(await getSuggestion(env, orgId, suggestion.id)),
          weights,
          note: "Weights for the dimensions that matched were adjusted. Generate suggestions again to re-rank the queue.",
        });
      }
    }
    return failCode("Not found.", 404, "not_found");
  }

  const ui = `<script>
window._icpProfiles = window._icpProfiles || [];
window._icpSelected = window._icpSelected || "";
window._icpSuggestions = window._icpSuggestions || [];
window._icpLists = window._icpLists || [];
window._icpCampaigns = window._icpCampaigns || [];
window._icpNote = window._icpNote || "";
function icpProfile() {
  var found = window._icpProfiles.filter(function (p) { return String(p.id) === String(window._icpSelected); })[0];
  return found || window._icpProfiles[0] || null;
}
function icpCriteriaText(profile) {
  var c = (profile && profile.criteria) || {};
  var labels = { industries: "Industries", company_sizes: "Company sizes", roles: "Roles",
    seniorities: "Seniority", geographies: "Geographies", technologies: "Technologies",
    signals: "Buying signals", keywords: "Keywords", exclusions: "Exclusions" };
  var rows = Object.keys(labels).filter(function (k) { return (c[k] || []).length; }).map(function (k) {
    return '<div style="min-width:0;overflow-wrap:anywhere"><span class="strong">' + esc(labels[k]) + ":</span> "
      + esc(c[k].join(", ")) + "</div>";
  });
  if (c.min_employees || c.max_employees) {
    rows.push('<div style="min-width:0"><span class="strong">Employee range:</span> '
      + esc((c.min_employees || "1") + " to " + (c.max_employees || "any")) + "</div>");
  }
  return rows.length ? rows.join("") : '<p class="muted" style="margin:0">No criteria yet. Edit this profile or generate one from your workspace data.</p>';
}
function icpReasonsHtml(reasons) {
  var rows = (reasons || []).map(function (r) {
    var sign = r.matched ? "+" + r.points : "0";
    return '<div style="min-width:0;overflow-wrap:anywhere">' + badge(sign, r.matched ? "badge-green" : "badge-gray")
      + " <span class=\\"strong\\">" + esc(r.label) + ":</span> " + esc(r.detail) + "</div>";
  });
  return rows.length ? rows.join("") : '<span class="muted">No scoring detail recorded.</span>';
}
function icpScoreBadge(s) {
  var kind = s.band === "strong" ? "badge-green" : s.band === "good" ? "badge-blue"
    : s.band === "possible" ? "badge-amber" : "badge-gray";
  return badge(Math.round(s.score) + " " + s.band, kind);
}
function viewIcp() {
  loading("ICP & Lead Suggestions");
  Promise.all([
    safe(api("/api/icp"), []),
    safe(api("/api/lists"), []),
    safe(api("/api/campaigns"), [])
  ]).then(function (r) {
    window._icpProfiles = listOf(r[0]);
    window._icpLists = listOf(r[1]);
    window._icpCampaigns = listOf(r[2]);
    if (!window._icpSelected && window._icpProfiles.length) {
      window._icpSelected = window._icpProfiles[0].id;
    }
    var profile = icpProfile();
    var suggestionsPath = "/api/lead-suggestions?status=pending"
      + (profile ? "&icp_id=" + encodeURIComponent(profile.id) : "");
    return safe(api(suggestionsPath), []).then(function (suggestions) {
      window._icpSuggestions = listOf(suggestions);
      icpRender();
    });
  }).catch(function (e) { failView("ICP & Lead Suggestions", e); });
}
function icpRender() {
  var profile = icpProfile();
  var profileRows = window._icpProfiles.map(function (p) {
    var counts = p.suggestion_counts || {};
    return '<tr><td style="min-width:0;overflow-wrap:anywhere"><span class="strong">' + esc(p.name) + "</span>"
      + (p.is_default ? " " + badge("Default", "badge-blue") : "")
      + " " + badge(p.source === "ai_assisted" ? "AI assisted" : p.source === "generated" ? "Generated" : "Manual", "badge-gray")
      + (p.summary ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(p.summary) + "</div>" : "")
      + '</td><td>' + (counts.pending || 0) + ' pending<div class="muted">'
      + (counts.accepted || 0) + " accepted, " + (counts.dismissed || 0) + ' dismissed</div></td>'
      + '<td class="muted">' + fmtDate(p.updated_at) + "</td>"
      + '<td><div class="row-tight" style="flex-wrap:wrap">'
      + '<button class="btn-ghost btn-sm" onclick="icpSelect(' + q(p.id) + ')">View profile</button>'
      + '<button class="btn-ghost btn-sm" onclick="icpGenerateSuggestions(' + q(p.id) + ')">Generate suggestions</button>'
      + '<button class="btn-ghost btn-sm" onclick="icpEdit(' + q(p.id) + ')">Edit</button>'
      + (p.is_default ? "" : '<button class="btn-ghost btn-sm" onclick="icpMakeDefault(' + q(p.id) + ')">Make default</button>')
      + '<button class="btn-danger btn-sm" onclick="icpDelete(' + q(p.id) + "," + q(p.name) + ')">Delete</button>'
      + "</div></td></tr>";
  });
  var detail = "";
  if (profile) {
    var ev = profile.evidence || {};
    var weights = profile.weights || {};
    var weightText = Object.keys(weights).map(function (k) {
      return k.replace(/_/g, " ") + " " + weights[k];
    }).join(", ");
    detail = '<div class="card" style="min-width:0"><h2 style="margin-top:0;overflow-wrap:anywhere">' + esc(profile.name) + "</h2>"
      + (profile.summary ? '<p style="overflow-wrap:anywhere">' + esc(profile.summary) + "</p>" : "")
      + '<div style="display:grid;gap:6px;min-width:0">' + icpCriteriaText(profile) + "</div>"
      + '<p class="muted" style="overflow-wrap:anywhere">Weights: ' + esc(weightText) + "</p>"
      + (ev.contacts_analysed != null
        ? '<p class="muted">Evidence: ' + esc(ev.contacts_analysed) + " contacts analysed, "
          + esc(ev.strong_contacts || 0) + " with an interested reply or a CRM deal.</p>" : "")
      + '<div class="row" style="flex-wrap:wrap;margin-top:12px">'
      + '<button class="btn" onclick="icpGenerateSuggestions(' + q(profile.id) + ')">Generate lead suggestions</button>'
      + '<button class="btn-ghost" onclick="icpScoreExisting(' + q(profile.id) + ')">Score existing leads</button>'
      + '<button class="btn-ghost" onclick="icpEdit(' + q(profile.id) + ')">Edit criteria</button>'
      + "</div></div>";
  }
  var listOptions = '<option value="">Default ICP suggestions list</option>' + window._icpLists.map(function (l) {
    return '<option value="' + esc(l.id) + '">' + esc(l.name) + "</option>";
  }).join("");
  var campaignOptions = '<option value="">No campaign</option>' + window._icpCampaigns.map(function (c) {
    return '<option value="' + esc(c.id) + '">' + esc(c.name) + "</option>";
  }).join("");
  var suggestionRows = window._icpSuggestions.map(function (s) {
    var name = [s.first_name, s.last_name].filter(Boolean).join(" ") || s.email || "Lead";
    return '<tr><td style="min-width:0;overflow-wrap:anywhere"><span class="strong">' + esc(name) + "</span>"
      + (s.is_sample ? " " + badge("Sample suggestion", "badge-amber") : "")
      + '<div class="muted" style="overflow-wrap:anywhere">' + esc(s.email || "") + "</div>"
      + '<div style="overflow-wrap:anywhere">' + esc([s.title, s.company].filter(Boolean).join(" at ")) + "</div>"
      + (s.feedback ? '<div>' + badge(s.feedback === "good" ? "Good fit" : "Bad fit", s.feedback === "good" ? "badge-green" : "badge-red") + "</div>" : "")
      + "</td><td>" + icpScoreBadge(s) + "</td>"
      + '<td style="min-width:0"><div style="display:grid;gap:4px;min-width:0">' + icpReasonsHtml(s.reasons) + "</div></td>"
      + '<td><div class="row-tight" style="flex-wrap:wrap">'
      + (s.is_sample
        ? '<span class="muted">Sample only. Add real leads to accept suggestions.</span>'
        : '<button class="btn btn-sm" onclick="icpAccept(' + q(s.id) + ')">Accept</button>')
      + '<button class="btn-ghost btn-sm" onclick="icpFeedback(' + q(s.id) + "," + q("good") + ')">Good fit</button>'
      + '<button class="btn-ghost btn-sm" onclick="icpFeedback(' + q(s.id) + "," + q("bad") + ')">Bad fit</button>'
      + '<button class="btn-ghost btn-sm" onclick="icpDismiss(' + q(s.id) + ')">Dismiss</button>'
      + "</div></td></tr>";
  });
  shell(head("ICP & Lead Suggestions",
    "Generate an ideal customer profile from your contacts, interested replies and CRM deals, then review scored lead suggestions before adding anyone to a list or campaign.",
    '<button class="btn" onclick="icpGenerateForm()">Generate ICP from workspace</button>'
    + '<button class="btn-ghost" onclick="icpCreateForm()">Create ICP manually</button>')
    + (window._icpNote ? '<div class="card"><p style="margin:0;overflow-wrap:anywhere">' + esc(window._icpNote) + "</p></div>" : "")
    + (profileRows.length
      ? table(["ICP profile", "Suggestions", "Updated", "Actions"], profileRows)
      : emptyState("No ICP profile yet",
          "Generate one from your workspace data, or create one manually with industries, roles, company sizes and geographies.",
          '<button class="btn" onclick="icpGenerateForm()">Generate ICP from workspace</button> '
          + '<button class="btn-ghost" onclick="icpCreateForm()">Create ICP manually</button>'))
    + detail
    + '<div class="card" style="min-width:0"><h2 style="margin-top:0">Lead suggestions queue</h2>'
    + '<p class="muted">Suggestions come from contacts and prospects who are not in any campaign yet. Choose where accepted leads go, then accept, dismiss, or mark fit to tune the scoring weights. Sample suggestions appear only when this workspace has no lead data, and they cannot be accepted.</p>'
    + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:12px;min-width:0">'
    + '<div style="min-width:0"><label for="icp-target-list">Add accepted leads to list</label>'
    + '<select id="icp-target-list" style="width:100%;min-width:0">' + listOptions + "</select></div>"
    + '<div style="min-width:0"><label for="icp-target-campaign">Or add to campaign</label>'
    + '<select id="icp-target-campaign" style="width:100%;min-width:0">' + campaignOptions + "</select>"
    + '<p class="help">A campaign choice uses that campaign list, creating one if needed.</p></div></div></div>'
    + (suggestionRows.length
      ? table(["Lead", "Fit score", "Why this score", "Actions"], suggestionRows)
      : emptyState("No pending suggestions",
          profile ? "Generate suggestions for the selected profile. Leads already in a campaign, suppressed leads and dismissed suggestions are left out."
            : "Create or generate an ICP profile first, then generate suggestions.",
          profile ? '<button class="btn" onclick="icpGenerateSuggestions(' + q(profile.id) + ')">Generate lead suggestions</button>' : "")));
}
function icpSelect(id) {
  window._icpSelected = id;
  window._icpNote = "";
  viewIcp();
}
function icpField(id, label, placeholder, value) {
  return '<label for="' + id + '">' + esc(label) + '</label>'
    + '<input id="' + id + '" placeholder="' + esc(placeholder) + '" value="' + esc(value || "") + '">';
}
function icpCriteriaFields(prefix, criteria) {
  criteria = criteria || {};
  var join = function (key) { return (criteria[key] || []).join(", "); };
  return icpField(prefix + "-industries", "Industries (comma separated)", "Software, Logistics", join("industries"))
    + icpField(prefix + "-sizes", "Company sizes", "11-50, 51-200", join("company_sizes"))
    + icpField(prefix + "-roles", "Roles or titles", "VP of Operations, Head of Growth", join("roles"))
    + icpField(prefix + "-seniorities", "Seniority", "VP, Director, Owner or founder", join("seniorities"))
    + icpField(prefix + "-geographies", "Geographies", "Austin, Texas, Remote", join("geographies"))
    + icpField(prefix + "-technologies", "Technologies", "HubSpot, Salesforce", join("technologies"))
    + icpField(prefix + "-signals", "Buying signals", "Hiring, Funding, Expanding", join("signals"))
    + icpField(prefix + "-exclusions", "Exclusions", "Competitor name, competitor.com", join("exclusions"));
}
function icpGatherCriteria(prefix) {
  return {
    industries: val(prefix + "-industries"),
    company_sizes: val(prefix + "-sizes"),
    roles: val(prefix + "-roles"),
    seniorities: val(prefix + "-seniorities"),
    geographies: val(prefix + "-geographies"),
    technologies: val(prefix + "-technologies"),
    signals: val(prefix + "-signals"),
    exclusions: val(prefix + "-exclusions")
  };
}
function icpGenerateForm() {
  openModal("Generate ICP from workspace",
    '<p class="sub">Warmbly reads your contacts, interested replies and CRM deals. Anything you add below is merged in and wins over derived values. Workers AI tidies the summary when available, and generation still works without it.</p>'
    + icpField("icp-gen-name", "Profile name", "Generated ICP", "")
    + icpCriteriaFields("icp-gen", {})
    + '<div class="row" style="margin-top:20px;flex-wrap:wrap"><button class="btn" onclick="icpGenerate()">Generate ICP</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function icpGenerate() {
  var body = icpGatherCriteria("icp-gen");
  body.name = val("icp-gen-name");
  api("/api/icp/generate", { method: "POST", body: body }).then(function (profile) {
    closeForm();
    window._icpSelected = profile.id;
    window._icpNote = profile.ai_used
      ? "ICP generated with AI assistance over your workspace evidence."
      : "ICP generated from your workspace evidence.";
    toast("ICP profile generated.", "success");
    viewIcp();
  }).catch(function (e) { formError(e); });
}
function icpCreateForm() {
  openModal("Create ICP manually",
    icpField("icp-new-name", "Profile name", "Mid-market operations leaders", "")
    + icpCriteriaFields("icp-new", {})
    + '<div class="row" style="margin-top:20px;flex-wrap:wrap"><button class="btn" onclick="icpCreate()">Create ICP</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function icpCreate() {
  var body = icpGatherCriteria("icp-new");
  body.name = val("icp-new-name");
  if (!body.name) { formError(new Error("Give the ICP profile a name.")); return; }
  api("/api/icp", { method: "POST", body: body }).then(function (profile) {
    closeForm();
    window._icpSelected = profile.id;
    toast("ICP profile created.", "success");
    viewIcp();
  }).catch(function (e) { formError(e); });
}
function icpEdit(id) {
  var profile = window._icpProfiles.filter(function (p) { return String(p.id) === String(id); })[0];
  if (!profile) return;
  openModal("Edit ICP profile",
    icpField("icp-edit-name", "Profile name", "Profile name", profile.name)
    + '<label for="icp-edit-summary">Summary</label>'
    + '<textarea id="icp-edit-summary" rows="3">' + esc(profile.summary || "") + "</textarea>"
    + icpCriteriaFields("icp-edit", profile.criteria || {})
    + '<div class="row" style="margin-top:20px;flex-wrap:wrap"><button class="btn" onclick="icpSaveEdit(' + q(id) + ')">Save profile</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function icpSaveEdit(id) {
  var body = icpGatherCriteria("icp-edit");
  body.name = val("icp-edit-name");
  body.summary = val("icp-edit-summary");
  body.criteria = icpGatherCriteria("icp-edit");
  if (!body.name) { formError(new Error("Give the ICP profile a name.")); return; }
  api("/api/icp/" + id, { method: "PATCH", body: body }).then(function () {
    closeForm();
    toast("ICP profile saved.", "success");
    viewIcp();
  }).catch(function (e) { formError(e); });
}
function icpMakeDefault(id) {
  api("/api/icp/" + id + "/default", { method: "POST", body: {} }).then(function () {
    window._icpSelected = id;
    toast("Default ICP profile updated.", "success");
    viewIcp();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function icpDelete(id, name) {
  confirmModal("Delete this ICP profile?",
    name + " and its lead suggestions will be removed. Contacts and lists are not changed.",
    "Delete profile", function () {
      return api("/api/icp/" + id, { method: "DELETE" }).then(function () {
        if (String(window._icpSelected) === String(id)) window._icpSelected = "";
        toast("ICP profile deleted.", "success");
        viewIcp();
      });
    });
}
function icpGenerateSuggestions(id) {
  window._icpSelected = id;
  api("/api/lead-suggestions/generate", { method: "POST", body: { icp_id: id, limit: 25, min_score: 25 } })
    .then(function (result) {
      window._icpNote = result.note || "";
      toast(result.created + " new suggestions, " + result.updated + " refreshed.", "success");
      viewIcp();
    }).catch(function (e) { toast(e.message || e, "error"); });
}
function icpScoreExisting(id) {
  api("/api/icp/" + id + "/score", { method: "POST", body: { limit: 50 } }).then(function (result) {
    var rows = (result.results || []).map(function (s) {
      var name = [s.first_name, s.last_name].filter(Boolean).join(" ") || s.email || "Lead";
      return '<tr><td style="min-width:0;overflow-wrap:anywhere"><span class="strong">' + esc(name) + "</span>"
        + '<div class="muted" style="overflow-wrap:anywhere">' + esc(s.email || "") + "</div>"
        + '<div style="overflow-wrap:anywhere">' + esc([s.title, s.company].filter(Boolean).join(" at ")) + "</div>"
        + (s.in_campaign ? '<div>' + badge("Already in a campaign", "badge-gray") + "</div>" : "")
        + "</td><td>" + icpScoreBadge(s) + "</td>"
        + '<td style="min-width:0"><div style="display:grid;gap:4px;min-width:0">' + icpReasonsHtml(s.reasons) + "</div></td></tr>";
    });
    openModal("Existing leads scored against this ICP",
      '<p class="sub">Every point is itemised. Leads already in a campaign are shown here for reference and are left out of the suggestions queue.</p>'
      + (rows.length ? table(["Lead", "Fit score", "Why this score"], rows)
        : emptyState("No leads to score yet", "Add or import contacts or prospects, then score them against this profile.", ""))
      + '<div class="row" style="margin-top:20px"><button class="btn" onclick="closeForm()">Done</button></div>', true);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function icpAccept(id) {
  var body = {};
  var listId = val("icp-target-list");
  var campaignId = val("icp-target-campaign");
  if (campaignId) body.campaign_id = campaignId;
  else if (listId) body.list_id = listId;
  api("/api/lead-suggestions/" + id + "/accept", { method: "POST", body: body }).then(function (result) {
    toast("Lead added to " + (result.list_name || "the selected list") + ".", "success");
    viewIcp();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function icpDismiss(id) {
  api("/api/lead-suggestions/" + id + "/dismiss", { method: "POST", body: {} }).then(function () {
    toast("Suggestion dismissed.", "success");
    viewIcp();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function icpFeedback(id, verdict) {
  api("/api/lead-suggestions/" + id + "/feedback", { method: "POST", body: { feedback: verdict } })
    .then(function () {
      toast(verdict === "good"
        ? "Marked as a good fit. Matching weights were nudged up."
        : "Marked as a bad fit. Matching weights were nudged down.", "success");
      viewIcp();
    }).catch(function (e) { toast(e.message || e, "error"); });
}
if (window.registerSection) registerSection("icp", "ICP & Lead Suggestions", viewIcp);
</script>`;

  return {
    tables: TABLES,
    columns: {},
    routes,
    publicRoutes: async () => null,
    cron: async () => {},
    queue: async () => false,
    hooks: {},
    ui,
    openapi: [
      ["GET", "/api/icp", "List ICP profiles with suggestion counts"],
      ["POST", "/api/icp", "Create an ICP profile manually from criteria inputs"],
      ["POST", "/api/icp/generate", "Generate an ICP profile from workspace contacts, interested replies and CRM deals, with optional manual inputs and Workers AI summary"],
      ["GET", "/api/icp/{id}", "Get one ICP profile with criteria, weights and evidence"],
      ["PATCH", "/api/icp/{id}", "Update an ICP profile name, summary, criteria or weights"],
      ["DELETE", "/api/icp/{id}", "Delete an ICP profile and its lead suggestions"],
      ["POST", "/api/icp/{id}/default", "Make an ICP profile the workspace default"],
      ["POST", "/api/icp/{id}/score", "Score existing contacts and prospects against an ICP profile with itemised reasons"],
      ["POST", "/api/icp/{id}/suggestions/generate", "Generate lead suggestions for one ICP profile"],
      ["GET", "/api/lead-suggestions", "List lead suggestions, filterable by status, ICP profile and minimum score"],
      ["POST", "/api/lead-suggestions/generate", "Generate the lead suggestions queue from contacts and prospects not yet in a campaign"],
      ["GET", "/api/lead-suggestions/{id}", "Get one lead suggestion with score reasons"],
      ["POST", "/api/lead-suggestions/{id}/accept", "Accept a lead suggestion into a list or campaign"],
      ["POST", "/api/lead-suggestions/{id}/dismiss", "Dismiss a lead suggestion"],
      ["POST", "/api/lead-suggestions/{id}/restore", "Restore a dismissed lead suggestion to pending"],
      ["POST", "/api/lead-suggestions/{id}/feedback", "Mark a suggestion good or bad fit and adjust ICP weights"],
    ].map(([method, path, summary]) => ({ method, path, summary, tag: "ICP and lead suggestions" })),
    scoreAgainstIcp,
    buildCriteriaFromEvidence,
    generateSuggestions,
  };
}
