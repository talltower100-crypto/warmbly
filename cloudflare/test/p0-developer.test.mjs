// S25-S28 developer parity tests. Mocked fetch + fake dispatch only:
// no real third-party calls, sends, or charges.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createAliases, ALIAS_INVENTORY, NATIVE_INVENTORY, OPERATION_COUNTS, countOperations,
} from "../src/p0/aliases.js";
import { createMcp, TOOL_REGISTRY, TOOLSETS } from "../src/p0/mcp.js";
import { createIntegrations2, CONNECTORS, VIDEO_MERGE_FIELDS, applyFieldMapping } from "../src/p0/integrations2.js";
import { WarmblyClient, WarmblyError } from "../sdk/index.mjs";
import { run as cliRun } from "../cli/warmbly.mjs";

const ORG = "org-1";
const enc = new TextEncoder();
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const sha256Hex = async (text) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", enc.encode(text))).toString("hex");

function makeDeps(overrides = {}) {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const all = async (env, sql, ...binds) => db.prepare(sql).all(...binds.map(norm));
  const one = async (env, sql, ...binds) => db.prepare(sql).get(...binds.map(norm)) ?? null;
  const run = async (env, sql, ...binds) => {
    const info = db.prepare(sql).run(...binds.map(norm));
    return { meta: { changes: Number(info.changes) } };
  };
  const json = (data, status = 200) => new Response(
    JSON.stringify({ ok: status < 400, ...(status < 400 ? { data } : { error: data }) }),
    { status, headers: { "content-type": "application/json" } });
  const deps = {
    all, one, run, json,
    fail: (msg, status = 400) => json(msg, status),
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    encryptCredential: async (plain) => "enc:" + Buffer.from(String(plain)).toString("base64"),
    hashPassword: async () => "x", verifyPassword: async () => false,
    signJWT: async () => "x", verifyJWT: async () => null,
    signToken: async () => "x", verifyToken: async () => false,
    fireWebhooks: async () => {}, runAutomations: async () => {}, seedWorkspace: async () => ({}),
    isEmail: (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim()),
    domainOf: (e) => String(e || "").split("@")[1]?.toLowerCase() || "",
    clampInt: (v, d, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; },
    sha256Hex, b64url, unb64: (s) => new Uint8Array(Buffer.from(s, "base64")),
    dec: new TextDecoder(),
    esc: (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
    rampFor: () => 10,
    authenticate: async (req) => {
      const h = req.headers.get("authorization") || "";
      const key = req.headers.get("x-api-key") || "";
      if (h === "Bearer session-token") return { org_id: ORG, user_id: "user-1", email: "a@b.com", role: "admin", via: "session" };
      if (key === "full-key") return { org_id: ORG, user_id: "user-1", role: "admin", via: "api_key", access_level: "full", abilities: ["*"] };
      if (key === "read-key") return { org_id: ORG, user_id: "user-1", role: "admin", via: "api_key", access_level: "read", abilities: [] };
      return null;
    },
    version: "2.0.0",
    v2: {
      decryptText: async (stored) => stored && stored.startsWith("enc:")
        ? Buffer.from(stored.slice(4), "base64").toString() : null,
    },
    ...overrides,
  };
  return { deps, db, env: {} };
}

async function setupDb(deps, env) {
  const stmts = [
    `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT, created_at TEXT)`,
    `CREATE TABLE users (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, name TEXT, role TEXT, created_at TEXT)`,
    `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, status TEXT, credential_encrypted TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, reason TEXT, created_at TEXT)`,
    `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT, subject TEXT, body TEXT, kind TEXT, status TEXT, scheduled_at TEXT, tracking_token TEXT, created_at TEXT)`,
  ];
  for (const sql of stmts) await deps.run(env, sql);
  for (const mod of [createAliases(deps), createMcp(deps), createIntegrations2(deps)]) {
    for (const sql of mod.tables || []) await deps.run(env, sql);
  }
  const t = deps.nowISO();
  await deps.run(env, `INSERT INTO contacts VALUES ('c1',?,'ada@acme.com','Ada','Lovelace','Acme','CTO','active',?,?)`, ORG, t, t);
  await deps.run(env, `INSERT INTO campaigns VALUES ('camp1',?,'Q1 Outreach','draft',?,?)`, ORG, t, t);
  await deps.run(env, `INSERT INTO mailboxes VALUES ('mb1',?,'sender@acme.com','connected','enc:secret',?,?)`, ORG, t, t);
  await deps.run(env, `INSERT INTO suppressions VALUES ('s1',?,'blocked@acme.com','manual',?)`, ORG, t);
}

const req = (method, path, { body, headers = {} } = {}) => new Request("https://warmbly.test" + path, {
  method, headers: { "content-type": "application/json", ...headers },
  body: body == null || method === "GET" ? undefined : JSON.stringify(body),
});
const segOf = (path) => new URL("https://warmbly.test" + path).pathname.split("/").filter(Boolean);
const urlOf = (path) => new URL("https://warmbly.test" + path);
const fullAuth = { org_id: ORG, user_id: "user-1", role: "admin", via: "api_key", access_level: "full", abilities: ["*"] };
const readAuth = { ...fullAuth, access_level: "read", abilities: [] };
async function dataOf(res) { const j = await res.json(); return j.data ?? j; }

// ---------------------------------------------------------------- S25 ----
test("inventory: >=300 operations, deduped, honest statuses, P2 excluded", () => {
  const counts = countOperations();
  assert.equal(counts.total_operations, OPERATION_COUNTS.total_operations);
  assert.ok(counts.total_operations >= 300, `total ${counts.total_operations}`);
  assert.equal(counts.native_operations + counts.alias_operations, counts.total_operations,
    "native and alias path sets must not overlap");
  const nativeKeys = NATIVE_INVENTORY.map((e) => e.method + " " + e.path);
  assert.equal(new Set(nativeKeys).size, nativeKeys.length);
  const aliasKeys = ALIAS_INVENTORY.map((e) => e.method + " " + e.path);
  assert.equal(new Set(aliasKeys).size, aliasKeys.length);
  for (const fam of ["plusvibe", "smartlead", "instantly", "emailbison"]) {
    assert.ok(counts.aliases_by_family[fam] > 20, fam);
  }
  assert.ok(counts.native_by_status.live > 50);
  assert.ok(counts.native_by_status["p0-plan"] > 50);
  const allPaths = [...nativeKeys, ...aliasKeys].join(" ");
  for (const p2 of ["lifecycle", "broadcast", "prospect", "dialer", "smart-prospect"]) {
    assert.ok(!allPaths.includes(p2), `P2 family leaked: ${p2}`);
  }
  // Every alias lands on a real native inventory entry.
  for (const a of ALIAS_INVENTORY) {
    assert.ok(NATIVE_INVENTORY.some((n) => n.method === a.nativeMethod && n.path === a.nativePath),
      `alias ${a.method} ${a.path} -> missing native ${a.nativeMethod} ${a.nativePath}`);
  }
});

test("alias routing via fake dispatch (all four families)", async () => {
  const calls = [];
  const { deps, env } = makeDeps({
    dispatch: async (internal) => {
      calls.push({ method: internal.method, url: internal.url,
        family: internal.headers.get("x-warmbly-alias-family"),
        apiKey: internal.headers.get("x-api-key") });
      return deps.json({ routed: true });
    },
  });
  await setupDb(deps, env);
  const mod = createAliases(deps);
  const cases = [
    ["GET", "/api/v1/campaign/list-all?workspace_id=" + ORG, "GET", "/api/campaigns"],
    ["POST", "/api/v1/lead/add", "POST", "/api/contacts"],
    ["GET", "/api/smartlead/campaigns?api_key=should-not-forward", "GET", "/api/campaigns"],
    ["POST", "/api/smartlead/campaigns/camp1/launch", "POST", "/api/campaigns/camp1/launch"],
    ["GET", "/api/v2/lead-labels", "GET", "/api/labels"],
    ["POST", "/api/v2/email-verification", "POST", "/api/verification/check"],
    ["GET", "/api/emailbison/sender-emails", "GET", "/api/mailboxes"],
    ["GET", "/api/emailbison/replies", "GET", "/api/inbox"],
  ];
  for (const [method, path, nativeMethod, nativePath] of cases) {
    const res = await mod.routes(req(method, path, { body: {}, headers: { "x-api-key": "full-key" } }),
      env, urlOf(path), segOf(path), fullAuth);
    assert.equal(res.status, 200, path);
    const call = calls[calls.length - 1];
    assert.equal(call.method, nativeMethod, path);
    assert.equal(new URL(call.url).pathname, nativePath, path);
    assert.ok(!call.url.includes("should-not-forward"), "api_key must be stripped");
    assert.ok(!call.url.includes("workspace_id"), "workspace_id must be stripped");
  }
});

test("alias guards: workspace mismatch, read-only write, recursion", async () => {
  const { deps, env } = makeDeps({ dispatch: async () => deps.json({ ok: true }) });
  await setupDb(deps, env);
  const mod = createAliases(deps);
  let res = await mod.routes(req("GET", "/api/v1/campaign/list-all?workspace_id=other-org"),
    env, urlOf("/api/v1/campaign/list-all?workspace_id=other-org"),
    segOf("/api/v1/campaign/list-all"), fullAuth);
  assert.equal(res.status, 403);
  res = await mod.routes(req("POST", "/api/v1/campaign/launch", { body: { campaign_id: "camp1" } }),
    env, urlOf("/api/v1/campaign/launch"), segOf("/api/v1/campaign/launch"), readAuth);
  assert.equal(res.status, 403);
  res = await mod.routes(req("GET", "/api/v1/campaign/list-all", { headers: { "x-warmbly-alias-depth": "1" } }),
    env, urlOf("/api/v1/campaign/list-all"), segOf("/api/v1/campaign/list-all"), fullAuth);
  assert.equal(res, null, "recursion guard must fall through");
  res = await mod.routes(req("GET", "/api/campaigns"), env, urlOf("/api/campaigns"), segOf("/api/campaigns"), fullAuth);
  assert.equal(res, null, "native paths are not claimed by aliases");
});

test("alias fallback without dispatch: D1 list/get, honest 503 otherwise", async () => {
  const { deps, env } = makeDeps();
  await setupDb(deps, env);
  const mod = createAliases(deps);
  let res = await mod.routes(req("GET", "/api/v1/campaign/list-all"),
    env, urlOf("/api/v1/campaign/list-all"), segOf("/api/v1/campaign/list-all"), fullAuth);
  assert.equal(res.status, 200);
  assert.equal((await dataOf(res))[0].id, "camp1");
  res = await mod.routes(req("GET", "/api/smartlead/campaigns/camp1"),
    env, urlOf("/api/smartlead/campaigns/camp1"), segOf("/api/smartlead/campaigns/camp1"), fullAuth);
  assert.equal(res.status, 200);
  res = await mod.routes(req("POST", "/api/smartlead/campaigns/camp1/launch", { body: {} }),
    env, urlOf("/api/smartlead/campaigns/camp1/launch"), segOf("/api/smartlead/campaigns/camp1/launch"), fullAuth);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).code, "dispatch_not_wired");
});

