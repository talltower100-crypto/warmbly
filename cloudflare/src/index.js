// Warmbly — Cloudflare-native edition v1.
// Single self-contained Worker module: dashboard UI + REST API + campaign/warmup
// engines + tracking, backed by D1, Queues and Cron Triggers.
// Transport is simulated/dry-run only: no real email is ever sent from here.
// Connecting a mailbox provider (Gmail / Microsoft / SMTP) is what enables
// live sending; until then sends are recorded as simulated_sent.

const VERSION = "1.0.0";
const enc = new TextEncoder();
const dec = new TextDecoder();
let migrated = false;

const uid = () => crypto.randomUUID();
const nowISO = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);
const clampInt = (v, d, lo, hi) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const isEmail = (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
const domainOf = (email) => String(email || "").split("@")[1]?.toLowerCase() || "";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function b64url(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64 = (buf) => { const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf); let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (str) => { const bin = atob(str); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
function timingSafeEqual(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
async function sha256Hex(text) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(text))); }

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  return b64(salt) + ":" + b64(bits);
}
async function verifyPassword(password, stored) {
  try {
    const [saltB64, hashB64] = String(stored || "").split(":");
    if (!saltB64 || !hashB64) return false;
    const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: unb64(saltB64), iterations: 100000, hash: "SHA-256" }, key, 256);
    return timingSafeEqual(b64(bits), hashB64);
  } catch { return false; }
}
async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function signJWT(payload, secret) {
  const head = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(head + "." + body));
  return head + "." + body + "." + b64url(sig);
}
async function verifyJWT(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), b64urlDecode(parts[2]), enc.encode(parts[0] + "." + parts[1]));
  if (!ok) return null;
  try {
    const payload = JSON.parse(dec.decode(b64urlDecode(parts[1])));
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}
// Warmup task token: "<taskId>.<hmac>" — recipient-bound, verifiable offline.
async function signToken(taskId, secret) {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode("warmup:" + taskId));
  return taskId + "." + b64url(sig);
}
async function verifyToken(token, secret) {
  const i = String(token || "").lastIndexOf(".");
  if (i < 1) return null;
  const taskId = token.slice(0, i);
  const expected = await signToken(taskId, secret);
  return timingSafeEqual(expected, token) ? taskId : null;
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
    const bytes = unb64(s.replace(/-/g, "+").replace(/_/g, "/"));
    return bytes.length === 32 ? bytes : null;
  } catch { return null; }
}
async function encryptCredential(plaintext, env) {
  const raw = parseEncryptionKey(env.ENCRYPTION_KEY);
  if (!raw) return null;
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext));
  return b64(iv) + ":" + b64(ct);
}
// Warmup ramp: start 10/day, +1/day, ceiling 40/day (upstream defaults).
function rampFor(participant, onDate = new Date()) {
  const start = participant.ramp_start ?? 10;
  const increment = participant.ramp_increment ?? 1;
  const ceiling = participant.ramp_ceiling ?? 40;
  const joined = participant.joined_at ? new Date(participant.joined_at) : onDate;
  const days = Math.max(0, Math.floor((onDate - joined) / 86400000));
  return Math.min(ceiling, start + days * increment);
}

// ---------- D1 helpers ----------
const all = async (env, sql, ...binds) => (await env.DB.prepare(sql).bind(...binds).all()).results || [];
const one = async (env, sql, ...binds) => (await env.DB.prepare(sql).bind(...binds).first()) || null;
const run = (env, sql, ...binds) => env.DB.prepare(sql).bind(...binds).run();

const TABLES = [
  `CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, provider TEXT NOT NULL DEFAULT 'smtp', status TEXT NOT NULL DEFAULT 'connected', daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, warmup_enabled INTEGER NOT NULL DEFAULT 1, health_score INTEGER NOT NULL DEFAULT 90, spam_reports INTEGER NOT NULL DEFAULT 0, bounces INTEGER NOT NULL DEFAULT 0, sends_total INTEGER NOT NULL DEFAULT 0, credential_encrypted TEXT, last_synced_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT NOT NULL DEFAULT 'active', custom TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE IF NOT EXISTS lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(list_id, contact_id))`,
  `CREATE TABLE IF NOT EXISTS suppressions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'manual', source TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, email))`,
  `CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', list_id TEXT, daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10, track_opens INTEGER NOT NULL DEFAULT 1, track_clicks INTEGER NOT NULL DEFAULT 1, launched_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS campaign_steps (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_order INTEGER NOT NULL DEFAULT 1, subject TEXT NOT NULL, body TEXT NOT NULL, delay_days INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS campaign_mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(campaign_id, mailbox_id))`,
  `CREATE TABLE IF NOT EXISTS scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT NOT NULL, subject TEXT, status TEXT NOT NULL DEFAULT 'queued', scheduled_at TEXT NOT NULL, sent_at TEXT, tracking_token TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS warmup_pools (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, pool_type TEXT NOT NULL DEFAULT 'regular', description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS warmup_participants (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pool_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', ramp_start INTEGER NOT NULL DEFAULT 10, ramp_increment INTEGER NOT NULL DEFAULT 1, ramp_ceiling INTEGER NOT NULL DEFAULT 40, joined_at TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(pool_id, mailbox_id))`,
  `CREATE TABLE IF NOT EXISTS warmup_tasks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pool_id TEXT, from_mailbox_id TEXT NOT NULL, to_mailbox_id TEXT NOT NULL, task_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued_simulated', token TEXT, subject TEXT, created_at TEXT NOT NULL, completed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS inbox_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, mailbox_id TEXT, contact_id TEXT, campaign_id TEXT, from_email TEXT NOT NULL, from_name TEXT, subject TEXT, body TEXT, classification TEXT NOT NULL DEFAULT 'unclassified', is_read INTEGER NOT NULL DEFAULT 0, snoozed_until TEXT, direction TEXT NOT NULL DEFAULT 'inbound', received_at TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pipelines (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS stages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pipeline_id TEXT NOT NULL, name TEXT NOT NULL, stage_order INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS deals (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pipeline_id TEXT, stage_id TEXT, contact_id TEXT, title TEXT NOT NULL, company TEXT, value_cents INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open', expected_close TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT, contact_id TEXT, deal_id TEXT, due_at TEXT, status TEXT NOT NULL DEFAULT 'open', priority TEXT NOT NULL DEFAULT 'normal', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tracking_events (id TEXT PRIMARY KEY, org_id TEXT, send_id TEXT, contact_id TEXT, campaign_id TEXT, event_type TEXT NOT NULL, url TEXT, user_agent TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS automations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, trigger_type TEXT NOT NULL, trigger_classification TEXT, action_type TEXT NOT NULL, action_config TEXT, enabled INTEGER NOT NULL DEFAULT 1, run_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT, name TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, last_used_at TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, event_type TEXT NOT NULL DEFAULT 'reply_classified', secret TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, webhook_id TEXT NOT NULL, event_type TEXT, payload TEXT, status_code INTEGER, status TEXT NOT NULL DEFAULT 'pending', error TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_sends_due ON scheduled_sends(status, scheduled_at)`,
  `CREATE INDEX IF NOT EXISTS idx_sends_org ON scheduled_sends(org_id, campaign_id)`,
  `CREATE INDEX IF NOT EXISTS idx_events_org ON tracking_events(org_id, event_type, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_warmup_tasks ON warmup_tasks(org_id, task_date)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_org ON inbox_messages(org_id, received_at)`,
];
async function migrate(env) {
  if (migrated) return;
  await env.DB.batch(TABLES.map((sql) => env.DB.prepare(sql)));
  migrated = true;
}
async function logActivity(env, orgId, action, entityType, entityId, detail, actor = "system") {
  try { await run(env, `INSERT INTO activity (id, org_id, actor, action, entity_type, entity_id, detail, created_at) VALUES (?,?,?,?,?,?,?,?)`, uid(), orgId, actor, action, entityType || null, entityId || null, detail ? String(detail).slice(0, 500) : null, nowISO()); } catch {}
}

// ---------- HTTP helpers ----------
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Authorization,Content-Type,X-Setup-Token" };
function json(data, status = 200) {
  return new Response(JSON.stringify({ ok: status < 400, ...(status < 400 ? { data } : { error: data }) }), { status, headers: { "Content-Type": "application/json", ...CORS } });
}
const fail = (msg, status = 400) => json(msg, status);
async function bodyJSON(req) { try { return await req.json(); } catch { return {}; } }

