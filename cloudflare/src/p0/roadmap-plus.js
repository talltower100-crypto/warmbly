// Roadmap Plus slice A: inbox reminders, multi-channel sequence plans,
// sending identity isolation (honest dedicated IP position), account-wide
// global analytics, calendar freeze windows, conditional follow-up rules.
//
// Audit notes (what already existed when this slice was built):
// - inbox2.js already had threads.snoozed_until, inbox_messages snooze in
//   ui.js, an inbox_reminders table (thread_id, title, due_at, status), a
//   "Remind me" button, generic reminder CRUD, and a cron that marks open
//   reminders due and emits an event. Missing: message-level reminders, a
//   note field, due versus upcoming lists, complete and dismiss actions,
//   and a notifications-table entry when a reminder comes due. This module
//   extends that same table instead of creating a parallel one.
// - tasks-steps.js had email and manual campaign steps; dialer.js had real
//   Twilio call and SMS sending behind workspace credentials. There was no
//   channel-step model joining email, SMS, call and LinkedIn-style manual
//   tasks in one sequence plan. This module adds that plan model. It never
//   sends anything itself: executions are simulated, gated, ready but not
//   sent, or turned into a real manual task (LinkedIn-style steps).
// - tracking-domains.js had dedicated tracking domains and
//   deliverability.js had domain vitals; there was no dedicated sending IP
//   feature and none is claimed here. This module reports real sending
//   identity isolation and health, and explains what true dedicated IPs
//   would require outside this product.
// - analytics.js was scoped to one workspace (auth.org_id). This module
//   adds a cross-workspace rollup limited to workspaces the signed-in user
//   actually belongs to or owns as an agency.
// - safety.js had schedule_calendars holiday CRUD, but nothing in
//   sequence.js, v2.js or index.js consulted it before sending. Freeze
//   windows here are the enforceable model, with an exported check.
// - subsequences.js had trigger-based child campaigns and tasks-steps.js
//   had manual-step branches, but no in-sequence conditional follow-up
//   rules (opened, clicked, replied, no reply after X days). This module
//   adds those rules plus a pure evaluator and a simulation endpoint.
//
// Coordinator integration points:
// 1. Register createRoadmapPlus in src/p0.js after createInbox2,
//    createNotifications, createTrackingDomains and createDialer. The
//    tables below re-declare inbox_reminders and notifications with
//    CREATE TABLE IF NOT EXISTS (same shape as their owners) so the added
//    reminder columns migrate safely regardless of module order.
// 2. Map the six sections to existing tabs (no new top-level tab):
//    roadmap-reminders to inbox, roadmap-multichannel to campaigns,
//    roadmap-conditional-rules to campaigns, roadmap-freeze-windows to
//    campaigns, roadmap-global-analytics to dashboard (next to analytics),
//    roadmap-sending-identity to mailboxes. Unmapped sections fall back to
//    Settings in ui.js, so the product still shows six tabs either way.
// 3. Freeze enforcement: in v2.js processDueSends, before claiming a due
//    send, and again in deliverSend as the final guard, call
//    isSendingFrozen(env, send.org_id, send.campaign_id). When frozen, do
//    not claim or deliver; leave the send queued and move scheduled_at to
//    the returned resume_at so sending auto-resumes after the window.
//    sequence.js scheduleFollowUp should apply the same check when it
//    computes the next step time.
// 4. Conditional enforcement: when the sequence engine is about to schedule
//    the next step for a contact (sequence.js scheduleFollowUp, and the
//    completion path in v2.js deliverSend), load enabled rules for the
//    campaign and call evaluateConditionalRules(rules, leadState). Honor
//    send_variant (schedule target_step_id or the variant), skip_step
//    (advance past the step), move_to_subsequence (enroll through the
//    subsequences module, then stop the parent), stop (cancel pending
//    sends for the contact in this campaign), wait (re-check after
//    wait_days) and continue (normal next step).
// 5. Multi-channel dispatch: email steps run through the existing campaign
//    sequence, SMS and call steps must go through dialer.js so consent,
//    do-not-call, quiet hours and 10DLC checks apply, and LinkedIn-style
//    steps stay manual tasks. Nothing here automates LinkedIn actions.
import { failCode, requireWrite } from "./shared.js";

export const CHANNELS = ["email", "sms", "call", "linkedin"];
export const CONDITION_TYPES = ["opened", "clicked", "replied", "no_reply", "not_opened", "not_clicked"];
export const CONDITIONAL_ACTIONS = ["send_variant", "skip_step", "move_to_subsequence", "stop", "continue"];
const SENT_STATUSES = ["sent", "simulated_sent", "delivered"];
const POSITIVE_CLASSIFICATIONS = ["interested", "positive", "meeting_booked", "meeting_completed", "closed"];

function parseJSON(value, fallback = {}) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || ""); } catch { return fallback; }
}
function toTime(value) {
  if (value == null) return NaN;
  if (value instanceof Date) return value.getTime();
  const n = new Date(value).getTime();
  return Number.isFinite(n) ? n : NaN;
}
function truthyCount(value) {
  if (value === true) return true;
  const n = Number(value);
  return Number.isFinite(n) && n > 0;
}
const ratePct = (n, d) => (d ? Math.round((n / d) * 10000) / 100 : 0);

// ---- Item 1 pure helpers: reminder state ----
export function reminderState(reminder, now = new Date()) {
  const status = String(reminder?.status || "open");
  if (status === "completed") return "completed";
  if (status === "dismissed") return "dismissed";
  const due = toTime(reminder?.due_at || reminder?.remind_at);
  const at = toTime(now);
  if (Number.isFinite(due) && Number.isFinite(at) && due <= at) return "due";
  return "upcoming";
}
export function isReminderDue(reminder, now = new Date()) {
  return reminderState(reminder, now) === "due";
}

// ---- Item 2 pure helpers: channel availability and step execution ----
export function channelAvailability(input = {}) {
  const connected = Number(input.connected_mailbox_count ?? input.connectedMailboxCount ?? 0) || 0;
  const mailboxes = Number(input.mailbox_count ?? input.mailboxCount ?? connected) || 0;
  const twilio = input.twilio || {};
  const twilioConfigured = !!(twilio.configured || (twilio.account_sid && (twilio.has_auth_token || twilio.credential_encrypted)));
  const hasFrom = !!(twilio.from_number || twilio.has_from_number);
  const tenDlc = String(twilio.ten_dlc_status || "not_started");
  const smsCall = (channel, label) => {
    if (!twilioConfigured) return { channel, label, status: "gated", can_automate: false,
      reason: "Connect your own Twilio account in Dialer settings first. Nothing is sent through a shared platform account.",
      requires: ["Twilio account SID", "Twilio auth token", "A sending number you own"] };
    if (!hasFrom) return { channel, label, status: "gated", can_automate: false,
      reason: "Your Twilio account is connected, but no caller ID or sending number is set yet.",
      requires: ["A sending number you own in Twilio"] };
    if (channel === "sms" && !["approved", "active", "registered"].includes(tenDlc)) {
      return { channel, label, status: "ready_with_checks", can_automate: true,
        reason: "Twilio is connected. US texting still needs an approved 10DLC brand and campaign, recorded opt-in, and quiet-hours checks in the Dialer before any text is sent.",
        requires: ["Approved 10DLC brand and campaign for US texting", "Recorded recipient opt-in"] };
    }
    return { channel, label, status: "ready", can_automate: true,
      reason: "Twilio is connected with a sending number. Consent, do-not-call and quiet-hours checks in the Dialer still apply to every attempt.",
      requires: [] };
  };
  return [
    connected > 0
      ? { channel: "email", label: "Email", status: "ready", can_automate: true,
          reason: connected + " connected mailbox" + (connected === 1 ? "" : "es") + " can send sequence email.",
          requires: [] }
      : { channel: "email", label: "Email", status: "not_ready", can_automate: false,
          reason: mailboxes > 0
            ? "Mailboxes exist but none are connected right now. Reconnect a mailbox to send sequence email."
            : "Connect a mailbox first. Email steps need a sending mailbox in this workspace.",
          requires: ["A connected mailbox"] },
    smsCall("sms", "SMS"),
    smsCall("call", "Call"),
    { channel: "linkedin", label: "LinkedIn-style task", status: "manual_only", can_automate: false,
      reason: "Manual only. Warmbly creates a task for a person to do this step themselves. It never automates LinkedIn actions, and no LinkedIn provider is connected.",
      requires: ["A person to complete the task"] },
  ];
}
export function planStepExecution(step, availability) {
  const channel = String(step?.channel || "email");
  const list = Array.isArray(availability) ? availability : [];
  const found = list.find((c) => c.channel === channel) || { status: "gated", reason: "Channel is not available." };
  if (channel === "linkedin") {
    return { channel, status: "manual_task",
      detail: "A manual task is created for a person. No LinkedIn action is automated." };
  }
  if (found.status === "gated" || found.status === "not_ready") {
    return { channel, status: "gated", detail: found.reason };
  }
  if (channel === "email") {
    return { channel, status: "simulated",
      detail: "Simulation only. No email was sent. Live email steps run through the campaign sequence." };
  }
  return { channel, status: "ready_not_sent",
    detail: "Provider is connected, but this simulation sent nothing. Live SMS and call steps dispatch through the Dialer with consent, do-not-call and quiet-hours checks." };
}

// ---- Item 3 pure helpers: mailbox health and the dedicated IP position ----
export function mailboxHealthRates(mailbox = {}) {
  const sends = Number(mailbox.sends_total) || 0;
  const bounces = Number(mailbox.bounces) || 0;
  const complaints = Number(mailbox.spam_reports) || 0;
  return {
    sends_total: sends, bounces, spam_reports: complaints,
    bounce_rate_pct: ratePct(bounces, sends),
    complaint_rate_pct: ratePct(complaints, sends),
    health_score: mailbox.health_score == null ? null : Number(mailbox.health_score),
  };
}
export function dedicatedIpPosition() {
  return {
    dedicated_sending_ips_available: false,
    headline: "Dedicated sending IPs are not available in Warmbly today.",
    explanation: "Warmbly sends through the mailboxes you connect, such as Google Workspace, Microsoft 365 or your own SMTP server. The sending IP belongs to that provider, so Warmbly cannot assign you a dedicated sending IP. A true dedicated IP needs outside mail infrastructure: rented IP addresses, a mail transfer agent or SMTP relay that sends from those IPs, reverse DNS, and a warm-up plan for the new IPs. Until that infrastructure exists and is paid for, no plan in Warmbly includes a dedicated sending IP, and this page will not claim otherwise.",
    what_is_real_today: [
      "Per-workspace sending identity isolation: mailboxes, sending domains and tracking domains are reported per workspace below.",
      "Dedicated tracking domains, verified by DNS, so open and click links can use your own hostname.",
      "Mailbox health reporting: provider, connection status, health score, bounce rate and spam complaint rate per mailbox.",
      "Domain authentication status from the latest domain vitals check (SPF, DKIM and DMARC) where a check has run.",
    ],
    scoped_plan_components: [
      { component: "Dedicated IP addresses", why: "One or more static IPs reserved for your sending only, rented from an infrastructure provider.", estimated_monthly_cost: null, cost_note: "Quote required from the IP or hosting provider. Price depends on provider and IP count." },
      { component: "Mail transfer agent or SMTP relay", why: "Software or a relay service that actually sends from those IPs with queueing, throttling and bounce handling.", estimated_monthly_cost: null, cost_note: "Quote required. Self-hosted and managed relays price very differently." },
      { component: "Reverse DNS and authentication", why: "PTR records for each IP plus SPF, DKIM and DMARC aligned to the sending domains.", estimated_monthly_cost: null, cost_note: "Usually setup time rather than a fee, but the IP provider must support PTR records." },
      { component: "IP warm-up and reputation monitoring", why: "New IPs start with no reputation. Volume must ramp gradually with bounce and complaint monitoring.", estimated_monthly_cost: null, cost_note: "Plan for several weeks of ramp time. Monitoring tools may add a subscription." },
      { component: "Abuse and compliance handling", why: "Feedback loops, blocklist monitoring and a process for complaints on IPs you own.", estimated_monthly_cost: null, cost_note: "Mostly operational time. Budget for it before sending at volume." },
    ],
    plan_fields: ["name", "monthly_volume", "sending_domains_count", "ips_requested", "provider_preference", "notes"],
  };
}

