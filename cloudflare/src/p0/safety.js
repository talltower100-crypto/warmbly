// S9 — Campaign safety + schedule depth (PRD P0-5).
//
// Guard precedence (highest first; a higher guard's decision is final and
// lower guards never resurrect a stopped lead/campaign):
//   1. Suppression / unsubscribe / bounce of the lead itself (engine-level)
//   2. Bounce auto-pause (whole campaign)          — protects sender health
//   3. Empty-variable pause (lead, then campaign)  — protects copy quality
//   4. Stop-on-domain-reply (sibling leads)        — protects relationships
//   5. SEG skip / send-to-risky gate (per lead)    — deliverability policy
//   6. Continue-on-OOO (delays, never stops)       — timing only
//   7. Caps: mailbox limit > campaign daily cap > max-new-leads/day >
//      new-vs-followup split > prioritization order (ordering only)
//   8. Fallback sender reassignment (only moves queued sends between
//      healthy mailboxes; never overrides a pause above)
import { failCode, requireWrite, requireAbility, pageLimit } from "./shared.js";

export const FREE_DOMAINS = new Set(["gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com",
  "icloud.com", "proton.me", "protonmail.com", "gmx.com", "mail.com", "yandex.com", "live.com",
  "msn.com", "googlemail.com", "ymail.com", "me.com", "mac.com"]);
export const isFreeDomain = (domain) => FREE_DOMAINS.has(String(domain || "").toLowerCase());
export const domainOfEmail = (email) => String(email || "").split("@")[1]?.toLowerCase() || "";

export const DEFAULT_SETTINGS = {
  version: 2,
  bounce_auto_pause: { enabled: true, threshold_pct: 5, min_sent: 100, grace_days: 7 },
  empty_variable: { enabled: true, pause_campaign_at: 5 },
  stop_on_domain_reply: { enabled: false, exceptions: [] },
  continue_on_ooo: { enabled: true, wait_days: 7 },
  send_to_risky: false,
  seg_skip: true,
  unsubscribe: { link: true, header: true, auto_blocklist: false },
  open_tracking: false, // off by default (PRD P0-5)
  plain_text: false,
  sending_split: { new_pct: 70 },
  prioritization: "followups_first",
  max_new_leads_per_day: null,
  opportunity_value_cents: 0,
  fallback_sender: { enabled: true },
  schedule_profile_id: null,
  calendar_id: null,
  ramp: { enabled: false, start_per_day: 20, increment_per_day: 10, ceiling: null },
  tags: [],
  notes: "",
};

export function normalizeSettings(raw) {
  let parsed = raw;
  if (typeof raw === "string") { try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; } }
  const s = { ...structuredCloneSafe(DEFAULT_SETTINGS), ...(parsed || {}) };
  for (const key of ["bounce_auto_pause", "empty_variable", "stop_on_domain_reply",
    "continue_on_ooo", "unsubscribe", "sending_split", "fallback_sender", "ramp"]) {
    s[key] = { ...DEFAULT_SETTINGS[key], ...((parsed || {})[key] || {}) };
  }
  s.version = 2;
  s.prioritization = s.prioritization === "new_first" ? "new_first" : "followups_first";
  s.sending_split.new_pct = Math.min(100, Math.max(0, Number(s.sending_split.new_pct ?? 70)));
  return s;
}
function structuredCloneSafe(v) { return JSON.parse(JSON.stringify(v)); }

// ---- pure guard decisions (fixture-tested) ----
export function bounceGuard({ sent = 0, bounced = 0, settings, lastPausedAt = null, now = new Date() } = {}) {
  const cfg = normalizeSettings(settings).bounce_auto_pause;
  if (!cfg.enabled) return { pause: false, reason: "disabled" };
  if (sent < (cfg.min_sent ?? 100)) return { pause: false, reason: "below_min_sent", sent };
  const rate = sent ? (bounced / sent) * 100 : 0;
  if (rate <= (cfg.threshold_pct ?? 5)) return { pause: false, reason: "within_threshold", rate_pct: rate };
  if (lastPausedAt) {
    const graceMs = (cfg.grace_days ?? 7) * 86400000;
    if (new Date(now).getTime() - new Date(lastPausedAt).getTime() < graceMs) {
      return { pause: false, reason: "grace_period", rate_pct: rate };
    }
  }
  return { pause: true, reason: "bounce_rate", rate_pct: rate, sent, bounced };
}

