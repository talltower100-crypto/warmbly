// S28 — Integrations breadth (M7 developer parity).
//
// Connector registry in PRD priority order: GoHighLevel, Calendly,
// Google Sheets, Clay, Salesforce, Attio, Zoho, Insightly, EmailGuard,
// HeyReach, Aimfox, Expandi, Notion, ClickUp, Cal.com, Intercom, plus
// video-personalization merge fields (Sendspark, Pitchlane).
//
// Every connector ships complete-but-dark behind its credential gate:
// the user pastes a token (or completes the provider OAuth flow and
// pastes the resulting token) in Developers → Integrations; tokens are
// AES-GCM encrypted via deps.encryptCredential into the `integrations`
// table and are write-only (never returned, never logged). Test, sync
// and action calls go through deps.fetchFn || fetch so contract tests
// mock the provider — no real third-party calls in QA.
//
// Routes: /api/integrations2/* (pattern-level; provider is a path param).
// v2 org_settings tokens (Slack/HubSpot/Pipedrive) remain untouched.

import { failCode, requireWrite } from "./shared.js";

const F = (email = "email", first = "first_name", last = "last_name", company = "company") =>
  ({ email, first_name: first, last_name: last, company });

export const CONNECTORS = [
  { id: "gohighlevel", name: "GoHighLevel", category: "crm", auth: "oauth_or_token",
    gate: "Create a GoHighLevel private integration or marketplace app, then paste its access token and location ID.",
    baseUrl: "https://services.leadconnectorhq.com", headers: { Version: "2021-07-28" },
    configFields: ["location_id"], test: { method: "GET", path: "/locations/{location_id}" },
    sync: { method: "POST", path: "/contacts/", description: "Create/update contacts; label rules can create opportunities (see actions)." },
    actions: {
      create_contact: { method: "POST", path: "/contacts/", description: "Create a contact from a lead (e.g. on label)." },
      create_opportunity: { method: "POST", path: "/opportunities/", description: "Create an opportunity in a pipeline/stage on label." },
      add_note: { method: "POST", path: "/contacts/{contact_id}/notes", description: "Attach a reply as a contact note." },
    }, defaultMapping: F() },
  { id: "calendly", name: "Calendly", category: "scheduling", auth: "oauth_or_token",
    gate: "Create a Calendly personal access token (or OAuth app) and paste it; booking webhooks mark leads Meeting Booked.",
    baseUrl: "https://api.calendly.com", configFields: ["event_type_uri", "timezone"],
    test: { method: "GET", path: "/users/me" },
    sync: { method: "GET", path: "/event_types", description: "Refresh event types used for {{calendly_link}} / {{calendly_slots}} variables." },
    actions: {
      availability: { method: "GET", path: "/event_type_available_times", description: "Fetch bookable slots for AI-agent offers." },
      list_bookings: { method: "GET", path: "/scheduled_events", description: "List recent bookings." },
    }, defaultMapping: F("email", "name", "name", "company"),
    mergeFields: ["calendly_link", "calendly_slots", "calendly_tz"] },
  { id: "google-sheets", name: "Google Sheets", category: "data", auth: "oauth_or_token",
    gate: "Connect a Google account with Sheets access and paste the access token plus spreadsheet ID. Sync is add-only, up to 10,000 rows.",
    baseUrl: "https://sheets.googleapis.com/v4", configFields: ["spreadsheet_id", "sheet_name"],
    test: { method: "GET", path: "/spreadsheets/{spreadsheet_id}" },
    sync: { method: "POST", path: "/spreadsheets/{spreadsheet_id}/values/{sheet_name}:append", description: "Append leads/blocklist rows (add-only)." },
    actions: {
      append_rows: { method: "POST", path: "/spreadsheets/{spreadsheet_id}/values/{sheet_name}:append", description: "Append mapped rows." },
      read_rows: { method: "GET", path: "/spreadsheets/{spreadsheet_id}/values/{sheet_name}", description: "Read rows for lead/blocklist import." },
    }, defaultMapping: F() },
  { id: "clay", name: "Clay", category: "enrichment", auth: "webhook",
    gate: "Paste your Clay table webhook URL (and API key if your table requires one).",
    baseUrl: "", configFields: ["webhook_url"], test: { method: "POST", path: "{webhook_url}", body: { warmbly_test: true } },
    sync: { method: "POST", path: "{webhook_url}", description: "Push leads to a Clay table for enrichment." },
    actions: {
      push_lead: { method: "POST", path: "{webhook_url}", description: "Find/create-update a lead in Clay." },
      import_to_campaign: { method: "POST", path: "{webhook_url}", description: "Ask Clay to return enriched rows for campaign import." },
      blocklist: { method: "POST", path: "{webhook_url}", description: "Send blocklist entries to Clay." },
    }, defaultMapping: F() },
  { id: "salesforce", name: "Salesforce", category: "crm", auth: "oauth_or_token",
    gate: "Create a Salesforce connected app, complete OAuth, then paste the access token and your instance URL.",
    baseUrl: "{instance_url}/services/data/v59.0", configFields: ["instance_url"],
    test: { method: "GET", path: "/query?q=SELECT+Id+FROM+Lead+LIMIT+1" },
    sync: { method: "POST", path: "/sobjects/Lead", description: "Create leads from Warmbly contacts/replies." },
    actions: {
      create_lead: { method: "POST", path: "/sobjects/Lead", description: "Create a Salesforce Lead." },
      create_task: { method: "POST", path: "/sobjects/Task", description: "Create a follow-up Task on reply." },
    }, defaultMapping: F("Email", "FirstName", "LastName", "Company") },
  { id: "attio", name: "Attio", category: "crm", auth: "api_key",
    gate: "Create an Attio API key with record read/write scopes and paste it.",
    baseUrl: "https://api.attio.com/v2", configFields: [],
    test: { method: "GET", path: "/self" },
    sync: { method: "PUT", path: "/objects/people/records", description: "Assert people records from leads." },
    actions: {
      assert_person: { method: "PUT", path: "/objects/people/records", description: "Create/update a person." },
      add_note: { method: "POST", path: "/notes", description: "Attach a reply note." },
    }, defaultMapping: F("email_addresses", "name", "name", "company") },
  { id: "zoho", name: "Zoho CRM", category: "crm", auth: "oauth_or_token",
    gate: "Create a Zoho API console client, complete OAuth, then paste the access token.",
    baseUrl: "https://www.zohoapis.com/crm/v6", headers: {}, authHeader: "Zoho-oauthtoken",
    configFields: [], test: { method: "GET", path: "/org" },
    sync: { method: "POST", path: "/Leads", description: "Create Zoho leads from Warmbly contacts." },
    actions: { create_lead: { method: "POST", path: "/Leads", description: "Create a Zoho Lead." } },
    defaultMapping: F("Email", "First_Name", "Last_Name", "Company") },
  { id: "insightly", name: "Insightly", category: "crm", auth: "api_key",
    gate: "Copy your Insightly API key from User Settings and paste it.",
    baseUrl: "https://api.insightly.com/v3.1", authStyle: "basic", configFields: [],
    test: { method: "GET", path: "/Contacts?top=1" },
    sync: { method: "POST", path: "/Contacts", description: "Create Insightly contacts from leads." },
    actions: { create_contact: { method: "POST", path: "/Contacts", description: "Create a contact." } },
    defaultMapping: F("EMAIL_ADDRESS", "FIRST_NAME", "LAST_NAME", "ORGANISATION_NAME") },
  { id: "emailguard", name: "EmailGuard", category: "deliverability", auth: "api_key",
    gate: "Paste your EmailGuard API key to pull placement/health signals into deliverability views.",
    baseUrl: "https://app.emailguard.io/api", configFields: [],
    test: { method: "GET", path: "/domains" },
    sync: { method: "GET", path: "/domains", description: "Pull domain health/placement status." },
    actions: { domain_health: { method: "GET", path: "/domains/{domain}", description: "Health for one sending domain." } },
    defaultMapping: F() },
  { id: "heyreach", name: "HeyReach", category: "linkedin", auth: "api_key",
    gate: "Paste your HeyReach API key. Warmbly hands off non-responders; LinkedIn automation runs in HeyReach.",
    baseUrl: "https://api.heyreach.io/api/public", authHeader: "X-API-KEY", configFields: ["campaign_id"],
    test: { method: "GET", path: "/auth/CheckApiKey" },
    sync: { method: "POST", path: "/campaign/AddLeadsToCampaignV2", description: "Push non-responder leads into a HeyReach campaign." },
    actions: { add_leads: { method: "POST", path: "/campaign/AddLeadsToCampaignV2", description: "Add leads to a LinkedIn campaign." } },
    defaultMapping: F("emailAddress", "firstName", "lastName", "companyName") },
  { id: "aimfox", name: "Aimfox", category: "linkedin", auth: "api_key",
    gate: "Paste your Aimfox API key for LinkedIn handoff of non-responders.",
    baseUrl: "https://api.aimfox.com/api/v2", configFields: ["campaign_id"],
    test: { method: "GET", path: "/accounts" },
    sync: { method: "POST", path: "/campaigns/{campaign_id}/leads", description: "Push leads into an Aimfox campaign." },
    actions: { add_leads: { method: "POST", path: "/campaigns/{campaign_id}/leads", description: "Add leads." } },
    defaultMapping: F("email", "first_name", "last_name", "company") },
  { id: "expandi", name: "Expandi", category: "linkedin", auth: "api_key",
    gate: "Paste your Expandi API key for LinkedIn handoff of non-responders.",
    baseUrl: "https://api.expandi.io/api/v1", configFields: ["campaign_id"],
    test: { method: "GET", path: "/campaigns" },
    sync: { method: "POST", path: "/campaigns/{campaign_id}/contacts", description: "Push leads into an Expandi campaign." },
    actions: { add_contacts: { method: "POST", path: "/campaigns/{campaign_id}/contacts", description: "Add contacts." } },
    defaultMapping: F() },
  { id: "notion", name: "Notion", category: "productivity", auth: "api_key",
    gate: "Create a Notion internal integration, share a database with it, then paste the token and database ID.",
    baseUrl: "https://api.notion.com/v1", headers: { "Notion-Version": "2022-06-28" },
    configFields: ["database_id"], test: { method: "GET", path: "/users/me" },
    sync: { method: "POST", path: "/pages", description: "Create a database page per interested reply." },
    actions: { create_page: { method: "POST", path: "/pages", description: "Create a page from a lead/reply." } },
    defaultMapping: F("Email", "First name", "Last name", "Company") },
  { id: "clickup", name: "ClickUp", category: "productivity", auth: "api_key",
    gate: "Paste a ClickUp personal API token and the list ID where reply tasks should land.",
    baseUrl: "https://api.clickup.com/api/v2", authStyle: "raw", configFields: ["list_id"],
    test: { method: "GET", path: "/user" },
    sync: { method: "POST", path: "/list/{list_id}/task", description: "Create a task per interested reply." },
    actions: { create_task: { method: "POST", path: "/list/{list_id}/task", description: "Create a task." } },
    defaultMapping: F() },
  { id: "cal-com", name: "Cal.com", category: "scheduling", auth: "api_key",
    gate: "Paste a Cal.com API key; booking webhooks mark leads Meeting Booked.",
    baseUrl: "https://api.cal.com/v2", configFields: ["event_type_id", "timezone"],
    test: { method: "GET", path: "/me" },
    sync: { method: "GET", path: "/event-types", description: "Refresh event types for booking links." },
    actions: { list_bookings: { method: "GET", path: "/bookings", description: "List recent bookings." } },
    defaultMapping: F(), mergeFields: ["cal_link", "cal_slots", "cal_tz"] },
  { id: "intercom", name: "Intercom", category: "support", auth: "api_key",
    gate: "Paste an Intercom access token with contact read/write scopes.",
    baseUrl: "https://api.intercom.io", headers: { "Intercom-Version": "2.11" }, configFields: [],
    test: { method: "GET", path: "/me" },
    sync: { method: "POST", path: "/contacts", description: "Create/update Intercom contacts from leads." },
    actions: {
      create_contact: { method: "POST", path: "/contacts", description: "Create a contact." },
      add_note: { method: "POST", path: "/contacts/{contact_id}/notes", description: "Attach a reply note." },
    }, defaultMapping: F() },
  { id: "sendspark", name: "Sendspark", category: "video", auth: "api_key",
    gate: "Paste your Sendspark API key. Per-lead video URLs arrive as merge fields on contacts.",
    baseUrl: "https://api.sendspark.com/v1", configFields: [],
    test: { method: "GET", path: "/videos?limit=1" },
    sync: { method: "POST", path: "/videos/personalized", description: "Request personalized videos for campaign leads." },
    actions: { request_video: { method: "POST", path: "/videos/personalized", description: "Generate a personalized video." } },
    defaultMapping: F(), mergeFields: ["sendspark_video_url", "sendspark_thumbnail_url", "sendspark_gif_url"] },
  { id: "pitchlane", name: "Pitchlane", category: "video", auth: "api_key",
    gate: "Paste your Pitchlane API key. Per-lead video URLs arrive as merge fields on contacts.",
    baseUrl: "https://api.pitchlane.com/v1", configFields: [],
    test: { method: "GET", path: "/videos?limit=1" },
    sync: { method: "POST", path: "/videos", description: "Request personalized videos for campaign leads." },
    actions: { request_video: { method: "POST", path: "/videos", description: "Generate a personalized video." } },
    defaultMapping: F(), mergeFields: ["pitchlane_video_url", "pitchlane_thumbnail_url", "pitchlane_gif_url"] },
  // Bring-your-own AI keys (PlusVibe parity §7.9/§8.9). Keys are stored
  // encrypted and write-only like every connector token; test/sync only
  // list models, so verifying a key never spends generation credits.
  { id: "openai", name: "OpenAI", category: "ai", auth: "api_key",
    gate: "Paste your OpenAI API key to use your own OpenAI account for AI features. Workers AI keeps working without it.",
    baseUrl: "https://api.openai.com/v1", configFields: ["model"],
    test: { method: "GET", path: "/models" },
    sync: { method: "GET", path: "/models", description: "Verify the key and refresh the model list." },
    actions: { list_models: { method: "GET", path: "/models", description: "List models available to this key." } },
    defaultMapping: F() },
  { id: "anthropic", name: "Claude (Anthropic)", category: "ai", auth: "api_key",
    gate: "Paste your Anthropic API key to use Claude with your own Anthropic account.",
    baseUrl: "https://api.anthropic.com/v1", authHeader: "x-api-key",
    headers: { "anthropic-version": "2023-06-01" }, configFields: ["model"],
    test: { method: "GET", path: "/models" },
    sync: { method: "GET", path: "/models", description: "Verify the key and refresh the model list." },
    actions: { list_models: { method: "GET", path: "/models", description: "List models available to this key." } },
    defaultMapping: F() },
  { id: "gemini", name: "Gemini (Google AI)", category: "ai", auth: "api_key",
    gate: "Paste your Google AI Studio API key to use Gemini with your own Google account.",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta", authHeader: "x-goog-api-key",
    configFields: ["model"],
    test: { method: "GET", path: "/models" },
    sync: { method: "GET", path: "/models", description: "Verify the key and refresh the model list." },
    actions: { list_models: { method: "GET", path: "/models", description: "List models available to this key." } },
    defaultMapping: F() },
  { id: "deepseek", name: "DeepSeek", category: "ai", auth: "api_key",
    gate: "Paste your DeepSeek API key to use DeepSeek models with your own account.",
    baseUrl: "https://api.deepseek.com", configFields: ["model"],
    test: { method: "GET", path: "/models" },
    sync: { method: "GET", path: "/models", description: "Verify the key and refresh the model list." },
    actions: { list_models: { method: "GET", path: "/models", description: "List models available to this key." } },
    defaultMapping: F() },
];