// ---- Item 6 pure helper: cross-workspace analytics aggregation ----
function emptyMetrics() {
  return { sent: 0, opens: 0, unique_opens: 0, clicks: 0, unique_clicks: 0,
    replies: 0, positive_replies: 0, bounces: 0 };
}
function finishMetrics(m) {
  return { ...m,
    open_rate_pct: ratePct(m.unique_opens, m.sent),
    click_rate_pct: ratePct(m.unique_clicks, m.sent),
    reply_rate_pct: ratePct(m.replies, m.sent),
    positive_reply_rate_pct: ratePct(m.positive_replies, m.sent),
    bounce_rate_pct: ratePct(m.bounces, m.sent + m.bounces) };
}
export function aggregateGlobalAnalytics(input = {}) {
  const workspaces = input.workspaces || [];
  const campaigns = input.campaigns || [];
  const sends = input.sends || [];
  const events = input.events || [];
  const inbox = input.inbox || [];
  const wsName = new Map(workspaces.map((w) => [w.id, w.name || "Workspace"]));
  const campById = new Map(campaigns.map((c) => [c.id, c]));
  const perWs = new Map(workspaces.map((w) => [w.id,
    { workspace_id: w.id, workspace_name: w.name || "Workspace", role: w.role || null,
      campaign_count: 0, metrics: emptyMetrics(), _openKeys: new Set(), _clickKeys: new Set() }]));
  const perCamp = new Map(campaigns.map((c) => [c.id,
    { campaign_id: c.id, campaign_name: c.name || "Campaign", status: c.status || null,
      workspace_id: c.org_id, workspace_name: wsName.get(c.org_id) || "Workspace",
      metrics: emptyMetrics(), _openKeys: new Set(), _clickKeys: new Set() }]));
  for (const c of campaigns) {
    const ws = perWs.get(c.org_id);
    if (ws) ws.campaign_count++;
  }
  const totals = emptyMetrics();
  const totalOpenKeys = new Set(), totalClickKeys = new Set();
  const bouncedSendIds = new Set();
  const bump = (bucket, fn) => { if (bucket) fn(bucket); };
  for (const s of sends) {
    const isSent = SENT_STATUSES.includes(s.status);
    const isBounce = s.status === "bounced" || s.status === "bounce";
    if (isBounce && s.id) bouncedSendIds.add(String(s.id));
    if (!isSent && !isBounce) continue;
    const apply = (m) => { if (isSent) m.sent++; if (isBounce) m.bounces++; };
    apply(totals);
    bump(perWs.get(s.org_id), (b) => apply(b.metrics));
    bump(perCamp.get(s.campaign_id), (b) => apply(b.metrics));
  }
  for (const e of events) {
    const key = e.contact_id || e.send_id || e.id;
    const apply = (m, openKeys, clickKeys) => {
      if (e.event_type === "open") { m.opens++; if (key) openKeys.add(String(key)); }
      else if (e.event_type === "click") { m.clicks++; if (key) clickKeys.add(String(key)); }
      // A bounced send row and its bounce tracking event are one bounce.
      else if (e.event_type === "bounce" && !(e.send_id && bouncedSendIds.has(String(e.send_id)))) { m.bounces++; }
    };
    apply(totals, totalOpenKeys, totalClickKeys);
    bump(perWs.get(e.org_id), (b) => apply(b.metrics, b._openKeys, b._clickKeys));
    const camp = campById.get(e.campaign_id);
    if (camp) bump(perCamp.get(camp.id), (b) => apply(b.metrics, b._openKeys, b._clickKeys));
  }
  for (const m of inbox) {
    if ((m.direction || "inbound") !== "inbound") continue;
    const positive = POSITIVE_CLASSIFICATIONS.includes(m.classification);
    const apply = (x) => { x.replies++; if (positive) x.positive_replies++; };
    apply(totals);
    bump(perWs.get(m.org_id), (b) => apply(b.metrics));
    bump(perCamp.get(m.campaign_id), (b) => apply(b.metrics));
  }
  totals.unique_opens = totalOpenKeys.size;
  totals.unique_clicks = totalClickKeys.size;
  const finishBucket = (b) => {
    const { metrics, _openKeys, _clickKeys, ...rest } = b;
    metrics.unique_opens = _openKeys.size;
    metrics.unique_clicks = _clickKeys.size;
    return { ...rest, ...finishMetrics(metrics) };
  };
  return {
    totals: finishMetrics(totals),
    workspace_count: workspaces.length,
    campaign_count: campaigns.length,
    per_workspace: [...perWs.values()].map(finishBucket)
      .sort((a, b) => b.sent - a.sent || a.workspace_name.localeCompare(b.workspace_name)),
    per_campaign: [...perCamp.values()].map(finishBucket)
      .sort((a, b) => b.sent - a.sent || a.campaign_name.localeCompare(b.campaign_name)),
  };
}

// ---- Item 10 pure helpers: freeze windows ----
export function isFreezeActive(windowRow, at = new Date(), campaignId = null) {
  if (!windowRow) return false;
  if (windowRow.enabled === 0 || windowRow.enabled === false) return false;
  const scope = String(windowRow.scope || "workspace");
  if (scope === "campaign" && (!campaignId || String(windowRow.campaign_id) !== String(campaignId))) return false;
  const start = toTime(windowRow.starts_at), end = toTime(windowRow.ends_at), when = toTime(at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(when)) return false;
  // End is exclusive: sending auto-resumes exactly at ends_at.
  return when >= start && when < end;
}
export function activeFreeze(windows = [], at = new Date(), campaignId = null) {
  const active = (windows || []).filter((w) => isFreezeActive(w, at, campaignId));
  const resumeAt = active.length
    ? new Date(Math.max(...active.map((w) => toTime(w.ends_at)))).toISOString() : null;
  return { frozen: active.length > 0, active, resume_at: resumeAt };
}

// ---- Item 11 pure helpers: conditional follow-up evaluation ----
export function conditionMatches(rule, leadState = {}, now = new Date()) {
  const type = String(rule?.condition_type || "");
  const config = parseJSON(rule?.config, {});
  const waitDays = Number(rule?.wait_days ?? config.wait_days ?? (type === "no_reply" ? 3 : 0)) || 0;
  let days = Number(leadState.days_since_last_send ?? leadState.days_since_step ?? leadState.days);
  if (!Number.isFinite(days) && leadState.last_sent_at) {
    days = (toTime(now) - toTime(leadState.last_sent_at)) / 86400000;
  }
  if (!Number.isFinite(days)) days = 0;
  const opened = truthyCount(leadState.opened ?? leadState.open_count ?? leadState.opens);
  const clicked = truthyCount(leadState.clicked ?? leadState.click_count ?? leadState.clicks);
  const replied = truthyCount(leadState.replied ?? leadState.reply_count ?? leadState.replies)
    || leadState.replied === true;
  const waited = days >= waitDays;
  const pending = (reason) => ({ matched: false, pending: true, reason });
  const no = (reason) => ({ matched: false, pending: false, reason });
  const yes = (reason) => ({ matched: true, pending: false, reason });
  switch (type) {
    case "opened":
      if (!opened) return no("Lead has not opened yet.");
      return waited ? yes("Lead opened and the wait has passed.")
        : pending("Lead opened, but the " + waitDays + " day wait has not passed yet.");
    case "clicked":
      if (!clicked) return no("Lead has not clicked yet.");
      return waited ? yes("Lead clicked and the wait has passed.")
        : pending("Lead clicked, but the " + waitDays + " day wait has not passed yet.");
    case "replied":
      if (!replied) return no("Lead has not replied yet.");
      return waited ? yes("Lead replied and the wait has passed.")
        : pending("Lead replied, but the " + waitDays + " day wait has not passed yet.");
    case "no_reply":
      if (replied) return no("Lead already replied, so the no-reply branch does not apply.");
      return waited ? yes("No reply after " + waitDays + " days.")
        : pending("No reply yet, but only " + Math.floor(days * 10) / 10 + " of " + waitDays + " days have passed.");
    case "not_opened":
      if (opened) return no("Lead opened, so the not-opened branch does not apply.");
      return waited ? yes("No open after " + waitDays + " days.")
        : pending("No open yet, but the wait has not passed.");
    case "not_clicked":
      if (clicked) return no("Lead clicked, so the not-clicked branch does not apply.");
      return waited ? yes("No click after " + waitDays + " days.")
        : pending("No click yet, but the wait has not passed.");
    default:
      return no("Unknown condition type.");
  }
}
export function evaluateConditionalRules(rules = [], leadState = {}, now = new Date()) {
  const sorted = [...(rules || [])].sort((a, b) =>
    (Number(a.priority) || 0) - (Number(b.priority) || 0)
    || String(a.created_at || "").localeCompare(String(b.created_at || "")));
  const evaluated = [];
  let firstPending = null;
  for (const rule of sorted) {
    if (rule.enabled === 0 || rule.enabled === false) {
      evaluated.push({ rule_id: rule.id || null, name: rule.name || null,
        condition_type: rule.condition_type, matched: false, pending: false, reason: "Rule is switched off." });
      continue;
    }
    const result = conditionMatches(rule, leadState, now);
    evaluated.push({ rule_id: rule.id || null, name: rule.name || null,
      condition_type: rule.condition_type, action: rule.action,
      matched: result.matched, pending: result.pending, reason: result.reason });
    if (result.matched) {
      return { matched: true, pending: false, rule_id: rule.id || null, rule_name: rule.name || null,
        condition_type: rule.condition_type, action: rule.action || "continue",
        target_step_id: rule.target_step_id || null, variant_label: rule.variant_label || null,
        subsequence_campaign_id: rule.subsequence_campaign_id || null,
        reason: result.reason, evaluated };
    }
    if (result.pending && !firstPending) firstPending = { rule, result };
  }
  if (firstPending) {
    return { matched: false, pending: true, rule_id: firstPending.rule.id || null,
      rule_name: firstPending.rule.name || null, condition_type: firstPending.rule.condition_type,
      action: "wait", target_step_id: null, variant_label: null, subsequence_campaign_id: null,
      reason: firstPending.result.reason, evaluated };
  }
  return { matched: false, pending: false, rule_id: null, rule_name: null, condition_type: null,
    action: "continue", target_step_id: null, variant_label: null, subsequence_campaign_id: null,
    reason: "No conditional rule matched, so the normal next step applies.", evaluated };
}

