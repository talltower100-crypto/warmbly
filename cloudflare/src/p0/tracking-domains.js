// S13 — Custom tracking domains + bot/scanner filtering.
// Verification is a DoH CNAME state machine (pending -> verified/failed,
// retired hosts keep resolving so already-sent links never break). Open
// tracking and the unsubscribe link refuse to enable without a verified
// tracking domain. Tracking-event IPs are stored only as hashes.
import { dnsQuery, stripDot, setDnsResolverForTests } from "./deliverability.js";
import { requireWrite, pageLimit } from "./shared.js";

export { setDnsResolverForTests };
const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };
const cleanHost = (h) => stripDot(String(h || "").trim().replace(/^https?:\/\//, "").split("/")[0]);

// ---------- bot / scanner classification ----------
const SCANNER_UA = [
  ["google_image_proxy", /googleimageproxy|ggpht\.com/i],
  ["yahoo_mail_proxy", /yahoomailproxy|yahoo.*proxy/i],
  ["apple_mail_privacy", /applemail|apple.*mail.*privacy/i],
  ["mimecast_scanner", /mimecast/i],
  ["proofpoint_scanner", /proofpoint|urldefense/i],
  ["barracuda_scanner", /barracuda/i],
  ["microsoft_safelinks", /safelinks|microsoft.*defender|office365.*scanner/i],
  ["symantec_scanner", /symantec|messagelabs/i],
  ["trend_scanner", /trendmicro/i],
  ["security_scanner", /security.?scanner|link.?scanner|url.?scanner|sandbox/i],
  ["headless_browser", /headlesschrome|phantomjs|puppeteer|playwright/i],
  ["automation_client", /curl\/|wget\/|python-requests|python-urllib|go-http-client|libwww|httpclient|axios\/|node-fetch/i],
  ["search_crawler", /googlebot|bingbot|duckduckbot|baiduspider|yandexbot|slurp|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|telegrambot|whatsapp/i],
  ["generic_bot", /\bbot\b|crawler|spider|scraper|monitor|uptime|pingdom|statuscake/i],
];
const SCANNER_IP_PREFIXES = [
  ["66.249.", "google_crawler"], ["40.77.", "microsoft_scanner"], ["40.94.", "microsoft_scanner"],
  ["40.107.", "microsoft_scanner"], ["104.47.", "microsoft_scanner"], ["157.55.", "microsoft_crawler"],
  ["207.46.", "microsoft_crawler"], ["13.107.", "microsoft_scanner"],
];
export function classifyBotEvent(userAgent, ip, headers = {}) {
  const ua = String(userAgent || "");
  const h = {};
  if (headers && typeof headers.get === "function") {
    for (const k of ["purpose", "x-purpose", "sec-purpose", "x-moz", "x-scanner", "x-proofpoint", "x-mimecast"]) {
      const v = headers.get(k); if (v) h[k] = v;
    }
  } else if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
  }
  const purpose = String(h.purpose || h["x-purpose"] || h["sec-purpose"] || h["x-moz"] || "").toLowerCase();
  if (purpose.includes("prefetch") || purpose.includes("preview") || purpose.includes("prerender")) {
    return { is_bot: true, category: "prefetch", reason: "Prefetch or preview request (" + purpose + ")" };
  }
  for (const [category, re] of SCANNER_UA) {
    if (re.test(ua)) return { is_bot: true, category, reason: "User agent matches " + category.replace(/_/g, " ") };
  }
  const ipStr = String(ip || "");
  for (const [prefix, category] of SCANNER_IP_PREFIXES) {
    if (ipStr.startsWith(prefix)) return { is_bot: true, category, reason: "IP range belongs to " + category.replace(/_/g, " ") };
  }
  if (!ua) return { is_bot: true, category: "missing_user_agent", reason: "No user agent was sent" };
  return { is_bot: false, category: null, reason: null };
}

export async function hashIp(ip, salt = "") {
  if (!ip) return null;
  const data = new TextEncoder().encode(String(salt) + "|" + String(ip));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Standalone: resolveTrackingBase(env, mailbox) -> "https://host" | null.
// Uses env.DB directly so the send path can call it without module deps.
// A mailbox row may carry tracking_hostname / tracking_base pre-resolved.
export async function resolveTrackingBase(env, mailbox) {
  if (!mailbox) return null;
  if (mailbox.tracking_base) return String(mailbox.tracking_base).replace(/\/$/, "");
  if (mailbox.tracking_hostname) return "https://" + cleanHost(mailbox.tracking_hostname);
  if (!env || !env.DB) return null;
  const q = async (sql, ...binds) => {
    try { return await env.DB.prepare(sql).bind(...binds).first(); } catch { return null; }
  };
  if (mailbox.tracking_domain_id) {
    const row = await q(`SELECT hostname, status FROM tracking_domains WHERE id=?`, mailbox.tracking_domain_id);
    if (row && (row.status === "verified" || row.status === "retired")) return "https://" + row.hostname;
  }
  if (mailbox.id) {
    const row = await q(`SELECT td.hostname AS hostname, td.status AS status FROM mailboxes m
      JOIN tracking_domains td ON td.id=m.tracking_domain_id WHERE m.id=?`, mailbox.id);
    if (row && (row.status === "verified" || row.status === "retired")) return "https://" + row.hostname;
  }
  if (mailbox.org_id) {
    const org = await q(`SELECT tracking_domain_id FROM organizations WHERE id=?`, mailbox.org_id);
    if (org && org.tracking_domain_id) {
      const row = await q(`SELECT hostname, status FROM tracking_domains WHERE id=?`, org.tracking_domain_id);
      if (row && (row.status === "verified" || row.status === "retired")) return "https://" + row.hostname;
    }
    const def = await q(`SELECT hostname FROM tracking_domains
      WHERE org_id=? AND status='verified' AND is_default=1 LIMIT 1`, mailbox.org_id);
    if (def) return "https://" + def.hostname;
  }
  return null;
}

export function createTrackingDomains(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, domainOf } = deps;
  const dns = (name, type) => dnsQuery(name, type, deps.dnsFetch || null);
  const expectedTarget = (env) => cleanHost(
    env.TRACKING_CNAME_TARGET ||
    (env.APP_URL ? new URL(env.APP_URL).hostname : "warmbly.talltower100.workers.dev"));

  async function verifyDomain(env, row) {
    const res = await dns(row.hostname, "CNAME");
    const targets = res.answers.map(stripDot);
    const expected = row.expected_cname || expectedTarget(env);
    const matched = targets.some((t) => t === expected || t.endsWith("." + expected));
    let status, reason = null;
    if (matched) status = "verified";
    else if (!targets.length) { status = "pending"; reason = "No CNAME found yet at " + row.hostname + ". DNS changes can take a while to spread."; }
    else { status = "failed"; reason = "CNAME points to " + targets[0] + " instead of " + expected + "."; }
    await run(env, `UPDATE tracking_domains SET status=?, failure_reason=?, last_checked_at=?,
      verified_at=CASE WHEN ?='verified' THEN COALESCE(verified_at, ?) ELSE verified_at END, updated_at=? WHERE id=?`,
      status, reason, nowISO(), status, nowISO(), nowISO(), row.id);
    return one(env, `SELECT * FROM tracking_domains WHERE id=?`, row.id);
  }

  async function verifiedFor(env, orgId, mailboxId) {
    if (mailboxId) {
      const row = await one(env, `SELECT td.* FROM mailboxes m JOIN tracking_domains td ON td.id=m.tracking_domain_id
        WHERE m.id=? AND m.org_id=?`, mailboxId, orgId);
      if (row && row.status === "verified") return row;
      if (row) return null; // mailbox pinned to an unverified domain: no fallback
    }
    const org = await one(env, `SELECT tracking_domain_id FROM organizations WHERE id=?`, orgId).catch(() => null);
    if (org && org.tracking_domain_id) {
      const row = await one(env, `SELECT * FROM tracking_domains WHERE id=? AND org_id=? AND status='verified'`,
        org.tracking_domain_id, orgId);
      if (row) return row;
    }
    return one(env, `SELECT * FROM tracking_domains WHERE org_id=? AND status='verified' AND is_default=1 LIMIT 1`, orgId);
  }

  // Guardrail helper: enabling open tracking or the unsubscribe link needs a
  // verified tracking domain for the mailbox (or workspace default).
  async function assertTrackingAllowed(env, orgId, opts = {}) {
    const wantsOpens = opts.track_opens === true || opts.track_opens === 1;
    const wantsUnsub = opts.unsubscribe_link === true || opts.unsubscribe_link === 1;
    if (!wantsOpens && !wantsUnsub) return { allowed: true, reason: null, tracking_domain: null };
    let mailboxId = opts.mailbox_id || null;
    if (!mailboxId && opts.campaign_id) {
      const mbs = await all(env, `SELECT mailbox_id FROM campaign_mailboxes WHERE org_id=? AND campaign_id=?`, orgId, opts.campaign_id);
      if (!mbs.length) {
        const row = await verifiedFor(env, orgId, null);
        return row ? { allowed: true, reason: null, tracking_domain: row }
          : { allowed: false, tracking_domain: null,
              reason: "Add and verify a custom tracking domain before enabling open tracking or the unsubscribe link." };
      }
      for (const m of mbs) {
        const row = await verifiedFor(env, orgId, m.mailbox_id);
        if (!row) return { allowed: false, tracking_domain: null, mailbox_id: m.mailbox_id,
          reason: "Every sending mailbox needs a verified tracking domain before open tracking or the unsubscribe link can be enabled." };
      }
      return { allowed: true, reason: null, tracking_domain: await verifiedFor(env, orgId, mbs[0].mailbox_id) };
    }
    const row = await verifiedFor(env, orgId, mailboxId);
    return row ? { allowed: true, reason: null, tracking_domain: row }
      : { allowed: false, tracking_domain: null,
          reason: "Add and verify a custom tracking domain before enabling open tracking or the unsubscribe link." };
  }

  async function applyDomain(env, orgId, domainRow, d) {
    if (domainRow.status !== "verified") {
      return { error: "Only a verified tracking domain can be applied. Verify " + domainRow.hostname + " first." };
    }
    const scope = d.scope || (d.mailbox_id ? "mailbox" : "workspace");
    let applied = 0;
    if (scope === "workspace") {
      await run(env, `UPDATE organizations SET tracking_domain_id=? WHERE id=?`, domainRow.id, orgId);
      await run(env, `UPDATE tracking_domains SET is_default=CASE WHEN id=? THEN 1 ELSE 0 END, updated_at=? WHERE org_id=?`,
        domainRow.id, nowISO(), orgId);
      applied = 1;
    } else if (scope === "mailbox" || scope === "bulk") {
      const ids = scope === "bulk" ? (Array.isArray(d.mailbox_ids) ? d.mailbox_ids : []) : [d.mailbox_id].filter(Boolean);
      if (!ids.length) return { error: "Choose at least one mailbox." };
      for (const id of ids.slice(0, 500)) {
        const r = await run(env, `UPDATE mailboxes SET tracking_domain_id=?, updated_at=? WHERE id=? AND org_id=?`,
          domainRow.id, nowISO(), id, orgId);
        if (r.meta && r.meta.changes) applied++;
      }
    } else if (scope === "domain") {
      const domain = cleanHost(d.domain || "");
      if (!domain) return { error: "Provide the sending domain whose mailboxes should use this tracking domain." };
      const mbs = await all(env, `SELECT id, email FROM mailboxes WHERE org_id=?`, orgId);
      for (const m of mbs) {
        if (domainOf(m.email) !== domain) continue;
        await run(env, `UPDATE mailboxes SET tracking_domain_id=?, updated_at=? WHERE id=?`, domainRow.id, nowISO(), m.id);
        applied++;
      }
    } else return { error: "Scope must be workspace, mailbox, bulk, or domain." };
    await logActivity(env, orgId, "tracking_domain_applied", "tracking_domain", domainRow.id,
      domainRow.hostname + " applied (" + scope + ", " + applied + ")");
    return { applied, scope, tracking_domain: domainRow };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || !auth) return null;
    const method = req.method, orgId = auth.org_id;
    const write = () => requireWrite(auth);

    // Campaign tracking toggles, guarded.
    if (seg[1] === "campaigns" && seg[2] && seg[3] === "tracking-settings" && (method === "POST" || method === "PATCH")) {
      const w = write(); if (w) return w;
      const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, seg[2], orgId);
      if (!campaign) return fail("Campaign not found", 404);
      const d = await bodyJSON(req);
      const next = {
        track_opens: d.track_opens !== undefined ? !!d.track_opens : !!campaign.track_opens,
        track_clicks: d.track_clicks !== undefined ? !!d.track_clicks : !!campaign.track_clicks,
        unsubscribe_link: d.unsubscribe_link !== undefined ? !!d.unsubscribe_link : campaign.unsubscribe_link !== 0,
      };
      const enabling = (next.track_opens && !campaign.track_opens) ||
        (next.unsubscribe_link && campaign.unsubscribe_link === 0);
      if (enabling || d.require_verified) {
        const guard = await assertTrackingAllowed(env, orgId,
          { campaign_id: seg[2], track_opens: next.track_opens, unsubscribe_link: next.unsubscribe_link });
        if (!guard.allowed) return fail(guard.reason, 422);
      }
      await run(env, `UPDATE campaigns SET track_opens=?, track_clicks=?, unsubscribe_link=?, updated_at=? WHERE id=? AND org_id=?`,
        next.track_opens ? 1 : 0, next.track_clicks ? 1 : 0, next.unsubscribe_link ? 1 : 0, nowISO(), seg[2], orgId);
      return json({ campaign_id: seg[2], ...next });
    }

    if (seg[1] !== "tracking-domains") return null;

    if (method === "GET" && !seg[2]) {
      return json(await all(env, `SELECT * FROM tracking_domains WHERE org_id=? ORDER BY created_at DESC LIMIT ?`,
        orgId, pageLimit(url, 100, 500)));
    }
    if (method === "GET" && seg[2] === "resolve") {
      const host = cleanHost(url.searchParams.get("host") || "");
      const row = await one(env, `SELECT * FROM tracking_domains WHERE hostname=?`, host);
      // Retired hosts keep resolving so links in already-sent mail still work.
      return json({ host, resolves: !!row && ["verified", "retired"].includes(row.status),
        status: row ? row.status : null, org_id: row && row.org_id === orgId ? row.org_id : null });
    }
    if (method === "GET" && seg[2] === "stats") {
      const rows = await all(env, `SELECT event_type, COUNT(*) AS total,
        SUM(CASE WHEN COALESCE(is_bot,0)=0 THEN 1 ELSE 0 END) AS human,
        SUM(CASE WHEN COALESCE(is_bot,0)=1 THEN 1 ELSE 0 END) AS bots
        FROM tracking_events WHERE org_id=? GROUP BY event_type`, orgId);
      return json({ events: rows, note: "Human counts exclude bot and scanner events." });
    }
    if (method === "POST" && seg[2] === "guardrail" && seg[3] === "check") {
      const d = await bodyJSON(req);
      const guard = await assertTrackingAllowed(env, orgId, d);
      return json({ allowed: guard.allowed, reason: guard.reason,
        tracking_domain: guard.tracking_domain ? guard.tracking_domain.hostname : null },
        guard.allowed ? 200 : 422);
    }
    if (method === "POST" && seg[2] === "events" && seg[3] === "classify") {
      const d = await bodyJSON(req);
      const verdict = classifyBotEvent(d.user_agent || req.headers.get("user-agent"),
        d.ip || req.headers.get("cf-connecting-ip"), d.headers || {});
      return json({ ...verdict, ip_hash: await hashIp(d.ip || null, env.IP_HASH_SALT || orgId) });
    }
    if (method === "POST" && seg[2] === "apply") {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      const row = await one(env, `SELECT * FROM tracking_domains WHERE id=? AND org_id=?`, d.tracking_domain_id || "", orgId);
      if (!row) return fail("Tracking domain not found", 404);
      const out = await applyDomain(env, orgId, row, d);
      return out.error ? fail(out.error, 422) : json(out);
    }
    if (method === "POST" && !seg[2]) {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      const hostname = cleanHost(d.hostname || d.domain || "");
      if (!hostname || !hostname.includes(".")) return fail("Provide a hostname such as track.example.com.");
      const existing = await one(env, `SELECT * FROM tracking_domains WHERE hostname=?`, hostname);
      if (existing && existing.org_id !== orgId) return fail("That hostname is already in use by another workspace.", 409);
      if (existing) return json(existing, 200);
      const id = uid();
      await run(env, `INSERT INTO tracking_domains (id, org_id, hostname, status, expected_cname, is_default, created_at, updated_at)
        VALUES (?,?,?,'pending',?,0,?,?)`, id, orgId, hostname, expectedTarget(env), nowISO(), nowISO());
      const row = await one(env, `SELECT * FROM tracking_domains WHERE id=?`, id);
      return json({ ...row, dns_instructions: "Create a CNAME record for " + hostname + " pointing to " + row.expected_cname + ", then verify." }, 201);
    }
    if (seg[2]) {
      const row = await one(env, `SELECT * FROM tracking_domains WHERE id=? AND org_id=?`, seg[2], orgId);
      if (!row) return fail("Tracking domain not found", 404);
      if (method === "GET") return json(row);
      const w = write(); if (w) return w;
      if (method === "POST" && seg[3] === "verify") return json(await verifyDomain(env, row));
      if (method === "POST" && seg[3] === "apply") {
        const d = await bodyJSON(req);
        const out = await applyDomain(env, orgId, row, d);
        return out.error ? fail(out.error, 422) : json(out);
      }
      if (method === "POST" && seg[3] === "retire") {
        await run(env, `UPDATE tracking_domains SET status='retired', is_default=0, updated_at=? WHERE id=?`, nowISO(), row.id);
        return json(await one(env, `SELECT * FROM tracking_domains WHERE id=?`, row.id));
      }
      if (method === "PATCH" || method === "PUT") {
        const d = await bodyJSON(req);
        if (d.is_default !== undefined) {
          if (d.is_default && row.status !== "verified") return fail("Only a verified tracking domain can be the workspace default.", 422);
          await run(env, `UPDATE tracking_domains SET is_default=CASE WHEN id=? THEN ? ELSE 0 END, updated_at=? WHERE org_id=?`,
            row.id, d.is_default ? 1 : 0, nowISO(), orgId);
        }
        if (d.status === "disabled") {
          await run(env, `UPDATE tracking_domains SET status='disabled', is_default=0, updated_at=? WHERE id=?`, nowISO(), row.id);
        }
        return json(await one(env, `SELECT * FROM tracking_domains WHERE id=?`, row.id));
      }
      if (method === "DELETE") {
        // Soft delete: keep the row retired so old links keep resolving.
        await run(env, `UPDATE tracking_domains SET status='retired', is_default=0, updated_at=? WHERE id=?`, nowISO(), row.id);
        await run(env, `UPDATE mailboxes SET tracking_domain_id=NULL WHERE tracking_domain_id=? AND org_id=?`, row.id, orgId);
        return json({ retired: true, note: "The hostname stays reserved so links in sent mail keep resolving." });
      }
    }
    return null;
  }

  async function cron(env) {
    try {
      const rows = await all(env, `SELECT * FROM tracking_domains WHERE status IN ('pending','failed')
        ORDER BY COALESCE(last_checked_at, created_at) ASC LIMIT 50`);
      for (const row of rows) await verifyDomain(env, row);
    } catch {}
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS tracking_domains (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        hostname TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', expected_cname TEXT,
        failure_reason TEXT, is_default INTEGER NOT NULL DEFAULT 0, last_checked_at TEXT, verified_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_tracking_domains_org ON tracking_domains(org_id, status)`,
    ],
    columns: {
      mailboxes: [["tracking_domain_id", "TEXT"]],
      organizations: [["tracking_domain_id", "TEXT"]],
      campaigns: [["unsubscribe_link", "INTEGER NOT NULL DEFAULT 1"]],
      tracking_events: [["is_bot", "INTEGER NOT NULL DEFAULT 0"], ["bot_reason", "TEXT"], ["ip_hash", "TEXT"]],
    },
    routes, cron,
    assertTrackingAllowed, verifiedFor,
    resolveTrackingBase: (env, mailbox) => resolveTrackingBase(env, mailbox),
    classifyBotEvent, hashIp,
    ui: "",
    openapi: [
      { method: "GET", path: "/api/tracking-domains", summary: "List custom tracking domains", tag: "Tracking domains" },
      { method: "POST", path: "/api/tracking-domains", summary: "Add a tracking domain (returns CNAME instructions)", tag: "Tracking domains" },
      { method: "POST", path: "/api/tracking-domains/{id}/verify", summary: "Verify the CNAME via DNS-over-HTTPS", tag: "Tracking domains" },
      { method: "POST", path: "/api/tracking-domains/{id}/apply", summary: "Apply to workspace, mailbox, bulk mailboxes, or a sending domain", tag: "Tracking domains" },
      { method: "POST", path: "/api/tracking-domains/{id}/retire", summary: "Retire a domain while old links keep resolving", tag: "Tracking domains" },
      { method: "GET", path: "/api/tracking-domains/resolve", summary: "Check whether a tracking host resolves (including retired hosts)", tag: "Tracking domains" },
      { method: "POST", path: "/api/tracking-domains/guardrail/check", summary: "Check the verified-domain guardrail for tracking toggles", tag: "Tracking domains" },
      { method: "POST", path: "/api/campaigns/{id}/tracking-settings", summary: "Update campaign tracking toggles (guarded)", tag: "Tracking domains" },
      { method: "POST", path: "/api/tracking-domains/events/classify", summary: "Classify an open or click as human or bot/scanner", tag: "Tracking domains" },
      { method: "GET", path: "/api/tracking-domains/stats", summary: "Tracking event counts with bots excluded from human totals", tag: "Tracking domains" },
    ],
  };
}

// Standalone guardrail for other modules.
export async function assertTrackingAllowed(deps, env, orgId, opts) {
  return createTrackingDomains(deps).assertTrackingAllowed(env, orgId, opts);
}
