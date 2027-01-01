// LinkedIn sequence steps: connection request with a custom note, a
// message once the connection is accepted, and a follow-up when there is
// no reply, mixed in order with email steps in one sequence plan attached
// to a campaign.
//
// Safety boundary: there is no LinkedIn scraping, no cookie or session
// reuse, and no unauthorized automation here. The default engine is a
// deterministic simulated provider, clearly labelled simulated in the API
// and UI. Live actions only go through an authorized partner provider API
// or a Pinewell Reach workspace, both gated on credentials the workspace
// owner enters in Settings (encrypted, write-only). Until one is
// configured, nothing leaves Warmbly.
//
// Why own tables: campaign_steps + scheduled_sends are the email engine;
// a LinkedIn step placed there would be picked up and emailed. So plans,
// steps, enrollments and actions live in linkedin_* tables and this
// module runs its own due-action engine from cron. Coordinator notes:
// register createLinkedInSteps in p0.js, map the "linkedin-steps" section
// under Campaigns, and (optional) pass deps.enqueueEmailStep so email
// steps in a mixed plan hand off to the email engine instead of being
// recorded as simulated email actions.
import { failCode, requireWrite, requireAbility, requireRole } from "./shared.js";
import { renderTemplate, validateSpintax } from "./copy.js";
import { parseTabularPayload, autoMapColumns, normalizeHeader } from "../tabular.js";
import { applySendingWindow } from "../sequence.js";

export const LINKEDIN_STEP_KINDS = ["email", "linkedin_connect", "linkedin_message", "linkedin_followup"];
export const LINKEDIN_PROVIDERS = ["simulated", "partner", "pinewell_reach"];
export const CONNECTION_NOTE_LIMIT = 300;

const LINKEDIN_HEADER_ALIASES = [
  "linkedin_url", "linkedin", "linkedin_profile", "linkedin_profile_url",
  "profile_url", "linkedin_link", "li_url", "linkedinurl", "person_linkedin_url",
];

// Normalize a LinkedIn profile URL to https://www.linkedin.com/in/<slug>.
// Returns null for anything that is not a personal profile URL (company
// pages, search pages, other hosts, bare slugs).
export function normalizeLinkedInUrl(value) {
  let s = String(value || "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "https://" + s.replace(/^\/+/, "");
  let url;
  try { url = new URL(s); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (host !== "linkedin.com" && host !== "www.linkedin.com" && !host.endsWith(".linkedin.com")) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2 || parts[0].toLowerCase() !== "in") return null;
  let slug;
  try { slug = decodeURIComponent(parts[1]); } catch { slug = parts[1]; }
  slug = slug.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9\-_%]*$/.test(slug) || slug.length < 2) return null;
  return "https://www.linkedin.com/in/" + slug;
}
export function linkedInUrlError(value) {
  if (!String(value || "").trim()) return "A LinkedIn profile URL is required.";
  if (normalizeLinkedInUrl(value)) return null;
  return "That is not a LinkedIn profile URL. Use the form https://www.linkedin.com/in/name.";
}

// Import mapping helper for CSV/XLSX tabular payloads: recognizes
// linkedin_url / linkedin / profile_url style columns (plus a value sniff
// for linkedin.com/in/ links) on top of the standard lead mapping.
// Returns { mapping: { field: columnIndex }, linkedin_index } where
// mapping also carries email/first_name/... from autoMapColumns.
export function mapLinkedInColumns(headers, rows = []) {
  const auto = autoMapColumns(headers || [], rows || []);
  const mapping = { ...auto.mapping };
  let linkedinIndex = -1;
  (headers || []).forEach((header, i) => {
    if (linkedinIndex >= 0) return;
    if (LINKEDIN_HEADER_ALIASES.includes(normalizeHeader(header))) linkedinIndex = i;
  });
  if (linkedinIndex < 0) {
    // Sniff values: a column whose cells look like profile URLs.
    (headers || []).forEach((_, i) => {
      if (linkedinIndex >= 0) return;
      let hits = 0, seen = 0;
      for (const row of (rows || []).slice(0, 100)) {
        const v = String((row || [])[i] || "").trim();
        if (!v) continue;
        seen++;
        if (normalizeLinkedInUrl(v)) hits++;
      }
      if (hits > 0 && hits >= Math.max(1, seen / 2)) linkedinIndex = i;
    });
  }
  if (linkedinIndex >= 0) mapping.linkedin_url = linkedinIndex;
  return { mapping, linkedin_index: linkedinIndex, custom: auto.custom.filter((c) => c.index !== linkedinIndex) };
}

function parseJSON(value, fallback = {}) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || ""); } catch { return fallback; }
}
function hashCode(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return Math.abs(h >>> 0);
}
// Deterministic simulated connection outcome for one lead in one plan.
export function simulatedOutcome(seed) {
  const bucket = hashCode(seed) % 100;
  if (bucket < 60) return "accepted";
  if (bucket < 90) return "pending";
  return "declined";
}
// Longest rendered length estimate for a note template: spintax counts its
// longest option, variables count a typical value length. The exact limit
// is enforced again on the rendered note at send time.
export function noteLengthEstimate(template) {
  let s = String(template || "");
  s = s.replace(/\{\{\s*[\w.]+(?:\s*\|\s*default:\s*["']([^"']*)["'])?[^}]*\}\}/g,
    (_, fallback) => "x".repeat(Math.max(12, (fallback || "").length)));
  let guard = 0;
  while (s.includes("{") && guard++ < 20) {
    const next = s.replace(/\{([^{}]*\|[^{}]*)\}/g, (_, group) =>
      group.split("|").sort((a, b) => b.length - a.length)[0] || "");
    if (next === s) break;
    s = next;
  }
  return s.length;
}

