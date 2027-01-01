// Warmbly v2 realtime: one WorkspaceRoom Durable Object per organization.
//
// The coordinator authenticates the JWT and forwards the socket upgrade to
// the room stub with identity headers (X-Warmbly-User-Id / -Email / -Org-Id);
// this module never sees or checks credentials itself. Server-side code
// publishes through publishEvent(), which is a no-op when the ROOMS binding
// is absent, so callers never need to guard realtime availability.
//
// WebSocket Hibernation API: sockets are accepted with ctx.acceptWebSocket
// and per-socket identity is kept in serializeAttachment(), so presence
// survives hibernation without holding the object in memory. The module is
// importable in Node (WebSocketPair is only touched inside fetch), and the
// pure helpers presenceFromSockets()/parseClientMessage() are exported for
// tests with fake sockets.

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// Identity attached to a socket, or null. Tolerates fakes/legacy sockets
// whose deserializeAttachment() is missing, empty, or throws.
function attachmentOf(ws) {
  try {
    const att =
      typeof ws.deserializeAttachment === "function"
        ? ws.deserializeAttachment()
        : ws.__attachment;
    return att && typeof att === "object" ? att : null;
  } catch {
    return null;
  }
}

const isOpen = (ws) =>
  typeof ws.readyState !== "number" || ws.readyState === 1; // 1 = OPEN

// Deduplicated presence: multiple tabs of one user collapse into a single
// entry with a connections count. Sockets without a user_id (or already
// closed) are skipped. Sorted by email/user_id for a stable client render.
export function presenceFromSockets(sockets) {
  const byUser = new Map();
  for (const ws of sockets || []) {
    if (!ws || !isOpen(ws)) continue;
    const att = attachmentOf(ws);
    if (!att || !att.user_id) continue;
    const existing = byUser.get(att.user_id);
    if (existing) {
      existing.connections += 1;
    } else {
      byUser.set(att.user_id, {
        user_id: att.user_id,
        email: att.email || null,
        org_id: att.org_id || null,
        connections: 1,
      });
    }
  }
  return [...byUser.values()].sort((a, b) =>
    String(a.email || a.user_id).localeCompare(String(b.email || b.user_id)),
  );
}

// Normalize a client frame: "ping" and {"type":"ping"} both mean ping;
// other JSON objects pass through; anything else is { type: "unknown" }.
// Accepts string, ArrayBuffer, or Uint8Array frames.
export function parseClientMessage(raw) {
  let text;
  if (typeof raw === "string") {
    text = raw;
  } else if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    text = new TextDecoder().decode(raw);
  } else if (raw == null) {
    text = "";
  } else {
    text = String(raw);
  }
  const trimmed = text.trim();
  if (trimmed === "ping") return { type: "ping" };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
        return parsed;
      }
    } catch {
      // fall through to unknown
    }
  }
  return { type: "unknown", text: trimmed };
}

