// S3 — AI labels with actions (PRD P0-2).
// System + custom labels carry sentiment, an AI-detection toggle, trigger scope
// (first/every reply), a confidence threshold and an action config JSON.
// applyLabel / classifyAndLabel / parseReturnDate are standalone exports using
// env.DB directly so inbox/AI slices can call them without module deps.
// Actions fire exactly once per label change: re-applying the current label is
// a no-op, and an idempotency_key replay returns the original history row.
// Auto-forward / notify / CRM sync are recorded as intent rows for the
// integrations slice to deliver; nothing is emailed from here.
import { failCode, cursorWhere, pageLimit, pageResult, requireWrite, requireAbility } from "./shared.js";

const uid = () => crypto.randomUUID();
const nowISO = () => new Date().toISOString();

// [name, sentiment, color, description, default actions]
export const SYSTEM_LABELS = [
  ["Interested", "positive", "#16a34a", "Lead showed interest", { notify: true, auto_assign: true }],
  ["Not Interested", "negative", "#dc2626", "Lead declined", {}],
  ["Out of Office", "neutral", "#d97706", "Lead is away; resume on return", {}],
  ["Automatic Reply", "neutral", "#64748b", "Automated acknowledgement", {}],
  ["Meeting Booked", "positive", "#15803d", "A meeting is booked", { notify: true, auto_assign: true }],
  ["Meeting Completed", "positive", "#0f766e", "A meeting took place", { notify: true }],
  ["Wrong Person", "negative", "#b45309", "Not the right contact", { auto_blocklist: true }],
  ["Closed", "positive", "#7c3aed", "Deal closed", { notify: true, crm_sync: true }],
  ["Do Not Contact", "negative", "#991b1b", "Lead asked to stop all contact", { auto_blocklist: true }],
];
const LABEL_EVENTS = {
  "interested": "lead.interested", "not interested": "lead.not_interested",
  "out of office": "lead.out_of_office", "automatic reply": "email.auto_reply",
  "meeting booked": "lead.meeting_booked", "meeting completed": "lead.meeting_completed",
  "wrong person": "lead.wrong_person", "closed": "lead.closed",
  "do not contact": "lead.unsubscribed",
};

// ---------- standalone DB helpers (env.DB direct) ----------
async function dbAll(env, sql, ...binds) {
  const r = await env.DB.prepare(sql).bind(...binds).all();
  return r.results || [];
}
async function dbOne(env, sql, ...binds) {
  return (await env.DB.prepare(sql).bind(...binds).first()) || null;
}
async function dbRun(env, sql, ...binds) {
  const r = await env.DB.prepare(sql).bind(...binds).run();
  return (r && r.meta && r.meta.changes) || 0;
}
async function dbTableExists(env, name) {
  try { return !!(await dbOne(env, `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, name)); }
  catch { return false; }
}
async function contactColumns(env) {
  try {
    const rows = await dbAll(env, `PRAGMA table_info(contacts)`);
    return new Set(rows.map((r) => r.name));
  } catch { return new Set(); }
}

export async function ensureSystemLabels(env, orgId) {
  const existing = await dbOne(env, `SELECT COUNT(*) AS n FROM labels WHERE org_id=?`, orgId);
  if (existing && existing.n > 0) return 0;
  const t = nowISO();
  let created = 0;
  for (const [name, sentiment, color, description, actions] of SYSTEM_LABELS) {
    created += await dbRun(env,
      `INSERT OR IGNORE INTO labels (id, org_id, name, name_lower, sentiment, description, color, is_system,
        ai_enabled, trigger_scope, confidence_threshold, actions, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, name, name.toLowerCase(), sentiment, description, color, 1,
      1, "every", 0.6, JSON.stringify(actions), t, t);
  }
  return created;
}

async function findLabel(env, orgId, idOrName) {
  return (await dbOne(env, `SELECT * FROM labels WHERE org_id=? AND id=?`, orgId, idOrName))
    || (await dbOne(env, `SELECT * FROM labels WHERE org_id=? AND name_lower=?`, orgId, String(idOrName || "").trim().toLowerCase()));
}
function parseActions(label) {
  try { const a = JSON.parse(label.actions || "{}"); return a && typeof a === "object" ? a : {}; }
  catch { return {}; }
}
const truthyAction = (v) => v === true || (v && typeof v === "object" && v.enabled !== false);

// ---------- out-of-office return date ----------
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const WEEKDAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
export function parseReturnDate(text, now = new Date()) {
  const s = String(text || "");
  const lower = s.toLowerCase();
  const atNineUtc = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 9, 0, 0)).toISOString();
  const future = (d) => d.getTime() > now.getTime() - 86400000;
  let m;
  // ISO date: 2027-01-05
  if ((m = s.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/))) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 9));
    if (!isNaN(d)) return d.toISOString();
  }
  // Month name: January 5, 2027 / Jan 5th / 5 January 2027
  m = lower.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d{2}))?/);
  if (!m) {
    const flipped = lower.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:,?\s*(20\d{2}))?/);
    if (flipped) m = [flipped[0], flipped[2], flipped[1], flipped[3]];
  }
  if (m) {
    let year = m[3] ? +m[3] : now.getUTCFullYear();
    let d = new Date(Date.UTC(year, MONTHS[m[1]], +m[2], 9));
    if (!m[3] && !future(d)) d = new Date(Date.UTC(year + 1, MONTHS[m[1]], +m[2], 9));
    if (!isNaN(d)) return d.toISOString();
  }
  // Numeric: 01/05/2027 or 1/5 (month/day, US style)
  if ((m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}|\d{2}))?\b/))) {
    let year = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : now.getUTCFullYear();
    let d = new Date(Date.UTC(year, +m[1] - 1, +m[2], 9));
    if (!m[3] && !future(d)) d = new Date(Date.UTC(year + 1, +m[1] - 1, +m[2], 9));
    if (!isNaN(d) && +m[1] >= 1 && +m[1] <= 12) return d.toISOString();
  }
  // Relative: in 3 days / in two weeks / tomorrow
  const NUMWORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, a: 1, an: 1 };
  if ((m = lower.match(/\bin\s+(\d+|one|two|three|four|five|six|seven|a|an)\s+(day|week)s?\b/))) {
    const n = NUMWORDS[m[1]] || parseInt(m[1], 10);
    const days = m[2] === "week" ? n * 7 : n;
    return atNineUtc(new Date(now.getTime() + days * 86400000));
  }
  if (/\btomorrow\b/.test(lower)) return atNineUtc(new Date(now.getTime() + 86400000));
  // Weekday: back on Monday / returning next Friday
  if ((m = lower.match(/\b(?:back|return\w*|office|available)[^.]{0,40}?\b(next\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/))) {
    const target = WEEKDAYS[m[2]];
    let add = (target - now.getUTCDay() + 7) % 7;
    if (add === 0 || m[1]) add += 7;
    return atNineUtc(new Date(now.getTime() + add * 86400000));
  }
  return null;
}

