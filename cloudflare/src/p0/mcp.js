// S26 — MCP server (M7 developer parity).
//
// Streamable HTTP MCP at POST /mcp (JSON-RPC 2.0: initialize, ping,
// tools/list, tools/call; stateless, no server-initiated SSE stream —
// GET /mcp returns server info JSON). Tools are generated from the native
// route inventory in aliases.js: every tool maps to a real native
// method+path and executes by constructing an internal Request and
// calling deps.dispatch(req, env) with the caller's auth header forwarded
// (same coordinator wiring as aliases; see aliases.js header). Tools for
// P0-plan routes dispatch honestly and surface the native 404 until the
// sibling slice lands — they are never faked locally.
//
// Auth (Q10: both): OAuth 2.1 for agents (dynamic registration, PKCE
// S256 required, workspace picker, read-only scope by default, full
// scope opt-in) and Bearer/x-api-key via deps.authenticate for
// automation. Token abilities/access_level from the coordinator are
// honored: read-level keys and read-scope OAuth tokens cannot call write
// tools. Member/client/workspace writes require an API key (PlusVibe
// guard). Credential-minting, money movement, instance-admin and
// password-taking operations are excluded from the tool registry
// entirely (Smartlead guard).
//
// Writes accept idempotency_key; a replayed key returns the stored result
// without re-dispatching. Every call is audit-logged to mcp_tool_calls
// (tool, org, actor, scope, status, duration — never arguments, which may
// contain secrets).
//
// Coordinator wiring: route POST/GET /mcp, /.well-known/* and
// /oauth/{register,authorize,authorize/approve,token} to p0
// publicRoutes BEFORE the v2 /oauth handler (v2 keeps /oauth/callback;
// this module returns null for it), and pass deps.dispatch.

import { failCode } from "./shared.js";
import { NATIVE_INVENTORY, RESOURCES } from "./aliases.js";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const MCP_INSTRUCTIONS =
  "Warmbly MCP server. Always confirm with the user before launching a campaign, " +
  "deleting anything, or sending email (including single-send and inbox replies). " +
  "Prefer read tools first; list tools support cursor pagination via starting_after. " +
  "Write tools accept idempotency_key — reuse the same key when retrying a call.";

// Operations deliberately not exposed as tools: credential minting, money,
// instance administration, and low-value destructive bookkeeping.
const EXCLUDED = new Set([
  "POST /api/api-keys", "POST /api/api-keys/{id}/rotate",
  "PUT /api/integrations2/{provider}", "DELETE /api/integrations2/{provider}",
  "PUT /api/integrations2/{provider}/field-mapping",
  "POST /api/billing/checkout", "POST /api/billing/portal", "POST /api/billing/plan",
  "POST /api/credits/topup", "PUT /api/settings/instance", "PUT /api/settings/org",
  "GET /api/auth/me", "GET /api/system", "GET /api/developer/inventory",
  "DELETE /api/developer/connected-agents/{id}",
  "DELETE /api/campaign-folders/{id}", "DELETE /api/custom-variables/{id}",
  "DELETE /api/subsequences/{id}", "DELETE /api/placement-tests/{id}",
  "DELETE /api/tracking-domains/{id}", "DELETE /api/clients/{id}",
  "DELETE /api/reply-agent/rules/{id}", "DELETE /api/background-jobs/{id}",
  "DELETE /api/scheduled-emails/{id}", "DELETE /api/attachments/{id}",
  "DELETE /api/deals/{id}", "DELETE /api/tasks/{id}", "DELETE /api/members/{id}",
  "DELETE /api/automations/{id}", "DELETE /api/inbox/{id}",
  "PATCH /api/notifications/{id}", "POST /api/background-jobs/{id}/cancel",
  "PUT /api/clients/branding", "PATCH /api/workspaces/{id}",
]);

const SINGULAR = Object.fromEntries(RESOURCES.map((r) => [r.key, r.singular]));
const API_KEY_ONLY_RESOURCES = new Set(["members", "clients", "workspaces"]);

