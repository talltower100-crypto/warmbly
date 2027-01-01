// S23 — Client access + white-label (P0-13). Client isolation is
// deny-by-default: a client sees only allowlisted pages and only campaigns
// explicitly assigned in client_campaigns, in their own workspace only.
import { failCode, requireRole, requireWrite } from "./shared.js";
import { ensureMembership, avatarUrlFor, initialsFor } from "../account.js";

export const CLIENT_PAGES = ["mailboxes", "lists", "campaigns", "unibox", "prospects", "analytics"];
const PAGE_ALIASES = { inbox: "unibox", contacts: "lists", dashboard: "analytics", crm: "campaigns" };
const NEVER_CLIENT = ["settings", "billing", "api_keys", "agency", "clients", "workspaces", "privacy", "members", "integrations", "automations", "deliverability", "warmup"];

// Returns null when access is allowed, or a 403 Response. Non-client roles
// pass (their own role checks apply elsewhere); clients must be allowlisted.
export function clientGuard(auth, page, resourceId) {
  if (!auth) return failCode("Sign in required.", 401, "unauthorized");
  if (auth.role !== "client") return null;
  const normalized = PAGE_ALIASES[page] || page;
  if (NEVER_CLIENT.includes(normalized) || NEVER_CLIENT.includes(page))
    return failCode("Client access does not include this area.", 403, "client_forbidden");
  if (!CLIENT_PAGES.includes(normalized))
    return failCode("Client access does not include this area.", 403, "client_forbidden");
  const level = auth.permission_level || auth.client_permission_level || "partial";
  if (level === "unibox_only" || level === "unibox-only") {
    if (normalized !== "unibox") return failCode("This client login can only open the Unibox.", 403, "client_forbidden");
  } else if (level === "partial") {
    const pages = (auth.client_pages || auth.pages || []).map((p) => PAGE_ALIASES[p] || p);
    if (!pages.includes(normalized)) return failCode("This page is not shared with your client login.", 403, "client_forbidden");
  } else if (level !== "full") {
    return failCode("Client access does not include this area.", 403, "client_forbidden");
  }
  if (normalized === "campaigns" && resourceId) {
    const allowed = auth.client_campaign_ids;
    if (!Array.isArray(allowed) || !allowed.includes(resourceId))
      return failCode("This campaign is not shared with your client login.", 403, "client_campaign_forbidden");
  }
  return null;
}
export const PERMISSION_MATRIX = {
  full: Object.fromEntries([...CLIENT_PAGES, ...NEVER_CLIENT].map((p) => [p, CLIENT_PAGES.includes(p)])),
  partial: Object.fromEntries([...CLIENT_PAGES, ...NEVER_CLIENT].map((p) => [p, false])),
  unibox_only: Object.fromEntries([...CLIENT_PAGES, ...NEVER_CLIENT].map((p) => [p, p === "unibox"])),
};

const TABLES = [
  `CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, workspace_org_id TEXT, name TEXT NOT NULL, email TEXT, status TEXT NOT NULL DEFAULT 'active', permission_level TEXT NOT NULL DEFAULT 'partial', pages TEXT, hidden_labels TEXT, notify_emails TEXT, quotas TEXT, reseller INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS client_members (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT, email TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'invited', invite_token_hash TEXT, invite_expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(client_id, email))`,
  `CREATE TABLE IF NOT EXISTS client_campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, client_id TEXT NOT NULL, campaign_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(client_id, campaign_id))`,
  `CREATE TABLE IF NOT EXISTS branding (id TEXT PRIMARY KEY, org_id TEXT NOT NULL UNIQUE, name TEXT, logo_url TEXT, favicon_url TEXT, colors TEXT, support_email TEXT, domain TEXT, subdomain TEXT, domain_status TEXT NOT NULL DEFAULT 'unverified', verification_token TEXT, verified_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS whitelabel_settings (org_id TEXT PRIMARY KEY, settings TEXT, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS client_notifications (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, client_id TEXT NOT NULL, kind TEXT NOT NULL, recipients TEXT, payload TEXT, status TEXT NOT NULL DEFAULT 'recorded', created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_clients_org ON clients(org_id)`,
  `CREATE INDEX IF NOT EXISTS idx_client_campaigns_client ON client_campaigns(client_id, org_id)`,
];
const COLUMNS = {
  organizations: [["agency_org_id", "TEXT"], ["status", "TEXT NOT NULL DEFAULT 'active'"], ["is_client_workspace", "INTEGER NOT NULL DEFAULT 0"]],
  users: [["client_id", "TEXT"], ["is_reseller", "INTEGER NOT NULL DEFAULT 0"]],
  api_keys: [["role", "TEXT"], ["access_level", "TEXT"], ["key_type", "TEXT"], ["abilities", "TEXT"], ["client_id", "TEXT"]],
};
function parseJSON(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }
const presentClient = (c) => c && ({ ...c, pages: parseJSON(c.pages, []), hidden_labels: parseJSON(c.hidden_labels, []),
  notify_emails: parseJSON(c.notify_emails, []), quotas: parseJSON(c.quotas, {}), reseller: !!c.reseller });
const presentBranding = (b) => b && ({ org_id: b.org_id, name: b.name, logo_url: b.logo_url, favicon_url: b.favicon_url,
  colors: parseJSON(b.colors, {}), support_email: b.support_email, domain: b.domain, subdomain: b.subdomain,
  domain_status: b.domain_status, verified_at: b.verified_at });

