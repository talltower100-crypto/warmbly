// S7 — Copy system (PRD P0-4): per-step variants with traffic split and
// auto-winner, spintax/Liquid/variable renderer, quality score, AI copy
// tools, preview and guarded test-send.
//
// Renderer safety: single-pass tokenization. Substituted lead data is
// HTML-escaped by default and is never re-scanned, so a lead value that
// contains {{...}} or {% ... %} cannot inject template logic. Liquid is a
// sandboxed subset (if/elsif/else, assign, a fixed filter list) evaluated
// by hand — no eval, no property access beyond flat variable names.
import { failCode, requireWrite, requireAbility } from "./shared.js";

// ---------- deterministic hashing / seeded choice ----------
export function hashString(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
function seededPick(options, seed, salt) {
  if (!options.length) return "";
  return options[hashString(String(seed) + ":" + salt + ":" + options.join("\u0001")) % options.length];
}

const escHtml = (s) => String(s ?? "").replace(/[&<>\"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- variable context ----------
function flattenContext(ctx = {}) {
  const vars = {};
  const put = (obj) => {
    if (!obj || typeof obj !== "object") return;
    for (const [k, v] of Object.entries(obj)) {
      if (v == null || typeof v === "object") continue;
      vars[k] = v;
    }
  };
  put(ctx.lead); put(ctx.contact); put(ctx.variables); put(ctx.vars);
  // Custom fields may arrive as a JSON string on the contact row.
  for (const src of [ctx.lead, ctx.contact]) {
    if (src && typeof src.custom === "string" && src.custom) {
      try { put(JSON.parse(src.custom)); } catch {}
    } else if (src && src.custom && typeof src.custom === "object") put(src.custom);
  }
  for (const [k, v] of Object.entries(ctx)) {
    if (["lead", "contact", "variables", "vars", "sender", "seed", "timezone", "now", "date", "escapeHtml", "signature"].includes(k)) continue;
    if (v != null && typeof v !== "object" && !(k in vars)) vars[k] = v;
  }
  const sender = ctx.sender || {};
  if (sender.name && vars.sender_name == null) vars.sender_name = sender.name;
  if (sender.display_name && vars.sender_name == null) vars.sender_name = sender.display_name;
  if (sender.email && vars.sender_email == null) vars.sender_email = sender.email;
  if (vars.first_name == null && vars.name) vars.first_name = String(vars.name).split(/\s+/)[0];
  return vars;
}

function systemVariables(ctx) {
  const tz = ctx.timezone || "UTC";
  const base = ctx.now || ctx.date ? new Date(ctx.now || ctx.date) : new Date();
  const at = Number.isNaN(base.getTime()) ? new Date() : base;
  const fmt = (d, opts) => {
    try { return new Intl.DateTimeFormat(ctx.locale || "en-US", { timeZone: tz, ...opts }).format(d); }
    catch { return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts }).format(d); }
  };
  const day = (offset) => new Date(at.getTime() + offset * 86400000);
  return {
    today: fmt(at, { year: "numeric", month: "long", day: "numeric" }),
    current_date: fmt(at, { year: "numeric", month: "2-digit", day: "2-digit" }),
    date: fmt(at, { year: "numeric", month: "long", day: "numeric" }),
    day: fmt(at, { weekday: "long" }),
    day_name: fmt(at, { weekday: "long" }),
    current_day: fmt(at, { weekday: "long" }),
    day_of_week: fmt(at, { weekday: "long" }),
    tomorrow: fmt(day(1), { weekday: "long" }),
    tomorrow_date: fmt(day(1), { year: "numeric", month: "long", day: "numeric" }),
    yesterday: fmt(day(-1), { weekday: "long" }),
    month: fmt(at, { month: "long" }),
    year: fmt(at, { year: "numeric" }),
    time: fmt(at, { hour: "numeric", minute: "2-digit" }),
  };
}

// ---------- Liquid subset ----------
const FILTERS = {
  upcase: (v) => String(v ?? "").toUpperCase(),
  downcase: (v) => String(v ?? "").toLowerCase(),
  capitalize: (v) => { const s = String(v ?? ""); return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase(); },
  titleize: (v) => String(v ?? "").replace(/\b\w/g, (c) => c.toUpperCase()),
  strip: (v) => String(v ?? "").trim(),
  size: (v) => String(v ?? "").length,
  first_name: (v) => String(v ?? "").split(/\s+/)[0] || "",
};
function unquote(s) {
  const t = String(s ?? "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}
function literalOrVar(token, vars) {
  const t = String(token ?? "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "nil" || t === "null" || t === "empty") return "";
  return vars[t] ?? "";
}
function evalCondition(cond, vars) {
  let c = String(cond || "").trim();
  let negate = false;
  if (/^not\s+/i.test(c)) { negate = true; c = c.replace(/^not\s+/i, ""); }
  const m = c.match(/^([\w.]+)\s*(==|!=|>=|<=|>|<|contains)\s*(.+)$/i);
  let result;
  if (m) {
    const left = vars[m[1]] ?? "";
    const right = literalOrVar(m[3], vars);
    const ln = Number(left), rn = Number(right);
    const numeric = Number.isFinite(ln) && Number.isFinite(rn) && String(left).trim() !== "" && String(right).trim() !== "";
    switch (m[2].toLowerCase()) {
      case "==": result = String(left) === String(right); break;
      case "!=": result = String(left) !== String(right); break;
      case "contains": result = String(left).toLowerCase().includes(String(right).toLowerCase()); break;
      case ">": result = numeric ? ln > rn : String(left) > String(right); break;
      case "<": result = numeric ? ln < rn : String(left) < String(right); break;
      case ">=": result = numeric ? ln >= rn : String(left) >= String(right); break;
      case "<=": result = numeric ? ln <= rn : String(left) <= String(right); break;
      default: result = false;
    }
  } else {
    const v = vars[c.replace(/[^\w.]/g, "")];
    result = v != null && v !== "" && v !== false && v !== 0 && String(v).toLowerCase() !== "false";
  }
  return negate ? !result : result;
}

// Split a {{ ... }} expression on top-level pipes (quotes respected).
function splitPipes(expr) {
  const parts = [];
  let cur = "", quote = null;
  for (const ch of String(expr)) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "|") { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim());
}

function evalExpression(expr, state) {
  const parts = splitPipes(expr);
  const head = (parts[0] || "").trim();
  // Spintax: {{random|a|b|c}}
  if (/^random$/i.test(head)) {
    const options = parts.slice(1).map(unquote);
    const chosen = seededPick(options, state.seed, "spin" + (state.counter++));
    return { value: renderString(chosen, state), raw: true };
  }
  const name = head.replace(/[^\w.]/g, "");
  let value = state.vars[name];
  let missing = value == null || value === "";
  const isSignature = name === "signature" || name === "sender_signature";
  if (isSignature && (value == null || value === "")) value = state.signature || "";
  let raw = isSignature; // sender signature is trusted markup, not lead data
  for (const part of parts.slice(1)) {
    const fm = part.match(/^(\w+)\s*(?::\s*(.+))?$/);
    const fname = fm ? fm[1].toLowerCase() : "";
    if (fname === "default") {
      if (missing) { value = unquote(fm[2] || ""); missing = value === ""; }
    } else if (FILTERS[fname]) {
      value = FILTERS[fname](value ?? "");
      missing = value === "" || value == null;
    } else if (fname === "raw") {
      raw = true;
    } else {
      // {{var|fallback text}} — first non-filter segment is the fallback.
      if (missing) { value = unquote(part); missing = value === ""; }
    }
  }
  if (missing) state.missing.push(name);
  return { value: value == null ? "" : String(value), raw };
}

// Find the matching {% endif %} for an if-block starting after `from`,
// returning branch segments [{cond|null, body}] and the end index.
function parseIfBlock(str, from, firstCond) {
  const branches = [];
  let cond = firstCond, depth = 0, segStart = from, i = from;
  const tagRe = /\{%-?\s*(if|elsif|else|endif)\b([^%]*?)-?%\}/g;
  tagRe.lastIndex = from;
  let m;
  while ((m = tagRe.exec(str))) {
    const kind = m[1].toLowerCase();
    if (kind === "if") depth++;
    else if (kind === "endif") {
      if (depth === 0) {
        branches.push({ cond, body: str.slice(segStart, m.index) });
        return { branches, end: tagRe.lastIndex };
      }
      depth--;
    } else if (depth === 0 && (kind === "elsif" || kind === "else")) {
      branches.push({ cond, body: str.slice(segStart, m.index) });
      cond = kind === "else" ? null : m[2].trim();
      segStart = tagRe.lastIndex;
    }
    i = tagRe.lastIndex;
  }
  branches.push({ cond, body: str.slice(segStart) });
  return { branches, end: str.length };
}

// Parse a balanced {a|b|{c|d}} spintax group at index i. Returns
// {options, end} with top-level options, or null when the brace group is
// not spintax (no top-level pipe, unbalanced, or a {{variable}}).
export function parseSpintax(str, i) {
  const s = String(str ?? "");
  if (s[i] !== "{" || s[i + 1] === "{" || s[i + 1] === "%") return null;
  let depth = 0;
  const options = [];
  let cur = "";
  for (let j = i; j < s.length; j++) {
    const ch = s[j];
    if (ch === "{") { depth++; if (depth > 1) cur += ch; continue; }
    if (ch === "}") {
      depth--;
      if (depth === 0) {
        options.push(cur);
        return options.length > 1 ? { options: options.map((o) => o.trim()), end: j + 1 } : null;
      }
      cur += ch; continue;
    }
    if (ch === "|" && depth === 1) { options.push(cur); cur = ""; continue; }
    cur += ch;
  }
  return null;
}
// Validate spintax braces: every {a|b} group balanced, no empty options.
// {{variables}} are ignored. Returns an error string or null.
export function validateSpintax(text) {
  const s = String(text ?? "").replace(/\{\{[\s\S]*?\}\}/g, "");
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "{") {
      const spin = parseSpintax(s, i);
      if (spin) {
        if (spin.options.some((o) => !o)) return "Spintax has an empty option. Remove the extra | or add words between the pipes.";
        i = spin.end - 1;
        continue;
      }
      depth++;
    } else if (s[i] === "}") {
      depth--;
      if (depth < 0) return "Spintax has a closing } with no matching {. Check your braces.";
    }
  }
  if (depth > 0) return "Spintax is missing a closing }. Every { needs a matching }.";
  return null;
}
// Expand spintax only (variables untouched), seeded per recipient so a
// lead sees one stable rotation. Nested groups expand recursively.
export function expandSpintax(text, seed = "default") {
  const s = String(text ?? "");
  let out = "", i = 0, counter = 0;
  while (i < s.length) {
    const expr = s.slice(i).match(/^\{\{[\s\S]*?\}\}/);
    if (expr) { out += expr[0]; i += expr[0].length; continue; }
    if (s[i] === "{") {
      const spin = parseSpintax(s, i);
      if (spin) {
        out += expandSpintax(seededPick(spin.options, seed, "spin" + (counter++)), seed + ":" + counter);
        i = spin.end;
        continue;
      }
    }
    out += s[i]; i++;
  }
  return out;
}

function renderString(str, state) {
  const s = String(str ?? "");
  let out = "", i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const liquid = rest.match(/^\{%-?\s*(\w+)\b([^%]*?)-?%\}/);
    if (liquid) {
      const kind = liquid[1].toLowerCase();
      if (kind === "if") {
        const { branches, end } = parseIfBlock(s, i + liquid[0].length, liquid[2].trim());
        for (const b of branches) {
          if (b.cond === null || evalCondition(b.cond, state.vars)) { out += renderString(b.body, state); break; }
        }
        i = end;
      } else if (kind === "assign") {
        const am = liquid[2].match(/^\s*([\w.]+)\s*=\s*(.+)$/);
        if (am) state.vars[am[1]] = literalOrVar(am[2], state.vars);
        i += liquid[0].length;
      } else {
        i += liquid[0].length; // unknown/unsupported tag: drop it, keep body text
      }
      continue;
    }
    const expr = rest.match(/^\{\{([\s\S]*?)\}\}/);
    if (expr) {
      const { value, raw } = evalExpression(expr[1], state);
      out += raw || !state.escape ? value : escHtml(value);
      i += expr[0].length;
      continue;
    }
    if (s[i] === "{") {
      const spin = parseSpintax(s, i);
      if (spin) {
        const chosen = seededPick(spin.options, state.seed, "spin" + (state.counter++));
        out += renderString(chosen, state);
        i = spin.end;
        continue;
      }
    }
    out += s[i];
    i++;
  }
  return out;
}

