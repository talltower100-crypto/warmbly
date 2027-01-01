// P0 S6 — Account security + audit: TOTP + email 2FA with recovery codes,
// workspace enforcement, passkeys (WebAuthn ceremony structure; attestation
// signature verification is fixture-level until the coordinator wires a
// verifier), login activity, logout-all / session revocation, session
// timeout, audit log with filter + CSV export, failed-sends log.
import { failCode, cursorWhere, pageLimit, pageResult, requireWrite, requireRole } from "./shared.js";

const dbAll = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
const dbOne = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).first()) || null;
const dbRun = (env, sql, ...b) => env.DB.prepare(sql).bind(...b).run();
const uid = () => crypto.randomUUID();
const nowISO = () => new Date().toISOString();
const changesOf = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);
const enc = new TextEncoder();

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  const x = String(a), y = String(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// ---------- TOTP (RFC 4226 / 6238, HMAC-SHA1 via WebCrypto) ----------
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(bytes) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(str) {
  const clean = String(str || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
export function generateTotpSecret() {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}
export async function hotp(secret, counter, digits = 6) {
  const keyBytes = secret instanceof Uint8Array ? secret : base32Decode(secret);
  const msg = new Uint8Array(8);
  let c = BigInt(counter);
  for (let i = 7; i >= 0; i--) { msg[i] = Number(c & 255n); c >>= 8n; }
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const offset = sig[sig.length - 1] & 15;
  const code = ((sig[offset] & 127) << 24) | (sig[offset + 1] << 16) | (sig[offset + 2] << 8) | sig[offset + 3];
  return String(code % (10 ** digits)).padStart(digits, "0");
}
export async function totp(secret, timeMs = Date.now(), digits = 6, period = 30) {
  return hotp(secret, Math.floor(timeMs / 1000 / period), digits);
}
export async function verifyTotp(secret, code, timeMs = Date.now(), window = 1) {
  const given = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(given)) return false;
  const counter = Math.floor(timeMs / 1000 / 30);
  for (let w = -window; w <= window; w++) {
    if (timingSafeEqual(await hotp(secret, counter + w), given)) return true;
  }
  return false;
}
export function otpauthUrl(secret, account, issuer = "Warmbly") {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account || "user")}` +
    `?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

// ---------- Recovery codes ----------
export function generateRecoveryCodes(count = 10) {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const codes = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const raw = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
    codes.push(raw.slice(0, 4) + "-" + raw.slice(4));
  }
  return codes;
}
async function hashRecoveryCodes(codes) {
  const out = [];
  for (const code of codes) out.push({ hash: await sha256Hex(code.replace(/-/g, "").toUpperCase()), used_at: null });
  return JSON.stringify(out);
}
// Consume a recovery code if valid. Returns true exactly once per code.
export async function verifyRecoveryCode(env, userId, code) {
  const row = await dbOne(env, `SELECT recovery_codes_hash FROM user_2fa WHERE user_id=?`, userId).catch(() => null);
  if (!row?.recovery_codes_hash) return false;
  let list = [];
  try { list = JSON.parse(row.recovery_codes_hash); } catch { return false; }
  const hash = await sha256Hex(String(code || "").replace(/[-\s]/g, "").toUpperCase());
  const entry = list.find((e) => !e.used_at && timingSafeEqual(e.hash, hash));
  if (!entry) return false;
  entry.used_at = nowISO();
  await dbRun(env, `UPDATE user_2fa SET recovery_codes_hash=?, updated_at=? WHERE user_id=?`,
    JSON.stringify(list), nowISO(), userId);
  return true;
}

