// S10 — Mailbox sending controls + fleet ops (PRD P0-6).
// Limit computation is pure and seeded (mailbox id + date) so ramp,
// randomized daily limits, rest cycles and adaptive-ramp variance are
// deterministic and fixture-testable. Health score = inbox/(inbox+spam)
// from warmup task outcomes, overall and per receiving ESP.
import { failCode, requireWrite, requireRole, requireAbility } from "./shared.js";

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

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api" || seg[1] !== "mailboxes" || !auth?.org_id) return null;
    const orgId = auth.org_id;
    const window = SCORE_WINDOWS.includes(parseInt(url.searchParams.get("window"), 10))
      ? parseInt(url.searchParams.get("window"), 10) : 7;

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
    if (seg[2] === "import-csv" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "mailboxes:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const rows = b.rows || parseCsv(b.csv || "");
      if (!rows.length) return failCode("Provide CSV with a header row (email, smtp_host, smtp_port, imap_host, imap_port, username, password).", 400, "missing_csv");
      const results = [];
      for (const row of rows.slice(0, 1000)) {
        const email = String(row.email || "").trim().toLowerCase();
        if (!deps.isEmail || !deps.isEmail(email)) { results.push({ email, ok: false, error: "invalid_email" }); continue; }
        try {
          const existing = await one(env, `SELECT id FROM mailboxes WHERE org_id=? AND email=?`, orgId, email);
          if (existing) { results.push({ email, ok: false, error: "already_exists", id: existing.id }); continue; }
          const id = uid(), t = nowISO();
          let credential = null;
          if (row.password && deps.encryptCredential) {
            credential = await deps.encryptCredential(JSON.stringify({
              username: row.username || email, password: row.password,
              smtp_host: row.smtp_host, smtp_port: Number(row.smtp_port) || 587,
              imap_host: row.imap_host, imap_port: Number(row.imap_port) || 993 }), env);
          }
          await run(env, `INSERT INTO mailboxes (id, org_id, email, display_name, provider, status, daily_cap, spacing_minutes, warmup_enabled, transport, smtp_host, smtp_port, imap_host, imap_port, username, credential_encrypted, created_at, updated_at)
            VALUES (?,?,?,?, 'smtp','connected',?,?,?,?,?,?,?,?,?,?,?,?)`,
            id, orgId, email, row.display_name || row.name || null,
            Math.max(0, parseInt(row.daily_cap, 10) || 50), Math.max(2, parseInt(row.spacing_minutes, 10) || 10),
            row.warmup_enabled === "0" || row.warmup_enabled === false ? 0 : 1,
            row.smtp_host ? "smtp_imap" : "simulated", row.smtp_host || null,
            Number(row.smtp_port) || null, row.imap_host || null, Number(row.imap_port) || null,
            row.username || email, credential, t, t);
          results.push({ email, ok: true, id });
        } catch (e) {
          results.push({ email, ok: false, error: String(e.message || e).slice(0, 200) });
        }
      }
      return json({ results, created: results.filter((r) => r.ok).length }, 201);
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
            settings.tags = [...new Set([...(settings.tags || []), tag])];
            await run(env, `UPDATE mailboxes SET tags=?, settings=?, updated_at=? WHERE id=? AND org_id=?`,
              JSON.stringify(settings.tags), JSON.stringify(settings), nowISO(), id, orgId);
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
    ["POST", "/api/mailboxes/import-csv", "Import SMTP/IMAP mailboxes from CSV", "Mailboxes"],
    ["GET", "/api/mailboxes/export.csv", "Export mailboxes with health fields", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/move", "Move a mailbox to another workspace", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/mx-check", "Check MX records for a mailbox domain", "Mailboxes"],
    ["POST", "/api/mailboxes/mx-check/bulk", "Bulk MX checks", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/signature/apply-domain", "Apply signature to the whole domain", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/disconnect-detected", "Mark a mailbox disconnected (grace period)", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/reconnect", "Reconnect a mailbox", "Mailboxes"],
    ["POST", "/api/mailboxes/{id}/eject-check", "Check warmup ejection thresholds", "Mailboxes"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  return { tables, columns, routes, cron, ui, openapi,
    _internals: { scoresFor, ejectIfNeeded, mxCheck, mailboxView } };
}
