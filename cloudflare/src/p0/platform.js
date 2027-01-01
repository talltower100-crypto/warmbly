// P0 S1 — Platform foundations: API key types/abilities, background jobs,
// idempotency keys, plan-based rate limits, OpenAPI + llms.txt, cursor paging.
// Additive only. The legacy /api/api-keys surface keeps working (this module
// runs first and is a superset of it); v2 routes are untouched.
import { failCode, cursorWhere, pageLimit, pageResult, requireWrite, hasAbility, encodeCursor, decodeCursor } from "./shared.js";
import { listWorkspacesForUser } from "../account.js";

export { encodeCursor, decodeCursor, cursorWhere, pageLimit, pageResult };

const dbAll = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
const dbOne = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).first()) || null;
const dbRun = (env, sql, ...b) => env.DB.prepare(sql).bind(...b).run();
const uid = () => crypto.randomUUID();
const nowISO = () => new Date().toISOString();
const changesOf = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);

export const KEY_TYPES = ["account", "workspace", "client", "super_admin", "reseller"];
export const ACCESS_LEVELS = ["read", "full"];
export const ABILITIES = [
  "*", "campaigns:*", "campaigns:read", "campaigns:write", "leads:*", "leads:read", "leads:write",
  "mailboxes:*", "mailboxes:read", "mailboxes:write", "inbox:*", "inbox:read", "inbox:write",
  "lists:*", "lists:read", "lists:write", "tags:*", "tags:read", "tags:write",
  "webhooks:*", "webhooks:read", "webhooks:write", "analytics:read", "credits:read", "credits:write",
  "members:read", "members:write", "settings:read", "settings:write", "blocklist:*", "blocklist:read", "blocklist:write",
];

// Plan-based fixed-window limits (requests/minute). Heavy = bulk/launch/AI/
// import/export style endpoints that cost real work per call.
export const RATE_LIMITS = {
  starter: { general: 300, heavy: 30 },
  growth: { general: 600, heavy: 60 },
  scale: { general: 1200, heavy: 120 },
  agency: { general: 3000, heavy: 300 },
};
const HEAVY_RE = /(import|launch|engine\/run|bulk|export|verify|placement|enrich|ai\b|warmup\/run|sync)/i;
export function isHeavyPath(url) {
  const p = typeof url === "string" ? url : (url?.pathname || "");
  return HEAVY_RE.test(p);
}

// Fixed-window counter in D1. Returns { limited, headers, limit, remaining,
// reset (epoch seconds), bucket }. Coordinator: call after authenticate(),
// attach headers to the response, and return 429 + Retry-After when limited.
export async function checkRateLimit(env, auth, url, opts = {}) {
  const windowSec = opts.windowSec || 60;
  const now = Math.floor((opts.nowMs || Date.now()) / 1000);
  const windowStart = Math.floor(now / windowSec) * windowSec;
  const reset = windowStart + windowSec;
  const bucket = opts.bucket || (isHeavyPath(url) ? "heavy" : "general");
  let plan = opts.plan || auth?.plan || null;
  if (!plan && auth?.org_id) {
    try { plan = (await dbOne(env, `SELECT plan FROM organizations WHERE id=?`, auth.org_id))?.plan; } catch { plan = null; }
  }
  const limits = RATE_LIMITS[plan] || RATE_LIMITS.growth;
  const limit = opts.limit || limits[bucket] || limits.general;
  const subject = auth?.key_id ? `key:${auth.key_id}` : auth?.org_id ? `org:${auth.org_id}` : `anon:${opts.ip || "unknown"}`;
  const bucketKey = `${subject}:${bucket}`;
  let count = 1;
  try {
    const row = await dbOne(env,
      `INSERT INTO rate_limit_counters (bucket_key, org_id, bucket, window_start, count, updated_at)
       VALUES (?,?,?,?,1,?)
       ON CONFLICT(bucket_key, window_start) DO UPDATE SET count=count+1, updated_at=excluded.updated_at
       RETURNING count`,
      bucketKey, auth?.org_id || null, bucket, windowStart, nowISO());
    count = Number(row?.count || 1);
  } catch {
    // Table not migrated yet (or RETURNING unsupported): fail open, never
    // break the API because the limiter is unavailable.
    return { limited: false, bucket, limit, remaining: limit, reset, headers: rateHeaders(limit, limit, reset) };
  }
  const remaining = Math.max(0, limit - count);
  const limited = count > limit;
  const headers = rateHeaders(limit, remaining, reset);
  if (limited) headers["Retry-After"] = String(Math.max(1, reset - now));
  return { limited, bucket, limit, remaining, reset, count, headers };
}
function rateHeaders(limit, remaining, reset) {
  return {
    "X-RateLimit-Limit": String(limit),
    "X-RateLimit-Remaining": String(remaining),
    "X-RateLimit-Reset": String(reset),
  };
}
export function rateLimitResponse(result) {
  return failCode("Rate limit exceeded. Slow down and retry after the window resets.", 429, "rate_limited", { retry_after: Number(result.headers["Retry-After"] || 60) });
}

