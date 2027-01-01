// S32 — Website Visitors (PRD P2-4). A first-party pixel records visits;
// company identification runs through the workspace's own BYOK provider
// (RB2B-style) and is an honest gate until one is connected. Company-level
// is the default: person-level identity is stored only when the workspace
// has completed the compliance checklist and set its lawful-basis flag.
import { failCode, requireWrite, requireAbility, requireRole } from "./shared.js";

export const VISITOR_PROVIDERS = {
  rb2b: { name: "RB2B", gate: "Connect your RB2B account (API key and endpoint) to identify visiting companies." },
  snitcher: { name: "Snitcher", gate: "Connect your Snitcher account (API key and endpoint) to identify visiting companies." },
  clearbit: { name: "Clearbit Reveal", gate: "Connect your Clearbit Reveal account (API key and endpoint) to identify visiting companies." },
  custom: { name: "Custom provider", gate: "Connect your identification provider (API key and endpoint) to identify visiting companies." },
};
export const COMPLIANCE_ITEMS = [
  ["privacy_notice", "Your privacy notice discloses visitor identification and the provider used."],
  ["lawful_basis", "You have documented a lawful basis (for example legitimate interests assessment) for identification."],
  ["provider_dpa", "A data processing agreement is in place with the identification provider."],
  ["opt_out", "Visitors can opt out, and opt-outs are honored and suppressed."],
  ["retention", "A retention period is set and expired visit data is deleted."],
  ["no_sensitive", "Identification is not used on pages that reveal sensitive information (health, finance, children)."],
];
export function complianceComplete(checklist = {}) {
  return COMPLIANCE_ITEMS.every(([key]) => checklist[key] === true);
}
// Pure rule match for auto-add / notify rules.
export function visitorRuleMatches(rule, visit) {
  if (!rule || Number(rule.enabled ?? 1) === 0) return false;
  if (rule.site_id && visit.site_id && rule.site_id !== visit.site_id) return false;
  if (rule.min_employees && !(Number(visit.employees) >= Number(rule.min_employees))) return false;
  const has = (field, needle) => !needle ||
    String(visit[field] || "").toLowerCase().includes(String(needle).toLowerCase());
  return has("industry", rule.industry_contains) && has("company_domain", rule.domain_contains)
    && has("company_name", rule.company_contains) && has("page_url", rule.page_contains);
}
function parseJSON(v, fb = {}) {
  if (v && typeof v === "object") return v;
  try { return JSON.parse(v || ""); } catch { return fb; }
}
function isPrivateHost(host) {
  return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1|.*\.local)$/i.test(host || "");
}

