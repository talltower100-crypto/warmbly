// Profile picture + workspace switcher QA: avatar upload/change/remove with
// validation and a stable URL, multi-workspace membership with strict data
// isolation across switches, rename permissions, client-role restrictions,
// persisted active workspace, and immediate revocation on member removal.
// Runs the real Worker against in-memory D1/KV stand-ins; no network.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { UI_HTML } from "../src/ui.js";
import { validateAvatarUpload, validateWorkspaceName, initialsFor, MAX_AVATAR_BYTES } from "../src/account.js";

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
  const meta = new Map();
  return {
    _map: map,
    async put(key, value, opts) {
      map.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
      if (opts?.metadata) meta.set(key, opts.metadata);
    },
    async get(key, opts) {
      const v = map.get(key);
      if (!v) return null;
      if (opts?.type === "arrayBuffer") return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
      return new TextDecoder().decode(v);
    },
    async getWithMetadata(key, opts) {
      const value = await this.get(key, opts);
      return { value, metadata: meta.get(key) || null };
    },
    async delete(key) { map.delete(key); meta.delete(key); },
    async list({ prefix = "" } = {}) {
      return { keys: [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
  };
}
function makeEnv() {
  return {
    DB: fakeD1(), BODIES: fakeKV(),
    AI: { async run() { return { response: "{}" }; } },
    ROOMS: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("ok") }) },
    JOBS: { async send() {} },
    SESSION_SECRET: "test-session-secret-profile",
    SETUP_TOKEN: "test-setup-token",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    APP_NAME: "Warmbly", TRANSPORT: "live", APP_URL: "https://warmbly.example.test",
  };
}
async function call(env, method, path, { token, body, form, headers } = {}) {
  const init = { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(headers || {}) } };
  if (form) init.body = form;
  else if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await worker.fetch(new Request("https://warmbly.example.test" + path, init), env, {});
  const buf = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder().decode(buf);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, json: parsed, data: parsed?.data, text, bytes: buf, headers: res.headers };
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82, 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 2, 3, 4, 5]);
const suffix = Date.now().toString(36);
// One env per process: the Worker's migration runs once per isolate, as in
// production where the database persists across requests.
const sharedEnv = makeEnv();

test("avatar + workspace name validation units", () => {
  assert.equal(validateAvatarUpload(PNG, "image/png").ok, true);
  assert.equal(validateAvatarUpload(JPEG, "image/jpg").contentType, "image/jpeg");
  assert.equal(validateAvatarUpload(new TextEncoder().encode("<svg onload=alert(1)>"), "image/svg+xml").status, 415);
  assert.equal(validateAvatarUpload(new TextEncoder().encode("not an image at all"), "image/png").status, 415);
  assert.equal(validateAvatarUpload(JPEG, "image/png").status, 415);
  const big = new Uint8Array(MAX_AVATAR_BYTES + 1);
  big.set(PNG);
  assert.equal(validateAvatarUpload(big, "image/png").status, 413);
  assert.equal(validateAvatarUpload(new Uint8Array(), "image/png").status, 400);
  assert.equal(validateWorkspaceName("  Acme   Growth ").name, "Acme Growth");
  assert.equal(validateWorkspaceName("").ok, false);
  assert.equal(validateWorkspaceName("!!!").ok, false);
  assert.equal(validateWorkspaceName("x".repeat(81)).ok, false);
  assert.equal(initialsFor("Aidan Sowa", "a@x.test"), "AS");
  assert.equal(initialsFor("", "ada.lovelace@x.test"), "AL");
  assert.equal(initialsFor("", ""), "W");
});

