// S35 — Partner / infra-provider API (P2-7). Scoped provider keys act only on
// customer workspaces explicitly linked to that provider; every provider
// endpoint denies by default without a valid, in-scope key. Management
// endpoints require an owner/admin session in the provider's own workspace.
import { failCode, requireRole, requireWrite, pageLimit } from "./shared.js";

export const PARTNER_SCOPES = ["customers:read", "email:check", "oauth:initiate", "smtp:write"];

const TABLES = [
  `CREATE TABLE IF NOT EXISTS partner_providers (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS partner_keys (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, org_id TEXT NOT NULL, name TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, expires_at TEXT, last_used_at TEXT, revoked_at TEXT, created_by TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS partner_customer_links (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, org_id TEXT NOT NULL, customer_org_id TEXT NOT NULL, external_ref TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, UNIQUE(provider_id, customer_org_id))`,
  `CREATE TABLE IF NOT EXISTS partner_oauth_connects (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, customer_org_id TEXT NOT NULL, provider TEXT NOT NULL, defaults TEXT, state_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', redirect_uri TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS partner_audit (id TEXT PRIMARY KEY, provider_id TEXT, customer_org_id TEXT, action TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_partner_links_provider ON partner_customer_links(provider_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_partner_keys_provider ON partner_keys(provider_id)`,
];
const COLUMNS = { mailboxes: [["partner_provider_id", "TEXT"]] };

function parseJSON(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }
export function normalizeScopes(input) {
  const list = Array.isArray(input) ? input : String(input || "").split(",");
  return [...new Set(list.map((s) => String(s).trim()).filter((s) => PARTNER_SCOPES.includes(s)))];
}
export function sanitizeDefaults(input = {}) {
  const out = {};
  if (input.daily_cap !== undefined) out.daily_cap = Math.min(500, Math.max(1, parseInt(input.daily_cap, 10) || 50));
  if (input.spacing_minutes !== undefined) out.spacing_minutes = Math.min(240, Math.max(0, parseInt(input.spacing_minutes, 10) || 10));
  if (input.warmup_enabled !== undefined) out.warmup_enabled = !!input.warmup_enabled;
  if (Array.isArray(input.tags)) out.tags = input.tags.map((t) => String(t).slice(0, 60)).slice(0, 20);
  if (input.display_name) out.display_name = String(input.display_name).slice(0, 120);
  return out;
}