// renderTemplate(template, ctx) -> string
// ctx: { lead|contact, variables, sender, signature, seed, timezone, now,
//        locale, escapeHtml } — seed defaults to the lead email/id so
// spintax is stable per lead across steps and retries.
export function renderTemplate(template, ctx = {}) {
  return renderTemplateDetailed(template, ctx).text;
}
export function renderTemplateDetailed(template, ctx = {}) {
  const vars = { ...systemVariables(ctx), ...flattenContext(ctx) };
  const lead = ctx.lead || ctx.contact || {};
  const state = {
    vars,
    signature: ctx.signature || ctx.sender?.signature || vars.signature || "",
    seed: ctx.seed ?? lead.email ?? lead.id ?? vars.email ?? "default",
    escape: ctx.escapeHtml !== false,
    counter: 0,
    missing: [],
  };
  const text = renderString(template, state);
  return { text, missing_variables: [...new Set(state.missing)] };
}
// Variable names a template needs that have no value and no fallback.
export function missingVariables(template, ctx = {}) {
  return renderTemplateDetailed(template, ctx).missing_variables;
}
export function templateVariables(template) {
  const names = new Set();
  for (const m of String(template ?? "").matchAll(/\{\{\s*([\w.]+)/g)) {
    if (!/^random$/i.test(m[1])) names.add(m[1]);
  }
  for (const m of String(template ?? "").matchAll(/\{%-?\s*(?:if|elsif)\s+(?:not\s+)?([\w.]+)/gi)) names.add(m[1]);
  return [...names];
}

// ---------- variant traffic split / winner ----------
export function pickVariant(variants, seed = "default") {
  const active = (variants || []).filter((v) => v && (v.is_active == null || Number(v.is_active) === 1));
  if (!active.length) return null;
  if (active.length === 1) return active[0];
  const weights = active.map((v) => Math.max(0, Number(v.traffic_split) || 0));
  const total = weights.reduce((a, b) => a + b, 0);
  const roll = (hashString("variant:" + seed) % 100000) / 100000;
  if (total <= 0) return active[Math.floor(roll * active.length)];
  let acc = 0;
  for (let i = 0; i < active.length; i++) {
    acc += weights[i] / total;
    if (roll < acc) return active[i];
  }
  return active[active.length - 1];
}
// Follow-up variation: matched_path keeps the lead on the same variant
// letter as step 1; round_robin rotates by lead seed + step order.
export function pickFollowupVariant(variants, { mode = "round_robin", seed = "default", stepOrder = 1, matchedName = null } = {}) {
  const active = (variants || []).filter((v) => v && (v.is_active == null || Number(v.is_active) === 1));
  if (!active.length) return null;
  if (mode === "matched_path" && matchedName) {
    const hit = active.find((v) => String(v.name).toLowerCase() === String(matchedName).toLowerCase());
    if (hit) return hit;
  }
  if (mode === "round_robin") {
    const idx = (hashString("rr:" + seed) + Math.max(0, stepOrder - 1)) % active.length;
    return active[idx];
  }
  return pickVariant(active, seed);
}
export function metricRate(stat, metric = "reply") {
  const sent = Number(stat?.sent) || 0;
  if (!sent) return 0;
  const num = metric === "open" ? Number(stat.opened) || 0
    : metric === "positive" ? Number(stat.positive) || 0
    : Number(stat.replied) || 0;
  return num / sent;
}
// -> { winner_id, rates } when every active variant met min sample and one
// strictly leads; otherwise null (keep collecting).
export function evaluateWinner(variants, statsByVariant, { metric = "reply", minSample = 100 } = {}) {
  const active = (variants || []).filter((v) => Number(v.is_active ?? 1) === 1);
  if (active.length < 2) return null;
  const rates = {};
  for (const v of active) {
    const st = statsByVariant[v.id] || {};
    if ((Number(st.sent) || 0) < minSample) return null;
    rates[v.id] = metricRate(st, metric);
  }
  const sorted = [...active].sort((a, b) => rates[b.id] - rates[a.id]);
  if (rates[sorted[0].id] <= rates[sorted[1].id]) return null;
  return { winner_id: sorted[0].id, metric, rates };
}

// ---------- email quality score (8 checks) ----------
const SPAM_WORDS = ["free money", "act now", "limited time", "guarantee", "100% free", "risk-free",
  "winner", "cash bonus", "buy now", "click here", "urgent", "no obligation", "earn money",
  "double your", "miracle", "congratulations", "prize", "cheap", "discount", "offer expires"];
export function qualityScore(subject = "", body = "") {
  const text = String(body || "").replace(/<[^>]+>/g, " ");
  const words = text.split(/\s+/).filter(Boolean);
  const lower = (subject + " " + text).toLowerCase();
  const spamHits = SPAM_WORDS.filter((w) => lower.includes(w));
  const questions = (text.match(/\?/g) || []).length;
  const personal = /\{\{/.test(body) || /\{%/.test(body);
  const images = (String(body).match(/<img\b/gi) || []).length;
  const links = (String(body).match(/https?:\/\//gi) || []).length;
  const subjWords = String(subject || "").split(/\s+/).filter(Boolean).length;
  const emoji = (String(subject + body).match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu) || []).length;
  const checks = [
    { key: "length", label: "Email length", max: 15,
      score: words.length >= 30 && words.length <= 200 ? 15 : words.length >= 15 && words.length <= 300 ? 9 : 3,
      detail: words.length + " words (aim for 30-200)" },
    { key: "spam_words", label: "Spam words", max: 20,
      score: Math.max(0, 20 - spamHits.length * 7),
      detail: spamHits.length ? "Found: " + spamHits.join(", ") : "No common spam phrases" },
    { key: "questions", label: "Questions", max: 10,
      score: questions >= 1 && questions <= 2 ? 10 : questions === 0 ? 4 : 6,
      detail: questions + " question(s) (one clear question works best)" },
    { key: "personalization", label: "Personalization", max: 15,
      score: personal ? 15 : 0,
      detail: personal ? "Uses lead variables" : "Add a variable such as {{first_name}}" },
    { key: "images", label: "Images", max: 10,
      score: images === 0 ? 10 : images === 1 ? 7 : 2,
      detail: images + " image(s) (plain text lands best)" },
    { key: "links", label: "Links", max: 10,
      score: links <= 1 ? 10 : links === 2 ? 7 : 2,
      detail: links + " link(s) (keep to one)" },
    { key: "subject_length", label: "Subject length", max: 10,
      score: subjWords >= 2 && subjWords <= 7 ? 10 : subjWords === 1 || subjWords <= 10 ? 6 : 2,
      detail: subjWords + " subject words (aim for 2-7)" },
    { key: "emoji", label: "Emoji", max: 10,
      score: emoji === 0 ? 10 : emoji === 1 ? 7 : 2,
      detail: emoji + " emoji (none or one)" },
  ].map((c) => ({ ...c, pass: c.score >= c.max * 0.7 }));
  const score = checks.reduce((a, c) => a + c.score, 0);
  return { score, grade: score >= 85 ? "excellent" : score >= 70 ? "good" : score >= 50 ? "fair" : "needs work", checks };
}

const FREE_DOMAINS = new Set(["gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com",
  "icloud.com", "proton.me", "protonmail.com", "gmx.com", "mail.com", "yandex.com", "live.com", "msn.com"]);

// ---------- module ----------
export function createCopy(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });

  const tables = [
    `CREATE TABLE IF NOT EXISTS step_variants (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_id TEXT NOT NULL, name TEXT NOT NULL, subject TEXT, preheader TEXT, body TEXT, traffic_split REAL NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, is_main INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS variant_stats (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_id TEXT NOT NULL, variant_id TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, opened INTEGER NOT NULL DEFAULT 0, clicked INTEGER NOT NULL DEFAULT 0, replied INTEGER NOT NULL DEFAULT 0, positive INTEGER NOT NULL DEFAULT 0, bounced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, UNIQUE(org_id, variant_id))`,
    `CREATE INDEX IF NOT EXISTS idx_variants_step ON step_variants(org_id, step_id)`,
    `CREATE INDEX IF NOT EXISTS idx_variant_stats_campaign ON variant_stats(org_id, campaign_id)`,
  ];
  const columns = {
    campaign_steps: [["variation_mode", "TEXT NOT NULL DEFAULT 'round_robin'"], ["preheader", "TEXT"], ["auto_winner", "TEXT"]],
    scheduled_sends: [["variant_id", "TEXT"]],
  };

  async function getStep(env, orgId, campaignId, stepId) {
    return one(env, `SELECT * FROM campaign_steps WHERE id=? AND org_id=? AND campaign_id=?`, stepId, orgId, campaignId);
  }
  async function listVariants(env, orgId, stepId) {
    return all(env, `SELECT * FROM step_variants WHERE org_id=? AND step_id=? ORDER BY is_main DESC, created_at ASC`, orgId, stepId);
  }
  // The step's own copy is variant "A" (main) so it can be toggled and
  // split like any other variant; created lazily, stats never reset.
  async function ensureMainVariant(env, orgId, step) {
    let main = await one(env, `SELECT * FROM step_variants WHERE org_id=? AND step_id=? AND is_main=1`, orgId, step.id);
    if (!main) {
      const id = uid(), t = nowISO();
      let body = step.body || "";
      if (!body && deps.v2?.hydrateStep) { try { body = (await deps.v2.hydrateStep(env, { ...step })).body || ""; } catch {} }
      await run(env, `INSERT INTO step_variants (id, org_id, campaign_id, step_id, name, subject, preheader, body, traffic_split, is_active, is_main, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,100,1,1,?,?)`,
        id, orgId, step.campaign_id, step.id, "A", step.subject || "", step.preheader || null, body, t, t);
      main = await one(env, `SELECT * FROM step_variants WHERE id=?`, id);
    }
    return main;
  }
  async function statsMap(env, orgId, stepId) {
    const rows = await all(env, `SELECT * FROM variant_stats WHERE org_id=? AND step_id=?`, orgId, stepId);
    return Object.fromEntries(rows.map((r) => [r.variant_id, r]));
  }
  async function variantView(env, orgId, step) {
    const variants = await listVariants(env, orgId, step.id);
    const stats = await statsMap(env, orgId, step.id);
    return variants.map((v) => {
      const st = stats[v.id] || { sent: 0, opened: 0, clicked: 0, replied: 0, positive: 0, bounced: 0 };
      return { ...v, stats: st,
        reply_rate: metricRate(st, "reply"), positive_rate: metricRate(st, "positive"), open_rate: metricRate(st, "open") };
    });
  }
  async function rebalanceEqual(env, orgId, stepId) {
    const variants = (await listVariants(env, orgId, stepId)).filter((v) => Number(v.is_active) === 1);
    if (!variants.length) return;
    const each = Math.round((100 / variants.length) * 100) / 100;
    for (const v of variants) {
      await run(env, `UPDATE step_variants SET traffic_split=?, updated_at=? WHERE id=? AND org_id=?`, each, nowISO(), v.id, orgId);
    }
  }
  async function runAutoWinner(env, orgId, step) {
    let cfg = {};
    try { cfg = JSON.parse(step.auto_winner || "{}"); } catch {}
    if (!cfg.enabled) return { evaluated: false, reason: "auto_winner_disabled" };
    const variants = await listVariants(env, orgId, step.id);
    const stats = await statsMap(env, orgId, step.id);
    const result = evaluateWinner(variants, stats, { metric: cfg.metric || "reply", minSample: cfg.min_sample || 100 });
    if (!result) return { evaluated: true, winner_id: null, reason: "insufficient_sample_or_tie" };
    for (const v of variants) {
      if (v.id === result.winner_id) {
        await run(env, `UPDATE step_variants SET traffic_split=100, is_active=1, updated_at=? WHERE id=? AND org_id=?`, nowISO(), v.id, orgId);
      } else if (Number(v.is_active) === 1) {
        await run(env, `UPDATE step_variants SET traffic_split=0, is_active=0, updated_at=? WHERE id=? AND org_id=?`, nowISO(), v.id, orgId);
      }
    }
    if (deps.logActivity) await deps.logActivity(env, orgId, "variant_winner_promoted", "campaign_step", step.id,
      "Winner " + result.winner_id + " by " + result.metric + " rate");
    return { evaluated: true, ...result };
  }
  // Roll variant_stats up from sends/events for sends tagged with variant_id.
  async function refreshVariantStats(env, orgId = null) {
    const where = orgId ? "WHERE s.org_id=? AND s.variant_id IS NOT NULL" : "WHERE s.variant_id IS NOT NULL";
    const binds = orgId ? [orgId] : [];
    const rows = await all(env, `SELECT s.org_id, s.campaign_id, s.step_id, s.variant_id,
        SUM(CASE WHEN s.status IN ('sent','simulated_sent') THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN s.status='bounced' THEN 1 ELSE 0 END) AS bounced
      FROM scheduled_sends s ${where} GROUP BY s.org_id, s.campaign_id, s.step_id, s.variant_id`, ...binds);
    let updated = 0;
    for (const r of rows) {
      const events = await all(env, `SELECT event_type, COUNT(*) AS n FROM tracking_events
        WHERE org_id=? AND send_id IN (SELECT id FROM scheduled_sends WHERE variant_id=?) GROUP BY event_type`, r.org_id, r.variant_id);
      const byType = Object.fromEntries(events.map((e) => [e.event_type, e.n]));
      const replies = await one(env, `SELECT COUNT(*) AS n,
          SUM(CASE WHEN classification IN ('interested','positive','meeting_booked') THEN 1 ELSE 0 END) AS pos
        FROM inbox_messages WHERE org_id=? AND campaign_id=? AND direction='inbound'
          AND contact_id IN (SELECT contact_id FROM scheduled_sends WHERE variant_id=?)`, r.org_id, r.campaign_id, r.variant_id);
      await run(env, `INSERT INTO variant_stats (id, org_id, campaign_id, step_id, variant_id, sent, opened, clicked, replied, positive, bounced, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(org_id, variant_id) DO UPDATE SET sent=excluded.sent, opened=excluded.opened,
          clicked=excluded.clicked, replied=excluded.replied, positive=excluded.positive,
          bounced=excluded.bounced, updated_at=excluded.updated_at`,
        uid(), r.org_id, r.campaign_id, r.step_id, r.variant_id, r.sent || 0,
        byType.open || 0, byType.click || 0, replies?.n || 0, replies?.pos || 0, r.bounced || 0, nowISO());
      updated++;
    }
    return updated;
  }

  async function aiGenerate(env, prompt, fallback) {
    if (env && env.AI && typeof env.AI.run === "function") {
      try {
        const out = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct", {
          messages: [
            { role: "system", content: "You write concise, human cold outreach email copy. Use {{first_name}} and {{company}} variables where natural. No hype, no spam phrases." },
            { role: "user", content: prompt },
          ],
        });
        const text = out?.response || out?.result?.response || "";
        if (text && String(text).trim()) return { text: String(text).trim(), source: "workers_ai" };
      } catch {}
    }
    return { text: fallback, source: "builtin" };
  }

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api") return null;
    const orgId = auth?.org_id;
    if (!orgId) return null;

    // ---- copy tools ----
    if (seg[1] === "copy") {
      if (seg[2] === "render" && method === "POST") {
        const b = await bodyJSON(req);
        let lead = b.lead || b.contact || null;
        if (!lead && b.contact_id) {
          lead = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, b.contact_id, orgId);
          if (!lead) return failCode("Contact not found.", 404, "not_found");
        }
        const ctx = { lead, variables: b.variables || {}, sender: b.sender || {},
          signature: b.signature, seed: b.seed, timezone: b.timezone, now: b.now, locale: b.locale };
        const subject = b.subject != null ? renderTemplateDetailed(b.subject, ctx) : null;
        const body = renderTemplateDetailed(b.template ?? b.body ?? "", ctx);
        const samples = Math.min(20, Math.max(0, parseInt(b.samples, 10) || 0));
        const variations = [];
        for (let i = 0; i < samples; i++) {
          variations.push(renderTemplate(b.template ?? b.body ?? "", { ...ctx, seed: String(ctx.seed ?? lead?.email ?? "preview") + "-" + i }));
        }
        return json({ subject: subject?.text ?? null, body: body.text, text: body.text,
          missing_variables: [...new Set([...(subject?.missing_variables || []), ...body.missing_variables])],
          variables: templateVariables((b.subject || "") + " " + (b.template ?? b.body ?? "")),
          variations });
      }
      if (seg[2] === "quality-score" && method === "POST") {
        const b = await bodyJSON(req);
        return json(qualityScore(b.subject || "", b.body ?? b.template ?? ""));
      }
      if (seg[2] === "ai" && method === "POST") {
        const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
        if (denied) return denied;
        const b = await bodyJSON(req);
        const kind = seg[3];
        if (kind === "sequence") {
          const steps = Math.min(50, Math.max(1, parseInt(b.steps, 10) || 3));
          const offer = String(b.offer || b.product || "our platform").slice(0, 300);
          const audience = String(b.audience || "operations leaders").slice(0, 200);
          const fallback = Array.from({ length: steps }, (_, i) => ({
            subject: i === 0 ? "Quick idea for {{company}}" : "Re: quick idea for {{company}}",
            body: i === 0
              ? "Hi {{first_name}},\n\nNoticed {{company}} is growing, and teams like yours usually feel it first in follow-up. " +
                "We help " + audience + " with " + offer + " without adding headcount.\n\nWorth a short look this week?\n\n{{signature}}"
              : "Hi {{first_name}},\n\nFloating this back up in case it slipped by. Happy to share a two-minute walkthrough " +
                "of how " + offer + " would work for {{company}}.\n\nOpen to it?\n\n{{signature}}",
          }));
          const gen = await aiGenerate(env,
            "Write a " + steps + "-step cold email sequence for " + audience + " about " + offer +
            ". Return JSON array of {subject, body}. Tone: " + String(b.tone || "direct and friendly").slice(0, 100),
            JSON.stringify(fallback));
          let parsed = fallback;
          try { const p = JSON.parse(gen.text); if (Array.isArray(p) && p.length) parsed = p; } catch {}
          return json({ steps: parsed, source: gen.source });
        }
        if (kind === "rewrite") {
          const original = String(b.body || b.text || "").slice(0, 6000);
          if (!original) return failCode("Provide the copy to rewrite.", 400, "missing_body");
          const gen = await aiGenerate(env,
            "Rewrite this cold email to be shorter and clearer, keeping any {{variables}}: " + original,
            original.replace(/\s+/g, " ").trim());
          return json({ body: gen.text, source: gen.source });
        }
        if (kind === "spintax") {
          const original = String(b.body || b.text || "").slice(0, 6000);
          if (!original) return failCode("Provide the copy to vary.", 400, "missing_body");
          const spinError = validateSpintax(original);
          if (spinError) return failCode(spinError, 400, "invalid_spintax");
          const fallback = original
            .replace(/\bHi\b/, "{Hi|Hello|Hey}")
            .replace(/\bquick\b/i, "{quick|brief|short}")
            .replace(/\bthanks\b/i, "{Thanks|Thank you|Appreciate it}");
          const gen = await aiGenerate(env,
            "Add spintax {option one|option two} alternatives to greetings and common phrases in this email, keeping meaning: " + original,
            fallback);
          return json({ body: gen.text, source: gen.source,
            variations: [0, 1, 2].map((i) => renderTemplate(gen.text, { seed: "preview-" + i, variables: b.variables || {} })) });
        }
        return failCode("Unknown copy tool.", 404, "not_found");
      }
      if (seg[2] === "test-send" && method === "POST") {
        const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
        if (denied) return denied;
        const b = await bodyJSON(req);
        const to = String(b.to || "").trim().toLowerCase();
        if (!deps.isEmail || !deps.isEmail(to)) return failCode("A valid recipient email is required.", 400, "invalid_email");
        const toDomain = deps.domainOf ? deps.domainOf(to) : to.split("@")[1];
        if (FREE_DOMAINS.has(toDomain)) {
          return failCode("Test sends go to a business address on your own domain, not a free mailbox provider.", 400, "business_address_required");
        }
        const mailbox = b.mailbox_id
          ? await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, b.mailbox_id, orgId)
          : await one(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY created_at ASC LIMIT 1`, orgId);
        if (!mailbox) return failCode("Connect a mailbox before sending a test.", 400, "no_mailbox");
        const mailboxDomain = deps.domainOf ? deps.domainOf(mailbox.email) : "";
        const authDomain = auth.email && deps.domainOf ? deps.domainOf(auth.email) : "";
        if (toDomain !== mailboxDomain && toDomain !== authDomain) {
          return failCode("Test sends are limited to addresses on your sending domain.", 403, "business_address_required");
        }
        const ctx = { variables: b.variables || {}, lead: b.lead || null, sender: { email: mailbox.email, name: mailbox.display_name },
          signature: mailbox.signature || b.signature, seed: to, timezone: b.timezone };
        const subject = renderTemplate(b.subject || "Test email", ctx);
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, created_at)
          VALUES (?,?,NULL,NULL,NULL,?,?,?,'queued',?,?,?)`,
          id, orgId, mailbox.id, to, subject, t, uid().replace(/-/g, ""), t);
        let status = "queued";
        if (deps.v2?.deliverSend) {
          const send = await one(env, `SELECT * FROM scheduled_sends WHERE id=?`, id);
          status = await deps.v2.deliverSend(env, send);
        }
        return json({ send_id: id, to, subject, status, body: renderTemplate(b.body || "", ctx) }, 201);
      }
      return null;
    }

    // ---- variants + step analytics ----
    if (seg[1] === "campaigns" && seg[2]) {
      const campaignId = seg[2];
      if (seg[3] === "step-analytics" && method === "GET") {
        const campaign = await one(env, `SELECT id FROM campaigns WHERE id=? AND org_id=?`, campaignId, orgId);
        if (!campaign) return failCode("Campaign not found.", 404, "not_found");
        const steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC`, orgId, campaignId);
        const out = [];
        for (const step of steps) {
          const sends = await one(env, `SELECT
              SUM(CASE WHEN status IN ('sent','simulated_sent') THEN 1 ELSE 0 END) AS sent,
              SUM(CASE WHEN status='bounced' THEN 1 ELSE 0 END) AS bounced,
              SUM(CASE WHEN status='queued' THEN 1 ELSE 0 END) AS queued
            FROM scheduled_sends WHERE org_id=? AND campaign_id=? AND step_id=?`, orgId, campaignId, step.id);
          const events = await all(env, `SELECT event_type, COUNT(*) AS n FROM tracking_events
            WHERE org_id=? AND campaign_id=? AND send_id IN (SELECT id FROM scheduled_sends WHERE step_id=?)
            GROUP BY event_type`, orgId, campaignId, step.id);
          const byType = Object.fromEntries(events.map((e) => [e.event_type, e.n]));
          out.push({ step_id: step.id, step_order: step.step_order, subject: step.subject,
            variation_mode: step.variation_mode || "round_robin",
            sent: sends?.sent || 0, bounced: sends?.bounced || 0, queued: sends?.queued || 0,
            opened: byType.open || 0, clicked: byType.click || 0,
            variants: await variantView(env, orgId, step) });
        }
        return json({ campaign_id: campaignId, steps: out });
      }
      if (seg[3] === "steps" && seg[4] && seg[5] === "variants") {
        const step = await getStep(env, orgId, campaignId, seg[4]);
        if (!step) return failCode("Step not found.", 404, "not_found");
        if (!seg[6] && method === "GET") {
          await ensureMainVariant(env, orgId, step);
          return json({ step_id: step.id, variation_mode: step.variation_mode || "round_robin",
            auto_winner: (() => { try { return JSON.parse(step.auto_winner || "{}"); } catch { return {}; } })(),
            variants: await variantView(env, orgId, step) });
        }
        const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
        if (denied) return denied;
        if (!seg[6] && method === "POST") {
          const b = await bodyJSON(req);
          await ensureMainVariant(env, orgId, step);
          const existing = await listVariants(env, orgId, step.id);
          const id = uid(), t = nowISO();
          const name = String(b.name || String.fromCharCode(65 + existing.length)).slice(0, 40);
          await run(env, `INSERT INTO step_variants (id, org_id, campaign_id, step_id, name, subject, preheader, body, traffic_split, is_active, is_main, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,1,0,?,?)`,
            id, orgId, campaignId, step.id, name, b.subject ?? step.subject, b.preheader ?? null,
            b.body ?? "", b.traffic_split != null ? Number(b.traffic_split) : 0, t, t);
          if (b.traffic_split == null) await rebalanceEqual(env, orgId, step.id);
          return json({ variant: await one(env, `SELECT * FROM step_variants WHERE id=?`, id),
            variants: await variantView(env, orgId, step) }, 201);
        }
        if (seg[6] === "split" && method === "POST") {
          const b = await bodyJSON(req);
          await ensureMainVariant(env, orgId, step);
          if (b.mode === "equal" || !b.splits) { await rebalanceEqual(env, orgId, step.id); }
          else {
            const entries = Object.entries(b.splits);
            const total = entries.reduce((a, [, v]) => a + (Number(v) || 0), 0);
            if (Math.abs(total - 100) > 1) return failCode("Traffic split must add up to 100%.", 400, "split_must_total_100");
            for (const [vid, pct] of entries) {
              await run(env, `UPDATE step_variants SET traffic_split=?, updated_at=? WHERE id=? AND org_id=? AND step_id=?`,
                Math.max(0, Math.min(100, Number(pct) || 0)), nowISO(), vid, orgId, step.id);
            }
          }
          return json({ variants: await variantView(env, orgId, step) });
        }
        if (seg[6] === "variation-mode" && (method === "PUT" || method === "POST")) {
          const b = await bodyJSON(req);
          const mode = b.mode === "matched_path" ? "matched_path" : "round_robin";
          await run(env, `UPDATE campaign_steps SET variation_mode=?, updated_at=? WHERE id=? AND org_id=?`, mode, nowISO(), step.id, orgId);
          return json({ step_id: step.id, variation_mode: mode });
        }
        if (seg[6] === "auto-winner" && (method === "PUT" || method === "POST")) {
          const b = await bodyJSON(req);
          const cfg = { enabled: !!b.enabled,
            metric: ["reply", "positive", "open"].includes(b.metric) ? b.metric : "reply",
            min_sample: Math.max(1, parseInt(b.min_sample, 10) || 100) };
          await run(env, `UPDATE campaign_steps SET auto_winner=?, updated_at=? WHERE id=? AND org_id=?`,
            JSON.stringify(cfg), nowISO(), step.id, orgId);
          return json({ step_id: step.id, auto_winner: cfg });
        }
        if (seg[6] === "evaluate" && method === "POST") {
          const fresh = await getStep(env, orgId, campaignId, step.id);
          return json(await runAutoWinner(env, orgId, fresh));
        }
        if (seg[6]) {
          const variant = await one(env, `SELECT * FROM step_variants WHERE id=? AND org_id=? AND step_id=?`, seg[6], orgId, step.id);
          if (!variant) return failCode("Variant not found.", 404, "not_found");
          if (seg[7] === "toggle" && method === "POST") {
            const b = await bodyJSON(req);
            const next = b.is_active != null ? (b.is_active ? 1 : 0) : (Number(variant.is_active) ? 0 : 1);
            await run(env, `UPDATE step_variants SET is_active=?, updated_at=? WHERE id=? AND org_id=?`, next, nowISO(), variant.id, orgId);
            return json({ variant: await one(env, `SELECT * FROM step_variants WHERE id=?`, variant.id) });
          }
          if (!seg[7] && (method === "PATCH" || method === "PUT")) {
            const b = await bodyJSON(req);
            const fields = ["name", "subject", "preheader", "body", "traffic_split", "is_active"];
            const sets = [], vals = [];
            for (const f of fields) {
              if (b[f] === undefined) continue;
              sets.push(f + "=?");
              vals.push(f === "is_active" ? (b[f] ? 1 : 0) : f === "traffic_split" ? Number(b[f]) || 0 : b[f]);
            }
            if (!sets.length) return failCode("Nothing to update.", 400, "empty_update");
            sets.push("updated_at=?"); vals.push(nowISO(), variant.id, orgId);
            await run(env, `UPDATE step_variants SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
            return json({ variant: await one(env, `SELECT * FROM step_variants WHERE id=?`, variant.id) });
          }
          if (!seg[7] && method === "DELETE") {
            if (Number(variant.is_main)) return failCode("The main variant can be deactivated but not deleted.", 400, "main_variant");
            await run(env, `DELETE FROM step_variants WHERE id=? AND org_id=?`, variant.id, orgId);
            await rebalanceEqual(env, orgId, step.id);
            return json({ deleted: true, variants: await variantView(env, orgId, step) });
          }
        }
      }
    }
    return null;
  }

  async function cron(env) {
    try { await refreshVariantStats(env); } catch {}
    const steps = await all(env, `SELECT * FROM campaign_steps WHERE auto_winner IS NOT NULL AND auto_winner LIKE '%"enabled":true%' LIMIT 200`);
    for (const step of steps) {
      try { await runAutoWinner(env, step.org_id, step); } catch {}
    }
  }

  const ui = `<script>
registerSection("campaign-tools", "Campaign Tools", function () {
  shell(head("Campaign Tools", "Variants, copy quality, previews and subsequence activity for your campaigns."));
  api("/api/campaigns").then(function (campaigns) {
    var rows = (campaigns || []).map(function (c) {
      return "<tr><td>" + esc(c.name) + "</td><td>" + statusBadge(c.status) + "</td>" +
        '<td><button class="btn-ghost" onclick="ctAnalytics(' + q(c.id) + ')">Step analytics</button> ' +
        '<button class="btn-ghost" onclick="ctSubsequences(' + q(c.id) + ')">Subsequences</button> ' +
        '<button class="btn-ghost" onclick="ctSpintax(' + q(c.id) + ')">Spintax generator</button></td></tr>';
    });
    shell(head("Campaign Tools", "Variants, copy quality, previews and subsequence activity for your campaigns.",
      '<button class="btn" onclick="ctQuality()">Check copy quality</button> <button class="btn-ghost" onclick="ctPreview()">Preview copy</button>') +
      table(["Campaign", "Status", "Tools"], rows));
  }).catch(function (e) { failView("Campaign Tools", e); });
});
function ctQuality() {
  openForm("Check copy quality", [
    { name: "subject", label: "Subject line", placeholder: "Quick idea for {{company}}" },
    { name: "body", label: "Email body", type: "textarea", rows: 8, placeholder: "Hi {{first_name}}, ..." }
  ], function (d) {
    return api("/api/copy/quality-score", { method: "POST", body: d }).then(function (r) {
      var rows = r.checks.map(function (c) {
        return "<tr><td>" + esc(c.label) + "</td><td>" + (c.pass ? badge("Pass", "badge-green") : badge("Improve", "badge-amber")) +
          "</td><td>" + esc(c.detail) + "</td></tr>";
      });
      showResult("Quality score: " + r.score + " (" + r.grade + ")", table(["Check", "Result", "Detail"], rows));
      return true;
    });
  }, "Score copy");
}
function ctPreview() {
  openForm("Preview copy", [
    { name: "subject", label: "Subject line", placeholder: "Quick idea for {{company}}" },
    { name: "body", label: "Email body", type: "textarea", rows: 8, placeholder: "Hi {{first_name}}, {quick|brief} idea..." },
    { name: "first_name", label: "Sample first name", placeholder: "Alex" },
    { name: "company", label: "Sample company", placeholder: "Northwind" }
  ], function (d) {
    return api("/api/copy/render", { method: "POST", body: { subject: d.subject, body: d.body, samples: 3,
      variables: { first_name: d.first_name, company: d.company } } }).then(function (r) {
      showResult("Preview", "<p><strong>" + esc(r.subject || "") + "</strong></p><p style=\\"white-space:pre-wrap\\">" +
        esc(r.body) + "</p>" + (r.missing_variables.length
          ? '<p class="muted">Missing values: ' + esc(r.missing_variables.join(", ")) + "</p>" : ""));
      return true;
    });
  }, "Preview");
}
function ctAnalytics(id) {
  api("/api/campaigns/" + id + "/step-analytics").then(function (r) {
    var rows = (r.steps || []).map(function (s) {
      var variants = (s.variants || []).map(function (v) {
        return esc(v.name) + " " + Math.round(v.traffic_split) + "%" + (Number(v.is_active) ? "" : " (off)");
      }).join(", ") || "Main copy only";
      return "<tr><td>Step " + esc(s.step_order) + "</td><td>" + esc(s.subject || "") + "</td><td>" + esc(s.sent) +
        "</td><td>" + esc(s.opened) + "</td><td>" + esc(s.clicked) + "</td><td>" + esc(variants) + "</td></tr>";
    });
    showResult("Step analytics", table(["Step", "Subject", "Sent", "Opened", "Clicked", "Variants"], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
var CT_TRIGGERS = [
  ["label", "When a lead gets a label"],
  ["any_reply", "When a lead replies"],
  ["reply_except_ooo", "When a lead replies (not out of office)"],
  ["reply_contains", "When a reply contains words"],
  ["activity_click", "When a lead clicks a link"],
  ["completed_no_reply", "When the sequence finishes with no reply"],
  ["no_reply_days", "When there is no reply after some days"]
];
function ctTriggerLabel(t) {
  var found = CT_TRIGGERS.filter(function (x) { return x[0] === t; })[0];
  return found ? found[1] : String(t || "").replace(/_/g, " ");
}
function ctSubsequences(id) {
  window._ctCampaignId = id;
  api("/api/campaigns/" + id + "/subsequences").then(function (list) {
    var rows = (list || []).map(function (s) {
      var subId = s.subsequence_campaign_id;
      return "<tr><td>" + esc(s.name) + "</td><td>" + esc(ctTriggerLabel(s.trigger_type)) +
        "</td><td>" + statusBadge(s.status) + "</td><td>" + esc(s.enrolled_count || 0) + " leads</td>" +
        '<td><div class="row-tight">' +
        '<button class="btn-ghost btn-sm" onclick="ctEditSubsequence(' + q(id) + "," + q(subId) + ')">Edit</button>' +
        (s.status === "paused"
          ? '<button class="btn-ghost btn-sm" onclick="ctSubseqAction(' + q(id) + "," + q(subId) + "," + q("resume") + ')">Resume</button>'
          : '<button class="btn-ghost btn-sm" onclick="ctSubseqAction(' + q(id) + "," + q(subId) + "," + q("pause") + ')">Pause</button>') +
        '<button class="btn-ghost btn-sm" onclick="ctSubseqAction(' + q(id) + "," + q(subId) + "," + q("duplicate") + ')">Duplicate</button>' +
        '<button class="btn-danger btn-sm" onclick="ctDeleteSubsequence(' + q(id) + "," + q(subId) + "," + q(s.name) + ')">Delete</button>' +
        "</div></td></tr>";
    });
    openModal("Subsequences",
      '<p class="sub" style="margin-bottom:14px">Subsequences are follow-up sequences that start automatically when a lead hits a trigger, such as a reply, a label, or a click. Add as many steps as you want.</p>' +
      (rows.length ? table(["Name", "Trigger", "Status", "Enrolled", "Actions"], rows)
        : '<p class="muted">No subsequences yet for this campaign.</p>') +
      '<div class="row" style="margin-top:16px"><button class="btn" onclick="ctNewSubsequence(' + q(id) + ')">New subsequence</button>' +
      '<button class="btn-ghost" onclick="closeForm()">Close</button></div>', true);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function ctSubseqAction(campaignId, subId, action) {
  api("/api/campaigns/" + campaignId + "/subsequences/" + subId + "/" + action, { method: "POST", body: {} })
    .then(function () { toast("Subsequence " + action + " done.", "success"); ctSubsequences(campaignId); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function ctDeleteSubsequence(campaignId, subId, name) {
  confirmModal("Delete subsequence?", "Delete " + name + "? Its steps are removed and queued sends are cancelled. Enrolled leads stop receiving it.", "Delete subsequence", function () {
    return api("/api/campaigns/" + campaignId + "/subsequences/" + subId, { method: "DELETE", body: {} })
      .then(function () { toast("Subsequence deleted.", "success"); ctSubsequences(campaignId); });
  });
}
function ctSubseqStepHtml(step, i) {
  step = step || {};
  return '<div class="card ct-subseq-step" data-step-id="' + esc(step.id || "") + '" style="margin-bottom:12px">' +
    '<div class="row"><span class="strong">Step ' + (i + 1) + '</span><span class="spacer"></span>' +
    '<button class="btn-danger btn-sm" onclick="this.closest(\\'.ct-subseq-step\\').remove();ctRenumberSubseqSteps()">Remove step</button></div>' +
    '<label>Subject</label><input class="ct-step-subject" type="text" value="' + esc(step.subject || "") + '" placeholder="Following up">' +
    '<label>Body</label><textarea class="ct-step-body" rows="4" placeholder="Hi {{first_name}}, ...">' + esc(step.body || "") + "</textarea>" +
    '<label>Wait before this step (days)</label><input class="ct-step-delay" type="number" min="0" value="' + esc(step.delay_days || 0) + '"></div>';
}
function ctRenumberSubseqSteps() {
  document.querySelectorAll(".ct-subseq-step").forEach(function (card, i) {
    var label = card.querySelector(".strong");
    if (label) label.textContent = "Step " + (i + 1);
  });
}
function ctAddSubseqStep() {
  var wrap = el("ct-subseq-steps");
  var i = wrap.querySelectorAll(".ct-subseq-step").length;
  wrap.insertAdjacentHTML("beforeend", ctSubseqStepHtml({ delay_days: i === 0 ? 0 : 3 }, i));
}
function ctSubseqForm(campaignId, existing) {
  existing = existing || {};
  var cfg = existing.config || {};
  var steps = existing.steps && existing.steps.length ? existing.steps
    : [{ subject: "Following up", body: "Hi {{first_name}}, following up on my last note.", delay_days: 0 }];
  var triggerOptions = CT_TRIGGERS.map(function (t) {
    return '<option value="' + t[0] + '"' + (existing.trigger_type === t[0] ? " selected" : "") + ">" + esc(t[1]) + "</option>";
  }).join("");
  openModal(existing.subsequence_campaign_id ? "Edit subsequence" : "New subsequence",
    '<label>Name</label><input id="ct-sub-name" type="text" value="' + esc(existing.name || "") + '" placeholder="Interested reply follow-up">' +
    '<label>Trigger</label><select id="ct-sub-trigger">' + triggerOptions + "</select>" +
    '<label>Label name (for the label trigger)</label><input id="ct-sub-label" type="text" value="' + esc(cfg.label || (cfg.labels || [])[0] || "") + '" placeholder="interested">' +
    '<label>Reply contains (comma separated, for the reply-contains trigger)</label><input id="ct-sub-contains" type="text" value="' + esc((cfg.contains || []).join(", ")) + '" placeholder="pricing, demo, call">' +
    '<label>Days with no reply (for the no-reply trigger)</label><input id="ct-sub-days" type="number" min="1" value="' + esc(cfg.days || 3) + '">' +
    '<label>Wait before Step 1 after the trigger (days)</label><input id="ct-sub-wait" type="number" min="0" value="' + esc(existing.first_wait_days || 0) + '">' +
    '<h3 style="margin:18px 0 10px">Steps</h3><div id="ct-subseq-steps">' +
    steps.map(function (s, i) { return ctSubseqStepHtml(s, i); }).join("") + "</div>" +
    '<div class="row"><button class="btn-ghost" onclick="ctAddSubseqStep()">Add another step</button>' +
    '<span class="muted">Add as many steps as you want. Sending stops on reply, bounce, unsubscribe, block, or suppression.</span></div>' +
    '<div class="row" style="margin-top:18px"><button class="btn" onclick="ctSaveSubsequence(' + q(campaignId) + "," + q(existing.subsequence_campaign_id || "") + ')">Save subsequence</button>' +
    '<button class="btn-ghost" onclick="ctSubsequences(' + q(campaignId) + ')">Back</button></div>', true);
}
function ctNewSubsequence(campaignId) { ctSubseqForm(campaignId, null); }
function ctEditSubsequence(campaignId, subId) {
  api("/api/campaigns/" + campaignId + "/subsequences/" + subId)
    .then(function (s) { ctSubseqForm(campaignId, s); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function ctSaveSubsequence(campaignId, subId) {
  var steps = [];
  document.querySelectorAll(".ct-subseq-step").forEach(function (card) {
    steps.push({
      id: card.getAttribute("data-step-id") || undefined,
      subject: card.querySelector(".ct-step-subject").value.trim(),
      body: card.querySelector(".ct-step-body").value.trim(),
      delay_days: Math.max(0, Number(card.querySelector(".ct-step-delay").value) || 0)
    });
  });
  if (!steps.length || steps.some(function (s) { return !s.subject || !s.body; })) {
    formError(new Error("Every step needs a subject and a body.")); return;
  }
  var trigger = val("ct-sub-trigger");
  var config = {};
  if (trigger === "label") config.label = val("ct-sub-label") || "interested";
  if (trigger === "reply_contains") config.contains = val("ct-sub-contains").split(",").map(function (x) { return x.trim(); }).filter(Boolean);
  if (trigger === "no_reply_days" || trigger === "completed_no_reply") config.days = Math.max(1, Number(val("ct-sub-days")) || 3);
  var payload = {
    name: val("ct-sub-name") || "Subsequence",
    trigger_type: trigger,
    config: config,
    first_wait_days: Math.max(0, Number(val("ct-sub-wait")) || 0),
    steps: steps
  };
  var req = subId
    ? api("/api/campaigns/" + campaignId + "/subsequences/" + subId, { method: "PATCH", body: payload })
    : api("/api/campaigns/" + campaignId + "/subsequences", { method: "POST", body: payload });
  req.then(function () {
    toast("Subsequence saved with " + steps.length + (steps.length === 1 ? " step." : " steps."), "success");
    ctSubsequences(campaignId);
  }).catch(formError);
}

// ---- Campaign-level spintax generator ----
function ctSpintax(campaignId) {
  api("/api/campaigns/" + campaignId + "/steps").then(function (steps) {
    window._ctSpintaxSteps = steps || [];
    window._ctSpintaxUndo = null;
    if (!window._ctSpintaxSteps.length) { toast("Add a step first, then generate spintax for it.", "error"); return; }
    var rows = window._ctSpintaxSteps.map(function (s, i) {
      return '<label class="check-row"><input type="checkbox" class="ct-spin-step" value="' + i + '" checked>' +
        "<span>Step " + (i + 1) + ": " + esc(s.subject || "") + "</span></label>";
    }).join("");
    openModal("Spintax generator",
      '<p class="sub" style="margin-bottom:12px">Generate spintax for this campaign. Each recipient gets one rotation, picked for them at send time, so the same lead always sees the same version. Nothing changes until you review the before and after and apply it.</p>' +
      "<h3>Steps</h3>" + rows +
      '<label class="check-row"><input type="checkbox" id="ct-spin-subject" checked><span>Subject lines</span></label>' +
      '<label class="check-row"><input type="checkbox" id="ct-spin-body" checked><span>Email bodies</span></label>' +
      '<div class="row" style="margin-top:16px"><button class="btn" onclick="ctGenerateSpintax(' + q(campaignId) + ')">Generate spintax</button>' +
      '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>' +
      '<div id="ct-spin-results" style="margin-top:16px"></div>', true);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function ctGenerateSpintax(campaignId) {
  var picked = [];
  document.querySelectorAll(".ct-spin-step:checked").forEach(function (box) { picked.push(Number(box.value)); });
  var doSubject = el("ct-spin-subject").checked;
  var doBody = el("ct-spin-body").checked;
  if (!picked.length || (!doSubject && !doBody)) { formError(new Error("Pick at least one step and subject or body.")); return; }
  var out = el("ct-spin-results");
  out.innerHTML = '<p class="muted">Generating spintax for ' + picked.length + " step" + (picked.length === 1 ? "" : "s") + "...</p>";
  window._ctSpintaxPlan = [];
  var chain = Promise.resolve();
  picked.forEach(function (i) {
    var step = window._ctSpintaxSteps[i];
    var entry = { index: i, step_id: step.id, before_subject: step.subject || "", before_body: step.body || "",
      after_subject: step.subject || "", after_body: step.body || "", rotations: [] };
    window._ctSpintaxPlan.push(entry);
    if (doSubject && step.subject) {
      chain = chain.then(function () {
        return api("/api/copy/ai/spintax", { method: "POST", body: { body: step.subject } })
          .then(function (r) { entry.after_subject = r.body; });
      });
    }
    if (doBody && step.body) {
      chain = chain.then(function () {
        return api("/api/copy/ai/spintax", { method: "POST", body: { body: step.body } })
          .then(function (r) { entry.after_body = r.body; entry.rotations = r.variations || []; });
      });
    }
  });
  chain.then(function () {
    out.innerHTML = window._ctSpintaxPlan.map(function (entry, n) {
      return '<div class="card" style="margin-bottom:12px"><span class="strong">Step ' + (entry.index + 1) + "</span>" +
        '<label>Subject after</label><input id="ct-spin-after-subject-' + n + '" type="text" value="' + esc(entry.after_subject) + '">' +
        '<p class="muted">Before: ' + esc(entry.before_subject) + "</p>" +
        '<label>Body after (edit before applying)</label><textarea id="ct-spin-after-body-' + n + '" rows="5">' + esc(entry.after_body) + "</textarea>" +
        '<p class="muted">Before: ' + esc(entry.before_body) + "</p>" +
        (entry.rotations.length
          ? "<p class=\"strong\">Example rotations</p>" + entry.rotations.map(function (r) {
              return '<p class="muted" style="white-space:pre-wrap">' + esc(r) + "</p>";
            }).join("")
          : "") +
        "</div>";
    }).join("") +
    '<div class="row"><button class="btn" onclick="ctApplySpintax(' + q(campaignId) + ')">Apply to campaign</button>' +
    '<button class="btn-ghost" onclick="closeForm()">Discard</button></div>';
  }).catch(formError);
}
function ctApplySpintax(campaignId) {
  var plan = window._ctSpintaxPlan || [];
  plan.forEach(function (entry, n) {
    entry.after_subject = val("ct-spin-after-subject-" + n);
    entry.after_body = el("ct-spin-after-body-" + n).value;
  });
  window._ctSpintaxUndo = plan.map(function (entry) {
    return { step_id: entry.step_id, subject: entry.before_subject, body: entry.before_body };
  });
  var chain = Promise.resolve();
  plan.forEach(function (entry) {
    chain = chain.then(function () {
      return api("/api/campaigns/" + campaignId + "/steps/" + entry.step_id,
        { method: "PATCH", body: { subject: entry.after_subject, body: entry.after_body } });
    });
  });
  chain.then(function () {
    toast("Spintax applied to " + plan.length + (plan.length === 1 ? " step." : " steps."), "success");
    el("ct-spin-results").innerHTML =
      '<p class="success">Applied. Rotations expand per recipient at send time.</p>' +
      '<div class="row"><button class="btn-ghost" onclick="ctUndoSpintax(' + q(campaignId) + ')">Undo, restore previous copy</button>' +
      '<button class="btn" onclick="closeForm();render()">Done</button></div>';
  }).catch(formError);
}
function ctUndoSpintax(campaignId) {
  var undo = window._ctSpintaxUndo || [];
  var chain = Promise.resolve();
  undo.forEach(function (entry) {
    chain = chain.then(function () {
      return api("/api/campaigns/" + campaignId + "/steps/" + entry.step_id,
        { method: "PATCH", body: { subject: entry.subject, body: entry.body } });
    });
  });
  chain.then(function () {
    window._ctSpintaxUndo = null;
    toast("Previous copy restored.", "success");
    closeForm(); render();
  }).catch(formError);
}

<\/script>`;

  const openapi = [
    ["GET", "/api/campaigns/{id}/steps/{stepId}/variants", "List step variants with stats", "Copy"],
    ["POST", "/api/campaigns/{id}/steps/{stepId}/variants", "Add a step variant", "Copy"],
    ["PATCH", "/api/campaigns/{id}/steps/{stepId}/variants/{variantId}", "Update a variant", "Copy"],
    ["DELETE", "/api/campaigns/{id}/steps/{stepId}/variants/{variantId}", "Delete a variant", "Copy"],
    ["POST", "/api/campaigns/{id}/steps/{stepId}/variants/{variantId}/toggle", "Activate or deactivate a variant", "Copy"],
    ["POST", "/api/campaigns/{id}/steps/{stepId}/variants/split", "Set variant traffic split", "Copy"],
    ["PUT", "/api/campaigns/{id}/steps/{stepId}/variants/variation-mode", "Set follow-up variation mode", "Copy"],
    ["PUT", "/api/campaigns/{id}/steps/{stepId}/variants/auto-winner", "Configure auto-winner", "Copy"],
    ["POST", "/api/campaigns/{id}/steps/{stepId}/variants/evaluate", "Evaluate auto-winner now", "Copy"],
    ["GET", "/api/campaigns/{id}/step-analytics", "Per-step and per-variant analytics", "Copy"],
    ["POST", "/api/copy/render", "Render copy preview for a lead", "Copy"],
    ["POST", "/api/copy/quality-score", "Score email copy quality", "Copy"],
    ["POST", "/api/copy/ai/sequence", "Generate a sequence with AI", "Copy"],
    ["POST", "/api/copy/ai/rewrite", "Rewrite copy with AI", "Copy"],
    ["POST", "/api/copy/ai/spintax", "Add spintax variations with AI", "Copy"],
    ["POST", "/api/copy/test-send", "Send a test to a business address", "Copy"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  return { tables, columns, routes, cron, ui, openapi,
    _internals: { ensureMainVariant, runAutoWinner, refreshVariantStats, variantView } };
}