export function createRoadmapPlus(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const domainOf = deps.domainOf || ((email) => String(email || "").split("@")[1]?.toLowerCase() || "");
  const emit = async (env, orgId, event, data) => { try { await deps.v2?.emit?.(env, orgId, event, data); } catch {} };

  const tables = [
    // Mirrors of the owning modules so added columns migrate in any order.
    `CREATE TABLE IF NOT EXISTS inbox_reminders (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      user_id TEXT, title TEXT, due_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      notified_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT,
      type TEXT NOT NULL DEFAULT 'system_alert', title TEXT NOT NULL, body TEXT,
      severity TEXT NOT NULL DEFAULT 'info', link TEXT, entity_type TEXT, entity_id TEXT, data_json TEXT,
      is_read INTEGER NOT NULL DEFAULT 0, read_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS mc_plans (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT,
      name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', created_by TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS mc_steps (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, plan_id TEXT NOT NULL,
      channel TEXT NOT NULL, step_order INTEGER NOT NULL DEFAULT 1, delay_days REAL NOT NULL DEFAULT 0,
      title TEXT, body TEXT, config TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS mc_executions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, plan_id TEXT NOT NULL,
      step_id TEXT, channel TEXT NOT NULL, contact_id TEXT, status TEXT NOT NULL, detail TEXT,
      task_id TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS dedicated_ip_plans (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL,
      monthly_volume INTEGER NOT NULL DEFAULT 0, sending_domains_count INTEGER NOT NULL DEFAULT 0,
      ips_requested INTEGER NOT NULL DEFAULT 1, provider_preference TEXT, notes TEXT,
      status TEXT NOT NULL DEFAULT 'draft', created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS freeze_windows (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'workspace', campaign_id TEXT, name TEXT NOT NULL, reason TEXT,
      starts_at TEXT NOT NULL, ends_at TEXT NOT NULL, timezone TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, start_notified_at TEXT, resume_notified_at TEXT,
      created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS conditional_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL, step_id TEXT, name TEXT NOT NULL, condition_type TEXT NOT NULL,
      wait_days REAL NOT NULL DEFAULT 0, action TEXT NOT NULL, target_step_id TEXT, variant_label TEXT,
      subsequence_campaign_id TEXT, priority INTEGER NOT NULL DEFAULT 100,
      enabled INTEGER NOT NULL DEFAULT 1, config TEXT, created_by TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_rp_reminders_org_due ON inbox_reminders(org_id, status, due_at)`,
    `CREATE INDEX IF NOT EXISTS idx_rp_mc_steps_plan ON mc_steps(org_id, plan_id, step_order)`,
    `CREATE INDEX IF NOT EXISTS idx_rp_mc_exec_plan ON mc_executions(org_id, plan_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_rp_freeze_org ON freeze_windows(org_id, enabled, starts_at, ends_at)`,
    `CREATE INDEX IF NOT EXISTS idx_rp_cond_campaign ON conditional_rules(org_id, campaign_id, priority)`,
  ];
  const columns = {
    inbox_reminders: [["message_id", "TEXT"], ["note", "TEXT"], ["completed_at", "TEXT"],
      ["dismissed_at", "TEXT"], ["notification_sent_at", "TEXT"], ["notification_id", "TEXT"]],
  };

  const safeAll = async (env, sql, ...binds) => { try { return await all(env, sql, ...binds); } catch { return []; } };
  const safeOne = async (env, sql, ...binds) => { try { return await one(env, sql, ...binds); } catch { return null; } };
  const marks = (ids) => ids.map(() => "?").join(",");
  const cleanText = (v, max = 500) => String(v == null ? "" : v).trim().slice(0, max);
  const cleanInt = (v, fallback = 0) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.max(0, n) : fallback;
  };

  async function campaignExists(env, orgId, campaignId) {
    if (!campaignId) return true;
    const row = await safeOne(env, `SELECT id FROM campaigns WHERE id=? AND org_id=?`, campaignId, orgId);
    return !!row;
  }

  // Workspaces this login may see in account-wide views: memberships, home
  // workspace, agency-owned child workspaces and owned workspace groups.
  // Client logins stay inside their own workspace.
  async function accessibleWorkspaces(env, auth) {
    const found = new Map();
    const add = (id, name, role, source) => {
      if (!id) return;
      const prev = found.get(id);
      if (!prev) found.set(id, { id, name: name || "Workspace", role: role || null, source });
      else {
        if (name && prev.name === "Workspace") prev.name = name;
        if (role && !prev.role) prev.role = role;
      }
    };
    add(auth.org_id, null, auth.role || null, "current");
    if (auth.role !== "client" && auth.user_id) {
      const memberships = await safeAll(env,
        `SELECT m.org_id, m.role, o.name FROM workspace_memberships m
         LEFT JOIN organizations o ON o.id=m.org_id WHERE m.user_id=?`, auth.user_id);
      for (const m of memberships) add(m.org_id, m.name, m.role, "membership");
      const home = await safeOne(env,
        `SELECT u.org_id, u.role, o.name FROM users u LEFT JOIN organizations o ON o.id=u.org_id WHERE u.id=?`,
        auth.user_id);
      if (home) add(home.org_id, home.name, home.role, "home");
    }
    const canAgency = auth.role !== "client"
      && (["owner", "admin"].includes(auth.role || "")
        || [...found.values()].some((w) => ["owner", "admin"].includes(w.role || "")));
    if (canAgency && found.size) {
      const ids = [...found.keys()];
      const children = await safeAll(env,
        `SELECT id, name FROM organizations WHERE agency_org_id IN (${marks(ids)})`, ...ids);
      for (const c of children) add(c.id, c.name, "agency", "agency_child");
      const grouped = await safeAll(env,
        `SELECT gm.org_id AS id, o.name FROM workspace_group_members gm
         JOIN workspace_groups g ON g.id=gm.group_id
         LEFT JOIN organizations o ON o.id=gm.org_id
         WHERE g.owner_org_id IN (${marks(ids)})`, ...ids);
      for (const g of grouped) add(g.id, g.name, "agency", "workspace_group");
    }
    const current = await safeOne(env, `SELECT name FROM organizations WHERE id=?`, auth.org_id);
    if (current) add(auth.org_id, current.name, auth.role || null, "current");
    return [...found.values()].slice(0, 100);
  }

  async function channelStatus(env, orgId) {
    const mailboxes = await safeAll(env, `SELECT status FROM mailboxes WHERE org_id=?`, orgId);
    const connected = mailboxes.filter((m) => ["connected", "active"].includes(String(m.status || ""))).length;
    const dialer = await safeOne(env,
      `SELECT account_sid, credential_encrypted, from_number, ten_dlc_status FROM dialer_settings WHERE org_id=?`, orgId);
    return channelAvailability({
      mailbox_count: mailboxes.length, connected_mailbox_count: connected,
      twilio: dialer ? { configured: !!(dialer.account_sid && dialer.credential_encrypted),
        from_number: dialer.from_number || null, ten_dlc_status: dialer.ten_dlc_status } : {},
    });
  }

  async function insertNotification(env, orgId, userId, input) {
    const id = uid();
    await run(env, `INSERT INTO notifications (id, org_id, user_id, type, title, body, severity, link,
      entity_type, entity_id, data_json, is_read, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, userId || null, input.type || "system_alert", input.title, input.body || null,
      input.severity || "info", input.link || null, input.entity_type || null, input.entity_id || null,
      JSON.stringify(input.data || {}), 0, nowISO());
    await emit(env, orgId, "notification", { notification_id: id, user_id: userId, type: input.type, title: input.title });
    return id;
  }

  // Surface due reminders into the notifications table exactly once. The
  // inbox2 cron may already have flipped status to due; the claim below is
  // on notification_sent_at, so the two crons do not double-notify.
  async function surfaceDueReminders(env, now = nowISO()) {
    const due = await safeAll(env,
      `SELECT * FROM inbox_reminders WHERE status IN ('open','due') AND due_at<=?
       AND notification_sent_at IS NULL ORDER BY due_at ASC LIMIT 200`, now);
    let surfaced = 0;
    for (const r of due) {
      const claim = await run(env,
        `UPDATE inbox_reminders SET notification_sent_at=?, status='due',
         notified_at=COALESCE(notified_at, ?), updated_at=?
         WHERE id=? AND notification_sent_at IS NULL AND status IN ('open','due')`,
        now, now, now, r.id).catch(() => null);
      if (claim && claim.meta && claim.meta.changes === 0) continue;
      try {
        const notificationId = await insertNotification(env, r.org_id, r.user_id, {
          type: "follow_up",
          title: "Reminder due: " + (r.title || "Follow up"),
          body: r.note || "A scheduled inbox reminder is due. Open Reminders to complete, dismiss or snooze it.",
          link: "/?section=roadmap-reminders",
          entity_type: "inbox_reminder", entity_id: r.id,
          data: { reminder_id: r.id, thread_id: r.thread_id, message_id: r.message_id || null, due_at: r.due_at },
        });
        await run(env, `UPDATE inbox_reminders SET notification_id=? WHERE id=?`, notificationId, r.id).catch(() => {});
        surfaced++;
      } catch {
        // Notifications table unavailable: release the claim so a later
        // cron run retries instead of silently dropping the reminder.
        await run(env, `UPDATE inbox_reminders SET notification_sent_at=NULL WHERE id=?`, r.id).catch(() => {});
      }
    }
    return surfaced;
  }

  async function surfaceFreezeTransitions(env, now = nowISO()) {
    let sent = 0;
    const started = await safeAll(env,
      `SELECT * FROM freeze_windows WHERE enabled=1 AND starts_at<=? AND ends_at>?
       AND start_notified_at IS NULL LIMIT 100`, now, now);
    for (const w of started) {
      const claim = await run(env,
        `UPDATE freeze_windows SET start_notified_at=?, updated_at=? WHERE id=? AND start_notified_at IS NULL`,
        now, now, w.id).catch(() => null);
      if (claim && claim.meta && claim.meta.changes === 0) continue;
      try {
        await insertNotification(env, w.org_id, w.created_by, {
          type: "system_alert", title: "Sending freeze started: " + w.name,
          body: "Campaign sending is paused until " + w.ends_at + ", then it resumes on its own.",
          link: "/?section=roadmap-freeze-windows", entity_type: "freeze_window", entity_id: w.id,
          data: { freeze_window_id: w.id, ends_at: w.ends_at } });
        sent++;
      } catch { await run(env, `UPDATE freeze_windows SET start_notified_at=NULL WHERE id=?`, w.id).catch(() => {}); }
    }
    const ended = await safeAll(env,
      `SELECT * FROM freeze_windows WHERE enabled=1 AND ends_at<=?
       AND start_notified_at IS NOT NULL AND resume_notified_at IS NULL LIMIT 100`, now);
    for (const w of ended) {
      const claim = await run(env,
        `UPDATE freeze_windows SET resume_notified_at=?, updated_at=? WHERE id=? AND resume_notified_at IS NULL`,
        now, now, w.id).catch(() => null);
      if (claim && claim.meta && claim.meta.changes === 0) continue;
      try {
        await insertNotification(env, w.org_id, w.created_by, {
          type: "system_alert", title: "Sending resumed after freeze: " + w.name,
          body: "The freeze window ended at " + w.ends_at + ". Queued campaign sending can resume.",
          link: "/?section=roadmap-freeze-windows", entity_type: "freeze_window", entity_id: w.id,
          data: { freeze_window_id: w.id, ends_at: w.ends_at } });
        sent++;
      } catch { await run(env, `UPDATE freeze_windows SET resume_notified_at=NULL WHERE id=?`, w.id).catch(() => {}); }
    }
    return sent;
  }

  async function cron(env, nowOverride) {
    const now = nowOverride || nowISO();
    await surfaceDueReminders(env, now).catch(() => 0);
    await surfaceFreezeTransitions(env, now).catch(() => 0);
  }

  // Exported for the scheduler: see coordinator note 3 in the file header.
  async function isSendingFrozen(env, orgId, campaignId = null, at = nowISO()) {
    const rows = await safeAll(env,
      `SELECT * FROM freeze_windows WHERE org_id=? AND enabled=1 AND starts_at<=? AND ends_at>?`,
      orgId, at, at);
    const result = activeFreeze(rows, at, campaignId);
    return { frozen: result.frozen, resume_at: result.resume_at,
      windows: result.active.map((w) => ({ id: w.id, name: w.name, scope: w.scope,
        campaign_id: w.campaign_id, starts_at: w.starts_at, ends_at: w.ends_at })) };
  }

  const presentReminder = (r, now = nowISO()) => r && ({ ...r,
    remind_at: r.due_at, state: reminderState(r, now),
    note: r.note || null, message_id: r.message_id || null });
  const presentPlan = (p, steps) => p && ({ ...p, ...(steps ? { steps } : {}) });
  const presentStep = (s) => s && ({ ...s, config: parseJSON(s.config, {}) });
  const presentRule = (r) => r && ({ ...r, enabled: !!r.enabled, config: parseJSON(r.config, {}) });
  const presentFreeze = (w, now = nowISO()) => w && ({ ...w, enabled: !!w.enabled,
    active_now: isFreezeActive(w, now, w.campaign_id || "__workspace__") || isFreezeActive(w, now, null) });

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "roadmap-plus") return null;
    if (!auth?.org_id) return failCode("Authentication required.", 401, "unauthorized");
    const orgId = auth.org_id;
    const method = req.method;
    if (method !== "GET") { const g = requireWrite(auth); if (g) return g; }
    const part = seg[2] || "";
    const id = seg[3] || null;
    const sub = seg[4] || null;
    const subId = seg[5] || null;

    // ---- Item 1: reminders and snooze ----
    if (part === "reminders" && !id && method === "GET") {
      const state = url.searchParams.get("state") || "open";
      const now = nowISO();
      const rows = await safeAll(env,
        `SELECT * FROM inbox_reminders WHERE org_id=? ORDER BY due_at ASC LIMIT 500`, orgId);
      const presented = rows.map((r) => presentReminder(r, now));
      const filtered = state === "all" ? presented
        : state === "open" ? presented.filter((r) => ["due", "upcoming"].includes(r.state))
        : presented.filter((r) => r.state === state);
      return json({ reminders: filtered,
        counts: { due: presented.filter((r) => r.state === "due").length,
          upcoming: presented.filter((r) => r.state === "upcoming").length,
          completed: presented.filter((r) => r.state === "completed").length,
          dismissed: presented.filter((r) => r.state === "dismissed").length } });
    }
    if (part === "reminders" && !id && method === "POST") {
      const d = await bodyJSON(req);
      const remindAt = d.remind_at || d.due_at;
      if (!remindAt || !Number.isFinite(toTime(remindAt)))
        return failCode("A valid remind_at time is required.", 400, "invalid_remind_at");
      if (!d.thread_id && !d.message_id)
        return failCode("Give a thread_id or a message_id for this reminder.", 400, "missing_thread");
      let threadId = d.thread_id || null;
      if (threadId) {
        const thread = await safeOne(env, `SELECT id FROM threads WHERE id=? AND org_id=?`, threadId, orgId);
        if (!thread && !d.message_id)
          return failCode("Thread not found in this workspace.", 404, "thread_not_found");
        // With a message_id, the message lookup below is authoritative and
        // replaces an unknown thread_id with the message's real thread.
        if (!thread) threadId = null;
      }
      if (d.message_id) {
        const msg = await safeOne(env,
          `SELECT id, thread_id FROM inbox_messages WHERE id=? AND org_id=?`, d.message_id, orgId);
        if (!msg) return failCode("Message not found in this workspace.", 404, "message_not_found");
        if (!threadId) threadId = msg.thread_id || d.message_id;
      }
      const newId = uid(), t = nowISO();
      await run(env, `INSERT INTO inbox_reminders (id, org_id, thread_id, message_id, user_id, title, note,
        due_at, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?, 'open', ?,?)`,
        newId, orgId, threadId, d.message_id || null, auth.user_id || null,
        cleanText(d.title, 200) || "Follow up", cleanText(d.note, 2000) || null,
        new Date(remindAt).toISOString(), t, t);
      if (deps.logActivity) await deps.logActivity(env, orgId, "reminder_created", "inbox_reminder", newId,
        "Reminder set for " + new Date(remindAt).toISOString()).catch(() => {});
      return json(presentReminder(await one(env, `SELECT * FROM inbox_reminders WHERE id=? AND org_id=?`, newId, orgId)), 201);
    }
    if (part === "snooze" && method === "POST") {
      const d = await bodyJSON(req);
      const until = d.snoozed_until || d.remind_at || d.due_at;
      if (!until || !Number.isFinite(toTime(until)))
        return failCode("A valid snoozed_until time is required.", 400, "invalid_snooze_time");
      if (!d.thread_id && !d.message_id)
        return failCode("Give a thread_id or a message_id to snooze.", 400, "missing_thread");
      const untilIso = new Date(until).toISOString();
      let snoozed = null;
      if (d.thread_id) {
        const thread = await safeOne(env, `SELECT id FROM threads WHERE id=? AND org_id=?`, d.thread_id, orgId);
        if (!thread) return failCode("Thread not found in this workspace.", 404, "thread_not_found");
        await run(env, `UPDATE threads SET snoozed_until=?, updated_at=? WHERE id=? AND org_id=?`,
          untilIso, nowISO(), d.thread_id, orgId);
        snoozed = { thread_id: d.thread_id, snoozed_until: untilIso };
      }
      if (d.message_id) {
        const msg = await safeOne(env, `SELECT id, thread_id FROM inbox_messages WHERE id=? AND org_id=?`,
          d.message_id, orgId);
        if (!msg) return failCode("Message not found in this workspace.", 404, "message_not_found");
        await run(env, `UPDATE inbox_messages SET snoozed_until=? WHERE id=? AND org_id=?`,
          untilIso, d.message_id, orgId).catch(() => {});
        snoozed = { ...(snoozed || {}), message_id: d.message_id,
          thread_id: (snoozed && snoozed.thread_id) || msg.thread_id || null, snoozed_until: untilIso };
      }
      let reminder = null;
      if (d.remind) {
        const newId = uid(), t = nowISO();
        await run(env, `INSERT INTO inbox_reminders (id, org_id, thread_id, message_id, user_id, title, note,
          due_at, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?, 'open', ?,?)`,
          newId, orgId, snoozed.thread_id || d.message_id, d.message_id || null, auth.user_id || null,
          cleanText(d.title, 200) || "Follow up", cleanText(d.note, 2000) || null, untilIso, t, t);
        reminder = presentReminder(await one(env, `SELECT * FROM inbox_reminders WHERE id=?`, newId));
      }
      return json({ snoozed, reminder });
    }
    if (part === "reminders" && id && !sub && method === "GET") {
      const row = await safeOne(env, `SELECT * FROM inbox_reminders WHERE id=? AND org_id=?`, id, orgId);
      return row ? json(presentReminder(row)) : failCode("Reminder not found.", 404, "not_found");
    }
    if (part === "reminders" && id && !sub && (method === "PATCH" || method === "PUT")) {
      const row = await safeOne(env, `SELECT * FROM inbox_reminders WHERE id=? AND org_id=?`, id, orgId);
      if (!row) return failCode("Reminder not found.", 404, "not_found");
      const d = await bodyJSON(req);
      const sets = [], vals = [];
      if (d.title !== undefined) { sets.push("title=?"); vals.push(cleanText(d.title, 200) || "Follow up"); }
      if (d.note !== undefined) { sets.push("note=?"); vals.push(cleanText(d.note, 2000) || null); }
      const remindAt = d.remind_at || d.due_at;
      if (remindAt !== undefined) {
        if (!Number.isFinite(toTime(remindAt))) return failCode("A valid remind_at time is required.", 400, "invalid_remind_at");
        sets.push("due_at=?", "notification_sent_at=NULL", "notification_id=NULL", "status='open'");
        vals.push(new Date(remindAt).toISOString());
      }
      if (!sets.length) return failCode("Nothing to update.", 400, "nothing_to_update");
      sets.push("updated_at=?"); vals.push(nowISO(), id, orgId);
      await run(env, `UPDATE inbox_reminders SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      return json(presentReminder(await one(env, `SELECT * FROM inbox_reminders WHERE id=? AND org_id=?`, id, orgId)));
    }
    if (part === "reminders" && id && !sub && method === "DELETE") {
      const row = await safeOne(env, `SELECT id FROM inbox_reminders WHERE id=? AND org_id=?`, id, orgId);
      if (!row) return failCode("Reminder not found.", 404, "not_found");
      await run(env, `DELETE FROM inbox_reminders WHERE id=? AND org_id=?`, id, orgId);
      return json({ deleted: true });
    }
    if (part === "reminders" && id && ["complete", "dismiss", "snooze"].includes(sub) && method === "POST") {
      const row = await safeOne(env, `SELECT * FROM inbox_reminders WHERE id=? AND org_id=?`, id, orgId);
      if (!row) return failCode("Reminder not found.", 404, "not_found");
      const d = await bodyJSON(req).catch(() => ({}));
      const t = nowISO();
      if (sub === "complete") {
        if (row.status === "dismissed") return failCode("This reminder was already dismissed.", 409, "already_dismissed");
        await run(env, `UPDATE inbox_reminders SET status='completed', completed_at=?, updated_at=? WHERE id=? AND org_id=?`,
          t, t, id, orgId);
      } else if (sub === "dismiss") {
        if (row.status === "completed") return failCode("This reminder was already completed.", 409, "already_completed");
        await run(env, `UPDATE inbox_reminders SET status='dismissed', dismissed_at=?, updated_at=? WHERE id=? AND org_id=?`,
          t, t, id, orgId);
      } else {
        const until = d.snoozed_until || d.remind_at || d.due_at
          || new Date(Date.now() + 86400000).toISOString();
        if (!Number.isFinite(toTime(until))) return failCode("A valid snooze time is required.", 400, "invalid_snooze_time");
        const untilIso = new Date(until).toISOString();
        await run(env, `UPDATE inbox_reminders SET status='open', due_at=?, notification_sent_at=NULL,
          notification_id=NULL, updated_at=? WHERE id=? AND org_id=?`, untilIso, t, id, orgId);
        if (row.thread_id) await run(env, `UPDATE threads SET snoozed_until=?, updated_at=? WHERE id=? AND org_id=?`,
          untilIso, t, row.thread_id, orgId).catch(() => {});
      }
      return json(presentReminder(await one(env, `SELECT * FROM inbox_reminders WHERE id=? AND org_id=?`, id, orgId)));
    }

    // ---- Item 2: multi-channel sequence plans ----
    if (part === "channels" && method === "GET") {
      return json({ channels: await channelStatus(env, orgId),
        note: "LinkedIn-style steps are always manual tasks. SMS and call steps need your own Twilio account and still pass Dialer consent checks before anything is sent." });
    }
    if (part === "multichannel" && id === "executions" && method === "GET") {
      const planId = url.searchParams.get("plan_id");
      const rows = planId
        ? await safeAll(env, `SELECT * FROM mc_executions WHERE org_id=? AND plan_id=? ORDER BY created_at DESC LIMIT 200`, orgId, planId)
        : await safeAll(env, `SELECT * FROM mc_executions WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, orgId);
      return json({ executions: rows });
    }
    if (part === "multichannel" && id === "plans" && !sub && method === "GET") {
      const plans = await safeAll(env, `SELECT * FROM mc_plans WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, orgId);
      const out = [];
      for (const p of plans) {
        const steps = await safeAll(env,
          `SELECT * FROM mc_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC, created_at ASC`, orgId, p.id);
        out.push(presentPlan(p, steps.map(presentStep)));
      }
      return json({ plans: out, channels: await channelStatus(env, orgId) });
    }
    if (part === "multichannel" && id === "plans" && !sub && method === "POST") {
      const d = await bodyJSON(req);
      const name = cleanText(d.name, 200);
      if (!name) return failCode("Give the multi-channel plan a name.", 400, "name_required");
      if (d.campaign_id && !(await campaignExists(env, orgId, d.campaign_id)))
        return failCode("Campaign not found in this workspace.", 404, "campaign_not_found");
      const stepsIn = Array.isArray(d.steps) ? d.steps.slice(0, 50) : [];
      for (const s of stepsIn) {
        if (!CHANNELS.includes(String(s.channel || "")))
          return failCode("Step channel must be email, sms, call or linkedin.", 400, "invalid_channel");
      }
      const planId = uid(), t = nowISO();
      await run(env, `INSERT INTO mc_plans (id, org_id, campaign_id, name, status, created_by, created_at, updated_at)
        VALUES (?,?,?,?, 'draft', ?,?,?)`, planId, orgId, d.campaign_id || null, name, auth.user_id || null, t, t);
      let order = 1;
      for (const s of stepsIn) {
        await run(env, `INSERT INTO mc_steps (id, org_id, plan_id, channel, step_order, delay_days, title, body, config, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`, uid(), orgId, planId, s.channel,
          cleanInt(s.step_order, order) || order, Math.max(0, Number(s.delay_days) || 0),
          cleanText(s.title, 300) || null, cleanText(s.body, 5000) || null,
          JSON.stringify(s.config || {}), t, t);
        order++;
      }
      const plan = await one(env, `SELECT * FROM mc_plans WHERE id=? AND org_id=?`, planId, orgId);
      const steps = await safeAll(env, `SELECT * FROM mc_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC`, orgId, planId);
      return json(presentPlan(plan, steps.map(presentStep)), 201);
    }
    if (part === "multichannel" && id === "plans" && sub && !subId && method === "GET") {
      const plan = await safeOne(env, `SELECT * FROM mc_plans WHERE id=? AND org_id=?`, sub, orgId);
      if (!plan) return failCode("Plan not found.", 404, "not_found");
      const steps = await safeAll(env, `SELECT * FROM mc_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC`, orgId, sub);
      return json(presentPlan(plan, steps.map(presentStep)));
    }
    if (part === "multichannel" && id === "plans" && sub && !subId && (method === "PATCH" || method === "PUT")) {
      const plan = await safeOne(env, `SELECT * FROM mc_plans WHERE id=? AND org_id=?`, sub, orgId);
      if (!plan) return failCode("Plan not found.", 404, "not_found");
      const d = await bodyJSON(req);
      const sets = [], vals = [];
      if (d.name !== undefined) {
        if (!cleanText(d.name, 200)) return failCode("Give the plan a name.", 400, "name_required");
        sets.push("name=?"); vals.push(cleanText(d.name, 200));
      }
      if (d.campaign_id !== undefined) {
        if (d.campaign_id && !(await campaignExists(env, orgId, d.campaign_id)))
          return failCode("Campaign not found in this workspace.", 404, "campaign_not_found");
        sets.push("campaign_id=?"); vals.push(d.campaign_id || null);
      }
      if (d.status !== undefined) {
        if (!["draft", "active", "paused", "archived"].includes(String(d.status)))
          return failCode("Plan status must be draft, active, paused or archived.", 400, "invalid_status");
        sets.push("status=?"); vals.push(String(d.status));
      }
      if (!sets.length) return failCode("Nothing to update.", 400, "nothing_to_update");
      sets.push("updated_at=?"); vals.push(nowISO(), sub, orgId);
      await run(env, `UPDATE mc_plans SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      return json(await one(env, `SELECT * FROM mc_plans WHERE id=? AND org_id=?`, sub, orgId));
    }
    if (part === "multichannel" && id === "plans" && sub && !subId && method === "DELETE") {
      const plan = await safeOne(env, `SELECT id FROM mc_plans WHERE id=? AND org_id=?`, sub, orgId);
      if (!plan) return failCode("Plan not found.", 404, "not_found");
      await run(env, `DELETE FROM mc_steps WHERE org_id=? AND plan_id=?`, orgId, sub);
      await run(env, `DELETE FROM mc_plans WHERE id=? AND org_id=?`, sub, orgId);
      return json({ deleted: true });
    }
    if (part === "multichannel" && id === "plans" && sub && seg[5] === "steps" && !seg[6] && method === "POST") {
      const plan = await safeOne(env, `SELECT * FROM mc_plans WHERE id=? AND org_id=?`, sub, orgId);
      if (!plan) return failCode("Plan not found.", 404, "not_found");
      const d = await bodyJSON(req);
      if (!CHANNELS.includes(String(d.channel || "")))
        return failCode("Step channel must be email, sms, call or linkedin.", 400, "invalid_channel");
      const existing = await safeAll(env, `SELECT step_order FROM mc_steps WHERE org_id=? AND plan_id=?`, orgId, sub);
      const nextOrder = existing.reduce((m, s) => Math.max(m, Number(s.step_order) || 0), 0) + 1;
      const stepId = uid(), t = nowISO();
      await run(env, `INSERT INTO mc_steps (id, org_id, plan_id, channel, step_order, delay_days, title, body, config, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`, stepId, orgId, sub, d.channel,
        cleanInt(d.step_order, nextOrder) || nextOrder, Math.max(0, Number(d.delay_days) || 0),
        cleanText(d.title, 300) || null, cleanText(d.body, 5000) || null,
        JSON.stringify(d.config || {}), t, t);
      return json(presentStep(await one(env, `SELECT * FROM mc_steps WHERE id=? AND org_id=?`, stepId, orgId)), 201);
    }
    if (part === "multichannel" && id === "plans" && sub && seg[5] === "steps" && seg[6] && method === "DELETE") {
      const step = await safeOne(env, `SELECT id FROM mc_steps WHERE id=? AND org_id=? AND plan_id=?`, seg[6], orgId, sub);
      if (!step) return failCode("Step not found.", 404, "not_found");
      await run(env, `DELETE FROM mc_steps WHERE id=? AND org_id=?`, seg[6], orgId);
      return json({ deleted: true });
    }
    if (part === "multichannel" && id === "plans" && sub && seg[5] === "simulate" && method === "POST") {
      const plan = await safeOne(env, `SELECT * FROM mc_plans WHERE id=? AND org_id=?`, sub, orgId);
      if (!plan) return failCode("Plan not found.", 404, "not_found");
      const d = await bodyJSON(req).catch(() => ({}));
      const steps = await safeAll(env,
        `SELECT * FROM mc_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC, created_at ASC`, orgId, sub);
      if (!steps.length) return failCode("Add at least one step before simulating this plan.", 400, "no_steps");
      const availability = await channelStatus(env, orgId);
      const executions = [];
      for (const step of steps) {
        const decision = planStepExecution(step, availability);
        let taskId = null;
        if (decision.status === "manual_task") {
          // Real manual task for a person. No LinkedIn automation.
          taskId = uid();
          const t = nowISO();
          const inserted = await run(env, `INSERT INTO manual_tasks (id, org_id, campaign_id, step_id, contact_id,
            title, description, action_type, status, assignee_id, due_at, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?, 'open', ?,?,?,?)`, taskId, orgId, plan.campaign_id || null, null,
            d.contact_id || null, step.title || "LinkedIn-style outreach task",
            (step.body || "Complete this outreach step manually, then mark the task done.")
              + " Warmbly does not automate LinkedIn actions.",
            "linkedin_manual", auth.user_id || null,
            new Date(Date.now() + (Number(step.delay_days) || 0) * 86400000).toISOString(), t, t)
            .then(() => true).catch(() => false);
          if (!inserted) taskId = null;
        }
        const execId = uid(), t = nowISO();
        await run(env, `INSERT INTO mc_executions (id, org_id, plan_id, step_id, channel, contact_id, status, detail, task_id, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`, execId, orgId, sub, step.id, step.channel,
          d.contact_id || null, decision.status, decision.detail, taskId, t);
        executions.push({ id: execId, plan_id: sub, step_id: step.id, channel: step.channel,
          step_order: step.step_order, title: step.title, status: decision.status,
          detail: decision.detail, task_id: taskId, created_at: t });
      }
      return json({ plan_id: sub, simulated: true, sent_anything: false, executions,
        channels: availability,
        note: "Simulation only. Nothing was sent and no charge was made. LinkedIn-style steps became manual tasks for a person." });
    }

    // ---- Item 3: sending identity isolation and dedicated IP position ----
    if (part === "sending-identity" && method === "GET") {
      const workspaces = await accessibleWorkspaces(env, auth);
      const domainOwners = new Map();
      const perWorkspace = [];
      for (const ws of workspaces) {
        const mbs = await safeAll(env, `SELECT email, status, provider FROM mailboxes WHERE org_id=?`, ws.id);
        const domains = [...new Set(mbs.map((m) => domainOf(m.email)).filter(Boolean))].sort();
        for (const domain of domains) {
          if (!domainOwners.has(domain)) domainOwners.set(domain, []);
          domainOwners.get(domain).push(ws.name);
        }
        const tracking = await safeAll(env,
          `SELECT hostname, status, is_default FROM tracking_domains WHERE org_id=?`, ws.id);
        perWorkspace.push({ workspace_id: ws.id, workspace_name: ws.name, role: ws.role,
          mailbox_count: mbs.length,
          connected_mailbox_count: mbs.filter((m) => ["connected", "active"].includes(String(m.status || ""))).length,
          sending_domains: domains,
          providers: [...new Set(mbs.map((m) => m.provider).filter(Boolean))].sort(),
          tracking_domains: tracking.map((t) => ({ hostname: t.hostname, status: t.status, is_default: !!t.is_default })),
          verified_tracking_domain_count: tracking.filter((t) => t.status === "verified").length });
      }
      let mailboxes = await safeAll(env,
        `SELECT m.*, td.hostname AS tracking_hostname, td.status AS tracking_status
         FROM mailboxes m LEFT JOIN tracking_domains td ON td.id=m.tracking_domain_id
         WHERE m.org_id=? ORDER BY m.email ASC`, orgId);
      if (!mailboxes.length) {
        mailboxes = await safeAll(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY email ASC`, orgId);
      }
      const vitals = await safeAll(env, `SELECT * FROM domain_vitals WHERE org_id=?`, orgId);
      const vitalsByDomain = new Map(vitals.map((v) => [String(v.domain || "").toLowerCase(), v]));
      const authFor = (domain) => {
        const v = vitalsByDomain.get(domain);
        if (!v) return { status: "unknown", spf: null, dkim: null, dmarc: null, checked_at: null,
          note: "No domain authentication check has run for this domain yet." };
        const checks = parseJSON(v.checks, {});
        const flag = (x) => {
          if (x == null) return null;
          if (typeof x === "boolean") return x;
          if (typeof x === "object") return !!(x.present && x.valid !== false);
          return !!x;
        };
        const spf = flag(checks.spf), dkim = flag(checks.dkim), dmarc = flag(checks.dmarc);
        const known = [spf, dkim, dmarc].filter((x) => x !== null);
        return { status: v.status || (known.length && known.every(Boolean) ? "healthy" : "warning"),
          score: v.score == null ? null : Number(v.score), spf, dkim, dmarc,
          checked_at: v.checked_at || null,
          note: "From the latest domain vitals check." };
      };
      const mailboxHealth = mailboxes.map((m) => {
        const domain = domainOf(m.email);
        return { mailbox_id: m.id, email: m.email, domain, provider: m.provider || null,
          transport: m.transport || null, status: m.status || null,
          daily_cap: m.daily_cap == null ? null : Number(m.daily_cap),
          tracking_domain: m.tracking_hostname || null,
          tracking_domain_status: m.tracking_status || null,
          authentication: authFor(domain), ...mailboxHealthRates(m) };
      });
      const sharedDomains = [...domainOwners.entries()]
        .filter(([, owners]) => owners.length > 1)
        .map(([domain, owners]) => ({ domain, workspaces: owners }));
      const current = perWorkspace.find((w) => w.workspace_id === orgId) || null;
      const findings = [];
      if (sharedDomains.length) findings.push("Some sending domains are used by more than one workspace, so their reputation is shared: "
        + sharedDomains.map((s) => s.domain).join(", ") + ".");
      else findings.push("No sending domain is shared across the workspaces you can see, so domain reputation stays isolated per workspace.");
      if (current && current.verified_tracking_domain_count === 0)
        findings.push("This workspace has no verified dedicated tracking domain yet. Add one under Tracking Domains so open and click links use your own hostname.");
      else if (current) findings.push("This workspace has " + current.verified_tracking_domain_count
        + " verified dedicated tracking domain" + (current.verified_tracking_domain_count === 1 ? "" : "s") + ".");
      const disconnected = mailboxHealth.filter((m) => !["connected", "active"].includes(String(m.status || ""))).length;
      if (disconnected) findings.push(disconnected + " mailbox" + (disconnected === 1 ? " is" : "es are")
        + " not connected and cannot send until reconnected.");
      return json({ dedicated_ip: dedicatedIpPosition(), current_workspace: current,
        per_workspace: perWorkspace, mailbox_health: mailboxHealth,
        shared_sending_domains: sharedDomains, isolation_findings: findings });
    }
    if (part === "dedicated-ip" && !id && method === "GET") {
      return json(dedicatedIpPosition());
    }
    if (part === "dedicated-ip" && id === "plans" && !sub && method === "GET") {
      const plans = await safeAll(env,
        `SELECT * FROM dedicated_ip_plans WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgId);
      return json({ plans, position: dedicatedIpPosition() });
    }
    if (part === "dedicated-ip" && id === "plans" && !sub && method === "POST") {
      const d = await bodyJSON(req);
      const name = cleanText(d.name, 200);
      if (!name) return failCode("Give the dedicated IP plan a name.", 400, "name_required");
      const planId = uid(), t = nowISO();
      await run(env, `INSERT INTO dedicated_ip_plans (id, org_id, name, monthly_volume, sending_domains_count,
        ips_requested, provider_preference, notes, status, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?, 'draft', ?,?,?)`, planId, orgId, name,
        cleanInt(d.monthly_volume), cleanInt(d.sending_domains_count),
        Math.max(1, cleanInt(d.ips_requested, 1)), cleanText(d.provider_preference, 200) || null,
        cleanText(d.notes, 2000) || null, auth.user_id || null, t, t);
      const plan = await one(env, `SELECT * FROM dedicated_ip_plans WHERE id=? AND org_id=?`, planId, orgId);
      return json({ plan, position: dedicatedIpPosition(),
        note: "Saved as a scoped plan only. No IP was rented, no charge was made, and dedicated sending IPs are not available until outside mail infrastructure is in place." }, 201);
    }
    if (part === "dedicated-ip" && id === "plans" && sub && method === "DELETE") {
      const plan = await safeOne(env, `SELECT id FROM dedicated_ip_plans WHERE id=? AND org_id=?`, sub, orgId);
      if (!plan) return failCode("Plan not found.", 404, "not_found");
      await run(env, `DELETE FROM dedicated_ip_plans WHERE id=? AND org_id=?`, sub, orgId);
      return json({ deleted: true });
    }

    // ---- Item 6: account-wide global analytics ----
    if (part === "global-analytics" && method === "GET") {
      const daysRaw = parseInt(url.searchParams.get("days") || "30", 10);
      const days = Number.isFinite(daysRaw) ? Math.min(365, Math.max(1, daysRaw)) : 30;
      const toParam = url.searchParams.get("to");
      const fromParam = url.searchParams.get("from");
      const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
      if ((toParam && !dateOk(toParam)) || (fromParam && !dateOk(fromParam)))
        return failCode("Dates must look like 2027-01-31.", 400, "invalid_date_range");
      const to = toParam || nowISO().slice(0, 10);
      const from = fromParam
        || new Date(Date.parse(to + "T00:00:00Z") - (days - 1) * 86400000).toISOString().slice(0, 10);
      if (from > to) return failCode("The start date must be on or before the end date.", 400, "invalid_date_range");
      const workspaces = await accessibleWorkspaces(env, auth);
      const ids = workspaces.map((w) => w.id);
      const campaigns = ids.length ? await safeAll(env,
        `SELECT id, org_id, name, status FROM campaigns WHERE org_id IN (${marks(ids)})`, ...ids) : [];
      const sends = ids.length ? await safeAll(env,
        `SELECT id, org_id, campaign_id, status FROM scheduled_sends
         WHERE org_id IN (${marks(ids)}) AND substr(COALESCE(sent_at, scheduled_at, created_at),1,10) BETWEEN ? AND ?`,
        ...ids, from, to) : [];
      const events = ids.length ? await safeAll(env,
        `SELECT org_id, campaign_id, contact_id, send_id, event_type FROM tracking_events
         WHERE org_id IN (${marks(ids)}) AND substr(created_at,1,10) BETWEEN ? AND ?`,
        ...ids, from, to) : [];
      const inbox = ids.length ? await safeAll(env,
        `SELECT org_id, campaign_id, classification, direction FROM inbox_messages
         WHERE org_id IN (${marks(ids)}) AND substr(received_at,1,10) BETWEEN ? AND ?`,
        ...ids, from, to) : [];
      const rollup = aggregateGlobalAnalytics({ workspaces, campaigns, sends, events, inbox });
      return json({ from, to, days, scope: auth.role === "client" ? "own_workspace" : "all_accessible_workspaces",
        workspaces: workspaces.map((w) => ({ workspace_id: w.id, workspace_name: w.name, role: w.role, source: w.source })),
        ...rollup,
        note: "Totals cover only workspaces you belong to or own as an agency. Other workspaces on this instance are never included." });
    }

    // ---- Item 10: calendar freeze windows ----
    if (part === "freeze-windows" && id === "active" && method === "GET") {
      const campaignId = url.searchParams.get("campaign_id") || null;
      const atParam = url.searchParams.get("at");
      if (atParam && !Number.isFinite(toTime(atParam)))
        return failCode("The at time is not a valid date.", 400, "invalid_at");
      const at = atParam ? new Date(atParam).toISOString() : nowISO();
      const rows = await safeAll(env,
        `SELECT * FROM freeze_windows WHERE org_id=? AND enabled=1 ORDER BY starts_at ASC`, orgId);
      const result = activeFreeze(rows, at, campaignId);
      const upcoming = rows.filter((w) => toTime(w.starts_at) > toTime(at)
        && (w.scope !== "campaign" || (campaignId && String(w.campaign_id) === String(campaignId))));
      return json({ frozen: result.frozen, at, campaign_id: campaignId, resume_at: result.resume_at,
        active: result.active.map((w) => presentFreeze(w, at)),
        upcoming: upcoming.map((w) => presentFreeze(w, at)),
        note: result.frozen
          ? "Sending is paused by a freeze window and resumes on its own at " + result.resume_at + "."
          : "No freeze window is active, so sending can run on its normal schedule." });
    }
    if (part === "freeze-windows" && !id && method === "GET") {
      const rows = await safeAll(env,
        `SELECT * FROM freeze_windows WHERE org_id=? ORDER BY starts_at DESC LIMIT 200`, orgId);
      const check = await isSendingFrozen(env, orgId, url.searchParams.get("campaign_id") || null);
      return json({ freeze_windows: rows.map((w) => presentFreeze(w)), currently_frozen: check });
    }
    if (part === "freeze-windows" && !id && method === "POST") {
      const d = await bodyJSON(req);
      const name = cleanText(d.name, 200);
      if (!name) return failCode("Give the freeze window a name, such as Winter holidays.", 400, "name_required");
      const scope = String(d.scope || (d.campaign_id ? "campaign" : "workspace"));
      if (!["workspace", "campaign"].includes(scope))
        return failCode("Freeze scope must be workspace or campaign.", 400, "invalid_scope");
      if (scope === "campaign" && !d.campaign_id)
        return failCode("A campaign freeze needs a campaign_id.", 400, "campaign_required");
      if (scope === "campaign" && !(await campaignExists(env, orgId, d.campaign_id)))
        return failCode("Campaign not found in this workspace.", 404, "campaign_not_found");
      const startsAt = d.starts_at || d.start_at, endsAt = d.ends_at || d.end_at;
      if (!Number.isFinite(toTime(startsAt)) || !Number.isFinite(toTime(endsAt)))
        return failCode("Give valid starts_at and ends_at times.", 400, "invalid_window");
      if (toTime(endsAt) <= toTime(startsAt))
        return failCode("The freeze must end after it starts.", 400, "invalid_window");
      const windowId = uid(), t = nowISO();
      await run(env, `INSERT INTO freeze_windows (id, org_id, scope, campaign_id, name, reason, starts_at, ends_at,
        timezone, enabled, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)`,
        windowId, orgId, scope, scope === "campaign" ? d.campaign_id : null, name,
        cleanText(d.reason, 1000) || null, new Date(startsAt).toISOString(), new Date(endsAt).toISOString(),
        cleanText(d.timezone, 100) || null, auth.user_id || null, t, t);
      return json(presentFreeze(await one(env, `SELECT * FROM freeze_windows WHERE id=? AND org_id=?`, windowId, orgId)), 201);
    }
    if (part === "freeze-windows" && id && (method === "PATCH" || method === "PUT")) {
      const row = await safeOne(env, `SELECT * FROM freeze_windows WHERE id=? AND org_id=?`, id, orgId);
      if (!row) return failCode("Freeze window not found.", 404, "not_found");
      const d = await bodyJSON(req);
      const startIn = d.starts_at || d.start_at, endIn = d.ends_at || d.end_at;
      if ((startIn && !Number.isFinite(toTime(startIn))) || (endIn && !Number.isFinite(toTime(endIn))))
        return failCode("Give valid starts_at and ends_at times.", 400, "invalid_window");
      const merged = { ...row,
        name: d.name !== undefined ? cleanText(d.name, 200) : row.name,
        reason: d.reason !== undefined ? (cleanText(d.reason, 1000) || null) : row.reason,
        starts_at: startIn ? new Date(startIn).toISOString() : row.starts_at,
        ends_at: endIn ? new Date(endIn).toISOString() : row.ends_at,
        enabled: d.enabled !== undefined ? (d.enabled ? 1 : 0) : row.enabled };
      if (!merged.name) return failCode("Give the freeze window a name.", 400, "name_required");
      if (!Number.isFinite(toTime(merged.starts_at)) || !Number.isFinite(toTime(merged.ends_at))
        || toTime(merged.ends_at) <= toTime(merged.starts_at))
        return failCode("The freeze must end after it starts.", 400, "invalid_window");
      await run(env, `UPDATE freeze_windows SET name=?, reason=?, starts_at=?, ends_at=?, enabled=?,
        start_notified_at=CASE WHEN starts_at<>? THEN NULL ELSE start_notified_at END,
        resume_notified_at=CASE WHEN ends_at<>? THEN NULL ELSE resume_notified_at END,
        updated_at=? WHERE id=? AND org_id=?`,
        merged.name, merged.reason, merged.starts_at, merged.ends_at, merged.enabled,
        merged.starts_at, merged.ends_at, nowISO(), id, orgId);
      return json(presentFreeze(await one(env, `SELECT * FROM freeze_windows WHERE id=? AND org_id=?`, id, orgId)));
    }
    if (part === "freeze-windows" && id && method === "DELETE") {
      const row = await safeOne(env, `SELECT id FROM freeze_windows WHERE id=? AND org_id=?`, id, orgId);
      if (!row) return failCode("Freeze window not found.", 404, "not_found");
      await run(env, `DELETE FROM freeze_windows WHERE id=? AND org_id=?`, id, orgId);
      return json({ deleted: true });
    }

    // ---- Item 11: conditional follow-up rules ----
    if (part === "conditional-rules" && id === "simulate" && method === "POST") {
      const d = await bodyJSON(req);
      const leadState = d.lead_state || d.leadState || {};
      let rules;
      if (Array.isArray(d.rules)) {
        rules = d.rules.slice(0, 100);
      } else {
        if (!d.campaign_id) return failCode("Give a campaign_id, or pass rules inline to simulate.", 400, "campaign_required");
        rules = await safeAll(env,
          `SELECT * FROM conditional_rules WHERE org_id=? AND campaign_id=? ORDER BY priority ASC, created_at ASC`,
          orgId, d.campaign_id);
        if (d.step_id) rules = rules.filter((r) => !r.step_id || String(r.step_id) === String(d.step_id));
      }
      const decision = evaluateConditionalRules(rules, leadState, d.at ? new Date(d.at) : new Date());
      return json({ decision, lead_state: leadState, rules_considered: rules.length,
        note: "Simulation only. No message was sent and no lead was moved." });
    }
    if (part === "conditional-rules" && !id && method === "GET") {
      const campaignId = url.searchParams.get("campaign_id");
      const rows = campaignId
        ? await safeAll(env, `SELECT * FROM conditional_rules WHERE org_id=? AND campaign_id=? ORDER BY priority ASC, created_at ASC LIMIT 200`, orgId, campaignId)
        : await safeAll(env, `SELECT * FROM conditional_rules WHERE org_id=? ORDER BY priority ASC, created_at ASC LIMIT 200`, orgId);
      return json({ rules: rows.map(presentRule), condition_types: CONDITION_TYPES, actions: CONDITIONAL_ACTIONS });
    }
    if (part === "conditional-rules" && !id && method === "POST") {
      const d = await bodyJSON(req);
      const name = cleanText(d.name, 200);
      if (!name) return failCode("Give the conditional rule a name.", 400, "name_required");
      if (!d.campaign_id) return failCode("Attach the rule to a campaign with campaign_id.", 400, "campaign_required");
      if (!(await campaignExists(env, orgId, d.campaign_id)))
        return failCode("Campaign not found in this workspace.", 404, "campaign_not_found");
      if (!CONDITION_TYPES.includes(String(d.condition_type || "")))
        return failCode("Condition must be opened, clicked, replied, no_reply, not_opened or not_clicked.", 400, "invalid_condition");
      if (!CONDITIONAL_ACTIONS.includes(String(d.action || "")))
        return failCode("Action must be send_variant, skip_step, move_to_subsequence, stop or continue.", 400, "invalid_action");
      if (d.action === "send_variant" && !d.target_step_id && !cleanText(d.variant_label, 200))
        return failCode("A send_variant rule needs a target_step_id or a variant_label.", 400, "variant_required");
      if (d.action === "move_to_subsequence" && !d.subsequence_campaign_id)
        return failCode("A move_to_subsequence rule needs a subsequence_campaign_id.", 400, "subsequence_required");
      if (d.subsequence_campaign_id && !(await campaignExists(env, orgId, d.subsequence_campaign_id)))
        return failCode("Subsequence campaign not found in this workspace.", 404, "campaign_not_found");
      const ruleId = uid(), t = nowISO();
      await run(env, `INSERT INTO conditional_rules (id, org_id, campaign_id, step_id, name, condition_type,
        wait_days, action, target_step_id, variant_label, subsequence_campaign_id, priority, enabled, config,
        created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ruleId, orgId, d.campaign_id, d.step_id || null, name, d.condition_type,
        Math.max(0, Number(d.wait_days) || 0), d.action, d.target_step_id || null,
        cleanText(d.variant_label, 200) || null, d.subsequence_campaign_id || null,
        Number.isFinite(Number(d.priority)) ? Number(d.priority) : 100,
        d.enabled === false ? 0 : 1, JSON.stringify(d.config || {}), auth.user_id || null, t, t);
      return json(presentRule(await one(env, `SELECT * FROM conditional_rules WHERE id=? AND org_id=?`, ruleId, orgId)), 201);
    }
    if (part === "conditional-rules" && id && (method === "PATCH" || method === "PUT")) {
      const row = await safeOne(env, `SELECT * FROM conditional_rules WHERE id=? AND org_id=?`, id, orgId);
      if (!row) return failCode("Conditional rule not found.", 404, "not_found");
      const d = await bodyJSON(req);
      const merged = { ...row,
        name: d.name !== undefined ? cleanText(d.name, 200) : row.name,
        condition_type: d.condition_type !== undefined ? String(d.condition_type) : row.condition_type,
        wait_days: d.wait_days !== undefined ? Math.max(0, Number(d.wait_days) || 0) : row.wait_days,
        action: d.action !== undefined ? String(d.action) : row.action,
        target_step_id: d.target_step_id !== undefined ? (d.target_step_id || null) : row.target_step_id,
        variant_label: d.variant_label !== undefined ? (cleanText(d.variant_label, 200) || null) : row.variant_label,
        subsequence_campaign_id: d.subsequence_campaign_id !== undefined
          ? (d.subsequence_campaign_id || null) : row.subsequence_campaign_id,
        step_id: d.step_id !== undefined ? (d.step_id || null) : row.step_id,
        priority: d.priority !== undefined && Number.isFinite(Number(d.priority)) ? Number(d.priority) : row.priority,
        enabled: d.enabled !== undefined ? (d.enabled ? 1 : 0) : row.enabled };
      if (!merged.name) return failCode("Give the conditional rule a name.", 400, "name_required");
      if (!CONDITION_TYPES.includes(merged.condition_type))
        return failCode("Condition must be opened, clicked, replied, no_reply, not_opened or not_clicked.", 400, "invalid_condition");
      if (!CONDITIONAL_ACTIONS.includes(merged.action))
        return failCode("Action must be send_variant, skip_step, move_to_subsequence, stop or continue.", 400, "invalid_action");
      if (merged.action === "send_variant" && !merged.target_step_id && !merged.variant_label)
        return failCode("A send_variant rule needs a target_step_id or a variant_label.", 400, "variant_required");
      if (merged.action === "move_to_subsequence" && !merged.subsequence_campaign_id)
        return failCode("A move_to_subsequence rule needs a subsequence_campaign_id.", 400, "subsequence_required");
      if (merged.subsequence_campaign_id && !(await campaignExists(env, orgId, merged.subsequence_campaign_id)))
        return failCode("Subsequence campaign not found in this workspace.", 404, "campaign_not_found");
      await run(env, `UPDATE conditional_rules SET name=?, condition_type=?, wait_days=?, action=?,
        target_step_id=?, variant_label=?, subsequence_campaign_id=?, step_id=?, priority=?, enabled=?, updated_at=?
        WHERE id=? AND org_id=?`, merged.name, merged.condition_type, merged.wait_days, merged.action,
        merged.target_step_id, merged.variant_label, merged.subsequence_campaign_id, merged.step_id,
        merged.priority, merged.enabled, nowISO(), id, orgId);
      return json(presentRule(await one(env, `SELECT * FROM conditional_rules WHERE id=? AND org_id=?`, id, orgId)));
    }
    if (part === "conditional-rules" && id && method === "DELETE") {
      const row = await safeOne(env, `SELECT id FROM conditional_rules WHERE id=? AND org_id=?`, id, orgId);
      if (!row) return failCode("Conditional rule not found.", 404, "not_found");
      await run(env, `DELETE FROM conditional_rules WHERE id=? AND org_id=?`, id, orgId);
      return json({ deleted: true });
    }

    return failCode("Not found.", 404, "not_found");
  }

  const ui = `<script>
function rpWrap() { return "overflow-wrap:anywhere;word-break:normal;white-space:normal"; }
function rpCard(title, note, body) {
  return '<div class="card" style="margin-bottom:18px;' + rpWrap() + '"><h2>' + esc(title) + "</h2>"
    + (note ? '<p class="muted">' + esc(note) + "</p>" : "") + body + "</div>";
}
function rpWhen(v) { return v ? String(v).replace("T", " ").slice(0, 16) : "Not set"; }
function rpErr(e) { toast(e && e.message ? e.message : "Something went wrong.", "error"); }
function rpCampaignOptions(campaigns, selected, blankLabel) {
  var html = blankLabel ? '<option value="">' + esc(blankLabel) + "</option>" : "";
  return html + (campaigns || []).map(function (c) {
    return '<option value="' + esc(c.id) + '"' + (c.id === selected ? " selected" : "") + ">"
      + esc(c.name || "Campaign") + "</option>";
  }).join("");
}
function rpCampaigns() {
  return safe(api("/api/campaigns"), []).then(function (r) {
    if (Array.isArray(r)) return r;
    return (r && (r.campaigns || r.data)) || [];
  });
}

// Item 1: reminders and snooze
function viewRoadmapReminders() {
  loading("Reminders");
  safe(api("/api/roadmap-plus/reminders?state=all"), { reminders: [], counts: {} }).then(function (r) {
    var rows = (r.reminders || []).map(function (x) {
      var open = x.state === "due" || x.state === "upcoming";
      return "<tr><td>" + esc(x.title || "Follow up")
        + (x.note ? '<div class="muted">' + esc(x.note) + "</div>" : "") + "</td><td>"
        + esc(rpWhen(x.due_at)) + "</td><td>"
        + badge(x.state, x.state === "due" ? "badge-amber" : x.state === "upcoming" ? "badge-blue" : "badge-gray")
        + '</td><td><div class="row" style="flex-wrap:wrap;gap:6px">'
        + (open ? '<button class="btn-ghost btn-sm" onclick="rpReminderAction(' + q(x.id) + ',' + q('complete') + ')">Complete</button>'
          + '<button class="btn-ghost btn-sm" onclick="rpReminderAction(' + q(x.id) + ',' + q('snooze') + ')">Snooze 1 day</button>'
          + '<button class="btn-ghost btn-sm" onclick="rpReminderAction(' + q(x.id) + ',' + q('dismiss') + ')">Dismiss</button>' : "")
        + '<button class="btn-danger btn-sm" onclick="rpDeleteReminder(' + q(x.id) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    var c = r.counts || {};
    shell(head("Reminders", "Scheduled follow-ups for inbox threads. Due reminders also appear in your notifications.")
      + rpCard("Your reminders",
          (c.due || 0) + " due, " + (c.upcoming || 0) + " upcoming, " + (c.completed || 0) + " completed.",
          rows.length ? table(["Reminder", "When", "State", "Action"], rows)
            : '<p class="muted">No reminders yet. Set one below, or use Remind me on a thread in the inbox.</p>')
      + rpCard("New reminder", "Paste a thread id from the inbox, or set reminders from the thread itself.",
          '<label>Thread id</label><input id="rp-rem-thread" placeholder="Thread id">'
          + '<label>Title</label><input id="rp-rem-title" placeholder="Follow up">'
          + '<label>Note</label><textarea id="rp-rem-note" rows="2"></textarea>'
          + '<label>Remind me at</label><input id="rp-rem-at" type="datetime-local">'
          + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
          + '<button class="btn" onclick="rpCreateReminder()">Set reminder</button></div>'));
  }).catch(function (e) { failView("Reminders", e); });
}
function rpReminderAction(id, action) {
  var body = action === "snooze" ? { snoozed_until: new Date(Date.now() + 86400000).toISOString() } : {};
  api("/api/roadmap-plus/reminders/" + encodeURIComponent(id) + "/" + action, { method: "POST", body: body })
    .then(function () { toast("Reminder updated.", "success"); render(); }).catch(rpErr);
}
function rpDeleteReminder(id) {
  api("/api/roadmap-plus/reminders/" + encodeURIComponent(id), { method: "DELETE" })
    .then(function () { toast("Reminder deleted.", "success"); render(); }).catch(rpErr);
}
function rpCreateReminder() {
  var at = document.getElementById("rp-rem-at").value;
  if (!at) { toast("Pick a reminder time.", "error"); return; }
  api("/api/roadmap-plus/reminders", { method: "POST", body: {
    thread_id: document.getElementById("rp-rem-thread").value.trim(),
    title: document.getElementById("rp-rem-title").value.trim() || "Follow up",
    note: document.getElementById("rp-rem-note").value.trim(),
    remind_at: new Date(at).toISOString() } })
    .then(function () { toast("Reminder set.", "success"); render(); }).catch(rpErr);
}

// Item 2: multi-channel sequence plans
function viewRoadmapMultichannel() {
  loading("Multi-channel sequences");
  Promise.all([safe(api("/api/roadmap-plus/multichannel/plans"), { plans: [], channels: [] }), rpCampaigns()])
    .then(function (r) {
      var data = r[0], campaigns = r[1];
      var channelRows = (data.channels || []).map(function (ch) {
        return "<tr><td>" + esc(ch.label) + "</td><td>"
          + badge(ch.status.replace(/_/g, " "), ch.can_automate ? "badge-blue" : "badge-amber")
          + "</td><td>" + esc(ch.reason) + "</td></tr>";
      });
      var planCards = (data.plans || []).map(function (p) {
        var steps = (p.steps || []).map(function (s) {
          return "<tr><td>" + esc(s.step_order) + "</td><td>" + esc(s.channel) + "</td><td>"
            + esc(s.title || "Step") + (s.body ? '<div class="muted">' + esc(s.body) + "</div>" : "")
            + "</td><td>" + esc(s.delay_days) + " days</td>"
            + '<td><button class="btn-danger btn-sm" onclick="rpDeleteStep(' + q(p.id) + "," + q(s.id) + ')">Remove</button></td></tr>';
        });
        return rpCard(p.name, "Status: " + p.status + ". Simulating sends nothing. LinkedIn-style steps become manual tasks for a person.",
          (steps.length ? table(["Order", "Channel", "Step", "Delay", "Action"], steps)
            : '<p class="muted">No steps yet. Add the first step below.</p>')
          + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px;align-items:end">'
          + '<div><label>Channel</label><select id="rp-step-channel-' + esc(p.id) + '">'
          + '<option value="email">Email</option><option value="sms">SMS</option>'
          + '<option value="call">Call</option><option value="linkedin">LinkedIn-style task</option></select></div>'
          + '<div><label>Delay in days</label><input id="rp-step-delay-' + esc(p.id) + '" type="number" min="0" value="1"></div>'
          + '<div style="flex:1;min-width:180px"><label>Step title</label><input id="rp-step-title-' + esc(p.id) + '" placeholder="What happens in this step"></div>'
          + '<button class="btn-ghost" onclick="rpAddStep(' + q(p.id) + ')">Add step</button></div>'
          + '<label>Step message or task notes</label><textarea id="rp-step-body-' + esc(p.id) + '" rows="2"></textarea>'
          + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
          + '<button class="btn" onclick="rpSimulatePlan(' + q(p.id) + ')">Simulate plan</button>'
          + '<button class="btn-danger" onclick="rpDeletePlan(' + q(p.id) + ')">Delete plan</button></div>'
          + '<div id="rp-sim-' + esc(p.id) + '" style="margin-top:12px;' + rpWrap() + '"></div>');
      }).join("");
      shell(head("Multi-channel sequences",
          "Plan email, SMS, call and LinkedIn-style steps in one sequence. Nothing here sends on its own.")
        + rpCard("Channel readiness",
            "SMS and calls need your own Twilio account and still pass consent checks in the Dialer. LinkedIn-style steps are always manual tasks.",
            table(["Channel", "Status", "What it needs"], channelRows))
        + rpCard("New plan", "",
            '<label>Plan name</label><input id="rp-plan-name" placeholder="Email, then text, then call">'
            + '<label>Campaign (optional)</label><select id="rp-plan-campaign">'
            + rpCampaignOptions(campaigns, "", "No campaign") + "</select>"
            + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
            + '<button class="btn" onclick="rpCreatePlan()">Create plan</button></div>')
        + planCards);
    }).catch(function (e) { failView("Multi-channel sequences", e); });
}
function rpCreatePlan() {
  api("/api/roadmap-plus/multichannel/plans", { method: "POST", body: {
    name: document.getElementById("rp-plan-name").value.trim(),
    campaign_id: document.getElementById("rp-plan-campaign").value || null } })
    .then(function () { toast("Plan created. Add steps to it below.", "success"); render(); }).catch(rpErr);
}
function rpAddStep(planId) {
  api("/api/roadmap-plus/multichannel/plans/" + encodeURIComponent(planId) + "/steps", { method: "POST", body: {
    channel: document.getElementById("rp-step-channel-" + planId).value,
    delay_days: Number(document.getElementById("rp-step-delay-" + planId).value) || 0,
    title: document.getElementById("rp-step-title-" + planId).value.trim(),
    body: document.getElementById("rp-step-body-" + planId).value.trim() } })
    .then(function () { toast("Step added.", "success"); render(); }).catch(rpErr);
}
function rpDeleteStep(planId, stepId) {
  api("/api/roadmap-plus/multichannel/plans/" + encodeURIComponent(planId) + "/steps/" + encodeURIComponent(stepId),
    { method: "DELETE" }).then(function () { render(); }).catch(rpErr);
}
function rpDeletePlan(planId) {
  api("/api/roadmap-plus/multichannel/plans/" + encodeURIComponent(planId), { method: "DELETE" })
    .then(function () { toast("Plan deleted.", "success"); render(); }).catch(rpErr);
}
function rpSimulatePlan(planId) {
  api("/api/roadmap-plus/multichannel/plans/" + encodeURIComponent(planId) + "/simulate",
    { method: "POST", body: {} }).then(function (r) {
      var el = document.getElementById("rp-sim-" + planId);
      if (!el) return;
      el.innerHTML = '<p class="muted">' + esc(r.note) + "</p>"
        + table(["Step", "Channel", "Result", "Detail"], (r.executions || []).map(function (x) {
            return "<tr><td>" + esc(x.step_order) + "</td><td>" + esc(x.channel) + "</td><td>"
              + badge(x.status.replace(/_/g, " "), "badge-gray") + "</td><td>" + esc(x.detail) + "</td></tr>";
          }));
    }).catch(rpErr);
}

// Item 11: conditional follow-up rules
function viewRoadmapConditional() {
  loading("Conditional follow-ups");
  Promise.all([safe(api("/api/roadmap-plus/conditional-rules"), { rules: [] }), rpCampaigns()])
    .then(function (r) {
      var rules = r[0].rules || [], campaigns = r[1];
      var campName = {};
      campaigns.forEach(function (c) { campName[c.id] = c.name; });
      var rows = rules.map(function (x) {
        return "<tr><td>" + esc(x.name) + "</td><td>" + esc(campName[x.campaign_id] || "Campaign")
          + "</td><td>If " + esc(x.condition_type.replace(/_/g, " ")) + " after " + esc(x.wait_days)
          + " days</td><td>" + esc(x.action.replace(/_/g, " "))
          + (x.variant_label ? " (" + esc(x.variant_label) + ")" : "") + "</td><td>"
          + badge(x.enabled ? "On" : "Off", x.enabled ? "badge-blue" : "badge-gray")
          + '</td><td><button class="btn-danger btn-sm" onclick="rpDeleteRule(' + q(x.id) + ')">Delete</button></td></tr>';
      });
      shell(head("Conditional follow-ups",
          "Branch the next step on what the lead did: opened, clicked, replied, or no reply after a wait.")
        + rpCard("Rules", "Rules run in priority order. The first matching rule wins.",
            rows.length ? table(["Rule", "Campaign", "Condition", "Action", "State", ""], rows)
              : '<p class="muted">No conditional rules yet.</p>')
        + rpCard("New rule", "",
            '<label>Rule name</label><input id="rp-rule-name" placeholder="No reply after 3 days, send variant B">'
            + '<label>Campaign</label><select id="rp-rule-campaign">' + rpCampaignOptions(campaigns, "", "") + "</select>"
            + '<label>Condition</label><select id="rp-rule-condition">'
            + '<option value="opened">Opened</option><option value="clicked">Clicked</option>'
            + '<option value="replied">Replied</option><option value="no_reply" selected>No reply</option>'
            + '<option value="not_opened">Not opened</option><option value="not_clicked">Not clicked</option></select>'
            + '<label>Wait in days</label><input id="rp-rule-wait" type="number" min="0" value="3">'
            + '<label>Action</label><select id="rp-rule-action">'
            + '<option value="send_variant">Send a variant</option><option value="skip_step">Skip the step</option>'
            + '<option value="move_to_subsequence">Move to a subsequence campaign</option>'
            + '<option value="stop">Stop the sequence</option><option value="continue">Continue as normal</option></select>'
            + '<label>Variant label (for send a variant)</label><input id="rp-rule-variant" placeholder="Variant B">'
            + '<label>Subsequence campaign (for move to subsequence)</label><select id="rp-rule-sub">'
            + rpCampaignOptions(campaigns, "", "None") + "</select>"
            + '<label>Priority (lower runs first)</label><input id="rp-rule-priority" type="number" value="100">'
            + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
            + '<button class="btn" onclick="rpCreateRule()">Create rule</button></div>')
        + rpCard("Try a lead state", "Simulation only. No message is sent and no lead is moved.",
            '<label>Campaign</label><select id="rp-sim-campaign">' + rpCampaignOptions(campaigns, "", "") + "</select>"
            + '<div class="row" style="flex-wrap:wrap;gap:14px;margin:10px 0">'
            + '<label><input type="checkbox" id="rp-sim-opened"> Opened</label>'
            + '<label><input type="checkbox" id="rp-sim-clicked"> Clicked</label>'
            + '<label><input type="checkbox" id="rp-sim-replied"> Replied</label></div>'
            + '<label>Days since the last send</label><input id="rp-sim-days" type="number" min="0" value="4">'
            + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
            + '<button class="btn-ghost" onclick="rpSimulateRules()">Simulate</button></div>'
            + '<p class="muted" id="rp-sim-result" style="margin-top:12px;' + rpWrap() + '"></p>'));
    }).catch(function (e) { failView("Conditional follow-ups", e); });
}
function rpCreateRule() {
  api("/api/roadmap-plus/conditional-rules", { method: "POST", body: {
    name: document.getElementById("rp-rule-name").value.trim(),
    campaign_id: document.getElementById("rp-rule-campaign").value,
    condition_type: document.getElementById("rp-rule-condition").value,
    wait_days: Number(document.getElementById("rp-rule-wait").value) || 0,
    action: document.getElementById("rp-rule-action").value,
    variant_label: document.getElementById("rp-rule-variant").value.trim() || null,
    subsequence_campaign_id: document.getElementById("rp-rule-sub").value || null,
    priority: Number(document.getElementById("rp-rule-priority").value) || 100 } })
    .then(function () { toast("Rule created.", "success"); render(); }).catch(rpErr);
}
function rpDeleteRule(id) {
  api("/api/roadmap-plus/conditional-rules/" + encodeURIComponent(id), { method: "DELETE" })
    .then(function () { render(); }).catch(rpErr);
}
function rpSimulateRules() {
  api("/api/roadmap-plus/conditional-rules/simulate", { method: "POST", body: {
    campaign_id: document.getElementById("rp-sim-campaign").value,
    lead_state: {
      opened: document.getElementById("rp-sim-opened").checked,
      clicked: document.getElementById("rp-sim-clicked").checked,
      replied: document.getElementById("rp-sim-replied").checked,
      days_since_last_send: Number(document.getElementById("rp-sim-days").value) || 0 } } })
    .then(function (r) {
      var d = r.decision || {};
      document.getElementById("rp-sim-result").textContent =
        "Decision: " + String(d.action || "continue").replace(/_/g, " ")
        + (d.rule_name ? " from rule " + d.rule_name : "") + ". " + (d.reason || "");
    }).catch(rpErr);
}

// Item 10: calendar freeze windows
function viewRoadmapFreeze() {
  loading("Sending freezes");
  Promise.all([
    safe(api("/api/roadmap-plus/freeze-windows"), { freeze_windows: [], currently_frozen: {} }),
    rpCampaigns()]).then(function (r) {
      var data = r[0], campaigns = r[1];
      var campName = {};
      campaigns.forEach(function (c) { campName[c.id] = c.name; });
      var rows = (data.freeze_windows || []).map(function (w) {
        return "<tr><td>" + esc(w.name) + (w.reason ? '<div class="muted">' + esc(w.reason) + "</div>" : "")
          + "</td><td>" + esc(w.scope === "campaign" ? (campName[w.campaign_id] || "One campaign") : "Whole workspace")
          + "</td><td>" + esc(rpWhen(w.starts_at)) + "</td><td>" + esc(rpWhen(w.ends_at)) + "</td><td>"
          + badge(w.active_now ? "Active now" : w.enabled ? "Scheduled" : "Off",
              w.active_now ? "badge-amber" : w.enabled ? "badge-blue" : "badge-gray")
          + '</td><td><div class="row" style="flex-wrap:wrap;gap:6px">'
          + '<button class="btn-ghost btn-sm" onclick="rpToggleFreeze(' + q(w.id) + "," + (w.enabled ? "false" : "true") + ')">'
          + (w.enabled ? "Switch off" : "Switch on") + "</button>"
          + '<button class="btn-danger btn-sm" onclick="rpDeleteFreeze(' + q(w.id) + ')">Delete</button>'
          + "</div></td></tr>";
      });
      var frozen = data.currently_frozen || {};
      shell(head("Sending freezes",
          "Pause campaign sending for holidays or quiet periods. Sending resumes on its own when the window ends.")
        + (frozen.frozen
            ? rpCard("Sending is paused right now",
                "A freeze window is active. Queued sending resumes at " + rpWhen(frozen.resume_at) + ".", "")
            : "")
        + rpCard("Freeze windows", "",
            rows.length ? table(["Name", "Applies to", "Starts", "Ends and resumes", "State", "Action"], rows)
              : '<p class="muted">No freeze windows yet.</p>')
        + rpCard("New freeze window", "",
            '<label>Name</label><input id="rp-freeze-name" placeholder="Winter holidays">'
            + '<label>Applies to</label><select id="rp-freeze-scope">'
            + '<option value="workspace">Whole workspace</option><option value="campaign">One campaign</option></select>'
            + '<label>Campaign (for one campaign)</label><select id="rp-freeze-campaign">'
            + rpCampaignOptions(campaigns, "", "None") + "</select>"
            + '<label>Starts</label><input id="rp-freeze-start" type="datetime-local">'
            + '<label>Ends, sending resumes</label><input id="rp-freeze-end" type="datetime-local">'
            + '<label>Reason</label><input id="rp-freeze-reason" placeholder="Office closed">'
            + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
            + '<button class="btn" onclick="rpCreateFreeze()">Create freeze window</button></div>'));
    }).catch(function (e) { failView("Sending freezes", e); });
}
function rpCreateFreeze() {
  var start = document.getElementById("rp-freeze-start").value;
  var end = document.getElementById("rp-freeze-end").value;
  if (!start || !end) { toast("Pick a start and an end time.", "error"); return; }
  api("/api/roadmap-plus/freeze-windows", { method: "POST", body: {
    name: document.getElementById("rp-freeze-name").value.trim(),
    scope: document.getElementById("rp-freeze-scope").value,
    campaign_id: document.getElementById("rp-freeze-campaign").value || null,
    starts_at: new Date(start).toISOString(), ends_at: new Date(end).toISOString(),
    reason: document.getElementById("rp-freeze-reason").value.trim() } })
    .then(function () { toast("Freeze window created.", "success"); render(); }).catch(rpErr);
}
function rpToggleFreeze(id, enabled) {
  api("/api/roadmap-plus/freeze-windows/" + encodeURIComponent(id),
    { method: "PATCH", body: { enabled: enabled } })
    .then(function () { render(); }).catch(rpErr);
}
function rpDeleteFreeze(id) {
  api("/api/roadmap-plus/freeze-windows/" + encodeURIComponent(id), { method: "DELETE" })
    .then(function () { render(); }).catch(rpErr);
}

// Item 6: account-wide global analytics
function viewRoadmapGlobalAnalytics() {
  loading("All workspaces analytics");
  var days = window._rpGlobalDays || 30;
  safe(api("/api/roadmap-plus/global-analytics?days=" + days), null).then(function (r) {
    if (!r) { failView("All workspaces analytics", new Error("Analytics could not be loaded.")); return; }
    var t = r.totals || {};
    var stats = [["Sent", t.sent], ["Open rate", (t.open_rate_pct || 0) + "%"],
      ["Click rate", (t.click_rate_pct || 0) + "%"], ["Replies", t.replies],
      ["Positive replies", t.positive_replies], ["Bounce rate", (t.bounce_rate_pct || 0) + "%"]]
      .map(function (s) {
        return '<div class="card" style="margin-bottom:0"><div class="stat-label">' + esc(s[0])
          + '</div><div class="stat-value">' + esc(s[1] == null ? 0 : s[1]) + "</div></div>";
      }).join("");
    var wsRows = (r.per_workspace || []).map(function (w) {
      return "<tr><td>" + esc(w.workspace_name) + "</td><td>" + esc(w.campaign_count) + "</td><td>"
        + esc(w.sent) + "</td><td>" + esc(w.open_rate_pct) + "%</td><td>" + esc(w.click_rate_pct)
        + "%</td><td>" + esc(w.replies) + "</td><td>" + esc(w.positive_replies) + "</td></tr>";
    });
    var campRows = (r.per_campaign || []).slice(0, 50).map(function (c) {
      return "<tr><td>" + esc(c.campaign_name) + "</td><td>" + esc(c.workspace_name) + "</td><td>"
        + esc(c.sent) + "</td><td>" + esc(c.open_rate_pct) + "%</td><td>" + esc(c.click_rate_pct)
        + "%</td><td>" + esc(c.replies) + "</td></tr>";
    });
    shell(head("All workspaces analytics",
        "One rollup across every workspace you belong to or own as an agency, from " + r.from + " to " + r.to + ".")
      + rpCard("Range", r.note || "",
          '<label>Last days</label><select id="rp-global-days" onchange="rpGlobalDays(this.value)">'
          + [7, 30, 90, 365].map(function (d) {
              return '<option value="' + d + '"' + (d === days ? " selected" : "") + ">" + d + " days</option>";
            }).join("") + "</select>")
      + '<div class="grid" style="margin-bottom:18px">' + stats + "</div>"
      + rpCard("By workspace", "", wsRows.length
          ? table(["Workspace", "Campaigns", "Sent", "Open rate", "Click rate", "Replies", "Positive"], wsRows)
          : '<p class="muted">No workspace activity in this range.</p>')
      + rpCard("By campaign", "", campRows.length
          ? table(["Campaign", "Workspace", "Sent", "Open rate", "Click rate", "Replies"], campRows)
          : '<p class="muted">No campaign activity in this range.</p>'));
  }).catch(function (e) { failView("All workspaces analytics", e); });
}
function rpGlobalDays(v) { window._rpGlobalDays = Number(v) || 30; render(); }

// Item 3: sending identity isolation and the dedicated IP position
function viewRoadmapSendingIdentity() {
  loading("Sending identity");
  Promise.all([
    safe(api("/api/roadmap-plus/sending-identity"), null),
    safe(api("/api/roadmap-plus/dedicated-ip/plans"), { plans: [] })]).then(function (r) {
      var data = r[0];
      if (!data) { failView("Sending identity", new Error("Sending identity could not be loaded.")); return; }
      var pos = data.dedicated_ip || {};
      var wsRows = (data.per_workspace || []).map(function (w) {
        return "<tr><td>" + esc(w.workspace_name) + "</td><td>" + esc(w.connected_mailbox_count)
          + " of " + esc(w.mailbox_count) + "</td><td>" + esc((w.sending_domains || []).join(", ") || "None")
          + "</td><td>" + esc((w.tracking_domains || []).map(function (t) {
              return t.hostname + " (" + t.status + ")"; }).join(", ") || "None")
          + "</td></tr>";
      });
      var mbRows = (data.mailbox_health || []).map(function (m) {
        var auth = m.authentication || {};
        return "<tr><td>" + esc(m.email) + "</td><td>" + esc(m.provider || "Unknown") + "</td><td>"
          + badge(m.status || "unknown", m.status === "connected" || m.status === "active" ? "badge-blue" : "badge-amber")
          + "</td><td>" + esc(m.health_score == null ? "Not scored" : m.health_score) + "</td><td>"
          + esc(m.bounce_rate_pct) + "%</td><td>" + esc(m.complaint_rate_pct) + "%</td><td>"
          + esc(m.tracking_domain ? m.tracking_domain + " (" + (m.tracking_domain_status || "unknown") + ")" : "None")
          + "</td><td>" + esc(auth.status || "unknown") + "</td></tr>";
      });
      var planRows = ((r[1] && r[1].plans) || []).map(function (p) {
        return "<tr><td>" + esc(p.name) + "</td><td>" + esc(p.monthly_volume) + "</td><td>"
          + esc(p.sending_domains_count) + "</td><td>" + esc(p.ips_requested) + "</td><td>"
          + badge(p.status, "badge-gray")
          + '</td><td><button class="btn-danger btn-sm" onclick="rpDeleteIpPlan(' + q(p.id) + ')">Delete</button></td></tr>';
      });
      shell(head("Sending identity",
          "How sending identity is isolated per workspace today, and the honest position on dedicated IPs.")
        + rpCard(pos.headline || "Dedicated sending IPs", pos.explanation || "",
            "<h3>What is real today</h3><ul>"
            + (pos.what_is_real_today || []).map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("")
            + "</ul><h3>What a true dedicated IP setup would need</h3>"
            + table(["Component", "Why", "Cost"], (pos.scoped_plan_components || []).map(function (c) {
                return "<tr><td>" + esc(c.component) + "</td><td>" + esc(c.why) + "</td><td>"
                  + esc(c.cost_note) + "</td></tr>";
              })))
        + rpCard("Isolation findings", "",
            "<ul>" + (data.isolation_findings || []).map(function (x) {
              return "<li>" + esc(x) + "</li>"; }).join("") + "</ul>")
        + rpCard("Per workspace", "", wsRows.length
            ? table(["Workspace", "Connected mailboxes", "Sending domains", "Tracking domains"], wsRows)
            : '<p class="muted">No workspaces to report.</p>')
        + rpCard("Mailbox health", "", mbRows.length
            ? table(["Mailbox", "Provider", "Status", "Health", "Bounce rate", "Complaint rate", "Tracking domain", "Authentication"], mbRows)
            : '<p class="muted">No mailboxes in this workspace yet.</p>')
        + rpCard("Scope a dedicated IP plan",
            "Saving a plan rents nothing and charges nothing. It records what outside infrastructure would need to be quoted.",
            '<label>Plan name</label><input id="rp-ip-name" placeholder="Dedicated IPs for main sending domain">'
            + '<label>Monthly volume</label><input id="rp-ip-volume" type="number" min="0" value="0">'
            + '<label>Sending domains</label><input id="rp-ip-domains" type="number" min="0" value="1">'
            + '<label>IP addresses requested</label><input id="rp-ip-count" type="number" min="1" value="1">'
            + '<label>Provider preference</label><input id="rp-ip-provider" placeholder="Optional">'
            + '<label>Notes</label><textarea id="rp-ip-notes" rows="2"></textarea>'
            + '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:12px">'
            + '<button class="btn" onclick="rpCreateIpPlan()">Save scoped plan</button></div>'
            + (planRows.length
                ? table(["Plan", "Monthly volume", "Domains", "IPs", "Status", ""], planRows) : "")));
    }).catch(function (e) { failView("Sending identity", e); });
}
function rpCreateIpPlan() {
  api("/api/roadmap-plus/dedicated-ip/plans", { method: "POST", body: {
    name: document.getElementById("rp-ip-name").value.trim(),
    monthly_volume: Number(document.getElementById("rp-ip-volume").value) || 0,
    sending_domains_count: Number(document.getElementById("rp-ip-domains").value) || 0,
    ips_requested: Number(document.getElementById("rp-ip-count").value) || 1,
    provider_preference: document.getElementById("rp-ip-provider").value.trim() || null,
    notes: document.getElementById("rp-ip-notes").value.trim() || null } })
    .then(function (r) { toast(r.note || "Plan saved.", "success"); render(); }).catch(rpErr);
}
function rpDeleteIpPlan(id) {
  api("/api/roadmap-plus/dedicated-ip/plans/" + encodeURIComponent(id), { method: "DELETE" })
    .then(function () { render(); }).catch(rpErr);
}

if (window.registerSection) {
  registerSection("roadmap-reminders", "Reminders", viewRoadmapReminders);
  registerSection("roadmap-multichannel", "Multi-channel", viewRoadmapMultichannel);
  registerSection("roadmap-conditional-rules", "Conditional follow-ups", viewRoadmapConditional);
  registerSection("roadmap-freeze-windows", "Sending freezes", viewRoadmapFreeze);
  registerSection("roadmap-global-analytics", "All workspaces analytics", viewRoadmapGlobalAnalytics);
  registerSection("roadmap-sending-identity", "Sending identity", viewRoadmapSendingIdentity);
}
</script>`;

  const openapi = [
    ["GET", "/api/roadmap-plus/reminders", "List inbox reminders with due, upcoming, completed and dismissed counts"],
    ["POST", "/api/roadmap-plus/reminders", "Schedule a reminder for a thread or message"],
    ["POST", "/api/roadmap-plus/snooze", "Snooze a thread or message, optionally with a reminder"],
    ["GET", "/api/roadmap-plus/reminders/{id}", "Get one reminder"],
    ["PATCH", "/api/roadmap-plus/reminders/{id}", "Update a reminder title, note or time"],
    ["DELETE", "/api/roadmap-plus/reminders/{id}", "Delete a reminder"],
    ["POST", "/api/roadmap-plus/reminders/{id}/complete", "Complete a reminder"],
    ["POST", "/api/roadmap-plus/reminders/{id}/dismiss", "Dismiss a reminder"],
    ["POST", "/api/roadmap-plus/reminders/{id}/snooze", "Snooze a reminder to a later time"],
    ["GET", "/api/roadmap-plus/channels", "Email, SMS, call and LinkedIn-style channel readiness and gating"],
    ["GET", "/api/roadmap-plus/multichannel/plans", "List multi-channel sequence plans with steps and channel readiness"],
    ["POST", "/api/roadmap-plus/multichannel/plans", "Create a multi-channel sequence plan"],
    ["GET", "/api/roadmap-plus/multichannel/plans/{id}", "Get one plan with its steps"],
    ["PATCH", "/api/roadmap-plus/multichannel/plans/{id}", "Update a plan name, campaign or status"],
    ["DELETE", "/api/roadmap-plus/multichannel/plans/{id}", "Delete a plan and its steps"],
    ["POST", "/api/roadmap-plus/multichannel/plans/{id}/steps", "Add an email, SMS, call or LinkedIn-style step"],
    ["DELETE", "/api/roadmap-plus/multichannel/plans/{id}/steps/{stepId}", "Remove a plan step"],
    ["POST", "/api/roadmap-plus/multichannel/plans/{id}/simulate", "Simulate a plan without sending; LinkedIn-style steps become manual tasks"],
    ["GET", "/api/roadmap-plus/multichannel/executions", "List plan simulation executions"],
    ["GET", "/api/roadmap-plus/sending-identity", "Per-workspace sending identity isolation, tracking domains and mailbox health"],
    ["GET", "/api/roadmap-plus/dedicated-ip", "Honest dedicated IP position and scoped plan components"],
    ["GET", "/api/roadmap-plus/dedicated-ip/plans", "List scoped dedicated IP plans"],
    ["POST", "/api/roadmap-plus/dedicated-ip/plans", "Save a scoped dedicated IP plan; rents nothing and charges nothing"],
    ["DELETE", "/api/roadmap-plus/dedicated-ip/plans/{id}", "Delete a scoped dedicated IP plan"],
    ["GET", "/api/roadmap-plus/global-analytics", "Account-wide analytics rollup across accessible workspaces"],
    ["GET", "/api/roadmap-plus/freeze-windows", "List calendar freeze windows and whether sending is frozen now"],
    ["GET", "/api/roadmap-plus/freeze-windows/active", "Check whether a freeze is active, with resume time"],
    ["POST", "/api/roadmap-plus/freeze-windows", "Create a workspace or campaign freeze window"],
    ["PATCH", "/api/roadmap-plus/freeze-windows/{id}", "Update a freeze window"],
    ["DELETE", "/api/roadmap-plus/freeze-windows/{id}", "Delete a freeze window"],
    ["GET", "/api/roadmap-plus/conditional-rules", "List conditional follow-up rules"],
    ["POST", "/api/roadmap-plus/conditional-rules", "Create a conditional follow-up rule"],
    ["POST", "/api/roadmap-plus/conditional-rules/simulate", "Simulate conditional rules against a lead state"],
    ["PATCH", "/api/roadmap-plus/conditional-rules/{id}", "Update a conditional follow-up rule"],
    ["DELETE", "/api/roadmap-plus/conditional-rules/{id}", "Delete a conditional follow-up rule"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Roadmap Plus" }));

  return {
    tables, columns, routes, cron, ui, openapi,
    hooks: {},
    // Bound helpers for the coordinator send path (see header notes 3 and 4).
    isSendingFrozen, surfaceDueReminders, surfaceFreezeTransitions,
    evaluateConditionalRules, aggregateGlobalAnalytics, channelAvailability,
  };
}
