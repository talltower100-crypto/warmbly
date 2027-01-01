// Warmbly JavaScript/TypeScript SDK — thin wrapper over the REST API.
//
//   import { WarmblyClient } from "./index.mjs";
//   const warmbly = new WarmblyClient({ apiKey: process.env.WARMBLY_API_KEY });
//   const campaigns = await warmbly.campaigns.list({ limit: 50 });
//   await warmbly.campaigns.launch(campaigns[0].id);
//
// Auth: x-api-key header (WARMBLY_API_KEY). Base URL defaults to the
// hosted Warmbly Worker; override with WARMBLY_BASE_URL / baseUrl for
// self-hosted instances. Responses unwrap the { ok, data } envelope;
// failures throw WarmblyError with status + server message. Types live
// in index.d.ts; JSDoc typedefs below keep editors honest without a
// build step.

/**
 * @typedef {Object} WarmblyClientOptions
 * @property {string} [apiKey] API key (defaults to WARMBLY_API_KEY in Node)
 * @property {string} [baseUrl] Base URL (defaults to WARMBLY_BASE_URL or the hosted Worker)
 * @property {typeof fetch} [fetchFn] Fetch implementation (for tests / non-standard runtimes)
 * @property {string} [workspaceId] Workspace id sent as workspace_id where supported
 */

export class WarmblyError extends Error {
  /** @param {string} message @param {number} status @param {*} [body] */
  constructor(message, status, body) {
    super(message);
    this.name = "WarmblyError";
    this.status = status;
    this.body = body;
  }
}

const DEFAULT_BASE = "https://warmbly.talltower100.workers.dev";

function envValue(name) {
  try { return typeof process !== "undefined" ? process.env?.[name] : undefined; }
  catch { return undefined; }
}

// Resource table: name -> native path. CRUD + named actions are generated.
const RESOURCES = {
  campaigns: "/api/campaigns",
  subsequences: "/api/subsequences",
  leads: "/api/contacts",
  contacts: "/api/contacts",
  lists: "/api/lists",
  mailboxes: "/api/mailboxes",
  inbox: "/api/inbox",
  suppressions: "/api/suppressions",
  blocklist: "/api/suppressions",
  tags: "/api/tags",
  labels: "/api/labels",
  webhooks: "/api/webhooks",
  automations: "/api/automations",
  deals: "/api/crm/deals",
  tasks: "/api/crm/tasks",
  members: "/api/members",
  workspaces: "/api/workspaces",
  apiKeys: "/api/api-keys",
  verification: "/api/verification",
  enrichment: "/api/enrichment",
  placementTests: "/api/placement-tests",
  trackingDomains: "/api/tracking-domains",
  scheduledEmails: "/api/scheduled-emails",
  notifications: "/api/notifications",
  clients: "/api/clients",
  integrations: "/api/integrations2",
};

const ACTIONS = {
  campaigns: ["launch", "pause", "resume", "duplicate", "preview", "send-test"],
  subsequences: ["launch", "pause", "duplicate"],
  mailboxes: ["test", "sync", "disconnect", "pause", "resume"],
  inbox: ["reply", "forward", "read", "snooze", "classify"],
  tags: ["attach", "detach"],
  labels: ["apply", "remove"],
  webhooks: ["test", "replay"],
  automations: ["run"],
  leads: ["status", "unsubscribe", "verify"],
  contacts: ["status", "unsubscribe", "verify"],
  integrations: ["test", "sync", "action"],
};