// ---------- Background jobs ----------
export async function createJob(env, orgId, type, payload = {}) {
  const id = uid(), t = nowISO();
  await dbRun(env, `INSERT INTO background_jobs (id, org_id, type, status, payload, progress, created_at, updated_at)
    VALUES (?,?,?,'queued',?,0,?,?)`, id, orgId, String(type), JSON.stringify(payload ?? {}), t, t);
  return { id, org_id: orgId, type: String(type), status: "queued", progress: 0, created_at: t, updated_at: t };
}
export async function updateJob(env, jobId, patch = {}) {
  const sets = [], vals = [];
  for (const k of ["status", "progress", "error"]) if (patch[k] !== undefined) { sets.push(`${k}=?`); vals.push(patch[k]); }
  if (patch.result !== undefined) { sets.push("result=?"); vals.push(typeof patch.result === "string" ? patch.result : JSON.stringify(patch.result)); }
  if (patch.status === "running") { sets.push("started_at=?"); vals.push(nowISO()); }
  if (["completed", "failed", "cancelled"].includes(patch.status)) { sets.push("finished_at=?"); vals.push(nowISO()); }
  sets.push("updated_at=?"); vals.push(nowISO(), jobId);
  await dbRun(env, `UPDATE background_jobs SET ${sets.join(",")} WHERE id=?`, ...vals);
  return dbOne(env, `SELECT * FROM background_jobs WHERE id=?`, jobId);
}
function presentJob(j) {
  if (!j) return j;
  const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return s; } };
  return { ...j, payload: parse(j.payload), result: parse(j.result) };
}

// ---------- Idempotency ----------
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function getIdempotent(env, orgId, key) {
  if (!key) return null;
  try {
    const row = await dbOne(env, `SELECT * FROM idempotency_keys WHERE org_id=? AND key=?`, orgId, String(key));
    if (!row) return null;
    if (row.expires_at && row.expires_at < nowISO()) {
      await dbRun(env, `DELETE FROM idempotency_keys WHERE id=?`, row.id);
      return null;
    }
    return row;
  } catch { return null; }
}
export async function storeIdempotent(env, orgId, key, method, path, status, body, requestBody = "") {
  if (!key) return null;
  const expires = new Date(Date.now() + 24 * 3600000).toISOString();
  await dbRun(env, `INSERT INTO idempotency_keys (id, org_id, key, method, path, request_hash, response_status, response_body, created_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(org_id, key) DO NOTHING`,
    uid(), orgId, String(key), method, path, await sha256Hex(requestBody),
    status, typeof body === "string" ? body : JSON.stringify(body), nowISO(), expires);
  return getIdempotent(env, orgId, key);
}
// Wrap a side-effectful handler: replay the stored response for a repeated
// Idempotency-Key instead of running the handler twice. handler() must
// return { status, body } (body JSON-serializable).
export async function withIdempotency(env, orgId, req, handler) {
  const key = req.headers.get("idempotency-key") || req.headers.get("Idempotency-Key");
  if (!key) return handler();
  const prior = await getIdempotent(env, orgId, key);
  if (prior && prior.response_body != null) {
    let body; try { body = JSON.parse(prior.response_body); } catch { body = prior.response_body; }
    return { status: prior.response_status || 200, body, replayed: true };
  }
  const result = await handler();
  if (result && result.status < 500) {
    await storeIdempotent(env, orgId, key, req.method, new URL(req.url).pathname, result.status, result.body);
  }
  return result;
}

