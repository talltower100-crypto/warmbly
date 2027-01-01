// Local integration harness: runs the real Worker fetch/queue/cron handlers
// against an in-memory SQLite D1 stand-in, fake KV, fake Workers AI and a
// fake Durable Object namespace. No network, no real email.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { WorkspaceRoom } from "../src/index.js";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  function prepare(sql) {
    let binds = [];
    const stmt = {
      bind(...args) { binds = args.map(norm); return stmt; },
      async all() { return { results: db.prepare(sql).all(...binds) }; },
      async first() { return db.prepare(sql).get(...binds) ?? null; },
      async run() {
        const info = db.prepare(sql).run(...binds);
        return { meta: { changes: Number(info.changes) } };
      },
    };
    return stmt;
  }
  return { prepare, async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; }, _db: db };
}
function fakeKV() {
  const map = new Map();
  return {
    _map: map,
    async put(key, value) { map.set(key, value instanceof Uint8Array ? value : new Uint8Array(value)); },
    async get(key, opts) {
      const v = map.get(key);
      if (!v) return null;
      if (opts?.type === "arrayBuffer") return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
      if (opts?.type === "json") return JSON.parse(new TextDecoder().decode(v));
      return new TextDecoder().decode(v);
    },
    async delete(key) { map.delete(key); },
    async list({ prefix = "" } = {}) {
      return { keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
  };
}
function fakeAI() {
  return {
    async run(model, input) {
      const prompt = (input.messages || []).map((m) => m.content).join("\n").toLowerCase();
      if (prompt.includes("classif")) return { response: '{"classification":"interested","confidence":0.9}' };
      if (prompt.includes("subject")) return { response: "Quick idea for your team\nWorth a look?\nTwo minutes on growth" };
      if (prompt.includes("sequence") || prompt.includes("steps")) {
        return { response: JSON.stringify([
          { subject: "Idea for {{company}}", body: "Hi {{first_name}}, quick idea.", delay_days: 0 },
          { subject: "Re: idea", body: "Floating this back up.", delay_days: 3 },
        ]) };
      }
      return { response: JSON.stringify({ subject: "Checking in", turns: [
        "Hi, hope your week is going well. How did the project land?",
        "Thanks for asking, it went smoothly. How about on your side?",
        "All good here, wrapping up a few things before Friday.",
        "Sounds good. Let us catch up properly next week.",
        "Perfect, I will send over a couple of times.",
        "Great, talk soon.",
      ] }) };
    },
  };
}
function fakeRooms() {
  const rooms = new Map();
  return {
    idFromName(name) { return name; },
    get(id) {
      if (!rooms.has(id)) {
        const sockets = [];
        const ctx = { acceptWebSocket(ws) { sockets.push(ws); }, getWebSockets() { return sockets; } };
        rooms.set(id, { room: new WorkspaceRoom(ctx, {}), sockets });
      }
      const entry = rooms.get(id);
      return { fetch: (req) => entry.room.fetch(req), _entry: entry };
    },
    _rooms: rooms,
  };
}
function makeEnv() {
  const jobs = [];
  return {
    DB: fakeD1(), BODIES: fakeKV(), AI: fakeAI(), ROOMS: fakeRooms(),
    JOBS: { async send(m) { jobs.push(m); } }, _jobs: jobs,
    SESSION_SECRET: "test-session-secret-0123456789abcdef",
    SETUP_TOKEN: "test-setup-token",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    APP_NAME: "Warmbly", TRANSPORT: "live", APP_URL: "https://warmbly.example.test",
    AI_MODEL: "@cf/ibm-granite/granite-4.0-h-micro",
  };
}
async function call(env, method, path, { token, body, headers } = {}) {
  const res = await worker.fetch(new Request("https://warmbly.example.test" + path, {
    method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}), ...(headers || {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, {});
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, json: parsed, data: parsed?.data, text, headers: res.headers };
}

const suffix = Date.now().toString(36);
test("p0 integration: representative endpoints every milestone, no 500s", async () => {
  const env = makeEnv();
  const a = await call(env, "POST", "/api/auth/signup", { body: { email: `p0-${suffix}@example.com`, password: "password-p0-123", name: "P0 Owner", org_name: "P0 Org" } });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const token = a.data.token;
  const ui = await call(env, "GET", "/");
  assert.equal(ui.status, 200);
  assert.ok(ui.text.includes("registerSection"), "p0 UI snippets injected");
  const gets = [
    "/api/authenticate", "/api/openapi.json", "/api/credits", "/api/webhooks-v2/events",
    "/api/security/login-activity", "/api/audit-logs", "/api/tags", "/api/custom-variables",
    "/api/leads", "/api/labels", "/api/campaigns/bulk", "/api/mailboxes/bulk",
    "/api/deliverability/vitals", "/api/tracking-domains", "/api/blocklist",
    "/api/placement/tests", "/api/verify/tasks", "/api/inbox2/threads", "/api/reply-agent/rules",
    "/api/notifications", "/api/copilot/kb", "/api/prospects/lists", "/api/analytics/overview",
    "/api/clients", "/api/branding", "/api/workspaces/groups", "/api/developer/endpoint-count",
    "/api/integrations2", "/api/jobs", "/api/failed-sends",
  ];
  const bad = [];
  for (const path of gets) {
    const r = await call(env, "GET", path, { token });
    if (r.status >= 500) bad.push(path + " -> " + r.status + " " + r.text.slice(0, 160));
  }
  assert.deepEqual(bad, []);
  const llms = await call(env, "GET", "/llms.txt");
  assert.ok(llms.status < 500, "llms " + llms.status);
  const manifest = await call(env, "GET", "/manifest.webmanifest");
  assert.ok(manifest.status < 500, "manifest " + manifest.status);
  const mcp = await call(env, "POST", "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
  assert.ok(mcp.status < 500, "mcp " + mcp.status + " " + mcp.text.slice(0, 200));
  const render = await call(env, "POST", "/api/copy/render", { token, body: { template: "Hi {{first_name|there}} {a|b}", context: { first_name: "Sam" } } });
  assert.ok(render.status < 500, "render " + render.status + " " + render.text.slice(0, 200));
  const quality = await call(env, "POST", "/api/copy/quality-score", { token, body: { subject: "Quick idea", body: "Hi Sam, worth a look?" } });
  assert.ok(quality.status < 500, "quality " + quality.status);
  await worker.scheduled({}, env, {});
  await worker.queue({ messages: [{ body: { type: "unknown_p0" }, ack() {}, retry() {} }] }, env, {});
});

test("ui gate: no raw code in visible dashboard text", async () => {
  const env = makeEnv();
  const ui = await call(env, "GET", "/");
  assert.equal(ui.status, 200);
  const opens = (ui.text.match(/<script[\s>]/g) || []).length;
  const closes = (ui.text.match(/<\/script>/g) || []).length;
  assert.equal(opens, closes, "script tags balanced");
  const visible = ui.text.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
  for (const re of [/function\s*\(/, /window\./, /\+\s*esc\(/, /\+\s*table\(/, /registerSection/, /\[object Object\]/]) {
    assert.ok(!re.test(visible), "visible code fragment " + re);
  }
});