export function createClients(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, hashPassword, verifyPassword,
    sha256Hex, isEmail } = deps;
  const fetchImpl = (...args) => (deps.fetchImpl || fetch)(...args);

  async function ownedWorkspace(env, auth, workspaceId) {
    if (!workspaceId) return false;
    if (workspaceId === auth.org_id) return true;
    const org = await one(env, `SELECT id, agency_org_id FROM organizations WHERE id=?`, workspaceId).catch(() => null);
    if (org && org.agency_org_id === auth.org_id) return true;
    try {
      const grouped = await one(env, `SELECT m.id FROM workspace_group_members m JOIN workspace_groups g ON g.id=m.group_id
        WHERE m.org_id=? AND g.owner_org_id=?`, workspaceId, auth.org_id);
      if (grouped) return true;
    } catch { /* groups slice may not be migrated yet */ }
    if (deps.v2 && deps.v2.isInstanceAdmin && await deps.v2.isInstanceAdmin(env, auth)) return true;
    return false;
  }
  async function getClient(env, auth, id) {
    return one(env, `SELECT * FROM clients WHERE id=? AND org_id=?`, id, auth.org_id);
  }
  async function brandingFor(env, orgId) {
    return one(env, `SELECT * FROM branding WHERE org_id=?`, orgId);
  }
  async function upsertBranding(env, orgId, d) {
    const existing = await brandingFor(env, orgId);
    const t = nowISO();
    const domain = d.domain === undefined ? existing?.domain : (d.domain ? String(d.domain).toLowerCase().replace(/^https?:\/\//, "").split("/")[0] : null);
    const domainChanged = domain !== (existing?.domain || null);
    const subdomain = d.subdomain === undefined ? existing?.subdomain
      : (d.subdomain ? String(d.subdomain).toLowerCase().replace(/[^a-z0-9-]/g, "") : null);
    let status = existing?.domain_status || "unverified";
    let token = existing?.verification_token || null;
    if (domainChanged) { status = domain ? "pending" : (subdomain ? "subdomain_active" : "unverified"); token = domain ? uid().replace(/-/g, "") : null; }
    else if (!domain && subdomain) status = "subdomain_active";
    const row = { name: d.name ?? existing?.name ?? null, logo_url: d.logo_url ?? existing?.logo_url ?? null,
      favicon_url: d.favicon_url ?? existing?.favicon_url ?? null,
      colors: JSON.stringify(d.colors ?? parseJSON(existing?.colors, {})),
      support_email: d.support_email ?? existing?.support_email ?? null,
      domain, subdomain, domain_status: status, verification_token: token,
      verified_at: domainChanged ? null : existing?.verified_at || null };
    await run(env, `INSERT INTO branding (id, org_id, name, logo_url, favicon_url, colors, support_email, domain, subdomain, domain_status, verification_token, verified_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(org_id) DO UPDATE SET name=excluded.name, logo_url=excluded.logo_url, favicon_url=excluded.favicon_url,
        colors=excluded.colors, support_email=excluded.support_email, domain=excluded.domain, subdomain=excluded.subdomain,
        domain_status=excluded.domain_status, verification_token=excluded.verification_token, verified_at=excluded.verified_at, updated_at=excluded.updated_at`,
      existing?.id || uid(), orgId, row.name, row.logo_url, row.favicon_url, row.colors, row.support_email,
      row.domain, row.subdomain, row.domain_status, row.verification_token, row.verified_at, existing?.created_at || t, t);
    await run(env, `INSERT INTO whitelabel_settings (org_id, settings, updated_at) VALUES (?,?,?)
      ON CONFLICT(org_id) DO UPDATE SET settings=excluded.settings, updated_at=excluded.updated_at`,
      orgId, JSON.stringify({ name: row.name, logo_url: row.logo_url, favicon_url: row.favicon_url,
        colors: parseJSON(row.colors, {}), support_email: row.support_email }), t);
    return brandingFor(env, orgId);
  }
  function dnsInstructions(env, branding) {
    if (!branding?.domain) return null;
    return { domain: branding.domain, status: branding.domain_status,
      cname: { host: branding.domain, target: env.BRANDING_CNAME_TARGET || "warmbly.talltower100.workers.dev" },
      txt: { host: "_warmbly-verify." + branding.domain, value: "warmbly-verify=" + (branding.verification_token || "") },
      note: "Add either record, then run verification. Branded login stays off until the domain verifies." };
  }
  async function verifyDomain(env, orgId) {
    const branding = await brandingFor(env, orgId);
    if (!branding?.domain) return { ok: false, error: "No custom domain is set for this workspace." };
    const expectedTxt = "warmbly-verify=" + branding.verification_token;
    const target = (env.BRANDING_CNAME_TARGET || "warmbly.talltower100.workers.dev").toLowerCase();
    let verified = false, detail = "No matching DNS record found yet.";
    for (const [name, type] of [["_warmbly-verify." + branding.domain, "TXT"], [branding.domain, "CNAME"]]) {
      try {
        const res = await fetchImpl("https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(name) + "&type=" + type,
          { headers: { accept: "application/dns-json" } });
        const data = await res.json().catch(() => ({}));
        const answers = (data.Answer || []).map((a) => String(a.data || "").replace(/^"|"$/g, "").replace(/\.$/, "").toLowerCase());
        if (type === "TXT" && answers.some((a) => a.includes(expectedTxt.toLowerCase()))) { verified = true; detail = "TXT record verified."; }
        if (type === "CNAME" && answers.some((a) => a === target)) { verified = true; detail = "CNAME record verified."; }
      } catch { detail = "DNS lookup failed. Try again shortly."; }
      if (verified) break;
    }
    await run(env, `UPDATE branding SET domain_status=?, verified_at=?, updated_at=? WHERE org_id=?`,
      verified ? "verified" : "pending", verified ? nowISO() : branding.verified_at, nowISO(), orgId);
    return { ok: verified, status: verified ? "verified" : "pending", detail };
  }
  async function mintApiKey(env, orgId, name, extra = {}) {
    const raw = "wmb_" + uid().replace(/-/g, "") + uid().replace(/-/g, "").slice(0, 16);
    const id = uid();
    try {
      await run(env, `INSERT INTO api_keys (id, org_id, user_id, name, key_prefix, key_hash, role, access_level, key_type, abilities, client_id, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, extra.user_id || null, name, raw.slice(0, 12),
        await sha256Hex(raw), extra.role || "admin", extra.access_level || "full",
        extra.key_type || "workspace", JSON.stringify(extra.abilities || ["*"]), extra.client_id || null, nowISO());
    } catch {
      await run(env, `INSERT INTO api_keys (id, org_id, user_id, name, key_prefix, key_hash, created_at) VALUES (?,?,?,?,?,?,?)`,
        id, orgId, extra.user_id || null, name, raw.slice(0, 12), await sha256Hex(raw), nowISO());
    }
    return { id, api_key: raw, note: "Copy this key now. It is shown only once." };
  }
  async function usageFor(env, workspaceId, clientId) {
    const count = async (sql, ...binds) => (await one(env, sql, ...binds).catch(() => ({ n: 0 })))?.n || 0;
    const usage = {
      mailboxes: await count(`SELECT COUNT(*) AS n FROM mailboxes WHERE org_id=?`, workspaceId),
      contacts: await count(`SELECT COUNT(*) AS n FROM contacts WHERE org_id=?`, workspaceId),
      campaigns: await count(`SELECT COUNT(*) AS n FROM campaigns WHERE org_id=?`, workspaceId),
      sends: await count(`SELECT COUNT(*) AS n FROM scheduled_sends WHERE org_id=? AND status IN ('sent','simulated_sent','delivered')`, workspaceId),
      api_keys: await count(`SELECT COUNT(*) AS n FROM api_keys WHERE org_id=?`, workspaceId),
      webhooks: await count(`SELECT COUNT(*) AS n FROM webhooks WHERE org_id=?`, workspaceId),
      credits_used: 0,
    };
    try {
      const ledger = await one(env, `SELECT COALESCE(SUM(amount),0) AS n FROM credit_ledger WHERE org_id=? AND amount < 0`, workspaceId);
      usage.credits_used = Math.abs(ledger?.n || 0);
    } catch { /* credit ledger slice not migrated yet */ }
    if (clientId) usage.shared_campaigns = await count(
      `SELECT COUNT(*) AS n FROM client_campaigns WHERE client_id=?`, clientId);
    return usage;
  }

  async function publicRoutes(req, env, url, seg) {
    if (seg[1] === "branding" && seg[2] === "resolve" && req.method === "GET") {
      const host = String(url.searchParams.get("host") || "").toLowerCase().split(":")[0];
      if (!host) return failCode("Host is required.");
      let branding = await one(env, `SELECT * FROM branding WHERE domain=?`, host).catch(() => null);
      if (branding && branding.domain_status !== "verified")
        return json({ branded: false, reason: "domain_not_verified" });
      if (!branding) {
        const label = host.split(".")[0];
        // Subdomain-first: a claimed subdomain is owned by construction
        // (unique + set by an agency admin), so it serves immediately even
        // while a custom domain is still pending verification.
        branding = await one(env, `SELECT * FROM branding WHERE subdomain=?`, label).catch(() => null);
      }
      if (!branding) return json({ branded: false, reason: "unknown_host" });
      return json({ branded: true, branding: presentBranding(branding) });
    }
    if (seg[1] === "clients" && seg[2] === "invite" && seg[3] === "accept" && req.method === "POST") {
      const d = await bodyJSON(req);
      if (!d.token || !isEmail(d.email || "")) return failCode("Invite token and email are required.");
      const member = await one(env, `SELECT * FROM client_members WHERE invite_token_hash=? AND email=?`,
        await sha256Hex(String(d.token)), String(d.email).toLowerCase()).catch(() => null);
      if (!member) return failCode("This invite is not valid.", 404, "not_found");
      if (member.invite_expires_at && member.invite_expires_at < nowISO())
        return failCode("This invite has expired. Ask your agency to send a new one.", 410, "invite_expired");
      const client = await one(env, `SELECT * FROM clients WHERE id=?`, member.client_id);
      if (!client) return failCode("This invite is not valid.", 404, "not_found");
      const workspaceId = client.workspace_org_id || client.org_id;
      let user = await one(env, `SELECT * FROM users WHERE email=?`, String(d.email).toLowerCase());
      if (user && user.org_id !== workspaceId)
        return failCode("That email already belongs to another workspace. Use a different email for client access.", 409, "email_in_use");
      if (!user) {
        if (!d.password || String(d.password).length < 8) return failCode("Choose a password of at least 8 characters.");
        const id = uid();
        await run(env, `INSERT INTO users (id, org_id, email, name, password_hash, role, created_at) VALUES (?,?,?,?,?,?,?)`,
          id, workspaceId, String(d.email).toLowerCase(), d.name || client.name,
          await hashPassword(String(d.password)), "client", nowISO());
        user = await one(env, `SELECT * FROM users WHERE id=?`, id);
      } else if (d.password && !(await verifyPassword(String(d.password), user.password_hash))) {
        return failCode("That password does not match the existing account.", 401, "invalid_password");
      }
      await run(env, `UPDATE client_members SET user_id=?, status='active', invite_token_hash=NULL, updated_at=? WHERE id=?`,
        user.id, nowISO(), member.id);
      try { await run(env, `UPDATE users SET client_id=? WHERE id=?`, client.id, user.id); } catch {}
      await ensureMembership(env, deps, user.id, workspaceId, "client");
      try { await run(env, `UPDATE users SET active_org_id=? WHERE id=?`, workspaceId, user.id); } catch {}
      const campaigns = await all(env, `SELECT campaign_id FROM client_campaigns WHERE client_id=? AND org_id=?`, client.id, workspaceId);
      const token = deps.v2?.issueToken ? await deps.v2.issueToken(env, user) : null;
      return json({ token, user: { id: user.id, email: user.email, name: user.name || null, role: "client",
          org_id: workspaceId, avatar_url: avatarUrlFor(user), initials: initialsFor(user.name, user.email) },
        client: presentClient(client), client_campaign_ids: campaigns.map((c) => c.campaign_id) });
    }
    return null;
  }

  async function routes(req, env, url, seg, auth) {
    if (!["clients", "branding", "agency", "reseller"].includes(seg[1])) return null;
    if (!auth) return failCode("Sign in required.", 401, "unauthorized");
    const method = req.method, orgId = auth.org_id;

    if (seg[1] === "branding") {
      if (method === "GET") {
        const branding = await brandingFor(env, orgId);
        return json({ branding: presentBranding(branding), dns: dnsInstructions(env, branding) });
      }
      const denied = requireRole(auth, ["owner", "admin"]); if (denied) return denied;
      const w = requireWrite(auth); if (w) return w;
      if (seg[2] === "verify" && method === "POST") return json(await verifyDomain(env, orgId));
      if (method === "PUT" || method === "POST") {
        const d = await bodyJSON(req);
        if (d.support_email && !isEmail(d.support_email)) return failCode("Support email is not valid.");
        if (d.subdomain) {
          const taken = await one(env, `SELECT org_id FROM branding WHERE subdomain=? AND org_id<>?`,
            String(d.subdomain).toLowerCase().replace(/[^a-z0-9-]/g, ""), orgId);
          if (taken) return failCode("That subdomain is already taken.", 409, "subdomain_taken");
        }
        const branding = await upsertBranding(env, orgId, d);
        return json({ branding: presentBranding(branding), dns: dnsInstructions(env, branding) });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[1] === "agency" && seg[2] === "switcher" && method === "GET") {
      if (auth.role === "client") return failCode("Client access cannot switch workspaces.", 403, "client_forbidden");
      const own = await one(env, `SELECT id, name FROM organizations WHERE id=?`, orgId);
      const clients = await all(env, `SELECT c.id AS client_id, c.name AS client_name, c.workspace_org_id, o.name AS workspace_name
        FROM clients c LEFT JOIN organizations o ON o.id=c.workspace_org_id WHERE c.org_id=? ORDER BY c.created_at DESC`, orgId);
      const grouped = await all(env, `SELECT o.id, o.name FROM workspace_group_members m
        JOIN workspace_groups g ON g.id=m.group_id JOIN organizations o ON o.id=m.org_id WHERE g.owner_org_id=?`, orgId).catch(() => []);
      const seen = new Set();
      const workspaces = [{ id: orgId, name: own?.name || "Workspace", kind: "agency" },
        ...clients.filter((c) => c.workspace_org_id).map((c) => ({ id: c.workspace_org_id,
          name: c.workspace_name || c.client_name, kind: "client", client_id: c.client_id })),
        ...grouped.map((g) => ({ id: g.id, name: g.name, kind: "group" }))]
        .filter((w) => !seen.has(w.id) && seen.add(w.id));
      return json({ current_workspace_id: orgId, workspaces });
    }

    if (seg[1] === "reseller") {
      const isReseller = auth.is_reseller || auth.reseller || ["owner", "admin"].includes(auth.role);
      if (!isReseller) return failCode("Reseller access is required.", 403, "forbidden");
      if (seg[2] === "workspaces" && seg[3] && seg[4] === "api-keys" && method === "POST") {
        if (!(await ownedWorkspace(env, auth, seg[3])))
          return failCode("That workspace is not owned by your agency.", 403, "not_owned_workspace");
        const d = await bodyJSON(req);
        return json(await mintApiKey(env, seg[3], d.name || "Reseller key", { key_type: "reseller", user_id: auth.user_id }), 201);
      }
      return failCode("Not found.", 404, "not_found");
    }

    // /api/clients/*
    if (seg[2] === "me" && !seg[3] && method === "GET") {
      if (auth.role !== "client") return failCode("This endpoint is for client logins.", 403, "forbidden");
      const member = auth.client_id
        ? await one(env, `SELECT * FROM client_members WHERE client_id=? AND org_id=?`, auth.client_id, orgId)
        : await one(env, `SELECT * FROM client_members WHERE org_id=? AND (user_id=? OR email=?)`, orgId, auth.user_id || "", auth.email || "");
      if (!member) return failCode("No client access is linked to this login.", 403, "client_forbidden");
      const client = await one(env, `SELECT * FROM clients WHERE id=?`, member.client_id);
      const campaigns = await all(env, `SELECT cc.campaign_id, c.name, c.status FROM client_campaigns cc
        JOIN campaigns c ON c.id=cc.campaign_id AND c.org_id=cc.org_id WHERE cc.client_id=? AND cc.org_id=?`, client.id, orgId);
      const branding = await brandingFor(env, orgId);
      return json({ client: presentClient(client), campaigns, branding: presentBranding(branding),
        hidden_labels: parseJSON(client.hidden_labels, []) });
    }
    if (seg[2] === "me" && seg[3] === "campaigns" && method === "GET") {
      if (auth.role !== "client") return failCode("This endpoint is for client logins.", 403, "forbidden");
      const denied = clientGuard({ ...auth, client_pages: auth.client_pages || CLIENT_PAGES }, "campaigns");
      if (denied && auth.permission_level === "unibox_only") return denied;
      const member = auth.client_id
        ? await one(env, `SELECT * FROM client_members WHERE client_id=? AND org_id=?`, auth.client_id, orgId)
        : await one(env, `SELECT * FROM client_members WHERE org_id=? AND (user_id=? OR email=?)`, orgId, auth.user_id || "", auth.email || "");
      if (!member) return json([]);
      return json(await all(env, `SELECT c.id, c.name, c.status, c.created_at FROM client_campaigns cc
        JOIN campaigns c ON c.id=cc.campaign_id AND c.org_id=cc.org_id
        WHERE cc.client_id=? AND cc.org_id=? ORDER BY c.created_at DESC`, member.client_id, orgId));
    }
    if (seg[2] === "permissions-matrix" && method === "GET") {
      return json({ pages: CLIENT_PAGES, matrix: PERMISSION_MATRIX,
        note: "Partial access shares only the pages you tick. Settings, billing and API keys are never shared with clients." });
    }

    const denied = requireRole(auth, ["owner", "admin"]); if (denied) return denied;
    if (method !== "GET") { const w = requireWrite(auth); if (w) return w; }

    if (!seg[2]) {
      if (method === "GET") {
        const rows = await all(env, `SELECT * FROM clients WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json(rows.map(presentClient));
      }
      if (method === "POST") {
        const d = await bodyJSON(req);
        if (!d.name) return failCode("Client name is required.");
        let workspaceId = d.workspace_org_id || null;
        if (workspaceId && !(await ownedWorkspace(env, auth, workspaceId)))
          return failCode("That workspace is not owned by your agency.", 403, "not_owned_workspace");
        if (d.create_workspace && !workspaceId) {
          workspaceId = uid();
          await run(env, `INSERT INTO organizations (id, name, created_at) VALUES (?,?,?)`, workspaceId, String(d.name).slice(0, 160), nowISO());
          try { await run(env, `UPDATE organizations SET agency_org_id=?, is_client_workspace=1 WHERE id=?`, orgId, workspaceId); } catch {}
          if (auth.user_id) await ensureMembership(env, deps, auth.user_id, workspaceId, "owner");
          if (d.seed && deps.seedWorkspace) await deps.seedWorkspace(env, workspaceId, d.name).catch(() => {});
        }
        const level = ["full", "partial", "unibox_only"].includes(d.permission_level) ? d.permission_level : "partial";
        const pages = (Array.isArray(d.pages) ? d.pages : []).filter((p) => CLIENT_PAGES.includes(p));
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO clients (id, org_id, workspace_org_id, name, email, status, permission_level, pages, hidden_labels, notify_emails, quotas, reseller, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, workspaceId, String(d.name).slice(0, 160),
          d.email && isEmail(d.email) ? d.email.toLowerCase() : null, "active", level,
          JSON.stringify(pages), JSON.stringify(d.hidden_labels || []),
          JSON.stringify((d.notify_emails || []).filter((e) => isEmail(e))),
          JSON.stringify(d.quotas || {}), d.reseller ? 1 : 0, t, t);
        await logActivity(env, orgId, "client_created", "client", id, "Client " + d.name + " created");
        return json(presentClient(await getClient(env, auth, id)), 201);
      }
      return failCode("Not found.", 404, "not_found");
    }
    const client = await getClient(env, auth, seg[2]);
    if (!client) return failCode("Client not found.", 404, "not_found");
    const workspaceId = client.workspace_org_id || orgId;
    if (!seg[3]) {
      if (method === "GET") {
        const members = await all(env, `SELECT id, email, status, user_id, created_at FROM client_members WHERE client_id=?`, client.id);
        const campaigns = await all(env, `SELECT campaign_id FROM client_campaigns WHERE client_id=?`, client.id);
        return json({ ...presentClient(client), members, campaign_ids: campaigns.map((c) => c.campaign_id) });
      }
      if (method === "PATCH") {
        const d = await bodyJSON(req);
        const level = ["full", "partial", "unibox_only"].includes(d.permission_level) ? d.permission_level : client.permission_level;
        await run(env, `UPDATE clients SET name=?, email=?, status=?, permission_level=?, pages=?, hidden_labels=?, notify_emails=?, quotas=?, reseller=?, updated_at=? WHERE id=? AND org_id=?`,
          String(d.name || client.name).slice(0, 160),
          d.email === undefined ? client.email : (isEmail(d.email) ? d.email.toLowerCase() : null),
          d.status || client.status, level,
          JSON.stringify(d.pages === undefined ? parseJSON(client.pages, []) : d.pages.filter((p) => CLIENT_PAGES.includes(p))),
          JSON.stringify(d.hidden_labels === undefined ? parseJSON(client.hidden_labels, []) : d.hidden_labels),
          JSON.stringify((d.notify_emails === undefined ? parseJSON(client.notify_emails, []) : d.notify_emails).filter((e) => isEmail(e))),
          JSON.stringify(d.quotas === undefined ? parseJSON(client.quotas, {}) : d.quotas),
          d.reseller === undefined ? client.reseller : (d.reseller ? 1 : 0), nowISO(), client.id, orgId);
        return json(presentClient(await getClient(env, auth, client.id)));
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM client_campaigns WHERE client_id=?`, client.id);
        await run(env, `DELETE FROM client_members WHERE client_id=?`, client.id);
        await run(env, `DELETE FROM clients WHERE id=? AND org_id=?`, client.id, orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[3] === "invite" && method === "POST") {
      const d = await bodyJSON(req);
      const email = String(d.email || client.email || "").toLowerCase();
      if (!isEmail(email)) return failCode("A valid client email is required.");
      const token = uid().replace(/-/g, "") + uid().replace(/-/g, "");
      const expires = new Date(Date.now() + 7 * 86400000).toISOString();
      const existing = await one(env, `SELECT id FROM client_members WHERE client_id=? AND email=?`, client.id, email);
      if (existing) await run(env, `UPDATE client_members SET invite_token_hash=?, invite_expires_at=?, status='invited', updated_at=? WHERE id=?`,
        await sha256Hex(token), expires, nowISO(), existing.id);
      else await run(env, `INSERT INTO client_members (id, org_id, client_id, email, status, invite_token_hash, invite_expires_at, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`, uid(), workspaceId, client.id, email, "invited", await sha256Hex(token), expires, nowISO(), nowISO());
      return json({ email, invite_token: token, expires_at: expires,
        invite_path: "/?client_invite=" + token, note: "Share this invite link with your client. It expires in 7 days." }, 201);
    }
    if (seg[3] === "members") {
      if (method === "GET") return json(await all(env, `SELECT id, email, status, user_id, created_at FROM client_members WHERE client_id=?`, client.id));
      if (method === "DELETE" && seg[4]) {
        await run(env, `DELETE FROM client_members WHERE id=? AND client_id=?`, seg[4], client.id);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[3] === "permissions") {
      if (method === "GET") return json({ permission_level: client.permission_level,
        pages: parseJSON(client.pages, []), hidden_labels: parseJSON(client.hidden_labels, []),
        matrix: PERMISSION_MATRIX, available_pages: CLIENT_PAGES });
      if (method === "PUT" || method === "PATCH") {
        const d = await bodyJSON(req);
        const level = ["full", "partial", "unibox_only"].includes(d.permission_level) ? d.permission_level : client.permission_level;
        await run(env, `UPDATE clients SET permission_level=?, pages=?, hidden_labels=?, updated_at=? WHERE id=? AND org_id=?`,
          level, JSON.stringify((d.pages || []).filter((p) => CLIENT_PAGES.includes(p))),
          JSON.stringify(d.hidden_labels || parseJSON(client.hidden_labels, [])), nowISO(), client.id, orgId);
        return json({ permission_level: level, pages: (d.pages || []).filter((p) => CLIENT_PAGES.includes(p)) });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[3] === "campaigns") {
      if (method === "GET") return json(await all(env, `SELECT cc.campaign_id, c.name, c.status FROM client_campaigns cc
        LEFT JOIN campaigns c ON c.id=cc.campaign_id AND c.org_id=cc.org_id WHERE cc.client_id=? AND cc.org_id=?`, client.id, workspaceId));
      if (method === "PUT" || method === "POST") {
        const d = await bodyJSON(req);
        const ids = Array.isArray(d.campaign_ids) ? d.campaign_ids : [d.campaign_id].filter(Boolean);
        for (const cid of ids) {
          const campaign = await one(env, `SELECT id FROM campaigns WHERE id=? AND org_id=?`, cid, workspaceId);
          if (!campaign) return failCode("Campaign not found in the client workspace.", 404, "not_found");
        }
        if (method === "PUT") await run(env, `DELETE FROM client_campaigns WHERE client_id=? AND org_id=?`, client.id, workspaceId);
        for (const cid of ids)
          await run(env, `INSERT OR IGNORE INTO client_campaigns (id, org_id, client_id, campaign_id, created_at) VALUES (?,?,?,?,?)`,
            uid(), workspaceId, client.id, cid, nowISO());
        return json({ campaign_ids: ids });
      }
      if (method === "DELETE" && seg[4]) {
        await run(env, `DELETE FROM client_campaigns WHERE client_id=? AND campaign_id=?`, client.id, seg[4]);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[3] === "branding") {
      if (!(await ownedWorkspace(env, auth, workspaceId)))
        return failCode("That workspace is not owned by your agency.", 403, "not_owned_workspace");
      if (method === "GET") {
        const branding = await brandingFor(env, workspaceId);
        return json({ branding: presentBranding(branding), dns: dnsInstructions(env, branding) });
      }
      if (method === "PUT" || method === "POST") {
        if (seg[4] === "verify") return json(await verifyDomain(env, workspaceId));
        const branding = await upsertBranding(env, workspaceId, await bodyJSON(req));
        return json({ branding: presentBranding(branding), dns: dnsInstructions(env, branding) });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[3] === "usage" && method === "GET") {
      return json({ client_id: client.id, workspace_org_id: workspaceId,
        quotas: parseJSON(client.quotas, {}), usage: await usageFor(env, workspaceId, client.id) });
    }
    if (seg[3] === "api-keys") {
      if (method === "GET") return json(await all(env,
        `SELECT id, name, key_prefix, last_used_at, created_at FROM api_keys WHERE org_id=? ORDER BY created_at DESC`, workspaceId));
      if (method === "POST") {
        if (!client.reseller && !auth.is_reseller && !auth.reseller)
          return failCode("Turn on reseller access for this client before minting API keys for their workspace.", 403, "reseller_required");
        if (!(await ownedWorkspace(env, auth, workspaceId)))
          return failCode("That workspace is not owned by your agency.", 403, "not_owned_workspace");
        const d = await bodyJSON(req);
        return json(await mintApiKey(env, workspaceId, d.name || client.name + " key",
          { key_type: "client", client_id: client.id, role: "client",
            access_level: d.access_level === "read" ? "read" : "full", user_id: auth.user_id }), 201);
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[3] === "webhooks" && method === "GET") {
      return json(await all(env, `SELECT id, name, url, event_type, enabled, created_at FROM webhooks WHERE org_id=? ORDER BY created_at DESC`, workspaceId)
        .catch(() => []));
    }
    if (seg[3] === "notifications" && method === "GET") {
      return json(await all(env, `SELECT * FROM client_notifications WHERE client_id=? ORDER BY created_at DESC LIMIT 100`, client.id));
    }
    return failCode("Not found.", 404, "not_found");
  }

  async function onPositiveReply(env, ctx = {}) {
    const orgId = ctx.org_id || ctx.workspace_org_id;
    if (!orgId) return [];
    const clients = await all(env, `SELECT * FROM clients WHERE workspace_org_id=? OR org_id=?`, orgId, orgId).catch(() => []);
    const notified = [];
    for (const client of clients) {
      if (ctx.campaign_id) {
        const shared = await one(env, `SELECT id FROM client_campaigns WHERE client_id=? AND campaign_id=?`, client.id, ctx.campaign_id);
        if (!shared) continue;
      }
      const recipients = parseJSON(client.notify_emails, []);
      if (!recipients.length) continue;
      await run(env, `INSERT INTO client_notifications (id, org_id, client_id, kind, recipients, payload, status, created_at)
        VALUES (?,?,?,?,?,?,?,?)`, uid(), orgId, client.id, "positive_reply", JSON.stringify(recipients),
        JSON.stringify({ campaign_id: ctx.campaign_id || null, contact_email: ctx.contact_email || null }),
        "recorded", nowISO());
      notified.push({ client_id: client.id, recipients });
    }
    return notified;
  }

  const ui = `<script>
function viewAgency() {
  loading("Agency");
  Promise.all([safe(api("/api/clients"), []), safe(api("/api/branding"), {}), safe(api("/api/agency/switcher"), { workspaces: [] })])
    .then(function (r) {
      var clients = r[0] || [], branding = (r[1] && r[1].branding) || {}, dns = r[1] && r[1].dns;
      var workspaces = (r[2] && r[2].workspaces) || [];
      var rows = clients.map(function (c) {
        return "<tr><td><span class=\\"strong\\">" + esc(c.name) + "</span><div class=\\"muted\\">" + esc(c.email || "") + "</div></td>"
          + "<td>" + badge(String(c.permission_level).replace(/_/g, " "), "badge-blue") + "</td>"
          + "<td class=\\"muted\\">" + esc((c.pages || []).join(", ") || "No pages shared yet") + "</td>"
          + "<td><button class=\\"btn-ghost\\" onclick=\\"inviteClient(" + q(c.id) + ")\\">Invite</button> "
          + "<button class=\\"btn-ghost\\" onclick=\\"clientPermissions(" + q(c.id) + ")\\">Permissions</button> "
          + "<button class=\\"btn-ghost\\" onclick=\\"shareCampaigns(" + q(c.id) + ")\\">Share campaigns</button></td></tr>";
      });
      var switcher = workspaces.map(function (w) {
        return "<tr><td><span class=\\"strong\\">" + esc(w.name) + "</span></td><td>" + badge(w.kind, "badge-gray") + "</td></tr>";
      });
      shell(head("Agency", "Client logins see only the pages and campaigns you share. Branding appears on their portal once your domain verifies.",
        '<button class="btn" onclick="newClient()">New client</button> <button class="btn-ghost" onclick="editBranding()">Edit branding</button>')
        + table(["Client", "Access", "Shared pages", "Actions"], rows)
        + '<div class="card"><h2>Your branding</h2><p class="muted">'
        + esc(branding.name || "No brand name set yet") + " · Domain: " + esc(branding.domain || "not set")
        + " (" + esc(String(branding.domain_status || "unverified").replace(/_/g, " ")) + ")"
        + (branding.subdomain ? " · Subdomain: " + esc(branding.subdomain) : "") + "</p>"
        + (dns ? '<p class="muted">To verify, add a CNAME from ' + esc(dns.cname.host) + " to " + esc(dns.cname.target)
          + ", or a TXT record at " + esc(dns.txt.host) + " with the value shown when you save branding. Branded login stays off until verification passes.</p>"
          + '<button class="btn-ghost" onclick="verifyBrandingDomain()">Verify domain</button>' : "")
        + "</div>"
        + '<div class="card"><h2>Workspaces you can switch to</h2></div>'
        + table(["Workspace", "Kind"], switcher)
        + '<div id="agency-workspaces"></div>');
      if (window.renderAgencyWorkspaces) window.renderAgencyWorkspaces(document.getElementById("agency-workspaces"));
    }).catch(function (e) { failView("Agency", e); });
}
function newClient() {
  openForm("New client", [{ name: "name", label: "Client name" }, { name: "email", label: "Client email" },
    { name: "permission_level", label: "Access level", type: "select",
      options: [["partial", "Selected pages"], ["full", "All client pages"], ["unibox_only", "Unibox only"]] },
    { name: "pages", label: "Shared pages", help: "Comma separated: mailboxes, lists, campaigns, unibox, prospects, analytics" },
    { name: "notify_emails", label: "Positive reply notifications", help: "Email addresses separated by commas." },
    { name: "create_workspace", label: "Create a separate workspace for this client", type: "checkbox" }], function (d) {
    d.pages = String(d.pages || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    d.notify_emails = String(d.notify_emails || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    return api("/api/clients", { method: "POST", body: d }).then(function () { toast("Client created.", "success"); });
  }, "Create client");
}
function inviteClient(id) {
  openForm("Invite client", [{ name: "email", label: "Client email" }], function (d) {
    return api("/api/clients/" + id + "/invite", { method: "POST", body: d }).then(function (r) {
      toast("Invite link ready: " + location.origin + r.invite_path, "success");
      return true;
    });
  }, "Create invite link");
}
function clientPermissions(id) {
  openForm("Client permissions", [
    { name: "permission_level", label: "Access level", type: "select",
      options: [["partial", "Selected pages"], ["full", "All client pages"], ["unibox_only", "Unibox only"]] },
    { name: "pages", label: "Shared pages", help: "Comma separated: mailboxes, lists, campaigns, unibox, prospects, analytics" },
    { name: "hidden_labels", label: "Hidden labels", help: "Label names separated by commas. Clients never see these." }], function (d) {
    d.pages = String(d.pages || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    d.hidden_labels = String(d.hidden_labels || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    return api("/api/clients/" + id + "/permissions", { method: "PUT", body: d }).then(function () {
      toast("Client permissions saved.", "success");
    });
  }, "Save permissions");
}
function shareCampaigns(id) {
  safe(api("/api/campaigns"), []).then(function (campaigns) {
    if (!campaigns.length) { toast("Create a campaign first, then share it with this client.", "error"); return; }
    openForm("Share campaigns", [{ name: "campaign_ids", label: "Campaigns to share",
      help: "Paste campaign names separated by commas. Only these campaigns are visible to the client. Available: "
        + campaigns.map(function (c) { return c.name; }).join(", ") }], function (d) {
      var names = String(d.campaign_ids || "").split(",").map(function (s) { return s.trim().toLowerCase(); });
      var ids = campaigns.filter(function (c) { return names.indexOf(String(c.name).toLowerCase()) >= 0; })
        .map(function (c) { return c.id; });
      if (!ids.length) throw new Error("No matching campaign names were found.");
      return api("/api/clients/" + id + "/campaigns", { method: "PUT", body: { campaign_ids: ids } })
        .then(function () { toast("Shared " + ids.length + " campaign(s) with the client.", "success"); });
    }, "Save sharing");
  });
}
function editBranding() {
  openForm("Branding", [{ name: "name", label: "Brand name" }, { name: "logo_url", label: "Logo address" },
    { name: "favicon_url", label: "Favicon address" }, { name: "support_email", label: "Support email" },
    { name: "subdomain", label: "Portal subdomain", help: "Your client portal address label, available right away." },
    { name: "domain", label: "Custom portal domain", help: "Branded login turns on only after DNS verification passes." }], function (d) {
    return api("/api/branding", { method: "PUT", body: d }).then(function () { toast("Branding saved.", "success"); });
  }, "Save branding");
}
function verifyBrandingDomain() {
  api("/api/branding/verify", { method: "POST", body: {} }).then(function (r) {
    toast(r.detail || "Verification finished.", r.ok ? "success" : "error"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
registerSection("agency", "Agency", viewAgency);
</script>`;

  const openapi = [
    ["GET", "/api/clients", "List clients"], ["POST", "/api/clients", "Create a client"],
    ["GET", "/api/clients/{id}", "Client detail"], ["PATCH", "/api/clients/{id}", "Update a client"],
    ["DELETE", "/api/clients/{id}", "Delete a client"],
    ["POST", "/api/clients/{id}/invite", "Invite a client login"],
    ["POST", "/api/clients/invite/accept", "Accept a client invite"],
    ["GET", "/api/clients/me", "Current client login, shared campaigns and branding"],
    ["GET", "/api/clients/me/campaigns", "Campaigns shared with the current client"],
    ["GET", "/api/clients/permissions-matrix", "Client permission matrix"],
    ["GET", "/api/clients/{id}/permissions", "Client permissions"],
    ["PUT", "/api/clients/{id}/permissions", "Set client permissions and hidden labels"],
    ["GET", "/api/clients/{id}/campaigns", "Campaigns shared with a client"],
    ["PUT", "/api/clients/{id}/campaigns", "Replace campaigns shared with a client"],
    ["GET", "/api/branding", "Workspace branding and DNS instructions"],
    ["PUT", "/api/branding", "Update branding, subdomain and custom domain"],
    ["POST", "/api/branding/verify", "Verify the custom branding domain"],
    ["GET", "/api/branding/resolve", "Resolve branding for a host, verified domains only"],
    ["GET", "/api/clients/{id}/branding", "Client workspace branding"],
    ["PUT", "/api/clients/{id}/branding", "Update client workspace branding"],
    ["GET", "/api/agency/switcher", "Agency workspace switcher list"],
    ["GET", "/api/clients/{id}/usage", "Per-client quotas and usage"],
    ["GET", "/api/clients/{id}/api-keys", "Client workspace API keys"],
    ["POST", "/api/clients/{id}/api-keys", "Mint an API key for an owned client workspace (reseller)"],
    ["GET", "/api/clients/{id}/webhooks", "Client workspace webhooks"],
    ["POST", "/api/reseller/workspaces/{id}/api-keys", "Mint an API key for an owned workspace (reseller)"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Agency" }));

  return { tables: TABLES, columns: COLUMNS, routes, publicRoutes, queue: async () => false,
    cron: async () => {}, hooks: { positive_reply: onPositiveReply, "lead.interested": onPositiveReply },
    ui, openapi, onPositiveReply, ownedWorkspace, mintApiKey };
}