export class WarmblyClient {
  /** @param {WarmblyClientOptions} [options] */
  constructor(options = {}) {
    this.apiKey = options.apiKey || envValue("WARMBLY_API_KEY") || "";
    this.baseUrl = (options.baseUrl || envValue("WARMBLY_BASE_URL") || DEFAULT_BASE).replace(/\/$/, "");
    this.fetchFn = options.fetchFn || globalThis.fetch;
    this.workspaceId = options.workspaceId || envValue("WARMBLY_WORKSPACE_ID") || null;
    if (typeof this.fetchFn !== "function") throw new WarmblyError("No fetch implementation available", 0);

    for (const [name, path] of Object.entries(RESOURCES)) {
      const resource = {
        /** @param {Object} [query] */
        list: (query) => this.request("GET", path, { query }),
        /** @param {string} id */
        get: (id) => this.request("GET", `${path}/${encodeURIComponent(id)}`),
        /** @param {Object} data */
        create: (data) => this.request("POST", path, { body: data }),
        /** @param {string} id @param {Object} data */
        update: (id, data) => this.request("PATCH", `${path}/${encodeURIComponent(id)}`, { body: data }),
        /** @param {string} id */
        delete: (id) => this.request("DELETE", `${path}/${encodeURIComponent(id)}`),
      };
      for (const action of ACTIONS[name] || []) {
        const camel = action.replace(/-(\w)/g, (_, c) => c.toUpperCase());
        resource[camel] = (id, data) =>
          this.request("POST", `${path}/${encodeURIComponent(id)}/${action}`, { body: data || {} });
      }
      this[name] = resource;
    }
    // Integrations use PUT for configure; expose it explicitly.
    this.integrations.configure = (provider, data) =>
      this.request("PUT", `/api/integrations2/${encodeURIComponent(provider)}`, { body: data });
    this.integrations.status = (provider) =>
      this.request("GET", `/api/integrations2/${encodeURIComponent(provider)}/status`);
  }

  /**
   * Low-level request. Returns the unwrapped `data` payload.
   * @param {string} method @param {string} path
   * @param {{query?: Object, body?: Object, idempotencyKey?: string}} [opts]
   * @returns {Promise<*>}
   */
  async request(method, path, opts = {}) {
    const url = new URL(this.baseUrl + path);
    const query = { ...(opts.query || {}) };
    if (this.workspaceId && query.workspace_id == null) query.workspace_id = this.workspaceId;
    for (const [k, v] of Object.entries(query)) {
      if (v != null) url.searchParams.set(k, String(v));
    }
    const headers = { "content-type": "application/json" };
    if (this.apiKey) headers["x-api-key"] = this.apiKey;
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
    const res = await this.fetchFn(url.toString(), {
      method, headers,
      body: ["GET", "HEAD"].includes(method) ? undefined : JSON.stringify(opts.body || {}),
    });
    let payload = null;
    try { payload = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok || (payload && payload.ok === false)) {
      const message = (payload && (payload.error || payload.message)) || `Warmbly request failed (${res.status})`;
      throw new WarmblyError(typeof message === "string" ? message : "Warmbly request failed", res.status, payload);
    }
    return payload && "data" in payload ? payload.data : payload;
  }

  // --- Named helpers -----------------------------------------------------
  /** Current user/workspace for the API key. */
  me() { return this.request("GET", "/api/auth/me"); }
  /** Send one transactional email. @param {{to:string, subject:string, body:string, mailbox_id?:string}} data */
  send(data) { return this.request("POST", "/api/send", { body: data }); }
  /** Verify one email address. @param {string} email */
  verifyEmail(email) { return this.request("POST", "/api/utilities/verify-email", { body: { email } }); }
  /** Check MX/SPF/DKIM/DMARC. @param {string} domain */
  dnsCheck(domain) { return this.request("POST", "/api/utilities/dns-check", { body: { domain } }); }
  analytics = {
    overview: () => this.request("GET", "/api/stats/overview"),
    campaigns: (query) => this.request("GET", "/api/stats/campaigns", { query }),
    daily: (query) => this.request("GET", "/api/analytics/daily", { query }),
    replies: (query) => this.request("GET", "/api/analytics/replies", { query }),
  };
  credits = {
    balance: () => this.request("GET", "/api/credits/balance"),
    ledger: (query) => this.request("GET", "/api/credits/ledger", { query }),
    usage: (query) => this.request("GET", "/api/credits/usage", { query }),
  };
  developer = {
    endpointCount: () => this.request("GET", "/api/developer/endpoint-count"),
    inventory: () => this.request("GET", "/api/developer/inventory"),
    mcpTools: (toolsets) => this.request("GET", "/api/developer/mcp-tools",
      { query: toolsets ? { toolsets: toolsets.join(",") } : undefined }),
    connectedAgents: () => this.request("GET", "/api/developer/connected-agents"),
    revokeAgent: (id) => this.request("DELETE", `/api/developer/connected-agents/${encodeURIComponent(id)}`),
  };
}

/** @param {WarmblyClientOptions} [options] @returns {WarmblyClient} */
export function createClient(options) {
  return new WarmblyClient(options);
}

export default WarmblyClient;
