// S29 — Provisioning assistant (P2-1). Assistant on the user's own registrar
// and Google/Microsoft tenant: never resale, never our inventory. Every
// external step is gated on the workspace's own encrypted config; purchases
// additionally require an explicit confirmation in the request body.
import { failCode, requireRole, requireWrite, pageLimit } from "./shared.js";

export const PROVISIONING_GATES = {
  registrar: "Connect your registrar account (Cloudflare Registrar or a generic registrar API) to search and buy domains in your own account.",
  cloudflare_dns: "Add a Cloudflare API token and zone ID for this domain to apply DNS records automatically. You can still view the DNS plan and add the records manually.",
  google_admin: "Connect a Google Workspace admin credential for your tenant to create mailboxes automatically.",
  microsoft_admin: "Connect a Microsoft 365 admin credential for your tenant to create mailboxes automatically.",
};
const CONFIG_KINDS = Object.keys(PROVISIONING_GATES);
const ORDER_STATUSES = ["draft", "quoted", "purchasing", "domain_purchased", "dns_pending", "dns_applied", "mailbox_pending", "completed", "failed", "cancelled"];

const TABLES = [
  `CREATE TABLE IF NOT EXISTS provisioning_orders (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, domain TEXT NOT NULL, registrar TEXT NOT NULL DEFAULT 'cloudflare', mailbox_provider TEXT NOT NULL DEFAULT 'google', mailbox_count INTEGER NOT NULL DEFAULT 1, local_parts TEXT, years INTEGER NOT NULL DEFAULT 1, quoted_price REAL, currency TEXT, status TEXT NOT NULL DEFAULT 'draft', dns_plan TEXT, dns_result TEXT, mailbox_ids TEXT, warmup_auto_enable INTEGER NOT NULL DEFAULT 1, error TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, purchased_at TEXT, completed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS provisioning_events (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, order_id TEXT NOT NULL, step TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_prov_orders_org ON provisioning_orders(org_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_prov_events_order ON provisioning_events(order_id, created_at)`,
];
const COLUMNS = { mailboxes: [["provisioning_order_id", "TEXT"]] };

function parseJSON(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }
export function validDomain(d) {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(String(d || "").trim().toLowerCase());
}
// Pure DNS plan for a sending domain. DKIM value comes from the tenant when
// known; otherwise the record is marked as needing the tenant-issued value.
export function dnsPlanFor(domain, provider, opts = {}) {
  const d = String(domain).toLowerCase();
  const records = [];
  if (provider === "microsoft") {
    const tenant = opts.tenant_prefix || d.replace(/\./g, "-");
    records.push({ type: "MX", name: d, content: tenant + ".mail.protection.outlook.com", priority: 0, ttl: 3600, purpose: "Mail delivery to Microsoft 365" });
    records.push({ type: "TXT", name: d, content: "v=spf1 include:spf.protection.outlook.com -all", ttl: 3600, purpose: "SPF sender authorization" });
    records.push({ type: "CNAME", name: "selector1._domainkey." + d, content: "selector1-" + tenant + "._domainkey." + (opts.tenant_domain || "onmicrosoft.com"), ttl: 3600, purpose: "DKIM signing (confirm the target in Microsoft 365)" });
    records.push({ type: "CNAME", name: "selector2._domainkey." + d, content: "selector2-" + tenant + "._domainkey." + (opts.tenant_domain || "onmicrosoft.com"), ttl: 3600, purpose: "DKIM signing (confirm the target in Microsoft 365)" });
  } else {
    records.push({ type: "MX", name: d, content: "smtp.google.com", priority: 1, ttl: 3600, purpose: "Mail delivery to Google Workspace" });
    records.push({ type: "TXT", name: d, content: "v=spf1 include:_spf.google.com -all", ttl: 3600, purpose: "SPF sender authorization" });
    records.push({ type: "TXT", name: (opts.dkim_selector || "google") + "._domainkey." + d,
      content: opts.dkim_value || "v=DKIM1; k=rsa; p=REPLACE_WITH_VALUE_FROM_GOOGLE_ADMIN",
      ttl: 3600, purpose: "DKIM signing", needs_value: !opts.dkim_value });
  }
  records.push({ type: "TXT", name: "_dmarc." + d,
    content: "v=DMARC1; p=" + (opts.dmarc_policy || "none") + "; rua=mailto:dmarc@" + d + "; fo=1",
    ttl: 3600, purpose: "DMARC policy and reporting" });
  if (opts.tracking_host) records.push({ type: "CNAME", name: opts.tracking_host, content: opts.tracking_target || "tracking.warmbly.app", ttl: 3600, purpose: "Custom tracking domain" });
  return records;
}

