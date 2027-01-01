// Warmbly account core: profile pictures + multi-workspace membership.
//
// A user row keeps its original home workspace (users.org_id / users.role)
// for backwards compatibility, and workspace_memberships adds every other
// workspace the same login can open, each with its own role. The session
// token carries the active org_id; authenticate() re-checks membership on
// every request, so switching is just issuing a token scoped to another
// workspace the user already belongs to, and revoking a membership takes
// effect immediately. Agency-owned / grouped workspaces (organizations.
// agency_org_id, workspace_groups) stay reachable for agency owners/admins
// exactly as the impersonation flow allowed, now through the same switcher.
//
// Avatars live in blob storage (KV today, R2 when bound) under
// avatar/<user_id>/profile and are served from the stable public URL
// /api/users/<user_id>/avatar (versioned with ?v=<hash> for cache busting).
// Only PNG/JPEG/GIF/WebP up to 2 MiB are accepted, verified by magic bytes
// rather than the declared type; SVG is rejected (script-bearing format).
import { blobBackend, blobKey, putBlob, getBlob, deleteBlob } from "./blobs.js";

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
export const AVATAR_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const ROLE_RANK = { client: 1, member: 2, admin: 3, owner: 4 };

export const ACCOUNT_TABLES = [
  `CREATE TABLE IF NOT EXISTS workspace_memberships (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, org_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(user_id, org_id))`,
  `CREATE INDEX IF NOT EXISTS idx_memberships_user ON workspace_memberships(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_memberships_org ON workspace_memberships(org_id)`,
];
export const ACCOUNT_COLUMNS = {
  users: [["avatar_key", "TEXT"], ["avatar_content_type", "TEXT"], ["avatar_hash", "TEXT"],
    ["avatar_size", "INTEGER"], ["avatar_updated_at", "TEXT"], ["active_org_id", "TEXT"]],
};

