// S24 — Workspace groups, templates, lifecycle, privacy (P1-9).
// Cross-workspace actions require ownership (agency_org_id, an owned group,
// or instance admin); everything else is denied.
import { failCode, requireRole, requireWrite } from "./shared.js";
import { ensureMembership, validateWorkspaceName } from "../account.js";

const TABLES = [
  `CREATE TABLE IF NOT EXISTS workspace_groups (id TEXT PRIMARY KEY, owner_org_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS workspace_group_members (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, org_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL, UNIQUE(group_id, org_id))`,
  `CREATE TABLE IF NOT EXISTS impersonation_log (id TEXT PRIMARY KEY, actor_org_id TEXT NOT NULL, actor_user_id TEXT, target_org_id TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS workspace_templates (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, definition TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS workspace_provisioning_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, new_org_id TEXT, template_id TEXT, status TEXT NOT NULL DEFAULT 'running', items TEXT, created_at TEXT NOT NULL, completed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS connect_links (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, provider TEXT NOT NULL, mailbox_email TEXT, label TEXT, token_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', expires_at TEXT NOT NULL, used_at TEXT, created_by TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS privacy_requests (id TEXT PRIMARY KEY, org_id TEXT, email TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'received', detail TEXT, created_at TEXT NOT NULL, completed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS retention_policies (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, data_type TEXT NOT NULL, retention_days INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, data_type))`,
  `CREATE INDEX IF NOT EXISTS idx_ws_group_members_org ON workspace_group_members(org_id)`,
  `CREATE INDEX IF NOT EXISTS idx_connect_links_org ON connect_links(org_id, created_at)`,
];
const COLUMNS = {
  organizations: [["agency_org_id", "TEXT"], ["status", "TEXT NOT NULL DEFAULT 'active'"],
    ["is_client_workspace", "INTEGER NOT NULL DEFAULT 0"], ["is_template", "INTEGER NOT NULL DEFAULT 0"]],
};
function parseJSON(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }
export function deepLink(base, workspaceId, page = "dashboard", id = null) {
  const root = String(base || "").replace(/\/$/, "");
  const params = new URLSearchParams({ workspace: workspaceId || "", section: page });
  if (id) params.set("id", id);
  return root + "/?" + params.toString();
}