test("endpoint-count, single-send, verify, dns utilities", async () => {
  const dnsFetch = async (url) => {
    const u = new URL(url);
    const type = u.searchParams.get("type");
    const name = u.searchParams.get("name");
    const answers = type === "MX" ? [{ data: "10 mail.acme.com." }]
      : name.startsWith("_dmarc") ? [{ data: '"v=DMARC1; p=none"' }]
      : name.includes("_domainkey") ? [{ data: '"v=DKIM1; p=abc"' }]
      : [{ data: '"v=spf1 include:_spf.google.com ~all"' }];
    return { ok: true, status: 200, json: async () => ({ Answer: answers }) };
  };
  const { deps, env } = makeDeps({ fetchFn: dnsFetch });
  await setupDb(deps, env);
  const mod = createAliases(deps);

  let res = await mod.routes(req("GET", "/api/developer/endpoint-count"),
    env, urlOf("/api/developer/endpoint-count"), segOf("/api/developer/endpoint-count"), fullAuth);
  const counts = await dataOf(res);
  assert.ok(counts.total_operations >= 300);
  assert.ok(counts.mcp_tools >= 240, `mcp_tools ${counts.mcp_tools}`);

  res = await mod.routes(req("POST", "/api/send", { body: { to: "ada@acme.com", subject: "Hi", body: "Hello" } }),
    env, urlOf("/api/send"), segOf("/api/send"), fullAuth);
  assert.equal(res.status, 202);
  const sent = await dataOf(res);
  assert.equal(sent.status, "queued");
  const row = await deps.one(env, `SELECT * FROM scheduled_sends WHERE id=?`, sent.id);
  assert.equal(row.kind, "transactional");
  assert.equal(row.body, "Hello");

  res = await mod.routes(req("POST", "/api/send", { body: { to: "blocked@acme.com", subject: "Hi", body: "x" } }),
    env, urlOf("/api/send"), segOf("/api/send"), fullAuth);
  assert.equal(res.status, 422);
  res = await mod.routes(req("POST", "/api/send", { body: { to: "ada@acme.com", subject: "Hi", body: "x" } }),
    env, urlOf("/api/send"), segOf("/api/send"), readAuth);
  assert.equal(res.status, 403);

  res = await mod.routes(req("POST", "/api/utilities/verify-email", { body: { email: "ada@acme.com" } }),
    env, urlOf("/api/utilities/verify-email"), segOf("/api/utilities/verify-email"), fullAuth);
  assert.equal((await dataOf(res)).status, "valid");
  res = await mod.routes(req("POST", "/api/utilities/verify-email", { body: { email: "x@mailinator.com" } }),
    env, urlOf("/api/utilities/verify-email"), segOf("/api/utilities/verify-email"), fullAuth);
  assert.equal((await dataOf(res)).status, "risky");

  res = await mod.routes(req("POST", "/api/utilities/dns-check", { body: { domain: "acme.com" } }),
    env, urlOf("/api/utilities/dns-check"), segOf("/api/utilities/dns-check"), fullAuth);
  const dns = await dataOf(res);
  assert.equal(dns.mx.ok, true); assert.equal(dns.spf.ok, true);
  assert.equal(dns.dmarc.ok, true); assert.equal(dns.dkim.ok, true);
});