test("profile picture lifecycle + workspace switcher isolation", async () => {
  const env = sharedEnv;
  const a = await call(env, "POST", "/api/auth/signup", { body: {
    email: "ada-" + suffix + "@example.com", password: "password-a-123", name: "Ada Lovelace", org_name: "Org A" } });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const b = await call(env, "POST", "/api/auth/signup", { body: {
    email: "bob-" + suffix + "@example.com", password: "password-b-123", name: "Bob Builder", org_name: "Org B" } });
  assert.equal(b.status, 201, JSON.stringify(b.json));
  let tokenA = a.data.token;
  const tokenB = b.data.token;
  const orgA = a.data.user.org_id;
  const orgB = b.data.user.org_id;
  assert.equal(a.data.user.initials, "AL");
  assert.equal(a.data.user.avatar_url, null);

  // --- Avatar: initials fallback, upload, stable URL, change, remove ---
  const profile0 = await call(env, "GET", "/api/profile", { token: tokenA });
  assert.equal(profile0.data.has_avatar, false);
  assert.equal(profile0.data.initials, "AL");
  const noAvatar = await call(env, "GET", "/api/users/" + a.data.user.id + "/avatar");
  assert.equal(noAvatar.status, 404);

  const form = new FormData();
  form.append("file", new Blob([PNG], { type: "image/png" }), "ada.png");
  const uploaded = await call(env, "POST", "/api/profile/avatar", { token: tokenA, form });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json));
  assert.equal(uploaded.data.has_avatar, true);
  assert.match(uploaded.data.avatar_url, new RegExp("^/api/users/" + a.data.user.id + "/avatar\\?v=[0-9a-f]{12}$"));
  assert.ok([...env.BODIES._map.keys()].some((k) => k === "avatar/" + a.data.user.id + "/profile"),
    "avatar bytes in KV blob storage");

  const served = await call(env, "GET", uploaded.data.avatar_url);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.deepEqual([...served.bytes], [...PNG]);
  assert.ok(served.headers.get("etag"));
  const head = await call(env, "HEAD", "/api/users/" + a.data.user.id + "/avatar");
  assert.equal(head.status, 200);
  assert.equal(head.bytes.length, 0);

  // Top bar / me and member lists carry the picture.
  const me = await call(env, "GET", "/api/auth/me", { token: tokenA });
  assert.equal(me.data.avatar_url, uploaded.data.avatar_url);
  assert.equal(me.data.org_name, "Org A");
  const membersA = await call(env, "GET", "/api/members", { token: tokenA });
  assert.equal(membersA.data[0].avatar_url, uploaded.data.avatar_url);
  assert.equal(membersA.data[0].initials, "AL");
  assert.equal(membersA.data[0].is_current_user, true);

  // Change via JSON base64, then validation failures keep the old picture.
  const changed = await call(env, "POST", "/api/profile/avatar", { token: tokenA, body: {
    content_type: "image/jpeg", content_base64: Buffer.from(JPEG).toString("base64") } });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  assert.notEqual(changed.data.avatar_url, uploaded.data.avatar_url);
  const servedJpeg = await call(env, "GET", changed.data.avatar_url);
  assert.equal(servedJpeg.headers.get("content-type"), "image/jpeg");

  const badForm = new FormData();
  badForm.append("file", new Blob(["hello"], { type: "image/png" }), "fake.png");
  assert.equal((await call(env, "POST", "/api/profile/avatar", { token: tokenA, form: badForm })).status, 415);
  const svgForm = new FormData();
  svgForm.append("file", new Blob(["<svg xmlns='http://www.w3.org/2000/svg'></svg>"], { type: "image/svg+xml" }), "x.svg");
  assert.equal((await call(env, "POST", "/api/profile/avatar", { token: tokenA, form: svgForm })).status, 415);
  const big = new Uint8Array(MAX_AVATAR_BYTES + 1);
  big.set(PNG);
  const bigForm = new FormData();
  bigForm.append("file", new Blob([big], { type: "image/png" }), "big.png");
  assert.equal((await call(env, "POST", "/api/profile/avatar", { token: tokenA, form: bigForm })).status, 413);
  assert.equal((await call(env, "POST", "/api/profile/avatar", { body: {} })).status, 401);
  const stillThere = await call(env, "GET", "/api/profile", { token: tokenA });
  assert.equal(stillThere.data.avatar_url, changed.data.avatar_url);

  // --- Create a second workspace (named at creation) and switch into it ---
  const badCreate = await call(env, "POST", "/api/me/workspaces", { token: tokenA, body: { name: "  " } });
  assert.equal(badCreate.status, 400);
  const created = await call(env, "POST", "/api/me/workspaces", { token: tokenA, body: { name: "Second Co" } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const orgSecond = created.data.workspace_id;
  assert.equal(created.data.workspace.name, "Second Co");
  assert.equal(created.data.workspace.role, "owner");
  assert.equal(created.data.workspace.current, true);
  assert.ok(created.data.token);
  tokenA = created.data.token;
  const meSecond = await call(env, "GET", "/api/auth/me", { token: tokenA });
  assert.equal(meSecond.data.org_id, orgSecond);
  assert.equal(meSecond.data.org_name, "Second Co");
  assert.equal(meSecond.data.avatar_url, changed.data.avatar_url, "picture follows the person");

  // Strict isolation: Second Co starts empty; Org A data is invisible here.
  const contactsSecond0 = await call(env, "GET", "/api/contacts", { token: tokenA });
  assert.equal(contactsSecond0.data.length, 0);
  const mailboxesSecond = await call(env, "GET", "/api/mailboxes", { token: tokenA });
  assert.equal(mailboxesSecond.data.length, 0);
  const contact = await call(env, "POST", "/api/contacts", { token: tokenA, body: {
    email: "only-second-" + suffix + "@prospect.example.com", first_name: "Only" } });
  assert.equal(contact.status, 201, JSON.stringify(contact.json));

  // Switch back: Org A has its seeded contacts, not the Second Co contact.
  const back = await call(env, "POST", "/api/me/workspaces/" + orgA + "/switch", { token: tokenA, body: {} });
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.equal(back.data.current_workspace_id, orgA);
  assert.equal(back.data.workspaces.length, 2);
  assert.equal(back.data.workspaces.find((w) => w.id === orgA).current, true);
  assert.equal(back.data.workspaces.find((w) => w.id === orgSecond).can_switch, true);
  tokenA = back.data.token;
  const contactsA = await call(env, "GET", "/api/contacts", { token: tokenA });
  assert.ok(contactsA.data.length > 0);
  assert.ok(!contactsA.data.some((c) => c.email === contact.data.email), "no cross-workspace leak");
  const statsA = await call(env, "GET", "/api/stats/overview", { token: tokenA });
  assert.ok(statsA.data.counts.contacts >= contactsA.data.length);

  // Persisted: switching to Second Co survives a fresh login.
  const toSecond = await call(env, "POST", "/api/workspaces/" + orgSecond + "/switch", { token: tokenA, body: {} });
  assert.equal(toSecond.status, 200, JSON.stringify(toSecond.json));
  tokenA = toSecond.data.token;
  const relogin = await call(env, "POST", "/api/auth/login", { body: {
    email: "ada-" + suffix + "@example.com", password: "password-a-123" } });
  assert.equal(relogin.status, 200, JSON.stringify(relogin.json));
  assert.equal(relogin.data.user.org_id, orgSecond, "login lands in last active workspace");
  assert.equal(relogin.data.user.org_name, "Second Co");
  tokenA = relogin.data.token;
  const contactsSecond = await call(env, "GET", "/api/contacts", { token: tokenA });
  assert.deepEqual(contactsSecond.data.map((c) => c.email), [contact.data.email]);

  // --- Rename: owner can, validation applies, reflected everywhere ---
  const renamed = await call(env, "PATCH", "/api/me/workspaces/" + orgSecond, { token: tokenA, body: { name: "Second Company" } });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  assert.equal(renamed.data.name, "Second Company");
  const meRenamed = await call(env, "GET", "/api/auth/me", { token: tokenA });
  assert.equal(meRenamed.data.org_name, "Second Company");
  for (const bad of ["", "!!!", "x".repeat(81)]) {
    const res = await call(env, "PATCH", "/api/me/workspaces/" + orgSecond, { token: tokenA, body: { name: bad } });
    assert.equal(res.status, 400, "invalid name rejected: " + JSON.stringify(bad));
  }
  // Foreign workspace: no switch, no rename, not listed.
  const foreignSwitch = await call(env, "POST", "/api/me/workspaces/" + orgB + "/switch", { token: tokenA, body: {} });
  assert.equal(foreignSwitch.status, 403);
  const foreignRename = await call(env, "PATCH", "/api/me/workspaces/" + orgB, { token: tokenA, body: { name: "Hijacked" } });
  assert.equal(foreignRename.status, 403);
  const listA = await call(env, "GET", "/api/me/workspaces", { token: tokenA });
  assert.ok(!listA.data.workspaces.some((w) => w.id === orgB));
  const orgBName = env.DB._db.prepare("SELECT name FROM organizations WHERE id=?").get(orgB).name;
  assert.equal(orgBName, "Org B");

  // --- Invite an existing account into Org B as member ---
  const invite = await call(env, "POST", "/api/members/invite", { token: tokenB, body: {
    email: "ada-" + suffix + "@example.com", role: "member" } });
  assert.equal(invite.status, 201, JSON.stringify(invite.json));
  assert.equal(invite.data.invite.existing_account, true);
  const wrongPw = await call(env, "POST", "/api/auth/accept-invite", { body: {
    token: invite.data.invite.token, email: "ada-" + suffix + "@example.com", password: "wrong-password" } });
  assert.equal(wrongPw.status, 401);
  const accepted = await call(env, "POST", "/api/auth/accept-invite", { body: {
    token: invite.data.invite.token, email: "ada-" + suffix + "@example.com", password: "password-a-123" } });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  assert.equal(accepted.data.joined_existing_account, true);
  assert.equal(accepted.data.user.org_id, orgB);
  assert.equal(accepted.data.user.role, "member");
  const tokenAinB = accepted.data.token;
  const listInB = await call(env, "GET", "/api/me/workspaces", { token: tokenAinB });
  assert.equal(listInB.data.workspaces.length, 3);
  assert.equal(listInB.data.workspaces.find((w) => w.id === orgB).role, "member");
  assert.equal(listInB.data.workspaces.find((w) => w.id === orgB).can_rename, false);
  // Member cannot rename; data in Org B is Org B's only.
  const memberRename = await call(env, "PATCH", "/api/me/workspaces/" + orgB, { token: tokenAinB, body: { name: "Nope" } });
  assert.equal(memberRename.status, 403);
  const contactsB = await call(env, "GET", "/api/contacts", { token: tokenAinB });
  assert.ok(!contactsB.data.some((c) => c.email === contact.data.email));
  const membersB = await call(env, "GET", "/api/members", { token: tokenB });
  const adaInB = membersB.data.find((m) => m.email === "ada-" + suffix + "@example.com");
  assert.ok(adaInB, "existing account appears in member list");
  assert.equal(adaInB.role, "member");
  assert.equal(adaInB.avatar_url, changed.data.avatar_url);
  const reinvite = await call(env, "POST", "/api/members/invite", { token: tokenB, body: {
    email: "ada-" + suffix + "@example.com", role: "admin" } });
  assert.equal(reinvite.status, 409);

  // API keys cannot switch workspaces or change the profile picture.
  const rawKey = "wmb_testkey_" + suffix;
  const keyHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawKey)))]
    .map((x) => x.toString(16).padStart(2, "0")).join("");
  env.DB._db.prepare(`INSERT INTO api_keys (id, org_id, user_id, name, key_prefix, key_hash, created_at)
    VALUES (?,?,?,?,?,?,?)`).run("key-" + suffix, orgA, a.data.user.id, "QA key", rawKey.slice(0, 12),
    keyHash, new Date().toISOString());
  assert.equal((await call(env, "POST", "/api/me/workspaces/" + orgSecond + "/switch",
    { token: rawKey, body: {} })).status, 403);
  assert.equal((await call(env, "DELETE", "/api/profile/avatar", { token: rawKey })).status, 403);

  // Removal revokes access immediately, even for an already-issued token.
  const removed = await call(env, "DELETE", "/api/members/" + a.data.user.id, { token: tokenB });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal((await call(env, "GET", "/api/auth/me", { token: tokenAinB })).status, 401);
  const listAfterRemoval = await call(env, "GET", "/api/me/workspaces", { token: tokenA });
  assert.ok(!listAfterRemoval.data.workspaces.some((w) => w.id === orgB));

  // Avatar removal returns to initials; stable URL then 404s.
  const avatarRemoved = await call(env, "DELETE", "/api/profile/avatar", { token: tokenA });
  assert.equal(avatarRemoved.status, 200);
  assert.equal(avatarRemoved.data.has_avatar, false);
  assert.equal(avatarRemoved.data.avatar_url, null);
  assert.equal(avatarRemoved.data.initials, "AL");
  assert.equal((await call(env, "GET", "/api/users/" + a.data.user.id + "/avatar")).status, 404);
  assert.ok(![...env.BODIES._map.keys()].some((k) => k.startsWith("avatar/" + a.data.user.id)),
    "avatar blob deleted from KV");
});

