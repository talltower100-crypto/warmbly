// S19 Notifications + PWA: notification center, per-user preferences, Web
// Push (VAPID + RFC 8291 aes128gcm payload encryption), manifest + service
// worker. Push sends are best-effort and never attempted to test hosts.
import { failCode, pageLimit, requireWrite } from "./shared.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
function b64urlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  const s = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}
async function hkdf(ikm, salt, info, length) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8);
  return new Uint8Array(bits);
}
// RFC 8291: encrypt a push payload for a subscription {keys:{p256dh, auth}}.
// Exported for fixture tests; decryptPushPayload is the receiver mirror.
export async function encryptPushPayload(subscription, payloadText) {
  const uaPublic = b64urlDecode(subscription.keys.p256dh);
  const authSecret = b64urlDecode(subscription.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error("Invalid subscription public key");
  const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaKey }, ephemeral.privateKey, 256));
  const keyInfo = concatBytes(enc.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(shared, authSecret, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const plaintext = concatBytes(enc.encode(String(payloadText)), new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce }, aesKey, plaintext));
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096);
  const body = concatBytes(salt, recordSize, new Uint8Array([asPublic.length]), asPublic, ciphertext);
  return { body, salt, serverPublicKey: asPublic };
}
export async function decryptPushPayload(body, uaPrivateKey, uaPublicBytes, authSecretBytes) {
  const salt = body.slice(0, 16);
  const idLength = body[20];
  const asPublic = body.slice(21, 21 + idLength);
  const ciphertext = body.slice(21 + idLength);
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: asKey }, uaPrivateKey, 256));
  const keyInfo = concatBytes(enc.encode("WebPush: info\0"), uaPublicBytes, asPublic);
  const ikm = await hkdf(shared, authSecretBytes, keyInfo, 32);
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plaintext = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce }, aesKey, ciphertext));
  // Strip the 0x02 final-record delimiter and any zero padding after it.
  let end = plaintext.length;
  while (end > 0 && plaintext[end - 1] === 0) end--;
  if (end > 0 && plaintext[end - 1] === 0x02) end--;
  return dec.decode(plaintext.slice(0, end));
}
export async function vapidAuthorization(endpoint, publicKeyB64, privateJwk, subject) {
  const aud = new URL(endpoint).origin;
  const header = b64urlEncode(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64urlEncode(enc.encode(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject || "mailto:notifications@warmbly.app",
  })));
  const signingInput = header + "." + payload;
  const key = await crypto.subtle.importKey("jwk", privateJwk,
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, enc.encode(signingInput));
  return `vapid t=${signingInput}.${b64urlEncode(signature)}, k=${publicKeyB64}`;
}

const DEFAULT_PREFS = { positive_reply: true, reply_received: true, bounce: true,
  agent_reply_pending: true, follow_up: true, system_alert: true, push_enabled: true, email_enabled: false };

function parseJSON(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return fallback; }
}

