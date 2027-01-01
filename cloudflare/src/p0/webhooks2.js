// P0 S5 — Webhook maturity: union event catalog, scopes + category filters,
// HMAC-SHA256 signing with rotation, sample/test events, delivery log +
// summary, replay, 5x/24h retries, auto-disable + owner notification,
// SSRF-safe HTTPS targets only. Routes live under /api/webhooks-v2 so the
// v1/v2 /api/webhooks surface keeps working untouched.
import { failCode, cursorWhere, pageLimit, pageResult, requireWrite, WEBHOOK_EVENTS } from "./shared.js";

const dbAll = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
const dbOne = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).first()) || null;
const dbRun = (env, sql, ...b) => env.DB.prepare(sql).bind(...b).run();
const uid = () => crypto.randomUUID();
const nowISO = () => new Date().toISOString();
const changesOf = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);

export const MAX_CONSECUTIVE_FAILURES = 10;
// 5 retries spread across ~24h after the first attempt.
export const RETRY_DELAYS_SEC = [300, 1800, 7200, 21600, 43200];
export const WEBHOOK_SCOPES = ["account", "workspace", "client", "campaign"];

// ---------- SSRF guard ----------
function isPrivateIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}
export function validateWebhookUrl(raw) {
  let url;
  try { url = new URL(String(raw || "")); } catch { return { ok: false, error: "Webhook URL is not a valid URL." }; }
  if (url.protocol !== "https:") return { ok: false, error: "Webhook URL must use https." };
  if (url.username || url.password) return { ok: false, error: "Webhook URL must not contain credentials." };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host.endsWith(".home.arpa") || !host.includes(".")) {
    return { ok: false, error: "Webhook URL must point to a public host." };
  }
  if (isPrivateIpv4(host)) return { ok: false, error: "Webhook URL must not point to a private or reserved address." };
  if (host.includes(":")) { // IPv6 literal
    if (host === "::1" || host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") ||
        host.startsWith("feb") || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("::ffff:")) {
      return { ok: false, error: "Webhook URL must not point to a private or reserved address." };
    }
  }
  if (url.port && Number(url.port) < 1024 && Number(url.port) !== 443) {
    return { ok: false, error: "Webhook URL port is not allowed." };
  }
  return { ok: true, url: url.toString() };
}

