// S31 — Call/SMS dialer (PRD P2-3, Q9: Twilio BYOK). No platform telephony:
// every call/SMS/number purchase goes through the workspace's own Twilio
// account, and only after hard consent-law gates pass (recorded opt-in,
// do-not-call list, local quiet hours). Without credentials the module is
// an honest gate, never a simulated success. Credentials are encrypted
// and write-only; they never appear in responses or logs.
import { failCode, requireWrite, requireAbility, requireRole } from "./shared.js";

export function normalizePhone(raw) {
  let s = String(raw || "").trim().replace(/[\s().-]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (!s.startsWith("+") && /^\d{10}$/.test(s)) s = "+1" + s;
  if (!s.startsWith("+") && /^1\d{10}$/.test(s)) s = "+" + s;
  return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}

// Local hour in an IANA timezone; null when the zone is unknown.
export function localHour(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" })
      .formatToParts(date);
    const h = parts.find((p) => p.type === "hour");
    return h ? Number(h.value) % 24 : null;
  } catch { return null; }
}

// Pure quiet-hours decision. The allowed window can be narrowed by the
// workspace but never widened past 08:00-21:00 local (TCPA calling hours).
export function quietHoursCheck({ at = new Date(), timeZone = "America/New_York",
  allowedStart = 8, allowedEnd = 21 } = {}) {
  const start = Math.min(21, Math.max(8, Number(allowedStart) || 8));
  const end = Math.max(start, Math.min(21, Number(allowedEnd) || 21));
  const hour = localHour(at, timeZone);
  if (hour === null) return { ok: false, code: "timezone_unknown",
    error: "The recipient timezone is not recognized, so calling hours cannot be verified." };
  if (hour < start || hour >= end) return { ok: false, code: "quiet_hours", local_hour: hour,
    error: `Outside permitted calling hours (${start}:00-${end}:00 recipient local time).` };
  return { ok: true, local_hour: hour };
}