export const VIDEO_MERGE_FIELDS = CONNECTORS
  .filter((c) => c.category === "video")
  .flatMap((c) => (c.mergeFields || []).map((field) => ({ field, provider: c.id,
    usage: `{{${field}}}` })));

export function applyFieldMapping(contact, mapping) {
  const out = {};
  for (const [warmblyField, providerField] of Object.entries(mapping || {})) {
    if (contact && contact[warmblyField] != null && contact[warmblyField] !== "") {
      out[providerField] = contact[warmblyField];
    }
  }
  return out;
}

// Build the outbound request for a connector operation. Exported for
// contract tests; token is only ever placed in the auth header.
export function buildConnectorRequest(connector, op, { token, config = {}, payload } = {}) {
  let path = op.path;
  let base = connector.baseUrl || "";
  const fill = (s) => s.replace(/\{(\w+)\}/g, (_, k) => {
    const v = config[k] ?? (payload && payload[k]);
    if (v == null || v === "") throw new Error(`Missing ${k} in connector configuration`);
    const str = String(v);
    return /^https?:\/\//.test(str) ? str.replace(/\/$/, "") : encodeURIComponent(str).replace(/%2F/gi, "/");
  });
  base = base ? fill(base) : "";
  path = path.startsWith("{") ? fill(path) : fill(path);
  const url = path.startsWith("http") ? path : base.replace(/\/$/, "") + (path.startsWith("/") ? path : "/" + path);
  const headers = { "content-type": "application/json", ...(connector.headers || {}) };
  if (token) {
    if (connector.authStyle === "basic") headers.authorization = "Basic " + btoa(token + ":");
    else if (connector.authStyle === "raw") headers.authorization = token;
    else if (connector.authHeader) headers[connector.authHeader] = token;
    else headers.authorization = "Bearer " + token;
  }
  return { url, init: { method: op.method, headers,
    body: ["GET", "HEAD"].includes(op.method) ? undefined : JSON.stringify(payload ?? op.body ?? {}) } };
}