// Variables with no value and no fallback ({{var|fallback}} and
// {{var | default: "x"}} are exempt). Mirrors the copy renderer rules.
export function emptyVariables(template, variables = {}) {
  const missing = [];
  for (const m of String(template ?? "").matchAll(/\{\{\s*([\w.]+)((?:\s*\|[^}]*?)?)\}\}/g)) {
    const [, name, rest] = m;
    if (/^random$/i.test(name)) continue;
    if (["signature", "sender_signature", "today", "date", "day", "day_name", "current_day",
      "day_of_week", "tomorrow", "yesterday", "month", "year", "time", "current_date"].includes(name)) continue;
    const value = variables[name];
    if (value != null && value !== "") continue;
    if (rest && /\|\s*default\s*:/.test(rest)) continue;
    if (rest && /\|(?!\s*(upcase|downcase|capitalize|titleize|strip|size|raw)\b)[^|]+/.test(rest)) continue;
    missing.push(name);
  }
  return [...new Set(missing)];
}
export function emptyVariableGuard({ template, variables, pausedLeadCount = 0, settings } = {}) {
  const cfg = normalizeSettings(settings).empty_variable;
  if (!cfg.enabled) return { pause_lead: false, pause_campaign: false, reason: "disabled" };
  const missing = emptyVariables(template, variables);
  if (!missing.length) return { pause_lead: false, pause_campaign: false, missing: [] };
  const total = pausedLeadCount + 1;
  return { pause_lead: true, missing,
    pause_campaign: total >= (cfg.pause_campaign_at ?? 5),
    paused_lead_count: total, reason: "empty_variable" };
}

export function domainReplyGuard({ replyEmail, leadEmail, settings } = {}) {
  const cfg = normalizeSettings(settings).stop_on_domain_reply;
  if (!cfg.enabled) return { stop: false, reason: "disabled" };
  const replyDomain = domainOfEmail(replyEmail);
  const leadDomain = domainOfEmail(leadEmail);
  if (!replyDomain || replyDomain !== leadDomain) return { stop: false, reason: "different_domain" };
  if (isFreeDomain(replyDomain)) return { stop: false, reason: "free_domain_exempt" };
  if ((cfg.exceptions || []).map((d) => String(d).toLowerCase()).includes(replyDomain)) {
    return { stop: false, reason: "exception_domain" };
  }
  if (String(replyEmail).toLowerCase() === String(leadEmail).toLowerCase()) {
    return { stop: false, reason: "same_lead" };
  }
  return { stop: true, reason: "domain_reply", domain: replyDomain };
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
export function parseReturnDate(body, now = new Date()) {
  const text = String(body || "");
  const iso = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3]));
  const named = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d{2}))?/i);
  if (named) {
    const year = named[3] ? +named[3] : now.getUTCFullYear();
    let d = new Date(Date.UTC(year, MONTHS[named[1].toLowerCase()], +named[2]));
    if (!named[3] && d.getTime() < now.getTime() - 86400000) d = new Date(Date.UTC(year + 1, MONTHS[named[1].toLowerCase()], +named[2]));
    return d;
  }
  const slash = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}|\d{2}))?\b/);
  if (slash) {
    const year = slash[3] ? (slash[3].length === 2 ? 2000 + +slash[3] : +slash[3]) : now.getUTCFullYear();
    return new Date(Date.UTC(year, +slash[1] - 1, +slash[2]));
  }
  return null;
}
export function oooDecision({ classification, body, settings, now = new Date() } = {}) {
  const cfg = normalizeSettings(settings).continue_on_ooo;
  const isOoo = ["out_of_office", "ooo", "auto_reply", "automatic_reply"].includes(String(classification || "").toLowerCase())
    || /out of (the )?office|on leave|automatic reply/i.test(String(body || ""));
  if (!isOoo) return { is_ooo: false, continue_sequence: false, stop: true };
  if (!cfg.enabled) return { is_ooo: true, continue_sequence: false, stop: true, reason: "continue_on_ooo_disabled" };
  const parsed = parseReturnDate(body, now);
  const resumeAt = parsed && parsed.getTime() > new Date(now).getTime()
    ? new Date(parsed.getTime() + 86400000)
    : new Date(new Date(now).getTime() + (cfg.wait_days ?? 7) * 86400000);
  return { is_ooo: true, continue_sequence: true, stop: false,
    resume_at: resumeAt.toISOString(), return_date: parsed ? parsed.toISOString() : null,
    source: parsed ? "parsed_return_date" : "fixed_wait" };
}