// ---------------------------------------------------------------- S26 ----
test("mcp registry: ~240 tools, annotations, no credential tools", () => {
  assert.ok(TOOL_REGISTRY.length >= 240, `tools ${TOOL_REGISTRY.length}`);
  assert.ok(TOOL_REGISTRY.length <= 300, `tools ${TOOL_REGISTRY.length} should stay ~240`);
  const names = TOOL_REGISTRY.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of TOOL_REGISTRY) {
    assert.ok(t.method && t.path.startsWith("/api/"), t.name);
    assert.equal(typeof t.annotations.readOnlyHint, "boolean");
    assert.ok(TOOLSETS.includes(t.toolset));
  }
  assert.ok(!names.some((n) => n.includes("api_key") && n.startsWith("create")));
  const del = TOOL_REGISTRY.find((t) => t.name === "delete_campaign");
  assert.equal(del.annotations.destructiveHint, true);
  const launch = TOOL_REGISTRY.find((t) => t.name === "launch_campaign");
  assert.equal(launch.send, true);
  assert.match(launch.description, /confirm/i);
});

async function mcpCall(mod, env, payload, headers = { "x-api-key": "full-key" }, path = "/mcp") {
  const res = await mod.publicRoutes(req("POST", path, { body: payload, headers }), env, urlOf(path), segOf(path));
  return { res, body: res.status === 202 ? null : await res.json() };
}