// ---------- apply a label (exactly-once actions) ----------
// opts: { text, actor, note, idempotency_key, force, fireEvent, deps }
export async function applyLabel(env, orgId, leadId, labelName, source = "ai", confidence = null, opts = {}) {
  await ensureSystemLabels(env, orgId);
  const label = await findLabel(env, orgId, labelName);
  if (!label) return { ok: false, changed: false, error: `Label "${labelName}" not found.` };
  const lead = await dbOne(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, leadId, orgId);
  if (!lead) return { ok: false, changed: false, error: "Lead not found." };

  if (opts.idempotency_key) {
    const prior = await dbOne(env,
      `SELECT * FROM lead_labels WHERE org_id=? AND idempotency_key=?`, orgId, opts.idempotency_key);
    if (prior) {
      return { ok: true, changed: false, replayed: true, label: presentLabel(label),
        history_id: prior.id, actions: safeParse(prior.actions_fired, []) };
    }
  }
  const previousLabelId = lead.label_id || null;
  if (previousLabelId === label.id && !opts.force) {
    return { ok: true, changed: false, label: presentLabel(label), actions: [],
      note: "Lead already carries this label; actions were not fired again." };
  }

  const historyId = uid();
  const t = nowISO();
  await dbRun(env,
    `INSERT INTO lead_labels (id, org_id, lead_id, label_id, label_name, source, confidence,
      previous_label_id, actions_fired, note, actor, idempotency_key, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    historyId, orgId, leadId, label.id, label.name, source,
    confidence != null ? Number(confidence) : null,
    previousLabelId, "[]", opts.note || null, opts.actor || null,
    opts.idempotency_key || null, t);

  const cols = await contactColumns(env);
  const sets = [], vals = [];
  if (cols.has("label_id")) { sets.push("label_id=?"); vals.push(label.id); }
  if (cols.has("last_activity_at")) { sets.push("last_activity_at=?"); vals.push(t); }
  sets.push("updated_at=?"); vals.push(t, leadId, orgId);
  await dbRun(env, `UPDATE contacts SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);

  const actions = parseActions(label);
  const fired = [];
  const email = String(lead.email || "").toLowerCase();
  const domain = email.split("@")[1] || "";

  // Auto-blocklist (optional whole domain). Also cancels pending sends.
  if (truthyAction(actions.auto_blocklist) && (await dbTableExists(env, "suppressions"))) {
    const cfg = typeof actions.auto_blocklist === "object" ? actions.auto_blocklist : {};
    await dbRun(env,
      `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
      uid(), orgId, email, `label:${label.name}`, "label_action", t);
    fired.push({ action: "auto_blocklist", email });
    if ((cfg.domain || actions.auto_blocklist_domain) && domain) {
      await dbRun(env,
        `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
        uid(), orgId, "*@" + domain, `label:${label.name}`, "label_action", t);
      fired.push({ action: "auto_blocklist_domain", domain });
    }
    if (await dbTableExists(env, "scheduled_sends")) {
      await dbRun(env,
        `UPDATE scheduled_sends SET status='cancelled' WHERE org_id=? AND contact_id=? AND status IN ('queued','paused')`,
        orgId, leadId);
    }
  }
  // Auto-forward: recorded intent for the integrations slice to deliver.
  if (truthyAction(actions.auto_forward)) {
    const cfg = typeof actions.auto_forward === "object" ? actions.auto_forward : {};
    const to = cfg.to || cfg.email || actions.forward_to || null;
    if (to) {
      await dbRun(env,
        `INSERT INTO label_forwards (id, org_id, lead_id, label_id, lead_label_id, to_email, status, created_at)
         VALUES (?,?,?,?,?,?,?,?)`, uid(), orgId, leadId, label.id, historyId, to, "pending", t);
      fired.push({ action: "auto_forward", to });
    }
  }
  // Round-robin auto-assign: AI-applied labels only, never manual changes.
  if (truthyAction(actions.auto_assign) && source === "ai" && cols.has("assigned_to")) {
    const cfg = typeof actions.auto_assign === "object" ? actions.auto_assign : {};
    const assignee = await nextAssignee(env, orgId, label.id, cfg.user_ids);
    if (assignee) {
      await dbRun(env, `UPDATE contacts SET assigned_to=?, updated_at=? WHERE id=? AND org_id=?`,
        assignee.id, nowISO(), leadId, orgId);
      fired.push({ action: "auto_assign", assigned_to: assignee.id });
    }
  }
  // Enroll in subsequence: intent row consumed by the subsequences slice (M2).
  if (truthyAction(actions.enroll_subsequence) || truthyAction(actions.subsequence)) {
    const cfg = typeof (actions.enroll_subsequence || actions.subsequence) === "object"
      ? (actions.enroll_subsequence || actions.subsequence) : {};
    await dbRun(env,
      `INSERT OR IGNORE INTO subsequence_enrollments_pending
        (id, org_id, lead_id, contact_id, label_id, label, lead_label_id, subsequence_id, campaign_id, trigger_type, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, leadId, leadId, label.id, label.name, historyId,
      cfg.subsequence_id || null, cfg.campaign_id || cfg.parent_campaign_id || null, "label", "pending", t);
    fired.push({ action: "enroll_subsequence", subsequence_id: cfg.subsequence_id || null, campaign_id: cfg.campaign_id || null });
  }
  // Notify: recorded intent (Slack/email delivery lives in integrations).
  if (truthyAction(actions.notify)) {
    const cfg = typeof actions.notify === "object" ? actions.notify : {};
    await dbRun(env,
      `INSERT INTO label_notifications (id, org_id, lead_id, label_id, lead_label_id, channel, target, message, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, leadId, label.id, historyId, cfg.channel || "workspace", cfg.target || null,
      `Lead ${email} labelled ${label.name}`, "pending", t);
    fired.push({ action: "notify", channel: cfg.channel || "workspace" });
  }
  // CRM sync flag.
  if (truthyAction(actions.crm_sync) && cols.has("crm_sync_pending")) {
    await dbRun(env, `UPDATE contacts SET crm_sync_pending=1, updated_at=? WHERE id=? AND org_id=?`,
      nowISO(), leadId, orgId);
    fired.push({ action: "crm_sync", pending: true });
  }
  // Out of office: extract the return date and pause until then.
  let pausedUntil = null;
  if (label.name_lower === "out of office") {
    pausedUntil = parseReturnDate(opts.text || opts.note || "");
    if (pausedUntil) {
      const pauseSets = [], pauseVals = [];
      if (cols.has("paused_until")) { pauseSets.push("paused_until=?"); pauseVals.push(pausedUntil); }
      if (cols.has("paused_at")) { pauseSets.push("paused_at=?"); pauseVals.push(t); }
      if (cols.has("status_before_pause") && lead.status !== "paused") {
        pauseSets.push("status_before_pause=?");
        pauseVals.push(lead.status === "active" || !lead.status ? "contacted" : lead.status);
      }
      if (cols.has("status_reason")) { pauseSets.push("status_reason=?"); pauseVals.push("Out of office"); }
      pauseSets.push("status='paused'", "updated_at=?");
      pauseVals.push(nowISO(), leadId, orgId);
      await dbRun(env, `UPDATE contacts SET ${pauseSets.join(",")} WHERE id=? AND org_id=?`, ...pauseVals);
      if (await dbTableExists(env, "scheduled_sends")) {
        await dbRun(env,
          `UPDATE scheduled_sends SET status='paused' WHERE org_id=? AND contact_id=? AND status='queued'`,
          orgId, leadId);
      }
      fired.push({ action: "ooo_pause", paused_until: pausedUntil });
    }
  }

  await dbRun(env, `UPDATE lead_labels SET actions_fired=? WHERE id=?`, JSON.stringify(fired), historyId);
  if (await dbTableExists(env, "lead_activities")) {
    try {
      await dbRun(env,
        `INSERT INTO lead_activities (id, org_id, lead_id, type, detail, meta, actor, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        uid(), orgId, leadId, "label_changed", `Labelled ${label.name} (${source})`,
        JSON.stringify({ label_id: label.id, previous_label_id: previousLabelId, confidence, actions: fired.map((f) => f.action) }),
        opts.actor || source, t);
    } catch { /* audit only */ }
  }
  // Webhooks: category-updated plus the specific lead event when one exists.
  const fire = opts.fireEvent || opts.deps?.fireEvent;
  const payload = { lead: { id: leadId, email }, label: { id: label.id, name: label.name },
    previous_label_id: previousLabelId, source, confidence };
  try {
    if (typeof fire === "function") {
      await fire(env, orgId, "lead.category_updated", payload);
      const specific = LABEL_EVENTS[label.name_lower];
      if (specific) await fire(env, orgId, specific, payload);
    } else {
      const mod = await import("./webhooks2.js").catch(() => null);
      if (mod && typeof mod.fireEvent === "function") {
        await mod.fireEvent(env, orgId, "lead.category_updated", payload);
        const specific = LABEL_EVENTS[label.name_lower];
        if (specific) await mod.fireEvent(env, orgId, specific, payload);
      } else if (opts.deps && typeof opts.deps.fireWebhooks === "function") {
        await opts.deps.fireWebhooks(env, orgId, "lead.category_updated", payload);
      }
    }
  } catch { /* webhooks never block labelling */ }

  return { ok: true, changed: true, label: presentLabel(label), previous_label_id: previousLabelId,
    history_id: historyId, actions: fired, paused_until: pausedUntil };
}

async function nextAssignee(env, orgId, labelId, candidateIds) {
  if (!(await dbTableExists(env, "users"))) return null;
  let users;
  const memberWhere = candidateIds && candidateIds.length
    ? " AND u.id IN (" + candidateIds.map(() => "?").join(",") + ")" : "";
  const memberBinds = candidateIds && candidateIds.length ? candidateIds : [];
  try {
    // Members include logins whose home workspace is elsewhere.
    users = await dbAll(env, `SELECT u.id, u.email, u.name, u.avatar_key, u.avatar_hash FROM users u
      LEFT JOIN workspace_memberships m ON m.user_id=u.id AND m.org_id=?
      WHERE (u.org_id=? OR m.id IS NOT NULL)${memberWhere} ORDER BY u.created_at, u.id`,
      orgId, orgId, ...memberBinds);
  } catch {
    users = await dbAll(env, `SELECT id, email, name FROM users WHERE org_id=?${memberWhere.replace("u.id", "id")} ORDER BY created_at, id`,
      orgId, ...memberBinds);
  }
  if (!users.length) return null;
  const state = await dbOne(env,
    `SELECT last_user_id FROM label_assignment_state WHERE org_id=? AND label_id=?`, orgId, labelId);
  const idx = state ? users.findIndex((u) => u.id === state.last_user_id) : -1;
  const next = users[(idx + 1) % users.length];
  await dbRun(env,
    `INSERT INTO label_assignment_state (org_id, label_id, last_user_id, updated_at) VALUES (?,?,?,?)
     ON CONFLICT(org_id, label_id) DO UPDATE SET last_user_id=excluded.last_user_id, updated_at=excluded.updated_at`,
    orgId, labelId, next.id, nowISO());
  return next;
}

function safeParse(s, fallback) { try { return JSON.parse(s); } catch { return fallback; } }
function presentLabel(r) {
  if (!r) return null;
  return {
    id: r.id, name: r.name, sentiment: r.sentiment, description: r.description,
    color: r.color, is_system: !!r.is_system, ai_enabled: !!r.ai_enabled,
    trigger_scope: r.trigger_scope, confidence_threshold: r.confidence_threshold,
    actions: parseActions(r),
    lead_count: r.lead_count != null ? Number(r.lead_count) : undefined,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

// ---------- classification ----------
const KEYWORD_RULES = [
  ["Do Not Contact", 0.95, /\b(unsubscribe|remove me|stop (emailing|contacting)|do not contact|take me off)\b/i],
  ["Out of Office", 0.92, /\b(out of (the )?office|on (annual )?leave|on vacation|away from (my )?(desk|email)|maternity leave|parental leave)\b/i],
  ["Automatic Reply", 0.88, /\b(auto(matic|mated)? (reply|response)|this is an automated|ticket (has been )?(created|received)|we have received your (email|message|request))\b/i],
  ["Meeting Booked", 0.9, /\b(booked|scheduled|see you (then|at|on)|calendar invite|confirmed for|that time works)\b/i],
  ["Meeting Completed", 0.85, /\b(great (speaking|talking|meeting)|thanks for (your time|the call|meeting)|as discussed|following up on our (call|meeting))\b/i],
  ["Wrong Person", 0.9, /\b(wrong person|no longer (with|at|works)|left the company|not the right (person|contact)|reach out to)\b/i],
  ["Not Interested", 0.9, /\b(not interested|no thanks|no thank you|not (a )?fit|we('re| are) (all )?set|already have|pass on this)\b/i],
  ["Closed", 0.85, /\b(signed|contract (is )?signed|deal closed|we('re| are) in,? let'?s (start|go)|send the invoice)\b/i],
  ["Interested", 0.82, /\b(interested|tell me more|send (me )?(more|details|info)|sounds good|let'?s (talk|chat|set up|schedule)|book a (call|time)|what('s| is) the (price|cost))\b/i],
];
export function keywordClassify(text) {
  for (const [name, confidence, re] of KEYWORD_RULES) {
    if (re.test(String(text || ""))) return { label: name, confidence, provider: "keywords" };
  }
  return { label: null, confidence: 0, provider: "keywords" };
}

async function orgLabelPrompt(env, orgId) {
  if (!(await dbTableExists(env, "org_settings"))) return "";
  const row = await dbOne(env,
    `SELECT value_plain FROM org_settings WHERE org_id=? AND key='label_prompt'`, orgId);
  return (row && row.value_plain) || "";
}

// Classify reply text and apply the winning label. Workers AI when env.AI is
// bound, keyword rules otherwise (and as fallback). Below the label's
// confidence threshold the lead stays unlabeled.
export async function classifyAndLabel(env, orgId, leadId, text, deps = {}) {
  await ensureSystemLabels(env, orgId);
  const labels = await dbAll(env, `SELECT * FROM labels WHERE org_id=? AND ai_enabled=1 ORDER BY is_system DESC, name_lower`, orgId);
  if (!labels.length) return { ok: true, labeled: false, reason: "no_ai_labels" };
  let candidate = null;
  if (env.AI && typeof env.AI.run === "function") {
    try {
      const extra = await orgLabelPrompt(env, orgId);
      const model = deps.aiModel || env.AI_MODEL || "@cf/ibm-granite/granite-4.0-h-micro";
      const result = await env.AI.run(model, {
        messages: [
          { role: "system", content: "You classify sales email replies into exactly one label. Reply with JSON only." },
          { role: "user", content:
            `Labels: ${labels.map((l) => l.name).join(", ")}.\n` +
            (extra ? `Workspace guidance: ${extra}\n` : "") +
            `Reply text:\n"""${String(text || "").slice(0, 4000)}"""\n` +
            `Respond as {"label":"<one label name or null>","confidence":<0 to 1>}.` },
        ],
        max_tokens: 120,
      });
      const raw = typeof result === "string" ? result
        : (result?.response || result?.result?.response || result?.choices?.[0]?.message?.content || "");
      const match = String(raw).match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (parsed && parsed.label) {
          candidate = { label: String(parsed.label), confidence: Number(parsed.confidence) || 0, provider: "workers_ai" };
        }
      }
    } catch { candidate = null; }
  }
  if (!candidate || !candidate.label) candidate = keywordClassify(text);
  if (!candidate.label) return { ok: true, labeled: false, reason: "no_match", confidence: 0, provider: candidate.provider };
  const label = labels.find((l) => l.name_lower === String(candidate.label).trim().toLowerCase());
  if (!label) return { ok: true, labeled: false, reason: "unknown_label", candidate: candidate.label, provider: candidate.provider };
  const threshold = label.confidence_threshold != null ? Number(label.confidence_threshold) : 0.6;
  if (candidate.confidence < threshold) {
    return { ok: true, labeled: false, reason: "low_confidence", candidate: label.name,
      confidence: candidate.confidence, threshold, provider: candidate.provider };
  }
  if (label.trigger_scope === "first") {
    const prior = await dbOne(env, `SELECT id FROM lead_labels WHERE org_id=? AND lead_id=? LIMIT 1`, orgId, leadId);
    if (prior) {
      return { ok: true, labeled: false, reason: "first_reply_only", candidate: label.name,
        confidence: candidate.confidence, provider: candidate.provider };
    }
  }
  const applied = await applyLabel(env, orgId, leadId, label.name, "ai", candidate.confidence,
    { text, fireEvent: deps.fireEvent, deps, idempotency_key: deps.idempotency_key });
  return { ok: applied.ok, labeled: !!applied.changed, already_labeled: applied.ok && !applied.changed,
    label: presentLabel(label), confidence: candidate.confidence, provider: candidate.provider,
    actions: applied.actions || [], paused_until: applied.paused_until || null, error: applied.error || null };
}

// ---------- module ----------
export function createLabels(deps) {
  const { all, one, run, uid: depUid, nowISO: depNow, json, bodyJSON } = deps;
  const newId = typeof depUid === "function" ? depUid : uid;
  const clock = typeof depNow === "function" ? depNow : nowISO;

  function validateLabelBody(body, partial) {
    if (!partial || body.sentiment !== undefined) {
      if (body.sentiment !== undefined && !["positive", "negative", "neutral"].includes(body.sentiment)) {
        return "Sentiment must be positive, negative or neutral.";
      }
    }
    if (body.trigger_scope !== undefined && !["first", "every"].includes(body.trigger_scope)) {
      return "Trigger scope must be first or every.";
    }
    if (body.confidence_threshold !== undefined) {
      const n = Number(body.confidence_threshold);
      if (!Number.isFinite(n) || n < 0 || n > 1) return "Confidence threshold must be between 0 and 1.";
    }
    if (body.actions !== undefined && (typeof body.actions !== "object" || body.actions === null || Array.isArray(body.actions))) {
      return "Actions must be an object.";
    }
    return null;
  }

  async function routes(req, env, url, seg, auth) {
    const isLabels = seg[0] === "api" && seg[1] === "labels";
    const isLeadLabel = seg[0] === "api" && seg[1] === "leads" && (seg[3] === "label" || seg[3] === "labels");
    if (!isLabels && !isLeadLabel) return null;
    const method = req.method;
    const orgId = auth.org_id;
    const write = () => requireWrite(auth) || requireAbility(auth, "labels:write");
    const read = () => requireAbility(auth, "labels:read");

    if (isLeadLabel) {
      const leadId = seg[2];
      if (seg[3] === "labels" && seg.length === 4 && method === "GET") {
        const denied = read(); if (denied) return denied;
        const cur = cursorWhere(url, "ll");
        const limit = pageLimit(url);
        const rows = await all(env,
          `SELECT ll.* FROM lead_labels ll WHERE ll.org_id=? AND ll.lead_id=?${cur.sql}
           ORDER BY ll.created_at DESC, ll.id DESC LIMIT ?`, orgId, leadId, ...cur.binds, limit + 1);
        const page = pageResult(rows, limit);
        return json({
          data: page.data.map((r) => ({ ...r, actions_fired: safeParse(r.actions_fired, []) })),
          has_more: page.has_more, next_starting_after: page.next_starting_after,
        });
      }
      if (seg.length === 4 && method === "POST") {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        const name = body.label || body.label_name || body.name || body.label_id;
        if (!name) return failCode("label (name or id) is required.", 400, "missing_label");
        const result = await applyLabel(env, orgId, leadId, name, body.source || "manual",
          body.confidence ?? null,
          { text: body.text, note: body.note, actor: auth.email || auth.user_id,
            idempotency_key: body.idempotency_key, force: !!body.force,
            fireEvent: deps.fireEvent, deps });
        if (!result.ok) return failCode(result.error || "Could not apply label.", result.error === "Lead not found." ? 404 : 400, "label_apply_failed");
        return json(result);
      }
      if (seg.length === 4 && method === "DELETE") {
        const denied = write(); if (denied) return denied;
        const lead = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, leadId, orgId);
        if (!lead) return failCode("Lead not found.", 404, "not_found");
        const prev = lead.label_id || null;
        await run(env, `UPDATE contacts SET label_id=NULL, updated_at=? WHERE id=? AND org_id=?`, clock(), leadId, orgId);
        await run(env,
          `INSERT INTO lead_labels (id, org_id, lead_id, label_id, label_name, source, previous_label_id, actions_fired, actor, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          newId(), orgId, leadId, null, null, "manual", prev, "[]", auth.email || auth.user_id, clock());
        return json({ lead_id: leadId, label: null, previous_label_id: prev,
          note: "Blocklist entries created by label actions are removed manually." });
      }
      if (seg.length === 5 && seg[4] === "undo" && method === "POST") {
        const denied = write(); if (denied) return denied;
        const lead = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, leadId, orgId);
        if (!lead) return failCode("Lead not found.", 404, "not_found");
        const latest = await one(env,
          `SELECT * FROM lead_labels WHERE org_id=? AND lead_id=? ORDER BY created_at DESC, id DESC LIMIT 1`, orgId, leadId);
        if (!latest) return failCode("This lead has no label change to undo.", 400, "nothing_to_undo");
        const restoreId = latest.previous_label_id || null;
        const restoreLabel = restoreId ? await findLabel(env, orgId, restoreId) : null;
        await run(env, `UPDATE contacts SET label_id=?, updated_at=? WHERE id=? AND org_id=?`,
          restoreId, clock(), leadId, orgId);
        await run(env,
          `INSERT INTO lead_labels (id, org_id, lead_id, label_id, label_name, source, previous_label_id, actions_fired, note, actor, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          newId(), orgId, leadId, restoreId, restoreLabel ? restoreLabel.name : null, "manual_undo",
          latest.label_id, "[]", "Undo of previous label change", auth.email || auth.user_id, clock());
        return json({ lead_id: leadId, label: presentLabel(restoreLabel),
          undone_history_id: latest.id,
          note: "Actions are not re-fired on undo; blocklist entries are removed manually." });
      }
      if (seg.length === 5 && seg[4] === "classify" && method === "POST") {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        if (!body.text) return failCode("text is required.", 400, "missing_text");
        const result = await classifyAndLabel(env, orgId, leadId, body.text,
          { ...deps, idempotency_key: body.idempotency_key });
        return json(result);
      }
      return null;
    }

    // ---- /api/labels ----
    if (seg.length === 3 && seg[2] === "settings" && method === "GET") {
      const denied = read(); if (denied) return denied;
      return json({ label_prompt: await orgLabelPrompt(env, orgId) });
    }
    if (seg.length === 3 && seg[2] === "settings" && (method === "PUT" || method === "PATCH" || method === "POST")) {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      await run(env,
        `INSERT INTO org_settings (org_id, key, value_plain, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(org_id, key) DO UPDATE SET value_plain=excluded.value_plain, updated_at=excluded.updated_at`,
        orgId, "label_prompt", body.label_prompt != null ? String(body.label_prompt) : "", clock());
      return json({ label_prompt: await orgLabelPrompt(env, orgId) });
    }
    if (seg.length === 2 && method === "GET") {
      const denied = read(); if (denied) return denied;
      await ensureSystemLabels(env, orgId);
      const rows = await all(env,
        `SELECT l.*, (SELECT COUNT(*) FROM contacts c WHERE c.org_id=l.org_id AND c.label_id=l.id) AS lead_count
         FROM labels l WHERE l.org_id=? ORDER BY l.is_system DESC, l.name_lower`, orgId);
      return json({ data: rows.map(presentLabel), label_prompt: await orgLabelPrompt(env, orgId) });
    }
    if (seg.length === 2 && method === "POST") {
      const denied = write(); if (denied) return denied;
      await ensureSystemLabels(env, orgId);
      const body = await bodyJSON(req);
      const name = String(body.name || "").trim();
      if (!name) return failCode("A label name is required.", 400, "missing_name");
      const invalid = validateLabelBody(body, false);
      if (invalid) return failCode(invalid, 400, "invalid_label");
      const dupe = await one(env, `SELECT id FROM labels WHERE org_id=? AND name_lower=?`, orgId, name.toLowerCase());
      if (dupe) return failCode(`A label named "${name}" already exists.`, 409, "label_exists");
      const t = clock(), id = newId();
      await run(env,
        `INSERT INTO labels (id, org_id, name, name_lower, sentiment, description, color, is_system,
          ai_enabled, trigger_scope, confidence_threshold, actions, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, name, name.toLowerCase(), body.sentiment || "neutral",
        body.description || null, body.color || "#64748b", 0,
        body.ai_enabled === false ? 0 : 1,
        body.trigger_scope || "every",
        body.confidence_threshold != null ? Number(body.confidence_threshold) : 0.6,
        JSON.stringify(body.actions || {}), t, t);
      return json(presentLabel(await one(env, `SELECT * FROM labels WHERE id=?`, id)), 201);
    }
    if (seg.length === 3) {
      const label = await findLabel(env, orgId, seg[2]);
      if (method === "GET") {
        const denied = read(); if (denied) return denied;
        return label ? json(presentLabel(label)) : failCode("Label not found.", 404, "not_found");
      }
      const denied = write(); if (denied) return denied;
      if (!label) return failCode("Label not found.", 404, "not_found");
      if (method === "PATCH" || method === "PUT") {
        const body = await bodyJSON(req);
        const invalid = validateLabelBody(body, true);
        if (invalid) return failCode(invalid, 400, "invalid_label");
        let name = label.name;
        if (body.name != null && String(body.name).trim() !== label.name) {
          if (label.is_system) return failCode("System labels cannot be renamed.", 400, "system_label_rename_blocked");
          name = String(body.name).trim();
          if (!name) return failCode("A label name is required.", 400, "missing_name");
          const dupe = await one(env, `SELECT id FROM labels WHERE org_id=? AND name_lower=? AND id<>?`, orgId, name.toLowerCase(), label.id);
          if (dupe) return failCode(`A label named "${name}" already exists.`, 409, "label_exists");
        }
        await run(env,
          `UPDATE labels SET name=?, name_lower=?, sentiment=?, description=?, color=?, ai_enabled=?,
            trigger_scope=?, confidence_threshold=?, actions=?, updated_at=? WHERE id=? AND org_id=?`,
          name, name.toLowerCase(),
          body.sentiment !== undefined ? body.sentiment : label.sentiment,
          body.description !== undefined ? body.description : label.description,
          body.color !== undefined ? body.color : label.color,
          body.ai_enabled !== undefined ? (body.ai_enabled ? 1 : 0) : label.ai_enabled,
          body.trigger_scope !== undefined ? body.trigger_scope : label.trigger_scope,
          body.confidence_threshold !== undefined ? Number(body.confidence_threshold) : label.confidence_threshold,
          body.actions !== undefined ? JSON.stringify(body.actions) : label.actions,
          clock(), label.id, orgId);
        return json(presentLabel(await one(env, `SELECT * FROM labels WHERE id=?`, label.id)));
      }
      if (method === "DELETE") {
        if (label.is_system) return failCode("System labels cannot be deleted.", 400, "system_label_delete_blocked");
        await run(env, `UPDATE contacts SET label_id=NULL, updated_at=? WHERE org_id=? AND label_id=?`, clock(), orgId, label.id);
        await run(env, `DELETE FROM labels WHERE id=? AND org_id=?`, label.id, orgId);
        return json({ deleted: true, id: label.id, name: label.name, note: "Label history is kept for audit." });
      }
    }
    return null;
  }

  async function cron(env) {
    // Resume out-of-office leads whose return date has passed (leads.js does
    // the same; both are idempotent).
    let due = [];
    try {
      due = await all(env,
        `SELECT * FROM contacts WHERE status='paused' AND paused_until IS NOT NULL AND paused_until<=? LIMIT 500`, clock());
    } catch { return; }
    for (const lead of due) {
      await run(env,
        `UPDATE scheduled_sends SET status='queued', scheduled_at=MAX(scheduled_at, ?)
         WHERE org_id=? AND contact_id=? AND status='paused'`, clock(), lead.org_id, lead.id).catch(() => {});
      const status = ["not_contacted", "contacted", "completed", "replied"].includes(lead.status_before_pause)
        ? lead.status_before_pause : "contacted";
      await run(env,
        `UPDATE contacts SET status=?, status_before_pause=NULL, status_reason=NULL, paused_at=NULL, paused_until=NULL, updated_at=?
         WHERE id=? AND org_id=?`, status, clock(), lead.id, lead.org_id);
    }
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS labels (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, name_lower TEXT NOT NULL, sentiment TEXT NOT NULL DEFAULT 'neutral', description TEXT, color TEXT, is_system INTEGER NOT NULL DEFAULT 0, ai_enabled INTEGER NOT NULL DEFAULT 1, trigger_scope TEXT NOT NULL DEFAULT 'every', confidence_threshold REAL NOT NULL DEFAULT 0.6, actions TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, name_lower))`,
      `CREATE TABLE IF NOT EXISTS lead_labels (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, label_id TEXT, label_name TEXT, source TEXT NOT NULL DEFAULT 'manual', confidence REAL, previous_label_id TEXT, actions_fired TEXT, note TEXT, actor TEXT, idempotency_key TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, idempotency_key))`,
      `CREATE INDEX IF NOT EXISTS idx_lead_labels_lead ON lead_labels(org_id, lead_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS label_forwards (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, label_id TEXT, lead_label_id TEXT, to_email TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS label_notifications (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, label_id TEXT, lead_label_id TEXT, channel TEXT, target TEXT, message TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS subsequence_enrollments_pending (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, label_id TEXT, lead_label_id TEXT UNIQUE, contact_id TEXT, label TEXT, subsequence_id TEXT, campaign_id TEXT, trigger_type TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS label_assignment_state (org_id TEXT NOT NULL, label_id TEXT NOT NULL, last_user_id TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, label_id))`,
      `CREATE TABLE IF NOT EXISTS org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
    ],
    columns: {
      contacts: [
        ["label_id", "TEXT"],
        ["paused_until", "TEXT"],
        ["paused_at", "TEXT"],
        ["status_before_pause", "TEXT"],
        ["assigned_to", "TEXT"],
        ["crm_sync_pending", "INTEGER NOT NULL DEFAULT 0"],
        ["crm_synced_at", "TEXT"],
      ],
    },
    routes,
    publicRoutes: null,
    cron,
    queue: null,
    hooks: {},
    ui: UI_SNIPPET,
    openapi: [
      { method: "GET", path: "/api/labels", summary: "List labels (seeds system labels) and the categorization prompt", tag: "Labels" },
      { method: "POST", path: "/api/labels", summary: "Create a custom label with actions", tag: "Labels" },
      { method: "GET", path: "/api/labels/{id}", summary: "Get a label", tag: "Labels" },
      { method: "PATCH", path: "/api/labels/{id}", summary: "Update label sentiment, AI toggle, trigger scope, threshold and actions", tag: "Labels" },
      { method: "DELETE", path: "/api/labels/{id}", summary: "Delete a custom label (history kept)", tag: "Labels" },
      { method: "GET", path: "/api/labels/settings", summary: "Get the workspace categorization prompt", tag: "Labels" },
      { method: "PUT", path: "/api/labels/settings", summary: "Set the workspace categorization prompt", tag: "Labels" },
      { method: "POST", path: "/api/leads/{id}/label", summary: "Apply a label manually (actions fire once per change)", tag: "Labels" },
      { method: "DELETE", path: "/api/leads/{id}/label", summary: "Clear a lead label", tag: "Labels" },
      { method: "POST", path: "/api/leads/{id}/label/undo", summary: "Undo the last label change", tag: "Labels" },
      { method: "POST", path: "/api/leads/{id}/label/classify", summary: "Classify reply text and apply the label", tag: "Labels" },
      { method: "GET", path: "/api/leads/{id}/labels", summary: "Label history for a lead (cursor paged)", tag: "Labels" },
    ],
    applyLabel, classifyAndLabel,
  };
}

const UI_SNIPPET = `<script>
window.tlState = { tags: [], labels: [], summary: null, prompt: "" };
function tlQ(v) { return esc(JSON.stringify(String(v == null ? "" : v))); }
function tlLoad() {
  return Promise.all([
    api("/api/tags"), api("/api/labels"), api("/api/leads/summary")
  ]).then(function (r) {
    window.tlState.tags = (r[0] && r[0].data) || [];
    window.tlState.labels = (r[1] && r[1].data) || [];
    window.tlState.prompt = (r[1] && r[1].label_prompt) || "";
    window.tlState.summary = r[2] || null;
  });
}
function viewTagsLabels() {
  loading("Tags & Labels");
  tlLoad().then(function () {
    var s = window.tlState.summary || { total: 0, by_status: {} };
    var statusCards = Object.keys(s.by_status || {}).map(function (k) {
      return '<div class="card" style="margin-bottom:0"><div class="stat-label">' + esc(k.replace(/_/g, " ")) +
        '</div><div class="stat-value">' + esc(s.by_status[k]) + '</div><div class="stat-note">leads</div></div>';
    }).join("");
    var tagRows = window.tlState.tags.map(function (t) {
      return "<tr><td>" + badge(t.name) + "</td><td>" + esc(t.kind.toUpperCase()) + "</td><td>" +
        esc(t.description || "") + "</td><td>" + esc(t.record_count == null ? 0 : t.record_count) +
        '</td><td><button class="btn-ghost" onclick="tlAttachTag(' + tlQ(t.id) + "," + tlQ(t.name) + ')">Attach to lead</button> ' +
        '<button class="btn-ghost" onclick="tlEditTag(' + tlQ(t.id) + ')">Edit</button> ' +
        (t.is_system ? "" : '<button class="btn-ghost" onclick="tlDeleteTag(' + tlQ(t.id) + "," + tlQ(t.name) + ')">Delete</button>') +
        "</td></tr>";
    });
    var labelRows = window.tlState.labels.map(function (l) {
      var acts = Object.keys(l.actions || {}).filter(function (k) { return !!l.actions[k]; })
        .map(function (k) { return k.replace(/_/g, " "); }).join(", ");
      return "<tr><td>" + badge(l.name) + "</td><td>" + esc(l.sentiment) + "</td><td>" +
        (l.ai_enabled ? "On" : "Off") + "</td><td>" + esc(l.trigger_scope === "first" ? "First reply" : "Every reply") +
        "</td><td>" + esc(Math.round((l.confidence_threshold || 0) * 100) + "%") + "</td><td>" +
        esc(acts || "None") + "</td><td>" + esc(l.lead_count == null ? 0 : l.lead_count) +
        '</td><td><button class="btn-ghost" onclick="tlEditLabel(' + tlQ(l.id) + ')">Settings</button> ' +
        (l.is_system ? "" : '<button class="btn-ghost" onclick="tlDeleteLabel(' + tlQ(l.id) + "," + tlQ(l.name) + ')">Delete</button>') +
        "</td></tr>";
    });
    shell(
      head("Tags & Labels", "Organise leads, campaigns, mailboxes and lists with tags, and let labels act on replies automatically.",
        '<button class="btn-ghost" onclick="tlNewVariable()">New custom variable</button>' +
        '<button class="btn-ghost" onclick="tlNewLabel()">New label</button>' +
        '<button class="btn" onclick="tlNewTag()">New tag</button>')
      + '<div class="grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr));gap:12px;margin-bottom:20px">' + statusCards + "</div>"
      + "<h2>Tags</h2>" + table(["Tag", "Type", "Description", "Records", ""], tagRows)
      + "<h2 style=\\"margin-top:28px\\">Reply labels</h2>"
      + table(["Label", "Sentiment", "AI detection", "Trigger", "Confidence", "Actions", "Leads", ""], labelRows)
      + '<div class="card" style="margin-top:20px"><h3 style="margin-top:0">Extra categorization guidance</h3>' +
        '<p class="sub">Added to the AI prompt when classifying replies in this workspace.</p>' +
        '<textarea id="tl-prompt" rows="3" style="width:100%">' + esc(window.tlState.prompt) + "</textarea>" +
        '<div class="row" style="margin-top:12px"><button class="btn" onclick="tlSavePrompt()">Save guidance</button></div></div>'
    );
  }).catch(function (e) {
    shell(head("Tags & Labels", "Something needs attention") + '<div class="error">' + esc(e.message || e) +
      '</div><button class="btn-ghost" onclick="render()">Try again</button>');
  });
}
function tlNewTag() {
  openForm("New tag", [
    { name: "name", label: "Tag name", placeholder: "Enterprise accounts" },
    { name: "color", label: "Colour", placeholder: "#2563eb" },
    { name: "description", label: "Description", type: "textarea", rows: 2 }
  ], function (d) {
    return api("/api/tags", { method: "POST", body: d }).then(function () { toast("Tag created.", "success"); });
  }, "Create tag");
}
function tlEditTag(id) {
  var t = window.tlState.tags.filter(function (x) { return x.id === id; })[0] || {};
  openForm("Edit tag", [
    { name: "name", label: "Tag name", value: t.name || "" },
    { name: "color", label: "Colour", value: t.color || "" },
    { name: "description", label: "Description", type: "textarea", rows: 2, value: t.description || "" }
  ], function (d) {
    return api("/api/tags/" + id, { method: "PATCH", body: d }).then(function () { toast("Tag saved.", "success"); });
  }, "Save tag");
}
function tlDeleteTag(id, name) {
  confirmModal("Delete this tag?", "\\u201c" + name + "\\u201d will be removed from every record carrying it.", "Delete tag", function () {
    return api("/api/tags/" + id, { method: "DELETE" }).then(function () { toast("Tag deleted.", "success"); render(); });
  });
}
function tlAttachTag(id, name) {
  api("/api/leads?limit=100").then(function (r) {
    var leads = (r && r.data) || [];
    if (!leads.length) { toast("Add a lead first, then attach tags.", "error"); return; }
    openForm("Attach \\u201c" + name + "\\u201d to a lead", [
      { name: "lead_id", label: "Lead", type: "select",
        options: leads.map(function (l) { return [l.id, l.email]; }) }
    ], function (d) {
      return api("/api/tags/" + id + "/attach", { method: "POST",
        body: { record_type: "lead", record_id: d.lead_id } })
        .then(function () { toast("Tag attached.", "success"); });
    }, "Attach tag");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function tlNewVariable() {
  openForm("New custom variable", [
    { name: "name", label: "Variable name", placeholder: "pain_point", help: "Use it in copy as {{pain_point}}. Names are case-insensitive." },
    { name: "default_value", label: "Default value", placeholder: "Used when a lead has no value" },
    { name: "description", label: "Description", type: "textarea", rows: 2 }
  ], function (d) {
    return api("/api/custom-variables", { method: "POST", body: d }).then(function () { toast("Custom variable created.", "success"); });
  }, "Create variable");
}
function tlLabelFields(l) {
  var a = (l && l.actions) || {};
  return [
    { name: "name", label: "Label name", value: (l && l.name) || "" },
    { name: "sentiment", label: "Sentiment", type: "select", value: (l && l.sentiment) || "neutral",
      options: [["positive", "Positive"], ["neutral", "Neutral"], ["negative", "Negative"]] },
    { name: "ai_enabled", label: "AI detection", type: "checkbox", value: !l || !!l.ai_enabled,
      help: "Let AI apply this label to replies automatically." },
    { name: "trigger_scope", label: "Trigger scope", type: "select", value: (l && l.trigger_scope) || "every",
      options: [["every", "Every reply"], ["first", "First reply only"]] },
    { name: "confidence_threshold", label: "Confidence threshold (0 to 1)", type: "number",
      value: l && l.confidence_threshold != null ? l.confidence_threshold : 0.6 },
    { name: "auto_blocklist", label: "Auto-blocklist the lead", type: "checkbox", value: !!a.auto_blocklist },
    { name: "auto_assign", label: "Round-robin assign (AI-applied only)", type: "checkbox", value: !!a.auto_assign },
    { name: "notify", label: "Notify the workspace", type: "checkbox", value: !!a.notify },
    { name: "crm_sync", label: "Sync to CRM", type: "checkbox", value: !!a.crm_sync },
    { name: "forward_to", label: "Auto-forward replies to (email, optional)",
      value: (a.auto_forward && a.auto_forward.to) || "" }
  ];
}
function tlLabelBody(d) {
  var actions = {};
  if (d.auto_blocklist) actions.auto_blocklist = true;
  if (d.auto_assign) actions.auto_assign = true;
  if (d.notify) actions.notify = true;
  if (d.crm_sync) actions.crm_sync = true;
  if (d.forward_to) actions.auto_forward = { to: d.forward_to };
  return { name: d.name, sentiment: d.sentiment, ai_enabled: !!d.ai_enabled,
    trigger_scope: d.trigger_scope, confidence_threshold: Number(d.confidence_threshold),
    actions: actions };
}
function tlNewLabel() {
  openForm("New label", tlLabelFields(null), function (d) {
    return api("/api/labels", { method: "POST", body: tlLabelBody(d) }).then(function () { toast("Label created.", "success"); });
  }, "Create label");
}
function tlEditLabel(id) {
  var l = window.tlState.labels.filter(function (x) { return x.id === id; })[0] || {};
  openForm("Label settings", tlLabelFields(l), function (d) {
    return api("/api/labels/" + id, { method: "PATCH", body: tlLabelBody(d) }).then(function () { toast("Label saved.", "success"); });
  }, "Save label");
}
function tlDeleteLabel(id, name) {
  confirmModal("Delete this label?", "Leads carrying \\u201c" + name + "\\u201d will be unlabelled. History is kept.", "Delete label", function () {
    return api("/api/labels/" + id, { method: "DELETE" }).then(function () { toast("Label deleted.", "success"); render(); });
  });
}
function tlSavePrompt() {
  var node = document.getElementById("tl-prompt");
  api("/api/labels/settings", { method: "PUT", body: { label_prompt: node ? node.value : "" } })
    .then(function () { toast("Categorization guidance saved.", "success"); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
window.registerSection("tags-labels", "Tags & Labels", viewTagsLabels);
<\/script>`;