export function riskyDecision({ lead, settings } = {}) {
  const risky = lead?.risky === true || lead?.verification_status === "risky"
    || lead?.email_status === "risky" || lead?.status === "risky";
  if (!risky) return { send: true };
  return normalizeSettings(settings).send_to_risky
    ? { send: true, reason: "send_to_risky_enabled" }
    : { send: false, reason: "risky_lead" };
}
export function segDecision({ lead, settings } = {}) {
  const seg = lead?.seg || lead?.gateway || null;
  if (!seg) return { send: true };
  return normalizeSettings(settings).seg_skip
    ? { send: false, reason: "seg_skip", seg }
    : { send: true, seg };
}
export function unsubscribeDecision(settings) {
  const cfg = normalizeSettings(settings).unsubscribe;
  return { link: cfg.link !== false, header: cfg.header !== false,
    auto_blocklist: !!cfg.auto_blocklist };
}
// New-vs-followup split: how many of today's remaining slots go to new leads.
export function sendingSplitQuota({ dailyCap, sentNewToday = 0, sentFollowupToday = 0, settings } = {}) {
  const pct = normalizeSettings(settings).sending_split.new_pct;
  const cap = Math.max(0, Number(dailyCap) || 0);
  const newQuota = Math.round((cap * pct) / 100);
  return { daily_cap: cap, new_quota: newQuota, followup_quota: cap - newQuota,
    new_remaining: Math.max(0, newQuota - sentNewToday),
    followup_remaining: Math.max(0, cap - newQuota - sentFollowupToday) };
}
export function prioritizeSends(sends, settings) {
  const mode = normalizeSettings(settings).prioritization;
  const isNew = (s) => (s.step_order ?? 1) <= 1;
  return [...(sends || [])].sort((a, b) => {
    const rank = (s) => (mode === "new_first" ? (isNew(s) ? 0 : 1) : (isNew(s) ? 1 : 0));
    return rank(a) - rank(b) || String(a.scheduled_at || "").localeCompare(String(b.scheduled_at || ""));
  });
}
export function maxNewLeadsDecision({ newLeadsToday = 0, settings } = {}) {
  const max = normalizeSettings(settings).max_new_leads_per_day;
  if (max == null) return { allow: true };
  return newLeadsToday < max ? { allow: true, remaining: max - newLeadsToday }
    : { allow: false, reason: "max_new_leads_per_day", remaining: 0 };
}
export function opportunityValue(positiveReplies, settings) {
  const cents = normalizeSettings(settings).opportunity_value_cents || 0;
  return { positive_replies: positiveReplies, value_cents: positiveReplies * cents };
}
export function fallbackSender(mailboxes, failedMailboxId) {
  const healthy = (mailboxes || []).filter((m) => m.id !== failedMailboxId
    && !["quarantined", "disconnected", "error", "disabled"].includes(String(m.status || "").toLowerCase()));
  return healthy[0] || null;
}
export function campaignRampLimit({ launchedAt, dailyCap, settings, now = new Date() } = {}) {
  const ramp = normalizeSettings(settings).ramp;
  const cap = Math.max(0, Number(dailyCap) || 0);
  if (!ramp.enabled || !launchedAt) return cap;
  const days = Math.max(0, Math.floor((new Date(now).getTime() - new Date(launchedAt).getTime()) / 86400000));
  const limit = (ramp.start_per_day ?? 20) + days * (ramp.increment_per_day ?? 10);
  return Math.min(cap || Infinity, ramp.ceiling ?? Infinity, limit);
}

