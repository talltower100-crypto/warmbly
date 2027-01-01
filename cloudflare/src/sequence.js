// Warmbly v2 — follow-up sequence scheduling engine.
//
// v1 scheduled only step 1 at campaign launch; follow-ups never fired.
// This module adds: per-step delays (delay_days, plus delay_minutes for
// accelerated QA), campaign sending windows in an IANA timezone, stop
// conditions (reply / bounce / unsubscribe / suppression / inactive contact /
// paused-or-completed campaign), mailbox cap+spacing slots, and the D1
// helpers to enqueue the next step or cancel pending sends for a contact.
//
// D1 helpers take `deps = { all, one, run, uid, nowISO }` with v1 signatures:
//   all(env, sql, ...binds) -> rows[]   one(env, sql, ...binds) -> row|null
//   run(env, sql, ...binds) -> D1 result ({ meta: { changes } })

import { findBlock } from "./blocklist.js";

const DAY_MS = 86400000;

// Step 1's delay is ignored by the caller (it sends at launch); this just
// converts whichever delay field the step carries. delay_minutes (> 0) wins
// over delay_days so QA can accelerate a sequence without rewriting days.
export function stepDelayMs(step) {
  const minutes = Number(step?.delay_minutes);
  if (Number.isFinite(minutes) && minutes > 0) return minutes * 60000;
  const days = Number(step?.delay_days);
  return (Number.isFinite(days) && days > 0 ? days : 0) * DAY_MS;
}

// ---- Sending window (timezone-correct via Intl, no libraries) ----

function parseHHMM(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

const dtfCache = new Map();
function formatter(timezone) {
  let dtf = dtfCache.get(timezone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hourCycle: "h23",
    });
    dtfCache.set(timezone, dtf);
  }
  return dtf;
}

// Wall-clock parts of `date` in `timezone`.
function zonedParts(date, timezone) {
  const parts = {};
  for (const p of formatter(timezone).formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return parts; // { year, month, day, hour, minute, second }
}

// Offset (zoned wall clock minus UTC) in ms at an instant.
function tzOffsetMs(date, timezone) {
  const p = zonedParts(date, timezone);
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUTC - Math.floor(date.getTime() / 1000) * 1000;
}

// UTC instant for a wall-clock time in `timezone`. Iterates the offset guess
// so DST transitions (where the offset at the guess differs from the offset
// at the answer) converge instead of landing an hour off.
function zonedToUtc(year, month, day, hour, minute, timezone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utc = guess - tzOffsetMs(new Date(guess), timezone);
  for (let i = 0; i < 2; i++) {
    const corrected = guess - tzOffsetMs(new Date(utc), timezone);
    if (corrected === utc) break;
    utc = corrected;
  }
  return new Date(utc);
}

// Clamp an instant into the daily sending window [windowStart, windowEnd)
// in the given IANA timezone (default UTC):
//   before start -> same local day at start
//   at/after end -> next local day at start
//   inside       -> unchanged
// Overnight windows (start > end, e.g. 22:00-06:00) are supported: inside
// means >= start or < end; the dead zone clamps to same-day start.
// No/invalid window (or start == end) -> date unchanged. An unknown
// timezone falls back to UTC rather than breaking the sending engine.
export function applySendingWindow(date, { windowStart, windowEnd, timezone } = {}) {
  const instant = date instanceof Date ? new Date(date.getTime()) : new Date(date);
  const startMin = parseHHMM(windowStart);
  const endMin = parseHHMM(windowEnd);
  if (startMin == null || endMin == null || startMin === endMin) return instant;
  let tz = timezone || "UTC";
  try {
    formatter(tz);
  } catch {
    tz = "UTC";
  }
  const p = zonedParts(instant, tz);
  const localMin = p.hour * 60 + p.minute + p.second / 60;
  const startAt = (dayOffset) => {
    // Normalize through Date.UTC so month/year rollover is handled.
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + dayOffset));
    return zonedToUtc(
      d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(),
      Math.floor(startMin / 60), startMin % 60, tz,
    );
  };
  if (startMin < endMin) {
    if (localMin < startMin) return startAt(0);
    if (localMin >= endMin) return startAt(1);
    return instant;
  }
  // Overnight window.
  if (localMin >= startMin || localMin < endMin) return instant;
  return startAt(0);
}