export function createProvisioning(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, encryptCredential, clampInt } = deps;
  const fetchImpl = (...args) => (deps.fetchImpl || fetch)(...args);

  async function config(env, orgId, kind) {
    const row = await one(env, `SELECT value_encrypted, value_plain FROM org_settings WHERE org_id=? AND key=?`,
      orgId, "provisioning_" + kind).catch(() => null);
    if (!row) return null;
    if (row.value_encrypted && deps.v2 && deps.v2.decryptText) {
      try { return parseJSON(await deps.v2.decryptText(row.value_encrypted, env), null); } catch { return null; }
    }
    return parseJSON(row.value_plain, null);
  }
  const registrarReady = (c) => !!(c && (c.api_token || c.api_key) && (c.provider === "generic" ? c.base_url : c.account_id));
  const dnsReady = (c) => !!(c && c.api_token && c.zone_id);
  const tenantReady = (c) => !!(c && (c.access_token || c.api_key));
  async function statusFor(env, orgId) {
    const [reg, dns, google, ms] = await Promise.all(CONFIG_KINDS.map((k) => config(env, orgId, k)));
    return {
      registrar: { configured: registrarReady(reg), provider: reg?.provider || "cloudflare", gate: PROVISIONING_GATES.registrar },
      cloudflare_dns: { configured: dnsReady(dns), gate: PROVISIONING_GATES.cloudflare_dns },
      google_admin: { configured: tenantReady(google), gate: PROVISIONING_GATES.google_admin },
      microsoft_admin: { configured: tenantReady(ms), gate: PROVISIONING_GATES.microsoft_admin },
      note: "Domains and mailboxes are created in your own registrar and tenant accounts. Warmbly never resells domains or inboxes.",
    };
  }
  async function event(env, orgId, orderId, step, status, detail) {
    await run(env, `INSERT INTO provisioning_events (id, org_id, order_id, step, status, detail, created_at) VALUES (?,?,?,?,?,?,?)`,
      uid(), orgId, orderId, step, status, detail ? String(detail).slice(0, 500) : null, nowISO()).catch(() => {});
  }
  async function setOrder(env, order, patch) {
    const fields = Object.keys(patch);
    await run(env, `UPDATE provisioning_orders SET ${fields.map((f) => f + "=?").join(", ")}, updated_at=? WHERE id=? AND org_id=?`,
      ...fields.map((f) => patch[f]), nowISO(), order.id, order.org_id);
    return one(env, `SELECT * FROM provisioning_orders WHERE id=? AND org_id=?`, order.id, order.org_id);
  }
  const present = (o) => o && ({ ...o, local_parts: parseJSON(o.local_parts, []), dns_plan: parseJSON(o.dns_plan, null),
    dns_result: parseJSON(o.dns_result, null), mailbox_ids: parseJSON(o.mailbox_ids, []), warmup_auto_enable: !!o.warmup_auto_enable });

  async function registrarSearch(cfg, query, tlds) {
    const names = tlds.length ? tlds.map((t) => query.includes(".") ? query : query + "." + t.replace(/^\./, "")) : [query];
    if (cfg.provider === "generic") {
      const url = String(cfg.base_url).replace(/\/$/, "") + (cfg.search_path || "/domains/search");
      const res = await fetchImpl(url, { method: "POST",
        headers: { "Content-Type": "application/json", [cfg.auth_header || "Authorization"]: (cfg.auth_prefix ?? "Bearer ") + (cfg.api_key || cfg.api_token) },
        body: JSON.stringify({ query, domains: names, tlds }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error("Registrar search failed (HTTP " + res.status + ").");
      const rows = Array.isArray(data) ? data : (data.results || data.domains || []);
      return rows.map((r) => ({ domain: String(r.domain || r.name || "").toLowerCase(), available: !!(r.available ?? r.is_available),
        price: r.price ?? r.registration_price ?? null, currency: r.currency || "USD", registrar: "generic" })).filter((r) => r.domain);
    }
    // Cloudflare Registrar: a domain already in the account answers 200;
    // anything else is reported as check-at-purchase rather than guessed.
    const out = [];
    for (const name of names.slice(0, 10)) {
      const res = await fetchImpl("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(cfg.account_id) +
        "/registrar/domains/" + encodeURIComponent(name),
        { headers: { Authorization: "Bearer " + (cfg.api_token || cfg.api_key) } });
      const data = await res.json().catch(() => ({}));
      const owned = res.ok && data && data.success;
      out.push({ domain: name, available: !owned, owned_in_account: !!owned, price: null, currency: "USD",
        registrar: "cloudflare", note: owned ? "Already in your Cloudflare account." : "Availability and price are confirmed by Cloudflare at purchase." });
    }
    return out;
  }
  async function registrarPurchase(cfg, order) {
    if (cfg.provider === "generic") {
      const url = String(cfg.base_url).replace(/\/$/, "") + (cfg.purchase_path || "/domains/purchase");
      const res = await fetchImpl(url, { method: "POST",
        headers: { "Content-Type": "application/json", [cfg.auth_header || "Authorization"]: (cfg.auth_prefix ?? "Bearer ") + (cfg.api_key || cfg.api_token) },
        body: JSON.stringify({ domain: order.domain, years: order.years, auto_renew: true, privacy: true }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error("Registrar purchase failed (HTTP " + res.status + "). No charge was confirmed by the registrar response.");
      return { registrar_order_id: data.order_id || data.id || null, price: data.price ?? order.quoted_price, currency: data.currency || order.currency || "USD" };
    }
    const res = await fetchImpl("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(cfg.account_id) + "/registrar/domains",
      { method: "POST", headers: { Authorization: "Bearer " + (cfg.api_token || cfg.api_key), "Content-Type": "application/json" },
        body: JSON.stringify({ name: order.domain, auto_renew: true, privacy: true }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data && data.success === false)) throw new Error("Cloudflare Registrar purchase failed (HTTP " + res.status + "). Check the domain in your Cloudflare account before retrying.");
    return { registrar_order_id: data?.result?.id || null, price: order.quoted_price, currency: order.currency || "USD" };
  }

  function guard(auth, write) {
    if (!auth) return failCode("Sign in required.", 401, "unauthorized");
    if (auth.role === "client") return failCode("Client access cannot use provisioning.", 403, "client_read_only");
    if (write) { const w = requireWrite(auth); if (w) return w; }
    return null;
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[1] !== "provisioning") return null;
    const method = req.method, orgId = auth?.org_id;
    const denied = guard(auth, method !== "GET"); if (denied) return denied;

    if (seg[2] === "status" && method === "GET" && !seg[3]) return json(await statusFor(env, orgId));

    if (seg[2] === "config" && seg[3]) {
      const kind = seg[3];
      if (!CONFIG_KINDS.includes(kind)) return failCode("Unknown provisioning connection.", 404, "not_found");
      const roleDenied = requireRole(auth, ["owner", "admin"]); if (roleDenied) return roleDenied;
      if (method === "PUT" || method === "POST") {
        const d = await bodyJSON(req);
        const existing = (await config(env, orgId, kind)) || {};
        const cfg = { ...existing };
        for (const k of ["provider", "account_id", "base_url", "search_path", "purchase_path", "auth_header", "auth_prefix",
          "zone_id", "tenant_domain", "tenant_prefix", "dkim_selector", "dkim_value", "admin_email"])
          if (d[k] !== undefined) cfg[k] = d[k];
        for (const k of ["api_token", "api_key", "access_token"]) if (d[k]) cfg[k] = String(d[k]);
        if (!encryptCredential) return failCode("Encryption is not configured, so credentials cannot be stored.", 503, "encryption_not_configured");
        const encrypted = await encryptCredential(JSON.stringify(cfg), env);
        await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(org_id, key) DO UPDATE SET value_encrypted=excluded.value_encrypted, value_plain=NULL, updated_at=excluded.updated_at`,
          orgId, "provisioning_" + kind, encrypted, null, nowISO());
        return json({ kind, configured: true, status: await statusFor(env, orgId) });
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM org_settings WHERE org_id=? AND key=?`, orgId, "provisioning_" + kind);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[2] === "domains" && seg[3] === "search" && method === "POST") {
      const d = await bodyJSON(req);
      const query = String(d.query || d.domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
      if (!query || !/^[a-z0-9.-]+$/.test(query)) return failCode("Enter a domain name or keyword to search.");
      const cfg = await config(env, orgId, "registrar");
      if (!registrarReady(cfg)) return failCode(PROVISIONING_GATES.registrar, 503, "provider_not_configured", { gate: "registrar" });
      const tlds = Array.isArray(d.tlds) && d.tlds.length ? d.tlds.slice(0, 10) : (query.includes(".") ? [] : ["com", "co", "io", "net"]);
      try { return json({ query, results: await registrarSearch(cfg, query, tlds) }); }
      catch (e) { return failCode(String(e.message || e).slice(0, 300), 502, "registrar_error"); }
    }

    if (seg[2] !== "orders") return failCode("Not found.", 404, "not_found");
    if (!seg[3]) {
      if (method === "GET") {
        const rows = await all(env, `SELECT * FROM provisioning_orders WHERE org_id=? ORDER BY created_at DESC LIMIT ?`, orgId, pageLimit(url, 50, 200));
        return json({ orders: rows.map(present), status: await statusFor(env, orgId) });
      }
      if (method === "POST") {
        const d = await bodyJSON(req);
        const domain = String(d.domain || "").trim().toLowerCase();
        if (!validDomain(domain)) return failCode("Enter a valid domain, for example yourbrand.com.");
        const provider = d.mailbox_provider === "microsoft" ? "microsoft" : "google";
        const localParts = (Array.isArray(d.local_parts) ? d.local_parts : String(d.local_parts || "").split(","))
          .map((s) => String(s).trim().toLowerCase()).filter((s) => /^[a-z0-9._-]+$/.test(s)).slice(0, 50);
        const count = clampInt(d.mailbox_count, localParts.length || 1, 1, 50);
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO provisioning_orders (id, org_id, domain, registrar, mailbox_provider, mailbox_count, local_parts, years, quoted_price, currency, status, warmup_auto_enable, created_by, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, domain,
          d.registrar === "generic" ? "generic" : "cloudflare", provider, count, JSON.stringify(localParts),
          clampInt(d.years, 1, 1, 10), d.quoted_price ?? null, d.currency || "USD",
          d.quoted_price != null ? "quoted" : "draft", d.warmup_auto_enable === false ? 0 : 1, auth.user_id || null, t, t);
        await event(env, orgId, id, "order", "created", domain);
        await logActivity(env, orgId, "provisioning_order_created", "provisioning_order", id, domain);
        return json(present(await one(env, `SELECT * FROM provisioning_orders WHERE id=?`, id)), 201);
      }
      return failCode("Not found.", 404, "not_found");
    }
    const order = await one(env, `SELECT * FROM provisioning_orders WHERE id=? AND org_id=?`, seg[3], orgId);
    if (!order) return failCode("Provisioning order not found.", 404, "not_found");
    if (!seg[4] && method === "GET") {
      const events = await all(env, `SELECT * FROM provisioning_events WHERE order_id=? AND org_id=? ORDER BY created_at ASC`, order.id, orgId);
      return json({ ...present(order), events });
    }
    if (seg[4] === "cancel" && method === "POST") {
      if (["domain_purchased", "dns_applied", "completed"].includes(order.status))
        return failCode("This order has already been purchased in your registrar account and cannot be cancelled here.", 409, "already_purchased");
      await event(env, orgId, order.id, "order", "cancelled", null);
      return json(present(await setOrder(env, order, { status: "cancelled" })));
    }
    if (seg[4] === "purchase" && method === "POST") {
      const roleDenied = requireRole(auth, ["owner", "admin"]); if (roleDenied) return roleDenied;
      const d = await bodyJSON(req);
      if (d.confirm !== true || String(d.confirm_domain || "").toLowerCase() !== order.domain)
        return failCode("Purchasing charges your registrar account. Confirm explicitly and type the domain to continue.", 400, "confirmation_required");
      if (!["draft", "quoted", "failed"].includes(order.status))
        return failCode("This order is not awaiting purchase (status: " + order.status + ").", 409, "invalid_status");
      const cfg = await config(env, orgId, "registrar");
      if (!registrarReady(cfg)) return failCode(PROVISIONING_GATES.registrar, 503, "provider_not_configured", { gate: "registrar" });
      await setOrder(env, order, { status: "purchasing", error: null });
      try {
        const bought = await registrarPurchase({ ...cfg, provider: order.registrar }, order);
        const updated = await setOrder(env, order, { status: "dns_pending", quoted_price: bought.price, currency: bought.currency, purchased_at: nowISO() });
        await event(env, orgId, order.id, "purchase", "completed", "Registrar order " + (bought.registrar_order_id || "confirmed"));
        await logActivity(env, orgId, "provisioning_domain_purchased", "provisioning_order", order.id, order.domain);
        return json(present(updated));
      } catch (e) {
        await setOrder(env, order, { status: "failed", error: String(e.message || e).slice(0, 400) });
        await event(env, orgId, order.id, "purchase", "failed", String(e.message || e).slice(0, 300));
        return failCode(String(e.message || e).slice(0, 400), 502, "registrar_error");
      }
    }
    if (seg[4] === "dns" && seg[5] === "plan" && (method === "GET" || method === "POST")) {
      const d = method === "POST" ? await bodyJSON(req) : {};
      const tenant = await config(env, orgId, order.mailbox_provider === "microsoft" ? "microsoft_admin" : "google_admin");
      const plan = dnsPlanFor(order.domain, order.mailbox_provider, {
        dkim_selector: d.dkim_selector || tenant?.dkim_selector, dkim_value: d.dkim_value || tenant?.dkim_value,
        tenant_prefix: d.tenant_prefix || tenant?.tenant_prefix, tenant_domain: d.tenant_domain || tenant?.tenant_domain,
        dmarc_policy: d.dmarc_policy, tracking_host: d.tracking_host, tracking_target: d.tracking_target });
      const dnsCfg = await config(env, orgId, "cloudflare_dns");
      if (method === "POST") await setOrder(env, order, { dns_plan: JSON.stringify(plan) });
      return json({ domain: order.domain, provider: order.mailbox_provider, records: plan,
        can_apply: dnsReady(dnsCfg), gate: dnsReady(dnsCfg) ? null : PROVISIONING_GATES.cloudflare_dns });
    }
    if (seg[4] === "dns" && seg[5] === "apply" && method === "POST") {
      const roleDenied = requireRole(auth, ["owner", "admin"]); if (roleDenied) return roleDenied;
      const d = await bodyJSON(req);
      if (d.confirm !== true) return failCode("Confirm before DNS records are written to your Cloudflare zone.", 400, "confirmation_required");
      const cfg = await config(env, orgId, "cloudflare_dns");
      const plan = parseJSON(order.dns_plan, null) || dnsPlanFor(order.domain, order.mailbox_provider, d);
      if (!dnsReady(cfg)) {
        await setOrder(env, order, { dns_plan: JSON.stringify(plan) });
        return failCode(PROVISIONING_GATES.cloudflare_dns, 503, "provider_not_configured", { gate: "cloudflare_dns", records: plan });
      }
      const results = [];
      for (const rec of plan) {
        if (rec.needs_value) { results.push({ ...rec, applied: false, skipped: "Waiting for the DKIM value from your tenant admin." }); continue; }
        const res = await fetchImpl("https://api.cloudflare.com/client/v4/zones/" + encodeURIComponent(cfg.zone_id) + "/dns_records",
          { method: "POST", headers: { Authorization: "Bearer " + cfg.api_token, "Content-Type": "application/json" },
            body: JSON.stringify({ type: rec.type, name: rec.name, content: rec.content, ttl: rec.ttl || 3600,
              ...(rec.type === "MX" ? { priority: rec.priority ?? 1 } : {}), proxied: false }) });
        const data = await res.json().catch(() => ({}));
        results.push({ ...rec, applied: res.ok && data.success !== false, http_status: res.status,
          error: res.ok ? null : "Cloudflare rejected this record (HTTP " + res.status + "). It may already exist." });
      }
      const applied = results.filter((r) => r.applied).length;
      const updated = await setOrder(env, order, { dns_plan: JSON.stringify(plan), dns_result: JSON.stringify(results),
        status: applied ? "mailbox_pending" : order.status });
      await event(env, orgId, order.id, "dns", applied ? "applied" : "failed", applied + " of " + results.length + " records applied");
      return json({ order: present(updated), records: results, applied });
    }
    if (seg[4] === "mailboxes" && method === "POST") {
      const roleDenied = requireRole(auth, ["owner", "admin"]); if (roleDenied) return roleDenied;
      const d = await bodyJSON(req);
      if (d.confirm !== true) return failCode("Confirm before mailboxes are created in your tenant.", 400, "confirmation_required");
      const kind = order.mailbox_provider === "microsoft" ? "microsoft_admin" : "google_admin";
      const cfg = await config(env, orgId, kind);
      if (!tenantReady(cfg)) return failCode(PROVISIONING_GATES[kind], 503, "provider_not_configured", { gate: kind });
      const locals = (Array.isArray(d.local_parts) && d.local_parts.length ? d.local_parts : parseJSON(order.local_parts, []))
        .map((s) => String(s).trim().toLowerCase()).filter((s) => /^[a-z0-9._-]+$/.test(s));
      const wanted = locals.length ? locals : Array.from({ length: order.mailbox_count }, (_, i) => ["hello", "team", "outreach", "sales", "contact"][i] || "inbox" + (i + 1));
      const created = [], failures = [];
      for (const local of wanted.slice(0, 50)) {
        const email = local + "@" + order.domain;
        const existing = await one(env, `SELECT id FROM mailboxes WHERE org_id=? AND email=?`, orgId, email).catch(() => null);
        if (existing) { created.push({ email, mailbox_id: existing.id, existed: true }); continue; }
        // Temporary password goes only to the tenant API; never stored or returned.
        const tempPassword = uid().replace(/-/g, "") + "A9!";
        try {
          let res;
          if (order.mailbox_provider === "microsoft") {
            res = await fetchImpl(cfg.base_url || "https://graph.microsoft.com/v1.0/users", { method: "POST",
              headers: { Authorization: "Bearer " + (cfg.access_token || cfg.api_key), "Content-Type": "application/json" },
              body: JSON.stringify({ accountEnabled: true, displayName: d.display_name || local, mailNickname: local,
                userPrincipalName: email, passwordProfile: { forceChangePasswordNextSignIn: true, password: tempPassword } }) });
          } else {
            res = await fetchImpl(cfg.base_url || "https://admin.googleapis.com/admin/directory/v1/users", { method: "POST",
              headers: { Authorization: "Bearer " + (cfg.access_token || cfg.api_key), "Content-Type": "application/json" },
              body: JSON.stringify({ primaryEmail: email, name: { givenName: d.first_name || local, familyName: d.last_name || "" },
                password: tempPassword, changePasswordAtNextLogin: true }) });
          }
          if (!res.ok) throw new Error("Tenant admin API returned HTTP " + res.status + " for " + email + ".");
          const mailboxId = uid(), t = nowISO();
          await run(env, `INSERT INTO mailboxes (id, org_id, email, display_name, provider, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
            mailboxId, orgId, email, d.display_name || local, order.mailbox_provider, "connected", t, t);
          if (order.warmup_auto_enable)
            await run(env, `UPDATE mailboxes SET warmup_enabled=1, provisioning_order_id=? WHERE id=?`, order.id, mailboxId).catch(() => {});
          created.push({ email, mailbox_id: mailboxId, warmup_enabled: !!order.warmup_auto_enable });
        } catch (e) { failures.push({ email, error: String(e.message || e).slice(0, 200) }); }
      }
      const done = created.length > 0 && failures.length === 0;
      const updated = await setOrder(env, order, { mailbox_ids: JSON.stringify(created.map((c) => c.mailbox_id)),
        status: done ? "completed" : "mailbox_pending", completed_at: done ? nowISO() : null,
        error: failures.length ? failures[0].error : null });
      await event(env, orgId, order.id, "mailboxes", done ? "completed" : "partial",
        created.length + " created, " + failures.length + " failed; warmup " + (order.warmup_auto_enable ? "auto-enabled" : "left off"));
      await logActivity(env, orgId, "provisioning_mailboxes_created", "provisioning_order", order.id,
        created.length + " mailboxes on " + order.domain);
      return json({ order: present(updated), created, failures }, failures.length && !created.length ? 502 : 201);
    }
    return failCode("Not found.", 404, "not_found");
  }

  const ui = `<script>
function provStatusCard(label, s) {
  return '<div class="card"><h2>' + esc(label) + '</h2><p>' + (s.configured ? badge("Connected", "badge-green") : badge("Not connected", "badge-amber")) + '</p>'
    + '<p class="muted">' + esc(s.configured ? "Ready to use with your own account." : s.gate) + '</p></div>';
}
function viewProvisioning() {
  loading("Provisioning");
  Promise.all([safe(api("/api/provisioning/orders"), { orders: [], status: null }), safe(api("/api/provisioning/status"), null)]).then(function (r) {
    var orders = (r[0] && r[0].orders) || [], st = r[1] || (r[0] && r[0].status) || {};
    var rows = orders.map(function (o) {
      return "<tr><td><span class=\\"strong\\">" + esc(o.domain) + "</span></td><td>" + esc(o.mailbox_provider === "microsoft" ? "Microsoft 365" : "Google Workspace") + "</td>"
        + "<td>" + badge(String(o.status || "").replace(/_/g, " "), o.status === "completed" ? "badge-green" : "badge-amber") + "</td>"
        + "<td>" + esc(o.mailbox_count) + " mailboxes</td><td class=\\"muted\\">" + fmtDate(o.created_at) + "</td>"
        + "<td><button class=\\"btn-ghost\\" onclick=\\"provPurchase(" + q(o.id) + "," + q(o.domain) + ")\\">Buy domain</button> "
        + "<button class=\\"btn-ghost\\" onclick=\\"provDnsPlan(" + q(o.id) + ")\\">DNS plan</button> "
        + "<button class=\\"btn-ghost\\" onclick=\\"provApplyDns(" + q(o.id) + ")\\">Apply DNS</button> "
        + "<button class=\\"btn-ghost\\" onclick=\\"provMailboxes(" + q(o.id) + "," + q(o.domain) + ")\\">Create mailboxes</button></td></tr>";
    });
    shell(head("Provisioning", "Buy domains and create mailboxes in your own registrar and tenant accounts, with DNS set up for sending and warmup switched on automatically. Warmbly never resells domains or inboxes.",
      '<button class="btn" onclick="provSearch()">Search domains</button> <button class="btn" onclick="provNewOrder()">New order</button>')
      + (st.registrar ? provStatusCard("Registrar", st.registrar) + provStatusCard("Cloudflare DNS", st.cloudflare_dns)
        + provStatusCard("Google Workspace admin", st.google_admin) + provStatusCard("Microsoft 365 admin", st.microsoft_admin) : "")
      + '<div class="card"><h2>Connections</h2><p class="muted">Credentials are stored encrypted, used only for your account, and never shown again.</p>'
      + '<div class="row" style="flex-wrap:wrap;gap:8px"><button class="btn-ghost" onclick="provConfigure(&#39;registrar&#39;)">Registrar</button>'
      + '<button class="btn-ghost" onclick="provConfigure(&#39;cloudflare_dns&#39;)">Cloudflare DNS</button>'
      + '<button class="btn-ghost" onclick="provConfigure(&#39;google_admin&#39;)">Google admin</button>'
      + '<button class="btn-ghost" onclick="provConfigure(&#39;microsoft_admin&#39;)">Microsoft admin</button></div></div>'
      + "<h2>Orders</h2>" + table(["Domain", "Mailboxes", "Status", "Count", "Created", "Actions"], rows));
  }).catch(function (e) { failView("Provisioning", e); });
}
function provConfigure(kind) {
  var fields = {
    registrar: [{ name: "provider", label: "Registrar", type: "select", options: [["cloudflare", "Cloudflare Registrar"], ["generic", "Generic registrar API"]] },
      { name: "account_id", label: "Cloudflare account ID" }, { name: "base_url", label: "Generic registrar base URL" },
      { name: "api_token", label: "API token or key", type: "password", help: "Stored encrypted and never shown again." }],
    cloudflare_dns: [{ name: "zone_id", label: "Cloudflare zone ID" },
      { name: "api_token", label: "Cloudflare API token", type: "password", help: "Needs DNS edit permission for the zone. Stored encrypted." }],
    google_admin: [{ name: "admin_email", label: "Google Workspace admin email" },
      { name: "access_token", label: "Admin access token", type: "password", help: "Stored encrypted and never shown again." },
      { name: "dkim_selector", label: "DKIM selector", placeholder: "google" }, { name: "dkim_value", label: "DKIM record value from Google Admin", type: "textarea", rows: 3 }],
    microsoft_admin: [{ name: "tenant_domain", label: "Tenant domain", placeholder: "yourtenant.onmicrosoft.com" },
      { name: "tenant_prefix", label: "Tenant prefix for MX and DKIM" },
      { name: "access_token", label: "Microsoft Graph access token", type: "password", help: "Stored encrypted and never shown again." }]
  }[kind];
  openForm("Connect " + kind.replace(/_/g, " "), fields, function (d) {
    return api("/api/provisioning/config/" + kind, { method: "PUT", body: d }).then(function () { toast("Connection saved.", "success"); });
  }, "Save connection");
}
function provSearch() {
  openForm("Search domains", [{ name: "query", label: "Domain or keyword", placeholder: "yourbrand" },
    { name: "tlds", label: "Extensions", placeholder: "com, co, io", help: "Comma separated. Leave blank for the usual set." }], function (d) {
    var body = { query: d.query, tlds: d.tlds ? d.tlds.split(",").map(function (s) { return s.trim(); }).filter(Boolean) : [] };
    return api("/api/provisioning/domains/search", { method: "POST", body: body }).then(function (r) {
      var lines = (r.results || []).map(function (x) {
        return "<tr><td>" + esc(x.domain) + "</td><td>" + (x.available ? badge("Available to check at purchase", "badge-green") : badge("Taken or already yours", "badge-amber")) + "</td>"
          + "<td>" + esc(x.price != null ? x.price + " " + (x.currency || "") : (x.note || "")) + "</td></tr>";
      });
      showResult("Domain results", table(["Domain", "Availability", "Price"], lines));
      return true;
    });
  }, "Search");
}
function provNewOrder() {
  openForm("New provisioning order", [{ name: "domain", label: "Domain", placeholder: "yourbrand.com" },
    { name: "mailbox_provider", label: "Mailbox provider", type: "select", options: [["google", "Google Workspace"], ["microsoft", "Microsoft 365"]] },
    { name: "local_parts", label: "Mailbox names", placeholder: "hello, team, outreach", help: "Comma separated names before the @ sign." },
    { name: "quoted_price", label: "Quoted domain price", type: "number" }], function (d) {
    return api("/api/provisioning/orders", { method: "POST", body: d }).then(function () { toast("Order created. Nothing has been charged yet.", "success"); });
  }, "Create order");
}
function provPurchase(id, domain) {
  confirmModal("Buy " + domain + "?", "This charges your own registrar account for " + domain + ". Warmbly does not resell domains.", "Buy in my registrar account", function () {
    return api("/api/provisioning/orders/" + id + "/purchase", { method: "POST", body: { confirm: true, confirm_domain: domain } })
      .then(function () { toast("Domain purchased. Next, review and apply the DNS plan.", "success"); render(); });
  });
}
function provDnsPlan(id) {
  api("/api/provisioning/orders/" + id + "/dns/plan").then(function (r) {
    var rows = (r.records || []).map(function (x) {
      return "<tr><td>" + esc(x.type) + "</td><td>" + esc(x.name) + "</td><td>" + esc(x.content) + "</td><td class=\\"muted\\">" + esc(x.purpose || "") + "</td></tr>";
    });
    showResult("DNS plan for " + r.domain, (r.gate ? '<p class="muted">' + esc(r.gate) + "</p>" : "") + table(["Type", "Name", "Value", "Purpose"], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function provApplyDns(id) {
  confirmModal("Apply DNS records?", "These records will be written to your Cloudflare zone for this domain.", "Apply DNS", function () {
    return api("/api/provisioning/orders/" + id + "/dns/apply", { method: "POST", body: { confirm: true } })
      .then(function (r) { toast("Applied " + r.applied + " DNS records.", "success"); render(); });
  });
}
function provMailboxes(id, domain) {
  confirmModal("Create mailboxes on " + domain + "?", "Mailboxes are created in your own tenant and warmup is switched on for each one.", "Create mailboxes", function () {
    return api("/api/provisioning/orders/" + id + "/mailboxes", { method: "POST", body: { confirm: true } })
      .then(function (r) { toast("Created " + (r.created || []).length + " mailboxes with warmup on.", "success"); render(); });
  });
}
registerSection("provisioning", "Provisioning", viewProvisioning);
</script>`;

  const openapi = [
    ["GET", "/api/provisioning/status", "Provisioning connection status and gates"],
    ["PUT", "/api/provisioning/config/{kind}", "Save encrypted registrar, DNS, or tenant admin credentials"],
    ["DELETE", "/api/provisioning/config/{kind}", "Remove a provisioning connection"],
    ["POST", "/api/provisioning/domains/search", "Search domains through your registrar account"],
    ["GET", "/api/provisioning/orders", "List provisioning orders"],
    ["POST", "/api/provisioning/orders", "Create a provisioning order (no charge)"],
    ["GET", "/api/provisioning/orders/{id}", "Provisioning order with step history"],
    ["POST", "/api/provisioning/orders/{id}/purchase", "Buy the domain in your registrar account (explicit confirmation required)"],
    ["POST", "/api/provisioning/orders/{id}/cancel", "Cancel an order that has not been purchased"],
    ["GET", "/api/provisioning/orders/{id}/dns/plan", "DNS record plan for the order domain"],
    ["POST", "/api/provisioning/orders/{id}/dns/plan", "Save a DNS record plan"],
    ["POST", "/api/provisioning/orders/{id}/dns/apply", "Apply DNS records through your Cloudflare token"],
    ["POST", "/api/provisioning/orders/{id}/mailboxes", "Create mailboxes in your tenant and auto-enable warmup"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Provisioning" }));

  return { tables: TABLES, columns: COLUMNS, routes, publicRoutes: async () => null,
    queue: async () => false,
    cron: async (env) => {
      // Surface orders stuck mid-purchase so an operator can check the registrar.
      const stale = await all(env, `SELECT id, org_id FROM provisioning_orders WHERE status='purchasing' AND updated_at < ? LIMIT 20`,
        new Date(Date.now() - 3600e3).toISOString()).catch(() => []);
      for (const o of stale) {
        await run(env, `UPDATE provisioning_orders SET status='failed', error=?, updated_at=? WHERE id=?`,
          "Purchase did not finish. Check your registrar account before retrying so you are not charged twice.", nowISO(), o.id).catch(() => {});
        await event(env, o.org_id, o.id, "purchase", "stale", "Marked failed after one hour without a registrar response.");
      }
    },
    hooks: {}, ui, openapi, dnsPlanFor };
}