export function createSafety(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });

  const tables = [
    `CREATE TABLE IF NOT EXISTS campaign_folders (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS schedule_profiles (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'UTC', windows TEXT, days TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS schedule_calendars (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, holidays TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS campaign_guard_events (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, contact_id TEXT, guard TEXT NOT NULL, action TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_guard_events_campaign ON campaign_guard_events(org_id, campaign_id, created_at)`,
  ];
  const columns = {
    campaigns: [["settings", "TEXT"], ["folder_id", "TEXT"], ["notes", "TEXT"],
      ["paused_reason", "TEXT"], ["last_bounce_pause_at", "TEXT"]],
    scheduled_sends: [["pause_reason", "TEXT"]],
    contacts: [["paused_reason", "TEXT"]],
  };

  async function logGuard(env, orgId, campaignId, contactId, guard, action, detail) {
    await run(env, `INSERT INTO campaign_guard_events (id, org_id, campaign_id, contact_id, guard, action, detail, created_at) VALUES (?,?,?,?,?,?,?,?)`,
      uid(), orgId, campaignId, contactId || null, guard, action, detail ? String(detail).slice(0, 400) : null, nowISO()).catch(() => {});
    if (deps.logActivity) await deps.logActivity(env, orgId, "campaign_guard_" + guard, "campaign", campaignId, action + (detail ? ": " + detail : ""));
  }
  async function notify(env, orgId, event, payload) {
    try { if (deps.v2?.notifyIntegrations) await deps.v2.notifyIntegrations(env, orgId, event, payload); } catch {}
    try { if (deps.fireWebhooks) await deps.fireWebhooks(env, orgId, event, payload); } catch {}
  }
  async function getCampaign(env, orgId, id) {
    return one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, id, orgId);
  }

  async function duplicateCampaign(env, orgId, source, name) {
    const id = uid(), t = nowISO();
    await run(env, `INSERT INTO campaigns (id, org_id, name, status, list_id, daily_cap, spacing_minutes, track_opens, track_clicks, settings, folder_id, notes, created_at, updated_at)
      VALUES (?,?,?,'draft',?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, name || source.name + " copy", source.list_id, source.daily_cap, source.spacing_minutes,
      source.track_opens, source.track_clicks, source.settings || null, source.folder_id || null, source.notes || null, t, t);
    const steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC`, orgId, source.id);
    for (const s of steps) {
      await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        uid(), orgId, id, s.step_order, s.subject, s.body || "", s.delay_days, t, t);
    }
    const mailboxes = await all(env, `SELECT mailbox_id FROM campaign_mailboxes WHERE org_id=? AND campaign_id=?`, orgId, source.id);
    for (const m of mailboxes) {
      await run(env, `INSERT OR IGNORE INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at) VALUES (?,?,?,?,?)`,
        uid(), orgId, id, m.mailbox_id, t);
    }
    return getCampaign(env, orgId, id);
  }

  // Evaluate every guard for one campaign; applies pauses/reassignments.
  async function evaluateCampaignGuards(env, campaign, { apply = true } = {}) {
    const orgId = campaign.org_id;
    const settings = normalizeSettings(campaign.settings);
    const decisions = {};
    const counts = await one(env, `SELECT
        SUM(CASE WHEN status IN ('sent','simulated_sent','bounced') THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN status='bounced' THEN 1 ELSE 0 END) AS bounced
      FROM scheduled_sends WHERE org_id=? AND campaign_id=?`, orgId, campaign.id);
    decisions.bounce = bounceGuard({ sent: counts?.sent || 0, bounced: counts?.bounced || 0,
      settings, lastPausedAt: campaign.last_bounce_pause_at });
    if (apply && decisions.bounce.pause && campaign.status === "active") {
      await run(env, `UPDATE campaigns SET status='paused', paused_reason='bounce_auto_pause', last_bounce_pause_at=?, updated_at=? WHERE id=? AND org_id=?`,
        nowISO(), nowISO(), campaign.id, orgId);
      await run(env, `UPDATE scheduled_sends SET status='paused', pause_reason='bounce_auto_pause' WHERE org_id=? AND campaign_id=? AND status='queued'`, orgId, campaign.id);
      await logGuard(env, orgId, campaign.id, null, "bounce_auto_pause", "campaign_paused",
        decisions.bounce.rate_pct.toFixed(1) + "% bounces over " + decisions.bounce.sent + " sent");
      await notify(env, orgId, "campaign.status_changed", { campaign_id: campaign.id, status: "paused", reason: "bounce_auto_pause" });
      return { campaign_id: campaign.id, decisions, applied: ["bounce_auto_pause"] };
    }

    const applied = [];
    // Empty-variable: pause queued leads whose step copy cannot render.
    if (settings.empty_variable.enabled) {
      const queued = await all(env, `SELECT s.id AS send_id, s.contact_id, st.subject, st.body,
          c.email, c.first_name, c.last_name, c.company, c.title, c.custom
        FROM scheduled_sends s JOIN campaign_steps st ON st.id=s.step_id
        LEFT JOIN contacts c ON c.id=s.contact_id
        WHERE s.org_id=? AND s.campaign_id=? AND s.status='queued' LIMIT 500`, orgId, campaign.id);
      let pausedLeads = (await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE org_id=? AND campaign_id=? AND status='paused' AND pause_reason='empty_variable'`, orgId, campaign.id))?.n || 0;
      for (const q of queued) {
        let custom = {};
        try { custom = JSON.parse(q.custom || "{}"); } catch {}
        const variables = { email: q.email, first_name: q.first_name, last_name: q.last_name,
          company: q.company, title: q.title, ...custom };
        const decision = emptyVariableGuard({ template: (q.subject || "") + "\n" + (q.body || ""),
          variables, pausedLeadCount: pausedLeads, settings });
        if (!decision.pause_lead) continue;
        pausedLeads = decision.paused_lead_count;
        if (apply) {
          await run(env, `UPDATE scheduled_sends SET status='paused', pause_reason='empty_variable' WHERE id=?`, q.send_id);
          await logGuard(env, orgId, campaign.id, q.contact_id, "empty_variable", "lead_paused",
            "Missing " + decision.missing.join(", "));
        }
        if (decision.pause_campaign) {
          decisions.empty_variable = decision;
          if (apply && campaign.status === "active") {
            await run(env, `UPDATE campaigns SET status='paused', paused_reason='empty_variable', updated_at=? WHERE id=? AND org_id=?`, nowISO(), campaign.id, orgId);
            await logGuard(env, orgId, campaign.id, null, "empty_variable", "campaign_paused",
              pausedLeads + " leads paused for missing variables");
            await notify(env, orgId, "campaign.status_changed", { campaign_id: campaign.id, status: "paused", reason: "empty_variable" });
            applied.push("empty_variable_campaign_pause");
          }
          break;
        }
      }
      decisions.empty_variable = decisions.empty_variable || { paused_lead_count: pausedLeads };
      if (pausedLeads) applied.push("empty_variable_lead_pause");
    }

    // Stop-on-domain-reply: recent inbound replies stop sibling leads.
    if (settings.stop_on_domain_reply.enabled) {
      const since = new Date(Date.now() - 7 * 86400000).toISOString();
      const replies = await all(env, `SELECT from_email, contact_id FROM inbox_messages
        WHERE org_id=? AND campaign_id=? AND direction='inbound' AND received_at>=? LIMIT 200`, orgId, campaign.id, since);
      let stopped = 0;
      for (const reply of replies) {
        const domain = domainOfEmail(reply.from_email);
        if (!domain || isFreeDomain(domain)) continue;
        const siblings = await all(env, `SELECT id, to_email, contact_id FROM scheduled_sends
          WHERE org_id=? AND campaign_id=? AND status IN ('queued','paused') AND lower(to_email) LIKE ? LIMIT 500`,
          orgId, campaign.id, "%@" + domain);
        for (const s of siblings) {
          if (!domainReplyGuard({ replyEmail: reply.from_email, leadEmail: s.to_email, settings }).stop) continue;
          if (apply) {
            await run(env, `UPDATE scheduled_sends SET status='cancelled', pause_reason='domain_reply' WHERE id=?`, s.id);
            await logGuard(env, orgId, campaign.id, s.contact_id, "stop_on_domain_reply", "lead_stopped",
              "Reply from " + domain);
          }
          stopped++;
        }
      }
      decisions.domain_reply = { stopped };
      if (stopped) applied.push("stop_on_domain_reply");
    }

    // Fallback sender: move queued sends off unhealthy mailboxes.
    if (settings.fallback_sender.enabled) {
      const mailboxes = await all(env, `SELECT m.* FROM campaign_mailboxes cm JOIN mailboxes m ON m.id=cm.mailbox_id
        WHERE cm.org_id=? AND cm.campaign_id=?`, orgId, campaign.id);
      let reassigned = 0;
      for (const mb of mailboxes) {
        if (!["quarantined", "disconnected", "error", "disabled"].includes(String(mb.status || "").toLowerCase())) continue;
        const fallback = fallbackSender(mailboxes, mb.id);
        if (!fallback) continue;
        if (apply) {
          const res = await run(env, `UPDATE scheduled_sends SET mailbox_id=? WHERE org_id=? AND campaign_id=? AND mailbox_id=? AND status='queued'`,
            fallback.id, orgId, campaign.id, mb.id);
          reassigned += res?.meta?.changes ?? res?.changes ?? 0;
          if (reassigned) await logGuard(env, orgId, campaign.id, null, "fallback_sender", "sends_reassigned",
            mb.email + " -> " + fallback.email);
        }
      }
      decisions.fallback_sender = { reassigned };
      if (reassigned) applied.push("fallback_sender");
    }

    decisions.sending_split = sendingSplitQuota({ dailyCap: campaign.daily_cap, settings });
    decisions.ramp_limit_today = campaignRampLimit({ launchedAt: campaign.launched_at, dailyCap: campaign.daily_cap, settings });
    decisions.unsubscribe = unsubscribeDecision(settings);
    decisions.open_tracking = !!settings.open_tracking;
    decisions.plain_text = !!settings.plain_text;
    return { campaign_id: campaign.id, decisions, applied };
  }

  function crudRoutes(table, fields) {
    return async (req, env, url, seg, auth, baseSeg) => {
      const method = req.method, orgId = auth.org_id;
      if (!seg[baseSeg] && method === "GET") {
        return json(await all(env, `SELECT * FROM ${table} WHERE org_id=? ORDER BY created_at DESC LIMIT ?`, orgId, pageLimit(url, 100, 500)));
      }
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      if (!seg[baseSeg] && method === "POST") {
        const b = await bodyJSON(req);
        if (!b.name) return failCode("A name is required.", 400, "missing_name");
        const id = uid(), t = nowISO();
        const cols = ["id", "org_id", ...fields, "created_at", "updated_at"];
        const vals = [id, orgId, ...fields.map((f) => {
          const v = b[f];
          return v != null && typeof v === "object" ? JSON.stringify(v) : (v ?? null);
        }), t, t];
        await run(env, `INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...vals);
        return json(await one(env, `SELECT * FROM ${table} WHERE id=? AND org_id=?`, id, orgId), 201);
      }
      if (seg[baseSeg]) {
        const row = await one(env, `SELECT * FROM ${table} WHERE id=? AND org_id=?`, seg[baseSeg], orgId);
        if (!row) return failCode("Not found.", 404, "not_found");
        if (method === "GET") return json(row);
        if (method === "DELETE") {
          await run(env, `DELETE FROM ${table} WHERE id=? AND org_id=?`, row.id, orgId);
          return json({ deleted: true });
        }
        if (method === "PATCH" || method === "PUT") {
          const b = await bodyJSON(req);
          const sets = [], vals = [];
          for (const f of fields) {
            if (b[f] === undefined) continue;
            sets.push(f + "=?");
            vals.push(b[f] != null && typeof b[f] === "object" ? JSON.stringify(b[f]) : b[f]);
          }
          if (!sets.length) return failCode("Nothing to update.", 400, "empty_update");
          sets.push("updated_at=?"); vals.push(nowISO(), row.id, orgId);
          await run(env, `UPDATE ${table} SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
          return json(await one(env, `SELECT * FROM ${table} WHERE id=? AND org_id=?`, row.id, orgId));
        }
      }
      return null;
    };
  }
  const folderRoutes = crudRoutes("campaign_folders", ["name", "color"]);
  const profileRoutes = crudRoutes("schedule_profiles", ["name", "timezone", "windows", "days"]);
  const calendarRoutes = crudRoutes("schedule_calendars", ["name", "holidays"]);

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api" || !auth?.org_id) return null;
    const orgId = auth.org_id;
    if (seg[1] === "campaign-folders") return folderRoutes(req, env, url, seg, auth, 2);
    if (seg[1] === "schedule-profiles") return profileRoutes(req, env, url, seg, auth, 2);
    if (seg[1] === "schedule-calendars") return calendarRoutes(req, env, url, seg, auth, 2);
    if (seg[1] !== "campaigns") return null;

    // Bulk actions (before generic campaign routes).
    if (seg[2] === "bulk" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const ids = (b.ids || b.campaign_ids || []).slice(0, 1000);
      if (!ids.length) return failCode("Provide campaign ids.", 400, "missing_ids");
      const results = [];
      for (const id of ids) {
        const campaign = await getCampaign(env, orgId, id);
        if (!campaign) { results.push({ id, ok: false, error: "not_found" }); continue; }
        try {
          if (b.action === "activate" || b.action === "pause") {
            const status = b.action === "activate" ? "active" : "paused";
            await run(env, `UPDATE campaigns SET status=?, paused_reason=?, updated_at=? WHERE id=? AND org_id=?`,
              status, status === "paused" ? "manual" : null, nowISO(), id, orgId);
            if (status === "paused") {
              await run(env, `UPDATE scheduled_sends SET status='paused' WHERE org_id=? AND campaign_id=? AND status='queued'`, orgId, id);
              // Pause cascades to subsequences.
              await run(env, `UPDATE campaigns SET status='paused', updated_at=? WHERE org_id=? AND parent_id=? AND kind='subsequence'`, nowISO(), orgId, id).catch(() => {});
            } else {
              await run(env, `UPDATE scheduled_sends SET status='queued' WHERE org_id=? AND campaign_id=? AND status='paused' AND (pause_reason IS NULL OR pause_reason='manual')`, orgId, id).catch(() => {});
            }
            results.push({ id, ok: true, status });
          } else if (b.action === "edit") {
            const patch = b.patch || {};
            const sets = [], vals = [];
            for (const f of ["name", "daily_cap", "spacing_minutes", "folder_id", "notes", "list_id"]) {
              if (patch[f] === undefined) continue;
              sets.push(f + "=?"); vals.push(patch[f]);
            }
            if (patch.settings) {
              sets.push("settings=?");
              vals.push(JSON.stringify(normalizeSettings({ ...normalizeSettings(campaign.settings), ...patch.settings })));
            }
            if (!sets.length) { results.push({ id, ok: false, error: "empty_patch" }); continue; }
            sets.push("updated_at=?"); vals.push(nowISO(), id, orgId);
            await run(env, `UPDATE campaigns SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
            results.push({ id, ok: true });
          } else if (b.action === "tag") {
            const tag = String(b.tag || "").trim();
            if (!tag) { results.push({ id, ok: false, error: "missing_tag" }); continue; }
            const settings = normalizeSettings(campaign.settings);
            settings.tags = [...new Set([...(settings.tags || []), tag])];
            await run(env, `UPDATE campaigns SET settings=?, updated_at=? WHERE id=? AND org_id=?`,
              JSON.stringify(settings), nowISO(), id, orgId);
            // Mirror into the tags tables when that slice is installed.
            try {
              let tagRow = await one(env, `SELECT id FROM tags WHERE org_id=? AND name=?`, orgId, tag);
              if (!tagRow) {
                const tagId = uid();
                await run(env, `INSERT INTO tags (id, org_id, name, created_at, updated_at) VALUES (?,?,?,?,?)`, tagId, orgId, tag, nowISO(), nowISO());
                tagRow = { id: tagId };
              }
              await run(env, `INSERT OR IGNORE INTO taggables (id, org_id, tag_id, taggable_type, taggable_id, created_at) VALUES (?,?,?,'campaign',?,?)`,
                uid(), orgId, tagRow.id, id, nowISO());
            } catch {}
            results.push({ id, ok: true, tag });
          } else {
            results.push({ id, ok: false, error: "unknown_action" });
          }
        } catch (e) {
          results.push({ id, ok: false, error: String(e.message || e).slice(0, 200) });
        }
      }
      return json({ results, updated: results.filter((r) => r.ok).length });
    }

    if (!seg[2]) return null;
    const campaign = await getCampaign(env, orgId, seg[2]);
    if (!campaign) return null; // let other modules / generic routes answer

    if (seg[3] === "settings" && method === "GET") {
      return json({ campaign_id: campaign.id, settings: normalizeSettings(campaign.settings),
        folder_id: campaign.folder_id || null, notes: campaign.notes || "" });
    }
    if (seg[3] === "settings" && (method === "PUT" || method === "PATCH" || method === "POST")) {
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const merged = normalizeSettings({ ...normalizeSettings(campaign.settings), ...(b.settings || b) });
      await run(env, `UPDATE campaigns SET settings=?, track_opens=?, updated_at=? WHERE id=? AND org_id=?`,
        JSON.stringify(merged), merged.open_tracking ? 1 : 0, nowISO(), campaign.id, orgId);
      if (b.folder_id !== undefined) {
        await run(env, `UPDATE campaigns SET folder_id=?, updated_at=? WHERE id=? AND org_id=?`, b.folder_id, nowISO(), campaign.id, orgId);
      }
      if (b.notes !== undefined) {
        await run(env, `UPDATE campaigns SET notes=?, updated_at=? WHERE id=? AND org_id=?`, String(b.notes).slice(0, 2000), nowISO(), campaign.id, orgId);
      }
      return json({ campaign_id: campaign.id, settings: merged });
    }
    if (seg[3] === "duplicate" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      return json(await duplicateCampaign(env, orgId, campaign, b.name), 201);
    }
    if (seg[3] === "guards" && seg[4] === "evaluate" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const settings = normalizeSettings(campaign.settings);
      const context = {};
      if (b.lead || b.lead_email) {
        context.risky = riskyDecision({ lead: b.lead || {}, settings });
        context.seg = segDecision({ lead: b.lead || {}, settings });
        if (b.reply_email) context.domain_reply = domainReplyGuard({ replyEmail: b.reply_email, leadEmail: b.lead_email || b.lead?.email, settings });
      }
      if (b.classification || b.body) context.ooo = oooDecision({ classification: b.classification, body: b.body, settings });
      if (b.template) context.empty_variable = emptyVariableGuard({ template: b.template, variables: b.variables || {}, settings });
      const result = await evaluateCampaignGuards(env, campaign, { apply: b.apply !== false });
      return json({ ...result, context });
    }
    if (seg[3] === "guards" && method === "GET") {
      const events = await all(env, `SELECT * FROM campaign_guard_events WHERE org_id=? AND campaign_id=? ORDER BY created_at DESC LIMIT 100`, orgId, campaign.id);
      const result = await evaluateCampaignGuards(env, campaign, { apply: false });
      return json({ ...result, events });
    }
    return null;
  }

  async function cron(env) {
    const campaigns = await all(env, `SELECT * FROM campaigns WHERE status='active' LIMIT 200`);
    for (const campaign of campaigns) {
      try { await evaluateCampaignGuards(env, campaign, { apply: true }); } catch {}
    }
  }

  const openapi = [
    ["GET", "/api/campaigns/{id}/settings", "Get campaign safety settings", "Campaign safety"],
    ["PUT", "/api/campaigns/{id}/settings", "Update campaign safety settings", "Campaign safety"],
    ["POST", "/api/campaigns/{id}/duplicate", "Duplicate a campaign", "Campaign safety"],
    ["POST", "/api/campaigns/bulk", "Bulk activate, pause, edit or tag campaigns", "Campaign safety"],
    ["GET", "/api/campaigns/{id}/guards", "Guard status and recent guard events", "Campaign safety"],
    ["POST", "/api/campaigns/{id}/guards/evaluate", "Evaluate safety guards now", "Campaign safety"],
    ["GET", "/api/campaign-folders", "List campaign folders", "Campaign safety"],
    ["POST", "/api/campaign-folders", "Create a campaign folder", "Campaign safety"],
    ["PATCH", "/api/campaign-folders/{id}", "Update a campaign folder", "Campaign safety"],
    ["DELETE", "/api/campaign-folders/{id}", "Delete a campaign folder", "Campaign safety"],
    ["GET", "/api/schedule-profiles", "List schedule profiles", "Campaign safety"],
    ["POST", "/api/schedule-profiles", "Create a schedule profile", "Campaign safety"],
    ["PATCH", "/api/schedule-profiles/{id}", "Update a schedule profile", "Campaign safety"],
    ["DELETE", "/api/schedule-profiles/{id}", "Delete a schedule profile", "Campaign safety"],
    ["GET", "/api/schedule-calendars", "List holiday calendars", "Campaign safety"],
    ["POST", "/api/schedule-calendars", "Create a holiday calendar", "Campaign safety"],
    ["PATCH", "/api/schedule-calendars/{id}", "Update a holiday calendar", "Campaign safety"],
    ["DELETE", "/api/schedule-calendars/{id}", "Delete a holiday calendar", "Campaign safety"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  return { tables, columns, routes, cron, openapi,
    _internals: { evaluateCampaignGuards, duplicateCampaign } };
}