test("mcp initialize/list/call + auth + toolsets + audit + idempotency", async () => {
  const dispatched = [];
  const { deps, env } = makeDeps({
    dispatch: async (internal) => {
      dispatched.push(internal.method + " " + new URL(internal.url).pathname);
      return deps.json([{ id: "camp1" }]);
    },
  });
  await setupDb(deps, env);
  const mod = createMcp(deps);

  let { res, body } = await mcpCall(mod, env,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(res.status, 200);
  assert.equal(body.result.protocolVersion, "2025-03-26");
  assert.match(body.result.instructions, /confirm/i);

  ({ body } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 2, method: "tools/list" }));
  assert.equal(body.result.tools.length, TOOL_REGISTRY.length);
  ({ body } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 3, method: "tools/list" },
    { "x-api-key": "full-key" }, "/mcp?toolsets=campaigns"));
  assert.ok(body.result.tools.length < TOOL_REGISTRY.length);
  assert.ok(body.result.tools.every((t) => /campaign|subsequence|scheduled|playbook/.test(t.name)));

  ({ body } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "list_campaigns", arguments: { limit: 5 } } }));
  assert.equal(body.result.isError, false);
  assert.deepEqual(dispatched, ["GET /api/campaigns"]);

  // Idempotent write: second call with same key must not re-dispatch.
  const write = { jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "pause_campaign", arguments: { id: "camp1", idempotency_key: "k-1" } } };
  await mcpCall(mod, env, write);
  await mcpCall(mod, env, write);
  assert.equal(dispatched.filter((d) => d.includes("pause")).length, 1);

  // Read-only key cannot write.
  ({ body } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "launch_campaign", arguments: { id: "camp1" } } }, { "x-api-key": "read-key" }));
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /read-only/i);

  // Member writes require API key: session auth denied, api key allowed.
  ({ body } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "update_member", arguments: { id: "user-2", body: { role: "admin" } } } },
    { authorization: "Bearer session-token" }));
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /API key/i);

  // No auth -> 401; unknown tool -> tool error; audit rows exist.
  ({ res } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 8, method: "tools/list" }, {}));
  assert.equal(res.status, 401);
  ({ body } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name: "nope_tool", arguments: {} } }));
  assert.equal(body.result.isError, true);
  const audit = await deps.all(env, `SELECT tool, status FROM mcp_tool_calls ORDER BY created_at`);
  assert.ok(audit.some((a) => a.tool === "list_campaigns" && a.status === "ok"));
  assert.ok(audit.some((a) => a.status === "denied_read_only"));
  assert.ok(audit.some((a) => a.status === "idempotent_replay"));

  // GET /mcp info.
  const info = await mod.publicRoutes(req("GET", "/mcp"), env, urlOf("/mcp"), segOf("/mcp"));
  assert.equal((await info.json()).tools, TOOL_REGISTRY.length);
});