// ---------- Automations + webhooks ----------
async function deliverWebhook(env, hook, eventType, payload) {
  const id = uid();
  let statusCode = null, status = "failed", error = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(hook.url, { method: "POST", headers: { "Content-Type": "application/json", "X-Warmbly-Event": eventType }, body: JSON.stringify({ event: eventType, data: payload, sent_at: nowISO() }), signal: ctrl.signal });
    clearTimeout(timer);
    statusCode = res.status;
    status = res.ok ? "delivered" : "failed";
  } catch (e) { error = String(e && e.message || e).slice(0, 300); }
  await run(env, `INSERT INTO webhook_deliveries (id, org_id, webhook_id, event_type, payload, status_code, status, error, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    id, hook.org_id, hook.id, eventType, JSON.stringify(payload).slice(0, 4000), statusCode, status, error, nowISO());
  return { id, status, status_code: statusCode, error };
}
async function fireWebhooks(env, orgId, eventType, payload) {
  const hooks = await all(env, `SELECT * FROM webhooks WHERE org_id=? AND enabled=1 AND (event_type=? OR event_type='*')`, orgId, eventType);
  for (const h of hooks) await deliverWebhook(env, h, eventType, payload);
}
async function runAutomations(env, orgId, triggerType, ctx = {}) {
  const autos = await all(env, `SELECT * FROM automations WHERE org_id=? AND enabled=1 AND trigger_type=?`, orgId, triggerType);
  let ran = 0;
  for (const a of autos) {
    if (a.trigger_classification && ctx.classification && a.trigger_classification !== ctx.classification) continue;
    let cfg = {};
    try { cfg = JSON.parse(a.action_config || "{}"); } catch {}
    try {
      if (a.action_type === "create_task") {
        await run(env, `INSERT INTO tasks (id, org_id, title, description, contact_id, deal_id, due_at, status, priority, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          uid(), orgId, cfg.title || ("Follow up: " + triggerType), ctx.detail || null, ctx.contact_id || null, ctx.deal_id || null,
          new Date(Date.now() + (cfg.due_in_hours || 24) * 3600000).toISOString(), "open", cfg.priority || "normal", nowISO(), nowISO());
      } else if (a.action_type === "add_suppression" && ctx.email) {
        await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`, uid(), orgId, ctx.email.toLowerCase(), cfg.reason || triggerType, "automation:" + a.name, nowISO());
      } else if (a.action_type === "move_deal_stage" && ctx.deal_id && cfg.stage_id) {
        await run(env, `UPDATE deals SET stage_id=?, updated_at=? WHERE id=? AND org_id=?`, cfg.stage_id, nowISO(), ctx.deal_id, orgId);
      } else if (a.action_type === "webhook") {
        await fireWebhooks(env, orgId, triggerType, { automation: a.name, ...ctx });
      }
      await run(env, `UPDATE automations SET run_count=run_count+1, updated_at=? WHERE id=?`, nowISO(), a.id);
      await logActivity(env, orgId, "automation_ran", "automation", a.id, a.name + " on " + triggerType);
      ran++;
    } catch {}
  }
  return ran;
}

// ---------- Engines ----------
async function processDueSends(env, limit = 100) {
  const due = await all(env, `SELECT * FROM scheduled_sends WHERE status='queued' AND scheduled_at<=? ORDER BY scheduled_at LIMIT ?`, nowISO(), limit);
  let sent = 0;
  for (const s of due) {
    await run(env, `UPDATE scheduled_sends SET status='simulated_sent', sent_at=? WHERE id=? AND status='queued'`, nowISO(), s.id);
    if (s.mailbox_id) await run(env, `UPDATE mailboxes SET sends_total=sends_total+1, updated_at=? WHERE id=?`, nowISO(), s.mailbox_id);
    await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?,?)`, uid(), s.org_id, s.id, s.contact_id, s.campaign_id, "sent", nowISO());
    await logActivity(env, s.org_id, "send_simulated", "scheduled_send", s.id, "To " + s.to_email);
    sent++;
  }
  return sent;
}
async function enqueue(env, message) {
  if (env.JOBS && typeof env.JOBS.send === "function") {
    try { await env.JOBS.send(message); return true; } catch {}
  }
  return false;
}
async function generateWarmupTasks(env, orgId, poolId = null) {
  if (!env.SESSION_SECRET) throw new Error("SESSION_SECRET is not configured");
  const date = today();
  const pools = poolId
    ? await all(env, `SELECT * FROM warmup_pools WHERE org_id=? AND id=?`, orgId, poolId)
    : await all(env, `SELECT * FROM warmup_pools WHERE org_id=?`, orgId);
  let created = 0;
  const subjects = ["Quick question on timing", "Following up on the notes", "Notes from this morning", "Checking in before the weekend", "Draft for your review", "Re: project timeline", "A couple of thoughts", "Confirming next steps"];
  for (const pool of pools) {
    const parts = await all(env, `SELECT p.*, m.email AS mailbox_email, m.status AS mailbox_status, m.warmup_enabled FROM warmup_participants p JOIN mailboxes m ON m.id=p.mailbox_id WHERE p.org_id=? AND p.pool_id=? AND p.status='active'`, orgId, pool.id);
    const eligible = parts.filter((p) => p.warmup_enabled && p.mailbox_status !== "quarantined");
    if (eligible.length < 2) continue;
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const recent = await all(env, `SELECT from_mailbox_id, to_mailbox_id FROM warmup_tasks WHERE org_id=? AND created_at>=?`, orgId, since);
    const recentPairs = new Set(recent.map((r) => r.from_mailbox_id + ">" + r.to_mailbox_id));
    for (const sender of eligible) {
      const already = await one(env, `SELECT COUNT(*) AS n FROM warmup_tasks WHERE org_id=? AND from_mailbox_id=? AND task_date=?`, orgId, sender.mailbox_id, date);
      const target = rampFor(sender);
      let toCreate = Math.max(0, target - (already?.n || 0));
      const partners = eligible.filter((p) => p.mailbox_id !== sender.mailbox_id && domainOf(p.mailbox_email) !== domainOf(sender.mailbox_email));
      let idx = Math.floor(Math.random() * Math.max(1, partners.length));
      let guard = 0;
      while (toCreate > 0 && partners.length && guard++ < target * 4) {
        const partner = partners[idx++ % partners.length];
        if (recentPairs.has(sender.mailbox_id + ">" + partner.mailbox_id) && guard < target * 2) continue;
        const id = uid();
        const token = await signToken(id, env.SESSION_SECRET);
        await run(env, `INSERT INTO warmup_tasks (id, org_id, pool_id, from_mailbox_id, to_mailbox_id, task_date, status, token, subject, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, pool.id, sender.mailbox_id, partner.mailbox_id, date, "queued_simulated", token, subjects[Math.floor(Math.random() * subjects.length)], nowISO());
        recentPairs.add(sender.mailbox_id + ">" + partner.mailbox_id);
        created++; toCreate--;
      }
    }
  }
  if (created) await logActivity(env, orgId, "warmup_tasks_generated", "warmup_pool", poolId, created + " tasks for " + date);
  return created;
}
async function launchCampaign(env, orgId, campaign) {
  const steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order`, orgId, campaign.id);
  if (!steps.length) return { error: "Campaign has no steps. Add at least one step before launching." };
  if (!campaign.list_id) return { error: "Campaign has no contact list assigned." };
  const mailboxes = await all(env, `SELECT m.* FROM campaign_mailboxes cm JOIN mailboxes m ON m.id=cm.mailbox_id WHERE cm.org_id=? AND cm.campaign_id=? AND m.status!='quarantined'`, orgId, campaign.id);
  if (!mailboxes.length) return { error: "Campaign has no sending mailboxes assigned." };
  const contacts = await all(env, `SELECT c.* FROM list_contacts lc JOIN contacts c ON c.id=lc.contact_id WHERE lc.org_id=? AND lc.list_id=? AND c.status='active'`, orgId, campaign.list_id);
  const suppressed = new Set((await all(env, `SELECT email FROM suppressions WHERE org_id=?`, orgId)).map((r) => r.email.toLowerCase()));
  const enrolled = new Set((await all(env, `SELECT contact_id FROM scheduled_sends WHERE org_id=? AND campaign_id=? AND step_id=?`, orgId, campaign.id, steps[0].id)).map((r) => r.contact_id));
  const eligible = contacts.filter((c) => !suppressed.has(c.email.toLowerCase()) && !enrolled.has(c.id));
  const slots = mailboxes.map((m) => ({ mailbox: m, usedToday: 0, nextAt: Date.now() }));
  for (const slot of slots) {
    const row = await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE mailbox_id=? AND substr(scheduled_at,1,10)=? AND status IN ('queued','simulated_sent')`, slot.mailbox.id, today());
    slot.usedToday = row?.n || 0;
  }
  let scheduled = 0;
  for (let i = 0; i < eligible.length; i++) {
    const slot = slots[i % slots.length];
    const cap = Math.min(slot.mailbox.daily_cap || 50, campaign.daily_cap || 50);
    const gapMs = Math.max(slot.mailbox.spacing_minutes || 10, campaign.spacing_minutes || 10) * 60000;
    const dayOffset = Math.floor((slot.usedToday) / Math.max(1, cap));
    const withinDay = slot.usedToday % Math.max(1, cap);
    const at = new Date(Date.now() + dayOffset * 86400000 + withinDay * gapMs);
    const contact = eligible[i];
    await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, campaign.id, steps[0].id, contact.id, slot.mailbox.id, contact.email, steps[0].subject, "queued", at.toISOString(), uid().replace(/-/g, ""), nowISO());
    slot.usedToday++;
    scheduled++;
  }
  await run(env, `UPDATE campaigns SET status='active', launched_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), campaign.id);
  await logActivity(env, orgId, "campaign_launched", "campaign", campaign.id, scheduled + " sends scheduled");
  const queuedJob = await enqueue(env, { type: "process_sends", org_id: orgId, campaign_id: campaign.id });
  if (!queuedJob) await processDueSends(env);
  return { scheduled, skipped_suppressed_or_enrolled: contacts.length - eligible.length, mailboxes: mailboxes.length };
}

// ---------- Seed (first-run workspace) ----------
async function seedWorkspace(env, orgId, adminName) {
  const t = nowISO();
  const daysAgo = (d, h = 0) => new Date(Date.now() - d * 86400000 - h * 3600000).toISOString();
  const mailboxDefs = [
    ["alex@pinewellgrowth.com", "Alex Morgan", "gmail", 50, 10, 94],
    ["alex.m@pinewellgrowth.com", "Alex Morgan", "microsoft", 50, 10, 91],
    ["outreach@getpinewell.com", "Pinewell Outreach", "smtp", 40, 12, 88],
    ["hello@trypinewell.com", "Pinewell Team", "gmail", 40, 12, 96],
  ];
  const mailboxIds = [];
  for (const [email, name, provider, cap, spacing, health] of mailboxDefs) {
    const id = uid(); mailboxIds.push(id);
    await run(env, `INSERT INTO mailboxes (id, org_id, email, display_name, provider, status, daily_cap, spacing_minutes, warmup_enabled, health_score, sends_total, last_synced_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, email, name, provider, "connected", cap, spacing, 1, health, 320 + Math.floor(Math.random() * 400), daysAgo(0, 1), daysAgo(21), t);
  }
  const people = [
    ["Sarah", "Chen", "Brightpath Logistics", "VP of Operations"], ["Marcus", "Webb", "Northgate Dental Group", "Practice Owner"],
    ["Priya", "Nair", "Cloudhaven Software", "Head of Growth"], ["Tom", "Alvarez", "Alvarez Roofing Co", "Owner"],
    ["Emily", "Ross", "Ross & Hart Law", "Managing Partner"], ["David", "Kim", "Kimble Fitness", "Founder"],
    ["Laura", "Bennett", "Bennett Interiors", "Creative Director"], ["James", "Okafor", "Okafor Consulting", "Principal"],
    ["Nina", "Petrova", "Petrova Realty", "Broker"], ["Chris", "Dawson", "Dawson HVAC", "General Manager"],
    ["Megan", "Liu", "Liu Accounting", "Partner"], ["Ryan", "Foster", "Foster Media", "CEO"],
    ["Aisha", "Bello", "Bello Wellness", "Director"], ["Paul", "Grant", "Grant Construction", "President"],
    ["Katie", "Moore", "Moore Marketing", "VP Sales"], ["Sam", "Rivera", "Rivera Restaurants", "Owner"],
    ["Julia", "Frost", "Frost Financial", "Advisor"], ["Ben", "Harper", "Harper Legal", "Partner"],
    ["Grace", "Tan", "Tan Design Studio", "Founder"], ["Omar", "Haddad", "Haddad Imports", "Operations Lead"],
    ["Lily", "Zhang", "Zhang Tutoring", "Director"], ["Noah", "Brooks", "Brooks Plumbing", "Owner"],
    ["Eva", "Novak", "Novak Events", "Producer"], ["Luke", "Marsh", "Marsh Coaching", "Head Coach"],
  ];
  const contactIds = [];
  for (const [fn, ln, company, title] of people) {
    const id = uid(); contactIds.push(id);
    const email = (fn + "." + ln + "@" + company.toLowerCase().replace(/[^a-z]+/g, "") + ".com").toLowerCase();
    await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, email, fn, ln, company, title, "active", daysAgo(18), t);
  }
  const listDefs = [["Agency owners — Q1", "Owners and partners at marketing agencies", contactIds.slice(0, 10)],
    ["Local services — metro", "Home services and local operators", contactIds.slice(8, 18)],
    ["Professional services", "Law, accounting and consulting firms", contactIds.slice(16, 24)]];
  const listIds = [];
  for (const [name, desc, members] of listDefs) {
    const id = uid(); listIds.push(id);
    await run(env, `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`, id, orgId, name, desc, daysAgo(17), t);
    for (const cid of members) await run(env, `INSERT INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`, uid(), orgId, id, cid, daysAgo(17));
  }
  await run(env, `INSERT INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`, uid(), orgId, "unsubscribed@brightpathlogistics.com", "unsubscribe", "campaign", daysAgo(6));
  await run(env, `INSERT INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`, uid(), orgId, "postmaster@northgatedentalgroup.com", "bounce", "deliverability", daysAgo(4));

  const campaignDefs = [
    { name: "Agency Growth Outreach", list: listIds[0], status: "active", mailboxes: [mailboxIds[0], mailboxIds[1]], steps: [
      ["Quick idea for {{company}}", "Hi {{first_name}},\n\nNoticed {{company}} is growing its client roster. We help agencies add a steady pipeline of booked calls without adding headcount.\n\nOpen to a short look at how it would work for your team?\n\nAlex", 0],
      ["Re: Quick idea for {{company}}", "Hi {{first_name}}, floating this back up — happy to share two examples from agencies your size.\n\nWorth a look?\n\nAlex", 3],
      ["Should I close the loop?", "Hi {{first_name}}, if client acquisition is handled for now I will close the loop. If not, I can send a one-page breakdown.\n\nAlex", 4]] },
    { name: "Local Services Pipeline", list: listIds[1], status: "active", mailboxes: [mailboxIds[2], mailboxIds[3]], steps: [
      ["More booked jobs for {{company}}", "Hi {{first_name}},\n\nWe help local service companies turn slow weeks into booked jobs with targeted outreach to nearby decision makers.\n\nOpen to seeing the numbers for {{company}}?\n\nAlex", 0],
      ["Re: More booked jobs", "Hi {{first_name}}, quick follow-up — most owners start with a small test list before scaling.\n\nWant me to map one out?\n\nAlex", 3],
      ["Last note from me", "Hi {{first_name}}, last note — if timing is off, no worries at all. Happy to reconnect next quarter.\n\nAlex", 5]] },
  ];
  const campaignIds = [];
  for (const c of campaignDefs) {
    const cid = uid(); campaignIds.push(cid);
    await run(env, `INSERT INTO campaigns (id, org_id, name, status, list_id, daily_cap, spacing_minutes, track_opens, track_clicks, launched_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      cid, orgId, c.name, c.status, c.list, 50, 10, 1, 1, daysAgo(12), daysAgo(13), t);
    for (let i = 0; i < c.steps.length; i++) {
      await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        uid(), orgId, cid, i + 1, c.steps[i][0], c.steps[i][1], c.steps[i][2], daysAgo(13), t);
    }
    for (const mid of c.mailboxes) await run(env, `INSERT INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at) VALUES (?,?,?,?,?)`, uid(), orgId, cid, mid, daysAgo(13));
  }
  // Past sending history so reporting is alive from day one.
  let sendCount = 0;
  for (let day = 13; day >= 0; day--) {
    const perDay = 18 + ((day * 7) % 14);
    for (let i = 0; i < perDay; i++) {
      const contact = contactIds[(day * 5 + i) % contactIds.length];
      const cIdx = i % 2;
      const sendId = uid();
      const sentAt = daysAgo(day, (i % 8) + 1);
      const bounced = (day + i) % 29 === 0;
      await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, sent_at, tracking_token, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        sendId, orgId, campaignIds[cIdx], contact, mailboxIds[i % 4], people[(day * 5 + i) % people.length][0].toLowerCase() + "@example-company.com",
        cIdx === 0 ? "Quick idea for your agency" : "More booked jobs", bounced ? "bounced" : "simulated_sent", sentAt, sentAt, uid().replace(/-/g, ""), sentAt);
      await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?,?)`, uid(), orgId, sendId, contact, campaignIds[cIdx], bounced ? "bounce" : "sent", sentAt);
      if (!bounced && (i + day) % 5 < 3) await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?,?)`, uid(), orgId, sendId, contact, campaignIds[cIdx], "open", sentAt);
      if (!bounced && (i + day) % 11 === 0) await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, url, created_at) VALUES (?,?,?,?,?,?,?,?)`, uid(), orgId, sendId, contact, campaignIds[cIdx], "click", "https://pinewellgrowth.com", sentAt);
      sendCount++;
    }
  }
  const poolId = uid();
  await run(env, `INSERT INTO warmup_pools (id, org_id, name, pool_type, description, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
    poolId, orgId, "Regular Warmup Pool", "regular", "Monitored mailboxes exchanging steady, natural correspondence to build and protect sender reputation.", daysAgo(20), t);
  for (let i = 0; i < mailboxIds.length; i++) {
    await run(env, `INSERT INTO warmup_participants (id, org_id, pool_id, mailbox_id, status, ramp_start, ramp_increment, ramp_ceiling, joined_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, poolId, mailboxIds[i], "active", 10, 1, 40, daysAgo(14 - i * 2), daysAgo(14 - i * 2));
  }
  const inboxDefs = [
    [0, "interested", "Re: Quick idea for Brightpath Logistics", "Hi Alex — this is timely. We are looking at pipeline for next quarter. Can you send over how the pricing works and a couple of examples?", 0, 5],
    [2, "interested", "Re: Quick idea for Cloudhaven Software", "Thanks for reaching out. Open to a 20 minute call Thursday morning if that works on your end.", 0, 9],
    [3, "not_interested", "Re: More booked jobs for Alvarez Roofing Co", "Appreciate it, but we are booked out through spring and not taking on new marketing right now.", 1, 26],
    [4, "out_of_office", "Automatic reply: Quick idea", "I am out of the office until Monday with limited access to email. I will reply on my return.", 1, 30],
    [9, "bounce", "Delivery Status Notification (Failure)", "The following message could not be delivered: mailbox unavailable.", 1, 40],
    [10, "interested", "Re: Quick idea for Liu Accounting", "This sounds relevant for our advisory practice. What does onboarding look like?", 0, 3],
    [15, "not_interested", "Re: More booked jobs for Rivera Restaurants", "Not a fit for us at the moment, thanks for thinking of us.", 1, 52],
    [6, "unclassified", "Re: Quick idea for Bennett Interiors", "Can you share a bit more detail on who you would be contacting on our behalf?", 0, 7],
  ];
  for (const [ci, classification, subject, bodyText, read, hours] of inboxDefs) {
    const [fn, ln, company] = people[ci];
    const email = (fn + "." + ln + "@" + company.toLowerCase().replace(/[^a-z]+/g, "") + ".com").toLowerCase();
    await run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email, from_name, subject, body, classification, is_read, direction, received_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, mailboxIds[ci % 4], contactIds[ci], campaignIds[ci % 2], email, fn + " " + ln, subject, bodyText, classification, read, "inbound", daysAgo(0, hours), daysAgo(0, hours));
    if (classification === "interested" || classification === "not_interested") {
      await run(env, `INSERT INTO tracking_events (id, org_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?)`, uid(), orgId, contactIds[ci], campaignIds[ci % 2], "reply", daysAgo(0, hours));
    }
  }
  const pipelineId = uid();
  await run(env, `INSERT INTO pipelines (id, org_id, name, created_at, updated_at) VALUES (?,?,?,?,?)`, pipelineId, orgId, "Sales Pipeline", daysAgo(16), t);
  const stageNames = ["New Reply", "Qualified", "Call Booked", "Proposal Sent", "Won"];
  const stageIds = [];
  for (let i = 0; i < stageNames.length; i++) {
    const sid = uid(); stageIds.push(sid);
    await run(env, `INSERT INTO stages (id, org_id, pipeline_id, name, stage_order, created_at) VALUES (?,?,?,?,?,?)`, sid, orgId, pipelineId, stageNames[i], i + 1, daysAgo(16));
  }
  const dealDefs = [[0, 2, 450000], [2, 1, 300000], [10, 2, 250000], [6, 0, 180000], [5, 3, 600000], [12, 1, 220000], [17, 4, 750000], [20, 0, 150000]];
  const dealIds = [];
  for (const [ci, stage, value] of dealDefs) {
    const did = uid(); dealIds.push(did);
    await run(env, `INSERT INTO deals (id, org_id, pipeline_id, stage_id, contact_id, title, company, value_cents, status, expected_close, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      did, orgId, pipelineId, stageIds[stage], contactIds[ci], people[ci][2] + " — outreach program", people[ci][2], value, stage === 4 ? "won" : "open", daysAgo(-14), daysAgo(9), t);
  }
  const taskDefs = [
    ["Send pricing breakdown to Sarah Chen", contactIds[0], dealIds[0], 1, "high"],
    ["Confirm Thursday call with Priya Nair", contactIds[2], dealIds[1], 1, "high"],
    ["Share onboarding outline with Megan Liu", contactIds[10], dealIds[2], 2, "normal"],
    ["Reply to Laura Bennett with targeting detail", contactIds[6], dealIds[3], 0, "normal"],
    ["Review mailbox health scores", null, null, 3, "normal"],
    ["Refresh Local Services list with new contacts", null, null, 5, "low"],
  ];
  for (const [title, cid, did, dueIn, priority] of taskDefs) {
    await run(env, `INSERT INTO tasks (id, org_id, title, contact_id, deal_id, due_at, status, priority, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, title, cid, did, daysAgo(-dueIn), "open", priority, daysAgo(2), t);
  }
  await run(env, `INSERT INTO automations (id, org_id, name, trigger_type, trigger_classification, action_type, action_config, enabled, run_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    uid(), orgId, "Interested reply → follow-up task", "reply_classified", "interested", "create_task", JSON.stringify({ title: "Follow up on interested reply", due_in_hours: 4, priority: "high" }), 1, 3, daysAgo(11), t);
  await run(env, `INSERT INTO automations (id, org_id, name, trigger_type, trigger_classification, action_type, action_config, enabled, run_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    uid(), orgId, "Bounce → suppress address", "bounce", null, "add_suppression", JSON.stringify({ reason: "bounce" }), 1, 2, daysAgo(11), t);
  await logActivity(env, orgId, "workspace_created", "organization", orgId, "Workspace set up for " + (adminName || "admin") + " with " + sendCount + " historical sends");
  return { mailboxes: mailboxIds.length, contacts: contactIds.length, lists: listIds.length, campaigns: campaignIds.length, historical_sends: sendCount };
}

// ---------- Auth ----------
async function authenticate(req, env) {
  const header = req.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  if (token.split(".").length === 3 && env.SESSION_SECRET) {
    const payload = await verifyJWT(token, env.SESSION_SECRET);
    if (payload && payload.org_id) return { org_id: payload.org_id, user_id: payload.sub, email: payload.email, role: payload.role, via: "session" };
  }
  const hash = await sha256Hex(token);
  const key = await one(env, `SELECT * FROM api_keys WHERE key_hash=?`, hash);
  if (key) {
    await run(env, `UPDATE api_keys SET last_used_at=? WHERE id=?`, nowISO(), key.id);
    return { org_id: key.org_id, user_id: key.user_id, via: "api_key", key_id: key.id };
  }
  return null;
}

// ---------- Generic CRUD ----------
const RESOURCES = {
  mailboxes: { table: "mailboxes", fields: ["email", "display_name", "provider", "status", "daily_cap", "spacing_minutes", "warmup_enabled", "health_score"], required: ["email"], order: "created_at DESC" },
  contacts: { table: "contacts", fields: ["email", "first_name", "last_name", "company", "title", "status", "custom"], required: ["email"], order: "created_at DESC" },
  lists: { table: "lists", fields: ["name", "description"], required: ["name"], order: "created_at DESC" },
  suppressions: { table: "suppressions", fields: ["email", "reason", "source"], required: ["email"], order: "created_at DESC" },
  campaigns: { table: "campaigns", fields: ["name", "status", "list_id", "daily_cap", "spacing_minutes", "track_opens", "track_clicks"], required: ["name"], order: "created_at DESC" },
  automations: { table: "automations", fields: ["name", "trigger_type", "trigger_classification", "action_type", "action_config", "enabled"], required: ["name", "trigger_type", "action_type"], order: "created_at DESC" },
  webhooks: { table: "webhooks", fields: ["name", "url", "event_type", "enabled"], required: ["name", "url"], order: "created_at DESC" },
};
function presentMailbox(m) {
  if (!m) return m;
  const { credential_encrypted, ...rest } = m;
  return { ...rest, has_credentials: !!credential_encrypted, warmup_enabled: !!m.warmup_enabled };
}
function presentAutomation(a) {
  let cfg = {};
  try { cfg = JSON.parse(a.action_config || "{}"); } catch {}
  return { ...a, action_config: cfg, enabled: !!a.enabled };
}
async function listResource(env, orgId, cfg, url) {
  const limit = clampInt(url.searchParams.get("limit"), 200, 1, 1000);
  const search = (url.searchParams.get("search") || "").trim();
  let rows;
  if (search && cfg.table === "contacts") {
    rows = await all(env, `SELECT * FROM contacts WHERE org_id=? AND (email LIKE ? OR first_name LIKE ? OR last_name LIKE ? OR company LIKE ?) ORDER BY ${cfg.order} LIMIT ?`, orgId, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, limit);
  } else {
    rows = await all(env, `SELECT * FROM ${cfg.table} WHERE org_id=? ORDER BY ${cfg.order} LIMIT ?`, orgId, limit);
  }
  if (cfg.table === "lists") {
    for (const l of rows) { const r = await one(env, `SELECT COUNT(*) AS n FROM list_contacts WHERE list_id=?`, l.id); l.contact_count = r?.n || 0; }
  }
  if (cfg.table === "campaigns") {
    for (const c of rows) {
      const s = await one(env, `SELECT COUNT(*) AS scheduled, SUM(CASE WHEN status IN ('simulated_sent','bounced') THEN 1 ELSE 0 END) AS sent FROM scheduled_sends WHERE campaign_id=?`, c.id);
      const steps = await one(env, `SELECT COUNT(*) AS n FROM campaign_steps WHERE campaign_id=?`, c.id);
      c.scheduled_count = s?.scheduled || 0; c.sent_count = s?.sent || 0; c.step_count = steps?.n || 0;
    }
  }
  return rows;
}
async function createResource(env, orgId, cfg, data) {
  for (const f of cfg.required) if (!data[f] || String(data[f]).trim() === "") return { error: f + " is required" };
  if (cfg.fields.includes("email") && data.email && !isEmail(data.email)) return { error: "A valid email address is required" };
  const id = uid();
  const cols = ["id", "org_id"], vals = [id, orgId];
  for (const f of cfg.fields) {
    if (data[f] === undefined) continue;
    let v = data[f];
    if (f === "email") v = String(v).trim().toLowerCase();
    if (f === "action_config" && typeof v === "object") v = JSON.stringify(v);
    if (typeof v === "boolean") v = v ? 1 : 0;
    cols.push(f); vals.push(v);
  }
  cols.push("created_at"); vals.push(nowISO());
  if (["mailboxes", "contacts", "lists", "campaigns", "automations", "webhooks"].includes(cfg.table)) { cols.push("updated_at"); vals.push(nowISO()); }
  try {
    await run(env, `INSERT INTO ${cfg.table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...vals);
  } catch (e) {
    if (String(e.message || e).includes("UNIQUE")) return { error: "That record already exists", status: 409 };
    throw e;
  }
  return { row: await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, id, orgId) };
}
async function updateResource(env, orgId, cfg, id, data) {
  const sets = [], vals = [];
  for (const f of cfg.fields) {
    if (data[f] === undefined) continue;
    let v = data[f];
    if (f === "email") { if (!isEmail(v)) return { error: "A valid email address is required" }; v = String(v).trim().toLowerCase(); }
    if (f === "action_config" && typeof v === "object") v = JSON.stringify(v);
    if (typeof v === "boolean") v = v ? 1 : 0;
    sets.push(f + "=?"); vals.push(v);
  }
  if (!sets.length) return { error: "Nothing to update" };
  if (["mailboxes", "contacts", "lists", "campaigns", "automations", "webhooks"].includes(cfg.table)) { sets.push("updated_at=?"); vals.push(nowISO()); }
  vals.push(id, orgId);
  try { await run(env, `UPDATE ${cfg.table} SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals); }
  catch (e) { if (String(e.message || e).includes("UNIQUE")) return { error: "That record already exists", status: 409 }; throw e; }
  const row = await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, id, orgId);
  return row ? { row } : { error: "Not found", status: 404 };
}

// ---------- API ----------
async function handleAPI(req, env, url, seg) {
  const method = req.method;
  // Public / setup routes
  if (seg[1] === "auth" && seg[2] === "login" && method === "POST") {
    if (!env.SESSION_SECRET) return fail("Server is not configured: SESSION_SECRET is missing", 503);
    const { email, password } = await bodyJSON(req);
    if (!isEmail(email || "") || !password) return fail("Email and password are required");
    const user = await one(env, `SELECT u.*, o.name AS org_name FROM users u JOIN organizations o ON o.id=u.org_id WHERE u.email=?`, String(email).trim().toLowerCase());
    if (!user || !(await verifyPassword(password, user.password_hash))) return fail("Invalid email or password", 401);
    const token = await signJWT({ sub: user.id, org_id: user.org_id, email: user.email, role: user.role, exp: Math.floor(Date.now() / 1000) + 7 * 86400 }, env.SESSION_SECRET);
    return json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role, org_id: user.org_id, org_name: user.org_name } });
  }
  if (seg[1] === "setup" && method === "POST") {
    if (!env.SETUP_TOKEN || req.headers.get("x-setup-token") !== env.SETUP_TOKEN) return fail("Invalid setup token", 403);
    if (!env.SESSION_SECRET) return fail("Server is not configured: SESSION_SECRET is missing", 503);
    const existing = await one(env, `SELECT COUNT(*) AS n FROM users`);
    if (existing && existing.n > 0) return fail("Workspace is already set up", 409);
    const { email, password, name, org_name } = await bodyJSON(req);
    if (!isEmail(email || "")) return fail("A valid email address is required");
    if (!password || String(password).length < 8) return fail("Password must be at least 8 characters");
    const orgId = uid(), userId = uid();
    await run(env, `INSERT INTO organizations (id, name, created_at) VALUES (?,?,?)`, orgId, org_name || "My Workspace", nowISO());
    await run(env, `INSERT INTO users (id, org_id, email, name, password_hash, role, created_at) VALUES (?,?,?,?,?,?,?)`,
      userId, orgId, String(email).trim().toLowerCase(), name || "Admin", await hashPassword(password), "admin", nowISO());
    const seed = await seedWorkspace(env, orgId, name);
    const token = await signJWT({ sub: userId, org_id: orgId, email: String(email).trim().toLowerCase(), role: "admin", exp: Math.floor(Date.now() / 1000) + 7 * 86400 }, env.SESSION_SECRET);
    return json({ token, org_id: orgId, user_id: userId, seed }, 201);
  }

  const auth = await authenticate(req, env);
  if (!auth) return fail("Authentication required", 401);
  const orgId = auth.org_id;

  if (seg[1] === "auth" && seg[2] === "me" && method === "GET") {
    const user = auth.user_id ? await one(env, `SELECT u.id, u.email, u.name, u.role, u.org_id, o.name AS org_name FROM users u JOIN organizations o ON o.id=u.org_id WHERE u.id=?`, auth.user_id) : null;
    return json(user || { org_id: orgId, via: auth.via });
  }
  if (seg[1] === "system" && method === "GET") {
    return json({ app: env.APP_NAME || "Warmbly", version: VERSION, transport: env.TRANSPORT || "simulated",
      transport_note: "Simulated transport: sends are recorded, not delivered. Connect a mailbox provider to enable live sending.",
      bindings: { database: !!env.DB, queue: !!env.JOBS, session_secret: !!env.SESSION_SECRET, encryption_key: !!parseEncryptionKey(env.ENCRYPTION_KEY), setup_token: !!env.SETUP_TOKEN } });
  }

  // Stats
  if (seg[1] === "stats" && seg[2] === "overview" && method === "GET") {
    const counts = {};
    for (const [key, table] of [["mailboxes", "mailboxes"], ["contacts", "contacts"], ["campaigns", "campaigns"], ["lists", "lists"], ["suppressions", "suppressions"], ["deals", "deals"], ["open_tasks", "tasks"]]) {
      const extra = key === "open_tasks" ? " AND status='open'" : "";
      counts[key] = (await one(env, `SELECT COUNT(*) AS n FROM ${table} WHERE org_id=?${extra}`, orgId))?.n || 0;
    }
    counts.unread_inbox = (await one(env, `SELECT COUNT(*) AS n FROM inbox_messages WHERE org_id=? AND is_read=0 AND direction='inbound'`, orgId))?.n || 0;
    counts.active_campaigns = (await one(env, `SELECT COUNT(*) AS n FROM campaigns WHERE org_id=? AND status='active'`, orgId))?.n || 0;
    counts.warmup_tasks_today = (await one(env, `SELECT COUNT(*) AS n FROM warmup_tasks WHERE org_id=? AND task_date=?`, orgId, today()))?.n || 0;
    const ev = await all(env, `SELECT event_type, COUNT(*) AS n FROM tracking_events WHERE org_id=? GROUP BY event_type`, orgId);
    const events = Object.fromEntries(ev.map((r) => [r.event_type, r.n]));
    const sends = events.sent || 0;
    const rates = { open_rate: sends ? +(((events.open || 0) / sends) * 100).toFixed(1) : 0,
      click_rate: sends ? +(((events.click || 0) / sends) * 100).toFixed(1) : 0,
      reply_rate: sends ? +(((events.reply || 0) / sends) * 100).toFixed(1) : 0,
      bounce_rate: sends ? +(((events.bounce || 0) / sends) * 100).toFixed(1) : 0 };
    const series = [];
    for (let d = 13; d >= 0; d--) {
      const date = new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
      const rows = await all(env, `SELECT event_type, COUNT(*) AS n FROM tracking_events WHERE org_id=? AND substr(created_at,1,10)=? GROUP BY event_type`, orgId, date);
      const m = Object.fromEntries(rows.map((r) => [r.event_type, r.n]));
      series.push({ date, sent: m.sent || 0, opens: m.open || 0, clicks: m.click || 0, replies: m.reply || 0, bounces: m.bounce || 0 });
    }
    const activityRows = await all(env, `SELECT * FROM activity WHERE org_id=? ORDER BY created_at DESC LIMIT 12`, orgId);
    return json({ counts, events: { sent: sends, opens: events.open || 0, clicks: events.click || 0, replies: events.reply || 0, bounces: events.bounce || 0, unsubscribes: events.unsubscribe || 0 }, rates, series, activity: activityRows, transport: env.TRANSPORT || "simulated" });
  }
  if (seg[1] === "stats" && seg[2] === "campaigns" && method === "GET") {
    const campaigns = await all(env, `SELECT * FROM campaigns WHERE org_id=? ORDER BY created_at DESC`, orgId);
    for (const c of campaigns) {
      const ev = await all(env, `SELECT event_type, COUNT(*) AS n FROM tracking_events WHERE org_id=? AND campaign_id=? GROUP BY event_type`, orgId, c.id);
      const m = Object.fromEntries(ev.map((r) => [r.event_type, r.n]));
      c.stats = { sent: m.sent || 0, opens: m.open || 0, clicks: m.click || 0, replies: m.reply || 0, bounces: m.bounce || 0,
        open_rate: m.sent ? +(((m.open || 0) / m.sent) * 100).toFixed(1) : 0, reply_rate: m.sent ? +(((m.reply || 0) / m.sent) * 100).toFixed(1) : 0 };
    }
    return json(campaigns);
  }

  // Contacts import + list membership (before generic CRUD)
  if (seg[1] === "contacts" && seg[2] === "import" && method === "POST") {
    const data = await bodyJSON(req);
    const rows = Array.isArray(data) ? data : data.contacts;
    if (!Array.isArray(rows) || !rows.length) return fail("Provide an array of contacts to import");
    let imported = 0, skipped = 0;
    const ids = [];
    for (const r of rows.slice(0, 1000)) {
      if (!isEmail(r.email || "")) { skipped++; continue; }
      const existing = await one(env, `SELECT id FROM contacts WHERE org_id=? AND email=?`, orgId, r.email.trim().toLowerCase());
      if (existing) { ids.push(existing.id); skipped++; continue; }
      const id = uid();
      await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, r.email.trim().toLowerCase(), r.first_name || null, r.last_name || null, r.company || null, r.title || null, "active", nowISO(), nowISO());
      ids.push(id); imported++;
    }
    if (data.list_id) for (const cid of ids) await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`, uid(), orgId, data.list_id, cid, nowISO());
    await logActivity(env, orgId, "contacts_imported", "contact", null, imported + " imported, " + skipped + " skipped");
    return json({ imported, skipped, contact_ids: ids });
  }
  if (seg[1] === "lists" && seg[2] && seg[3] === "contacts") {
    const list = await one(env, `SELECT * FROM lists WHERE id=? AND org_id=?`, seg[2], orgId);
    if (!list) return fail("List not found", 404);
    if (method === "GET") return json(await all(env, `SELECT c.* FROM list_contacts lc JOIN contacts c ON c.id=lc.contact_id WHERE lc.org_id=? AND lc.list_id=? ORDER BY c.created_at DESC`, orgId, seg[2]));
    if (method === "POST") {
      const { contact_id, contact_ids } = await bodyJSON(req);
      const ids = contact_ids || (contact_id ? [contact_id] : []);
      if (!ids.length) return fail("contact_id is required");
      for (const cid of ids) await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`, uid(), orgId, seg[2], cid, nowISO());
      return json({ added: ids.length });
    }
    if (method === "DELETE" && seg[4]) { await run(env, `DELETE FROM list_contacts WHERE list_id=? AND contact_id=? AND org_id=?`, seg[2], seg[4], orgId); return json({ removed: true }); }
  }

  // Campaign steps / launch / pause / mailboxes
  if (seg[1] === "campaigns" && seg[2]) {
    const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, seg[2], orgId);
    if (seg[3] === "steps") {
      if (!campaign) return fail("Campaign not found", 404);
      if (method === "GET") return json(await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order`, orgId, seg[2]));
      if (method === "POST") {
        const d = await bodyJSON(req);
        if (!d.subject || !d.body) return fail("Subject and body are required");
        const max = await one(env, `SELECT COALESCE(MAX(step_order),0) AS n FROM campaign_steps WHERE campaign_id=?`, seg[2]);
        const id = uid();
        await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
          id, orgId, seg[2], d.step_order || (max.n + 1), d.subject, d.body, d.delay_days || 0, nowISO(), nowISO());
        return json(await one(env, `SELECT * FROM campaign_steps WHERE id=?`, id), 201);
      }
      if ((method === "PATCH" || method === "PUT") && seg[4]) {
        const d = await bodyJSON(req);
        const sets = [], vals = [];
        for (const f of ["subject", "body", "delay_days", "step_order"]) if (d[f] !== undefined) { sets.push(f + "=?"); vals.push(d[f]); }
        if (!sets.length) return fail("Nothing to update");
        sets.push("updated_at=?"); vals.push(nowISO(), seg[4], orgId);
        await run(env, `UPDATE campaign_steps SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
        return json(await one(env, `SELECT * FROM campaign_steps WHERE id=? AND org_id=?`, seg[4], orgId));
      }
      if (method === "DELETE" && seg[4]) { await run(env, `DELETE FROM campaign_steps WHERE id=? AND org_id=?`, seg[4], orgId); return json({ deleted: true }); }
    }
    if (seg[3] === "mailboxes") {
      if (!campaign) return fail("Campaign not found", 404);
      if (method === "GET") return json((await all(env, `SELECT m.* FROM campaign_mailboxes cm JOIN mailboxes m ON m.id=cm.mailbox_id WHERE cm.org_id=? AND cm.campaign_id=?`, orgId, seg[2])).map(presentMailbox));
      if (method === "POST") {
        const { mailbox_id, mailbox_ids } = await bodyJSON(req);
        const ids = mailbox_ids || (mailbox_id ? [mailbox_id] : []);
        if (!ids.length) return fail("mailbox_id is required");
        for (const mid of ids) await run(env, `INSERT OR IGNORE INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at) VALUES (?,?,?,?,?)`, uid(), orgId, seg[2], mid, nowISO());
        return json({ added: ids.length });
      }
      if (method === "DELETE" && seg[4]) { await run(env, `DELETE FROM campaign_mailboxes WHERE campaign_id=? AND mailbox_id=? AND org_id=?`, seg[2], seg[4], orgId); return json({ removed: true }); }
    }
    if (seg[3] === "launch" && method === "POST") {
      if (!campaign) return fail("Campaign not found", 404);
      const result = await launchCampaign(env, orgId, campaign);
      if (result.error) return fail(result.error);
      return json({ campaign_id: campaign.id, status: "active", ...result });
    }
    if (seg[3] === "pause" && method === "POST") {
      if (!campaign) return fail("Campaign not found", 404);
      await run(env, `UPDATE campaigns SET status='paused', updated_at=? WHERE id=? AND org_id=?`, nowISO(), seg[2], orgId);
      await run(env, `UPDATE scheduled_sends SET status='paused' WHERE campaign_id=? AND org_id=? AND status='queued'`, seg[2], orgId);
      await logActivity(env, orgId, "campaign_paused", "campaign", seg[2], campaign.name);
      return json({ campaign_id: seg[2], status: "paused" });
    }
    if (seg[3] === "sends" && method === "GET") {
      if (!campaign) return fail("Campaign not found", 404);
      return json(await all(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND campaign_id=? ORDER BY scheduled_at LIMIT 500`, orgId, seg[2]));
    }
  }

  // Warmup
  if (seg[1] === "warmup") {
    if (seg[2] === "pools" && method === "GET") {
      const pools = await all(env, `SELECT * FROM warmup_pools WHERE org_id=? ORDER BY created_at DESC`, orgId);
      for (const p of pools) p.participant_count = (await one(env, `SELECT COUNT(*) AS n FROM warmup_participants WHERE pool_id=?`, p.id))?.n || 0;
      return json(pools);
    }
    if (seg[2] === "pools" && method === "POST") {
      const d = await bodyJSON(req);
      if (!d.name) return fail("Name is required");
      const id = uid();
      await run(env, `INSERT INTO warmup_pools (id, org_id, name, pool_type, description, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`, id, orgId, d.name, d.pool_type || "regular", d.description || null, nowISO(), nowISO());
      return json(await one(env, `SELECT * FROM warmup_pools WHERE id=?`, id), 201);
    }
    if (seg[2] === "pools" && seg[3] && method === "DELETE") {
      await run(env, `DELETE FROM warmup_participants WHERE pool_id=? AND org_id=?`, seg[3], orgId);
      await run(env, `DELETE FROM warmup_pools WHERE id=? AND org_id=?`, seg[3], orgId);
      return json({ deleted: true });
    }
    if (seg[2] === "participants" && method === "GET") {
      const rows = await all(env, `SELECT p.*, m.email AS mailbox_email, m.health_score, m.status AS mailbox_status FROM warmup_participants p JOIN mailboxes m ON m.id=p.mailbox_id WHERE p.org_id=? ORDER BY p.created_at DESC`, orgId);
      for (const r of rows) {
        r.ramp_today = rampFor(r);
        r.tasks_today = (await one(env, `SELECT COUNT(*) AS n FROM warmup_tasks WHERE org_id=? AND from_mailbox_id=? AND task_date=?`, orgId, r.mailbox_id, today()))?.n || 0;
      }
      return json(rows);
    }
    if (seg[2] === "participants" && method === "POST") {
      const d = await bodyJSON(req);
      if (!d.pool_id || !d.mailbox_id) return fail("pool_id and mailbox_id are required");
      const id = uid();
      try {
        await run(env, `INSERT INTO warmup_participants (id, org_id, pool_id, mailbox_id, status, ramp_start, ramp_increment, ramp_ceiling, joined_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, d.pool_id, d.mailbox_id, d.status || "active", d.ramp_start ?? 10, d.ramp_increment ?? 1, d.ramp_ceiling ?? 40, d.joined_at || nowISO(), nowISO());
      } catch (e) { if (String(e.message || e).includes("UNIQUE")) return fail("Mailbox is already in this pool", 409); throw e; }
      const row = await one(env, `SELECT * FROM warmup_participants WHERE id=?`, id);
      return json({ ...row, ramp_today: rampFor(row) }, 201);
    }
    if (seg[2] === "participants" && seg[3] && (method === "PATCH" || method === "DELETE")) {
      if (method === "DELETE") { await run(env, `DELETE FROM warmup_participants WHERE id=? AND org_id=?`, seg[3], orgId); return json({ deleted: true }); }
      const d = await bodyJSON(req);
      const sets = [], vals = [];
      for (const f of ["status", "ramp_start", "ramp_increment", "ramp_ceiling"]) if (d[f] !== undefined) { sets.push(f + "=?"); vals.push(d[f]); }
      if (!sets.length) return fail("Nothing to update");
      vals.push(seg[3], orgId);
      await run(env, `UPDATE warmup_participants SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      return json(await one(env, `SELECT * FROM warmup_participants WHERE id=? AND org_id=?`, seg[3], orgId));
    }
    if (seg[2] === "run" && method === "POST") {
      const d = await bodyJSON(req);
      try {
        const created = await generateWarmupTasks(env, orgId, d.pool_id || null);
        const tasks = await all(env, `SELECT * FROM warmup_tasks WHERE org_id=? AND task_date=? ORDER BY created_at DESC LIMIT 200`, orgId, today());
        return json({ created, date: today(), tasks });
      } catch (e) { return fail(String(e.message || e), 503); }
    }
    if (seg[2] === "tasks" && method === "GET") {
      return json(await all(env, `SELECT t.*, mf.email AS from_email, mt.email AS to_email FROM warmup_tasks t LEFT JOIN mailboxes mf ON mf.id=t.from_mailbox_id LEFT JOIN mailboxes mt ON mt.id=t.to_mailbox_id WHERE t.org_id=? ORDER BY t.created_at DESC LIMIT 300`, orgId));
    }
    if (seg[2] === "verify" && method === "POST") {
      const { token } = await bodyJSON(req);
      if (!env.SESSION_SECRET) return fail("Server is not configured: SESSION_SECRET is missing", 503);
      const taskId = await verifyToken(token || "", env.SESSION_SECRET);
      if (!taskId) return json({ valid: false });
      const task = await one(env, `SELECT * FROM warmup_tasks WHERE id=? AND org_id=?`, taskId, orgId);
      return json({ valid: !!task, task_id: taskId, status: task?.status || null });
    }
    if (seg[2] === "report" && method === "POST") {
      const { mailbox_id, type } = await bodyJSON(req);
      if (!mailbox_id || !["spam", "bounce"].includes(type)) return fail("mailbox_id and type (spam|bounce) are required");
      const mb = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, mailbox_id, orgId);
      if (!mb) return fail("Mailbox not found", 404);
      const col = type === "spam" ? "spam_reports" : "bounces";
      await run(env, `UPDATE mailboxes SET ${col}=${col}+1, updated_at=? WHERE id=?`, nowISO(), mailbox_id);
      const updated = await one(env, `SELECT * FROM mailboxes WHERE id=?`, mailbox_id);
      const bounceRate = updated.sends_total > 0 ? updated.bounces / updated.sends_total : 0;
      let quarantined = false;
      if (updated.spam_reports >= 3 || bounceRate > 0.05) {
        quarantined = true;
        await run(env, `UPDATE mailboxes SET status='quarantined', warmup_enabled=0, health_score=MIN(health_score, 40), updated_at=? WHERE id=?`, nowISO(), mailbox_id);
        await run(env, `UPDATE warmup_participants SET status='paused' WHERE mailbox_id=? AND org_id=?`, mailbox_id, orgId);
        await logActivity(env, orgId, "mailbox_quarantined", "mailbox", mailbox_id, updated.email + " after " + type + " reports");
      }
      return json({ mailbox: presentMailbox(await one(env, `SELECT * FROM mailboxes WHERE id=?`, mailbox_id)), quarantined, bounce_rate: +(bounceRate * 100).toFixed(2) });
    }
    if (seg[2] === "stats" && method === "GET") {
      const byStatus = await all(env, `SELECT status, COUNT(*) AS n FROM warmup_tasks WHERE org_id=? GROUP BY status`, orgId);
      const todayCount = (await one(env, `SELECT COUNT(*) AS n FROM warmup_tasks WHERE org_id=? AND task_date=?`, orgId, today()))?.n || 0;
      const participants = await all(env, `SELECT p.*, m.email AS mailbox_email, m.health_score FROM warmup_participants p JOIN mailboxes m ON m.id=p.mailbox_id WHERE p.org_id=?`, orgId);
      return json({ tasks_today: todayCount, by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
        participants: participants.map((p) => ({ ...p, ramp_today: rampFor(p) })) });
    }
    return fail("Not found", 404);
  }

  // Inbox
  if (seg[1] === "inbox") {
    if (!seg[2] && method === "GET") {
      const cls = url.searchParams.get("classification");
      const rows = cls
        ? await all(env, `SELECT i.*, m.email AS mailbox_email FROM inbox_messages i LEFT JOIN mailboxes m ON m.id=i.mailbox_id WHERE i.org_id=? AND i.classification=? ORDER BY i.received_at DESC LIMIT 300`, orgId, cls)
        : await all(env, `SELECT i.*, m.email AS mailbox_email FROM inbox_messages i LEFT JOIN mailboxes m ON m.id=i.mailbox_id WHERE i.org_id=? ORDER BY i.received_at DESC LIMIT 300`, orgId);
      return json(rows);
    }
    if (seg[2] && method === "PATCH") {
      const msg = await one(env, `SELECT * FROM inbox_messages WHERE id=? AND org_id=?`, seg[2], orgId);
      if (!msg) return fail("Message not found", 404);
      const d = await bodyJSON(req);
      const sets = [], vals = [];
      if (d.classification !== undefined) {
        if (!["interested", "not_interested", "out_of_office", "bounce", "unclassified"].includes(d.classification)) return fail("Invalid classification");
        sets.push("classification=?"); vals.push(d.classification);
      }
      if (d.is_read !== undefined) { sets.push("is_read=?"); vals.push(d.is_read ? 1 : 0); }
      if (d.snoozed_until !== undefined) { sets.push("snoozed_until=?"); vals.push(d.snoozed_until); }
      if (!sets.length) return fail("Nothing to update");
      vals.push(seg[2], orgId);
      await run(env, `UPDATE inbox_messages SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      const updated = await one(env, `SELECT * FROM inbox_messages WHERE id=?`, seg[2]);
      if (d.classification) {
        await logActivity(env, orgId, "reply_classified", "inbox_message", seg[2], updated.from_email + " → " + d.classification);
        await runAutomations(env, orgId, "reply_classified", { classification: d.classification, contact_id: updated.contact_id, email: updated.from_email, detail: updated.subject });
        await fireWebhooks(env, orgId, "reply_classified", { message_id: seg[2], classification: d.classification, from_email: updated.from_email });
      }
      return json(updated);
    }
    if (seg[2] && seg[3] === "reply" && method === "POST") {
      const msg = await one(env, `SELECT * FROM inbox_messages WHERE id=? AND org_id=?`, seg[2], orgId);
      if (!msg) return fail("Message not found", 404);
      const { body: replyBody } = await bodyJSON(req);
      if (!replyBody) return fail("Reply body is required");
      const id = uid();
      await run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email, subject, body, classification, is_read, direction, received_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, msg.mailbox_id, msg.contact_id, msg.campaign_id, msg.from_email, "Re: " + (msg.subject || ""), replyBody, "unclassified", 1, "outbound_simulated", nowISO(), nowISO());
      await run(env, `UPDATE inbox_messages SET is_read=1 WHERE id=?`, seg[2]);
      await logActivity(env, orgId, "reply_recorded", "inbox_message", id, "Reply to " + msg.from_email + " (simulated transport)");
      return json({ id, status: "recorded_simulated", transport: env.TRANSPORT || "simulated" }, 201);
    }
    if (seg[2] && method === "DELETE") { await run(env, `DELETE FROM inbox_messages WHERE id=? AND org_id=?`, seg[2], orgId); return json({ deleted: true }); }
    return fail("Not found", 404);
  }

  // CRM
  if (seg[1] === "crm") {
    if (seg[2] === "pipelines" && method === "GET") {
      const pipes = await all(env, `SELECT * FROM pipelines WHERE org_id=? ORDER BY created_at`, orgId);
      for (const p of pipes) p.stages = await all(env, `SELECT * FROM stages WHERE org_id=? AND pipeline_id=? ORDER BY stage_order`, orgId, p.id);
      return json(pipes);
    }
    if (seg[2] === "pipelines" && method === "POST") {
      const d = await bodyJSON(req);
      if (!d.name) return fail("Name is required");
      const id = uid();
      await run(env, `INSERT INTO pipelines (id, org_id, name, created_at, updated_at) VALUES (?,?,?,?,?)`, id, orgId, d.name, nowISO(), nowISO());
      const stageNames = Array.isArray(d.stages) && d.stages.length ? d.stages : ["New", "Qualified", "Proposal", "Won"];
      const stages = [];
      for (let i = 0; i < stageNames.length; i++) {
        const sid = uid();
        await run(env, `INSERT INTO stages (id, org_id, pipeline_id, name, stage_order, created_at) VALUES (?,?,?,?,?,?)`, sid, orgId, id, stageNames[i], i + 1, nowISO());
        stages.push({ id: sid, name: stageNames[i], stage_order: i + 1 });
      }
      return json({ id, name: d.name, stages }, 201);
    }
    if (seg[2] === "deals" && method === "GET") {
      return json(await all(env, `SELECT d.*, s.name AS stage_name, c.email AS contact_email FROM deals d LEFT JOIN stages s ON s.id=d.stage_id LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.org_id=? ORDER BY d.created_at DESC LIMIT 300`, orgId));
    }
    if (seg[2] === "deals" && method === "POST") {
      const d = await bodyJSON(req);
      if (!d.title) return fail("Title is required");
      const id = uid();
      await run(env, `INSERT INTO deals (id, org_id, pipeline_id, stage_id, contact_id, title, company, value_cents, status, expected_close, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, d.pipeline_id || null, d.stage_id || null, d.contact_id || null, d.title, d.company || null, d.value_cents ?? (d.value ? Math.round(d.value * 100) : 0), d.status || "open", d.expected_close || null, nowISO(), nowISO());
      return json(await one(env, `SELECT * FROM deals WHERE id=?`, id), 201);
    }
    if (seg[2] === "deals" && seg[3] && method === "PATCH") {
      const deal = await one(env, `SELECT * FROM deals WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!deal) return fail("Deal not found", 404);
      const d = await bodyJSON(req);
      const sets = [], vals = [];
      for (const f of ["title", "company", "stage_id", "pipeline_id", "contact_id", "status", "expected_close"]) if (d[f] !== undefined) { sets.push(f + "=?"); vals.push(d[f]); }
      if (d.value_cents !== undefined) { sets.push("value_cents=?"); vals.push(d.value_cents); }
      if (!sets.length) return fail("Nothing to update");
      sets.push("updated_at=?"); vals.push(nowISO(), seg[3], orgId);
      await run(env, `UPDATE deals SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      const updated = await one(env, `SELECT * FROM deals WHERE id=?`, seg[3]);
      if (d.stage_id && d.stage_id !== deal.stage_id) {
        await logActivity(env, orgId, "deal_stage_changed", "deal", seg[3], updated.title);
        await runAutomations(env, orgId, "deal_stage_changed", { deal_id: seg[3], contact_id: updated.contact_id, detail: updated.title });
        await fireWebhooks(env, orgId, "deal_stage_changed", { deal_id: seg[3], stage_id: d.stage_id, title: updated.title });
      }
      return json(updated);
    }
    if (seg[2] === "deals" && seg[3] && method === "DELETE") { await run(env, `DELETE FROM deals WHERE id=? AND org_id=?`, seg[3], orgId); return json({ deleted: true }); }
    if (seg[2] === "tasks" && method === "GET") {
      return json(await all(env, `SELECT t.*, c.email AS contact_email FROM tasks t LEFT JOIN contacts c ON c.id=t.contact_id WHERE t.org_id=? ORDER BY t.status, t.due_at LIMIT 300`, orgId));
    }
    if (seg[2] === "tasks" && method === "POST") {
      const d = await bodyJSON(req);
      if (!d.title) return fail("Title is required");
      const id = uid();
      await run(env, `INSERT INTO tasks (id, org_id, title, description, contact_id, deal_id, due_at, status, priority, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, d.title, d.description || null, d.contact_id || null, d.deal_id || null, d.due_at || null, d.status || "open", d.priority || "normal", nowISO(), nowISO());
      return json(await one(env, `SELECT * FROM tasks WHERE id=?`, id), 201);
    }
    if (seg[2] === "tasks" && seg[3] && method === "PATCH") {
      const d = await bodyJSON(req);
      const sets = [], vals = [];
      for (const f of ["title", "description", "due_at", "status", "priority", "contact_id", "deal_id"]) if (d[f] !== undefined) { sets.push(f + "=?"); vals.push(d[f]); }
      if (!sets.length) return fail("Nothing to update");
      sets.push("updated_at=?"); vals.push(nowISO(), seg[3], orgId);
      await run(env, `UPDATE tasks SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      const row = await one(env, `SELECT * FROM tasks WHERE id=? AND org_id=?`, seg[3], orgId);
      return row ? json(row) : fail("Task not found", 404);
    }
    if (seg[2] === "tasks" && seg[3] && method === "DELETE") { await run(env, `DELETE FROM tasks WHERE id=? AND org_id=?`, seg[3], orgId); return json({ deleted: true }); }
    return fail("Not found", 404);
  }

  // API keys
  if (seg[1] === "api-keys") {
    if (method === "GET" && !seg[2]) return json(await all(env, `SELECT id, org_id, name, key_prefix, last_used_at, created_at FROM api_keys WHERE org_id=? ORDER BY created_at DESC`, orgId));
    if (method === "POST" && !seg[2]) {
      const d = await bodyJSON(req);
      const raw = "wmb_" + b64url(crypto.getRandomValues(new Uint8Array(24)));
      const id = uid();
      await run(env, `INSERT INTO api_keys (id, org_id, user_id, name, key_prefix, key_hash, created_at) VALUES (?,?,?,?,?,?,?)`,
        id, orgId, auth.user_id || null, d.name || "API key", raw.slice(0, 12), await sha256Hex(raw), nowISO());
      await logActivity(env, orgId, "api_key_created", "api_key", id, d.name || "API key");
      return json({ id, name: d.name || "API key", key: raw, key_prefix: raw.slice(0, 12), note: "Store this key now — it will not be shown again." }, 201);
    }
    if (method === "DELETE" && seg[2]) { await run(env, `DELETE FROM api_keys WHERE id=? AND org_id=?`, seg[2], orgId); return json({ deleted: true }); }
    return fail("Not found", 404);
  }

  // Webhook test / deliveries (before generic CRUD)
  if (seg[1] === "webhooks" && seg[2] && seg[3] === "test" && method === "POST") {
    const hook = await one(env, `SELECT * FROM webhooks WHERE id=? AND org_id=?`, seg[2], orgId);
    if (!hook) return fail("Webhook not found", 404);
    const delivery = await deliverWebhook(env, hook, hook.event_type || "test", { message: "Warmbly webhook test", webhook: hook.name });
    return json({ delivery });
  }
  if (seg[1] === "webhooks" && seg[2] && seg[3] === "deliveries" && method === "GET") {
    return json(await all(env, `SELECT * FROM webhook_deliveries WHERE org_id=? AND webhook_id=? ORDER BY created_at DESC LIMIT 100`, orgId, seg[2]));
  }

  // Generic CRUD resources
  const cfg = RESOURCES[seg[1]];
  if (cfg) {
    const present = (row) => seg[1] === "mailboxes" ? presentMailbox(row) : seg[1] === "automations" ? presentAutomation(row) : row;
    if (!seg[2] && method === "GET") return json((await listResource(env, orgId, cfg, url)).map(present));
    if (!seg[2] && method === "POST") {
      const d = await bodyJSON(req);
      if (seg[1] === "mailboxes" && d.credential !== undefined && d.credential !== null && d.credential !== "" && !parseEncryptionKey(env.ENCRYPTION_KEY)) {
        return fail("Server is not configured: ENCRYPTION_KEY is missing, so credentials cannot be stored", 503);
      }
      if (seg[1] === "webhooks" && d.url && !/^https?:\/\//.test(d.url)) return fail("Webhook URL must start with http:// or https://");
      if (seg[1] === "campaigns" && d.mailbox_ids) { /* handled after create */ }
      const { row, error, status } = await createResource(env, orgId, cfg, d);
      if (error) return fail(error, status || 400);
      if (seg[1] === "mailboxes" && d.credential) {
        const encrypted = await encryptCredential(String(d.credential), env);
        if (!encrypted) return fail("Server is not configured: ENCRYPTION_KEY is missing", 503);
        await run(env, `UPDATE mailboxes SET credential_encrypted=? WHERE id=?`, encrypted, row.id);
        row.credential_encrypted = encrypted;
      }
      if (seg[1] === "campaigns" && Array.isArray(d.mailbox_ids)) {
        for (const mid of d.mailbox_ids) await run(env, `INSERT OR IGNORE INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at) VALUES (?,?,?,?,?)`, uid(), orgId, row.id, mid, nowISO());
      }
      if (seg[1] === "contacts" && d.list_id) await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`, uid(), orgId, d.list_id, row.id, nowISO());
      await logActivity(env, orgId, seg[1].slice(0, -1) + "_created", seg[1], row.id, row.email || row.name || row.title || "");
      return json(present(row), 201);
    }
    if (seg[2] && method === "GET") {
      const row = await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, seg[2], orgId);
      if (!row) return fail("Not found", 404);
      const out = present(row);
      if (seg[1] === "campaigns") {
        out.steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order`, orgId, seg[2]);
        out.mailboxes = (await all(env, `SELECT m.* FROM campaign_mailboxes cm JOIN mailboxes m ON m.id=cm.mailbox_id WHERE cm.org_id=? AND cm.campaign_id=?`, orgId, seg[2])).map(presentMailbox);
      }
      if (seg[1] === "contacts") out.lists = await all(env, `SELECT l.* FROM list_contacts lc JOIN lists l ON l.id=lc.list_id WHERE lc.org_id=? AND lc.contact_id=?`, orgId, seg[2]);
      return json(out);
    }
    if (seg[2] && (method === "PATCH" || method === "PUT")) {
      const d = await bodyJSON(req);
      if (seg[1] === "mailboxes" && d.credential !== undefined && d.credential !== null && d.credential !== "" && !parseEncryptionKey(env.ENCRYPTION_KEY)) {
        return fail("Server is not configured: ENCRYPTION_KEY is missing, so credentials cannot be stored", 503);
      }
      const { row, error, status } = await updateResource(env, orgId, cfg, seg[2], d);
      if (error) return fail(error, status || 400);
      if (seg[1] === "mailboxes" && d.credential) {
        const encrypted = await encryptCredential(String(d.credential), env);
        await run(env, `UPDATE mailboxes SET credential_encrypted=? WHERE id=?`, encrypted, row.id);
        row.credential_encrypted = encrypted;
      }
      return json(present(row));
    }
    if (seg[2] && method === "DELETE") {
      if (seg[1] === "campaigns") {
        await run(env, `DELETE FROM campaign_steps WHERE campaign_id=? AND org_id=?`, seg[2], orgId);
        await run(env, `DELETE FROM campaign_mailboxes WHERE campaign_id=? AND org_id=?`, seg[2], orgId);
      }
      if (seg[1] === "lists") await run(env, `DELETE FROM list_contacts WHERE list_id=? AND org_id=?`, seg[2], orgId);
      if (seg[1] === "contacts") await run(env, `DELETE FROM list_contacts WHERE contact_id=? AND org_id=?`, seg[2], orgId);
      if (seg[1] === "mailboxes") await run(env, `DELETE FROM warmup_participants WHERE mailbox_id=? AND org_id=?`, seg[2], orgId);
      await run(env, `DELETE FROM ${cfg.table} WHERE id=? AND org_id=?`, seg[2], orgId);
      return json({ deleted: true });
    }
  }
  if (seg[1] === "activity" && method === "GET") return json(await all(env, `SELECT * FROM activity WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgId));
  return fail("Not found", 404);
}

// ---------- Dashboard UI ----------
const UI_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
+ '<title>Warmbly — Cold email and warmup</title><style>'
+ '*{box-sizing:border-box}html,body{margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#faf7f4;color:#1f1b16;word-break:normal;overflow-wrap:break-word}'
+ 'a{color:#c2410c}button{font:inherit;cursor:pointer}'
+ '.btn{background:#ea580c;color:#fff;border:0;border-radius:8px;padding:9px 16px;font-weight:600;white-space:nowrap}.btn:hover{background:#c2410c}'
+ '.btn-ghost{background:#fff;color:#1f1b16;border:1px solid #e7ded4;border-radius:8px;padding:8px 14px;font-weight:600;white-space:nowrap}.btn-ghost:hover{border-color:#ea580c;color:#c2410c}'
+ '.btn-sm{padding:5px 10px;font-size:13px;border-radius:6px}'
+ 'input,select,textarea{width:100%;padding:9px 11px;border:1px solid #ddd2c4;border-radius:8px;font:inherit;background:#fff;min-width:0}'
+ 'label{display:block;font-size:13px;font-weight:600;margin:12px 0 5px;color:#57534e}'
+ '.login-wrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:linear-gradient(135deg,#fff7ed,#faf7f4 55%,#ffedd5)}'
+ '.login-card{background:#fff;border:1px solid #f0e2d0;border-radius:16px;padding:36px;max-width:420px;width:100%;box-shadow:0 18px 50px rgba(194,65,12,.12)}'
+ '.brand{display:flex;align-items:center;gap:10px;font-size:24px;font-weight:800;letter-spacing:-.02em}'
+ '.flame{width:34px;height:34px;border-radius:10px;background:linear-gradient(145deg,#f97316,#dc2626);color:#fff;display:flex;align-items:center;justify-content:center;font-size:19px;flex:0 0 auto}'
+ '.layout{display:flex;min-height:100vh}'
+ '.sidebar{width:232px;flex:0 0 232px;background:#1c1410;color:#f5ede4;padding:20px 14px;display:flex;flex-direction:column;gap:4px}'
+ '.sidebar .brand{color:#fff;padding:4px 8px 16px;font-size:21px}'
+ '.nav-item{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:9px;color:#e7dccf;text-decoration:none;font-weight:550;white-space:nowrap}'
+ '.nav-item:hover{background:#2c2018;color:#fff}.nav-item.active{background:#ea580c;color:#fff}'
+ '.side-foot{margin-top:auto;font-size:12.5px;color:#c9b8a6;padding:10px 8px;line-height:1.5}'
+ '.badge{display:inline-block;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:700;background:#ffedd5;color:#9a3412;white-space:nowrap}'
+ '.badge-green{background:#dcfce7;color:#166534}.badge-gray{background:#f5f0ea;color:#57534e}.badge-red{background:#fee2e2;color:#991b1b}.badge-blue{background:#dbeafe;color:#1e40af}'
+ '.main{flex:1;min-width:0;padding:28px 32px 60px;max-width:1280px}'
+ '.page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:20px}'
+ 'h1{font-size:27px;margin:0 0 5px;letter-spacing:-.02em}h2{font-size:18px;margin:0 0 12px}.sub{color:#78716c;margin:0}'
+ '.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;margin-bottom:18px}'
+ '.card{background:#fff;border:1px solid #eee3d6;border-radius:14px;padding:18px;min-width:0}'
+ '.stat-label{font-size:12.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#a08b76}'
+ '.stat-value{font-size:30px;font-weight:800;margin:6px 0 2px;letter-spacing:-.02em}.stat-note{color:#78716c;font-size:13px}'
+ '.table-wrap{overflow-x:auto;background:#fff;border:1px solid #eee3d6;border-radius:14px}'
+ 'table{border-collapse:collapse;width:100%;min-width:640px}th,td{text-align:left;padding:12px 14px;border-bottom:1px solid #f4ece2;font-size:14px;vertical-align:top}'
+ 'th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#a08b76;background:#fdfaf6;white-space:nowrap}'
+ 'tr:last-child td{border-bottom:0}.muted{color:#78716c;font-size:13px}.strong{font-weight:650}'
+ '.chart{display:flex;align-items:flex-end;gap:6px;height:150px;padding-top:10px}'
+ '.bar-col{flex:1;display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0}'
+ '.bar{width:100%;max-width:34px;background:linear-gradient(180deg,#fb923c,#ea580c);border-radius:5px 5px 0 0;min-height:3px}'
+ '.bar-label{font-size:10.5px;color:#a08b76;white-space:nowrap}'
+ '.modal-bg{position:fixed;inset:0;background:rgba(28,20,16,.55);display:flex;align-items:flex-start;justify-content:center;padding:36px 16px;z-index:50;overflow-y:auto}'
+ '.modal{background:#fff;border-radius:16px;padding:26px;max-width:560px;width:100%}'
+ '.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.spacer{flex:1}'
+ '.notice{background:#fff7ed;border:1px solid #fed7aa;color:#7c2d12;border-radius:12px;padding:13px 16px;margin-bottom:18px;font-size:14px;line-height:1.55}'
+ '.error{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:10px;padding:11px 14px;margin:12px 0;font-size:14px}'
+ '.kanban{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px}'
+ '.stage{background:#f7f1ea;border:1px solid #eee3d6;border-radius:14px;padding:14px;min-width:0}'
+ '.deal{background:#fff;border:1px solid #eee3d6;border-radius:10px;padding:12px;margin-bottom:10px}'
+ '.health{height:8px;background:#f0e6da;border-radius:99px;overflow:hidden;min-width:80px}.health>div{height:100%;background:#22c55e}'
+ '@media(max-width:820px){.layout{flex-direction:column}.sidebar{width:100%;flex:none;flex-direction:row;flex-wrap:wrap;align-items:center}.sidebar .brand{padding:4px 8px}.side-foot{display:none}.main{padding:20px 16px 48px}}'
+ '</style></head><body><div id="app"></div><div id="modal-root"></div>'
+ '<script>'
+ 'var token=localStorage.getItem("warmbly_token")||"";var me=null;var section="dashboard";'
+ 'function esc(s){return String(s==null?"":s).replace(/[&<>"\']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",\'"\':"&quot;","\'":"&#39;"}[c]})}'
+ 'function api(path,opts){opts=opts||{};var h={"Content-Type":"application/json"};if(token)h.Authorization="Bearer "+token;'
+ 'return fetch(path,{method:opts.method||"GET",headers:h,body:opts.body?JSON.stringify(opts.body):undefined}).then(function(r){return r.json().then(function(j){if(!r.ok||!j.ok)throw new Error(j.error||("Request failed ("+r.status+")"));return j.data})})}'
+ 'function badge(text,kind){return \'<span class="badge \'+(kind||"")+\'">\'+esc(text)+"</span>"}'
+ 'function statusBadge(s){if(s==="active"||s==="connected"||s==="interested"||s==="won")return badge(s,"badge-green");if(s==="quarantined"||s==="bounce"||s==="bounced")return badge(s,"badge-red");if(s==="paused"||s==="not_interested"||s==="out_of_office")return badge(s,"badge-gray");return badge(s,"badge-blue")}'
+ 'function money(c){return "$"+((c||0)/100).toLocaleString(undefined,{maximumFractionDigits:0})}'
+ 'function fmtDate(s){if(!s)return "—";var d=new Date(s);return isNaN(d)?esc(s):d.toLocaleDateString(undefined,{month:"short",day:"numeric"})+" "+d.toLocaleTimeString(undefined,{hour:"numeric",minute:"2-digit"})}'
+ 'var NAV=[["dashboard","Dashboard"],["campaigns","Campaigns"],["contacts","Contacts"],["mailboxes","Mailboxes"],["warmup","Warmup"],["inbox","Inbox"],["crm","CRM"],["automations","Automations"],["deliverability","Deliverability"],["settings","Settings"]];'
+ 'function shell(content){var nav=NAV.map(function(n){return \'<a href="#" class="nav-item\'+(section===n[0]?" active":"")+\'" onclick="go(\\\'\'+n[0]+\'\\\');return false">\'+n[1]+"</a>"}).join("");'
+ 'document.getElementById("app").innerHTML=\'<div class="layout"><aside class="sidebar"><div class="brand"><span class="flame">&#128293;</span>Warmbly</div>\'+nav'
+ '+\'<div class="side-foot">\'+badge("Simulated transport")+\'<div style="margin-top:8px">Sends are recorded, not delivered. Connect a mailbox provider to enable live sending.</div>\''
+ '+\'<div style="margin-top:12px">\'+esc(me?(me.email||""):"")+\'<br><a href="#" style="color:#fdba74" onclick="logout();return false">Sign out</a></div></div></aside>\''
+ '+\'<main class="main">\'+content+"</main></div>"}'
+ 'function go(s){section=s;render()}'
+ 'function logout(){token="";me=null;localStorage.removeItem("warmbly_token");render()}'
+ 'function head(title,sub,actions){return \'<div class="page-head"><div><h1>\'+esc(title)+\'</h1><p class="sub">\'+esc(sub)+"</p></div><div class=\\"row\\">"+(actions||"")+"</div></div>"}'
+ 'function loading(title){shell(head(title,"Loading your workspace…"))}'
+ 'function failView(title,e){shell(head(title,"Something needs attention")+\'<div class="error">\'+esc(e.message||e)+"</div>")}'
+ 'function openForm(title,fields,onSubmit){var root=document.getElementById("modal-root");'
+ 'var html=\'<div class="modal-bg"><div class="modal"><h2>\'+esc(title)+"</h2><div id=\\"form-error\\"></div>";'
+ 'fields.forEach(function(f){html+="<label>"+esc(f.label)+"</label>";'
+ 'if(f.type==="select"){html+=\'<select id="f-\'+f.name+\'">\'+f.options.map(function(o){return \'<option value="\'+esc(o[0])+\'">\'+esc(o[1])+"</option>"}).join("")+"</select>"}'
+ 'else if(f.type==="textarea"){html+=\'<textarea id="f-\'+f.name+\'" rows="5" placeholder="\'+esc(f.placeholder||"")+\'"></textarea>\'}'
+ 'else{html+=\'<input id="f-\'+f.name+\'" type="\'+(f.type||"text")+\'" placeholder="\'+esc(f.placeholder||"")+\'" value="\'+esc(f.value||"")+\'">\'}});'
+ 'html+=\'<div class="row" style="margin-top:20px"><button class="btn" id="form-submit">Save</button><button class="btn-ghost" onclick="closeForm()">Cancel</button></div></div></div>\';'
+ 'root.innerHTML=html;document.getElementById("form-submit").onclick=function(){var data={};'
+ 'fields.forEach(function(f){var v=document.getElementById("f-"+f.name).value.trim();if(f.type==="number"&&v!=="")v=Number(v);data[f.name]=v});'
+ 'Promise.resolve(onSubmit(data)).then(function(){closeForm();render()}).catch(function(e){document.getElementById("form-error").innerHTML=\'<div class="error">\'+esc(e.message||e)+"</div>"})}}'
+ 'function closeForm(){document.getElementById("modal-root").innerHTML=""}'
+ 'function table(headers,rows){if(!rows.length)return \'<div class="card"><p class="muted">Nothing here yet.</p></div>\';'
+ 'return \'<div class="table-wrap"><table><thead><tr>\'+headers.map(function(h){return "<th>"+esc(h)+"</th>"}).join("")+"</tr></thead><tbody>"+rows.join("")+"</tbody></table></div>"}'
+ 'function renderLogin(error){document.getElementById("app").innerHTML=\'<div class="login-wrap"><div class="login-card">\''
+ '+\'<div class="brand"><span class="flame">&#128293;</span>Warmbly</div>\''
+ '+\'<p class="sub" style="margin:12px 0 6px">Cold email campaigns and mailbox warmup, in one workspace.</p>\''
+ '+(error?\'<div class="error">\'+esc(error)+"</div>":"")'
+ '+\'<label>Email</label><input id="login-email" type="email" autocomplete="email" placeholder="you@company.com">\''
+ '+\'<label>Password</label><input id="login-password" type="password" autocomplete="current-password" placeholder="Your password">\''
+ '+\'<button class="btn" style="width:100%;margin-top:20px" onclick="doLogin()">Sign in</button>\''
+ '+\'<p class="muted" style="margin-top:16px">Simulated transport is on: campaigns and warmup are recorded end to end, and connecting a mailbox provider enables live sending.</p>\''
+ '+"</div></div>"}'
+ 'function doLogin(){var email=document.getElementById("login-email").value.trim();var password=document.getElementById("login-password").value;'
+ 'api("/api/auth/login",{method:"POST",body:{email:email,password:password}}).then(function(d){token=d.token;me=d.user;localStorage.setItem("warmbly_token",token);section="dashboard";render()}).catch(function(e){renderLogin(e.message)})}'
+ 'function statCard(label,value,note){return \'<div class="card"><div class="stat-label">\'+esc(label)+\'</div><div class="stat-value">\'+esc(value)+\'</div><div class="stat-note">\'+esc(note)+"</div></div>"}'
+ 'function viewDashboard(){loading("Dashboard");api("/api/stats/overview").then(function(d){'
+ 'var max=Math.max.apply(null,d.series.map(function(s){return s.sent}).concat([1]));'
+ 'var chart=d.series.map(function(s){var h=Math.round(s.sent/max*110)+3;return \'<div class="bar-col"><div class="muted">\'+s.sent+\'</div><div class="bar" style="height:\'+h+\'px"></div><div class="bar-label">\'+s.date.slice(5)+"</div></div>"}).join("");'
+ 'var activity=d.activity.map(function(a){return "<tr><td>"+esc(a.action.replace(/_/g," "))+"</td><td>"+esc(a.detail||"")+"</td><td class=\\"muted\\">"+fmtDate(a.created_at)+"</td></tr>"}).join("");'
+ 'shell(head("Dashboard","Your outreach at a glance — campaigns, warmup and replies.")'
+ '+\'<div class="notice"><strong>Simulated transport.</strong> Campaign and warmup sends are scheduled and recorded exactly as they would be live. Connect a Gmail, Microsoft or SMTP mailbox provider to enable live sending.</div>\''
+ '+\'<div class="grid">\'+statCard("Sent",d.events.sent,"All campaigns")+statCard("Open rate",d.rates.open_rate+"%",d.events.opens+" opens")'
+ '+statCard("Reply rate",d.rates.reply_rate+"%",d.events.replies+" replies")+statCard("Bounce rate",d.rates.bounce_rate+"%",d.events.bounces+" bounces")'
+ '+statCard("Active campaigns",d.counts.active_campaigns,d.counts.campaigns+" total")+statCard("Unread replies",d.counts.unread_inbox,"In your inbox")'
+ '+statCard("Mailboxes",d.counts.mailboxes,"Sending accounts")+statCard("Warmup today",d.counts.warmup_tasks_today,"Tasks scheduled")+"</div>"'
+ '+\'<div class="card" style="margin-bottom:18px"><h2>Sends — last 14 days</h2><div class="chart">\'+chart+"</div></div>"'
+ '+\'<h2>Recent activity</h2>\'+table(["Event","Detail","When"],activity?[activity]:[]))'
+ '}).catch(function(e){failView("Dashboard",e)})}'
+ 'function viewCampaigns(){loading("Campaigns");Promise.all([api("/api/campaigns"),api("/api/lists"),api("/api/mailboxes")]).then(function(r){'
+ 'var campaigns=r[0],lists=r[1],mailboxes=r[2];window._lists=lists;window._mailboxes=mailboxes;'
+ 'var rows=campaigns.map(function(c){return "<tr><td><span class=\\"strong\\">"+esc(c.name)+"</span><div class=\\"muted\\">"+c.step_count+" steps</div></td><td>"+statusBadge(c.status)+"</td><td>"+c.sent_count+" sent<div class=\\"muted\\">"+c.scheduled_count+" scheduled</div></td><td>"+c.daily_cap+"/day<div class=\\"muted\\">"+c.spacing_minutes+" min spacing</div></td><td><div class=\\"row\\">"'
+ '+(c.status!=="active"?\'<button class="btn btn-sm" onclick="launchCampaign(\\\'\'+c.id+\'\\\')">Launch</button>\':\'<button class="btn-ghost btn-sm" onclick="pauseCampaign(\\\'\'+c.id+\'\\\')">Pause</button>\')'
+ '+\'<button class="btn-ghost btn-sm" onclick="addStep(\\\'\'+c.id+\'\\\')">Add step</button>\''
+ '+\'<button class="btn-ghost btn-sm" onclick="assignMailbox(\\\'\'+c.id+\'\\\')">Assign mailbox</button></div></td></tr>\'});'
+ 'shell(head("Campaigns","Multi-step sequences with per-mailbox caps and spacing.",\'<button class="btn" onclick="newCampaign()">New campaign</button>\')+table(["Campaign","Status","Volume","Pacing","Actions"],rows))'
+ '}).catch(function(e){failView("Campaigns",e)})}'
+ 'function newCampaign(){openForm("New campaign",[{name:"name",label:"Campaign name",placeholder:"Agency Growth Outreach"},'
+ '{name:"list_id",label:"Contact list",type:"select",options:window._lists.map(function(l){return [l.id,l.name+" ("+(l.contact_count||0)+" contacts)"]})},'
+ '{name:"daily_cap",label:"Daily cap per mailbox",type:"number",value:"50"},{name:"spacing_minutes",label:"Spacing between sends (minutes)",type:"number",value:"10"},'
+ '{name:"subject",label:"Step 1 subject",placeholder:"Quick idea for {{company}}"},'
+ '{name:"body",label:"Step 1 body",type:"textarea",placeholder:"Hi {{first_name}}, …"}],function(d){'
+ 'return api("/api/campaigns",{method:"POST",body:{name:d.name,list_id:d.list_id,daily_cap:d.daily_cap,spacing_minutes:d.spacing_minutes,mailbox_ids:window._mailboxes.slice(0,2).map(function(m){return m.id})}})'
+ '.then(function(c){if(d.subject&&d.body)return api("/api/campaigns/"+c.id+"/steps",{method:"POST",body:{subject:d.subject,body:d.body}})})})}'
+ 'function addStep(id){openForm("Add sequence step",[{name:"subject",label:"Subject"},{name:"body",label:"Body",type:"textarea"},{name:"delay_days",label:"Wait before this step (days)",type:"number",value:"3"}],'
+ 'function(d){return api("/api/campaigns/"+id+"/steps",{method:"POST",body:d})})}'
+ 'function assignMailbox(id){openForm("Assign mailbox",[{name:"mailbox_id",label:"Mailbox",type:"select",options:window._mailboxes.map(function(m){return [m.id,m.email]})}],'
+ 'function(d){return api("/api/campaigns/"+id+"/mailboxes",{method:"POST",body:d})})}'
+ 'function launchCampaign(id){api("/api/campaigns/"+id+"/launch",{method:"POST",body:{}}).then(function(r){alert("Campaign launched — "+r.scheduled+" sends scheduled.");render()}).catch(function(e){alert(e.message)})}'
+ 'function pauseCampaign(id){api("/api/campaigns/"+id+"/pause",{method:"POST",body:{}}).then(render).catch(function(e){alert(e.message)})}'
+ 'function viewContacts(){loading("Contacts");Promise.all([api("/api/contacts?limit=300"),api("/api/lists"),api("/api/suppressions")]).then(function(r){'
+ 'var contacts=r[0],lists=r[1],suppressions=r[2];window._lists=lists;'
+ 'var rows=contacts.map(function(c){return "<tr><td><span class=\\"strong\\">"+esc(((c.first_name||"")+" "+(c.last_name||"")).trim()||c.email)+"</span><div class=\\"muted\\">"+esc(c.email)+"</div></td><td>"+esc(c.company||"—")+"<div class=\\"muted\\">"+esc(c.title||"")+"</div></td><td>"+statusBadge(c.status)+"</td></tr>"});'
+ 'var listRows=lists.map(function(l){return "<tr><td><span class=\\"strong\\">"+esc(l.name)+"</span><div class=\\"muted\\">"+esc(l.description||"")+"</div></td><td>"+(l.contact_count||0)+" contacts</td></tr>"});'
+ 'var supRows=suppressions.map(function(s){return "<tr><td>"+esc(s.email)+"</td><td>"+badge(s.reason,"badge-gray")+"</td><td class=\\"muted\\">"+fmtDate(s.created_at)+"</td></tr>"});'
+ 'shell(head("Contacts","Everyone you reach out to, organized into lists.",\'<button class="btn" onclick="newContact()">Add contact</button><button class="btn-ghost" onclick="newList()">New list</button><button class="btn-ghost" onclick="newSuppression()">Suppress email</button>\')'
+ '+table(["Contact","Company","Status"],rows)+\'<h2 style="margin-top:26px">Lists</h2>\'+table(["List","Size"],listRows)'
+ '+\'<h2 style="margin-top:26px">Suppressions</h2><p class="sub" style="margin-bottom:12px">Suppressed addresses are never enrolled in a campaign.</p>\'+table(["Email","Reason","Added"],supRows))'
+ '}).catch(function(e){failView("Contacts",e)})}'
+ 'function newContact(){openForm("Add contact",[{name:"email",label:"Email",type:"email"},{name:"first_name",label:"First name"},{name:"last_name",label:"Last name"},{name:"company",label:"Company"},{name:"title",label:"Title"},'
+ '{name:"list_id",label:"Add to list",type:"select",options:[["","No list"]].concat(window._lists.map(function(l){return [l.id,l.name]}))}],'
+ 'function(d){if(!d.list_id)delete d.list_id;return api("/api/contacts",{method:"POST",body:d})})}'
+ 'function newList(){openForm("New list",[{name:"name",label:"List name"},{name:"description",label:"Description"}],function(d){return api("/api/lists",{method:"POST",body:d})})}'
+ 'function newSuppression(){openForm("Suppress an email",[{name:"email",label:"Email",type:"email"},{name:"reason",label:"Reason",type:"select",options:[["manual","Manual"],["unsubscribe","Unsubscribe"],["bounce","Bounce"],["complaint","Complaint"]]}],function(d){return api("/api/suppressions",{method:"POST",body:d})})}'
+ 'function viewMailboxes(){loading("Mailboxes");api("/api/mailboxes").then(function(mailboxes){'
+ 'var rows=mailboxes.map(function(m){return "<tr><td><span class=\\"strong\\">"+esc(m.email)+"</span><div class=\\"muted\\">"+esc(m.display_name||"")+"</div></td><td>"+badge(m.provider,"badge-blue")+"</td><td>"+statusBadge(m.status)+"</td>"'
+ '+"<td>"+m.daily_cap+"/day<div class=\\"muted\\">"+m.spacing_minutes+" min spacing</div></td>"'
+ '+"<td><div class=\\"health\\"><div style=\\"width:"+m.health_score+"%\\"></div></div><div class=\\"muted\\">Health "+m.health_score+"</div></td>"'
+ '+"<td>"+(m.warmup_enabled?badge("Warmup on","badge-green"):badge("Warmup off","badge-gray"))+"<div class=\\"muted\\">"+(m.has_credentials?"Credentials stored":"No credentials stored")+"</div></td></tr>"});'
+ 'shell(head("Mailboxes","The sending accounts behind your campaigns and warmup.",\'<button class="btn" onclick="newMailbox()">Connect mailbox</button>\')'
+ '+\'<div class="notice">Mailboxes run on <strong>simulated transport</strong> until a provider connection is completed. Credentials you enter are encrypted at rest and never shown again.</div>\''
+ '+table(["Mailbox","Provider","Status","Pacing","Health","Warmup"],rows))'
+ '}).catch(function(e){failView("Mailboxes",e)})}'
+ 'function newMailbox(){openForm("Connect mailbox",[{name:"email",label:"Email address",type:"email"},{name:"display_name",label:"Display name"},'
+ '{name:"provider",label:"Provider",type:"select",options:[["gmail","Gmail / Google Workspace"],["microsoft","Microsoft 365 / Outlook"],["smtp","SMTP / IMAP"]]},{name:"daily_cap",label:"Daily cap",type:"number",value:"50"},'
+ '{name:"spacing_minutes",label:"Spacing (minutes)",type:"number",value:"10"},{name:"credential",label:"App password or API credential (optional, encrypted)",type:"password"}],'
+ 'function(d){d.warmup_enabled=true;if(!d.credential)delete d.credential;return api("/api/mailboxes",{method:"POST",body:d})})}'
+ 'function viewWarmup(){loading("Warmup");Promise.all([api("/api/warmup/stats"),api("/api/warmup/pools"),api("/api/mailboxes")]).then(function(r){'
+ 'var stats=r[0],pools=r[1];window._pools=pools;window._mailboxes=r[2];'
+ 'var rows=stats.participants.map(function(p){return "<tr><td><span class=\\"strong\\">"+esc(p.mailbox_email)+"</span></td><td>"+statusBadge(p.status)+"</td><td>"+p.ramp_today+" / day<div class=\\"muted\\">Ramp "+p.ramp_start+" +"+p.ramp_increment+"/day, ceiling "+p.ramp_ceiling+"</div></td><td>Health "+p.health_score+"</td></tr>"});'
+ 'var poolRows=pools.map(function(p){return "<tr><td><span class=\\"strong\\">"+esc(p.name)+"</span><div class=\\"muted\\">"+esc(p.description||"")+"</div></td><td>"+badge(p.pool_type,"badge-blue")+"</td><td>"+(p.participant_count||0)+" mailboxes</td></tr>"});'
+ 'shell(head("Warmup","Steady, natural correspondence that builds and protects sender reputation.",\'<button class="btn" onclick="runWarmup()">Run today\\\'s warmup</button><button class="btn-ghost" onclick="newPool()">New pool</button><button class="btn-ghost" onclick="addParticipant()">Add mailbox to pool</button>\')'
+ '+\'<div class="grid">\'+statCard("Tasks today",stats.tasks_today,"Across all pools")+statCard("Participants",stats.participants.length,"Mailboxes warming")+statCard("Pools",pools.length,"Warmup pools")+"</div>"'
+ '+table(["Mailbox","Status","Today\\\'s volume","Health"],rows)+\'<h2 style="margin-top:26px">Pools</h2>\'+table(["Pool","Type","Members"],poolRows))'
+ '}).catch(function(e){failView("Warmup",e)})}'
+ 'function runWarmup(){api("/api/warmup/run",{method:"POST",body:{}}).then(function(r){alert(r.created+" warmup tasks scheduled for today.");render()}).catch(function(e){alert(e.message)})}'
+ 'function newPool(){openForm("New warmup pool",[{name:"name",label:"Pool name"},{name:"pool_type",label:"Pool type",type:"select",options:[["regular","Regular"],["premium","Premium"]]},{name:"description",label:"Description"}],function(d){return api("/api/warmup/pools",{method:"POST",body:d})})}'
+ 'function addParticipant(){openForm("Add mailbox to pool",[{name:"pool_id",label:"Pool",type:"select",options:window._pools.map(function(p){return [p.id,p.name]})},{name:"mailbox_id",label:"Mailbox",type:"select",options:window._mailboxes.map(function(m){return [m.id,m.email]})}],function(d){return api("/api/warmup/participants",{method:"POST",body:d})})}'
+ 'function viewInbox(){loading("Inbox");api("/api/inbox").then(function(messages){'
+ 'var rows=messages.map(function(m){var cls=["interested","not_interested","out_of_office","bounce","unclassified"].map(function(c){return \'<option value="\'+c+\'"\'+(m.classification===c?" selected":"")+">"+c.replace(/_/g," ")+"</option>"}).join("");'
+ 'return "<tr><td><span class=\\"strong\\">"+esc(m.from_name||m.from_email)+"</span><div class=\\"muted\\">"+esc(m.from_email)+"</div>"+(m.is_read?"":\' \'+badge("Unread"))+"</td>"'
+ '+"<td><span class=\\"strong\\">"+esc(m.subject||"")+"</span><div class=\\"muted\\">"+esc((m.body||"").slice(0,140))+"</div></td>"'
+ '+"<td>"+statusBadge(m.classification)+\'<div style="margin-top:6px"><select onchange="classify(\\\'\'+m.id+\'\\\',this.value)">\'+cls+"</select></div></td>"'
+ '+"<td class=\\"muted\\">"+fmtDate(m.received_at)+\'<div style="margin-top:6px"><button class="btn-ghost btn-sm" onclick="replyTo(\\\'\'+m.id+\'\\\')">Reply</button></div></td></tr>\'});'
+ 'shell(head("Inbox","Every reply across your mailboxes, classified and ready to action.")+table(["From","Message","Classification","Received"],rows))'
+ '}).catch(function(e){failView("Inbox",e)})}'
+ 'function classify(id,value){api("/api/inbox/"+id,{method:"PATCH",body:{classification:value,is_read:true}}).then(render).catch(function(e){alert(e.message)})}'
+ 'function replyTo(id){openForm("Reply",[{name:"body",label:"Your reply",type:"textarea"}],function(d){return api("/api/inbox/"+id+"/reply",{method:"POST",body:d})})}'
+ 'function viewCRM(){loading("CRM");Promise.all([api("/api/crm/pipelines"),api("/api/crm/deals"),api("/api/crm/tasks")]).then(function(r){'
+ 'var pipelines=r[0],deals=r[1],tasks=r[2];var pipe=pipelines[0];window._pipe=pipe;'
+ 'var board="";if(pipe){board=\'<div class="kanban">\'+pipe.stages.map(function(s){var inStage=deals.filter(function(d){return d.stage_id===s.id});'
+ 'return \'<div class="stage"><h2>\'+esc(s.name)+\' <span class="muted">(\'+inStage.length+")</span></h2>"+inStage.map(function(d){'
+ 'return \'<div class="deal"><div class="strong">\'+esc(d.title)+\'</div><div class="muted">\'+esc(d.company||"")+\'</div><div style="margin-top:6px">\'+money(d.value_cents)+\'</div></div>\'}).join("")+"</div>"}).join("")+"</div>"}'
+ 'var taskRows=tasks.map(function(t){return "<tr><td><span class=\\"strong\\">"+esc(t.title)+"</span></td><td>"+badge(t.priority,t.priority==="high"?"":"badge-gray")+"</td><td>"+statusBadge(t.status)+"</td><td class=\\"muted\\">"+fmtDate(t.due_at)+\'</td><td>\'+(t.status==="open"?\'<button class="btn-ghost btn-sm" onclick="completeTask(\\\'\'+t.id+\'\\\')">Complete</button>\':"")+"</td></tr>"});'
+ 'shell(head("CRM","Replies become pipeline: deals, stages and follow-up tasks.",\'<button class="btn" onclick="newDeal()">New deal</button><button class="btn-ghost" onclick="newTask()">New task</button>\')'
+ '+board+\'<h2 style="margin-top:26px">Tasks</h2>\'+table(["Task","Priority","Status","Due",""],taskRows))'
+ '}).catch(function(e){failView("CRM",e)})}'
+ 'function newDeal(){var stages=window._pipe?window._pipe.stages:[];openForm("New deal",[{name:"title",label:"Deal title"},{name:"company",label:"Company"},{name:"value",label:"Value ($)",type:"number"},'
+ '{name:"stage_id",label:"Stage",type:"select",options:stages.map(function(s){return [s.id,s.name]})}],'
+ 'function(d){d.pipeline_id=window._pipe?window._pipe.id:null;d.value_cents=Math.round(Number(d.value||0)*100);delete d.value;return api("/api/crm/deals",{method:"POST",body:d})})}'
+ 'function newTask(){openForm("New task",[{name:"title",label:"Task"},{name:"priority",label:"Priority",type:"select",options:[["normal","Normal"],["high","High"],["low","Low"]]}],function(d){return api("/api/crm/tasks",{method:"POST",body:d})})}'
+ 'function completeTask(id){api("/api/crm/tasks/"+id,{method:"PATCH",body:{status:"done"}}).then(render).catch(function(e){alert(e.message)})}'
+ 'function viewAutomations(){loading("Automations");api("/api/automations").then(function(autos){'
+ 'var rows=autos.map(function(a){return "<tr><td><span class=\\"strong\\">"+esc(a.name)+"</span></td><td>When "+esc(a.trigger_type.replace(/_/g," "))+(a.trigger_classification?" ("+esc(a.trigger_classification.replace(/_/g," "))+")":"")+"</td><td>"+esc(a.action_type.replace(/_/g," "))+"</td><td>"+(a.enabled?badge("On","badge-green"):badge("Off","badge-gray"))+"</td><td>"+a.run_count+" runs</td></tr>"});'
+ 'shell(head("Automations","Reply playbooks that run themselves.",\'<button class="btn" onclick="newAutomation()">New automation</button>\')+table(["Automation","Trigger","Action","State","Runs"],rows))'
+ '}).catch(function(e){failView("Automations",e)})}'
+ 'function newAutomation(){openForm("New automation",[{name:"name",label:"Name"},'
+ '{name:"trigger_type",label:"Trigger",type:"select",options:[["reply_classified","Reply classified"],["bounce","Bounce"],["unsubscribe","Unsubscribe"],["deal_stage_changed","Deal stage changed"]]},'
+ '{name:"trigger_classification",label:"Classification (for reply trigger)",type:"select",options:[["","Any"],["interested","Interested"],["not_interested","Not interested"],["out_of_office","Out of office"]]},'
+ '{name:"action_type",label:"Action",type:"select",options:[["create_task","Create follow-up task"],["add_suppression","Suppress the address"],["webhook","Send webhook"]]}],'
+ 'function(d){if(!d.trigger_classification)delete d.trigger_classification;d.action_config={title:"Follow up from automation",due_in_hours:24};return api("/api/automations",{method:"POST",body:d})})}'
+ 'function viewDeliverability(){loading("Deliverability");Promise.all([api("/api/stats/overview"),api("/api/mailboxes"),api("/api/suppressions")]).then(function(r){'
+ 'var d=r[0],mailboxes=r[1],suppressions=r[2];'
+ 'var rows=mailboxes.map(function(m){return "<tr><td><span class=\\"strong\\">"+esc(m.email)+"</span></td><td>"+statusBadge(m.status)+"</td><td>Health "+m.health_score+"</td><td>"+m.spam_reports+" spam reports</td><td>"+m.bounces+" bounces</td><td>"+m.sends_total+" sends</td></tr>"});'
+ 'shell(head("Deliverability","Bounces, complaints, suppression and mailbox health.")'
+ '+\'<div class="grid">\'+statCard("Bounce rate",d.rates.bounce_rate+"%",d.events.bounces+" bounces")+statCard("Open rate",d.rates.open_rate+"%",d.events.opens+" opens")'
+ '+statCard("Reply rate",d.rates.reply_rate+"%",d.events.replies+" replies")+statCard("Suppressed",suppressions.length,"Addresses protected")+"</div>"'
+ '+\'<div class="notice">A mailbox is quarantined automatically at 3 spam reports or a bounce rate above 5%, and its warmup pauses until you review it.</div>\''
+ '+table(["Mailbox","Status","Health","Spam","Bounces","Volume"],rows))'
+ '}).catch(function(e){failView("Deliverability",e)})}'
+ 'function viewSettings(){loading("Settings");Promise.all([api("/api/system"),api("/api/api-keys"),api("/api/webhooks")]).then(function(r){'
+ 'var sys=r[0],keys=r[1],hooks=r[2];'
+ 'var keyRows=keys.map(function(k){return "<tr><td><span class=\\"strong\\">"+esc(k.name)+"</span></td><td>"+esc(k.key_prefix)+"…</td><td class=\\"muted\\">"+fmtDate(k.created_at)+"</td></tr>"});'
+ 'var hookRows=hooks.map(function(h){return "<tr><td><span class=\\"strong\\">"+esc(h.name)+"</span><div class=\\"muted\\">"+esc(h.url)+"</div></td><td>"+badge(h.event_type,"badge-blue")+"</td><td>"+(h.enabled?badge("On","badge-green"):badge("Off","badge-gray"))+\'</td><td><button class="btn-ghost btn-sm" onclick="testHook(\\\'\'+h.id+\'\\\')">Send test</button></td></tr>\'});'
+ 'shell(head("Settings","Workspace, API access and webhooks.")'
+ '+\'<div class="card" style="margin-bottom:18px"><h2>Workspace</h2><p class="sub">\'+esc(me?(me.org_name||""):"")+" · "+esc(me?(me.email||""):"")+\'</p><p style="margin:12px 0 0">\'+badge("Simulated transport")+\' <span class="muted">\'+esc(sys.transport_note)+"</span></p></div>"'
+ '+\'<div class="row" style="margin-bottom:12px"><h2 style="margin:0">API keys</h2><span class="spacer"></span><button class="btn" onclick="newKey()">Create API key</button></div>\'+table(["Name","Key","Created"],keyRows)'
+ '+\'<div class="row" style="margin:26px 0 12px"><h2 style="margin:0">Webhooks</h2><span class="spacer"></span><button class="btn-ghost" onclick="newHook()">Add webhook</button></div>\'+table(["Webhook","Event","State",""],hookRows))'
+ '}).catch(function(e){failView("Settings",e)})}'
+ 'function newKey(){openForm("Create API key",[{name:"name",label:"Key name",placeholder:"Production integration"}],function(d){'
+ 'return api("/api/api-keys",{method:"POST",body:d}).then(function(k){alert("Your API key (shown once):\\n\\n"+k.key)})})}'
+ 'function newHook(){openForm("Add webhook",[{name:"name",label:"Name"},{name:"url",label:"Endpoint URL",placeholder:"https://example.com/hooks/warmbly"},'
+ '{name:"event_type",label:"Event",type:"select",options:[["reply_classified","Reply classified"],["deal_stage_changed","Deal stage changed"],["*","All events"]]}],'
+ 'function(d){return api("/api/webhooks",{method:"POST",body:d})})}'
+ 'function testHook(id){api("/api/webhooks/"+id+"/test",{method:"POST",body:{}}).then(function(r){alert("Test delivery: "+r.delivery.status+(r.delivery.status_code?" (HTTP "+r.delivery.status_code+")":""))}).catch(function(e){alert(e.message)})}'
+ 'function render(){if(!token){renderLogin();return}'
+ 'var views={dashboard:viewDashboard,campaigns:viewCampaigns,contacts:viewContacts,mailboxes:viewMailboxes,warmup:viewWarmup,inbox:viewInbox,crm:viewCRM,automations:viewAutomations,deliverability:viewDeliverability,settings:viewSettings};'
+ '(views[section]||viewDashboard)()}'
+ 'if(token){api("/api/auth/me").then(function(u){me=u;render()}).catch(function(){token="";localStorage.removeItem("warmbly_token");renderLogin()})}else{renderLogin()}'
+ '</script></body></html>';

// ---------- Tracking ----------
const GIF_1X1 = new Uint8Array([0x47,0x49,0x46,0x38,0x39,0x61,0x01,0x00,0x01,0x00,0x80,0x00,0x00,0xff,0xff,0xff,0x00,0x00,0x00,0x21,0xf9,0x04,0x01,0x00,0x00,0x00,0x00,0x2c,0x00,0x00,0x00,0x00,0x01,0x00,0x01,0x00,0x00,0x02,0x02,0x44,0x01,0x00,0x3b]);
async function handleTracking(req, env, url, seg) {
  const token = seg[seg.length - 1];
  const send = token ? await one(env, `SELECT * FROM scheduled_sends WHERE tracking_token=?`, token) : null;
  if (seg[0] === "t" && seg[1] === "o") {
    if (send) await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, user_agent, created_at) VALUES (?,?,?,?,?,?,?,?)`,
      uid(), send.org_id, send.id, send.contact_id, send.campaign_id, "open", req.headers.get("User-Agent") || null, nowISO());
    return new Response(GIF_1X1, { headers: { "Content-Type": "image/gif", "Cache-Control": "no-store, no-cache, must-revalidate" } });
  }
  if (seg[0] === "t" && seg[1] === "c") {
    const target = url.searchParams.get("u") || "";
    let valid = false;
    try { const u = new URL(target); valid = u.protocol === "http:" || u.protocol === "https:"; } catch {}
    if (!valid) return new Response("Invalid link", { status: 400 });
    if (send) await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, url, user_agent, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      uid(), send.org_id, send.id, send.contact_id, send.campaign_id, "click", target, req.headers.get("User-Agent") || null, nowISO());
    return Response.redirect(target, 302);
  }
  if (seg[0] === "u") {
    if (send) {
      await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?,?)`,
        uid(), send.org_id, send.id, send.contact_id, send.campaign_id, "unsubscribe", nowISO());
      await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
        uid(), send.org_id, send.to_email.toLowerCase(), "unsubscribe", "unsubscribe_link", nowISO());
      if (send.contact_id) await run(env, `UPDATE contacts SET status='unsubscribed', updated_at=? WHERE id=?`, nowISO(), send.contact_id);
      await logActivity(env, send.org_id, "unsubscribe", "contact", send.contact_id, send.to_email);
      await runAutomations(env, send.org_id, "unsubscribe", { contact_id: send.contact_id, email: send.to_email });
      await fireWebhooks(env, send.org_id, "unsubscribe", { email: send.to_email, campaign_id: send.campaign_id });
    }
    const html = "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Unsubscribed — Warmbly</title></head>"
      + "<body style=\"font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#faf7f4;color:#1f1b16;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px\">"
      + "<div style=\"background:#fff;border:1px solid #f0e2d0;border-radius:16px;padding:36px;max-width:440px;text-align:center\">"
      + "<div style=\"font-size:34px\">&#128293;</div><h1 style=\"font-size:22px;margin:12px 0 8px\">You are unsubscribed</h1>"
      + "<p style=\"color:#57534e;line-height:1.6;margin:0\">" + (send ? esc(send.to_email) + " will no longer receive campaign email from this sender." : "This unsubscribe link has been recorded.") + "</p></div></body></html>";
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  return null;
}

// ---------- Worker entry ----------
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const seg = url.pathname.split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      if (url.pathname === "/health") {
        let db = false;
        try { await migrate(env); db = true; } catch {}
        return json({ status: "ok", app: env.APP_NAME || "Warmbly", version: VERSION, transport: env.TRANSPORT || "simulated", database: db, time: nowISO() });
      }
      await migrate(env);
      if (seg[0] === "t" || seg[0] === "u") {
        const res = await handleTracking(req, env, url, seg);
        if (res) return res;
      }
      if (seg[0] === "api") {
        if (!env.SESSION_SECRET && !(seg[1] === "auth" && seg[2] === "login") && seg[1] !== "setup") {
          // API keys still work without a session secret; session tokens do not.
          const header = req.headers.get("Authorization") || "";
          if (!header.startsWith("Bearer wmb_")) return fail("Server is not configured: SESSION_SECRET is missing", 503);
        }
        return await handleAPI(req, env, url, seg);
      }
      if (req.method === "GET" || req.method === "HEAD") {
        return new Response(UI_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
      }
      return fail("Not found", 404);
    } catch (e) {
      console.error("warmbly error", e && e.stack || e);
      return fail("Internal error: " + String(e && e.message || e).slice(0, 200), 500);
    }
  },
  async scheduled(event, env, ctx) {
    await migrate(env);
    const queued = await enqueue(env, { type: "process_sends", source: "cron" });
    if (!queued) await processDueSends(env);
    // Daily warmup generation, idempotent per day (generateWarmupTasks tops up
    // to each participant's ramp, so repeated cron runs create nothing new).
    const orgs = await all(env, `SELECT DISTINCT org_id FROM warmup_pools`);
    for (const o of orgs) {
      const sent = await enqueue(env, { type: "warmup_run", org_id: o.org_id, source: "cron" });
      if (!sent) { try { await generateWarmupTasks(env, o.org_id); } catch (e) { console.error("warmup cron", e); } }
    }
  },
  async queue(batch, env, ctx) {
    await migrate(env);
    for (const message of batch.messages) {
      try {
        const body = message.body || {};
        if (body.type === "process_sends") await processDueSends(env);
        else if (body.type === "warmup_run" && body.org_id) await generateWarmupTasks(env, body.org_id, body.pool_id || null);
        message.ack();
      } catch (e) {
        console.error("queue message failed", e);
        message.retry();
      }
    }
  },
};

export const __test = { rampFor, signToken, verifyToken, hashPassword, verifyPassword, signJWT, verifyJWT, parseEncryptionKey, domainOf, TABLES };