export function createNotifications(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON } = deps;
  const emit = async (env, orgId, event, data) => { try { await deps.v2?.emit?.(env, orgId, event, data); } catch {} };

  const tables = [
    `CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT,
      type TEXT NOT NULL DEFAULT 'system_alert', title TEXT NOT NULL, body TEXT,
      severity TEXT NOT NULL DEFAULT 'info', link TEXT, entity_type TEXT, entity_id TEXT, data_json TEXT,
      is_read INTEGER NOT NULL DEFAULT 0, read_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(org_id, user_id, is_read, created_at)`,
    `CREATE TABLE IF NOT EXISTS notification_preferences (org_id TEXT NOT NULL, user_id TEXT NOT NULL,
      prefs_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, PRIMARY KEY (org_id, user_id))`,
    `CREATE TABLE IF NOT EXISTS push_subscriptions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT,
      endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, user_agent TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  ];
  const columns = {};

  async function getPrefs(env, orgId, userId) {
    if (!userId) return { ...DEFAULT_PREFS };
    const row = await one(env, `SELECT prefs_json FROM notification_preferences WHERE org_id=? AND user_id=?`,
      orgId, userId).catch(() => null);
    return { ...DEFAULT_PREFS, ...parseJSON(row?.prefs_json, {}) };
  }

  // VAPID keys live in instance_settings: public key plain, private JWK
  // AES-GCM encrypted via deps.encryptCredential. Without ENCRYPTION_KEY the
  // push endpoints report an honest configuration gate instead of storing
  // a private key in the clear.
  async function getVapidKeys(env, { create = false } = {}) {
    const rows = await all(env, `SELECT key, value_plain, value_encrypted FROM instance_settings
      WHERE key IN ('vapid_public_key','vapid_private_key')`).catch(() => []);
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    if (byKey.vapid_public_key?.value_plain && byKey.vapid_private_key?.value_encrypted) {
      const plain = deps.v2?.decryptText
        ? await deps.v2.decryptText(byKey.vapid_private_key.value_encrypted, env) : null;
      if (plain) return { publicKey: byKey.vapid_public_key.value_plain, privateJwk: parseJSON(plain, null) };
      return { error: "Push keys are stored but cannot be decrypted. Check ENCRYPTION_KEY.", status: 503 };
    }
    if (!create) return { error: "Web Push is not configured yet.", status: 503, not_configured: true };
    if (!deps.encryptCredential) return { error: "ENCRYPTION_KEY is required before Web Push can be enabled.", status: 503 };
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const publicKey = b64urlEncode(publicRaw);
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const encrypted = await deps.encryptCredential(JSON.stringify(privateJwk), env);
    if (!encrypted) return { error: "ENCRYPTION_KEY is required before Web Push can be enabled.", status: 503 };
    await run(env, `INSERT INTO instance_settings (key, value_plain, value_encrypted, updated_at) VALUES (?,?,NULL,?)
      ON CONFLICT(key) DO UPDATE SET value_plain=excluded.value_plain, updated_at=excluded.updated_at`,
      "vapid_public_key", publicKey, nowISO());
    await run(env, `INSERT INTO instance_settings (key, value_plain, value_encrypted, updated_at) VALUES (?,NULL,?,?)
      ON CONFLICT(key) DO UPDATE SET value_encrypted=excluded.value_encrypted, updated_at=excluded.updated_at`,
      "vapid_private_key", encrypted, nowISO());
    return { publicKey, privateJwk };
  }

  function isTestEndpoint(endpoint) {
    try {
      const host = new URL(endpoint).hostname;
      return host.endsWith(".test") || host.endsWith(".example") || host === "localhost" || host === "example.com";
    } catch { return true; }
  }
  async function sendPush(env, subscription, payload) {
    if (isTestEndpoint(subscription.endpoint) || env.PUSH_DRY_RUN) {
      return { ok: true, dry_run: true, status: 0 };
    }
    const keys = await getVapidKeys(env);
    if (keys.error) return { ok: false, error: keys.error, status: keys.status || 503 };
    try {
      const { body } = await encryptPushPayload(
        { keys: { p256dh: subscription.p256dh, auth: subscription.auth } }, JSON.stringify(payload));
      const authorization = await vapidAuthorization(
        subscription.endpoint, keys.publicKey, keys.privateJwk, env.VAPID_SUBJECT);
      const res = await fetch(subscription.endpoint, {
        method: "POST",
        headers: { Authorization: authorization, "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "normal" },
        body,
      });
      if (res.status === 404 || res.status === 410) {
        await run(env, `DELETE FROM push_subscriptions WHERE id=?`, subscription.id).catch(() => {});
      }
      return { ok: res.ok, status: res.status };
    } catch (e) {
      return { ok: false, error: String(e?.message || e).slice(0, 200), status: 502 };
    }
  }

  async function notifyUser(env, orgId, userId, input = {}) {
    const type = input.type || "system_alert";
    const prefs = await getPrefs(env, orgId, userId);
    if (prefs[type] === false && !input.force) return { created: false, reason: "preference_off" };
    const id = uid();
    await run(env, `INSERT INTO notifications (id, org_id, user_id, type, title, body, severity, link,
      entity_type, entity_id, data_json, is_read, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, userId || null, type, input.title || "Notification", input.body || null,
      input.severity || "info", input.link || null, input.entity_type || null, input.entity_id || null,
      JSON.stringify(input.data || {}), 0, nowISO());
    await emit(env, orgId, "notification", { notification_id: id, user_id: userId, type, title: input.title });
    let push = null;
    if (userId && prefs.push_enabled !== false) {
      const subs = await all(env, `SELECT * FROM push_subscriptions WHERE org_id=? AND user_id=?`, orgId, userId).catch(() => []);
      push = [];
      for (const sub of subs) {
        push.push(await sendPush(env, sub, { title: input.title || "Warmbly", body: input.body || "",
          link: input.link || "/", notification_id: id, type }));
      }
    }
    return { created: true, id, push };
  }

  async function notifyOrg(env, orgId, input = {}) {
    const users = await all(env, `SELECT id FROM users WHERE org_id=? LIMIT 50`, orgId).catch(() => []);
    if (!users.length) return notifyUser(env, orgId, null, input);
    const results = [];
    for (const u of users) results.push(await notifyUser(env, orgId, u.id, input));
    return { created: results.some((r) => r.created), recipients: results.filter((r) => r.created).length };
  }

  function present(n) {
    return { ...n, is_read: !!n.is_read, data: parseJSON(n.data_json, {}) };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "notifications") return null;
    if (!auth?.org_id) return failCode("Authentication required.", 401, "unauthorized");
    const orgId = auth.org_id;
    const userId = auth.user_id || null;
    const method = req.method;
    if (method !== "GET") { const g = requireWrite(auth); if (g) return g; }

    if (!seg[2] && method === "GET") {
      const limit = pageLimit(url, 50, 500);
      const unreadOnly = url.searchParams.get("unread") === "1";
      const rows = await all(env, `SELECT * FROM notifications WHERE org_id=? AND (user_id=? OR user_id IS NULL)
        ${unreadOnly ? "AND is_read=0" : ""} ORDER BY created_at DESC, id DESC LIMIT ?`,
        orgId, userId, limit + 1);
      const hasMore = rows.length > limit;
      const unread = await one(env, `SELECT COUNT(*) AS n FROM notifications
        WHERE org_id=? AND (user_id=? OR user_id IS NULL) AND is_read=0`, orgId, userId);
      return json({ data: (hasMore ? rows.slice(0, limit) : rows).map(present),
        has_more: hasMore, unread_count: Number(unread?.n || 0) });
    }
    if (!seg[2] && method === "POST") {
      const d = await bodyJSON(req);
      if (!String(d.title || "").trim()) return fail("Notification title is required");
      const result = d.user_id && d.user_id !== userId && !["owner", "admin"].includes(auth.role || "")
        ? { created: false, reason: "forbidden" }
        : await notifyUser(env, orgId, d.user_id || userId, d);
      if (!result.created) return fail("Notification was not created (" + (result.reason || "preference") + ")", 403);
      return json(present(await one(env, `SELECT * FROM notifications WHERE id=?`, result.id)), 201);
    }
    if (seg[2] === "unread-count" && method === "GET") {
      const row = await one(env, `SELECT COUNT(*) AS n FROM notifications
        WHERE org_id=? AND (user_id=? OR user_id IS NULL) AND is_read=0`, orgId, userId);
      return json({ unread_count: Number(row?.n || 0) });
    }
    if (seg[2] === "mark-all-read" && method === "POST") {
      await run(env, `UPDATE notifications SET is_read=1, read_at=? WHERE org_id=?
        AND (user_id=? OR user_id IS NULL) AND is_read=0`, nowISO(), orgId, userId);
      return json({ marked: true, unread_count: 0 });
    }
    if (seg[2] === "preferences" && method === "GET") return json(await getPrefs(env, orgId, userId));
    if (seg[2] === "preferences" && (method === "PUT" || method === "PATCH")) {
      if (!userId) return fail("A signed-in user is required for preferences", 400);
      const d = await bodyJSON(req);
      const next = { ...(await getPrefs(env, orgId, userId)) };
      for (const k of Object.keys(DEFAULT_PREFS)) if (d[k] !== undefined) next[k] = !!d[k];
      await run(env, `INSERT INTO notification_preferences (org_id, user_id, prefs_json, updated_at)
        VALUES (?,?,?,?) ON CONFLICT(org_id, user_id) DO UPDATE SET prefs_json=excluded.prefs_json,
        updated_at=excluded.updated_at`, orgId, userId, JSON.stringify(next), nowISO());
      return json(next);
    }
    if (seg[2] === "push" && seg[3] === "vapid-public-key" && method === "GET") {
      const keys = await getVapidKeys(env, { create: true });
      if (keys.error) return fail(keys.error, keys.status || 503);
      return json({ public_key: keys.publicKey });
    }
    if (seg[2] === "push" && seg[3] === "subscribe" && method === "POST") {
      const d = await bodyJSON(req);
      const endpoint = d.endpoint || d.subscription?.endpoint;
      const keys = d.keys || d.subscription?.keys || {};
      if (!endpoint || !keys.p256dh || !keys.auth) return fail("A push subscription with endpoint and keys is required");
      let parsed;
      try { parsed = new URL(endpoint); } catch { return fail("Invalid push endpoint"); }
      if (parsed.protocol !== "https:" && !isTestEndpoint(endpoint)) return fail("Push endpoint must use HTTPS");
      const existing = await one(env, `SELECT * FROM push_subscriptions WHERE endpoint=?`, endpoint);
      if (existing) {
        await run(env, `UPDATE push_subscriptions SET org_id=?, user_id=?, p256dh=?, auth=?, user_agent=?, updated_at=? WHERE id=?`,
          orgId, userId, keys.p256dh, keys.auth, d.user_agent || req.headers.get("user-agent") || null, nowISO(), existing.id);
        return json({ id: existing.id, subscribed: true });
      }
      const id = uid();
      await run(env, `INSERT INTO push_subscriptions (id, org_id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`, id, orgId, userId, endpoint, keys.p256dh, keys.auth,
        d.user_agent || req.headers.get("user-agent") || null, nowISO(), nowISO());
      return json({ id, subscribed: true }, 201);
    }
    if (seg[2] === "push" && seg[3] === "unsubscribe" && method === "POST") {
      const d = await bodyJSON(req);
      if (d.endpoint) await run(env, `DELETE FROM push_subscriptions WHERE org_id=? AND endpoint=?`, orgId, d.endpoint);
      else await run(env, `DELETE FROM push_subscriptions WHERE org_id=? AND user_id=?`, orgId, userId);
      return json({ unsubscribed: true });
    }
    if (seg[2] === "push" && seg[3] === "test" && method === "POST") {
      const subs = await all(env, `SELECT * FROM push_subscriptions WHERE org_id=? AND user_id=?`, orgId, userId);
      if (!subs.length) return fail("No push subscription on this device yet. Enable notifications first.", 404);
      const results = [];
      for (const sub of subs) {
        results.push(await sendPush(env, sub, { title: "Warmbly notifications are on",
          body: "You will get reply and agent alerts here.", link: "/" }));
      }
      return json({ sent: results.filter((r) => r.ok).length, results });
    }
    if (seg[2] && !seg[3] && method === "PATCH") {
      const d = await bodyJSON(req);
      const row = await one(env, `SELECT * FROM notifications WHERE id=? AND org_id=?
        AND (user_id=? OR user_id IS NULL)`, seg[2], orgId, userId);
      if (!row) return fail("Notification not found", 404);
      const isRead = d.is_read === undefined ? true : !!d.is_read;
      await run(env, `UPDATE notifications SET is_read=?, read_at=? WHERE id=?`,
        isRead ? 1 : 0, isRead ? nowISO() : null, seg[2]);
      return json(present(await one(env, `SELECT * FROM notifications WHERE id=?`, seg[2])));
    }
    if (seg[2] && seg[3] === "read" && method === "POST") {
      await run(env, `UPDATE notifications SET is_read=1, read_at=? WHERE id=? AND org_id=?
        AND (user_id=? OR user_id IS NULL)`, nowISO(), seg[2], orgId, userId);
      const row = await one(env, `SELECT * FROM notifications WHERE id=? AND org_id=?`, seg[2], orgId);
      return row ? json(present(row)) : fail("Notification not found", 404);
    }
    if (seg[2] && !seg[3] && method === "DELETE") {
      await run(env, `DELETE FROM notifications WHERE id=? AND org_id=? AND (user_id=? OR user_id IS NULL)`,
        seg[2], orgId, userId);
      return json({ deleted: true });
    }
    return fail("Not found", 404);
  }

  async function publicRoutes(req, env, url, seg) {
    if (req.method !== "GET" && req.method !== "HEAD") return null;
    if (url.pathname === "/manifest.webmanifest") {
      const name = env.APP_NAME || "Warmbly";
      return new Response(JSON.stringify({
        name, short_name: name, description: "Cold email, warmup and reply management.",
        start_url: "/", scope: "/", display: "standalone",
        background_color: "#faf7f4", theme_color: "#ea580c",
        icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
      }), { headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=3600" } });
    }
    if (url.pathname === "/icon.svg") {
      return new Response(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="#ea580c"/><text x="50" y="68" font-size="56" text-anchor="middle" fill="#fff" font-family="sans-serif" font-weight="bold">W</text></svg>`,
        { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
    }
    if (url.pathname === "/sw.js") {
      return new Response(SW_SOURCE, {
        headers: { "content-type": "application/javascript", "cache-control": "no-cache",
          "service-worker-allowed": "/" },
      });
    }
    return null;
  }

  async function cron(env) {
    // Keep the center tidy: read notifications older than 90 days go away.
    const cutoff = new Date(Date.now() - 90 * 86400000).toISOString();
    await run(env, `DELETE FROM notifications WHERE is_read=1 AND created_at<?`, cutoff).catch(() => {});
  }

  const hookFor = (type, titleOf) => async (env, ctx = {}) => {
    if (!ctx.org_id) return;
    const input = { type, title: titleOf(ctx), body: ctx.body || ctx.subject || ctx.detail || "",
      link: ctx.link || "/#unibox", entity_type: ctx.entity_type || null,
      entity_id: ctx.thread_id || ctx.message_id || ctx.reply_id || null, data: ctx };
    if (ctx.user_id || ctx.assigned_to) await notifyUser(env, ctx.org_id, ctx.user_id || ctx.assigned_to, input);
    else await notifyOrg(env, ctx.org_id, input);
  };

  const openapi = [
    ["GET", "/api/notifications", "List notifications with unread count"],
    ["POST", "/api/notifications", "Create a notification"],
    ["GET", "/api/notifications/unread-count", "Unread notification count"],
    ["POST", "/api/notifications/mark-all-read", "Mark all notifications read"],
    ["PATCH", "/api/notifications/{id}", "Mark a notification read or unread"],
    ["DELETE", "/api/notifications/{id}", "Delete a notification"],
    ["GET", "/api/notifications/preferences", "Get notification preferences"],
    ["PUT", "/api/notifications/preferences", "Update notification preferences"],
    ["GET", "/api/notifications/push/vapid-public-key", "Get the Web Push VAPID public key"],
    ["POST", "/api/notifications/push/subscribe", "Register a Web Push subscription"],
    ["POST", "/api/notifications/push/unsubscribe", "Remove a Web Push subscription"],
    ["POST", "/api/notifications/push/test", "Send a test push to your devices"],
    ["GET", "/manifest.webmanifest", "PWA manifest"],
    ["GET", "/sw.js", "PWA service worker with offline shell and push handler"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Notifications" }));

  return { tables, columns, routes, publicRoutes, cron, openapi, ui: NOTIFICATIONS_UI,
    hooks: {
      positive_reply: hookFor("positive_reply", (c) => "Positive reply" + (c.from_email ? " from " + c.from_email : "")),
      reply_received: hookFor("reply_received", (c) => "New reply" + (c.from_email ? " from " + c.from_email : "")),
      bounce: hookFor("bounce", () => "Email bounced"),
      agent_reply_pending: hookFor("agent_reply_pending", () => "AI agent draft needs approval"),
      system_alert: hookFor("system_alert", (c) => c.title || "System alert"),
    },
    notifyUser, notifyOrg, sendPush, getVapidKeys };
}

const SW_SOURCE = `
var CACHE = "warmbly-shell-v1";
self.addEventListener("install", function (event) {
  event.waitUntil(caches.open(CACHE).then(function (cache) {
    return cache.addAll(["/", "/manifest.webmanifest", "/icon.svg"]);
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener("activate", function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; })
      .map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener("fetch", function (event) {
  var url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.pathname.indexOf("/api/") === 0) return;
  event.respondWith(fetch(event.request).then(function (response) {
    var copy = response.clone();
    caches.open(CACHE).then(function (cache) { cache.put(event.request, copy); });
    return response;
  }).catch(function () {
    return caches.match(event.request).then(function (cached) {
      return cached || caches.match("/");
    });
  }));
});
self.addEventListener("push", function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {
    data = { title: "Warmbly", body: event.data ? event.data.text() : "" };
  }
  event.waitUntil(self.registration.showNotification(data.title || "Warmbly", {
    body: data.body || "", icon: "/icon.svg", badge: "/icon.svg",
    data: { link: data.link || "/" }, tag: data.notification_id || data.type || "warmbly"
  }));
});
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var link = (event.notification.data && event.notification.data.link) || "/";
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if ("focus" in list[i]) { list[i].navigate(link); return list[i].focus(); }
    }
    return clients.openWindow(link);
  }));
});
`;

const NOTIFICATIONS_UI = `<script>
function notifOpen() {
  api("/api/notifications?limit=50").then(function (result) {
    var rows = (result.data || []).map(function (n) {
      return "<tr><td>" + (n.is_read ? "" : badge("New", "badge-blue") + " ") + '<span class="strong">' + esc(n.title) + "</span>"
        + '<div class="muted">' + esc(n.body || "") + "</div></td>"
        + '<td class="muted">' + fmtDate(n.created_at) + "</td>"
        + '<td><div class="row-tight">'
        + (n.is_read ? "" : '<button class="btn-ghost btn-sm" onclick="notifRead(' + q(n.id) + ')">Mark read</button>')
        + '<button class="btn-ghost btn-sm" onclick="notifDelete(' + q(n.id) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    openModal("Notifications", '<div class="row" style="margin-bottom:12px">'
      + '<button class="btn-ghost btn-sm" onclick="notifMarkAll()">Mark all read</button>'
      + '<button class="btn btn-sm" onclick="notifEnablePush()">Enable push on this device</button></div>'
      + table(["Notification", "When", "Actions"], rows)
      + '<div class="row" style="margin-top:16px"><button class="btn-ghost" onclick="closeForm()">Close</button></div>', true);
  }).catch(function (e) { toast(e.message, "error"); });
}
function notifRead(id) {
  api("/api/notifications/" + id + "/read", { method: "POST", body: {} })
    .then(function () { notifOpen(); }).catch(function (e) { toast(e.message, "error"); });
}
function notifDelete(id) {
  api("/api/notifications/" + id, { method: "DELETE" })
    .then(function () { notifOpen(); }).catch(function (e) { toast(e.message, "error"); });
}
function notifMarkAll() {
  api("/api/notifications/mark-all-read", { method: "POST", body: {} })
    .then(function () { toast("All notifications marked read.", "success"); notifOpen(); })
    .catch(function (e) { toast(e.message, "error"); });
}
function notifUrlB64ToUint8(base64) {
  var padding = "=".repeat((4 - base64.length % 4) % 4);
  var raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  var out = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function notifEnablePush() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    toast("Push notifications are not supported in this browser.", "error");
    return;
  }
  Notification.requestPermission().then(function (permission) {
    if (permission !== "granted") throw new Error("Notification permission was not granted.");
    return navigator.serviceWorker.register("/sw.js");
  }).then(function (registration) {
    return api("/api/notifications/push/vapid-public-key").then(function (keys) {
      return registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: notifUrlB64ToUint8(keys.public_key)
      });
    });
  }).then(function (subscription) {
    return api("/api/notifications/push/subscribe", { method: "POST", body: subscription.toJSON() });
  }).then(function () {
    toast("Push notifications enabled on this device.", "success");
  }).catch(function (e) { toast(e.message, "error"); });
}
(function () {
  if (!document.querySelector('link[rel="manifest"]')) {
    var link = document.createElement("link");
    link.rel = "manifest";
    link.href = "/manifest.webmanifest";
    document.head.appendChild(link);
  }
  // Notifications lives in the sidebar footer, in normal flow, so it can
  // never float over section header actions at any viewport width.
  function mountNotifButton() {
    var foot = document.querySelector(".side-foot");
    if (!foot || foot.querySelector(".notif-btn")) return;
    var btn = document.createElement("button");
    btn.className = "btn-ghost btn-sm notif-btn";
    btn.textContent = "Notifications";
    btn.style.cssText = "display:block;width:100%;margin:12px 0 4px;text-align:left";
    btn.onclick = function () {
      if (typeof token !== "undefined" && token) notifOpen();
      else toast("Sign in to see notifications.", "error");
    };
    foot.insertBefore(btn, foot.firstChild);
  }
  mountNotifButton();
  new MutationObserver(mountNotifButton).observe(document.body, { childList: true, subtree: true });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(function () {});
  }
})();
</script>`;