// ---------- Signing ----------
const enc = new TextEncoder();
async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(message)));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Signature over "<timestamp>.<raw body>" when a timestamp is given (the
// wire format), otherwise over the raw body alone.
export async function signPayload(secret, body, timestamp) {
  const message = timestamp ? `${timestamp}.${body}` : String(body);
  return hmacHex(secret, message);
}
export async function verifySignature(secret, body, header) {
  const parts = Object.fromEntries(String(header || "").split(",").map((p) => {
    const i = p.indexOf("="); return i > 0 ? [p.slice(0, i).trim(), p.slice(i + 1).trim()] : [p.trim(), ""];
  }));
  const expected = await signPayload(secret, body, parts.t || undefined);
  const given = parts.v1 || String(header || "");
  if (expected.length !== given.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

function parseEncryptionKey(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  try {
    if (/^[0-9a-fA-F]{64}$/.test(s)) {
      const out = new Uint8Array(32);
      for (let i = 0; i < 32; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
      return out;
    }
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return bytes.length === 32 ? bytes : null;
  } catch { return null; }
}
async function decryptSecret(env, stored) {
  if (!stored) return null;
  const raw = parseEncryptionKey(env?.ENCRYPTION_KEY);
  if (!raw) return null;
  try {
    const [ivB64, ctB64] = String(stored).split(":");
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0)) }, key,
      Uint8Array.from(atob(ctB64), (c) => c.charCodeAt(0)));
    return new TextDecoder().decode(pt);
  } catch { return null; }
}
export function generateSigningSecret() {
  return "whsec_" + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Sample payloads ----------
export function samplePayload(event) {
  const base = { workspace_id: "workspace_sample", campaign_id: "campaign_sample", campaign_name: "Q1 Outreach" };
  const lead = { lead_id: "lead_sample", email: "jane@acme.example", first_name: "Jane", company: "Acme" };
  const mailbox = { mailbox_id: "mailbox_sample", mailbox_email: "alex@sender.example" };
  if (event.startsWith("email.")) return { ...base, ...lead, ...mailbox, step_order: 1, variant: "A", message_id: "<sample@sender.example>", subject: "Quick idea for Acme" };
  if (event.startsWith("lead.")) return { ...base, ...lead, category: event.split(".")[1] || "interested", previous_category: "neutral" };
  if (event.startsWith("campaign.")) return { ...base, status: event === "campaign.completed" ? "completed" : "active", sent: 120, replies: 9 };
  if (event.startsWith("mailbox.")) return { ...base, ...mailbox, provider: "gmail_api" };
  if (event.startsWith("warmup.")) return { ...base, ...mailbox, reason: "bounce_rate" };
  if (event.startsWith("tag.")) return { ...base, ...lead, tag: "hot-lead" };
  if (event.startsWith("blocklist.")) return { ...base, email: lead.email, domain: "acme.example", reason: "manual" };
  if (event.startsWith("deal.")) return { ...base, deal_id: "deal_sample", title: "Acme rollout", stage: "Qualified", value_cents: 450000 };
  if (event.startsWith("task.")) return { ...base, task_id: "task_sample", title: "Follow up with Jane", due_at: nowISO() };
  if (event === "system.alert") return { ...base, type: "credits_low_balance", message: "Credit balance is low." };
  return { ...base, ...lead };
}

function hookEvents(hook) {
  try {
    const parsed = JSON.parse(hook.events || "null");
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch {}
  return hook.event_type ? [hook.event_type] : ["*"];
}
export function hookMatches(hook, event, payload = {}) {
  if (!hook.enabled || hook.disabled_at) return false;
  const events = hookEvents(hook);
  if (!events.includes("*") && !events.includes(event)) return false;
  if (hook.ignore_ooo && (event === "lead.out_of_office" || payload.category === "out_of_office" || payload.classification === "out_of_office")) return false;
  let filter = [];
  try { filter = JSON.parse(hook.category_filter || "[]"); } catch {}
  if (Array.isArray(filter) && filter.length) {
    const category = payload.category || payload.classification || payload.label;
    if (category && !filter.includes(category)) return false;
  }
  if (hook.scope === "campaign" && hook.campaign_id && payload.campaign_id && payload.campaign_id !== hook.campaign_id) return false;
  return true;
}

// Deliver one event to one hook. Records/updates the delivery row, schedules
// retries, and auto-disables after sustained consecutive failures.
export async function deliverWebhook(env, hook, event, payload = {}, opts = {}) {
  const fetchFn = opts.fetchFn || fetch;
  const attempt = opts.attempt || 1;
  const eventId = opts.eventId || uid();
  const deliveryId = opts.deliveryId || uid();
  const body = opts.rawBody || JSON.stringify({
    id: eventId, event, workspace_id: hook.org_id, data: payload, created_at: nowISO(),
  });
  const guard = validateWebhookUrl(hook.url);
  let status = "failed", statusCode = null, error = null;
  if (!guard.ok) {
    error = guard.error;
  } else {
    const secret = opts.secret || (await decryptSecret(env, hook.signing_secret_encrypted)) || hook.secret || null;
    const timestamp = Math.floor(Date.now() / 1000);
    const headers = {
      "Content-Type": "application/json",
      "X-Warmbly-Event": event,
      "X-Event-Id": eventId,
      "X-Warmbly-Delivery": deliveryId,
      "X-Warmbly-Attempt": String(attempt),
    };
    if (secret) {
      const sig = await signPayload(secret, body, timestamp);
      headers["Signature"] = `t=${timestamp},v1=${sig}`;
      headers["X-Warmbly-Signature"] = headers["Signature"];
    }
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 5000);
      const res = await fetchFn(hook.url, { method: "POST", headers, body, redirect: "manual", signal: ctrl.signal });
      clearTimeout(timer);
      statusCode = res.status;
      status = res.status >= 200 && res.status < 300 ? "delivered" : "failed";
      if (status === "failed") error = `Receiver responded ${res.status}`;
    } catch (e) {
      error = String(e?.message || e).slice(0, 300);
    }
  }
  const retryable = status === "failed" && attempt <= RETRY_DELAYS_SEC.length && guard.ok;
  const nextRetryAt = retryable ? new Date(Date.now() + RETRY_DELAYS_SEC[attempt - 1] * 1000).toISOString() : null;
  const finalStatus = status === "failed" && !retryable ? "dead" : status;
  const t = nowISO();
  if (opts.deliveryId) {
    await dbRun(env, `UPDATE webhook_deliveries SET event_type=?, payload=?, status_code=?, status=?, error=?, event_id=?, attempt=?, next_retry_at=?, delivered_at=? WHERE id=?`,
      event, body.slice(0, 8000), statusCode, finalStatus, error, eventId, attempt, nextRetryAt,
      status === "delivered" ? t : null, deliveryId);
  } else {
    await dbRun(env, `INSERT INTO webhook_deliveries (id, org_id, webhook_id, event_type, payload, status_code, status, error, created_at, event_id, attempt, next_retry_at, delivered_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      deliveryId, hook.org_id, hook.id, event, body.slice(0, 8000), statusCode, finalStatus, error, t,
      eventId, attempt, nextRetryAt, status === "delivered" ? t : null);
  }
  let disabled = false;
  try {
    if (status === "delivered") {
      await dbRun(env, `UPDATE webhooks SET failure_count=0, updated_at=? WHERE id=?`, t, hook.id);
    } else {
      const failures = Number(hook.failure_count || 0) + 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES && !hook.disabled_at) {
        disabled = true;
        await dbRun(env, `UPDATE webhooks SET failure_count=?, enabled=0, disabled_at=?, updated_at=? WHERE id=?`, failures, t, t, hook.id);
        try {
          await dbRun(env, `INSERT INTO activity (id, org_id, actor, action, entity_type, entity_id, detail, created_at) VALUES (?,?,?,?,?,?,?,?)`,
            uid(), hook.org_id, "system", "webhook_auto_disabled", "webhook", hook.id,
            `"${hook.name}" was disabled after ${failures} consecutive delivery failures.`, t);
        } catch {}
        if (opts.notify) {
          try { await opts.notify(hook, failures); } catch {}
        }
      } else {
        await dbRun(env, `UPDATE webhooks SET failure_count=?, updated_at=? WHERE id=?`, failures, t, hook.id);
      }
    }
  } catch {}
  return { id: deliveryId, event_id: eventId, webhook_id: hook.id, event, status: finalStatus, status_code: statusCode, error, attempt, next_retry_at: nextRetryAt, disabled };
}

// Fire an event to every matching hook in a workspace. Other P0 modules
// import this; opts.notify(hook, failures) is called on auto-disable.
export async function fireEvent(env, orgId, event, payload = {}, opts = {}) {
  const hooks = await dbAll(env, `SELECT * FROM webhooks WHERE org_id=? AND enabled=1`, orgId);
  const deliveries = [];
  for (const hook of hooks) {
    if (!hookMatches(hook, event, payload)) continue;
    deliveries.push(await deliverWebhook(env, hook, event, payload, opts));
  }
  return deliveries;
}

function presentHook(h) {
  const { secret, signing_secret_encrypted, ...rest } = h;
  let events = hookEvents(h), categoryFilter = [];
  try { categoryFilter = JSON.parse(h.category_filter || "[]"); } catch {}
  return { ...rest, events, category_filter: categoryFilter, enabled: !!h.enabled,
    ignore_ooo: !!h.ignore_ooo, has_signing_secret: !!signing_secret_encrypted,
    failure_count: Number(h.failure_count || 0) };
}
function validateHookInput(d, partial = false) {
  const out = {};
  if (!partial || d.name !== undefined) {
    if (!String(d.name || "").trim()) return { error: "A webhook name is required." };
    out.name = String(d.name).trim().slice(0, 120);
  }
  if (!partial || d.url !== undefined) {
    const guard = validateWebhookUrl(d.url);
    if (!guard.ok) return { error: guard.error };
    out.url = guard.url;
  }
  if (d.events !== undefined || !partial) {
    let events = d.events ?? (d.event_type ? [d.event_type] : ["*"]);
    if (typeof events === "string") events = events.split(",").map((s) => s.trim()).filter(Boolean);
    if (!Array.isArray(events) || !events.length) return { error: "Choose at least one event." };
    const unknown = events.filter((e) => e !== "*" && !WEBHOOK_EVENTS.includes(e));
    if (unknown.length) return { error: `Unknown event(s): ${unknown.join(", ")}. See GET /api/webhooks-v2/events.` };
    out.events = events;
  }
  if (d.scope !== undefined || !partial) {
    out.scope = d.scope || "workspace";
    if (!WEBHOOK_SCOPES.includes(out.scope)) return { error: `scope must be one of: ${WEBHOOK_SCOPES.join(", ")}` };
  }
  if (d.category_filter !== undefined) {
    let filter = d.category_filter;
    if (typeof filter === "string") filter = filter.split(",").map((s) => s.trim()).filter(Boolean);
    if (!Array.isArray(filter)) return { error: "category_filter must be an array of categories." };
    out.category_filter = filter;
  }
  if (d.ignore_ooo !== undefined) out.ignore_ooo = d.ignore_ooo ? 1 : 0;
  if (d.enabled !== undefined) out.enabled = d.enabled ? 1 : 0;
  if (d.campaign_id !== undefined) out.campaign_id = d.campaign_id || null;
  if (d.client_id !== undefined) out.client_id = d.client_id || null;
  return out;
}

export function createWebhooks2(deps) {
  const json = deps.json || ((data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const notifyOwner = async (env, hook, failures) => {
    if (deps.logActivity) await deps.logActivity(env, hook.org_id, "webhook_auto_disabled", "webhook", hook.id,
      `"${hook.name}" disabled after ${failures} consecutive failures.`);
    if (deps.v2?.notifyIntegrations) {
      await deps.v2.notifyIntegrations(env, hook.org_id, "system.alert",
        { type: "webhook_auto_disabled", webhook_id: hook.id, webhook_name: hook.name, failures });
    }
  };
  const R = (method, path, summary) => ({ method, path, summary, tag: "Webhooks" });
  const openapi = [
    R("GET", "/api/webhooks-v2", "List webhooks with events, scope and signing status"),
    R("POST", "/api/webhooks-v2", "Create a webhook (signing secret shown once)"),
    R("GET", "/api/webhooks-v2/events", "Webhook event catalog"),
    R("GET", "/api/webhooks-v2/deliveries", "Delivery log across webhooks"),
    R("GET", "/api/webhooks-v2/summary", "Delivery summary counts"),
    R("GET", "/api/webhooks-v2/{id}", "Get a webhook"),
    R("PATCH", "/api/webhooks-v2/{id}", "Update a webhook"),
    R("DELETE", "/api/webhooks-v2/{id}", "Delete a webhook"),
    R("POST", "/api/webhooks-v2/{id}/test", "Send a signed test event"),
    R("GET", "/api/webhooks-v2/{id}/sample", "Sample payload for an event"),
    R("GET", "/api/webhooks-v2/{id}/deliveries", "Deliveries for one webhook"),
    R("POST", "/api/webhooks-v2/{id}/rotate-secret", "Rotate the signing secret (shown once)"),
    R("POST", "/api/webhooks-v2/deliveries/{id}/replay", "Replay a delivery with the same event id"),
  ];

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "webhooks-v2") return null;
    const method = req.method;
    const orgId = auth.org_id;

    if (method === "GET" && seg[2] === "events") {
      return json({ events: WEBHOOK_EVENTS.map((e) => ({ event: e, sample: samplePayload(e) })), count: WEBHOOK_EVENTS.length });
    }
    if (method === "GET" && seg[2] === "summary") {
      const since = new Date(Date.now() - 7 * 86400000).toISOString();
      const rows = await dbAll(env, `SELECT status, COUNT(*) AS n FROM webhook_deliveries WHERE org_id=? AND created_at>=? GROUP BY status`, orgId, since);
      const hooks = await dbAll(env, `SELECT enabled, disabled_at FROM webhooks WHERE org_id=?`, orgId);
      return json({
        window_days: 7,
        deliveries: Object.fromEntries(rows.map((r) => [r.status, r.n])),
        webhooks: { total: hooks.length, enabled: hooks.filter((h) => h.enabled).length, auto_disabled: hooks.filter((h) => h.disabled_at).length },
      });
    }
    if (method === "GET" && seg[2] === "deliveries" && !seg[3]) {
      const limit = pageLimit(url), cw = cursorWhere(url);
      const filters = [], binds = [orgId];
      if (url.searchParams.get("status")) { filters.push("status=?"); binds.push(url.searchParams.get("status")); }
      if (url.searchParams.get("event")) { filters.push("event_type=?"); binds.push(url.searchParams.get("event")); }
      const rows = await dbAll(env, `SELECT * FROM webhook_deliveries WHERE org_id=?${filters.length ? " AND " + filters.join(" AND ") : ""}${cw.sql}
        ORDER BY created_at DESC, id DESC LIMIT ?`, ...binds, ...cw.binds, limit + 1);
      return json(pageResult(rows, limit));
    }
    if (method === "POST" && seg[2] === "deliveries" && seg[3] && seg[4] === "replay") {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const delivery = await dbOne(env, `SELECT * FROM webhook_deliveries WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!delivery) return failCode("Delivery not found.", 404, "not_found");
      const hook = await dbOne(env, `SELECT * FROM webhooks WHERE id=? AND org_id=?`, delivery.webhook_id, orgId);
      if (!hook) return failCode("The webhook for this delivery no longer exists.", 404, "not_found");
      let payload = {};
      try { payload = JSON.parse(delivery.payload || "{}").data || {}; } catch {}
      const result = await deliverWebhook(env, hook, delivery.event_type || "system.alert", payload,
        { eventId: delivery.event_id || undefined, attempt: 1, notify: (h, f) => notifyOwner(env, h, f) });
      return json({ delivery: result });
    }

    if (method === "GET" && !seg[2]) {
      const rows = await dbAll(env, `SELECT * FROM webhooks WHERE org_id=? ORDER BY created_at DESC, id DESC`, orgId);
      return json(rows.map(presentHook));
    }
    if (method === "POST" && !seg[2]) {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const d = await bodyJSON(req);
      const v = validateHookInput(d);
      if (v.error) return failCode(v.error, 400, "invalid_webhook");
      const secret = generateSigningSecret();
      const encrypted = deps.encryptCredential ? await deps.encryptCredential(secret, env) : null;
      if (!encrypted) return failCode("Server is not configured: ENCRYPTION_KEY is missing, so the signing secret cannot be stored.", 503, "not_configured");
      const id = uid(), t = nowISO();
      await dbRun(env, `INSERT INTO webhooks (id, org_id, name, url, event_type, secret, enabled, created_at, updated_at,
        events, scope, category_filter, signing_secret_encrypted, failure_count, ignore_ooo, campaign_id, client_id)
        VALUES (?,?,?,?,?,NULL,1,?,?,?,?,?,?,0,?,?,?)`,
        id, orgId, v.name, v.url, v.events.includes("*") ? "*" : v.events[0], t, t,
        JSON.stringify(v.events), v.scope, JSON.stringify(v.category_filter || []), encrypted,
        v.ignore_ooo || 0, v.campaign_id || null, v.client_id || null);
      if (deps.logActivity) await deps.logActivity(env, orgId, "webhook_created", "webhook", id, v.name, auth.email || "api");
      const row = await dbOne(env, `SELECT * FROM webhooks WHERE id=?`, id);
      return json({ ...presentHook(row), signing_secret: secret, note: "Store this signing secret now — it will not be shown again. Verify the Signature header (t=...,v1=HMAC-SHA256 of \"<t>.<raw body>\")." }, 201);
    }

    const id = seg[2];
    if (!id) return failCode("Not found.", 404, "not_found");
    const hook = await dbOne(env, `SELECT * FROM webhooks WHERE id=? AND org_id=?`, id, orgId);
    if (!hook) return failCode("Webhook not found.", 404, "not_found");

    if (method === "GET" && !seg[3]) return json(presentHook(hook));
    if (method === "GET" && seg[3] === "sample") {
      const event = url.searchParams.get("event") || hookEvents(hook).find((e) => e !== "*") || "email.replied";
      if (!WEBHOOK_EVENTS.includes(event)) return failCode("Unknown event.", 400, "unknown_event");
      return json({ event, payload: { id: "event_sample", event, workspace_id: orgId, data: samplePayload(event), created_at: nowISO() } });
    }
    if (method === "GET" && seg[3] === "deliveries") {
      const limit = pageLimit(url), cw = cursorWhere(url);
      const rows = await dbAll(env, `SELECT * FROM webhook_deliveries WHERE org_id=? AND webhook_id=?${cw.sql}
        ORDER BY created_at DESC, id DESC LIMIT ?`, orgId, id, ...cw.binds, limit + 1);
      return json(pageResult(rows, limit));
    }
    if ((method === "PATCH" || method === "PUT") && !seg[3]) {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const d = await bodyJSON(req);
      const v = validateHookInput({ name: hook.name, url: hook.url, ...d }, true);
      if (v.error) return failCode(v.error, 400, "invalid_webhook");
      const sets = [], vals = [];
      const put = (col, val) => { sets.push(`${col}=?`); vals.push(val); };
      if (v.name !== undefined) put("name", v.name);
      if (v.url !== undefined) put("url", v.url);
      if (v.events !== undefined) { put("events", JSON.stringify(v.events)); put("event_type", v.events.includes("*") ? "*" : v.events[0]); }
      if (v.scope !== undefined) put("scope", v.scope);
      if (v.category_filter !== undefined) put("category_filter", JSON.stringify(v.category_filter));
      if (v.ignore_ooo !== undefined) put("ignore_ooo", v.ignore_ooo);
      if (v.campaign_id !== undefined) put("campaign_id", v.campaign_id);
      if (v.client_id !== undefined) put("client_id", v.client_id);
      if (v.enabled !== undefined) { put("enabled", v.enabled); if (v.enabled) { put("disabled_at", null); put("failure_count", 0); } }
      put("updated_at", nowISO());
      vals.push(id, orgId);
      await dbRun(env, `UPDATE webhooks SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      return json(presentHook(await dbOne(env, `SELECT * FROM webhooks WHERE id=?`, id)));
    }
    if (method === "DELETE" && !seg[3]) {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      await dbRun(env, `DELETE FROM webhook_deliveries WHERE webhook_id=? AND org_id=?`, id, orgId);
      await dbRun(env, `DELETE FROM webhooks WHERE id=? AND org_id=?`, id, orgId);
      return json({ deleted: true });
    }
    if (method === "POST" && seg[3] === "test") {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const d = await bodyJSON(req);
      const event = d.event || hookEvents(hook).find((e) => e !== "*") || "email.replied";
      if (!WEBHOOK_EVENTS.includes(event)) return failCode("Unknown event.", 400, "unknown_event");
      const delivery = await deliverWebhook(env, hook, event, { ...samplePayload(event), test: true },
        { notify: (h, f) => notifyOwner(env, h, f) });
      return json({ delivery });
    }
    if (method === "POST" && seg[3] === "rotate-secret") {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const secret = generateSigningSecret();
      const encrypted = deps.encryptCredential ? await deps.encryptCredential(secret, env) : null;
      if (!encrypted) return failCode("Server is not configured: ENCRYPTION_KEY is missing.", 503, "not_configured");
      await dbRun(env, `UPDATE webhooks SET signing_secret_encrypted=?, updated_at=? WHERE id=? AND org_id=?`, encrypted, nowISO(), id, orgId);
      if (deps.logActivity) await deps.logActivity(env, orgId, "webhook_secret_rotated", "webhook", id, hook.name, auth.email || "api");
      return json({ id, signing_secret: secret, note: "Store this signing secret now — the previous secret stops working immediately." });
    }
    return failCode("Not found.", 404, "not_found");
  }

  async function cron(env) {
    let due = [];
    try {
      due = await dbAll(env, `SELECT d.* FROM webhook_deliveries d JOIN webhooks w ON w.id=d.webhook_id
        WHERE d.status='failed' AND d.next_retry_at IS NOT NULL AND d.next_retry_at<=? AND w.enabled=1
        ORDER BY d.next_retry_at ASC LIMIT 50`, nowISO());
    } catch { return; }
    for (const delivery of due) {
      const hook = await dbOne(env, `SELECT * FROM webhooks WHERE id=?`, delivery.webhook_id);
      if (!hook) continue;
      let payload = {};
      try { payload = JSON.parse(delivery.payload || "{}").data || {}; } catch {}
      await deliverWebhook(env, hook, delivery.event_type || "system.alert", payload, {
        deliveryId: delivery.id, eventId: delivery.event_id || undefined,
        attempt: Number(delivery.attempt || 1) + 1,
        notify: (h, f) => notifyOwner(env, h, f),
      });
    }
  }

  async function queue(env, body) {
    if (!body || !["webhook_retry", "webhook_delivery", "webhook_event"].includes(body.type)) return false;
    if (body.type === "webhook_event" && body.org_id && body.event) {
      await fireEvent(env, body.org_id, body.event, body.payload || {}, { notify: (h, f) => notifyOwner(env, h, f) });
      return true;
    }
    if (body.delivery_id) {
      const delivery = await dbOne(env, `SELECT * FROM webhook_deliveries WHERE id=?`, body.delivery_id);
      if (!delivery) return true;
      const hook = await dbOne(env, `SELECT * FROM webhooks WHERE id=?`, delivery.webhook_id);
      if (!hook || !hook.enabled) return true;
      let payload = {};
      try { payload = JSON.parse(delivery.payload || "{}").data || {}; } catch {}
      await deliverWebhook(env, hook, delivery.event_type || "system.alert", payload, {
        deliveryId: delivery.id, eventId: delivery.event_id || undefined,
        attempt: Number(delivery.attempt || 1) + 1,
        notify: (h, f) => notifyOwner(env, h, f),
      });
    }
    return true;
  }

  const ui = `<script>
window.registerSection("webhooks", "Webhooks", function () {
  shell(head("Webhooks", "Signed event notifications to your systems, with delivery logs, replay and automatic retries.",
    '<button class="btn" onclick="whNew()">New webhook</button>'));
  Promise.all([
    api("/api/webhooks-v2").catch(function () { return []; }),
    api("/api/webhooks-v2/summary").catch(function () { return null; })
  ]).then(function (r) {
    var hooks = r[0] || [], summary = r[1];
    var rows = hooks.map(function (h) {
      var state = h.disabled_at ? badge("auto-disabled", "badge-red") : (h.enabled ? badge("enabled", "badge-green") : badge("disabled", "badge-gray"));
      return "<tr><td><span class=\\"strong\\">" + esc(h.name) + "</span><div class=\\"muted\\" style=\\"word-break:break-all\\">" + esc(h.url) + "</div></td>"
        + "<td>" + esc((h.events || []).join(", ")) + '<div class="muted">' + esc(h.scope || "workspace") + " scope</div></td>"
        + "<td>" + state + (h.failure_count ? '<div class="muted">' + h.failure_count + " consecutive failures</div>" : "") + "</td>"
        + '<td><div class="row"><button class="btn-ghost" onclick="whTest(' + q(h.id) + ')">Send test</button>'
        + '<button class="btn-ghost" onclick="whDeliveries(' + q(h.id) + ')">Deliveries</button>'
        + '<button class="btn-ghost" onclick="whRotate(' + q(h.id) + ')">Rotate secret</button>'
        + '<button class="btn-ghost" onclick="whToggle(' + q(h.id) + "," + (h.enabled ? "false" : "true") + ')">' + (h.enabled ? "Disable" : "Enable") + "</button>"
        + '<button class="btn-ghost" onclick="whDelete(' + q(h.id) + ')">Delete</button></div></td></tr>';
    });
    var note = summary ? '<div class="card"><p class="muted" style="margin:0">Last 7 days: '
      + Number((summary.deliveries || {}).delivered || 0).toLocaleString() + " delivered, "
      + Number((summary.deliveries || {}).failed || 0).toLocaleString() + " awaiting retry, "
      + Number((summary.deliveries || {}).dead || 0).toLocaleString() + " gave up after retries. "
      + "Deliveries are signed with HMAC-SHA256 and retried five times over 24 hours.</p></div>" : "";
    shell(head("Webhooks", "Signed event notifications to your systems, with delivery logs, replay and automatic retries.",
      '<button class="btn" onclick="whNew()">New webhook</button>') + note
      + table(["Webhook", "Events", "Status", ""], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
});
function whNew() {
  openForm("New webhook", [
    { name: "name", label: "Name", placeholder: "CRM sync" },
    { name: "url", label: "HTTPS endpoint URL", placeholder: "https://hooks.example.com/warmbly" },
    { name: "events", label: "Events (comma separated, or * for all)", placeholder: "email.replied, lead.interested", help: "Examples: email.sent, email.replied, lead.meeting_booked, email.bounced, campaign.completed." },
    { name: "scope", label: "Scope", type: "select", value: "workspace", options: [["workspace", "Workspace"], ["account", "Account"], ["client", "Client"], ["campaign", "Campaign"]] },
    { name: "ignore_ooo", label: "Ignore out-of-office replies", type: "checkbox" }
  ], function (d) {
    return api("/api/webhooks-v2", { method: "POST", body: {
      name: d.name, url: d.url, scope: d.scope, ignore_ooo: !!d.ignore_ooo,
      events: d.events ? d.events.split(",").map(function (s) { return s.trim(); }).filter(Boolean) : ["*"]
    } }).then(function (h) {
      showResult("Webhook created", '<p class="sub">Store this signing secret now. Verify the Signature header on every delivery.</p>'
        + '<div class="card"><code style="word-break:break-all">' + esc(h.signing_secret) + "</code></div>"
        + '<button class="btn-ghost" onclick="copyText(' + q(h.signing_secret) + ')">Copy secret</button>');
      return true;
    });
  }, "Create webhook");
}
function whTest(id) {
  api("/api/webhooks-v2/" + id + "/test", { method: "POST", body: {} }).then(function (r) {
    var d = r.delivery || {};
    toast(d.status === "delivered" ? "Test event delivered." : "Test delivery failed: " + (d.error || d.status), d.status === "delivered" ? "success" : "error");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function whDeliveries(id) {
  api("/api/webhooks-v2/" + id + "/deliveries?limit=30").then(function (page) {
    var rows = ((page && page.data) || []).map(function (d) {
      return "<tr><td>" + esc(d.event_type || "") + "</td><td>" + statusBadge(d.status) + "</td><td>" + esc(d.status_code || "") + "</td>"
        + "<td>" + esc(d.attempt || 1) + '</td><td class="muted">' + fmtDate(d.created_at) + "</td>"
        + '<td><button class="btn-ghost" onclick="whReplay(' + q(d.id) + ')">Replay</button></td></tr>';
    });
    showResult("Webhook deliveries", table(["Event", "Status", "HTTP", "Attempt", "When", ""], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function whReplay(deliveryId) {
  api("/api/webhooks-v2/deliveries/" + deliveryId + "/replay", { method: "POST", body: {} }).then(function (r) {
    var d = (r && r.delivery) || {};
    toast(d.status === "delivered" ? "Delivery replayed successfully." : "Replay failed: " + (d.error || d.status), d.status === "delivered" ? "success" : "error");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function whRotate(id) {
  confirmModal("Rotate signing secret?", "The current secret stops working immediately. Update your receiver with the new secret.", "Rotate secret", function () {
    return api("/api/webhooks-v2/" + id + "/rotate-secret", { method: "POST", body: {} }).then(function (r) {
      showResult("New signing secret", '<p class="sub">Store this secret now. It will not be shown again.</p>'
        + '<div class="card"><code style="word-break:break-all">' + esc(r.signing_secret) + "</code></div>"
        + '<button class="btn-ghost" onclick="copyText(' + q(r.signing_secret) + ')">Copy secret</button>');
    });
  });
}
function whToggle(id, enabled) {
  api("/api/webhooks-v2/" + id, { method: "PATCH", body: { enabled: enabled } }).then(function () {
    toast(enabled ? "Webhook enabled." : "Webhook disabled.", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function whDelete(id) {
  confirmModal("Delete this webhook?", "Warmbly will stop sending events to it and its delivery log will be removed.", "Delete webhook", function () {
    return api("/api/webhooks-v2/" + id, { method: "DELETE" }).then(function () { toast("Webhook deleted.", "success"); render(); });
  });
}
</script>`;

  return {
    tables: [],
    // Indexes reference columns added via `columns`, and the aggregator runs
    // tables before columns — so they are created in seed (runs last).
    seed: async (env) => {
      await dbRun(env, `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_retry ON webhook_deliveries(status, next_retry_at)`);
      await dbRun(env, `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_org ON webhook_deliveries(org_id, created_at DESC, id DESC)`);
    },
    columns: {
      webhooks: [
        ["events", "TEXT"],
        ["scope", "TEXT NOT NULL DEFAULT 'workspace'"],
        ["category_filter", "TEXT"],
        ["signing_secret_encrypted", "TEXT"],
        ["failure_count", "INTEGER NOT NULL DEFAULT 0"],
        ["disabled_at", "TEXT"],
        ["ignore_ooo", "INTEGER NOT NULL DEFAULT 0"],
        ["campaign_id", "TEXT"],
        ["client_id", "TEXT"],
      ],
      webhook_deliveries: [
        ["event_id", "TEXT"],
        ["attempt", "INTEGER NOT NULL DEFAULT 1"],
        ["next_retry_at", "TEXT"],
        ["delivered_at", "TEXT"],
      ],
    },
    routes,
    publicRoutes: async () => null,
    cron, queue,
    hooks: {
      webhookEvent: async (env, ctx) => {
        if (ctx?.org_id && ctx?.event) {
          await fireEvent(env, ctx.org_id, ctx.event, ctx.payload || {}, { notify: (h, f) => notifyOwner(env, h, f) });
        }
      },
    },
    ui, openapi,
  };
}