test("oauth: discovery, register, PKCE authorize/token, refresh, revoke", async () => {
  const { deps, env } = makeDeps({ dispatch: async () => deps.json([]) });
  await setupDb(deps, env);
  const mod = createMcp(deps);

  let res = await mod.publicRoutes(req("GET", "/.well-known/oauth-authorization-server"),
    env, urlOf("/.well-known/oauth-authorization-server"), segOf("/.well-known/oauth-authorization-server"));
  const discovery = await res.json();
  assert.deepEqual(discovery.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(discovery.scopes_supported, ["read", "full"]);

  res = await mod.publicRoutes(req("POST", "/oauth/register", { body: {
    client_name: "Test Agent", redirect_uris: ["https://agent.example/callback"],
    token_endpoint_auth_method: "none" } }),
    env, urlOf("/oauth/register"), segOf("/oauth/register"));
  assert.equal(res.status, 201);
  const client = await res.json();
  assert.ok(client.client_id.startsWith("wmb_client_"));
  assert.equal(client.scope, "read", "read-only is the default scope");

  res = await mod.publicRoutes(req("POST", "/oauth/register", { body: {
    client_name: "Bad", redirect_uris: ["http://evil.example/cb"] } }),
    env, urlOf("/oauth/register"), segOf("/oauth/register"));
  assert.equal(res.status, 400);

  const verifier = "test-verifier-" + "x".repeat(40);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
  const authorizePath = `/oauth/authorize?client_id=${client.client_id}` +
    `&redirect_uri=${encodeURIComponent("https://agent.example/callback")}` +
    `&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=st1&scope=read`;
  res = await mod.publicRoutes(req("GET", authorizePath), env, urlOf(authorizePath), segOf(authorizePath));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Read-only \(recommended\)/);

  // Approve requires a signed-in session.
  res = await mod.publicRoutes(req("POST", "/oauth/authorize/approve", { body: {
    client_id: client.client_id, redirect_uri: "https://agent.example/callback",
    code_challenge: challenge, state: "st1", scope: "read" } }),
    env, urlOf("/oauth/authorize/approve"), segOf("/oauth/authorize/approve"));
  assert.equal(res.status, 401);

  res = await mod.publicRoutes(req("POST", "/oauth/authorize/approve", {
    headers: { authorization: "Bearer session-token" },
    body: { client_id: client.client_id, redirect_uri: "https://agent.example/callback",
      code_challenge: challenge, state: "st1", scope: "read" } }),
    env, urlOf("/oauth/authorize/approve"), segOf("/oauth/authorize/approve"));
  assert.equal(res.status, 200);
  const redirect = new URL((await res.json()).redirect_url);
  const code = redirect.searchParams.get("code");
  assert.ok(code && redirect.searchParams.get("state") === "st1");

  // Wrong verifier fails; right verifier issues read-scope tokens.
  res = await mod.publicRoutes(req("POST", "/oauth/token", { body: {
    grant_type: "authorization_code", code, code_verifier: "wrong-verifier",
    client_id: client.client_id, redirect_uri: "https://agent.example/callback" } }),
    env, urlOf("/oauth/token"), segOf("/oauth/token"));
  assert.equal(res.status, 400);
  res = await mod.publicRoutes(req("POST", "/oauth/token", { body: {
    grant_type: "authorization_code", code, code_verifier: verifier,
    client_id: client.client_id, redirect_uri: "https://agent.example/callback" } }),
    env, urlOf("/oauth/token"), segOf("/oauth/token"));
  assert.equal(res.status, 200);
  const tokens = await res.json();
  assert.equal(tokens.scope, "read");
  assert.ok(tokens.access_token.startsWith("wmb_mcp_"));

  // Read-scope OAuth token: read tool ok, write tool denied.
  let { body } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "list_campaigns", arguments: {} } },
    { authorization: "Bearer " + tokens.access_token });
  assert.equal(body.result.isError, false);
  ({ body } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "delete_campaign", arguments: { id: "camp1" } } },
    { authorization: "Bearer " + tokens.access_token }));
  assert.equal(body.result.isError, true);

  // Connected agents list + revoke, then token stops working.
  res = await mod.routes(req("GET", "/api/developer/connected-agents"),
    env, urlOf("/api/developer/connected-agents"), segOf("/api/developer/connected-agents"), fullAuth);
  const agents = await dataOf(res);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].status, "active");
  res = await mod.routes(req("DELETE", "/api/developer/connected-agents/" + agents[0].id),
    env, urlOf("/api/developer/connected-agents/" + agents[0].id),
    segOf("/api/developer/connected-agents/" + agents[0].id), fullAuth);
  assert.equal(res.status, 200);
  const { res: after } = await mcpCall(mod, env, { jsonrpc: "2.0", id: 3, method: "tools/list" },
    { authorization: "Bearer " + tokens.access_token });
  assert.equal(after.status, 401);

  // Refresh rotation on a fresh token pair.
  const res2 = await mod.publicRoutes(req("POST", "/oauth/authorize/approve", {
    headers: { authorization: "Bearer session-token" },
    body: { client_id: client.client_id, redirect_uri: "https://agent.example/callback",
      code_challenge: challenge, scope: "full" } }),
    env, urlOf("/oauth/authorize/approve"), segOf("/oauth/authorize/approve"));
  const code2 = new URL((await res2.json()).redirect_url).searchParams.get("code");
  const tok2 = await (await mod.publicRoutes(req("POST", "/oauth/token", { body: {
    grant_type: "authorization_code", code: code2, code_verifier: verifier,
    client_id: client.client_id } }), env, urlOf("/oauth/token"), segOf("/oauth/token"))).json();
  assert.equal(tok2.scope, "full");
  const refreshed = await mod.publicRoutes(req("POST", "/oauth/token", { body: {
    grant_type: "refresh_token", refresh_token: tok2.refresh_token, client_id: client.client_id } }),
    env, urlOf("/oauth/token"), segOf("/oauth/token"));
  assert.equal(refreshed.status, 200);
  const reused = await mod.publicRoutes(req("POST", "/oauth/token", { body: {
    grant_type: "refresh_token", refresh_token: tok2.refresh_token, client_id: client.client_id } }),
    env, urlOf("/oauth/token"), segOf("/oauth/token"));
  assert.equal(reused.status, 400, "rotated refresh token must not replay");
});