export async function migrateAccount(env, deps) {
  for (const sql of ACCOUNT_TABLES) await deps.run(env, sql);
  for (const [table, cols] of Object.entries(ACCOUNT_COLUMNS)) {
    const have = new Set((await deps.all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
    for (const [col, type] of cols) {
      if (!have.has(col)) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
  }
  // Backfill: every existing login is a member of its home workspace with
  // its existing role, and that workspace is its persisted active one.
  await deps.run(env, `INSERT OR IGNORE INTO workspace_memberships (id, user_id, org_id, role, created_at, updated_at)
    SELECT lower(hex(randomblob(16))), id, org_id, role, created_at, created_at FROM users`);
  await deps.run(env, `UPDATE users SET active_org_id=org_id WHERE active_org_id IS NULL OR active_org_id=''`);
}

export function initialsFor(name, email) {
  const clean = String(name || "").trim();
  if (clean) {
    const parts = clean.split(/\s+/).filter(Boolean);
    const first = parts[0].slice(0, 1).toUpperCase();
    const second = parts.length > 1 ? parts[parts.length - 1].slice(0, 1).toUpperCase() : "";
    return first + second;
  }
  const local = String(email || "").split("@")[0].replace(/[^a-zA-Z0-9]+/g, " ").trim();
  if (local) return initialsFor(local, "");
  return "W";
}

export function avatarUrlFor(user) {
  if (!user || !user.id || !user.avatar_key) return null;
  const v = user.avatar_hash ? "?v=" + String(user.avatar_hash).slice(0, 12) : "";
  return "/api/users/" + user.id + "/avatar" + v;
}

export function presentProfile(user, org, role) {
  if (!user) return null;
  return {
    id: user.id, email: user.email, name: user.name || null,
    role: role || user.role || "member",
    org_id: org ? org.id : user.org_id,
    org_name: org ? org.name : null,
    home_org_id: user.org_id,
    avatar_url: avatarUrlFor(user),
    has_avatar: !!user.avatar_key,
    initials: initialsFor(user.name, user.email),
  };
}

// Magic-byte sniffing: the declared content type is never trusted alone.
export function sniffAvatarType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 &&
      (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

// -> { ok:true, contentType } | { ok:false, status, error }
export function validateAvatarUpload(bytes, declaredType) {
  if (!bytes || !bytes.length) return { ok: false, status: 400, error: "Choose an image to upload." };
  if (bytes.length > MAX_AVATAR_BYTES)
    return { ok: false, status: 413, error: "Profile pictures can be at most 2 MB. Resize the image and try again." };
  const declared = String(declaredType || "").toLowerCase().split(";")[0].trim();
  if (declared === "image/svg+xml")
    return { ok: false, status: 415, error: "SVG profile pictures are not supported. Use a PNG, JPEG, GIF or WebP image." };
  const sniffed = sniffAvatarType(bytes);
  if (!sniffed)
    return { ok: false, status: 415, error: "That file is not a PNG, JPEG, GIF or WebP image." };
  const normalized = declared === "image/jpg" ? "image/jpeg" : declared;
  if (normalized && AVATAR_TYPES.includes(normalized) && normalized !== sniffed)
    return { ok: false, status: 415, error: "The file contents do not match its declared image type." };
  if (normalized && !AVATAR_TYPES.includes(normalized) && normalized !== "application/octet-stream")
    return { ok: false, status: 415, error: "Profile pictures must be PNG, JPEG, GIF or WebP images." };
  return { ok: true, contentType: sniffed };
}

export function validateWorkspaceName(raw) {
  const name = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
  if (!name) return { ok: false, error: "A workspace name is required." };
  if (name.length > 80) return { ok: false, error: "Workspace names can be at most 80 characters." };
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: "Workspace names cannot contain control characters." };
  if (!/[\p{L}\p{N}]/u.test(name)) return { ok: false, error: "Give the workspace a name with at least one letter or number." };
  return { ok: true, name };
}

export async function ensureMembership(env, deps, userId, orgId, role) {
  if (!userId || !orgId) return;
  const t = deps.nowISO();
  try {
    await deps.run(env, `INSERT INTO workspace_memberships (id, user_id, org_id, role, created_at, updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(user_id, org_id) DO UPDATE SET role=excluded.role, updated_at=excluded.updated_at`,
      deps.uid(), userId, orgId, role || "member", t, t);
  } catch { /* table not migrated in an isolated harness: home-org fallback covers access */ }
}

// Every workspace this login can open, with the strongest role it holds
// there. Sources: explicit memberships, the home workspace fallback, and
// agency-owned / grouped workspaces for agency owners and admins.
export async function listWorkspacesForUser(env, deps, user, currentOrgId) {
  const byId = new Map();
  const add = (org, role, kind) => {
    if (!org || !org.id) return;
    const prev = byId.get(org.id);
    const entry = prev || { id: org.id, name: org.name || "Workspace", created_at: org.created_at || null,
      status: org.status || "active", role: role || "member", kind: kind || "workspace" };
    if ((ROLE_RANK[role] || 0) > (ROLE_RANK[entry.role] || 0)) entry.role = role;
    if (kind === "client" || org.is_client_workspace) entry.kind = "client";
    else if (!prev) entry.kind = kind || "workspace";
    if (org.name) entry.name = org.name;
    if (org.created_at) entry.created_at = org.created_at;
    if (org.status) entry.status = org.status;
    byId.set(org.id, entry);
  };
  let memberships = [];
  try {
    memberships = await deps.all(env,
      `SELECT m.org_id, m.role, o.name, o.created_at, o.status, o.is_client_workspace
       FROM workspace_memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=?`, user.id);
  } catch {
    try {
      memberships = await deps.all(env,
        `SELECT m.org_id, m.role, o.name, o.created_at FROM workspace_memberships m
         JOIN organizations o ON o.id=m.org_id WHERE m.user_id=?`, user.id);
    } catch { memberships = []; }
  }
  for (const m of memberships) add({ id: m.org_id, name: m.name, created_at: m.created_at,
    status: m.status, is_client_workspace: m.is_client_workspace }, m.role, "workspace");
  if (!byId.has(user.org_id)) {
    const home = await deps.one(env, `SELECT id, name, created_at FROM organizations WHERE id=?`, user.org_id).catch(() => null);
    if (home) add(home, user.role || "member", "workspace");
  }
  const adminOrgIds = [...byId.values()]
    .filter((w) => ["owner", "admin"].includes(w.role)).map((w) => w.id);
  if (adminOrgIds.length) {
    const marks = adminOrgIds.map(() => "?").join(",");
    try {
      const owned = await deps.all(env,
        `SELECT id, name, created_at, status, is_client_workspace FROM organizations WHERE agency_org_id IN (${marks})`,
        ...adminOrgIds);
      for (const o of owned) add(o, "owner", o.is_client_workspace ? "client" : "agency");
    } catch { /* agency columns not migrated yet */ }
    try {
      const grouped = await deps.all(env,
        `SELECT o.id, o.name, o.created_at FROM workspace_group_members gm
         JOIN workspace_groups g ON g.id=gm.group_id JOIN organizations o ON o.id=gm.org_id
         WHERE g.owner_org_id IN (${marks})`, ...adminOrgIds);
      for (const o of grouped) add(o, "owner", "group");
    } catch { /* groups not migrated yet */ }
  }
  const list = [...byId.values()].sort((a, b) =>
    String(a.created_at || "").localeCompare(String(b.created_at || "")) || a.name.localeCompare(b.name));
  for (const w of list) {
    w.workspace_id = w.id;
    w.current = w.id === currentOrgId;
    w.is_current = w.current;
    w.can_rename = ["owner", "admin"].includes(w.role);
    w.can_switch = !w.current && !(w.status === "off" && !["owner", "admin"].includes(w.role));
    w.deep_link = "/?workspace=" + encodeURIComponent(w.id) + "&section=dashboard";
  }
  return list;
}

// -> { org:{id,name,...}, role, kind } | null when the login has no access.
export async function resolveWorkspaceAccess(env, deps, user, targetOrgId) {
  if (!user || !targetOrgId) return null;
  // Fast path (runs on every authenticated request): explicit membership
  // or the home workspace. Agency/group derivation is the fallback.
  try {
    const m = await deps.one(env,
      `SELECT m.role, o.id, o.name, o.created_at FROM workspace_memberships m
       JOIN organizations o ON o.id=m.org_id WHERE m.user_id=? AND m.org_id=?`, user.id, targetOrgId);
    if (m) {
      let status = "active";
      try { status = (await deps.one(env, `SELECT status FROM organizations WHERE id=?`, targetOrgId))?.status || "active"; } catch {}
      return { org: { id: m.id, name: m.name, created_at: m.created_at, status }, role: m.role, kind: "workspace" };
    }
  } catch { /* memberships not migrated: home fallback below */ }
  if (user.org_id === targetOrgId) {
    const home = await deps.one(env, `SELECT id, name, created_at FROM organizations WHERE id=?`, targetOrgId).catch(() => null);
    if (home) return { org: { ...home, status: "active" }, role: user.role || "member", kind: "workspace" };
  }
  const list = await listWorkspacesForUser(env, deps, user, targetOrgId);
  const hit = list.find((w) => w.id === targetOrgId);
  if (!hit) return null;
  return { org: hit, role: hit.role, kind: hit.kind };
}

function decodeBase64(text) {
  const clean = String(text || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

export function createAccount(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, signJWT } = deps;

  async function issueToken(env, user, orgId, role) {
    return signJWT({ sub: user.id, org_id: orgId, email: user.email, role,
      exp: Math.floor(Date.now() / 1000) + 7 * 86400 }, env.SESSION_SECRET);
  }
  async function loadUser(env, userId) {
    return one(env, `SELECT * FROM users WHERE id=?`, userId).catch(() => null);
  }
  function sessionOnly(auth) {
    if (!auth || auth.via !== "session" || !auth.user_id)
      return fail("Sign in with your account for this. API keys stay scoped to their own workspace.", 403);
    return null;
  }
  async function profilePayload(env, auth) {
    const user = await loadUser(env, auth.user_id);
    if (!user) return null;
    const org = await one(env, `SELECT id, name FROM organizations WHERE id=?`, auth.org_id).catch(() => null);
    return presentProfile(user, org || { id: auth.org_id, name: null }, auth.role);
  }
  async function switchTo(env, auth, user, targetOrgId) {
    const access = await resolveWorkspaceAccess(env, deps, user, targetOrgId);
    if (!access) return { error: fail("You do not have access to that workspace.", 403) };
    if (access.org.status === "off" && !["owner", "admin"].includes(access.role))
      return { error: fail("That workspace is turned off. Ask a workspace owner or admin to turn it back on.", 403) };
    await run(env, `UPDATE users SET active_org_id=? WHERE id=?`, targetOrgId, user.id).catch(() => {});
    const token = await issueToken(env, user, targetOrgId, access.role);
    await logActivity(env, targetOrgId, "workspace_switched", "organization", targetOrgId,
      user.email + " switched into this workspace as " + access.role, user.email).catch(() => {});
    return { token, access };
  }
  function workspaceView(w, auth) {
    const client = auth.role === "client";
    return { ...w, can_switch: client ? false : w.can_switch, can_rename: client ? false : w.can_rename };
  }
  async function listPayload(env, auth, user) {
    let workspaces = await listWorkspacesForUser(env, deps, user, auth.org_id);
    if (auth.role === "client") workspaces = workspaces.filter((w) => w.id === auth.org_id);
    return { current_workspace_id: auth.org_id, can_create: auth.role !== "client",
      workspaces: workspaces.map((w) => workspaceView(w, auth)) };
  }
  async function renameWorkspace(env, auth, user, targetOrgId, rawName) {
    if (auth.role === "client") return fail("Client access cannot rename workspaces.", 403);
    const checked = validateWorkspaceName(rawName);
    if (!checked.ok) return fail(checked.error);
    const access = await resolveWorkspaceAccess(env, deps, user, targetOrgId);
    if (!access) return fail("You do not have access to that workspace.", 403);
    if (!["owner", "admin"].includes(access.role))
      return fail("Only a workspace owner or admin can rename this workspace.", 403);
    await run(env, `UPDATE organizations SET name=? WHERE id=?`, checked.name, targetOrgId);
    await logActivity(env, targetOrgId, "workspace_renamed", "organization", targetOrgId,
      checked.name, user.email).catch(() => {});
    const fresh = (await listWorkspacesForUser(env, deps, user, auth.org_id))
      .find((w) => w.id === targetOrgId);
    return json({ workspace: workspaceView(fresh, auth), workspace_id: targetOrgId,
      name: checked.name, status: access.org.status || "active" });
  }
  async function createWorkspace(env, auth, user, rawName, switchAfter) {
    if (auth.role === "client") return fail("Client access cannot create workspaces.", 403);
    const checked = validateWorkspaceName(rawName);
    if (!checked.ok) return fail(checked.error);
    const orgId = uid();
    await run(env, `INSERT INTO organizations (id, name, created_at) VALUES (?,?,?)`,
      orgId, checked.name, nowISO());
    await ensureMembership(env, deps, user.id, orgId, "owner");
    await logActivity(env, orgId, "workspace_created", "organization", orgId,
      "Workspace created by " + user.email, user.email).catch(() => {});
    let token = null;
    let currentOrgId = auth.org_id;
    if (switchAfter !== false) {
      const switched = await switchTo(env, auth, user, orgId);
      if (switched.error) return switched.error;
      token = switched.token;
      currentOrgId = orgId;
    }
    const workspace = (await listWorkspacesForUser(env, deps, user, currentOrgId))
      .find((w) => w.id === orgId);
    const currentOrg = currentOrgId === orgId ? { id: orgId, name: checked.name }
      : await one(env, `SELECT id, name FROM organizations WHERE id=?`, currentOrgId).catch(() => null);
    return json({ workspace: workspaceView(workspace, auth), workspace_id: orgId,
      name: checked.name, token,
      user: presentProfile(await loadUser(env, user.id) || user,
        currentOrg || { id: currentOrgId, name: null },
        currentOrgId === orgId ? "owner" : auth.role) }, 201);
  }

  // Public: profile pictures render in <img> tags, which cannot send the
  // Authorization header. User ids are unguessable UUIDs and the response
  // is only the picture the user chose to show teammates.
  async function publicRoutes(req, env, url, seg) {
    if (seg[0] === "api" && seg[1] === "users" && seg[2] && seg[3] === "avatar" &&
        (req.method === "GET" || req.method === "HEAD")) {
      const user = await one(env,
        `SELECT id, avatar_key, avatar_content_type, avatar_hash FROM users WHERE id=?`, seg[2]).catch(() => null);
      if (!user || !user.avatar_key) return fail("No profile picture.", 404);
      const blob = await getBlob(env, user.avatar_key);
      if (!blob) return fail("No profile picture.", 404);
      const etag = '"' + (user.avatar_hash || blob.hash) + '"';
      const versioned = url.searchParams.get("v") &&
        String(user.avatar_hash || "").startsWith(url.searchParams.get("v"));
      const headers = {
        "Content-Type": user.avatar_content_type || blob.contentType || "application/octet-stream",
        "Content-Disposition": "inline; filename=\"avatar\"",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=300",
        "ETag": etag,
        "Access-Control-Allow-Origin": "*",
      };
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
      return new Response(req.method === "HEAD" ? null : blob.bytes, { headers });
    }
    return null;
  }

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    const isProfile = seg[1] === "profile";
    const isMine = seg[1] === "me" && seg[2] === "workspaces";
    const reserved = ["groups", "templates", "provision", "usage", "impersonate",
      "impersonation-log", "transfer", "copy-settings", "connect-links"];
    const isWorkspacesAlias = seg[1] === "workspaces" &&
      (!seg[2] || (seg[3] === "switch" && !reserved.includes(seg[2])) ||
        (!seg[3] && !reserved.includes(seg[2]) && (method === "PATCH" || method === "PUT")));
    if (!isProfile && !isMine && !isWorkspacesAlias) return null;
    // API keys keep the existing agency behaviour for /api/workspaces; the
    // switcher/profile surface is for signed-in people only, so a key can
    // never mint itself a session token for another workspace.
    if (isWorkspacesAlias && auth && auth.via === "api_key") return null;
    const denied = sessionOnly(auth);
    if (denied) return denied;
    const user = await loadUser(env, auth.user_id);
    if (!user) return fail("Account not found.", 404);

    if (isProfile) {
      if (!seg[2] && method === "GET") return json(await profilePayload(env, auth));
      if (!seg[2] && (method === "PATCH" || method === "PUT")) {
        const d = await bodyJSON(req);
        if (d.name !== undefined) {
          const name = String(d.name || "").replace(/\s+/g, " ").trim();
          if (!name || name.length > 80) return fail("Your name must be between 1 and 80 characters.");
          await run(env, `UPDATE users SET name=? WHERE id=?`, name, user.id);
        }
        return json(await profilePayload(env, auth));
      }
      if (seg[2] === "avatar" && (method === "POST" || method === "PUT")) {
        if (!blobBackend(env)) return fail("Profile picture storage is not configured.", 503);
        const declaredLength = Number(req.headers.get("content-length") || 0);
        if (declaredLength > MAX_AVATAR_BYTES + 65536)
          return fail("Profile pictures can be at most 2 MB. Resize the image and try again.", 413);
        let bytes = null, declaredType = "";
        const contentType = String(req.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("multipart/form-data")) {
          let form;
          try { form = await req.formData(); } catch { return fail("That upload could not be read. Try again."); }
          const file = form.get("file") || form.get("avatar") || form.get("image");
          if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function")
            return fail("Choose an image to upload.");
          bytes = new Uint8Array(await file.arrayBuffer());
          declaredType = file.type || "";
        } else {
          const d = await bodyJSON(req);
          bytes = decodeBase64(d.content_base64 || d.data_url || d.avatar_base64 || "");
          declaredType = d.content_type || "";
          if (!bytes) return fail("Choose an image to upload.");
        }
        const checked = validateAvatarUpload(bytes, declaredType);
        if (!checked.ok) return fail(checked.error, checked.status);
        const key = blobKey("avatar", user.id, "profile");
        const stored = await putBlob(env, key, bytes, { contentType: checked.contentType });
        await run(env, `UPDATE users SET avatar_key=?, avatar_content_type=?, avatar_hash=?,
          avatar_size=?, avatar_updated_at=? WHERE id=?`,
          key, checked.contentType, stored.hash, stored.size, nowISO(), user.id);
        await logActivity(env, auth.org_id, "profile_picture_updated", "user", user.id,
          user.email + " updated their profile picture", user.email).catch(() => {});
        return json(await profilePayload(env, auth));
      }
      if (seg[2] === "avatar" && method === "DELETE") {
        if (user.avatar_key) await deleteBlob(env, user.avatar_key).catch(() => false);
        await run(env, `UPDATE users SET avatar_key=NULL, avatar_content_type=NULL, avatar_hash=NULL,
          avatar_size=NULL, avatar_updated_at=? WHERE id=?`, nowISO(), user.id).catch(() => {});
        return json(await profilePayload(env, auth));
      }
      if (seg[2] === "avatar" && method === "GET") {
        return publicRoutes(req, env, url, ["api", "users", user.id, "avatar"]);
      }
      return fail("Not found.", 404);
    }

    // Workspace switcher: /api/me/workspaces[/:id/switch] plus the
    // /api/workspaces aliases the settings page already uses.
    const targetId = isMine ? seg[3] : seg[2];
    const action = isMine ? seg[4] : seg[3];
    if (!targetId && method === "GET") {
      const payload = await listPayload(env, auth, user);
      return isMine ? json(payload) : json(payload.workspaces);
    }
    if (!targetId && method === "POST") {
      const d = await bodyJSON(req);
      return createWorkspace(env, auth, user, d.name, d.switch !== false);
    }
    if (targetId && action === "switch" && method === "POST") {
      if (auth.role === "client") return fail("Client access cannot switch workspaces.", 403);
      const switched = await switchTo(env, auth, user, targetId);
      if (switched.error) return switched.error;
      const payload = await listPayload(env, { ...auth, org_id: targetId, role: switched.access.role }, user);
      return json({ token: switched.token, workspace: workspaceView(
          payload.workspaces.find((w) => w.id === targetId), auth),
        current_workspace_id: targetId, workspaces: payload.workspaces,
        user: presentProfile(await loadUser(env, user.id) || user,
          { id: targetId, name: switched.access.org.name }, switched.access.role) });
    }
    if (targetId && !action && (method === "PATCH" || method === "PUT")) {
      const d = await bodyJSON(req);
      return renameWorkspace(env, auth, user, targetId, d.name);
    }
    return null;
  }

  return { publicRoutes, routes, issueToken, switchTo, listPayload, profilePayload };
}
