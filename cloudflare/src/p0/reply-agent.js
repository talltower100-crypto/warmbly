// S18 AI Reply Agent: ordered first-match rules, approval-first drafts by
// default (Q8), autopilot exclusions, stop conditions, credit budget.
import { failCode, pageLimit, requireWrite } from "./shared.js";
import { aiComplete } from "../ai.js";
import { debitCredits } from "./credits.js";
import { fireEvent } from "./webhooks2.js";

export const AGENT_CREDIT_COST = 5;
const PRICING_LEGAL = /\b(price|pricing|cost|quote|discount|contract|legal|terms|liability|invoice|payment terms|refund policy|gdpr|dpa|nda)\b/i;
const NEGATIVE = /\b(angry|furious|terrible|awful|complaint|complain|unacceptable|ridiculous|spam|harass|report you|lawyer|sue)\b/i;
const STOP_REJECTION = /\b(not interested|no thanks|no thank you|stop emailing|unsubscribe|remove me|do not contact|leave me alone|never contact)\b/i;
const STOP_BOOKING = /\b(meeting (is )?booked|booked (a|the) (call|meeting|demo)|calendar invite|invite accepted|see you (on|at) (the )?(call|meeting))\b/i;

function parseJSON(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return fallback; }
}
function asArray(v) {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string" && v.trim()) {
    const parsed = parseJSON(v, null);
    if (Array.isArray(parsed)) return parsed.map(String);
    return v.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}
export function agentExclusions({ inboundText = "", draftText = "", confidence = 1, threshold = 0.7 }) {
  const reasons = [];
  if (PRICING_LEGAL.test(inboundText) || PRICING_LEGAL.test(draftText)) reasons.push("pricing_or_legal");
  if (NEGATIVE.test(inboundText)) reasons.push("negative_sentiment");
  if (Number(confidence) < Number(threshold ?? 0.7)) reasons.push("low_confidence");
  return reasons;
}
export function agentStopReason(text = "", label = "") {
  if (STOP_REJECTION.test(text) || ["not_interested", "do_not_contact", "unsubscribe"].includes(label)) return "rejection_or_stop_request";
  if (STOP_BOOKING.test(text) || ["meeting_booked", "meeting_completed"].includes(label)) return "booking_completed";
  return null;
}