// When the next step should send: sentAt + step delay, clamped into the
// campaign's sending window. -> ISO string
export function nextStepAt({ sentAt, step, campaign, lead } = {}) {
  const base = new Date(sentAt).getTime();
  const due = new Date((Number.isFinite(base) ? base : Date.now()) + stepDelayMs(step));
  const useLeadTz = campaign?.send_in_lead_local_time && lead?.timezone;
  return applySendingWindow(due, {
    windowStart: campaign?.send_window_start,
    windowEnd: campaign?.send_window_end,
    timezone: useLeadTz ? lead.timezone : campaign?.timezone,
  }).toISOString();
}

// ---- Stop conditions ----

// -> { stop: false } | { stop: true, reason } | { stop: true, hold: true, reason }
// A paused campaign is a hold, not a cancellation: the coordinator should
// reschedule on resume instead of dropping the sequence. Permanent stops
// (reply/bounce/unsubscribe/suppression/inactive) outrank the pause hold.
export function shouldStopSequence({ contactStatus, suppressed, replied, bounced, unsubscribed, campaignStatus } = {}) {
  if (replied) return { stop: true, reason: "replied" };
  if (bounced) return { stop: true, reason: "bounced" };
  if (unsubscribed) return { stop: true, reason: "unsubscribed" };
  if (suppressed) return { stop: true, reason: "suppressed" };
  if (contactStatus != null && contactStatus !== "active") {
    return { stop: true, reason: "contact_not_active" };
  }
  if (campaignStatus === "paused") return { stop: true, hold: true, reason: "campaign_paused" };
  if (campaignStatus === "completed") return { stop: true, reason: "campaign_completed" };
  if (campaignStatus === "cancelled") return { stop: true, reason: "campaign_cancelled" };
  return { stop: false };
}

// ---- Mailbox slot (mirrors v1 launch logic) ----

// Next send instant for a mailbox given how many sends are already used
// today: overflow past the daily cap rolls to following days, sends within
// a day are spaced spacingMinutes apart. -> ISO string
export function scheduleSlot({ now, usedToday, dailyCap, spacingMinutes } = {}) {
  const capRaw = Number(dailyCap);
  const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.max(1, Math.floor(capRaw)) : 50;
  const used = Math.max(0, Math.floor(Number(usedToday)) || 0);
  const spacing = spacingMinutes == null ? 10 : Math.max(0, Number(spacingMinutes) || 0);
  const base = now == null ? Date.now() : new Date(now).getTime();
  const dayOffset = Math.floor(used / cap);
  const withinDay = used % cap;
  return new Date(base + dayOffset * DAY_MS + withinDay * spacing * 60000).toISOString();
}

// ---- D1 helpers ----