export function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) return "Add at least one step to the sequence.";
  if (steps.length > 30) return "A sequence can have at most 30 steps.";
  let sawConnect = false;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] || {};
    const kind = step.kind || step.type || "email";
    if (!LINKEDIN_STEP_KINDS.includes(kind)) return "Step " + (i + 1) + " has an unknown type: " + kind + ".";
    const body = String(step.body ?? step.note ?? step.message ?? "");
    if (kind !== "email" && !body.trim() && kind !== "linkedin_connect") {
      return "Step " + (i + 1) + " needs message text.";
    }
    if (kind === "email" && !body.trim() && !step.campaign_step_id) {
      return "Step " + (i + 1) + " (email) needs body text or a linked campaign step.";
    }
    const spinError = body ? validateSpintax(body) : null;
    if (spinError) return "Step " + (i + 1) + ": " + spinError;
    if (kind === "linkedin_connect") {
      sawConnect = true;
      if (noteLengthEstimate(body) > CONNECTION_NOTE_LIMIT) {
        return "Step " + (i + 1) + ": the connection note is over the " + CONNECTION_NOTE_LIMIT +
          " character LinkedIn limit. Shorten it and try again.";
      }
    }
    if ((kind === "linkedin_message" || kind === "linkedin_followup") && !sawConnect) {
      return "Step " + (i + 1) + " sends a LinkedIn message, so a connection request step must come before it.";
    }
    const delay = Number(step.delay_days ?? step.wait_days ?? 0);
    if (!Number.isFinite(delay) || delay < 0 || delay > 90) {
      return "Step " + (i + 1) + " wait must be between 0 and 90 days.";
    }
  }
  return null;
}

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|::1|\[::1\]|metadata\.)/i;
function isPrivateHost(host) {
  if (PRIVATE_HOST.test(host)) return true;
  const m = String(host).match(/^172\.(\d+)\./);
  return !!(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

export function createLinkedInSteps(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const fetchImpl = (...args) => (deps.fetchImpl || fetch)(...args);
  const clamp = deps.clampInt || ((v, d, lo, hi) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  });

  const tables = [
    `CREATE TABLE IF NOT EXISTS linkedin_senders (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, linkedin_url TEXT, provider_sender_id TEXT, daily_connect_cap INTEGER NOT NULL DEFAULT 20, daily_message_cap INTEGER NOT NULL DEFAULT 50, window_start TEXT NOT NULL DEFAULT '09:00', window_end TEXT NOT NULL DEFAULT '17:00', timezone TEXT NOT NULL DEFAULT 'UTC', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS linkedin_sequence_plans (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, name TEXT NOT NULL, sender_id TEXT, provider TEXT NOT NULL DEFAULT 'simulated', status TEXT NOT NULL DEFAULT 'draft', settings TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS linkedin_sequence_steps (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, plan_id TEXT NOT NULL, step_order INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL, subject TEXT, body TEXT, delay_days REAL NOT NULL DEFAULT 0, config TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS linkedin_enrollments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, plan_id TEXT NOT NULL, campaign_id TEXT, contact_id TEXT NOT NULL, sender_id TEXT, status TEXT NOT NULL DEFAULT 'active', current_step_order INTEGER NOT NULL DEFAULT 1, connection_status TEXT NOT NULL DEFAULT 'none', connection_requested_at TEXT, connection_decided_at TEXT, last_action_at TEXT, last_message_at TEXT, replied_at TEXT, reply_body TEXT, next_action_at TEXT, stop_reason TEXT, provider TEXT NOT NULL DEFAULT 'simulated', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(plan_id, contact_id))`,
    `CREATE TABLE IF NOT EXISTS linkedin_actions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, plan_id TEXT, enrollment_id TEXT, step_id TEXT, step_order INTEGER, kind TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'linkedin', contact_id TEXT, sender_id TEXT, status TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'simulated', simulated INTEGER NOT NULL DEFAULT 1, body TEXT, detail TEXT, error TEXT, completed_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_linkedin_plans_org ON linkedin_sequence_plans(org_id, campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_linkedin_enroll_due ON linkedin_enrollments(org_id, status, next_action_at)`,
    `CREATE INDEX IF NOT EXISTS idx_linkedin_actions_sender ON linkedin_actions(org_id, sender_id, kind, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_linkedin_actions_plan ON linkedin_actions(org_id, plan_id, kind, status)`,
  ];
  // Safe column add: contacts gains a first-class profile URL. Reads also
  // fall back to custom.linkedin_url for leads imported before this.
  const columns = { contacts: [["linkedin_url", "TEXT"]] };

  const contactLinkedInUrl = (contact) =>
    normalizeLinkedInUrl(contact?.linkedin_url) ||
    normalizeLinkedInUrl(parseJSON(contact?.custom, {}).linkedin_url) || null;

  async function setContactUrl(env, orgId, contact, url) {
    const custom = parseJSON(contact.custom, {});
    if (url) custom.linkedin_url = url; else delete custom.linkedin_url;
    try {
      await run(env, `UPDATE contacts SET linkedin_url=?, custom=?, updated_at=? WHERE id=? AND org_id=?`,
        url, JSON.stringify(custom), nowISO(), contact.id, orgId);
    } catch {
      // Column not migrated yet: custom JSON alone still works.
      await run(env, `UPDATE contacts SET custom=?, updated_at=? WHERE id=? AND org_id=?`,
        JSON.stringify(custom), nowISO(), contact.id, orgId);
    }
  }

  // ---- Provider settings (encrypted, write-only, org_settings) ----
  async function providerConfig(env, orgId, provider) {
    if (provider === "simulated") return { provider };
    const row = await one(env, `SELECT value_encrypted FROM org_settings WHERE org_id=? AND key=?`,
      orgId, "linkedin_provider_" + provider).catch(() => null);
    if (!row?.value_encrypted) return null;
    if (!deps.v2?.decryptText) return null;
    try { return parseJSON(await deps.v2.decryptText(row.value_encrypted, env), null); }
    catch { return null; }
  }
  async function providerStatus(env, orgId) {
    const out = [{ provider: "simulated", label: "Simulated (built in)", configured: true, live: false,
      gate: "No credentials needed. Actions are simulated inside Warmbly and nothing is sent to LinkedIn." }];
    for (const [provider, label] of [["partner", "Partner provider"], ["pinewell_reach", "Pinewell Reach"]]) {
      const cfg = await providerConfig(env, orgId, provider);
      out.push({ provider, label, configured: !!(cfg?.base_url && cfg?.api_key), live: true,
        base_url: cfg?.base_url || null, has_api_key: !!cfg?.api_key,
        has_webhook_secret: !!cfg?.webhook_secret,
        gate: provider === "partner"
          ? "Add the base URL and API key from your authorized LinkedIn outreach provider. Warmbly calls its documented API only."
          : "Add your Pinewell Reach workspace base URL and API key to run LinkedIn steps through Reach sender accounts." });
    }
    return out;
  }
  // Generic partner/Reach adapter. Documented generic endpoints:
  //   POST {base}/linkedin/connection-requests {sender_id, profile_url, note, contact}
  //   POST {base}/linkedin/messages {sender_id, profile_url, message, contact}
  //   GET  {base}/linkedin/connection-status?sender_id=&profile_url=
  // Bearer API key auth. Any non-2xx or network error fails the action;
  // there is no fallback that touches LinkedIn directly.
  async function callProvider(env, orgId, provider, action, payload) {
    const cfg = await providerConfig(env, orgId, provider);
    if (!cfg?.base_url || !cfg?.api_key) {
      return { ok: false, gated: true, error: "The " + provider + " provider is not configured. Add its base URL and API key in LinkedIn Steps settings first." };
    }
    const paths = { connect: "/linkedin/connection-requests", message: "/linkedin/messages",
      followup: "/linkedin/messages", status: "/linkedin/connection-status" };
    let url;
    try { url = new URL(String(cfg.base_url).replace(/\/+$/, "") + paths[action]); }
    catch { return { ok: false, error: "Provider base URL is not valid." }; }
    if (url.protocol !== "https:" && url.hostname !== "localhost") {
      return { ok: false, error: "Provider base URL must use https." };
    }
    if (isPrivateHost(url.hostname) && url.hostname !== "localhost") {
      return { ok: false, error: "Provider base URL must be a public address." };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const isStatus = action === "status";
      if (isStatus) {
        url.searchParams.set("sender_id", payload.sender_id || "");
        url.searchParams.set("profile_url", payload.profile_url || "");
      }
      const res = await fetchImpl(url.toString(), {
        method: isStatus ? "GET" : "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.api_key },
        body: isStatus ? undefined : JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: "Provider returned HTTP " + res.status + (data.error ? ": " + String(data.error).slice(0, 160) : "") };
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: "Provider request failed: " + String(e.message || e).slice(0, 160) };
    } finally { clearTimeout(timer); }
  }

  // ---- Views ----
  async function planView(env, plan) {
    const steps = await all(env, `SELECT * FROM linkedin_sequence_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC`, plan.org_id, plan.id);
    const counts = await one(env, `SELECT COUNT(*) AS enrolled,
      SUM(CASE WHEN status IN ('active','waiting_connection') THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied
      FROM linkedin_enrollments WHERE org_id=? AND plan_id=?`, plan.org_id, plan.id);
    return { ...plan, settings: parseJSON(plan.settings), simulated: plan.provider === "simulated",
      steps: steps.map((s) => ({ ...s, config: parseJSON(s.config) })),
      enrolled: counts?.enrolled || 0, active: counts?.active || 0, replied: counts?.replied || 0 };
  }
  async function saveSteps(env, orgId, planId, steps) {
    await run(env, `DELETE FROM linkedin_sequence_steps WHERE org_id=? AND plan_id=?`, orgId, planId);
    const t = nowISO();
    let order = 1;
    for (const s of steps) {
      await run(env, `INSERT INTO linkedin_sequence_steps (id, org_id, plan_id, step_order, kind, subject, body, delay_days, config, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        uid(), orgId, planId, order++, s.kind || s.type || "email",
        s.subject ? String(s.subject).slice(0, 300) : null,
        String(s.body ?? s.note ?? s.message ?? ""),
        Math.max(0, Number(s.delay_days ?? s.wait_days ?? 0) || 0),
        JSON.stringify(s.config || (s.campaign_step_id ? { campaign_step_id: s.campaign_step_id } : {})), t, t);
    }
  }
  async function recordAction(env, fields) {
    const id = uid();
    await run(env, `INSERT INTO linkedin_actions (id, org_id, plan_id, enrollment_id, step_id, step_order, kind, channel, contact_id, sender_id, status, provider, simulated, body, detail, error, completed_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, fields.org_id, fields.plan_id || null, fields.enrollment_id || null, fields.step_id || null,
      fields.step_order || null, fields.kind, fields.channel || "linkedin", fields.contact_id || null,
      fields.sender_id || null, fields.status, fields.provider || "simulated",
      fields.provider && fields.provider !== "simulated" ? 0 : 1,
      fields.body || null, fields.detail ? JSON.stringify(fields.detail) : null,
      fields.error || null, fields.completed_at || null, fields.created_at || nowISO());
    return id;
  }
  function renderFor(template, contact, sender) {
    return renderTemplate(String(template || ""), {
      contact: { ...contact, linkedin_url: contactLinkedInUrl(contact) || "" },
      lead: contact, sender: sender ? { name: sender.name } : {},
      seed: contact.id || contact.email, escapeHtml: false,
    });
  }

  async function recordReply(env, enrollment, body, source, at) {
    const t = at || nowISO();
    await run(env, `UPDATE linkedin_enrollments SET replied_at=?, reply_body=?, status='stopped_replied',
      stop_reason='replied', next_action_at=NULL, updated_at=? WHERE id=?`,
      t, String(body || "").slice(0, 4000), nowISO(), enrollment.id);
    await recordAction(env, { org_id: enrollment.org_id, plan_id: enrollment.plan_id,
      enrollment_id: enrollment.id, kind: "linkedin_reply", contact_id: enrollment.contact_id,
      sender_id: enrollment.sender_id, status: "received", provider: enrollment.provider,
      body: String(body || "").slice(0, 4000), detail: { source }, completed_at: t, created_at: t });
    // Surface in Unibox when the inbox table is present.
    let inboxId = null;
    try {
      const contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, enrollment.contact_id, enrollment.org_id);
      inboxId = uid();
      await run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email, from_name, subject, body, classification, is_read, direction, received_at, created_at)
        VALUES (?,?,NULL,?,?,?,?,?,?, 'unclassified', 0, 'inbound', ?, ?)`,
        inboxId, enrollment.org_id, enrollment.contact_id, enrollment.campaign_id || null,
        contact?.email || "linkedin-reply@warmbly.invalid",
        [contact?.first_name, contact?.last_name].filter(Boolean).join(" ") || null,
        "LinkedIn reply" + (enrollment.provider === "simulated" ? " (simulated)" : ""),
        String(body || ""), t, t);
    } catch { inboxId = null; }
    if (deps.logActivity) {
      try { await deps.logActivity(env, enrollment.org_id, "linkedin_reply", "campaign", enrollment.campaign_id || enrollment.plan_id, source); } catch {}
    }
    return { inbox_message_id: inboxId };
  }

  // ---- Engine ----
  async function senderFor(env, enrollment, plan) {
    const id = enrollment.sender_id || plan.sender_id;
    if (!id) return null;
    return one(env, `SELECT * FROM linkedin_senders WHERE id=? AND org_id=?`, id, enrollment.org_id);
  }
  async function capUsed(env, orgId, senderId, kinds, day) {
    if (!senderId) return 0;
    const row = await one(env, `SELECT COUNT(*) AS n FROM linkedin_actions
      WHERE org_id=? AND sender_id=? AND kind IN (${kinds.map(() => "?").join(",")})
        AND status IN ('sent','simulated_sent','accepted','pending') AND substr(created_at,1,10)=?`,
      orgId, senderId, ...kinds, day);
    return row?.n || 0;
  }
  function windowClamp(date, sender) {
    if (!sender) return date;
    return applySendingWindow(date, { windowStart: sender.window_start,
      windowEnd: sender.window_end, timezone: sender.timezone || "UTC" });
  }

  // Advance one enrollment as far as it can go at `now`. Returns a summary.
  async function advanceEnrollment(env, enrollment, now) {
    const orgId = enrollment.org_id;
    const plan = await one(env, `SELECT * FROM linkedin_sequence_plans WHERE id=? AND org_id=?`, enrollment.plan_id, orgId);
    if (!plan) return { enrollment_id: enrollment.id, result: "plan_missing" };
    if (plan.status === "paused") return { enrollment_id: enrollment.id, result: "plan_paused" };
    const settings = parseJSON(plan.settings);
    const simulation = settings.simulation || {};
    const steps = await all(env, `SELECT * FROM linkedin_sequence_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC`, orgId, plan.id);
    const contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, enrollment.contact_id, orgId);
    if (!contact) {
      await run(env, `UPDATE linkedin_enrollments SET status='stopped_error', stop_reason='contact_missing', next_action_at=NULL, updated_at=? WHERE id=?`, nowISO(), enrollment.id);
      return { enrollment_id: enrollment.id, result: "contact_missing" };
    }
    const sender = await senderFor(env, enrollment, plan);
    const fired = [];
    let current = { ...enrollment };

    const persist = async (patch) => {
      current = { ...current, ...patch };
      await run(env, `UPDATE linkedin_enrollments SET status=?, current_step_order=?, connection_status=?,
        connection_requested_at=?, connection_decided_at=?, last_action_at=?, last_message_at=?,
        next_action_at=?, stop_reason=?, updated_at=? WHERE id=?`,
        current.status, current.current_step_order, current.connection_status,
        current.connection_requested_at || null, current.connection_decided_at || null,
        current.last_action_at || null, current.last_message_at || null,
        current.next_action_at || null, current.stop_reason || null, nowISO(), current.id);
    };

    for (let guard = 0; guard < 40; guard++) {
      if (current.replied_at || String(current.status).startsWith("stopped") || current.status === "completed") break;
      // A pending simulated decision that has come due.
      if (current.connection_status === "pending" && current.connection_decided_at
          && new Date(current.connection_decided_at).getTime() <= now.getTime()
          && current._pending_outcome) {
        // handled below via settings lookup; see decidePending
      }
      const step = steps.find((s) => s.step_order >= current.current_step_order);
      if (!step) {
        await persist({ status: "completed", next_action_at: null, stop_reason: "sequence_completed" });
        fired.push({ result: "completed" });
        break;
      }
      if (current.next_action_at && new Date(current.next_action_at).getTime() > now.getTime()
          && current.status !== "waiting_connection") {
        break;
      }
      const profileUrl = contactLinkedInUrl(contact);
      const base = { org_id: orgId, plan_id: plan.id, enrollment_id: current.id, step_id: step.id,
        step_order: step.step_order, contact_id: contact.id, sender_id: sender?.id || null,
        provider: plan.provider, created_at: now.toISOString() };

      if (step.kind === "email") {
        const body = renderFor(step.body, contact, sender);
        let status = plan.provider === "simulated" ? "simulated_sent" : "handed_off";
        let detail = { subject: step.subject || "", note: "Email step in a mixed plan." };
        if (deps.enqueueEmailStep) {
          try {
            const res = await deps.enqueueEmailStep(env, { orgId, plan, step, contact, enrollment: current, body });
            status = "handed_off"; detail = { ...detail, handoff: res || true };
          } catch (e) { status = "failed"; detail = { ...detail, error: String(e.message || e).slice(0, 200) }; }
        } else if (plan.provider !== "simulated") {
          detail.note = "Recorded for the email engine. Coordinator: pass deps.enqueueEmailStep to hand off live.";
        }
        await recordAction(env, { ...base, kind: "email", channel: "email", status, body,
          detail, completed_at: now.toISOString() });
        fired.push({ step_order: step.step_order, kind: "email", status });
        const next = steps.find((s) => s.step_order > step.step_order);
        await persist({ status: "active", current_step_order: next ? next.step_order : step.step_order + 1,
          last_action_at: now.toISOString(),
          next_action_at: next ? windowClamp(new Date(now.getTime() + (Number(next.delay_days) || 0) * 86400000), sender).toISOString() : null });
        if (!next) continue;
        if (new Date(current.next_action_at).getTime() > now.getTime()) break;
        continue;
      }

      // LinkedIn steps need a profile URL.
      if (!profileUrl) {
        await recordAction(env, { ...base, kind: step.kind, status: "skipped_no_profile_url",
          error: "Lead has no LinkedIn profile URL.", completed_at: now.toISOString() });
        fired.push({ step_order: step.step_order, kind: step.kind, status: "skipped_no_profile_url" });
        await persist({ status: "stopped_no_profile_url", stop_reason: "no_linkedin_url", next_action_at: null });
        break;
      }

      if (step.kind === "linkedin_connect") {
        if (current.connection_status === "accepted") {
          const next = steps.find((s) => s.step_order > step.step_order);
          await persist({ status: "active", current_step_order: next ? next.step_order : step.step_order + 1,
            next_action_at: next ? windowClamp(new Date(now.getTime() + (Number(next.delay_days) || 0) * 86400000), sender).toISOString() : null });
          continue;
        }
        if (current.connection_status === "pending") {
          const decided = await decidePending(env, current, plan, simulation, now, sender);
          if (decided === "waiting") break;
          current = await one(env, `SELECT * FROM linkedin_enrollments WHERE id=?`, current.id);
          if (current.connection_status === "declined") break;
          continue;
        }
        // Daily connect cap per sender.
        const cap = sender ? sender.daily_connect_cap : 20;
        const used = await capUsed(env, orgId, sender?.id, ["linkedin_connect"], now.toISOString().slice(0, 10));
        if (sender && used >= cap) {
          const tomorrow = windowClamp(new Date(now.getTime() + 86400000), sender);
          await persist({ status: "active", next_action_at: tomorrow.toISOString() });
          fired.push({ step_order: step.step_order, kind: step.kind, status: "deferred_daily_cap", cap, used });
          break;
        }
        const note = renderFor(step.body, contact, sender).trim();
        if (note.length > CONNECTION_NOTE_LIMIT) {
          await recordAction(env, { ...base, kind: step.kind, status: "failed", body: note,
            error: "Connection note rendered to " + note.length + " characters, over the " + CONNECTION_NOTE_LIMIT + " character limit.",
            completed_at: now.toISOString() });
          await persist({ status: "stopped_error", stop_reason: "note_too_long", next_action_at: null });
          fired.push({ step_order: step.step_order, kind: step.kind, status: "failed_note_too_long" });
          break;
        }
        let providerResult = { ok: true, data: {} };
        if (plan.provider !== "simulated") {
          providerResult = await callProvider(env, orgId, plan.provider, "connect", {
            sender_id: sender?.provider_sender_id || sender?.id || null,
            profile_url: profileUrl, note,
            contact: { id: contact.id, email: contact.email, first_name: contact.first_name, last_name: contact.last_name, company: contact.company },
            plan_id: plan.id, enrollment_id: current.id });
        }
        if (!providerResult.ok) {
          await recordAction(env, { ...base, kind: step.kind, status: providerResult.gated ? "gated" : "failed",
            body: note, error: providerResult.error, completed_at: now.toISOString() });
          await persist({ status: providerResult.gated ? "waiting_provider" : "stopped_error",
            stop_reason: providerResult.gated ? "provider_not_configured" : "provider_error",
            next_action_at: providerResult.gated ? new Date(now.getTime() + 86400000).toISOString() : null });
          fired.push({ step_order: step.step_order, kind: step.kind, status: providerResult.gated ? "gated" : "failed" });
          break;
        }
        const outcome = plan.provider === "simulated"
          ? (simulation.connection_outcome && simulation.connection_outcome !== "deterministic"
              ? simulation.connection_outcome
              : simulatedOutcome(plan.id + ":" + contact.id))
          : (providerResult.data.connection_status || "pending");
        const acceptDelayDays = Number(simulation.accept_delay_days ?? 1);
        const decidedAt = outcome === "pending" && plan.provider === "simulated" && !simulation.connection_outcome
          ? null
          : new Date(now.getTime() + Math.max(0, acceptDelayDays) * 86400000).toISOString();
        await recordAction(env, { ...base, kind: step.kind,
          status: plan.provider === "simulated" ? "simulated_sent" : "sent", body: note,
          detail: { profile_url: profileUrl, simulated_outcome: plan.provider === "simulated" ? outcome : undefined,
            provider_response: plan.provider === "simulated" ? undefined : providerResult.data },
          completed_at: now.toISOString() });
        fired.push({ step_order: step.step_order, kind: step.kind, status: "sent", simulated: plan.provider === "simulated" });
        await persist({ status: "waiting_connection", connection_status: "pending",
          connection_requested_at: now.toISOString(), connection_decided_at: decidedAt,
          last_action_at: now.toISOString(),
          next_action_at: decidedAt || new Date(now.getTime() + 86400000).toISOString() });
        // Store the pending simulated outcome on the action detail; the
        // decide step reads it back. Immediate decisions resolve now.
        if (decidedAt && new Date(decidedAt).getTime() <= now.getTime()) {
          const decided = await decidePending(env, current, plan, simulation, now, sender, outcome);
          if (decided === "waiting") break;
          current = await one(env, `SELECT * FROM linkedin_enrollments WHERE id=?`, current.id);
          if (String(current.status).startsWith("stopped")) break;
          continue;
        }
        break;
      }

      // linkedin_message / linkedin_followup
      if (current.connection_status !== "accepted") {
        if (current.connection_status === "declined") {
          await recordAction(env, { ...base, kind: step.kind, status: "skipped_not_connected",
            error: "Connection was declined, so no message was sent.", completed_at: now.toISOString() });
          const next = steps.find((s) => s.step_order > step.step_order);
          await persist({ status: next ? "active" : "completed",
            current_step_order: next ? next.step_order : step.step_order + 1, next_action_at: null });
          fired.push({ step_order: step.step_order, kind: step.kind, status: "skipped_not_connected" });
          continue;
        }
        // Still pending: poll the provider (live) or wait for acceptance.
        if (plan.provider !== "simulated") {
          const res = await callProvider(env, orgId, plan.provider, "status", {
            sender_id: sender?.provider_sender_id || sender?.id || null, profile_url: profileUrl });
          const status = res.ok ? String(res.data.connection_status || res.data.status || "pending") : "pending";
          if (status === "accepted") {
            await persist({ connection_status: "accepted", connection_decided_at: now.toISOString(), status: "active", next_action_at: now.toISOString() });
            continue;
          }
          if (status === "declined") {
            await persist({ connection_status: "declined", connection_decided_at: now.toISOString(),
              status: "stopped_declined", stop_reason: "connection_declined", next_action_at: null });
            break;
          }
        } else if (current.connection_status === "pending") {
          const decided = await decidePending(env, current, plan, simulation, now, sender);
          if (decided === "waiting") break;
          current = await one(env, `SELECT * FROM linkedin_enrollments WHERE id=?`, current.id);
          if (String(current.status).startsWith("stopped")) break;
          continue;
        }
        await persist({ status: "waiting_connection",
          next_action_at: new Date(now.getTime() + 86400000).toISOString() });
        fired.push({ step_order: step.step_order, kind: step.kind, status: "waiting_connection" });
        break;
      }
      if (current.replied_at) {
        await persist({ status: "stopped_replied", stop_reason: "replied", next_action_at: null });
        break;
      }
      const cap = sender ? sender.daily_message_cap : 50;
      const used = await capUsed(env, orgId, sender?.id, ["linkedin_message", "linkedin_followup"], now.toISOString().slice(0, 10));
      if (sender && used >= cap) {
        const tomorrow = windowClamp(new Date(now.getTime() + 86400000), sender);
        await persist({ status: "active", next_action_at: tomorrow.toISOString() });
        fired.push({ step_order: step.step_order, kind: step.kind, status: "deferred_daily_cap", cap, used });
        break;
      }
      const message = renderFor(step.body, contact, sender).trim();
      let providerResult = { ok: true, data: {} };
      if (plan.provider !== "simulated") {
        providerResult = await callProvider(env, orgId, plan.provider, step.kind === "linkedin_followup" ? "followup" : "message", {
          sender_id: sender?.provider_sender_id || sender?.id || null,
          profile_url: profileUrl, message,
          contact: { id: contact.id, email: contact.email, first_name: contact.first_name, last_name: contact.last_name, company: contact.company },
          plan_id: plan.id, enrollment_id: current.id });
      }
      if (!providerResult.ok) {
        await recordAction(env, { ...base, kind: step.kind, status: providerResult.gated ? "gated" : "failed",
          body: message, error: providerResult.error, completed_at: now.toISOString() });
        await persist({ status: providerResult.gated ? "waiting_provider" : "stopped_error",
          stop_reason: providerResult.gated ? "provider_not_configured" : "provider_error",
          next_action_at: providerResult.gated ? new Date(now.getTime() + 86400000).toISOString() : null });
        fired.push({ step_order: step.step_order, kind: step.kind, status: providerResult.gated ? "gated" : "failed" });
        break;
      }
      await recordAction(env, { ...base, kind: step.kind,
        status: plan.provider === "simulated" ? "simulated_sent" : "sent", body: message,
        detail: { profile_url: profileUrl }, completed_at: now.toISOString() });
      fired.push({ step_order: step.step_order, kind: step.kind, status: "sent", simulated: plan.provider === "simulated" });
      const next = steps.find((s) => s.step_order > step.step_order);
      await persist({ status: "active", current_step_order: next ? next.step_order : step.step_order + 1,
        last_action_at: now.toISOString(), last_message_at: now.toISOString(),
        next_action_at: next ? windowClamp(new Date(now.getTime() + (Number(next.delay_days) || 0) * 86400000), sender).toISOString() : null });
      // Simulated reply control: reply right after a message.
      if (plan.provider === "simulated" && simulation.reply_after_message) {
        const replyBody = String(simulation.reply_body || "Thanks for reaching out. Happy to chat next week. (Simulated reply)");
        await recordReply(env, current, replyBody, "simulated_auto_reply", now.toISOString());
        fired.push({ kind: "linkedin_reply", status: "received", simulated: true });
        break;
      }
      if (!next) continue;
      if (new Date(current.next_action_at).getTime() > now.getTime()) break;
    }
    const fresh = await one(env, `SELECT * FROM linkedin_enrollments WHERE id=?`, enrollment.id);
    return { enrollment_id: enrollment.id, contact_id: enrollment.contact_id, fired,
      status: fresh?.status, connection_status: fresh?.connection_status,
      current_step_order: fresh?.current_step_order, next_action_at: fresh?.next_action_at };
  }

  // Resolve a pending simulated connection decision when it comes due.
  // Returns "waiting" when no decision is due yet.
  async function decidePending(env, enrollment, plan, simulation, now, sender, knownOutcome) {
    if (plan.provider !== "simulated") return "waiting";
    if (!enrollment.connection_decided_at
        || new Date(enrollment.connection_decided_at).getTime() > now.getTime()) return "waiting";
    let outcome = knownOutcome;
    if (!outcome) {
      const action = await one(env, `SELECT detail FROM linkedin_actions
        WHERE enrollment_id=? AND kind='linkedin_connect' ORDER BY created_at DESC LIMIT 1`, enrollment.id);
      outcome = parseJSON(action?.detail, {}).simulated_outcome
        || simulation.connection_outcome || simulatedOutcome(plan.id + ":" + enrollment.contact_id);
    }
    if (outcome === "pending") {
      await run(env, `UPDATE linkedin_enrollments SET status='waiting_connection',
        next_action_at=?, updated_at=? WHERE id=?`,
        new Date(now.getTime() + 86400000).toISOString(), nowISO(), enrollment.id);
      return "waiting";
    }
    const steps = await all(env, `SELECT * FROM linkedin_sequence_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC`, enrollment.org_id, plan.id);
    const connectStep = steps.find((s) => s.kind === "linkedin_connect");
    const next = connectStep ? steps.find((s) => s.step_order > connectStep.step_order) : null;
    await recordAction(env, { org_id: enrollment.org_id, plan_id: plan.id, enrollment_id: enrollment.id,
      step_id: connectStep?.id || null, step_order: connectStep?.step_order || null,
      kind: outcome === "accepted" ? "linkedin_connection_accepted" : "linkedin_connection_declined",
      contact_id: enrollment.contact_id, sender_id: sender?.id || enrollment.sender_id,
      status: outcome, provider: "simulated", detail: { simulated: true },
      completed_at: now.toISOString(), created_at: now.toISOString() });
    if (outcome === "accepted") {
      await run(env, `UPDATE linkedin_enrollments SET connection_status='accepted', status='active',
        current_step_order=?, next_action_at=?, updated_at=? WHERE id=?`,
        next ? next.step_order : (connectStep ? connectStep.step_order + 1 : enrollment.current_step_order),
        next ? windowClamp(new Date(now.getTime() + (Number(next.delay_days) || 0) * 86400000), sender).toISOString() : null,
        nowISO(), enrollment.id);
    } else {
      const continueOnDecline = parseJSON(connectStep?.config, {}).continue_on_decline;
      await run(env, `UPDATE linkedin_enrollments SET connection_status='declined',
        status=?, stop_reason=?, current_step_order=?, next_action_at=?, updated_at=? WHERE id=?`,
        continueOnDecline && next ? "active" : "stopped_declined",
        continueOnDecline && next ? null : "connection_declined",
        next ? next.step_order : enrollment.current_step_order,
        continueOnDecline && next ? now.toISOString() : null, nowISO(), enrollment.id);
    }
    return outcome;
  }

  async function advanceDue(env, { orgId = null, planId = null, now = new Date(), limit = 200 } = {}) {
    const rows = await all(env, `SELECT * FROM linkedin_enrollments
      WHERE status IN ('active','waiting_connection','waiting_provider')
        AND (next_action_at IS NULL OR next_action_at<=?)
        ${orgId ? "AND org_id=?" : ""} ${planId ? "AND plan_id=?" : ""}
      ORDER BY next_action_at ASC LIMIT ?`,
      now.toISOString(), ...(orgId ? [orgId] : []), ...(planId ? [planId] : []), limit);
    const results = [];
    for (const row of rows) {
      try { results.push(await advanceEnrollment(env, row, now)); }
      catch (e) { results.push({ enrollment_id: row.id, result: "error", error: String(e.message || e).slice(0, 200) }); }
    }
    return { processed: results.length, results };
  }

  async function analytics(env, orgId, planId = null) {
    const where = planId ? "AND plan_id=?" : "";
    const binds = planId ? [orgId, planId] : [orgId];
    const actions = await all(env, `SELECT kind, status, step_order, COUNT(*) AS n FROM linkedin_actions
      WHERE org_id=? ${where} GROUP BY kind, status, step_order`, ...binds);
    const enrollments = await one(env, `SELECT COUNT(*) AS enrolled,
      SUM(CASE WHEN connection_status='accepted' THEN 1 ELSE 0 END) AS accepted,
      SUM(CASE WHEN connection_status='declined' THEN 1 ELSE 0 END) AS declined,
      SUM(CASE WHEN connection_status='pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied,
      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed
      FROM linkedin_enrollments WHERE org_id=? ${where}`, ...binds);
    const count = (kinds, statuses) => actions
      .filter((a) => kinds.includes(a.kind) && statuses.includes(a.status))
      .reduce((sum, a) => sum + a.n, 0);
    const connectsSent = count(["linkedin_connect"], ["sent", "simulated_sent"]);
    const messagesSent = count(["linkedin_message"], ["sent", "simulated_sent"]);
    const followupsSent = count(["linkedin_followup"], ["sent", "simulated_sent"]);
    const accepted = enrollments?.accepted || 0;
    const replied = enrollments?.replied || 0;
    const rate = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
    const perStep = {};
    for (const a of actions) {
      const key = a.step_order || 0;
      perStep[key] = perStep[key] || { step_order: key, sent: 0, failed: 0, skipped: 0 };
      if (["sent", "simulated_sent"].includes(a.status)) perStep[key].sent += a.n;
      if (["failed", "gated"].includes(a.status)) perStep[key].failed += a.n;
      if (String(a.status).startsWith("skipped")) perStep[key].skipped += a.n;
    }
    return { plan_id: planId, enrolled: enrollments?.enrolled || 0,
      connection_requests_sent: connectsSent, connections_accepted: accepted,
      connections_declined: enrollments?.declined || 0, connections_pending: enrollments?.pending || 0,
      acceptance_rate_percent: rate(accepted, connectsSent),
      messages_sent: messagesSent, followups_sent: followupsSent,
      replies: replied, reply_rate_percent: rate(replied, messagesSent + followupsSent),
      completed: enrollments?.completed || 0,
      per_step: Object.values(perStep).sort((a, b) => a.step_order - b.step_order) };
  }

  // ---- Routes ----
  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "linkedin") return null;
    const orgId = auth?.org_id;
    if (!orgId) return null;
    const method = req.method;
    const writeDenied = () => requireWrite(auth) || requireAbility(auth, "campaigns:write");

    // Coverage report: how many leads have a usable profile URL.
    if (seg[2] === "coverage" && method === "GET") {
      const listId = url.searchParams.get("list_id");
      const campaignId = url.searchParams.get("campaign_id");
      let rows;
      if (listId) {
        rows = await all(env, `SELECT c.* FROM contacts c JOIN list_contacts lc ON lc.contact_id=c.id
          WHERE c.org_id=? AND lc.list_id=? LIMIT 20000`, orgId, listId);
      } else if (campaignId) {
        const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, campaignId, orgId);
        if (!campaign) return failCode("Campaign not found.", 404, "not_found");
        rows = campaign.list_id
          ? await all(env, `SELECT c.* FROM contacts c JOIN list_contacts lc ON lc.contact_id=c.id
              WHERE c.org_id=? AND lc.list_id=? LIMIT 20000`, orgId, campaign.list_id)
          : [];
      } else {
        rows = await all(env, `SELECT * FROM contacts WHERE org_id=? LIMIT 20000`, orgId);
      }
      const withUrl = rows.filter((c) => contactLinkedInUrl(c)).length;
      return json({ total_leads: rows.length, with_linkedin_url: withUrl,
        without_linkedin_url: rows.length - withUrl,
        coverage_percent: rows.length ? Math.round((withUrl / rows.length) * 1000) / 10 : 0,
        list_id: listId || null, campaign_id: campaignId || null });
    }

    // Set one lead URL.
    if (seg[2] === "contacts" && seg[3] && method === "PUT") {
      const denied = writeDenied(); if (denied) return denied;
      const contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!contact) return failCode("Lead not found.", 404, "not_found");
      const b = await bodyJSON(req);
      const raw = b.linkedin_url ?? b.url ?? "";
      if (raw && !normalizeLinkedInUrl(raw)) return failCode(linkedInUrlError(raw), 400, "invalid_linkedin_url");
      const normalized = raw ? normalizeLinkedInUrl(raw) : null;
      await setContactUrl(env, orgId, contact, normalized);
      return json({ contact_id: contact.id, email: contact.email, linkedin_url: normalized });
    }
    // Bulk set URLs by contact id or email.
    if (seg[2] === "contacts" && seg[3] === "bulk-urls" && method === "POST") {
      const denied = writeDenied(); if (denied) return denied;
      const b = await bodyJSON(req);
      const items = (Array.isArray(b.items) ? b.items : []).slice(0, 5000);
      let updated = 0; const errors = [];
      for (const item of items) {
        const raw = item.linkedin_url ?? item.url ?? "";
        const normalized = normalizeLinkedInUrl(raw);
        if (!normalized) { errors.push({ email: item.email || null, error: linkedInUrlError(raw) }); continue; }
        const contact = item.contact_id
          ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, item.contact_id, orgId)
          : await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, String(item.email || "").toLowerCase());
        if (!contact) { errors.push({ email: item.email || null, error: "Lead not found." }); continue; }
        await setContactUrl(env, orgId, contact, normalized);
        updated++;
      }
      return json({ updated, errors });
    }

    // Import URLs from a CSV/XLSX tabular payload (or records). Matches by
    // email, optionally creates missing leads and adds them to a list.
    if (seg[2] === "import-urls" && method === "POST") {
      const denied = writeDenied(); if (denied) return denied;
      const b = await bodyJSON(req);
      let table;
      try { table = await parseTabularPayload(b); }
      catch (e) { return failCode(String(e.message || e), 400, "invalid_file"); }
      if (!table || !table.rows?.length) {
        return failCode("No rows found. Upload a CSV or XLSX file, or paste rows with email and linkedin_url columns.", 400, "empty_import");
      }
      const { mapping, linkedin_index } = mapLinkedInColumns(table.headers, table.rows);
      if (linkedin_index < 0) {
        return failCode("No LinkedIn URL column found. Name the column linkedin_url, linkedin, or profile_url.", 400, "no_linkedin_column");
      }
      if (mapping.email === undefined) {
        return failCode("No email column found, so rows cannot be matched to leads.", 400, "no_email_column");
      }
      let listId = b.list_id || null;
      if (!listId && b.create_list_name) {
        listId = uid();
        await run(env, `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
          listId, orgId, String(b.create_list_name).slice(0, 160), "Imported with LinkedIn URLs", nowISO(), nowISO());
      }
      if (listId) {
        const list = await one(env, `SELECT id FROM lists WHERE id=? AND org_id=?`, listId, orgId);
        if (!list) return failCode("List not found.", 404, "not_found");
      }
      const createMissing = b.create_missing !== false;
      let updated = 0, created = 0, skipped = 0; const errors = [];
      for (const row of table.rows.slice(0, 10000)) {
        const email = String(row[mapping.email] || "").trim().toLowerCase();
        const rawUrl = String(row[linkedin_index] || "").trim();
        if (!email && !rawUrl) continue;
        const normalized = normalizeLinkedInUrl(rawUrl);
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { skipped++; errors.push({ email, error: "Missing or invalid email." }); continue; }
        if (!normalized) { skipped++; errors.push({ email, error: linkedInUrlError(rawUrl) }); continue; }
        let contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, email);
        if (!contact) {
          if (!createMissing) { skipped++; errors.push({ email, error: "Lead not found and create_missing is off." }); continue; }
          const id = uid(), t = nowISO();
          const cell = (field) => mapping[field] !== undefined ? String(row[mapping[field]] || "").trim() || null : null;
          await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, custom, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?, 'active', ?, ?, ?)`,
            id, orgId, email, cell("first_name"), cell("last_name"), cell("company"), cell("title"),
            JSON.stringify({ linkedin_url: normalized }), t, t);
          contact = await one(env, `SELECT * FROM contacts WHERE id=?`, id);
          created++;
        }
        await setContactUrl(env, orgId, contact, normalized);
        if (listId) {
          await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
            uid(), orgId, listId, contact.id, nowISO());
        }
        updated++;
      }
      return json({ updated, created, skipped, list_id: listId,
        mapping: { email_column: table.headers[mapping.email], linkedin_column: table.headers[linkedin_index] },
        errors: errors.slice(0, 50) });
    }

    // Senders (the LinkedIn profiles steps run from, with daily caps).
    if (seg[2] === "senders") {
      if (!seg[3] && method === "GET") {
        return json(await all(env, `SELECT * FROM linkedin_senders WHERE org_id=? ORDER BY created_at ASC`, orgId));
      }
      const denied = writeDenied(); if (denied) return denied;
      if (!seg[3] && method === "POST") {
        const b = await bodyJSON(req);
        if (!String(b.name || "").trim()) return failCode("Sender name is required.");
        if (b.linkedin_url && !normalizeLinkedInUrl(b.linkedin_url)) return failCode(linkedInUrlError(b.linkedin_url), 400, "invalid_linkedin_url");
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO linkedin_senders (id, org_id, name, linkedin_url, provider_sender_id, daily_connect_cap, daily_message_cap, window_start, window_end, timezone, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?, 'active', ?, ?)`,
          id, orgId, String(b.name).slice(0, 120),
          b.linkedin_url ? normalizeLinkedInUrl(b.linkedin_url) : null,
          b.provider_sender_id || null,
          clamp(b.daily_connect_cap, 20, 1, 200), clamp(b.daily_message_cap, 50, 1, 500),
          b.window_start || "09:00", b.window_end || "17:00", b.timezone || "UTC", t, t);
        return json(await one(env, `SELECT * FROM linkedin_senders WHERE id=?`, id), 201);
      }
      if (seg[3] && (method === "PATCH" || method === "PUT")) {
        const sender = await one(env, `SELECT * FROM linkedin_senders WHERE id=? AND org_id=?`, seg[3], orgId);
        if (!sender) return failCode("Sender not found.", 404, "not_found");
        const b = await bodyJSON(req);
        if (b.linkedin_url && !normalizeLinkedInUrl(b.linkedin_url)) return failCode(linkedInUrlError(b.linkedin_url), 400, "invalid_linkedin_url");
        await run(env, `UPDATE linkedin_senders SET name=?, linkedin_url=?, provider_sender_id=?, daily_connect_cap=?, daily_message_cap=?, window_start=?, window_end=?, timezone=?, status=?, updated_at=? WHERE id=? AND org_id=?`,
          String(b.name || sender.name).slice(0, 120),
          b.linkedin_url !== undefined ? (b.linkedin_url ? normalizeLinkedInUrl(b.linkedin_url) : null) : sender.linkedin_url,
          b.provider_sender_id !== undefined ? b.provider_sender_id : sender.provider_sender_id,
          clamp(b.daily_connect_cap, sender.daily_connect_cap, 1, 200),
          clamp(b.daily_message_cap, sender.daily_message_cap, 1, 500),
          b.window_start || sender.window_start, b.window_end || sender.window_end,
          b.timezone || sender.timezone, b.status || sender.status, nowISO(), seg[3], orgId);
        return json(await one(env, `SELECT * FROM linkedin_senders WHERE id=?`, seg[3]));
      }
      if (seg[3] && method === "DELETE") {
        await run(env, `DELETE FROM linkedin_senders WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
      return null;
    }

    // Provider settings (write-only keys, activation gates).
    if (seg[2] === "settings") {
      if (method === "GET" && !seg[3]) {
        return json({ providers: await providerStatus(env, orgId),
          note: "Simulated mode is the default and sends nothing to LinkedIn. Live mode needs an authorized partner provider or Pinewell Reach credentials." });
      }
      const provider = seg[3];
      if (!["partner", "pinewell_reach"].includes(provider)) return failCode("Unknown provider.", 404, "not_found");
      const roleDenied = requireRole(auth, ["owner", "admin"]);
      if (roleDenied) return roleDenied;
      const denied = writeDenied(); if (denied) return denied;
      if (method === "PUT" || method === "POST") {
        const b = await bodyJSON(req);
        const existing = (await providerConfig(env, orgId, provider)) || {};
        const cfg = { ...existing };
        if (b.base_url !== undefined) cfg.base_url = String(b.base_url || "").trim().replace(/\/+$/, "");
        if (b.api_key) cfg.api_key = String(b.api_key).trim();
        if (b.webhook_secret !== undefined) cfg.webhook_secret = b.webhook_secret ? String(b.webhook_secret) : null;
        if (cfg.base_url) {
          let parsed;
          try { parsed = new URL(cfg.base_url); } catch { return failCode("Base URL is not valid.", 400, "invalid_base_url"); }
          if (parsed.protocol !== "https:" && parsed.hostname !== "localhost") {
            return failCode("Base URL must use https.", 400, "invalid_base_url");
          }
        }
        if (!deps.encryptCredential) {
          return failCode("Encryption is not configured, so provider keys cannot be stored.", 503, "encryption_not_configured");
        }
        const encrypted = await deps.encryptCredential(JSON.stringify(cfg), env);
        if (!encrypted) return failCode("Encryption is not configured, so provider keys cannot be stored.", 503, "encryption_not_configured");
        await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(org_id, key) DO UPDATE SET value_encrypted=excluded.value_encrypted, value_plain=NULL, updated_at=excluded.updated_at`,
          orgId, "linkedin_provider_" + provider, encrypted, null, nowISO());
        return json({ provider, configured: !!(cfg.base_url && cfg.api_key), base_url: cfg.base_url || null, has_api_key: !!cfg.api_key });
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM org_settings WHERE org_id=? AND key=?`, orgId, "linkedin_provider_" + provider);
        return json({ deleted: true, provider });
      }
      return null;
    }

    // Note/message preview with variables and spintax rendered.
    if (seg[2] === "preview" && method === "POST") {
      const b = await bodyJSON(req);
      const contact = b.contact_id
        ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, b.contact_id, orgId)
        : { id: "preview", email: "preview@example.com", first_name: b.first_name || "Alex",
            last_name: b.last_name || "Lee", company: b.company || "Acme", title: b.title || "" };
      if (b.contact_id && !contact) return failCode("Lead not found.", 404, "not_found");
      const rendered = renderFor(b.body ?? b.note ?? "", contact, null).trim();
      const isNote = (b.kind || "linkedin_connect") === "linkedin_connect";
      return json({ rendered, length: rendered.length, limit: isNote ? CONNECTION_NOTE_LIMIT : null,
        within_limit: !isNote || rendered.length <= CONNECTION_NOTE_LIMIT });
    }

    if (seg[2] === "analytics" && method === "GET") {
      return json(await analytics(env, orgId, url.searchParams.get("plan_id") || null));
    }
    if (seg[2] === "actions" && method === "GET") {
      const planId = url.searchParams.get("plan_id");
      const rows = planId
        ? await all(env, `SELECT * FROM linkedin_actions WHERE org_id=? AND plan_id=? ORDER BY created_at DESC LIMIT 500`, orgId, planId)
        : await all(env, `SELECT * FROM linkedin_actions WHERE org_id=? ORDER BY created_at DESC LIMIT 500`, orgId);
      return json(rows.map((r) => ({ ...r, detail: parseJSON(r.detail, null), simulated: !!r.simulated })));
    }

    // Plans.
    if (seg[2] === "plans") {
      if (!seg[3] && method === "GET") {
        const campaignId = url.searchParams.get("campaign_id");
        const rows = campaignId
          ? await all(env, `SELECT * FROM linkedin_sequence_plans WHERE org_id=? AND campaign_id=? ORDER BY created_at DESC`, orgId, campaignId)
          : await all(env, `SELECT * FROM linkedin_sequence_plans WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, orgId);
        const out = [];
        for (const plan of rows) out.push(await planView(env, plan));
        return json(out);
      }
      if (seg[3] && method === "GET") {
        const plan = await one(env, `SELECT * FROM linkedin_sequence_plans WHERE id=? AND org_id=?`, seg[3], orgId);
        if (!plan) return failCode("Sequence plan not found.", 404, "not_found");
        if (!seg[4]) return json(await planView(env, plan));
        if (seg[4] === "analytics") return json(await analytics(env, orgId, plan.id));
        if (seg[4] === "enrollments") {
          const rows = await all(env, `SELECT e.*, c.email, c.first_name, c.last_name, c.company, c.linkedin_url
            FROM linkedin_enrollments e JOIN contacts c ON c.id=e.contact_id
            WHERE e.org_id=? AND e.plan_id=? ORDER BY e.created_at DESC LIMIT 1000`, orgId, plan.id);
          return json(rows.map((r) => ({ ...r, simulated: r.provider === "simulated" })));
        }
        return null;
      }
      const denied = writeDenied(); if (denied) return denied;
      if (!seg[3] && method === "POST") {
        const b = await bodyJSON(req);
        const provider = b.provider || "simulated";
        if (!LINKEDIN_PROVIDERS.includes(provider)) return failCode("Provider must be simulated, partner, or pinewell_reach.", 400, "invalid_provider");
        const stepError = validateSteps(b.steps || []);
        if (stepError) return failCode(stepError, 400, "invalid_steps");
        if (b.campaign_id) {
          const campaign = await one(env, `SELECT id FROM campaigns WHERE id=? AND org_id=?`, b.campaign_id, orgId);
          if (!campaign) return failCode("Campaign not found.", 404, "not_found");
        }
        if (b.sender_id) {
          const sender = await one(env, `SELECT id FROM linkedin_senders WHERE id=? AND org_id=?`, b.sender_id, orgId);
          if (!sender) return failCode("Sender not found.", 404, "not_found");
        }
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO linkedin_sequence_plans (id, org_id, campaign_id, name, sender_id, provider, status, settings, created_at, updated_at)
          VALUES (?,?,?,?,?,?, 'draft', ?, ?, ?)`,
          id, orgId, b.campaign_id || null, String(b.name || "LinkedIn sequence").slice(0, 160),
          b.sender_id || null, provider, JSON.stringify(b.settings || {}), t, t);
        await saveSteps(env, orgId, id, b.steps);
        return json(await planView(env, await one(env, `SELECT * FROM linkedin_sequence_plans WHERE id=?`, id)), 201);
      }
      if (!seg[3]) return null;
      const plan = await one(env, `SELECT * FROM linkedin_sequence_plans WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!plan) return failCode("Sequence plan not found.", 404, "not_found");

      if (!seg[4] && method === "GET") return json(await planView(env, plan));
      if (!seg[4] && (method === "PATCH" || method === "PUT")) {
        const b = await bodyJSON(req);
        if (b.provider && !LINKEDIN_PROVIDERS.includes(b.provider)) return failCode("Invalid provider.", 400, "invalid_provider");
        if (b.steps) {
          const stepError = validateSteps(b.steps);
          if (stepError) return failCode(stepError, 400, "invalid_steps");
        }
        await run(env, `UPDATE linkedin_sequence_plans SET name=?, campaign_id=?, sender_id=?, provider=?, status=?, settings=?, updated_at=? WHERE id=? AND org_id=?`,
          String(b.name || plan.name).slice(0, 160),
          b.campaign_id !== undefined ? b.campaign_id : plan.campaign_id,
          b.sender_id !== undefined ? b.sender_id : plan.sender_id,
          b.provider || plan.provider, b.status || plan.status,
          JSON.stringify(b.settings ?? parseJSON(plan.settings)), nowISO(), plan.id, orgId);
        if (b.steps) await saveSteps(env, orgId, plan.id, b.steps);
        return json(await planView(env, await one(env, `SELECT * FROM linkedin_sequence_plans WHERE id=?`, plan.id)));
      }
      if (!seg[4] && method === "DELETE") {
        await run(env, `DELETE FROM linkedin_sequence_steps WHERE org_id=? AND plan_id=?`, orgId, plan.id);
        await run(env, `DELETE FROM linkedin_enrollments WHERE org_id=? AND plan_id=?`, orgId, plan.id);
        await run(env, `DELETE FROM linkedin_sequence_plans WHERE id=? AND org_id=?`, plan.id, orgId);
        return json({ deleted: true });
      }
      if (seg[4] === "analytics" && method === "GET") return json(await analytics(env, orgId, plan.id));
      if (seg[4] === "enrollments" && method === "GET") {
        const rows = await all(env, `SELECT e.*, c.email, c.first_name, c.last_name, c.company, c.linkedin_url
          FROM linkedin_enrollments e JOIN contacts c ON c.id=e.contact_id
          WHERE e.org_id=? AND e.plan_id=? ORDER BY e.created_at DESC LIMIT 1000`, orgId, plan.id);
        return json(rows.map((r) => ({ ...r, simulated: r.provider === "simulated" })));
      }
      if ((seg[4] === "pause" || seg[4] === "resume") && method === "POST") {
        const status = seg[4] === "pause" ? "paused" : "active";
        await run(env, `UPDATE linkedin_sequence_plans SET status=?, updated_at=? WHERE id=? AND org_id=?`, status, nowISO(), plan.id, orgId);
        return json(await planView(env, await one(env, `SELECT * FROM linkedin_sequence_plans WHERE id=?`, plan.id)));
      }
      if (seg[4] === "launch" && method === "POST") {
        const b = await bodyJSON(req);
        // Live plans stay gated until provider credentials exist.
        if (plan.provider !== "simulated") {
          const cfg = await providerConfig(env, orgId, plan.provider);
          if (!cfg?.base_url || !cfg?.api_key) {
            return failCode("This plan uses the " + plan.provider + " provider, which is not configured yet. Add its base URL and API key in LinkedIn Steps settings, or switch the plan to simulated mode.",
              409, "provider_not_configured");
          }
        }
        let contacts = [];
        const ids = [...(b.contact_ids || []), ...(b.contact_id ? [b.contact_id] : [])].slice(0, 5000);
        for (const id of ids) {
          const c = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, id, orgId);
          if (c) contacts.push(c);
        }
        const listId = b.list_id || null;
        if (listId) {
          contacts.push(...await all(env, `SELECT c.* FROM contacts c JOIN list_contacts lc ON lc.contact_id=c.id
            WHERE c.org_id=? AND lc.list_id=? LIMIT 5000`, orgId, listId));
        }
        if (!contacts.length && plan.campaign_id) {
          const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, plan.campaign_id, orgId);
          if (campaign?.list_id) {
            contacts = await all(env, `SELECT c.* FROM contacts c JOIN list_contacts lc ON lc.contact_id=c.id
              WHERE c.org_id=? AND lc.list_id=? LIMIT 5000`, orgId, campaign.list_id);
          }
        }
        if (!contacts.length) {
          return failCode("No leads to enroll. Pass contact_ids or list_id, or attach the plan to a campaign with a list.", 400, "no_leads");
        }
        const steps = await all(env, `SELECT * FROM linkedin_sequence_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC`, orgId, plan.id);
        if (!steps.length) return failCode("This plan has no steps.", 400, "no_steps");
        const sender = plan.sender_id
          ? await one(env, `SELECT * FROM linkedin_senders WHERE id=? AND org_id=?`, plan.sender_id, orgId) : null;
        const startAt = b.start_at ? new Date(b.start_at) : new Date();
        const firstDue = windowClamp(new Date(startAt.getTime() + (Number(steps[0].delay_days) || 0) * 86400000), sender);
        let enrolled = 0, already = 0, withoutUrl = 0;
        const seen = new Set();
        for (const contact of contacts) {
          if (seen.has(contact.id)) continue;
          seen.add(contact.id);
          if (!contactLinkedInUrl(contact)) withoutUrl++;
          const existing = await one(env, `SELECT id FROM linkedin_enrollments WHERE plan_id=? AND contact_id=?`, plan.id, contact.id);
          if (existing) { already++; continue; }
          const t = nowISO();
          await run(env, `INSERT INTO linkedin_enrollments (id, org_id, plan_id, campaign_id, contact_id, sender_id, status, current_step_order, connection_status, next_action_at, provider, created_at, updated_at)
            VALUES (?,?,?,?,?,?, 'active', ?, 'none', ?, ?, ?, ?)`,
            uid(), orgId, plan.id, plan.campaign_id || null, contact.id, plan.sender_id || null,
            steps[0].step_order, firstDue.toISOString(), plan.provider, t, t);
          enrolled++;
        }
        await run(env, `UPDATE linkedin_sequence_plans SET status='active', updated_at=? WHERE id=? AND org_id=?`, nowISO(), plan.id, orgId);
        let advance = null;
        if (b.advance !== false) {
          advance = await advanceDue(env, { orgId, planId: plan.id, now: startAt });
        }
        return json({ plan_id: plan.id, provider: plan.provider, simulated: plan.provider === "simulated",
          enrolled, already_enrolled: already, leads_without_linkedin_url: withoutUrl, advance });
      }
      if (seg[4] === "advance" && method === "POST") {
        const b = await bodyJSON(req);
        // Time travel is a simulated QA control only.
        if (b.now && plan.provider !== "simulated") {
          return failCode("A custom time can only be used with simulated plans.", 400, "simulated_only");
        }
        const now = b.now ? new Date(b.now) : new Date();
        return json(await advanceDue(env, { orgId, planId: plan.id, now }));
      }
      // Simulated QA controls, clearly labelled. Simulated plans only.
      if (seg[4] === "simulate" && method === "POST") {
        if (plan.provider !== "simulated") {
          return failCode("Simulation controls only work on simulated plans.", 400, "simulated_only");
        }
        const b = await bodyJSON(req);
        const enrollment = b.enrollment_id
          ? await one(env, `SELECT * FROM linkedin_enrollments WHERE id=? AND org_id=? AND plan_id=?`, b.enrollment_id, orgId, plan.id)
          : b.contact_id
            ? await one(env, `SELECT * FROM linkedin_enrollments WHERE org_id=? AND plan_id=? AND contact_id=?`, orgId, plan.id, b.contact_id)
            : null;
        if (!enrollment) return failCode("Enrollment not found.", 404, "not_found");
        const at = b.now ? new Date(b.now) : new Date();
        const action = b.action;
        if (action === "accept" || action === "decline") {
          const steps = await all(env, `SELECT * FROM linkedin_sequence_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC`, orgId, plan.id);
          const connectStep = steps.find((s) => s.kind === "linkedin_connect");
          const next = connectStep ? steps.find((s) => s.step_order > connectStep.step_order) : null;
          const sender = await senderFor(env, enrollment, plan);
          await recordAction(env, { org_id: orgId, plan_id: plan.id, enrollment_id: enrollment.id,
            step_id: connectStep?.id || null, step_order: connectStep?.step_order || null,
            kind: action === "accept" ? "linkedin_connection_accepted" : "linkedin_connection_declined",
            contact_id: enrollment.contact_id, sender_id: enrollment.sender_id,
            status: action === "accept" ? "accepted" : "declined", provider: "simulated",
            detail: { simulated: true, source: "qa_control" },
            completed_at: at.toISOString(), created_at: at.toISOString() });
          if (action === "accept") {
            await run(env, `UPDATE linkedin_enrollments SET connection_status='accepted', connection_decided_at=?,
              status='active', current_step_order=?, next_action_at=?, updated_at=? WHERE id=?`,
              at.toISOString(), next ? next.step_order : enrollment.current_step_order,
              next ? windowClamp(new Date(at.getTime() + (Number(next.delay_days) || 0) * 86400000), sender).toISOString() : null,
              nowISO(), enrollment.id);
          } else {
            await run(env, `UPDATE linkedin_enrollments SET connection_status='declined', connection_decided_at=?,
              status='stopped_declined', stop_reason='connection_declined', next_action_at=NULL, updated_at=? WHERE id=?`,
              at.toISOString(), nowISO(), enrollment.id);
          }
        } else if (action === "reply") {
          await recordReply(env, enrollment,
            String(b.body || "Thanks for connecting. Happy to chat. (Simulated reply)"),
            "simulated_qa_control", at.toISOString());
        } else {
          return failCode("Simulation action must be accept, decline, or reply.", 400, "invalid_simulation_action");
        }
        let advance = null;
        if (b.advance !== false) advance = await advanceDue(env, { orgId, planId: plan.id, now: at });
        const fresh = await one(env, `SELECT * FROM linkedin_enrollments WHERE id=?`, enrollment.id);
        return json({ simulated: true, action, enrollment: fresh, advance });
      }
      return null;
    }
    return null;
  }

  // Partner / Pinewell Reach webhook: connection decisions and replies.
  // Authenticated by the per-workspace webhook secret from Settings.
  async function publicRoutes(req, env, url, seg) {
    if (seg[0] !== "api" || seg[1] !== "linkedin" || seg[2] !== "webhooks" || !seg[3]) return null;
    if (req.method !== "POST") return null;
    const provider = seg[3];
    if (!["partner", "pinewell_reach"].includes(provider)) return failCode("Unknown provider.", 404, "not_found");
    const b = await bodyJSON(req);
    const orgId = b.org_id || url.searchParams.get("org_id");
    if (!orgId) return failCode("org_id is required.", 400, "missing_org");
    const cfg = await providerConfig(env, orgId, provider);
    if (!cfg?.webhook_secret) return failCode("Webhook is not configured for this workspace.", 409, "webhook_not_configured");
    const presented = req.headers.get("x-warmbly-webhook-secret") || req.headers.get("x-webhook-secret") || "";
    if (presented !== cfg.webhook_secret) return failCode("Invalid webhook secret.", 401, "invalid_webhook_secret");
    let enrollment = null;
    if (b.enrollment_id) {
      enrollment = await one(env, `SELECT * FROM linkedin_enrollments WHERE id=? AND org_id=?`, b.enrollment_id, orgId);
    } else if (b.contact_id || b.email || b.profile_url) {
      const contact = b.contact_id
        ? await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, b.contact_id, orgId)
        : b.email
          ? await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, String(b.email).toLowerCase())
          : await one(env, `SELECT * FROM contacts WHERE org_id=? AND linkedin_url=?`, orgId, normalizeLinkedInUrl(b.profile_url) || "");
      if (contact) {
        enrollment = await one(env, `SELECT * FROM linkedin_enrollments WHERE org_id=? AND contact_id=?
          AND status IN ('active','waiting_connection','waiting_provider') ORDER BY created_at DESC LIMIT 1`, orgId, contact.id);
      }
    }
    if (!enrollment) return failCode("No active enrollment found for this event.", 404, "not_found");
    const event = String(b.event || b.type || "");
    const at = new Date();
    if (event === "connection_accepted" || event === "accepted") {
      const plan = await one(env, `SELECT * FROM linkedin_sequence_plans WHERE id=? AND org_id=?`, enrollment.plan_id, orgId);
      const steps = await all(env, `SELECT * FROM linkedin_sequence_steps WHERE org_id=? AND plan_id=? ORDER BY step_order ASC`, orgId, enrollment.plan_id);
      const connectStep = steps.find((s) => s.kind === "linkedin_connect");
      const next = connectStep ? steps.find((s) => s.step_order > connectStep.step_order) : null;
      await recordAction(env, { org_id: orgId, plan_id: enrollment.plan_id, enrollment_id: enrollment.id,
        kind: "linkedin_connection_accepted", contact_id: enrollment.contact_id,
        sender_id: enrollment.sender_id, status: "accepted", provider,
        detail: { source: "webhook" }, completed_at: at.toISOString(), created_at: at.toISOString() });
      await run(env, `UPDATE linkedin_enrollments SET connection_status='accepted', connection_decided_at=?,
        status='active', current_step_order=?, next_action_at=?, updated_at=? WHERE id=?`,
        at.toISOString(), next ? next.step_order : enrollment.current_step_order,
        next ? new Date(at.getTime() + (Number(next.delay_days) || 0) * 86400000).toISOString() : null,
        nowISO(), enrollment.id);
      const advance = await advanceDue(env, { orgId, planId: enrollment.plan_id, now: at });
      return json({ ok: true, event, enrollment_id: enrollment.id, advance });
    }
    if (event === "connection_declined" || event === "declined") {
      await recordAction(env, { org_id: orgId, plan_id: enrollment.plan_id, enrollment_id: enrollment.id,
        kind: "linkedin_connection_declined", contact_id: enrollment.contact_id,
        sender_id: enrollment.sender_id, status: "declined", provider,
        detail: { source: "webhook" }, completed_at: at.toISOString(), created_at: at.toISOString() });
      await run(env, `UPDATE linkedin_enrollments SET connection_status='declined', connection_decided_at=?,
        status='stopped_declined', stop_reason='connection_declined', next_action_at=NULL, updated_at=? WHERE id=?`,
        at.toISOString(), nowISO(), enrollment.id);
      return json({ ok: true, event, enrollment_id: enrollment.id });
    }
    if (event === "reply" || event === "message_received") {
      const res = await recordReply(env, enrollment, String(b.body || b.message || ""), provider + "_webhook", at.toISOString());
      return json({ ok: true, event, enrollment_id: enrollment.id, ...res });
    }
    return failCode("Unknown event. Use connection_accepted, connection_declined, or reply.", 400, "unknown_event");
  }

  async function cron(env) {
    await advanceDue(env, { now: new Date(), limit: 200 }).catch(() => {});
  }
  const hooks = {
    // An email reply also stops LinkedIn steps for that lead.
    onReply: async (env, ctx = {}) => {
      if (!ctx.org_id || !ctx.contact_id) return;
      const rows = await all(env, `SELECT * FROM linkedin_enrollments WHERE org_id=? AND contact_id=?
        AND status IN ('active','waiting_connection','waiting_provider')`, ctx.org_id, ctx.contact_id).catch(() => []);
      for (const row of rows) {
        await run(env, `UPDATE linkedin_enrollments SET status='stopped_replied', stop_reason='replied',
          replied_at=COALESCE(replied_at, ?), next_action_at=NULL, updated_at=? WHERE id=?`,
          nowISO(), nowISO(), row.id).catch(() => {});
      }
    },
  };

  const openapi = [
    ["GET", "/api/linkedin/coverage", "LinkedIn URL coverage for leads, a list, or a campaign", "LinkedIn Steps"],
    ["PUT", "/api/linkedin/contacts/{id}", "Set a lead LinkedIn profile URL", "LinkedIn Steps"],
    ["POST", "/api/linkedin/contacts/bulk-urls", "Bulk set lead LinkedIn profile URLs", "LinkedIn Steps"],
    ["POST", "/api/linkedin/import-urls", "Import LinkedIn URLs from CSV, XLSX, or records", "LinkedIn Steps"],
    ["GET", "/api/linkedin/senders", "List LinkedIn senders and daily caps", "LinkedIn Steps"],
    ["POST", "/api/linkedin/senders", "Create a LinkedIn sender", "LinkedIn Steps"],
    ["PATCH", "/api/linkedin/senders/{id}", "Update a LinkedIn sender", "LinkedIn Steps"],
    ["DELETE", "/api/linkedin/senders/{id}", "Delete a LinkedIn sender", "LinkedIn Steps"],
    ["GET", "/api/linkedin/settings", "Provider status and activation gates", "LinkedIn Steps"],
    ["PUT", "/api/linkedin/settings/{provider}", "Save partner or Pinewell Reach credentials (write-only)", "LinkedIn Steps"],
    ["DELETE", "/api/linkedin/settings/{provider}", "Remove provider credentials", "LinkedIn Steps"],
    ["POST", "/api/linkedin/preview", "Preview a rendered note or message", "LinkedIn Steps"],
    ["GET", "/api/linkedin/analytics", "LinkedIn step analytics", "LinkedIn Steps"],
    ["GET", "/api/linkedin/actions", "List LinkedIn actions", "LinkedIn Steps"],
    ["GET", "/api/linkedin/plans", "List sequence plans", "LinkedIn Steps"],
    ["POST", "/api/linkedin/plans", "Create a mixed email and LinkedIn sequence plan", "LinkedIn Steps"],
    ["GET", "/api/linkedin/plans/{id}", "Get a sequence plan", "LinkedIn Steps"],
    ["PATCH", "/api/linkedin/plans/{id}", "Update a sequence plan and steps", "LinkedIn Steps"],
    ["DELETE", "/api/linkedin/plans/{id}", "Delete a sequence plan", "LinkedIn Steps"],
    ["POST", "/api/linkedin/plans/{id}/launch", "Enroll leads and launch a plan", "LinkedIn Steps"],
    ["POST", "/api/linkedin/plans/{id}/pause", "Pause a plan", "LinkedIn Steps"],
    ["POST", "/api/linkedin/plans/{id}/resume", "Resume a plan", "LinkedIn Steps"],
    ["POST", "/api/linkedin/plans/{id}/advance", "Run due steps now (custom time for simulated plans)", "LinkedIn Steps"],
    ["POST", "/api/linkedin/plans/{id}/simulate", "Simulated QA controls: accept, decline, reply", "LinkedIn Steps"],
    ["GET", "/api/linkedin/plans/{id}/enrollments", "List plan enrollments", "LinkedIn Steps"],
    ["GET", "/api/linkedin/plans/{id}/analytics", "Plan analytics", "LinkedIn Steps"],
    ["POST", "/api/linkedin/webhooks/{provider}", "Provider webhook for connection decisions and replies", "LinkedIn Steps"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  const ui = `<script>
window._lkPlans = [];
window._lkSenders = [];
window._lkCampaigns = [];
window._lkLists = [];
function lkKindLabel(kind) {
  var labels = { email: "Email", linkedin_connect: "LinkedIn connection request",
    linkedin_message: "LinkedIn message after acceptance",
    linkedin_followup: "LinkedIn follow-up if no reply" };
  return labels[kind] || kind;
}
function lkProviderBadge(plan) {
  if (!plan || plan.provider === "simulated") return badge("Simulated", "badge-amber");
  return badge(plan.provider === "pinewell_reach" ? "Live via Pinewell Reach" : "Live via partner provider", "badge-blue");
}
function viewLinkedInSteps() {
  loading("LinkedIn Steps");
  Promise.all([
    safe(api("/api/linkedin/coverage"), {}),
    safe(api("/api/linkedin/plans"), []),
    safe(api("/api/linkedin/senders"), []),
    safe(api("/api/linkedin/settings"), {}),
    safe(api("/api/campaigns"), []),
    safe(api("/api/lists"), [])
  ]).then(function (r) {
    var coverage = r[0] || {};
    window._lkPlans = listOf(r[1]);
    window._lkSenders = listOf(r[2]);
    var settings = r[3] || {};
    window._lkCampaigns = listOf(r[4]);
    window._lkLists = listOf(r[5]);
    var planRows = window._lkPlans.map(function (plan) {
      var steps = (plan.steps || []).map(function (s) {
        return esc(s.step_order + ". " + lkKindLabel(s.kind));
      }).join("<br>");
      return '<tr><td><span class="strong">' + esc(plan.name) + "</span>"
        + '<div class="muted" style="overflow-wrap:anywhere">' + steps + "</div></td>"
        + "<td>" + lkProviderBadge(plan) + '<div class="muted">' + esc(plan.status) + "</div></td>"
        + "<td>" + (plan.enrolled || 0) + " enrolled"
        + '<div class="muted">' + (plan.active || 0) + " active, " + (plan.replied || 0) + " replied</div></td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="lkLaunch(' + q(plan.id) + ')">Launch</button>'
        + '<button class="btn-ghost btn-sm" onclick="lkEnrollments(' + q(plan.id) + "," + q(plan.name) + "," + q(plan.provider) + ')">Leads</button>'
        + '<button class="btn-ghost btn-sm" onclick="lkAnalytics(' + q(plan.id) + "," + q(plan.name) + ')">Analytics</button>'
        + '<button class="btn-ghost btn-sm" onclick="lkAdvance(' + q(plan.id) + ')">Run due steps</button>'
        + '<button class="btn-danger btn-sm" onclick="lkDeletePlan(' + q(plan.id) + "," + q(plan.name) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    var senderRows = window._lkSenders.map(function (s) {
      return '<tr><td><span class="strong">' + esc(s.name) + "</span>"
        + (s.linkedin_url ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(s.linkedin_url) + "</div>" : "")
        + "</td><td>" + (s.daily_connect_cap || 0) + " connects per day"
        + '<div class="muted">' + (s.daily_message_cap || 0) + " messages per day</div></td>"
        + '<td class="muted">' + esc(s.window_start) + " to " + esc(s.window_end) + " " + esc(s.timezone) + "</td>"
        + '<td><button class="btn-danger btn-sm" onclick="lkDeleteSender(' + q(s.id) + "," + q(s.name) + ')">Delete</button></td></tr>';
    });
    var providerRows = (settings.providers || []).map(function (p) {
      return '<tr><td><span class="strong">' + esc(p.label) + "</span>"
        + '<div class="muted" style="overflow-wrap:anywhere">' + esc(p.gate || "") + "</div></td>"
        + "<td>" + (p.configured ? badge(p.live ? "Configured" : "Ready", "badge-blue") : badge("Not configured", "badge-amber"))
        + (p.base_url ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(p.base_url) + "</div>" : "")
        + "</td>"
        + '<td><div class="row-tight">'
        + (p.live ? '<button class="btn-ghost btn-sm" onclick="lkProviderSettings(' + q(p.provider) + "," + q(p.label) + "," + q(p.base_url || "") + ')">Settings</button>' : "")
        + "</div></td></tr>";
    });
    shell(head("LinkedIn Steps",
      "Add LinkedIn steps to a sequence: send a connection request with a custom note, message once the connection is accepted, then follow up if there is no reply. Email steps can be mixed in the same plan.",
      '<button class="btn" onclick="lkNewPlan()">New sequence plan</button>'
      + '<button class="btn-ghost" onclick="lkImportUrls()">Import LinkedIn URLs</button>'
      + '<button class="btn-ghost" onclick="lkNewSender()">Add sender</button>')
      + '<div class="card"><p style="margin:0"><span class="strong">Simulated by default.</span> '
      + "Nothing is sent to LinkedIn in simulated mode. Live actions run only through an authorized partner provider or your Pinewell Reach workspace, after you add credentials below. Warmbly never scrapes LinkedIn or reuses LinkedIn sessions.</p></div>"
      + '<div class="grid">'
      + '<div class="card"><div class="muted">Leads with a LinkedIn URL</div><div class="strong" style="font-size:24px">'
      + (coverage.with_linkedin_url || 0) + " of " + (coverage.total_leads || 0) + "</div>"
      + '<div class="muted">' + (coverage.coverage_percent || 0) + "% coverage. Most lists already carry profile URLs, so import them once and reuse them in every sequence.</div></div>"
      + '<div class="card"><div class="muted">How a plan runs</div>'
      + '<div class="muted">Connection request with your note (300 characters max), then a message only after acceptance, then a follow-up after your wait if there is no reply. A reply stops the sequence and lands in Unibox.</div></div>'
      + "</div>"
      + "<h2>Sequence plans</h2>"
      + (planRows.length ? table(["Plan", "Mode", "Leads", "Actions"], planRows)
        : emptyState("No LinkedIn sequence plans yet",
          "Create a plan, add a connection request step, a message step, and a follow-up step, then launch it against a list. Start in simulated mode to see the full flow safely.",
          '<button class="btn" onclick="lkNewPlan()">New sequence plan</button>'))
      + "<h2>Senders and daily caps</h2>"
      + (senderRows.length ? table(["Sender", "Daily caps", "Sending window", "Actions"], senderRows)
        : emptyState("No senders yet",
          "Add the LinkedIn profile steps run from, with a daily connection cap, a daily message cap, and a sending window.",
          '<button class="btn" onclick="lkNewSender()">Add sender</button>'))
      + "<h2>Provider settings and activation gates</h2>"
      + table(["Provider", "Status", "Actions"], providerRows));
  }).catch(function (e) { failView("LinkedIn Steps", e); });
}
function lkStepRow(index, kind, body, delay) {
  var options = [["email", "Email"], ["linkedin_connect", "LinkedIn connection request"],
    ["linkedin_message", "LinkedIn message after acceptance"],
    ["linkedin_followup", "LinkedIn follow-up if no reply"]];
  var opts = options.map(function (o) {
    return '<option value="' + esc(o[0]) + '"' + (o[0] === kind ? " selected" : "") + ">" + esc(o[1]) + "</option>";
  }).join("");
  return '<div class="card lk-step" style="margin-bottom:12px">'
    + '<label>Step type</label><select class="lk-step-kind">' + opts + "</select>"
    + '<label>Wait before this step (days)</label><input class="lk-step-delay" type="number" min="0" max="90" step="1" value="' + esc(delay || 0) + '">'
    + '<label>Note or message text</label><textarea class="lk-step-body" rows="4" placeholder="Hi {{first_name}}, I work with {{company}} style teams...">' + esc(body || "") + "</textarea>"
    + '<p class="help">Variables like {{first_name}} and {{company}} and spintax like {Hi|Hello} are supported. Connection notes are limited to 300 characters.</p>'
    + '<button class="btn-ghost btn-sm" onclick="this.closest(\\'.lk-step\\').remove()">Remove step</button></div>';
}
function lkAddStep() {
  var box = el("lk-steps");
  if (box) box.insertAdjacentHTML("beforeend", lkStepRow(0, "linkedin_followup", "", 3));
}
function lkNewPlan() {
  var campaignOptions = '<option value="">No campaign (standalone plan)</option>'
    + window._lkCampaigns.map(function (c) {
      return '<option value="' + esc(c.id) + '">' + esc(c.name) + "</option>";
    }).join("");
  var senderOptions = '<option value="">No sender (default caps)</option>'
    + window._lkSenders.map(function (s) {
      return '<option value="' + esc(s.id) + '">' + esc(s.name) + "</option>";
    }).join("");
  openModal("New LinkedIn sequence plan",
    '<label for="lk-plan-name">Plan name</label><input id="lk-plan-name" placeholder="Founders outreach with LinkedIn steps">'
    + '<label for="lk-plan-campaign">Campaign</label><select id="lk-plan-campaign">' + campaignOptions + "</select>"
    + '<label for="lk-plan-sender">Sender</label><select id="lk-plan-sender">' + senderOptions + "</select>"
    + '<label for="lk-plan-provider">Mode</label><select id="lk-plan-provider">'
    + '<option value="simulated">Simulated (recommended first, sends nothing)</option>'
    + '<option value="partner">Live via partner provider</option>'
    + '<option value="pinewell_reach">Live via Pinewell Reach</option></select>'
    + '<label for="lk-sim-outcome">Simulated connection outcome</label><select id="lk-sim-outcome">'
    + '<option value="deterministic">Deterministic mix per lead</option>'
    + '<option value="accepted">Always accepted</option>'
    + '<option value="pending">Stays pending until you accept it</option>'
    + '<option value="declined">Always declined</option></select>'
    + '<h3>Steps</h3><div id="lk-steps">'
    + lkStepRow(1, "linkedin_connect", "Hi {{first_name}}, I help teams like {{company}} book more meetings. Open to connecting?", 0)
    + lkStepRow(2, "linkedin_message", "Thanks for connecting, {{first_name}}. Worth a short look at how we help {{company}}?", 0)
    + lkStepRow(3, "linkedin_followup", "Floating this back up, {{first_name}}. Happy to send a two minute overview if useful.", 3)
    + "</div>"
    + '<button class="btn-ghost" onclick="lkAddStep()">Add a step</button>'
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="lkCreatePlan()">Create plan</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function lkCreatePlan() {
  var steps = [];
  document.querySelectorAll(".lk-step").forEach(function (node) {
    steps.push({ kind: node.querySelector(".lk-step-kind").value,
      delay_days: Number(node.querySelector(".lk-step-delay").value || 0),
      body: node.querySelector(".lk-step-body").value });
  });
  api("/api/linkedin/plans", { method: "POST", body: {
    name: val("lk-plan-name"), campaign_id: val("lk-plan-campaign") || null,
    sender_id: val("lk-plan-sender") || null, provider: val("lk-plan-provider"),
    settings: { simulation: { connection_outcome: val("lk-sim-outcome"), accept_delay_days: 0 } },
    steps: steps } }).then(function () {
    closeForm(); toast("Sequence plan created."); render();
  }).catch(function (e) { formError(e); });
}
function lkLaunch(planId) {
  var listOptions = window._lkLists.map(function (l) {
    return '<option value="' + esc(l.id) + '">' + esc(l.name) + "</option>";
  }).join("");
  openModal("Launch sequence plan",
    '<p class="sub">Enroll every lead on a list. Leads without a LinkedIn URL are counted and their LinkedIn steps stop with a clear reason.</p>'
    + '<label for="lk-launch-list">Lead list</label><select id="lk-launch-list">'
    + '<option value="">Use the campaign list</option>' + listOptions + "</select>"
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="lkDoLaunch(' + q(planId) + ')">Launch</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>');
}
function lkDoLaunch(planId) {
  api("/api/linkedin/plans/" + planId + "/launch", { method: "POST",
    body: { list_id: val("lk-launch-list") || null } }).then(function (res) {
    closeForm();
    toast("Enrolled " + (res.enrolled || 0) + " leads"
      + (res.simulated ? " in simulated mode." : ".")
      + (res.leads_without_linkedin_url ? " " + res.leads_without_linkedin_url + " have no LinkedIn URL." : ""));
    render();
  }).catch(function (e) { formError(e); });
}
function lkAdvance(planId) {
  api("/api/linkedin/plans/" + planId + "/advance", { method: "POST", body: {} })
    .then(function (res) { toast("Ran due steps for " + (res.processed || 0) + " leads."); render(); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function lkDeletePlan(planId, name) {
  confirmModal("Delete sequence plan", "Delete " + name + " and its enrollments?", "Delete", function () {
    return api("/api/linkedin/plans/" + planId, { method: "DELETE" }).then(function () {
      toast("Plan deleted."); render();
    });
  });
}
function lkEnrollments(planId, name, provider) {
  loading("LinkedIn Steps");
  api("/api/linkedin/plans/" + planId + "/enrollments").then(function (rows) {
    var list = listOf(rows);
    var simulated = provider === "simulated";
    var bodyRows = list.map(function (e) {
      var who = [e.first_name, e.last_name].filter(Boolean).join(" ") || e.email;
      var controls = simulated
        ? '<div class="row-tight">'
          + '<button class="btn-ghost btn-sm" onclick="lkSimulate(' + q(planId) + "," + q(e.id) + "," + q("accept") + ')">Simulate accept</button>'
          + '<button class="btn-ghost btn-sm" onclick="lkSimulate(' + q(planId) + "," + q(e.id) + "," + q("decline") + ')">Simulate decline</button>'
          + '<button class="btn-ghost btn-sm" onclick="lkSimulate(' + q(planId) + "," + q(e.id) + "," + q("reply") + ')">Simulate reply</button></div>'
        : '<span class="muted">Live provider controls this lead.</span>';
      return '<tr><td><span class="strong">' + esc(who) + "</span>"
        + '<div class="muted" style="overflow-wrap:anywhere">' + esc(e.email) + "</div>"
        + (e.linkedin_url ? '<div class="muted" style="overflow-wrap:anywhere">' + esc(e.linkedin_url) + "</div>"
          : '<div class="muted">No LinkedIn URL</div>') + "</td>"
        + "<td>" + badge(e.connection_status, e.connection_status === "accepted" ? "badge-blue" : "badge-amber")
        + '<div class="muted">' + esc(e.status) + ", step " + (e.current_step_order || 1) + "</div>"
        + (e.next_action_at ? '<div class="muted">Next: ' + esc(fmtDate(e.next_action_at)) + "</div>" : "")
        + (e.replied_at ? '<div class="muted">Replied. Sequence stopped.</div>' : "") + "</td>"
        + "<td>" + controls + "</td></tr>";
    });
    shell(head(name, simulated
        ? "Simulated plan. Use the QA controls to accept a connection or send a reply and watch the next step fire."
        : "Live plan. Connection decisions and replies arrive from your provider.",
      '<button class="btn-ghost" onclick="render()">Back to LinkedIn Steps</button>')
      + (bodyRows.length ? table(["Lead", "State", simulated ? "Simulated QA controls" : "Controls"], bodyRows)
        : emptyState("No leads enrolled yet", "Launch the plan against a list to enroll leads.",
          '<button class="btn" onclick="lkLaunch(' + q(planId) + ')">Launch</button>')));
  }).catch(function (e) { failView("LinkedIn Steps", e); });
}
function lkSimulate(planId, enrollmentId, action) {
  api("/api/linkedin/plans/" + planId + "/simulate", { method: "POST",
    body: { enrollment_id: enrollmentId, action: action } }).then(function () {
    toast("Simulated " + action + " recorded.");
    lkEnrollments(planId, "Sequence leads", "simulated");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function lkAnalytics(planId, name) {
  api("/api/linkedin/plans/" + planId + "/analytics").then(function (a) {
    var rows = (a.per_step || []).map(function (s) {
      return "<tr><td>Step " + (s.step_order || 0) + "</td><td>" + (s.sent || 0) + " sent</td><td>"
        + (s.failed || 0) + " failed</td><td>" + (s.skipped || 0) + " skipped</td></tr>";
    });
    showResult("Analytics: " + name,
      '<div class="grid">'
      + '<div class="card"><div class="muted">Connection requests</div><div class="strong">' + (a.connection_requests_sent || 0) + "</div>"
      + '<div class="muted">' + (a.connections_accepted || 0) + " accepted (" + (a.acceptance_rate_percent || 0) + "%), "
      + (a.connections_pending || 0) + " pending, " + (a.connections_declined || 0) + " declined</div></div>"
      + '<div class="card"><div class="muted">Messages and follow-ups</div><div class="strong">'
      + ((a.messages_sent || 0) + (a.followups_sent || 0)) + "</div>"
      + '<div class="muted">' + (a.messages_sent || 0) + " messages, " + (a.followups_sent || 0) + " follow-ups</div></div>"
      + '<div class="card"><div class="muted">Replies</div><div class="strong">' + (a.replies || 0) + "</div>"
      + '<div class="muted">' + (a.reply_rate_percent || 0) + "% reply rate. Replies stop the sequence and appear in Unibox.</div></div>"
      + "</div>"
      + (rows.length ? table(["Step", "Sent", "Failed", "Skipped"], rows) : '<p class="muted">No actions yet.</p>'));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function lkImportUrls() {
  var listOptions = '<option value="">Do not add to a list</option>'
    + window._lkLists.map(function (l) {
      return '<option value="' + esc(l.id) + '">' + esc(l.name) + "</option>";
    }).join("");
  openModal("Import LinkedIn URLs",
    '<p class="sub">Paste CSV with email and linkedin_url columns. Columns named linkedin or profile_url also work. Missing leads are created.</p>'
    + '<label for="lk-import-list">Add to list</label><select id="lk-import-list">' + listOptions + "</select>"
    + '<label for="lk-import-new-list">Or create a list named</label><input id="lk-import-new-list" placeholder="Optional">'
    + '<label for="lk-import-csv">CSV rows</label><textarea id="lk-import-csv" rows="8" placeholder="email,first_name,company,linkedin_url"></textarea>'
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="lkDoImport()">Import</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function lkDoImport() {
  api("/api/linkedin/import-urls", { method: "POST", body: {
    csv: val("lk-import-csv"), list_id: val("lk-import-list") || null,
    create_list_name: val("lk-import-new-list") || null } }).then(function (res) {
    closeForm();
    toast("Imported LinkedIn URLs for " + (res.updated || 0) + " leads (" + (res.created || 0) + " created, " + (res.skipped || 0) + " skipped).");
    render();
  }).catch(function (e) { formError(e); });
}
function lkNewSender() {
  openForm("Add LinkedIn sender", [
    { name: "name", label: "Sender name", placeholder: "Aidan Sowa" },
    { name: "linkedin_url", label: "Sender LinkedIn profile URL", placeholder: "https://www.linkedin.com/in/name" },
    { name: "provider_sender_id", label: "Provider sender ID (optional)", help: "The sender account ID in your partner provider or Pinewell Reach workspace." },
    { name: "daily_connect_cap", label: "Daily connection request cap", type: "number", value: 20 },
    { name: "daily_message_cap", label: "Daily message cap", type: "number", value: 50 },
    { name: "window_start", label: "Sending window start", value: "09:00" },
    { name: "window_end", label: "Sending window end", value: "17:00" },
    { name: "timezone", label: "Timezone", value: "America/New_York" }
  ], function (data) {
    return api("/api/linkedin/senders", { method: "POST", body: data }).then(function () {
      toast("Sender added.");
    });
  }, "Add sender");
}
function lkDeleteSender(senderId, name) {
  confirmModal("Delete sender", "Delete sender " + name + "?", "Delete", function () {
    return api("/api/linkedin/senders/" + senderId, { method: "DELETE" }).then(function () {
      toast("Sender deleted."); render();
    });
  });
}
function lkProviderSettings(provider, label, baseUrl) {
  openForm(label + " settings", [
    { name: "base_url", label: "Base URL", value: baseUrl || "",
      placeholder: provider === "pinewell_reach" ? "https://your-reach-workspace.example.com" : "https://api.your-provider.example.com",
      help: "Warmbly calls the documented generic endpoints under this base URL. Nothing is sent to LinkedIn directly." },
    { name: "api_key", label: "API key (write-only)", type: "password",
      help: "Stored encrypted and never shown again. Leave blank to keep the saved key." },
    { name: "webhook_secret", label: "Webhook secret (optional)", type: "password",
      help: "Shared secret your provider sends with connection and reply webhooks." }
  ], function (data) {
    if (!data.api_key) delete data.api_key;
    if (!data.webhook_secret) delete data.webhook_secret;
    return api("/api/linkedin/settings/" + provider, { method: "PUT", body: data }).then(function (res) {
      toast(res.configured ? label + " is configured. Live plans can now launch." : label + " saved. Add both a base URL and an API key to go live.");
    });
  }, "Save settings");
}
registerSection("linkedin-steps", "LinkedIn Steps", viewLinkedInSteps);
</script>`;

  return { tables, columns, routes, publicRoutes, ui, openapi, cron, hooks,
    advanceDue, analytics, _internals: { advanceEnrollment, recordReply, providerConfig, callProvider } };
}
