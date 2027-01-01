// S8 — Subsequences (PRD P0-3): child campaigns with one trigger each.
// Enrollment uniqueness (UNIQUE subsequence+contact) plus a parent-chain
// loop guard prevent re-entry cycles; only events after rule activation
// enroll (manual adds are the explicit exception). Step 1 is scheduled
// after first_wait_days, respecting mailbox/campaign caps unless the rule
// settings ignore mailbox limits (campaign limits still apply).
import { failCode, requireWrite, requireAbility } from "./shared.js";
import { findBlock } from "../blocklist.js";

export const TRIGGER_TYPES = ["label", "reply_contains", "any_reply", "reply_except_ooo",
  "activity_click", "completed_no_reply", "no_reply_days"];

const OOO_CLASSIFICATIONS = new Set(["out_of_office", "ooo", "auto_reply", "automatic_reply", "autoreply"]);
const OOO_PHRASES = ["out of office", "out of the office", "on leave", "on vacation", "away from my email",
  "automatic reply", "auto-reply", "will return", "returning on", "back in the office"];

export function isOooReply(ctx = {}) {
  if (OOO_CLASSIFICATIONS.has(String(ctx.classification || "").toLowerCase())) return true;
  const body = String(ctx.body || ctx.text || "").toLowerCase();
  return OOO_PHRASES.some((p) => body.includes(p));
}

// Pure trigger matcher. rule: {trigger_type, config}; ctx describes the
// event: {type: 'reply'|'label'|'click'|'completed'|'no_reply', body,
// classification, label, labels, replied, days_since_last_send}.
export function matchTrigger(rule, ctx = {}) {
  if (!rule) return false;
  let config = rule.config || {};
  if (typeof config === "string") { try { config = JSON.parse(config); } catch { config = {}; } }
  const type = ctx.type || (ctx.classification || ctx.body ? "reply" : "");
  switch (rule.trigger_type) {
    case "label": {
      if (type !== "label" && !ctx.label && !ctx.labels) return false;
      const wanted = (config.labels || [config.label]).filter(Boolean).map((s) => String(s).toLowerCase());
      const got = (ctx.labels || [ctx.label]).filter(Boolean).map((s) => String(s).toLowerCase());
      return wanted.length ? got.some((g) => wanted.includes(g)) : got.length > 0;
    }
    case "reply_contains": {
      if (type !== "reply") return false;
      const body = String(ctx.body || ctx.text || "").toLowerCase();
      const contains = (Array.isArray(config.contains) ? config.contains : [config.contains]).filter(Boolean);
      const notContains = (Array.isArray(config.not_contains) ? config.not_contains : [config.not_contains]).filter(Boolean);
      if (!contains.length) return false;
      const hit = config.match_all
        ? contains.every((c) => body.includes(String(c).toLowerCase()))
        : contains.some((c) => body.includes(String(c).toLowerCase()));
      return hit && !notContains.some((c) => body.includes(String(c).toLowerCase()));
    }
    case "any_reply":
      return type === "reply";
    case "reply_except_ooo":
      return type === "reply" && !isOooReply(ctx);
    case "activity_click":
      return type === "click" || type === "activity_click";
    case "completed_no_reply":
      return (type === "completed" || type === "completed_no_reply") && !ctx.replied;
    case "no_reply_days": {
      const days = Number(config.days ?? config.no_reply_days ?? 3);
      const elapsed = Number(ctx.days_since_last_send ?? ctx.days ?? 0);
      return !ctx.replied && elapsed >= days;
    }
    default:
      return false;
  }
}

export function parseJSON(value, fallback = {}) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || ""); } catch { return fallback; }
}

