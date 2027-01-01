// S11 — Manual task steps + follow-up campaigns + auto follow-up
// (PRD P1-8 / P1-1). A manual step pauses the sequence, creates a task and
// fires campaign.manual_step_reached; completing the task resumes (or
// branches) the sequence. Follow-up pushes are idempotent per reply and
// continue the original thread from the same sender. Auto follow-up
// restarts per outgoing message, stops on reply, and holds while a lead
// is inside a subsequence.
import { failCode, requireWrite, requireAbility } from "./shared.js";

export function nextFollowupDue(lastOutgoingAt, waitDays = 3, skipWeekends = true) {
  const due = new Date(new Date(lastOutgoingAt).getTime() + Math.max(0, Number(waitDays) || 0) * 86400000);
  if (skipWeekends) {
    while (due.getUTCDay() === 0 || due.getUTCDay() === 6) due.setTime(due.getTime() + 86400000);
  }
  return due.toISOString();
}
// Pure decision for one silent thread.
export function shouldAutoFollowup({ rule = {}, lastOutgoingAt, lastReplyAt = null, now = new Date(),
  optedOut = false, inSubsequence = false, alreadyFollowedUpFor = null, lastOutgoingId = null } = {}) {
  if (rule.enabled === false || Number(rule.enabled ?? 1) === 0) return { follow_up: false, reason: "rule_disabled" };
  if (optedOut) return { follow_up: false, reason: "opted_out" };
  if (inSubsequence && rule.hold_during_subsequence !== false && Number(rule.hold_during_subsequence ?? 1) !== 0) {
    return { follow_up: false, reason: "held_during_subsequence" };
  }
  if (!lastOutgoingAt) return { follow_up: false, reason: "no_outgoing" };
  if (lastReplyAt && new Date(lastReplyAt).getTime() >= new Date(lastOutgoingAt).getTime()
    && rule.stop_on_reply !== false && Number(rule.stop_on_reply ?? 1) !== 0) {
    return { follow_up: false, reason: "replied" };
  }
  // One follow-up per outgoing message; restart_on_outgoing means a NEW
  // outgoing message (different id) starts a fresh wait cycle.
  if (alreadyFollowedUpFor && lastOutgoingId && alreadyFollowedUpFor === lastOutgoingId) {
    return { follow_up: false, reason: "already_followed_up" };
  }
  const due = nextFollowupDue(lastOutgoingAt, rule.wait_days ?? 3, rule.skip_weekends !== false && Number(rule.skip_weekends ?? 1) !== 0);
  if (new Date(now).getTime() < new Date(due).getTime()) return { follow_up: false, reason: "waiting", due_at: due };
  return { follow_up: true, due_at: due };
}

function parseJSON(value, fallback = {}) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || ""); } catch { return fallback; }
}