export function createVisitors(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
  const isEmail = deps.isEmail || ((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "")));

  const tables = [
    `CREATE TABLE IF NOT EXISTS visitor_sites (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, domain TEXT, pixel_key TEXT NOT NULL UNIQUE, provider TEXT, provider_credential_encrypted TEXT, lawful_basis_person_level INTEGER NOT NULL DEFAULT 0, compliance TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS visitor_visits (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, site_id TEXT NOT NULL, visitor_id TEXT, company_name TEXT, company_domain TEXT, industry TEXT, employees INTEGER, person_name TEXT, person_email TEXT, person_title TEXT, page_url TEXT, referrer TEXT, utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, identified_level TEXT NOT NULL DEFAULT 'anonymous', identification_status TEXT NOT NULL DEFAULT 'not_identified', provider TEXT, auto_added_contact_id TEXT, rule_id TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS visitor_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, site_id TEXT, campaign_id TEXT, list_id TEXT, min_employees INTEGER, industry_contains TEXT, domain_contains TEXT, company_contains TEXT, page_contains TEXT, slack_webhook_encrypted TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_visitor_visits_org ON visitor_visits(org_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_visitor_visits_company ON visitor_visits(org_id, company_domain, created_at DESC)`,
  ];

  function siteView(row) {
    if (!row) return null;
    const { provider_credential_encrypted, ...rest } = row;
    const compliance = parseJSON(row.compliance);
    return { ...rest, compliance,
      has_provider_credential: !!provider_credential_encrypted,
      provider_gate: row.provider && provider_credential_encrypted ? null
        : (VISITOR_PROVIDERS[row.provider]?.gate ||
          "Choose and connect an identification provider (your own account) to name visiting companies. Visits are still recorded anonymously."),
      compliance_complete: complianceComplete(compliance),
      person_level_enabled: !!row.lawful_basis_person_level && complianceComplete(compliance) };
  }
  async function providerCreds(env, site) {
    if (!site?.provider_credential_encrypted || !deps.v2?.decryptText) return null;
    try { return parseJSON(await deps.v2.decryptText(site.provider_credential_encrypted, env), null); }
    catch { return null; }
  }
  // BYOK identification call; gated (not faked) without provider credentials.
  async function identify(env, site, input) {
    const creds = await providerCreds(env, site);
    if (!site.provider || !creds?.api_key || !creds?.base_url) {
      return { status: "provider_not_configured", company: null, person: null };
    }
    let host; try { host = new URL(creds.base_url).hostname; } catch { return { status: "provider_error" }; }
    if (isPrivateHost(host) || !String(creds.base_url).startsWith("https://")) {
      return { status: "provider_error" };
    }
    try {
      const res = await fetchImpl(String(creds.base_url).replace(/\/$/, "") + (creds.path || "/identify"), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + creds.api_key },
        body: JSON.stringify({ ip: input.ip || "", visitor_id: input.visitor_id || "",
          page_url: input.page_url || "", domain: site.domain || "" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { status: "provider_error" };
      const company = data.company || (data.company_name
        ? { name: data.company_name, domain: data.company_domain, industry: data.industry, employees: data.employees } : null);
      const person = data.person || (data.person_email
        ? { name: data.person_name, email: data.person_email, title: data.person_title } : null);
      return { status: company || person ? "identified" : "not_identified", company, person };
    } catch { return { status: "provider_error" }; }
  }

  async function notify(env, orgId, event, payload, rule) {
    try { if (deps.fireWebhooks) await deps.fireWebhooks(env, orgId, event, payload); } catch {}
    try { if (deps.v2?.notifyIntegrations) await deps.v2.notifyIntegrations(env, orgId, event, payload); } catch {}
    if (rule?.slack_webhook_encrypted && deps.v2?.decryptText) {
      try {
        const hook = await deps.v2.decryptText(rule.slack_webhook_encrypted, env);
        if (hook && /^https:\/\/hooks\.slack\.com\//.test(hook)) {
          await fetchImpl(hook, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: payload.message || "A target company visited your website." }) });
        }
      } catch {}
    }
  }

  // Record one visit (pixel beacon or provider webhook fixture), enforce
  // company-level default, then run auto-add / notify rules.
  async function ingest(env, site, input) {
    const t = nowISO();
    let company = input.company || null;
    let person = input.person || null;
    let status = company || person ? "identified" : "not_identified";
    if (!company && !person) {
      const found = await identify(env, site, input);
      company = found.company; person = found.person; status = found.status;
    }
    const view = siteView(site);
    const personAllowed = view.person_level_enabled;
    const keptPerson = personAllowed ? person : null;
    const level = keptPerson?.email ? "person" : company?.name || company?.domain ? "company" : "anonymous";
    const id = uid();
    const visit = {
      id, org_id: site.org_id, site_id: site.id,
      visitor_id: String(input.visitor_id || "").slice(0, 128) || null,
      company_name: company?.name ? String(company.name).slice(0, 200) : null,
      company_domain: company?.domain ? String(company.domain).toLowerCase().slice(0, 200) : null,
      industry: company?.industry ? String(company.industry).slice(0, 120) : null,
      employees: company?.employees ? Number(company.employees) || null : null,
      person_name: keptPerson?.name ? String(keptPerson.name).slice(0, 160) : null,
      person_email: keptPerson?.email && isEmail(keptPerson.email) ? String(keptPerson.email).toLowerCase() : null,
      person_title: keptPerson?.title ? String(keptPerson.title).slice(0, 160) : null,
      page_url: String(input.page_url || "").slice(0, 1000) || null,
      referrer: String(input.referrer || "").slice(0, 1000) || null,
      utm_source: input.utm?.source || input.utm_source || null,
      utm_medium: input.utm?.medium || input.utm_medium || null,
      utm_campaign: input.utm?.campaign || input.utm_campaign || null,
      identified_level: level, identification_status: status,
      provider: site.provider || null, created_at: t,
    };
    await run(env, `INSERT INTO visitor_visits (id, org_id, site_id, visitor_id, company_name, company_domain, industry, employees, person_name, person_email, person_title, page_url, referrer, utm_source, utm_medium, utm_campaign, identified_level, identification_status, provider, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      visit.id, visit.org_id, visit.site_id, visit.visitor_id, visit.company_name, visit.company_domain,
      visit.industry, visit.employees, visit.person_name, visit.person_email, visit.person_title,
      visit.page_url, visit.referrer, visit.utm_source, visit.utm_medium, visit.utm_campaign,
      visit.identified_level, visit.identification_status, visit.provider, t);

    const actions = [];
    if (level !== "anonymous") {
      const rules = await all(env, `SELECT * FROM visitor_rules WHERE org_id=? AND enabled=1`, site.org_id).catch(() => []);
      for (const rule of rules) {
        if (!visitorRuleMatches(rule, visit)) continue;
        const action = { rule_id: rule.id, rule_name: rule.name };
        // Auto-add needs a person we may lawfully contact; company-only
        // visits notify but never invent a contact.
        if ((rule.campaign_id || rule.list_id) && visit.person_email && personAllowed) {
          let contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`,
            site.org_id, visit.person_email).catch(() => null);
          if (!contact) {
            const cid = uid();
            const [first, ...rest] = String(visit.person_name || "").split(" ");
            await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,'not_contacted',?,?)`,
              cid, site.org_id, visit.person_email, first || null, rest.join(" ") || null,
              visit.company_name, visit.person_title, t, t).catch(() => {});
            contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`,
              site.org_id, visit.person_email).catch(() => null);
          }
          if (contact) {
            action.contact_id = contact.id;
            if (rule.list_id) {
              await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at)
                VALUES (?,?,?,?,?)`, uid(), site.org_id, rule.list_id, contact.id, t).catch(() => {});
              action.list_id = rule.list_id;
            }
            if (rule.campaign_id) {
              const step = await one(env, `SELECT * FROM campaign_steps WHERE campaign_id=? AND org_id=?
                ORDER BY step_order ASC LIMIT 1`, rule.campaign_id, site.org_id).catch(() => null);
              if (step) {
                const sendId = uid();
                await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, created_at)
                  VALUES (?,?,?,?,?,NULL,?,?,'queued',?,?,?,?)`,
                  sendId, site.org_id, rule.campaign_id, step.id, contact.id, contact.email,
                  step.subject || "", t, uid().replace(/-/g, ""), step.step_order, t).catch(() => {});
                action.campaign_id = rule.campaign_id;
                action.scheduled_send_id = sendId;
              }
            }
            await run(env, `UPDATE visitor_visits SET auto_added_contact_id=?, rule_id=? WHERE id=?`,
              contact.id, rule.id, id);
          }
        } else if (rule.campaign_id || rule.list_id) {
          action.auto_add_skipped = personAllowed ? "no_person_email" : "person_level_not_enabled";
        }
        const label = visit.company_name || visit.company_domain || "A company";
        await notify(env, site.org_id, "visitor.identified", {
          visit_id: id, site_id: site.id, company_name: visit.company_name,
          company_domain: visit.company_domain, page_url: visit.page_url, rule_id: rule.id,
          message: `${label} visited ${visit.page_url || "your website"}.`,
        }, rule);
        action.notified = true;
        actions.push(action);
      }
    }
    return { visit: await one(env, `SELECT * FROM visitor_visits WHERE id=?`, id),
      person_level: personAllowed ? "enabled" : "company_level_default", actions };
  }

  function pixelScript(site, origin) {
    const key = site.pixel_key;
    return `(function(){try{
var k=${JSON.stringify(key)},o=${JSON.stringify(origin)};
var id=localStorage.getItem("warmbly_visitor_id");
if(!id){id=Math.random().toString(36).slice(2)+Date.now().toString(36);localStorage.setItem("warmbly_visitor_id",id);}
var q=new URLSearchParams(location.search);
var payload={key:k,visitor_id:id,page_url:location.href,referrer:document.referrer||"",
utm:{source:q.get("utm_source")||"",medium:q.get("utm_medium")||"",campaign:q.get("utm_campaign")||""}};
fetch(o+"/api/public/visitors/collect",{method:"POST",headers:{"content-type":"application/json"},
body:JSON.stringify(payload),keepalive:true}).catch(function(){});
}catch(e){}})();`;
  }

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api" || !auth?.org_id) return null;
    const orgId = auth.org_id;
    const write = () => requireWrite(auth) || requireAbility(auth, "visitors:write");

    if (seg[1] === "visitor-sites") {
      if (!seg[2] && method === "GET") {
        const rows = await all(env, `SELECT * FROM visitor_sites WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json({ sites: rows.map(siteView), providers: VISITOR_PROVIDERS,
          compliance_items: COMPLIANCE_ITEMS.map(([key, label]) => ({ key, label })) });
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        if (!b.name) return failCode("Name the website.", 400, "missing_name");
        const id = uid(), t = nowISO();
        const pixelKey = "px_" + uid().replace(/-/g, "");
        await run(env, `INSERT INTO visitor_sites (id, org_id, name, domain, pixel_key, provider, compliance, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, id, orgId, String(b.name).slice(0, 160),
          b.domain ? String(b.domain).toLowerCase().slice(0, 200) : null, pixelKey,
          VISITOR_PROVIDERS[b.provider] ? b.provider : null, "{}", t, t);
        return json(siteView(await one(env, `SELECT * FROM visitor_sites WHERE id=?`, id)), 201);
      }
      if (seg[2]) {
        const site = await one(env, `SELECT * FROM visitor_sites WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!site) return failCode("Website not found.", 404, "not_found");
        if (!seg[3] && method === "GET") return json(siteView(site));
        if (seg[3] === "pixel-snippet" && method === "GET") {
          return json({ snippet: `<script async src="${url.origin}/pixel/${site.pixel_key}.js"></script>`,
            pixel_url: `${url.origin}/pixel/${site.pixel_key}.js` });
        }
        if (seg[3] === "provider" && method === "PUT") {
          const adminDenied = requireRole(auth, ["owner", "admin"]); if (adminDenied) return adminDenied;
          const b = await bodyJSON(req);
          if (!VISITOR_PROVIDERS[b.provider]) return failCode("Choose a supported provider.", 400, "unknown_provider");
          if (!b.api_key || !b.base_url) return failCode("Provide your provider API key and endpoint.", 400, "missing_provider_credentials");
          if (!deps.encryptCredential) return failCode("Credential encryption is not available on this deployment.", 409, "encryption_unavailable");
          const encrypted = await deps.encryptCredential(
            JSON.stringify({ api_key: String(b.api_key), base_url: String(b.base_url), path: b.path || "/identify" }), env);
          await run(env, `UPDATE visitor_sites SET provider=?, provider_credential_encrypted=?, updated_at=? WHERE id=? AND org_id=?`,
            b.provider, encrypted, nowISO(), site.id, orgId);
          return json(siteView(await one(env, `SELECT * FROM visitor_sites WHERE id=?`, site.id)));
        }
        if (seg[3] === "compliance" && method === "PUT") {
          const adminDenied = requireRole(auth, ["owner", "admin"]); if (adminDenied) return adminDenied;
          const b = await bodyJSON(req);
          const checklist = {};
          for (const [key] of COMPLIANCE_ITEMS) checklist[key] = b.checklist?.[key] === true;
          const wantPerson = b.lawful_basis_person_level === true;
          if (wantPerson && !complianceComplete(checklist)) {
            return failCode("Person-level identification stays off until every compliance item is confirmed. Company-level identification remains available.",
              409, "compliance_incomplete");
          }
          await run(env, `UPDATE visitor_sites SET compliance=?, lawful_basis_person_level=?, updated_at=? WHERE id=? AND org_id=?`,
            JSON.stringify(checklist), wantPerson ? 1 : 0, nowISO(), site.id, orgId);
          return json(siteView(await one(env, `SELECT * FROM visitor_sites WHERE id=?`, site.id)));
        }
        if (!seg[3] && (method === "PATCH" || method === "PUT")) {
          const b = await bodyJSON(req);
          await run(env, `UPDATE visitor_sites SET name=COALESCE(?, name), domain=COALESCE(?, domain),
            enabled=COALESCE(?, enabled), updated_at=? WHERE id=? AND org_id=?`,
            b.name || null, b.domain ? String(b.domain).toLowerCase() : null,
            b.enabled === undefined ? null : b.enabled ? 1 : 0, nowISO(), site.id, orgId);
          return json(siteView(await one(env, `SELECT * FROM visitor_sites WHERE id=?`, site.id)));
        }
        if (!seg[3] && method === "DELETE") {
          await run(env, `DELETE FROM visitor_sites WHERE id=? AND org_id=?`, site.id, orgId);
          return json({ deleted: true });
        }
      }
      return null;
    }

    if (seg[1] === "visitors") {
      if (!seg[2] && method === "GET") {
        const level = url.searchParams.get("level");
        return json(await all(env, `SELECT v.*, s.name AS site_name FROM visitor_visits v
          LEFT JOIN visitor_sites s ON s.id=v.site_id
          WHERE v.org_id=? AND (? IS NULL OR v.identified_level=?)
          ORDER BY v.created_at DESC LIMIT 500`, orgId, level, level));
      }
      if (seg[2] === "companies" && method === "GET") {
        return json(await all(env, `SELECT company_name, company_domain, industry, employees,
          COUNT(*) AS visits, MAX(created_at) AS last_visit_at,
          COUNT(DISTINCT page_url) AS pages
          FROM visitor_visits WHERE org_id=? AND company_domain IS NOT NULL
          GROUP BY company_domain ORDER BY last_visit_at DESC LIMIT 500`, orgId));
      }
      if (seg[2] === "stats" && method === "GET") {
        const row = await one(env, `SELECT COUNT(*) AS visits,
          SUM(CASE WHEN identified_level='company' THEN 1 ELSE 0 END) AS company_visits,
          SUM(CASE WHEN identified_level='person' THEN 1 ELSE 0 END) AS person_visits,
          COUNT(DISTINCT company_domain) AS companies
          FROM visitor_visits WHERE org_id=?`, orgId);
        return json(row || { visits: 0, company_visits: 0, person_visits: 0, companies: 0 });
      }
      return null;
    }

    if (seg[1] === "visitor-rules") {
      if (!seg[2] && method === "GET") {
        const rows = await all(env, `SELECT * FROM visitor_rules WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json(rows.map(({ slack_webhook_encrypted, ...r }) =>
          ({ ...r, has_slack_webhook: !!slack_webhook_encrypted })));
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        if (!b.name) return failCode("Name the rule.", 400, "missing_name");
        let slack = null;
        if (b.slack_webhook_url) {
          if (!/^https:\/\/hooks\.slack\.com\//.test(String(b.slack_webhook_url))) {
            return failCode("Slack webhook must be a hooks.slack.com URL.", 400, "invalid_slack_webhook");
          }
          if (!deps.encryptCredential) return failCode("Credential encryption is not available on this deployment.", 409, "encryption_unavailable");
          slack = await deps.encryptCredential(String(b.slack_webhook_url), env);
        }
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO visitor_rules (id, org_id, name, site_id, campaign_id, list_id, min_employees, industry_contains, domain_contains, company_contains, page_contains, slack_webhook_encrypted, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, String(b.name).slice(0, 160),
          b.site_id || null, b.campaign_id || null, b.list_id || null,
          b.min_employees ? Number(b.min_employees) : null, b.industry_contains || null,
          b.domain_contains || null, b.company_contains || null, b.page_contains || null,
          slack, b.enabled === false ? 0 : 1, t, t);
        const row = await one(env, `SELECT * FROM visitor_rules WHERE id=?`, id);
        const { slack_webhook_encrypted, ...view } = row;
        return json({ ...view, has_slack_webhook: !!slack_webhook_encrypted }, 201);
      }
      if (seg[2] && method === "DELETE") {
        await run(env, `DELETE FROM visitor_rules WHERE id=? AND org_id=?`, seg[2], orgId);
        return json({ deleted: true });
      }
      return null;
    }
    return null;
  }

  async function publicRoutes(req, env, url, seg) {
    // Pixel script: GET /pixel/{key}.js
    if (seg[0] === "pixel" && seg[1] && req.method === "GET") {
      const key = seg[1].replace(/\.js$/, "");
      const site = await one(env, `SELECT * FROM visitor_sites WHERE pixel_key=? AND enabled=1`, key).catch(() => null);
      if (!site) return new Response("/* unknown pixel */", { status: 404, headers: { "content-type": "application/javascript" } });
      return new Response(pixelScript(site, url.origin),
        { headers: { "content-type": "application/javascript", "cache-control": "public, max-age=300" } });
    }
    // Pixel beacon: POST /api/public/visitors/collect
    if (seg[0] === "api" && seg[1] === "public" && seg[2] === "visitors" && seg[3] === "collect" && req.method === "POST") {
      const b = await bodyJSON(req);
      const site = b.key ? await one(env, `SELECT * FROM visitor_sites WHERE pixel_key=? AND enabled=1`, String(b.key)).catch(() => null) : null;
      if (!site) return failCode("Unknown pixel.", 404, "not_found");
      const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "";
      const result = await ingest(env, site, { ...b, ip: String(ip).split(",")[0].trim() });
      return json({ recorded: true, identified_level: result.visit.identified_level,
        identification_status: result.visit.identification_status });
    }
    // Provider webhook: POST /webhooks/visitors/{pixel_key}
    if (seg[0] === "webhooks" && seg[1] === "visitors" && seg[2] && req.method === "POST") {
      const site = await one(env, `SELECT * FROM visitor_sites WHERE pixel_key=? AND enabled=1`, seg[2]).catch(() => null);
      if (!site) return failCode("Unknown pixel.", 404, "not_found");
      const b = await bodyJSON(req);
      const result = await ingest(env, site, {
        visitor_id: b.visitor_id, page_url: b.page_url || b.url, referrer: b.referrer,
        company: b.company || (b.company_name ? { name: b.company_name, domain: b.company_domain,
          industry: b.industry, employees: b.employees } : null),
        person: b.person || (b.person_email ? { name: b.person_name, email: b.person_email,
          title: b.person_title } : null),
        utm: b.utm,
      });
      return json({ recorded: true, visit_id: result.visit.id,
        identified_level: result.visit.identified_level, actions: result.actions });
    }
    return null;
  }

  async function cron(env) {
    // Retention: drop anonymous visits older than 180 days.
    const cutoff = new Date(Date.now() - 180 * 86400000).toISOString();
    await run(env, `DELETE FROM visitor_visits WHERE identified_level='anonymous' AND created_at<?`, cutoff).catch(() => {});
  }

  const openapi = [
    ["GET", "/api/visitor-sites", "Websites, providers and compliance state", "Visitors"],
    ["POST", "/api/visitor-sites", "Add a website and pixel", "Visitors"],
    ["GET", "/api/visitor-sites/{id}/pixel-snippet", "Pixel install snippet", "Visitors"],
    ["PUT", "/api/visitor-sites/{id}/provider", "Connect BYOK identification provider", "Visitors"],
    ["PUT", "/api/visitor-sites/{id}/compliance", "Compliance checklist and person-level lawful-basis flag", "Visitors"],
    ["GET", "/api/visitors", "Recent visits", "Visitors"],
    ["GET", "/api/visitors/companies", "Visiting companies", "Visitors"],
    ["GET", "/api/visitors/stats", "Visitor identification summary", "Visitors"],
    ["GET", "/api/visitor-rules", "Auto-add and notify rules", "Visitors"],
    ["POST", "/api/visitor-rules", "Create an auto-add / Slack notify rule", "Visitors"],
    ["GET", "/pixel/{key}.js", "Public visitor pixel script", "Visitors"],
    ["POST", "/api/public/visitors/collect", "Public pixel beacon", "Visitors"],
    ["POST", "/webhooks/visitors/{key}", "Provider identification webhook", "Visitors"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  const ui = `<script>
window.registerSection("visitors", "Visitors", function () {
  shell(head("Visitors", "See which companies visit your website. Company-level by default; person-level only with a completed compliance checklist and lawful basis."));
  Promise.all([api("/api/visitor-sites"), api("/api/visitors/companies"), api("/api/visitors"), api("/api/visitor-rules")])
    .then(function (r) {
      var sites = r[0].sites || [], companies = r[1] || [], visits = r[2] || [], rules = r[3] || [];
      var siteRows = sites.map(function (s) {
        return "<tr><td>" + esc(s.name) + '<div class="muted">' + esc(s.domain || "") + "</div></td><td>"
          + esc(s.provider || "not connected") + "</td><td>"
          + (s.person_level_enabled ? badge("person-level on", "ok") : badge("company-level")) + "</td><td>"
          + '<button class="btn-ghost" onclick="visitorsCopyPixel(\\'' + s.id + '\\')">Copy pixel</button> '
          + '<button class="btn-ghost" onclick="visitorsProvider(\\'' + s.id + '\\')">Provider</button> '
          + '<button class="btn-ghost" onclick="visitorsCompliance(\\'' + s.id + '\\')">Compliance</button></td></tr>'
          + (s.provider_gate ? '<tr><td colspan="4" class="muted">' + esc(s.provider_gate) + "</td></tr>" : "");
      });
      var companyRows = companies.map(function (c) {
        return "<tr><td>" + esc(c.company_name || c.company_domain) + '<div class="muted">' + esc(c.company_domain || "") + "</div></td><td>"
          + esc(c.industry || "—") + "</td><td>" + esc(c.employees || "—") + "</td><td>" + esc(c.visits)
          + "</td><td>" + fmtDate(c.last_visit_at) + "</td></tr>";
      });
      var visitRows = visits.slice(0, 50).map(function (v) {
        return "<tr><td>" + esc(v.company_name || v.company_domain || "Anonymous") + "</td><td>"
          + esc(v.page_url || "") + "</td><td>" + badge(v.identified_level) + "</td><td>"
          + fmtDate(v.created_at) + "</td></tr>";
      });
      var ruleRows = rules.map(function (x) {
        return "<tr><td>" + esc(x.name) + "</td><td>" + esc(x.industry_contains || x.domain_contains || x.page_contains || "all identified visits")
          + "</td><td>" + (x.campaign_id ? badge("auto-add campaign", "ok") : "") + " "
          + (x.has_slack_webhook ? badge("Slack", "ok") : "") + "</td></tr>";
      });
      shell(head("Visitors", "See which companies visit your website. Company-level by default; person-level only with a completed compliance checklist and lawful basis.",
        '<button class="btn" onclick="visitorsAddSite()">Add website</button> <button class="btn-ghost" onclick="visitorsAddRule()">New rule</button>')
        + "<h2>Websites</h2>" + table(["Website", "Provider", "Identification", ""], siteRows)
        + "<h2>Visiting companies</h2>" + table(["Company", "Industry", "Employees", "Visits", "Last visit"], companyRows)
        + "<h2>Recent visits</h2>" + table(["Company", "Page", "Level", "When"], visitRows)
        + "<h2>Auto-add and notify rules</h2>" + table(["Rule", "Matches", "Actions"], ruleRows));
    }).catch(function (e) { toast(e.message || e, "error"); });
});
function visitorsAddSite() {
  openForm("Add website", [
    { name: "name", label: "Website name" },
    { name: "domain", label: "Domain", placeholder: "example.com" }
  ], function (d) {
    return api("/api/visitor-sites", { method: "POST", body: d })
      .then(function () { toast("Website added. Copy the pixel onto your site.", "success"); });
  }, "Add website");
}
function visitorsCopyPixel(id) {
  api("/api/visitor-sites/" + id + "/pixel-snippet").then(function (r) {
    if (navigator.clipboard) navigator.clipboard.writeText(r.snippet);
    toast("Pixel snippet copied. Paste it before the closing head tag on your site.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function visitorsProvider(id) {
  openForm("Identification provider (your account)", [
    { name: "provider", label: "Provider", type: "select", options: [
      ["rb2b", "RB2B"], ["snitcher", "Snitcher"], ["clearbit", "Clearbit Reveal"], ["custom", "Custom"]] },
    { name: "api_key", label: "API key (stored encrypted, never shown again)" },
    { name: "base_url", label: "Provider endpoint", placeholder: "https://api.provider.example" }
  ], function (d) {
    return api("/api/visitor-sites/" + id + "/provider", { method: "PUT", body: d })
      .then(function () { toast("Provider connected.", "success"); });
  }, "Connect provider");
}
function visitorsCompliance(id) {
  confirmModal("Compliance checklist",
    "Person-level identification requires: a privacy notice disclosing identification, a documented lawful basis, a provider data processing agreement, visitor opt-out honored, a retention period, and no use on sensitive pages. Confirm all six are in place to enable person-level identification. Company-level stays on either way.",
    "Enable person-level",
    function () {
      return api("/api/visitor-sites/" + id + "/compliance", { method: "PUT", body: {
        lawful_basis_person_level: true,
        checklist: { privacy_notice: true, lawful_basis: true, provider_dpa: true,
          opt_out: true, retention: true, no_sensitive: true } } })
        .then(function () { toast("Person-level identification enabled.", "success"); });
    });
}
function visitorsAddRule() {
  openForm("Auto-add and notify rule", [
    { name: "name", label: "Rule name", placeholder: "Enterprise SaaS visitors" },
    { name: "industry_contains", label: "Industry contains", placeholder: "Software" },
    { name: "min_employees", label: "Minimum employees", type: "number" },
    { name: "page_contains", label: "Page URL contains", placeholder: "/pricing" },
    { name: "campaign_id", label: "Auto-add to campaign ID (person-level only)" },
    { name: "slack_webhook_url", label: "Slack webhook URL (stored encrypted)" }
  ], function (d) {
    var body = { name: d.name, industry_contains: d.industry_contains || null,
      min_employees: d.min_employees ? Number(d.min_employees) : null,
      page_contains: d.page_contains || null, campaign_id: d.campaign_id || null,
      slack_webhook_url: d.slack_webhook_url || null };
    return api("/api/visitor-rules", { method: "POST", body: body })
      .then(function () { toast("Rule saved.", "success"); });
  }, "Save rule");
}
</script>`;

  return { tables, columns: {}, routes, publicRoutes, cron, queue: async () => false,
    hooks: {}, ui, openapi, _internals: { ingest, identify, siteView } };
}