export function createReplyAgent(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, isEmail } = deps;
  const emit = async (env, orgId, event, data) => { try { await deps.v2?.emit?.(env, orgId, event, data); } catch {} };
  const notify = async (env, orgId, event, payload) => {
    try { await deps.v2?.notifyIntegrations?.(env, orgId, event, payload); } catch {}
  };

  const tables = [
    `CREATE TABLE IF NOT EXISTS ai_reply_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100, enabled INTEGER NOT NULL DEFAULT 1,
      labels_json TEXT, exclude_labels_json TEXT, campaign_ids_json TEXT, mailbox_id TEXT, sender_email TEXT,
      cc_contains TEXT, response_type TEXT NOT NULL DEFAULT 'ai', template_id TEXT, template_body TEXT,
      prompt TEXT, kb_context TEXT, send_mode TEXT NOT NULL DEFAULT 'draft', delay_minutes INTEGER NOT NULL DEFAULT 60,
      subsequent_replies INTEGER NOT NULL DEFAULT 0, calendar_link TEXT, calendar_offer INTEGER NOT NULL DEFAULT 0,
      monthly_credit_budget INTEGER, confidence_threshold REAL NOT NULL DEFAULT 0.7,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS agent_replies (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, rule_id TEXT,
      thread_id TEXT, message_id TEXT, contact_id TEXT, campaign_id TEXT, mailbox_id TEXT, to_email TEXT,
      subject TEXT, body TEXT, status TEXT NOT NULL DEFAULT 'pending', send_mode TEXT NOT NULL DEFAULT 'draft',
      confidence REAL, exclusion_reason TEXT, stop_reason TEXT, credits_charged INTEGER NOT NULL DEFAULT 0,
      scheduled_send_id TEXT, scheduled_at TEXT, sent_at TEXT, approved_by TEXT, provider TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS agent_activities (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, rule_id TEXT,
      agent_reply_id TEXT, thread_id TEXT, event TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS reply_agent_settings (org_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1,
      monthly_credit_budget INTEGER, updated_at TEXT NOT NULL)`,
  ];
  const columns = {
    threads: [["ai_agent_enabled", "INTEGER NOT NULL DEFAULT 1"], ["agent_stopped_reason", "TEXT"]],
    scheduled_sends: [["kind", "TEXT NOT NULL DEFAULT 'campaign'"], ["thread_id", "TEXT"], ["body", "TEXT"],
      ["cc", "TEXT"], ["bcc", "TEXT"], ["attachments_json", "TEXT"], ["timezone", "TEXT"],
      ["in_reply_to", "TEXT"], ["references_header", "TEXT"], ["created_by", "TEXT"]],
  };

  async function activity(env, orgId, event, { ruleId = null, replyId = null, threadId = null, detail = "" } = {}) {
    await run(env, `INSERT INTO agent_activities (id, org_id, rule_id, agent_reply_id, thread_id, event, detail, created_at)
      VALUES (?,?,?,?,?,?,?,?)`, uid(), orgId, ruleId, replyId, threadId, event, String(detail || "").slice(0, 500), nowISO()).catch(() => {});
  }
  async function getSettings(env, orgId) {
    const row = await one(env, `SELECT * FROM reply_agent_settings WHERE org_id=?`, orgId).catch(() => null);
    return { enabled: row ? !!row.enabled : true, monthly_credit_budget: row?.monthly_credit_budget ?? null };
  }
  async function creditsUsedThisMonth(env, orgId) {
    const month = nowISO().slice(0, 7);
    const row = await one(env, `SELECT COALESCE(SUM(credits_charged),0) AS n FROM agent_replies
      WHERE org_id=? AND sent_at IS NOT NULL AND substr(sent_at,1,7)=?`, orgId, month).catch(() => null);
    return Number(row?.n || 0);
  }
  function presentRule(r) {
    if (!r) return r;
    const { labels_json, exclude_labels_json, campaign_ids_json, ...rest } = r;
    return { ...rest, enabled: !!r.enabled, subsequent_replies: !!r.subsequent_replies,
      calendar_offer: !!(r.calendar_offer || r.calendar_link),
      labels: asArray(labels_json), exclude_labels: asArray(exclude_labels_json),
      campaign_ids: asArray(campaign_ids_json) };
  }
  function ruleFields(d, existing = {}) {
    const sendMode = ["draft", "immediate", "delayed"].includes(d.send_mode) ? d.send_mode : (existing.send_mode || "draft");
    return {
      name: d.name ?? existing.name,
      priority: d.priority !== undefined ? Math.max(0, parseInt(d.priority, 10) || 0) : (existing.priority ?? 100),
      enabled: d.enabled !== undefined ? (d.enabled ? 1 : 0) : (existing.enabled ?? 1),
      labels_json: JSON.stringify(asArray(d.labels ?? d.labels_json ?? existing.labels_json)),
      exclude_labels_json: JSON.stringify(asArray(d.exclude_labels ?? d.exclude_labels_json ?? existing.exclude_labels_json)),
      campaign_ids_json: JSON.stringify(asArray(d.campaign_ids ?? d.campaign_ids_json ?? existing.campaign_ids_json)),
      mailbox_id: d.mailbox_id ?? existing.mailbox_id ?? null,
      sender_email: d.sender_email ? String(d.sender_email).toLowerCase() : (existing.sender_email ?? null),
      cc_contains: d.cc_contains ?? existing.cc_contains ?? null,
      response_type: ["ai", "template"].includes(d.response_type) ? d.response_type : (existing.response_type || "ai"),
      template_id: d.template_id ?? existing.template_id ?? null,
      template_body: d.template_body ?? existing.template_body ?? null,
      prompt: d.prompt ?? existing.prompt ?? null,
      kb_context: d.kb_context ?? existing.kb_context ?? null,
      send_mode: sendMode,
      delay_minutes: d.delay_minutes !== undefined ? Math.min(10080, Math.max(1, parseInt(d.delay_minutes, 10) || 60)) : (existing.delay_minutes ?? 60),
      subsequent_replies: d.subsequent_replies !== undefined ? (d.subsequent_replies ? 1 : 0) : (existing.subsequent_replies ?? 0),
      calendar_link: d.calendar_link ?? existing.calendar_link ?? null,
      calendar_offer: (d.calendar_offer ?? d.calendar_link ?? existing.calendar_offer) ? 1 : 0,
      monthly_credit_budget: d.monthly_credit_budget !== undefined
        ? (d.monthly_credit_budget === null || d.monthly_credit_budget === "" ? null : Math.max(0, parseInt(d.monthly_credit_budget, 10) || 0))
        : (existing.monthly_credit_budget ?? null),
      confidence_threshold: d.confidence_threshold !== undefined
        ? Math.min(1, Math.max(0, Number(d.confidence_threshold))) : (existing.confidence_threshold ?? 0.7),
    };
  }

  function renderTemplate(text, vars) {
    return String(text || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? vars[k] : m));
  }
  function fallbackDraft({ contact, classification, calendarLink, rule }) {
    const first = contact?.first_name || "there";
    let body;
    if (classification === "interested" || classification === "positive") {
      body = `Hi ${first},\n\nThanks for getting back to me — glad this is of interest. ` +
        (calendarLink
          ? `Would a short call help? You can pick a time that suits you here: ${calendarLink}\n\nIf none of those work, just reply with a better time.`
          : `Would you be open to a short call this week to walk through the details? Reply with a time that suits you and I will send an invite.`);
    } else if (classification === "out_of_office") {
      body = `Hi ${first},\n\nThanks for letting me know. I will follow up when you are back — no action needed from you in the meantime.`;
    } else {
      body = `Hi ${first},\n\nThanks for your reply. Happy to help with that — could you share a little more detail so I can point you in the right direction?` +
        (calendarLink ? `\n\nIf it is easier to talk it through, you can book a time here: ${calendarLink}` : "");
    }
    if (rule?.prompt && /sign|regards/i.test(rule.prompt)) body += "\n\nBest regards";
    return body;
  }

  async function generateDraft(env, orgId, rule, thread, messages, contact) {
    const vars = { first_name: contact?.first_name || "there", last_name: contact?.last_name || "",
      company: contact?.company || "", email: contact?.email || thread.lead_email || "",
      calendar_link: rule.calendar_link || "" };
    const classification = thread.classification || messages[messages.length - 1]?.classification || "unclassified";
    if (rule.response_type === "template") {
      let text = rule.template_body || "";
      if (!text && rule.template_id) {
        const tpl = await one(env, `SELECT * FROM reply_templates WHERE id=? AND org_id=?`, rule.template_id, orgId).catch(() => null);
        text = tpl?.body || "";
      }
      let body = renderTemplate(text, vars).trim();
      if (!body) body = fallbackDraft({ contact, classification, calendarLink: rule.calendar_link, rule });
      else if (rule.calendar_link && !body.includes(rule.calendar_link)) {
        body += `\n\nYou can book a time here: ${rule.calendar_link}`;
      }
      return { body, confidence: 0.9, provider: "template" };
    }
    // Knowledge-base context: rule-provided text plus a keyword pull from
    // copilot KB chunks when that module's table exists.
    let kb = rule.kb_context || "";
    try {
      const lastInbound = [...messages].reverse().find((m) => !String(m.direction || "").startsWith("outbound"));
      const words = String(lastInbound?.body || "").toLowerCase().match(/[a-z]{4,}/g) || [];
      if (words.length) {
        const chunks = await all(env, `SELECT text FROM kb_chunks WHERE org_id=? ORDER BY created_at DESC LIMIT 50`, orgId);
        const scored = chunks.map((c) => ({ text: c.text,
          score: words.filter((w) => String(c.text).toLowerCase().includes(w)).length }))
          .filter((c) => c.score > 0).sort((a, b) => b.score - a.score).slice(0, 3);
        if (scored.length) kb += "\n\n" + scored.map((c) => c.text).join("\n\n");
      }
    } catch {}
    const transcript = messages.slice(-10).map((m) =>
      `${String(m.direction || "").startsWith("outbound") ? "Us" : "Lead"}: ${String(m.body || "").slice(0, 1200)}`).join("\n\n");
    const result = await aiComplete(env, {
      system: "You draft short, warm replies to outreach email threads. Never discuss pricing, discounts, " +
        "contracts or legal terms. Never invent facts. If a calendar link is provided, offer it once. " +
        "Reply with the email body only, no subject line.",
      prompt: `Instructions: ${rule.prompt || "Reply helpfully and move the conversation toward a short call."}\n` +
        (kb ? `\nKnowledge base:\n${String(kb).slice(0, 4000)}\n` : "") +
        (rule.calendar_link ? `\nCalendar link to offer: ${rule.calendar_link}\n` : "") +
        `\nThread subject: ${thread.subject || ""}\n\n${transcript}\n\nDraft our reply:`,
      maxTokens: 450,
    }, {}).catch(() => ({ ok: false }));
    if (result?.ok && result.text.trim()) {
      let body = result.text.trim();
      if (rule.calendar_link && !body.includes(rule.calendar_link)) {
        body += `\n\nYou can book a time here: ${rule.calendar_link}`;
      }
      return { body, confidence: 0.85, provider: result.provider || "workers_ai" };
    }
    return { body: fallbackDraft({ contact, classification, calendarLink: rule.calendar_link, rule }),
      confidence: 0.55, provider: "builtin" };
  }

  // Simulated-safe send for an agent reply. Real mailboxes go through
  // deps.v2.deliverSend with a scheduled_sends row carrying kind/body/thread.
  async function sendAgentReply(env, orgId, reply, { approvedBy = null } = {}) {
    const thread = reply.thread_id
      ? await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, reply.thread_id, orgId).catch(() => null) : null;
    const mailbox = reply.mailbox_id
      ? await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, reply.mailbox_id, orgId)
      : (thread?.mailbox_id
          ? await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, thread.mailbox_id, orgId)
          : await one(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY created_at ASC LIMIT 1`, orgId));
    const sendId = uid();
    await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id,
      to_email, subject, status, scheduled_at, tracking_token, created_at, kind, thread_id, body, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      sendId, orgId, reply.campaign_id || thread?.campaign_id || null, null,
      reply.contact_id || thread?.contact_id || null, mailbox?.id || null, reply.to_email,
      reply.subject || null, "sending", nowISO(), uid(), nowISO(), "ai_reply", reply.thread_id || null,
      reply.body, approvedBy);
    let status = "simulated_sent";
    if (mailbox && mailbox.transport && mailbox.transport !== "simulated") {
      try {
        const row = await one(env, `SELECT * FROM scheduled_sends WHERE id=?`, sendId);
        status = await deps.v2.deliverSend(env, row);
      } catch (e) {
        await run(env, `UPDATE scheduled_sends SET status='failed', error=? WHERE id=?`,
          String(e?.message || e).slice(0, 500), sendId).catch(() => {});
        status = "failed";
      }
    } else {
      await run(env, `UPDATE scheduled_sends SET status='simulated_sent', sent_at=? WHERE id=?`, nowISO(), sendId);
    }
    if (status === "sent" || status === "simulated_sent") {
      const msgId = uid();
      await run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email,
        to_email, subject, body, classification, is_read, direction, received_at, created_at, thread_id, folder)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        msgId, orgId, mailbox?.id || null, reply.contact_id || thread?.contact_id || null,
        reply.campaign_id || thread?.campaign_id || null, mailbox?.email || reply.to_email, reply.to_email,
        reply.subject || null, reply.body, "unclassified", 1,
        status === "sent" ? "outbound" : "outbound_simulated", nowISO(), nowISO(), reply.thread_id || null, "sent")
        .catch(async () => {
          // thread_id/folder columns arrive with inbox2; fall back to v2 shape.
          await run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email,
            subject, body, classification, is_read, direction, received_at, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            msgId, orgId, mailbox?.id || null, reply.contact_id || null, reply.campaign_id || null,
            reply.to_email, reply.subject || null, reply.body, "unclassified", 1,
            status === "sent" ? "outbound" : "outbound_simulated", nowISO(), nowISO());
        });
      if (thread) {
        await run(env, `UPDATE threads SET latest_at=?, latest_direction=?, unread_count=0, updated_at=? WHERE id=?`,
          nowISO(), status === "sent" ? "outbound" : "outbound_simulated", nowISO(), thread.id).catch(() => {});
      }
      // Credit debit: 5 credits per sent agent reply, recorded on the reply
      // row (budget accounting reads it) and debited from the shared ledger.
      try {
        await debitCredits(env, orgId, AGENT_CREDIT_COST, "AI reply agent send",
          { agent_reply_id: reply.id, thread_id: reply.thread_id });
      } catch (e) {
        await activity(env, orgId, "credit_debit_failed", { ruleId: reply.rule_id, replyId: reply.id,
          threadId: reply.thread_id, detail: String(e?.code || e?.message || e).slice(0, 200) });
      }
      try { await fireEvent(env, orgId, "email.unibox_sent",
        { thread_id: reply.thread_id, to_email: reply.to_email, agent_reply_id: reply.id }); } catch {}
      await run(env, `UPDATE agent_replies SET status='sent', credits_charged=?, scheduled_send_id=?,
        sent_at=?, approved_by=COALESCE(?, approved_by), updated_at=? WHERE id=?`,
        AGENT_CREDIT_COST, sendId, nowISO(), approvedBy, nowISO(), reply.id);
      await activity(env, orgId, "reply_sent", { ruleId: reply.rule_id, replyId: reply.id,
        threadId: reply.thread_id, detail: status + " · " + AGENT_CREDIT_COST + " credits" });
      await emit(env, orgId, "agent_reply_sent", { reply_id: reply.id, thread_id: reply.thread_id, status });
      await logActivity(env, orgId, "agent_reply_sent", "agent_reply", reply.id, reply.to_email || "");
      return { status, simulated: status === "simulated_sent", scheduled_send_id: sendId, credits_charged: AGENT_CREDIT_COST };
    }
    await run(env, `UPDATE agent_replies SET status='failed', scheduled_send_id=?, updated_at=? WHERE id=?`,
      sendId, nowISO(), reply.id);
    await activity(env, orgId, "reply_failed", { ruleId: reply.rule_id, replyId: reply.id, threadId: reply.thread_id, detail: status });
    return { status, simulated: false, scheduled_send_id: sendId, credits_charged: 0 };
  }

  async function evaluate(env, orgId, auth, input = {}) {
    const settings = await getSettings(env, orgId);
    let thread = null;
    let messages = [];
    if (input.thread_id) {
      thread = await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, input.thread_id, orgId).catch(() => null);
      if (!thread) return { error: "Thread not found", status: 404 };
      messages = await all(env, `SELECT * FROM inbox_messages WHERE org_id=? AND thread_id=?
        ORDER BY received_at ASC, created_at ASC`, orgId, thread.id);
    } else if (input.message || input.thread) {
      // Fixture evaluation: materialize the thread so approval can send in-thread.
      const m = input.message || {};
      const t = input.thread || {};
      const fromEmail = String(m.from_email || t.lead_email || "").trim().toLowerCase();
      if (!isEmail(fromEmail)) return { error: "A fixture message with a valid from_email is required", status: 400 };
      const threadId = uid();
      const key = "fixture:" + threadId;
      await run(env, `INSERT INTO threads (id, org_id, thread_key, subject, contact_id, campaign_id, mailbox_id,
        lead_email, latest_at, folder, classification, label, ai_agent_enabled, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        threadId, orgId, key, m.subject || t.subject || null, m.contact_id || t.contact_id || null,
        m.campaign_id || t.campaign_id || null, m.mailbox_id || t.mailbox_id || null, fromEmail, nowISO(),
        "inbox", m.classification || t.classification || null, m.label || t.label || null,
        t.ai_agent_enabled === false ? 0 : 1, nowISO(), nowISO());
      const msgId = uid();
      await run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email,
        cc, subject, body, classification, is_read, direction, received_at, created_at, thread_id, folder)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        msgId, orgId, m.mailbox_id || null, m.contact_id || null, m.campaign_id || null, fromEmail,
        Array.isArray(m.cc) ? m.cc.join(",") : (m.cc || null), m.subject || null, m.body || "",
        m.classification || "unclassified", 0, "inbound", nowISO(), nowISO(), threadId, "inbox");
      thread = await one(env, `SELECT * FROM threads WHERE id=?`, threadId);
      messages = await all(env, `SELECT * FROM inbox_messages WHERE org_id=? AND thread_id=? ORDER BY created_at ASC`, orgId, threadId);
    } else {
      return { error: "thread_id or a fixture message is required", status: 400 };
    }

    const lastInbound = [...messages].reverse().find((m) => !String(m.direction || "").startsWith("outbound"));
    const latest = messages[messages.length - 1];
    const label = input.label || thread.label || thread.classification || lastInbound?.classification || "";
    const inboundText = `${lastInbound?.subject || ""}\n${lastInbound?.body || ""}`;
    const toEmail = thread.lead_email || lastInbound?.from_email;
    const base = { thread_id: thread.id, matched: false };

    const stopped = async (reason, ruleId = null) => {
      await activity(env, orgId, "stopped", { ruleId, threadId: thread.id, detail: reason });
      await run(env, `UPDATE threads SET agent_stopped_reason=?, updated_at=? WHERE id=?`, reason, nowISO(), thread.id).catch(() => {});
      return { ...base, status: "stopped", stop_reason: reason };
    };

    if (!settings.enabled) return stopped("agent_disabled");
    if (thread.ai_agent_enabled === 0 || thread.ai_agent_enabled === false) return stopped("per_thread_disabled");
    if (toEmail) {
      const blocked = await one(env, `SELECT id FROM suppressions WHERE org_id=? AND email=?`,
        orgId, String(toEmail).toLowerCase()).catch(() => null);
      if (blocked) return stopped("blocklisted");
    }
    const stopReason = agentStopReason(inboundText, label);
    if (stopReason) return stopped(stopReason);
    if (latest && String(latest.direction || "").startsWith("outbound") && lastInbound &&
        String(latest.received_at || latest.created_at) > String(lastInbound.received_at || lastInbound.created_at) &&
        !input.force) {
      // Someone already replied manually (agent sends also land here; the
      // subsequent-replies rule check below distinguishes those).
      const agentSent = await one(env, `SELECT id FROM agent_replies WHERE org_id=? AND thread_id=? AND status='sent'
        ORDER BY sent_at DESC LIMIT 1`, orgId, thread.id).catch(() => null);
      if (!agentSent) return stopped("manual_reply");
    }

    const rules = await all(env, `SELECT * FROM ai_reply_rules WHERE org_id=? AND enabled=1
      ORDER BY priority ASC, created_at ASC`, orgId);
    let rule = null;
    for (const r of rules) {
      const labels = asArray(r.labels_json);
      const exclude = asArray(r.exclude_labels_json);
      const campaigns = asArray(r.campaign_ids_json);
      if (labels.length && !labels.includes(label)) continue;
      if (exclude.includes(label)) continue;
      if (campaigns.length && !campaigns.includes(thread.campaign_id || lastInbound?.campaign_id || "")) continue;
      if (r.mailbox_id && r.mailbox_id !== (thread.mailbox_id || lastInbound?.mailbox_id)) continue;
      if (r.sender_email && r.sender_email !== String(thread.mailbox_id ? "" : "").toLowerCase()) {
        const mb = thread.mailbox_id ? await one(env, `SELECT email FROM mailboxes WHERE id=?`, thread.mailbox_id) : null;
        if (!mb || mb.email.toLowerCase() !== r.sender_email) continue;
      }
      if (r.cc_contains && !String(lastInbound?.cc || "").toLowerCase().includes(String(r.cc_contains).toLowerCase())) continue;
      rule = r;
      break;
    }
    if (!rule) {
      await activity(env, orgId, "no_rule_matched", { threadId: thread.id, detail: label });
      return { ...base, status: "no_match" };
    }
    if (!rule.subsequent_replies) {
      const prior = await one(env, `SELECT id FROM agent_replies WHERE org_id=? AND thread_id=?
        AND status IN ('sent','scheduled','pending') LIMIT 1`, orgId, thread.id).catch(() => null);
      if (prior && !input.force) return stopped("subsequent_replies_disabled", rule.id);
    }

    const contact = thread.contact_id
      ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, thread.contact_id, orgId) : null;
    const draft = await generateDraft(env, orgId, rule, thread, messages, contact);
    const exclusions = agentExclusions({ inboundText, draftText: draft.body,
      confidence: draft.confidence, threshold: rule.confidence_threshold });
    const budget = rule.monthly_credit_budget ?? settings.monthly_credit_budget;
    const used = await creditsUsedThisMonth(env, orgId);
    if (budget != null && used + AGENT_CREDIT_COST > budget) exclusions.push("monthly_budget_exceeded");

    const subject = "Re: " + String(thread.subject || lastInbound?.subject || "").replace(/^(re:\s*)+/i, "");
    if (input.dry_run) {
      return { ...base, matched: true, status: "dry_run", rule_id: rule.id, draft: draft.body,
        confidence: draft.confidence, provider: draft.provider, exclusions,
        send_mode: exclusions.length ? "draft" : rule.send_mode };
    }
    const replyId = uid();
    const effectiveMode = exclusions.length ? "draft" : rule.send_mode;
    await run(env, `INSERT INTO agent_replies (id, org_id, rule_id, thread_id, message_id, contact_id,
      campaign_id, mailbox_id, to_email, subject, body, status, send_mode, confidence, exclusion_reason,
      provider, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      replyId, orgId, rule.id, thread.id, lastInbound?.id || null, thread.contact_id || null,
      thread.campaign_id || null, thread.mailbox_id || lastInbound?.mailbox_id || null, toEmail, subject,
      draft.body, "pending", effectiveMode, draft.confidence, exclusions.join(",") || null,
      draft.provider, nowISO(), nowISO());
    await activity(env, orgId, "draft_created", { ruleId: rule.id, replyId, threadId: thread.id,
      detail: effectiveMode + (exclusions.length ? " · " + exclusions.join(",") : "") });
    const reply = await one(env, `SELECT * FROM agent_replies WHERE id=?`, replyId);

    if (effectiveMode === "immediate") {
      const sent = await sendAgentReply(env, orgId, reply);
      return { ...base, matched: true, rule_id: rule.id, reply: await one(env, `SELECT * FROM agent_replies WHERE id=?`, replyId),
        status: sent.status, simulated: sent.simulated, credits_charged: sent.credits_charged };
    }
    if (effectiveMode === "delayed") {
      const sendAt = new Date(Date.now() + (rule.delay_minutes || 60) * 60000).toISOString();
      const sendId = uid();
      await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, contact_id, mailbox_id, to_email,
        subject, status, scheduled_at, tracking_token, created_at, kind, thread_id, body)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        sendId, orgId, reply.campaign_id, reply.contact_id, reply.mailbox_id, toEmail, subject,
        "scheduled", sendAt, uid(), nowISO(), "ai_reply", thread.id, draft.body);
      await run(env, `UPDATE agent_replies SET status='scheduled', scheduled_send_id=?, scheduled_at=?, updated_at=? WHERE id=?`,
        sendId, sendAt, nowISO(), replyId);
      await activity(env, orgId, "reply_scheduled", { ruleId: rule.id, replyId, threadId: thread.id, detail: sendAt });
      await emit(env, orgId, "agent_reply_scheduled", { reply_id: replyId, thread_id: thread.id, scheduled_at: sendAt });
      return { ...base, matched: true, rule_id: rule.id, status: "scheduled", scheduled_at: sendAt,
        reply: await one(env, `SELECT * FROM agent_replies WHERE id=?`, replyId) };
    }
    // Draft / approval queue (default).
    await emit(env, orgId, "agent_reply_pending", { reply_id: replyId, thread_id: thread.id, to_email: toEmail });
    await notify(env, orgId, "agent_reply_pending", { reply_id: replyId, thread_id: thread.id,
      to_email: toEmail, subject, exclusion_reason: exclusions.join(",") || null });
    return { ...base, matched: true, rule_id: rule.id, status: "pending", exclusions,
      reply: await one(env, `SELECT * FROM agent_replies WHERE id=?`, replyId) };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "reply-agent") return null;
    if (!auth?.org_id) return failCode("Authentication required.", 401, "unauthorized");
    const orgId = auth.org_id;
    const method = req.method;
    if (method !== "GET") { const g = requireWrite(auth); if (g) return g; }

    if (seg[2] === "settings" && method === "GET") {
      return json({ ...(await getSettings(env, orgId)), credits_used_this_month: await creditsUsedThisMonth(env, orgId),
        credit_cost_per_reply: AGENT_CREDIT_COST });
    }
    if (seg[2] === "settings" && (method === "PUT" || method === "PATCH")) {
      const d = await bodyJSON(req);
      const cur = await getSettings(env, orgId);
      const next = { enabled: d.enabled !== undefined ? !!d.enabled : cur.enabled,
        monthly_credit_budget: d.monthly_credit_budget !== undefined
          ? (d.monthly_credit_budget === null || d.monthly_credit_budget === "" ? null : Math.max(0, parseInt(d.monthly_credit_budget, 10) || 0))
          : cur.monthly_credit_budget };
      await run(env, `INSERT INTO reply_agent_settings (org_id, enabled, monthly_credit_budget, updated_at)
        VALUES (?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET enabled=excluded.enabled,
        monthly_credit_budget=excluded.monthly_credit_budget, updated_at=excluded.updated_at`,
        orgId, next.enabled ? 1 : 0, next.monthly_credit_budget, nowISO());
      return json(next);
    }

    if (seg[2] === "rules" && !seg[3] && method === "GET") {
      const rows = await all(env, `SELECT * FROM ai_reply_rules WHERE org_id=? ORDER BY priority ASC, created_at ASC`, orgId);
      return json(rows.map(presentRule));
    }
    if (seg[2] === "rules" && !seg[3] && method === "POST") {
      const d = await bodyJSON(req);
      if (!String(d.name || "").trim()) return fail("Rule name is required");
      const f = ruleFields(d);
      const id = uid();
      const cols = Object.keys(f);
      await run(env, `INSERT INTO ai_reply_rules (id, org_id, ${cols.join(",")}, created_at, updated_at)
        VALUES (?,?,${cols.map(() => "?").join(",")},?,?)`,
        id, orgId, ...cols.map((c) => f[c]), nowISO(), nowISO());
      return json(presentRule(await one(env, `SELECT * FROM ai_reply_rules WHERE id=?`, id)), 201);
    }
    if (seg[2] === "rules" && seg[3]) {
      const existing = await one(env, `SELECT * FROM ai_reply_rules WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!existing) return fail("Rule not found", 404);
      if (method === "GET") return json(presentRule(existing));
      if (method === "DELETE") {
        await run(env, `DELETE FROM ai_reply_rules WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
      if (method === "PATCH" || method === "PUT") {
        const d = await bodyJSON(req);
        const f = ruleFields(d, existing);
        const cols = Object.keys(f);
        await run(env, `UPDATE ai_reply_rules SET ${cols.map((c) => c + "=?").join(",")}, updated_at=? WHERE id=? AND org_id=?`,
          ...cols.map((c) => f[c]), nowISO(), seg[3], orgId);
        return json(presentRule(await one(env, `SELECT * FROM ai_reply_rules WHERE id=?`, seg[3])));
      }
    }

    if (seg[2] === "evaluate" && method === "POST") {
      const d = await bodyJSON(req);
      const result = await evaluate(env, orgId, auth, d);
      if (result.error) return fail(result.error, result.status || 400);
      return json(result, result.reply ? 201 : 200);
    }

    if (seg[2] === "replies" && !seg[3] && method === "GET") {
      const status = url.searchParams.get("status");
      const limit = pageLimit(url, 50, 500);
      const rows = status
        ? await all(env, `SELECT * FROM agent_replies WHERE org_id=? AND status=? ORDER BY created_at DESC LIMIT ?`, orgId, status, limit + 1)
        : await all(env, `SELECT * FROM agent_replies WHERE org_id=? ORDER BY created_at DESC LIMIT ?`, orgId, limit + 1);
      const hasMore = rows.length > limit;
      return json({ data: hasMore ? rows.slice(0, limit) : rows, has_more: hasMore });
    }
    if (seg[2] === "replies" && seg[3]) {
      const reply = await one(env, `SELECT * FROM agent_replies WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!reply) return fail("Agent reply not found", 404);
      if (!seg[4] && method === "GET") return json(reply);
      if (!seg[4] && (method === "PATCH" || method === "PUT")) {
        if (reply.status !== "pending") return fail("Only pending drafts can be edited", 409);
        const d = await bodyJSON(req);
        if (!String(d.body || "").trim()) return fail("Reply body is required");
        await run(env, `UPDATE agent_replies SET body=?, subject=COALESCE(?, subject), updated_at=? WHERE id=?`,
          d.body, d.subject || null, nowISO(), reply.id);
        await activity(env, orgId, "draft_edited", { ruleId: reply.rule_id, replyId: reply.id, threadId: reply.thread_id });
        return json(await one(env, `SELECT * FROM agent_replies WHERE id=?`, reply.id));
      }
      if (seg[4] === "reject" && method === "POST") {
        if (!["pending", "scheduled"].includes(reply.status)) return fail("This draft can no longer be rejected", 409);
        if (reply.scheduled_send_id) {
          await run(env, `UPDATE scheduled_sends SET status='cancelled', error='agent_rejected' WHERE id=? AND status='scheduled'`,
            reply.scheduled_send_id).catch(() => {});
        }
        await run(env, `UPDATE agent_replies SET status='rejected', stop_reason='rejected_by_user', updated_at=? WHERE id=?`,
          nowISO(), reply.id);
        if (reply.thread_id) {
          await run(env, `UPDATE threads SET ai_agent_enabled=0, agent_stopped_reason='rejected_by_user', updated_at=? WHERE id=?`,
            nowISO(), reply.thread_id).catch(() => {});
        }
        await activity(env, orgId, "draft_rejected", { ruleId: reply.rule_id, replyId: reply.id, threadId: reply.thread_id });
        await emit(env, orgId, "agent_reply_rejected", { reply_id: reply.id, thread_id: reply.thread_id });
        return json(await one(env, `SELECT * FROM agent_replies WHERE id=?`, reply.id));
      }
      if ((seg[4] === "approve" || seg[4] === "edit-send") && method === "POST") {
        if (!["pending", "scheduled"].includes(reply.status)) return fail("This draft can no longer be sent", 409);
        const d = await bodyJSON(req);
        if (d.body !== undefined) {
          if (!String(d.body).trim()) return fail("Reply body is required");
          await run(env, `UPDATE agent_replies SET body=?, updated_at=? WHERE id=?`, d.body, nowISO(), reply.id);
          reply.body = d.body;
          await activity(env, orgId, "draft_edited", { ruleId: reply.rule_id, replyId: reply.id, threadId: reply.thread_id });
        }
        if (reply.to_email) {
          const blocked = await one(env, `SELECT id FROM suppressions WHERE org_id=? AND email=?`,
            orgId, String(reply.to_email).toLowerCase()).catch(() => null);
          if (blocked) return fail("This address is on the blocklist", 409);
        }
        if (reply.scheduled_send_id) {
          await run(env, `UPDATE scheduled_sends SET status='cancelled', error='approved_now' WHERE id=? AND status='scheduled'`,
            reply.scheduled_send_id).catch(() => {});
        }
        await activity(env, orgId, "draft_approved", { ruleId: reply.rule_id, replyId: reply.id, threadId: reply.thread_id });
        const sent = await sendAgentReply(env, orgId, reply, { approvedBy: auth.user_id || null });
        const updated = await one(env, `SELECT * FROM agent_replies WHERE id=?`, reply.id);
        if (sent.status === "failed") return fail("Agent reply could not be sent", 502);
        return json({ ...updated, simulated: sent.simulated, credits_charged: sent.credits_charged });
      }
    }

    if (seg[2] === "activities" && method === "GET") {
      const limit = pageLimit(url, 100, 500);
      return json(await all(env, `SELECT * FROM agent_activities WHERE org_id=? ORDER BY created_at DESC LIMIT ?`, orgId, limit));
    }
    if (seg[2] === "analytics" && method === "GET") {
      const byStatus = await all(env, `SELECT status, COUNT(*) AS n FROM agent_replies WHERE org_id=? GROUP BY status`, orgId);
      const counts = Object.fromEntries(byStatus.map((r) => [r.status, Number(r.n)]));
      const evaluated = Number((await one(env, `SELECT COUNT(*) AS n FROM agent_activities WHERE org_id=?
        AND event IN ('draft_created','no_rule_matched','stopped')`, orgId))?.n || 0);
      const threadsTotal = Number((await one(env, `SELECT COUNT(*) AS n FROM threads WHERE org_id=?`, orgId).catch(() => null))?.n || 0);
      const threadsInvolved = Number((await one(env, `SELECT COUNT(DISTINCT thread_id) AS n FROM agent_replies WHERE org_id=?`, orgId))?.n || 0);
      const sent = counts.sent || 0;
      const resolved = Number((await one(env, `SELECT COUNT(*) AS n FROM agent_replies a WHERE a.org_id=? AND a.status='sent'
        AND NOT EXISTS (SELECT 1 FROM inbox_messages m WHERE m.thread_id=a.thread_id
          AND m.direction='inbound' AND m.created_at > a.sent_at)`, orgId).catch(() => null))?.n || 0);
      const settings = await getSettings(env, orgId);
      return json({ by_status: counts, evaluated, drafts_pending: counts.pending || 0, sent,
        rejected: counts.rejected || 0,
        involvement_rate: threadsTotal ? +(threadsInvolved / threadsTotal).toFixed(4) : 0,
        resolution_rate: sent ? +(resolved / sent).toFixed(4) : 0,
        credits_used_this_month: await creditsUsedThisMonth(env, orgId),
        monthly_credit_budget: settings.monthly_credit_budget,
        credit_cost_per_reply: AGENT_CREDIT_COST });
    }
    return fail("Not found", 404);
  }

  async function cron(env) {
    const due = await all(env, `SELECT * FROM agent_replies WHERE status='scheduled' AND scheduled_at<=?
      ORDER BY scheduled_at ASC LIMIT 50`, nowISO()).catch(() => []);
    for (const reply of due) {
      const claim = await run(env, `UPDATE agent_replies SET status='sending', updated_at=? WHERE id=? AND status='scheduled'`,
        nowISO(), reply.id);
      if (!claim.meta?.changes) continue;
      if (reply.scheduled_send_id) {
        await run(env, `UPDATE scheduled_sends SET status='cancelled', error='agent_cron' WHERE id=? AND status='scheduled'`,
          reply.scheduled_send_id).catch(() => {});
      }
      await sendAgentReply(env, reply.org_id, reply);
    }
  }

  async function onInboxMessage(env, ctx = {}) {
    if (!ctx.org_id || !ctx.thread_id) return;
    const settings = await getSettings(env, ctx.org_id).catch(() => ({ enabled: false }));
    if (!settings.enabled) return;
    await evaluate(env, ctx.org_id, null, { thread_id: ctx.thread_id }).catch(() => {});
  }

  const openapi = [
    ["GET", "/api/reply-agent/rules", "List AI reply rules in match order"],
    ["POST", "/api/reply-agent/rules", "Create an AI reply rule (draft approval is the default send mode)"],
    ["PATCH", "/api/reply-agent/rules/{id}", "Update an AI reply rule"],
    ["DELETE", "/api/reply-agent/rules/{id}", "Delete an AI reply rule"],
    ["POST", "/api/reply-agent/evaluate", "Evaluate a thread or fixture message against reply rules"],
    ["GET", "/api/reply-agent/replies", "List agent drafts and replies"],
    ["PATCH", "/api/reply-agent/replies/{id}", "Edit a pending agent draft"],
    ["POST", "/api/reply-agent/replies/{id}/approve", "Approve and send an agent draft in thread"],
    ["POST", "/api/reply-agent/replies/{id}/edit-send", "Edit and send an agent draft in thread"],
    ["POST", "/api/reply-agent/replies/{id}/reject", "Reject an agent draft and stop the agent on the thread"],
    ["GET", "/api/reply-agent/activities", "List agent activities"],
    ["GET", "/api/reply-agent/analytics", "Agent involvement, resolution and credit analytics"],
    ["GET", "/api/reply-agent/settings", "Get reply agent settings and credit usage"],
    ["PUT", "/api/reply-agent/settings", "Update reply agent settings and monthly credit budget"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "AI Reply Agent" }));

  return { tables, columns, routes, cron, openapi, ui: "",
    hooks: { inbox_message_received: onInboxMessage, reply_received: onInboxMessage },
    evaluate, sendAgentReply };
}