const TABLES = [
  `CREATE TABLE IF NOT EXISTS integrations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, provider TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'not_connected', config_json TEXT, token_encrypted TEXT, field_mapping_json TEXT, last_sync_at TEXT, last_error TEXT, sync_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, provider))`,
  `CREATE INDEX IF NOT EXISTS idx_integrations_org ON integrations(org_id)`,
];

export function createIntegrations2(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, encryptCredential } = deps;
  const fetchFn = () => deps.fetchFn || globalThis.fetch;

  const byId = (id) => CONNECTORS.find((c) => c.id === id) || null;

  async function rowFor(env, orgId, provider) {
    return one(env, `SELECT * FROM integrations WHERE org_id=? AND provider=?`, orgId, provider).catch(() => null);
  }

  function present(connector, row) {
    let config = {};
    let mapping = connector.defaultMapping;
    try { config = JSON.parse(row?.config_json || "{}"); } catch {}
    try { if (row?.field_mapping_json) mapping = JSON.parse(row.field_mapping_json); } catch {}
    return {
      id: connector.id, name: connector.name, category: connector.category, auth: connector.auth,
      gate: connector.gate, config_fields: connector.configFields,
      actions: Object.entries(connector.actions).map(([name, a]) => ({ name, description: a.description })),
      sync_description: connector.sync.description,
      merge_fields: connector.mergeFields || [],
      status: row?.status || "not_connected",
      has_token: !!row?.token_encrypted,
      config, field_mapping: mapping,
      last_sync_at: row?.last_sync_at || null, last_error: row?.last_error || null,
      sync_count: row?.sync_count || 0,
    };
  }

  async function decryptToken(env, row) {
    if (!row?.token_encrypted) return null;
    if (deps.v2 && typeof deps.v2.decryptText === "function") {
      return deps.v2.decryptText(row.token_encrypted, env);
    }
    return null;
  }

  async function callProvider(env, connector, row, op, payload) {
    const token = await decryptToken(env, row);
    const needsToken = connector.auth !== "webhook";
    if (needsToken && !token) {
      return { gate: true, error: `${connector.name} is not connected. ${connector.gate}` };
    }
    let config = {};
    try { config = JSON.parse(row?.config_json || "{}"); } catch {}
    let built;
    try {
      built = buildConnectorRequest(connector, op, { token, config, payload });
    } catch (e) {
      return { gate: true, error: `${connector.name}: ${e.message}. ${connector.gate}` };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetchFn()(built.url, { ...built.init, signal: ctrl.signal });
      let data = null;
      try { data = await res.json(); } catch { try { data = await res.text(); } catch {} }
      const ok = res.status >= 200 && res.status < 300;
      const error = ok ? null : `${connector.name} request failed (${res.status})` +
        (data && typeof data === "object" && (data.message || data.error)
          ? ": " + String(data.message || data.error).slice(0, 200) : "");
      await run(env, `UPDATE integrations SET status=?, last_error=?, updated_at=? WHERE org_id=? AND provider=?`,
        ok ? "connected" : "error", error, nowISO(), row.org_id, connector.id).catch(() => {});
      return { ok, status: res.status, data, error };
    } catch (e) {
      const error = `${connector.name} request could not be completed.`;
      await run(env, `UPDATE integrations SET status='error', last_error=?, updated_at=? WHERE org_id=? AND provider=?`,
        error, nowISO(), row.org_id, connector.id).catch(() => {});
      return { ok: false, status: 0, error };
    } finally {
      clearTimeout(timer);
    }
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "integrations2") return null;
    const method = req.method;

    if (!seg[2] && method === "GET") {
      const rows = await all(env, `SELECT * FROM integrations WHERE org_id=?`, auth.org_id).catch(() => []);
      const byProvider = Object.fromEntries(rows.map((r) => [r.provider, r]));
      return json({ connectors: CONNECTORS.map((c) => present(c, byProvider[c.id])),
        video_merge_fields: VIDEO_MERGE_FIELDS });
    }
    if (seg[2] === "video-fields" && method === "GET") {
      return json({ merge_fields: VIDEO_MERGE_FIELDS,
        note: "Store per-lead video URLs in contact custom fields with these names, then use {{field}} in campaign copy." });
    }

    const connector = byId(seg[2]);
    if (!connector) return fail("Unknown integration provider", 404);
    const row = await rowFor(env, auth.org_id, connector.id);

    if (!seg[3] && method === "GET") return json(present(connector, row));

    if (!seg[3] && method === "PUT") {
      const denied = requireWrite(auth);
      if (denied) return denied;
      const d = await bodyJSON(req);
      const config = {};
      for (const f of connector.configFields) {
        if (d.config && d.config[f] != null) config[f] = String(d.config[f]).slice(0, 500);
      }
      let tokenEncrypted = row?.token_encrypted || null;
      if (d.token != null && String(d.token).trim() !== "") {
        tokenEncrypted = await encryptCredential(String(d.token).trim(), env);
        if (!tokenEncrypted) {
          return failCode("Server is not configured: ENCRYPTION_KEY is missing, so tokens cannot be stored.", 503, "encryption_not_configured");
        }
      }
      const mapping = d.field_mapping && typeof d.field_mapping === "object"
        ? d.field_mapping : (row?.field_mapping_json ? JSON.parse(row.field_mapping_json) : connector.defaultMapping);
      const status = tokenEncrypted || connector.auth === "webhook" && config.webhook_url ? "configured" : "not_connected";
      if (row) {
        await run(env, `UPDATE integrations SET status=?, config_json=?, token_encrypted=?, field_mapping_json=?, last_error=NULL, updated_at=? WHERE id=?`,
          status, JSON.stringify({ ...(JSON.parse(row.config_json || "{}")), ...config }),
          tokenEncrypted, JSON.stringify(mapping), nowISO(), row.id);
      } else {
        await run(env, `INSERT INTO integrations (id, org_id, provider, status, config_json, token_encrypted, field_mapping_json, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`,
          uid(), auth.org_id, connector.id, status, JSON.stringify(config),
          tokenEncrypted, JSON.stringify(mapping), nowISO(), nowISO());
      }
      if (logActivity) await logActivity(env, auth.org_id, "integration_configured", "integration", connector.id, connector.name);
      return json(present(connector, await rowFor(env, auth.org_id, connector.id)));
    }

    if (!seg[3] && method === "DELETE") {
      const denied = requireWrite(auth);
      if (denied) return denied;
      await run(env, `DELETE FROM integrations WHERE org_id=? AND provider=?`, auth.org_id, connector.id);
      return json({ id: connector.id, status: "not_connected", disconnected: true });
    }

    if (seg[3] === "field-mapping" && method === "GET") {
      return json({ provider: connector.id, field_mapping: present(connector, row).field_mapping });
    }
    if (seg[3] === "field-mapping" && method === "PUT") {
      const denied = requireWrite(auth);
      if (denied) return denied;
      const d = await bodyJSON(req);
      const mapping = d.field_mapping && typeof d.field_mapping === "object" ? d.field_mapping : null;
      if (!mapping) return fail("field_mapping object is required");
      if (row) {
        await run(env, `UPDATE integrations SET field_mapping_json=?, updated_at=? WHERE id=?`,
          JSON.stringify(mapping), nowISO(), row.id);
      } else {
        await run(env, `INSERT INTO integrations (id, org_id, provider, status, field_mapping_json, created_at, updated_at)
          VALUES (?,?,?,'not_connected',?,?,?)`,
          uid(), auth.org_id, connector.id, JSON.stringify(mapping), nowISO(), nowISO());
      }
      return json({ provider: connector.id, field_mapping: mapping });
    }

    if (seg[3] === "status" && method === "GET") {
      const p = present(connector, row);
      return json({ provider: connector.id, status: p.status, has_token: p.has_token,
        last_sync_at: p.last_sync_at, last_error: p.last_error, sync_count: p.sync_count, gate: connector.gate });
    }

    if ((seg[3] === "test" || seg[3] === "sync" || seg[3] === "action") && method === "POST") {
      const denied = requireWrite(auth);
      if (denied) return denied;
      if (!row) return failCode(`${connector.name} is not connected. ${connector.gate}`, 503, "integration_not_connected");
      const d = await bodyJSON(req);
      let op, payload;
      if (seg[3] === "test") {
        op = connector.test; payload = d.payload || op.body;
      } else if (seg[3] === "sync") {
        op = connector.sync;
        const mapping = present(connector, row).field_mapping;
        let contacts = Array.isArray(d.contacts) ? d.contacts : null;
        if (!contacts) {
          contacts = await all(env,
            `SELECT email, first_name, last_name, company, title, status FROM contacts WHERE org_id=? ORDER BY created_at DESC LIMIT 100`,
            auth.org_id).catch(() => []);
        }
        const records = contacts.slice(0, 100).map((c) => applyFieldMapping(c, mapping));
        payload = connector.id === "google-sheets"
          ? { values: records.map((r) => Object.values(r)) }
          : { records, ...(d.payload || {}) };
      } else {
        const action = connector.actions[d.action];
        if (!action) {
          return failCode(`Unknown action for ${connector.name}. Available: ${Object.keys(connector.actions).join(", ")}`, 400, "unknown_action");
        }
        op = action;
        const mapping = present(connector, row).field_mapping;
        payload = d.contact ? { ...applyFieldMapping(d.contact, mapping), ...(d.payload || {}) } : (d.payload || {});
        // Path params (contact_id, domain, ...) may ride in payload.
        payload = { ...payload, ...(d.path_params || {}) };
      }
      const result = await callProvider(env, connector, row, op, payload);
      if (result.gate) return failCode(result.error, 503, "integration_not_connected");
      if (seg[3] === "sync" && result.ok) {
        await run(env, `UPDATE integrations SET last_sync_at=?, sync_count=sync_count+1, updated_at=? WHERE id=?`,
          nowISO(), nowISO(), row.id).catch(() => {});
      }
      if (logActivity) {
        await logActivity(env, auth.org_id, `integration_${seg[3]}`, "integration", connector.id,
          result.ok ? "ok" : "failed");
      }
      return json({ provider: connector.id, operation: seg[3], ok: !!result.ok,
        provider_status: result.status, ...(result.error ? { error: result.error } : {}),
        data: result.data ?? null }, result.ok ? 200 : 502);
    }

    return null;
  }

  // Developers UI section: endpoint count, MCP tools, connected agents,
  // API docs links, integrations grid. Uses only shell helpers from ui.js.
  const ui = `<script>
(function () {
  if (!window.registerSection) return;
  window._devConnectors = [];
  function devConnect(id, name) {
    openForm("Connect " + name, [
      { name: "token", label: "Token / API key (stored encrypted, never shown again)", type: "password" },
      { name: "config", label: "Config JSON (for example {\\"location_id\\": \\"...\\"})", type: "textarea", rows: 3 }
    ], function (data) {
      var cfg = {};
      try { cfg = data.config ? JSON.parse(data.config) : {}; } catch (e) { throw new Error("Config must be valid JSON"); }
      return api("/api/integrations2/" + id, { method: "PUT", body: { token: data.token, config: cfg } })
        .then(function () { toast(name + " saved. Run Test to verify.", "success"); });
    }, "Save connection");
  }
  function devTest(id, name) {
    api("/api/integrations2/" + id + "/test", { method: "POST", body: {} })
      .then(function () { toast(name + " connection works.", "success"); render(); })
      .catch(function (e) { toast(e.message, "error"); });
  }
  function devSync(id, name) {
    api("/api/integrations2/" + id + "/sync", { method: "POST", body: {} })
      .then(function () { toast(name + " sync finished.", "success"); render(); })
      .catch(function (e) { toast(e.message, "error"); });
  }
  function devRevoke(id) {
    confirmModal("Revoke this agent?", "The agent immediately loses access to this workspace.", "Revoke agent", function () {
      return api("/api/developer/connected-agents/" + id, { method: "DELETE" })
        .then(function () { toast("Agent revoked.", "success"); });
    });
  }
  window.devConnect = devConnect; window.devTest = devTest; window.devSync = devSync; window.devRevoke = devRevoke;
  registerSection("developers", "Developers", function () {
    shell(head("Developers", "Loading API, MCP and integration status…"));
    Promise.all([
      api("/api/developer/endpoint-count").catch(function () { return null; }),
      api("/api/developer/mcp-tools").catch(function () { return null; }),
      api("/api/developer/connected-agents").catch(function () { return []; }),
      api("/api/integrations2").catch(function () { return { connectors: [] }; })
    ]).then(function (r) {
      var counts = r[0] || {}, tools = r[1] || {}, agents = r[2] || [], connectors = (r[3] && r[3].connectors) || [];
      var stats = '<div class="grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr));gap:12px;margin-bottom:16px">'
        + '<div class="card"><div class="muted">API operations</div><div style="font-size:28px">' + esc(counts.total_operations || "—") + '</div><div class="muted">'
        + esc(counts.native_operations || 0) + " native + " + esc(counts.alias_operations || 0) + " compatibility aliases</div></div>"
        + '<div class="card"><div class="muted">MCP tools</div><div style="font-size:28px">' + esc(tools.count || counts.mcp_tools || "—") + '</div><div class="muted">Streamable HTTP at /mcp, read-only by default</div></div>'
        + '<div class="card"><div class="muted">Connected agents</div><div style="font-size:28px">' + esc(agents.filter(function (a) { return a.status === "active"; }).length) + '</div><div class="muted">OAuth agents with workspace access</div></div></div>';
      var docs = '<div class="card" style="margin-bottom:16px"><h3 style="margin-top:0">API documentation</h3>'
        + '<p class="muted">Authenticate with an x-api-key or Bearer token. PlusVibe-shaped calls use /api/v1 with workspace_id; Smartlead-shaped calls use /api/smartlead; Instantly-shaped /api/v2; EmailBison-shaped /api/emailbison.</p>'
        + '<p><a href="/api/openapi.json" target="_blank" rel="noopener">OpenAPI document</a> · <a href="/mcp" target="_blank" rel="noopener">MCP server info</a> · '
        + '<a href="/.well-known/oauth-authorization-server" target="_blank" rel="noopener">OAuth discovery</a> · <a href="/api/developer/inventory" target="_blank" rel="noopener">Endpoint inventory</a></p></div>';
      var agentRows = agents.map(function (a) {
        return "<tr><td>" + esc(a.client_name || a.client_id || "Agent") + "</td><td>" + badge(a.scope || "read") + "</td><td>"
          + statusBadge(a.status) + "</td><td class=\\"muted\\">" + fmtDate(a.last_used_at || a.created_at) + "</td><td>"
          + (a.status === "active" ? '<button class="btn-ghost" onclick="devRevoke(' + q(a.id) + ')">Revoke</button>' : "") + "</td></tr>";
      });
      var agentsHtml = "<h3>Connected agents</h3>" + table(["Agent", "Scope", "Status", "Last used", ""], agentRows);
      var cards = connectors.map(function (c) {
        return '<div class="card" style="margin:0"><div style="display:flex;justify-content:space-between;gap:8px"><strong>' + esc(c.name) + "</strong>"
          + statusBadge(c.status === "connected" || c.status === "configured" ? "connected" : c.status === "error" ? "failed" : "draft") + "</div>"
          + '<p class="muted">' + esc(c.sync_description || "") + "</p>"
          + (c.last_error ? '<p class="muted">' + esc(c.last_error) + "</p>" : "")
          + '<div class="row"><button class="btn-ghost" onclick="devConnect(' + q(c.id) + "," + q(c.name) + ')">'
          + (c.has_token ? "Update token" : "Connect") + '</button>'
          + '<button class="btn-ghost" onclick="devTest(' + q(c.id) + "," + q(c.name) + ')">Test</button>'
          + '<button class="btn-ghost" onclick="devSync(' + q(c.id) + "," + q(c.name) + ')">Sync now</button></div></div>';
      }).join("");
      var grid = "<h3>Integrations</h3><div style=\\"display:grid;grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr));gap:12px\\">" + cards + "</div>";
      shell(head("Developers", "API, MCP agents, CLI/SDK and integrations for this workspace.") + stats + docs + agentsHtml + grid);
    }).catch(function (e) {
      shell(head("Developers", "Something needs attention") + '<div class="error">' + esc(e.message || e) + "</div>");
    });
  });
})();
</script>`;

  return {
    tables: TABLES,
    columns: {},
    routes,
    publicRoutes: async () => null,
    cron: null, queue: null, hooks: {},
    ui,
    openapi: [
      { method: "GET", path: "/api/integrations2", summary: "List integration connectors and status", tag: "Integrations" },
      { method: "GET", path: "/api/integrations2/video-fields", summary: "Video personalization merge fields", tag: "Integrations" },
      { method: "GET", path: "/api/integrations2/{provider}", summary: "Get one connector", tag: "Integrations" },
      { method: "PUT", path: "/api/integrations2/{provider}", summary: "Configure a connector (token write-only)", tag: "Integrations" },
      { method: "DELETE", path: "/api/integrations2/{provider}", summary: "Disconnect a connector", tag: "Integrations" },
      { method: "POST", path: "/api/integrations2/{provider}/test", summary: "Test a connector connection", tag: "Integrations" },
      { method: "POST", path: "/api/integrations2/{provider}/sync", summary: "Run a connector sync", tag: "Integrations" },
      { method: "POST", path: "/api/integrations2/{provider}/action", summary: "Run a connector action", tag: "Integrations" },
      { method: "GET", path: "/api/integrations2/{provider}/status", summary: "Connector sync status", tag: "Integrations" },
      { method: "GET", path: "/api/integrations2/{provider}/field-mapping", summary: "Get field mapping", tag: "Integrations" },
      { method: "PUT", path: "/api/integrations2/{provider}/field-mapping", summary: "Save field mapping", tag: "Integrations" },
    ],
    connectors: CONNECTORS,
  };
}