// ---------------------------------------------------------------- S28 ----
test("connectors: registry order, gates, encrypted token, mocked contracts", async () => {
  assert.equal(CONNECTORS.length, 22);
  assert.deepEqual(CONNECTORS.filter((c) => c.category === "ai").map((c) => c.id),
    ["openai", "anthropic", "gemini", "deepseek"], "BYO AI key connectors");
  assert.deepEqual(CONNECTORS.slice(0, 4).map((c) => c.id),
    ["gohighlevel", "calendly", "google-sheets", "clay"]);
  assert.ok(VIDEO_MERGE_FIELDS.some((f) => f.field === "sendspark_video_url"));
  assert.ok(VIDEO_MERGE_FIELDS.some((f) => f.field === "pitchlane_video_url"));
  assert.deepEqual(applyFieldMapping({ email: "a@b.com", first_name: "Ada" }, { email: "Email", first_name: "FirstName" }),
    { Email: "a@b.com", FirstName: "Ada" });

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers,
      body: init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, json: async () => ({ id: "remote-1" }), text: async () => "{}" };
  };
  const { deps, env } = makeDeps({ fetchFn: mockFetch });
  await setupDb(deps, env);
  const mod = createIntegrations2(deps);

  // Not connected -> honest gate, no provider call.
  let res = await mod.routes(req("POST", "/api/integrations2/gohighlevel/test", { body: {} }),
    env, urlOf("/api/integrations2/gohighlevel/test"), segOf("/api/integrations2/gohighlevel/test"), fullAuth);
  assert.equal(res.status, 503);
  assert.equal(calls.length, 0);

  // Configure: token encrypted at rest, never returned.
  res = await mod.routes(req("PUT", "/api/integrations2/gohighlevel", {
    body: { token: "ghl-token-123", config: { location_id: "loc-9" } } }),
    env, urlOf("/api/integrations2/gohighlevel"), segOf("/api/integrations2/gohighlevel"), fullAuth);
  assert.equal(res.status, 200);
  const presented = await dataOf(res);
  assert.equal(presented.has_token, true);
  assert.ok(!JSON.stringify(presented).includes("ghl-token-123"));
  const stored = await deps.one(env, `SELECT token_encrypted FROM integrations WHERE provider='gohighlevel'`);
  assert.ok(stored.token_encrypted.startsWith("enc:"));
  assert.ok(!stored.token_encrypted.includes("ghl-token-123"));

  res = await mod.routes(req("POST", "/api/integrations2/gohighlevel/test", { body: {} }),
    env, urlOf("/api/integrations2/gohighlevel/test"), segOf("/api/integrations2/gohighlevel/test"), fullAuth);
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, "https://services.leadconnectorhq.com/locations/loc-9");
  assert.equal(calls[0].headers.authorization, "Bearer ghl-token-123");
  assert.equal(calls[0].headers.Version, "2021-07-28");

  // Action with field mapping.
  res = await mod.routes(req("POST", "/api/integrations2/gohighlevel/action", {
    body: { action: "create_contact", contact: { email: "ada@acme.com", first_name: "Ada" } } }),
    env, urlOf("/api/integrations2/gohighlevel/action"), segOf("/api/integrations2/gohighlevel/action"), fullAuth);
  assert.equal(res.status, 200);
  assert.equal(calls[1].body.email, "ada@acme.com");

  // One mocked contract per connector family.
  const families = [
    ["calendly", { token: "cal-token" }, "test", "https://api.calendly.com/users/me"],
    ["google-sheets", { token: "gs-token", config: { spreadsheet_id: "sheet-1", sheet_name: "Leads" } }, "sync", null],
    ["clay", { config: { webhook_url: "https://clay.example/hook" } }, "sync", "https://clay.example/hook"],
    ["salesforce", { token: "sf-token", config: { instance_url: "https://acme.my.salesforce.com" } }, "test", null],
    ["heyreach", { token: "hr-token", config: { campaign_id: "42" } }, "test", "https://api.heyreach.io/api/public/auth/CheckApiKey"],
    ["notion", { token: "notion-token", config: { database_id: "db-1" } }, "test", "https://api.notion.com/v1/users/me"],
    ["sendspark", { token: "ss-token" }, "test", null],
  ];
  for (const [provider, cfg, op, expectedUrl] of families) {
    res = await mod.routes(req("PUT", "/api/integrations2/" + provider, { body: cfg }),
      env, urlOf("/api/integrations2/" + provider), segOf("/api/integrations2/" + provider), fullAuth);
    assert.equal(res.status, 200, provider + " configure");
    const before = calls.length;
    res = await mod.routes(req("POST", `/api/integrations2/${provider}/${op}`, { body: {} }),
      env, urlOf(`/api/integrations2/${provider}/${op}`), segOf(`/api/integrations2/${provider}/${op}`), fullAuth);
    assert.equal(res.status, 200, provider + " " + op);
    assert.ok(calls.length > before, provider + " must call provider");
    if (expectedUrl) assert.equal(calls[calls.length - 1].url, expectedUrl);
  }
  // HeyReach uses its API-key header, not Bearer.
  const hey = calls.find((c) => c.url.includes("heyreach"));
  assert.equal(hey.headers["X-API-KEY"], "hr-token");
  // Sheets sync sends row values.
  const sheets = calls.find((c) => c.url.includes("sheets.googleapis.com"));
  assert.ok(Array.isArray(sheets.body.values));

  // Field mapping round-trip, status, unknown provider/action, disconnect.
  res = await mod.routes(req("PUT", "/api/integrations2/attio/field-mapping",
    { body: { field_mapping: { email: "email_addresses" } } }),
    env, urlOf("/api/integrations2/attio/field-mapping"), segOf("/api/integrations2/attio/field-mapping"), fullAuth);
  assert.equal(res.status, 200);
  res = await mod.routes(req("GET", "/api/integrations2/gohighlevel/status"),
    env, urlOf("/api/integrations2/gohighlevel/status"), segOf("/api/integrations2/gohighlevel/status"), fullAuth);
  assert.equal((await dataOf(res)).has_token, true);
  res = await mod.routes(req("GET", "/api/integrations2/nope"),
    env, urlOf("/api/integrations2/nope"), segOf("/api/integrations2/nope"), fullAuth);
  assert.equal(res.status, 404);
  res = await mod.routes(req("POST", "/api/integrations2/gohighlevel/action", { body: { action: "nope" } }),
    env, urlOf("/api/integrations2/gohighlevel/action"), segOf("/api/integrations2/gohighlevel/action"), fullAuth);
  assert.equal(res.status, 400);
  res = await mod.routes(req("DELETE", "/api/integrations2/gohighlevel"),
    env, urlOf("/api/integrations2/gohighlevel"), segOf("/api/integrations2/gohighlevel"), fullAuth);
  assert.equal((await dataOf(res)).disconnected, true);
  // Developers UI section is present and registers once.
  assert.match(mod.ui, /registerSection\("developers", "Developers"/);
  assert.match(mod.ui, /Connected agents/);
  assert.match(mod.ui, /Integrations/);
});