export class WorkspaceRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // Only used on the non-hibernation fallback path (no acceptWebSocket);
    // in production ctx.getWebSockets() is the source of truth.
    this.localSockets = new Set();
  }

  sockets() {
    const fromCtx =
      this.ctx && typeof this.ctx.getWebSockets === "function"
        ? this.ctx.getWebSockets()
        : [];
    const merged = [...fromCtx];
    for (const ws of this.localSockets) {
      if (!merged.includes(ws)) merged.push(ws);
    }
    return merged;
  }

  // Send one JSON payload to every open socket except `exclude`.
  // Returns how many sockets accepted it; dead sockets never throw.
  broadcast(payload, exclude = null) {
    const message = JSON.stringify(payload);
    let delivered = 0;
    for (const ws of this.sockets()) {
      if (ws === exclude || !isOpen(ws)) continue;
      try {
        ws.send(message);
        delivered += 1;
      } catch {
        // Socket died between listing and sending; presence catches up on
        // its close/error handler.
      }
    }
    return delivered;
  }

  broadcastPresence(exclude = null) {
    const users = presenceFromSockets(
      this.sockets().filter((ws) => ws !== exclude),
    );
    this.broadcast({ type: "presence", users }, exclude);
    return users;
  }

  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const upgrade = (req.headers.get("Upgrade") || "").toLowerCase();

    if (req.method === "GET" && upgrade.includes("websocket")) {
      return this.handleUpgrade(req);
    }
    if (path === "/publish") {
      if (req.method !== "POST") return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
      let body = {};
      try {
        body = await req.json();
      } catch {
        body = {};
      }
      const event = typeof body.event === "string" ? body.event.trim() : "";
      if (!event) return jsonResponse({ ok: false, error: "event_required" }, 400);
      const delivered = this.broadcast({
        type: "event",
        event,
        data: body.data ?? null,
        at: new Date().toISOString(),
      });
      return jsonResponse({ ok: true, delivered });
    }
    if (path === "/presence") {
      if (req.method !== "GET") return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
      return jsonResponse({ users: presenceFromSockets(this.sockets()) });
    }
    return jsonResponse({ ok: false, error: "not_found" }, 404);
  }

  handleUpgrade(req) {
    const identity = {
      user_id: req.headers.get("X-Warmbly-User-Id") || null,
      email: req.headers.get("X-Warmbly-Email") || null,
      org_id: req.headers.get("X-Warmbly-Org-Id") || null,
    };
    if (!identity.user_id) {
      return jsonResponse({ ok: false, error: "missing_identity" }, 401);
    }
    if (typeof WebSocketPair === "undefined") {
      return jsonResponse({ ok: false, error: "websocket_unavailable" }, 501);
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    if (this.ctx && typeof this.ctx.acceptWebSocket === "function") {
      this.ctx.acceptWebSocket(server);
    } else {
      // Fallback for runtimes without hibernation: accept directly and
      // wire the same handlers the hibernation API would call.
      server.accept();
      this.localSockets.add(server);
      server.addEventListener("message", (e) => this.webSocketMessage(server, e.data));
      server.addEventListener("close", () => {
        this.localSockets.delete(server);
        this.webSocketClose(server);
      });
      server.addEventListener("error", () => {
        this.localSockets.delete(server);
        this.webSocketError(server);
      });
    }
    if (typeof server.serializeAttachment === "function") {
      server.serializeAttachment(identity);
    } else {
      server.__attachment = identity;
    }

    // Presence including the new socket even if getWebSockets() lags.
    const all = this.sockets();
    if (!all.includes(server)) all.push(server);
    const users = presenceFromSockets(all);
    try {
      server.send(JSON.stringify({ type: "hello", presence: users }));
    } catch {
      // Client vanished during upgrade; close handler will rebroadcast.
    }
    this.broadcast({ type: "presence", users });

    try {
      return new Response(null, { status: 101, webSocket: client });
    } catch {
      // Node's Response rejects status 101; Workers accepts it. This shim
      // only ever triggers under Node tests with a stubbed WebSocketPair.
      return { status: 101, webSocket: client, headers: new Headers() };
    }
  }

  webSocketMessage(ws, message) {
    const parsed = parseClientMessage(message);
    if (parsed.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // Dead socket; nothing to do.
      }
    }
    // Other client messages are ignored: the room is server-push only.
  }

  webSocketClose(ws) {
    this.localSockets.delete(ws);
    // Exclude the closing socket: it may still be listed by
    // getWebSockets() while this handler runs.
    this.broadcastPresence(ws);
  }

  webSocketError(ws) {
    this.localSockets.delete(ws);
    this.broadcastPresence(ws);
  }
}

function roomStub(env, orgId) {
  if (!env || !env.ROOMS || !orgId) return null;
  return env.ROOMS.get(env.ROOMS.idFromName("org:" + orgId));
}

// Publish an event to every socket in an organization's room.
// No-op-safe: returns false (never throws) when ROOMS is unbound or the
// room is unreachable, so fire-and-forget callers stay simple.
export async function publishEvent(env, orgId, event, data) {
  if (!event) return false;
  try {
    const stub = roomStub(env, orgId);
    if (!stub) return false;
    const res = await stub.fetch("https://room/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event, data: data ?? null }),
    });
    return !!res && res.ok === true;
  } catch {
    return false;
  }
}

// Current presence for an organization, or [] when realtime is unavailable.
export async function roomPresence(env, orgId) {
  try {
    const stub = roomStub(env, orgId);
    if (!stub) return [];
    const res = await stub.fetch("https://room/presence", { method: "GET" });
    if (!res || res.ok !== true) return [];
    const body = await res.json();
    return Array.isArray(body?.users) ? body.users : [];
  } catch {
    return [];
  }
}