// ---------- Route inventory (v1 + v2 core surface) ----------
const R = (method, path, summary, tag) => ({ method, path, summary, tag });
export const ROUTE_INVENTORY = [
  R("POST", "/api/auth/login", "Sign in with email and password", "Auth"),
  R("POST", "/api/auth/signup", "Create an account and workspace", "Auth"),
  R("GET", "/api/auth/me", "Current user and workspace", "Auth"),
  R("POST", "/api/auth/change-password", "Change your password", "Auth"),
  R("POST", "/api/auth/accept-invite", "Accept a workspace invitation", "Auth"),
  R("GET", "/api/authenticate", "Workspaces reachable with these credentials", "Auth"),
  R("GET", "/api/system", "Instance status and bindings", "Platform"),
  R("GET", "/api/openapi.json", "OpenAPI 3.1 description of this API", "Platform"),
  R("GET", "/llms.txt", "Plain-text API guide for agents", "Platform"),
  R("GET", "/api/stats/overview", "Workspace overview counts and rates", "Analytics"),
  R("GET", "/api/stats/campaigns", "Per-campaign statistics", "Analytics"),
  R("GET", "/api/mailboxes", "List mailboxes", "Mailboxes"),
  R("POST", "/api/mailboxes", "Connect a mailbox", "Mailboxes"),
  R("GET", "/api/mailboxes/{id}", "Get a mailbox", "Mailboxes"),
  R("PATCH", "/api/mailboxes/{id}", "Update a mailbox", "Mailboxes"),
  R("DELETE", "/api/mailboxes/{id}", "Disconnect and delete a mailbox", "Mailboxes"),
  R("POST", "/api/mailboxes/{id}/test", "Test mailbox connection", "Mailboxes"),
  R("POST", "/api/mailboxes/{id}/sync", "Sync mailbox inbox now", "Mailboxes"),
  R("GET", "/api/contacts", "List contacts (leads)", "Leads"),
  R("POST", "/api/contacts", "Create a contact", "Leads"),
  R("POST", "/api/contacts/import", "Import contacts in bulk", "Leads"),
  R("GET", "/api/contacts/{id}", "Get a contact", "Leads"),
  R("PATCH", "/api/contacts/{id}", "Update a contact", "Leads"),
  R("DELETE", "/api/contacts/{id}", "Delete a contact", "Leads"),
  R("GET", "/api/lists", "List lead lists", "Lists"),
  R("POST", "/api/lists", "Create a lead list", "Lists"),
  R("GET", "/api/lists/{id}/contacts", "Contacts in a list", "Lists"),
  R("POST", "/api/lists/{id}/contacts", "Add contacts to a list", "Lists"),
  R("GET", "/api/suppressions", "List suppressed addresses (blocklist)", "Blocklist"),
  R("POST", "/api/suppressions", "Suppress an address", "Blocklist"),
  R("DELETE", "/api/suppressions/{id}", "Remove a suppression", "Blocklist"),
  R("GET", "/api/campaigns", "List campaigns", "Campaigns"),
  R("POST", "/api/campaigns", "Create a campaign", "Campaigns"),
  R("GET", "/api/campaigns/{id}", "Get a campaign with steps and mailboxes", "Campaigns"),
  R("PATCH", "/api/campaigns/{id}", "Update a campaign", "Campaigns"),
  R("DELETE", "/api/campaigns/{id}", "Delete a campaign", "Campaigns"),
  R("POST", "/api/campaigns/{id}/launch", "Launch a campaign", "Campaigns"),
  R("POST", "/api/campaigns/{id}/pause", "Pause a campaign", "Campaigns"),
  R("POST", "/api/campaigns/{id}/resume", "Resume a campaign", "Campaigns"),
  R("POST", "/api/campaigns/{id}/steps", "Add or update campaign steps", "Campaigns"),
  R("GET", "/api/warmup", "Warmup pools and participants", "Warmup"),
  R("POST", "/api/warmup/run", "Run warmup generation now", "Warmup"),
  R("POST", "/api/warmup/verify", "Verify warmup delivery", "Warmup"),
  R("GET", "/api/warmup/tasks", "Warmup tasks", "Warmup"),
  R("GET", "/api/inbox", "Unified inbox messages", "Inbox"),
  R("GET", "/api/inbox/{id}", "Get an inbox message", "Inbox"),
  R("POST", "/api/inbox/{id}/reply", "Reply to an inbox message", "Inbox"),
  R("GET", "/api/crm/pipelines", "CRM pipelines", "CRM"),
  R("GET", "/api/crm/deals", "CRM deals", "CRM"),
  R("GET", "/api/crm/tasks", "CRM tasks", "CRM"),
  R("GET", "/api/automations", "List automations", "Automations"),
  R("POST", "/api/automations", "Create an automation", "Automations"),
  R("GET", "/api/webhooks", "List webhooks", "Webhooks"),
  R("POST", "/api/webhooks", "Create a webhook", "Webhooks"),
  R("POST", "/api/webhooks/{id}/test", "Send a webhook test event", "Webhooks"),
  R("GET", "/api/webhooks/{id}/deliveries", "Webhook delivery log", "Webhooks"),
  R("GET", "/api/api-keys", "List API keys", "API Keys"),
  R("POST", "/api/api-keys", "Create an API key (shown once)", "API Keys"),
  R("DELETE", "/api/api-keys/{id}", "Revoke and delete an API key", "API Keys"),
  R("GET", "/api/members", "Workspace members and invites", "Members"),
  R("POST", "/api/members/invite", "Invite a member", "Members"),
  R("GET", "/api/settings", "Workspace and instance settings", "Settings"),
  R("PUT", "/api/settings/workspace", "Update workspace settings", "Settings"),
  R("PUT", "/api/settings/instance", "Update instance settings (instance admin)", "Settings"),
  R("GET", "/api/billing", "Plan, limits and usage", "Billing"),
  R("POST", "/api/billing/checkout", "Start a Stripe checkout for a plan", "Billing"),
  R("POST", "/api/billing/portal", "Open the Stripe billing portal", "Billing"),
  R("POST", "/api/ai", "AI writing and classification", "AI"),
  R("GET", "/api/pool", "Cross-workspace warmup pool status", "Warmup"),
  R("GET", "/api/attachments", "List attachments", "Attachments"),
  R("POST", "/api/engine/run", "Run the sending engine now", "Platform"),
  R("GET", "/api/activity", "Workspace activity log", "Platform"),
  R("GET", "/api/jobs", "Background jobs", "Platform"),
  R("GET", "/api/jobs/{id}", "Get a background job", "Platform"),
];

