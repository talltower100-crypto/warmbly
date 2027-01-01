// S10 — Mailbox sending controls + fleet ops (PRD P0-6).
// Limit computation is pure and seeded (mailbox id + date) so ramp,
// randomized daily limits, rest cycles and adaptive-ramp variance are
// deterministic and fixture-testable. Health score = inbox/(inbox+spam)
// from warmup task outcomes, overall and per receiving ESP.
import { failCode, requireWrite, requireRole, requireAbility } from "./shared.js";
import { parseTabularPayload, normalizeHeader } from "../tabular.js";

export function hashString(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
// Deterministic 0..1 from a seed string.
export function seededUnit(seed) {
  let t = hashString(seed) + 0x6d2b79f5;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export const DEFAULT_MAILBOX_SETTINGS = {
  campaign_daily_limit: null, // null -> mailbox.daily_cap
  warmup_daily_limit: 40,
  ramp: { mode: "fixed", start: 10, increment: 2, ceiling: null, started_at: null },
  randomized_daily_limit_pct: 0, // 0-50, applies after ramp completes
  rest: { enabled: false, cycle_days: 7, rest_days: 1, anchor: null },
  min_interval_minutes: 10,
  warmup: { reply_rate: 30, open_rate: 40, important_rate: 10, spam_save_rate: 90,
    read_emulation: true, weekday_only: false, filter_tag: "" },
  ejection: { bounce_rate_pct: 5, min_sent: 100, spam_reports: 3 },
  signature: "",
  reply_to: "",
  tags: [],
};
export function normalizeMailboxSettings(raw, mailbox = {}) {
  let parsed = raw;
  if (typeof raw === "string") { try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; } }
  const s = JSON.parse(JSON.stringify(DEFAULT_MAILBOX_SETTINGS));
  Object.assign(s, parsed || {});
  for (const key of ["ramp", "rest", "warmup", "ejection"]) {
    s[key] = { ...DEFAULT_MAILBOX_SETTINGS[key], ...((parsed || {})[key] || {}) };
  }
  if (s.campaign_daily_limit == null) s.campaign_daily_limit = mailbox.daily_cap ?? 50;
  if (s.ramp.ceiling == null) s.ramp.ceiling = s.campaign_daily_limit;
  if (!s.ramp.started_at) s.ramp.started_at = mailbox.created_at || null;
  if (!s.rest.anchor) s.rest.anchor = mailbox.created_at || null;
  s.randomized_daily_limit_pct = Math.min(50, Math.max(0, Number(s.randomized_daily_limit_pct) || 0));
  s.min_interval_minutes = Math.max(2, Number(s.min_interval_minutes ?? mailbox.spacing_minutes ?? 10) || 10);
  return s;
}

const dayMs = 86400000;
function dateKey(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  return d.toISOString().slice(0, 10);
}
function daysSince(from, date) {
  if (!from) return 0;
  const a = new Date(String(from).slice(0, 10) + "T00:00:00Z").getTime();
  const b = new Date(dateKey(date) + "T00:00:00Z").getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.max(0, Math.floor((b - a) / dayMs));
}

// Rest phase: within each cycle the last `rest_days` are rest days.
// Campaign sending pauses; warmup continues.
export function restPhase(settings, mailbox = {}, date = new Date()) {
  const s = normalizeMailboxSettings(settings, mailbox);
  if (!s.rest.enabled) return { resting: false, phase: "active", cycle_day: null };
  const cycle = Math.max(2, Number(s.rest.cycle_days) || 7);
  const restDays = Math.min(cycle - 1, Math.max(1, Number(s.rest.rest_days) || 1));
  const cycleDay = daysSince(s.rest.anchor, date) % cycle;
  const resting = cycleDay >= cycle - restDays;
  return { resting, phase: resting ? "rest" : "active", cycle_day: cycleDay, cycle_days: cycle };
}

// Ramp value before randomization. Fixed: start + increment/day to ceiling.
// Adaptive: ~2/day growing ~50%/day to cap, ±20% seeded daily variance.
export function rampLimit(settings, mailbox = {}, date = new Date()) {
  const s = normalizeMailboxSettings(settings, mailbox);
  const cap = Math.max(0, Number(s.campaign_daily_limit) || 0);
  if (cap === 0) return { limit: 0, ramp_day: 0, ramp_complete: true };
  const day = daysSince(s.ramp.started_at, date);
  if (s.ramp.mode === "none") return { limit: cap, ramp_day: day, ramp_complete: true };
  if (s.ramp.mode === "adaptive") {
    const grown = Math.ceil(2 * Math.pow(1.5, day));
    const base = Math.min(cap, grown);
    const variance = 0.8 + seededUnit((mailbox.id || mailbox.email || "") + ":adaptive:" + dateKey(date)) * 0.4;
    const limit = Math.min(cap, Math.max(1, Math.round(base * variance)));
    return { limit, ramp_day: day, ramp_complete: grown >= cap };
  }
  const ceiling = Math.min(cap, Number(s.ramp.ceiling ?? cap) || cap);
  const limit = Math.min(ceiling, (Number(s.ramp.start) || 0) + day * (Number(s.ramp.increment) || 0));
  return { limit: Math.max(0, limit), ramp_day: day, ramp_complete: limit >= ceiling };
}

export function computeLimits(mailbox = {}, settings = null, date = new Date()) {
  const s = normalizeMailboxSettings(settings ?? mailbox.settings, mailbox);
  const ramp = rampLimit(s, mailbox, date);
  let campaignLimit = ramp.limit;
  // Randomized daily limit (0-50% reduction) applies once ramp completes.
  if (ramp.ramp_complete && s.randomized_daily_limit_pct > 0 && campaignLimit > 0) {
    const cut = seededUnit((mailbox.id || mailbox.email || "") + ":random:" + dateKey(date))
      * (s.randomized_daily_limit_pct / 100);
    campaignLimit = Math.max(0, Math.floor(campaignLimit * (1 - cut)));
  }
  const rest = restPhase(s, mailbox, date);
  if (rest.resting) campaignLimit = 0;
  let warmupLimit = Math.max(0, Number(s.warmup_daily_limit) || 0);
  const dow = new Date(dateKey(date) + "T00:00:00Z").getUTCDay();
  if (s.warmup.weekday_only && (dow === 0 || dow === 6)) warmupLimit = 0;
  if (!mailbox.warmup_enabled && mailbox.warmup_enabled != null && Number(mailbox.warmup_enabled) === 0) warmupLimit = 0;
  return {
    campaign_limit_today: campaignLimit,
    warmup_limit_today: warmupLimit,
    rest_phase: rest.phase,
    resting: rest.resting,
    ramp_day: ramp.ramp_day,
    ramp_complete: ramp.ramp_complete,
    min_interval_minutes: s.min_interval_minutes,
    zero_limit: campaignLimit === 0 && !rest.resting,
  };
}
// Randomized interval between sends, never below the 2-minute floor.
export function nextIntervalMinutes(mailbox = {}, settings = null, date = new Date(), salt = "") {
  const s = normalizeMailboxSettings(settings ?? mailbox.settings, mailbox);
  const base = Math.max(2, s.min_interval_minutes);
  const jitter = seededUnit((mailbox.id || mailbox.email || "") + ":interval:" + dateKey(date) + ":" + salt);
  return Math.round((base * (1 + jitter * 0.5)) * 10) / 10;
}

// ---- warmup health score ----
export function espOf(domainOrEmail) {
  const d = String(domainOrEmail || "").toLowerCase().split("@").pop();
  if (["gmail.com", "googlemail.com"].includes(d) || d.endsWith(".google.com")) return "gmail";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com"].includes(d) || d.includes("microsoft")) return "outlook";
  if (["yahoo.com", "ymail.com", "aol.com"].includes(d)) return "yahoo";
  if (["icloud.com", "me.com", "mac.com"].includes(d)) return "apple";
  if (["proton.me", "protonmail.com"].includes(d)) return "proton";
  return "other";
}
// Outcome of one warmup task from the sender's perspective:
// verified/replied = landed inbox; rescued = landed spam (then rescued);
// explicit landed/inbox fields win when present.
export function taskOutcome(task) {
  if (task.landed) return task.landed === "spam" ? "spam" : "inbox";
  if (task.inbox != null) return Number(task.inbox) ? "inbox" : "spam";
  if (["verified", "replied"].includes(task.status)) return "inbox";
  if (task.status === "rescued") return "spam";
  return null;
}
export function healthScore(counts = {}) {
  const inbox = Number(counts.inbox) || 0, spam = Number(counts.spam) || 0;
  if (!inbox && !spam) return null;
  return Math.round((inbox / (inbox + spam)) * 1000) / 10;
}
export const SCORE_WINDOWS = [3, 7, 10, 14, 30];
export function computeHealthScores(tasks = [], { now = new Date(), windows = SCORE_WINDOWS } = {}) {
  const out = {};
  for (const days of windows) {
    const cutoff = new Date(new Date(now).getTime() - days * dayMs).toISOString();
    const overall = { inbox: 0, spam: 0 };
    const perEsp = {};
    for (const task of tasks) {
      const at = task.verified_at || task.sent_at || task.created_at || task.task_date;
      if (at && String(at) < cutoff.slice(0, String(at).length === 10 ? 10 : 24)) continue;
      const outcome = taskOutcome(task);
      if (!outcome) continue;
      overall[outcome]++;
      const esp = espOf(task.to_email || task.to_domain || task.esp || "");
      perEsp[esp] = perEsp[esp] || { inbox: 0, spam: 0 };
      perEsp[esp][outcome]++;
    }
    out[days] = { days, ...overall, score: healthScore(overall),
      per_esp: Object.fromEntries(Object.entries(perEsp).map(([esp, c]) =>
        [esp, { ...c, score: healthScore(c) }])) };
  }
  return out;
}
export function ejectionDecision(mailbox = {}, settings = null) {
  const s = normalizeMailboxSettings(settings ?? mailbox.settings, mailbox);
  const cfg = s.ejection;
  if ((Number(mailbox.spam_reports) || 0) >= (cfg.spam_reports ?? 3)) {
    return { eject: true, reason: "spam_reports" };
  }
  const sent = Number(mailbox.sends_total) || 0;
  const bounces = Number(mailbox.bounces) || 0;
  if (sent >= (cfg.min_sent ?? 100) && sent > 0 && (bounces / sent) * 100 > (cfg.bounce_rate_pct ?? 5)) {
    return { eject: true, reason: "bounce_rate", rate_pct: (bounces / sent) * 100 };
  }
  return { eject: false };
}

export function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quote = false;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quote = false;
      else field += ch;
    } else if (ch === '"') quote = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  return rows.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? "").trim()])));
}
// Provider presets for bulk inbox import. Hosts verified against provider
// documentation (Microsoft 365: smtp.office365.com:587 STARTTLS,
// outlook.office365.com:993 IMAP; Google: smtp.gmail.com:587,
// imap.gmail.com:993; Zoho: smtp.zoho.com:587, imap.zoho.com:993).
export const MAILBOX_PROVIDER_PRESETS = {
  microsoft: { smtp_host: "smtp.office365.com", smtp_port: 587, imap_host: "outlook.office365.com", imap_port: 993 },
  google: { smtp_host: "smtp.gmail.com", smtp_port: 587, imap_host: "imap.gmail.com", imap_port: 993 },
  zoho: { smtp_host: "smtp.zoho.com", smtp_port: 587, imap_host: "imap.zoho.com", imap_port: 993 },
};
const PROVIDER_ALIASES = {
  microsoft: "microsoft", outlook: "microsoft", office365: "microsoft", office_365: "microsoft",
  m365: "microsoft", microsoft_365: "microsoft", exchange: "microsoft", hotmail: "microsoft",
  google: "google", gmail: "google", workspace: "google", google_workspace: "google", gsuite: "google",
  zoho: "zoho", smtp: "smtp", imap: "smtp", custom: "smtp", other: "smtp",
};
export function detectMailboxProvider(row = {}) {
  const named = PROVIDER_ALIASES[normalizeHeader(row.provider || row.provider_name || "")];
  if (named) return named;
  const hosts = [row.smtp_host, row.imap_host].join(" ").toLowerCase();
  if (/office365|outlook/.test(hosts)) return "microsoft";
  if (/gmail|google/.test(hosts)) return "google";
  if (/zoho/.test(hosts)) return "zoho";
  const domain = String(row.email || "").split("@")[1]?.toLowerCase() || "";
  if (["gmail.com", "googlemail.com"].includes(domain)) return "google";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com"].includes(domain)) return "microsoft";
  if (domain.startsWith("zoho.")) return "zoho";
  return "smtp";
}
// Fill blank hosts/ports from the provider preset and default the username
// to the email address. Explicit values in the file always win.
export function normalizeMailboxImportRow(row = {}) {
  const out = { ...row };
  out.email = String(row.email || row.email_address || "").trim().toLowerCase();
  out.display_name = row.display_name || row.name || row.full_name || null;
  out.provider = detectMailboxProvider({ ...row, email: out.email });
  const preset = MAILBOX_PROVIDER_PRESETS[out.provider];
  if (preset) {
    out.smtp_host = String(row.smtp_host || "").trim() || preset.smtp_host;
    out.smtp_port = Number(row.smtp_port) || preset.smtp_port;
    out.imap_host = String(row.imap_host || "").trim() || preset.imap_host;
    out.imap_port = Number(row.imap_port) || preset.imap_port;
  }
  out.username = String(row.username || row.user_name || "").trim() || out.email;
  return out;
}