const enc = new TextEncoder();
function b64(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}
// Twilio webhook signature: base64(HMAC-SHA1(token, url + sorted k+v pairs)).
export async function twilioSignature(url, params, authToken) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  const key = await crypto.subtle.importKey("raw", enc.encode(authToken),
    { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return b64(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
export async function verifyTwilioSignature(url, params, signature, authToken) {
  if (!signature || !authToken) return false;
  const expected = await twilioSignature(url, params, authToken);
  if (expected.length !== String(signature).length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ String(signature).charCodeAt(i);
  return diff === 0;
}

export const DEFAULT_DISPOSITIONS = [
  "interested", "meeting_booked", "callback", "not_interested", "wrong_person",
  "no_answer", "voicemail_left", "do_not_call", "closed_won", "closed_lost",
];

const TEN_DLC_GUIDANCE = [
  { step: "Register your brand", detail: "In Twilio Console, register your business as a 10DLC brand with your legal name and EIN. Sole proprietors use the sole-proprietor brand type." },
  { step: "Register a campaign", detail: "Describe the use case (for example, appointment reminders or sales follow-up), provide sample messages, and explain how recipients opt in." },
  { step: "Attach your number", detail: "Assign each sending number to the approved campaign through a Messaging Service. Unregistered US long-code SMS is filtered or blocked by carriers." },
  { step: "Record opt-in", detail: "Only text people who agreed to receive messages from you. Keep the opt-in record (source, wording, timestamp) for every number; this dialer enforces it." },
  { step: "Honor opt-outs instantly", detail: "STOP replies revoke consent and add the number to your do-not-call list here automatically. Never message an opted-out number again." },
  { step: "Mind quiet hours", detail: "Calls and texts are limited to 08:00-21:00 in the recipient's local time. This dialer blocks attempts outside that window." },
];

function parseJSON(v, fb = {}) {
  if (v && typeof v === "object") return v;
  try { return JSON.parse(v || ""); } catch { return fb; }
}
function xml(body, status = 200) {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`,
    { status, headers: { "content-type": "text/xml" } });
}
function escXml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Hard consent-law gate shared by calls, SMS and voice-agent test calls.
// deps.nowISO is the server clock; callers cannot supply their own "now".
export async function checkPhoneGuards(deps, env, orgId, rawPhone, channel, opts = {}) {
  const { one } = deps;
  const phone = normalizePhone(rawPhone);
  if (!phone) return { ok: false, code: "invalid_phone", status: 400,
    error: "Enter a valid phone number in international format, for example +14155550123." };
  const dnc = await one(env, `SELECT id FROM dnc_entries WHERE org_id=? AND phone=?`, orgId, phone)
    .catch(() => null);
  if (dnc) return { ok: false, code: "do_not_call", status: 403, phone,
    error: "This number is on your do-not-call list." };
  const consent = await one(env,
    `SELECT * FROM phone_consents WHERE org_id=? AND phone=? AND channel IN (?, 'all')
     ORDER BY updated_at DESC LIMIT 1`, orgId, phone, channel).catch(() => null);
  if (!consent || consent.status !== "granted") {
    return { ok: false, code: "consent_required", status: 403, phone,
      error: `No recorded ${channel === "sms" ? "texting" : "calling"} opt-in for this number. Record consent (source and wording) before contacting them.` };
  }
  const settings = await one(env, `SELECT * FROM dialer_settings WHERE org_id=?`, orgId).catch(() => null);
  const quiet = quietHoursCheck({
    at: new Date(deps.nowISO ? deps.nowISO() : Date.now()),
    timeZone: opts.timeZone || consent.timezone || settings?.timezone || "America/New_York",
    allowedStart: settings?.allowed_start_hour, allowedEnd: settings?.allowed_end_hour,
  });
  if (!quiet.ok) return { ...quiet, status: 403, phone };
  return { ok: true, phone, consent };
}

export function createDialer(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
  const twilioBase = deps.twilioBaseUrl || "https://api.twilio.com";

  const tables = [
    `CREATE TABLE IF NOT EXISTS dialer_settings (org_id TEXT PRIMARY KEY, account_sid TEXT, credential_encrypted TEXT, from_number TEXT, forward_to TEXT, recording_enabled INTEGER NOT NULL DEFAULT 1, voicemail_drop_enabled INTEGER NOT NULL DEFAULT 0, voicemail_message TEXT, voicemail_audio_key TEXT, timezone TEXT NOT NULL DEFAULT 'America/New_York', allowed_start_hour INTEGER NOT NULL DEFAULT 8, allowed_end_hour INTEGER NOT NULL DEFAULT 21, ten_dlc_status TEXT NOT NULL DEFAULT 'not_started', ten_dlc_brand TEXT, ten_dlc_campaign TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS phone_numbers (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, number TEXT NOT NULL, friendly_name TEXT, provider_sid TEXT, status TEXT NOT NULL DEFAULT 'active', capabilities TEXT, forward_to TEXT, is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, number))`,
    `CREATE TABLE IF NOT EXISTS phone_consents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, phone TEXT NOT NULL, contact_id TEXT, channel TEXT NOT NULL DEFAULT 'all', status TEXT NOT NULL DEFAULT 'granted', source TEXT, evidence TEXT, timezone TEXT, granted_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, phone, channel))`,
    `CREATE TABLE IF NOT EXISTS dnc_entries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, phone TEXT NOT NULL, reason TEXT, source TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, phone))`,
    `CREATE TABLE IF NOT EXISTS call_queue (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, contact_id TEXT, phone TEXT NOT NULL, name TEXT, campaign_id TEXT, status TEXT NOT NULL DEFAULT 'queued', priority INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, last_call_id TEXT, notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, contact_id TEXT, queue_id TEXT, from_number TEXT, to_number TEXT NOT NULL, direction TEXT NOT NULL DEFAULT 'outbound', status TEXT NOT NULL DEFAULT 'queued', provider_call_sid TEXT, duration_seconds INTEGER, disposition TEXT, notes TEXT, recording_key TEXT, recording_provider_sid TEXT, recording_status TEXT, transcript TEXT, transcript_status TEXT, started_at TEXT, ended_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sms_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, contact_id TEXT, from_number TEXT, to_number TEXT NOT NULL, direction TEXT NOT NULL DEFAULT 'outbound', body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', provider_sid TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS disposition_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, disposition TEXT NOT NULL, label TEXT, subsequence_campaign_id TEXT, parent_campaign_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, disposition))`,
    `CREATE INDEX IF NOT EXISTS idx_calls_org ON calls(org_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_sms_org ON sms_messages(org_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_call_queue_org ON call_queue(org_id, status, priority DESC, created_at)`,
  ];
  const columns = { contacts: [["phone", "TEXT"], ["phone_timezone", "TEXT"]] };

  async function settings(env, orgId) {
    return one(env, `SELECT * FROM dialer_settings WHERE org_id=?`, orgId).catch(() => null);
  }
  function settingsView(row) {
    if (!row) return { configured: false, gate: "Connect your own Twilio account to place calls and send texts. Nothing is sent through a shared platform account." };
    const { credential_encrypted, ...rest } = row;
    return { ...rest, configured: !!(row.account_sid && credential_encrypted),
      has_auth_token: !!credential_encrypted,
      gate: row.account_sid && credential_encrypted ? null
        : "Add your Twilio account SID and auth token to enable calling and texting." };
  }
  async function twilioCreds(env, orgId) {
    const row = await settings(env, orgId);
    if (!row?.account_sid || !row.credential_encrypted) return null;
    let token = null;
    try { token = deps.v2?.decryptText ? await deps.v2.decryptText(row.credential_encrypted, env) : null; }
    catch { token = null; }
    if (!token) return null;
    return { sid: row.account_sid, token, settings: row };
  }
  async function twilioApi(env, orgId, path, form) {
    const creds = await twilioCreds(env, orgId);
    if (!creds) return { gated: true };
    const res = await fetchImpl(`${twilioBase}/2010-04-01/Accounts/${creds.sid}${path}`, {
      method: form ? "POST" : "GET",
      headers: { authorization: "Basic " + b64(enc.encode(`${creds.sid}:${creds.token}`)),
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status,
      error: data.message || `Twilio returned HTTP ${res.status}.` };
    return { ok: true, data, creds };
  }
  function gateResponse(what) {
    return failCode(`Connect your own Twilio account (Dialer settings) before ${what}. ` +
      "Calls and texts run on your account and your numbers, never a shared platform account.",
      409, "twilio_not_configured");
  }
  async function notify(env, orgId, event, payload) {
    try { if (deps.fireWebhooks) await deps.fireWebhooks(env, orgId, event, payload); } catch {}
    try { if (deps.v2?.notifyIntegrations) await deps.v2.notifyIntegrations(env, orgId, event, payload); } catch {}
  }

  async function placeCall(env, orgId, { to, from, contactId = null, queueId = null, origin = "" }) {
    const guard = await checkPhoneGuards(deps, env, orgId, to, "call");
    if (!guard.ok) return { error: failCode(guard.error, guard.status || 403, guard.code) };
    const row = await settings(env, orgId);
    const fromNumber = normalizePhone(from || row?.from_number || "");
    if (!fromNumber) return { error: failCode("Set a caller ID number you own in Twilio first.", 409, "no_from_number") };
    const id = uid(), t = nowISO();
    await run(env, `INSERT INTO calls (id, org_id, contact_id, queue_id, from_number, to_number, direction, status, recording_status, started_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,'outbound','dialing',?,?,?,?)`,
      id, orgId, contactId, queueId, fromNumber, guard.phone,
      row?.recording_enabled ? "pending" : "disabled", t, t, t);
    const result = await twilioApi(env, orgId, "/Calls.json", {
      To: guard.phone, From: fromNumber,
      Url: `${origin}/webhooks/twilio/voice?org=${encodeURIComponent(orgId)}&outbound=1`,
      StatusCallback: `${origin}/webhooks/twilio/status?org=${encodeURIComponent(orgId)}`,
      ...(row?.recording_enabled ? { Record: "true",
        RecordingStatusCallback: `${origin}/webhooks/twilio/recording?org=${encodeURIComponent(orgId)}` } : {}),
    });
    if (result.gated) {
      await run(env, `UPDATE calls SET status='blocked', updated_at=? WHERE id=?`, nowISO(), id);
      return { error: gateResponse("placing a call"), call_id: id };
    }
    if (!result.ok) {
      await run(env, `UPDATE calls SET status='failed', notes=?, updated_at=? WHERE id=?`,
        result.error, nowISO(), id);
      return { error: failCode(result.error, 502, "twilio_error"), call_id: id };
    }
    await run(env, `UPDATE calls SET provider_call_sid=?, status=?, updated_at=? WHERE id=?`,
      result.data.sid || null, result.data.status || "queued", nowISO(), id);
    if (queueId) await run(env,
      `UPDATE call_queue SET status='calling', attempts=attempts+1, last_call_id=?, updated_at=? WHERE id=? AND org_id=?`,
      id, nowISO(), queueId, orgId);
    await notify(env, orgId, "call.started", { call_id: id, to: guard.phone, contact_id: contactId });
    return { call: await one(env, `SELECT * FROM calls WHERE id=?`, id) };
  }

  async function sendSms(env, orgId, { to, from, body, contactId = null, origin = "" }) {
    const guard = await checkPhoneGuards(deps, env, orgId, to, "sms");
    if (!guard.ok) return { error: failCode(guard.error, guard.status || 403, guard.code) };
    const text = String(body || "").trim().slice(0, 1600);
    if (!text) return { error: failCode("Write a message first.", 400, "empty_message") };
    const row = await settings(env, orgId);
    if (row && row.ten_dlc_status !== "approved" && guard.phone.startsWith("+1")) {
      return { error: failCode("US texting requires an approved 10DLC brand and campaign on your Twilio account. " +
        "Complete registration, then mark it approved in Dialer settings. See the 10DLC checklist.",
        409, "ten_dlc_not_approved") };
    }
    const fromNumber = normalizePhone(from || row?.from_number || "");
    if (!fromNumber) return { error: failCode("Set a sending number you own in Twilio first.", 409, "no_from_number") };
    const id = uid(), t = nowISO();
    await run(env, `INSERT INTO sms_messages (id, org_id, contact_id, from_number, to_number, direction, body, status, created_at, updated_at)
      VALUES (?,?,?,?,?,'outbound',?,'sending',?,?)`, id, orgId, contactId, fromNumber, guard.phone, text, t, t);
    const result = await twilioApi(env, orgId, "/Messages.json", {
      To: guard.phone, From: fromNumber, Body: text,
      StatusCallback: `${origin}/webhooks/twilio/sms-status?org=${encodeURIComponent(orgId)}`,
    });
    if (result.gated) {
      await run(env, `UPDATE sms_messages SET status='blocked', updated_at=? WHERE id=?`, nowISO(), id);
      return { error: gateResponse("sending a text"), message_id: id };
    }
    if (!result.ok) {
      await run(env, `UPDATE sms_messages SET status='failed', updated_at=? WHERE id=?`, nowISO(), id);
      return { error: failCode(result.error, 502, "twilio_error"), message_id: id };
    }
    await run(env, `UPDATE sms_messages SET provider_sid=?, status=?, updated_at=? WHERE id=?`,
      result.data.sid || null, result.data.status || "queued", nowISO(), id);
    await notify(env, orgId, "sms.sent", { message_id: id, to: guard.phone, contact_id: contactId });
    return { message: await one(env, `SELECT * FROM sms_messages WHERE id=?`, id) };
  }

  // Disposition branching: label the lead and/or enroll into a subsequence.
  async function applyDisposition(env, call, disposition, notes) {
    const t = nowISO();
    await run(env, `UPDATE calls SET disposition=?, notes=COALESCE(?, notes), status=CASE WHEN status IN ('dialing','in-progress','ringing','queued') THEN 'completed' ELSE status END, ended_at=COALESCE(ended_at, ?), updated_at=? WHERE id=? AND org_id=?`,
      disposition, notes || null, t, t, call.id, call.org_id);
    if (call.queue_id) await run(env,
      `UPDATE call_queue SET status='done', updated_at=? WHERE id=? AND org_id=?`, t, call.queue_id, call.org_id);
    const actions = [];
    if (disposition === "do_not_call") {
      await run(env, `INSERT OR IGNORE INTO dnc_entries (id, org_id, phone, reason, source, created_at)
        VALUES (?,?,?,?,?,?)`, uid(), call.org_id, call.to_number, "Asked not to be called", "call_disposition", t);
      await run(env, `UPDATE phone_consents SET status='revoked', revoked_at=?, updated_at=?
        WHERE org_id=? AND phone=?`, t, t, call.org_id, call.to_number);
      actions.push({ type: "do_not_call", phone: call.to_number });
    }
    const rule = await one(env,
      `SELECT * FROM disposition_rules WHERE org_id=? AND disposition=? AND enabled=1`,
      call.org_id, disposition).catch(() => null);
    if (rule?.label && call.contact_id) {
      try {
        await run(env, `INSERT INTO lead_labels (id, org_id, lead_id, label_name, source, note, created_at)
          VALUES (?,?,?,?,?,?,?)`, uid(), call.org_id, call.contact_id, rule.label,
          "call_disposition", `Call disposition: ${disposition}`, t);
        actions.push({ type: "label", label: rule.label });
      } catch { actions.push({ type: "label", label: rule.label, skipped: "labels_unavailable" }); }
    }
    if (rule?.subsequence_campaign_id && call.contact_id) {
      const child = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`,
        rule.subsequence_campaign_id, call.org_id).catch(() => null);
      const contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`,
        call.contact_id, call.org_id).catch(() => null);
      if (child && contact) {
        const step = await one(env,
          `SELECT * FROM campaign_steps WHERE campaign_id=? AND org_id=? ORDER BY step_order ASC LIMIT 1`,
          child.id, call.org_id).catch(() => null);
        let sendId = null;
        if (step && contact.email) {
          sendId = uid();
          const at = new Date(Date.now() + (Number(step.delay_days) || 0) * 86400000).toISOString();
          await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, created_at)
            VALUES (?,?,?,?,?,NULL,?,?,'queued',?,?,?,?)`,
            sendId, call.org_id, child.id, step.id, contact.id, contact.email,
            step.subject || "", at, uid().replace(/-/g, ""), step.step_order, t).catch(() => { sendId = null; });
        }
        try {
          await run(env, `INSERT INTO subsequence_enrollments (id, org_id, parent_campaign_id, subsequence_campaign_id, rule_id, contact_id, trigger_source, trigger_detail, status, scheduled_send_id, enrolled_at, created_at)
            VALUES (?,?,?,?,?,?, 'call_disposition', ?, 'enrolled', ?,?,?)`,
            uid(), call.org_id, rule.parent_campaign_id || child.id, child.id, null,
            contact.id, disposition, sendId, t, t);
          actions.push({ type: "subsequence", campaign_id: child.id, scheduled_send_id: sendId });
        } catch {
          actions.push({ type: "subsequence", campaign_id: child.id, skipped: "already_enrolled" });
        }
      } else actions.push({ type: "subsequence", skipped: "campaign_or_contact_missing" });
    }
    await notify(env, call.org_id, "call.disposition", { call_id: call.id, disposition, actions });
    return actions;
  }

  async function transcribe(env, call) {
    if (!call.recording_key) return { error: failCode("This call has no stored recording yet.", 409, "no_recording") };
    if (!env?.AI || typeof env.AI.run !== "function") {
      await run(env, `UPDATE calls SET transcript_status='gated', updated_at=? WHERE id=?`, nowISO(), call.id);
      return { error: failCode("Transcription needs the Workers AI binding on this deployment. The recording is stored and can be transcribed once it is enabled.", 409, "transcription_not_configured") };
    }
    let audio = null;
    if (env.BODIES_R2) { const o = await env.BODIES_R2.get(call.recording_key); if (o) audio = await o.arrayBuffer(); }
    else if (env.BODIES) audio = await env.BODIES.get(call.recording_key, "arrayBuffer");
    if (!audio) return { error: failCode("The recording audio could not be read from storage.", 502, "recording_unreadable") };
    const out = await env.AI.run(env.AI_TRANSCRIBE_MODEL || "@cf/openai/whisper",
      { audio: [...new Uint8Array(audio)] });
    const text = String(out?.text || "").trim();
    await run(env, `UPDATE calls SET transcript=?, transcript_status='done', updated_at=? WHERE id=?`,
      text, nowISO(), call.id);
    return { transcript: text };
  }

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api" || !auth?.org_id) return null;
    const orgId = auth.org_id;
    const origin = url.origin;
    const write = () => requireWrite(auth) || requireAbility(auth, "dialer:write");

    if (seg[1] === "dialer" && seg[2] === "settings") {
      if (method === "GET") return json(settingsView(await settings(env, orgId)));
      if (method === "PUT" || method === "PATCH") {
        const denied = write() || requireRole(auth, ["owner", "admin"]);
        if (denied) return denied;
        const b = await bodyJSON(req);
        const cur = await settings(env, orgId);
        const t = nowISO();
        let credential = cur?.credential_encrypted || null;
        if (b.auth_token) {
          if (!deps.encryptCredential) return failCode("Credential encryption is not available on this deployment.", 409, "encryption_unavailable");
          credential = await deps.encryptCredential(String(b.auth_token), env);
        }
        const val = (k, fb) => (b[k] === undefined || b[k] === null || b[k] === "" ? (cur?.[k] ?? fb) : b[k]);
        const fromNumber = b.from_number ? normalizePhone(b.from_number) : val("from_number", null);
        if (b.from_number && !fromNumber) return failCode("Caller ID must be a valid phone number.", 400, "invalid_phone");
        await run(env, `INSERT INTO dialer_settings (org_id, account_sid, credential_encrypted, from_number, forward_to, recording_enabled, voicemail_drop_enabled, voicemail_message, timezone, allowed_start_hour, allowed_end_hour, ten_dlc_status, ten_dlc_brand, ten_dlc_campaign, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(org_id) DO UPDATE SET account_sid=excluded.account_sid, credential_encrypted=excluded.credential_encrypted,
            from_number=excluded.from_number, forward_to=excluded.forward_to, recording_enabled=excluded.recording_enabled,
            voicemail_drop_enabled=excluded.voicemail_drop_enabled, voicemail_message=excluded.voicemail_message,
            timezone=excluded.timezone, allowed_start_hour=excluded.allowed_start_hour, allowed_end_hour=excluded.allowed_end_hour,
            ten_dlc_status=excluded.ten_dlc_status, ten_dlc_brand=excluded.ten_dlc_brand,
            ten_dlc_campaign=excluded.ten_dlc_campaign, updated_at=excluded.updated_at`,
          orgId, val("account_sid", null), credential, fromNumber,
          b.forward_to ? normalizePhone(b.forward_to) : val("forward_to", null),
          val("recording_enabled", 1) ? 1 : 0, val("voicemail_drop_enabled", 0) ? 1 : 0,
          val("voicemail_message", null), val("timezone", "America/New_York"),
          Math.min(21, Math.max(8, Number(val("allowed_start_hour", 8)) || 8)),
          Math.max(8, Math.min(21, Number(val("allowed_end_hour", 21)) || 21)),
          val("ten_dlc_status", "not_started"), val("ten_dlc_brand", null), val("ten_dlc_campaign", null),
          cur?.created_at || t, t);
        return json(settingsView(await settings(env, orgId)));
      }
      return null;
    }
    if (seg[1] === "dialer" && seg[2] === "10dlc-guidance" && method === "GET") {
      const row = await settings(env, orgId);
      return json({ status: row?.ten_dlc_status || "not_started", steps: TEN_DLC_GUIDANCE });
    }
    if (seg[1] === "dialer" && seg[2] === "stats" && method === "GET") {
      const calls = await one(env, `SELECT COUNT(*) AS total,
        SUM(CASE WHEN disposition IS NOT NULL THEN 1 ELSE 0 END) AS dispositioned,
        SUM(CASE WHEN disposition='meeting_booked' THEN 1 ELSE 0 END) AS meetings
        FROM calls WHERE org_id=?`, orgId);
      const sms = await one(env, `SELECT COUNT(*) AS total FROM sms_messages WHERE org_id=?`, orgId);
      const queued = await one(env, `SELECT COUNT(*) AS total FROM call_queue WHERE org_id=? AND status='queued'`, orgId);
      return json({ calls: calls?.total || 0, dispositioned: calls?.dispositioned || 0,
        meetings_booked: calls?.meetings || 0, sms: sms?.total || 0, queued: queued?.total || 0,
        configured: settingsView(await settings(env, orgId)).configured });
    }

    if (seg[1] === "phone-numbers") {
      if (!seg[2] && method === "GET") {
        if (url.searchParams.get("sync") === "1") {
          const res = await twilioApi(env, orgId, "/IncomingPhoneNumbers.json?PageSize=100");
          if (res.gated) return gateResponse("listing your Twilio numbers");
          if (!res.ok) return failCode(res.error, 502, "twilio_error");
          const t = nowISO();
          for (const n of res.data.incoming_phone_numbers || []) {
            await run(env, `INSERT INTO phone_numbers (id, org_id, number, friendly_name, provider_sid, capabilities, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(org_id, number) DO UPDATE SET provider_sid=excluded.provider_sid,
              friendly_name=excluded.friendly_name, capabilities=excluded.capabilities, updated_at=excluded.updated_at`,
              uid(), orgId, n.phone_number, n.friendly_name || null, n.sid || null,
              JSON.stringify(n.capabilities || {}), t, t);
          }
        }
        return json(await all(env, `SELECT * FROM phone_numbers WHERE org_id=? ORDER BY is_default DESC, number`, orgId));
      }
      const denied = write(); if (denied) return denied;
      if (seg[2] === "buy" && method === "POST") {
        const adminDenied = requireRole(auth, ["owner", "admin"]); if (adminDenied) return adminDenied;
        const b = await bodyJSON(req);
        const number = normalizePhone(b.number);
        if (!number) return failCode("Choose a valid number to buy.", 400, "invalid_phone");
        if (b.confirm_purchase !== true) {
          return failCode("Buying a number charges your Twilio account. Confirm the purchase explicitly to continue.",
            409, "purchase_confirmation_required");
        }
        const res = await twilioApi(env, orgId, "/IncomingPhoneNumbers.json", {
          PhoneNumber: number, FriendlyName: String(b.friendly_name || "Warmbly dialer").slice(0, 64),
          VoiceUrl: `${origin}/webhooks/twilio/voice?org=${encodeURIComponent(orgId)}`,
          SmsUrl: `${origin}/webhooks/twilio/sms?org=${encodeURIComponent(orgId)}`,
          StatusCallback: `${origin}/webhooks/twilio/status?org=${encodeURIComponent(orgId)}`,
        });
        if (res.gated) return gateResponse("buying a number");
        if (!res.ok) return failCode(res.error, 502, "twilio_error");
        const t = nowISO(), id = uid();
        await run(env, `INSERT INTO phone_numbers (id, org_id, number, friendly_name, provider_sid, capabilities, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(org_id, number) DO UPDATE SET provider_sid=excluded.provider_sid, updated_at=excluded.updated_at`,
          id, orgId, number, b.friendly_name || null, res.data.sid || null,
          JSON.stringify(res.data.capabilities || {}), t, t);
        return json(await one(env, `SELECT * FROM phone_numbers WHERE org_id=? AND number=?`, orgId, number), 201);
      }
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        const number = normalizePhone(b.number);
        if (!number) return failCode("Enter a valid phone number.", 400, "invalid_phone");
        const t = nowISO(), id = uid();
        await run(env, `INSERT INTO phone_numbers (id, org_id, number, friendly_name, forward_to, is_default, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(org_id, number) DO UPDATE SET friendly_name=excluded.friendly_name,
          forward_to=excluded.forward_to, is_default=excluded.is_default, updated_at=excluded.updated_at`,
          id, orgId, number, b.friendly_name || null,
          b.forward_to ? normalizePhone(b.forward_to) : null, b.is_default ? 1 : 0, t, t);
        if (b.is_default) {
          await run(env, `UPDATE phone_numbers SET is_default=0 WHERE org_id=? AND number<>?`, orgId, number);
          const cur = await settings(env, orgId);
          if (cur) await run(env, `UPDATE dialer_settings SET from_number=?, updated_at=? WHERE org_id=?`, number, t, orgId);
        }
        return json(await one(env, `SELECT * FROM phone_numbers WHERE org_id=? AND number=?`, orgId, number), 201);
      }
      if (seg[2] && method === "DELETE") {
        await run(env, `DELETE FROM phone_numbers WHERE id=? AND org_id=?`, seg[2], orgId);
        return json({ deleted: true, note: "Removed here only. Release the number in Twilio to stop its rental charge." });
      }
      return null;
    }

    if (seg[1] === "phone-consents" || seg[1] === "dnc") {
      const isDnc = seg[1] === "dnc";
      if (!seg[2] && method === "GET") {
        return json(await all(env,
          `SELECT * FROM ${isDnc ? "dnc_entries" : "phone_consents"} WHERE org_id=? ORDER BY created_at DESC LIMIT 500`, orgId));
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        const phone = normalizePhone(b.phone);
        if (!phone) return failCode("Enter a valid phone number.", 400, "invalid_phone");
        const t = nowISO();
        if (isDnc) {
          await run(env, `INSERT OR IGNORE INTO dnc_entries (id, org_id, phone, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
            uid(), orgId, phone, b.reason || "Do not contact", b.source || "manual", t);
          await run(env, `UPDATE phone_consents SET status='revoked', revoked_at=?, updated_at=? WHERE org_id=? AND phone=?`,
            t, t, orgId, phone);
          return json(await one(env, `SELECT * FROM dnc_entries WHERE org_id=? AND phone=?`, orgId, phone), 201);
        }
        if (!b.source || !b.evidence) {
          return failCode("Record where consent came from and the exact wording shown (source and evidence). Consent without a record does not count.",
            400, "consent_evidence_required");
        }
        const channel = ["call", "sms", "all"].includes(b.channel) ? b.channel : "all";
        await run(env, `INSERT INTO phone_consents (id, org_id, phone, contact_id, channel, status, source, evidence, timezone, granted_at, created_at, updated_at)
          VALUES (?,?,?,?,?,'granted',?,?,?,?,?,?)
          ON CONFLICT(org_id, phone, channel) DO UPDATE SET status='granted', source=excluded.source,
            evidence=excluded.evidence, timezone=excluded.timezone, contact_id=excluded.contact_id,
            granted_at=excluded.granted_at, revoked_at=NULL, updated_at=excluded.updated_at`,
          uid(), orgId, phone, b.contact_id || null, channel, String(b.source).slice(0, 200),
          String(b.evidence).slice(0, 1000), b.timezone || null, b.granted_at || t, t, t);
        return json(await one(env, `SELECT * FROM phone_consents WHERE org_id=? AND phone=? AND channel=?`,
          orgId, phone, channel), 201);
      }
      if (seg[2] && method === "DELETE") {
        if (isDnc) {
          const adminDenied = requireRole(auth, ["owner", "admin"]); if (adminDenied) return adminDenied;
          await run(env, `DELETE FROM dnc_entries WHERE id=? AND org_id=?`, seg[2], orgId);
        } else {
          await run(env, `UPDATE phone_consents SET status='revoked', revoked_at=?, updated_at=? WHERE id=? AND org_id=?`,
            nowISO(), nowISO(), seg[2], orgId);
        }
        return json({ ok: true });
      }
      return null;
    }

    if (seg[1] === "call-queue") {
      if (!seg[2] && method === "GET") {
        const status = url.searchParams.get("status") || "queued";
        return json(await all(env, `SELECT * FROM call_queue WHERE org_id=? AND (?='all' OR status=?)
          ORDER BY priority DESC, created_at ASC LIMIT 500`, orgId, status, status));
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        const items = Array.isArray(b.items) ? b.items : [b];
        const created = [];
        for (const item of items.slice(0, 500)) {
          let phone = normalizePhone(item.phone);
          let name = item.name || null;
          if (!phone && item.contact_id) {
            const c = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, item.contact_id, orgId).catch(() => null);
            phone = normalizePhone(c?.phone);
            name = name || [c?.first_name, c?.last_name].filter(Boolean).join(" ") || c?.email;
          }
          if (!phone) continue;
          const id = uid(), t = nowISO();
          await run(env, `INSERT INTO call_queue (id, org_id, contact_id, phone, name, campaign_id, priority, notes, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`, id, orgId, item.contact_id || null, phone, name,
            item.campaign_id || b.campaign_id || null, Number(item.priority) || 0, item.notes || null, t, t);
          created.push(await one(env, `SELECT * FROM call_queue WHERE id=?`, id));
        }
        if (!created.length) return failCode("Add at least one valid phone number to the queue.", 400, "no_valid_numbers");
        return json(created, 201);
      }
      if (seg[2] === "next" && method === "GET") {
        return json(await one(env, `SELECT * FROM call_queue WHERE org_id=? AND status='queued'
          ORDER BY priority DESC, created_at ASC LIMIT 1`, orgId));
      }
      if (seg[2]) {
        const item = await one(env, `SELECT * FROM call_queue WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!item) return failCode("Queue item not found.", 404, "not_found");
        if (seg[3] === "call" && method === "POST") {
          const b = await bodyJSON(req);
          const res = await placeCall(env, orgId, { to: item.phone, from: b.from,
            contactId: item.contact_id, queueId: item.id, origin });
          return res.error || json(res.call, 201);
        }
        if (seg[3] === "skip" && method === "POST") {
          await run(env, `UPDATE call_queue SET status='skipped', updated_at=? WHERE id=? AND org_id=?`,
            nowISO(), item.id, orgId);
          return json({ skipped: true });
        }
        if (!seg[3] && method === "DELETE") {
          await run(env, `DELETE FROM call_queue WHERE id=? AND org_id=?`, item.id, orgId);
          return json({ deleted: true });
        }
      }
      return null;
    }

    if (seg[1] === "calls") {
      if (!seg[2] && method === "GET") {
        return json(await all(env, `SELECT * FROM calls WHERE org_id=? ORDER BY created_at DESC LIMIT 500`, orgId));
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        let to = b.to || b.phone;
        if (!to && b.contact_id) {
          const c = await one(env, `SELECT phone FROM contacts WHERE id=? AND org_id=?`, b.contact_id, orgId).catch(() => null);
          to = c?.phone;
        }
        const res = await placeCall(env, orgId, { to, from: b.from,
          contactId: b.contact_id || null, queueId: b.queue_id || null, origin });
        return res.error || json(res.call, 201);
      }
      if (seg[2]) {
        const call = await one(env, `SELECT * FROM calls WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!call) return failCode("Call not found.", 404, "not_found");
        if (!seg[3] && method === "GET") return json(call);
        if (seg[3] === "disposition" && method === "POST") {
          const b = await bodyJSON(req);
          const disposition = String(b.disposition || "").trim().toLowerCase().replace(/\s+/g, "_");
          if (!disposition) return failCode("Choose a disposition.", 400, "missing_disposition");
          const actions = await applyDisposition(env, call, disposition, b.notes);
          return json({ call: await one(env, `SELECT * FROM calls WHERE id=?`, call.id), actions });
        }
        if (seg[3] === "transcribe" && method === "POST") {
          const res = await transcribe(env, call);
          return res.error || json(res);
        }
        if (seg[3] === "voicemail-drop" && method === "POST") {
          const row = await settings(env, orgId);
          if (!row?.voicemail_drop_enabled || !(row.voicemail_message || row.voicemail_audio_key)) {
            return failCode("Enable voicemail drop and set a message in Dialer settings first.", 409, "voicemail_drop_not_configured");
          }
          if (!call.provider_call_sid) return failCode("This call is not live on Twilio.", 409, "call_not_live");
          const res = await twilioApi(env, orgId, `/Calls/${call.provider_call_sid}.json`, {
            Url: `${origin}/webhooks/twilio/voicemail?org=${encodeURIComponent(orgId)}`, Method: "POST",
          });
          if (res.gated) return gateResponse("dropping a voicemail");
          if (!res.ok) return failCode(res.error, 502, "twilio_error");
          await run(env, `UPDATE calls SET disposition=COALESCE(disposition,'voicemail_left'), updated_at=? WHERE id=?`,
            nowISO(), call.id);
          return json({ dropped: true, call_id: call.id });
        }
      }
      return null;
    }

    if (seg[1] === "sms") {
      if (!seg[2] && method === "GET") {
        return json(await all(env, `SELECT * FROM sms_messages WHERE org_id=? ORDER BY created_at DESC LIMIT 500`, orgId));
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        const res = await sendSms(env, orgId, { to: b.to || b.phone, from: b.from, body: b.body,
          contactId: b.contact_id || null, origin });
        return res.error || json(res.message, 201);
      }
      return null;
    }

    if (seg[1] === "dispositions") {
      if (!seg[2] && method === "GET") {
        const rules = await all(env, `SELECT * FROM disposition_rules WHERE org_id=? ORDER BY disposition`, orgId);
        return json({ dispositions: DEFAULT_DISPOSITIONS, rules });
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        const disposition = String(b.disposition || "").trim().toLowerCase().replace(/\s+/g, "_");
        if (!disposition) return failCode("Name the disposition.", 400, "missing_disposition");
        const t = nowISO();
        await run(env, `INSERT INTO disposition_rules (id, org_id, disposition, label, subsequence_campaign_id, parent_campaign_id, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT(org_id, disposition) DO UPDATE SET label=excluded.label,
            subsequence_campaign_id=excluded.subsequence_campaign_id,
            parent_campaign_id=excluded.parent_campaign_id, enabled=excluded.enabled, updated_at=excluded.updated_at`,
          uid(), orgId, disposition, b.label || null, b.subsequence_campaign_id || null,
          b.parent_campaign_id || null, b.enabled === false ? 0 : 1, t, t);
        return json(await one(env, `SELECT * FROM disposition_rules WHERE org_id=? AND disposition=?`, orgId, disposition), 201);
      }
      if (seg[2] && method === "DELETE") {
        await run(env, `DELETE FROM disposition_rules WHERE id=? AND org_id=?`, seg[2], orgId);
        return json({ deleted: true });
      }
      return null;
    }
    return null;
  }

  // Twilio webhooks. Signature is verified against the workspace's own
  // auth token before anything is trusted or stored.
  async function publicRoutes(req, env, url, seg) {
    if (seg[0] !== "webhooks" || seg[1] !== "twilio" || !seg[2]) return null;
    if (req.method !== "POST") return failCode("Method not allowed.", 405, "method_not_allowed");
    const form = await req.formData().catch(() => null);
    const params = {};
    if (form) for (const [k, v] of form.entries()) params[k] = String(v);
    let orgId = url.searchParams.get("org");
    if (!orgId && params.To) {
      const num = await one(env, `SELECT org_id FROM phone_numbers WHERE number=?`, normalizePhone(params.To) || params.To).catch(() => null);
      orgId = num?.org_id;
    }
    if (!orgId) return failCode("Unknown workspace.", 404, "not_found");
    const creds = await twilioCreds(env, orgId);
    if (!creds) return failCode("Telephony is not configured for this workspace.", 403, "twilio_not_configured");
    const signature = req.headers.get("x-twilio-signature");
    const valid = await verifyTwilioSignature(url.toString(), params, signature, creds.token);
    if (!valid) return failCode("Invalid webhook signature.", 403, "invalid_signature");
    const row = creds.settings;
    const t = nowISO();

    if (seg[2] === "voice") {
      if (url.searchParams.get("outbound") === "1") {
        // Click-to-call bridge: connect the agent leg to the recipient.
        const call = params.CallSid
          ? await one(env, `SELECT * FROM calls WHERE org_id=? AND provider_call_sid=?`, orgId, params.CallSid).catch(() => null)
          : null;
        const dialTo = call?.to_number || params.To;
        return xml(`<Response><Dial callerId="${escXml(call?.from_number || row.from_number || "")}" record="${row.recording_enabled ? "record-from-answer" : "do-not-record"}"><Number>${escXml(dialTo)}</Number></Dial></Response>`);
      }
      const from = normalizePhone(params.From) || params.From || "";
      const id = uid();
      await run(env, `INSERT INTO calls (id, org_id, from_number, to_number, direction, status, provider_call_sid, started_at, created_at, updated_at)
        VALUES (?,?,?,?, 'inbound','ringing',?,?,?,?)`,
        id, orgId, from, normalizePhone(params.To) || params.To || "", params.CallSid || null, t, t, t);
      await notify(env, orgId, "call.inbound", { call_id: id, from });
      const num = params.To ? await one(env, `SELECT forward_to FROM phone_numbers WHERE org_id=? AND number=?`,
        orgId, normalizePhone(params.To) || params.To).catch(() => null) : null;
      const forward = num?.forward_to || row.forward_to;
      if (forward) return xml(`<Response><Dial>${escXml(forward)}</Dial></Response>`);
      return xml(`<Response><Say>Thanks for calling. Please leave a message after the tone.</Say><Record maxLength="120" recordingStatusCallback="${escXml(url.origin)}/webhooks/twilio/recording?org=${encodeURIComponent(orgId)}"/></Response>`);
    }
    if (seg[2] === "voicemail") {
      if (row.voicemail_audio_key) {
        return xml(`<Response><Play>${escXml(url.origin)}/webhooks/twilio/voicemail-audio?org=${encodeURIComponent(orgId)}</Play><Hangup/></Response>`);
      }
      return xml(`<Response><Say>${escXml(row.voicemail_message || "Hello, please call us back.")}</Say><Hangup/></Response>`);
    }
    if (seg[2] === "status") {
      if (params.CallSid) {
        await run(env, `UPDATE calls SET status=?, duration_seconds=COALESCE(?, duration_seconds),
          ended_at=CASE WHEN ? IN ('completed','failed','busy','no-answer','canceled') THEN ? ELSE ended_at END,
          updated_at=? WHERE org_id=? AND provider_call_sid=?`,
          params.CallStatus || "unknown",
          params.CallDuration ? Number(params.CallDuration) : null,
          params.CallStatus || "", t, t, orgId, params.CallSid);
      }
      return xml("<Response/>");
    }
    if (seg[2] === "recording") {
      const call = params.CallSid
        ? await one(env, `SELECT * FROM calls WHERE org_id=? AND provider_call_sid=?`, orgId, params.CallSid).catch(() => null)
        : null;
      if (call && params.RecordingUrl) {
        const key = `recordings/${orgId}/${call.id}`;
        let stored = false;
        try {
          const media = await fetchImpl(params.RecordingUrl + ".mp3", {
            headers: { authorization: "Basic " + b64(enc.encode(`${creds.sid}:${creds.token}`)) } });
          if (media.ok) {
            const bytes = await media.arrayBuffer();
            if (env.BODIES_R2) { await env.BODIES_R2.put(key, bytes, { httpMetadata: { contentType: "audio/mpeg" } }); stored = true; }
            else if (env.BODIES) { await env.BODIES.put(key, bytes, { metadata: { contentType: "audio/mpeg" } }); stored = true; }
          }
        } catch { stored = false; }
        await run(env, `UPDATE calls SET recording_key=?, recording_provider_sid=?, recording_status=?, duration_seconds=COALESCE(duration_seconds, ?), updated_at=? WHERE id=?`,
          stored ? key : null, params.RecordingSid || null, stored ? "stored" : "pending_fetch",
          params.RecordingDuration ? Number(params.RecordingDuration) : null, t, call.id);
        await notify(env, orgId, "call.recording_ready", { call_id: call.id, stored });
      }
      return xml("<Response/>");
    }
    if (seg[2] === "sms") {
      const from = normalizePhone(params.From) || params.From || "";
      const body = String(params.Body || "").slice(0, 1600);
      const id = uid();
      await run(env, `INSERT INTO sms_messages (id, org_id, from_number, to_number, direction, body, status, provider_sid, created_at, updated_at)
        VALUES (?,?,?,?, 'inbound',?,'received',?,?,?)`,
        id, orgId, from, normalizePhone(params.To) || params.To || "", body, params.MessageSid || null, t, t);
      const keyword = body.trim().toUpperCase();
      if (["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"].includes(keyword) && normalizePhone(from)) {
        await run(env, `INSERT OR IGNORE INTO dnc_entries (id, org_id, phone, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
          uid(), orgId, from, "Texted STOP", "sms_stop", t);
        await run(env, `UPDATE phone_consents SET status='revoked', revoked_at=?, updated_at=? WHERE org_id=? AND phone=?`,
          t, t, orgId, from);
      } else if (["START", "UNSTOP"].includes(keyword) && normalizePhone(from)) {
        await run(env, `INSERT INTO phone_consents (id, org_id, phone, channel, status, source, evidence, granted_at, created_at, updated_at)
          VALUES (?,?,?,'sms','granted','sms_start','Recipient texted START',?,?,?)
          ON CONFLICT(org_id, phone, channel) DO UPDATE SET status='granted', source='sms_start',
            evidence='Recipient texted START', granted_at=excluded.granted_at, revoked_at=NULL, updated_at=excluded.updated_at`,
          uid(), orgId, from, t, t, t);
        await run(env, `DELETE FROM dnc_entries WHERE org_id=? AND phone=? AND source='sms_stop'`, orgId, from);
      }
      await notify(env, orgId, "sms.received", { message_id: id, from });
      return xml("<Response/>");
    }
    if (seg[2] === "sms-status") {
      if (params.MessageSid) {
        await run(env, `UPDATE sms_messages SET status=?, updated_at=? WHERE org_id=? AND provider_sid=?`,
          params.MessageStatus || "unknown", t, orgId, params.MessageSid);
      }
      return xml("<Response/>");
    }
    return null;
  }

  async function cron() { /* Queue and consent state are event-driven; nothing to sweep. */ }
  async function queue(env, msg) {
    if (msg?.type !== "dialer_transcribe" || !msg.call_id || !msg.org_id) return false;
    const call = await one(env, `SELECT * FROM calls WHERE id=? AND org_id=?`, msg.call_id, msg.org_id).catch(() => null);
    if (call) await transcribe(env, call).catch(() => {});
    return true;
  }

  const openapi = [
    ["GET", "/api/dialer/settings", "Twilio BYOK settings (token write-only)", "Dialer"],
    ["PUT", "/api/dialer/settings", "Save Twilio BYOK settings", "Dialer"],
    ["GET", "/api/dialer/10dlc-guidance", "10DLC registration checklist", "Dialer"],
    ["GET", "/api/dialer/stats", "Dialer activity summary", "Dialer"],
    ["GET", "/api/phone-numbers", "List numbers (sync=1 pulls from Twilio)", "Dialer"],
    ["POST", "/api/phone-numbers", "Register a number you own", "Dialer"],
    ["POST", "/api/phone-numbers/buy", "Buy a number on your Twilio account (explicit confirmation)", "Dialer"],
    ["DELETE", "/api/phone-numbers/{id}", "Remove a number from the workspace", "Dialer"],
    ["GET", "/api/phone-consents", "List recorded opt-ins", "Dialer"],
    ["POST", "/api/phone-consents", "Record an opt-in with source and evidence", "Dialer"],
    ["DELETE", "/api/phone-consents/{id}", "Revoke an opt-in", "Dialer"],
    ["GET", "/api/dnc", "List do-not-call entries", "Dialer"],
    ["POST", "/api/dnc", "Add a number to do-not-call", "Dialer"],
    ["DELETE", "/api/dnc/{id}", "Remove a do-not-call entry (admin)", "Dialer"],
    ["GET", "/api/call-queue", "List the call queue", "Dialer"],
    ["POST", "/api/call-queue", "Add people to the call queue", "Dialer"],
    ["POST", "/api/call-queue/{id}/call", "Call the next queued person", "Dialer"],
    ["POST", "/api/call-queue/{id}/skip", "Skip a queued person", "Dialer"],
    ["GET", "/api/calls", "List calls with recordings and transcripts", "Dialer"],
    ["POST", "/api/calls", "Click-to-call (consent, DNC and quiet-hours gated)", "Dialer"],
    ["POST", "/api/calls/{id}/disposition", "Record a disposition and run its branching", "Dialer"],
    ["POST", "/api/calls/{id}/transcribe", "Transcribe a recording with Workers AI", "Dialer"],
    ["POST", "/api/calls/{id}/voicemail-drop", "Drop the configured voicemail on a live call", "Dialer"],
    ["GET", "/api/sms", "List text messages", "Dialer"],
    ["POST", "/api/sms", "Send a text (consent, DNC, quiet-hours and 10DLC gated)", "Dialer"],
    ["GET", "/api/dispositions", "Dispositions and branching rules", "Dialer"],
    ["POST", "/api/dispositions", "Set a disposition branching rule", "Dialer"],
    ["POST", "/webhooks/twilio/voice", "Twilio voice webhook (signed)", "Dialer"],
    ["POST", "/webhooks/twilio/status", "Twilio call status webhook (signed)", "Dialer"],
    ["POST", "/webhooks/twilio/recording", "Twilio recording webhook (signed)", "Dialer"],
    ["POST", "/webhooks/twilio/sms", "Twilio inbound SMS webhook (signed)", "Dialer"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  const ui = `<script>
window.registerSection("dialer", "Dialer", function () {
  shell(head("Dialer", "Call and text from your own Twilio account. Every attempt checks recorded opt-in, your do-not-call list, and recipient quiet hours first."));
  Promise.all([
    api("/api/dialer/settings"), api("/api/dialer/stats"),
    api("/api/call-queue?status=all"), api("/api/calls"), api("/api/sms"),
    api("/api/phone-numbers"), api("/api/dialer/10dlc-guidance")
  ]).then(function (r) {
    var s = r[0], stats = r[1], queue = r[2] || [], calls = r[3] || [], sms = r[4] || [], numbers = r[5] || [], guide = r[6];
    var statusCard = s.configured
      ? '<div class="card"><div class="stat-label">Twilio</div><div class="stat-value">Connected</div><div class="stat-note">Caller ID ' + esc(s.from_number || "not set") + " · 10DLC " + esc(String(s.ten_dlc_status || "not_started").replace(/_/g, " ")) + '</div></div>'
      : '<div class="error">' + esc(s.gate || "Connect your own Twilio account to enable calling and texting.") + "</div>";
    var queueRows = queue.map(function (q) {
      return "<tr><td>" + esc(q.name || q.phone) + '<div class="muted">' + esc(q.phone) + "</div></td><td>" + badge(q.status) + "</td><td>" + esc(q.attempts) + '</td><td><button class="btn-ghost" onclick="dialerQueueCall(\\'' + q.id + '\\')">Call</button> <button class="btn-ghost" onclick="dialerQueueSkip(\\'' + q.id + '\\')">Skip</button></td></tr>';
    });
    var callRows = calls.slice(0, 50).map(function (c) {
      return "<tr><td>" + esc(c.direction === "inbound" ? c.from_number : c.to_number) + '<div class="muted">' + esc(c.direction) + " · " + fmtDate(c.created_at) + "</div></td><td>" + badge(c.status) + "</td><td>" + esc(c.disposition ? String(c.disposition).replace(/_/g, " ") : "—") + '</td><td><button class="btn-ghost" onclick="dialerDisposition(\\'' + c.id + '\\')">Disposition</button></td></tr>';
    });
    var smsRows = sms.slice(0, 50).map(function (m) {
      return "<tr><td>" + esc(m.direction === "inbound" ? m.from_number : m.to_number) + '<div class="muted">' + esc(m.direction) + " · " + fmtDate(m.created_at) + "</div></td><td>" + esc(m.body) + "</td><td>" + badge(m.status) + "</td></tr>";
    });
    var numberRows = numbers.map(function (n) {
      return "<tr><td>" + esc(n.number) + "</td><td>" + esc(n.friendly_name || "") + "</td><td>" + (n.is_default ? badge("default", "ok") : "") + "</td></tr>";
    });
    var guideRows = (guide.steps || []).map(function (g) {
      return "<tr><td>" + esc(g.step) + "</td><td>" + esc(g.detail) + "</td></tr>";
    });
    shell(head("Dialer", "Call and text from your own Twilio account. Every attempt checks recorded opt-in, your do-not-call list, and recipient quiet hours first.",
      '<button class="btn" onclick="dialerConfigure()">Twilio settings</button> <button class="btn-ghost" onclick="dialerConsent()">Record opt-in</button> <button class="btn-ghost" onclick="dialerQueueAdd()">Add to queue</button> <button class="btn-ghost" onclick="dialerSms()">Send text</button>')
      + statusCard
      + '<div class="card"><div class="stat-label">Activity</div><div class="stat-note">' + esc(stats.calls) + " calls · " + esc(stats.meetings_booked) + " meetings booked · " + esc(stats.sms) + " texts · " + esc(stats.queued) + " waiting in queue</div></div>"
      + "<h2>Call queue</h2>" + table(["Person", "Status", "Attempts", ""], queueRows)
      + "<h2>Recent calls</h2>" + table(["Number", "Status", "Disposition", ""], callRows)
      + "<h2>Text messages</h2>" + table(["Number", "Message", "Status"], smsRows)
      + "<h2>Your numbers</h2>" + table(["Number", "Name", ""], numberRows)
      + "<h2>US texting registration (10DLC)</h2>" + table(["Step", "What to do"], guideRows));
  }).catch(function (e) { toast(e.message || e, "error"); });
});
function dialerConfigure() {
  openForm("Twilio settings", [
    { name: "account_sid", label: "Twilio account SID" },
    { name: "auth_token", label: "Twilio auth token (stored encrypted, never shown again)" },
    { name: "from_number", label: "Caller ID / sending number", placeholder: "+14155550123" },
    { name: "forward_to", label: "Forward inbound calls to", placeholder: "+14155550199" },
    { name: "timezone", label: "Default recipient timezone", placeholder: "America/New_York" },
    { name: "ten_dlc_status", label: "10DLC status (not_started, pending, approved)", placeholder: "not_started" },
    { name: "voicemail_message", label: "Voicemail drop message", type: "textarea", rows: 2 }
  ], function (d) {
    var body = { account_sid: d.account_sid || null, auth_token: d.auth_token || null,
      from_number: d.from_number || null, forward_to: d.forward_to || null,
      timezone: d.timezone || null, ten_dlc_status: d.ten_dlc_status || null,
      voicemail_message: d.voicemail_message || null,
      voicemail_drop_enabled: d.voicemail_message ? 1 : null };
    return api("/api/dialer/settings", { method: "PUT", body: body })
      .then(function () { toast("Twilio settings saved.", "success"); });
  }, "Save settings");
}
function dialerConsent() {
  openForm("Record opt-in", [
    { name: "phone", label: "Phone number", placeholder: "+14155550123" },
    { name: "channel", label: "Channel (call, sms, or all)", placeholder: "all" },
    { name: "source", label: "Where consent was given", placeholder: "Demo request form" },
    { name: "evidence", label: "Exact wording shown", type: "textarea", rows: 2 },
    { name: "timezone", label: "Recipient timezone", placeholder: "America/New_York" }
  ], function (d) {
    return api("/api/phone-consents", { method: "POST", body: d })
      .then(function () { toast("Opt-in recorded.", "success"); });
  }, "Record opt-in");
}
function dialerQueueAdd() {
  openForm("Add to call queue", [
    { name: "name", label: "Name" },
    { name: "phone", label: "Phone number", placeholder: "+14155550123" },
    { name: "notes", label: "Notes", type: "textarea", rows: 2 }
  ], function (d) {
    return api("/api/call-queue", { method: "POST", body: d })
      .then(function () { toast("Added to the queue. Calling still requires a recorded opt-in.", "success"); });
  }, "Add to queue");
}
function dialerQueueCall(id) {
  api("/api/call-queue/" + id + "/call", { method: "POST", body: {} })
    .then(function () { toast("Calling now.", "success"); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function dialerQueueSkip(id) {
  api("/api/call-queue/" + id + "/skip", { method: "POST", body: {} })
    .then(function () { toast("Skipped.", "success"); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function dialerDisposition(id) {
  openForm("Call disposition", [
    { name: "disposition", label: "Outcome", type: "select", options: [
      ["interested", "Interested"], ["meeting_booked", "Meeting booked"], ["callback", "Callback"],
      ["not_interested", "Not interested"], ["wrong_person", "Wrong person"], ["no_answer", "No answer"],
      ["voicemail_left", "Voicemail left"], ["do_not_call", "Do not call"],
      ["closed_won", "Closed won"], ["closed_lost", "Closed lost"]] },
    { name: "notes", label: "Notes", type: "textarea", rows: 2 }
  ], function (d) {
    return api("/api/calls/" + id + "/disposition", { method: "POST", body: d })
      .then(function () { toast("Disposition saved.", "success"); });
  }, "Save disposition");
}
function dialerSms() {
  openForm("Send a text", [
    { name: "to", label: "Phone number", placeholder: "+14155550123" },
    { name: "body", label: "Message", type: "textarea", rows: 3 }
  ], function (d) {
    return api("/api/sms", { method: "POST", body: d })
      .then(function () { toast("Text sent.", "success"); });
  }, "Send text");
}
</script>`;

  return { tables, columns, routes, publicRoutes, cron, queue, hooks: {}, ui, openapi,
    _internals: { placeCall, sendSms, applyDisposition, transcribe, settingsView } };
}
