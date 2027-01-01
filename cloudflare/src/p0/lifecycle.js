// S34 — Lifecycle suite (PRD P2-6): contacts/consent/segments, templates/
// broadcasts, journeys, in-app messages, conversion attribution.
//
// Broadcasts and journey emails only ever send through a workspace mailbox:
// simulated mailboxes record a simulated send, connected mailboxes go through
// deps.v2.deliverSend with a scheduled_sends row (kind/body), the same path
// reply-agent uses. Consent is strict: only consent_status='subscribed'
// contacts who are not suppressed receive a broadcast. Everything is
// org-scoped; public in-app fetch requires org_id + a known contact email.
import { failCode, requireWrite, requireAbility, cursorWhere, pageLimit, pageResult } from "./shared.js";

export const CONSENT_STATUSES = ["unknown", "pending", "subscribed", "unsubscribed"];
export const SEGMENT_FIELDS = [
  "email", "domain", "first_name", "last_name", "company", "title", "status",
  "consent_status", "lifecycle_stage", "created_at",
];
export const SEGMENT_OPS = ["eq", "neq", "contains", "not_contains", "starts_with",
  "ends_with", "in", "not_in", "exists", "not_exists", "gt", "lt", "has_tag", "has_event"];

function fieldValue(contact, field, ctx = {}) {
  if (field === "domain") return String(contact.email || "").split("@")[1] || "";
  if (field.startsWith("attribute:")) {
    const custom = ctx.custom?.[contact.id] ?? safeParse(contact.custom, {});
    return custom?.[field.slice(10)] ?? "";
  }
  return contact[field] ?? "";
}
const safeParse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };

// Evaluate one rule against a contact. ctx: {tags: Set(names) per contact id
// via ctx.tagNames(contact), events: Set(names) via ctx.eventNames(contact),
// custom: {contactId: object}} — all optional.
export function evaluateRule(contact, rule, ctx = {}) {
  const { field, op, value } = rule || {};
  if (op === "has_tag" || field === "tag") {
    const tags = ctx.tagNames ? ctx.tagNames(contact) : new Set();
    return tags.has(String(value || "").toLowerCase());
  }
  if (op === "has_event" || field === "event") {
    const events = ctx.eventNames ? ctx.eventNames(contact) : new Set();
    return events.has(String(value || ""));
  }
  const actual = fieldValue(contact, String(field || ""), ctx);
  const a = String(actual ?? "").toLowerCase();
  const v = String(value ?? "").toLowerCase();
  switch (op) {
    case "eq": return a === v;
    case "neq": return a !== v;
    case "contains": return a.includes(v);
    case "not_contains": return !a.includes(v);
    case "starts_with": return a.startsWith(v);
    case "ends_with": return a.endsWith(v);
    case "in": return (Array.isArray(value) ? value : String(value).split(","))
      .map((x) => String(x).trim().toLowerCase()).includes(a);
    case "not_in": return !(Array.isArray(value) ? value : String(value).split(","))
      .map((x) => String(x).trim().toLowerCase()).includes(a);
    case "exists": return a !== "";
    case "not_exists": return a === "";
    case "gt": return Number(actual) > Number(value) || String(actual) > String(value);
    case "lt": return Number(actual) < Number(value) || String(actual) < String(value);
    default: return false;
  }
}
export function evaluateSegment(contact, segment, ctx = {}) {
  const rules = Array.isArray(segment?.rules) ? segment.rules : safeParse(segment?.rules, []);
  if (!rules.length) return false;
  const results = rules.map((r) => evaluateRule(contact, r, ctx));
  return (segment.match || "all") === "any" ? results.some(Boolean) : results.every(Boolean);
}
export function validateSegmentRules(rules) {
  if (!Array.isArray(rules) || !rules.length) return "Add at least one segment rule.";
  for (const r of rules) {
    if (!r || typeof r !== "object") return "Each segment rule needs a field, operator and value.";
    const field = String(r.field || "");
    const okField = SEGMENT_FIELDS.includes(field) || field === "tag" || field === "event"
      || field.startsWith("attribute:");
    if (!okField) return `Unknown segment field "${field}".`;
    if (!SEGMENT_OPS.includes(r.op)) return `Unknown segment operator "${r.op}".`;
    if (!["exists", "not_exists"].includes(r.op) && (r.value === undefined || r.value === "")) {
      return "Each segment rule needs a value.";
    }
  }
  return null;
}
export function personalizeLifecycle(text, contact) {
  return String(text || "")
    .replace(/\{\{\s*first_name\s*(?:\|[^}]*)?\}\}/gi, contact?.first_name || "there")
    .replace(/\{\{\s*last_name\s*(?:\|[^}]*)?\}\}/gi, contact?.last_name || "")
    .replace(/\{\{\s*company\s*(?:\|[^}]*)?\}\}/gi, contact?.company || "")
    .replace(/\{\{\s*email\s*(?:\|[^}]*)?\}\}/gi, contact?.email || "");
}

