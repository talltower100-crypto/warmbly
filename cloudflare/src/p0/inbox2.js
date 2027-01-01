// S17 Unibox depth: threads over inbox_messages, folders, drafts, scheduled
// replies, notes/reminders/templates/filter profiles/ignore phrases, bulk
// jobs, master-inbox settings. Approval/agent logic lives in reply-agent.js.
import { failCode, pageLimit, requireWrite } from "./shared.js";
import { fireEvent } from "./webhooks2.js";
import { findBlock } from "../blocklist.js";

const FOLDERS = ["inbox", "others", "scheduled", "sent", "starred", "archive", "drafts", "trash"];
const BULK_ACTIONS = ["archive", "unarchive", "trash", "restore", "star", "unstar", "read", "unread",
  "assign", "move_to_inbox", "move_to_others", "label", "blocklist", "unsubscribe", "contact_status", "follow_up"];

function parseJSON(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return fallback; }
}
function asArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === "string" && v.trim()) return v.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
}
export function normalizeSubject(subject) {
  let s = String(subject || "").trim();
  for (let i = 0; i < 6; i++) {
    const next = s.replace(/^\s*(re|fw|fwd|aw|sv|ynt|odp)\s*(\[\d+\])?\s*:\s*/i, "").trim();
    if (next === s) break;
    s = next;
  }
  return s.replace(/\s+/g, " ").toLowerCase();
}
function cleanMessageId(v) {
  return String(v || "").trim().replace(/^<|>$/g, "").trim().toLowerCase();
}
function referenceIds(msg) {
  const raw = msg.references_header || msg.references || msg.refs || "";
  const list = Array.isArray(raw) ? raw : String(raw).split(/\s+/);
  return list.map(cleanMessageId).filter(Boolean);
}
// Threading: References root wins, then In-Reply-To, then own Message-ID
// (so a later reply referencing this message lands in the same thread),
// then a subject + counterparty fallback.
export function threadKeyFor(msg = {}) {
  const refs = referenceIds(msg);
  if (refs.length) return "mid:" + refs[0];
  const inReplyTo = cleanMessageId(msg.in_reply_to || msg.inReplyTo);
  if (inReplyTo) return "mid:" + inReplyTo;
  const own = cleanMessageId(msg.message_id || msg.messageId);
  if (own) return "mid:" + own;
  const counterparty = String(
    (msg.direction && String(msg.direction).startsWith("outbound") ? msg.to_email : msg.from_email) ||
    msg.from_email || msg.to_email || msg.lead_email || "unknown"
  ).trim().toLowerCase();
  return "subj:" + counterparty + ":" + (normalizeSubject(msg.subject) || "(no subject)");
}
export function isValidTimezone(tz) {
  if (!tz) return true;
  try { Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

export function createInbox2(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, isEmail } = deps;
  const emit = async (env, orgId, event, data) => { try { await deps.v2?.emit?.(env, orgId, event, data); } catch {} };

  const tables = [
    `CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, thread_key TEXT NOT NULL,
      subject TEXT, contact_id TEXT, campaign_id TEXT, mailbox_id TEXT, lead_email TEXT,
      latest_message_id TEXT, latest_direction TEXT, latest_at TEXT, unread_count INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0, starred INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
      trashed INTEGER NOT NULL DEFAULT 0, folder TEXT NOT NULL DEFAULT 'inbox', folder_locked INTEGER NOT NULL DEFAULT 0,
      assigned_to TEXT, classification TEXT, label TEXT, ai_agent_enabled INTEGER NOT NULL DEFAULT 1,
      agent_stopped_reason TEXT, is_others INTEGER NOT NULL DEFAULT 0, others_since TEXT, snoozed_until TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, thread_key))`,
    `CREATE INDEX IF NOT EXISTS idx_threads_org_folder ON threads(org_id, folder, latest_at)`,
    `CREATE TABLE IF NOT EXISTS inbox_drafts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, thread_id TEXT UNIQUE,
      user_id TEXT, to_email TEXT, cc TEXT, bcc TEXT, subject TEXT, body TEXT, attachments_json TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS inbox_notes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      user_id TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS inbox_reminders (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      user_id TEXT, title TEXT, due_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      notified_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS inbox_filter_profiles (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT,
      name TEXT NOT NULL, filters_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS inbox_ignore_phrases (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, phrase TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'any', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS reply_templates (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL,
      subject TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS inbox_bulk_jobs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT,
      action TEXT NOT NULL, params_json TEXT, thread_ids_json TEXT, total INTEGER NOT NULL DEFAULT 0,
      processed INTEGER NOT NULL DEFAULT 0, succeeded INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued', idempotency_key TEXT, error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT,
      UNIQUE(org_id, idempotency_key))`,
    `CREATE TABLE IF NOT EXISTS inbox_settings (org_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL)`,
  ];
  const columns = {
    inbox_messages: [["thread_id", "TEXT"], ["starred", "INTEGER NOT NULL DEFAULT 0"],
      ["archived", "INTEGER NOT NULL DEFAULT 0"], ["trashed", "INTEGER NOT NULL DEFAULT 0"],
      ["folder", "TEXT"], ["cc", "TEXT"], ["bcc", "TEXT"], ["to_email", "TEXT"],
      ["attachments_json", "TEXT"], ["references_header", "TEXT"], ["is_others", "INTEGER NOT NULL DEFAULT 0"],
      ["assigned_to", "TEXT"]],
    scheduled_sends: [["kind", "TEXT NOT NULL DEFAULT 'campaign'"], ["thread_id", "TEXT"], ["body", "TEXT"],
      ["cc", "TEXT"], ["bcc", "TEXT"], ["attachments_json", "TEXT"], ["timezone", "TEXT"],
      ["in_reply_to", "TEXT"], ["references_header", "TEXT"], ["created_by", "TEXT"]],
    contacts: [["last_replied_at", "TEXT"], ["reply_count", "INTEGER NOT NULL DEFAULT 0"]],
    threads: [["ai_agent_enabled", "INTEGER NOT NULL DEFAULT 1"], ["agent_stopped_reason", "TEXT"]],
  };

  const DEFAULT_SETTINGS = { sync_every_email: false, smart_warmup_filter: true, others_retention_days: 7,
    ai_agent_default_enabled: true, signature: "", default_reply_all: false };
  async function getSettings(env, orgId) {
    const row = await one(env, `SELECT settings_json FROM inbox_settings WHERE org_id=?`, orgId).catch(() => null);
    return { ...DEFAULT_SETTINGS, ...parseJSON(row?.settings_json, {}) };
  }

  // ---- threading / backfill ----
  async function recomputeThread(env, thread) {
    const msgs = await all(env,
      `SELECT * FROM inbox_messages WHERE org_id=? AND thread_id=? ORDER BY received_at ASC, created_at ASC, id ASC`,
      thread.org_id, thread.id);
    if (!msgs.length) return thread;
    const latest = msgs[msgs.length - 1];
    const unread = msgs.filter((m) => !m.is_read && !String(m.direction || "").startsWith("outbound")).length;
    const contactId = thread.contact_id || msgs.find((m) => m.contact_id)?.contact_id || null;
    const campaignId = thread.campaign_id || msgs.find((m) => m.campaign_id)?.campaign_id || null;
    const mailboxId = thread.mailbox_id || msgs.find((m) => m.mailbox_id)?.mailbox_id || null;
    const inbound = [...msgs].reverse().find((m) => !String(m.direction || "").startsWith("outbound"));
    const leadEmail = thread.lead_email || inbound?.from_email || latest.to_email || latest.from_email || null;
    const hasInbound = msgs.some((m) => !String(m.direction || "").startsWith("outbound"));
    const tracked = !!(contactId || campaignId);
    const flaggedOthers = msgs.some((m) => m.is_others);
    let folder = thread.folder || "inbox";
    let isOthers = thread.is_others ? 1 : 0;
    if (!thread.trashed && !thread.archived && !thread.folder_locked) {
      if (!hasInbound) { folder = "sent"; isOthers = 0; }
      else if (flaggedOthers || !tracked) { folder = "others"; isOthers = 1; }
      else { folder = "inbox"; isOthers = 0; }
    }
    const othersSince = isOthers ? (thread.others_since || latest.received_at || nowISO()) : null;
    await run(env, `UPDATE threads SET subject=?, contact_id=?, campaign_id=?, mailbox_id=?, lead_email=?,
      latest_message_id=?, latest_direction=?, latest_at=?, unread_count=?, message_count=?, folder=?,
      is_others=?, others_since=?, classification=?, updated_at=? WHERE id=? AND org_id=?`,
      thread.subject || latest.subject || null, contactId, campaignId, mailboxId, leadEmail,
      latest.id, latest.direction || "inbound", latest.received_at || latest.created_at, unread, msgs.length,
      folder, isOthers, othersSince, inbound?.classification || thread.classification || null, nowISO(),
      thread.id, thread.org_id);
    return one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, thread.id, thread.org_id);
  }

  async function ensureThreadForMessage(env, msg) {
    if (msg.thread_id) {
      const t = await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, msg.thread_id, msg.org_id);
      if (t) return recomputeThread(env, t);
    }
    const key = threadKeyFor(msg);
    let thread = await one(env, `SELECT * FROM threads WHERE org_id=? AND thread_key=?`, msg.org_id, key);
    if (!thread) {
      const settings = await getSettings(env, msg.org_id);
      const id = uid();
      await run(env, `INSERT OR IGNORE INTO threads (id, org_id, thread_key, subject, contact_id, campaign_id,
        mailbox_id, lead_email, latest_at, folder, ai_agent_enabled, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, msg.org_id, key, msg.subject || null, msg.contact_id || null, msg.campaign_id || null,
        msg.mailbox_id || null, msg.from_email || msg.to_email || null, msg.received_at || nowISO(), "inbox",
        settings.ai_agent_default_enabled === false ? 0 : 1, nowISO(), nowISO());
      thread = await one(env, `SELECT * FROM threads WHERE org_id=? AND thread_key=?`, msg.org_id, key);
    }
    await run(env, `UPDATE inbox_messages SET thread_id=? WHERE id=? AND org_id=?`, thread.id, msg.id, msg.org_id);
    return recomputeThread(env, thread);
  }

  async function backfill(env, orgId, limit = 1000) {
    const rows = await all(env,
      `SELECT * FROM inbox_messages WHERE org_id=? AND (thread_id IS NULL OR thread_id='') ORDER BY received_at ASC LIMIT ?`,
      orgId, limit).catch(() => []);
    for (const msg of rows) await ensureThreadForMessage(env, msg);
    return rows.length;
  }

  async function getThread(env, orgId, id) {
    await backfill(env, orgId, 200);
    return one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, id, orgId);
  }

  // ---- ignore phrases (sync suppression) ----
  async function shouldIgnore(env, orgId, msg = {}) {
    const settings = await getSettings(env, orgId);
    if (settings.smart_warmup_filter !== false &&
        (msg.is_warmup || msg.warmup_token || msg.warmup_task_id ||
         /x-warmbly-warmup/i.test(String(msg.headers || "")))) {
      return { ignored: true, reason: "warmup_mail", phrase: null };
    }
    const phrases = await all(env,
      `SELECT * FROM inbox_ignore_phrases WHERE org_id=? AND enabled=1`, orgId).catch(() => []);
    const fields = {
      subject: String(msg.subject || "").toLowerCase(),
      body: String(msg.body || msg.text || "").toLowerCase(),
      from: String(msg.from_email || msg.from || "").toLowerCase(),
    };
    for (const p of phrases) {
      const needle = String(p.phrase || "").trim().toLowerCase();
      if (!needle) continue;
      const scopes = p.scope && p.scope !== "any" ? [p.scope] : ["subject", "body", "from"];
      if (scopes.some((s) => fields[s] && fields[s].includes(needle))) {
        return { ignored: true, reason: "ignore_phrase", phrase: p.phrase, phrase_id: p.id };
      }
    }
    return { ignored: false, reason: null, phrase: null };
  }

  // ---- sending (simulated-safe) ----
  function validRecipients(list) {
    const out = asArray(list).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    return out.every((e) => isEmail(e)) ? out : null;
  }
  async function validateAttachments(env, orgId, attachments) {
    const list = Array.isArray(attachments) ? attachments : [];
    if (list.length > 10) return { error: "At most 10 attachments are allowed." };
    const out = [];
    for (const a of list) {
      const size = Number(a?.size || 0);
      if (size > 10 * 1024 * 1024) return { error: "Each attachment must be 10 MB or smaller." };
      let blobKey = a?.blob_key || null;
      if (a?.id) {
        const row = await one(env, `SELECT * FROM attachments WHERE id=? AND org_id=?`, a.id, orgId).catch(() => null);
        if (!row) return { error: "Attachment not found." };
        blobKey = row.blob_key;
        out.push({ id: row.id, filename: row.filename, content_type: row.content_type, size: row.size, blob_key: blobKey });
      } else {
        out.push({ filename: a?.filename || "attachment", content_type: a?.content_type || null, size, blob_key: blobKey });
      }
    }
    return { attachments: out };
  }

  async function insertOutboundMessage(env, orgId, thread, fields, status) {
    const id = uid();
    await run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email,
      to_email, cc, bcc, subject, body, classification, is_read, direction, received_at, created_at,
      thread_id, folder, attachments_json, message_id, in_reply_to, references_header)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, fields.mailbox_id || null, thread?.contact_id || fields.contact_id || null,
      thread?.campaign_id || fields.campaign_id || null, fields.from_email || fields.to[0],
      fields.to.join(","), fields.cc.join(",") || null, fields.bcc.join(",") || null,
      fields.subject || null, fields.body, "unclassified", 1,
      status === "sent" ? "outbound" : "outbound_simulated", nowISO(), nowISO(),
      thread?.id || null, "sent", JSON.stringify(fields.attachments || []),
      fields.message_id || null, fields.in_reply_to || null, fields.references_header || null);
    if (thread) await recomputeThread(env, await one(env, `SELECT * FROM threads WHERE id=?`, thread.id));
    return id;
  }

  // Creates a scheduled_sends row (kind=inbox_reply|compose|ai_reply). When
  // due immediately and the mailbox is simulated/absent, records a simulated
  // outbound message and never touches a real transport. Real mailboxes go
  // through deps.v2.deliverSend, which must honor kind/body/cc/bcc/thread
  // headers on the row (coordinator integration note).
  async function sendOrSchedule(env, orgId, auth, opts) {
    const sendAt = opts.send_at ? new Date(opts.send_at) : null;
    if (opts.send_at && (isNaN(sendAt) || sendAt.getTime() < Date.now() + 60000)) {
      return { error: "Scheduled sends must be at least 1 minute in the future.", status: 400 };
    }
    if (opts.timezone && !isValidTimezone(opts.timezone)) return { error: "Unknown timezone.", status: 400 };
    const mailbox = opts.mailbox_id
      ? await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, opts.mailbox_id, orgId)
      : (opts.thread?.mailbox_id
          ? await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, opts.thread.mailbox_id, orgId)
          : await one(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY created_at ASC LIMIT 1`, orgId));
    if (opts.mailbox_id && !mailbox) return { error: "Mailbox not found.", status: 404 };
    const suppressed = await findBlock(one, env, orgId, opts.to[0],
      { campaignId: opts.thread?.campaign_id || opts.campaign_id || null });
    if (suppressed && !opts.force) return { error: "This address is suppressed or on the blocklist.", status: 409, code: "blocklisted", blocked: suppressed };

    const sendId = uid();
    const messageId = `<${sendId}@${(mailbox?.email || "warmbly").split("@")[1] || "warmbly"}>`;
    await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id,
      to_email, subject, status, scheduled_at, tracking_token, created_at, kind, thread_id, body, cc, bcc,
      attachments_json, timezone, in_reply_to, references_header, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      sendId, orgId, opts.thread?.campaign_id || opts.campaign_id || null, null,
      opts.thread?.contact_id || opts.contact_id || null, mailbox?.id || null, opts.to[0],
      opts.subject || null, sendAt ? "scheduled" : "sending",
      sendAt ? sendAt.toISOString() : nowISO(), uid(), nowISO(), opts.kind || "inbox_reply",
      opts.thread?.id || null, opts.body, opts.cc.join(",") || null, opts.bcc.join(",") || null,
      JSON.stringify(opts.attachments || []), opts.timezone || null,
      opts.in_reply_to || null, opts.references_header || null, auth?.user_id || null);

    if (sendAt) {
      await emit(env, orgId, "inbox_scheduled", { send_id: sendId, thread_id: opts.thread?.id || null });
      return { id: sendId, status: "scheduled", scheduled_at: sendAt.toISOString(), timezone: opts.timezone || null };
    }
    const fields = { ...opts, mailbox_id: mailbox?.id || null, from_email: mailbox?.email || null, message_id: messageId };
    if (!mailbox || !mailbox.transport || mailbox.transport === "simulated") {
      await run(env, `UPDATE scheduled_sends SET status='simulated_sent', sent_at=? WHERE id=?`, nowISO(), sendId);
      const msgId = await insertOutboundMessage(env, orgId, opts.thread, fields, "simulated_sent");
      await emit(env, orgId, "inbox_message", { message_id: msgId, thread_id: opts.thread?.id || null, direction: "outbound" });
      return { id: sendId, message_id: msgId, status: "simulated_sent", simulated: true };
    }
    let result = "failed";
    try {
      const row = await one(env, `SELECT * FROM scheduled_sends WHERE id=?`, sendId);
      result = await deps.v2.deliverSend(env, row);
    } catch (e) {
      await run(env, `UPDATE scheduled_sends SET status='failed', error=? WHERE id=?`,
        String(e?.message || e).slice(0, 500), sendId).catch(() => {});
      return { error: "Reply could not be sent.", status: 502, id: sendId };
    }
    if (result === "sent" || result === "simulated_sent") {
      const msgId = await insertOutboundMessage(env, orgId, opts.thread, fields, result);
      await emit(env, orgId, "inbox_message", { message_id: msgId, thread_id: opts.thread?.id || null, direction: "outbound" });
      return { id: sendId, message_id: msgId, status: result, simulated: result === "simulated_sent" };
    }
    return { error: "Reply could not be sent (" + result + ").", status: 502, id: sendId, send_status: result };
  }

  async function deliverScheduledRow(env, row) {
    const claim = await run(env, `UPDATE scheduled_sends SET status='sending' WHERE id=? AND status='scheduled'`, row.id);
    if (!claim.meta?.changes) return "skipped";
    const thread = row.thread_id ? await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, row.thread_id, row.org_id) : null;
    const mailbox = row.mailbox_id ? await one(env, `SELECT * FROM mailboxes WHERE id=?`, row.mailbox_id) : null;
    const fields = { to: [row.to_email], cc: asArray(row.cc), bcc: asArray(row.bcc), subject: row.subject,
      body: row.body || "", attachments: parseJSON(row.attachments_json, []), mailbox_id: row.mailbox_id,
      from_email: mailbox?.email || null, in_reply_to: row.in_reply_to, references_header: row.references_header,
      contact_id: row.contact_id, campaign_id: row.campaign_id };
    if (!mailbox || !mailbox.transport || mailbox.transport === "simulated") {
      await run(env, `UPDATE scheduled_sends SET status='simulated_sent', sent_at=? WHERE id=?`, nowISO(), row.id);
      await insertOutboundMessage(env, row.org_id, thread, fields, "simulated_sent");
      return "simulated_sent";
    }
    try {
      const result = await deps.v2.deliverSend(env, { ...row, status: "sending" });
      if (result === "sent" || result === "simulated_sent") {
        await insertOutboundMessage(env, row.org_id, thread, fields, result);
      }
      return result;
    } catch (e) {
      await run(env, `UPDATE scheduled_sends SET status='failed', error=? WHERE id=?`,
        String(e?.message || e).slice(0, 500), row.id).catch(() => {});
      return "failed";
    }
  }

  async function markRepliedStats(env, orgId, thread, contactId) {
    const contact = contactId ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, contactId, orgId) : null;
    if (contact) {
      await run(env, `UPDATE contacts SET status='replied', last_replied_at=?, reply_count=COALESCE(reply_count,0)+1,
        updated_at=? WHERE id=? AND org_id=?`, nowISO(), nowISO(), contact.id, orgId).catch(async () => {
        await run(env, `UPDATE contacts SET status='replied', updated_at=? WHERE id=? AND org_id=?`, nowISO(), contact.id, orgId);
      });
      await run(env, `UPDATE scheduled_sends SET status='cancelled', error='replied'
        WHERE org_id=? AND contact_id=? AND status IN ('queued','paused') AND COALESCE(kind,'campaign')='campaign'`,
        orgId, contact.id).catch(() => {});
    }
    await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at)
      VALUES (?,?,?,?,?,?,?)`, uid(), orgId, null, contactId || null, thread?.campaign_id || null, "replied", nowISO()).catch(() => {});
    await logActivity(env, orgId, "reply_associated", "thread", thread?.id, thread?.lead_email || "");
    try { await fireEvent(env, orgId, "email.replied", { thread_id: thread?.id, contact_id: contactId, email: thread?.lead_email }); } catch {}
    try { await deps.fireWebhooks?.(env, orgId, "email.replied", { thread_id: thread?.id, contact_id: contactId, email: thread?.lead_email }); } catch {}
  }

  // ---- bulk jobs ----
  async function applyBulkAction(env, orgId, auth, action, thread, params) {
    const now = nowISO();
    switch (action) {
      case "archive": await run(env, `UPDATE threads SET archived=1, folder='archive', updated_at=? WHERE id=?`, now, thread.id); break;
      case "unarchive": await run(env, `UPDATE threads SET archived=0, folder='inbox', folder_locked=1, updated_at=? WHERE id=?`, now, thread.id); break;
      case "trash": await run(env, `UPDATE threads SET trashed=1, folder='trash', updated_at=? WHERE id=?`, now, thread.id); break;
      case "restore": await run(env, `UPDATE threads SET trashed=0, archived=0, folder='inbox', folder_locked=1, is_others=0, others_since=NULL, updated_at=? WHERE id=?`, now, thread.id); break;
      case "star": await run(env, `UPDATE threads SET starred=1, updated_at=? WHERE id=?`, now, thread.id); break;
      case "unstar": await run(env, `UPDATE threads SET starred=0, updated_at=? WHERE id=?`, now, thread.id); break;
      case "read":
        await run(env, `UPDATE inbox_messages SET is_read=1 WHERE org_id=? AND thread_id=?`, orgId, thread.id);
        await run(env, `UPDATE threads SET unread_count=0, updated_at=? WHERE id=?`, now, thread.id); break;
      case "unread": await run(env, `UPDATE threads SET unread_count=MAX(unread_count,1), updated_at=? WHERE id=?`, now, thread.id); break;
      case "assign": await run(env, `UPDATE threads SET assigned_to=?, updated_at=? WHERE id=?`, params.assigned_to || null, now, thread.id); break;
      case "move_to_inbox": await run(env, `UPDATE threads SET folder='inbox', folder_locked=1, is_others=0, others_since=NULL, archived=0, trashed=0, updated_at=? WHERE id=?`, now, thread.id); break;
      case "move_to_others": await run(env, `UPDATE threads SET folder='others', folder_locked=1, is_others=1, others_since=?, updated_at=? WHERE id=?`, now, now, thread.id); break;
      case "label": await run(env, `UPDATE threads SET label=?, updated_at=? WHERE id=?`, params.label || null, now, thread.id); break;
      case "blocklist": case "unsubscribe": {
        if (thread.lead_email) {
          await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
            uid(), orgId, String(thread.lead_email).toLowerCase(), action, "unibox_bulk", now);
          if (action === "blocklist") {
            // Also record a real Block List entry (deliverability module owns
            // the table) so the block is visible and removable there and the
            // send path's blocklist check stops future sends.
            await run(env, `INSERT OR IGNORE INTO blocklist (id, org_id, kind, value, reason, source, skip_webhooks, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?)`, uid(), orgId, "email", String(thread.lead_email).toLowerCase(),
              "Blocked from Unibox", "unibox", 0, now, now).catch(() => {});
          }
        }
        if (action === "unsubscribe" && thread.contact_id) {
          await run(env, `UPDATE contacts SET status='unsubscribed', updated_at=? WHERE id=? AND org_id=?`, now, thread.contact_id, orgId);
        }
        break;
      }
      case "contact_status":
        if (thread.contact_id && params.status) {
          await run(env, `UPDATE contacts SET status=?, updated_at=? WHERE id=? AND org_id=?`, params.status, now, thread.contact_id, orgId);
        }
        break;
      case "follow_up":
        await run(env, `INSERT INTO inbox_reminders (id, org_id, thread_id, user_id, title, due_at, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, uid(), orgId, thread.id, auth?.user_id || null,
          params.title || "Follow up", params.due_at || new Date(Date.now() + 86400000).toISOString(), "open", now, now);
        break;
      default: throw new Error("Unknown bulk action");
    }
  }

  async function processBulkJob(env, jobId) {
    const job = await one(env, `SELECT * FROM inbox_bulk_jobs WHERE id=?`, jobId);
    if (!job || job.status === "completed") return job;
    const claim = await run(env, `UPDATE inbox_bulk_jobs SET status='running', updated_at=? WHERE id=? AND status IN ('queued','failed')`,
      nowISO(), jobId);
    if (!claim.meta?.changes) return one(env, `SELECT * FROM inbox_bulk_jobs WHERE id=?`, jobId);
    const ids = parseJSON(job.thread_ids_json, []).slice(0, 5000);
    const params = parseJSON(job.params_json, {});
    let processed = 0, succeeded = 0, failed = 0;
    for (let i = 0; i < ids.length; i += 100) {
      for (const id of ids.slice(i, i + 100)) {
        processed++;
        try {
          const thread = await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, id, job.org_id);
          if (!thread) { failed++; continue; }
          await applyBulkAction(env, job.org_id, { user_id: job.user_id }, job.action, thread, params);
          succeeded++;
        } catch { failed++; }
      }
      await run(env, `UPDATE inbox_bulk_jobs SET processed=?, succeeded=?, failed=?, updated_at=? WHERE id=?`,
        processed, succeeded, failed, nowISO(), jobId);
      await emit(env, job.org_id, "inbox_bulk_progress", { job_id: jobId, processed, total: ids.length, succeeded, failed });
    }
    await run(env, `UPDATE inbox_bulk_jobs SET status='completed', processed=?, succeeded=?, failed=?,
      completed_at=?, updated_at=? WHERE id=?`, processed, succeeded, failed, nowISO(), nowISO(), jobId);
    await emit(env, job.org_id, "inbox_bulk_completed", { job_id: jobId, processed, succeeded, failed });
    return one(env, `SELECT * FROM inbox_bulk_jobs WHERE id=?`, jobId);
  }

  function presentThread(t) {
    if (!t) return t;
    return { ...t, starred: !!t.starred, archived: !!t.archived, trashed: !!t.trashed,
      ai_agent_enabled: t.ai_agent_enabled == null ? true : !!t.ai_agent_enabled, is_others: !!t.is_others };
  }
  function presentJob(j) {
    if (!j) return j;
    const { thread_ids_json, params_json, ...rest } = j;
    return { ...rest, params: parseJSON(params_json, {}) };
  }

  // Generic org-scoped CRUD for notes/reminders/templates/profiles/phrases.
  const CRUD = {
    notes: { table: "inbox_notes", fields: ["thread_id", "body"], required: ["thread_id", "body"] },
    reminders: { table: "inbox_reminders", fields: ["thread_id", "title", "due_at", "status"], required: ["thread_id", "due_at"] },
    templates: { table: "reply_templates", fields: ["name", "subject", "body"], required: ["name", "body"] },
    "filter-profiles": { table: "inbox_filter_profiles", fields: ["name", "filters_json"], required: ["name"] },
    "ignore-phrases": { table: "inbox_ignore_phrases", fields: ["phrase", "scope", "enabled"], required: ["phrase"] },
  };
  async function crud(req, env, orgId, auth, seg, method) {
    const cfg = CRUD[seg[2]];
    if (!cfg) return null;
    const id = seg[3];
    if (!id && method === "GET") {
      const threadId = new URL(req.url).searchParams.get("thread_id");
      const rows = threadId && cfg.fields.includes("thread_id")
        ? await all(env, `SELECT * FROM ${cfg.table} WHERE org_id=? AND thread_id=? ORDER BY created_at DESC LIMIT 500`, orgId, threadId)
        : await all(env, `SELECT * FROM ${cfg.table} WHERE org_id=? ORDER BY created_at DESC LIMIT 500`, orgId);
      return json(rows.map((r) => cfg.table === "inbox_filter_profiles"
        ? { ...r, filters: parseJSON(r.filters_json, {}) } : r));
    }
    if (!id && method === "POST") {
      const d = await bodyJSON(req);
      if (cfg.table === "inbox_filter_profiles" && d.filters !== undefined) d.filters_json = JSON.stringify(d.filters || {});
      for (const f of cfg.required) if (d[f] === undefined || String(d[f]).trim() === "") return fail(f + " is required");
      if (cfg.fields.includes("thread_id")) {
        const t = await getThread(env, orgId, d.thread_id);
        if (!t) return fail("Thread not found", 404);
      }
      const newId = uid();
      const cols = ["id", "org_id"], vals = [newId, orgId];
      if (["inbox_notes", "inbox_reminders", "inbox_filter_profiles"].includes(cfg.table)) { cols.push("user_id"); vals.push(auth.user_id || null); }
      for (const f of cfg.fields) {
        if (d[f] === undefined) continue;
        cols.push(f); vals.push(typeof d[f] === "boolean" ? (d[f] ? 1 : 0) : d[f]);
      }
      cols.push("created_at", "updated_at"); vals.push(nowISO(), nowISO());
      await run(env, `INSERT INTO ${cfg.table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...vals);
      return json(await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, newId, orgId), 201);
    }
    if (id && (method === "PATCH" || method === "PUT")) {
      const d = await bodyJSON(req);
      if (cfg.table === "inbox_filter_profiles" && d.filters !== undefined) d.filters_json = JSON.stringify(d.filters || {});
      const sets = [], vals = [];
      for (const f of cfg.fields) {
        if (d[f] === undefined) continue;
        sets.push(f + "=?"); vals.push(typeof d[f] === "boolean" ? (d[f] ? 1 : 0) : d[f]);
      }
      if (!sets.length) return fail("Nothing to update");
      sets.push("updated_at=?"); vals.push(nowISO(), id, orgId);
      await run(env, `UPDATE ${cfg.table} SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      const row = await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, id, orgId);
      return row ? json(row) : fail("Not found", 404);
    }
    if (id && method === "DELETE") {
      await run(env, `DELETE FROM ${cfg.table} WHERE id=? AND org_id=?`, id, orgId);
      return json({ deleted: true });
    }
    if (id && method === "GET") {
      const row = await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, id, orgId);
      return row ? json(row) : fail("Not found", 404);
    }
    return fail("Not found", 404);
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "inbox2") return null;
    if (!auth?.org_id) return failCode("Authentication required.", 401, "unauthorized");
    const orgId = auth.org_id;
    const method = req.method;
    const writeGuard = () => {
      if (auth.access_level === "read") return failCode("This API key is read-only.", 403, "read_only_key");
      return null;
    };
    if (method !== "GET") { const g = writeGuard(); if (g) return g; }
    // Client role may read and reply/compose, but not administer the inbox.
    if (auth.role === "client" && method !== "GET" &&
        !(seg[2] === "threads" && ["reply", "draft"].includes(seg[4])) && seg[2] !== "compose") {
      return failCode("Client access is read-only here.", 403, "client_read_only");
    }

    // Settings
    if (seg[2] === "settings" && !seg[3] && method === "GET") return json(await getSettings(env, orgId));
    if (seg[2] === "settings" && !seg[3] && (method === "PUT" || method === "PATCH")) {
      const d = await bodyJSON(req);
      const next = { ...(await getSettings(env, orgId)) };
      for (const k of Object.keys(DEFAULT_SETTINGS)) if (d[k] !== undefined) next[k] = d[k];
      next.others_retention_days = Math.min(90, Math.max(1, parseInt(next.others_retention_days, 10) || 7));
      await run(env, `INSERT INTO inbox_settings (org_id, settings_json, updated_at) VALUES (?,?,?)
        ON CONFLICT(org_id) DO UPDATE SET settings_json=excluded.settings_json, updated_at=excluded.updated_at`,
        orgId, JSON.stringify(next), nowISO());
      return json(next);
    }
    if (seg[2] === "settings" && seg[3] === "sync-every-email" && method === "PUT") {
      const d = await bodyJSON(req);
      const next = { ...(await getSettings(env, orgId)), sync_every_email: !!d.enabled };
      await run(env, `INSERT INTO inbox_settings (org_id, settings_json, updated_at) VALUES (?,?,?)
        ON CONFLICT(org_id) DO UPDATE SET settings_json=excluded.settings_json, updated_at=excluded.updated_at`,
        orgId, JSON.stringify(next), nowISO());
      return json(next);
    }

    if (seg[2] === "ignore-phrases" && seg[3] === "test" && method === "POST") {
      const d = await bodyJSON(req);
      return json(await shouldIgnore(env, orgId, d));
    }
    if (CRUD[seg[2]] && !(seg[2] === "templates" && seg[4] === "render")) {
      if (method !== "GET") { const g = requireWrite(auth); if (g && auth.role !== "client") return g; if (g) return g; }
      return crud(req, env, orgId, auth, seg, method);
    }
    if (seg[2] === "templates" && seg[4] === "render" && method === "POST") {
      const tpl = await one(env, `SELECT * FROM reply_templates WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!tpl) return fail("Template not found", 404);
      const d = await bodyJSON(req);
      const contact = d.contact_id ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, d.contact_id, orgId) : null;
      const vars = { first_name: contact?.first_name || "there", last_name: contact?.last_name || "",
        company: contact?.company || "", email: contact?.email || "", ...(d.variables || {}) };
      const render = (s) => String(s || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? vars[k] : m));
      return json({ subject: render(tpl.subject), body: render(tpl.body) });
    }

    // Bulk
    if (seg[2] === "bulk" && !seg[3] && method === "GET") {
      const rows = await all(env, `SELECT * FROM inbox_bulk_jobs WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgId);
      return json(rows.map(presentJob));
    }
    if (seg[2] === "bulk" && seg[3] && method === "GET") {
      const job = await one(env, `SELECT * FROM inbox_bulk_jobs WHERE id=? AND org_id=?`, seg[3], orgId);
      return job ? json(presentJob(job)) : fail("Bulk job not found", 404);
    }
    if (seg[2] === "bulk" && !seg[3] && method === "POST") {
      const d = await bodyJSON(req);
      if (!BULK_ACTIONS.includes(d.action)) return fail("Unknown bulk action");
      await backfill(env, orgId);
      let ids = asArray(d.thread_ids).map(String);
      if (!ids.length && d.filter && typeof d.filter === "object") {
        const folder = FOLDERS.includes(d.filter.folder) ? d.filter.folder : "inbox";
        const rows = await listThreads(env, orgId, new URLSearchParams({ folder, limit: "5000",
          ...(d.filter.search ? { search: d.filter.search } : {}),
          ...(d.filter.classification ? { classification: d.filter.classification } : {}) }));
        ids = rows.data.map((t) => t.id);
      }
      ids = [...new Set(ids)].slice(0, 5000);
      if (!ids.length) return fail("No threads selected");
      const idem = d.idempotency_key || null;
      if (idem) {
        const existing = await one(env, `SELECT * FROM inbox_bulk_jobs WHERE org_id=? AND idempotency_key=?`, orgId, idem);
        if (existing) return json({ ...presentJob(existing), idempotent_replay: true });
      }
      const jobId = uid();
      await run(env, `INSERT INTO inbox_bulk_jobs (id, org_id, user_id, action, params_json, thread_ids_json,
        total, status, idempotency_key, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        jobId, orgId, auth.user_id || null, d.action, JSON.stringify(d.params || {}), JSON.stringify(ids),
        ids.length, "queued", idem, nowISO(), nowISO());
      let queued = false;
      if (env.JOBS && typeof env.JOBS.send === "function") {
        try { await env.JOBS.send({ type: "inbox_bulk", job_id: jobId, org_id: orgId }); queued = true; } catch {}
      }
      if (!queued) await processBulkJob(env, jobId);
      const job = await one(env, `SELECT * FROM inbox_bulk_jobs WHERE id=?`, jobId);
      return json({ ...presentJob(job), queued }, 202);
    }

    // Scheduled sends
    if (seg[2] === "scheduled" && method === "GET" && !seg[3]) {
      const rows = await all(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND COALESCE(kind,'campaign')!='campaign'
        AND status IN ('scheduled','queued') ORDER BY scheduled_at ASC LIMIT 500`, orgId);
      return json(rows);
    }
    if (seg[2] === "scheduled" && seg[3] && (method === "DELETE" || (seg[4] === "cancel" && method === "POST"))) {
      const row = await one(env, `SELECT * FROM scheduled_sends WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!row) return fail("Scheduled send not found", 404);
      if (!["scheduled", "queued"].includes(row.status)) return fail("This send can no longer be cancelled", 409);
      await run(env, `UPDATE scheduled_sends SET status='cancelled', error='cancelled_by_user' WHERE id=?`, seg[3]);
      await emit(env, orgId, "inbox_scheduled_cancelled", { send_id: seg[3], thread_id: row.thread_id });
      return json({ id: seg[3], status: "cancelled" });
    }

    // Drafts (standalone list)
    if (seg[2] === "drafts" && method === "GET") {
      const rows = await all(env, `SELECT d.*, t.subject AS thread_subject, t.lead_email FROM inbox_drafts d
        LEFT JOIN threads t ON t.id=d.thread_id WHERE d.org_id=? ORDER BY d.updated_at DESC LIMIT 500`, orgId);
      return json(rows);
    }

    // Compose / one-off
    if (seg[2] === "compose" && method === "POST") {
      const d = await bodyJSON(req);
      const to = validRecipients(d.to || d.to_email);
      const cc = validRecipients(d.cc || []), bcc = validRecipients(d.bcc || []);
      if (!to?.length || !cc || !bcc) return fail("Valid recipient email addresses are required");
      if (!String(d.body || "").trim()) return fail("Message body is required");
      const att = await validateAttachments(env, orgId, d.attachments);
      if (att.error) return fail(att.error);
      let thread = null;
      if (d.thread_id) thread = await getThread(env, orgId, d.thread_id);
      if (!thread) {
        const key = threadKeyFor({ direction: "outbound", to_email: to[0], subject: d.subject });
        thread = await one(env, `SELECT * FROM threads WHERE org_id=? AND thread_key=?`, orgId, key);
        if (!thread) {
          const id = uid();
          await run(env, `INSERT INTO threads (id, org_id, thread_key, subject, contact_id, campaign_id, mailbox_id,
            lead_email, latest_at, folder, folder_locked, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            id, orgId, key, d.subject || null, d.contact_id || null, d.campaign_id || null, d.mailbox_id || null,
            to[0], nowISO(), "sent", 1, nowISO(), nowISO());
          thread = await one(env, `SELECT * FROM threads WHERE id=?`, id);
        }
      }
      const result = await sendOrSchedule(env, orgId, auth, { thread, to, cc, bcc, subject: d.subject || "",
        body: d.body, attachments: att.attachments, mailbox_id: d.mailbox_id, send_at: d.send_at,
        timezone: d.timezone, kind: "compose", contact_id: d.contact_id, force: !!d.force });
      if (result.error) return fail(result.error, result.status || 400);
      return json({ ...result, thread_id: thread.id }, 201);
    }

    // Reconcile untracked threads against known leads
    if (seg[2] === "reconcile" && method === "POST") {
      await backfill(env, orgId);
      const others = await all(env, `SELECT * FROM threads WHERE org_id=? AND folder='others' AND trashed=0 LIMIT 500`, orgId);
      let attached = 0;
      for (const t of others) {
        if (!t.lead_email) continue;
        const contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND lower(email)=lower(?)`, orgId, t.lead_email);
        if (!contact) continue;
        const send = await one(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 1`, orgId, contact.id);
        await run(env, `UPDATE threads SET contact_id=?, campaign_id=COALESCE(campaign_id,?), folder='inbox',
          folder_locked=1, is_others=0, others_since=NULL, updated_at=? WHERE id=?`,
          contact.id, send?.campaign_id || null, nowISO(), t.id);
        await run(env, `UPDATE inbox_messages SET contact_id=?, campaign_id=COALESCE(campaign_id,?) WHERE org_id=? AND thread_id=?`,
          contact.id, send?.campaign_id || null, orgId, t.id);
        await markRepliedStats(env, orgId, { ...t, campaign_id: send?.campaign_id || t.campaign_id }, contact.id);
        attached++;
      }
      return json({ attached, scanned: others.length });
    }

    // Threads
    if (seg[2] === "threads" && !seg[3] && method === "GET") {
      await backfill(env, orgId);
      return json(await listThreads(env, orgId, url.searchParams));
    }
    if (seg[2] === "unread-count" && method === "GET") {
      await backfill(env, orgId);
      const row = await one(env, `SELECT COALESCE(SUM(unread_count),0) AS n FROM threads
        WHERE org_id=? AND folder='inbox' AND trashed=0 AND archived=0`, orgId);
      return json({ unread_count: Number(row?.n || 0) });
    }
    if (seg[2] === "threads" && seg[3]) {
      const thread = await getThread(env, orgId, seg[3]);
      if (!thread) return fail("Thread not found", 404);
      const sub = seg[4];

      if (!sub && method === "GET") {
        const messages = await all(env, `SELECT * FROM inbox_messages WHERE org_id=? AND thread_id=?
          ORDER BY received_at ASC, created_at ASC, id ASC`, orgId, thread.id);
        for (const m of messages) { try { await deps.v2?.hydrateInbox?.(env, m); } catch {} }
        const draft = await one(env, `SELECT * FROM inbox_drafts WHERE org_id=? AND thread_id=?`, orgId, thread.id);
        const notes = await all(env, `SELECT * FROM inbox_notes WHERE org_id=? AND thread_id=? ORDER BY created_at DESC`, orgId, thread.id);
        const reminders = await all(env, `SELECT * FROM inbox_reminders WHERE org_id=? AND thread_id=? ORDER BY due_at ASC`, orgId, thread.id);
        const scheduled = await all(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND thread_id=?
          AND status IN ('scheduled','queued') ORDER BY scheduled_at ASC`, orgId, thread.id);
        const lead = thread.contact_id
          ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, thread.contact_id, orgId) : null;
        let timeline = [];
        try {
          const events = thread.contact_id ? await all(env, `SELECT id, event_type AS type, campaign_id, created_at
            FROM tracking_events WHERE org_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 100`, orgId, thread.contact_id) : [];
          const acts = await all(env, `SELECT id, action AS type, detail, created_at FROM activity
            WHERE org_id=? AND ((entity_type='thread' AND entity_id=?) OR (entity_type='contact' AND entity_id=?))
            ORDER BY created_at DESC LIMIT 100`, orgId, thread.id, thread.contact_id || "");
          timeline = [...events, ...acts].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        } catch {}
        return json({ thread: presentThread(thread), messages, draft, notes, reminders, scheduled, lead, timeline });
      }
      if (!sub && method === "PATCH") {
        const d = await bodyJSON(req);
        const sets = [], vals = [];
        const boolFields = { starred: "starred", archived: "archived", trashed: "trashed", ai_agent_enabled: "ai_agent_enabled" };
        for (const [k, col] of Object.entries(boolFields)) {
          if (d[k] !== undefined) { sets.push(col + "=?"); vals.push(d[k] ? 1 : 0); }
        }
        if (d.assigned_to !== undefined) { sets.push("assigned_to=?"); vals.push(d.assigned_to || null); }
        if (d.label !== undefined) { sets.push("label=?"); vals.push(d.label || null); }
        if (d.snoozed_until !== undefined) { sets.push("snoozed_until=?"); vals.push(d.snoozed_until || null); }
        if (d.folder !== undefined) {
          if (!["inbox", "others", "sent", "archive", "trash"].includes(d.folder)) return fail("Unknown folder");
          sets.push("folder=?", "folder_locked=1"); vals.push(d.folder);
          sets.push("archived=?"); vals.push(d.folder === "archive" ? 1 : 0);
          sets.push("trashed=?"); vals.push(d.folder === "trash" ? 1 : 0);
          sets.push("is_others=?"); vals.push(d.folder === "others" ? 1 : 0);
        }
        if (d.is_read !== undefined) {
          if (d.is_read) await run(env, `UPDATE inbox_messages SET is_read=1 WHERE org_id=? AND thread_id=?`, orgId, thread.id);
          sets.push("unread_count=?"); vals.push(d.is_read ? 0 : Math.max(1, thread.unread_count || 0));
        }
        if (!sets.length) return fail("Nothing to update");
        sets.push("updated_at=?"); vals.push(nowISO(), thread.id, orgId);
        await run(env, `UPDATE threads SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
        const updated = await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, thread.id, orgId);
        await emit(env, orgId, "inbox_thread_updated", { thread_id: thread.id });
        return json(presentThread(updated));
      }
      if (!sub && method === "DELETE") {
        if (url.searchParams.get("permanent") === "1") {
          await run(env, `DELETE FROM inbox_messages WHERE org_id=? AND thread_id=?`, orgId, thread.id);
          await run(env, `DELETE FROM inbox_drafts WHERE org_id=? AND thread_id=?`, orgId, thread.id);
          await run(env, `DELETE FROM threads WHERE id=? AND org_id=?`, thread.id, orgId);
          return json({ deleted: true, permanent: true });
        }
        await run(env, `UPDATE threads SET trashed=1, folder='trash', updated_at=? WHERE id=? AND org_id=?`, nowISO(), thread.id, orgId);
        return json({ deleted: true, trashed: true });
      }
      if (sub === "action" && method === "POST") {
        const d = await bodyJSON(req);
        const action = d.action;
        const map = { star: "star", unstar: "unstar", archive: "archive", unarchive: "unarchive",
          trash: "trash", restore: "restore", read: "read", unread: "unread", assign: "assign",
          move_to_inbox: "move_to_inbox", move_to_others: "move_to_others" };
        if (action === "ai_agent_on" || action === "ai_agent_off") {
          await run(env, `UPDATE threads SET ai_agent_enabled=?, agent_stopped_reason=?, updated_at=? WHERE id=? AND org_id=?`,
            action === "ai_agent_on" ? 1 : 0, action === "ai_agent_on" ? null : "disabled_by_user", nowISO(), thread.id, orgId);
        } else if (action === "snooze") {
          await run(env, `UPDATE threads SET snoozed_until=?, updated_at=? WHERE id=? AND org_id=?`,
            d.snoozed_until || new Date(Date.now() + 86400000).toISOString(), nowISO(), thread.id, orgId);
        } else if (map[action]) {
          await applyBulkAction(env, orgId, auth, map[action], thread, d);
        } else return fail("Unknown thread action");
        const updated = await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, thread.id, orgId);
        await emit(env, orgId, "inbox_thread_updated", { thread_id: thread.id, action });
        return json(presentThread(updated));
      }
      if (sub === "associate" && method === "POST") {
        const d = await bodyJSON(req);
        let contact = null;
        if (d.contact_id) contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, d.contact_id, orgId);
        else if (d.email || thread.lead_email) {
          const email = String(d.email || thread.lead_email).trim().toLowerCase();
          contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND lower(email)=lower(?)`, orgId, email);
          if (!contact && d.create_contact !== false && isEmail(email)) {
            const cid = uid();
            await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, status, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?)`, cid, orgId, email, d.first_name || null, d.last_name || null,
              d.company || null, "active", nowISO(), nowISO());
            contact = await one(env, `SELECT * FROM contacts WHERE id=?`, cid);
          }
        }
        if (!contact) return fail("Lead not found", 404);
        const send = await one(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 1`, orgId, contact.id);
        await run(env, `UPDATE threads SET contact_id=?, campaign_id=COALESCE(campaign_id,?), folder='inbox',
          folder_locked=1, is_others=0, others_since=NULL, archived=0, trashed=0, updated_at=? WHERE id=? AND org_id=?`,
          contact.id, send?.campaign_id || null, nowISO(), thread.id, orgId);
        await run(env, `UPDATE inbox_messages SET contact_id=?, campaign_id=COALESCE(campaign_id,?), is_others=0, folder='inbox'
          WHERE org_id=? AND thread_id=?`, contact.id, send?.campaign_id || null, orgId, thread.id);
        const updated = await one(env, `SELECT * FROM threads WHERE id=?`, thread.id);
        await markRepliedStats(env, orgId, updated, contact.id);
        await emit(env, orgId, "inbox_thread_updated", { thread_id: thread.id, associated_contact_id: contact.id });
        return json({ thread: presentThread(updated), contact_id: contact.id, marked_replied: true });
      }
      if (sub === "attach" && method === "POST") {
        const d = await bodyJSON(req);
        let contactId = d.contact_id || thread.contact_id;
        let campaignId = d.campaign_id || thread.campaign_id;
        let matchedSend = null;
        if (d.send_id) matchedSend = await one(env, `SELECT * FROM scheduled_sends WHERE id=? AND org_id=?`, d.send_id, orgId);
        if (!matchedSend && thread.lead_email) {
          matchedSend = await one(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND lower(to_email)=lower(?)
            ORDER BY created_at DESC LIMIT 1`, orgId, thread.lead_email);
        }
        if (matchedSend) { contactId = contactId || matchedSend.contact_id; campaignId = campaignId || matchedSend.campaign_id; }
        if (!contactId && thread.lead_email) {
          const c = await one(env, `SELECT * FROM contacts WHERE org_id=? AND lower(email)=lower(?)`, orgId, thread.lead_email);
          contactId = c?.id || null;
        }
        if (!contactId) return fail("No matching lead found to attach", 404);
        await run(env, `UPDATE threads SET contact_id=?, campaign_id=?, folder='inbox', folder_locked=1,
          is_others=0, others_since=NULL, updated_at=? WHERE id=? AND org_id=?`,
          contactId, campaignId || null, nowISO(), thread.id, orgId);
        await run(env, `UPDATE inbox_messages SET contact_id=?, campaign_id=?, is_others=0 WHERE org_id=? AND thread_id=?`,
          contactId, campaignId || null, orgId, thread.id);
        const updated = await one(env, `SELECT * FROM threads WHERE id=?`, thread.id);
        await markRepliedStats(env, orgId, updated, contactId);
        return json({ thread: presentThread(updated), contact_id: contactId, campaign_id: campaignId,
          matched_send_id: matchedSend?.id || null, marked_replied: true });
      }
      if (sub === "draft" && method === "GET") {
        return json(await one(env, `SELECT * FROM inbox_drafts WHERE org_id=? AND thread_id=?`, orgId, thread.id));
      }
      if (sub === "draft" && (method === "PUT" || method === "POST")) {
        const d = await bodyJSON(req);
        const existing = await one(env, `SELECT * FROM inbox_drafts WHERE org_id=? AND thread_id=?`, orgId, thread.id);
        if (existing) {
          await run(env, `UPDATE inbox_drafts SET user_id=?, to_email=?, cc=?, bcc=?, subject=?, body=?,
            attachments_json=?, updated_at=? WHERE id=?`,
            auth.user_id || null, d.to_email || d.to || existing.to_email,
            Array.isArray(d.cc) ? d.cc.join(",") : (d.cc ?? existing.cc),
            Array.isArray(d.bcc) ? d.bcc.join(",") : (d.bcc ?? existing.bcc),
            d.subject ?? existing.subject, d.body ?? existing.body,
            d.attachments ? JSON.stringify(d.attachments) : existing.attachments_json, nowISO(), existing.id);
          return json(await one(env, `SELECT * FROM inbox_drafts WHERE id=?`, existing.id));
        }
        const id = uid();
        await run(env, `INSERT INTO inbox_drafts (id, org_id, thread_id, user_id, to_email, cc, bcc, subject, body,
          attachments_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, thread.id, auth.user_id || null, d.to_email || d.to || thread.lead_email,
          Array.isArray(d.cc) ? d.cc.join(",") : (d.cc || null),
          Array.isArray(d.bcc) ? d.bcc.join(",") : (d.bcc || null),
          d.subject || ("Re: " + (thread.subject || "")), d.body || "",
          JSON.stringify(d.attachments || []), nowISO(), nowISO());
        return json(await one(env, `SELECT * FROM inbox_drafts WHERE id=?`, id), 201);
      }
      if (sub === "draft" && method === "DELETE") {
        await run(env, `DELETE FROM inbox_drafts WHERE org_id=? AND thread_id=?`, orgId, thread.id);
        return json({ deleted: true });
      }
      if ((sub === "reply" || sub === "scheduled-replies") && method === "POST") {
        const d = await bodyJSON(req);
        if (!String(d.body || "").trim()) return fail("Reply body is required");
        const latest = await one(env, `SELECT * FROM inbox_messages WHERE org_id=? AND thread_id=?
          ORDER BY received_at DESC, created_at DESC LIMIT 1`, orgId, thread.id);
        const mode = d.mode || "reply";
        let to = validRecipients(d.to || d.to_email || []);
        let cc = validRecipients(d.cc || []);
        const bcc = validRecipients(d.bcc || []);
        if (!cc || !bcc) return fail("Valid cc and bcc addresses are required");
        if (!to?.length) {
          if (mode === "forward") return fail("Forward recipient is required");
          to = validRecipients(thread.lead_email || latest?.from_email || "");
        }
        if (!to?.length) return fail("Recipient is required");
        if (mode === "reply_all" && latest) {
          const extra = [...asArray(latest.cc), latest.from_email].filter(Boolean)
            .map((e) => String(e).trim().toLowerCase()).filter((e) => isEmail(e) && !to.includes(e));
          cc = [...new Set([...cc, ...extra])];
        }
        const att = await validateAttachments(env, orgId, d.attachments);
        if (att.error) return fail(att.error);
        const subject = d.subject || (mode === "forward"
          ? "Fwd: " + normalizeSubject(thread.subject).replace(/^./, (c) => c.toUpperCase())
          : "Re: " + (thread.subject || "").replace(/^(re:\s*)+/i, ""));
        const sendAt = sub === "scheduled-replies" ? (d.send_at || d.scheduled_at) : d.send_at;
        if (sub === "scheduled-replies" && !sendAt) return fail("send_at is required for a scheduled reply");
        const refs = [referenceIds(latest || {}).join(" "), cleanMessageId(latest?.message_id)].filter(Boolean).join(" ");
        const result = await sendOrSchedule(env, orgId, auth, { thread, to, cc, bcc, subject, body: d.body,
          attachments: att.attachments, mailbox_id: d.mailbox_id, send_at: sendAt, timezone: d.timezone,
          kind: "inbox_reply", in_reply_to: latest?.message_id || null,
          references_header: refs || null, force: !!d.force });
        if (result.error) return fail(result.error, result.status || 400);
        if (!sendAt) await run(env, `DELETE FROM inbox_drafts WHERE org_id=? AND thread_id=?`, orgId, thread.id);
        await run(env, `UPDATE inbox_messages SET is_read=1 WHERE org_id=? AND thread_id=?`, orgId, thread.id);
        await run(env, `UPDATE threads SET unread_count=0, updated_at=? WHERE id=?`, nowISO(), thread.id);
        return json({ ...result, thread_id: thread.id, mode, to, cc, bcc }, 201);
      }
      if (sub === "notes" && method === "GET") {
        return json(await all(env, `SELECT * FROM inbox_notes WHERE org_id=? AND thread_id=? ORDER BY created_at DESC`, orgId, thread.id));
      }
      if (sub === "notes" && method === "POST") {
        const d = await bodyJSON(req);
        if (!String(d.body || "").trim()) return fail("Note body is required");
        const id = uid();
        await run(env, `INSERT INTO inbox_notes (id, org_id, thread_id, user_id, body, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?)`, id, orgId, thread.id, auth.user_id || null, d.body, nowISO(), nowISO());
        return json(await one(env, `SELECT * FROM inbox_notes WHERE id=?`, id), 201);
      }
      if (sub === "reminders" && method === "GET") {
        return json(await all(env, `SELECT * FROM inbox_reminders WHERE org_id=? AND thread_id=? ORDER BY due_at ASC`, orgId, thread.id));
      }
      if (sub === "reminders" && method === "POST") {
        const d = await bodyJSON(req);
        if (!d.due_at || isNaN(new Date(d.due_at))) return fail("A valid due_at is required");
        const id = uid();
        await run(env, `INSERT INTO inbox_reminders (id, org_id, thread_id, user_id, title, due_at, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, id, orgId, thread.id, auth.user_id || null, d.title || "Follow up",
          new Date(d.due_at).toISOString(), "open", nowISO(), nowISO());
        return json(await one(env, `SELECT * FROM inbox_reminders WHERE id=?`, id), 201);
      }
      return fail("Not found", 404);
    }
    return fail("Not found", 404);
  }

  async function listThreads(env, orgId, params) {
    const get = (k) => (params instanceof URLSearchParams ? params.get(k) : params[k]);
    let folder = get("folder") || "inbox";
    let profileFilters = {};
    const profileId = get("filter_profile_id");
    if (profileId) {
      const profile = await one(env, `SELECT * FROM inbox_filter_profiles WHERE id=? AND org_id=?`, profileId, orgId);
      if (profile) profileFilters = parseJSON(profile.filters_json, {});
      if (profileFilters.folder) folder = profileFilters.folder;
    }
    if (!FOLDERS.includes(folder)) folder = "inbox";
    const limit = Math.min(5000, Math.max(1, parseInt(get("limit") || "50", 10) || 50));
    const where = ["t.org_id=?"], binds = [orgId];
    if (folder === "inbox") where.push("t.folder='inbox'", "t.trashed=0", "t.archived=0");
    else if (folder === "others") where.push("t.folder='others'", "t.trashed=0", "t.archived=0");
    else if (folder === "sent") where.push("t.folder='sent'", "t.trashed=0");
    else if (folder === "starred") where.push("t.starred=1", "t.trashed=0");
    else if (folder === "archive") where.push("t.archived=1", "t.trashed=0");
    else if (folder === "trash") where.push("t.trashed=1");
    else if (folder === "drafts") where.push("EXISTS (SELECT 1 FROM inbox_drafts d WHERE d.thread_id=t.id AND d.org_id=t.org_id)", "t.trashed=0");
    else if (folder === "scheduled") where.push(`EXISTS (SELECT 1 FROM scheduled_sends s WHERE s.thread_id=t.id
      AND s.org_id=t.org_id AND s.status IN ('scheduled','queued') AND COALESCE(s.kind,'campaign')!='campaign')`, "t.trashed=0");

    const filterVal = (k) => get(k) || profileFilters[k];
    const search = String(filterVal("search") || "").trim();
    if (search) {
      where.push(`(t.subject LIKE ? OR t.lead_email LIKE ? OR EXISTS (SELECT 1 FROM inbox_messages m
        WHERE m.thread_id=t.id AND (m.body LIKE ? OR m.from_email LIKE ? OR m.subject LIKE ?)))`);
      const like = "%" + search + "%";
      binds.push(like, like, like, like, like);
    }
    for (const [param, col] of [["classification", "t.classification"], ["label", "t.label"],
        ["campaign_id", "t.campaign_id"], ["mailbox_id", "t.mailbox_id"],
        ["assigned_to", "t.assigned_to"], ["contact_id", "t.contact_id"]]) {
      const v = filterVal(param);
      if (v) { where.push(col + "=?"); binds.push(v); }
    }
    if (filterVal("unread") === "1" || filterVal("unread") === true) where.push("t.unread_count>0");
    if (filterVal("starred") === "1" || filterVal("starred") === true) where.push("t.starred=1");

    const cursorRaw = get("cursor") || get("starting_after") || "";
    if (cursorRaw) {
      try {
        const cur = JSON.parse(decodeURIComponent(escape(atob(String(cursorRaw).replace(/-/g, "+").replace(/_/g, "/")))));
        if (cur?.id) {
          where.push("(t.latest_at < ? OR (t.latest_at = ? AND t.id < ?))");
          binds.push(cur.c || "", cur.c || "", cur.id);
        }
      } catch {}
    }
    const rows = await all(env, `SELECT t.*, m.body AS preview, m.from_email AS latest_from,
      c.first_name AS contact_first_name, c.last_name AS contact_last_name, c.company AS contact_company,
      mb.email AS mailbox_email,
      EXISTS (SELECT 1 FROM inbox_drafts d WHERE d.thread_id=t.id) AS has_draft
      FROM threads t
      LEFT JOIN inbox_messages m ON m.id=t.latest_message_id
      LEFT JOIN contacts c ON c.id=t.contact_id
      LEFT JOIN mailboxes mb ON mb.id=t.mailbox_id
      WHERE ${where.join(" AND ")} ORDER BY t.latest_at DESC, t.id DESC LIMIT ?`, ...binds, limit + 1);
    const hasMore = rows.length > limit;
    const data = (hasMore ? rows.slice(0, limit) : rows).map((t) => ({
      ...presentThread(t), preview: String(t.preview || "").slice(0, 240), has_draft: !!t.has_draft,
    }));
    const last = data[data.length - 1];
    const next = hasMore && last
      ? btoa(unescape(encodeURIComponent(JSON.stringify({ id: last.id, c: last.latest_at || "" }))))
          .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
      : null;
    const counts = {};
    for (const f of FOLDERS) {
      let sql;
      if (f === "drafts") sql = `SELECT COUNT(*) AS n FROM threads t WHERE t.org_id=? AND t.trashed=0 AND EXISTS (SELECT 1 FROM inbox_drafts d WHERE d.thread_id=t.id)`;
      else if (f === "scheduled") sql = `SELECT COUNT(*) AS n FROM threads t WHERE t.org_id=? AND t.trashed=0 AND EXISTS (SELECT 1 FROM scheduled_sends s WHERE s.thread_id=t.id AND s.status IN ('scheduled','queued') AND COALESCE(s.kind,'campaign')!='campaign')`;
      else if (f === "starred") sql = `SELECT COUNT(*) AS n FROM threads WHERE org_id=? AND starred=1 AND trashed=0`;
      else if (f === "archive") sql = `SELECT COUNT(*) AS n FROM threads WHERE org_id=? AND archived=1 AND trashed=0`;
      else if (f === "trash") sql = `SELECT COUNT(*) AS n FROM threads WHERE org_id=? AND trashed=1`;
      else sql = `SELECT COUNT(*) AS n FROM threads WHERE org_id=? AND folder='${f}' AND trashed=0 AND archived=0`;
      counts[f] = Number((await one(env, sql, orgId).catch(() => null))?.n || 0);
    }
    const unreadRow = await one(env, `SELECT COALESCE(SUM(unread_count),0) AS n FROM threads
      WHERE org_id=? AND folder='inbox' AND trashed=0 AND archived=0`, orgId);
    return { data, threads: data, folder, has_more: hasMore, next_starting_after: next, cursor: next,
      unread_count: Number(unreadRow?.n || 0), counts };
  }

  async function cron(env) {
    // Due scheduled replies/compose (ai_reply rows are owned by reply-agent).
    const due = await all(env, `SELECT * FROM scheduled_sends WHERE status='scheduled' AND scheduled_at<=?
      AND COALESCE(kind,'campaign') IN ('inbox_reply','compose') ORDER BY scheduled_at ASC LIMIT 100`, nowISO()).catch(() => []);
    for (const row of due) await deliverScheduledRow(env, row);
    // Reminders due.
    const reminders = await all(env, `SELECT * FROM inbox_reminders WHERE status='open' AND due_at<=? LIMIT 200`, nowISO()).catch(() => []);
    for (const r of reminders) {
      await run(env, `UPDATE inbox_reminders SET status='due', notified_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), r.id);
      await emit(env, r.org_id, "inbox_reminder_due", { reminder_id: r.id, thread_id: r.thread_id, title: r.title });
    }
    // Snoozed threads wake.
    await run(env, `UPDATE threads SET snoozed_until=NULL, updated_at=? WHERE snoozed_until IS NOT NULL AND snoozed_until<=?`,
      nowISO(), nowISO()).catch(() => {});
    // Others retention (default 7 days, per-org setting).
    const orgs = await all(env, `SELECT DISTINCT org_id FROM threads WHERE folder='others' AND trashed=0 AND starred=0`).catch(() => []);
    for (const { org_id } of orgs) {
      const settings = await getSettings(env, org_id);
      const cutoff = new Date(Date.now() - (settings.others_retention_days || 7) * 86400000).toISOString();
      const stale = await all(env, `SELECT id FROM threads WHERE org_id=? AND folder='others' AND trashed=0
        AND starred=0 AND COALESCE(others_since, latest_at)<? LIMIT 500`, org_id, cutoff);
      for (const t of stale) {
        await run(env, `DELETE FROM inbox_messages WHERE org_id=? AND thread_id=?`, org_id, t.id);
        await run(env, `DELETE FROM inbox_drafts WHERE org_id=? AND thread_id=?`, org_id, t.id);
        await run(env, `DELETE FROM threads WHERE id=? AND org_id=?`, t.id, org_id);
      }
      if (stale.length) await emit(env, org_id, "inbox_others_pruned", { count: stale.length });
    }
  }

  async function queue(env, body) {
    if (!body || body.type !== "inbox_bulk") return false;
    await processBulkJob(env, body.job_id);
    return true;
  }

  async function onInboxMessage(env, ctx = {}) {
    const msgId = ctx.message_id || ctx.id;
    const orgId = ctx.org_id;
    if (!msgId || !orgId) return;
    const msg = await one(env, `SELECT * FROM inbox_messages WHERE id=? AND org_id=?`, msgId, orgId).catch(() => null);
    if (!msg) return;
    const thread = await ensureThreadForMessage(env, msg);
    await emit(env, orgId, "inbox_thread_updated", { thread_id: thread?.id, message_id: msgId });
  }

  const openapi = [
    ["GET", "/api/inbox2/threads", "List threads by folder with cursor paging, filters and search"],
    ["GET", "/api/inbox2/threads/{id}", "Get a thread with messages, draft, notes, reminders and lead timeline"],
    ["PATCH", "/api/inbox2/threads/{id}", "Update thread flags, assignment, folder or AI agent toggle"],
    ["DELETE", "/api/inbox2/threads/{id}", "Move a thread to trash (permanent=1 deletes)"],
    ["POST", "/api/inbox2/threads/{id}/action", "Star, archive, trash, restore, read, assign, move or snooze a thread"],
    ["POST", "/api/inbox2/threads/{id}/associate", "Associate an Others thread to a lead and mark replied"],
    ["POST", "/api/inbox2/threads/{id}/attach", "Attach an untracked reply to its lead and campaign"],
    ["PUT", "/api/inbox2/threads/{id}/draft", "Save or replace the one draft for a thread"],
    ["DELETE", "/api/inbox2/threads/{id}/draft", "Delete a thread draft"],
    ["POST", "/api/inbox2/threads/{id}/reply", "Reply, reply-all or forward in thread (cc/bcc/attachments)"],
    ["POST", "/api/inbox2/threads/{id}/scheduled-replies", "Schedule a reply at least one minute ahead"],
    ["POST", "/api/inbox2/compose", "Compose a one-off email to any address"],
    ["GET", "/api/inbox2/scheduled", "List scheduled inbox sends"],
    ["POST", "/api/inbox2/scheduled/{id}/cancel", "Cancel a scheduled inbox send"],
    ["GET", "/api/inbox2/drafts", "List drafts"],
    ["POST", "/api/inbox2/bulk", "Start a bulk thread action job (up to 5000 threads)"],
    ["GET", "/api/inbox2/bulk/{id}", "Get bulk job progress"],
    ["POST", "/api/inbox2/reconcile", "Attach Others threads that match known leads"],
    ["GET", "/api/inbox2/settings", "Get master inbox settings"],
    ["PUT", "/api/inbox2/settings", "Update master inbox settings"],
    ["PUT", "/api/inbox2/settings/sync-every-email", "Toggle syncing every email, not only campaign mail"],
    ["GET", "/api/inbox2/unread-count", "Unread inbox count"],
    ["GET", "/api/inbox2/notes", "List inbox notes"],
    ["POST", "/api/inbox2/notes", "Create an inbox note"],
    ["GET", "/api/inbox2/reminders", "List inbox reminders"],
    ["POST", "/api/inbox2/reminders", "Create an inbox reminder"],
    ["GET", "/api/inbox2/templates", "List reply templates"],
    ["POST", "/api/inbox2/templates", "Create a reply template"],
    ["POST", "/api/inbox2/templates/{id}/render", "Render a reply template for a lead"],
    ["GET", "/api/inbox2/filter-profiles", "List saved inbox filter profiles"],
    ["POST", "/api/inbox2/filter-profiles", "Create a saved inbox filter profile"],
    ["GET", "/api/inbox2/ignore-phrases", "List sync ignore phrases"],
    ["POST", "/api/inbox2/ignore-phrases", "Create a sync ignore phrase"],
    ["POST", "/api/inbox2/ignore-phrases/test", "Test whether a message would be ignored on sync"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Unibox" }));

  return { tables, columns, routes, cron, queue, openapi, ui: INBOX_UI,
    hooks: { inbox_message_received: onInboxMessage, reply_received: onInboxMessage, message_synced: onInboxMessage },
    shouldIgnore, threadKeyFor, ensureThreadForMessage, backfill, processBulkJob, sendOrSchedule, deliverScheduledRow };
}

const INBOX_UI = `<script>
window._uniboxFolder = "inbox";
window._uniboxSearch = "";
window._uniboxServerSearch = "";
window._uniboxLabel = "";
window._uniboxBlockedOnly = false;
window._uniboxSelected = {};
window._uniboxThreads = [];
window._uniboxCounts = {};
window._uniboxBlocklist = [];
window._uniboxSelectedId = "";
window._uniboxPaneHtml = "";
window._uniboxPaneFor = "";
var UNIBOX_FOLDERS = [["inbox", "Inbox"], ["others", "Others"], ["scheduled", "Scheduled"], ["sent", "Sent"], ["starred", "Starred"], ["archive", "Archive"], ["drafts", "Drafts"], ["trash", "Trash"]];
function uniboxDomainOf(email) {
  var parts = String(email || "").toLowerCase().split("@");
  return parts.length > 1 ? parts[parts.length - 1] : "";
}
function uniboxBlockEntry(email) {
  var e = String(email || "").toLowerCase();
  var domain = uniboxDomainOf(e);
  var hit = null;
  (window._uniboxBlocklist || []).forEach(function (entry) {
    if (hit) return;
    var value = String(entry.value || "").toLowerCase();
    if ((entry.kind === "email" && value === e) || (entry.kind === "domain" && value === domain)) hit = entry;
  });
  return hit;
}
function uniboxSetFolder(f) {
  window._uniboxFolder = f;
  window._uniboxSelected = {};
  render();
}
function uniboxSetLabel(label) {
  window._uniboxLabel = window._uniboxLabel === label ? "" : label;
  paintUnibox();
}
function uniboxToggleBlockedOnly() {
  window._uniboxBlockedOnly = !window._uniboxBlockedOnly;
  paintUnibox();
}
function uniboxSearchInput(node) {
  window._uniboxSearch = String(node.value || "").trim();
  paintUnibox();
}
function uniboxSearch() {
  var node = el("unibox-search");
  window._uniboxSearch = node ? String(node.value || "").trim() : "";
  window._uniboxServerSearch = window._uniboxSearch;
  render();
}
function clearUniboxSearch() {
  window._uniboxSearch = "";
  var node = el("unibox-search");
  if (node) node.value = "";
  if (window._uniboxServerSearch) {
    window._uniboxServerSearch = "";
    render();
  } else paintUnibox();
}
function clearUniboxFilters() {
  window._uniboxSearch = "";
  window._uniboxLabel = "";
  window._uniboxBlockedOnly = false;
  var node = el("unibox-search");
  if (node) node.value = "";
  if (window._uniboxServerSearch || window._uniboxFolder !== "inbox") {
    window._uniboxServerSearch = "";
    window._uniboxFolder = "inbox";
    render();
  } else paintUnibox();
}
function filteredUniboxThreads() {
  var needle = window._uniboxSearch.toLowerCase();
  return window._uniboxThreads.filter(function (t) {
    var label = t.classification || t.label || "unclassified";
    if (window._uniboxLabel && label !== window._uniboxLabel) return false;
    if (window._uniboxBlockedOnly && !uniboxBlockEntry(t.lead_email)) return false;
    if (!needle || window._uniboxServerSearch === window._uniboxSearch) return true;
    var hay = [t.lead_email, t.subject, t.preview, t.contact_first_name, t.contact_last_name, t.contact_company, label].join(" ").toLowerCase();
    return hay.indexOf(needle) >= 0;
  });
}
function uniboxToggle(id, box) {
  window._uniboxSelected[id] = !!box.checked;
  paintUniboxBulk();
}
function clearUniboxSelection() {
  window._uniboxSelected = {};
  paintUnibox();
}
function paintUniboxBulk() {
  var node = el("unibox-bulk");
  if (!node) return;
  var ids = selectedIds(window._uniboxSelected);
  node.innerHTML = bulkBar(ids.length, ids.length === 1 ? "thread" : "threads",
    '<button class="btn-ghost btn-sm" onclick="uniboxBulkAction(' + q("read") + ')">Mark read</button>'
    + '<button class="btn-ghost btn-sm" onclick="uniboxBulkAction(' + q("archive") + ')">Archive</button>'
    + '<button class="btn-ghost btn-sm" onclick="uniboxBulkAction(' + q("move_to_inbox") + ')">Move to inbox</button>'
    + '<button class="btn-ghost btn-sm" onclick="uniboxBulkAction(' + q("blocklist") + ')">Block senders</button>'
    + '<button class="btn-danger btn-sm" onclick="uniboxBulkAction(' + q("trash") + ')">Trash</button>',
    "clearUniboxSelection()");
}
function uniboxBulkAction(action) {
  var ids = selectedIds(window._uniboxSelected);
  if (!ids.length) { toast("Select at least one thread first.", "error"); return; }
  var run = function () {
    api("/api/inbox2/bulk", { method: "POST", body: { action: action, thread_ids: ids } }).then(function (job) {
      toast(action === "blocklist"
        ? "Senders blocked and suppressed for " + job.total + " threads. Manage them in the Block List."
        : "Bulk action " + job.status + " for " + job.total + " threads.", "success");
      window._uniboxSelected = {};
      render();
    }).catch(function (e) { toast(e.message, "error"); });
  };
  if (action === "blocklist") {
    confirmModal("Block senders of " + ids.length + (ids.length === 1 ? " thread?" : " threads?"),
      "Each sender is added to the Block List and suppressed, so future campaign sends to them stop. You can unblock from the Unibox or the Block List.",
      "Block senders", run);
  } else if (action === "trash") {
    confirmModal("Move " + ids.length + (ids.length === 1 ? " thread" : " threads") + " to trash?",
      "Trashed threads can be restored from the Trash folder.",
      "Move to trash", run);
  } else run();
}
function uniboxBulk(action) { uniboxBulkAction(action); }
// ---- Blocking (Unibox level) ----
// Contract with the Block List API (Phase 3 / deliverability module):
//   POST   /api/blocklist        { kind: "email"|"domain", value, reason, source }
//   GET    /api/blocklist        -> [{ id, kind, value, reason, source, created_at }]
//   POST   /api/blocklist/check  { email } -> { blocked, match }
//   DELETE /api/blocklist/:id
// Blocking also suppresses the sender address (POST /api/suppressions) so the
// send engine stops queued and future campaign sends immediately; the send
// path additionally consults the blocklist itself for domain blocks.
function uniboxBlockEmail(email, threadId, source) {
  email = String(email || "").trim().toLowerCase();
  if (!email || email.indexOf("@") < 0) { toast("This thread has no sender email address to block.", "error"); return; }
  var domain = uniboxDomainOf(email);
  var existing = uniboxBlockEntry(email);
  if (existing) {
    toast(email + " is already blocked (" + existing.kind + ": " + existing.value + "). Use Unblock to allow sends again.", "error");
    return;
  }
  var threadOptions = source === "inbox"
    ? [["keep", "Keep this message"], ["delete", "Delete this message"]]
    : [["archive", "Archive this thread"], ["trash", "Move this thread to trash"], ["keep", "Keep this thread"]];
  openForm("Block " + email, [
    { name: "scope", label: "Block scope", type: "select", options: [
      ["email", "Block this person (" + email + ")"],
      ["domain", "Block the whole domain (" + domain + ")"]
    ], help: "A domain block stops campaign sends to everyone at " + domain + ". The sender address is also suppressed either way." },
    { name: "reason", label: "Reason (optional)", placeholder: "Not interested, asked to stop, spam" },
    { name: "thread_action", label: "Thread", type: "select", options: threadOptions }
  ], function (d) {
    var kind = d.scope === "domain" ? "domain" : "email";
    var value = kind === "domain" ? domain : email;
    return api("/api/blocklist", { method: "POST", body: {
      kind: kind, value: value,
      reason: d.reason || "Blocked from Unibox", source: "unibox"
    } }).then(function () {
      return safe(api("/api/suppressions", { method: "POST", body: { email: email, reason: "manual", source: "unibox_block" } }), null);
    }).then(function () {
      if (!threadId || d.thread_action === "keep") return null;
      if (source === "inbox") {
        if (d.thread_action === "delete") return safe(api("/api/inbox/" + threadId, { method: "DELETE" }), null);
        return null;
      }
      return safe(api("/api/inbox2/threads/" + threadId + "/action", { method: "POST", body: { action: d.thread_action } }), null);
    }).then(function () {
      toast(kind === "domain"
        ? "Domain " + domain + " blocked. Future campaign sends to that domain will stop."
        : email + " blocked. Future campaign sends to them will stop.", "success");
      window._uniboxPaneHtml = "";
      window._uniboxPaneFor = "";
      render();
    });
  }, "Block");
}
window.uniboxBlockEmail = uniboxBlockEmail;
function uniboxUnblockEmail(email, threadId) {
  email = String(email || "").trim().toLowerCase();
  var domain = uniboxDomainOf(email);
  var matches = (window._uniboxBlocklist || []).filter(function (entry) {
    var value = String(entry.value || "").toLowerCase();
    return (entry.kind === "email" && value === email) || (entry.kind === "domain" && value === domain);
  });
  var describe = matches.length
    ? matches.map(function (entry) { return entry.kind + " " + entry.value; }).join(", ")
    : email;
  confirmModal("Unblock " + email + "?",
    "This removes the Block List entry (" + describe + ") and the sender suppression, so campaign sends to them can resume.",
    "Unblock", function () {
      var chain = Promise.resolve();
      matches.forEach(function (entry) {
        chain = chain.then(function () {
          return safe(api("/api/blocklist/" + entry.id, { method: "DELETE" }), null);
        });
      });
      return chain.then(function () {
        return safe(api("/api/suppressions"), []);
      }).then(function (suppressions) {
        var hit = (suppressions || []).filter(function (s) { return String(s.email || "").toLowerCase() === email; })[0];
        if (hit) return safe(api("/api/suppressions/" + hit.id, { method: "DELETE" }), null);
        return null;
      }).then(function () {
        toast(email + " unblocked. Campaign sends to them can resume.", "success");
        window._uniboxPaneHtml = "";
        window._uniboxPaneFor = "";
        render();
      });
    });
}
window.uniboxUnblockEmail = uniboxUnblockEmail;
function uniboxBlockButton(email, threadId) {
  var entry = uniboxBlockEntry(email);
  if (entry) {
    return badge("Blocked: " + entry.kind + " " + entry.value, "badge-red")
      + ' <button class="btn-ghost btn-sm" onclick="uniboxUnblockEmail(' + q(email) + "," + q(threadId || "") + ')">Unblock</button>';
  }
  return '<button class="btn-danger btn-sm" onclick="uniboxBlockEmail(' + q(email) + "," + q(threadId || "") + "," + q("unibox") + ')">Block</button>';
}
if (!window._uniboxKeysBound) {
  window._uniboxKeysBound = true;
  document.addEventListener("keydown", function (e) {
    if (typeof section === "undefined" || section !== "unibox") return;
    var target = e.target || {};
    var tag = String(target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var key = String(e.key || "").toLowerCase();
    var threads = filteredUniboxThreads();
    if (!threads.length) return;
    var index = -1;
    threads.forEach(function (t, i) { if (String(t.id) === String(window._uniboxSelectedId)) index = i; });
    if (key === "j" || key === "k") {
      e.preventDefault();
      var next = key === "j" ? Math.min(threads.length - 1, index + 1) : Math.max(0, index - 1);
      if (index < 0) next = 0;
      uniboxOpen(threads[next].id);
    } else if (key === "e" && index >= 0) {
      e.preventDefault();
      uniboxAction(threads[index].id, "archive");
    } else if (key === "r" && index >= 0) {
      e.preventDefault();
      uniboxReply(threads[index].id);
    }
  });
}
function uniboxAction(id, action) {
  api("/api/inbox2/threads/" + id + "/action", { method: "POST", body: { action: action } }).then(function () {
    toast("Thread updated.", "success"); render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function uniboxCompose() {
  openForm("Compose email", [
    { name: "to", label: "To", type: "email" },
    { name: "cc", label: "Cc (comma separated)", type: "text" },
    { name: "subject", label: "Subject", type: "text" },
    { name: "body", label: "Message", type: "textarea", rows: 7 }
  ], function (d) {
    return api("/api/inbox2/compose", { method: "POST", body: d }).then(function () { toast("Email sent.", "success"); });
  }, "Send email");
}
function uniboxOpen(id) {
  window._uniboxSelectedId = id;
  paintUniboxList();
  var pane = el("unibox-pane");
  if (pane && window._uniboxPaneFor !== String(id)) {
    pane.innerHTML = '<p class="muted">Loading thread…</p>';
  }
  Promise.all([
    api("/api/inbox2/threads/" + id),
    window._uniboxBlocklist.length ? Promise.resolve(window._uniboxBlocklist)
      : safe(api("/api/blocklist?limit=1000"), [])
  ]).then(function (parts) {
    var data = parts[0] || {};
    if (Array.isArray(parts[1])) window._uniboxBlocklist = parts[1];
    var t = data.thread || {};
    var lead = data.lead || {};
    var senderEmail = t.lead_email || lead.email || "";
    var leadName = ((lead.first_name || "") + " " + (lead.last_name || "")).trim();
    var msgs = (data.messages || []).map(function (m) {
      var who = String(m.direction || "").indexOf("outbound") === 0 ? "You" : (m.from_name || m.from_email || "Lead");
      var threadLabel = t.classification || t.label || "unclassified";
      return '<div class="msg"><div class="row"><span class="strong">' + esc(who) + "</span>" + ((m.classification || "unclassified") === threadLabel ? "" : statusBadge(m.classification || "unclassified"))
        + '<span class="muted">' + fmtDate(m.received_at) + '</span></div><p class="pre-wrap">' + esc(m.body || "") + "</p></div>";
    }).join("");
    var notes = (data.notes || []).map(function (n) {
      return '<p class="pre-wrap">' + esc(n.body) + ' <span class="muted">' + fmtDate(n.created_at) + "</span></p>";
    }).join("");
    var timeline = (data.timeline || []).slice(0, 8).map(function (event) {
      return '<div class="kv"><span>' + esc(String(event.type || "activity").replace(/_/g, " ")) + '</span><span class="muted">' + fmtDate(event.created_at) + "</span></div>";
    }).join("");
    var html = '<div class="row"><span class="strong" style="font-size:17px">' + esc(t.subject || "(no subject)") + "</span>"
      + '<span class="spacer"></span>' + statusBadge(t.classification || t.label || "unclassified") + "</div>"
      + '<p class="muted">' + esc(leadName ? leadName + " · " : "") + esc(senderEmail)
      + (lead.company ? " · " + esc(lead.company) : "")
      + (lead.title ? " · " + esc(lead.title) : "")
      + (t.assigned_to ? " · Assigned to " + esc(t.assigned_to) : "") + "</p>"
      + '<div class="row" style="margin:10px 0">' + uniboxBlockButton(senderEmail, id)
      + '<span class="muted">Blocking stops future campaign sends. Unblock here or in Deliverability Pro, Rules and blocklist.</span></div>'
      + (msgs || '<p class="muted">No messages in this thread yet.</p>')
      + '<div class="row" style="margin:14px 0">'
      + '<button class="btn btn-sm" onclick="uniboxReply(' + q(id) + ')">Reply</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxReplyAll(' + q(id) + ')">Reply all</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxForward(' + q(id) + ')">Forward</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxDraft(' + q(id) + ')">Save draft</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxSchedule(' + q(id) + ')">Schedule reply</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxNote(' + q(id) + ')">Add note</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxRemind(' + q(id) + ')">Remind me</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxAssociate(' + q(id) + ')">Associate to lead</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxThreadAction(' + q(id) + "," + q("star") + ')">Star</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxThreadAction(' + q(id) + "," + q("archive") + ')">Archive</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxThreadAction(' + q(id) + "," + q("trash") + ')">Trash</button>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxAgentToggle(' + q(id) + "," + (t.ai_agent_enabled ? "false" : "true") + ')">'
      + (t.ai_agent_enabled ? "Turn AI agent off" : "Turn AI agent on") + "</button></div>"
      + (notes ? "<h3>Notes</h3>" + notes : "")
      + (timeline ? "<h3>Lead activity</h3>" + timeline : "")
      + '<p class="help">Keyboard: J and K move between threads, E archives, R replies. AI drafts always wait for your approval unless a reply rule explicitly sends them.</p>';
    window._uniboxPaneHtml = html;
    window._uniboxPaneFor = String(id);
    var target = el("unibox-pane");
    if (target) target.innerHTML = html;
    else openModal(t.subject || "Thread", html + '<div class="row"><button class="btn-ghost" onclick="closeForm()">Close</button></div>', true);
    api("/api/inbox2/threads/" + id + "/action", { method: "POST", body: { action: "read" } }).catch(function () {});
    var cached = window._uniboxThreads.filter(function (x) { return String(x.id) === String(id); })[0];
    if (cached && cached.unread_count) { cached.unread_count = 0; paintUniboxList(); }
  }).catch(function (e) { toast(e.message, "error"); });
}
function uniboxThreadAction(id, action) {
  api("/api/inbox2/threads/" + id + "/action", { method: "POST", body: { action: action } }).then(function () {
    toast(action === "archive" ? "Thread archived." : action === "trash" ? "Thread moved to trash." : "Thread updated.", "success");
    if (action === "archive" || action === "trash") {
      window._uniboxPaneHtml = "";
      window._uniboxPaneFor = "";
      window._uniboxSelectedId = "";
    }
    render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function uniboxReplyForm(id, mode, title) {
  openForm(title, [
    { name: "to", label: mode === "forward" ? "Forward to" : "To (blank uses the lead)", type: "email" },
    { name: "cc", label: "Cc (comma separated)", type: "text" },
    { name: "bcc", label: "Bcc (comma separated)", type: "text" },
    { name: "body", label: "Message", type: "textarea", rows: 7 }
  ], function (d) {
    d.mode = mode;
    return api("/api/inbox2/threads/" + id + "/reply", { method: "POST", body: d })
      .then(function () { toast("Reply sent.", "success"); });
  }, "Send reply");
}
function uniboxReply(id) { uniboxReplyForm(id, "reply", "Reply"); }
function uniboxReplyAll(id) { uniboxReplyForm(id, "reply_all", "Reply all"); }
function uniboxForward(id) { uniboxReplyForm(id, "forward", "Forward"); }
function uniboxDraft(id) {
  openForm("Save draft", [{ name: "body", label: "Draft message", type: "textarea", rows: 6 }], function (d) {
    return api("/api/inbox2/threads/" + id + "/draft", { method: "PUT", body: d })
      .then(function () { toast("Draft saved.", "success"); });
  }, "Save draft");
}
function uniboxSchedule(id) {
  var when = new Date(Date.now() + 3600000).toISOString().slice(0, 16);
  openForm("Schedule reply", [
    { name: "body", label: "Message", type: "textarea", rows: 6 },
    { name: "send_at", label: "Send at", type: "datetime-local", value: when },
    { name: "timezone", label: "Timezone", type: "text", value: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" }
  ], function (d) {
    d.send_at = new Date(d.send_at).toISOString();
    return api("/api/inbox2/threads/" + id + "/scheduled-replies", { method: "POST", body: d })
      .then(function () { toast("Reply scheduled.", "success"); });
  }, "Schedule reply");
}
function uniboxNote(id) {
  openForm("Add note", [{ name: "body", label: "Note", type: "textarea", rows: 4 }], function (d) {
    return api("/api/inbox2/threads/" + id + "/notes", { method: "POST", body: d })
      .then(function () { toast("Note added.", "success"); });
  }, "Add note");
}
function uniboxRemind(id) {
  var when = new Date(Date.now() + 86400000).toISOString().slice(0, 16);
  openForm("Remind me", [
    { name: "title", label: "Reminder", type: "text", value: "Follow up" },
    { name: "due_at", label: "Due at", type: "datetime-local", value: when }
  ], function (d) {
    d.due_at = new Date(d.due_at).toISOString();
    return api("/api/inbox2/threads/" + id + "/reminders", { method: "POST", body: d })
      .then(function () { toast("Reminder set.", "success"); });
  }, "Set reminder");
}
function uniboxAssociate(id) {
  openForm("Associate to lead", [{ name: "email", label: "Lead email (blank uses the sender)", type: "email" }], function (d) {
    return api("/api/inbox2/threads/" + id + "/associate", { method: "POST", body: d })
      .then(function () { toast("Thread associated and marked replied.", "success"); });
  }, "Associate");
}
function uniboxAgentToggle(id, enabled) {
  api("/api/inbox2/threads/" + id, { method: "PATCH", body: { ai_agent_enabled: enabled } }).then(function () {
    toast(enabled ? "AI agent turned on for this thread." : "AI agent turned off for this thread.", "success");
    closeForm(); render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function uniboxAgentApprove(id) {
  api("/api/reply-agent/replies/" + id + "/approve", { method: "POST", body: {} }).then(function () {
    toast("Agent reply approved and sent.", "success"); render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function uniboxAgentReject(id) {
  confirmModal("Reject this agent draft?", "The AI agent will stop on this thread.", "Reject draft", function () {
    return api("/api/reply-agent/replies/" + id + "/reject", { method: "POST", body: {} })
      .then(function () { toast("Agent draft rejected.", "success"); render(); });
  });
}
function uniboxNewRule() {
  openForm("New AI reply rule", [
    { name: "name", label: "Rule name", type: "text" },
    { name: "labels", label: "Trigger labels (comma separated, blank for any)", type: "text" },
    { name: "prompt", label: "Instructions for the agent", type: "textarea", rows: 4 },
    { name: "calendar_link", label: "Calendar link to offer (optional)", type: "text" },
    { name: "send_mode", label: "Send mode", type: "select", value: "draft",
      options: [["draft", "Draft for approval (recommended)"], ["delayed", "Send after a delay"], ["immediate", "Send immediately"]] }
  ], function (d) {
    return api("/api/reply-agent/rules", { method: "POST", body: d })
      .then(function () { toast("Reply rule created.", "success"); });
  }, "Create rule");
}
function paintUniboxList() {
  var list = el("unibox-threads");
  if (!list) return;
  var threads = filteredUniboxThreads();
  var count = el("unibox-count");
  if (count) {
    count.textContent = "Showing " + threads.length + " of " + window._uniboxThreads.length + " threads in "
      + (UNIBOX_FOLDERS.filter(function (f) { return f[0] === window._uniboxFolder; })[0] || ["", "Inbox"])[1];
  }
  if (!window._uniboxThreads.length) {
    list.innerHTML = '<div style="padding:18px">' + emptyState("No threads here", "Replies and conversations in this folder will appear here. Compose a new email or check another folder.", "") + "</div>";
    return;
  }
  if (!threads.length) {
    list.innerHTML = '<div style="padding:18px">' + emptyState("No threads match", "No thread matches the current search, label and blocked filters.",
      '<button class="btn-ghost" onclick="clearUniboxFilters()">Clear filters</button>') + "</div>";
    return;
  }
  list.innerHTML = threads.map(function (t) {
    var name = [t.contact_first_name, t.contact_last_name].filter(Boolean).join(" ") || t.lead_email || "Unknown sender";
    var blocked = uniboxBlockEntry(t.lead_email);
    var active = String(t.id) === String(window._uniboxSelectedId);
    return '<div class="thread-item' + (active ? " active" : "") + (t.unread_count ? " unread" : "") + '">'
      + '<input type="checkbox" class="thread-check" aria-label="Select thread from ' + esc(t.lead_email || name) + '"'
      + (window._uniboxSelected[t.id] ? " checked" : "") + ' onchange="uniboxToggle(' + q(t.id) + ',this)">'
      + '<button type="button" style="border:0;background:transparent;padding:0;text-align:left;font:inherit;color:inherit;width:calc(100% - 30px);white-space:normal" onclick="uniboxOpen(' + q(t.id) + ')">'
      + '<span class="thread-top"><span class="thread-name">' + (t.unread_count ? '<span class="unread-dot" aria-label="Unread"></span> ' : "")
      + esc(name) + '</span><span class="thread-time">' + fmtDate(t.latest_at) + "</span></span>"
      + '<span class="thread-subject" style="display:block">' + esc(t.subject || "(no subject)") + "</span>"
      + '<span class="thread-snippet" style="display:block">' + esc(String(t.preview || "").slice(0, 120)) + "</span>"
      + '<span style="display:block;margin-top:7px">' + statusBadge(t.classification || t.label || "unclassified")
      + (t.contact_company ? ' <span class="muted">' + esc(t.contact_company) + "</span>" : "")
      + (t.unread_count ? " " + badge(t.unread_count + " unread", "badge-blue") : "")
      + (t.has_draft ? " " + badge("Draft", "badge-gray") : "")
      + (t.starred ? " " + badge("Starred", "badge-amber") : "")
      + (blocked ? " " + badge("Blocked", "badge-red") : "")
      + "</span></button></div>";
  }).join("");
}
function paintUnibox() {
  var rail = el("unibox-rail");
  if (!rail) return;
  var labelCounts = {};
  window._uniboxThreads.forEach(function (t) {
    var label = t.classification || t.label || "unclassified";
    labelCounts[label] = (labelCounts[label] || 0) + 1;
  });
  var labels = Object.keys(labelCounts).sort();
  var blockedCount = window._uniboxThreads.filter(function (t) { return uniboxBlockEntry(t.lead_email); }).length;
  rail.innerHTML = '<div class="folder-rail"><h3>Folders</h3>' + UNIBOX_FOLDERS.map(function (f) {
    var n = window._uniboxCounts[f[0]];
    return '<button type="button" class="folder-btn' + (window._uniboxFolder === f[0] ? " active" : "") + '" onclick="uniboxSetFolder(' + q(f[0]) + ')">'
      + "<span>" + esc(f[1]) + '</span>' + (n == null ? "" : '<span class="folder-count">' + n + "</span>") + "</button>";
  }).join("")
    + "<h3>Labels</h3>"
    + (labels.length ? labels.map(function (label) {
        return '<button type="button" class="folder-btn' + (window._uniboxLabel === label ? " active" : "") + '" onclick="uniboxSetLabel(' + q(label) + ')">'
          + "<span>" + esc(String(label).replace(/_/g, " ")) + '</span><span class="folder-count">' + labelCounts[label] + "</span></button>";
      }).join("") : '<p class="muted" style="margin:0 6px">No labels in this folder yet.</p>')
    + "<h3>Block List</h3>"
    + '<button type="button" class="folder-btn' + (window._uniboxBlockedOnly ? " active" : "") + '" onclick="uniboxToggleBlockedOnly()">'
    + '<span>Blocked senders</span><span class="folder-count">' + blockedCount + "</span></button>"
    + '<button type="button" class="folder-btn" onclick="go(' + q("deliverability-pro") + ')"><span>Manage Block List</span></button>'
    + "</div>";
  var chips = [];
  if (window._uniboxFolder !== "inbox") {
    chips.push({ label: "Folder: " + (UNIBOX_FOLDERS.filter(function (f) { return f[0] === window._uniboxFolder; })[0] || ["", window._uniboxFolder])[1],
      clear: "uniboxSetFolder('inbox')" });
  }
  if (window._uniboxSearch) chips.push({ label: "Search: " + window._uniboxSearch, clear: "clearUniboxSearch()" });
  if (window._uniboxLabel) chips.push({ label: "Label: " + String(window._uniboxLabel).replace(/_/g, " "), clear: "uniboxSetLabel(window._uniboxLabel)" });
  if (window._uniboxBlockedOnly) chips.push({ label: "Blocked senders only", clear: "uniboxToggleBlockedOnly()" });
  el("unibox-chips").innerHTML = filterChips(chips, "clearUniboxFilters()");
  paintUniboxBulk();
  paintUniboxList();
  var pane = el("unibox-pane");
  if (pane && !window._uniboxPaneHtml) {
    pane.innerHTML = emptyState("Select a thread", "Choose a conversation to read it here. Reply, snooze, assign a label, or block the sender so future campaign sends stop.", "");
  }
}
function viewUnibox() {
  loading("Unibox");
  var folder = window._uniboxFolder || "inbox";
  var path = "/api/inbox2/threads?folder=" + encodeURIComponent(folder) + "&limit=100"
    + (window._uniboxServerSearch ? "&search=" + encodeURIComponent(window._uniboxServerSearch) : "");
  Promise.all([
    api(path),
    api("/api/reply-agent/replies?status=pending&limit=50").catch(function () { return { data: [] }; }),
    api("/api/reply-agent/rules").catch(function () { return []; }),
    api("/api/inbox2/templates").catch(function () { return []; }),
    safe(api("/api/blocklist?limit=1000"), [])
  ]).then(function (parts) {
    var result = parts[0] || {};
    window._uniboxThreads = result.data || [];
    window._uniboxCounts = result.counts || {};
    window._uniboxBlocklist = parts[4] || [];
    var pending = (parts[1] && parts[1].data) || [];
    var rules = parts[2] || [];
    var templates = parts[3] || [];
    var interested = window._uniboxThreads.filter(function (t) { return (t.classification || t.label) === "interested"; }).length;
    var blocked = window._uniboxThreads.filter(function (t) { return uniboxBlockEntry(t.lead_email); }).length;
    var agentRows = pending.map(function (r) {
      return "<tr><td>" + esc(r.to_email || "") + '<div class="muted">' + esc(r.subject || "") + "</div></td>"
        + '<td><span class="pre-wrap">' + esc(String(r.body || "").slice(0, 300)) + "</span>"
        + (r.exclusion_reason ? '<div class="muted">Needs review: ' + esc(String(r.exclusion_reason).replace(/_/g, " ")) + "</div>" : "") + "</td>"
        + '<td class="muted">' + fmtDate(r.created_at) + "</td>"
        + '<td><div class="row-tight"><button class="btn btn-sm" onclick="uniboxAgentApprove(' + q(r.id) + ')">Approve and send</button>'
        + '<button class="btn-ghost btn-sm" onclick="uniboxAgentReject(' + q(r.id) + ')">Reject</button></div></td></tr>';
    });
    var ruleRows = rules.map(function (r) {
      return '<tr><td><span class="strong">' + esc(r.name) + "</span></td><td>" + statusBadge(r.send_mode || "draft")
        + "</td><td>" + esc((r.labels || []).join(", ") || "Any label") + "</td>"
        + '<td class="muted">' + (r.enabled ? "On" : "Off") + "</td></tr>";
    });
    shell(head("Unibox", "Every reply thread across your mailboxes, with drafts, scheduling, blocking and the AI reply agent queue.",
      '<button class="btn" onclick="uniboxCompose()">Compose</button>'
      + '<button class="btn-ghost" onclick="uniboxNewRule()">New AI reply rule</button>')
      + kpiRow([
        kpiCard("Inbox threads", window._uniboxCounts.inbox == null ? window._uniboxThreads.length : window._uniboxCounts.inbox, "In the inbox folder", ""),
        kpiCard("Unread replies", result.unread_count || 0, "Waiting in your inbox", "blue"),
        kpiCard("Interested", interested, "In the threads shown", "green"),
        kpiCard("AI drafts pending", pending.length, "Waiting for your approval", "amber"),
        kpiCard("Blocked senders", blocked, window._uniboxBlocklist.length + " Block List entries in total", "rose", "uniboxToggleBlockedOnly()")
      ])
      + '<div id="unibox-chips"></div><div id="unibox-bulk"></div>'
      + '<div class="unibox-layout"><div id="unibox-rail"></div>'
      + '<div class="thread-list"><div class="thread-list-head">'
      + searchBox("unibox-search", "Search threads", window._uniboxSearch, "uniboxSearchInput(this)", "clearUniboxSearch()")
      + '<div class="row"><span class="result-count" id="unibox-count"></span><span class="spacer"></span>'
      + '<button class="btn-ghost btn-sm" onclick="uniboxSearch()">Search all mail</button></div></div>'
      + '<div class="thread-items" id="unibox-threads"></div></div>'
      + '<div class="thread-pane" id="unibox-pane">' + (window._uniboxPaneHtml || "") + "</div></div>"
      + '<h2 class="section-title">AI agent approval queue</h2>'
      + '<p class="sub" style="margin-bottom:12px">Agent drafts wait here for your approval before anything is sent.</p>'
      + (agentRows.length ? table(["To", "Draft", "Created", "Actions"], agentRows)
          : emptyState("No drafts waiting", "When the AI reply agent drafts a response, it waits here for approval before anything is sent.", ""))
      + '<h2 class="section-title">AI reply rules</h2>'
      + (ruleRows.length ? table(["Rule", "Send mode", "Trigger labels", "State"], ruleRows)
          : emptyState("No reply rules yet", "Create a rule to draft replies for a label. Draft-for-approval is the default and recommended mode.",
              '<button class="btn" onclick="uniboxNewRule()">New AI reply rule</button>'))
      + '<p class="muted" style="margin-top:14px">' + templates.length + " reply templates saved. "
      + (result.unread_count || 0) + " unread replies in your inbox.</p>");
    paintUnibox();
    var selected = window._uniboxThreads.filter(function (t) { return String(t.id) === String(window._uniboxSelectedId); })[0];
    if (selected && window._uniboxPaneFor !== String(selected.id)) uniboxOpen(selected.id);
    else if (!selected && window._uniboxThreads.length && !window._uniboxPaneHtml) {
      var first = filteredUniboxThreads()[0];
      if (first) uniboxOpen(first.id);
    }
  }).catch(function (e) { failView("Unibox", e); });
}
registerSection("unibox", "Unibox", viewUnibox);
</script>`;