const csvCell = (v) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

export function createMailboxControls(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const doFetch = deps.fetch || ((...args) => fetch(...args));

  const tables = [
    `CREATE TABLE IF NOT EXISTS mailbox_health_daily (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, date TEXT NOT NULL, inbox INTEGER NOT NULL DEFAULT 0, spam INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, bounced INTEGER NOT NULL DEFAULT 0, score REAL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(mailbox_id, date))`,
    `CREATE TABLE IF NOT EXISTS mailbox_daily_counters (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, date TEXT NOT NULL, campaign_sent INTEGER NOT NULL DEFAULT 0, warmup_sent INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(mailbox_id, date))`,
    `CREATE INDEX IF NOT EXISTS idx_health_daily_mailbox ON mailbox_health_daily(org_id, mailbox_id, date)`,
    `CREATE TABLE IF NOT EXISTS oauth_import_queue (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, provider TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, mailbox_id TEXT, status TEXT NOT NULL DEFAULT 'pending', error TEXT, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, provider, email))`,
    `CREATE INDEX IF NOT EXISTS idx_oauth_queue_org ON oauth_import_queue(org_id, provider, position)`,
  ];
  const columns = {
    mailboxes: [["settings", "TEXT"], ["signature", "TEXT"], ["reply_to", "TEXT"], ["tags", "TEXT"],
      ["disconnected_at", "TEXT"], ["disconnect_grace_until", "TEXT"], ["ejected_at", "TEXT"],
      ["warmup_disabled_reason", "TEXT"], ["last_health_at", "TEXT"]],
  };

  async function notify(env, orgId, event, payload) {
    try { if (deps.v2?.notifyIntegrations) await deps.v2.notifyIntegrations(env, orgId, event, payload); } catch {}
    try { if (deps.fireWebhooks) await deps.fireWebhooks(env, orgId, event, payload); } catch {}
  }
  async function scoresFor(env, mailboxId, now = new Date()) {
    const since = new Date(now.getTime() - 30 * dayMs).toISOString();
    const tasks = await all(env, `SELECT t.status, t.verified_at, t.sent_at, t.created_at, t.task_date, m.email AS to_email
      FROM warmup_tasks t LEFT JOIN mailboxes m ON m.id=t.to_mailbox_id
      WHERE t.from_mailbox_id=? AND t.created_at>=?`, mailboxId, since);
    return computeHealthScores(tasks, { now });
  }
  function mailboxView(mailbox, scores, window = 7) {
    const settings = normalizeMailboxSettings(mailbox.settings, mailbox);
    const limits = computeLimits(mailbox, settings);
    const { credential_encrypted, ...safe } = mailbox;
    return { ...safe, settings, ...limits,
      signature: mailbox.signature || settings.signature || "",
      reply_to: mailbox.reply_to || settings.reply_to || "",
      health: scores ? { window_days: window, score: scores[window]?.score ?? null,
        per_esp: scores[window]?.per_esp || {}, windows: scores } : null };
  }

  async function mxCheck(domain) {
    const res = await doFetch("https://cloudflare-dns.com/dns-query?name=" +
      encodeURIComponent(domain) + "&type=MX", { headers: { accept: "application/dns-json" } });
    const data = await res.json();
    const answers = (data.Answer || []).filter((a) => a.type === 15)
      .map((a) => { const [prio, host] = String(a.data).split(/\s+/); return { priority: Number(prio), host: (host || "").replace(/\.$/, "") }; })
      .sort((a, b) => a.priority - b.priority);
    return { domain, has_mx: answers.length > 0, records: answers, esp: espOf(domain) };
  }

  async function ejectIfNeeded(env, mailbox) {
    const decision = ejectionDecision(mailbox);
    if (!decision.eject || mailbox.ejected_at) return decision;
    await run(env, `UPDATE mailboxes SET warmup_enabled=0, ejected_at=?, warmup_disabled_reason=?, updated_at=? WHERE id=?`,
      nowISO(), decision.reason, nowISO(), mailbox.id);
    await run(env, `UPDATE warmup_participants SET status='paused' WHERE mailbox_id=?`, mailbox.id).catch(() => {});
    if (deps.logActivity) await deps.logActivity(env, mailbox.org_id, "warmup_ejected", "mailbox", mailbox.id,
      mailbox.email + " — " + decision.reason);
    await notify(env, mailbox.org_id, "warmup.disabled", { mailbox_id: mailbox.id, email: mailbox.email, reason: decision.reason });
    await notify(env, mailbox.org_id, "warmup.kicked", { mailbox_id: mailbox.id, email: mailbox.email, reason: decision.reason });
    return decision;
  }

  // ---- PlusVibe-parity Email Accounts payload (Phase 1) ----
  // One enriched read for the accounts table/drawer/detailed stats so the UI
  // never needs N+1 calls: counters today, 7-day rates, 14-day series, ESP
  // breakdown, stored DNS vitals, campaigns, tags, settings, automation
  // rules + recent firings. Optional tables (domain_vitals, automation_*)
  // are read defensively so this module also works standalone.
  const parseJSONSafe = (s, d) => {
    if (s == null) return d;
    if (typeof s !== "string") return s;
    try { const v = JSON.parse(s); return v == null ? d : v; } catch { return d; }
  };
  async function safeAll(env, sql, ...binds) {
    try { return await all(env, sql, ...binds); } catch { return []; }
  }
  function domainOfEmail(email) {
    return deps.domainOf ? deps.domainOf(email) : String(email || "").split("@")[1]?.toLowerCase() || "";
  }
  async function dnsCheck(domain) {
    const d = String(domain || "").toLowerCase().replace(/\.$/, "");
    const query = async (name, type) => {
      try {
        const res = await doFetch("https://cloudflare-dns.com/dns-query?name=" +
          encodeURIComponent(name) + "&type=" + type, { headers: { accept: "application/dns-json" } });
        const data = await res.json();
        return (data.Answer || []).map((a) => String(a.data || ""));
      } catch { return []; }
    };
    const txtOf = (answers) => answers.map((a) => a.replace(/^"|"$/g, "").replace(/"\s+"/g, ""));
    const [mxAnswers, txtAnswers, dmarcAnswers] = await Promise.all([
      query(d, "MX"), query(d, "TXT"), query("_dmarc." + d, "TXT"),
    ]);
    const mxRecords = mxAnswers.map((a) => {
      const [prio, host] = a.split(/\s+/);
      return { priority: Number(prio) || 0, host: (host || "").replace(/\.$/, "") };
    }).filter((r) => r.host).sort((a, b) => a.priority - b.priority);
    const spfRecords = txtOf(txtAnswers).filter((t) => /^v=spf1(\s|$)/i.test(t.trim()));
    const dmarcRecords = txtOf(dmarcAnswers).filter((t) => /^v=DMARC1(\s|;|$)/i.test(t.trim()));
    const selectors = ["google", "selector1", "selector2", "default", "k1", "s1", "dkim", "mail", "zoho", "protonmail"];
    const dkimAnswers = await Promise.all(selectors.map(async (sel) => ({
      sel, records: txtOf(await query(sel + "._domainkey." + d, "TXT")),
    })));
    const dkimHit = dkimAnswers.find((r) => r.records.some((t) => /v=DKIM1|p=[A-Za-z0-9+/=]{20,}/.test(t)));
    const dns = {
      spf: { present: spfRecords.length > 0,
        valid: spfRecords.length === 1 && !/\+all(\s|$)/.test(spfRecords[0]),
        record: spfRecords[0] || null },
      dkim: { present: !!dkimHit, valid: !!dkimHit, selector: dkimHit ? dkimHit.sel : null },
      dmarc: { present: dmarcRecords.length > 0,
        valid: dmarcRecords.length > 0 && /;\s*p=(none|quarantine|reject)/i.test(dmarcRecords[0]),
        policy: dmarcRecords.length ? ((dmarcRecords[0].match(/;\s*p=(\w+)/i) || [])[1] || null) : null,
        record: dmarcRecords[0] || null },
      mx: { present: mxRecords.length > 0, valid: mxRecords.length > 0, records: mxRecords },
      checked_at: nowISO(),
    };
    dns.status = [dns.spf, dns.dkim, dns.dmarc, dns.mx].every((r) => r.present && r.valid) ? "healthy"
      : (!dns.mx.present || !dns.spf.present) ? "critical" : "warning";
    return dns;
  }
  async function storeDnsVitals(env, orgId, domain, dns) {
    // Keep domain_vitals (deliverability module) in sync when it exists.
    try {
      const checks = JSON.stringify({ mx: dns.mx.records, spf: dns.spf, dkim: dns.dkim,
        dmarc: dns.dmarc, cname: null, rdns: null });
      const alerts = [];
      for (const [key, label] of [["spf", "SPF"], ["dkim", "DKIM"], ["dmarc", "DMARC"], ["mx", "MX"]]) {
        if (!dns[key].present) alerts.push({ level: key === "dkim" || key === "dmarc" ? "warning" : "critical",
          code: key + "_missing", message: "No " + label + " record found for " + domain + "." });
        else if (!dns[key].valid) alerts.push({ level: "warning", code: key + "_issue",
          message: label + " record for " + domain + " needs attention." });
      }
      const score = Math.max(0, 100 - alerts.reduce((s, a) => s + (a.level === "critical" ? 25 : 10), 0));
      const existing = await one(env, `SELECT id FROM domain_vitals WHERE org_id=? AND domain=?`, orgId, domain);
      if (existing) {
        await run(env, `UPDATE domain_vitals SET status=?, score=?, checks=?, alerts=?, alert_state=?, checked_at=?, updated_at=? WHERE id=?`,
          dns.status, score, checks, JSON.stringify(alerts), dns.status, dns.checked_at, nowISO(), existing.id);
      } else {
        await run(env, `INSERT INTO domain_vitals (id, org_id, domain, status, score, esp, seg, checks, alerts, alert_state, checked_at, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          uid(), orgId, domain, dns.status, score, espOf(domain), null, checks,
          JSON.stringify(alerts), dns.status, dns.checked_at, nowISO(), nowISO());
      }
    } catch { /* vitals table is owned by the deliverability module */ }
  }
  async function enrichedAccounts(env, orgId) {
    const today = nowISO().slice(0, 10);
    const dayKey = (offset) => new Date(Date.parse(today + "T00:00:00Z") - offset * dayMs).toISOString().slice(0, 10);
    const since14 = dayKey(13), since7 = dayKey(6);
    const mailboxes = await all(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY email ASC LIMIT 1000`, orgId);
    const [sendRows, warmRows, replyRows, oooRows, campaignRows, vitalsRows, espRows] = await Promise.all([
      safeAll(env, `SELECT ss.mailbox_id AS mailbox_id, substr(COALESCE(ss.sent_at, ss.scheduled_at),1,10) AS d,
          ss.status AS status, COUNT(*) AS n FROM scheduled_sends ss
          JOIN mailboxes m ON m.id=ss.mailbox_id
          WHERE m.org_id=? AND substr(COALESCE(ss.sent_at, ss.scheduled_at),1,10)>=?
          GROUP BY ss.mailbox_id, d, ss.status`, orgId, since14),
      safeAll(env, `SELECT wt.from_mailbox_id AS mailbox_id, wt.task_date AS d, wt.status AS status, COUNT(*) AS n
          FROM warmup_tasks wt JOIN mailboxes m ON m.id=wt.from_mailbox_id
          WHERE m.org_id=? AND wt.task_date>=? GROUP BY wt.from_mailbox_id, wt.task_date, wt.status`, orgId, since14),
      safeAll(env, `SELECT ss.mailbox_id AS mailbox_id, substr(te.created_at,1,10) AS d, COUNT(*) AS n
          FROM tracking_events te JOIN scheduled_sends ss ON ss.id=te.send_id
          WHERE te.org_id=? AND te.event_type='reply' AND substr(te.created_at,1,10)>=?
          GROUP BY ss.mailbox_id, d`, orgId, since14),
      safeAll(env, `SELECT mailbox_id, substr(received_at,1,10) AS d, COUNT(*) AS n FROM inbox_messages
          WHERE org_id=? AND classification='out_of_office' AND substr(received_at,1,10)>=?
          GROUP BY mailbox_id, d`, orgId, since14),
      safeAll(env, `SELECT cm.mailbox_id AS mailbox_id, c.id AS id, c.name AS name, c.status AS status
          FROM campaign_mailboxes cm JOIN campaigns c ON c.id=cm.campaign_id WHERE cm.org_id=?`, orgId),
      safeAll(env, `SELECT * FROM domain_vitals WHERE org_id=?`, orgId),
      safeAll(env, `SELECT wt.from_mailbox_id AS mailbox_id, wt.status AS status,
          substr(mt.email, instr(mt.email,'@')+1) AS to_domain, COUNT(*) AS n
          FROM warmup_tasks wt JOIN mailboxes mf ON mf.id=wt.from_mailbox_id
          JOIN mailboxes mt ON mt.id=wt.to_mailbox_id
          WHERE mf.org_id=? AND wt.task_date>=? GROUP BY wt.from_mailbox_id, wt.status, to_domain`, orgId, since7),
    ]);
    const vitalsByDomain = {};
    for (const v of vitalsRows) {
      const checks = parseJSONSafe(v.checks, {});
      const pill = (r) => r ? { present: !!r.present, valid: !!r.valid } : null;
      vitalsByDomain[v.domain] = {
        spf: pill(checks.spf), dkim: checks.dkim ? { ...pill(checks.dkim), selector: checks.dkim.selector || null } : null,
        dmarc: checks.dmarc ? { ...pill(checks.dmarc), policy: checks.dmarc.policy || null } : null,
        mx: Array.isArray(checks.mx) ? { present: checks.mx.length > 0, valid: checks.mx.length > 0, records: checks.mx } : pill(checks.mx),
        status: v.status, score: v.score, checked_at: v.checked_at,
      };
    }
    const campaignsByMailbox = {};
    for (const c of campaignRows) {
      (campaignsByMailbox[c.mailbox_id] = campaignsByMailbox[c.mailbox_id] || [])
        .push({ id: c.id, name: c.name, status: c.status });
    }
    const blankDay = (date) => ({ date, campaign_sent: 0, bounces: 0, warmup_sent: 0,
      warmup_inbox: 0, warmup_spam: 0, replies: 0, ooo: 0 });
    const seriesByMailbox = {};
    const dayOf = (mailboxId, d) => {
      if (!seriesByMailbox[mailboxId]) {
        seriesByMailbox[mailboxId] = {};
        for (let i = 13; i >= 0; i--) seriesByMailbox[mailboxId][dayKey(i)] = blankDay(dayKey(i));
      }
      return seriesByMailbox[mailboxId][d] || null;
    };
    for (const r of sendRows) {
      const day = dayOf(r.mailbox_id, r.d); if (!day) continue;
      if (["sent", "simulated_sent"].includes(r.status)) day.campaign_sent += r.n;
      if (r.status === "bounced") { day.campaign_sent += r.n; day.bounces += r.n; }
    }
    for (const r of warmRows) {
      const day = dayOf(r.mailbox_id, r.d); if (!day) continue;
      if (["sent", "simulated_sent", "verified", "replied", "rescued", "completed"].includes(r.status)) day.warmup_sent += r.n;
      if (["verified", "replied", "completed"].includes(r.status)) day.warmup_inbox += r.n;
      if (r.status === "rescued") day.warmup_spam += r.n;
    }
    for (const r of replyRows) { const day = dayOf(r.mailbox_id, r.d); if (day) day.replies += r.n; }
    for (const r of oooRows) { const day = dayOf(r.mailbox_id, r.d); if (day) day.ooo += r.n; }
    const espByMailbox = {};
    for (const r of espRows) {
      const esp = espOf(r.to_domain || "");
      const bucket = ((espByMailbox[r.mailbox_id] = espByMailbox[r.mailbox_id] || {})[esp] =
        (espByMailbox[r.mailbox_id] || {})[esp] || { esp, inbox: 0, spam: 0, sent: 0 });
      if (["sent", "simulated_sent", "verified", "replied", "rescued", "completed"].includes(r.status)) bucket.sent += r.n;
      if (["verified", "replied", "completed"].includes(r.status)) bucket.inbox += r.n;
      if (r.status === "rescued") bucket.spam += r.n;
    }
    const rate = (num, den) => den > 0 ? Math.round((num / den) * 1000) / 10 : null;
    const accounts = mailboxes.map((mb) => {
      const settings = normalizeMailboxSettings(mb.settings, mb);
      const limits = computeLimits(mb, settings);
      const tags = [...new Set([...(parseJSONSafe(mb.tags, []) || []), ...(settings.tags || [])]
        .map((t) => String(t).trim()).filter(Boolean))];
      const seriesMap = seriesByMailbox[mb.id] || {};
      const series = [];
      for (let i = 13; i >= 0; i--) series.push(seriesMap[dayKey(i)] || blankDay(dayKey(i)));
      const last7 = series.filter((d) => d.date >= since7);
      const sum = (rows, key) => rows.reduce((s, d) => s + (d[key] || 0), 0);
      const sent7 = sum(last7, "campaign_sent"), bounces7 = sum(last7, "bounces");
      const replies7 = sum(last7, "replies"), ooo7 = sum(last7, "ooo");
      const warmInbox7 = sum(last7, "warmup_inbox"), warmSpam7 = sum(last7, "warmup_spam");
      const todayRow = series[series.length - 1] || blankDay(today);
      const domain = domainOfEmail(mb.email);
      const dns = vitalsByDomain[domain] ||
        { spf: null, dkim: null, dmarc: null, mx: null, status: "unknown", score: null, checked_at: null };
      const deliverability7 = rate(warmInbox7, warmInbox7 + warmSpam7);
      const bounceRate7 = rate(bounces7, sent7);
      const errorReasons = [], alertReasons = [];
      if (["error", "disconnected", "quarantined"].includes(mb.status)) errorReasons.push("Status is " + mb.status);
      if (mb.last_error) errorReasons.push(String(mb.last_error).slice(0, 160));
      if (mb.last_test_ok != null && !Number(mb.last_test_ok)) errorReasons.push("Last connection test failed");
      if (mb.health_score != null && Number(mb.health_score) < 70) alertReasons.push("Health score is " + mb.health_score);
      if (deliverability7 != null && deliverability7 < 80) alertReasons.push("Warmup deliverability is " + deliverability7 + "% over 7 days");
      if (bounceRate7 != null && bounceRate7 > 5) alertReasons.push("Bounce rate is " + bounceRate7 + "% over 7 days");
      if (dns.status === "critical") alertReasons.push("DNS checks are failing for " + domain);
      else if (dns.status === "warning") alertReasons.push("DNS checks need attention for " + domain);
      if (mb.ejected_at) alertReasons.push("Removed from warmup: " + (mb.warmup_disabled_reason || "guardrail"));
      const { credential_encrypted, sync_cursor, ...safe } = mb;
      return {
        ...safe,
        domain, tags, settings,
        signature: mb.signature || settings.signature || "",
        reply_to: mb.reply_to || settings.reply_to || "",
        has_credentials: !!credential_encrypted,
        warmup_enabled: !!Number(mb.warmup_enabled),
        pool_enrolled: !!Number(mb.pool_enrolled),
        last_test_ok: mb.last_test_ok == null ? null : !!Number(mb.last_test_ok),
        ...limits,
        campaign_sent_today: todayRow.campaign_sent,
        warmup_sent_today: todayRow.warmup_sent,
        campaign_sent_7d: sent7, warmup_sent_7d: sum(last7, "warmup_sent"),
        warmup_inbox_7d: warmInbox7, warmup_spam_7d: warmSpam7,
        replies_7d: replies7, ooo_7d: ooo7, bounces_7d: bounces7,
        deliverability_7d: deliverability7,
        reply_rate_7d: rate(replies7, sent7),
        bounce_rate_7d: bounceRate7,
        esp_breakdown_7d: Object.values(espByMailbox[mb.id] || {})
          .map((b) => ({ ...b, score: rate(b.inbox, b.inbox + b.spam) }))
          .sort((a, b) => b.sent - a.sent),
        series, dns,
        campaigns: campaignsByMailbox[mb.id] || [],
        state: errorReasons.length ? "error" : alertReasons.length ? "alert" : "ok",
        error_reasons: errorReasons, alert_reasons: alertReasons,
      };
    });
    const [ruleRows, triggerRows, affectedRows] = await Promise.all([
      safeAll(env, `SELECT * FROM automation_rules WHERE org_id=? ORDER BY priority DESC, created_at ASC`, orgId),
      safeAll(env, `SELECT t.*, r.name AS rule_name, m.email AS mailbox_email FROM automation_rule_triggers t
          LEFT JOIN automation_rules r ON r.id=t.rule_id LEFT JOIN mailboxes m ON m.id=t.mailbox_id
          WHERE t.org_id=? ORDER BY t.created_at DESC LIMIT 50`, orgId),
      safeAll(env, `SELECT rule_id, COUNT(*) AS firings, COUNT(DISTINCT mailbox_id) AS affected
          FROM automation_rule_triggers WHERE org_id=? GROUP BY rule_id`, orgId),
    ]);
    const affectedByRule = Object.fromEntries(affectedRows.map((r) => [r.rule_id, r]));
    const rules = ruleRows.map((r) => ({ ...r,
      scope_value: parseJSONSafe(r.scope_value, {}), conditions: parseJSONSafe(r.conditions, []),
      action: parseJSONSafe(r.action, {}), enabled: !!Number(r.enabled),
      firings: affectedByRule[r.id]?.firings || 0,
      affected_accounts: affectedByRule[r.id]?.affected || 0 }));
    const triggers = triggerRows.map((t) => ({ ...t,
      metrics: parseJSONSafe(t.metrics, {}), action: parseJSONSafe(t.action, {}) }));
    return { accounts, rules, triggers, generated_at: nowISO() };
  }

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api" || seg[1] !== "mailboxes" || !auth?.org_id) return null;
    const orgId = auth.org_id;
    const window = SCORE_WINDOWS.includes(parseInt(url.searchParams.get("window"), 10))
      ? parseInt(url.searchParams.get("window"), 10) : 7;

    if (!seg[2] && method === "GET" && url.searchParams.get("view") === "accounts") {
      return json(await enrichedAccounts(env, orgId));
    }
    if (seg[2] === "fleet" && method === "GET") {
      const minScore = url.searchParams.get("min_score") != null ? Number(url.searchParams.get("min_score")) : null;
      const mailboxes = await all(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY created_at ASC LIMIT 1000`, orgId);
      const out = [];
      for (const mb of mailboxes) {
        const view = mailboxView(mb, await scoresFor(env, mb.id), window);
        if (minScore != null && (view.health.score == null || view.health.score < minScore)) continue;
        out.push(view);
      }
      return json(out);
    }
    if (seg[2] === "export.csv" && method === "GET") {
      const mailboxes = await all(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY created_at ASC LIMIT 1000`, orgId);
      const lines = [["email", "display_name", "provider", "status", "daily_cap", "campaign_limit_today",
        "warmup_limit_today", "rest_phase", "health_score_" + window + "d", "warmup_enabled", "sends_total", "bounces"].join(",")];
      for (const mb of mailboxes) {
        const view = mailboxView(mb, await scoresFor(env, mb.id), window);
        lines.push([mb.email, mb.display_name, mb.provider, mb.status, mb.daily_cap,
          view.campaign_limit_today, view.warmup_limit_today, view.rest_phase,
          view.health.score ?? "", mb.warmup_enabled, mb.sends_total, mb.bounces].map(csvCell).join(","));
      }
      return new Response(lines.join("\n"), { headers: {
        "content-type": "text/csv", "content-disposition": 'attachment; filename="mailboxes.csv"' } });
    }
    if (seg[2] === "mx-check" && seg[3] === "bulk" && method === "POST") {
      const b = await bodyJSON(req);
      const domains = [...(b.domains || [])];
      for (const id of (b.ids || []).slice(0, 200)) {
        const mb = await one(env, `SELECT email FROM mailboxes WHERE id=? AND org_id=?`, id, orgId);
        if (mb) domains.push(deps.domainOf ? deps.domainOf(mb.email) : mb.email.split("@")[1]);
      }
      const results = [];
      for (const domain of [...new Set(domains)].slice(0, 200)) {
        try { results.push(await mxCheck(String(domain).toLowerCase())); }
        catch (e) { results.push({ domain, has_mx: false, error: String(e.message || e).slice(0, 200) }); }
      }
      return json({ results });
    }

    // Guided bulk OAuth queue (Microsoft + Google). The sheet carries email
    // addresses only, never passwords. A human completes each provider
    // sign-in and consent; the queue tracks progress so the flow can be
    // paused, resumed, skipped, and retried account by account.
    if (seg[2] === "oauth-queue" && method === "GET") {
      const provider = normalizeHeader(url.searchParams.get("provider") || "");
      const rows = provider
        ? await all(env, `SELECT * FROM oauth_import_queue WHERE org_id=? AND provider=? ORDER BY position ASC, created_at ASC`, orgId, provider)
        : await all(env, `SELECT * FROM oauth_import_queue WHERE org_id=? ORDER BY provider ASC, position ASC, created_at ASC`, orgId);
      const counts = {};
      for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
      return json({ items: rows, counts, total: rows.length,
        next: rows.find((r) => ["pending", "failed"].includes(r.status)) || null });
    }
    if (seg[2] === "oauth-queue" && method === "POST" && !seg[3]) {
      const denied = requireWrite(auth) || requireAbility(auth, "mailboxes:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const providerRaw = normalizeHeader(b.provider || "microsoft");
      const provider = ["microsoft", "outlook", "office365", "m365"].includes(providerRaw) ? "microsoft"
        : ["google", "gmail", "workspace"].includes(providerRaw) ? "google" : null;
      if (!provider) return failCode("Provider must be microsoft or google.", 400, "invalid_provider");
      let rawRows = null;
      try {
        const table = await parseTabularPayload(b);
        if (table && table.rows.length) {
          const keys = table.headers.map((h) => normalizeHeader(h));
          const hasEmailHeader = keys.some((k) => ["email", "email_address", "mail", "username"].includes(k));
          if (hasEmailHeader) {
            rawRows = table.rows.map((cells) => Object.fromEntries(keys.map((k, i) => [k, String(cells[i] ?? "").trim()])));
          } else {
            // Headerless sheet or pasted list: first column is the email.
            const candidates = [table.headers, ...table.rows]
              .map((cells) => ({ email: String(cells[0] ?? "").trim(), display_name: String(cells[1] ?? "").trim() }))
              .filter((r) => r.email);
            rawRows = candidates.filter((r, i) =>
              i > 0 || (deps.isEmail && deps.isEmail(r.email)) || !candidates.slice(1).some((c) => deps.isEmail && deps.isEmail(c.email)));
          }
        }
      } catch (e) {
        return failCode("That file could not be read as CSV or XLSX. Check the file and try again.", 400, "invalid_file");
      }
      if (!rawRows && Array.isArray(b.emails)) rawRows = b.emails.map((email) => ({ email }));
      if (!rawRows && Array.isArray(b.rows)) rawRows = b.rows;
      if (!rawRows && typeof b.text === "string") {
        rawRows = b.text.split(/[\n,;]+/).map((email) => ({ email: email.trim() })).filter((r) => r.email);
      }
      const items = [];
      let position = Number((await one(env,
        `SELECT COALESCE(MAX(position),0) AS max_pos FROM oauth_import_queue WHERE org_id=? AND provider=?`,
        orgId, provider).catch(() => null))?.max_pos || 0);
      for (const raw of (rawRows || []).slice(0, 1000)) {
        const row = normalizeMailboxImportRow({ ...raw, provider });
        const email = row.email;
        if (!deps.isEmail || !deps.isEmail(email)) {
          items.push({ email, provider, status: "failed", error: "invalid_email" });
          continue;
        }
        let mailbox = await one(env, `SELECT * FROM mailboxes WHERE org_id=? AND email=?`, orgId, email);
        if (!mailbox) {
          const id = uid(), t = nowISO();
          await run(env, `INSERT INTO mailboxes (id, org_id, email, display_name, provider, status, daily_cap, spacing_minutes, warmup_enabled, transport, smtp_host, smtp_port, imap_host, imap_port, username, credential_encrypted, created_at, updated_at)
            VALUES (?,?,?,?,?,'disconnected',50,10,0,?,?,?,?,?,?,NULL,?,?)`,
            id, orgId, email, row.display_name || null, provider,
            provider === "microsoft" ? "microsoft_graph" : "gmail_api",
            row.smtp_host || null, row.smtp_port || null, row.imap_host || null, row.imap_port || null,
            email, t, t);
          mailbox = await one(env, `SELECT * FROM mailboxes WHERE id=?`, id);
        }
        const alreadyConnected = mailbox.status === "connected"
          && ["microsoft_graph", "gmail_api"].includes(mailbox.transport) && mailbox.credential_encrypted;
        const status = alreadyConnected ? "connected" : "pending";
        position += 1;
        const qid = uid(), t = nowISO();
        await run(env, `INSERT INTO oauth_import_queue (id, org_id, provider, email, display_name, mailbox_id, status, error, position, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(org_id, provider, email) DO UPDATE SET display_name=excluded.display_name,
            mailbox_id=excluded.mailbox_id,
            status=CASE WHEN oauth_import_queue.status='connected' THEN 'connected' ELSE excluded.status END,
            error=CASE WHEN oauth_import_queue.status='connected' THEN NULL ELSE excluded.error END,
            updated_at=excluded.updated_at`,
          qid, orgId, provider, email, row.display_name || null, mailbox.id, status, null, position, t, t);
        const item = await one(env, `SELECT * FROM oauth_import_queue WHERE org_id=? AND provider=? AND email=?`, orgId, provider, email);
        items.push(item);
      }
      if (!items.length) return failCode("Provide a list of email addresses as CSV, XLSX, or pasted text. No passwords are needed.", 400, "missing_emails");
      return json({ items, total: items.length, provider,
        next: items.find((r) => r.status === "pending") || null }, 201);
    }
    if (seg[2] === "oauth-queue" && seg[3] && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "mailboxes:write");
      if (denied) return denied;
      const item = await one(env, `SELECT * FROM oauth_import_queue WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!item) return failCode("Queue item not found.", 404, "not_found");
      const action = seg[4] || "";
      if (action === "skip") {
        await run(env, `UPDATE oauth_import_queue SET status='skipped', error=NULL, updated_at=? WHERE id=?`, nowISO(), item.id);
      } else if (action === "retry" || action === "start") {
        await run(env, `UPDATE oauth_import_queue SET status='in_progress', error=NULL, updated_at=? WHERE id=?`, nowISO(), item.id);
      } else if (action === "fail") {
        const b = await bodyJSON(req);
        await run(env, `UPDATE oauth_import_queue SET status='failed', error=?, updated_at=? WHERE id=?`,
          String(b.error || "Sign-in was not completed.").slice(0, 300), nowISO(), item.id);
      } else {
        return failCode("Unknown queue action.", 400, "invalid_action");
      }
      const updated = await one(env, `SELECT * FROM oauth_import_queue WHERE id=?`, item.id);
      return json({ item: updated, mailbox_id: item.mailbox_id, provider: item.provider,
        oauth_provider: item.provider === "google" ? "gmail" : "microsoft" });
    }
    if (seg[2] === "oauth-admin-consent-url" && method === "GET") {
      const tenant = String(url.searchParams.get("tenant") || "organizations").trim();
      if (!/^[A-Za-z0-9.-]+$/.test(tenant)) return failCode("Enter a valid Microsoft tenant domain or ID.", 400, "invalid_tenant");
      const inst = await one(env, `SELECT value_plain FROM instance_settings WHERE key='microsoft_client_id'`).catch(() => null);
      if (!inst?.value_plain) {
        return failCode("Microsoft OAuth is not configured yet. Add the Microsoft client ID and secret in Settings, System and Providers, then try again.", 503, "oauth_not_configured");
      }
      const origin = new URL(req.url).origin;
      const params = new URLSearchParams({ client_id: inst.value_plain,
        redirect_uri: origin + "/oauth/admin-consent-callback" });
      return json({ url: "https://login.microsoftonline.com/" + encodeURIComponent(tenant)
        + "/adminconsent?" + params.toString(), tenant,
        note: "A Microsoft 365 admin grants consent once for the tenant. Each mailbox still connects through the guided OAuth queue unless application permissions are granted and enabled separately." });
    }
    if (seg[2] === "import-csv" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "mailboxes:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      let rawRows = null;
      try {
        const table = await parseTabularPayload(b);
        if (table && table.rows.length) {
          const keys = table.headers.map((h) => normalizeHeader(h));
          rawRows = table.rows.map((cells) =>
            Object.fromEntries(keys.map((k, i) => [k, String(cells[i] ?? "").trim()])));
        }
      } catch (e) {
        return failCode("That file could not be read as CSV or XLSX. Check the file and try again.", 400, "invalid_file");
      }
      if (!rawRows && Array.isArray(b.rows)) rawRows = b.rows;
      const rows = (rawRows || []).map((row) => normalizeMailboxImportRow(row || {}));
      if (!rows.length) return failCode("Provide a CSV or XLSX file with a header row (email, provider, display_name, smtp_host, smtp_port, imap_host, imap_port, username, password, daily_cap).", 400, "missing_csv");
      if (b.preview) {
        const seen = new Set();
        const preview = [];
        for (const row of rows.slice(0, 1000)) {
          const email = row.email;
          let problem = null;
          if (!deps.isEmail || !deps.isEmail(email)) problem = "invalid_email";
          else if (seen.has(email)) problem = "duplicate_in_file";
          else if (await one(env, `SELECT id FROM mailboxes WHERE org_id=? AND email=?`, orgId, email)) problem = "already_exists";
          seen.add(email);
          preview.push({ email, provider: row.provider, smtp_host: row.smtp_host || null,
            imap_host: row.imap_host || null, ok: !problem, error: problem });
        }
        return json({ preview, count: preview.length,
          ready: preview.filter((r) => r.ok).length });
      }
      const offset = Math.max(0, parseInt(b.offset, 10) || 0);
      const limit = Math.min(1000, Math.max(1, parseInt(b.limit, 10) || 1000));
      const results = [];
      for (const row of rows.slice(offset, offset + limit)) {
        const email = String(row.email || "").trim().toLowerCase();
        if (!deps.isEmail || !deps.isEmail(email)) { results.push({ email, ok: false, error: "invalid_email", provider: row.provider }); continue; }
        try {
          const existing = await one(env, `SELECT id FROM mailboxes WHERE org_id=? AND email=?`, orgId, email);
          if (existing) { results.push({ email, ok: false, error: "already_exists", id: existing.id, provider: row.provider }); continue; }
          const id = uid(), t = nowISO();
          let credential = null;
          if (row.password && deps.encryptCredential) {
            credential = await deps.encryptCredential(JSON.stringify({
              username: row.username || email, password: row.password,
              smtp_host: row.smtp_host, smtp_port: Number(row.smtp_port) || 587,
              imap_host: row.imap_host, imap_port: Number(row.imap_port) || 993 }), env);
          }
          await run(env, `INSERT INTO mailboxes (id, org_id, email, display_name, provider, status, daily_cap, spacing_minutes, warmup_enabled, transport, smtp_host, smtp_port, imap_host, imap_port, username, credential_encrypted, created_at, updated_at)
            VALUES (?,?,?,?,?,'connected',?,?,?,?,?,?,?,?,?,?,?,?)`,
            id, orgId, email, row.display_name || null, row.provider || "smtp",
            Math.max(0, parseInt(row.daily_cap, 10) || 50), Math.max(2, parseInt(row.spacing_minutes, 10) || 10),
            row.warmup_enabled === "0" || row.warmup_enabled === false ? 0 : 1,
            row.smtp_host ? "smtp_imap" : "simulated", row.smtp_host || null,
            Number(row.smtp_port) || null, row.imap_host || null, Number(row.imap_port) || null,
            row.username || email, credential, t, t);
          // One at a time: verify the supplied app password against the
          // real SMTP and IMAP servers before calling the account
          // connected. Warmup only starts for accounts that pass.
          let connectionOk = null, connectionError = null, status = "connected";
          if (row.password && row.smtp_host && deps.v2?.testOneMailbox && b.test_connection !== false) {
            const fresh = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, id, orgId);
            try {
              const tested = await deps.v2.testOneMailbox(env, fresh || { id, org_id: orgId, email, provider: row.provider, transport: "smtp_imap", smtp_host: row.smtp_host, smtp_port: row.smtp_port, imap_host: row.imap_host, imap_port: row.imap_port, username: row.username, credential_encrypted: credential });
              connectionOk = !!(tested && tested.ok);
              if (!connectionOk) {
                const failed = (tested?.checks || []).find((c) => !c.ok);
                connectionError = String(failed?.detail || tested?.error || "Connection test failed. Check the app password and that SMTP and IMAP are enabled for this mailbox.").slice(0, 300);
              }
            } catch (e) {
              connectionOk = false;
              connectionError = String(e.message || e).slice(0, 300);
            }
            status = connectionOk ? "connected" : "disconnected";
            await run(env, `UPDATE mailboxes SET status=?, warmup_enabled=?, last_error=?, updated_at=? WHERE id=? AND org_id=?`,
              status, connectionOk && !(row.warmup_enabled === "0" || row.warmup_enabled === false) ? 1 : 0,
              connectionOk ? null : connectionError, nowISO(), id, orgId).catch(() => {});
          }
          results.push({ email, ok: true, id, provider: row.provider, status,
            connection_ok: connectionOk, error: connectionError,
            warmup_enabled: connectionOk === false ? false : !(row.warmup_enabled === "0" || row.warmup_enabled === false) });
        } catch (e) {
          results.push({ email, ok: false, error: String(e.message || e).slice(0, 200) });
        }
      }
      return json({ results, created: results.filter((r) => r.ok).length,
        connected: results.filter((r) => r.connection_ok === true).length,
        failed: results.filter((r) => r.connection_ok === false).length,
        total: rows.length, offset, limit }, 201);
    }
    if (seg[2] === "import-retry" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "mailboxes:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const ids = (b.ids || []).slice(0, 1000);
      if (!ids.length) return failCode("Provide mailbox ids to retry.", 400, "missing_ids");
      const results = [];
      for (const id of ids) {
        const mb = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, id, orgId);
        if (!mb) { results.push({ id, ok: false, error: "not_found" }); continue; }
        let connectionOk = null, connectionError = null;
        if (deps.v2?.testOneMailbox) {
          try {
            const tested = await deps.v2.testOneMailbox(env, mb);
            connectionOk = !!(tested && tested.ok);
            if (!connectionOk) {
              const failed = (tested?.checks || []).find((c) => !c.ok);
              connectionError = String(failed?.detail || tested?.error || "Connection test failed.").slice(0, 300);
            }
          } catch (e) { connectionOk = false; connectionError = String(e.message || e).slice(0, 300); }
        }
        const status = connectionOk ? "connected" : "disconnected";
        await run(env, `UPDATE mailboxes SET status=?, warmup_enabled=?, last_error=?, updated_at=? WHERE id=? AND org_id=?`,
          status, connectionOk ? 1 : 0, connectionOk ? null : connectionError, nowISO(), id, orgId).catch(() => {});
        results.push({ id, email: mb.email, provider: mb.provider, ok: !!connectionOk,
          connection_ok: connectionOk, status, error: connectionError,
          warmup_enabled: !!connectionOk });
      }
      return json({ results, connected: results.filter((r) => r.connection_ok).length,
        failed: results.filter((r) => r.connection_ok === false).length });
    }
    if (seg[2] === "bulk" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "mailboxes:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const ids = (b.ids || b.mailbox_ids || []).slice(0, 1000);
      if (!ids.length) return failCode("Provide mailbox ids.", 400, "missing_ids");
      if (b.action === "delete") {
        const roleDenied = requireRole(auth, ["owner", "admin"]);
        if (roleDenied) return roleDenied;
      }
      const results = [];
      for (const id of ids) {
        const mb = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, id, orgId);
        if (!mb) { results.push({ id, ok: false, error: "not_found" }); continue; }
        try {
          const settings = normalizeMailboxSettings(mb.settings, mb);
          if (b.action === "update" || b.action === "limits") {
            const patch = b.patch || b;
            if (patch.daily_cap != null) settings.campaign_daily_limit = Math.max(0, Number(patch.daily_cap) || 0);
            if (patch.warmup_daily_limit != null) settings.warmup_daily_limit = Math.max(0, Number(patch.warmup_daily_limit) || 0);
            if (patch.min_interval_minutes != null) settings.min_interval_minutes = Math.max(2, Number(patch.min_interval_minutes) || 2);
            if (patch.randomized_daily_limit_pct != null) settings.randomized_daily_limit_pct = Math.min(50, Math.max(0, Number(patch.randomized_daily_limit_pct) || 0));
            if (patch.ramp) settings.ramp = { ...settings.ramp, ...patch.ramp };
            if (patch.rest) settings.rest = { ...settings.rest, ...patch.rest };
            if (patch.warmup) settings.warmup = { ...settings.warmup, ...patch.warmup };
            if (Array.isArray(patch.tags)) settings.tags = [...new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))];
            await run(env, `UPDATE mailboxes SET settings=?, daily_cap=?, spacing_minutes=?, updated_at=? WHERE id=? AND org_id=?`,
              JSON.stringify(settings), settings.campaign_daily_limit, settings.min_interval_minutes, nowISO(), id, orgId);
          } else if (b.action === "warmup") {
            await run(env, `UPDATE mailboxes SET warmup_enabled=?, updated_at=? WHERE id=? AND org_id=?`,
              b.enabled ? 1 : 0, nowISO(), id, orgId);
            if (!b.enabled) await notify(env, orgId, "warmup.disabled", { mailbox_id: id, email: mb.email, reason: "manual" });
          } else if (b.action === "signatures") {
            settings.signature = String(b.signature || "");
            await run(env, `UPDATE mailboxes SET signature=?, settings=?, updated_at=? WHERE id=? AND org_id=?`,
              settings.signature, JSON.stringify(settings), nowISO(), id, orgId);
          } else if (b.action === "tag") {
            const tag = String(b.tag || "").trim();
            if (!tag) { results.push({ id, ok: false, error: "missing_tag" }); continue; }
            settings.tags = b.remove
              ? (settings.tags || []).filter((t) => t !== tag)
              : [...new Set([...(settings.tags || []), tag])];
            await run(env, `UPDATE mailboxes SET tags=?, settings=?, updated_at=? WHERE id=? AND org_id=?`,
              JSON.stringify(settings.tags), JSON.stringify(settings), nowISO(), id, orgId);
          } else if (b.action === "status") {
            const status = ["connected", "paused", "disconnected"].includes(b.status) ? b.status : null;
            if (!status) { results.push({ id, ok: false, error: "invalid_status" }); continue; }
            await run(env, `UPDATE mailboxes SET status=?, updated_at=? WHERE id=? AND org_id=?`,
              status, nowISO(), id, orgId);
          } else if (b.action === "assign") {
            const campaign = b.campaign_id
              ? await one(env, `SELECT id FROM campaigns WHERE id=? AND org_id=?`, b.campaign_id, orgId) : null;
            if (!campaign) { results.push({ id, ok: false, error: "campaign_not_found" }); continue; }
            await run(env, `INSERT OR IGNORE INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at) VALUES (?,?,?,?,?)`,
              uid(), orgId, campaign.id, id, nowISO());
          } else if (b.action === "reconnect") {
            let tested = null;
            if (deps.v2?.testOneMailbox) { try { tested = await deps.v2.testOneMailbox(env, mb); } catch {} }
            await run(env, `UPDATE mailboxes SET status='connected', disconnected_at=NULL, disconnect_grace_until=NULL, updated_at=? WHERE id=? AND org_id=?`,
              nowISO(), id, orgId);
            await notify(env, orgId, "mailbox.reconnected", { mailbox_id: id, email: mb.email });
            results.push({ id, ok: true, tested: tested != null });
            continue;
          } else if (b.action === "delete") {
            await run(env, `DELETE FROM campaign_mailboxes WHERE mailbox_id=? AND org_id=?`, id, orgId);
            await run(env, `DELETE FROM warmup_participants WHERE mailbox_id=? AND org_id=?`, id, orgId).catch(() => {});
            await run(env, `DELETE FROM mailboxes WHERE id=? AND org_id=?`, id, orgId);
            await notify(env, orgId, "mailbox.removed", { mailbox_id: id, email: mb.email });
          } else {
            results.push({ id, ok: false, error: "unknown_action" });
            continue;
          }
          results.push({ id, ok: true });
        } catch (e) {
          results.push({ id, ok: false, error: String(e.message || e).slice(0, 200) });
        }
      }
      return json({ results, updated: results.filter((r) => r.ok).length });
    }

    if (!seg[2]) return null;
    const mailbox = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, seg[2], orgId);
    if (!mailbox) return null;
    if (seg[3] === "controls" && method === "GET") {
      return json(mailboxView(mailbox, await scoresFor(env, mailbox.id), window));
    }
    if (seg[3] === "health" && method === "GET") {
      const scores = await scoresFor(env, mailbox.id);
      return json({ mailbox_id: mailbox.id, email: mailbox.email, windows: scores,
        score: scores[window]?.score ?? null, per_esp: scores[window]?.per_esp || {} });
    }
    if (seg[3] === "mx-check" && method === "POST") {
      const domain = deps.domainOf ? deps.domainOf(mailbox.email) : mailbox.email.split("@")[1];
      try { return json(await mxCheck(domain)); }
      catch (e) { return failCode("MX lookup failed: " + String(e.message || e).slice(0, 200), 502, "mx_lookup_failed"); }
    }
    const denied = requireWrite(auth) || requireAbility(auth, "mailboxes:write");
    if (denied) return denied;
    if (seg[3] === "dns-check" && method === "POST") {
      const domain = domainOfEmail(mailbox.email);
      if (!domain) return failCode("This mailbox has no domain to check.", 400, "missing_domain");
      const dns = await dnsCheck(domain);
      await storeDnsVitals(env, orgId, domain, dns);
      return json({ mailbox_id: mailbox.id, domain, dns, checked_at: dns.checked_at });
    }
    if (seg[3] === "send-test" && method === "POST") {
      const b = await bodyJSON(req);
      const to = String(b.to || b.email || "").trim().toLowerCase();
      const validTo = deps.isEmail ? deps.isEmail(to) : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to);
      if (!validTo) return failCode("Enter a valid address to send the test email to.", 400, "invalid_email");
      const subject = String(b.subject || "Warmbly test email from " + mailbox.email).slice(0, 200);
      const body = String(b.body || ("This is a test email from " + mailbox.email +
        ", sent from Warmbly Email Accounts. If it landed in your inbox, sending is working.")).slice(0, 5000);
      // One step row carries subject/body for deliverSend (same pattern as
      // placement tests; campaign_id is a marker, there is no FK).
      const stepId = uid(), sendId = uid(), t = nowISO();
      await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at)
        VALUES (?,?,?,1,?,?,0,?,?)`, stepId, orgId, "send-test:" + mailbox.id, subject, body, t, t);
      await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, created_at)
        VALUES (?,?,NULL,?,NULL,?,?,?,'queued',?,?,?)`,
        sendId, orgId, stepId, mailbox.id, to, subject, t,
        (uid() + uid()).replace(/[^a-zA-Z0-9]/g, "").slice(0, 32), t);
      let status;
      if (!mailbox.transport || mailbox.transport === "simulated" || !deps.v2?.deliverSend) {
        await run(env, `UPDATE scheduled_sends SET status='simulated_sent', sent_at=? WHERE id=?`, nowISO(), sendId);
        status = "simulated_sent";
      } else {
        status = await deps.v2.deliverSend(env,
          await one(env, `SELECT * FROM scheduled_sends WHERE id=?`, sendId));
      }
      const send = await one(env, `SELECT status, error FROM scheduled_sends WHERE id=?`, sendId);
      if (deps.logActivity) await deps.logActivity(env, orgId, "mailbox_test_email_sent", "mailbox",
        mailbox.id, mailbox.email + " -> " + to + " (" + (send?.status || status) + ")");
      return json({ ok: ["sent", "simulated_sent"].includes(send?.status || status),
        status: send?.status || status, simulated: (send?.status || status) === "simulated_sent",
        to, from: mailbox.email, error: send?.error || null });
    }
    if (seg[3] === "controls" && (method === "PUT" || method === "PATCH" || method === "POST")) {
      const b = await bodyJSON(req);
      const current = normalizeMailboxSettings(mailbox.settings, mailbox);
      const merged = normalizeMailboxSettings({ ...current, ...(b.settings || b),
        ramp: { ...current.ramp, ...(b.ramp || b.settings?.ramp || {}) },
        rest: { ...current.rest, ...(b.rest || b.settings?.rest || {}) },
        warmup: { ...current.warmup, ...(b.warmup || b.settings?.warmup || {}) },
        ejection: { ...current.ejection, ...(b.ejection || b.settings?.ejection || {}) } }, mailbox);
      await run(env, `UPDATE mailboxes SET settings=?, daily_cap=?, spacing_minutes=?, signature=?, reply_to=?, tags=?, updated_at=? WHERE id=? AND org_id=?`,
        JSON.stringify(merged), merged.campaign_daily_limit, merged.min_interval_minutes,
        merged.signature || mailbox.signature || null, merged.reply_to || mailbox.reply_to || null,
        JSON.stringify(merged.tags || []), nowISO(), mailbox.id, orgId);
      const fresh = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, mailbox.id, orgId);
      return json(mailboxView(fresh, await scoresFor(env, mailbox.id), window));
    }
    if (seg[3] === "signature" && seg[4] === "apply-domain" && method === "POST") {
      const b = await bodyJSON(req);
      const signature = String(b.signature ?? mailbox.signature ?? "");
      const domain = deps.domainOf ? deps.domainOf(mailbox.email) : mailbox.email.split("@")[1];
      const siblings = await all(env, `SELECT id, email FROM mailboxes WHERE org_id=? AND lower(email) LIKE ?`, orgId, "%@" + domain);
      for (const s of siblings) {
        await run(env, `UPDATE mailboxes SET signature=?, updated_at=? WHERE id=? AND org_id=?`, signature, nowISO(), s.id, orgId);
      }
      return json({ domain, updated: siblings.length });
    }
    if (seg[3] === "move" && method === "POST") {
      const roleDenied = requireRole(auth, ["owner"]);
      if (roleDenied) return roleDenied;
      const b = await bodyJSON(req);
      const targetOrg = b.target_org_id || b.workspace_id;
      if (!targetOrg) return failCode("Provide target_org_id.", 400, "missing_target");
      const org = await one(env, `SELECT id FROM organizations WHERE id=?`, targetOrg);
      if (!org) return failCode("Target workspace not found.", 404, "not_found");
      // Progress (counters, health, warmup participation) moves with it.
      await run(env, `UPDATE mailboxes SET org_id=?, updated_at=? WHERE id=? AND org_id=?`, targetOrg, nowISO(), mailbox.id, orgId);
      await run(env, `UPDATE mailbox_daily_counters SET org_id=? WHERE mailbox_id=?`, targetOrg, mailbox.id).catch(() => {});
      await run(env, `UPDATE mailbox_health_daily SET org_id=? WHERE mailbox_id=?`, targetOrg, mailbox.id).catch(() => {});
      await run(env, `UPDATE warmup_participants SET org_id=? WHERE mailbox_id=?`, targetOrg, mailbox.id).catch(() => {});
      await run(env, `DELETE FROM campaign_mailboxes WHERE mailbox_id=? AND org_id=?`, mailbox.id, orgId);
      if (deps.logActivity) await deps.logActivity(env, orgId, "mailbox_moved", "mailbox", mailbox.id, mailbox.email);
      return json({ id: mailbox.id, org_id: targetOrg, moved: true });
    }
    if (seg[3] === "disconnect-detected" && method === "POST") {
      const graceUntil = new Date(Date.now() + 5 * 60000).toISOString();
      await run(env, `UPDATE mailboxes SET status='disconnected', disconnected_at=?, disconnect_grace_until=?, updated_at=? WHERE id=? AND org_id=?`,
        nowISO(), graceUntil, nowISO(), mailbox.id, orgId);
      return json({ id: mailbox.id, status: "disconnected", grace_until: graceUntil });
    }
    if (seg[3] === "reconnect" && method === "POST") {
      await run(env, `UPDATE mailboxes SET status='connected', disconnected_at=NULL, disconnect_grace_until=NULL, updated_at=? WHERE id=? AND org_id=?`,
        nowISO(), mailbox.id, orgId);
      await notify(env, orgId, "mailbox.reconnected", { mailbox_id: mailbox.id, email: mailbox.email });
      return json({ id: mailbox.id, status: "connected" });
    }
    if (seg[3] === "eject-check" && method === "POST") {
      return json(await ejectIfNeeded(env, mailbox));
    }
    return null;
  }

  async function cron(env) {
    const today = nowISO().slice(0, 10);
    const mailboxes = await all(env, `SELECT * FROM mailboxes LIMIT 1000`);
    for (const mb of mailboxes) {
      try {
        // Daily counters + health snapshot.
        const campaignSent = (await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE mailbox_id=? AND substr(COALESCE(sent_at,scheduled_at),1,10)=? AND status IN ('sent','simulated_sent')`, mb.id, today))?.n || 0;
        const warmupSent = (await one(env, `SELECT COUNT(*) AS n FROM warmup_tasks WHERE from_mailbox_id=? AND task_date=? AND status IN ('sent','simulated_sent','verified','replied','rescued')`, mb.id, today))?.n || 0;
        await run(env, `INSERT INTO mailbox_daily_counters (id, org_id, mailbox_id, date, campaign_sent, warmup_sent, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(mailbox_id, date) DO UPDATE SET campaign_sent=excluded.campaign_sent, warmup_sent=excluded.warmup_sent, updated_at=excluded.updated_at`,
          uid(), mb.org_id, mb.id, today, campaignSent, warmupSent, nowISO(), nowISO());
        const scores = await scoresFor(env, mb.id);
        const day = scores[3] || { inbox: 0, spam: 0, score: null };
        await run(env, `INSERT INTO mailbox_health_daily (id, org_id, mailbox_id, date, inbox, spam, sent, bounced, score, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(mailbox_id, date) DO UPDATE SET inbox=excluded.inbox, spam=excluded.spam, sent=excluded.sent, bounced=excluded.bounced, score=excluded.score, updated_at=excluded.updated_at`,
          uid(), mb.org_id, mb.id, today, day.inbox || 0, day.spam || 0, campaignSent, mb.bounces || 0, day.score, nowISO(), nowISO());
        await run(env, `UPDATE mailboxes SET last_health_at=? WHERE id=?`, nowISO(), mb.id).catch(() => {});
        // Disconnect grace expiry -> webhook once (grace cleared after).
        if (mb.status === "disconnected" && mb.disconnect_grace_until && mb.disconnect_grace_until < nowISO()) {
          await run(env, `UPDATE mailboxes SET disconnect_grace_until=NULL, updated_at=? WHERE id=?`, nowISO(), mb.id);
          await notify(env, mb.org_id, "mailbox.disconnected", { mailbox_id: mb.id, email: mb.email });
        }
        await ejectIfNeeded(env, mb);
        // Zero-limit alert once per day when campaigns depend on it.
        const limits = computeLimits(mb);
        if (limits.zero_limit) {
          const settings = normalizeMailboxSettings(mb.settings, mb);
          if (settings._zero_alert_date !== today) {
            const inUse = await one(env, `SELECT COUNT(*) AS n FROM campaign_mailboxes cm JOIN campaigns c ON c.id=cm.campaign_id WHERE cm.mailbox_id=? AND c.status='active'`, mb.id);
            if (inUse?.n) {
              settings._zero_alert_date = today;
              await run(env, `UPDATE mailboxes SET settings=?, updated_at=? WHERE id=?`, JSON.stringify(settings), nowISO(), mb.id);
              await notify(env, mb.org_id, "system.alert", { mailbox_id: mb.id, email: mb.email, alert: "zero_campaign_limit" });
            }
          }
        }
      } catch {}
    }
  }

  const ui = `<script>
registerSection("mailbox-fleet", "Mailbox Fleet", function () {
  shell(head("Mailbox Fleet", "Health scores, daily limits and bulk controls for every sending mailbox."));
  api("/api/mailboxes/fleet?window=7").then(function (list) {
    var rows = (list || []).map(function (m) {
      var score = m.health && m.health.score != null ? m.health.score + "%" : "No data yet";
      return "<tr><td>" + esc(m.email) + "</td><td>" + statusBadge(m.status) + "</td><td>" + esc(score) +
        "</td><td>" + esc(m.campaign_limit_today) + "</td><td>" + esc(m.warmup_limit_today) + "</td><td>" +
        esc(m.rest_phase) + '</td><td><button class="btn-ghost" onclick="mfMx(' + q(m.id) + ')">Check MX</button></td></tr>';
    });
    shell(head("Mailbox Fleet", "Health scores, daily limits and bulk controls for every sending mailbox.",
      '<button class="btn" onclick="mfBulkLimits()">Set daily limits</button> ' +
      '<button class="btn-ghost" onclick="mfExport()">Export CSV</button>') +
      table(["Mailbox", "Status", "Inbox score (7 days)", "Campaign limit today", "Warmup limit today", "Phase", ""], rows));
    window._fleet = list || [];
  }).catch(function (e) { failView("Mailbox Fleet", e); });
});
function mfMx(id) {
  api("/api/mailboxes/" + id + "/mx-check", { method: "POST", body: {} }).then(function (r) {
    toast(r.has_mx ? "MX records found for " + r.domain + " (" + r.records.length + ")."
      : "No MX records found for " + r.domain + ".", r.has_mx ? "success" : "error");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function mfBulkLimits() {
  openForm("Set daily limits for all mailboxes", [
    { name: "daily_cap", label: "Campaign emails per day", type: "number", placeholder: "30" },
    { name: "warmup_daily_limit", label: "Warmup emails per day", type: "number", placeholder: "40" }
  ], function (d) {
    var ids = (window._fleet || []).map(function (m) { return m.id; });
    return api("/api/mailboxes/bulk", { method: "POST", body: { action: "limits", ids: ids, patch: d } })
      .then(function (r) { toast("Updated " + r.updated + " mailboxes.", "success"); });
  }, "Apply limits");
}
function mfExport() {
  fetch("/api/mailboxes/export.csv", { headers: { Authorization: "Bearer " + token } })
    .then(function (r) { return r.blob(); })
    .then(function (blob) {
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "mailboxes.csv";
      a.click();
      URL.revokeObjectURL(a.href);
    }).catch(function (e) { toast(e.message || e, "error"); });
}
<\/script>`;

  const openapi = [
    ["GET", "/api/mailboxes/fleet", "Mailbox fleet with limits and health scores", "Mailboxes"],
    ["GET", "/api/mailboxes/{id}/controls", "Mailbox controls and computed limits", "Mailboxes"],
    ["PUT", "/api/mailboxes/{id}/controls", "Update mailbox controls", "Mailboxes"],
    ["GET", "/api/mailboxes/{id}/health", "Warmup health score by window and ESP", "Mailboxes"],
    ["POST", "/api/mailboxes/bulk", "Bulk mailbox operations (up to 1000)", "Mailboxes"],
    ["POST", "/api/mailboxes/import-csv", "Import SMTP/IMAP mailboxes from CSV or XLSX, one at a time with connection tests", "Mailboxes"],
    ["POST", "/api/mailboxes/import-retry", "Retry connection tests for imported mailboxes", "Mailboxes"],
    ["GET", "/api/mailboxes/oauth-queue", "Guided bulk OAuth queue status", "Mailboxes"],
    ["POST", "/api/mailboxes/oauth-queue", "Queue Microsoft or Google mailboxes for guided OAuth sign-in", "Mailboxes"],
    ["POST", "/api/mailboxes/oauth-queue/{id}/start", "Start, skip, retry, or fail a queued OAuth sign-in", "Mailboxes"],
    ["GET", "/api/mailboxes/oauth-admin-consent-url", "Microsoft 365 tenant admin consent link", "Mailboxes"],
    ["GET", "/api/mailboxes/export.csv", "Export mailboxes with health fields", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/move", "Move a mailbox to another workspace", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/mx-check", "Check MX records for a mailbox domain", "Mailboxes"],
    ["POST", "/api/mailboxes/mx-check/bulk", "Bulk MX checks", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/signature/apply-domain", "Apply signature to the whole domain", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/disconnect-detected", "Mark a mailbox disconnected (grace period)", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/reconnect", "Reconnect a mailbox", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/eject-check", "Check warmup ejection thresholds", "Mailboxes"],
    ["GET", "/api/mailboxes?view=accounts", "Enriched Email Accounts payload: counters, 7-day rates, 14-day series, DNS pills, rules", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/dns-check", "Re-check SPF, DKIM, DMARC and MX for a mailbox domain", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/send-test", "Send a test email from a mailbox", "Mailboxes"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  return { tables, columns, routes, cron, ui, openapi,
    _internals: { scoresFor, ejectIfNeeded, mxCheck, mailboxView, enrichedAccounts, dnsCheck } };
}