export function createLifecycle(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, isEmail, clampInt } = deps;
  const v2 = deps.v2 || {};

  const tables = [
    `CREATE TABLE IF NOT EXISTS lc_segments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      name TEXT NOT NULL, description TEXT, rules TEXT NOT NULL DEFAULT '[]',
      match TEXT NOT NULL DEFAULT 'all', cached_count INTEGER, last_evaluated_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS lc_templates (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      name TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS lc_broadcasts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      name TEXT NOT NULL, segment_id TEXT, template_id TEXT, mailbox_id TEXT,
      subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft', scheduled_at TEXT, sent_at TEXT,
      stats TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS lc_broadcast_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      broadcast_id TEXT NOT NULL, contact_id TEXT, email TEXT NOT NULL, status TEXT NOT NULL,
      scheduled_send_id TEXT, error TEXT, created_at TEXT NOT NULL,
      UNIQUE(broadcast_id, email))`,
    `CREATE INDEX IF NOT EXISTS idx_lc_broadcast_sends ON lc_broadcast_sends(org_id, broadcast_id, status)`,
    `CREATE TABLE IF NOT EXISTS lc_journeys (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      name TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'draft',
      trigger_type TEXT NOT NULL DEFAULT 'manual', trigger_config TEXT,
      graph TEXT NOT NULL DEFAULT '{"nodes":[]}', mailbox_id TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS lc_journey_enrollments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      journey_id TEXT NOT NULL, contact_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      current_node TEXT, next_run_at TEXT, context TEXT, enrolled_at TEXT NOT NULL,
      completed_at TEXT, updated_at TEXT NOT NULL, UNIQUE(journey_id, contact_id))`,
    `CREATE INDEX IF NOT EXISTS idx_lc_enrollments_due ON lc_journey_enrollments(status, next_run_at)`,
    `CREATE TABLE IF NOT EXISTS lc_journey_log (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      journey_id TEXT NOT NULL, enrollment_id TEXT, contact_id TEXT, node_id TEXT,
      action TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS lc_inapp_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', cta_label TEXT, cta_url TEXT,
      segment_id TEXT, status TEXT NOT NULL DEFAULT 'draft', starts_at TEXT, ends_at TEXT,
      priority INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS lc_inapp_acks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      message_id TEXT NOT NULL, contact_id TEXT, email TEXT, action TEXT NOT NULL,
      created_at TEXT NOT NULL, UNIQUE(message_id, email, action))`,
    `CREATE TABLE IF NOT EXISTS lc_events (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      contact_id TEXT, email TEXT, event_name TEXT NOT NULL, value_cents INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD', source TEXT, broadcast_id TEXT, journey_id TEXT,
      attributed_broadcast_id TEXT, attributed_journey_id TEXT, metadata TEXT,
      occurred_at TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_lc_events_org ON lc_events(org_id, event_name, occurred_at)`,
    `CREATE TABLE IF NOT EXISTS lc_daily_rollups (org_id TEXT NOT NULL, day TEXT NOT NULL,
      event_name TEXT NOT NULL, event_count INTEGER NOT NULL DEFAULT 0,
      value_cents INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (org_id, day, event_name))`,
  ];
  const columns = {
    contacts: [["consent_status", "TEXT NOT NULL DEFAULT 'unknown'"], ["consent_source", "TEXT"],
      ["consent_at", "TEXT"], ["lifecycle_stage", "TEXT"], ["last_event_at", "TEXT"]],
    scheduled_sends: [["body", "TEXT"], ["kind", "TEXT"]],
  };

  const presentSegment = (r) => r && ({ id: r.id, name: r.name, description: r.description,
    rules: safeParse(r.rules, []), match: r.match, cached_count: r.cached_count,
    last_evaluated_at: r.last_evaluated_at, created_at: r.created_at, updated_at: r.updated_at });
  const presentTemplate = (r) => r && ({ id: r.id, name: r.name, subject: r.subject, body: r.body,
    created_at: r.created_at, updated_at: r.updated_at });
  const presentBroadcast = (r) => r && ({ id: r.id, name: r.name, segment_id: r.segment_id,
    template_id: r.template_id, mailbox_id: r.mailbox_id, subject: r.subject, body: r.body,
    status: r.status, scheduled_at: r.scheduled_at, sent_at: r.sent_at,
    stats: safeParse(r.stats, null), created_at: r.created_at, updated_at: r.updated_at });
  const presentJourney = (r) => r && ({ id: r.id, name: r.name, description: r.description,
    status: r.status, trigger_type: r.trigger_type, trigger_config: safeParse(r.trigger_config, {}),
    graph: safeParse(r.graph, { nodes: [] }), mailbox_id: r.mailbox_id,
    created_at: r.created_at, updated_at: r.updated_at });
  const presentInapp = (r) => r && ({ id: r.id, title: r.title, body: r.body,
    cta_label: r.cta_label, cta_url: r.cta_url, segment_id: r.segment_id, status: r.status,
    starts_at: r.starts_at, ends_at: r.ends_at, priority: r.priority,
    created_at: r.created_at, updated_at: r.updated_at });
  const presentContact = (r) => r && ({ id: r.id, email: r.email, first_name: r.first_name,
    last_name: r.last_name, company: r.company, title: r.title, status: r.status,
    consent_status: r.consent_status || "unknown", consent_source: r.consent_source,
    consent_at: r.consent_at, lifecycle_stage: r.lifecycle_stage,
    last_event_at: r.last_event_at, created_at: r.created_at, updated_at: r.updated_at });

  async function segmentContext(env, orgId, segment) {
    const rules = Array.isArray(segment.rules) ? segment.rules : safeParse(segment.rules, []);
    const ctx = {};
    if (rules.some((r) => r.op === "has_tag" || r.field === "tag")) {
      const rows = await all(env,
        `SELECT tg.record_id, t.name FROM taggables tg JOIN tags t ON t.id=tg.tag_id
         WHERE tg.org_id=? AND tg.record_type IN ('lead','contact')`, orgId).catch(() => []);
      const byContact = new Map();
      for (const r of rows) {
        if (!byContact.has(r.record_id)) byContact.set(r.record_id, new Set());
        byContact.get(r.record_id).add(String(r.name).toLowerCase());
      }
      ctx.tagNames = (c) => byContact.get(c.id) || new Set();
    }
    if (rules.some((r) => r.op === "has_event" || r.field === "event")) {
      const rows = await all(env,
        `SELECT DISTINCT contact_id, event_name FROM lc_events WHERE org_id=? AND contact_id IS NOT NULL`,
        orgId).catch(() => []);
      const byContact = new Map();
      for (const r of rows) {
        if (!byContact.has(r.contact_id)) byContact.set(r.contact_id, new Set());
        byContact.get(r.contact_id).add(r.event_name);
      }
      ctx.eventNames = (c) => byContact.get(c.id) || new Set();
    }
    return ctx;
  }
  // Evaluate a segment over the workspace contacts (scan capped; cached_count
  // is refreshed on every evaluation).
  async function segmentMembers(env, orgId, segment, limit = 5000) {
    const contacts = await all(env,
      `SELECT * FROM contacts WHERE org_id=? ORDER BY created_at ASC LIMIT ?`, orgId, limit);
    const ctx = await segmentContext(env, orgId, segment);
    const members = contacts.filter((c) => evaluateSegment(c, segment, ctx));
    if (segment.id) {
      await run(env, `UPDATE lc_segments SET cached_count=?, last_evaluated_at=? WHERE id=? AND org_id=?`,
        members.length, nowISO(), segment.id, orgId).catch(() => {});
    }
    return members;
  }

  async function setConsent(env, orgId, contact, status, source) {
    const t = nowISO();
    await run(env, `UPDATE contacts SET consent_status=?, consent_source=?, consent_at=?, updated_at=?
      WHERE id=? AND org_id=?`, status, source || null, t, t, contact.id, orgId);
    if (status === "unsubscribed") {
      await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at)
        VALUES (?,?,?,?,?,?)`, uid(), orgId, contact.email.toLowerCase(), "unsubscribed",
        source || "lifecycle", t).catch(() => {});
    }
    if (status === "subscribed") {
      await run(env, `DELETE FROM suppressions WHERE org_id=? AND email=? AND reason='unsubscribed'`,
        orgId, contact.email.toLowerCase()).catch(() => {});
    }
    await logActivity(env, orgId, "consent_updated", "contact", contact.id,
      `${contact.email}: ${status}`, "lifecycle").catch(() => {});
  }

  // Simulated-safe mailbox send, same pattern as reply-agent: record a
  // scheduled_sends row; simulated mailboxes never touch the network,
  // connected mailboxes go through deps.v2.deliverSend.
  async function sendLifecycleEmail(env, orgId, { mailbox, contact, subject, body, kind }) {
    const sendId = uid();
    const t = nowISO();
    await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id,
      mailbox_id, to_email, subject, status, scheduled_at, tracking_token, created_at, kind, body)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      sendId, orgId, null, null, contact.id, mailbox?.id || null, contact.email,
      personalizeLifecycle(subject, contact), "sending", t, uid(), t, kind,
      personalizeLifecycle(body, contact));
    let status = "simulated_sent";
    if (mailbox && mailbox.transport && mailbox.transport !== "simulated" && v2.deliverSend) {
      try {
        const row = await one(env, `SELECT * FROM scheduled_sends WHERE id=?`, sendId);
        status = await v2.deliverSend(env, row);
      } catch (e) {
        await run(env, `UPDATE scheduled_sends SET status='failed' WHERE id=?`, sendId).catch(() => {});
        return { status: "failed", send_id: sendId, error: String(e?.message || e).slice(0, 300) };
      }
    } else {
      await run(env, `UPDATE scheduled_sends SET status='simulated_sent', sent_at=? WHERE id=?`,
        nowISO(), sendId).catch(() => {});
    }
    return { status, send_id: sendId };
  }

  async function broadcastAudience(env, orgId, broadcast) {
    if (!broadcast.segment_id) return [];
    const segment = await one(env, `SELECT * FROM lc_segments WHERE id=? AND org_id=?`,
      broadcast.segment_id, orgId);
    if (!segment) return [];
    return segmentMembers(env, orgId, segment);
  }
  async function classifyAudience(env, orgId, contacts) {
    const suppressed = new Set((await all(env,
      `SELECT email FROM suppressions WHERE org_id=?`, orgId).catch(() => []))
      .map((r) => r.email.toLowerCase()));
    return contacts.map((contact) => {
      let verdict = "eligible";
      if ((contact.consent_status || "unknown") !== "subscribed") verdict = "skipped_no_consent";
      else if (suppressed.has(contact.email.toLowerCase())) verdict = "skipped_suppressed";
      else if (["bounced", "unsubscribed", "invalid"].includes(contact.status)) verdict = "skipped_suppressed";
      return { contact, verdict };
    });
  }

  async function sendBroadcast(env, orgId, broadcast, actor = "lifecycle") {
    const mailbox = broadcast.mailbox_id
      ? await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, broadcast.mailbox_id, orgId)
      : await one(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY created_at ASC LIMIT 1`, orgId);
    if (!mailbox) {
      await run(env, `UPDATE lc_broadcasts SET status='failed', updated_at=? WHERE id=? AND org_id=?`,
        nowISO(), broadcast.id, orgId);
      return { error: "Connect a mailbox before sending a broadcast." };
    }
    await run(env, `UPDATE lc_broadcasts SET status='sending', mailbox_id=?, updated_at=? WHERE id=? AND org_id=?`,
      mailbox.id, nowISO(), broadcast.id, orgId);
    const audience = await broadcastAudience(env, orgId, broadcast);
    const classified = await classifyAudience(env, orgId, audience);
    const stats = { audience: classified.length, sent: 0, simulated_sent: 0,
      skipped_no_consent: 0, skipped_suppressed: 0, failed: 0 };
    for (const { contact, verdict } of classified.slice(0, 1000)) {
      const existing = await one(env,
        `SELECT id FROM lc_broadcast_sends WHERE broadcast_id=? AND email=?`, broadcast.id, contact.email);
      if (existing) continue;
      if (verdict !== "eligible") {
        stats[verdict]++;
        await run(env, `INSERT OR IGNORE INTO lc_broadcast_sends (id, org_id, broadcast_id, contact_id,
          email, status, created_at) VALUES (?,?,?,?,?,?,?)`,
          uid(), orgId, broadcast.id, contact.id, contact.email, verdict, nowISO());
        continue;
      }
      const result = await sendLifecycleEmail(env, orgId, {
        mailbox, contact, subject: broadcast.subject, body: broadcast.body, kind: "broadcast",
      });
      const status = result.status === "sent" ? "sent"
        : result.status === "simulated_sent" ? "simulated_sent" : "failed";
      stats[status === "failed" ? "failed" : status]++;
      await run(env, `INSERT OR IGNORE INTO lc_broadcast_sends (id, org_id, broadcast_id, contact_id,
        email, status, scheduled_send_id, error, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        uid(), orgId, broadcast.id, contact.id, contact.email, status,
        result.send_id, result.error || null, nowISO());
    }
    const t = nowISO();
    await run(env, `UPDATE lc_broadcasts SET status='sent', sent_at=?, stats=?, updated_at=?
      WHERE id=? AND org_id=?`, t, JSON.stringify(stats), t, broadcast.id, orgId);
    await logActivity(env, orgId, "broadcast_sent", "broadcast", broadcast.id,
      `${broadcast.name}: ${stats.sent + stats.simulated_sent} sent, ${stats.skipped_no_consent} without consent, ${stats.skipped_suppressed} suppressed`,
      actor).catch(() => {});
    if (typeof deps.fireWebhooks === "function") {
      await deps.fireWebhooks(env, orgId, "broadcast.sent",
        { broadcast_id: broadcast.id, stats }).catch(() => {});
    }
    return { stats };
  }

  // ---- journeys ----
  function validateGraph(graph) {
    const nodes = graph?.nodes;
    if (!Array.isArray(nodes) || !nodes.length) return "A journey needs at least one step.";
    const ids = new Set();
    for (const n of nodes) {
      if (!n.id || ids.has(n.id)) return "Each journey step needs a unique id.";
      ids.add(n.id);
      if (!["trigger", "condition", "delay", "send_email", "add_tag", "set_stage",
        "record_event", "exit"].includes(n.type)) return `Unknown journey step type "${n.type}".`;
    }
    for (const n of nodes) {
      for (const key of ["next", "else_next"]) {
        if (n[key] && !ids.has(n[key])) return `Step "${n.id}" points to a missing step.`;
      }
    }
    return null;
  }
  async function enrollContacts(env, orgId, journey, contactIds) {
    let enrolled = 0;
    const graph = safeParse(journey.graph, { nodes: [] });
    const first = graph.nodes.find((n) => n.type === "trigger") || graph.nodes[0];
    for (const contactId of contactIds) {
      const contact = await one(env, `SELECT id FROM contacts WHERE id=? AND org_id=?`, contactId, orgId);
      if (!contact) continue;
      const existing = await one(env,
        `SELECT * FROM lc_journey_enrollments WHERE journey_id=? AND contact_id=?`, journey.id, contactId);
      const t = nowISO();
      if (existing && existing.status === "active") continue;
      if (existing) {
        await run(env, `UPDATE lc_journey_enrollments SET status='active', current_node=?,
          next_run_at=?, enrolled_at=?, completed_at=NULL, updated_at=? WHERE id=?`,
          first?.id || null, t, t, t, existing.id);
      } else {
        await run(env, `INSERT INTO lc_journey_enrollments (id, org_id, journey_id, contact_id,
          status, current_node, next_run_at, enrolled_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
          uid(), orgId, journey.id, contactId, "active", first?.id || null, t, t, t);
      }
      enrolled++;
    }
    return enrolled;
  }
  async function journeyLog(env, orgId, journey, enrollment, node, action, detail) {
    await run(env, `INSERT INTO lc_journey_log (id, org_id, journey_id, enrollment_id, contact_id,
      node_id, action, detail, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, journey.id, enrollment.id, enrollment.contact_id, node?.id || null,
      action, detail || null, nowISO()).catch(() => {});
  }
  // Walk one enrollment until it waits (delay), exits, or runs out of steps.
  async function processEnrollment(env, enrollment) {
    const orgId = enrollment.org_id;
    const journey = await one(env, `SELECT * FROM lc_journeys WHERE id=? AND org_id=?`,
      enrollment.journey_id, orgId);
    if (!journey || journey.status !== "active") return { status: "held" };
    const contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`,
      enrollment.contact_id, orgId);
    if (!contact) {
      await run(env, `UPDATE lc_journey_enrollments SET status='exited', completed_at=?, updated_at=? WHERE id=?`,
        nowISO(), nowISO(), enrollment.id);
      return { status: "exited" };
    }
    const graph = safeParse(journey.graph, { nodes: [] });
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    let node = byId.get(enrollment.current_node) || graph.nodes[0];
    for (let steps = 0; steps < 50 && node; steps++) {
      const config = node.config || {};
      if (node.type === "delay") {
        const hours = Number(config.hours ?? (Number(config.days || 0) * 24) ?? 0);
        const waitUntil = enrollment.context ? safeParse(enrollment.context, {}).wait_until : null;
        if (!waitUntil || waitUntil > nowISO()) {
          const next = waitUntil || new Date(Date.now() + Math.max(0, hours) * 3600000).toISOString();
          await run(env, `UPDATE lc_journey_enrollments SET current_node=?, next_run_at=?,
            context=?, updated_at=? WHERE id=?`,
            node.id, next, JSON.stringify({ wait_until: next, node: node.id }), nowISO(), enrollment.id);
          await journeyLog(env, orgId, journey, enrollment, node, "delay", `Waiting until ${next}`);
          return { status: "waiting", next_run_at: next };
        }
        enrollment.context = null;
        node = byId.get(node.next);
        continue;
      }
      if (node.type === "condition") {
        const ctx = await segmentContext(env, orgId, { rules: [config.rule || config] });
        const pass = evaluateRule(contact, config.rule || config, ctx);
        await journeyLog(env, orgId, journey, enrollment, node, "condition", pass ? "matched" : "not matched");
        node = byId.get(pass ? node.next : node.else_next);
        continue;
      }
      if (node.type === "send_email") {
        const classified = await classifyAudience(env, orgId, [contact]);
        if (classified[0].verdict !== "eligible") {
          await journeyLog(env, orgId, journey, enrollment, node, "email_skipped", classified[0].verdict);
        } else {
          const mailbox = journey.mailbox_id
            ? await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, journey.mailbox_id, orgId)
            : await one(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY created_at ASC LIMIT 1`, orgId);
          if (!mailbox) {
            await journeyLog(env, orgId, journey, enrollment, node, "email_skipped", "no mailbox connected");
          } else {
            let subject = config.subject || "", body = config.body || "";
            if (config.template_id) {
              const template = await one(env, `SELECT * FROM lc_templates WHERE id=? AND org_id=?`,
                config.template_id, orgId);
              if (template) { subject = template.subject; body = template.body; }
            }
            const result = await sendLifecycleEmail(env, orgId,
              { mailbox, contact, subject, body, kind: "journey" });
            await journeyLog(env, orgId, journey, enrollment, node, "email_" + result.status,
              `${contact.email}: ${subject}`);
          }
        }
        node = byId.get(node.next);
        continue;
      }
      if (node.type === "add_tag") {
        const tag = await one(env, `SELECT id FROM tags WHERE org_id=? AND name_lower=?`,
          orgId, String(config.tag || "").toLowerCase()).catch(() => null);
        if (tag) {
          await run(env, `INSERT OR IGNORE INTO taggables (id, org_id, tag_id, record_type, record_id, created_at)
            VALUES (?,?,?,?,?,?)`, uid(), orgId, tag.id, "lead", contact.id, nowISO()).catch(() => {});
        }
        await journeyLog(env, orgId, journey, enrollment, node, "tag_added", config.tag || "");
        node = byId.get(node.next);
        continue;
      }
      if (node.type === "set_stage") {
        await run(env, `UPDATE contacts SET lifecycle_stage=?, updated_at=? WHERE id=? AND org_id=?`,
          config.stage || null, nowISO(), contact.id, orgId);
        await journeyLog(env, orgId, journey, enrollment, node, "stage_set", config.stage || "");
        node = byId.get(node.next);
        continue;
      }
      if (node.type === "record_event") {
        await recordEvent(env, orgId, { contact, event_name: config.event_name || "journey_step",
          source: "journey", journey_id: journey.id });
        await journeyLog(env, orgId, journey, enrollment, node, "event_recorded", config.event_name || "");
        node = byId.get(node.next);
        continue;
      }
      if (node.type === "exit") { node = null; break; }
      node = byId.get(node.next); // trigger and anything else: advance
    }
    const t = nowISO();
    await run(env, `UPDATE lc_journey_enrollments SET status='completed', current_node=NULL,
      next_run_at=NULL, context=NULL, completed_at=?, updated_at=? WHERE id=?`, t, t, enrollment.id);
    await journeyLog(env, orgId, journey, enrollment, null, "completed", contact.email);
    return { status: "completed" };
  }

  // ---- events + attribution ----
  async function recordEvent(env, orgId, input) {
    const contact = input.contact || (input.contact_id
      ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, input.contact_id, orgId)
      : input.email
        ? await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId,
            String(input.email).toLowerCase())
        : null);
    const occurredAt = input.occurred_at || nowISO();
    const valueCents = Math.round(Number(input.value_cents || 0));
    // Last-touch attribution within 30 days: most recent broadcast send or
    // journey email to this contact before the event.
    let attributedBroadcast = input.broadcast_id || null;
    let attributedJourney = input.journey_id || null;
    if (contact && !attributedBroadcast) {
      const since = new Date(Date.parse(occurredAt) - 30 * 86400000).toISOString();
      const send = await one(env,
        `SELECT broadcast_id FROM lc_broadcast_sends WHERE org_id=? AND contact_id=?
         AND status IN ('sent','simulated_sent') AND created_at BETWEEN ? AND ?
         ORDER BY created_at DESC LIMIT 1`, orgId, contact.id, since, occurredAt).catch(() => null);
      if (send) attributedBroadcast = send.broadcast_id;
    }
    const id = uid();
    await run(env, `INSERT INTO lc_events (id, org_id, contact_id, email, event_name, value_cents,
      currency, source, broadcast_id, journey_id, attributed_broadcast_id, attributed_journey_id,
      metadata, occurred_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, contact?.id || null, contact?.email || input.email || null,
      String(input.event_name), valueCents, input.currency || "USD", input.source || "api",
      input.broadcast_id || null, input.journey_id || null, attributedBroadcast, attributedJourney,
      input.metadata ? JSON.stringify(input.metadata) : null, occurredAt, nowISO());
    const day = occurredAt.slice(0, 10);
    await run(env, `INSERT INTO lc_daily_rollups (org_id, day, event_name, event_count, value_cents)
      VALUES (?,?,?,1,?) ON CONFLICT(org_id, day, event_name)
      DO UPDATE SET event_count=event_count+1, value_cents=value_cents+excluded.value_cents`,
      orgId, day, String(input.event_name), valueCents);
    if (contact) {
      await run(env, `UPDATE contacts SET last_event_at=?, updated_at=? WHERE id=? AND org_id=?`,
        occurredAt, nowISO(), contact.id, orgId).catch(() => {});
      // Event-triggered journeys enroll on matching events.
      const journeys = await all(env,
        `SELECT * FROM lc_journeys WHERE org_id=? AND status='active' AND trigger_type='event'`, orgId)
        .catch(() => []);
      for (const journey of journeys) {
        const config = safeParse(journey.trigger_config, {});
        if (config.event_name === input.event_name) {
          await enrollContacts(env, orgId, journey, [contact.id]);
        }
      }
    }
    return { id, contact_id: contact?.id || null, event_name: String(input.event_name),
      value_cents: valueCents, attributed_broadcast_id: attributedBroadcast,
      attributed_journey_id: attributedJourney, occurred_at: occurredAt };
  }

  async function cron(env) {
    const t = nowISO();
    const dueBroadcasts = await all(env,
      `SELECT * FROM lc_broadcasts WHERE status='scheduled' AND scheduled_at IS NOT NULL
       AND scheduled_at<=? LIMIT 20`, t).catch(() => []);
    for (const b of dueBroadcasts) await sendBroadcast(env, b.org_id, b, "scheduler");
    // Segment-triggered journeys: enroll new segment members.
    const segmentJourneys = await all(env,
      `SELECT * FROM lc_journeys WHERE status='active' AND trigger_type='segment' LIMIT 50`).catch(() => []);
    for (const journey of segmentJourneys) {
      const config = safeParse(journey.trigger_config, {});
      if (!config.segment_id) continue;
      const segment = await one(env, `SELECT * FROM lc_segments WHERE id=? AND org_id=?`,
        config.segment_id, journey.org_id);
      if (!segment) continue;
      const members = await segmentMembers(env, journey.org_id, segment);
      await enrollContacts(env, journey.org_id, journey, members.map((m) => m.id));
    }
    const due = await all(env,
      `SELECT * FROM lc_journey_enrollments WHERE status='active'
       AND (next_run_at IS NULL OR next_run_at<=?) ORDER BY next_run_at ASC LIMIT 100`, t).catch(() => []);
    for (const enrollment of due) {
      await processEnrollment(env, enrollment).catch(() => {});
    }
  }

  // ---- public in-app fetch/ack ----
  async function publicRoutes(req, env, url, seg) {
    if (seg[0] !== "api" || seg[1] !== "lifecycle" || seg[2] !== "inapp") return null;
    const method = req.method;
    if (method === "GET" && !seg[3]) {
      const orgId = url.searchParams.get("org_id");
      const email = String(url.searchParams.get("email") || "").toLowerCase();
      if (!orgId || !isEmail(email)) {
        return failCode("org_id and a contact email are required.", 400, "missing_identity");
      }
      const contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, email);
      if (!contact) return json({ messages: [] });
      const t = nowISO();
      const rows = await all(env,
        `SELECT * FROM lc_inapp_messages WHERE org_id=? AND status='active'
         AND (starts_at IS NULL OR starts_at<=?) AND (ends_at IS NULL OR ends_at>=?)
         ORDER BY priority DESC, created_at DESC LIMIT 20`, orgId, t, t);
      const dismissed = new Set((await all(env,
        `SELECT message_id FROM lc_inapp_acks WHERE org_id=? AND email=? AND action='dismissed'`,
        orgId, email)).map((r) => r.message_id));
      const messages = [];
      for (const row of rows) {
        if (dismissed.has(row.id)) continue;
        if (row.segment_id) {
          const segment = await one(env, `SELECT * FROM lc_segments WHERE id=? AND org_id=?`,
            row.segment_id, orgId);
          if (!segment) continue;
          const ctx = await segmentContext(env, orgId, segment);
          if (!evaluateSegment(contact, segment, ctx)) continue;
        }
        messages.push(presentInapp(row));
      }
      return json({ messages });
    }
    if (method === "POST" && seg[3] && seg[4] === "ack") {
      const body = await bodyJSON(req);
      const orgId = body.org_id || url.searchParams.get("org_id");
      const email = String(body.email || "").toLowerCase();
      const action = ["seen", "dismissed", "clicked"].includes(body.action) ? body.action : null;
      if (!orgId || !isEmail(email) || !action) {
        return failCode("org_id, email and a valid action are required.", 400, "missing_ack");
      }
      const message = await one(env, `SELECT id FROM lc_inapp_messages WHERE id=? AND org_id=?`,
        seg[3], orgId);
      if (!message) return failCode("Message not found.", 404, "not_found");
      const contact = await one(env, `SELECT id FROM contacts WHERE org_id=? AND email=?`, orgId, email);
      await run(env, `INSERT OR IGNORE INTO lc_inapp_acks (id, org_id, message_id, contact_id, email,
        action, created_at) VALUES (?,?,?,?,?,?,?)`,
        uid(), orgId, seg[3], contact?.id || null, email, action, nowISO());
      return json({ acknowledged: true, action });
    }
    return null;
  }

  // ---- authenticated routes ----
  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "lifecycle") return null;
    const method = req.method;
    const orgId = auth.org_id;
    const write = () => requireWrite(auth) || requireAbility(auth, "lifecycle:write");
    const read = () => requireAbility(auth, "lifecycle:read");
    const family = seg[2];
    const id = seg[3] ? decodeURIComponent(seg[3]) : null;
    const action = seg[4];

    if (family === "overview" && method === "GET") {
      const gate = read(); if (gate) return gate;
      const count = async (sql, ...b) => (await one(env, sql, ...b).catch(() => null))?.n || 0;
      const consent = await all(env,
        `SELECT COALESCE(consent_status,'unknown') AS s, COUNT(*) AS n FROM contacts
         WHERE org_id=? GROUP BY s`, orgId).catch(() => []);
      return json({
        contacts: await count(`SELECT COUNT(*) AS n FROM contacts WHERE org_id=?`, orgId),
        consent: Object.fromEntries(consent.map((r) => [r.s, r.n])),
        segments: await count(`SELECT COUNT(*) AS n FROM lc_segments WHERE org_id=?`, orgId),
        broadcasts: await count(`SELECT COUNT(*) AS n FROM lc_broadcasts WHERE org_id=?`, orgId),
        journeys_active: await count(
          `SELECT COUNT(*) AS n FROM lc_journeys WHERE org_id=? AND status='active'`, orgId),
        enrollments_active: await count(
          `SELECT COUNT(*) AS n FROM lc_journey_enrollments WHERE org_id=? AND status='active'`, orgId),
        inapp_active: await count(
          `SELECT COUNT(*) AS n FROM lc_inapp_messages WHERE org_id=? AND status='active'`, orgId),
        events_30d: await count(
          `SELECT COUNT(*) AS n FROM lc_events WHERE org_id=? AND occurred_at>=?`,
          orgId, new Date(Date.now() - 30 * 86400000).toISOString()),
      });
    }

    if (family === "contacts") {
      if (method === "GET" && !id) {
        const gate = read(); if (gate) return gate;
        const where = ["org_id=?"], binds = [orgId];
        for (const key of ["consent_status", "lifecycle_stage", "status"]) {
          const v = url.searchParams.get(key);
          if (v) { where.push(`${key}=?`); binds.push(v); }
        }
        const q = url.searchParams.get("q");
        if (q) { where.push("(email LIKE ? OR company LIKE ?)"); binds.push(`%${q}%`, `%${q}%`); }
        const cur = cursorWhere(url);
        const limit = pageLimit(url);
        const rows = await all(env,
          `SELECT * FROM contacts WHERE ${where.join(" AND ")}${cur.sql}
           ORDER BY created_at DESC, id DESC LIMIT ?`, ...binds, ...cur.binds, limit + 1);
        const page = pageResult(rows, limit);
        return json({ ...page, data: page.data.map(presentContact) });
      }
      const contact = id ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, id, orgId) : null;
      if (method === "GET" && id && !action) {
        const gate = read(); if (gate) return gate;
        if (!contact) return failCode("Contact not found.", 404, "not_found");
        const events = await all(env,
          `SELECT event_name, value_cents, source, occurred_at FROM lc_events
           WHERE org_id=? AND contact_id=? ORDER BY occurred_at DESC LIMIT 50`, orgId, id);
        return json({ contact: presentContact(contact), events });
      }
      if (method === "POST" && id && action === "consent") {
        const gate = write(); if (gate) return gate;
        if (!contact) return failCode("Contact not found.", 404, "not_found");
        const body = await bodyJSON(req);
        if (!CONSENT_STATUSES.includes(body.status)) {
          return failCode("Consent status must be subscribed, unsubscribed, pending or unknown.",
            400, "bad_consent_status");
        }
        await setConsent(env, orgId, contact, body.status, body.source || "manual");
        return json({ contact: presentContact(
          await one(env, `SELECT * FROM contacts WHERE id=?`, id)) });
      }
      if (method === "POST" && id && action === "stage") {
        const gate = write(); if (gate) return gate;
        if (!contact) return failCode("Contact not found.", 404, "not_found");
        const body = await bodyJSON(req);
        await run(env, `UPDATE contacts SET lifecycle_stage=?, updated_at=? WHERE id=? AND org_id=?`,
          body.stage || null, nowISO(), id, orgId);
        return json({ contact: presentContact(await one(env, `SELECT * FROM contacts WHERE id=?`, id)) });
      }
      if (method === "POST" && !id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        const email = String(body.email || "").trim().toLowerCase();
        if (!isEmail(email)) return failCode("A valid email address is required.", 400, "bad_email");
        const t = nowISO();
        const existing = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, email);
        if (existing) {
          if (body.consent_status && CONSENT_STATUSES.includes(body.consent_status)) {
            await setConsent(env, orgId, existing, body.consent_status, body.consent_source || "api");
          }
          return json({ contact: presentContact(
            await one(env, `SELECT * FROM contacts WHERE id=?`, existing.id)), created: false });
        }
        const contactId = uid();
        await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company,
          title, status, consent_status, consent_source, consent_at, lifecycle_stage,
          created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          contactId, orgId, email, body.first_name || null, body.last_name || null,
          body.company || null, body.title || null, "active",
          CONSENT_STATUSES.includes(body.consent_status) ? body.consent_status : "unknown",
          body.consent_source || null, body.consent_status ? t : null,
          body.lifecycle_stage || null, t, t);
        return json({ contact: presentContact(
          await one(env, `SELECT * FROM contacts WHERE id=?`, contactId)), created: true }, 201);
      }
    }

    if (family === "segments") {
      if (method === "GET" && !id) {
        const gate = read(); if (gate) return gate;
        const rows = await all(env, `SELECT * FROM lc_segments WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json({ data: rows.map(presentSegment), fields: SEGMENT_FIELDS, operators: SEGMENT_OPS });
      }
      if (method === "POST" && !id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (!body.name) return failCode("A segment name is required.", 400, "missing_name");
        const invalid = validateSegmentRules(body.rules);
        if (invalid) return failCode(invalid, 400, "bad_rules");
        const segmentId = uid(); const t = nowISO();
        await run(env, `INSERT INTO lc_segments (id, org_id, name, description, rules, match,
          created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
          segmentId, orgId, String(body.name), body.description || null,
          JSON.stringify(body.rules), body.match === "any" ? "any" : "all", t, t);
        const segment = await one(env, `SELECT * FROM lc_segments WHERE id=?`, segmentId);
        const members = await segmentMembers(env, orgId, segment);
        return json({ segment: { ...presentSegment(segment), cached_count: members.length } }, 201);
      }
      const segment = id ? await one(env, `SELECT * FROM lc_segments WHERE id=? AND org_id=?`, id, orgId) : null;
      if (id && !segment) return failCode("Segment not found.", 404, "not_found");
      if (method === "GET" && id && !action) {
        const gate = read(); if (gate) return gate;
        return json({ segment: presentSegment(segment) });
      }
      if (method === "GET" && id && action === "members") {
        const gate = read(); if (gate) return gate;
        const members = await segmentMembers(env, orgId, segment);
        const limit = pageLimit(url, 100);
        return json({ count: members.length, data: members.slice(0, limit).map(presentContact) });
      }
      if (method === "POST" && id && action === "evaluate") {
        const gate = write(); if (gate) return gate;
        const members = await segmentMembers(env, orgId, segment);
        const classified = await classifyAudience(env, orgId, members);
        return json({ count: members.length,
          eligible: classified.filter((c) => c.verdict === "eligible").length,
          skipped_no_consent: classified.filter((c) => c.verdict === "skipped_no_consent").length,
          skipped_suppressed: classified.filter((c) => c.verdict === "skipped_suppressed").length });
      }
      if ((method === "PATCH" || method === "PUT") && id && !action) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (body.rules !== undefined) {
          const invalid = validateSegmentRules(body.rules);
          if (invalid) return failCode(invalid, 400, "bad_rules");
        }
        await run(env, `UPDATE lc_segments SET name=?, description=?, rules=?, match=?, updated_at=?
          WHERE id=? AND org_id=?`,
          body.name || segment.name, body.description ?? segment.description,
          body.rules !== undefined ? JSON.stringify(body.rules) : segment.rules,
          body.match === "any" ? "any" : body.match === "all" ? "all" : segment.match,
          nowISO(), id, orgId);
        const updated = await one(env, `SELECT * FROM lc_segments WHERE id=?`, id);
        await segmentMembers(env, orgId, updated);
        return json({ segment: presentSegment(await one(env, `SELECT * FROM lc_segments WHERE id=?`, id)) });
      }
      if (method === "DELETE" && id && !action) {
        const gate = write(); if (gate) return gate;
        await run(env, `DELETE FROM lc_segments WHERE id=? AND org_id=?`, id, orgId);
        return json({ deleted: true, id });
      }
    }

    if (family === "templates") {
      if (method === "GET" && !id) {
        const gate = read(); if (gate) return gate;
        const rows = await all(env, `SELECT * FROM lc_templates WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json({ data: rows.map(presentTemplate) });
      }
      if (method === "POST" && !id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (!body.name || !body.subject) {
          return failCode("A template name and subject are required.", 400, "missing_template");
        }
        const templateId = uid(); const t = nowISO();
        await run(env, `INSERT INTO lc_templates (id, org_id, name, subject, body, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?)`, templateId, orgId, String(body.name), String(body.subject),
          String(body.body || ""), t, t);
        return json({ template: presentTemplate(
          await one(env, `SELECT * FROM lc_templates WHERE id=?`, templateId)) }, 201);
      }
      const template = id ? await one(env, `SELECT * FROM lc_templates WHERE id=? AND org_id=?`, id, orgId) : null;
      if (id && !template) return failCode("Template not found.", 404, "not_found");
      if (method === "GET" && id) return json({ template: presentTemplate(template) });
      if ((method === "PATCH" || method === "PUT") && id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        await run(env, `UPDATE lc_templates SET name=?, subject=?, body=?, updated_at=? WHERE id=? AND org_id=?`,
          body.name || template.name, body.subject ?? template.subject,
          body.body ?? template.body, nowISO(), id, orgId);
        return json({ template: presentTemplate(await one(env, `SELECT * FROM lc_templates WHERE id=?`, id)) });
      }
      if (method === "DELETE" && id) {
        const gate = write(); if (gate) return gate;
        await run(env, `DELETE FROM lc_templates WHERE id=? AND org_id=?`, id, orgId);
        return json({ deleted: true, id });
      }
    }

    if (family === "broadcasts") {
      if (method === "GET" && !id) {
        const gate = read(); if (gate) return gate;
        const rows = await all(env, `SELECT * FROM lc_broadcasts WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json({ data: rows.map(presentBroadcast) });
      }
      if (method === "POST" && !id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (!body.name) return failCode("A broadcast name is required.", 400, "missing_name");
        let subject = body.subject || "", text = body.body || "";
        if (body.template_id) {
          const template = await one(env, `SELECT * FROM lc_templates WHERE id=? AND org_id=?`,
            body.template_id, orgId);
          if (!template) return failCode("Template not found.", 404, "not_found");
          subject = subject || template.subject; text = text || template.body;
        }
        if (!subject) return failCode("A subject is required.", 400, "missing_subject");
        const broadcastId = uid(); const t = nowISO();
        const status = body.scheduled_at ? "scheduled" : "draft";
        await run(env, `INSERT INTO lc_broadcasts (id, org_id, name, segment_id, template_id,
          mailbox_id, subject, body, status, scheduled_at, created_by, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          broadcastId, orgId, String(body.name), body.segment_id || null, body.template_id || null,
          body.mailbox_id || null, subject, text, status, body.scheduled_at || null,
          auth.user_id || null, t, t);
        return json({ broadcast: presentBroadcast(
          await one(env, `SELECT * FROM lc_broadcasts WHERE id=?`, broadcastId)) }, 201);
      }
      const broadcast = id ? await one(env, `SELECT * FROM lc_broadcasts WHERE id=? AND org_id=?`, id, orgId) : null;
      if (id && !broadcast) return failCode("Broadcast not found.", 404, "not_found");
      if (method === "GET" && id && !action) {
        const gate = read(); if (gate) return gate;
        const sends = await all(env,
          `SELECT status, COUNT(*) AS n FROM lc_broadcast_sends WHERE org_id=? AND broadcast_id=?
           GROUP BY status`, orgId, id);
        return json({ broadcast: presentBroadcast(broadcast),
          send_counts: Object.fromEntries(sends.map((r) => [r.status, r.n])) });
      }
      if (method === "GET" && id && action === "preview") {
        const gate = read(); if (gate) return gate;
        const audience = await broadcastAudience(env, orgId, broadcast);
        const classified = await classifyAudience(env, orgId, audience);
        return json({ audience: classified.length,
          eligible: classified.filter((c) => c.verdict === "eligible").length,
          skipped_no_consent: classified.filter((c) => c.verdict === "skipped_no_consent").length,
          skipped_suppressed: classified.filter((c) => c.verdict === "skipped_suppressed").length,
          note: "Only subscribed contacts who are not suppressed receive the broadcast." });
      }
      if (method === "POST" && id && action === "send") {
        const gate = write(); if (gate) return gate;
        if (["sent", "sending"].includes(broadcast.status)) {
          return failCode("This broadcast has already been sent.", 409, "already_sent");
        }
        const result = await sendBroadcast(env, orgId, broadcast, auth.email || "user");
        if (result.error) return failCode(result.error, 400, "no_mailbox");
        return json({ broadcast: presentBroadcast(
          await one(env, `SELECT * FROM lc_broadcasts WHERE id=?`, id)), stats: result.stats });
      }
      if (method === "POST" && id && action === "schedule") {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (!body.scheduled_at) return failCode("A scheduled time is required.", 400, "missing_time");
        await run(env, `UPDATE lc_broadcasts SET status='scheduled', scheduled_at=?, updated_at=?
          WHERE id=? AND org_id=?`, body.scheduled_at, nowISO(), id, orgId);
        return json({ broadcast: presentBroadcast(await one(env, `SELECT * FROM lc_broadcasts WHERE id=?`, id)) });
      }
      if (method === "POST" && id && action === "cancel") {
        const gate = write(); if (gate) return gate;
        await run(env, `UPDATE lc_broadcasts SET status='cancelled', scheduled_at=NULL, updated_at=?
          WHERE id=? AND org_id=? AND status IN ('draft','scheduled')`, nowISO(), id, orgId);
        return json({ broadcast: presentBroadcast(await one(env, `SELECT * FROM lc_broadcasts WHERE id=?`, id)) });
      }
      if ((method === "PATCH" || method === "PUT") && id && !action) {
        const gate = write(); if (gate) return gate;
        if (["sent", "sending"].includes(broadcast.status)) {
          return failCode("Sent broadcasts cannot be edited.", 409, "already_sent");
        }
        const body = await bodyJSON(req);
        await run(env, `UPDATE lc_broadcasts SET name=?, segment_id=?, mailbox_id=?, subject=?,
          body=?, updated_at=? WHERE id=? AND org_id=?`,
          body.name || broadcast.name, body.segment_id ?? broadcast.segment_id,
          body.mailbox_id ?? broadcast.mailbox_id, body.subject ?? broadcast.subject,
          body.body ?? broadcast.body, nowISO(), id, orgId);
        return json({ broadcast: presentBroadcast(await one(env, `SELECT * FROM lc_broadcasts WHERE id=?`, id)) });
      }
      if (method === "DELETE" && id && !action) {
        const gate = write(); if (gate) return gate;
        await run(env, `DELETE FROM lc_broadcast_sends WHERE broadcast_id=? AND org_id=?`, id, orgId);
        await run(env, `DELETE FROM lc_broadcasts WHERE id=? AND org_id=?`, id, orgId);
        return json({ deleted: true, id });
      }
    }

    if (family === "journeys") {
      if (method === "GET" && !id) {
        const gate = read(); if (gate) return gate;
        const rows = await all(env, `SELECT * FROM lc_journeys WHERE org_id=? ORDER BY created_at DESC`, orgId);
        const data = [];
        for (const r of rows) {
          const counts = await all(env,
            `SELECT status, COUNT(*) AS n FROM lc_journey_enrollments WHERE org_id=? AND journey_id=?
             GROUP BY status`, orgId, r.id);
          data.push({ ...presentJourney(r),
            enrollments: Object.fromEntries(counts.map((c) => [c.status, c.n])) });
        }
        return json({ data });
      }
      if (method === "POST" && !id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (!body.name) return failCode("A journey name is required.", 400, "missing_name");
        const invalid = validateGraph(body.graph);
        if (invalid) return failCode(invalid, 400, "bad_graph");
        const journeyId = uid(); const t = nowISO();
        await run(env, `INSERT INTO lc_journeys (id, org_id, name, description, status, trigger_type,
          trigger_config, graph, mailbox_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          journeyId, orgId, String(body.name), body.description || null,
          body.status === "active" ? "active" : "draft",
          ["manual", "segment", "event"].includes(body.trigger_type) ? body.trigger_type : "manual",
          JSON.stringify(body.trigger_config || {}), JSON.stringify(body.graph),
          body.mailbox_id || null, t, t);
        return json({ journey: presentJourney(
          await one(env, `SELECT * FROM lc_journeys WHERE id=?`, journeyId)) }, 201);
      }
      const journey = id ? await one(env, `SELECT * FROM lc_journeys WHERE id=? AND org_id=?`, id, orgId) : null;
      if (id && !journey) return failCode("Journey not found.", 404, "not_found");
      if (method === "GET" && id && !action) {
        const gate = read(); if (gate) return gate;
        const enrollments = await all(env,
          `SELECT e.*, c.email FROM lc_journey_enrollments e JOIN contacts c ON c.id=e.contact_id
           WHERE e.org_id=? AND e.journey_id=? ORDER BY e.enrolled_at DESC LIMIT 100`, orgId, id);
        const log = await all(env,
          `SELECT * FROM lc_journey_log WHERE org_id=? AND journey_id=?
           ORDER BY created_at DESC LIMIT 50`, orgId, id);
        return json({ journey: presentJourney(journey), enrollments, log });
      }
      if (method === "POST" && id && action === "activate") {
        const gate = write(); if (gate) return gate;
        await run(env, `UPDATE lc_journeys SET status='active', updated_at=? WHERE id=? AND org_id=?`,
          nowISO(), id, orgId);
        return json({ journey: presentJourney(await one(env, `SELECT * FROM lc_journeys WHERE id=?`, id)) });
      }
      if (method === "POST" && id && action === "pause") {
        const gate = write(); if (gate) return gate;
        await run(env, `UPDATE lc_journeys SET status='paused', updated_at=? WHERE id=? AND org_id=?`,
          nowISO(), id, orgId);
        return json({ journey: presentJourney(await one(env, `SELECT * FROM lc_journeys WHERE id=?`, id)) });
      }
      if (method === "POST" && id && action === "enroll") {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        let contactIds = Array.isArray(body.contact_ids) ? body.contact_ids : [];
        if (body.segment_id) {
          const segment = await one(env, `SELECT * FROM lc_segments WHERE id=? AND org_id=?`,
            body.segment_id, orgId);
          if (!segment) return failCode("Segment not found.", 404, "not_found");
          contactIds = (await segmentMembers(env, orgId, segment)).map((m) => m.id);
        }
        if (!contactIds.length) {
          return failCode("Choose contacts or a segment to enroll.", 400, "missing_contacts");
        }
        const enrolled = await enrollContacts(env, orgId, journey, contactIds);
        return json({ enrolled });
      }
      if (method === "POST" && id && action === "run") {
        const gate = write(); if (gate) return gate;
        const due = await all(env,
          `SELECT * FROM lc_journey_enrollments WHERE org_id=? AND journey_id=? AND status='active'
           AND (next_run_at IS NULL OR next_run_at<=?) LIMIT 100`, orgId, id, nowISO());
        const results = [];
        for (const enrollment of due) results.push(await processEnrollment(env, enrollment));
        return json({ processed: results.length, results });
      }
      if ((method === "PATCH" || method === "PUT") && id && !action) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (body.graph !== undefined) {
          const invalid = validateGraph(body.graph);
          if (invalid) return failCode(invalid, 400, "bad_graph");
        }
        await run(env, `UPDATE lc_journeys SET name=?, description=?, trigger_type=?,
          trigger_config=?, graph=?, mailbox_id=?, updated_at=? WHERE id=? AND org_id=?`,
          body.name || journey.name, body.description ?? journey.description,
          ["manual", "segment", "event"].includes(body.trigger_type) ? body.trigger_type : journey.trigger_type,
          body.trigger_config !== undefined ? JSON.stringify(body.trigger_config) : journey.trigger_config,
          body.graph !== undefined ? JSON.stringify(body.graph) : journey.graph,
          body.mailbox_id ?? journey.mailbox_id, nowISO(), id, orgId);
        return json({ journey: presentJourney(await one(env, `SELECT * FROM lc_journeys WHERE id=?`, id)) });
      }
      if (method === "DELETE" && id && !action) {
        const gate = write(); if (gate) return gate;
        await run(env, `DELETE FROM lc_journey_enrollments WHERE journey_id=? AND org_id=?`, id, orgId);
        await run(env, `DELETE FROM lc_journeys WHERE id=? AND org_id=?`, id, orgId);
        return json({ deleted: true, id });
      }
    }

    if (family === "inapp-messages") {
      if (method === "GET" && !id) {
        const gate = read(); if (gate) return gate;
        const rows = await all(env,
          `SELECT * FROM lc_inapp_messages WHERE org_id=? ORDER BY priority DESC, created_at DESC`, orgId);
        const data = [];
        for (const r of rows) {
          const acks = await all(env,
            `SELECT action, COUNT(*) AS n FROM lc_inapp_acks WHERE org_id=? AND message_id=? GROUP BY action`,
            orgId, r.id);
          data.push({ ...presentInapp(r), acks: Object.fromEntries(acks.map((a) => [a.action, a.n])) });
        }
        return json({ data });
      }
      if (method === "POST" && !id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (!body.title) return failCode("A message title is required.", 400, "missing_title");
        const messageId = uid(); const t = nowISO();
        await run(env, `INSERT INTO lc_inapp_messages (id, org_id, title, body, cta_label, cta_url,
          segment_id, status, starts_at, ends_at, priority, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          messageId, orgId, String(body.title), String(body.body || ""), body.cta_label || null,
          body.cta_url || null, body.segment_id || null,
          body.status === "active" ? "active" : "draft", body.starts_at || null,
          body.ends_at || null, clampInt(body.priority, 0, 0, 100), t, t);
        return json({ message: presentInapp(
          await one(env, `SELECT * FROM lc_inapp_messages WHERE id=?`, messageId)) }, 201);
      }
      const message = id ? await one(env, `SELECT * FROM lc_inapp_messages WHERE id=? AND org_id=?`, id, orgId) : null;
      if (id && !message) return failCode("Message not found.", 404, "not_found");
      if (method === "GET" && id) return json({ message: presentInapp(message) });
      if ((method === "PATCH" || method === "PUT") && id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        await run(env, `UPDATE lc_inapp_messages SET title=?, body=?, cta_label=?, cta_url=?,
          segment_id=?, status=?, starts_at=?, ends_at=?, priority=?, updated_at=?
          WHERE id=? AND org_id=?`,
          body.title || message.title, body.body ?? message.body,
          body.cta_label ?? message.cta_label, body.cta_url ?? message.cta_url,
          body.segment_id ?? message.segment_id,
          ["draft", "active", "archived"].includes(body.status) ? body.status : message.status,
          body.starts_at ?? message.starts_at, body.ends_at ?? message.ends_at,
          body.priority !== undefined ? clampInt(body.priority, 0, 0, 100) : message.priority,
          nowISO(), id, orgId);
        return json({ message: presentInapp(await one(env, `SELECT * FROM lc_inapp_messages WHERE id=?`, id)) });
      }
      if (method === "DELETE" && id) {
        const gate = write(); if (gate) return gate;
        await run(env, `DELETE FROM lc_inapp_acks WHERE message_id=? AND org_id=?`, id, orgId);
        await run(env, `DELETE FROM lc_inapp_messages WHERE id=? AND org_id=?`, id, orgId);
        return json({ deleted: true, id });
      }
    }

    if (family === "events") {
      if (method === "GET" && !id) {
        const gate = read(); if (gate) return gate;
        const where = ["org_id=?"], binds = [orgId];
        if (url.searchParams.get("event_name")) { where.push("event_name=?"); binds.push(url.searchParams.get("event_name")); }
        if (url.searchParams.get("contact_id")) { where.push("contact_id=?"); binds.push(url.searchParams.get("contact_id")); }
        const cur = cursorWhere(url);
        const limit = pageLimit(url);
        const rows = await all(env,
          `SELECT * FROM lc_events WHERE ${where.join(" AND ")}${cur.sql}
           ORDER BY created_at DESC, id DESC LIMIT ?`, ...binds, ...cur.binds, limit + 1);
        return json(pageResult(rows, limit));
      }
      if (method === "POST" && !id) {
        const gate = write(); if (gate) return gate;
        const body = await bodyJSON(req);
        if (!body.event_name) return failCode("An event name is required.", 400, "missing_event");
        return json({ event: await recordEvent(env, orgId, body) }, 201);
      }
    }

    if (family === "attribution" && method === "GET") {
      const gate = read(); if (gate) return gate;
      const days = clampInt(url.searchParams.get("days"), 30, 1, 365);
      const since = new Date(Date.now() - days * 86400000).toISOString();
      const byEvent = await all(env,
        `SELECT event_name, COUNT(*) AS events, SUM(value_cents) AS value_cents,
         SUM(CASE WHEN attributed_broadcast_id IS NOT NULL THEN 1 ELSE 0 END) AS attributed
         FROM lc_events WHERE org_id=? AND occurred_at>=? GROUP BY event_name
         ORDER BY value_cents DESC`, orgId, since);
      const byBroadcast = await all(env,
        `SELECT e.attributed_broadcast_id AS broadcast_id, b.name, COUNT(*) AS conversions,
         SUM(e.value_cents) AS value_cents FROM lc_events e
         LEFT JOIN lc_broadcasts b ON b.id=e.attributed_broadcast_id
         WHERE e.org_id=? AND e.occurred_at>=? AND e.attributed_broadcast_id IS NOT NULL
         GROUP BY e.attributed_broadcast_id ORDER BY value_cents DESC`, orgId, since);
      const daily = await all(env,
        `SELECT day, event_name, event_count, value_cents FROM lc_daily_rollups
         WHERE org_id=? AND day>=? ORDER BY day ASC`, orgId, since.slice(0, 10));
      return json({ days, model: "last-touch, 30-day window",
        by_event: byEvent, by_broadcast: byBroadcast, daily });
    }
    return null;
  }

  const ui = `<script>
function viewLifecycle() {
  loading("Lifecycle");
  Promise.all([safe(api("/api/lifecycle/overview"), null), safe(api("/api/lifecycle/segments"), null),
    safe(api("/api/lifecycle/broadcasts"), null), safe(api("/api/lifecycle/journeys"), null),
    safe(api("/api/lifecycle/inapp-messages"), null), safe(api("/api/lifecycle/attribution?days=30"), null),
    safe(api("/api/lifecycle/templates"), null)]).then(function (r) {
    var o = r[0] || {}, consent = o.consent || {};
    function card(label, value, note) {
      return '<div class="card" style="margin-bottom:0"><div class="stat-label">' + esc(label)
        + '</div><div class="stat-value">' + esc(value) + '</div><div class="stat-note">' + esc(note) + '</div></div>';
    }
    var cards = '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(160px,100%),1fr));gap:14px;margin-bottom:18px">'
      + card("Contacts", o.contacts || 0, (consent.subscribed || 0) + " subscribed")
      + card("Segments", o.segments || 0, "Rule-based audiences")
      + card("Broadcasts", o.broadcasts || 0, "Consent-checked sends")
      + card("Active journeys", o.journeys_active || 0, (o.enrollments_active || 0) + " people enrolled")
      + card("Events (30 days)", o.events_30d || 0, "Conversions and activity")
      + '</div>';
    var segmentRows = ((r[1] && r[1].data) || []).map(function (s) {
      return '<tr><td><span class="strong">' + esc(s.name) + '</span><div class="muted">'
        + esc((s.rules || []).map(function (rule) {
            return rule.field + " " + String(rule.op).replace(/_/g, " ") + " " + rule.value;
          }).join(s.match === "any" ? " or " : " and ")) + '</div></td><td>'
        + esc(s.cached_count == null ? "Not counted yet" : s.cached_count + " contacts") + '</td><td>'
        + '<button class="btn-ghost" onclick="lcEvaluateSegment(\\'' + esc(s.id) + '\\')">Check audience</button> '
        + '<button class="btn-ghost" onclick="lcDeleteSegment(\\'' + esc(s.id) + '\\')">Delete</button></td></tr>';
    });
    var broadcastRows = ((r[2] && r[2].data) || []).map(function (b) {
      var stats = b.stats || {};
      return '<tr><td><span class="strong">' + esc(b.name) + '</span><div class="muted">' + esc(b.subject)
        + '</div></td><td>' + badge(b.status, b.status === "sent" ? "green" : "gray") + '</td><td>'
        + esc(b.status === "sent"
            ? ((stats.sent || 0) + (stats.simulated_sent || 0)) + " sent, "
              + (stats.skipped_no_consent || 0) + " without consent"
            : "Not sent yet") + '</td><td>'
        + (b.status === "draft" || b.status === "scheduled"
            ? '<button class="btn-ghost" onclick="lcPreviewBroadcast(\\'' + esc(b.id) + '\\')">Preview audience</button> '
              + '<button class="btn" onclick="lcSendBroadcast(\\'' + esc(b.id) + '\\')">Send now</button>'
            : "") + '</td></tr>';
    });
    var journeyRows = ((r[3] && r[3].data) || []).map(function (j) {
      var e = j.enrollments || {};
      return '<tr><td><span class="strong">' + esc(j.name) + '</span><div class="muted">Starts: '
        + esc(String(j.trigger_type).replace(/_/g, " ")) + '</div></td><td>'
        + badge(j.status, j.status === "active" ? "green" : "gray") + '</td><td>'
        + esc((e.active || 0) + " active, " + (e.completed || 0) + " completed") + '</td><td>'
        + (j.status === "active"
            ? '<button class="btn-ghost" onclick="lcJourneyAction(\\'' + esc(j.id) + '\\', \\'pause\\')">Pause</button>'
            : '<button class="btn-ghost" onclick="lcJourneyAction(\\'' + esc(j.id) + '\\', \\'activate\\')">Activate</button>')
        + ' <button class="btn-ghost" onclick="lcEnrollJourney(\\'' + esc(j.id) + '\\')">Enroll segment</button></td></tr>';
    });
    var inappRows = ((r[4] && r[4].data) || []).map(function (m) {
      var acks = m.acks || {};
      return '<tr><td><span class="strong">' + esc(m.title) + '</span><div class="muted">' + esc(m.body)
        + '</div></td><td>' + badge(m.status, m.status === "active" ? "green" : "gray") + '</td><td>'
        + esc((acks.seen || 0) + " seen, " + (acks.clicked || 0) + " clicked, "
          + (acks.dismissed || 0) + " dismissed") + '</td><td>'
        + '<button class="btn-ghost" onclick="lcToggleInapp(\\'' + esc(m.id) + '\\', \\''
        + (m.status === "active" ? "draft" : "active") + '\\')">'
        + (m.status === "active" ? "Pause" : "Activate") + '</button></td></tr>';
    });
    var attribution = r[5] || {};
    var attrRows = (attribution.by_broadcast || []).map(function (b) {
      return '<tr><td>' + esc(b.name || "Broadcast") + '</td><td>' + esc(b.conversions)
        + '</td><td>$' + esc(((b.value_cents || 0) / 100).toFixed(2)) + '</td></tr>';
    });
    window._lcSegments = (r[1] && r[1].data) || [];
    window._lcTemplates = (r[6] && r[6].data) || [];
    shell(head("Lifecycle", "Segments, broadcasts, journeys and in-app messages, with consent enforced on every send.",
      '<button class="btn" onclick="lcNewSegment()">New segment</button> '
      + '<button class="btn-ghost" onclick="lcNewBroadcast()">New broadcast</button>')
      + cards
      + '<div class="card"><h2>Segments</h2><p class="muted">Audiences built from contact rules. '
      + 'Broadcasts only reach subscribed contacts who are not suppressed.</p></div>'
      + table(["Segment", "Size", ""], segmentRows)
      + '<div class="card"><h2>Broadcasts</h2><div class="row" style="gap:10px;flex-wrap:wrap">'
      + '<button class="btn-ghost" onclick="lcNewTemplate()">New template</button></div></div>'
      + table(["Broadcast", "Status", "Result", ""], broadcastRows)
      + '<div class="card"><h2>Journeys</h2><div class="row" style="gap:10px;flex-wrap:wrap">'
      + '<button class="btn-ghost" onclick="lcNewJourney()">New journey</button></div></div>'
      + table(["Journey", "Status", "Enrollments", ""], journeyRows)
      + '<div class="card"><h2>In-app messages</h2><div class="row" style="gap:10px;flex-wrap:wrap">'
      + '<button class="btn-ghost" onclick="lcNewInapp()">New in-app message</button></div></div>'
      + table(["Message", "Status", "Engagement", ""], inappRows)
      + '<div class="card"><h2>Conversion attribution</h2><p class="muted">Last-touch attribution over 30 days: '
      + 'a conversion counts toward the most recent broadcast that reached the contact.</p></div>'
      + table(["Broadcast", "Conversions", "Value"], attrRows));
  }).catch(function (e) { failView("Lifecycle", e); });
}
function lcSegmentOptions() {
  return (window._lcSegments || []).map(function (s) { return [s.id, s.name]; });
}
function lcNewSegment() {
  openForm("New segment", [
    { name: "name", label: "Segment name", placeholder: "Subscribed product leads" },
    { name: "field", label: "Contact field", type: "select",
      options: [["consent_status", "Consent status"], ["lifecycle_stage", "Lifecycle stage"],
        ["company", "Company"], ["title", "Job title"], ["domain", "Email domain"],
        ["status", "Contact status"], ["tag", "Has tag"], ["event", "Has event"]] },
    { name: "op", label: "Condition", type: "select",
      options: [["eq", "Is exactly"], ["neq", "Is not"], ["contains", "Contains"],
        ["starts_with", "Starts with"], ["ends_with", "Ends with"], ["exists", "Is set"]] },
    { name: "value", label: "Value", placeholder: "subscribed" },
  ], function (d) {
    var rule = d.field === "tag" ? { field: "tag", op: "has_tag", value: d.value }
      : d.field === "event" ? { field: "event", op: "has_event", value: d.value }
      : { field: d.field, op: d.op, value: d.value };
    return api("/api/lifecycle/segments", { method: "POST",
      body: { name: d.name, rules: [rule], match: "all" } }).then(function (r) {
      toast("Segment saved with " + (r.segment.cached_count || 0) + " contacts.", "success");
    });
  }, "Save segment");
}
function lcEvaluateSegment(id) {
  api("/api/lifecycle/segments/" + id + "/evaluate", { method: "POST", body: {} }).then(function (r) {
    toast(r.count + " contacts, " + r.eligible + " can receive email, "
      + r.skipped_no_consent + " without consent, " + r.skipped_suppressed + " suppressed.", "success");
    render();
  }).catch(function (e) { toast(e.message || "Could not evaluate the segment.", "error"); });
}
function lcDeleteSegment(id) {
  confirmModal("Delete this segment?", "Broadcasts and journeys using it will have no audience.",
    "Delete segment", function () {
      api("/api/lifecycle/segments/" + id, { method: "DELETE" }).then(function () {
        toast("Segment deleted.", "success"); render();
      }).catch(function (e) { toast(e.message || "Could not delete the segment.", "error"); });
    });
}
function lcNewTemplate() {
  openForm("New template", [
    { name: "name", label: "Template name" },
    { name: "subject", label: "Subject", placeholder: "A quick update for {{first_name}}" },
    { name: "body", label: "Message", type: "textarea", rows: 7,
      help: "Use {{first_name}}, {{last_name}} and {{company}} to personalise." },
  ], function (d) {
    return api("/api/lifecycle/templates", { method: "POST", body: d }).then(function () {
      toast("Template saved.", "success");
    });
  }, "Save template");
}
function lcNewBroadcast() {
  var segments = lcSegmentOptions();
  if (!segments.length) { toast("Create a segment first so the broadcast has an audience.", "error"); return; }
  openForm("New broadcast", [
    { name: "name", label: "Broadcast name" },
    { name: "segment_id", label: "Audience segment", type: "select", options: segments },
    { name: "subject", label: "Subject" },
    { name: "body", label: "Message", type: "textarea", rows: 7,
      help: "Only subscribed contacts who are not suppressed will receive this." },
  ], function (d) {
    return api("/api/lifecycle/broadcasts", { method: "POST", body: d }).then(function () {
      toast("Broadcast draft saved. Preview the audience before sending.", "success");
    });
  }, "Save draft");
}
function lcPreviewBroadcast(id) {
  api("/api/lifecycle/broadcasts/" + id + "/preview").then(function (r) {
    toast(r.audience + " in audience, " + r.eligible + " will receive it, "
      + r.skipped_no_consent + " without consent, " + r.skipped_suppressed + " suppressed.", "success");
  }).catch(function (e) { toast(e.message || "Could not preview the audience.", "error"); });
}
function lcSendBroadcast(id) {
  confirmModal("Send this broadcast now?",
    "It goes through your connected mailbox to subscribed contacts in the segment who are not suppressed.",
    "Send broadcast", function () {
      api("/api/lifecycle/broadcasts/" + id + "/send", { method: "POST", body: {} }).then(function (r) {
        var s = r.stats || {};
        toast("Broadcast sent to " + ((s.sent || 0) + (s.simulated_sent || 0)) + " contacts.", "success");
        render();
      }).catch(function (e) { toast(e.message || "Could not send the broadcast.", "error"); });
    });
}
function lcNewJourney() {
  openForm("New journey", [
    { name: "name", label: "Journey name", placeholder: "Welcome series" },
    { name: "subject", label: "Welcome email subject" },
    { name: "body", label: "Welcome email message", type: "textarea", rows: 6 },
    { name: "delay_days", label: "Wait before the follow-up (days)", type: "number", value: 3 },
    { name: "followup_subject", label: "Follow-up subject" },
    { name: "followup_body", label: "Follow-up message", type: "textarea", rows: 6 },
  ], function (d) {
    var graph = { nodes: [
      { id: "start", type: "trigger", next: "welcome" },
      { id: "welcome", type: "send_email", config: { subject: d.subject, body: d.body }, next: "wait" },
      { id: "wait", type: "delay", config: { days: Number(d.delay_days || 0) }, next: "followup" },
      { id: "followup", type: "send_email",
        config: { subject: d.followup_subject, body: d.followup_body }, next: "done" },
      { id: "done", type: "exit" },
    ] };
    return api("/api/lifecycle/journeys", { method: "POST",
      body: { name: d.name, trigger_type: "manual", graph: graph } }).then(function () {
      toast("Journey saved as a draft. Activate it, then enroll a segment.", "success");
    });
  }, "Save journey");
}
function lcJourneyAction(id, action) {
  api("/api/lifecycle/journeys/" + id + "/" + action, { method: "POST", body: {} }).then(function () {
    toast(action === "activate" ? "Journey activated." : "Journey paused.", "success"); render();
  }).catch(function (e) { toast(e.message || "Could not update the journey.", "error"); });
}
function lcEnrollJourney(id) {
  var segments = lcSegmentOptions();
  if (!segments.length) { toast("Create a segment first.", "error"); return; }
  openForm("Enroll a segment", [
    { name: "segment_id", label: "Segment", type: "select", options: segments },
  ], function (d) {
    return api("/api/lifecycle/journeys/" + id + "/enroll", { method: "POST", body: d })
      .then(function (r) { toast(r.enrolled + " contacts enrolled.", "success"); });
  }, "Enroll contacts");
}
function lcNewInapp() {
  var segments = [["", "Everyone"]].concat(lcSegmentOptions());
  openForm("New in-app message", [
    { name: "title", label: "Title" },
    { name: "body", label: "Message", type: "textarea", rows: 4 },
    { name: "cta_label", label: "Button label", placeholder: "See what is new" },
    { name: "cta_url", label: "Button link" },
    { name: "segment_id", label: "Show to", type: "select", options: segments },
  ], function (d) {
    if (!d.segment_id) delete d.segment_id;
    d.status = "active";
    return api("/api/lifecycle/inapp-messages", { method: "POST", body: d }).then(function () {
      toast("In-app message is live for its audience.", "success");
    });
  }, "Publish message");
}
function lcToggleInapp(id, status) {
  api("/api/lifecycle/inapp-messages/" + id, { method: "PATCH", body: { status: status } })
    .then(function () { toast("Message updated.", "success"); render(); })
    .catch(function (e) { toast(e.message || "Could not update the message.", "error"); });
}
registerSection("lifecycle", "Lifecycle", viewLifecycle);
</script>`;

  const openapi = [
    ["GET", "/api/lifecycle/overview", "Lifecycle counts and consent breakdown"],
    ["GET", "/api/lifecycle/contacts", "List lifecycle contacts (consent/stage filters)"],
    ["POST", "/api/lifecycle/contacts", "Create or upsert a lifecycle contact"],
    ["GET", "/api/lifecycle/contacts/{id}", "Contact with recent events"],
    ["POST", "/api/lifecycle/contacts/{id}/consent", "Set consent status (syncs suppression)"],
    ["POST", "/api/lifecycle/contacts/{id}/stage", "Set lifecycle stage"],
    ["GET", "/api/lifecycle/segments", "List segments with rule fields/operators"],
    ["POST", "/api/lifecycle/segments", "Create a segment from rules"],
    ["GET", "/api/lifecycle/segments/{id}", "Get a segment"],
    ["PATCH", "/api/lifecycle/segments/{id}", "Update segment rules"],
    ["DELETE", "/api/lifecycle/segments/{id}", "Delete a segment"],
    ["GET", "/api/lifecycle/segments/{id}/members", "Evaluate and list segment members"],
    ["POST", "/api/lifecycle/segments/{id}/evaluate", "Segment size and email eligibility"],
    ["GET", "/api/lifecycle/templates", "List lifecycle templates"],
    ["POST", "/api/lifecycle/templates", "Create a template"],
    ["GET", "/api/lifecycle/templates/{id}", "Get a template"],
    ["PATCH", "/api/lifecycle/templates/{id}", "Update a template"],
    ["DELETE", "/api/lifecycle/templates/{id}", "Delete a template"],
    ["GET", "/api/lifecycle/broadcasts", "List broadcasts"],
    ["POST", "/api/lifecycle/broadcasts", "Create a broadcast draft/scheduled send"],
    ["GET", "/api/lifecycle/broadcasts/{id}", "Broadcast with send counts"],
    ["PATCH", "/api/lifecycle/broadcasts/{id}", "Edit an unsent broadcast"],
    ["DELETE", "/api/lifecycle/broadcasts/{id}", "Delete a broadcast"],
    ["GET", "/api/lifecycle/broadcasts/{id}/preview", "Audience eligibility preview"],
    ["POST", "/api/lifecycle/broadcasts/{id}/send", "Send now (consent + suppression enforced)"],
    ["POST", "/api/lifecycle/broadcasts/{id}/schedule", "Schedule a broadcast"],
    ["POST", "/api/lifecycle/broadcasts/{id}/cancel", "Cancel a draft/scheduled broadcast"],
    ["GET", "/api/lifecycle/journeys", "List journeys with enrollment counts"],
    ["POST", "/api/lifecycle/journeys", "Create a journey graph"],
    ["GET", "/api/lifecycle/journeys/{id}", "Journey with enrollments and step log"],
    ["PATCH", "/api/lifecycle/journeys/{id}", "Update journey graph/trigger"],
    ["DELETE", "/api/lifecycle/journeys/{id}", "Delete a journey"],
    ["POST", "/api/lifecycle/journeys/{id}/activate", "Activate a journey"],
    ["POST", "/api/lifecycle/journeys/{id}/pause", "Pause a journey"],
    ["POST", "/api/lifecycle/journeys/{id}/enroll", "Enroll contacts or a segment"],
    ["POST", "/api/lifecycle/journeys/{id}/run", "Process due enrollments now"],
    ["GET", "/api/lifecycle/inapp-messages", "List in-app messages with engagement"],
    ["POST", "/api/lifecycle/inapp-messages", "Create an in-app message"],
    ["GET", "/api/lifecycle/inapp-messages/{id}", "Get an in-app message"],
    ["PATCH", "/api/lifecycle/inapp-messages/{id}", "Update/activate/pause an in-app message"],
    ["DELETE", "/api/lifecycle/inapp-messages/{id}", "Delete an in-app message"],
    ["GET", "/api/lifecycle/inapp", "Public: fetch targeted in-app messages for a contact"],
    ["POST", "/api/lifecycle/inapp/{id}/ack", "Public: acknowledge seen/dismissed/clicked"],
    ["GET", "/api/lifecycle/events", "List conversion/activity events"],
    ["POST", "/api/lifecycle/events", "Record an event (last-touch attribution)"],
    ["GET", "/api/lifecycle/attribution", "Attribution rollups by event/broadcast/day"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Lifecycle" }));

  return {
    tables, columns, routes, publicRoutes, cron,
    queue: async () => false,
    hooks: {
      "lead.created": async (env, ctx = {}) => {
        if (!ctx.org_id || !ctx.contact_id) return null;
        const journeys = await all(env,
          `SELECT * FROM lc_journeys WHERE org_id=? AND status='active' AND trigger_type='event'`,
          ctx.org_id).catch(() => []);
        let enrolled = 0;
        for (const journey of journeys) {
          if (safeParse(journey.trigger_config, {}).event_name === "lead_created") {
            enrolled += await enrollContacts(env, ctx.org_id, journey, [ctx.contact_id]);
          }
        }
        return { enrolled };
      },
    },
    ui, openapi,
    segmentMembers, evaluateSegment, recordEvent, sendBroadcast, processEnrollment,
  };
}
