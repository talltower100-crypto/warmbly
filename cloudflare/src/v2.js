// Warmbly v2 — everything that removed the v1 limits: real transport wiring,
// cross-organization warmup pool, realtime, blob bodies, follow-up sequences,
// billing, AI and integrations. Slice modules live alongside this file
// (transport/, realtime.js, pool.js, billing.js, ai.js, integrations.js,
// blobs.js, sequence.js, ui.js); index.js keeps the v1 API surface and
// delegates here. Shared v1 helpers arrive via `deps` to avoid import cycles.
import { sendMessage, testConnection, syncMailbox, rescueFromSpam, buildOAuthUrl, exchangeOAuthCode } from "./transport/index.js";
import { WorkspaceRoom, publishEvent } from "./realtime.js";
import { generatePoolTasks, poolStats, quarantineDecision, POOL_TIERS } from "./pool.js";
import { PLANS, DEFAULT_PLAN, planLimits, checkLimit, createCheckoutSession, createPortalSession, verifyStripeSignature, subscriptionFromEvent } from "./billing.js";
import { generateWarmupConversation, classifyReply, generateSequence, suggestSubjectLines, DEFAULT_AI_MODEL } from "./ai.js";
import { notifySlack, testIntegration, syncHubSpot, syncPipedrive } from "./integrations.js";
import { blobBackend, putBlob, getBlob, deleteBlob, putBody, getBody, migrateBodies, blobKey } from "./blobs.js";
import { scheduleFollowUp, cancelPendingForContact, scheduleSlot, applySendingWindow } from "./sequence.js";
import { findBlock, loadBlockSet } from "./blocklist.js";
import { selectMailboxForRecipient } from "./p0/checklist-plus.js";
import { nextLeadSendTime } from "./p0/lead-timezone.js";
import { expandSpintax } from "./p0/copy.js";
import { ensureMembership, presentProfile, avatarUrlFor, initialsFor, validateWorkspaceName } from "./account.js";

export { WorkspaceRoom };