// Enqueue the next step for a contact after `send` (the just-sent
// scheduled_sends row) went out, unless a stop condition applies.
// `steps` may be passed in (already loaded for the campaign) or omitted, in
// which case steps are read from campaign_steps.
// -> { scheduled: true, send_id, scheduled_at, step_id }
//  | { scheduled: false, reason, hold? }
export async function scheduleFollowUp(env, deps, { send, campaign, steps } = {}) {
  const orgId = send.org_id;
  const campaignId = send.campaign_id || campaign?.id;
  const contactId = send.contact_id;

  // Resolve current + next step by step_order.
  let current = null;
  let next = null;
  if (Array.isArray(steps) && steps.length) {
    const ordered = [...steps].sort((a, b) => (a.step_order || 0) - (b.step_order || 0));
    current = ordered.find((s) => s.id === send.step_id) || null;
    if (current) next = ordered.find((s) => (s.step_order || 0) > (current.step_order || 0)) || null;
  } else if (send.step_id) {
    current = await deps.one(env, `SELECT * FROM campaign_steps WHERE id = ? AND org_id = ?`, send.step_id, orgId);
    if (current) {
      next = await deps.one(
        env,
        `SELECT * FROM campaign_steps WHERE org_id = ? AND campaign_id = ? AND step_order > ? ORDER BY step_order ASC LIMIT 1`,
        orgId, campaignId, current.step_order,
      );
    }
  }
  if (!current) return { scheduled: false, reason: "current_step_not_found" };

  if (!campaign && campaignId) {
    campaign = await deps.one(env, `SELECT * FROM campaigns WHERE id = ? AND org_id = ?`, campaignId, orgId);
  }

  // Gather stop signals.
  let suppressed = false, bounced = false, unsubscribed = false, replied = false;
  let contactStatus = null;
  if (send.to_email) {
    const sup = await deps.one(
      env,
      `SELECT id, reason FROM suppressions WHERE org_id = ? AND email = ? LIMIT 1`,
      orgId, String(send.to_email).toLowerCase(),
    );
    if (sup) {
      suppressed = true;
      if (sup.reason === "unsubscribe") unsubscribed = true;
      if (sup.reason === "bounce") bounced = true;
    }
    // Block List (email or domain) also stops follow-up scheduling; the
    // send-time check in deliverSend remains the final guard.
    if (!suppressed && (await findBlock(deps.one, env, orgId, send.to_email, { campaignId }))) suppressed = true;
  }
  if (contactId) {
    const contact = await deps.one(
      env,
      `SELECT status FROM contacts WHERE id = ? AND org_id = ? LIMIT 1`,
      contactId, orgId,
    );
    if (contact) contactStatus = contact.status;
    const reply = await deps.one(
      env,
      `SELECT id FROM inbox_messages WHERE org_id = ? AND direction = 'inbound' AND contact_id = ? AND campaign_id = ? LIMIT 1`,
      orgId, contactId, campaignId,
    );
    replied = !!reply;
    const events = await deps.all(
      env,
      `SELECT event_type FROM tracking_events WHERE org_id = ? AND contact_id = ? AND campaign_id = ? AND event_type IN ('bounce', 'unsubscribe')`,
      orgId, contactId, campaignId,
    );
    for (const e of events || []) {
      if (e.event_type === "bounce") bounced = true;
      if (e.event_type === "unsubscribe") unsubscribed = true;
    }
  }

  const verdict = shouldStopSequence({
    contactStatus, suppressed, replied, bounced, unsubscribed,
    campaignStatus: campaign?.status,
  });
  if (verdict.stop) {
    const out = { scheduled: false, reason: verdict.reason };
    if (verdict.hold) out.hold = true;
    return out;
  }
  if (!next) return { scheduled: false, reason: "sequence_complete" };

  // Duplicate guard: never queue the same step twice for a contact.
  const existing = await deps.one(
    env,
    `SELECT id FROM scheduled_sends WHERE org_id = ? AND campaign_id = ? AND contact_id = ? AND step_id = ? AND status IN ('queued', 'paused') LIMIT 1`,
    orgId, campaignId, contactId, next.id,
  );
  if (existing) return { scheduled: false, reason: "already_scheduled" };

  const now = deps.nowISO();
  const leadRow = await deps.one(env,
    `SELECT timezone FROM contacts WHERE id = ? AND org_id = ?`, contactId, orgId).catch(() => null);
  const scheduledAt = nextStepAt({ sentAt: send.sent_at || now, step: next, campaign, lead: leadRow });
  const sendId = deps.uid();
  await deps.run(
    env,
    `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    sendId, orgId, campaignId, next.id, contactId, send.mailbox_id ?? null,
    send.to_email, next.subject ?? send.subject ?? null, "queued",
    scheduledAt, deps.uid().replace(/-/g, ""), now,
  );
  return { scheduled: true, send_id: sendId, scheduled_at: scheduledAt, step_id: next.id };
}

// Cancel every pending (queued/paused) send for a contact, optionally scoped
// to one campaign. `reason` is accepted for the caller's activity log; there
// is no guaranteed column to persist it in. -> count cancelled
export async function cancelPendingForContact(env, deps, { orgId, contactId, campaignId } = {}) {
  const sql = campaignId
    ? `UPDATE scheduled_sends SET status = 'cancelled' WHERE org_id = ? AND contact_id = ? AND campaign_id = ? AND status IN ('queued', 'paused')`
    : `UPDATE scheduled_sends SET status = 'cancelled' WHERE org_id = ? AND contact_id = ? AND status IN ('queued', 'paused')`;
  const binds = campaignId ? [orgId, contactId, campaignId] : [orgId, contactId];
  const result = await deps.run(env, sql, ...binds);
  return result?.meta?.changes ?? result?.changes ?? 0;
}