// ---------- Audit + login activity helpers (for coordinator/other slices) ----------
export async function writeAudit(env, { orgId, actorId = null, actorEmail = null, action, entityType = null, entityId = null, detail = null, ip = null }) {
  try {
    await dbRun(env, `INSERT INTO audit_logs (id, org_id, actor_id, actor_email, action, entity_type, entity_id, detail, ip, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, actorId, actorEmail, String(action), entityType, entityId,
      detail ? String(detail).slice(0, 500) : null, ip, nowISO());
    return true;
  } catch { return false; }
}
export async function recordLoginActivity(env, { orgId, userId = null, email = null, event, ip = null, userAgent = null }) {
  try {
    await dbRun(env, `INSERT INTO login_activity (id, org_id, user_id, email, event, ip, user_agent, created_at)
      VALUES (?,?,?,?,?,?,?,?)`, uid(), orgId, userId, email, String(event), ip,
      userAgent ? String(userAgent).slice(0, 300) : null, nowISO());
    return true;
  } catch { return false; }
}

// Workspace 2FA enforcement check for the login path. Coordinator: after
// password verification, if required && !enrolled, block (or force enroll);
// if enrolled, require a TOTP/recovery/email code before minting a session.
export async function checkTwoFactorPolicy(env, orgId, userId) {
  let required = false;
  try {
    const org = await dbOne(env, `SELECT require_2fa FROM organizations WHERE id=?`, orgId);
    required = !!org?.require_2fa;
  } catch {}
  const row = await dbOne(env, `SELECT totp_enabled, email_2fa_enabled FROM user_2fa WHERE user_id=?`, userId).catch(() => null);
  const enrolled = !!(row?.totp_enabled || row?.email_2fa_enabled);
  return { required, enrolled, totp_enabled: !!row?.totp_enabled, email_2fa_enabled: !!row?.email_2fa_enabled,
    ok: !required || enrolled };
}
// Session revocation check for authenticate(): pass the verified JWT payload.
// Revoked when the jti was revoked, the payload epoch is behind the user's
// session_epoch, or the token was issued before the last logout-all.
export async function isSessionRevoked(env, payload) {
  if (!payload?.sub) return false;
  try {
    if (payload.jti) {
      const revoked = await dbOne(env, `SELECT jti FROM revoked_tokens WHERE jti=?`, payload.jti);
      if (revoked) return true;
    }
    const user = await dbOne(env, `SELECT session_epoch, session_epoch_at FROM users WHERE id=?`, payload.sub);
    if (!user) return true;
    if (payload.epoch != null && Number(payload.epoch) < Number(user.session_epoch || 0)) return true;
    if (user.session_epoch_at && payload.iat && payload.iat * 1000 < Date.parse(user.session_epoch_at)) return true;
  } catch {}
  return false;
}

function decryptWithDeps(deps) {
  return async (env, stored) => {
    if (!stored) return null;
    if (deps.v2?.decryptText) return deps.v2.decryptText(stored, env);
    const raw = deps.parseEncryptionKey ? deps.parseEncryptionKey(env.ENCRYPTION_KEY) : null;
    if (!raw) return null;
    try {
      const [ivB64, ctB64] = String(stored).split(":");
      const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: deps.unb64(ivB64) }, key, deps.unb64(ctB64));
      return new TextDecoder().decode(pt);
    } catch { return null; }
  };
}

export function createSecurity(deps) {
  const json = deps.json || ((data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const decryptText = decryptWithDeps(deps);
  const R = (method, path, summary, tag = "Security") => ({ method, path, summary, tag });
  const openapi = [
    R("GET", "/api/security/status", "Two-factor, passkey and workspace security status"),
    R("POST", "/api/security/2fa/enroll", "Start TOTP enrollment or enable email two-factor"),
    R("POST", "/api/security/2fa/verify", "Verify a TOTP code and finish enrollment (recovery codes shown once)"),
    R("POST", "/api/security/2fa/disable", "Disable two-factor authentication"),
    R("POST", "/api/security/2fa/recovery-codes", "Regenerate recovery codes (shown once)"),
    R("POST", "/api/security/2fa/email", "Turn email two-factor on or off"),
    R("POST", "/api/security/2fa/email-code", "Send an email two-factor code"),
    R("GET", "/api/security/login-activity", "Recent sign-in activity"),
    R("POST", "/api/security/logout-all", "Sign out every device and revoke sessions"),
    R("PUT", "/api/security/session-timeout", "Set the workspace session timeout"),
    R("PUT", "/api/security/policy", "Require two-factor for the workspace"),
    R("GET", "/api/security/passkeys", "List passkeys"),
    R("POST", "/api/security/passkeys/register/options", "Begin passkey registration"),
    R("POST", "/api/security/passkeys/register/verify", "Finish passkey registration"),
    R("POST", "/api/security/passkeys/auth/options", "Begin passkey sign-in"),
    R("POST", "/api/security/passkeys/auth/verify", "Finish passkey sign-in"),
    R("DELETE", "/api/security/passkeys/{id}", "Remove a passkey"),
    R("GET", "/api/audit-logs", "Audit log with filters", "Audit"),
    R("GET", "/api/audit-logs/export", "Export the audit log as CSV", "Audit"),
    R("GET", "/api/failed-sends", "Failed and bounced sends", "Deliverability"),
  ];

  const audit = (env, auth, action, entityType, entityId, detail, req) =>
    writeAudit(env, { orgId: auth.org_id, actorId: auth.user_id || null, actorEmail: auth.email || null,
      action, entityType, entityId, detail, ip: req?.headers.get("cf-connecting-ip") || null });

  async function twoFactorRow(env, userId) {
    return dbOne(env, `SELECT * FROM user_2fa WHERE user_id=?`, userId).catch(() => null);
  }
  async function confirmIdentity(env, auth, d) {
    // Accept a TOTP code, a recovery code, or the account password.
    const row = await twoFactorRow(env, auth.user_id);
    if (d.code && row?.totp_secret_encrypted) {
      const secret = await decryptText(env, row.totp_secret_encrypted);
      if (secret && (await verifyTotp(secret, d.code))) return true;
    }
    if (d.recovery_code && (await verifyRecoveryCode(env, auth.user_id, d.recovery_code))) return true;
    if (d.password && deps.verifyPassword) {
      const user = await dbOne(env, `SELECT password_hash FROM users WHERE id=?`, auth.user_id);
      if (user && (await deps.verifyPassword(String(d.password), user.password_hash))) return true;
    }
    return false;
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api") return null;
    const method = req.method;
    const orgId = auth.org_id;

    // ---- Audit log (merges audit_logs with the legacy activity table) ----
    if (seg[1] === "audit-logs") {
      const roleErr = requireRole(auth, ["owner", "admin"]); if (roleErr) return roleErr;
      const filters = [], binds = [orgId];
      const action = url.searchParams.get("action");
      const actor = url.searchParams.get("actor");
      const from = url.searchParams.get("from"), to = url.searchParams.get("to");
      const search = url.searchParams.get("search");
      const build = (table, actorCol) => {
        const f = [`org_id=?`], b = [orgId];
        if (action) { f.push("action=?"); b.push(action); }
        if (actor) { f.push(`${actorCol} LIKE ?`); b.push(`%${actor}%`); }
        if (from) { f.push("created_at>=?"); b.push(from); }
        if (to) { f.push("created_at<=?"); b.push(to); }
        if (search) { f.push("(action LIKE ? OR detail LIKE ?)"); b.push(`%${search}%`, `%${search}%`); }
        return { where: f.join(" AND "), binds: b };
      };
      const a = build("audit_logs", "actor_email");
      const bq = build("activity", "actor");
      const union = `
        SELECT id, actor_id, actor_email, action, entity_type, entity_id, detail, ip, created_at FROM audit_logs WHERE ${a.where}
        UNION ALL
        SELECT id, NULL AS actor_id, actor AS actor_email, action, entity_type, entity_id, detail, NULL AS ip, created_at FROM activity WHERE ${bq.where}`;
      if (method === "GET" && seg[2] === "export") {
        const rows = await dbAll(env, `SELECT * FROM (${union}) ORDER BY created_at DESC, id DESC LIMIT 5000`, ...a.binds, ...bq.binds);
        const csvCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
        const csv = ["created_at,actor_email,action,entity_type,entity_id,detail,ip",
          ...rows.map((r) => [r.created_at, r.actor_email, r.action, r.entity_type, r.entity_id, r.detail, r.ip].map(csvCell).join(","))].join("\n");
        await audit(env, auth, "audit_log_exported", "audit_log", null, `${rows.length} rows`, req);
        return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="warmbly-audit-log.csv"` } });
      }
      if (method === "GET" && !seg[2]) {
        const limit = pageLimit(url), cw = cursorWhere(url);
        const rows = await dbAll(env, `SELECT * FROM (${union}) WHERE 1=1${cw.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
          ...a.binds, ...bq.binds, ...cw.binds, limit + 1);
        return json(pageResult(rows, limit));
      }
      return failCode("Not found.", 404, "not_found");
    }

    // ---- Failed sends ----
    if (seg[1] === "failed-sends" && method === "GET" && !seg[2]) {
      const limit = pageLimit(url), cw = cursorWhere(url);
      const status = url.searchParams.get("status");
      const statuses = status && ["failed", "bounced"].includes(status) ? [status] : ["failed", "bounced"];
      const rows = await dbAll(env, `SELECT s.id, s.campaign_id, s.mailbox_id, s.contact_id, s.to_email, s.subject,
          s.status, s.error, s.scheduled_at, s.sent_at, s.created_at, c.name AS campaign_name, m.email AS mailbox_email
        FROM scheduled_sends s
        LEFT JOIN campaigns c ON c.id=s.campaign_id
        LEFT JOIN mailboxes m ON m.id=s.mailbox_id
        WHERE s.org_id=? AND s.status IN (${statuses.map(() => "?").join(",")})${cw.sql.replace(/created_at/g, "s.created_at").replace(/id </g, "s.id <")}
        ORDER BY s.created_at DESC, s.id DESC LIMIT ?`, orgId, ...statuses, ...cw.binds, limit + 1);
      return json(pageResult(rows, limit));
    }

    if (seg[1] !== "security") return null;
    const sessionOnly = () => (auth.via === "api_key" || !auth.user_id)
      ? failCode("Sign in with your account to manage security settings. API keys cannot change them.", 403, "session_required")
      : null;

    if (method === "GET" && seg[2] === "status" && !seg[3]) {
      const row = auth.user_id ? await twoFactorRow(env, auth.user_id) : null;
      let recoveryRemaining = 0;
      try { recoveryRemaining = (JSON.parse(row?.recovery_codes_hash || "[]")).filter((e) => !e.used_at).length; } catch {}
      let org = null;
      try { org = await dbOne(env, `SELECT require_2fa, session_timeout_minutes FROM organizations WHERE id=?`, orgId); } catch {}
      const passkeys = auth.user_id
        ? await dbAll(env, `SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id=? ORDER BY created_at DESC`, auth.user_id).catch(() => [])
        : [];
      return json({
        totp_enabled: !!row?.totp_enabled,
        totp_pending: !!row?.totp_secret_encrypted && !row?.totp_enabled,
        email_2fa_enabled: !!row?.email_2fa_enabled,
        recovery_codes_remaining: recoveryRemaining,
        passkeys,
        workspace: {
          require_2fa: !!org?.require_2fa,
          session_timeout_minutes: org?.session_timeout_minutes ?? 10080,
        },
      });
    }

    if (seg[2] === "2fa" && seg[3] === "enroll" && method === "POST") {
      const sErr = sessionOnly(); if (sErr) return sErr;
      const d = await bodyJSON(req);
      const t = nowISO();
      if (d.method === "email") {
        await dbRun(env, `INSERT INTO user_2fa (user_id, org_id, email_2fa_enabled, created_at, updated_at) VALUES (?,?,1,?,?)
          ON CONFLICT(user_id) DO UPDATE SET email_2fa_enabled=1, updated_at=excluded.updated_at`,
          auth.user_id, orgId, t, t);
        await audit(env, auth, "email_2fa_enabled", "user", auth.user_id, "", req);
        return json({ method: "email", email_2fa_enabled: true });
      }
      const secret = generateTotpSecret();
      const encrypted = deps.encryptCredential ? await deps.encryptCredential(secret, env) : null;
      if (!encrypted) return failCode("Server is not configured: ENCRYPTION_KEY is missing, so the authenticator secret cannot be stored.", 503, "not_configured");
      await dbRun(env, `INSERT INTO user_2fa (user_id, org_id, totp_secret_encrypted, totp_enabled, created_at, updated_at)
        VALUES (?,?,?,0,?,?)
        ON CONFLICT(user_id) DO UPDATE SET totp_secret_encrypted=excluded.totp_secret_encrypted,
          totp_enabled=CASE WHEN user_2fa.totp_enabled=1 THEN 1 ELSE 0 END, updated_at=excluded.updated_at`,
        auth.user_id, orgId, encrypted, t, t);
      return json({ method: "totp", secret, otpauth_url: otpauthUrl(secret, auth.email),
        note: "Add this secret to your authenticator app, then verify a code to finish enrollment." });
    }

    if (seg[2] === "2fa" && seg[3] === "verify" && method === "POST") {
      const sErr = sessionOnly(); if (sErr) return sErr;
      const d = await bodyJSON(req);
      const row = await twoFactorRow(env, auth.user_id);
      if (!row?.totp_secret_encrypted) return failCode("Start authenticator enrollment first.", 400, "not_enrolled");
      const secret = await decryptText(env, row.totp_secret_encrypted);
      if (!secret || !(await verifyTotp(secret, d.code))) {
        await recordLoginActivity(env, { orgId, userId: auth.user_id, email: auth.email, event: "2fa_verify_failed",
          ip: req.headers.get("cf-connecting-ip"), userAgent: req.headers.get("user-agent") });
        return failCode("That code did not match. Check your authenticator app and try again.", 400, "invalid_code");
      }
      const codes = generateRecoveryCodes(10);
      const t = nowISO();
      await dbRun(env, `UPDATE user_2fa SET totp_enabled=1, recovery_codes_hash=?, enrolled_at=?, verified_at=?, updated_at=? WHERE user_id=?`,
        await hashRecoveryCodes(codes), t, t, t, auth.user_id);
      await audit(env, auth, "totp_2fa_enabled", "user", auth.user_id, "", req);
      return json({ totp_enabled: true, recovery_codes: codes,
        note: "Store these recovery codes somewhere safe. Each one works once, and they will not be shown again." });
    }

    if (seg[2] === "2fa" && seg[3] === "disable" && method === "POST") {
      const sErr = sessionOnly(); if (sErr) return sErr;
      const policy = await checkTwoFactorPolicy(env, orgId, auth.user_id);
      if (policy.required) return failCode("Your workspace requires two-factor authentication, so it cannot be turned off.", 403, "2fa_required");
      const d = await bodyJSON(req);
      if (!(await confirmIdentity(env, auth, d))) {
        return failCode("Confirm with a current authenticator code, a recovery code, or your password.", 403, "confirmation_required");
      }
      await dbRun(env, `UPDATE user_2fa SET totp_enabled=0, totp_secret_encrypted=NULL, email_2fa_enabled=0, recovery_codes_hash=NULL, updated_at=? WHERE user_id=?`,
        nowISO(), auth.user_id);
      await audit(env, auth, "2fa_disabled", "user", auth.user_id, "", req);
      return json({ totp_enabled: false, email_2fa_enabled: false });
    }

    if (seg[2] === "2fa" && seg[3] === "recovery-codes" && method === "POST") {
      const sErr = sessionOnly(); if (sErr) return sErr;
      const row = await twoFactorRow(env, auth.user_id);
      if (!row?.totp_enabled && !row?.email_2fa_enabled) return failCode("Turn on two-factor authentication first.", 400, "not_enrolled");
      const d = await bodyJSON(req);
      if (!(await confirmIdentity(env, auth, d))) {
        return failCode("Confirm with a current authenticator code, a recovery code, or your password.", 403, "confirmation_required");
      }
      const codes = generateRecoveryCodes(10);
      await dbRun(env, `UPDATE user_2fa SET recovery_codes_hash=?, updated_at=? WHERE user_id=?`,
        await hashRecoveryCodes(codes), nowISO(), auth.user_id);
      await audit(env, auth, "recovery_codes_regenerated", "user", auth.user_id, "", req);
      return json({ recovery_codes: codes, note: "Store these recovery codes somewhere safe. Previous codes no longer work." });
    }

    if (seg[2] === "2fa" && seg[3] === "email" && method === "POST") {
      const sErr = sessionOnly(); if (sErr) return sErr;
      const d = await bodyJSON(req);
      const enabled = d.enabled ? 1 : 0;
      if (!enabled) {
        const policy = await checkTwoFactorPolicy(env, orgId, auth.user_id);
        const row = await twoFactorRow(env, auth.user_id);
        if (policy.required && !row?.totp_enabled) {
          return failCode("Your workspace requires two-factor authentication. Enable an authenticator app before turning email codes off.", 403, "2fa_required");
        }
      }
      const t = nowISO();
      await dbRun(env, `INSERT INTO user_2fa (user_id, org_id, email_2fa_enabled, created_at, updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(user_id) DO UPDATE SET email_2fa_enabled=excluded.email_2fa_enabled, updated_at=excluded.updated_at`,
        auth.user_id, orgId, enabled, t, t);
      await audit(env, auth, enabled ? "email_2fa_enabled" : "email_2fa_disabled", "user", auth.user_id, "", req);
      return json({ email_2fa_enabled: !!enabled });
    }

    if (seg[2] === "2fa" && seg[3] === "email-code" && method === "POST") {
      const sErr = sessionOnly(); if (sErr) return sErr;
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const id = uid(), t = nowISO();
      const expires = new Date(Date.now() + 10 * 60000).toISOString();
      await dbRun(env, `INSERT INTO security_challenges (id, user_id, org_id, kind, challenge, expires_at, created_at)
        VALUES (?,?,?,'email_2fa',?,?,?)`, id, auth.user_id, orgId, await sha256Hex(code), expires, t);
      // Delivery is the coordinator's mailer; when no sender is wired the
      // response says so honestly instead of pretending a code was sent.
      let sent = false;
      if (typeof deps.onSecurityEmail === "function") {
        try { sent = !!(await deps.onSecurityEmail(env, { email: auth.email, code, purpose: "email_2fa", expires_at: expires })); } catch {}
      }
      return json({ sent, expires_at: expires,
        ...(sent ? {} : { note: "Email code delivery is not configured on this instance yet. Use an authenticator app or a recovery code." }) });
    }

    if (method === "GET" && seg[2] === "login-activity" && !seg[3]) {
      const limit = pageLimit(url), cw = cursorWhere(url);
      const workspaceScope = url.searchParams.get("scope") === "workspace" && ["owner", "admin"].includes(auth.role || "");
      const rows = workspaceScope
        ? await dbAll(env, `SELECT * FROM login_activity WHERE org_id=?${cw.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
            orgId, ...cw.binds, limit + 1)
        : await dbAll(env, `SELECT * FROM login_activity WHERE org_id=? AND user_id=?${cw.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
            orgId, auth.user_id, ...cw.binds, limit + 1);
      return json(pageResult(rows, limit));
    }

    if (method === "POST" && seg[2] === "logout-all" && !seg[3]) {
      const sErr = sessionOnly(); if (sErr) return sErr;
      const t = nowISO();
      await dbRun(env, `UPDATE users SET session_epoch=COALESCE(session_epoch,0)+1, session_epoch_at=? WHERE id=?`, t, auth.user_id);
      if (auth.jti) {
        await dbRun(env, `INSERT OR IGNORE INTO revoked_tokens (jti, user_id, org_id, revoked_at) VALUES (?,?,?,?)`,
          auth.jti, auth.user_id, orgId, t);
      }
      await audit(env, auth, "logout_all_devices", "user", auth.user_id, "", req);
      await recordLoginActivity(env, { orgId, userId: auth.user_id, email: auth.email, event: "logout_all",
        ip: req.headers.get("cf-connecting-ip"), userAgent: req.headers.get("user-agent") });
      return json({ logged_out_everywhere: true, note: "Every session, including this one, must sign in again." });
    }

    if ((method === "PUT" || method === "PATCH") && seg[2] === "session-timeout" && !seg[3]) {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const roleErr = requireRole(auth, ["owner", "admin"]); if (roleErr) return roleErr;
      const d = await bodyJSON(req);
      const minutes = Math.round(Number(d.minutes));
      if (!Number.isFinite(minutes) || minutes < 15 || minutes > 43200) {
        return failCode("Session timeout must be between 15 minutes and 30 days.", 400, "invalid_timeout");
      }
      await dbRun(env, `UPDATE organizations SET session_timeout_minutes=? WHERE id=?`, minutes, orgId);
      await audit(env, auth, "session_timeout_changed", "organization", orgId, `${minutes} minutes`, req);
      return json({ session_timeout_minutes: minutes });
    }

    if ((method === "PUT" || method === "PATCH") && seg[2] === "policy" && !seg[3]) {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const roleErr = requireRole(auth, ["owner", "admin"]); if (roleErr) return roleErr;
      const d = await bodyJSON(req);
      const required = d.require_2fa ? 1 : 0;
      await dbRun(env, `UPDATE organizations SET require_2fa=? WHERE id=?`, required, orgId);
      await audit(env, auth, required ? "2fa_enforcement_enabled" : "2fa_enforcement_disabled", "organization", orgId, "", req);
      return json({ require_2fa: !!required });
    }

    // ---- Passkeys (WebAuthn ceremony structure) ----
    if (seg[2] === "passkeys") {
      if (method === "GET" && !seg[3]) {
        const sErr = sessionOnly(); if (sErr) return sErr;
        return json(await dbAll(env, `SELECT id, name, transports, created_at, last_used_at FROM passkeys WHERE user_id=? ORDER BY created_at DESC`, auth.user_id));
      }
      if (method === "POST" && seg[3] === "register" && seg[4] === "options") {
        const sErr = sessionOnly(); if (sErr) return sErr;
        const challenge = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
        const expires = new Date(Date.now() + 5 * 60000).toISOString();
        await dbRun(env, `INSERT INTO security_challenges (id, user_id, org_id, kind, challenge, expires_at, created_at)
          VALUES (?,?,?,'passkey_register',?,?,?)`, uid(), auth.user_id, orgId, challenge, expires, nowISO());
        const host = new URL(req.url).hostname;
        return json({
          challenge, expires_at: expires,
          rp: { id: host, name: "Warmbly" },
          user: { id: auth.user_id, name: auth.email || auth.user_id, displayName: auth.email || "Warmbly user" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
          authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
          timeout: 300000, attestation: "none",
        });
      }
      if (method === "POST" && seg[3] === "register" && seg[4] === "verify") {
        const sErr = sessionOnly(); if (sErr) return sErr;
        const d = await bodyJSON(req);
        if (!d.credential_id || !d.challenge) return failCode("credential_id and challenge are required.", 400, "invalid_passkey");
        const pending = await dbOne(env, `SELECT * FROM security_challenges
          WHERE user_id=? AND kind='passkey_register' AND challenge=? AND expires_at>?`, auth.user_id, String(d.challenge), nowISO());
        if (!pending) return failCode("That registration challenge expired. Start again.", 400, "challenge_expired");
        await dbRun(env, `DELETE FROM security_challenges WHERE id=?`, pending.id);
        const existing = await dbOne(env, `SELECT id FROM passkeys WHERE credential_id=?`, String(d.credential_id));
        if (existing) return failCode("That passkey is already registered.", 409, "passkey_exists");
        const id = uid();
        await dbRun(env, `INSERT INTO passkeys (id, user_id, org_id, credential_id, public_key, counter, transports, name, created_at)
          VALUES (?,?,?,?,?,?,?,?,?)`,
          id, auth.user_id, orgId, String(d.credential_id), d.public_key ? String(d.public_key) : null,
          Number(d.counter || 0), JSON.stringify(d.transports || []), String(d.name || "Passkey").slice(0, 80), nowISO());
        await audit(env, auth, "passkey_registered", "passkey", id, d.name || "Passkey", req);
        return json({ id, name: d.name || "Passkey", registered: true }, 201);
      }
      if (method === "POST" && seg[3] === "auth" && seg[4] === "options") {
        const d = await bodyJSON(req);
        const challenge = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
        const expires = new Date(Date.now() + 5 * 60000).toISOString();
        await dbRun(env, `INSERT INTO security_challenges (id, user_id, org_id, kind, challenge, expires_at, created_at)
          VALUES (?,?,?,'passkey_auth',?,?,?)`, uid(), auth.user_id || null, orgId, challenge, expires, nowISO());
        const mine = auth.user_id
          ? await dbAll(env, `SELECT credential_id, transports FROM passkeys WHERE user_id=?`, auth.user_id)
          : [];
        return json({ challenge, expires_at: expires, timeout: 300000, userVerification: "preferred",
          allowCredentials: mine.map((p) => ({ type: "public-key", id: p.credential_id,
            transports: (() => { try { return JSON.parse(p.transports || "[]"); } catch { return []; } })() })) });
      }
      if (method === "POST" && seg[3] === "auth" && seg[4] === "verify") {
        const d = await bodyJSON(req);
        if (!d.credential_id || !d.challenge) return failCode("credential_id and challenge are required.", 400, "invalid_passkey");
        const pending = await dbOne(env, `SELECT * FROM security_challenges
          WHERE org_id=? AND kind='passkey_auth' AND challenge=? AND expires_at>?`, orgId, String(d.challenge), nowISO());
        if (!pending) return failCode("That sign-in challenge expired. Start again.", 400, "challenge_expired");
        const passkey = await dbOne(env, `SELECT * FROM passkeys WHERE credential_id=? AND org_id=?`, String(d.credential_id), orgId);
        if (!passkey) return failCode("Passkey not recognized for this workspace.", 401, "unknown_passkey");
        await dbRun(env, `DELETE FROM security_challenges WHERE id=?`, pending.id);
        // NOTE: assertion signature verification against the stored public key
        // is fixture-level in this slice; the coordinator must verify the
        // WebAuthn assertion before minting a session from this result.
        await dbRun(env, `UPDATE passkeys SET counter=?, last_used_at=? WHERE id=?`,
          Math.max(Number(passkey.counter || 0), Number(d.counter || 0)), nowISO(), passkey.id);
        await recordLoginActivity(env, { orgId, userId: passkey.user_id, event: "passkey_signin",
          ip: req.headers.get("cf-connecting-ip"), userAgent: req.headers.get("user-agent") });
        return json({ verified: true, user_id: passkey.user_id, org_id: orgId, passkey_id: passkey.id });
      }
      if (method === "DELETE" && seg[3] && !seg[4]) {
        const sErr = sessionOnly(); if (sErr) return sErr;
        const r = await dbRun(env, `DELETE FROM passkeys WHERE id=? AND user_id=?`, seg[3], auth.user_id);
        if (!changesOf(r)) return failCode("Passkey not found.", 404, "not_found");
        await audit(env, auth, "passkey_removed", "passkey", seg[3], "", req);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    return failCode("Not found.", 404, "not_found");
  }

  async function cron(env) {
    try { await dbRun(env, `DELETE FROM security_challenges WHERE expires_at<?`, nowISO()); } catch {}
    try { await dbRun(env, `DELETE FROM login_activity WHERE created_at<?`,
      new Date(Date.now() - 30 * 86400000).toISOString()); } catch {}
    try { await dbRun(env, `DELETE FROM revoked_tokens WHERE expires_at IS NOT NULL AND expires_at<?`, nowISO()); } catch {}
  }

  const ui = `<script>
window.registerSection("security", "Security", function () {
  shell(head("Security", "Two-factor authentication, passkeys, sign-in activity and workspace security policy."));
  Promise.all([
    api("/api/security/status").catch(function () { return null; }),
    api("/api/security/login-activity?limit=15").catch(function () { return { data: [] }; }),
    api("/api/audit-logs?limit=15").catch(function () { return { data: [] }; }),
    api("/api/failed-sends?limit=15").catch(function () { return { data: [] }; })
  ]).then(function (r) {
    var s = r[0] || {}, activity = (r[1] && r[1].data) || [], auditRows = (r[2] && r[2].data) || [], failed = (r[3] && r[3].data) || [];
    var activityRows = activity.map(function (a) {
      return "<tr><td>" + esc(String(a.event).replace(/_/g, " ")) + "</td><td>" + esc(a.email || "") + "</td><td>" + esc(a.ip || "") + '</td><td class="muted">' + fmtDate(a.created_at) + "</td></tr>";
    });
    var auditHtml = auditRows.map(function (a) {
      return "<tr><td>" + esc(String(a.action).replace(/_/g, " ")) + "</td><td>" + esc(a.actor_email || "") + "</td><td>" + esc(a.detail || "") + '</td><td class="muted">' + fmtDate(a.created_at) + "</td></tr>";
    });
    var failedRows = failed.map(function (f) {
      return "<tr><td>" + esc(f.to_email) + "</td><td>" + statusBadge(f.status) + "</td><td>" + esc(f.error || "") + "</td><td>" + esc(f.campaign_name || "") + '</td><td class="muted">' + fmtDate(f.created_at) + "</td></tr>";
    });
    var passkeyRows = (s.passkeys || []).map(function (p) {
      return "<tr><td>" + esc(p.name || "Passkey") + '</td><td class="muted">Added ' + fmtDate(p.created_at) + "</td>"
        + '<td class="muted">Last used ' + fmtDate(p.last_used_at) + '</td><td><button class="btn-ghost" onclick="secRemovePasskey(' + q(p.id) + ')">Remove</button></td></tr>';
    });
    shell(head("Security", "Two-factor authentication, passkeys, sign-in activity and workspace security policy.")
      + '<div class="card"><h2>Two-factor authentication</h2>'
      + "<p>" + (s.totp_enabled ? badge("Authenticator app on", "badge-green") : badge("Authenticator app off", "badge-gray")) + " "
      + (s.email_2fa_enabled ? badge("Email codes on", "badge-green") : badge("Email codes off", "badge-gray")) + "</p>"
      + '<p class="muted">' + Number(s.recovery_codes_remaining || 0) + " recovery codes remaining.</p>"
      + '<div class="row">'
      + (s.totp_enabled
          ? '<button class="btn-ghost" onclick="secRecovery()">Regenerate recovery codes</button><button class="btn-ghost" onclick="secDisable2fa()">Turn off two-factor</button>'
          : '<button class="btn" onclick="secEnrollTotp()">Set up authenticator app</button>')
      + '<button class="btn-ghost" onclick="secEmail2fa(' + (s.email_2fa_enabled ? "false" : "true") + ')">'
      + (s.email_2fa_enabled ? "Turn off email codes" : "Turn on email codes") + "</button>"
      + '<button class="btn-ghost" onclick="secLogoutAll()">Sign out everywhere</button></div></div>'
      + '<div class="card"><h2>Workspace policy</h2><p class="muted">'
      + ((s.workspace && s.workspace.require_2fa) ? "Two-factor authentication is required for everyone in this workspace." : "Two-factor authentication is optional for this workspace.")
      + " Sessions last " + Math.round(((s.workspace || {}).session_timeout_minutes || 10080) / 60) + " hours.</p>"
      + '<div class="row"><button class="btn-ghost" onclick="secPolicy(' + ((s.workspace && s.workspace.require_2fa) ? "false" : "true") + ')">'
      + ((s.workspace && s.workspace.require_2fa) ? "Stop requiring two-factor" : "Require two-factor for everyone") + "</button>"
      + '<button class="btn-ghost" onclick="secTimeout()">Session timeout</button></div></div>'
      + "<h2>Passkeys</h2>" + table(["Name", "Added", "Last used", ""], passkeyRows)
      + '<div class="row" style="margin:12px 0"><button class="btn-ghost" onclick="secAddPasskey()">Add a passkey</button></div>'
      + "<h2>Sign-in activity</h2>" + table(["Event", "Account", "IP address", "When"], activityRows)
      + '<h2>Audit log</h2><div class="row" style="margin-bottom:12px"><button class="btn-ghost" onclick="secExportAudit()">Export audit log (CSV)</button></div>'
      + table(["Action", "Actor", "Detail", "When"], auditHtml)
      + "<h2>Failed sends</h2>" + table(["Recipient", "Status", "Error", "Campaign", "When"], failedRows));
  }).catch(function (e) { toast(e.message || e, "error"); });
});
function secEnrollTotp() {
  api("/api/security/2fa/enroll", { method: "POST", body: { method: "totp" } }).then(function (r) {
    openForm("Set up authenticator app", [
      { name: "code", label: "Six-digit code from your authenticator app", placeholder: "123456",
        help: "Add this secret to your authenticator app first: " + r.secret }
    ], function (d) {
      return api("/api/security/2fa/verify", { method: "POST", body: { code: d.code } }).then(function (v) {
        showResult("Recovery codes", '<p class="sub">Store these somewhere safe. Each code works once and they will not be shown again.</p>'
          + '<div class="card"><code style="word-break:break-all">' + esc((v.recovery_codes || []).join("  ")) + "</code></div>");
        return true;
      });
    }, "Verify and turn on");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function secConfirmForm(title, path, done) {
  openForm(title, [
    { name: "code", label: "Authenticator code", placeholder: "123456" },
    { name: "password", label: "Or your password", type: "password", autocomplete: "current-password" }
  ], function (d) {
    return api(path, { method: "POST", body: { code: d.code, password: d.password } }).then(done);
  }, "Confirm");
}
function secDisable2fa() {
  secConfirmForm("Turn off two-factor authentication", "/api/security/2fa/disable", function () {
    toast("Two-factor authentication is off.", "success");
  });
}
function secRecovery() {
  secConfirmForm("Regenerate recovery codes", "/api/security/2fa/recovery-codes", function (v) {
    showResult("New recovery codes", '<p class="sub">Previous codes no longer work. Store these somewhere safe.</p>'
      + '<div class="card"><code style="word-break:break-all">' + esc((v.recovery_codes || []).join("  ")) + "</code></div>");
    return true;
  });
}
function secEmail2fa(enabled) {
  api("/api/security/2fa/email", { method: "POST", body: { enabled: enabled } }).then(function () {
    toast(enabled ? "Email codes are on." : "Email codes are off.", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function secLogoutAll() {
  confirmModal("Sign out everywhere?", "Every session on every device, including this one, will need to sign in again.", "Sign out everywhere", function () {
    return api("/api/security/logout-all", { method: "POST", body: {} }).then(function () { logout(); });
  });
}
function secPolicy(required) {
  api("/api/security/policy", { method: "PUT", body: { require_2fa: required } }).then(function () {
    toast(required ? "Two-factor is now required for this workspace." : "Two-factor is now optional.", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function secTimeout() {
  openForm("Session timeout", [
    { name: "hours", label: "Sessions last (hours)", type: "number", value: 168 }
  ], function (d) {
    return api("/api/security/session-timeout", { method: "PUT", body: { minutes: Math.round(Number(d.hours) * 60) } })
      .then(function () { toast("Session timeout saved.", "success"); });
  }, "Save timeout");
}
function secExportAudit() {
  fetch("/api/audit-logs/export", { headers: { Authorization: "Bearer " + token } }).then(function (r) {
    if (!r.ok) throw new Error("Export failed (" + r.status + ")");
    return r.blob();
  }).then(function (blob) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "warmbly-audit-log.csv";
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function secB64urlToBytes(s) {
  var b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  var bin = atob(b64), out = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function secBytesToB64url(buf) {
  var bytes = new Uint8Array(buf), bin = "";
  bytes.forEach(function (b) { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
}
function secAddPasskey() {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    toast("Passkeys are not supported in this browser.", "error"); return;
  }
  api("/api/security/passkeys/register/options", { method: "POST", body: {} }).then(function (opts) {
    var challengeHex = opts.challenge, challenge = new Uint8Array(challengeHex.length / 2);
    for (var i = 0; i < challenge.length; i++) challenge[i] = parseInt(challengeHex.substr(i * 2, 2), 16);
    return navigator.credentials.create({ publicKey: {
      challenge: challenge,
      rp: opts.rp,
      user: { id: new TextEncoder().encode(opts.user.id), name: opts.user.name, displayName: opts.user.displayName },
      pubKeyCredParams: opts.pubKeyCredParams,
      authenticatorSelection: opts.authenticatorSelection,
      timeout: opts.timeout, attestation: opts.attestation
    } }).then(function (cred) {
      var publicKey = cred.response.getPublicKey ? cred.response.getPublicKey() : null;
      return api("/api/security/passkeys/register/verify", { method: "POST", body: {
        credential_id: secBytesToB64url(cred.rawId),
        public_key: publicKey ? secBytesToB64url(publicKey) : null,
        transports: cred.response.getTransports ? cred.response.getTransports() : [],
        name: "Passkey", challenge: opts.challenge
      } });
    });
  }).then(function () {
    toast("Passkey added.", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function secRemovePasskey(id) {
  confirmModal("Remove this passkey?", "You will no longer be able to sign in with it.", "Remove passkey", function () {
    return api("/api/security/passkeys/" + id, { method: "DELETE" }).then(function () {
      toast("Passkey removed.", "success"); render();
    });
  });
}
</script>`;

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS user_2fa (user_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, totp_secret_encrypted TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, email_2fa_enabled INTEGER NOT NULL DEFAULT 0, recovery_codes_hash TEXT, enrolled_at TEXT, verified_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS login_activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT, email TEXT, event TEXT NOT NULL, ip TEXT, user_agent TEXT, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_login_activity_org ON login_activity(org_id, created_at DESC, id DESC)`,
      `CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor_id TEXT, actor_email TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, ip TEXT, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_logs_org ON audit_logs(org_id, created_at DESC, id DESC)`,
      `CREATE TABLE IF NOT EXISTS revoked_tokens (jti TEXT PRIMARY KEY, user_id TEXT, org_id TEXT, revoked_at TEXT NOT NULL, expires_at TEXT)`,
      `CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, org_id TEXT NOT NULL, credential_id TEXT NOT NULL UNIQUE, public_key TEXT, counter INTEGER NOT NULL DEFAULT 0, transports TEXT, name TEXT, created_at TEXT NOT NULL, last_used_at TEXT)`,
      `CREATE TABLE IF NOT EXISTS security_challenges (id TEXT PRIMARY KEY, user_id TEXT, org_id TEXT, kind TEXT NOT NULL, challenge TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL)`,
    ],
    columns: {
      users: [
        ["session_epoch", "INTEGER NOT NULL DEFAULT 0"],
        ["session_epoch_at", "TEXT"],
      ],
      organizations: [
        ["require_2fa", "INTEGER NOT NULL DEFAULT 0"],
        ["session_timeout_minutes", "INTEGER NOT NULL DEFAULT 10080"],
      ],
    },
    routes,
    publicRoutes: async () => null,
    cron,
    queue: async () => false,
    hooks: {},
    ui, openapi,
  };
}