export function createSubsequences(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });

  const tables = [
    `CREATE TABLE IF NOT EXISTS subsequence_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, parent_campaign_id TEXT NOT NULL, subsequence_campaign_id TEXT NOT NULL UNIQUE, trigger_type TEXT NOT NULL, config TEXT, first_wait_days REAL NOT NULL DEFAULT 0, settings TEXT, is_active INTEGER NOT NULL DEFAULT 1, activated_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS subsequence_enrollments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, parent_campaign_id TEXT NOT NULL, subsequence_campaign_id TEXT NOT NULL, rule_id TEXT, contact_id TEXT NOT NULL, trigger_source TEXT, trigger_detail TEXT, status TEXT NOT NULL DEFAULT 'enrolled', scheduled_send_id TEXT, enrolled_at TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(subsequence_campaign_id, contact_id))`,
    `CREATE INDEX IF NOT EXISTS idx_subseq_rules_parent ON subsequence_rules(org_id, parent_campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_subseq_enroll_contact ON subsequence_enrollments(org_id, contact_id)`,
  ];
  const columns = {
    campaigns: [["parent_id", "TEXT"], ["kind", "TEXT NOT NULL DEFAULT 'campaign'"]],
    scheduled_sends: [["cc", "TEXT"], ["plain_text", "INTEGER NOT NULL DEFAULT 0"]],
  };

  async function campaignInOrg(env, orgId, id) {
    return one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, id, orgId);
  }
  // Ancestor ids of a campaign (itself first), cycle-safe.
  async function ancestorChain(env, orgId, campaignId) {
    const chain = [];
    let current = campaignId, guard = 0;
    while (current && guard++ < 10 && !chain.includes(current)) {
      chain.push(current);
      const row = await one(env, `SELECT parent_id FROM campaigns WHERE id=? AND org_id=?`, current, orgId);
      current = row?.parent_id || null;
    }
    return chain;
  }
  async function ruleView(env, rule) {
    const child = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, rule.subsequence_campaign_id, rule.org_id);
    const enrolled = await one(env, `SELECT COUNT(*) AS n FROM subsequence_enrollments WHERE subsequence_campaign_id=?`, rule.subsequence_campaign_id);
    return { ...rule, config: parseJSON(rule.config), settings: parseJSON(rule.settings),
      name: child?.name || "", status: child?.status || "draft", enrolled_count: enrolled?.n || 0 };
  }

  // Enroll one contact: uniqueness + loop guard + step-1 scheduling.
  async function enroll(env, { orgId, rule, contact, source, detail, mailboxId, now }) {
    const childId = rule.subsequence_campaign_id;
    const existing = await one(env, `SELECT id FROM subsequence_enrollments WHERE subsequence_campaign_id=? AND contact_id=?`, childId, contact.id);
    if (existing) return { enrolled: false, reason: "already_enrolled" };
    // Loop guard: never enroll into a campaign that is an ancestor of the
    // campaign the trigger fired from, and cap nesting depth at 3.
    const chain = await ancestorChain(env, orgId, rule.parent_campaign_id);
    if (chain.length > 3) return { enrolled: false, reason: "loop_guard_depth" };
    const prior = await one(env, `SELECT id FROM subsequence_enrollments WHERE org_id=? AND contact_id=? AND subsequence_campaign_id IN (${chain.map(() => "?").join(",")})`,
      orgId, contact.id, ...chain);
    if (prior && source !== "manual") return { enrolled: false, reason: "loop_guard_already_in_chain" };

    const child = await campaignInOrg(env, orgId, childId);
    if (!child) return { enrolled: false, reason: "subsequence_not_found" };
    // Suppression enforcement at enrollment (workspace-wide lists, lists
    // scoped to this subsequence or its parent chain, Block List and
    // unsubscribe/bounce suppressions). deliverSend re-checks at send time.
    const blocked = await findBlock(one, env, orgId, contact.email, { campaignId: childId });
    if (blocked) return { enrolled: false, reason: "suppressed", blocked };
    if (child.status === "paused" && source !== "manual") return { enrolled: false, reason: "subsequence_paused" };
    const step = await one(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC LIMIT 1`, orgId, childId);
    const settings = parseJSON(rule.settings);
    const at = new Date((now ? new Date(now).getTime() : Date.now()) + (Number(rule.first_wait_days) || 0) * 86400000);

    // Mailbox: last-reply account when configured, else first assigned
    // (child inherits parent mailboxes at creation).
    let mailbox = null;
    if (settings.send_from_last_reply && mailboxId) {
      mailbox = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, mailboxId, orgId);
    }
    if (!mailbox) {
      mailbox = await one(env, `SELECT m.* FROM campaign_mailboxes cm JOIN mailboxes m ON m.id=cm.mailbox_id
        WHERE cm.org_id=? AND cm.campaign_id=? AND m.status!='quarantined' ORDER BY cm.created_at ASC LIMIT 1`, orgId, childId);
    }
    // Caps: campaign daily cap always applies; mailbox cap unless ignored.
    for (let guard = 0; guard < 60; guard++) {
      const day = at.toISOString().slice(0, 10);
      const campaignUsed = (await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE campaign_id=? AND substr(scheduled_at,1,10)=? AND status IN ('queued','sending','sent','simulated_sent')`, childId, day))?.n || 0;
      let over = child.daily_cap && campaignUsed >= child.daily_cap;
      if (!over && mailbox && !settings.ignore_limits) {
        const mailboxUsed = (await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE mailbox_id=? AND substr(scheduled_at,1,10)=? AND status IN ('queued','sending','sent','simulated_sent')`, mailbox.id, day))?.n || 0;
        over = mailbox.daily_cap != null && mailboxUsed >= mailbox.daily_cap;
      }
      if (!over) break;
      at.setTime(at.getTime() + 86400000);
    }

    const enrollmentId = uid(), t = nowISO();
    let sendId = null;
    if (step) {
      sendId = uid();
      await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, cc, plain_text, created_at)
        VALUES (?,?,?,?,?,?,?,?, 'queued', ?,?,?,?,?,?)`,
        sendId, orgId, childId, step.id, contact.id, mailbox?.id || null, contact.email,
        step.subject || "", at.toISOString(), uid().replace(/-/g, ""), step.step_order || 1,
        settings.cc ? (Array.isArray(settings.cc) ? settings.cc.join(",") : String(settings.cc)) : null,
        settings.plain_text ? 1 : 0, t);
    }
    try {
      await run(env, `INSERT INTO subsequence_enrollments (id, org_id, parent_campaign_id, subsequence_campaign_id, rule_id, contact_id, trigger_source, trigger_detail, status, scheduled_send_id, enrolled_at, created_at)
        VALUES (?,?,?,?,?,?,?,?, 'enrolled', ?,?,?)`,
        enrollmentId, orgId, rule.parent_campaign_id, childId, rule.id, contact.id,
        source || rule.trigger_type, detail ? String(detail).slice(0, 300) : null, sendId, t, t);
    } catch (e) {
      if (sendId) await run(env, `DELETE FROM scheduled_sends WHERE id=?`, sendId).catch(() => {});
      if (String(e.message || e).includes("UNIQUE")) return { enrolled: false, reason: "already_enrolled" };
      throw e;
    }
    if (deps.logActivity) await deps.logActivity(env, orgId, "subsequence_enrolled", "campaign", childId,
      contact.email + " via " + (source || rule.trigger_type));
    return { enrolled: true, enrollment_id: enrollmentId, scheduled_send_id: sendId, scheduled_at: at.toISOString() };
  }

  // Evaluate an event against active rules of a parent campaign.
  // ctx: { org_id, campaign_id (parent), contact_id|contact, type, body,
  //        classification, label, labels, mailbox_id, occurred_at, now }
  async function evaluateTriggers(env, ctx = {}) {
    const orgId = ctx.org_id, parentId = ctx.campaign_id || ctx.parent_campaign_id;
    if (!orgId || !parentId) return { enrolled: [], skipped: [] };
    const contact = ctx.contact || (ctx.contact_id
      ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, ctx.contact_id, orgId) : null);
    if (!contact) return { enrolled: [], skipped: [{ reason: "contact_not_found" }] };
    const rules = await all(env, `SELECT * FROM subsequence_rules WHERE org_id=? AND parent_campaign_id=? AND is_active=1`, orgId, parentId);
    const enrolled = [], skipped = [];
    for (const rule of rules) {
      // Only newly-triggered leads after activation.
      if (ctx.occurred_at && rule.activated_at && ctx.occurred_at < rule.activated_at) {
        skipped.push({ rule_id: rule.id, reason: "before_activation" });
        continue;
      }
      if (!matchTrigger(rule, ctx)) { skipped.push({ rule_id: rule.id, reason: "no_match" }); continue; }
      const res = await enroll(env, { orgId, rule, contact, source: ctx.type || rule.trigger_type,
        detail: ctx.label || ctx.classification || null, mailboxId: ctx.mailbox_id, now: ctx.now });
      (res.enrolled ? enrolled : skipped).push({ rule_id: rule.id, subsequence_campaign_id: rule.subsequence_campaign_id, ...res });
    }
    return { enrolled, skipped };
  }

  async function createSubsequence(env, orgId, parent, b) {
    if (!TRIGGER_TYPES.includes(b.trigger_type)) {
      return { error: failCode("Trigger type must be one of: " + TRIGGER_TYPES.join(", ") + ".", 400, "invalid_trigger") };
    }
    const childId = uid(), t = nowISO();
    await run(env, `INSERT INTO campaigns (id, org_id, name, status, list_id, daily_cap, spacing_minutes, track_opens, track_clicks, parent_id, kind, created_at, updated_at)
      VALUES (?,?,?,?,NULL,?,?,?,?,?, 'subsequence', ?,?)`,
      childId, orgId, String(b.name || parent.name + " subsequence").slice(0, 160),
      b.status === "draft" ? "draft" : "active", b.daily_cap || parent.daily_cap || 50,
      parent.spacing_minutes || 10, parent.track_opens ?? 1, parent.track_clicks ?? 1, parent.id, t, t);
    const steps = Array.isArray(b.steps) && b.steps.length ? b.steps : null;
    if (steps) {
      let order = 1;
      for (const s of steps) {
        await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
          uid(), orgId, childId, order++, String(s.subject || "Following up").slice(0, 300),
          String(s.body || ""), Math.max(0, Number(s.delay_days) || 0), t, t);
      }
    } else {
      const parentStep = await one(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order DESC LIMIT 1`, orgId, parent.id);
      await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at) VALUES (?,?,?,1,?,?,0,?,?)`,
        uid(), orgId, childId, parentStep?.subject || "Following up", parentStep?.body || "", t, t);
    }
    const mailboxes = await all(env, `SELECT mailbox_id FROM campaign_mailboxes WHERE org_id=? AND campaign_id=?`, orgId, parent.id);
    for (const m of mailboxes) {
      await run(env, `INSERT OR IGNORE INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at) VALUES (?,?,?,?,?)`,
        uid(), orgId, childId, m.mailbox_id, t);
    }
    const ruleId = uid();
    await run(env, `INSERT INTO subsequence_rules (id, org_id, parent_campaign_id, subsequence_campaign_id, trigger_type, config, first_wait_days, settings, is_active, activated_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,1,?,?,?)`,
      ruleId, orgId, parent.id, childId, b.trigger_type, JSON.stringify(b.config || {}),
      Math.max(0, Number(b.first_wait_days) || 0), JSON.stringify(b.settings || {}), t, t, t);
    const rule = await one(env, `SELECT * FROM subsequence_rules WHERE id=?`, ruleId);
    return { rule: await ruleView(env, rule) };
  }

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api" || seg[1] !== "campaigns" || !seg[2] || seg[3] !== "subsequences") return null;
    const orgId = auth?.org_id;
    if (!orgId) return null;
    const parent = await campaignInOrg(env, orgId, seg[2]);
    if (!parent) return failCode("Campaign not found.", 404, "not_found");

    if (!seg[4] && method === "GET") {
      const rules = await all(env, `SELECT * FROM subsequence_rules WHERE org_id=? AND parent_campaign_id=? ORDER BY created_at ASC`, orgId, parent.id);
      const out = [];
      for (const r of rules) out.push(await ruleView(env, r));
      return json(out);
    }
    const denied = requireWrite(auth) || requireAbility(auth, "campaigns:write");
    if (denied) return denied;
    if (!seg[4] && method === "POST") {
      const b = await bodyJSON(req);
      const res = await createSubsequence(env, orgId, parent, b);
      return res.error || json(res.rule, 201);
    }
    if (!seg[4]) return null;

    const rule = await one(env, `SELECT * FROM subsequence_rules WHERE org_id=? AND parent_campaign_id=? AND subsequence_campaign_id=?`, orgId, parent.id, seg[4]);
    if (!rule) return failCode("Subsequence not found.", 404, "not_found");
    const childId = rule.subsequence_campaign_id;

    if (!seg[5] && method === "GET") {
      const view = await ruleView(env, rule);
      view.steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC`, orgId, childId);
      return json(view);
    }
    if (!seg[5] && (method === "PATCH" || method === "PUT")) {
      const b = await bodyJSON(req);
      if (b.trigger_type && !TRIGGER_TYPES.includes(b.trigger_type)) {
        return failCode("Invalid trigger type.", 400, "invalid_trigger");
      }
      await run(env, `UPDATE subsequence_rules SET trigger_type=?, config=?, first_wait_days=?, settings=?, is_active=?, updated_at=? WHERE id=? AND org_id=?`,
        b.trigger_type || rule.trigger_type,
        JSON.stringify(b.config ?? parseJSON(rule.config)),
        b.first_wait_days != null ? Math.max(0, Number(b.first_wait_days) || 0) : rule.first_wait_days,
        JSON.stringify(b.settings ?? parseJSON(rule.settings)),
        b.is_active != null ? (b.is_active ? 1 : 0) : rule.is_active, nowISO(), rule.id, orgId);
      if (b.name) await run(env, `UPDATE campaigns SET name=?, updated_at=? WHERE id=? AND org_id=?`, String(b.name).slice(0, 160), nowISO(), childId, orgId);
      if (Array.isArray(b.steps)) {
        // Replace the step list by id diff so scheduled sends keep their
        // step references where the step survives. No step-count cap.
        const existing = await all(env, `SELECT id FROM campaign_steps WHERE org_id=? AND campaign_id=?`, orgId, childId);
        const keep = new Set(b.steps.map((s) => s.id).filter(Boolean));
        for (const row of existing) {
          if (!keep.has(row.id)) await run(env, `DELETE FROM campaign_steps WHERE id=? AND org_id=?`, row.id, orgId);
        }
        let order = 1;
        for (const s of b.steps) {
          if (s.id && existing.some((r) => r.id === s.id)) {
            await run(env, `UPDATE campaign_steps SET step_order=?, subject=?, body=?, delay_days=?, updated_at=? WHERE id=? AND org_id=?`,
              order++, String(s.subject || "Following up").slice(0, 300), String(s.body || ""),
              Math.max(0, Number(s.delay_days) || 0), nowISO(), s.id, orgId);
          } else {
            await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
              uid(), orgId, childId, order++, String(s.subject || "Following up").slice(0, 300),
              String(s.body || ""), Math.max(0, Number(s.delay_days) || 0), nowISO(), nowISO());
          }
        }
      }
      const view = await ruleView(env, await one(env, `SELECT * FROM subsequence_rules WHERE id=?`, rule.id));
      view.steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC`, orgId, childId);
      return json(view);
    }
    if (!seg[5] && method === "DELETE") {
      const b = await bodyJSON(req).catch(() => ({}));
      const saveName = b.save_to_list || url.searchParams.get("save_to_list");
      let saved = 0;
      if (saveName) {
        const listId = uid(), t = nowISO();
        await run(env, `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
          listId, orgId, String(saveName).slice(0, 160), "Saved from a deleted subsequence", t, t);
        const enrollments = await all(env, `SELECT contact_id FROM subsequence_enrollments WHERE subsequence_campaign_id=?`, childId);
        for (const e of enrollments) {
          await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
            uid(), orgId, listId, e.contact_id, t);
          saved++;
        }
      }
      await run(env, `UPDATE scheduled_sends SET status='cancelled' WHERE org_id=? AND campaign_id=? AND status IN ('queued','paused')`, orgId, childId);
      await run(env, `DELETE FROM subsequence_enrollments WHERE subsequence_campaign_id=?`, childId);
      await run(env, `DELETE FROM subsequence_rules WHERE id=? AND org_id=?`, rule.id, orgId);
      await run(env, `DELETE FROM campaign_steps WHERE campaign_id=? AND org_id=?`, childId, orgId);
      await run(env, `DELETE FROM campaign_mailboxes WHERE campaign_id=? AND org_id=?`, childId, orgId);
      await run(env, `DELETE FROM campaigns WHERE id=? AND org_id=?`, childId, orgId);
      return json({ deleted: true, saved_to_list: saved });
    }
    if (seg[5] === "duplicate" && method === "POST") {
      const b = await bodyJSON(req);
      const child = await campaignInOrg(env, orgId, childId);
      const steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC`, orgId, childId);
      const res = await createSubsequence(env, orgId, parent, {
        name: b.name || (child?.name || "Subsequence") + " copy",
        trigger_type: rule.trigger_type, config: parseJSON(rule.config),
        first_wait_days: rule.first_wait_days, settings: parseJSON(rule.settings),
        status: "draft", steps,
      });
      return res.error || json(res.rule, 201);
    }
    if ((seg[5] === "pause" || seg[5] === "resume") && method === "POST") {
      const status = seg[5] === "pause" ? "paused" : "active";
      await run(env, `UPDATE campaigns SET status=?, updated_at=? WHERE id=? AND org_id=?`, status, nowISO(), childId, orgId);
      if (status === "paused") {
        await run(env, `UPDATE scheduled_sends SET status='paused' WHERE org_id=? AND campaign_id=? AND status='queued'`, orgId, childId);
      } else {
        await run(env, `UPDATE scheduled_sends SET status='queued', scheduled_at=? WHERE org_id=? AND campaign_id=? AND status='paused' AND scheduled_at<?`,
          nowISO(), orgId, childId, nowISO());
      }
      return json(await ruleView(env, rule));
    }
    if (seg[5] === "leads" && method === "GET") {
      const rows = await all(env, `SELECT e.*, c.email, c.first_name, c.last_name, c.company
        FROM subsequence_enrollments e JOIN contacts c ON c.id=e.contact_id
        WHERE e.org_id=? AND e.subsequence_campaign_id=? ORDER BY e.enrolled_at DESC LIMIT 500`, orgId, childId);
      return json(rows);
    }
    if (seg[5] === "leads" && method === "POST") {
      const b = await bodyJSON(req);
      const ids = [...(b.contact_ids || []), ...(b.contact_id ? [b.contact_id] : [])].slice(0, 1000);
      const emails = (b.emails || []).slice(0, 1000);
      const results = [];
      for (const id of ids) {
        const contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, id, orgId);
        results.push(contact
          ? { contact_id: id, ...(await enroll(env, { orgId, rule, contact, source: "manual" })) }
          : { contact_id: id, enrolled: false, reason: "contact_not_found" });
      }
      for (const email of emails) {
        const contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, String(email).toLowerCase());
        results.push(contact
          ? { email, ...(await enroll(env, { orgId, rule, contact, source: "manual" })) }
          : { email, enrolled: false, reason: "contact_not_found" });
      }
      return json({ results, enrolled: results.filter((r) => r.enrolled).length });
    }
    if (seg[5] === "analytics" && method === "GET") {
      const sends = await one(env, `SELECT
          SUM(CASE WHEN status IN ('sent','simulated_sent') THEN 1 ELSE 0 END) AS sent,
          SUM(CASE WHEN status='bounced' THEN 1 ELSE 0 END) AS bounced,
          SUM(CASE WHEN status='queued' THEN 1 ELSE 0 END) AS queued
        FROM scheduled_sends WHERE org_id=? AND campaign_id=?`, orgId, childId);
      const events = await all(env, `SELECT event_type, COUNT(*) AS n FROM tracking_events WHERE org_id=? AND campaign_id=? GROUP BY event_type`, orgId, childId);
      const byType = Object.fromEntries(events.map((e) => [e.event_type, e.n]));
      const replies = await one(env, `SELECT COUNT(*) AS n FROM inbox_messages WHERE org_id=? AND campaign_id=? AND direction='inbound'`, orgId, childId);
      const enrolled = await one(env, `SELECT COUNT(*) AS n FROM subsequence_enrollments WHERE subsequence_campaign_id=?`, childId);
      return json({ subsequence_campaign_id: childId, parent_campaign_id: parent.id,
        enrolled: enrolled?.n || 0, sent: sends?.sent || 0, bounced: sends?.bounced || 0,
        queued: sends?.queued || 0, opened: byType.open || 0, clicked: byType.click || 0,
        replied: replies?.n || 0 });
    }
    if (seg[5] === "evaluate" && method === "POST") {
      const b = await bodyJSON(req);
      return json(await evaluateTriggers(env, { ...b, org_id: orgId, campaign_id: parent.id }));
    }
    return null;
  }

  async function consumePending(env) {
    // Another slice may queue enrollments in subsequence_enrollments_pending;
    // consume defensively with flexible column names.
    let rows;
    try { rows = await all(env, `SELECT * FROM subsequence_enrollments_pending LIMIT 100`); }
    catch { return 0; }
    let done = 0;
    for (const row of rows || []) {
      try {
        const orgId = row.org_id;
        const parentId = row.parent_campaign_id || row.campaign_id || row.parent_id;
        const contactId = row.contact_id || row.lead_id;
        if (orgId && parentId && contactId) {
          await evaluateTriggers(env, { org_id: orgId, campaign_id: parentId, contact_id: contactId,
            type: row.trigger_type || row.type || "reply", body: row.body || "",
            classification: row.classification || null, label: row.label || null,
            mailbox_id: row.mailbox_id || null, occurred_at: row.created_at || null });
        }
        await run(env, `DELETE FROM subsequence_enrollments_pending WHERE id=?`, row.id);
        done++;
      } catch {}
    }
    return done;
  }

  async function cron(env) {
    await consumePending(env);
    // Parent pause cascades to subsequences.
    await run(env, `UPDATE campaigns SET status='paused', updated_at=?
      WHERE kind='subsequence' AND status='active'
        AND parent_id IN (SELECT id FROM campaigns WHERE status='paused')`, nowISO()).catch(() => {});
    const rules = await all(env, `SELECT * FROM subsequence_rules WHERE is_active=1 AND trigger_type IN ('no_reply_days','completed_no_reply') LIMIT 200`);
    for (const rule of rules) {
      try {
        const config = parseJSON(rule.config);
        const days = Number(config.days ?? config.no_reply_days ?? 3);
        const cutoff = new Date(Date.now() - days * 86400000).toISOString();
        const candidates = await all(env, `SELECT s.contact_id, MAX(s.sent_at) AS last_sent
          FROM scheduled_sends s
          WHERE s.org_id=? AND s.campaign_id=? AND s.status IN ('sent','simulated_sent') AND s.contact_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM inbox_messages i WHERE i.org_id=s.org_id AND i.contact_id=s.contact_id AND i.direction='inbound')
            AND NOT EXISTS (SELECT 1 FROM subsequence_enrollments e WHERE e.subsequence_campaign_id=? AND e.contact_id=s.contact_id)
          GROUP BY s.contact_id HAVING MAX(s.sent_at) <= ? LIMIT 200`,
          rule.org_id, rule.parent_campaign_id, rule.subsequence_campaign_id, cutoff);
        for (const c of candidates) {
          if (rule.trigger_type === "completed_no_reply") {
            const pending = await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE org_id=? AND campaign_id=? AND contact_id=? AND status IN ('queued','paused')`,
              rule.org_id, rule.parent_campaign_id, c.contact_id);
            if (pending?.n) continue;
          }
          const elapsedDays = (Date.now() - new Date(c.last_sent).getTime()) / 86400000;
          await evaluateTriggers(env, { org_id: rule.org_id, campaign_id: rule.parent_campaign_id,
            contact_id: c.contact_id, type: rule.trigger_type === "completed_no_reply" ? "completed" : "no_reply",
            replied: false, days_since_last_send: elapsedDays });
        }
      } catch {}
    }
  }

  const hooks = {
    onReply: (env, ctx = {}) => evaluateTriggers(env, { ...ctx, type: "reply" }),
    onLabel: (env, ctx = {}) => evaluateTriggers(env, { ...ctx, type: "label" }),
    onClick: (env, ctx = {}) => evaluateTriggers(env, { ...ctx, type: "click" }),
  };

  const openapi = [
    ["GET", "/api/campaigns/{id}/subsequences", "List subsequences", "Subsequences"],
    ["POST", "/api/campaigns/{id}/subsequences", "Create a subsequence", "Subsequences"],
    ["GET", "/api/campaigns/{id}/subsequences/{subId}", "Get a subsequence", "Subsequences"],
    ["PATCH", "/api/campaigns/{id}/subsequences/{subId}", "Update a subsequence rule", "Subsequences"],
    ["DELETE", "/api/campaigns/{id}/subsequences/{subId}", "Delete a subsequence (optionally save leads)", "Subsequences"],
    ["POST", "/api/campaigns/{id}/subsequences/{subId}/duplicate", "Duplicate a subsequence", "Subsequences"],
    ["POST", "/api/campaigns/{id}/subsequences/{subId}/pause", "Pause a subsequence", "Subsequences"],
    ["POST", "/api/campaigns/{id}/subsequences/{subId}/resume", "Resume a subsequence", "Subsequences"],
    ["GET", "/api/campaigns/{id}/subsequences/{subId}/leads", "List enrolled leads", "Subsequences"],
    ["POST", "/api/campaigns/{id}/subsequences/{subId}/leads", "Manually add leads", "Subsequences"],
    ["GET", "/api/campaigns/{id}/subsequences/{subId}/analytics", "Subsequence analytics", "Subsequences"],
    ["POST", "/api/campaigns/{id}/subsequences/{subId}/evaluate", "Evaluate a trigger event", "Subsequences"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  return { tables, columns, routes, cron, hooks, openapi, evaluateTriggers,
    _internals: { enroll, createSubsequence, consumePending } };
}

// Top-level export per contract; deps are the factory deps (the instance
// returned by createSubsequences also exposes evaluateTriggers(env, ctx)).
export async function evaluateTriggers(env, ctx, deps) {
  if (!deps) throw new Error("evaluateTriggers requires deps when called as a top-level export");
  return createSubsequences(deps).evaluateTriggers(env, ctx);
}