export function createWorkspaces(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, sha256Hex, isEmail, clampInt, esc } = deps;

  async function ownedWorkspace(env, auth, workspaceId) {
    if (!auth || !workspaceId) return false;
    if (workspaceId === auth.org_id) return true;
    if (Array.isArray(auth.owned_workspace_ids) && auth.owned_workspace_ids.includes(workspaceId)) return true;
    if (!env) return false;
    const org = await one(env, `SELECT id, agency_org_id FROM organizations WHERE id=?`, workspaceId).catch(() => null);
    if (org && org.agency_org_id === auth.org_id) return true;
    const grouped = await one(env, `SELECT m.id FROM workspace_group_members m JOIN workspace_groups g ON g.id=m.group_id
      WHERE m.org_id=? AND g.owner_org_id=?`, workspaceId, auth.org_id).catch(() => null);
    if (grouped) return true;
    if (deps.v2?.isInstanceAdmin && await deps.v2.isInstanceAdmin(env, auth)) return true;
    return false;
  }
  // Coordinator wires this into authenticate(): when X-Impersonate-Org is
  // present, the returned scope replaces auth.org_id for the request.
  async function resolveImpersonation(env, req, auth) {
    const target = req?.headers?.get?.("X-Impersonate-Org") || req?.headers?.get?.("x-impersonate-org");
    if (!target) return null;
    if (!auth || !["owner", "admin"].includes(auth.role || "") && !auth.is_reseller && !auth.reseller)
      return { error: failCode("Impersonation requires an agency owner or admin login.", 403, "impersonation_forbidden") };
    if (!(await ownedWorkspace(env, auth, target)))
      return { error: failCode("That workspace is not owned by your agency.", 403, "impersonation_forbidden") };
    const org = env ? await one(env, `SELECT status FROM organizations WHERE id=?`, target).catch(() => null) : null;
    if (env) {
      await run(env, `INSERT INTO impersonation_log (id, actor_org_id, actor_user_id, target_org_id, reason, created_at) VALUES (?,?,?,?,?,?)`,
        uid(), auth.org_id, auth.user_id || null, target, req.headers.get("X-Impersonate-Reason") || null, nowISO()).catch(() => {});
      await logActivity(env, target, "workspace_impersonated", "organization", target,
        "Agency workspace " + auth.org_id + " opened this workspace", auth.email || "agency").catch(() => {});
    }
    return { ...auth, org_id: target, workspace_id: target, impersonated: true,
      impersonator_org_id: auth.org_id, impersonator_user_id: auth.user_id || null,
      workspace_status: org?.status || "active" };
  }
  async function counts(env, orgId) {
    const count = async (sql) => (await one(env, sql, orgId).catch(() => ({ n: 0 })))?.n || 0;
    return {
      members: await count(`SELECT COUNT(*) AS n FROM users WHERE org_id=?`),
      mailboxes: await count(`SELECT COUNT(*) AS n FROM mailboxes WHERE org_id=?`),
      contacts: await count(`SELECT COUNT(*) AS n FROM contacts WHERE org_id=?`),
      campaigns: await count(`SELECT COUNT(*) AS n FROM campaigns WHERE org_id=?`),
      active_campaigns: await count(`SELECT COUNT(*) AS n FROM campaigns WHERE org_id=? AND status IN ('active','running','launched','sending')`),
      queued_sends: await count(`SELECT COUNT(*) AS n FROM scheduled_sends WHERE org_id=? AND status IN ('queued','scheduled','pending')`),
      sends: await count(`SELECT COUNT(*) AS n FROM scheduled_sends WHERE org_id=? AND status IN ('sent','simulated_sent','delivered')`),
      api_keys: await count(`SELECT COUNT(*) AS n FROM api_keys WHERE org_id=?`),
      webhooks: await count(`SELECT COUNT(*) AS n FROM webhooks WHERE org_id=?`),
    };
  }
  async function copySettings(env, fromOrg, toOrg, categories) {
    const items = [];
    const want = (c) => !categories?.length || categories.includes(c);
    if (want("settings")) {
      try {
        const rows = await all(env, `SELECT key, value_plain, value_encrypted FROM org_settings WHERE org_id=?`, fromOrg);
        let copied = 0, skippedSecrets = 0;
        for (const r of rows) {
          if (r.value_encrypted && !r.value_plain) { skippedSecrets++; continue; }
          await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?,?)
            ON CONFLICT(org_id, key) DO UPDATE SET value_plain=excluded.value_plain, updated_at=excluded.updated_at`,
            toOrg, r.key, null, r.value_plain, nowISO());
          copied++;
        }
        items.push({ item: "settings", status: "done", detail: copied + " settings copied" + (skippedSecrets ? ", " + skippedSecrets + " secret values left behind for you to re-enter" : "") });
      } catch (e) { items.push({ item: "settings", status: "failed", detail: String(e.message || e).slice(0, 200) }); }
    }
    if (want("branding")) {
      try {
        const b = await one(env, `SELECT * FROM branding WHERE org_id=?`, fromOrg);
        if (!b) items.push({ item: "branding", status: "skipped", detail: "No branding set on the source workspace." });
        else {
          await run(env, `INSERT INTO branding (id, org_id, name, logo_url, favicon_url, colors, support_email, domain_status, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET name=excluded.name, logo_url=excluded.logo_url,
              favicon_url=excluded.favicon_url, colors=excluded.colors, support_email=excluded.support_email, updated_at=excluded.updated_at`,
            uid(), toOrg, b.name, b.logo_url, b.favicon_url, b.colors, b.support_email, "unverified", nowISO(), nowISO());
          items.push({ item: "branding", status: "done", detail: "Branding copied. Custom domains are not copied; verify a domain for the new workspace separately." });
        }
      } catch (e) { items.push({ item: "branding", status: "failed", detail: String(e.message || e).slice(0, 200) }); }
    }
    if (want("tags")) {
      try {
        const tags = await all(env, `SELECT name, color FROM tags WHERE org_id=?`, fromOrg);
        for (const t of tags)
          await run(env, `INSERT OR IGNORE INTO tags (id, org_id, name, name_lower, color, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
            uid(), toOrg, t.name, String(t.name).toLowerCase(), t.color || null, nowISO(), nowISO());
        items.push({ item: "tags", status: "done", detail: tags.length + " tags copied" });
      } catch { items.push({ item: "tags", status: "skipped", detail: "Tags are not available yet." }); }
    }
    if (want("variables")) {
      try {
        const vars = await all(env, `SELECT name, default_value FROM custom_variables WHERE org_id=?`, fromOrg);
        for (const v of vars)
          await run(env, `INSERT OR IGNORE INTO custom_variables (id, org_id, name, name_lower, default_value, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
            uid(), toOrg, v.name, String(v.name).toLowerCase(), v.default_value || null, nowISO(), nowISO());
        items.push({ item: "variables", status: "done", detail: vars.length + " variables copied" });
      } catch { items.push({ item: "variables", status: "skipped", detail: "Custom variables are not available yet." }); }
    }
    if (want("webhooks")) {
      try {
        const hooks = await all(env, `SELECT name, url, event_type FROM webhooks WHERE org_id=?`, fromOrg);
        for (const h of hooks)
          await run(env, `INSERT INTO webhooks (id, org_id, name, url, event_type, enabled, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?)`,
            uid(), toOrg, h.name, h.url, h.event_type, nowISO(), nowISO());
        items.push({ item: "webhooks", status: "done", detail: hooks.length + " webhooks copied, left switched off until you review them" });
      } catch (e) { items.push({ item: "webhooks", status: "failed", detail: String(e.message || e).slice(0, 200) }); }
    }
    return items;
  }
  async function provision(env, auth, d) {
    const items = [];
    const newOrgId = uid();
    await run(env, `INSERT INTO organizations (id, name, created_at) VALUES (?,?,?)`,
      newOrgId, String(d.name || "New workspace").slice(0, 160), nowISO());
    try { await run(env, `UPDATE organizations SET agency_org_id=? WHERE id=?`, auth.org_id, newOrgId); } catch {}
    if (auth.user_id) await ensureMembership(env, deps, auth.user_id, newOrgId, "owner");
    items.push({ item: "workspace", status: "done", detail: "Workspace created" });
    const runId = uid();
    await run(env, `INSERT INTO workspace_provisioning_runs (id, org_id, new_org_id, template_id, status, created_at) VALUES (?,?,?,?,?,?)`,
      runId, auth.org_id, newOrgId, d.template_id || null, "running", nowISO());
    let definition = d.items || {};
    if (d.template_id) {
      const template = await one(env, `SELECT * FROM workspace_templates WHERE id=? AND org_id=?`, d.template_id, auth.org_id);
      if (!template) items.push({ item: "template", status: "failed", detail: "Template not found." });
      else definition = { ...parseJSON(template.definition, {}), ...definition };
    }
    if (d.clone_from_org_id) {
      if (!(await ownedWorkspace(env, auth, d.clone_from_org_id)))
        items.push({ item: "clone", status: "failed", detail: "Source workspace is not owned by your agency." });
      else items.push(...await copySettings(env, d.clone_from_org_id, newOrgId,
        definition.categories || ["settings", "branding", "tags", "variables", "webhooks"]));
    }
    // Users: invites only, no email is sent from here.
    if (Array.isArray(definition.users)) {
      let invited = 0; const failures = [];
      for (const u of definition.users) {
        const email = String(u.email || u).toLowerCase();
        if (!isEmail(email)) { failures.push(email || "blank"); continue; }
        try {
          await run(env, `INSERT INTO invites (id, org_id, email, role, token_hash, invited_by, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?)`,
            uid(), newOrgId, email, u.role || "member", await sha256Hex(uid() + email), auth.user_id || null,
            new Date(Date.now() + 7 * 86400000).toISOString(), nowISO());
          invited++;
        } catch { failures.push(email); }
      }
      items.push({ item: "users", status: failures.length && !invited ? "failed" : "done",
        detail: invited + " teammates invited" + (failures.length ? ", could not invite: " + failures.join(", ") : "") });
    }
    if (Array.isArray(definition.tags) && definition.tags.length) {
      try {
        for (const t of definition.tags) {
          const tagName = typeof t === "string" ? t : t.name;
          await run(env, `INSERT OR IGNORE INTO tags (id, org_id, name, name_lower, color, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
            uid(), newOrgId, tagName, String(tagName).toLowerCase(), t.color || null, nowISO(), nowISO());
        }
        items.push({ item: "tags", status: "done", detail: definition.tags.length + " tags created" });
      } catch { items.push({ item: "tags", status: "skipped", detail: "Tags are not available yet." }); }
    }
    if (definition.variables && typeof definition.variables === "object") {
      try {
        for (const [name, value] of Object.entries(definition.variables))
          await run(env, `INSERT OR IGNORE INTO custom_variables (id, org_id, name, name_lower, default_value, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
            uid(), newOrgId, name, String(name).toLowerCase(), String(value ?? ""), nowISO(), nowISO());
        items.push({ item: "variables", status: "done", detail: Object.keys(definition.variables).length + " variables created" });
      } catch { items.push({ item: "variables", status: "skipped", detail: "Custom variables are not available yet." }); }
    }
    let apiKey = null;
    if (definition.token) {
      try {
        const raw = "wmb_" + uid().replace(/-/g, "") + uid().replace(/-/g, "").slice(0, 16);
        await run(env, `INSERT INTO api_keys (id, org_id, user_id, name, key_prefix, key_hash, created_at) VALUES (?,?,?,?,?,?,?)`,
          uid(), newOrgId, auth.user_id || null, definition.token_name || "Provisioned key",
          raw.slice(0, 12), await sha256Hex(raw), nowISO());
        apiKey = raw;
        items.push({ item: "token", status: "done", detail: "API key created and shown once in this response" });
      } catch (e) { items.push({ item: "token", status: "failed", detail: String(e.message || e).slice(0, 200) }); }
    }
    if (definition.webhook?.url) {
      try {
        await run(env, `INSERT INTO webhooks (id, org_id, name, url, event_type, enabled, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)`,
          uid(), newOrgId, definition.webhook.name || "Provisioned webhook", definition.webhook.url,
          definition.webhook.event_type || "*", nowISO(), nowISO());
        items.push({ item: "webhook", status: "done", detail: "Webhook created" });
      } catch (e) { items.push({ item: "webhook", status: "failed", detail: String(e.message || e).slice(0, 200) }); }
    }
    if (definition.branding && typeof definition.branding === "object") {
      try {
        const b = definition.branding;
        await run(env, `INSERT INTO branding (id, org_id, name, logo_url, favicon_url, colors, support_email, domain_status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET name=excluded.name, logo_url=excluded.logo_url,
            favicon_url=excluded.favicon_url, colors=excluded.colors, support_email=excluded.support_email, updated_at=excluded.updated_at`,
          uid(), newOrgId, b.name || d.name || null, b.logo_url || null, b.favicon_url || null,
          JSON.stringify(b.colors || {}), b.support_email || null, "unverified", nowISO(), nowISO());
        items.push({ item: "branding", status: "done", detail: "Branding applied" });
      } catch (e) { items.push({ item: "branding", status: "failed", detail: String(e.message || e).slice(0, 200) }); }
    }
    if (definition.settings && typeof definition.settings === "object") {
      try {
        for (const [key, value] of Object.entries(definition.settings))
          await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?,?)
            ON CONFLICT(org_id, key) DO UPDATE SET value_plain=excluded.value_plain, updated_at=excluded.updated_at`,
            newOrgId, key, null, String(value), nowISO());
        items.push({ item: "settings", status: "done", detail: Object.keys(definition.settings).length + " settings applied" });
      } catch (e) { items.push({ item: "settings", status: "failed", detail: String(e.message || e).slice(0, 200) }); }
    }
    if (d.group_id) {
      const group = await one(env, `SELECT id FROM workspace_groups WHERE id=? AND owner_org_id=?`, d.group_id, auth.org_id);
      if (group) {
        await run(env, `INSERT OR IGNORE INTO workspace_group_members (id, group_id, org_id, role, created_at) VALUES (?,?,?,?,?)`,
          uid(), d.group_id, newOrgId, "member", nowISO());
        items.push({ item: "group", status: "done", detail: "Added to workspace group" });
      } else items.push({ item: "group", status: "failed", detail: "Workspace group not found." });
    }
    const failed = items.filter((i) => i.status === "failed").length;
    const status = failed ? "completed_with_errors" : "completed";
    await run(env, `UPDATE workspace_provisioning_runs SET status=?, items=?, completed_at=? WHERE id=?`,
      status, JSON.stringify(items), nowISO(), runId);
    await logActivity(env, auth.org_id, "workspace_provisioned", "organization", newOrgId,
      "Workspace " + (d.name || "") + " provisioned with " + items.length + " steps, " + failed + " failed");
    return { workspace_id: newOrgId, name: d.name, status, items, api_key: apiKey,
      deep_link: deepLink("", newOrgId, "dashboard") };
  }
  async function privacyExport(env, orgId, email) {
    const contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, email).catch(() => null);
    const inbox = await all(env, `SELECT id, from_email, subject, classification, received_at FROM inbox_messages WHERE org_id=? AND lower(from_email)=?`, orgId, email).catch(() => []);
    const sends = await all(env, `SELECT id, campaign_id, status, scheduled_at, sent_at FROM scheduled_sends WHERE org_id=? AND lower(to_email)=?`, orgId, email).catch(() => []);
    const deals = contact ? await all(env, `SELECT id, title, value_cents, status FROM deals WHERE org_id=? AND contact_id=?`, orgId, contact.id).catch(() => []) : [];
    const suppression = await one(env, `SELECT * FROM suppressions WHERE org_id=? AND email=?`, orgId, email).catch(() => null);
    return { email, contact, inbox_messages: inbox, sends, deals, suppression };
  }
  async function privacyDelete(env, orgId, email) {
    const contact = await one(env, `SELECT id FROM contacts WHERE org_id=? AND email=?`, orgId, email).catch(() => null);
    let removed = { contacts: 0, queued_sends: 0, inbox_anonymized: 0 };
    if (contact) {
      await run(env, `DELETE FROM list_contacts WHERE org_id=? AND contact_id=?`, orgId, contact.id).catch(() => {});
      await run(env, `DELETE FROM contacts WHERE id=? AND org_id=?`, contact.id, orgId);
      removed.contacts = 1;
    }
    const queued = await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE org_id=? AND lower(to_email)=? AND status IN ('queued','scheduled','pending')`, orgId, email).catch(() => ({ n: 0 }));
    await run(env, `DELETE FROM scheduled_sends WHERE org_id=? AND lower(to_email)=? AND status IN ('queued','scheduled','pending')`, orgId, email).catch(() => {});
    removed.queued_sends = queued?.n || 0;
    const inboxCount = await one(env, `SELECT COUNT(*) AS n FROM inbox_messages WHERE org_id=? AND lower(from_email)=?`, orgId, email).catch(() => ({ n: 0 }));
    await run(env, `UPDATE inbox_messages SET from_email='deleted@example.invalid', from_name=NULL, subject=NULL, body=NULL WHERE org_id=? AND lower(from_email)=?`, orgId, email).catch(() => {});
    removed.inbox_anonymized = inboxCount?.n || 0;
    await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
      uid(), orgId, email, "privacy_deletion", "privacy_center", nowISO()).catch(() => {});
    return removed;
  }
  async function enforceRetention(env) {
    const policies = await all(env, `SELECT * FROM retention_policies WHERE enabled=1`).catch(() => []);
    const tables = { tracking_events: "created_at", activity: "created_at", inbox_messages: "received_at",
      webhook_deliveries: "created_at", scheduled_sends: "created_at" };
    let deleted = 0;
    for (const p of policies) {
      const column = tables[p.data_type];
      if (!column) continue;
      const cutoff = new Date(Date.now() - Math.max(1, p.retention_days) * 86400000).toISOString();
      const before = await one(env, `SELECT COUNT(*) AS n FROM ${p.data_type} WHERE org_id=? AND ${column} < ?`, p.org_id, cutoff).catch(() => ({ n: 0 }));
      await run(env, `DELETE FROM ${p.data_type} WHERE org_id=? AND ${column} < ?`, p.org_id, cutoff).catch(() => {});
      deleted += before?.n || 0;
      await run(env, `UPDATE retention_policies SET last_run_at=? WHERE id=?`, nowISO(), p.id).catch(() => {});
    }
    return deleted;
  }

  async function publicRoutes(req, env, url, seg) {
    if (seg[1] === "connect" && seg[2]) {
      const link = await one(env, `SELECT * FROM connect_links WHERE token_hash=?`, await sha256Hex(seg[2])).catch(() => null);
      if (!link) return failCode("This connect link is not valid.", 404, "not_found");
      if (link.status === "used") return failCode("This connect link has already been used. Ask for a new one.", 410, "link_used");
      if (link.expires_at < nowISO()) return failCode("This connect link has expired. Ask for a new one.", 410, "link_expired");
      const org = await one(env, `SELECT name FROM organizations WHERE id=?`, link.org_id).catch(() => null);
      const branding = await one(env, `SELECT name, logo_url, colors FROM branding WHERE org_id=?`, link.org_id).catch(() => null);
      if (req.method === "GET") {
        if ((req.headers.get("accept") || "").includes("text/html")) {
          const name = esc(branding?.name || org?.name || "Warmbly");
          return new Response(`<!doctype html><html><head><meta charset="utf-8"><title>Connect your mailbox</title></head>
<body style="font-family:system-ui;max-width:520px;margin:60px auto;padding:24px;line-height:1.6">
<h1>Connect your mailbox to ${name}</h1>
<p>This link connects a ${esc(link.provider)} mailbox${link.mailbox_email ? " (" + esc(link.mailbox_email) + ")" : ""} to the ${name} workspace. It can be used once and expires ${esc(link.expires_at.slice(0, 10))}.</p>
<p>Continue in the workspace your agency shared with you, or ask them to resend the link if anything looks wrong.</p>
</body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
        }
        return json({ workspace_name: branding?.name || org?.name || null, provider: link.provider,
          mailbox_email: link.mailbox_email, expires_at: link.expires_at, status: link.status });
      }
      if (req.method === "POST" && seg[3] === "claim") {
        await run(env, `UPDATE connect_links SET status='used', used_at=? WHERE id=? AND status='pending'`, nowISO(), link.id);
        const configured = link.provider === "google" || link.provider === "microsoft"
          ? "Provider sign-in opens from the workspace once the agency has connected its Google or Microsoft app."
          : "Add the mailbox credentials in the workspace to finish connecting.";
        return json({ claimed: true, provider: link.provider, workspace_id: link.org_id, next_step: configured });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[1] === "privacy" && seg[2] === "opt-out" && req.method === "POST") {
      const d = await bodyJSON(req);
      const email = String(d.email || "").toLowerCase();
      if (!isEmail(email)) return failCode("A valid email address is required.");
      const orgId = d.workspace_id || d.org_id || null;
      if (orgId) {
        await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at) VALUES (?,?,?,?,?,?)`,
          uid(), orgId, email, "opt_out", "privacy_center", nowISO()).catch(() => {});
        await run(env, `UPDATE contacts SET status='unsubscribed', updated_at=? WHERE org_id=? AND email=?`, nowISO(), orgId, email).catch(() => {});
      }
      await run(env, `INSERT INTO privacy_requests (id, org_id, email, kind, status, created_at, completed_at) VALUES (?,?,?,?,?,?,?)`,
        uid(), orgId, email, "opt_out", "completed", nowISO(), nowISO());
      return json({ opted_out: true, email });
    }
    return null;
  }

  async function routes(req, env, url, seg, auth) {
    if (!["workspaces", "privacy"].includes(seg[1])) return null;
    if (!auth) return failCode("Sign in required.", 401, "unauthorized");
    const method = req.method, orgId = auth.org_id;
    const adminDenied = requireRole(auth, ["owner", "admin"]); if (adminDenied) return adminDenied;
    if (method !== "GET") { const w = requireWrite(auth); if (w) return w; }

    if (seg[1] === "privacy") {
      if (seg[2] === "export" && method === "GET") {
        const email = String(url.searchParams.get("email") || "").toLowerCase();
        if (!isEmail(email)) return failCode("A valid email address is required.");
        await run(env, `INSERT INTO privacy_requests (id, org_id, email, kind, status, created_at, completed_at) VALUES (?,?,?,?,?,?,?)`,
          uid(), orgId, email, "access", "completed", nowISO(), nowISO());
        return json(await privacyExport(env, orgId, email));
      }
      if (seg[2] === "delete" && (method === "POST" || method === "DELETE")) {
        const d = method === "POST" ? await bodyJSON(req) : {};
        const email = String(d.email || url.searchParams.get("email") || "").toLowerCase();
        if (!isEmail(email)) return failCode("A valid email address is required.");
        const removed = await privacyDelete(env, orgId, email);
        await run(env, `INSERT INTO privacy_requests (id, org_id, email, kind, status, detail, created_at, completed_at) VALUES (?,?,?,?,?,?,?,?)`,
          uid(), orgId, email, "deletion", "completed", JSON.stringify(removed), nowISO(), nowISO());
        return json({ deleted: true, email, removed });
      }
      if (seg[2] === "requests") {
        if (method === "GET") return json(await all(env, `SELECT * FROM privacy_requests WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, orgId));
        if (method === "POST") {
          const d = await bodyJSON(req);
          if (!isEmail(d.email || "") || !["opt_out", "deletion", "access"].includes(d.kind))
            return failCode("Email and a request type of opt-out, deletion or access are required.");
          const id = uid();
          await run(env, `INSERT INTO privacy_requests (id, org_id, email, kind, status, created_at) VALUES (?,?,?,?,?,?)`,
            id, orgId, String(d.email).toLowerCase(), d.kind, "received", nowISO());
          return json({ id, status: "received" }, 201);
        }
      }
      if (seg[2] === "retention") {
        if (method === "GET") return json(await all(env, `SELECT * FROM retention_policies WHERE org_id=? ORDER BY data_type`, orgId));
        if (method === "POST" || method === "PUT") {
          const d = await bodyJSON(req);
          const allowed = ["tracking_events", "activity", "inbox_messages", "webhook_deliveries", "scheduled_sends"];
          if (!allowed.includes(d.data_type)) return failCode("Choose a data type: " + allowed.join(", ") + ".");
          const days = clampInt(d.retention_days, 365, 1, 3650);
          await run(env, `INSERT INTO retention_policies (id, org_id, data_type, retention_days, enabled, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT(org_id, data_type) DO UPDATE SET retention_days=excluded.retention_days,
              enabled=excluded.enabled, updated_at=excluded.updated_at`,
            uid(), orgId, d.data_type, days, d.enabled === false ? 0 : 1, nowISO(), nowISO());
          return json({ data_type: d.data_type, retention_days: days });
        }
        if (method === "DELETE" && seg[3]) {
          await run(env, `DELETE FROM retention_policies WHERE id=? AND org_id=?`, seg[3], orgId);
          return json({ deleted: true });
        }
      }
      return failCode("Not found.", 404, "not_found");
    }

    // /api/workspaces/*
    if (seg[2] === "groups") {
      if (!seg[3]) {
        if (method === "GET") {
          const groups = await all(env, `SELECT * FROM workspace_groups WHERE owner_org_id=? ORDER BY created_at DESC`, orgId);
          for (const g of groups)
            g.members = await all(env, `SELECT m.org_id, o.name FROM workspace_group_members m LEFT JOIN organizations o ON o.id=m.org_id WHERE m.group_id=?`, g.id);
          return json(groups);
        }
        if (method === "POST") {
          const d = await bodyJSON(req);
          if (!d.name) return failCode("Group name is required.");
          const id = uid(), t = nowISO();
          await run(env, `INSERT INTO workspace_groups (id, owner_org_id, name, created_at, updated_at) VALUES (?,?,?,?,?)`,
            id, orgId, String(d.name).slice(0, 160), t, t);
          return json({ id, name: d.name }, 201);
        }
      }
      const group = seg[3] ? await one(env, `SELECT * FROM workspace_groups WHERE id=? AND owner_org_id=?`, seg[3], orgId) : null;
      if (seg[3] && !group) return failCode("Workspace group not found.", 404, "not_found");
      if (group && !seg[4]) {
        if (method === "PATCH") {
          const d = await bodyJSON(req);
          await run(env, `UPDATE workspace_groups SET name=?, updated_at=? WHERE id=?`, String(d.name || group.name).slice(0, 160), nowISO(), group.id);
          return json({ updated: true });
        }
        if (method === "DELETE") {
          await run(env, `DELETE FROM workspace_group_members WHERE group_id=?`, group.id);
          await run(env, `DELETE FROM workspace_groups WHERE id=? AND owner_org_id=?`, group.id, orgId);
          return json({ deleted: true });
        }
      }
      if (group && seg[4] === "members") {
        if (method === "POST") {
          const d = await bodyJSON(req);
          if (!(await ownedWorkspace(env, auth, d.workspace_id)))
            return failCode("That workspace is not owned by your agency.", 403, "not_owned_workspace");
          await run(env, `INSERT OR IGNORE INTO workspace_group_members (id, group_id, org_id, role, created_at) VALUES (?,?,?,?,?)`,
            uid(), group.id, d.workspace_id, d.role || "member", nowISO());
          return json({ added: true }, 201);
        }
        if (method === "DELETE" && seg[5]) {
          await run(env, `DELETE FROM workspace_group_members WHERE group_id=? AND org_id=?`, group.id, seg[5]);
          return json({ deleted: true });
        }
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[2] === "impersonate" && method === "POST") {
      const d = await bodyJSON(req);
      const fakeReq = { headers: new Headers({ "X-Impersonate-Org": d.workspace_id || "", "X-Impersonate-Reason": d.reason || "" }) };
      const scope = await resolveImpersonation(env, fakeReq, auth);
      if (!scope || scope.error) return scope?.error || failCode("Impersonation is not available.", 403, "impersonation_forbidden");
      return json({ workspace_id: scope.org_id, impersonated: true,
        header: "X-Impersonate-Org: " + scope.org_id, deep_link: deepLink(url.origin, scope.org_id) });
    }
    if (seg[2] === "impersonation-log" && method === "GET") {
      return json(await all(env, `SELECT * FROM impersonation_log WHERE actor_org_id=? ORDER BY created_at DESC LIMIT 200`, orgId));
    }
    if (seg[2] === "transfer" && method === "POST") {
      const d = await bodyJSON(req);
      const type = d.type, id = d.id, toOrg = d.to_workspace_id || d.to_org_id;
      if (!["mailbox", "contact", "campaign"].includes(type) || !id || !toOrg)
        return failCode("Choose a mailbox, contact or campaign, its id, and the destination workspace.");
      if (!(await ownedWorkspace(env, auth, toOrg)))
        return failCode("The destination workspace is not owned by your agency.", 403, "not_owned_workspace");
      const table = { mailbox: "mailboxes", contact: "contacts", campaign: "campaigns" }[type];
      const entity = await one(env, `SELECT * FROM ${table} WHERE id=? AND org_id=?`, id, orgId);
      if (!entity) return failCode("That " + type + " was not found in your workspace.", 404, "not_found");
      if (type === "contact" || type === "mailbox") {
        const clash = await one(env, `SELECT id FROM ${table} WHERE org_id=? AND email=?`, toOrg, entity.email);
        if (clash) return failCode("The destination workspace already has " + entity.email + ".", 409, "already_exists");
      }
      await run(env, `UPDATE ${table} SET org_id=? WHERE id=? AND org_id=?`, toOrg, id, orgId);
      if (type === "campaign") {
        await run(env, `UPDATE campaign_steps SET org_id=? WHERE campaign_id=? AND org_id=?`, toOrg, id, orgId).catch(() => {});
        await run(env, `DELETE FROM campaign_mailboxes WHERE campaign_id=? AND org_id=?`, id, orgId).catch(() => {});
        await run(env, `UPDATE campaigns SET status='draft', list_id=NULL WHERE id=?`, id).catch(() => {});
      }
      if (type === "contact") await run(env, `DELETE FROM list_contacts WHERE contact_id=? AND org_id=?`, id, orgId).catch(() => {});
      if (type === "mailbox") await run(env, `DELETE FROM campaign_mailboxes WHERE mailbox_id=? AND org_id=?`, id, orgId).catch(() => {});
      await logActivity(env, orgId, type + "_transferred_out", type, id, "Moved to workspace " + toOrg);
      await logActivity(env, toOrg, type + "_transferred_in", type, id, "Moved from workspace " + orgId);
      return json({ transferred: true, type, id, to_workspace_id: toOrg });
    }
    if (seg[2] === "templates") {
      if (!seg[3]) {
        if (method === "GET") return json((await all(env, `SELECT * FROM workspace_templates WHERE org_id=? ORDER BY created_at DESC`, orgId))
          .map((t) => ({ ...t, definition: parseJSON(t.definition, {}) })));
        if (method === "POST") {
          const d = await bodyJSON(req);
          if (!d.name) return failCode("Template name is required.");
          const id = uid(), t = nowISO();
          await run(env, `INSERT INTO workspace_templates (id, org_id, name, definition, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
            id, orgId, String(d.name).slice(0, 160), JSON.stringify(d.definition || {}), t, t);
          return json({ id, name: d.name }, 201);
        }
      }
      const template = seg[3] ? await one(env, `SELECT * FROM workspace_templates WHERE id=? AND org_id=?`, seg[3], orgId) : null;
      if (seg[3] && !template) return failCode("Template not found.", 404, "not_found");
      if (template && method === "DELETE") {
        await run(env, `DELETE FROM workspace_templates WHERE id=? AND org_id=?`, template.id, orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[2] === "provision" && method === "POST") {
      const d = await bodyJSON(req);
      const checked = validateWorkspaceName(d.name);
      if (!checked.ok) return failCode(checked.error, 400, "invalid_name");
      d.name = checked.name;
      return json(await provision(env, auth, d), 201);
    }
    if (seg[2] === "copy-settings" && method === "POST") {
      const d = await bodyJSON(req);
      const fromOrg = d.from_workspace_id || orgId, toOrg = d.to_workspace_id;
      if (!toOrg) return failCode("Destination workspace is required.");
      if (!(await ownedWorkspace(env, auth, fromOrg)) || !(await ownedWorkspace(env, auth, toOrg)))
        return failCode("Both workspaces must be owned by your agency.", 403, "not_owned_workspace");
      return json({ items: await copySettings(env, fromOrg, toOrg, d.categories) });
    }
    if (seg[2] === "usage" && method === "GET") {
      const owned = await all(env, `SELECT id, name FROM organizations WHERE id=? OR agency_org_id=?`, orgId, orgId).catch(() => []);
      const grouped = await all(env, `SELECT o.id, o.name FROM workspace_group_members m JOIN workspace_groups g ON g.id=m.group_id
        JOIN organizations o ON o.id=m.org_id WHERE g.owner_org_id=?`, orgId).catch(() => []);
      const seen = new Set(); const workspaces = [];
      for (const w of [...owned, ...grouped]) {
        if (seen.has(w.id)) continue; seen.add(w.id);
        workspaces.push({ workspace_id: w.id, name: w.name, usage: await counts(env, w.id) });
      }
      const totals = {};
      for (const w of workspaces) for (const [k, v] of Object.entries(w.usage)) totals[k] = (totals[k] || 0) + v;
      return json({ workspaces, totals });
    }
    if (seg[2] === "connect-links") {
      if (method === "GET") return json(await all(env,
        `SELECT id, org_id, provider, mailbox_email, label, status, expires_at, used_at, created_at FROM connect_links WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgId));
      if (method === "POST") {
        const d = await bodyJSON(req);
        const targetOrg = d.workspace_id || orgId;
        if (!(await ownedWorkspace(env, auth, targetOrg)))
          return failCode("That workspace is not owned by your agency.", 403, "not_owned_workspace");
        const provider = ["google", "microsoft", "smtp"].includes(d.provider) ? d.provider : "google";
        const token = uid().replace(/-/g, "") + uid().replace(/-/g, "");
        const expires = new Date(Date.now() + clampInt(d.expires_hours, 72, 1, 720) * 3600000).toISOString();
        const id = uid();
        await run(env, `INSERT INTO connect_links (id, org_id, provider, mailbox_email, label, token_hash, status, expires_at, created_by, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`, id, targetOrg, provider,
          d.mailbox_email && isEmail(d.mailbox_email) ? d.mailbox_email.toLowerCase() : null,
          d.label || null, await sha256Hex(token), "pending", expires, auth.user_id || null, nowISO());
        return json({ id, provider, expires_at: expires, connect_path: "/api/connect/" + token,
          note: "Share this link once. It stops working after first use or expiry." }, 201);
      }
      if (method === "DELETE" && seg[3]) {
        await run(env, `DELETE FROM connect_links WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[2]) {
      const targetId = seg[2];
      if (!(await ownedWorkspace(env, auth, targetId)))
        return failCode("That workspace is not owned by your agency.", 403, "not_owned_workspace");
      const org = await one(env, `SELECT * FROM organizations WHERE id=?`, targetId);
      if (!org) return failCode("Workspace not found.", 404, "not_found");
      if (seg[3] === "impact" && method === "GET") {
        const usage = await counts(env, targetId);
        return json({ workspace_id: targetId, name: org.name, status: org.status || "active", usage,
          turning_off: ["Active campaigns will be paused.", "Queued sends will be held until the workspace is turned back on.",
            "Client logins for this workspace will be blocked.", "Nothing is deleted."] });
      }
      if (seg[3] === "toggle" && method === "POST") {
        const d = await bodyJSON(req);
        const on = d.on === undefined ? (org.status || "active") !== "active" : !!d.on;
        const usage = await counts(env, targetId);
        try { await run(env, `UPDATE organizations SET status=? WHERE id=?`, on ? "active" : "off", targetId); } catch {}
        if (!on) await run(env, `UPDATE campaigns SET status='paused', updated_at=? WHERE org_id=? AND status IN ('active','running','launched','sending')`,
          nowISO(), targetId).catch(() => {});
        await logActivity(env, orgId, on ? "workspace_turned_on" : "workspace_turned_off", "organization", targetId, org.name);
        return json({ workspace_id: targetId, status: on ? "active" : "off", usage,
          note: on ? "Workspace is on. Campaigns stay paused until you resume them." : "Workspace is off and its campaigns are paused." });
      }
      if (seg[3] === "deep-links" && method === "GET") {
        return json({ workspace_id: targetId, links: ["dashboard", "campaigns", "unibox", "mailboxes", "analytics", "agency"]
          .map((page) => ({ page, url: deepLink(url.origin, targetId, page) })) });
      }
      if (!seg[3] && method === "GET")
        return json({ workspace_id: targetId, name: org.name, status: org.status || "active", usage: await counts(env, targetId) });
      if (!seg[3] && (method === "PATCH" || method === "PUT")) {
        const d = await bodyJSON(req);
        const checked = validateWorkspaceName(d.name);
        if (!checked.ok) return failCode(checked.error, 400, "invalid_name");
        const name = checked.name;
        await run(env, `UPDATE organizations SET name=? WHERE id=?`, name, targetId);
        await logActivity(env, orgId, "workspace_renamed", "organization", targetId, name);
        return json({ workspace_id: targetId, name, status: org.status || "active" });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (method === "GET") {
      const owned = await all(env, `SELECT id, name, created_at FROM organizations WHERE id=? OR agency_org_id=? ORDER BY created_at ASC`, orgId, orgId).catch(() => []);
      return json(owned.map((w) => ({ workspace_id: w.id, name: w.name, created_at: w.created_at,
        deep_link: deepLink(url.origin, w.id) })));
    }
    return failCode("Not found.", 404, "not_found");
  }

  const ui = `<script>
window.renderAgencyWorkspaces = function (mount) {
  if (!mount) return;
  Promise.all([safe(api("/api/workspaces/usage"), { workspaces: [] }), safe(api("/api/workspaces/groups"), []),
    safe(api("/api/privacy/retention"), [])]).then(function (r) {
    var usage = (r[0] && r[0].workspaces) || [], groups = r[1] || [], retention = r[2] || [];
    var rows = usage.map(function (w) {
      return "<tr><td><span class=\\"strong\\">" + esc(w.name) + "</span></td><td>" + w.usage.mailboxes + " mailboxes</td>"
        + "<td>" + w.usage.contacts + " contacts</td><td>" + w.usage.active_campaigns + " active campaigns</td>"
        + "<td>" + w.usage.sends + " sends</td>"
        + "<td><button class=\\"btn-ghost\\" onclick=\\"workspaceImpact(" + q(w.workspace_id) + ")\\">On / off</button> "
        + "<button class=\\"btn-ghost\\" onclick=\\"connectLink(" + q(w.workspace_id) + ")\\">Mailbox connect link</button></td></tr>";
    });
    var groupRows = groups.map(function (g) {
      return "<tr><td><span class=\\"strong\\">" + esc(g.name) + "</span></td><td class=\\"muted\\">"
        + esc((g.members || []).map(function (m) { return m.name || m.org_id; }).join(", ") || "No workspaces yet") + "</td></tr>";
    });
    mount.innerHTML = '<div class="card"><h2>Workspaces and usage</h2>'
      + '<p class="muted">Provision a client workspace in one step, group workspaces, and manage privacy requests.</p>'
      + '<div class="row"><button class="btn" onclick="provisionWorkspace()">Provision workspace</button>'
      + '<button class="btn-ghost" onclick="newWorkspaceGroup()">New group</button>'
      + '<button class="btn-ghost" onclick="privacyRequest()">Privacy request</button></div></div>'
      + table(["Workspace", "Mailboxes", "Contacts", "Campaigns", "Sends", "Actions"], rows)
      + '<div class="card"><h2>Workspace groups</h2></div>' + table(["Group", "Workspaces"], groupRows)
      + '<div class="card"><h2>Data retention</h2><p class="muted">'
      + esc(retention.length ? retention.map(function (p) { return p.data_type.replace(/_/g, " ") + ": " + p.retention_days + " days"; }).join(" · ")
        : "No retention policies yet. Add one through the Privacy Center API to prune old events automatically.")
      + "</p></div>";
  }).catch(function () {});
};
function provisionWorkspace() {
  openForm("Provision workspace", [{ name: "name", label: "Workspace name" },
    { name: "users", label: "Teammate emails", help: "Comma separated. They receive invites; no email is sent from here." },
    { name: "tags", label: "Tags", help: "Comma separated." },
    { name: "token", label: "Create an API key for this workspace", type: "checkbox" },
    { name: "webhook_url", label: "Webhook address" },
    { name: "brand_name", label: "Brand name" }], function (d) {
    var items = { users: String(d.users || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean),
      tags: String(d.tags || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean),
      token: !!d.token };
    if (d.webhook_url) items.webhook = { url: d.webhook_url, event_type: "*" };
    if (d.brand_name) items.branding = { name: d.brand_name };
    return api("/api/workspaces/provision", { method: "POST", body: { name: d.name, items: items } }).then(function (r) {
      var failed = (r.items || []).filter(function (i) { return i.status === "failed"; });
      toast("Workspace provisioned" + (failed.length ? " with " + failed.length + " step(s) needing attention." : ".")
        + (r.api_key ? " API key shown once: " + r.api_key : ""), failed.length ? "error" : "success");
    });
  }, "Provision workspace");
}
function newWorkspaceGroup() {
  openForm("New workspace group", [{ name: "name", label: "Group name" }], function (d) {
    return api("/api/workspaces/groups", { method: "POST", body: d }).then(function () { toast("Group created.", "success"); });
  }, "Create group");
}
function workspaceImpact(id) {
  api("/api/workspaces/" + id + "/impact").then(function (r) {
    confirmModal("Turn workspace " + (r.status === "active" ? "off" : "on") + "?",
      r.usage.active_campaigns + " active campaigns, " + r.usage.queued_sends + " queued sends, "
      + r.usage.mailboxes + " mailboxes. " + (r.status === "active" ? r.turning_off.join(" ") : "Campaigns stay paused until you resume them."),
      r.status === "active" ? "Turn off" : "Turn on", function () {
        return api("/api/workspaces/" + id + "/toggle", { method: "POST", body: { on: r.status !== "active" } })
          .then(function () { toast("Workspace updated.", "success"); render(); });
      });
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function connectLink(id) {
  openForm("Mailbox connect link", [{ name: "provider", label: "Provider", type: "select",
      options: [["google", "Google"], ["microsoft", "Microsoft"], ["smtp", "SMTP / IMAP"]] },
    { name: "mailbox_email", label: "Mailbox email" }], function (d) {
    d.workspace_id = id;
    return api("/api/workspaces/connect-links", { method: "POST", body: d }).then(function (r) {
      toast("Connect link ready: " + location.origin + r.connect_path, "success");
      return true;
    });
  }, "Create link");
}
function privacyRequest() {
  openForm("Privacy request", [{ name: "email", label: "Email address" },
    { name: "kind", label: "Request", type: "select",
      options: [["access", "Export their data"], ["deletion", "Delete their data"], ["opt_out", "Opt them out"]] }], function (d) {
    if (d.kind === "access") {
      return api("/api/privacy/export?email=" + encodeURIComponent(d.email)).then(function (r) {
        toast("Export ready: " + (r.contact ? "contact found, " : "no contact, ")
          + (r.inbox_messages || []).length + " messages, " + (r.sends || []).length + " sends.", "success");
        return true;
      });
    }
    if (d.kind === "deletion") {
      return api("/api/privacy/delete", { method: "POST", body: { email: d.email } }).then(function () {
        toast("Their data was deleted and the address suppressed.", "success");
      });
    }
    return api("/api/privacy/requests", { method: "POST", body: d }).then(function () {
      toast("Privacy request recorded.", "success");
    });
  }, "Run request");
}
</script>`;

  const openapi = [
    ["GET", "/api/workspaces", "Workspaces you own"],
    ["GET", "/api/workspaces/groups", "Workspace groups"], ["POST", "/api/workspaces/groups", "Create a workspace group"],
    ["POST", "/api/workspaces/groups/{id}/members", "Add a workspace to a group"],
    ["POST", "/api/workspaces/impersonate", "Validate and log agency impersonation"],
    ["GET", "/api/workspaces/impersonation-log", "Impersonation audit log"],
    ["POST", "/api/workspaces/transfer", "Transfer a mailbox, contact or campaign between owned workspaces"],
    ["GET", "/api/workspaces/templates", "Workspace templates"], ["POST", "/api/workspaces/templates", "Save a workspace template"],
    ["POST", "/api/workspaces/provision", "Provision a workspace in one call with per-item status"],
    ["POST", "/api/workspaces/copy-settings", "Copy settings between owned workspaces"],
    ["GET", "/api/workspaces/usage", "Usage dashboard across owned workspaces"],
    ["GET", "/api/workspaces/{id}/impact", "Workspace on/off impact preview"],
    ["PATCH", "/api/workspaces/{id}", "Rename a workspace you own or administer"],
    ["GET", "/api/me/workspaces", "Workspaces your login can switch to, with your role in each"],
    ["POST", "/api/me/workspaces", "Create a workspace and switch to it"],
    ["POST", "/api/me/workspaces/{id}/switch", "Switch the active workspace (issues a re-scoped session token)"],
    ["PATCH", "/api/me/workspaces/{id}", "Rename a workspace (owner or admin)"],
    ["GET", "/api/profile", "Your profile, including profile picture"],
    ["PATCH", "/api/profile", "Update your profile name"],
    ["POST", "/api/profile/avatar", "Upload or replace your profile picture (PNG/JPEG/GIF/WebP, max 2 MB)"],
    ["DELETE", "/api/profile/avatar", "Remove your profile picture"],
    ["GET", "/api/users/{id}/avatar", "Stable profile picture URL"],
    ["POST", "/api/workspaces/{id}/toggle", "Turn a workspace on or off"],
    ["GET", "/api/workspaces/{id}/deep-links", "Deep links into a workspace"],
    ["GET", "/api/workspaces/connect-links", "Mailbox connect links"],
    ["POST", "/api/workspaces/connect-links", "Create a single-use mailbox connect link"],
    ["GET", "/api/connect/{token}", "Mailbox connect link landing page"],
    ["POST", "/api/connect/{token}/claim", "Claim a mailbox connect link"],
    ["GET", "/api/privacy/export", "Export everything held about an email address"],
    ["POST", "/api/privacy/delete", "Delete and suppress an email address"],
    ["POST", "/api/privacy/opt-out", "Opt an email address out"],
    ["GET", "/api/privacy/requests", "Privacy requests"], ["POST", "/api/privacy/requests", "Record a privacy request"],
    ["GET", "/api/privacy/retention", "Retention policies"], ["POST", "/api/privacy/retention", "Set a retention policy"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Agency" }));

  return { tables: TABLES, columns: COLUMNS, routes, publicRoutes, queue: async () => false,
    cron: async (env) => { await enforceRetention(env).catch(() => {}); },
    hooks: {}, ui, openapi, resolveImpersonation, ownedWorkspace, provision, enforceRetention };
}