export function createTasksSteps(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });

  const tables = [
    `CREATE TABLE IF NOT EXISTS manual_tasks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, step_id TEXT, contact_id TEXT, send_id TEXT UNIQUE, title TEXT NOT NULL, description TEXT, action_type TEXT NOT NULL DEFAULT 'manual', status TEXT NOT NULL DEFAULT 'open', assignee_id TEXT, due_at TEXT, result TEXT, branch TEXT, completed_at TEXT, completed_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS followup_pushes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, reply_message_id TEXT NOT NULL UNIQUE, campaign_id TEXT NOT NULL, contact_id TEXT, mailbox_id TEXT, thread_message_id TEXT, scheduled_send_id TEXT, status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS auto_followup_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, label TEXT, wait_days REAL NOT NULL DEFAULT 3, skip_weekends INTEGER NOT NULL DEFAULT 1, restart_on_outgoing INTEGER NOT NULL DEFAULT 1, stop_on_reply INTEGER NOT NULL DEFAULT 1, hold_during_subsequence INTEGER NOT NULL DEFAULT 1, sequence TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS auto_followup_state (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, rule_id TEXT NOT NULL, thread_key TEXT NOT NULL, contact_id TEXT, mailbox_id TEXT, last_outgoing_message_id TEXT, last_outgoing_at TEXT, status TEXT NOT NULL DEFAULT 'watching', opted_out INTEGER NOT NULL DEFAULT 0, next_due_at TEXT, followed_up_for TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(rule_id, thread_key))`,
    `CREATE INDEX IF NOT EXISTS idx_manual_tasks_org ON manual_tasks(org_id, status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_auto_followup_state ON auto_followup_state(org_id, status)`,
  ];
  const columns = {
    campaign_steps: [["kind", "TEXT NOT NULL DEFAULT 'email'"], ["action", "TEXT"]],
    scheduled_sends: [["in_reply_to", "TEXT"], ["references_header", "TEXT"], ["thread_key", "TEXT"]],
  };

  async function notify(env, orgId, event, payload) {
    try { if (deps.v2?.notifyIntegrations) await deps.v2.notifyIntegrations(env, orgId, event, payload); } catch {}
    try { if (deps.fireWebhooks) await deps.fireWebhooks(env, orgId, event, payload); } catch {}
  }

  // Turn queued sends sitting on a manual step into tasks (idempotent via
  // UNIQUE send_id) and hold the sends.
  async function scanManualSteps(env, orgId = null) {
    const rows = await all(env, `SELECT s.*, st.subject AS step_subject, st.action AS step_action, st.kind AS step_kind,
        c.name AS campaign_name, ct.email AS contact_email
      FROM scheduled_sends s JOIN campaign_steps st ON st.id=s.step_id
      LEFT JOIN campaigns c ON c.id=s.campaign_id LEFT JOIN contacts ct ON ct.id=s.contact_id
      WHERE s.status='queued' AND st.kind='manual' ${orgId ? "AND s.org_id=?" : ""} LIMIT 200`,
      ...(orgId ? [orgId] : []));
    let created = 0;
    for (const send of rows) {
      const action = parseJSON(send.step_action);
      const existing = await one(env, `SELECT id FROM manual_tasks WHERE send_id=?`, send.id);
      if (!existing) {
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO manual_tasks (id, org_id, campaign_id, step_id, contact_id, send_id, title, description, action_type, status, assignee_id, due_at, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?, 'open', ?,?,?,?)`,
          id, send.org_id, send.campaign_id, send.step_id, send.contact_id, send.id,
          action.title || send.step_subject || "Manual task",
          action.description || ("Reach out to " + (send.contact_email || send.to_email)),
          action.action_type || "manual", action.assignee_id || null,
          action.due_in_hours ? new Date(Date.now() + action.due_in_hours * 3600000).toISOString() : null, t, t);
        created++;
        await notify(env, send.org_id, "campaign.manual_step_reached", {
          campaign_id: send.campaign_id, step_id: send.step_id, contact_id: send.contact_id,
          task_id: id, email: send.to_email });
        if (deps.logActivity) await deps.logActivity(env, send.org_id, "manual_step_reached", "campaign", send.campaign_id,
          send.to_email);
      }
      await run(env, `UPDATE scheduled_sends SET status='paused' WHERE id=? AND status='queued'`, send.id);
    }
    return created;
  }

  // Complete/skip a task: resume at the branch step (action.branches[result]
  // = step_order or step id) or the next step after the manual step.
  async function completeTask(env, task, { result = "done", branch = null, userId = null, skip = false } = {}) {
    if (task.status !== "open") return { ok: false, reason: "already_" + task.status };
    const t = nowISO();
    await run(env, `UPDATE manual_tasks SET status=?, result=?, branch=?, completed_at=?, completed_by=?, updated_at=? WHERE id=? AND org_id=?`,
      skip ? "skipped" : "completed", result, branch, t, userId, t, task.id, task.org_id);
    let resumed = null;
    if (task.campaign_id && task.step_id && task.contact_id) {
      const step = await one(env, `SELECT * FROM campaign_steps WHERE id=? AND org_id=?`, task.step_id, task.org_id);
      const action = parseJSON(step?.action);
      const branchTarget = branch || action.branches?.[result] || null;
      let next = null;
      if (branchTarget) {
        next = await one(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? AND (id=? OR step_order=?) ORDER BY step_order ASC LIMIT 1`,
          task.org_id, task.campaign_id, String(branchTarget), Number(branchTarget) || -1);
      }
      if (!next && step) {
        next = await one(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? AND step_order>? ORDER BY step_order ASC LIMIT 1`,
          task.org_id, task.campaign_id, step.step_order);
      }
      const original = task.send_id ? await one(env, `SELECT * FROM scheduled_sends WHERE id=?`, task.send_id) : null;
      if (original) await run(env, `UPDATE scheduled_sends SET status='completed' WHERE id=?`, original.id);
      if (next) {
        if (next.kind === "manual") {
          // Chain into another manual step through a fresh held send.
          const sendId = uid();
          await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, created_at)
            VALUES (?,?,?,?,?,?,?,?, 'queued', ?,?,?,?)`,
            sendId, task.org_id, task.campaign_id, next.id, task.contact_id, original?.mailbox_id || null,
            original?.to_email || "", next.subject || "", t, uid().replace(/-/g, ""), next.step_order, t);
          await scanManualSteps(env, task.org_id);
          resumed = { step_id: next.id, kind: "manual", send_id: sendId };
        } else {
          const sendId = uid();
          const at = new Date(Date.now() + (Number(next.delay_days) || 0) * 86400000).toISOString();
          await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, created_at)
            VALUES (?,?,?,?,?,?,?,?, 'queued', ?,?,?,?)`,
            sendId, task.org_id, task.campaign_id, next.id, task.contact_id, original?.mailbox_id || null,
            original?.to_email || "", next.subject || "", at, uid().replace(/-/g, ""), next.step_order, t);
          resumed = { step_id: next.id, kind: "email", send_id: sendId, scheduled_at: at };
        }
      }
    }
    await notify(env, task.org_id, "task.completed", { task_id: task.id, campaign_id: task.campaign_id,
      contact_id: task.contact_id, result, resumed_step_id: resumed?.step_id || null });
    return { ok: true, resumed, sequence_complete: !resumed };
  }

  async function pushFollowup(env, orgId, { replyMessageId, campaignId }) {
    const existing = await one(env, `SELECT * FROM followup_pushes WHERE org_id=? AND reply_message_id=?`, orgId, replyMessageId);
    if (existing) return { push: existing, idempotent: true };
    const reply = await one(env, `SELECT * FROM inbox_messages WHERE id=? AND org_id=?`, replyMessageId, orgId);
    if (!reply) return { error: failCode("Reply not found.", 404, "not_found") };
    const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, campaignId, orgId);
    if (!campaign) return { error: failCode("Campaign not found.", 404, "not_found") };
    const step = await one(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC LIMIT 1`, orgId, campaignId);
    if (!step) return { error: failCode("Campaign has no steps.", 400, "no_steps") };
    const threadMessageId = reply.message_id || reply.provider_id || reply.id;
    const sendId = uid(), t = nowISO();
    const subject = /^re:/i.test(step.subject || "") || /^re:/i.test(reply.subject || "")
      ? (step.subject || reply.subject) : "Re: " + (reply.subject || step.subject || "");
    await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, in_reply_to, references_header, thread_key, created_at)
      VALUES (?,?,?,?,?,?,?,?, 'queued', ?,?,?,?,?,?,?)`,
      sendId, orgId, campaignId, step.id, reply.contact_id, reply.mailbox_id,
      reply.from_email, subject, t, uid().replace(/-/g, ""), step.step_order,
      threadMessageId, threadMessageId, threadMessageId, t);
    const pushId = uid();
    try {
      await run(env, `INSERT INTO followup_pushes (id, org_id, reply_message_id, campaign_id, contact_id, mailbox_id, thread_message_id, scheduled_send_id, status, created_at)
        VALUES (?,?,?,?,?,?,?,?, 'queued', ?)`,
        pushId, orgId, replyMessageId, campaignId, reply.contact_id, reply.mailbox_id, threadMessageId, sendId, t);
    } catch (e) {
      await run(env, `DELETE FROM scheduled_sends WHERE id=?`, sendId).catch(() => {});
      const raced = await one(env, `SELECT * FROM followup_pushes WHERE org_id=? AND reply_message_id=?`, orgId, replyMessageId);
      if (raced) return { push: raced, idempotent: true };
      throw e;
    }
    return { push: await one(env, `SELECT * FROM followup_pushes WHERE id=?`, pushId), idempotent: false };
  }

  async function evaluateAutoFollowups(env, orgId = null, now = new Date()) {
    const rules = await all(env, `SELECT * FROM auto_followup_rules WHERE enabled=1 ${orgId ? "AND org_id=?" : ""} LIMIT 100`,
      ...(orgId ? [orgId] : []));
    let scheduled = 0, checked = 0;
    for (const rule of rules) {
      // Latest outbound message per thread (contact + mailbox).
      const threads = await all(env, `SELECT m.* FROM inbox_messages m
        WHERE m.org_id=? AND m.direction='outbound' AND m.contact_id IS NOT NULL
          AND m.received_at = (SELECT MAX(received_at) FROM inbox_messages
            WHERE org_id=m.org_id AND direction='outbound' AND contact_id=m.contact_id
              AND COALESCE(mailbox_id,'')=COALESCE(m.mailbox_id,''))
        LIMIT 200`, rule.org_id);
      for (const thread of threads) {
        checked++;
        if (rule.label && thread.classification && thread.classification !== rule.label) continue;
        const threadKey = thread.contact_id + ":" + (thread.mailbox_id || "");
        let state = await one(env, `SELECT * FROM auto_followup_state WHERE rule_id=? AND thread_key=?`, rule.id, threadKey);
        const lastReply = await one(env, `SELECT MAX(received_at) AS at FROM inbox_messages
          WHERE org_id=? AND contact_id=? AND direction='inbound'`, rule.org_id, thread.contact_id);
        let inSubsequence = false;
        try {
          const sub = await one(env, `SELECT e.id FROM subsequence_enrollments e
            JOIN campaigns c ON c.id=e.subsequence_campaign_id
            WHERE e.org_id=? AND e.contact_id=? AND c.status='active' LIMIT 1`, rule.org_id, thread.contact_id);
          inSubsequence = !!sub;
        } catch {}
        const decision = shouldAutoFollowup({ rule, lastOutgoingAt: thread.received_at,
          lastReplyAt: lastReply?.at || null, now, optedOut: !!state?.opted_out,
          inSubsequence, alreadyFollowedUpFor: state?.followed_up_for || null,
          lastOutgoingId: thread.id });
        const t = nowISO();
        if (!state) {
          const id = uid();
          await run(env, `INSERT OR IGNORE INTO auto_followup_state (id, org_id, rule_id, thread_key, contact_id, mailbox_id, last_outgoing_message_id, last_outgoing_at, status, next_due_at, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?, 'watching', ?,?,?)`,
            id, rule.org_id, rule.id, threadKey, thread.contact_id, thread.mailbox_id,
            thread.id, thread.received_at, decision.due_at || null, t, t);
          state = await one(env, `SELECT * FROM auto_followup_state WHERE rule_id=? AND thread_key=?`, rule.id, threadKey);
        }
        if (!decision.follow_up) {
          const status = decision.reason === "replied" ? "stopped_reply"
            : decision.reason === "opted_out" ? "opted_out"
            : decision.reason === "held_during_subsequence" ? "held" : "watching";
          await run(env, `UPDATE auto_followup_state SET status=?, last_outgoing_message_id=?, last_outgoing_at=?, next_due_at=?, updated_at=? WHERE id=?`,
            status, thread.id, thread.received_at, decision.due_at || null, t, state.id);
          continue;
        }
        const sequence = parseJSON(rule.sequence, []);
        const first = Array.isArray(sequence) && sequence.length ? sequence[0] : {};
        const contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, thread.contact_id, rule.org_id);
        if (!contact) continue;
        const sendId = uid();
        await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, in_reply_to, references_header, thread_key, created_at)
          VALUES (?,?,NULL,NULL,?,?,?,?, 'queued', ?,?,?,?,?,?)`,
          sendId, rule.org_id, thread.contact_id, thread.mailbox_id, contact.email,
          first.subject || ("Re: " + (thread.subject || "Following up")), t,
          uid().replace(/-/g, ""), thread.message_id || thread.id, thread.message_id || thread.id, threadKey, t);
        await run(env, `UPDATE auto_followup_state SET status='followed_up', followed_up_for=?, last_outgoing_message_id=?, last_outgoing_at=?, updated_at=? WHERE id=?`,
          thread.id, thread.id, thread.received_at, t, state.id);
        scheduled++;
      }
    }
    return { scheduled, checked };
  }

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api" || !auth?.org_id) return null;
    const orgId = auth.org_id;

    if (seg[1] === "manual-tasks") {
      if (!seg[2] && method === "GET") {
        const status = url.searchParams.get("status") || "open";
        const rows = await all(env, `SELECT t.*, c.email AS contact_email, c.first_name, c.last_name, cp.name AS campaign_name
          FROM manual_tasks t LEFT JOIN contacts c ON c.id=t.contact_id
          LEFT JOIN campaigns cp ON cp.id=t.campaign_id
          WHERE t.org_id=? AND (?='all' OR t.status=?) ORDER BY t.created_at DESC LIMIT 500`, orgId, status, status);
        return json(rows);
      }
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      if (seg[2] === "scan" && method === "POST") {
        return json({ created: await scanManualSteps(env, orgId) });
      }
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO manual_tasks (id, org_id, campaign_id, step_id, contact_id, title, description, action_type, status, assignee_id, due_at, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?, 'open', ?,?,?,?)`,
          id, orgId, b.campaign_id || null, b.step_id || null, b.contact_id || null,
          String(b.title || "Manual task").slice(0, 200), b.description || null,
          b.action_type || "manual", b.assignee_id || null, b.due_at || null, t, t);
        return json(await one(env, `SELECT * FROM manual_tasks WHERE id=? AND org_id=?`, id, orgId), 201);
      }
      if (seg[2]) {
        const task = await one(env, `SELECT * FROM manual_tasks WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!task) return failCode("Task not found.", 404, "not_found");
        if (!seg[3] && method === "GET") return json(task);
        if ((seg[3] === "complete" || seg[3] === "skip") && method === "POST") {
          const b = await bodyJSON(req);
          const res = await completeTask(env, task, { result: b.result || "done",
            branch: b.branch || null, userId: auth.user_id, skip: seg[3] === "skip" });
          if (!res.ok) return failCode("Task is already " + task.status + ".", 409, "task_closed");
          return json({ task: await one(env, `SELECT * FROM manual_tasks WHERE id=?`, task.id), ...res });
        }
        if (!seg[3] && (method === "PATCH" || method === "PUT")) {
          const b = await bodyJSON(req);
          const sets = [], vals = [];
          for (const f of ["title", "description", "assignee_id", "due_at", "status"]) {
            if (b[f] === undefined) continue;
            sets.push(f + "=?"); vals.push(b[f]);
          }
          if (!sets.length) return failCode("Nothing to update.", 400, "empty_update");
          sets.push("updated_at=?"); vals.push(nowISO(), task.id, orgId);
          await run(env, `UPDATE manual_tasks SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
          return json(await one(env, `SELECT * FROM manual_tasks WHERE id=? AND org_id=?`, task.id, orgId));
        }
      }
      return null;
    }

    if (seg[1] === "followup-campaigns" && seg[2] === "push" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const replyId = b.reply_message_id || b.inbox_message_id || b.message_id;
      if (!replyId || !b.campaign_id) return failCode("Provide reply_message_id and campaign_id.", 400, "missing_fields");
      const res = await pushFollowup(env, orgId, { replyMessageId: replyId, campaignId: b.campaign_id });
      return res.error || json(res, res.idempotent ? 200 : 201);
    }
    if (seg[1] === "campaigns" && seg[2] && seg[3] === "followup-push" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      const b = await bodyJSON(req);
      const replyId = b.reply_message_id || b.inbox_message_id || b.message_id;
      if (!replyId) return failCode("Provide reply_message_id.", 400, "missing_fields");
      const res = await pushFollowup(env, orgId, { replyMessageId: replyId, campaignId: seg[2] });
      return res.error || json(res, res.idempotent ? 200 : 201);
    }
    // Mark a step as a manual task step.
    if (seg[1] === "campaigns" && seg[2] && seg[3] === "steps" && seg[4] && seg[5] === "manual" && method === "POST") {
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      const step = await one(env, `SELECT * FROM campaign_steps WHERE id=? AND org_id=? AND campaign_id=?`, seg[4], orgId, seg[2]);
      if (!step) return failCode("Step not found.", 404, "not_found");
      const b = await bodyJSON(req);
      await run(env, `UPDATE campaign_steps SET kind='manual', action=?, updated_at=? WHERE id=? AND org_id=?`,
        JSON.stringify({ title: b.title || step.subject, description: b.description || "",
          action_type: b.action_type || "manual", assignee_id: b.assignee_id || null,
          due_in_hours: b.due_in_hours || null, branches: b.branches || {} }), nowISO(), step.id, orgId);
      return json(await one(env, `SELECT * FROM campaign_steps WHERE id=?`, step.id));
    }

    if (seg[1] === "auto-followup-rules" || seg[1] === "auto-followup") {
      if (seg[1] === "auto-followup" && seg[2] === "opt-out" && method === "POST") {
        const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
        if (denied) return denied;
        const b = await bodyJSON(req);
        const threadKey = b.thread_key || (b.contact_id ? b.contact_id + ":" + (b.mailbox_id || "") : null);
        if (!threadKey) return failCode("Provide contact_id or thread_key.", 400, "missing_fields");
        const rules = await all(env, `SELECT id FROM auto_followup_rules WHERE org_id=?`, orgId);
        for (const rule of rules) {
          await run(env, `INSERT INTO auto_followup_state (id, org_id, rule_id, thread_key, contact_id, mailbox_id, status, opted_out, created_at, updated_at)
            VALUES (?,?,?,?,?,?, 'opted_out', 1, ?,?)
            ON CONFLICT(rule_id, thread_key) DO UPDATE SET opted_out=1, status='opted_out', updated_at=excluded.updated_at`,
            uid(), orgId, rule.id, threadKey, b.contact_id || null, b.mailbox_id || null, nowISO(), nowISO());
        }
        return json({ opted_out: true, thread_key: threadKey });
      }
      if (!seg[2] && method === "GET") {
        const rows = await all(env, `SELECT * FROM auto_followup_rules WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json(rows.map((r) => ({ ...r, sequence: parseJSON(r.sequence, []) })));
      }
      const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
      if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO auto_followup_rules (id, org_id, name, label, wait_days, skip_weekends, restart_on_outgoing, stop_on_reply, hold_during_subsequence, sequence, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, String(b.name || "Auto follow-up").slice(0, 160), b.label || null,
          Math.max(0, Number(b.wait_days ?? 3)), b.skip_weekends === false ? 0 : 1,
          b.restart_on_outgoing === false ? 0 : 1, b.stop_on_reply === false ? 0 : 1,
          b.hold_during_subsequence === false ? 0 : 1,
          JSON.stringify(b.sequence || []), b.enabled === false ? 0 : 1, t, t);
        return json(await one(env, `SELECT * FROM auto_followup_rules WHERE id=? AND org_id=?`, id, orgId), 201);
      }
      if (seg[2] === "evaluate" && method === "POST") {
        return json(await evaluateAutoFollowups(env, orgId));
      }
      if (seg[2]) {
        const rule = await one(env, `SELECT * FROM auto_followup_rules WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!rule) return failCode("Rule not found.", 404, "not_found");
        if (seg[3] === "evaluate" && method === "POST") return json(await evaluateAutoFollowups(env, orgId));
        if (!seg[3] && method === "GET") return json({ ...rule, sequence: parseJSON(rule.sequence, []) });
        if (!seg[3] && method === "DELETE") {
          await run(env, `DELETE FROM auto_followup_state WHERE rule_id=?`, rule.id);
          await run(env, `DELETE FROM auto_followup_rules WHERE id=? AND org_id=?`, rule.id, orgId);
          return json({ deleted: true });
        }
        if (!seg[3] && (method === "PATCH" || method === "PUT")) {
          const b = await bodyJSON(req);
          const sets = [], vals = [];
          for (const f of ["name", "label", "wait_days", "skip_weekends", "restart_on_outgoing",
            "stop_on_reply", "hold_during_subsequence", "enabled"]) {
            if (b[f] === undefined) continue;
            sets.push(f + "=?");
            vals.push(typeof b[f] === "boolean" ? (b[f] ? 1 : 0) : b[f]);
          }
          if (b.sequence !== undefined) { sets.push("sequence=?"); vals.push(JSON.stringify(b.sequence)); }
          if (!sets.length) return failCode("Nothing to update.", 400, "empty_update");
          sets.push("updated_at=?"); vals.push(nowISO(), rule.id, orgId);
          await run(env, `UPDATE auto_followup_rules SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
          return json(await one(env, `SELECT * FROM auto_followup_rules WHERE id=? AND org_id=?`, rule.id, orgId));
        }
      }
    }
    return null;
  }

  async function cron(env) {
    try { await scanManualSteps(env); } catch {}
    try { await evaluateAutoFollowups(env); } catch {}
  }
  const hooks = {
    onReply: async (env, ctx = {}) => {
      if (!ctx.org_id || !ctx.contact_id) return;
      await run(env, `UPDATE auto_followup_state SET status='stopped_reply', updated_at=?
        WHERE org_id=? AND contact_id=? AND status IN ('watching','held')`, nowISO(), ctx.org_id, ctx.contact_id).catch(() => {});
    },
  };

  const openapi = [
    ["GET", "/api/manual-tasks", "List manual tasks", "Tasks"],
    ["POST", "/api/manual-tasks", "Create a manual task", "Tasks"],
    ["GET", "/api/manual-tasks/{id}", "Get a manual task", "Tasks"],
    ["PATCH", "/api/manual-tasks/{id}", "Update a manual task", "Tasks"],
    ["POST", "/api/manual-tasks/{id}/complete", "Complete a task and resume the sequence", "Tasks"],
    ["POST", "/api/manual-tasks/{id}/skip", "Skip a task and resume the sequence", "Tasks"],
    ["POST", "/api/manual-tasks/scan", "Create tasks for queued manual steps", "Tasks"],
    ["POST", "/api/campaigns/{id}/steps/{stepId}/manual", "Make a step a manual task step", "Tasks"],
    ["POST", "/api/followup-campaigns/push", "Push a reply into a follow-up sequence", "Follow-up"],
    ["POST", "/api/campaigns/{id}/followup-push", "Push a reply into this campaign", "Follow-up"],
    ["GET", "/api/auto-followup-rules", "List auto follow-up rules", "Follow-up"],
    ["POST", "/api/auto-followup-rules", "Create an auto follow-up rule", "Follow-up"],
    ["GET", "/api/auto-followup-rules/{id}", "Get an auto follow-up rule", "Follow-up"],
    ["PATCH", "/api/auto-followup-rules/{id}", "Update an auto follow-up rule", "Follow-up"],
    ["DELETE", "/api/auto-followup-rules/{id}", "Delete an auto follow-up rule", "Follow-up"],
    ["POST", "/api/auto-followup-rules/evaluate", "Evaluate silent threads now", "Follow-up"],
    ["POST", "/api/auto-followup/opt-out", "Opt a thread out of auto follow-up", "Follow-up"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  return { tables, columns, routes, cron, hooks, openapi,
    _internals: { scanManualSteps, completeTask, pushFollowup, evaluateAutoFollowups } };
}