// ---------------------------------------------------------------- S27 ----
test("sdk + cli with mocked fetch", async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers,
      body: init.body ? JSON.parse(init.body) : null });
    if (url.includes("/api/campaigns") && init.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [{ id: "camp1", name: "Q1" }] }) };
    }
    if (url.includes("fail")) {
      return { ok: false, status: 422, json: async () => ({ ok: false, error: "Nope" }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { done: true } }) };
  };
  const client = new WarmblyClient({ apiKey: "sdk-key", baseUrl: "https://warmbly.test", fetchFn: mockFetch });
  const campaigns = await client.campaigns.list({ limit: 5 });
  assert.equal(campaigns[0].id, "camp1");
  assert.equal(calls[0].headers["x-api-key"], "sdk-key");
  assert.ok(calls[0].url.includes("limit=5"));
  await client.campaigns.launch("camp1");
  assert.equal(calls[1].url, "https://warmbly.test/api/campaigns/camp1/launch");
  await client.send({ to: "a@b.com", subject: "Hi", body: "x" });
  assert.equal(calls[2].url, "https://warmbly.test/api/send");
  await assert.rejects(() => client.request("GET", "/api/fail"),
    (e) => e instanceof WarmblyError && e.status === 422);

  const out = [];
  const code = await cliRun(["campaigns", "list", "--limit", "2"], {
    env: { WARMBLY_API_KEY: "cli-key", WARMBLY_BASE_URL: "https://warmbly.test" },
    fetchFn: mockFetch, stdout: (s) => out.push(s), stderr: () => {},
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out[0])[0].id, "camp1");
  const errOut = [];
  const code2 = await cliRun(["campaigns", "list"], {
    env: {}, fetchFn: mockFetch, stdout: () => {}, stderr: (s) => errOut.push(s),
  });
  assert.equal(code2, 2);
  assert.match(errOut[0], /WARMBLY_API_KEY/);
});