export function createV2(deps) {
  const { all, one, run, uid, nowISO, today, json, fail, bodyJSON, logActivity,
    encryptCredential, parseEncryptionKey, hashPassword, verifyPassword, signJWT,
    signToken, verifyToken, fireWebhooks, runAutomations, seedWorkspace,
    isEmail, domainOf, clampInt, sha256Hex, b64url, unb64, dec, esc } = deps;

  const appUrl = (env, req) => (req ? new URL(req.url).origin : (env.APP_URL || "https://warmbly.talltower100.workers.dev"));

  // ---------- crypto: decrypt + credential/settings storage ----------
  async function decryptText(stored, env) {
    if (!stored) return null;
    const raw = parseEncryptionKey(env.ENCRYPTION_KEY);
    if (!raw) return null;
    try {
      const [ivB64, ctB64] = String(stored).split(":");
      const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(ivB64) }, key, unb64(ctB64));
      return dec.decode(pt);
    } catch { return null; }
  }
  async function mailboxCreds(env, mailbox) {
    if (!mailbox?.credential_encrypted) return {};
    const plain = await decryptText(mailbox.credential_encrypted, env);
    if (!plain) return {};
    try { const parsed = JSON.parse(plain); return parsed && typeof parsed === "object" ? parsed : { password: plain }; }
    catch { return { password: plain }; } // v1 stored the raw app password
  }
  async function saveMailboxCreds(env, mailboxId, creds) {
    const encrypted = await encryptCredential(JSON.stringify(creds), env);
    if (encrypted) await run(env, `UPDATE mailboxes SET credential_encrypted=?, updated_at=? WHERE id=?`, encrypted, nowISO(), mailboxId);
    return !!encrypted;
  }
  const INSTANCE_KEYS = { google_client_id: 0, google_client_secret: 1, microsoft_client_id: 0, microsoft_client_secret: 1,
    stripe_secret_key: 1, stripe_webhook_secret: 1, stripe_price_starter: 0, stripe_price_growth: 0, stripe_price_scale: 0 };
  const ORG_KEYS = { slack_webhook_url: 1, hubspot_token: 1, pipedrive_token: 1, openai_api_key: 1, ai_model: 0 };
  async function getSettings(env, table, orgId, keys) {
    const rows = table === "instance_settings"
      ? await all(env, `SELECT * FROM instance_settings`)
      : await all(env, `SELECT * FROM org_settings WHERE org_id=?`, orgId);
    const out = {};
    for (const r of rows) {
      if (!(r.key in keys)) continue;
      out[r.key] = keys[r.key] ? await decryptText(r.value_encrypted, env) : r.value_plain;
    }
    return out;
  }
  const instanceSettings = (env) => getSettings(env, "instance_settings", null, INSTANCE_KEYS);
  const orgSettings = (env, orgId) => getSettings(env, "org_settings", orgId, ORG_KEYS);
  async function putSettings(env, table, orgId, keys, data) {
    for (const [key, secret] of Object.entries(keys)) {
      const value = data[key];
      if (value === undefined || value === null || String(value).trim() === "") continue; // blank = unchanged
      const enc = secret ? await encryptCredential(String(value).trim(), env) : null;
      if (secret && !enc) throw new Error("ENCRYPTION_KEY is not configured, so secrets cannot be stored");
      if (table === "instance_settings") {
        await run(env, `INSERT INTO instance_settings (key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?)
          ON CONFLICT(key) DO UPDATE SET value_encrypted=excluded.value_encrypted, value_plain=excluded.value_plain, updated_at=excluded.updated_at`,
          key, enc, secret ? null : String(value).trim(), nowISO());
      } else {
        await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(org_id, key) DO UPDATE SET value_encrypted=excluded.value_encrypted, value_plain=excluded.value_plain, updated_at=excluded.updated_at`,
          orgId, key, enc, secret ? null : String(value).trim(), nowISO());
      }
    }
  }
  async function isInstanceAdmin(env, auth) {
    if (!auth || !["owner", "admin"].includes(auth.role || "")) return false;
    const first = await one(env, `SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1`);
    return !!first && first.id === auth.org_id;
  }
  // Inject instance OAuth app credentials + persist refreshed tokens.
  async function transportCreds(env, mailbox) {
    const creds = await mailboxCreds(env, mailbox);
    if (mailbox.transport === "gmail_api" || mailbox.transport === "microsoft_graph") {
      const inst = await instanceSettings(env);
      if (mailbox.transport === "gmail_api") { creds.client_id = inst.google_client_id; creds.client_secret = inst.google_client_secret; }
      else { creds.client_id = inst.microsoft_client_id; creds.client_secret = inst.microsoft_client_secret; }
    }
    return creds;
  }
  async function persistRefreshedTokens(env, mailbox, result) {
    if (!result?.tokens?.access_token) return;
    const creds = await mailboxCreds(env, mailbox);
    creds.access_token = result.tokens.access_token;
    if (result.tokens.token_expiry) creds.token_expiry = result.tokens.token_expiry;
    await saveMailboxCreds(env, mailbox.id, creds);
  }

  // ---------- schema (additive; v1 data/login keep working) ----------
  const V2_TABLES = [
    `CREATE TABLE IF NOT EXISTS instance_settings (key TEXT PRIMARY KEY, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
    `CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', token_hash TEXT NOT NULL UNIQUE, invited_by TEXT, expires_at TEXT NOT NULL, accepted_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT, size INTEGER NOT NULL DEFAULT 0, hash TEXT, blob_key TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT, mailbox_id TEXT NOT NULL, provider TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS integration_syncs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, provider TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL)`,
  ];
  const V2_COLUMNS = {
    organizations: [["plan", "TEXT NOT NULL DEFAULT 'growth'"], ["plan_status", "TEXT NOT NULL DEFAULT 'active'"],
      ["stripe_customer_id", "TEXT"], ["stripe_subscription_id", "TEXT"], ["current_period_end", "TEXT"]],
    mailboxes: [["transport", "TEXT NOT NULL DEFAULT 'simulated'"], ["smtp_host", "TEXT"], ["smtp_port", "INTEGER"],
      ["imap_host", "TEXT"], ["imap_port", "INTEGER"], ["username", "TEXT"], ["oauth_provider", "TEXT"],
      ["pool_enrolled", "INTEGER NOT NULL DEFAULT 0"], ["pool_tier", "TEXT NOT NULL DEFAULT 'regular'"],
      ["last_test_at", "TEXT"], ["last_test_ok", "INTEGER"], ["last_error", "TEXT"], ["sync_cursor", "TEXT"]],
    campaigns: [["send_window_start", "TEXT"], ["send_window_end", "TEXT"], ["timezone", "TEXT"]],
    campaign_steps: [["delay_minutes", "INTEGER"], ["body_key", "TEXT"], ["body_hash", "TEXT"], ["body_size", "INTEGER"]],
    inbox_messages: [["body_key", "TEXT"], ["body_hash", "TEXT"], ["body_size", "INTEGER"], ["provider_id", "TEXT"],
      ["provider_folder", "TEXT"], ["message_id", "TEXT"], ["in_reply_to", "TEXT"]],
    scheduled_sends: [["body_key", "TEXT"], ["provider_message_id", "TEXT"], ["message_id", "TEXT"], ["error", "TEXT"], ["step_order", "INTEGER"]],
    warmup_tasks: [["to_org_id", "TEXT"], ["sent_at", "TEXT"], ["verified_at", "TEXT"], ["reply_status", "TEXT"],
      ["error", "TEXT"], ["provider_message_id", "TEXT"], ["body_key", "TEXT"]],
  };
  let v2Migrated = false;
  async function migrateV2(env) {
    if (v2Migrated) return;
    await env.DB.batch(V2_TABLES.map((sql) => env.DB.prepare(sql)));
    for (const [table, cols] of Object.entries(V2_COLUMNS)) {
      const existing = new Set((await all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
      for (const [name, type] of cols) {
        if (!existing.has(name)) await run(env, `ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      }
    }
    await env.DB.batch([`CREATE INDEX IF NOT EXISTS idx_inbox_provider ON inbox_messages(mailbox_id, provider_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sends_contact ON scheduled_sends(org_id, contact_id, campaign_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_warmup_to ON warmup_tasks(to_mailbox_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_mailboxes_pool ON mailboxes(pool_enrolled, pool_tier)`].map((sql) => env.DB.prepare(sql)));
    // campaign_steps.body was NOT NULL in v1; bodies now live in blob storage.
    const stepSql = (await one(env, `SELECT sql FROM sqlite_master WHERE type='table' AND name='campaign_steps'`))?.sql || "";
    if (/body\s+TEXT\s+NOT\s+NULL/i.test(stepSql)) {
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE campaign_steps_v2 (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_order INTEGER NOT NULL DEFAULT 1, subject TEXT NOT NULL, body TEXT, delay_days INTEGER NOT NULL DEFAULT 0, delay_minutes INTEGER, body_key TEXT, body_hash TEXT, body_size INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`),
        env.DB.prepare(`INSERT INTO campaign_steps_v2 (id, org_id, campaign_id, step_order, subject, body, delay_days, delay_minutes, body_key, body_hash, body_size, created_at, updated_at) SELECT id, org_id, campaign_id, step_order, subject, body, delay_days, delay_minutes, body_key, body_hash, body_size, created_at, updated_at FROM campaign_steps`),
        env.DB.prepare(`DROP TABLE campaign_steps`),
        env.DB.prepare(`ALTER TABLE campaign_steps_v2 RENAME TO campaign_steps`),
      ]);
    }
    const marker = await one(env, `SELECT key FROM instance_settings WHERE key='v2_migrated'`);
    if (!marker) {
      // Mailboxes that already hold a credential were app-password connections.
      await run(env, `UPDATE mailboxes SET transport='smtp_imap' WHERE credential_encrypted IS NOT NULL AND transport='simulated'`);
      const firstUser = await one(env, `SELECT id FROM users ORDER BY created_at ASC LIMIT 1`);
      if (firstUser) await run(env, `UPDATE users SET role='owner' WHERE id=? AND role='admin'`, firstUser.id);
      await run(env, `INSERT OR IGNORE INTO instance_settings (key, value_plain, updated_at) VALUES ('v2_migrated','1',?)`, nowISO());
    }
    v2Migrated = true;
    // Move any D1-held bodies into blob storage (idempotent, resumable).
    if (blobBackend(env)) {
      try { await migrateBodies(env, { all, run }); } catch (e) { console.error("body migration", e); }
    }
  }

  // ---------- realtime + notifications ----------
  async function emit(env, orgId, event, data) {
    try { await publishEvent(env, orgId, event, data); } catch {}
  }
  async function notifyIntegrations(env, orgId, event, payload) {
    try {
      const org = await orgSettings(env, orgId);
      if (org.slack_webhook_url) await notifySlack(org.slack_webhook_url, event, payload);
    } catch (e) { console.error("slack notify", e); }
    try { await fireWebhooks(env, orgId, event, payload); } catch {}
  }

  // ---------- plan limits ----------
  async function orgPlan(env, orgId) {
    const org = await one(env, `SELECT plan, plan_status FROM organizations WHERE id=?`, orgId);
    return { plan: org?.plan || DEFAULT_PLAN, status: org?.plan_status || "active" };
  }
  async function enforceLimit(env, orgId, resource) {
    const { plan } = await orgPlan(env, orgId);
    let current = 0;
    if (resource === "mailboxes") current = (await one(env, `SELECT COUNT(*) AS n FROM mailboxes WHERE org_id=?`, orgId))?.n || 0;
    else if (resource === "contacts") current = (await one(env, `SELECT COUNT(*) AS n FROM contacts WHERE org_id=?`, orgId))?.n || 0;
    else if (resource === "sends_per_month") {
      const month = today().slice(0, 7);
      current = (await one(env, `SELECT COUNT(*) AS n FROM tracking_events WHERE org_id=? AND event_type='sent' AND substr(created_at,1,7)=?`, orgId, month))?.n || 0;
    }
    return checkLimit(plan, resource, current);
  }

  // ---------- sending engine (real transport, follow-ups, stop rules) ----------
  function personalize(text, contact) {
    if (!text) return text;
    const map = { first_name: contact?.first_name || "there", last_name: contact?.last_name || "",
      company: contact?.company || "your team", title: contact?.title || "", email: contact?.email || "" };
    // Spintax expands per recipient at send time (seeded by the lead, so
    // rotations are stable across steps and retries), then variables fill.
    return expandSpintax(String(text), contact?.email || contact?.id || "default")
      .replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in map ? map[k] : m));
  }
  function textToHtml(text) {
    return "<div>" + esc(text || "").replace(/\n/g, "<br>") + "</div>";
  }
  function applyTracking(html, env, send, campaign) {
    if (!html) return html;
    let out = html;
    if (campaign?.track_clicks) {
      out = out.replace(/href="(https?:\/\/[^"]+)"/gi, (m, u) =>
        `href="${appUrl(env)}/t/c/${send.tracking_token}?u=${encodeURIComponent(u)}"`);
    }
    if (campaign?.track_opens) {
      out += `<img src="${appUrl(env)}/t/o/${send.tracking_token}" width="1" height="1" alt="" style="display:none">`;
    }
    return out;
  }
  async function stepBody(env, step) {
    if (!step) return "";
    if (step.body_key) { const body = await getBody(env, step.body_key); if (body != null) return body; }
    return step.body || "";
  }
  async function hydrateStep(env, step) {
    if (step && step.body_key && !step.body) step.body = await getBody(env, step.body_key);
    return step;
  }
  async function hydrateInbox(env, msg) {
    if (msg && msg.body_key && !msg.body) msg.body = await getBody(env, msg.body_key);
    return msg;
  }

  // Block List (p0 deliverability module) enforcement at send time: an email
  // or domain block added from the Unibox or Block List stops campaign sends
  // even when the address was never individually suppressed. The table is
  // created by the p0 migration, so a missing table means "nothing blocked".
  async function blockedEntry(env, orgId, email) {
    const e = String(email || "").trim().toLowerCase();
    if (!e) return null;
    try {
      return await one(env,
        `SELECT id, kind, value FROM blocklist WHERE org_id=? AND ((kind='email' AND value=?) OR (kind='domain' AND value=?)) LIMIT 1`,
        orgId, e, domainOf(e));
    } catch { return null; }
  }
  async function blockedSets(env, orgId) {
    const emails = new Set(), domains = new Set();
    try {
      for (const r of await all(env, `SELECT kind, value FROM blocklist WHERE org_id=?`, orgId)) {
        if (r.kind === "domain") domains.add(String(r.value).toLowerCase());
        else emails.add(String(r.value).toLowerCase());
      }
    } catch { /* blocklist table not migrated yet */ }
    return { emails, domains };
  }

  async function deliverSend(env, send) {
    const campaign = send.campaign_id ? await one(env, `SELECT * FROM campaigns WHERE id=?`, send.campaign_id) : null;
    if (campaign && campaign.status === "paused") {
      await run(env, `UPDATE scheduled_sends SET status='paused' WHERE id=?`, send.id);
      return "held";
    }
    // Block List enforcement: exact email or domain match in suppressions
    // or blocklist cancels the send before any transport is touched.
    const blocked = await findBlock(one, env, send.org_id, send.to_email, { campaignId: send.campaign_id });
    if (blocked) {
      await run(env, `UPDATE scheduled_sends SET status='cancelled', error=? WHERE id=?`,
        "blocked:" + blocked.kind + ":" + blocked.value, send.id);
      await logActivity(env, send.org_id, "send_blocked", "scheduled_send", send.id,
        "Blocked " + blocked.kind + " " + blocked.value + " (source: " + (blocked.source || "manual")
        + (blocked.list_name ? ", suppression list: " + blocked.list_name : "") + ")");
      return "cancelled";
    }
    const mailbox = send.mailbox_id ? await one(env, `SELECT * FROM mailboxes WHERE id=?`, send.mailbox_id) : null;
    if (!mailbox) {
      await run(env, `UPDATE scheduled_sends SET status='failed', error='Mailbox not found' WHERE id=?`, send.id);
      return "failed";
    }
    if (mailbox.status === "quarantined") {
      await run(env, `UPDATE scheduled_sends SET status='failed', error='Mailbox is quarantined' WHERE id=?`, send.id);
      return "failed";
    }
    const step = send.step_id ? await one(env, `SELECT * FROM campaign_steps WHERE id=?`, send.step_id) : null;
    const contact = send.contact_id ? await one(env, `SELECT * FROM contacts WHERE id=?`, send.contact_id) : null;
    const rawBody = step ? await stepBody(env, step) : "";
    const subject = personalize(send.subject || step?.subject || "", contact);
    const text = personalize(rawBody, contact);
    const unsubscribeUrl = `${appUrl(env)}/u/${send.tracking_token}`;
    const html = applyTracking(textToHtml(text) +
      `<p style="color:#888;font-size:12px;margin-top:24px">Not relevant? <a href="${unsubscribeUrl}">Unsubscribe</a>.</p>`, env, send, campaign);
    const messageId = `<${send.id}@${domainOf(mailbox.email) || "warmbly"}>`;
    const creds = await transportCreds(env, mailbox);
    const result = await sendMessage(env, mailbox, creds, {
      from: { email: mailbox.email, name: mailbox.display_name || "" },
      to: send.to_email, subject, text: text + `\n\nUnsubscribe: ${unsubscribeUrl}`, html,
      message_id: messageId, unsubscribe_url: unsubscribeUrl,
      headers: { "X-Warmbly-Send": send.id },
    });
    await persistRefreshedTokens(env, mailbox, result);
    const sentAt = nowISO();
    if (result.ok) {
      const status = result.simulated ? "simulated_sent" : "sent";
      await run(env, `UPDATE scheduled_sends SET status=?, sent_at=?, provider_message_id=?, message_id=?, error=NULL WHERE id=?`,
        status, sentAt, result.provider_message_id || messageId, messageId, send.id);
      await run(env, `UPDATE mailboxes SET sends_total=sends_total+1, last_error=NULL, updated_at=? WHERE id=?`, sentAt, mailbox.id);
      await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?,?)`,
        uid(), send.org_id, send.id, send.contact_id, send.campaign_id, "sent", sentAt);
      await logActivity(env, send.org_id, result.simulated ? "send_simulated" : "send_delivered", "scheduled_send", send.id,
        `To ${send.to_email} via ${mailbox.transport}`);
      await emit(env, send.org_id, "campaign_send", { send_id: send.id, to_email: send.to_email, campaign_id: send.campaign_id, status });
      // Follow-up steps auto-schedule from here.
      if (campaign && step) {
        const steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order`, send.org_id, campaign.id);
        const follow = await scheduleFollowUp(env, { all, one, run, uid, nowISO },
          { send: { ...send, sent_at: sentAt }, campaign, steps });
        if (!follow.scheduled && follow.reason === "sequence_complete") {
          const pending = await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE campaign_id=? AND status IN ('queued','paused')`, campaign.id);
          if (!pending?.n && campaign.status === "active") {
            await run(env, `UPDATE campaigns SET status='completed', updated_at=? WHERE id=?`, nowISO(), campaign.id);
            await logActivity(env, send.org_id, "campaign_completed", "campaign", campaign.id, campaign.name);
            await notifyIntegrations(env, send.org_id, "campaign_completed", { campaign_id: campaign.id, name: campaign.name });
            await emit(env, send.org_id, "campaign_completed", { campaign_id: campaign.id });
          }
        }
      }
      return status;
    }
    const status = result.bounce ? "bounced" : "failed";
    await run(env, `UPDATE scheduled_sends SET status=?, sent_at=?, message_id=?, error=? WHERE id=?`,
      status, sentAt, messageId, String(result.error || "Send failed").slice(0, 500), send.id);
    await run(env, `UPDATE mailboxes SET last_error=?, updated_at=? WHERE id=?`, String(result.error || "").slice(0, 500), sentAt, mailbox.id);
    if (result.bounce) {
      await run(env, `UPDATE mailboxes SET bounces=bounces+1, updated_at=? WHERE id=?`, sentAt, mailbox.id);
      await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?,?)`,
        uid(), send.org_id, send.id, send.contact_id, send.campaign_id, "bounce", sentAt);
      await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
        uid(), send.org_id, send.to_email.toLowerCase(), "bounce", "transport", sentAt);
      if (send.contact_id) {
        await cancelPendingForContact(env, { run }, { orgId: send.org_id, contactId: send.contact_id, campaignId: send.campaign_id, reason: "bounce" });
      }
      await runAutomations(env, send.org_id, "bounce", { email: send.to_email, contact_id: send.contact_id });
      await notifyIntegrations(env, send.org_id, "bounce", { email: send.to_email, campaign_id: send.campaign_id });
      await maybeQuarantine(env, mailbox.id);
    }
    await emit(env, send.org_id, "campaign_send", { send_id: send.id, to_email: send.to_email, status, error: result.error || null });
    return status;
  }
  async function processDueSends(env, limit = 100) {
    const due = await all(env, `SELECT * FROM scheduled_sends WHERE status='queued' AND scheduled_at<=? ORDER BY scheduled_at LIMIT ?`, nowISO(), limit);
    let processed = 0;
    for (const send of due) {
      // Claim atomically so queue + cron cannot double-send.
      const claim = await run(env, `UPDATE scheduled_sends SET status='sending' WHERE id=? AND status='queued'`, send.id);
      if (!claim.meta?.changes) continue;
      try { await deliverSend(env, send); } catch (e) {
        console.error("deliverSend", e);
        await run(env, `UPDATE scheduled_sends SET status='failed', error=? WHERE id=?`, String(e.message || e).slice(0, 500), send.id);
      }
      processed++;
    }
    return processed;
  }
  async function maybeQuarantine(env, mailboxId) {
    const mb = await one(env, `SELECT * FROM mailboxes WHERE id=?`, mailboxId);
    if (!mb || mb.status === "quarantined") return false;
    const decision = quarantineDecision(mb);
    if (!decision.quarantine) return false;
    await run(env, `UPDATE mailboxes SET status='quarantined', warmup_enabled=0, pool_enrolled=0, health_score=MIN(health_score,40), updated_at=? WHERE id=?`, nowISO(), mailboxId);
    await run(env, `UPDATE warmup_participants SET status='paused' WHERE mailbox_id=?`, mailboxId);
    await logActivity(env, mb.org_id, "mailbox_quarantined", "mailbox", mailboxId, mb.email + " — " + (decision.reason || "health rules"));
    await notifyIntegrations(env, mb.org_id, "warmup_quarantine", { mailbox_id: mailboxId, email: mb.email, reason: decision.reason });
    await emit(env, mb.org_id, "mailbox_health", { mailbox_id: mailboxId, status: "quarantined" });
    return true;
  }

  async function launchCampaign(env, orgId, campaign) {
    const steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order`, orgId, campaign.id);
    if (!steps.length) return { error: "Campaign has no steps. Add at least one step before launching." };
    if (!campaign.list_id) return { error: "Campaign has no contact list assigned." };
    const mailboxes = await all(env, `SELECT m.* FROM campaign_mailboxes cm JOIN mailboxes m ON m.id=cm.mailbox_id WHERE cm.org_id=? AND cm.campaign_id=? AND m.status!='quarantined'`, orgId, campaign.id);
    if (!mailboxes.length) return { error: "Campaign has no sending mailboxes assigned." };
    const contacts = await all(env, `SELECT c.* FROM list_contacts lc JOIN contacts c ON c.id=lc.contact_id WHERE lc.org_id=? AND lc.list_id=? AND c.status='active'`, orgId, campaign.list_id);
    const blockSet = await loadBlockSet(all, env, orgId, { campaignId: campaign.id });
    const enrolled = new Set((await all(env, `SELECT contact_id FROM scheduled_sends WHERE org_id=? AND campaign_id=? AND step_id=?`, orgId, campaign.id, steps[0].id)).map((r) => r.contact_id));
    const eligible = contacts.filter((c) => !blockSet.isBlocked(c.email) && !enrolled.has(c.id));
    const limit = await enforceLimit(env, orgId, "sends_per_month");
    if (!limit.ok) return { error: `Monthly send limit reached for the ${limit.plan} plan (${limit.limit}). Upgrade in Settings > Billing.` };
    const slots = [];
    for (const m of mailboxes) {
      const row = await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE mailbox_id=? AND substr(scheduled_at,1,10)=? AND status IN ('queued','sending','sent','simulated_sent')`, m.id, today());
      slots.push({ mailbox: m, usedToday: row?.n || 0 });
    }
    const freeze = await one(env,
      `SELECT ends_at FROM freeze_windows WHERE org_id=? AND enabled=1
         AND (scope='workspace' OR campaign_id=?) AND starts_at<=? AND ends_at>?
       ORDER BY ends_at DESC LIMIT 1`,
      orgId, campaign.id, nowISO(), nowISO()).catch(() => null);
    let scheduled = 0;
    for (let i = 0; i < eligible.length; i++) {
      const contact = eligible[i];
      let slot = slots[i % slots.length];
      if (campaign.esp_matching_mode && campaign.esp_matching_mode !== "off") {
        try {
          const pick = selectMailboxForRecipient({ recipientEmail: contact.email,
            mailboxes: slots.map((x) => ({ ...x.mailbox, used_today: x.usedToday })),
            mode: campaign.esp_matching_mode });
          const found = pick && slots.find((x) => x.mailbox.id === (pick.mailbox_id || pick.id || (pick.mailbox && pick.mailbox.id)));
          if (found) slot = found;
        } catch {}
      }
      const cap = Math.min(slot.mailbox.daily_cap || 50, campaign.daily_cap || 50);
      const spacing = Math.max(slot.mailbox.spacing_minutes || 10, campaign.spacing_minutes || 10);
      let at = new Date(scheduleSlot({ now: new Date(), usedToday: slot.usedToday, dailyCap: cap, spacingMinutes: spacing }));
      let tzBasis = "campaign", tzUsed = campaign.timezone || null;
      try {
        const lt = nextLeadSendTime({ at, campaign, lead: contact });
        at = new Date(lt.scheduled_at || lt.at || at);
        tzBasis = lt.timezone_basis || lt.basis || tzBasis;
        tzUsed = lt.timezone_used || lt.timezone || tzUsed;
      } catch {
        at = applySendingWindow(at, { windowStart: campaign.send_window_start, windowEnd: campaign.send_window_end, timezone: campaign.timezone });
      }
      if (freeze && at < new Date(freeze.ends_at)) at = new Date(freeze.ends_at);
      const sendId = uid(), token = uid().replace(/-/g, "");
      try {
        await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, timezone_basis, timezone_used, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          sendId, orgId, campaign.id, steps[0].id, contact.id, slot.mailbox.id, contact.email, steps[0].subject, "queued",
          at.toISOString(), token, steps[0].step_order, tzBasis, tzUsed, nowISO());
      } catch {
        await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          sendId, orgId, campaign.id, steps[0].id, contact.id, slot.mailbox.id, contact.email, steps[0].subject, "queued",
          at.toISOString(), token, steps[0].step_order, nowISO());
      }
      slot.usedToday++;
      scheduled++;
    }
    await run(env, `UPDATE campaigns SET status='active', launched_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), campaign.id);
    await logActivity(env, orgId, "campaign_launched", "campaign", campaign.id, scheduled + " sends scheduled");
    await emit(env, orgId, "campaign_launched", { campaign_id: campaign.id, scheduled });
    const queuedJob = await enqueueJob(env, { type: "process_sends", org_id: orgId, campaign_id: campaign.id });
    if (!queuedJob) await processDueSends(env);
    return { scheduled, skipped_suppressed_or_enrolled: contacts.length - eligible.length, mailboxes: mailboxes.length, steps: steps.length };
  }
  async function enqueueJob(env, message) {
    if (env.JOBS && typeof env.JOBS.send === "function") {
      try { await env.JOBS.send(message); return true; } catch {}
    }
    return false;
  }

  // ---------- warmup: generation (org pools + global pool) and sending ----------
  const WARMUP_SUBJECTS = ["Quick question on timing", "Following up on the notes", "Notes from this morning",
    "Checking in before the weekend", "Draft for your review", "Re: project timeline", "A couple of thoughts", "Confirming next steps"];
  async function generateOrgWarmupTasks(env, orgId, poolId = null) {
    // v1 per-org pools, now feeding the same real sending pipeline.
    const { rampFor } = deps;
    const date = today();
    const pools = poolId
      ? await all(env, `SELECT * FROM warmup_pools WHERE org_id=? AND id=?`, orgId, poolId)
      : await all(env, `SELECT * FROM warmup_pools WHERE org_id=?`, orgId);
    let created = 0;
    for (const pool of pools) {
      const parts = await all(env, `SELECT p.*, m.email AS mailbox_email, m.status AS mailbox_status, m.warmup_enabled FROM warmup_participants p JOIN mailboxes m ON m.id=p.mailbox_id WHERE p.org_id=? AND p.pool_id=? AND p.status='active'`, orgId, pool.id);
      const eligible = parts.filter((p) => p.warmup_enabled && p.mailbox_status !== "quarantined");
      if (eligible.length < 2) continue;
      const since = new Date(Date.now() - 7 * 86400000).toISOString();
      const recent = await all(env, `SELECT from_mailbox_id, to_mailbox_id FROM warmup_tasks WHERE created_at>=?`, since);
      const recentPairs = new Set(recent.map((r) => r.from_mailbox_id + ">" + r.to_mailbox_id));
      for (const sender of eligible) {
        const already = await one(env, `SELECT COUNT(*) AS n FROM warmup_tasks WHERE from_mailbox_id=? AND task_date=?`, sender.mailbox_id, date);
        let toCreate = Math.max(0, rampFor(sender) - (already?.n || 0));
        const partners = eligible.filter((p) => p.mailbox_id !== sender.mailbox_id && domainOf(p.mailbox_email) !== domainOf(sender.mailbox_email));
        let idx = Math.floor(Math.random() * Math.max(1, partners.length));
        let guard = 0;
        while (toCreate > 0 && partners.length && guard++ < 200) {
          const partner = partners[idx++ % partners.length];
          if (recentPairs.has(sender.mailbox_id + ">" + partner.mailbox_id) && guard < 100) continue;
          const id = uid();
          const token = await signToken(id, env.SESSION_SECRET);
          await run(env, `INSERT INTO warmup_tasks (id, org_id, to_org_id, pool_id, from_mailbox_id, to_mailbox_id, task_date, status, token, subject, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
            id, orgId, partner.org_id || orgId, pool.id, sender.mailbox_id, partner.mailbox_id, date, "queued", token,
            WARMUP_SUBJECTS[Math.floor(Math.random() * WARMUP_SUBJECTS.length)], nowISO());
          recentPairs.add(sender.mailbox_id + ">" + partner.mailbox_id);
          created++; toCreate--;
        }
      }
    }
    return created;
  }
  async function generateAllWarmup(env, orgId = null, poolId = null) {
    if (!env.SESSION_SECRET) throw new Error("SESSION_SECRET is not configured");
    let orgCreated = 0;
    if (orgId) orgCreated = await generateOrgWarmupTasks(env, orgId, poolId);
    else {
      const orgs = await all(env, `SELECT DISTINCT org_id FROM warmup_pools`);
      for (const o of orgs) orgCreated += await generateOrgWarmupTasks(env, o.org_id);
    }
    const pool = await generatePoolTasks(env, { all, one, run, uid, nowISO, today, signToken: (id) => signToken(id, env.SESSION_SECRET) });
    // Backfill recipient org for pool tasks (privacy: only ids, no content).
    await run(env, `UPDATE warmup_tasks SET to_org_id=(SELECT org_id FROM mailboxes WHERE mailboxes.id=warmup_tasks.to_mailbox_id) WHERE to_org_id IS NULL`);
    return { created: orgCreated + (pool.created || 0), org_created: orgCreated, pool };
  }
  const convoCache = new Map();
  async function warmupConversation(env, orgId) {
    const key = orgId + ":" + new Date().toISOString().slice(0, 13);
    if (!convoCache.has(key)) {
      const orgCfg = await orgSettings(env, orgId);
      convoCache.set(key, await generateWarmupConversation(env, {}, { openaiKey: orgCfg.openai_api_key, model: orgCfg.ai_model }));
      if (convoCache.size > 50) convoCache.clear();
    }
    return convoCache.get(key);
  }
  async function processWarmupTasks(env, limit = 50) {
    // Global-pool tasks (pool_id NULL) first: cross-customer exchange is the
    // point of the pool; per-org pool tasks drain over subsequent cron runs.
    const due = await all(env, `SELECT * FROM warmup_tasks WHERE status='queued' AND task_date<=? ORDER BY pool_id IS NOT NULL, created_at LIMIT ?`, today(), limit);
    let sent = 0, simulated = 0, failed = 0;
    for (const task of due) {
      const claim = await run(env, `UPDATE warmup_tasks SET status='sending' WHERE id=? AND status='queued'`, task.id);
      if (!claim.meta?.changes) continue;
      const from = await one(env, `SELECT * FROM mailboxes WHERE id=?`, task.from_mailbox_id);
      const to = await one(env, `SELECT * FROM mailboxes WHERE id=?`, task.to_mailbox_id);
      if (!from || !to || from.status === "quarantined") {
        await run(env, `UPDATE warmup_tasks SET status='failed', error='Mailbox unavailable' WHERE id=?`, task.id);
        failed++; continue;
      }
      if (await findBlock(one, env, from.org_id, to.email)) {
        await run(env, `UPDATE warmup_tasks SET status='cancelled', error='blocked' WHERE id=?`, task.id);
        continue;
      }
      const convo = await warmupConversation(env, from.org_id);
      const opening = convo.turns?.[0] || "Hi, hope your week is going well. Let me know when you have a moment to catch up.";
      const body = opening + `\n\nref: ${task.token}`;
      let bodyKey = null;
      if (blobBackend(env)) { try { bodyKey = (await putBody(env, from.org_id, task.id, body)).key; } catch {} }
      const creds = await transportCreds(env, from);
      const result = await sendMessage(env, from, creds, {
        from: { email: from.email, name: from.display_name || "" }, to: to.email,
        subject: task.subject || convo.subject || "Checking in", text: body, html: textToHtml(body),
        message_id: `<${task.id}@${domainOf(from.email) || "warmbly"}>`,
        headers: { "X-Warmbly-Token": task.token },
      });
      await persistRefreshedTokens(env, from, result);
      if (result.ok) {
        const status = result.simulated ? "simulated_sent" : "sent";
        await run(env, `UPDATE warmup_tasks SET status=?, sent_at=?, provider_message_id=?, body_key=?, error=NULL WHERE id=?`,
          status, nowISO(), result.provider_message_id || null, bodyKey, task.id);
        await run(env, `UPDATE mailboxes SET sends_total=sends_total+1, updated_at=? WHERE id=?`, nowISO(), from.id);
        if (result.simulated) simulated++; else sent++;
        if (!result.simulated) await emit(env, from.org_id, "warmup_activity", { task_id: task.id, status });
      } else {
        await run(env, `UPDATE warmup_tasks SET status='failed', error=? WHERE id=?`, String(result.error || "Send failed").slice(0, 500), task.id);
        if (result.bounce) {
          await run(env, `UPDATE mailboxes SET bounces=bounces+1, updated_at=? WHERE id=?`, nowISO(), from.id);
          await maybeQuarantine(env, from.id);
        }
        failed++;
      }
    }
    return { sent, simulated, failed };
  }

  // ---------- inbox sync: replies, bounces, warmup verification, rescue ----------
  function extractWarmupToken(msg) {
    const header = msg.headers?.["x-warmbly-token"] || msg.headers?.["X-Warmbly-Token"];
    if (header) return String(header).trim();
    const m = String(msg.text || "").match(/ref:\s*([0-9a-f-]{36}\.[A-Za-z0-9_-]+)/i);
    return m ? m[1] : null;
  }
  async function verifyWarmupTask(env, task, { rescued = false, via = "sync" } = {}) {
    if (["verified", "replied", "rescued"].includes(task.status)) return task.status;
    const status = rescued ? "rescued" : "verified";
    await run(env, `UPDATE warmup_tasks SET status=?, verified_at=? WHERE id=?`, status, nowISO(), task.id);
    await logActivity(env, task.to_org_id || task.org_id, "warmup_verified", "warmup_task", task.id,
      `Verified via ${via}${rescued ? ", rescued from spam" : ""}`);
    await emit(env, task.org_id, "warmup_activity", { task_id: task.id, status });
    if (task.to_org_id && task.to_org_id !== task.org_id) await emit(env, task.to_org_id, "warmup_activity", { task_id: task.id, status });
    // Reply so the thread looks two-sided, through the recipient's transport.
    const recipient = await one(env, `SELECT * FROM mailboxes WHERE id=?`, task.to_mailbox_id);
    const sender = await one(env, `SELECT * FROM mailboxes WHERE id=?`, task.from_mailbox_id);
    if (recipient && sender && recipient.status !== "quarantined" && !task.reply_status
      && !(await findBlock(one, env, recipient.org_id, sender.email))) {
      const convo = await warmupConversation(env, recipient.org_id);
      const replyText = (convo.turns?.[1] || "Thanks for the note, appreciate it. Let us catch up properly soon.") + `\n\nref: ${task.token}`;
      const creds = await transportCreds(env, recipient);
      const result = await sendMessage(env, recipient, creds, {
        from: { email: recipient.email, name: recipient.display_name || "" }, to: sender.email,
        subject: "Re: " + (task.subject || "Checking in"), text: replyText, html: textToHtml(replyText),
        message_id: `<${task.id}-reply@${domainOf(recipient.email) || "warmbly"}>`,
        headers: { "X-Warmbly-Token": task.token },
      });
      await persistRefreshedTokens(env, recipient, result);
      if (result.ok) {
        await run(env, `UPDATE warmup_tasks SET status='replied', reply_status=? WHERE id=?`, result.simulated ? "simulated" : "sent", task.id);
        return "replied";
      }
    }
    return status;
  }
  async function processSyncedMessage(env, mailbox, msg, creds) {
    const orgId = mailbox.org_id;
    // Warmup traffic first: verify token, rescue from spam, reply.
    const token = extractWarmupToken(msg);
    if (token && env.SESSION_SECRET) {
      const taskId = await verifyToken(token, env.SESSION_SECRET);
      if (taskId) {
        const task = await one(env, `SELECT * FROM warmup_tasks WHERE id=?`, taskId);
        if (task && task.to_mailbox_id === mailbox.id) {
          let rescued = false;
          if (msg.is_spam) {
            const rescue = await rescueFromSpam(env, mailbox, creds, msg);
            await persistRefreshedTokens(env, mailbox, rescue);
            rescued = !!rescue.ok;
          }
          const status = await verifyWarmupTask(env, task, { rescued, via: "inbox sync" });
          return { kind: "warmup", status, rescued };
        }
      }
    }
    // Dedupe on provider id / message id.
    if (msg.provider_id) {
      const dupe = await one(env, `SELECT id FROM inbox_messages WHERE mailbox_id=? AND provider_id=?`, mailbox.id, msg.provider_id);
      if (dupe) return { kind: "duplicate" };
    }
    const orgCfg = await orgSettings(env, orgId);
    const classified = await classifyReply(env, { subject: msg.subject || "", body: msg.text || "" },
      { openaiKey: orgCfg.openai_api_key, model: orgCfg.ai_model });
    let classification = classified.classification;
    if (classification === "unsubscribe") classification = "not_interested";
    // Match to a campaign send: In-Reply-To, then sender contact.
    let send = null;
    if (msg.in_reply_to) {
      const ref = String(msg.in_reply_to).replace(/[<>]/g, "");
      send = await one(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND (message_id LIKE ? OR provider_message_id=?) ORDER BY sent_at DESC LIMIT 1`,
        orgId, `%${ref}%`, ref);
    }
    const contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, (msg.from_email || "").toLowerCase());
    if (!send && contact) {
      send = await one(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND contact_id=? AND status IN ('sent','simulated_sent') ORDER BY sent_at DESC LIMIT 1`, orgId, contact.id);
    }
    const id = uid();
    let bodyKey = null, bodyHash = null, bodySize = null, storedBody = msg.text || "";
    if (blobBackend(env) && storedBody) {
      try {
        const put = await putBody(env, orgId, id, storedBody);
        bodyKey = put.key; bodyHash = put.hash; bodySize = put.size; storedBody = null;
      } catch (e) { console.error("body blob", e); }
    }
    await run(env, `INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email, from_name, subject, body, body_key, body_hash, body_size, classification, is_read, direction, received_at, created_at, provider_id, provider_folder, message_id, in_reply_to)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, mailbox.id, contact?.id || send?.contact_id || null, send?.campaign_id || null,
      (msg.from_email || "").toLowerCase(), msg.from_name || null, msg.subject || "", storedBody, bodyKey, bodyHash, bodySize,
      classification, msg.is_spam ? 1 : 0, "inbound", msg.received_at || nowISO(), nowISO(),
      msg.provider_id || null, msg.folder || null, msg.message_id || null, msg.in_reply_to || null);
    const isBounce = classification === "bounce";
    if (send) {
      await run(env, `INSERT INTO tracking_events (id, org_id, send_id, contact_id, campaign_id, event_type, created_at) VALUES (?,?,?,?,?,?,?)`,
        uid(), orgId, send.id, send.contact_id, send.campaign_id, isBounce ? "bounce" : "reply", nowISO());
    }
    if (contact && (classification !== "out_of_office")) {
      // A real reply (or bounce/unsubscribe) stops the sequence for this contact.
      await cancelPendingForContact(env, { run }, { orgId, contactId: contact.id, campaignId: send?.campaign_id || null, reason: classification });
    }
    if (isBounce && contact) {
      await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
        uid(), orgId, contact.email.toLowerCase(), "bounce", "inbox_sync", nowISO());
      await run(env, `UPDATE mailboxes SET bounces=bounces+1, updated_at=? WHERE id=?`, nowISO(), mailbox.id);
      await runAutomations(env, orgId, "bounce", { email: contact.email, contact_id: contact.id });
      await notifyIntegrations(env, orgId, "bounce", { email: contact.email, campaign_id: send?.campaign_id || null });
      await maybeQuarantine(env, mailbox.id);
    } else {
      await logActivity(env, orgId, "reply_received", "inbox_message", id, `${msg.from_email} — ${classification}`);
      await runAutomations(env, orgId, "reply_classified", { classification, contact_id: contact?.id || null, email: msg.from_email, detail: msg.subject });
      await notifyIntegrations(env, orgId, "reply_received", { message_id: id, from_email: msg.from_email, classification, subject: msg.subject });
    }
    await emit(env, orgId, "inbox_message", { message_id: id, from_email: msg.from_email, classification, subject: msg.subject });
    return { kind: isBounce ? "bounce" : "reply", classification, message_id: id };
  }
  async function syncOneMailbox(env, mailbox) {
    if (mailbox.transport === "simulated") {
      // Simulated delivery: warmup tasks addressed here verify + reply in-sim.
      const pending = await all(env, `SELECT * FROM warmup_tasks WHERE to_mailbox_id=? AND status='simulated_sent'`, mailbox.id);
      let verified = 0;
      for (const task of pending) { await verifyWarmupTask(env, task, { via: "simulated delivery" }); verified++; }
      await run(env, `UPDATE mailboxes SET last_synced_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), mailbox.id);
      return { ok: true, transport: "simulated", fetched: pending.length, new_messages: 0, replies: 0, bounces: 0, warmup_verified: verified, rescued: 0 };
    }
    const creds = await transportCreds(env, mailbox);
    const result = await syncMailbox(env, mailbox, creds, mailbox.sync_cursor || null);
    await persistRefreshedTokens(env, mailbox, result);
    if (!result.ok) {
      await run(env, `UPDATE mailboxes SET last_error=?, updated_at=? WHERE id=?`, String(result.error || "Sync failed").slice(0, 500), nowISO(), mailbox.id);
      return { ok: false, transport: mailbox.transport, error: result.error || "Sync failed", fetched: 0, new_messages: 0, replies: 0, bounces: 0, warmup_verified: 0, rescued: 0 };
    }
    const counts = { fetched: result.messages?.length || 0, new_messages: 0, replies: 0, bounces: 0, warmup_verified: 0, rescued: 0 };
    for (const msg of result.messages || []) {
      try {
        const outcome = await processSyncedMessage(env, mailbox, msg, creds);
        if (outcome.kind === "warmup") { counts.warmup_verified++; if (outcome.rescued) counts.rescued++; }
        else if (outcome.kind === "reply") { counts.new_messages++; counts.replies++; }
        else if (outcome.kind === "bounce") { counts.new_messages++; counts.bounces++; }
      } catch (e) { console.error("sync message", e); }
    }
    await run(env, `UPDATE mailboxes SET sync_cursor=?, last_synced_at=?, last_error=NULL, updated_at=? WHERE id=?`,
      result.cursor || mailbox.sync_cursor || null, nowISO(), nowISO(), mailbox.id);
    return { ok: true, transport: mailbox.transport, ...counts };
  }
  async function testOneMailbox(env, mailbox) {
    const creds = await transportCreds(env, mailbox);
    const result = await testConnection(env, mailbox, creds);
    await persistRefreshedTokens(env, mailbox, result);
    await run(env, `UPDATE mailboxes SET last_test_at=?, last_test_ok=?, last_error=?, status=CASE WHEN ? THEN (CASE WHEN status='quarantined' THEN status ELSE 'connected' END) ELSE status END, updated_at=? WHERE id=?`,
      nowISO(), result.ok ? 1 : 0, result.ok ? null : String(result.checks?.find((c) => !c.ok)?.detail || "Connection test failed").slice(0, 500),
      result.ok ? 1 : 0, nowISO(), mailbox.id);
    await emit(env, mailbox.org_id, "mailbox_health", { mailbox_id: mailbox.id, test_ok: !!result.ok });
    return result;
  }

  // ---------- public routes: signup, invite accept, billing webhook, OAuth ----------
  async function issueToken(env, user) {
    return signJWT({ sub: user.id, org_id: user.org_id, email: user.email, role: user.role,
      exp: Math.floor(Date.now() / 1000) + 7 * 86400 }, env.SESSION_SECRET);
  }
  async function handlePublic(req, env, url, seg) {
    const method = req.method;
    if (seg[0] === "api" && seg[1] === "auth" && seg[2] === "signup" && method === "POST") {
      if (!env.SESSION_SECRET) return fail("Server is not configured: SESSION_SECRET is missing", 503);
      const { email, password, name, org_name } = await bodyJSON(req);
      if (!isEmail(email || "")) return fail("A valid email address is required");
      if (!password || String(password).length < 8) return fail("Password must be at least 8 characters");
      const cleanEmail = String(email).trim().toLowerCase();
      const existing = await one(env, `SELECT id FROM users WHERE email=?`, cleanEmail);
      if (existing) return fail("An account with that email already exists. Sign in instead.", 409);
      const checkedName = validateWorkspaceName(org_name || "My Workspace");
      if (!checkedName.ok) return fail(checkedName.error);
      const orgId = uid(), userId = uid();
      await run(env, `INSERT INTO organizations (id, name, plan, plan_status, created_at) VALUES (?,?,?,?,?)`,
        orgId, checkedName.name, DEFAULT_PLAN, "active", nowISO());
      await run(env, `INSERT INTO users (id, org_id, email, name, password_hash, role, created_at) VALUES (?,?,?,?,?,?,?)`,
        userId, orgId, cleanEmail, name || "Owner", await hashPassword(password), "owner", nowISO());
      await ensureMembership(env, deps, userId, orgId, "owner");
      await run(env, `UPDATE users SET active_org_id=? WHERE id=?`, orgId, userId).catch(() => {});
      const seed = await seedWorkspace(env, orgId, name);
      const user = presentProfile({ id: userId, email: cleanEmail, name: name || "Owner", org_id: orgId },
        { id: orgId, name: checkedName.name }, "owner");
      return json({ token: await issueToken(env, user), user, seed }, 201);
    }
    if (seg[0] === "api" && seg[1] === "auth" && seg[2] === "accept-invite" && method === "POST") {
      if (!env.SESSION_SECRET) return fail("Server is not configured: SESSION_SECRET is missing", 503);
      const { token, email, password, name } = await bodyJSON(req);
      if (!token) return fail("Invite token is required");
      if (!password || String(password).length < 8) return fail("Password must be at least 8 characters");
      const invite = await one(env, `SELECT i.*, o.name AS org_name FROM invites i JOIN organizations o ON o.id=i.org_id WHERE i.token_hash=?`,
        await sha256Hex(String(token)));
      if (!invite || invite.accepted_at) return fail("This invite is no longer valid", 410);
      if (invite.expires_at < nowISO()) return fail("This invite has expired. Ask for a new one.", 410);
      const cleanEmail = String(email || invite.email).trim().toLowerCase();
      if (cleanEmail !== invite.email.toLowerCase()) return fail("This invite was issued to " + invite.email);
      const existing = await one(env, `SELECT * FROM users WHERE email=?`, cleanEmail);
      if (existing) {
        // One login, many workspaces: an existing account joins this
        // workspace as an added membership after proving its password.
        if (!(await verifyPassword(password, existing.password_hash)))
          return fail("That email already has an account. Enter its current password to join this workspace.", 401);
        const rank = { client: 1, member: 2, admin: 3, owner: 4 };
        const current = await one(env,
          `SELECT role FROM workspace_memberships WHERE user_id=? AND org_id=?`, existing.id, invite.org_id).catch(() => null);
        const homeRole = existing.org_id === invite.org_id ? existing.role : null;
        const finalRole = [current?.role, homeRole, invite.role]
          .filter(Boolean).sort((x, y) => (rank[y] || 0) - (rank[x] || 0))[0] || invite.role;
        await ensureMembership(env, deps, existing.id, invite.org_id, finalRole);
        await run(env, `UPDATE users SET active_org_id=? WHERE id=?`, invite.org_id, existing.id).catch(() => {});
        await run(env, `UPDATE invites SET accepted_at=? WHERE id=?`, nowISO(), invite.id);
        await logActivity(env, invite.org_id, "member_joined", "user", existing.id, cleanEmail + " joined as " + finalRole);
        const joined = presentProfile(existing, { id: invite.org_id, name: invite.org_name }, finalRole);
        return json({ token: await issueToken(env, joined), user: joined, joined_existing_account: true }, 201);
      }
      const userId = uid();
      await run(env, `INSERT INTO users (id, org_id, email, name, password_hash, role, created_at) VALUES (?,?,?,?,?,?,?)`,
        userId, invite.org_id, cleanEmail, name || cleanEmail.split("@")[0], await hashPassword(password), invite.role, nowISO());
      await ensureMembership(env, deps, userId, invite.org_id, invite.role);
      await run(env, `UPDATE users SET active_org_id=? WHERE id=?`, invite.org_id, userId).catch(() => {});
      await run(env, `UPDATE invites SET accepted_at=? WHERE id=?`, nowISO(), invite.id);
      await logActivity(env, invite.org_id, "member_joined", "user", userId, cleanEmail + " joined as " + invite.role);
      const user = presentProfile({ id: userId, email: cleanEmail, name: name || cleanEmail.split("@")[0], org_id: invite.org_id },
        { id: invite.org_id, name: invite.org_name }, invite.role);
      return json({ token: await issueToken(env, user), user }, 201);
    }
    if (seg[0] === "api" && seg[1] === "billing" && seg[2] === "webhook" && method === "POST") {
      const inst = await instanceSettings(env);
      if (!inst.stripe_webhook_secret) return fail("Billing webhook is not configured", 503);
      const payload = await req.text();
      const valid = await verifyStripeSignature(payload, req.headers.get("stripe-signature") || "", inst.stripe_webhook_secret);
      if (!valid) return fail("Invalid webhook signature", 400);
      let event;
      try { event = JSON.parse(payload); } catch { return fail("Invalid payload", 400); }
      const sub = subscriptionFromEvent(event);
      if (sub?.org_id) {
        const org = await one(env, `SELECT id FROM organizations WHERE id=?`, sub.org_id);
        if (org) {
          const sets = [], vals = [];
          if (sub.plan && PLANS[sub.plan]) { sets.push("plan=?"); vals.push(sub.plan); }
          if (sub.status) { sets.push("plan_status=?"); vals.push(sub.status); }
          if (sub.stripe_customer_id) { sets.push("stripe_customer_id=?"); vals.push(sub.stripe_customer_id); }
          if (sub.stripe_subscription_id) { sets.push("stripe_subscription_id=?"); vals.push(sub.stripe_subscription_id); }
          if (sub.current_period_end) { sets.push("current_period_end=?"); vals.push(sub.current_period_end); }
          if (sets.length) { vals.push(sub.org_id); await run(env, `UPDATE organizations SET ${sets.join(",")} WHERE id=?`, ...vals); }
          await logActivity(env, sub.org_id, "billing_updated", "organization", sub.org_id,
            `${event.type}: plan ${sub.plan || "unchanged"}, status ${sub.status || "unchanged"}`);
          await emit(env, sub.org_id, "billing_changed", { plan: sub.plan, status: sub.status });
        }
      }
      return json({ received: true, type: event.type });
    }

    if (seg[0] === "oauth" && seg[1] === "admin-consent-callback" && method === "GET") {
      const back = (params) => Response.redirect(`${appUrl(env, req)}/?${new URLSearchParams(params)}`, 302);
      const consentError = url.searchParams.get("error");
      if (consentError) return back({ connected: "error", message: "Microsoft admin consent was not granted: " + consentError });
      const tenant = url.searchParams.get("tenant") || "";
      if (tenant) {
        await run(env, `INSERT INTO instance_settings (key, value_encrypted, value_plain, updated_at) VALUES ('microsoft_tenant_id', NULL, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_plain=excluded.value_plain, updated_at=excluded.updated_at`,
          tenant, nowISO()).catch(() => {});
      }
      return back({ connected: "microsoft-admin-consent", tenant });
    }
    if (seg[0] === "oauth" && seg[1] === "callback" && method === "GET") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const oauthError = url.searchParams.get("error");
      const back = (params) => Response.redirect(`${appUrl(env, req)}/?${new URLSearchParams(params)}`, 302);
      if (oauthError) {
        if (state) {
          const pending = await one(env, `SELECT * FROM oauth_states WHERE state=?`, state).catch(() => null);
          if (pending) {
            await run(env, `DELETE FROM oauth_states WHERE state=?`, state).catch(() => {});
            await run(env, `UPDATE oauth_import_queue SET status='failed', error=?, updated_at=? WHERE org_id=? AND mailbox_id=?`,
              ("Sign-in was not completed: " + oauthError).slice(0, 300), nowISO(), pending.org_id, pending.mailbox_id).catch(() => {});
            return back({ connected: "error", message: oauthError, oauth_queue: pending.provider === "gmail" ? "google" : "microsoft" });
          }
        }
        return back({ connected: "error", message: oauthError });
      }
      if (!code || !state) return back({ connected: "error", message: "Missing authorization code" });
      const row = await one(env, `SELECT * FROM oauth_states WHERE state=?`, state);
      if (!row || row.expires_at < nowISO()) return back({ connected: "error", message: "Connection link expired. Try again from Mailboxes." });
      await run(env, `DELETE FROM oauth_states WHERE state=?`, state);
      const mailbox = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, row.mailbox_id, row.org_id);
      if (!mailbox) return back({ connected: "error", message: "Mailbox not found" });
      const inst = await instanceSettings(env);
      const isGmail = row.provider === "gmail";
      const exchanged = await exchangeOAuthCode(row.provider, {
        client_id: isGmail ? inst.google_client_id : inst.microsoft_client_id,
        client_secret: isGmail ? inst.google_client_secret : inst.microsoft_client_secret,
        code, redirect_uri: `${appUrl(env, req)}/oauth/callback`,
      });
      if (!exchanged.ok) return back({ connected: "error", message: exchanged.error || "Token exchange failed" });
      const creds = await mailboxCreds(env, mailbox);
      creds.access_token = exchanged.access_token;
      if (exchanged.refresh_token) creds.refresh_token = exchanged.refresh_token;
      creds.token_expiry = exchanged.token_expiry;
      if (exchanged.email) creds.oauth_email = exchanged.email;
      await saveMailboxCreds(env, mailbox.id, creds);
      await run(env, `UPDATE mailboxes SET transport=?, oauth_provider=?, status='connected', last_error=NULL, sync_cursor=NULL, updated_at=? WHERE id=?`,
        isGmail ? "gmail_api" : "microsoft_graph", row.provider, nowISO(), mailbox.id);
      await logActivity(env, row.org_id, "mailbox_connected", "mailbox", mailbox.id,
        `${mailbox.email} connected via ${isGmail ? "Gmail API" : "Microsoft Graph"}${exchanged.email ? " (" + exchanged.email + ")" : ""}`);
      const fresh = await one(env, `SELECT * FROM mailboxes WHERE id=?`, mailbox.id);
      let testOk = null;
      try { const tested = await testOneMailbox(env, fresh); testOk = !!tested?.ok; } catch {}
      // Guided bulk OAuth queue: mark this account done, start warmup, and
      // send the user back to the queue so the next account can sign in.
      const queued = await one(env, `SELECT id FROM oauth_import_queue WHERE org_id=? AND mailbox_id=?`,
        row.org_id, mailbox.id).catch(() => null);
      if (queued) {
        await run(env, `UPDATE mailboxes SET warmup_enabled=1, updated_at=? WHERE id=?`, nowISO(), mailbox.id).catch(() => {});
        await run(env, `UPDATE oauth_import_queue SET status=?, error=?, updated_at=? WHERE id=?`,
          testOk === false ? "failed" : "connected",
          testOk === false ? "Connected, but the connection test failed. Retry from the queue." : null,
          nowISO(), queued.id).catch(() => {});
        return back({ connected: row.provider, mailbox: mailbox.email,
          oauth_queue: isGmail ? "google" : "microsoft" });
      }
      return back({ connected: row.provider, mailbox: mailbox.email });
    }
    return null;
  }

  // ---------- authenticated v2 routes (null = fall through to v1 handler) ----------
  async function handleAuthed(req, env, url, seg, auth) {
    const method = req.method;
    const orgId = auth.org_id;
    const isAdmin = ["owner", "admin"].includes(auth.role || "") || auth.via === "api_key";
    const adminOnly = () => isAdmin ? null : fail("Workspace owner or admin access is required", 403);

    // Plan-limit gates on v1 create routes (no body read; fall through if ok).
    if (method === "POST" && seg[1] === "mailboxes" && !seg[2]) {
      const limit = await enforceLimit(env, orgId, "mailboxes");
      if (!limit.ok) return fail(`Mailbox limit reached for the ${limit.plan} plan (${limit.limit}). Upgrade in Settings > Billing.`, 402);
      return null;
    }
    if (method === "POST" && seg[1] === "contacts" && !seg[2]) {
      const limit = await enforceLimit(env, orgId, "contacts");
      if (!limit.ok) return fail(`Contact limit reached for the ${limit.plan} plan (${limit.limit}). Upgrade in Settings > Billing.`, 402);
      return null;
    }

    if (seg[1] === "auth" && seg[2] === "change-password" && method === "POST") {
      const { current_password, new_password } = await bodyJSON(req);
      if (!auth.user_id) return fail("Sign in with your account to change your password", 403);
      if (!new_password || String(new_password).length < 8) return fail("New password must be at least 8 characters");
      const user = await one(env, `SELECT * FROM users WHERE id=?`, auth.user_id);
      if (!user || !(await verifyPassword(current_password || "", user.password_hash))) return fail("Current password is incorrect", 401);
      await run(env, `UPDATE users SET password_hash=? WHERE id=?`, await hashPassword(new_password), auth.user_id);
      return json({ changed: true });
    }

    // Delete own workspace (owner, explicit confirm) — cascades all org data.
    // People who also belong to other workspaces keep their account (and
    // profile picture); only this workspace and its memberships go away.
    if (seg[1] === "workspace" && method === "DELETE") {
      if (auth.role !== "owner") return fail("Only the workspace owner can delete the workspace", 403);
      const { confirm } = await bodyJSON(req);
      if (confirm !== "DELETE") return fail('Send { "confirm": "DELETE" } to delete this workspace');
      const homeUsers = await all(env, `SELECT * FROM users WHERE org_id=?`, orgId).catch(() => []);
      for (const u of homeUsers) {
        const other = await one(env,
          `SELECT org_id, role FROM workspace_memberships WHERE user_id=? AND org_id<>? ORDER BY created_at ASC LIMIT 1`,
          u.id, orgId).catch(() => null);
        if (other) {
          await run(env, `UPDATE users SET org_id=?, role=?, active_org_id=? WHERE id=?`,
            other.org_id, other.role, other.org_id, u.id).catch(() => {});
        } else {
          if (u.avatar_key) await deleteBlob(env, u.avatar_key).catch(() => false);
          await run(env, `DELETE FROM users WHERE id=?`, u.id);
        }
      }
      try { await run(env, `DELETE FROM workspace_memberships WHERE org_id=?`, orgId); } catch {}
      try { await run(env, `UPDATE users SET active_org_id=org_id WHERE active_org_id=?`, orgId); } catch {}
      const tables = ["scheduled_sends","tracking_events","warmup_tasks","warmup_participants","warmup_pools",
        "inbox_messages","campaign_mailboxes","campaign_steps","campaigns","list_contacts","lists","contacts",
        "suppressions","deals","stages","pipelines","tasks","automations","api_keys","webhook_deliveries","webhooks",
        "attachments","invites","org_settings","activity","mailboxes","integration_syncs"];
      for (const table of tables) {
        try { await run(env, `DELETE FROM ${table} WHERE org_id=?`, orgId); } catch {}
      }
      try { await run(env, `DELETE FROM warmup_tasks WHERE to_org_id=?`, orgId); } catch {}
      if (env.BODIES?.list) {
        for (const prefix of [`body/${orgId}/`, `attachment/${orgId}/`, `step/${orgId}/`]) {
          try {
            const listed = await env.BODIES.list({ prefix });
            for (const key of listed.keys || []) await env.BODIES.delete(key.name);
          } catch {}
        }
      }
      await run(env, `DELETE FROM organizations WHERE id=?`, orgId);
      return json({ deleted: true, org_id: orgId });
    }

    // Members + invites. A member is anyone whose home workspace this is
    // or who holds a membership here; roles are per-workspace.
    if (seg[1] === "members") {
      const presentMember = (m) => ({ id: m.id, email: m.email, name: m.name || null,
        role: m.member_role || m.role, created_at: m.created_at,
        avatar_url: avatarUrlFor(m), has_avatar: !!m.avatar_key,
        initials: initialsFor(m.name, m.email), is_current_user: m.id === auth.user_id });
      const memberRows = async () => {
        try {
          return await all(env,
            `SELECT u.*, COALESCE(m.role, u.role) AS member_role
             FROM users u LEFT JOIN workspace_memberships m ON m.user_id=u.id AND m.org_id=?
             WHERE u.org_id=? OR m.id IS NOT NULL
             ORDER BY COALESCE(m.created_at, u.created_at) ASC`, orgId, orgId);
        } catch {
          return all(env, `SELECT *, role AS member_role FROM users WHERE org_id=? ORDER BY created_at`, orgId);
        }
      };
      const findMember = async (userId) => (await memberRows()).find((m) => m.id === userId) || null;
      const ownerCount = async () => {
        try {
          const row = await one(env,
            `SELECT COUNT(*) AS n FROM (
               SELECT user_id AS id FROM workspace_memberships WHERE org_id=? AND role='owner'
               UNION SELECT id FROM users WHERE org_id=? AND role='owner')`, orgId, orgId);
          return row?.n || 0;
        } catch {
          return (await one(env, `SELECT COUNT(*) AS n FROM users WHERE org_id=? AND role='owner'`, orgId))?.n || 0;
        }
      };
      if (!seg[2] && method === "GET") {
        return json((await memberRows()).map(presentMember));
      }
      if (seg[2] === "invites" && method === "GET") {
        return json(await all(env, `SELECT id, email, role, expires_at, accepted_at, created_at FROM invites WHERE org_id=? ORDER BY created_at DESC`, orgId));
      }
      if (seg[2] === "invite" && method === "POST") {
        const gate = adminOnly(); if (gate) return gate;
        const { email, role } = await bodyJSON(req);
        if (!isEmail(email || "")) return fail("A valid email address is required");
        const cleanRole = ["owner", "admin", "member"].includes(role) ? role : "member";
        if (cleanRole === "owner" && auth.role !== "owner") return fail("Only the workspace owner can invite another owner", 403);
        const existing = await one(env, `SELECT * FROM users WHERE email=?`, String(email).trim().toLowerCase());
        if (existing && await findMember(existing.id))
          return fail("That person is already a member of this workspace", 409);
        const token = b64url(crypto.getRandomValues(new Uint8Array(24)));
        const id = uid();
        const expires = new Date(Date.now() + 7 * 86400000).toISOString();
        await run(env, `INSERT INTO invites (id, org_id, email, role, token_hash, invited_by, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?)`,
          id, orgId, String(email).trim().toLowerCase(), cleanRole, await sha256Hex(token), auth.user_id || null, expires, nowISO());
        await logActivity(env, orgId, "member_invited", "invite", id, `${email} as ${cleanRole}`);
        return json({ invite: { id, email: String(email).trim().toLowerCase(), role: cleanRole, token, expires_at: expires,
          existing_account: !!existing,
          accept_url: `${appUrl(env, req)}/?invite=${token}` } }, 201);
      }
      if (seg[2] && method === "PATCH") {
        const gate = adminOnly(); if (gate) return gate;
        const { role } = await bodyJSON(req);
        if (!["owner", "admin", "member"].includes(role)) return fail("Role must be owner, admin or member");
        const member = await findMember(seg[2]);
        if (!member) return fail("Member not found", 404);
        if ((member.member_role || member.role) === "owner" && role !== "owner" && (await ownerCount()) <= 1)
          return fail("A workspace needs at least one owner");
        await ensureMembership(env, deps, member.id, orgId, role);
        if (member.org_id === orgId) await run(env, `UPDATE users SET role=? WHERE id=?`, role, member.id);
        return json(presentMember(await findMember(seg[2])));
      }
      if (seg[2] && method === "DELETE") {
        const gate = adminOnly(); if (gate) return gate;
        if (seg[2] === auth.user_id) return fail("You cannot remove yourself");
        const member = await findMember(seg[2]);
        if (!member) return fail("Member not found", 404);
        if ((member.member_role || member.role) === "owner" && (await ownerCount()) <= 1)
          return fail("A workspace needs at least one owner");
        try { await run(env, `DELETE FROM workspace_memberships WHERE user_id=? AND org_id=?`, member.id, orgId); } catch {}
        if (member.org_id === orgId) {
          const other = await one(env,
            `SELECT org_id, role FROM workspace_memberships WHERE user_id=? AND org_id<>? ORDER BY created_at ASC LIMIT 1`,
            member.id, orgId).catch(() => null);
          if (other) {
            await run(env, `UPDATE users SET org_id=?, role=?, active_org_id=? WHERE id=?`,
              other.org_id, other.role, other.org_id, member.id).catch(() => {});
          } else {
            if (member.avatar_key) await deleteBlob(env, member.avatar_key).catch(() => false);
            await run(env, `DELETE FROM users WHERE id=?`, member.id);
          }
        } else if (member.active_org_id === orgId) {
          await run(env, `UPDATE users SET active_org_id=org_id WHERE id=?`, member.id).catch(() => {});
        }
        await logActivity(env, orgId, "member_removed", "user", seg[2], member.email);
        return json({ deleted: true });
      }
      return fail("Not found", 404);
    }

    // Settings (instance OAuth/Stripe + org integrations/AI)
    if (seg[1] === "settings") {
      if (!seg[2] && method === "GET") {
        const inst = await instanceSettings(env);
        const org = await orgSettings(env, orgId);
        return json({
          instance: { google_oauth_configured: !!(inst.google_client_id && inst.google_client_secret),
            microsoft_oauth_configured: !!(inst.microsoft_client_id && inst.microsoft_client_secret),
            stripe_configured: !!inst.stripe_secret_key, stripe_webhook_configured: !!inst.stripe_webhook_secret,
            google_client_id: inst.google_client_id || null, microsoft_client_id: inst.microsoft_client_id || null,
            stripe_price_starter: inst.stripe_price_starter || null, stripe_price_growth: inst.stripe_price_growth || null,
            stripe_price_scale: inst.stripe_price_scale || null,
            can_manage_instance: await isInstanceAdmin(env, auth), oauth_redirect_uri: `${appUrl(env, req)}/oauth/callback` },
          org: { slack_configured: !!org.slack_webhook_url, hubspot_configured: !!org.hubspot_token,
            pipedrive_configured: !!org.pipedrive_token, openai_configured: !!org.openai_api_key, ai_model: org.ai_model || null },
          ai: { workers_ai: !!env.AI, model: org.ai_model || env.AI_MODEL || DEFAULT_AI_MODEL },
          storage: { backend: blobBackend(env) || "d1" },
          transport: { gmail_api: true, microsoft_graph: true, smtp_imap: true, simulated: true },
        });
      }
      if (seg[2] === "instance" && method === "PUT") {
        if (!(await isInstanceAdmin(env, auth))) return fail("Only the instance owner's workspace can change provider and billing credentials", 403);
        try { await putSettings(env, "instance_settings", null, INSTANCE_KEYS, await bodyJSON(req)); }
        catch (e) { return fail(String(e.message || e), 503); }
        await logActivity(env, orgId, "instance_settings_updated", "settings", null, "Provider/billing credentials updated");
        return json({ saved: true });
      }
      if (seg[2] === "org" && method === "PUT") {
        const gate = adminOnly(); if (gate) return gate;
        try { await putSettings(env, "org_settings", orgId, ORG_KEYS, await bodyJSON(req)); }
        catch (e) { return fail(String(e.message || e), 503); }
        return json({ saved: true });
      }
      if (seg[2] === "test" && seg[3] && method === "POST") {
        const gate = adminOnly(); if (gate) return gate;
        const provider = seg[3];
        const org = await orgSettings(env, orgId);
        const inst = await instanceSettings(env);
        const config = provider === "slack" ? { webhook_url: org.slack_webhook_url }
          : provider === "hubspot" ? { token: org.hubspot_token }
          : provider === "pipedrive" ? { token: org.pipedrive_token }
          : provider === "openai" ? { token: org.openai_api_key }
          : provider === "stripe" ? { secret_key: inst.stripe_secret_key } : null;
        if (!config) return fail("Unknown provider", 404);
        if (!Object.values(config)[0]) return json({ ok: false, detail: "Not configured yet. Paste the credential above and save first." });
        const result = await testIntegration(provider, config);
        await run(env, `INSERT INTO integration_syncs (id, org_id, provider, status, detail, created_at) VALUES (?,?,?,?,?,?)`,
          uid(), orgId, provider, result.ok ? "test_ok" : "test_failed", String(result.detail || "").slice(0, 500), nowISO());
        return json(result);
      }
      return fail("Not found", 404);
    }
    if (seg[1] === "integrations" && seg[2] === "sync" && seg[3] && method === "POST") {
      const gate = adminOnly(); if (gate) return gate;
      const provider = seg[3];
      const org = await orgSettings(env, orgId);
      const contacts = await all(env, `SELECT * FROM contacts WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgId);
      const deals = await all(env, `SELECT * FROM deals WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgId);
      let result;
      if (provider === "hubspot") {
        if (!org.hubspot_token) return fail("HubSpot is not configured. Paste a private-app token in Settings first.");
        result = await syncHubSpot(org.hubspot_token, { contacts, deals });
      } else if (provider === "pipedrive") {
        if (!org.pipedrive_token) return fail("Pipedrive is not configured. Paste an API token in Settings first.");
        result = await syncPipedrive(org.pipedrive_token, { contacts, deals });
      } else return fail("Unknown provider", 404);
      await run(env, `INSERT INTO integration_syncs (id, org_id, provider, status, detail, created_at) VALUES (?,?,?,?,?,?)`,
        uid(), orgId, provider, result.ok ? "synced" : "sync_failed",
        `${result.contacts_synced} contacts, ${result.deals_synced} deals${result.errors?.length ? "; errors: " + result.errors.slice(0, 3).join(" | ") : ""}`.slice(0, 500), nowISO());
      await logActivity(env, orgId, "integration_synced", "integration", provider,
        `${result.contacts_synced} contacts, ${result.deals_synced} deals`);
      return json(result);
    }

    // Billing
    if (seg[1] === "billing") {
      const org = await one(env, `SELECT * FROM organizations WHERE id=?`, orgId);
      if (!seg[2] && method === "GET") {
        const inst = await instanceSettings(env);
        const month = today().slice(0, 7);
        const usage = {
          mailboxes: (await one(env, `SELECT COUNT(*) AS n FROM mailboxes WHERE org_id=?`, orgId))?.n || 0,
          contacts: (await one(env, `SELECT COUNT(*) AS n FROM contacts WHERE org_id=?`, orgId))?.n || 0,
          sends_this_month: (await one(env, `SELECT COUNT(*) AS n FROM tracking_events WHERE org_id=? AND event_type='sent' AND substr(created_at,1,7)=?`, orgId, month))?.n || 0,
        };
        return json({ plan: org?.plan || DEFAULT_PLAN, status: org?.plan_status || "active",
          limits: planLimits(org?.plan), usage, plans: Object.values(PLANS),
          stripe_configured: !!inst.stripe_secret_key, current_period_end: org?.current_period_end || null,
          has_stripe_customer: !!org?.stripe_customer_id });
      }
      if (seg[2] === "checkout" && method === "POST") {
        const gate = adminOnly(); if (gate) return gate;
        const { plan } = await bodyJSON(req);
        if (!PLANS[plan]) return fail("Unknown plan");
        const inst = await instanceSettings(env);
        if (!inst.stripe_secret_key) return fail("Stripe is not configured. Paste the Stripe secret key in Settings > Billing first.", 503);
        const priceId = inst["stripe_price_" + plan];
        if (!priceId) return fail(`No Stripe price ID saved for the ${PLANS[plan].name} plan. Add it in Settings > Billing.`, 503);
        const result = await createCheckoutSession({ secretKey: inst.stripe_secret_key, priceId, orgId,
          orgName: org?.name, email: auth.email, plan,
          successUrl: `${appUrl(env, req)}/?billing=success`, cancelUrl: `${appUrl(env, req)}/?billing=cancelled` });
        if (!result.ok) return fail(result.error || "Stripe checkout failed", 502);
        return json({ url: result.url, id: result.id });
      }
      if (seg[2] === "portal" && method === "POST") {
        const gate = adminOnly(); if (gate) return gate;
        const inst = await instanceSettings(env);
        if (!inst.stripe_secret_key) return fail("Stripe is not configured yet.", 503);
        if (!org?.stripe_customer_id) return fail("No Stripe customer yet. Upgrade to a plan first.");
        const result = await createPortalSession({ secretKey: inst.stripe_secret_key,
          customerId: org.stripe_customer_id, returnUrl: `${appUrl(env, req)}/` });
        if (!result.ok) return fail(result.error || "Stripe portal failed", 502);
        return json({ url: result.url });
      }
      if (seg[2] === "plan" && method === "POST") {
        // Manual plan assignment (owner; e.g. comped workspaces).
        if (auth.role !== "owner" && !(await isInstanceAdmin(env, auth))) return fail("Workspace owner access is required", 403);
        const { plan } = await bodyJSON(req);
        if (!PLANS[plan]) return fail("Unknown plan");
        await run(env, `UPDATE organizations SET plan=?, plan_status='active' WHERE id=?`, plan, orgId);
        await logActivity(env, orgId, "plan_changed", "organization", orgId, "Plan set to " + plan);
        return json({ plan, limits: planLimits(plan) });
      }
      return fail("Not found", 404);
    }

    // AI tools
    if (seg[1] === "ai" && method === "POST") {
      const org = await orgSettings(env, orgId);
      const opts = { openaiKey: org.openai_api_key, model: org.ai_model };
      const data = await bodyJSON(req);
      if (seg[2] === "warmup-conversation") return json(await generateWarmupConversation(env, { topic: data.topic, persona: data.persona }, opts));
      if (seg[2] === "classify") return json(await classifyReply(env, { subject: data.subject, body: data.body }, opts));
      if (seg[2] === "sequence") return json(await generateSequence(env, { product: data.product, audience: data.audience, goal: data.goal, steps: clampInt(data.steps, 3, 1, 7) }, opts));
      if (seg[2] === "subject-lines") return json(await suggestSubjectLines(env, { context: data.context, count: clampInt(data.count, 8, 1, 20) }, opts));
      return fail("Not found", 404);
    }

    // Run due sends + warmup now (also runs on cron/queue).
    if (seg[1] === "engine" && seg[2] === "run" && method === "POST") {
      const sends = await processDueSends(env);
      const warmup = await processWarmupTasks(env);
      return json({ sends_processed: sends, warmup });
    }

    // Cross-customer warmup pool
    if (seg[1] === "pool") {
      if (!seg[2] && method === "GET") {
        const stats = await poolStats(env, { all, one, today });
        const enrolled = await all(env, `SELECT id AS mailbox_id, email, pool_tier AS tier, org_id, status, health_score FROM mailboxes WHERE pool_enrolled=1 ORDER BY email`);
        return json({ stats, tiers: POOL_TIERS,
          enrolled: enrolled.map((m) => ({ ...m, is_mine: m.org_id === orgId, org_id: m.org_id === orgId ? m.org_id : undefined })) });
      }
      if (seg[2] === "enroll" && method === "POST") {
        const { mailbox_id, tier } = await bodyJSON(req);
        const mb = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, mailbox_id, orgId);
        if (!mb) return fail("Mailbox not found", 404);
        if (mb.status === "quarantined") return fail("Quarantined mailboxes cannot join the pool until reviewed");
        const cleanTier = POOL_TIERS.includes(tier) ? tier : "regular";
        await run(env, `UPDATE mailboxes SET pool_enrolled=1, pool_tier=?, warmup_enabled=1, updated_at=? WHERE id=?`, cleanTier, nowISO(), mailbox_id);
        await logActivity(env, orgId, "pool_enrolled", "mailbox", mailbox_id, `${mb.email} joined the ${cleanTier} pool`);
        return json({ enrolled: true, mailbox_id, tier: cleanTier });
      }
      if (seg[2] === "unenroll" && method === "POST") {
        const { mailbox_id } = await bodyJSON(req);
        const mb = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, mailbox_id, orgId);
        if (!mb) return fail("Mailbox not found", 404);
        await run(env, `UPDATE mailboxes SET pool_enrolled=0, updated_at=? WHERE id=?`, nowISO(), mailbox_id);
        return json({ enrolled: false, mailbox_id });
      }
      if (seg[2] === "run" && method === "POST") {
        try {
          const generated = await generateAllWarmup(env, orgId);
          const processed = await processWarmupTasks(env);
          return json({ created: generated.created, pool: generated.pool, ...processed });
        } catch (e) { return fail(String(e.message || e), 503); }
      }
      return fail("Not found", 404);
    }

    // Mailbox transport actions
    if (seg[1] === "mailboxes" && seg[2] && seg[3]
        && !["oauth-queue", "import-csv", "import-retry", "oauth-admin-consent-url", "bulk", "fleet", "export.csv", "mx-check"].includes(seg[2])) {
      const mailbox = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, seg[2], orgId);
      if (!mailbox) return fail("Mailbox not found", 404);
      if (seg[3] === "test" && method === "POST") {
        const result = await testOneMailbox(env, mailbox);
        return json({ ok: !!result.ok, transport: mailbox.transport, checks: result.checks || [], profile: result.profile || null });
      }
      if (seg[3] === "sync" && method === "POST") {
        const result = await syncOneMailbox(env, mailbox);
        return json(result, result.ok ? 200 : 502);
      }
      if (seg[3] === "oauth-url" && method === "GET") {
        const provider = url.searchParams.get("provider") || (mailbox.provider === "microsoft" ? "microsoft" : "gmail");
        if (!["gmail", "microsoft"].includes(provider)) return fail("Provider must be gmail or microsoft");
        const inst = await instanceSettings(env);
        const clientId = provider === "gmail" ? inst.google_client_id : inst.microsoft_client_id;
        const clientSecret = provider === "gmail" ? inst.google_client_secret : inst.microsoft_client_secret;
        if (!clientId || !clientSecret) {
          return fail(`The ${provider === "gmail" ? "Google" : "Microsoft"} OAuth app is not configured. Paste its client ID and secret in Settings > Mailbox providers, or connect with an app password over SMTP/IMAP instead.`, 503);
        }
        const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
        await run(env, `INSERT INTO oauth_states (state, org_id, user_id, mailbox_id, provider, created_at, expires_at) VALUES (?,?,?,?,?,?,?)`,
          state, orgId, auth.user_id || null, mailbox.id, provider, nowISO(), new Date(Date.now() + 15 * 60000).toISOString());
        return json({ url: buildOAuthUrl(provider, { client_id: clientId, redirect_uri: `${appUrl(env, req)}/oauth/callback`,
          state, login_hint: mailbox.email }), provider });
      }
      if (seg[3] === "disconnect" && method === "POST") {
        await run(env, `UPDATE mailboxes SET credential_encrypted=NULL, transport='simulated', oauth_provider=NULL, sync_cursor=NULL, status='disconnected', pool_enrolled=0, updated_at=? WHERE id=?`, nowISO(), mailbox.id);
        await logActivity(env, orgId, "mailbox_disconnected", "mailbox", mailbox.id, mailbox.email);
        return json({ ok: true, transport: "simulated" });
      }
      return null;
    }

    // Campaign resume + step bodies in blob storage
    if (seg[1] === "campaigns" && seg[2] && seg[3] === "resume" && method === "POST") {
      const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, seg[2], orgId);
      if (!campaign) return fail("Campaign not found", 404);
      await run(env, `UPDATE campaigns SET status='active', updated_at=? WHERE id=? AND org_id=?`, nowISO(), seg[2], orgId);
      const resumed = await run(env, `UPDATE scheduled_sends SET status='queued', scheduled_at=MAX(scheduled_at, ?) WHERE campaign_id=? AND org_id=? AND status='paused'`, nowISO(), seg[2], orgId);
      await logActivity(env, orgId, "campaign_resumed", "campaign", seg[2], campaign.name);
      await emit(env, orgId, "campaign_resumed", { campaign_id: seg[2] });
      const queuedJob = await enqueueJob(env, { type: "process_sends", org_id: orgId, campaign_id: seg[2] });
      if (!queuedJob) await processDueSends(env);
      return json({ campaign_id: seg[2], status: "active", resumed: resumed.meta?.changes || 0 });
    }
    if (seg[1] === "campaigns" && seg[2] && seg[3] === "steps" && (method === "POST" || method === "PATCH" || method === "PUT")) {
      const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, seg[2], orgId);
      if (!campaign) return fail("Campaign not found", 404);
      const d = await bodyJSON(req);
      if (method === "POST") {
        if (!d.subject || !d.body) return fail("Subject and body are required");
        const max = await one(env, `SELECT COALESCE(MAX(step_order),0) AS n FROM campaign_steps WHERE campaign_id=?`, seg[2]);
        const id = uid();
        let bodyKey = null, bodyHash = null, bodySize = null, storedBody = d.body;
        if (blobBackend(env)) {
          const put = await putBlob(env, blobKey("step", orgId, id), d.body, { contentType: "text/plain; charset=utf-8" });
          bodyKey = put.key; bodyHash = put.hash; bodySize = put.size; storedBody = null;
        }
        await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, body_key, body_hash, body_size, delay_days, delay_minutes, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, seg[2], d.step_order || (max.n + 1), d.subject, storedBody, bodyKey, bodyHash, bodySize,
          d.delay_days || 0, d.delay_minutes ?? null, nowISO(), nowISO());
        const row = await one(env, `SELECT * FROM campaign_steps WHERE id=?`, id);
        return json(await hydrateStep(env, row), 201);
      }
      if (!seg[4]) return null;
      const step = await one(env, `SELECT * FROM campaign_steps WHERE id=? AND org_id=?`, seg[4], orgId);
      if (!step) return fail("Step not found", 404);
      const sets = [], vals = [];
      for (const f of ["subject", "delay_days", "delay_minutes", "step_order"]) if (d[f] !== undefined) { sets.push(f + "=?"); vals.push(d[f]); }
      if (d.body !== undefined) {
        if (blobBackend(env)) {
          const put = await putBlob(env, blobKey("step", orgId, step.id), d.body, { contentType: "text/plain; charset=utf-8" });
          sets.push("body=NULL", "body_key=?", "body_hash=?", "body_size=?"); vals.push(put.key, put.hash, put.size);
        } else { sets.push("body=?"); vals.push(d.body); }
      }
      if (!sets.length) return fail("Nothing to update");
      sets.push("updated_at=?"); vals.push(nowISO(), seg[4], orgId);
      await run(env, `UPDATE campaign_steps SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      return json(await hydrateStep(env, await one(env, `SELECT * FROM campaign_steps WHERE id=? AND org_id=?`, seg[4], orgId)));
    }

    // Warmup run/verify now drive the real pipeline and cross-org tasks.
    if (seg[1] === "warmup" && seg[2] === "run" && method === "POST") {
      const d = await bodyJSON(req);
      try {
        const generated = await generateAllWarmup(env, orgId, d.pool_id || null);
        const processed = await processWarmupTasks(env);
        const tasks = await all(env, `SELECT t.*, mf.email AS from_email, mt.email AS to_email FROM warmup_tasks t LEFT JOIN mailboxes mf ON mf.id=t.from_mailbox_id LEFT JOIN mailboxes mt ON mt.id=t.to_mailbox_id WHERE (t.org_id=? OR t.to_org_id=?) AND t.task_date=? ORDER BY t.created_at DESC LIMIT 200`, orgId, orgId, today());
        return json({ created: generated.created, pool: generated.pool, ...processed, date: today(), tasks });
      } catch (e) { return fail(String(e.message || e), 503); }
    }
    if (seg[1] === "warmup" && seg[2] === "verify" && method === "POST") {
      const { token } = await bodyJSON(req);
      if (!env.SESSION_SECRET) return fail("Server is not configured: SESSION_SECRET is missing", 503);
      const taskId = await verifyToken(token || "", env.SESSION_SECRET);
      if (!taskId) return json({ valid: false });
      const task = await one(env, `SELECT * FROM warmup_tasks WHERE id=? AND (org_id=? OR to_org_id=?)`, taskId, orgId, orgId);
      if (!task) return json({ valid: false, task_id: taskId });
      let status = task.status;
      if (orgId === task.to_org_id && ["sent", "simulated_sent"].includes(task.status)) {
        status = await verifyWarmupTask(env, task, { via: "token verification" });
      }
      return json({ valid: true, task_id: taskId, status, cross_org: task.org_id !== task.to_org_id });
    }
    if (seg[1] === "warmup" && seg[2] === "tasks" && method === "GET") {
      return json(await all(env, `SELECT t.*, mf.email AS from_email, mt.email AS to_email FROM warmup_tasks t LEFT JOIN mailboxes mf ON mf.id=t.from_mailbox_id LEFT JOIN mailboxes mt ON mt.id=t.to_mailbox_id WHERE t.org_id=? OR t.to_org_id=? ORDER BY t.created_at DESC LIMIT 300`, orgId, orgId));
    }

    // Attachments in blob storage
    if (seg[1] === "attachments") {
      if (!blobBackend(env)) return fail("Blob storage is not configured", 503);
      if (!seg[2] && method === "GET") {
        return json(await all(env, `SELECT id, filename, content_type, size, hash, created_at FROM attachments WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, orgId));
      }
      if (!seg[2] && method === "POST") {
        const d = await bodyJSON(req);
        if (!d.filename || !d.content_base64) return fail("filename and content_base64 are required");
        let bytes;
        try { bytes = unb64(String(d.content_base64)); } catch { return fail("content_base64 is not valid base64"); }
        const id = uid();
        try {
          const put = await putBlob(env, blobKey("attachment", orgId, id), bytes, { contentType: d.content_type || "application/octet-stream" });
          await run(env, `INSERT INTO attachments (id, org_id, filename, content_type, size, hash, blob_key, created_at) VALUES (?,?,?,?,?,?,?,?)`,
            id, orgId, String(d.filename).slice(0, 255), d.content_type || "application/octet-stream", put.size, put.hash, put.key, nowISO());
          return json({ id, filename: d.filename, size: put.size, hash: put.hash, backend: put.backend }, 201);
        } catch (e) { return fail(String(e.message || e), 413); }
      }
      if (seg[2] && method === "GET") {
        const att = await one(env, `SELECT * FROM attachments WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!att) return fail("Attachment not found", 404);
        const blob = await getBlob(env, att.blob_key);
        if (!blob) return fail("Attachment data not found", 404);
        return new Response(blob.bytes, { headers: { "Content-Type": att.content_type || "application/octet-stream",
          "Content-Disposition": `attachment; filename="${String(att.filename).replace(/"/g, "")}"`,
          "Access-Control-Allow-Origin": "*" } });
      }
      if (seg[2] && method === "DELETE") {
        const att = await one(env, `SELECT * FROM attachments WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!att) return fail("Attachment not found", 404);
        await deleteBlob(env, att.blob_key);
        await run(env, `DELETE FROM attachments WHERE id=? AND org_id=?`, seg[2], orgId);
        return json({ deleted: true });
      }
      return fail("Not found", 404);
    }

    // Single inbox message with hydrated body
    if (seg[1] === "inbox" && seg[2] && !seg[3] && method === "GET") {
      const msg = await one(env, `SELECT i.*, m.email AS mailbox_email FROM inbox_messages i LEFT JOIN mailboxes m ON m.id=i.mailbox_id WHERE i.id=? AND i.org_id=?`, seg[2], orgId);
      if (!msg) return fail("Message not found", 404);
      return json(await hydrateInbox(env, msg));
    }
    return null;
  }

  // ---------- cron / queue ----------
  async function cron(env) {
    const queued = await enqueueJob(env, { type: "process_sends", source: "cron" });
    if (!queued) await processDueSends(env);
    try {
      const generated = await generateAllWarmup(env);
      if (generated.created) await processWarmupTasks(env);
      else await processWarmupTasks(env, 50);
    } catch (e) { console.error("warmup cron", e); }
    // Sync connected (non-simulated) mailboxes for replies/bounces/warmup.
    const mailboxes = await all(env, `SELECT * FROM mailboxes WHERE transport!='simulated' AND status!='quarantined' ORDER BY last_synced_at ASC LIMIT 20`);
    for (const mb of mailboxes) {
      try { await syncOneMailbox(env, mb); } catch (e) { console.error("sync cron", mb.email, e); }
    }
    if (blobBackend(env)) { try { await migrateBodies(env, { all, run }); } catch {} }
  }
  async function queueMessage(env, body) {
    if (body.type === "process_sends") await processDueSends(env);
    else if (body.type === "warmup_run") {
      await generateAllWarmup(env, body.org_id || null, body.pool_id || null);
      await processWarmupTasks(env);
    } else if (body.type === "sync_mailbox" && body.mailbox_id) {
      const mb = await one(env, `SELECT * FROM mailboxes WHERE id=?`, body.mailbox_id);
      if (mb) await syncOneMailbox(env, mb);
    }
  }

  return { migrateV2, handlePublic, handleAuthed, processDueSends, launchCampaign,
    generateAllWarmup, processWarmupTasks, syncOneMailbox, testOneMailbox,
    hydrateStep, hydrateInbox, enforceLimit, emit, notifyIntegrations, cron, queueMessage,
    mailboxCreds, saveMailboxCreds, decryptText, instanceSettings, orgSettings, putSettings,
    isInstanceAdmin, transportCreds, deliverSend, warmupConversation, verifyWarmupTask,
    maybeQuarantine, issueToken, PLANS };
}