export function buildOpenApi(entries, version = "2.0.0") {
  const paths = {};
  const seen = new Set();
  for (const e of entries || []) {
    if (!e || !e.method || !e.path) continue;
    const method = String(e.method).toLowerCase();
    const key = method + " " + e.path;
    if (seen.has(key)) continue;
    seen.add(key);
    paths[e.path] = paths[e.path] || {};
    const params = [...String(e.path).matchAll(/\{([^}]+)\}/g)].map((m) => ({
      name: m[1], in: "path", required: true, schema: { type: "string" },
    }));
    paths[e.path][method] = {
      summary: e.summary || `${e.method} ${e.path}`,
      tags: [e.tag || "API"],
      ...(params.length ? { parameters: params } : {}),
      responses: {
        200: { description: "Success. Body: { ok: true, data: ... }" },
        400: { description: "Bad request. Body: { ok: false, error, code }" },
        401: { description: "Authentication required" },
        403: { description: "Forbidden for this key or role" },
        402: { description: "Insufficient credits" },
        429: { description: "Rate limited; see Retry-After" },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Warmbly API",
      version,
      description: "Email warmup and cold outreach API. Authenticate with `Authorization: Bearer <key>` or `x-api-key: <key>`. " +
        "List endpoints accept cursor pagination (`limit`, `starting_after`) and return `has_more` / `next_starting_after`. " +
        "Errors use `{ ok: false, error, code }`. Side-effectful POSTs accept an `Idempotency-Key` header.",
    },
    servers: [{ url: "/" }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "Session token or API key" },
        apiKeyAuth: { type: "apiKey", in: "header", name: "x-api-key" },
      },
    },
    security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
    paths,
  };
}
export function buildLlmsTxt(entries, version = "2.0.0") {
  const byTag = new Map();
  const seen = new Set();
  for (const e of entries || []) {
    const key = e.method + " " + e.path;
    if (seen.has(key)) continue;
    seen.add(key);
    const tag = e.tag || "API";
    if (!byTag.has(tag)) byTag.set(tag, []);
    byTag.get(tag).push(e);
  }
  let out = `# Warmbly API (v${version})\n\n` +
    "Email warmup and cold outreach platform API.\n\n" +
    "## Authentication\n" +
    "- Send `Authorization: Bearer <api-key>` or `x-api-key: <api-key>` on every /api request.\n" +
    "- API keys have a type (account, workspace, client, super_admin, reseller), an access level (read or full), " +
    "fine-grained abilities, optional member-management / provisioning opt-ins, and an optional expiry. Keys are shown once and stored hashed.\n" +
    "- GET /api/authenticate lists the workspaces your credentials can reach.\n\n" +
    "## Conventions\n" +
    "- Success: `{ ok: true, data: ... }`. Error: `{ ok: false, error: \"...\", code: \"stable_code\" }`.\n" +
    "- Cursor pagination: `?limit=50&starting_after=<cursor>`; responses carry `has_more` and `next_starting_after`.\n" +
    "- Rate limits are per plan with general and heavy buckets; see X-RateLimit-* headers and Retry-After on 429.\n" +
    "- Side-effectful POSTs accept an `Idempotency-Key` header; repeats replay the first response for 24 hours.\n" +
    "- Long work runs as background jobs: poll GET /api/jobs/{id}.\n" +
    "- Credits: one shared pool for verification, enrichment, placement and AI. Insufficient balance returns 402 `insufficient_credits`.\n" +
    "- Webhooks are signed with HMAC-SHA256 (Signature header) and retried for 24 hours.\n" +
    "- Full machine-readable spec: GET /api/openapi.json\n\n## Endpoints\n";
  for (const [tag, list] of [...byTag.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    out += `\n### ${tag}\n`;
    for (const e of list) out += `- ${e.method} ${e.path} — ${e.summary || ""}\n`;
  }
  return out;
}

function presentKey(k) {
  let abilities = ["*"];
  try { if (k.abilities) abilities = JSON.parse(k.abilities); } catch {}
  return {
    id: k.id, org_id: k.org_id, workspace_id: k.org_id, user_id: k.user_id, name: k.name,
    key_prefix: k.key_prefix, key_type: k.key_type || "workspace",
    access_level: k.access_level || "full", abilities,
    member_management: !!k.member_management, provisioning: !!k.provisioning,
    role: k.role || "admin", expires_at: k.expires_at || null,
    revoked_at: k.revoked_at || null, last_used_at: k.last_used_at, created_at: k.created_at,
  };
}
export function validateKeyInput(d, auth) {
  const keyType = d.key_type || "workspace";
  if (!KEY_TYPES.includes(keyType)) return { error: `key_type must be one of: ${KEY_TYPES.join(", ")}` };
  let access = d.access_level || (keyType === "client" ? "read" : "full");
  if (!ACCESS_LEVELS.includes(access)) return { error: "access_level must be read or full" };
  if (keyType === "client") access = "read";
  let abilities = d.abilities;
  if (abilities === undefined || abilities === null || abilities === "") abilities = access === "read" ? ["*:read"] : ["*"];
  if (typeof abilities === "string") abilities = abilities.split(",").map((s) => s.trim()).filter(Boolean);
  if (!Array.isArray(abilities) || abilities.some((a) => typeof a !== "string" || !/^[a-z_*]+(:[a-z_*]+)?$/.test(a))) {
    return { error: "abilities must be an array like [\"campaigns:read\", \"leads:write\"]" };
  }
  if (access === "read" && abilities.some((a) => a === "*" || a.endsWith(":write") || a.endsWith(":*") && a !== "*:read")) {
    // Read keys may hold read abilities only; normalize rather than surprise.
    abilities = abilities.filter((a) => a.endsWith(":read")).concat(abilities.length && !abilities.some((a) => a.endsWith(":read")) ? ["*:read"] : []);
    if (!abilities.length) abilities = ["*:read"];
  }
  let expiresAt = d.expires_at || null;
  if (d.expires_in_days) expiresAt = new Date(Date.now() + Number(d.expires_in_days) * 86400000).toISOString();
  if (expiresAt && (Number.isNaN(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now())) {
    return { error: "expires_at must be a future date" };
  }
  const role = d.role || (keyType === "client" ? "client" : "admin");
  if (!["owner", "admin", "member", "client"].includes(role)) return { error: "role must be owner, admin, member or client" };
  return { keyType, access, abilities, expiresAt, role,
    memberManagement: d.member_management ? 1 : 0, provisioning: d.provisioning ? 1 : 0 };
}

export function createPlatform(deps) {
  const json = deps.json || ((data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const version = deps.version || "2.0.0";
  const extraEntries = () => {
    const e = deps.openapiEntries;
    try { return (typeof e === "function" ? e() : e) || []; } catch { return []; }
  };
  const allEntries = () => [...ROUTE_INVENTORY, ...openapi, ...extraEntries()];

  const openapi = [
    R("GET", "/api/authenticate", "Workspaces reachable with these credentials", "Auth"),
    R("GET", "/api/api-keys", "List API keys (cursor paging with ?limit)", "API Keys"),
    R("POST", "/api/api-keys", "Create an API key with type, abilities and expiry (shown once)", "API Keys"),
    R("PATCH", "/api/api-keys/{id}", "Update an API key's name, access, abilities or expiry", "API Keys"),
    R("POST", "/api/api-keys/{id}/revoke", "Revoke an API key immediately", "API Keys"),
    R("DELETE", "/api/api-keys/{id}", "Revoke and delete an API key", "API Keys"),
    R("GET", "/api/jobs", "List background jobs", "Platform"),
    R("POST", "/api/jobs", "Create a background job record", "Platform"),
    R("GET", "/api/jobs/{id}", "Get a background job", "Platform"),
    R("GET", "/api/openapi.json", "OpenAPI 3.1 description of this API", "Platform"),
    R("GET", "/llms.txt", "Plain-text API guide for agents", "Platform"),
  ];

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api") return null;

    if (seg[1] === "authenticate" && method === "GET" && !seg[2]) {
      const wide = ["account", "super_admin", "reseller"].includes(auth.key_type || "") ||
        (auth.via === "session" && ["owner", "admin"].includes(auth.role || "") && auth.key_type === "account");
      let workspaces;
      if (wide) {
        workspaces = await dbAll(env, `SELECT id, name, created_at FROM organizations ORDER BY created_at ASC`);
      } else if (auth.via === "session" && auth.user_id) {
        const meRow = await dbOne(env, `SELECT * FROM users WHERE id=?`, auth.user_id).catch(() => null);
        workspaces = meRow
          ? await listWorkspacesForUser(env, { all: dbAll, one: dbOne, run: dbRun, uid, nowISO }, meRow, auth.org_id)
          : await dbAll(env, `SELECT id, name, created_at FROM organizations WHERE id=?`, auth.org_id);
        if (auth.role === "client") workspaces = workspaces.filter((w) => w.id === auth.org_id);
      } else {
        workspaces = await dbAll(env, `SELECT id, name, created_at FROM organizations WHERE id=?`, auth.org_id);
      }
      let plan = null;
      try { plan = (await dbOne(env, `SELECT plan FROM organizations WHERE id=?`, auth.org_id))?.plan || null; } catch {}
      return json({
        authenticated: true, via: auth.via || "session",
        user: auth.user_id ? { id: auth.user_id, email: auth.email || null, role: auth.role || null } : null,
        key: auth.via === "api_key" ? { id: auth.key_id || null, key_type: auth.key_type || "workspace", access_level: auth.access_level || "full", abilities: auth.abilities || ["*"] } : null,
        current_workspace_id: auth.org_id, plan,
        workspaces: workspaces.map((w) => ({ id: w.id, workspace_id: w.id, name: w.name, created_at: w.created_at,
          role: w.role || auth.role || null, kind: w.kind || "workspace", current: w.id === auth.org_id })),
      });
    }

    if (seg[1] === "api-keys") {
      if (method === "GET" && !seg[2]) {
        const paged = url.searchParams.has("limit") || url.searchParams.has("starting_after") || url.searchParams.has("cursor");
        if (!paged) {
          const rows = await dbAll(env, `SELECT * FROM api_keys WHERE org_id=? ORDER BY created_at DESC, id DESC`, auth.org_id);
          return json(rows.map(presentKey));
        }
        const limit = pageLimit(url);
        const cw = cursorWhere(url);
        const rows = await dbAll(env, `SELECT * FROM api_keys WHERE org_id=?${cw.sql} ORDER BY created_at DESC, id DESC LIMIT ?`, auth.org_id, ...cw.binds, limit + 1);
        const page = pageResult(rows, limit);
        return json({ ...page, data: page.data.map(presentKey) });
      }
      if (method === "POST" && !seg[2]) {
        const writeErr = requireWrite(auth); if (writeErr) return writeErr;
        const abilityErr = hasAbility(auth, "settings:write") ? null : failCode("This API key cannot manage API keys.", 403, "missing_ability");
        if (abilityErr) return abilityErr;
        if (auth.via === "api_key" && !auth.member_management && auth.key_type !== "super_admin") {
          // Keys cannot mint keys unless explicitly opted in (member management).
          const row = await dbOne(env, `SELECT member_management FROM api_keys WHERE id=?`, auth.key_id).catch(() => null);
          if (!row?.member_management) return failCode("API keys cannot create other API keys without the member-management opt-in.", 403, "missing_ability");
        }
        const d = await bodyJSON(req);
        const v = validateKeyInput(d, auth);
        if (v.error) return failCode(v.error, 400, "invalid_api_key");
        if (["super_admin", "reseller"].includes(v.keyType)) {
          const isAdmin = deps.v2?.isInstanceAdmin ? await deps.v2.isInstanceAdmin(env, auth) : false;
          if (!isAdmin) return failCode("Only the instance admin can create super-admin or reseller keys.", 403, "forbidden");
        }
        const raw = "wmb_" + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
        const id = uid();
        await dbRun(env, `INSERT INTO api_keys (id, org_id, user_id, name, key_prefix, key_hash, created_at, key_type, access_level, abilities, member_management, provisioning, expires_at, role)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, auth.org_id, auth.user_id || null, String(d.name || "API key").slice(0, 120), raw.slice(0, 12),
          await sha256Hex(raw), nowISO(), v.keyType, v.access, JSON.stringify(v.abilities),
          v.memberManagement, v.provisioning, v.expiresAt, v.role);
        if (deps.logActivity) await deps.logActivity(env, auth.org_id, "api_key_created", "api_key", id, `${d.name || "API key"} (${v.keyType}/${v.access})`, auth.email || "api");
        const row = await dbOne(env, `SELECT * FROM api_keys WHERE id=?`, id);
        return json({ ...presentKey(row), key: raw, note: "Store this key now — it will not be shown again." }, 201);
      }
      if ((method === "PATCH" || method === "PUT") && seg[2] && !seg[3]) {
        const writeErr = requireWrite(auth); if (writeErr) return writeErr;
        const existing = await dbOne(env, `SELECT * FROM api_keys WHERE id=? AND org_id=?`, seg[2], auth.org_id);
        if (!existing) return failCode("API key not found.", 404, "not_found");
        const d = await bodyJSON(req);
        const merged = { key_type: existing.key_type || "workspace", access_level: d.access_level ?? existing.access_level,
          abilities: d.abilities ?? (() => { try { return JSON.parse(existing.abilities || '["*"]'); } catch { return ["*"]; } })(),
          expires_at: d.expires_at === undefined ? existing.expires_at : d.expires_at,
          expires_in_days: d.expires_in_days, role: d.role ?? existing.role,
          member_management: d.member_management ?? existing.member_management,
          provisioning: d.provisioning ?? existing.provisioning };
        // Expiry already in the past on the existing row must not block edits.
        if (merged.expires_at && Date.parse(merged.expires_at) <= Date.now() && d.expires_at === undefined) merged.expires_at = existing.expires_at;
        const v = validateKeyInput({ ...merged, expires_at: merged.expires_at && Date.parse(merged.expires_at) > Date.now() ? merged.expires_at : null }, auth);
        if (v.error) return failCode(v.error, 400, "invalid_api_key");
        await dbRun(env, `UPDATE api_keys SET name=?, access_level=?, abilities=?, member_management=?, provisioning=?, expires_at=?, role=? WHERE id=? AND org_id=?`,
          String(d.name || existing.name).slice(0, 120), v.access, JSON.stringify(v.abilities),
          v.memberManagement, v.provisioning, d.expires_at === null ? null : (v.expiresAt || existing.expires_at), v.role, seg[2], auth.org_id);
        return json(presentKey(await dbOne(env, `SELECT * FROM api_keys WHERE id=?`, seg[2])));
      }
      if (method === "POST" && seg[2] && seg[3] === "revoke") {
        const writeErr = requireWrite(auth); if (writeErr) return writeErr;
        const r = await dbRun(env, `UPDATE api_keys SET revoked_at=? WHERE id=? AND org_id=? AND revoked_at IS NULL`, nowISO(), seg[2], auth.org_id);
        if (!changesOf(r)) {
          const exists = await dbOne(env, `SELECT id, revoked_at FROM api_keys WHERE id=? AND org_id=?`, seg[2], auth.org_id);
          if (!exists) return failCode("API key not found.", 404, "not_found");
        }
        if (deps.logActivity) await deps.logActivity(env, auth.org_id, "api_key_revoked", "api_key", seg[2], "", auth.email || "api");
        return json({ id: seg[2], revoked: true });
      }
      if (method === "DELETE" && seg[2] && !seg[3]) {
        const writeErr = requireWrite(auth); if (writeErr) return writeErr;
        await dbRun(env, `DELETE FROM api_keys WHERE id=? AND org_id=?`, seg[2], auth.org_id);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }

    if (seg[1] === "jobs") {
      if (method === "GET" && !seg[2]) {
        const limit = pageLimit(url);
        const cw = cursorWhere(url);
        const filters = [], binds = [auth.org_id];
        if (url.searchParams.get("status")) { filters.push("status=?"); binds.push(url.searchParams.get("status")); }
        if (url.searchParams.get("type")) { filters.push("type=?"); binds.push(url.searchParams.get("type")); }
        const rows = await dbAll(env, `SELECT * FROM background_jobs WHERE org_id=?${filters.length ? " AND " + filters.join(" AND ") : ""}${cw.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
          ...binds, ...cw.binds, limit + 1);
        const page = pageResult(rows, limit);
        return json({ ...page, data: page.data.map(presentJob) });
      }
      if (method === "POST" && !seg[2]) {
        const writeErr = requireWrite(auth); if (writeErr) return writeErr;
        const d = await bodyJSON(req);
        if (!d.type) return failCode("A job type is required.", 400, "invalid_job");
        const job = await createJob(env, auth.org_id, String(d.type).slice(0, 80), d.payload || {});
        return json(job, 201);
      }
      if (method === "GET" && seg[2] && !seg[3]) {
        const job = await dbOne(env, `SELECT * FROM background_jobs WHERE id=? AND org_id=?`, seg[2], auth.org_id);
        if (!job) return failCode("Job not found.", 404, "not_found");
        return json(presentJob(job));
      }
      return failCode("Not found.", 404, "not_found");
    }
    return null;
  }

  async function publicRoutes(req, env, url, seg) {
    if (req.method !== "GET") return null;
    if (seg[0] === "api" && seg[1] === "openapi.json" && !seg[2]) {
      return new Response(JSON.stringify(buildOpenApi(allEntries(), version), null, 2),
        { headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } });
    }
    if (seg[0] === "llms.txt" && !seg[1]) {
      return new Response(buildLlmsTxt(allEntries(), version),
        { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" } });
    }
    return null;
  }

  async function cron(env) {
    try { await dbRun(env, `DELETE FROM idempotency_keys WHERE expires_at < ?`, nowISO()); } catch {}
    try { await dbRun(env, `DELETE FROM rate_limit_counters WHERE window_start < ?`, Math.floor(Date.now() / 1000) - 3600); } catch {}
    try { await dbRun(env, `DELETE FROM background_jobs WHERE status IN ('completed','failed','cancelled') AND created_at < ?`,
      new Date(Date.now() - 30 * 86400000).toISOString()); } catch {}
  }

  const ui = `<script>
window.registerSection("developer", "Developer", function () {
  shell(head("Developer", "API keys, background jobs and API documentation for this workspace.",
    '<button class="btn" onclick="devNewKey()">New API key</button>'));
  Promise.all([
    api("/api/api-keys").catch(function () { return []; }),
    api("/api/jobs?limit=20").catch(function () { return { data: [] }; }),
    api("/api/authenticate").catch(function () { return null; })
  ]).then(function (r) {
    var keys = r[0] || [], jobs = (r[1] && r[1].data) || [], authInfo = r[2];
    var keyRows = keys.map(function (k) {
      var state = k.revoked_at ? badge("revoked", "badge-red") : (k.expires_at && new Date(k.expires_at) < new Date() ? badge("expired", "badge-red") : badge("active", "badge-green"));
      return "<tr><td><span class=\\"strong\\">" + esc(k.name) + "</span><div class=\\"muted\\">" + esc(k.key_prefix) + "…</div></td>"
        + "<td>" + esc(String(k.key_type || "workspace").replace(/_/g, " ")) + "<div class=\\"muted\\">" + esc(k.access_level || "full") + " access</div></td>"
        + "<td>" + esc((k.abilities || []).join(", ")) + "</td>"
        + "<td>" + state + '<div class="muted">Last used ' + fmtDate(k.last_used_at) + "</div></td>"
        + '<td><button class="btn-ghost" onclick="devRevokeKey(' + q(k.id) + ')">Revoke</button></td></tr>';
    });
    var jobRows = jobs.map(function (j) {
      return "<tr><td>" + esc(String(j.type).replace(/_/g, " ")) + "</td><td>" + statusBadge(j.status) + "</td>"
        + "<td>" + esc(j.progress || 0) + "%</td><td class=\\"muted\\">" + fmtDate(j.created_at) + "</td></tr>";
    });
    shell(head("Developer", "API keys, background jobs and API documentation for this workspace.",
      '<button class="btn" onclick="devNewKey()">New API key</button>')
      + '<div class="card"><h2>API documentation</h2><p class="muted">Authenticate with an Authorization Bearer header or an x-api-key header. '
      + (authInfo ? "This session can reach " + (authInfo.workspaces || []).length + " workspace(s)." : "")
      + '</p><div class="row"><a class="btn-ghost" href="/api/openapi.json" target="_blank" rel="noopener">OpenAPI specification</a>'
      + '<a class="btn-ghost" href="/llms.txt" target="_blank" rel="noopener">Agent guide (llms.txt)</a></div></div>'
      + "<h2>API keys</h2>" + table(["Name", "Type", "Abilities", "Status", ""], keyRows)
      + "<h2>Recent background jobs</h2>" + table(["Job", "Status", "Progress", "Created"], jobRows));
  }).catch(function (e) { toast(e.message || e, "error"); });
});
function devNewKey() {
  openForm("New API key", [
    { name: "name", label: "Name", placeholder: "Zapier production" },
    { name: "key_type", label: "Key type", type: "select", value: "workspace", options: [["workspace", "Workspace"], ["account", "Account (all your workspaces)"], ["client", "Client (read-only)"], ["reseller", "Reseller"], ["super_admin", "Super admin"]] },
    { name: "access_level", label: "Access level", type: "select", value: "full", options: [["full", "Full"], ["read", "Read only"]] },
    { name: "abilities", label: "Abilities (comma separated)", placeholder: "campaigns:read, leads:write", help: "Leave blank for full access, or list abilities like campaigns:read." },
    { name: "expires_in_days", label: "Expires in days (optional)", type: "number" },
    { name: "member_management", label: "Allow member management", type: "checkbox" },
    { name: "provisioning", label: "Allow provisioning orders", type: "checkbox" }
  ], function (d) {
    var body = { name: d.name || "API key", key_type: d.key_type, access_level: d.access_level,
      member_management: !!d.member_management, provisioning: !!d.provisioning };
    if (d.abilities) body.abilities = d.abilities.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (d.expires_in_days) body.expires_in_days = Number(d.expires_in_days);
    return api("/api/api-keys", { method: "POST", body: body }).then(function (k) {
      showResult("API key created", '<p class="sub">Store this key now. It will not be shown again.</p>'
        + '<div class="card"><code style="word-break:break-all">' + esc(k.key) + "</code></div>"
        + '<button class="btn-ghost" onclick="copyText(' + q(k.key) + ')">Copy key</button>');
      return true;
    });
  }, "Create key");
}
function devRevokeKey(id) {
  confirmModal("Revoke this API key?", "Anything using it will stop working immediately.", "Revoke key", function () {
    return api("/api/api-keys/" + id + "/revoke", { method: "POST", body: {} }).then(function () {
      toast("API key revoked.", "success"); render();
    });
  });
}
</script>`;

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS background_jobs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', payload TEXT, result TEXT, error TEXT, progress INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, finished_at TEXT)`,
      `CREATE INDEX IF NOT EXISTS idx_jobs_org ON background_jobs(org_id, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS idempotency_keys (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, key TEXT NOT NULL, method TEXT, path TEXT, request_hash TEXT, response_status INTEGER, response_body TEXT, created_at TEXT NOT NULL, expires_at TEXT, UNIQUE(org_id, key))`,
      `CREATE TABLE IF NOT EXISTS rate_limit_counters (bucket_key TEXT NOT NULL, org_id TEXT, bucket TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (bucket_key, window_start))`,
    ],
    columns: {
      api_keys: [
        ["key_type", "TEXT NOT NULL DEFAULT 'workspace'"],
        ["access_level", "TEXT NOT NULL DEFAULT 'full'"],
        ["abilities", "TEXT"],
        ["member_management", "INTEGER NOT NULL DEFAULT 0"],
        ["provisioning", "INTEGER NOT NULL DEFAULT 0"],
        ["expires_at", "TEXT"],
        ["role", "TEXT"],
        ["revoked_at", "TEXT"],
      ],
    },
    routes, publicRoutes, cron,
    queue: async () => false,
    hooks: {},
    ui, openapi,
  };
}