test("client role: own workspace only, no switch/create/rename, avatar allowed", async () => {
  const env = sharedEnv;
  const agency = await call(env, "POST", "/api/auth/signup", { body: {
    email: "agency-" + suffix + "@example.com", password: "password-ag-123", name: "Agency Owner", org_name: "Agency" } });
  assert.equal(agency.status, 201, JSON.stringify(agency.json));
  const token = agency.data.token;
  const client = await call(env, "POST", "/api/clients", { token, body: {
    name: "Client Co", email: "client-" + suffix + "@example.com", create_workspace: true, permission_level: "full" } });
  assert.equal(client.status, 201, JSON.stringify(client.json));
  const clientOrg = client.data.workspace_org_id;
  assert.ok(clientOrg);
  // Agency owner can switch into the provisioned client workspace.
  const agencyList = await call(env, "GET", "/api/me/workspaces", { token });
  const clientWs = agencyList.data.workspaces.find((w) => w.id === clientOrg);
  assert.ok(clientWs, "client workspace listed for agency owner");
  assert.equal(clientWs.role, "owner");
  assert.equal(clientWs.can_rename, true);

  const invite = await call(env, "POST", "/api/clients/" + client.data.id + "/invite", { token, body: {
    email: "client-" + suffix + "@example.com" } });
  assert.equal(invite.status, 201, JSON.stringify(invite.json));
  const accepted = await call(env, "POST", "/api/clients/invite/accept", { body: {
    token: invite.data.invite_token, email: "client-" + suffix + "@example.com",
    password: "password-cl-123", name: "Client Person" } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const clientToken = accepted.data.token;
  assert.ok(clientToken);
  const me = await call(env, "GET", "/api/auth/me", { token: clientToken });
  assert.equal(me.data.role, "client");
  assert.equal(me.data.org_id, clientOrg);

  const list = await call(env, "GET", "/api/me/workspaces", { token: clientToken });
  assert.equal(list.data.workspaces.length, 1);
  assert.equal(list.data.workspaces[0].id, clientOrg);
  assert.equal(list.data.can_create, false);
  assert.equal(list.data.workspaces[0].can_switch, false);
  assert.equal(list.data.workspaces[0].can_rename, false);
  assert.equal((await call(env, "POST", "/api/me/workspaces/" + agency.data.user.org_id + "/switch",
    { token: clientToken, body: {} })).status, 403);
  assert.equal((await call(env, "POST", "/api/me/workspaces",
    { token: clientToken, body: { name: "Client Escape" } })).status, 403);
  assert.equal((await call(env, "PATCH", "/api/me/workspaces/" + clientOrg,
    { token: clientToken, body: { name: "Renamed By Client" } })).status, 403);

  const form = new FormData();
  form.append("file", new Blob([PNG], { type: "image/png" }), "client.png");
  const uploaded = await call(env, "POST", "/api/profile/avatar", { token: clientToken, form });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json));
  assert.equal(uploaded.data.has_avatar, true);
});

test("UI: top-bar switcher, avatar with initials fallback, profile upload", () => {
  for (const marker of [
    "toggleWorkspaceMenu", "switchWorkspace", "createWorkspacePrompt", "avatarHtml",
    "uploadAvatar", "removeAvatar", "/api/me/workspaces", "/api/profile/avatar",
    "New workspace", "Remove picture", "Switch workspace", "ws-switch-btn",
    "esc(wsName)", "image/png,image/jpeg,image/gif,image/webp",
  ]) {
    assert.ok(UI_HTML.includes(marker), "UI marker " + marker);
  }
  assert.ok(UI_HTML.includes("split(/\\s+/)"), "initials regex survives template literal");
  assert.ok(!UI_HTML.includes('title="Workspaces">My Workspace'),
    "top bar no longer hard-codes My Workspace");
});