export function createPartnerApi(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, encryptCredential, isEmail, clampInt, sha256Hex } = deps;
  const hash = async (value) => sha256Hex ? sha256Hex(String(value)) : null;

  async function audit(env, providerId, customerOrgId, action, detail) {
    await run(env, `INSERT INTO partner_audit (id, provider_id, customer_org_id, action, detail, created_at) VALUES (?,?,?,?,?,?)`,
      uid(), providerId || null, customerOrgId || null, action, detail ? String(detail).slice(0, 300) : null, nowISO()).catch(() => {});
  }
  async function providerKeyAuth(req, env) {
    const header = req.headers.get("x-partner-key") || req.headers.get("X-Partner-Key") || "";
    const bearer = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const presented = header || (bearer.startsWith("pk_") ? bearer : "");
    if (!presented || !presented.startsWith("pk_")) return null;
    const keyHash = await hash(presented);
    if (!keyHash) return null;
    const key = await one(env, `SELECT k.*, p.status AS provider_status, p.name AS provider_name
      FROM partner_keys k JOIN partner_providers p ON p.id=k.provider_id WHERE k.key_hash=?`, keyHash).catch(() => null);
    if (!key || key.revoked_at || key.provider_status !== "active") return null;
    if (key.expires_at && Date.parse(key.expires_at) < Date.now()) return null;
    await run(env, `UPDATE partner_keys SET last_used_at=? WHERE id=?`, nowISO(), key.id).catch(() => {});
    return { ...key, scopes: parseJSON(key.scopes, []) };
  }
  const hasScope = (key, scope) => key.scopes.includes(scope) || key.scopes.includes("*");
  async function linkedCustomer(env, key, customerOrgId) {
    if (!customerOrgId) return null;
    return one(env, `SELECT l.*, o.name AS customer_name FROM partner_customer_links l
      JOIN organizations o ON o.id=l.customer_org_id
      WHERE l.provider_id=? AND l.customer_org_id=? AND l.status='active'`, key.provider_id, customerOrgId).catch(() => null);
  }

  // Provider-key endpoints live in publicRoutes: they carry their own key
  // auth and must deny session-only callers rather than fall through.
  async function publicRoutes(req, env, url, seg) {
    if (seg[1] !== "partner") return null;
    const method = req.method;
    // OAuth connect start link: state token is the credential, single purpose.
    if (seg[2] === "oauth-connect" && seg[3] && seg[4] === "start" && method === "GET") {
      const connect = await one(env, `SELECT * FROM partner_oauth_connects WHERE id=?`, seg[3]).catch(() => null);
      const state = url.searchParams.get("state") || "";
      if (!connect || !state || (await hash(state)) !== connect.state_hash)
        return failCode("This connect link is not valid.", 403, "invalid_connect_link");
      if (Date.parse(connect.expires_at) < Date.now() || connect.status === "completed")
        return failCode("This connect link has expired. Ask your provider for a new one.", 410, "connect_link_expired");
      await run(env, `UPDATE partner_oauth_connects SET status='started', started_at=? WHERE id=?`, nowISO(), connect.id);
      await audit(env, connect.provider_id, connect.customer_org_id, "oauth_connect_started", connect.provider);
      const defaults = parseJSON(connect.defaults, {});
      const cfgRow = await one(env, `SELECT value_plain FROM org_settings WHERE org_id=? AND key=?`,
        connect.customer_org_id, "partner_oauth_" + connect.provider).catch(() => null);
      const cfg = parseJSON(cfgRow?.value_plain, {});
      const authorize = connect.provider === "microsoft"
        ? "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"
        : "https://accounts.google.com/o/oauth2/v2/auth";
      return json({ connect_id: connect.id, provider: connect.provider, customer_org_id: connect.customer_org_id,
        defaults, status: "started",
        authorization_url: cfg.client_id ? authorize + "?client_id=" + encodeURIComponent(cfg.client_id) +
          "&response_type=code&state=" + encodeURIComponent(connect.id) +
          "&redirect_uri=" + encodeURIComponent(connect.redirect_uri || "") : null,
        gate: cfg.client_id ? null : "The workspace has not connected its " +
          (connect.provider === "microsoft" ? "Microsoft" : "Google") + " OAuth app yet, so sign-in cannot start." });
    }
    const providerPaths = ["customers", "check-email", "oauth-connect", "bulk-smtp"];
    if (!providerPaths.includes(seg[2])) return null; // management paths need a session
    const key = await providerKeyAuth(req, env);
    if (!key) return failCode("A valid partner provider key is required.", 403, "partner_key_required");

    if (seg[2] === "customers" && method === "GET") {
      if (!hasScope(key, "customers:read")) return failCode("This partner key lacks the customers:read scope.", 403, "missing_scope");
      if (seg[3]) {
        const link = await linkedCustomer(env, key, seg[3]);
        if (!link) return failCode("Customer workspace not found for this provider.", 404, "not_found");
        const counts = await one(env, `SELECT
          (SELECT COUNT(*) FROM mailboxes WHERE org_id=?) AS mailboxes,
          (SELECT COUNT(*) FROM contacts WHERE org_id=?) AS contacts,
          (SELECT COUNT(*) FROM campaigns WHERE org_id=?) AS campaigns`, seg[3], seg[3], seg[3]).catch(() => ({}));
        return json({ customer_org_id: link.customer_org_id, name: link.customer_name, external_ref: link.external_ref,
          status: link.status, linked_at: link.created_at, counts });
      }
      const rows = await all(env, `SELECT l.customer_org_id, o.name, l.external_ref, l.status, l.created_at AS linked_at
        FROM partner_customer_links l JOIN organizations o ON o.id=l.customer_org_id
        WHERE l.provider_id=? AND l.status='active' ORDER BY l.created_at DESC LIMIT ?`,
        key.provider_id, pageLimit(url, 100, 500));
      return json({ provider: key.provider_name, customers: rows });
    }

    if (seg[2] === "check-email" && method === "POST") {
      if (!hasScope(key, "email:check")) return failCode("This partner key lacks the email:check scope.", 403, "missing_scope");
      const d = await bodyJSON(req);
      const email = String(d.email || "").trim().toLowerCase();
      if (!isEmail(email)) return failCode("Enter a valid email address.");
      let orgIds;
      if (d.customer_org_id) {
        const link = await linkedCustomer(env, key, d.customer_org_id);
        if (!link) return failCode("Customer workspace not found for this provider.", 404, "not_found");
        orgIds = [d.customer_org_id];
      } else {
        orgIds = (await all(env, `SELECT customer_org_id FROM partner_customer_links WHERE provider_id=? AND status='active'`, key.provider_id))
          .map((r) => r.customer_org_id);
      }
      const matches = [];
      for (const orgId of orgIds) {
        const mailbox = await one(env, `SELECT id, status FROM mailboxes WHERE org_id=? AND email=?`, orgId, email).catch(() => null);
        const contact = await one(env, `SELECT id, status FROM contacts WHERE org_id=? AND email=?`, orgId, email).catch(() => null);
        if (mailbox || contact) matches.push({ customer_org_id: orgId, as_mailbox: !!mailbox, as_contact: !!contact,
          mailbox_status: mailbox?.status || null, contact_status: contact?.status || null });
      }
      await audit(env, key.provider_id, d.customer_org_id || null, "check_email", matches.length ? "exists" : "not_found");
      return json({ email, exists: matches.length > 0, matches });
    }

    if (seg[2] === "oauth-connect" && method === "POST" && !seg[3]) {
      if (!hasScope(key, "oauth:initiate")) return failCode("This partner key lacks the oauth:initiate scope.", 403, "missing_scope");
      const d = await bodyJSON(req);
      const link = await linkedCustomer(env, key, d.customer_org_id);
      if (!link) return failCode("Customer workspace not found for this provider.", 404, "not_found");
      const provider = d.provider === "microsoft" ? "microsoft" : "google";
      const defaults = sanitizeDefaults(d.defaults || {});
      const id = uid(), state = uid() + uid();
      const expires = new Date(Date.now() + clampInt(d.expires_hours, 72, 1, 720) * 3600e3).toISOString();
      await run(env, `INSERT INTO partner_oauth_connects (id, provider_id, customer_org_id, provider, defaults, state_hash, status, redirect_uri, expires_at, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, id, key.provider_id, d.customer_org_id, provider, JSON.stringify(defaults),
        await hash(state), "pending", d.redirect_uri || null, expires, nowISO());
      await audit(env, key.provider_id, d.customer_org_id, "oauth_connect_created", provider);
      return json({ connect_id: id, provider, customer_org_id: d.customer_org_id, defaults, expires_at: expires,
        connect_url: "/api/partner/oauth-connect/" + id + "/start?state=" + state }, 201);
    }

    if (seg[2] === "bulk-smtp" && method === "POST") {
      if (!hasScope(key, "smtp:write")) return failCode("This partner key lacks the smtp:write scope.", 403, "missing_scope");
      const d = await bodyJSON(req);
      const link = await linkedCustomer(env, key, d.customer_org_id);
      if (!link) return failCode("Customer workspace not found for this provider.", 404, "not_found");
      const items = Array.isArray(d.mailboxes) ? d.mailboxes.slice(0, 200) : [];
      if (!items.length) return failCode("Provide at least one mailbox to upload.");
      if (!encryptCredential) return failCode("Encryption is not configured, so mailbox passwords cannot be stored.", 503, "encryption_not_configured");
      const defaults = sanitizeDefaults(d.defaults || {});
      const results = [];
      for (const item of items) {
        const email = String(item.email || "").trim().toLowerCase();
        if (!isEmail(email) || !item.password || !item.smtp_host) {
          results.push({ email: email || null, ok: false, error: "Email, password, and SMTP host are required." }); continue;
        }
        const existing = await one(env, `SELECT id FROM mailboxes WHERE org_id=? AND email=?`, d.customer_org_id, email).catch(() => null);
        if (existing) { results.push({ email, ok: false, error: "Mailbox already exists in this workspace.", mailbox_id: existing.id }); continue; }
        try {
          const credential = await encryptCredential(JSON.stringify({
            username: item.username || email, password: String(item.password),
            smtp_host: item.smtp_host, smtp_port: clampInt(item.smtp_port, 587, 1, 65535),
            imap_host: item.imap_host || null, imap_port: item.imap_port ? clampInt(item.imap_port, 993, 1, 65535) : null }), env);
          const mailboxId = uid(), t = nowISO();
          await run(env, `INSERT INTO mailboxes (id, org_id, email, display_name, provider, status, credential_encrypted, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?)`, mailboxId, d.customer_org_id, email,
            item.display_name || defaults.display_name || null, "smtp", "connected", credential, t, t);
          await run(env, `UPDATE mailboxes SET warmup_enabled=?, daily_cap=?, spacing_minutes=?, partner_provider_id=? WHERE id=?`,
            defaults.warmup_enabled === false ? 0 : 1, defaults.daily_cap ?? 50, defaults.spacing_minutes ?? 10,
            key.provider_id, mailboxId).catch(() => {});
          results.push({ email, ok: true, mailbox_id: mailboxId, warmup_enabled: defaults.warmup_enabled !== false });
        } catch (e) { results.push({ email, ok: false, error: "Mailbox could not be created." }); }
      }
      const created = results.filter((r) => r.ok).length;
      await audit(env, key.provider_id, d.customer_org_id, "bulk_smtp_upload", created + " of " + results.length + " created");
      await logActivity(env, d.customer_org_id, "partner_bulk_smtp", "partner_provider", key.provider_id,
        created + " mailboxes uploaded by " + key.provider_name).catch(() => {});
      return json({ customer_org_id: d.customer_org_id, created, failed: results.length - created, results }, 201);
    }
    return failCode("Not found.", 404, "not_found");
  }

  // Management: owner/admin session in the provider's own workspace.
  async function routes(req, env, url, seg, auth) {
    if (seg[1] !== "partner") return null;
    if (["customers", "check-email", "oauth-connect", "bulk-smtp"].includes(seg[2]))
      return failCode("A valid partner provider key is required.", 403, "partner_key_required");
    if (seg[2] !== "providers") return failCode("Not found.", 404, "not_found");
    if (!auth) return failCode("Sign in required.", 401, "unauthorized");
    const roleDenied = requireRole(auth, ["owner", "admin"]); if (roleDenied) return roleDenied;
    if (req.method !== "GET") { const w = requireWrite(auth); if (w) return w; }
    const method = req.method, orgId = auth.org_id;

    if (!seg[3]) {
      if (method === "GET") {
        const rows = await all(env, `SELECT p.*,
          (SELECT COUNT(*) FROM partner_customer_links l WHERE l.provider_id=p.id AND l.status='active') AS customer_count,
          (SELECT COUNT(*) FROM partner_keys k WHERE k.provider_id=p.id AND k.revoked_at IS NULL) AS active_keys
          FROM partner_providers p WHERE p.org_id=? ORDER BY p.created_at DESC`, orgId);
        return json({ providers: rows, scopes: PARTNER_SCOPES });
      }
      if (method === "POST") {
        const d = await bodyJSON(req);
        if (!d.name) return failCode("Provider name is required.");
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO partner_providers (id, org_id, name, status, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
          id, orgId, String(d.name).slice(0, 160), "active", auth.user_id || null, t, t);
        await logActivity(env, orgId, "partner_provider_created", "partner_provider", id, String(d.name).slice(0, 120));
        return json({ id, name: d.name, status: "active" }, 201);
      }
      return failCode("Not found.", 404, "not_found");
    }
    const provider = await one(env, `SELECT * FROM partner_providers WHERE id=? AND org_id=?`, seg[3], orgId);
    if (!provider) return failCode("Partner provider not found.", 404, "not_found");

    if (seg[4] === "keys") {
      if (method === "GET" && !seg[5]) {
        const rows = await all(env, `SELECT id, name, key_prefix, scopes, expires_at, last_used_at, revoked_at, created_at
          FROM partner_keys WHERE provider_id=? AND org_id=? ORDER BY created_at DESC`, provider.id, orgId);
        return json(rows.map((r) => ({ ...r, scopes: parseJSON(r.scopes, []) })));
      }
      if (method === "POST" && !seg[5]) {
        const d = await bodyJSON(req);
        const scopes = normalizeScopes(d.scopes);
        if (!scopes.length) return failCode("Choose at least one scope: " + PARTNER_SCOPES.join(", ") + ".");
        if (!sha256Hex) return failCode("Key hashing is not configured.", 503, "hashing_not_configured");
        const secret = "pk_" + uid().replace(/-/g, "") + uid().replace(/-/g, "");
        const id = uid();
        await run(env, `INSERT INTO partner_keys (id, provider_id, org_id, name, key_prefix, key_hash, scopes, expires_at, created_by, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`, id, provider.id, orgId, String(d.name || "Provider key").slice(0, 120),
          secret.slice(0, 10), await hash(secret), JSON.stringify(scopes),
          d.expires_at || null, auth.user_id || null, nowISO());
        await audit(env, provider.id, null, "key_created", scopes.join(","));
        return json({ id, name: d.name || "Provider key", scopes, key: secret,
          note: "Copy this key now. It is shown once and stored only as a hash." }, 201);
      }
      if (method === "DELETE" && seg[5]) {
        await run(env, `UPDATE partner_keys SET revoked_at=? WHERE id=? AND provider_id=? AND org_id=?`,
          nowISO(), seg[5], provider.id, orgId);
        await audit(env, provider.id, null, "key_revoked", seg[5]);
        return json({ revoked: true });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[4] === "customers") {
      if (method === "GET") {
        const rows = await all(env, `SELECT l.*, o.name AS customer_name FROM partner_customer_links l
          JOIN organizations o ON o.id=l.customer_org_id WHERE l.provider_id=? AND l.org_id=? ORDER BY l.created_at DESC`,
          provider.id, orgId);
        return json(rows);
      }
      if (method === "POST") {
        const d = await bodyJSON(req);
        const customerOrgId = String(d.customer_org_id || "");
        if (!customerOrgId) return failCode("Customer workspace ID is required.");
        const customer = await one(env, `SELECT id, name FROM organizations WHERE id=?`, customerOrgId);
        if (!customer) return failCode("Customer workspace not found.", 404, "not_found");
        // Isolation: you may only link a workspace you administer (same login
        // email holds owner/admin there), never an arbitrary tenant.
        if (customerOrgId !== orgId) {
          const membership = auth.email && await one(env,
            `SELECT id FROM users WHERE org_id=? AND email=? AND role IN ('owner','admin')`, customerOrgId, auth.email).catch(() => null);
          if (!membership) return failCode("You can only link customer workspaces where your login is an owner or admin.", 403, "customer_not_administered");
        }
        const id = uid();
        await run(env, `INSERT INTO partner_customer_links (id, provider_id, org_id, customer_org_id, external_ref, status, created_at)
          VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider_id, customer_org_id) DO UPDATE SET status='active', external_ref=excluded.external_ref`,
          id, provider.id, orgId, customerOrgId, d.external_ref || null, "active", nowISO());
        await audit(env, provider.id, customerOrgId, "customer_linked", d.external_ref || null);
        return json({ provider_id: provider.id, customer_org_id: customerOrgId, name: customer.name, status: "active" }, 201);
      }
      if (method === "DELETE" && seg[5]) {
        await run(env, `UPDATE partner_customer_links SET status='unlinked' WHERE provider_id=? AND org_id=? AND customer_org_id=?`,
          provider.id, orgId, seg[5]);
        await audit(env, provider.id, seg[5], "customer_unlinked", null);
        return json({ unlinked: true });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[4] === "audit" && method === "GET") {
      return json(await all(env, `SELECT * FROM partner_audit WHERE provider_id=? ORDER BY created_at DESC LIMIT ?`,
        provider.id, pageLimit(url, 100, 500)));
    }
    if (!seg[4] && method === "PATCH") {
      const d = await bodyJSON(req);
      const status = d.status === "suspended" ? "suspended" : "active";
      await run(env, `UPDATE partner_providers SET status=?, name=?, updated_at=? WHERE id=? AND org_id=?`,
        status, String(d.name || provider.name).slice(0, 160), nowISO(), provider.id, orgId);
      return json({ id: provider.id, status });
    }
    return failCode("Not found.", 404, "not_found");
  }

  const openapi = [
    ["GET", "/api/partner/providers", "List partner providers (owner/admin)"],
    ["POST", "/api/partner/providers", "Create a partner provider"],
    ["PATCH", "/api/partner/providers/{id}", "Rename or suspend a partner provider"],
    ["GET", "/api/partner/providers/{id}/keys", "List scoped provider keys (hashes only)"],
    ["POST", "/api/partner/providers/{id}/keys", "Mint a scoped provider key (shown once)"],
    ["DELETE", "/api/partner/providers/{id}/keys/{keyId}", "Revoke a provider key"],
    ["GET", "/api/partner/providers/{id}/customers", "List linked customer workspaces"],
    ["POST", "/api/partner/providers/{id}/customers", "Link a customer workspace you administer"],
    ["DELETE", "/api/partner/providers/{id}/customers/{customerOrgId}", "Unlink a customer workspace"],
    ["GET", "/api/partner/providers/{id}/audit", "Partner API audit log"],
    ["GET", "/api/partner/customers", "Provider key: list linked customer workspaces"],
    ["GET", "/api/partner/customers/{customerOrgId}", "Provider key: one linked customer workspace"],
    ["POST", "/api/partner/check-email", "Provider key: check whether an email exists in linked workspaces"],
    ["POST", "/api/partner/oauth-connect", "Provider key: initiate a Google/Microsoft OAuth connect with defaults"],
    ["GET", "/api/partner/oauth-connect/{id}/start", "OAuth connect start link"],
    ["POST", "/api/partner/bulk-smtp", "Provider key: bulk-upload SMTP mailboxes into a linked workspace"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Partner API" }));

  return { tables: TABLES, columns: COLUMNS, routes, publicRoutes,
    queue: async () => false,
    cron: async (env) => {
      await run(env, `UPDATE partner_oauth_connects SET status='expired' WHERE status='pending' AND expires_at < ?`, nowISO()).catch(() => {});
    },
    hooks: {}, ui: "", openapi };
}