function toolName(entry) {
  const singular = (SINGULAR[entry.resource] || entry.resource).replace(/-/g, "_");
  const plural = entry.resource.replace(/-/g, "_");
  const op = entry.op.replace(/-/g, "_");
  if (op === "list") return "list_" + plural;
  if (op === "get") return "get_" + singular;
  if (op === "create") return "create_" + singular;
  if (op === "update") return "update_" + singular;
  if (op === "delete") return "delete_" + singular;
  // Collection-level actions already carry their resource in the path.
  if (!entry.path.includes("{id}")) return op + "_" + plural;
  return op + "_" + singular;
}

function buildToolRegistry() {
  const tools = [];
  const seen = new Set();
  for (const entry of NATIVE_INVENTORY) {
    if (EXCLUDED.has(entry.method + " " + entry.path)) continue;
    let name = toolName(entry);
    if (seen.has(name)) name = name + "_" + entry.method.toLowerCase();
    if (seen.has(name)) continue;
    seen.add(name);
    const params = [...entry.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    const properties = {};
    for (const p of params) properties[p] = { type: "string", description: `${p} of the ${entry.resource} record` };
    if (entry.op === "list") {
      properties.limit = { type: "integer", description: "Page size (max 500)" };
      properties.starting_after = { type: "string", description: "Opaque cursor from a previous list call" };
      properties.search = { type: "string", description: "Free-text search where supported" };
    }
    if (!entry.readOnly) {
      properties.body = { type: "object", description: "Request body fields for this operation", additionalProperties: true };
      properties.idempotency_key = { type: "string", description: "Reuse the same key when retrying to avoid duplicate writes" };
    }
    properties.query = { type: "object", description: "Extra query parameters", additionalProperties: { type: "string" } };
    tools.push({
      name,
      title: entry.summary.replace(/^./, (c) => c.toUpperCase()),
      description: `${entry.summary} (${entry.method} ${entry.path})` +
        (entry.status === "p0-plan" ? ". Ships with its P0 feature slice; returns the native error until integrated." : ".") +
        (entry.send ? " Sends email — confirm with the user first." : "") +
        (entry.destructive ? " Destructive — confirm with the user first." : ""),
      inputSchema: { type: "object", properties, required: params, additionalProperties: true },
      annotations: {
        readOnlyHint: entry.readOnly,
        destructiveHint: !!entry.destructive,
        idempotentHint: ["GET", "PUT", "DELETE"].includes(entry.method),
        openWorldHint: !!entry.send || entry.resource === "integrations" || entry.path.startsWith("/api/integrations2"),
      },
      toolset: entry.toolset,
      method: entry.method,
      path: entry.path,
      resource: entry.resource,
      op: entry.op,
      readOnly: entry.readOnly,
      destructive: !!entry.destructive,
      send: !!entry.send,
      status: entry.status,
      requiresApiKey: !entry.readOnly && API_KEY_ONLY_RESOURCES.has(entry.resource),
    });
  }
  return tools;
}

export const TOOL_REGISTRY = buildToolRegistry();
export const TOOLSETS = [...new Set(TOOL_REGISTRY.map((t) => t.toolset))].sort();
export const MCP_TOOL_COUNT = TOOL_REGISTRY.length;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS oauth_clients (id TEXT PRIMARY KEY, client_id TEXT NOT NULL UNIQUE, client_secret_hash TEXT, client_name TEXT, redirect_uris TEXT NOT NULL, grant_types TEXT, scope TEXT NOT NULL DEFAULT 'read', created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS oauth_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, client_id TEXT NOT NULL, org_id TEXT NOT NULL, user_id TEXT, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'read', expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS oauth_tokens (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, refresh_hash TEXT, client_id TEXT, client_name TEXT, org_id TEXT NOT NULL, user_id TEXT, scope TEXT NOT NULL DEFAULT 'read', expires_at TEXT NOT NULL, refresh_expires_at TEXT, last_used_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mcp_tool_calls (id TEXT PRIMARY KEY, org_id TEXT, user_id TEXT, via TEXT, scope TEXT, tool TEXT NOT NULL, status TEXT NOT NULL, http_status INTEGER, duration_ms INTEGER, idempotency_key TEXT, result_json TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_calls_org ON mcp_tool_calls(org_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_calls_idem ON mcp_tool_calls(org_id, tool, idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_tokens_org ON oauth_tokens(org_id, revoked_at)`,
];

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
function rpcResult(id, result) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}
function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

export function createMcp(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, sha256Hex, b64url, esc } = deps;
  const enc = new TextEncoder();

  function randomToken(prefix) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return prefix + b64url(bytes);
  }

  async function pkceChallenge(verifier) {
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(verifier));
    return b64url(new Uint8Array(digest));
  }

  // Resolve caller: OAuth access token first, then coordinator auth
  // (session JWT / API key with abilities + access_level).
  async function resolveAuth(req, env) {
    const header = req.headers.get("Authorization") || "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (bearer.startsWith("wmb_mcp_")) {
      const hash = await sha256Hex(bearer);
      const row = await one(env, `SELECT * FROM oauth_tokens WHERE token_hash=?`, hash).catch(() => null);
      if (!row || row.revoked_at || row.expires_at < nowISO()) return null;
      await run(env, `UPDATE oauth_tokens SET last_used_at=? WHERE id=?`, nowISO(), row.id).catch(() => {});
      return { org_id: row.org_id, user_id: row.user_id, role: "member", via: "oauth",
        scope: row.scope || "read", access_level: row.scope === "full" ? "full" : "read",
        client_id: row.client_id, token_id: row.id, abilities: row.scope === "full" ? ["*"] : [] };
    }
    if (typeof deps.authenticate === "function") {
      const auth = await deps.authenticate(req, env);
      if (auth) {
        return { ...auth, scope: auth.access_level === "read" ? "read" : "full" };
      }
    }
    return null;
  }

  function canWrite(auth) {
    return auth && auth.scope === "full" && auth.access_level !== "read" && auth.role !== "client";
  }

  async function audit(env, auth, tool, status, httpStatus, durationMs, idempotencyKey, resultJson) {
    try {
      await run(env,
        `INSERT INTO mcp_tool_calls (id, org_id, user_id, via, scope, tool, status, http_status, duration_ms, idempotency_key, result_json, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        uid(), auth?.org_id || null, auth?.user_id || null, auth?.via || null, auth?.scope || null,
        tool, status, httpStatus || null, durationMs || null, idempotencyKey || null,
        resultJson ? String(resultJson).slice(0, 20000) : null, nowISO());
    } catch { /* audit must never break the call */ }
  }

  async function callTool(req, env, auth, name, args) {
    const started = Date.now();
    const tool = TOOL_REGISTRY.find((t) => t.name === name);
    if (!tool) {
      await audit(env, auth, name, "unknown_tool", null, Date.now() - started, null, null);
      return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
    }
    const idempotencyKey = args && typeof args.idempotency_key === "string" ? args.idempotency_key.slice(0, 200) : null;
    if (!tool.readOnly && !canWrite(auth)) {
      await audit(env, auth, name, "denied_read_only", 403, Date.now() - started, idempotencyKey, null);
      return { isError: true, content: [{ type: "text",
        text: "This connection is read-only. Reconnect with full scope (OAuth) or a full-access API key to use write tools." }] };
    }
    if (tool.requiresApiKey && auth.via !== "api_key") {
      await audit(env, auth, name, "denied_api_key_required", 403, Date.now() - started, idempotencyKey, null);
      return { isError: true, content: [{ type: "text",
        text: "Member, client and workspace writes require an API key connection, not OAuth/session auth." }] };
    }
    if (idempotencyKey && !tool.readOnly) {
      const prior = await one(env,
        `SELECT result_json FROM mcp_tool_calls WHERE org_id=? AND tool=? AND idempotency_key=? AND status='ok' ORDER BY created_at DESC LIMIT 1`,
        auth.org_id, name, idempotencyKey).catch(() => null);
      if (prior && prior.result_json) {
        await audit(env, auth, name, "idempotent_replay", 200, Date.now() - started, idempotencyKey, null);
        try { return JSON.parse(prior.result_json); } catch { /* fall through */ }
      }
    }
    if (typeof deps.dispatch !== "function") {
      await audit(env, auth, name, "dispatch_not_wired", 503, Date.now() - started, idempotencyKey, null);
      return { isError: true, content: [{ type: "text",
        text: "MCP tool execution needs the coordinator dispatch wiring (deps.dispatch). See mcp.js header." }] };
    }
    let path = tool.path;
    const rest = { ...(args || {}) };
    for (const p of ["id", "provider"]) {
      if (path.includes("{" + p + "}")) {
        if (!rest[p]) {
          await audit(env, auth, name, "missing_argument", 400, Date.now() - started, idempotencyKey, null);
          return { isError: true, content: [{ type: "text", text: `Missing required argument: ${p}` }] };
        }
        path = path.replace("{" + p + "}", encodeURIComponent(String(rest[p])));
        delete rest[p];
      }
    }
    const query = new URLSearchParams();
    const extraQuery = rest.query && typeof rest.query === "object" ? rest.query : {};
    for (const [k, v] of Object.entries(extraQuery)) if (v != null) query.set(k, String(v));
    for (const k of ["limit", "starting_after", "search"]) {
      if (rest[k] != null) { query.set(k, String(rest[k])); delete rest[k]; }
    }
    delete rest.query;
    delete rest.idempotency_key;
    const body = rest.body && typeof rest.body === "object" ? rest.body : rest;
    const headers = new Headers({ "content-type": "application/json", "x-warmbly-mcp-tool": name });
    for (const h of ["authorization", "x-api-key"]) {
      const v = req.headers.get(h);
      // OAuth tokens are ours; native routes authenticate via coordinator
      // auth, so forward only non-OAuth credentials. For OAuth callers the
      // coordinator dispatch must accept x-warmbly-org-id + scope headers
      // (documented integration note) or exchange the token upstream.
      if (v && !(h === "authorization" && v.includes("wmb_mcp_"))) headers.set(h, v);
    }
    if (auth.via === "oauth") {
      headers.set("x-warmbly-org-id", auth.org_id);
      headers.set("x-warmbly-mcp-scope", auth.scope);
      if (auth.user_id) headers.set("x-warmbly-user-id", auth.user_id);
    }
    if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
    const qs = query.toString();
    const internal = new Request(new URL(path + (qs ? "?" + qs : ""), req.url).toString(), {
      method: tool.method, headers,
      body: ["GET", "HEAD"].includes(tool.method) ? undefined : JSON.stringify(body || {}),
    });
    let res;
    try {
      res = await deps.dispatch(internal, env);
    } catch (e) {
      await audit(env, auth, name, "dispatch_error", 500, Date.now() - started, idempotencyKey, null);
      return { isError: true, content: [{ type: "text", text: "Tool execution failed in dispatch." }] };
    }
    if (!res) {
      await audit(env, auth, name, "native_not_found", 404, Date.now() - started, idempotencyKey, null);
      return { isError: true, content: [{ type: "text",
        text: `Native route ${tool.method} ${tool.path} did not answer (feature slice not integrated yet).` }] };
    }
    const text = await res.text();
    let structured = null;
    try { structured = JSON.parse(text); } catch { /* plain text */ }
    const result = {
      isError: res.status >= 400,
      content: [{ type: "text", text: text.slice(0, 50000) }],
      ...(structured && typeof structured === "object" ? { structuredContent: structured } : {}),
    };
    await audit(env, auth, name, res.status >= 400 ? "error" : "ok", res.status,
      Date.now() - started, idempotencyKey, res.status < 400 ? JSON.stringify(result) : null);
    return result;
  }

  function toolList(url) {
    const filter = (url.searchParams.get("toolsets") || "").split(",").map((s) => s.trim()).filter(Boolean);
    return TOOL_REGISTRY
      .filter((t) => !filter.length || filter.includes(t.toolset))
      .map((t) => ({ name: t.name, title: t.title, description: t.description,
        inputSchema: t.inputSchema, annotations: t.annotations }));
  }

  async function handleMcp(req, env, url) {
    if (req.method === "GET") {
      return jsonResponse({
        name: "warmbly", version: deps.version || "2.0.0", transport: "streamable-http",
        protocol_versions: PROTOCOL_VERSIONS, tools: TOOL_REGISTRY.length, toolsets: TOOLSETS,
        instructions: MCP_INSTRUCTIONS,
        auth: { oauth: "/.well-known/oauth-authorization-server", api_key: "x-api-key or Bearer header" },
        note: "POST JSON-RPC to this URL. Append ?toolsets=campaigns,leads to limit tools/list.",
      });
    }
    if (req.method !== "POST") {
      return jsonResponse(rpcError(null, -32600, "Method not allowed"), 405, { allow: "GET, POST" });
    }
    const auth = await resolveAuth(req, env);
    if (!auth) {
      return jsonResponse(rpcError(null, -32001, "Authentication required"), 401, {
        "www-authenticate": `Bearer resource_metadata="${new URL("/.well-known/oauth-protected-resource", req.url)}"`,
      });
    }
    let payload;
    try { payload = await req.json(); } catch {
      return jsonResponse(rpcError(null, -32700, "Parse error"), 400);
    }
    const messages = Array.isArray(payload) ? payload : [payload];
    const replies = [];
    for (const msg of messages) {
      if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
        replies.push(rpcError(msg?.id, -32600, "Invalid request"));
        continue;
      }
      const isNotification = msg.id === undefined || msg.id === null;
      if (msg.method === "initialize") {
        const requested = msg.params?.protocolVersion;
        replies.push(rpcResult(msg.id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "warmbly", version: deps.version || "2.0.0" },
          instructions: MCP_INSTRUCTIONS,
        }));
      } else if (msg.method === "notifications/initialized" || msg.method.startsWith("notifications/")) {
        // no reply
      } else if (msg.method === "ping") {
        replies.push(rpcResult(msg.id, {}));
      } else if (msg.method === "tools/list") {
        replies.push(rpcResult(msg.id, { tools: toolList(url) }));
      } else if (msg.method === "tools/call") {
        const name = msg.params?.name;
        if (!name) { replies.push(rpcError(msg.id, -32602, "Missing tool name")); continue; }
        const result = await callTool(req, env, auth, name, msg.params?.arguments || {});
        replies.push(rpcResult(msg.id, result));
      } else if (!isNotification) {
        replies.push(rpcError(msg.id, -32601, `Method not found: ${msg.method}`));
      }
    }
    if (!replies.length) return new Response(null, { status: 202 });
    return jsonResponse(Array.isArray(payload) ? replies : replies[0]);
  }

  // ---- OAuth 2.1 -------------------------------------------------------
  function discovery(req) {
    const origin = new URL(req.url).origin;
    return jsonResponse({
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      registration_endpoint: origin + "/oauth/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
      scopes_supported: ["read", "full"],
    });
  }

  function validRedirect(uri) {
    try {
      const u = new URL(uri);
      return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname));
    } catch { return false; }
  }

  async function registerClient(req, env) {
    const d = await bodyJSON(req);
    const redirectUris = Array.isArray(d.redirect_uris) ? d.redirect_uris.filter(validRedirect) : [];
    if (!redirectUris.length) {
      return jsonResponse({ error: "invalid_redirect_uri", error_description: "At least one https (or localhost) redirect_uri is required." }, 400);
    }
    const clientId = "wmb_client_" + b64url(crypto.getRandomValues(new Uint8Array(18)));
    const confidential = d.token_endpoint_auth_method !== "none";
    const secret = confidential ? randomToken("wmb_secret_") : null;
    const scope = d.scope === "full" ? "full" : "read";
    await run(env,
      `INSERT INTO oauth_clients (id, client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      uid(), clientId, secret ? await sha256Hex(secret) : null,
      String(d.client_name || "MCP client").slice(0, 120), JSON.stringify(redirectUris),
      JSON.stringify(d.grant_types || ["authorization_code", "refresh_token"]), scope, nowISO());
    return jsonResponse({
      client_id: clientId, ...(secret ? { client_secret: secret } : {}),
      client_name: d.client_name || "MCP client", redirect_uris: redirectUris,
      grant_types: d.grant_types || ["authorization_code", "refresh_token"], scope,
      token_endpoint_auth_method: confidential ? "client_secret_post" : "none",
    }, 201);
  }

  async function authorizePage(req, env, url) {
    const clientId = url.searchParams.get("client_id") || "";
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    const challenge = url.searchParams.get("code_challenge") || "";
    const method = url.searchParams.get("code_challenge_method") || "";
    const state = url.searchParams.get("state") || "";
    const scope = url.searchParams.get("scope") === "full" ? "full" : "read";
    const client = await one(env, `SELECT * FROM oauth_clients WHERE client_id=?`, clientId).catch(() => null);
    const bad = (msg) => new Response(`<!doctype html><title>Connect agent</title><p>${esc(msg)}</p>`,
      { status: 400, headers: { "content-type": "text/html; charset=utf-8" } });
    if (!client) return bad("Unknown client. Register the client first.");
    if (!JSON.parse(client.redirect_uris || "[]").includes(redirectUri)) return bad("redirect_uri does not match the registered client.");
    if (url.searchParams.get("response_type") !== "code") return bad("Only response_type=code is supported.");
    if (!challenge || method !== "S256") return bad("PKCE with code_challenge_method=S256 is required.");
    const params = JSON.stringify({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, state, scope });
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Connect agent — Warmbly</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#faf7f4;color:#1f1b16;display:flex;justify-content:center;padding:40px 16px}
.card{background:#fff;border:1px solid #f0e2d0;border-radius:16px;padding:28px;max-width:460px;width:100%}
button{background:#ea580c;color:#fff;border:0;border-radius:10px;padding:12px 20px;font-size:15px;cursor:pointer}
.muted{color:#57534e}.err{color:#b91c1c}</style></head><body><div class="card">
<h1 style="font-size:20px">Connect ${esc(client.client_name || "agent")} to Warmbly</h1>
<p class="muted" id="ws">Checking your signed-in workspace…</p>
<label><input type="radio" name="scope" value="read" ${scope === "read" ? "checked" : ""}> Read-only (recommended)</label><br>
<label><input type="radio" name="scope" value="full" ${scope === "full" ? "checked" : ""}> Full access, including sending and deleting</label>
<p class="muted">The agent acts in the workspace you are signed in to. You can revoke it any time in Developers → Connected agents.</p>
<p class="err" id="err"></p>
<button id="approve">Approve connection</button>
<script>
var params = ${params};
var token = localStorage.getItem("warmbly_token") || "";
var ws = document.getElementById("ws"), err = document.getElementById("err");
if (!token) { ws.innerHTML = 'Sign in to Warmbly first, then reopen this link. <a href="/">Open Warmbly</a>'; document.getElementById("approve").disabled = true; }
else fetch("/api/auth/me", { headers: { Authorization: "Bearer " + token } }).then(function(r){ return r.json(); }).then(function(j){
  var u = j.data || {}; ws.textContent = "Workspace account: " + (u.email || "signed in") + (u.org_name ? " (" + u.org_name + ")" : "");
}).catch(function(){ ws.textContent = "Could not load your workspace."; });
document.getElementById("approve").onclick = function () {
  var scope = document.querySelector('input[name="scope"]:checked').value;
  fetch("/oauth/authorize/approve", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(Object.assign({}, params, { scope: scope })) })
    .then(function(r){ return r.json().then(function(j){ if (!r.ok) throw new Error(j.error || "Approval failed"); return j; }); })
    .then(function(j){ location.href = j.redirect_url; })
    .catch(function(e){ err.textContent = e.message; });
};
</script></div></body></html>`;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }

  async function authorizeApprove(req, env) {
    const auth = typeof deps.authenticate === "function" ? await deps.authenticate(req, env) : null;
    if (!auth || auth.via === "api_key") {
      return jsonResponse({ error: "Sign in to Warmbly in this browser, then approve again." }, 401);
    }
    const d = await bodyJSON(req);
    const client = await one(env, `SELECT * FROM oauth_clients WHERE client_id=?`, d.client_id || "").catch(() => null);
    if (!client) return jsonResponse({ error: "Unknown client." }, 400);
    if (!JSON.parse(client.redirect_uris || "[]").includes(d.redirect_uri)) {
      return jsonResponse({ error: "redirect_uri mismatch." }, 400);
    }
    if (!d.code_challenge) return jsonResponse({ error: "PKCE code_challenge is required." }, 400);
    const scope = d.scope === "full" ? "full" : "read";
    const code = randomToken("wmb_code_");
    await run(env,
      `INSERT INTO oauth_codes (id, code_hash, client_id, org_id, user_id, redirect_uri, code_challenge, scope, expires_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      uid(), await sha256Hex(code), client.client_id, auth.org_id, auth.user_id || null,
      d.redirect_uri, d.code_challenge, scope,
      new Date(Date.now() + 10 * 60000).toISOString(), nowISO());
    const redirect = new URL(d.redirect_uri);
    redirect.searchParams.set("code", code);
    if (d.state) redirect.searchParams.set("state", d.state);
    return jsonResponse({ redirect_url: redirect.toString() });
  }

  async function issueTokens(env, { client, orgId, userId, scope }) {
    const access = randomToken("wmb_mcp_");
    const refresh = randomToken("wmb_refresh_");
    const id = uid();
    await run(env,
      `INSERT INTO oauth_tokens (id, token_hash, refresh_hash, client_id, client_name, org_id, user_id, scope, expires_at, refresh_expires_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      id, await sha256Hex(access), await sha256Hex(refresh),
      client?.client_id || null, client?.client_name || null, orgId, userId || null, scope,
      new Date(Date.now() + 3600000).toISOString(),
      new Date(Date.now() + 30 * 86400000).toISOString(), nowISO());
    return { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope };
  }

  async function tokenEndpoint(req, env) {
    let d = {};
    const ctype = req.headers.get("content-type") || "";
    if (ctype.includes("application/x-www-form-urlencoded")) {
      d = Object.fromEntries(new URLSearchParams(await req.text()));
    } else {
      d = await bodyJSON(req);
    }
    const client = d.client_id
      ? await one(env, `SELECT * FROM oauth_clients WHERE client_id=?`, d.client_id).catch(() => null)
      : null;
    if (client?.client_secret_hash) {
      if (!d.client_secret || (await sha256Hex(d.client_secret)) !== client.client_secret_hash) {
        return jsonResponse({ error: "invalid_client" }, 401);
      }
    }
    if (d.grant_type === "authorization_code") {
      if (!d.code || !d.code_verifier) return jsonResponse({ error: "invalid_request", error_description: "code and code_verifier are required." }, 400);
      const row = await one(env, `SELECT * FROM oauth_codes WHERE code_hash=?`, await sha256Hex(d.code)).catch(() => null);
      if (!row || row.used_at || row.expires_at < nowISO()) return jsonResponse({ error: "invalid_grant" }, 400);
      if (d.client_id && row.client_id !== d.client_id) return jsonResponse({ error: "invalid_grant" }, 400);
      if (d.redirect_uri && row.redirect_uri !== d.redirect_uri) return jsonResponse({ error: "invalid_grant" }, 400);
      if ((await pkceChallenge(d.code_verifier)) !== row.code_challenge) {
        return jsonResponse({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
      }
      await run(env, `UPDATE oauth_codes SET used_at=? WHERE id=?`, nowISO(), row.id);
      return jsonResponse(await issueTokens(env, { client, orgId: row.org_id, userId: row.user_id, scope: row.scope }));
    }
    if (d.grant_type === "refresh_token") {
      if (!d.refresh_token) return jsonResponse({ error: "invalid_request" }, 400);
      const row = await one(env, `SELECT * FROM oauth_tokens WHERE refresh_hash=?`, await sha256Hex(d.refresh_token)).catch(() => null);
      if (!row || row.revoked_at || (row.refresh_expires_at && row.refresh_expires_at < nowISO())) {
        return jsonResponse({ error: "invalid_grant" }, 400);
      }
      await run(env, `UPDATE oauth_tokens SET revoked_at=? WHERE id=?`, nowISO(), row.id); // rotate
      return jsonResponse(await issueTokens(env, { client, orgId: row.org_id, userId: row.user_id, scope: row.scope }));
    }
    return jsonResponse({ error: "unsupported_grant_type" }, 400);
  }

  async function publicRoutes(req, env, url, seg) {
    if (seg[0] === "mcp") return handleMcp(req, env, url);
    if (seg[0] === ".well-known" && seg[1] === "oauth-authorization-server") return discovery(req);
    if (seg[0] === ".well-known" && seg[1] === "oauth-protected-resource") {
      const origin = new URL(req.url).origin;
      return jsonResponse({ resource: origin + "/mcp", authorization_servers: [origin], scopes_supported: ["read", "full"] });
    }
    if (seg[0] === "oauth" && seg[1] === "register" && req.method === "POST") return registerClient(req, env);
    if (seg[0] === "oauth" && seg[1] === "authorize" && req.method === "GET") return authorizePage(req, env, url);
    if (seg[0] === "oauth" && seg[1] === "authorize" && seg[2] === "approve" && req.method === "POST") return authorizeApprove(req, env);
    if (seg[0] === "oauth" && seg[1] === "token" && req.method === "POST") return tokenEndpoint(req, env);
    return null; // /oauth/callback etc. stay with v2
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "developer") return null;
    if (seg[2] === "mcp-tools" && req.method === "GET") {
      const filter = (url.searchParams.get("toolsets") || "").split(",").map((s) => s.trim()).filter(Boolean);
      const tools = TOOL_REGISTRY.filter((t) => !filter.length || filter.includes(t.toolset));
      return json({ count: tools.length, toolsets: TOOLSETS, tools: tools.map((t) => ({
        name: t.name, title: t.title, toolset: t.toolset, method: t.method, path: t.path,
        read_only: t.readOnly, destructive: t.destructive, send: t.send, status: t.status,
        annotations: t.annotations })) });
    }
    if (seg[2] === "connected-agents" && req.method === "GET" && !seg[3]) {
      const rows = await all(env,
        `SELECT id, client_id, client_name, scope, expires_at, last_used_at, revoked_at, created_at
         FROM oauth_tokens WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, auth.org_id).catch(() => []);
      return json(rows.map((r) => ({ ...r, status: r.revoked_at ? "revoked" : r.expires_at < nowISO() ? "expired" : "active" })));
    }
    if (seg[2] === "connected-agents" && req.method === "DELETE" && seg[3]) {
      const row = await one(env, `SELECT id FROM oauth_tokens WHERE id=? AND org_id=?`, seg[3], auth.org_id).catch(() => null);
      if (!row) return fail("Connected agent not found", 404);
      await run(env, `UPDATE oauth_tokens SET revoked_at=? WHERE id=? AND org_id=?`, nowISO(), seg[3], auth.org_id);
      return json({ id: seg[3], revoked: true });
    }
    if (seg[2] === "mcp-calls" && req.method === "GET") {
      const rows = await all(env,
        `SELECT id, tool, via, scope, status, http_status, duration_ms, created_at
         FROM mcp_tool_calls WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, auth.org_id).catch(() => []);
      return json(rows);
    }
    return null;
  }

  return {
    tables: TABLES,
    columns: {},
    routes,
    publicRoutes,
    cron: async (env) => {
      // Prune expired codes and old audit rows (result payloads included).
      await run(env, `DELETE FROM oauth_codes WHERE expires_at < ?`, nowISO()).catch(() => {});
      await run(env, `DELETE FROM mcp_tool_calls WHERE created_at < ?`,
        new Date(Date.now() - 90 * 86400000).toISOString()).catch(() => {});
    },
    queue: null, hooks: {},
    ui: "",
    openapi: [
      { method: "POST", path: "/mcp", summary: "MCP Streamable HTTP endpoint (JSON-RPC)", tag: "Developer" },
      { method: "GET", path: "/mcp", summary: "MCP server info", tag: "Developer" },
      { method: "GET", path: "/.well-known/oauth-authorization-server", summary: "OAuth 2.1 discovery", tag: "Developer" },
      { method: "POST", path: "/oauth/register", summary: "OAuth dynamic client registration", tag: "Developer" },
      { method: "GET", path: "/oauth/authorize", summary: "OAuth workspace picker (PKCE)", tag: "Developer" },
      { method: "POST", path: "/oauth/token", summary: "OAuth token endpoint", tag: "Developer" },
      { method: "GET", path: "/api/developer/mcp-tools", summary: "List MCP tools", tag: "Developer" },
      { method: "GET", path: "/api/developer/connected-agents", summary: "List connected agents", tag: "Developer" },
      { method: "DELETE", path: "/api/developer/connected-agents/{id}", summary: "Revoke a connected agent", tag: "Developer" },
    ],
    tools: TOOL_REGISTRY,
  };
}
