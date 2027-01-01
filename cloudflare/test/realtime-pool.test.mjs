// Tests for src/realtime.js (WorkspaceRoom Durable Object) and src/pool.js
// (cross-organization warmup pool). Run from cloudflare/:
//   node --test test/realtime-pool.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  WorkspaceRoom,
  publishEvent,
  roomPresence,
  presenceFromSockets,
  parseClientMessage,
} from "../src/realtime.js";
import {
  POOL_TIERS,
  POOL_SUBJECTS,
  rampFor,
  pickPartners,
  generatePoolTasks,
  poolStats,
  quarantineDecision,
} from "../src/pool.js";

// rng that preserves candidate order (Fisher-Yates swaps each element with
// itself), so ranking assertions are deterministic.
const keepOrder = () => 0.999999;

const mailbox = (overrides = {}) => ({
  mailbox_id: "mb-x",
  org_id: "org-x",
  email: "x@example.com",
  tier: "regular",
  status: "connected",
  warmup_enabled: 1,
  health_score: 90,
  ...overrides,
});

// ---------------------------------------------------------------- pool ramp

test("rampFor follows the v1 curve: 10/day, +1/day, ceiling 40", () => {
  const joined = "2026-12-01T00:00:00.000Z";
  const on = (day) => new Date(`2026-12-${day}T00:00:00.000Z`);
  assert.equal(rampFor({ joined_at: joined }, on("01")), 10);
  assert.equal(rampFor({ joined_at: joined }, on("02")), 11);
  assert.equal(rampFor({ joined_at: joined }, on("30")), 39);
  assert.equal(rampFor({ joined_at: joined }, on("31")), 40);
  assert.equal(rampFor({ joined_at: joined }, new Date("2027-06-01T00:00:00Z")), 40);
});

test("rampFor honors custom ramp fields and missing data", () => {
  const p = { ramp_start: 3, ramp_increment: 2, ramp_ceiling: 9, joined_at: "2026-12-01T00:00:00Z" };
  assert.equal(rampFor(p, new Date("2026-12-01T12:00:00Z")), 3);
  assert.equal(rampFor(p, new Date("2026-12-03T00:00:00Z")), 7);
  assert.equal(rampFor(p, new Date("2026-12-10T00:00:00Z")), 9);
  assert.equal(rampFor({}, new Date("2026-12-10T00:00:00Z")), 10);
  assert.equal(rampFor(null, new Date("2026-12-10T00:00:00Z")), 10);
  // Joined in the future: still the starting rate, never below it.
  assert.equal(rampFor({ joined_at: "2027-01-01T00:00:00Z" }, new Date("2026-12-10T00:00:00Z")), 10);
});

// ------------------------------------------------------------- pickPartners

test("pickPartners prefers cross-organization partners", () => {
  const sender = mailbox({ mailbox_id: "a", org_id: "org1", email: "a@alpha.com" });
  const sameOrg = mailbox({ mailbox_id: "b", org_id: "org1", email: "b@beta.com" });
  const crossOrg = mailbox({ mailbox_id: "c", org_id: "org2", email: "c@gamma.com" });
  const picked = pickPartners(sender, [sameOrg, crossOrg], new Set(), 2, keepOrder);
  assert.deepEqual(picked.map((p) => p.mailbox_id), ["c", "b"]);
});

test("pickPartners excludes self, same domain, and ineligible mailboxes", () => {
  const sender = mailbox({ mailbox_id: "a", org_id: "org1", email: "a@alpha.com" });
  const candidates = [
    mailbox({ mailbox_id: "a", org_id: "org2", email: "other@beta.com" }), // self id
    mailbox({ mailbox_id: "same-domain", org_id: "org2", email: "x@ALPHA.com" }),
    mailbox({ mailbox_id: "quarantined", org_id: "org2", email: "q@beta.com", status: "quarantined" }),
    mailbox({ mailbox_id: "paused", org_id: "org2", email: "p@beta.com", status: "paused" }),
    mailbox({ mailbox_id: "disabled", org_id: "org2", email: "d@beta.com", status: "disabled" }),
    mailbox({ mailbox_id: "warmup-off", org_id: "org2", email: "w@beta.com", warmup_enabled: 0 }),
    mailbox({ mailbox_id: "ok", org_id: "org2", email: "ok@beta.com" }),
  ];
  const picked = pickPartners(sender, candidates, new Set(), 5, keepOrder);
  assert.deepEqual(picked.map((p) => p.mailbox_id), ["ok", "ok", "ok", "ok", "ok"]);
});

test("pickPartners avoids recent pairings, then falls back to them", () => {
  const sender = mailbox({ mailbox_id: "a", org_id: "org1", email: "a@alpha.com" });
  const recentPartner = mailbox({ mailbox_id: "b", org_id: "org2", email: "b@beta.com" });
  const freshPartner = mailbox({ mailbox_id: "c", org_id: "org3", email: "c@gamma.com" });
  const recent = new Set(["a>b"]);

  assert.deepEqual(
    pickPartners(sender, [recentPartner, freshPartner], recent, 1, keepOrder).map((p) => p.mailbox_id),
    ["c"],
  );
  // Needing more distinct partners than the fresh supply fills from recent
  // pairings before repeating anyone.
  assert.deepEqual(
    pickPartners(sender, [recentPartner, freshPartner], recent, 2, keepOrder).map((p) => p.mailbox_id),
    ["c", "b"],
  );
  // Recent-only pool still yields partners (never leaves the sender idle).
  assert.deepEqual(
    pickPartners(sender, [recentPartner], recent, 1, keepOrder).map((p) => p.mailbox_id),
    ["b"],
  );
});

test("pickPartners tier policy: premium prefers premium, regular matches anyone", () => {
  assert.deepEqual(POOL_TIERS, ["regular", "premium"]);
  const premiumSender = mailbox({ mailbox_id: "a", org_id: "org1", email: "a@alpha.com", tier: "premium" });
  const regularPartner = mailbox({ mailbox_id: "b", org_id: "org2", email: "b@beta.com", tier: "regular" });
  const premiumPartner = mailbox({ mailbox_id: "c", org_id: "org3", email: "c@gamma.com", tier: "premium" });
  assert.deepEqual(
    pickPartners(premiumSender, [regularPartner, premiumPartner], new Set(), 2, keepOrder).map((p) => p.mailbox_id),
    ["c", "b"],
  );
  // Premium falls back to regular when no premium partner exists.
  assert.deepEqual(
    pickPartners(premiumSender, [regularPartner], new Set(), 1, keepOrder).map((p) => p.mailbox_id),
    ["b"],
  );
  // Regular sender: no tier penalty, cross-org still wins over same-org.
  const regularSender = mailbox({ mailbox_id: "a", org_id: "org1", email: "a@alpha.com", tier: "regular" });
  const sameOrgRegular = mailbox({ mailbox_id: "d", org_id: "org1", email: "d@delta.com", tier: "regular" });
  assert.deepEqual(
    pickPartners(regularSender, [sameOrgRegular, premiumPartner], new Set(), 2, keepOrder).map((p) => p.mailbox_id),
    ["c", "d"],
  );
});

test("pickPartners never repeats within the pool, repeats only past it", () => {
  const sender = mailbox({ mailbox_id: "a", org_id: "org1", email: "a@alpha.com" });
  const candidates = [
    mailbox({ mailbox_id: "b", org_id: "org2", email: "b@beta.com" }),
    mailbox({ mailbox_id: "c", org_id: "org3", email: "c@gamma.com" }),
    mailbox({ mailbox_id: "b", org_id: "org2", email: "b@beta.com" }), // duplicate row
  ];
  const two = pickPartners(sender, candidates, new Set(), 2, keepOrder);
  assert.deepEqual(two.map((p) => p.mailbox_id), ["b", "c"]);
  const five = pickPartners(sender, candidates, new Set(), 5, keepOrder);
  assert.equal(five.length, 5);
  assert.deepEqual(five.slice(0, 2).map((p) => p.mailbox_id), ["b", "c"]);
  assert.deepEqual(pickPartners(sender, candidates, new Set(), 0), []);
  assert.deepEqual(pickPartners(sender, [], new Set(), 3), []);
});

// -------------------------------------------------------- quarantineDecision

test("quarantineDecision applies the spam-report and bounce-rate rules", () => {
  assert.deepEqual(quarantineDecision({ spam_reports: 3 }), { quarantine: true, reason: "spam_reports" });
  assert.deepEqual(quarantineDecision({ spam_reports: 2, bounces: 6, sends_total: 100 }), { quarantine: true, reason: "bounce_rate" });
  assert.deepEqual(quarantineDecision({ spam_reports: 2, bounces: 5, sends_total: 100 }), { quarantine: false });
  assert.deepEqual(quarantineDecision({ spam_reports: 0, bounces: 1, sends_total: 0 }), { quarantine: false });
  assert.deepEqual(quarantineDecision({}), { quarantine: false });
  assert.deepEqual(quarantineDecision(null), { quarantine: false });
});

// ------------------------------------------------------- generatePoolTasks

const TODAY = "2026-12-31";
const NOW = "2026-12-31T12:00:00.000Z";

// Tiny in-memory fake of the coordinator's D1 helpers. It pattern-matches
// the exact SQL shapes pool.js issues and records inserted task rows.
function fakeDeps({ enrolled, tasks }) {
  let seq = 0;
  const inserted = [];
  const deps = {
    uid: () => `task-${++seq}`,
    nowISO: () => NOW,
    today: () => TODAY,
    signToken: async (taskId) => `${taskId}.signature`,
    all: async (env, sql, ...binds) => {
      assert.equal(env, fakeEnv);
      if (sql.includes("LEFT JOIN warmup_participants")) {
        assert.ok(sql.includes("m.pool_enrolled=1"));
        return enrolled.map((row) => ({ ...row }));
      }
      if (sql.includes("FROM warmup_tasks WHERE created_at>=?")) {
        return tasks.filter((t) => t.created_at >= binds[0]);
      }
      if (sql.includes("FROM mailboxes m WHERE m.pool_enrolled=1")) {
        return enrolled.map((row) => ({ org_id: row.org_id, tier: row.tier }));
      }
      if (sql.includes("GROUP BY status")) {
        const counts = {};
        for (const t of tasks) {
          if (t.task_date === binds[0]) counts[t.status] = (counts[t.status] || 0) + 1;
        }
        return Object.entries(counts).map(([status, n]) => ({ status, n }));
      }
      throw new Error("unexpected SQL in fake all(): " + sql);
    },
    one: async (env, sql, ...binds) => {
      assert.equal(env, fakeEnv);
      if (sql.includes("COUNT(*) AS n FROM warmup_tasks WHERE from_mailbox_id=? AND task_date=?")) {
        return { n: tasks.filter((t) => t.from_mailbox_id === binds[0] && t.task_date === binds[1]).length };
      }
      throw new Error("unexpected SQL in fake one(): " + sql);
    },
    run: async (env, sql, ...binds) => {
      assert.equal(env, fakeEnv);
      assert.ok(sql.startsWith("INSERT INTO warmup_tasks (id, org_id, pool_id, from_mailbox_id, to_mailbox_id, task_date, status, token, subject, created_at)"));
      const [id, org_id, pool_id, from_mailbox_id, to_mailbox_id, task_date, status, token, subject, created_at] = binds;
      const row = { id, org_id, pool_id, from_mailbox_id, to_mailbox_id, task_date, status, token, subject, created_at };
      tasks.push(row);
      inserted.push(row);
      return { success: true };
    },
  };
  return { deps, inserted };
}
const fakeEnv = { DB: "fake" };

const enrolledRow = (overrides = {}) => ({
  mailbox_id: "mb",
  org_id: "org",
  email: "mb@example.com",
  status: "connected",
  warmup_enabled: 1,
  health_score: 90,
  tier: "regular",
  pool_enrolled: 1,
  ramp_start: 2,
  ramp_increment: 1,
  ramp_ceiling: 40,
  joined_at: "2026-12-31T00:00:00.000Z",
  ...overrides,
});

test("generatePoolTasks tops up each sender across organizations", async () => {
  const enrolled = [
    enrolledRow({ mailbox_id: "a", org_id: "org1", email: "a@alpha.com" }),
    enrolledRow({ mailbox_id: "b", org_id: "org2", email: "b@beta.com" }),
    enrolledRow({ mailbox_id: "c", org_id: "org3", email: "c@gamma.com" }),
    // Quarantined: counts as a participant, never sends or receives.
    enrolledRow({ mailbox_id: "d", org_id: "org4", email: "d@delta.com", status: "quarantined" }),
    // Warmup off and same domain as a: never sends or receives.
    enrolledRow({ mailbox_id: "e", org_id: "org1", email: "e@alpha.com", warmup_enabled: 0 }),
  ];
  // a already has 1 of its ramp target of 2 today, paired with b recently.
  const tasks = [{
    id: "existing", org_id: "org1", pool_id: null, from_mailbox_id: "a",
    to_mailbox_id: "b", task_date: TODAY, status: "queued",
    token: "existing.signature", subject: "Notes from this morning", created_at: NOW,
  }];
  const { deps, inserted } = fakeDeps({ enrolled, tasks });

  const result = await generatePoolTasks(fakeEnv, deps);
  assert.deepEqual(result, { created: 5, senders: 3, participants: 5, organizations: 4 });

  const pairs = inserted.map((t) => `${t.from_mailbox_id}>${t.to_mailbox_id}`).sort();
  // a tops up with c (b is a recent pairing); b and c each get both partners.
  assert.deepEqual(pairs, ["a>c", "b>a", "b>c", "c>a", "c>b"]);

  const orgOf = { a: "org1", b: "org2", c: "org3" };
  for (const task of inserted) {
    assert.equal(task.org_id, orgOf[task.from_mailbox_id]);
    assert.equal(task.pool_id, null);
    assert.equal(task.task_date, TODAY);
    assert.equal(task.status, "queued");
    assert.equal(task.token, `${task.id}.signature`);
    assert.equal(task.created_at, NOW);
    assert.ok(POOL_SUBJECTS.includes(task.subject));
    assert.doesNotMatch(task.subject, /warmup|test|simulat/i);
  }

  // Idempotent: a second run the same day creates nothing new.
  const again = await generatePoolTasks(fakeEnv, deps);
  assert.equal(again.created, 0);
});

test("generatePoolTasks with an empty pool creates nothing", async () => {
  const { deps, inserted } = fakeDeps({ enrolled: [], tasks: [] });
  assert.deepEqual(await generatePoolTasks(fakeEnv, deps), {
    created: 0, senders: 0, participants: 0, organizations: 0,
  });
  assert.equal(inserted.length, 0);
});

test("pool subjects never describe themselves", () => {
  for (const subject of POOL_SUBJECTS) {
    assert.doesNotMatch(subject, /warmup|test|simulat|automated|generated/i);
  }
});

test("poolStats counts participants, tiers, and today's task funnel", async () => {
  const enrolled = [
    enrolledRow({ mailbox_id: "a", org_id: "org1", email: "a@alpha.com", tier: "premium" }),
    enrolledRow({ mailbox_id: "b", org_id: "org2", email: "b@beta.com", tier: "premium" }),
    enrolledRow({ mailbox_id: "c", org_id: "org2", email: "c@gamma.com", tier: "regular" }),
    enrolledRow({ mailbox_id: "d", org_id: "org3", email: "d@delta.com", tier: "unknown-tier" }),
  ];
  const task = (status, task_date = TODAY) => ({ status, task_date, created_at: NOW });
  const tasks = [
    task("queued"), task("queued"),
    task("sent"), task("simulated_sent"),
    task("verified"), task("replied"), task("rescued"),
    task("failed"),
    task("verified", "2026-12-30"), // yesterday: excluded
  ];
  const { deps } = fakeDeps({ enrolled, tasks });
  assert.deepEqual(await poolStats(fakeEnv, deps), {
    participants: 4,
    organizations: 3,
    tasks_today: 8,
    verified_today: 3,
    sent_today: 5, // sent + simulated_sent + verified family
    by_tier: { regular: 2, premium: 2 },
  });
});

// ----------------------------------------------------------------- realtime

class FakeSocket {
  constructor(attachment = null) {
    this.attachment = attachment;
    this.sent = [];
    this.readyState = 1;
  }
  send(message) {
    this.sent.push(JSON.parse(message));
  }
  serializeAttachment(attachment) {
    this.attachment = attachment;
  }
  deserializeAttachment() {
    return this.attachment;
  }
}

function fakeRoom(sockets = []) {
  const ctx = {
    accepted: [],
    sockets: [...sockets],
    acceptWebSocket(ws) {
      this.accepted.push(ws);
      this.sockets.push(ws);
    },
    getWebSockets() {
      return [...this.sockets];
    },
  };
  return { room: new WorkspaceRoom(ctx, {}), ctx };
}

test("presenceFromSockets dedupes tabs and skips anonymous/closed sockets", () => {
  const sockets = [
    new FakeSocket({ user_id: "u1", email: "one@example.com", org_id: "org1" }),
    new FakeSocket({ user_id: "u1", email: "one@example.com", org_id: "org1" }),
    new FakeSocket({ user_id: "u2", email: "two@example.com", org_id: "org1" }),
    new FakeSocket(null),
    Object.assign(new FakeSocket({ user_id: "u3", email: "three@example.com" }), { readyState: 3 }),
  ];
  assert.deepEqual(presenceFromSockets(sockets), [
    { user_id: "u1", email: "one@example.com", org_id: "org1", connections: 2 },
    { user_id: "u2", email: "two@example.com", org_id: "org1", connections: 1 },
  ]);
  assert.deepEqual(presenceFromSockets([]), []);
});

test("parseClientMessage normalizes ping frames and passes JSON through", () => {
  assert.deepEqual(parseClientMessage("ping"), { type: "ping" });
  assert.deepEqual(parseClientMessage('{"type":"ping"}'), { type: "ping" });
  assert.deepEqual(parseClientMessage('{"type":"typing","on":true}'), { type: "typing", on: true });
  assert.deepEqual(parseClientMessage("hello"), { type: "unknown", text: "hello" });
  assert.deepEqual(parseClientMessage(""), { type: "unknown", text: "" });
  assert.deepEqual(parseClientMessage(new TextEncoder().encode("ping")), { type: "ping" });
});

test("WorkspaceRoom answers ping with pong and ignores other messages", () => {
  const { room } = fakeRoom();
  const ws = new FakeSocket({ user_id: "u1", email: "one@example.com" });
  room.webSocketMessage(ws, "ping");
  room.webSocketMessage(ws, '{"type":"ping"}');
  room.webSocketMessage(ws, '{"type":"typing"}');
  assert.deepEqual(ws.sent, [{ type: "pong" }, { type: "pong" }]);
});

test("WorkspaceRoom publish broadcasts an event envelope and counts delivery", async () => {
  const one = new FakeSocket({ user_id: "u1", email: "one@example.com" });
  const two = new FakeSocket({ user_id: "u2", email: "two@example.com" });
  const { room } = fakeRoom([one, two]);

  const res = await room.fetch(new Request("https://room/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event: "inbox.updated", data: { count: 3 } }),
  }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, delivered: 2 });
  for (const ws of [one, two]) {
    assert.equal(ws.sent.length, 1);
    assert.equal(ws.sent[0].type, "event");
    assert.equal(ws.sent[0].event, "inbox.updated");
    assert.deepEqual(ws.sent[0].data, { count: 3 });
    assert.ok(!Number.isNaN(Date.parse(ws.sent[0].at)));
  }

  const bad = await room.fetch(new Request("https://room/publish", {
    method: "POST",
    body: JSON.stringify({ data: {} }),
  }));
  assert.equal(bad.status, 400);
});

test("WorkspaceRoom presence endpoint and close/error broadcasts", async () => {
  const one = new FakeSocket({ user_id: "u1", email: "one@example.com", org_id: "org1" });
  const two = new FakeSocket({ user_id: "u2", email: "two@example.com", org_id: "org1" });
  const { room, ctx } = fakeRoom([one, two]);

  const res = await room.fetch(new Request("https://room/presence"));
  assert.deepEqual(await res.json(), {
    users: [
      { user_id: "u1", email: "one@example.com", org_id: "org1", connections: 1 },
      { user_id: "u2", email: "two@example.com", org_id: "org1", connections: 1 },
    ],
  });

  // The closing socket is excluded from the rebroadcast even while the
  // runtime still lists it.
  room.webSocketClose(two);
  assert.equal(two.sent.length, 0);
  assert.deepEqual(one.sent.at(-1), {
    type: "presence",
    users: [{ user_id: "u1", email: "one@example.com", org_id: "org1", connections: 1 }],
  });

  ctx.sockets = [one];
  room.webSocketError(one);
  assert.equal(one.sent.length, 1); // nobody left to notify, no throw

  const missing = await room.fetch(new Request("https://room/nope"));
  assert.equal(missing.status, 404);
});

test("WorkspaceRoom upgrade accepts, attaches identity, says hello, broadcasts presence", async () => {
  const existing = new FakeSocket({ user_id: "u1", email: "one@example.com", org_id: "org1" });
  const { room, ctx } = fakeRoom([existing]);
  const client = new FakeSocket();
  const server = new FakeSocket();
  globalThis.WebSocketPair = class {
    constructor() {
      return { 0: client, 1: server };
    }
  };
  try {
    const res = await room.fetch(new Request("https://room/ws", {
      headers: {
        Upgrade: "websocket",
        "X-Warmbly-User-Id": "u2",
        "X-Warmbly-Email": "two@example.com",
        "X-Warmbly-Org-Id": "org1",
      },
    }));
    assert.equal(res.status, 101);
    assert.equal(res.webSocket, client);
    assert.deepEqual(ctx.accepted, [server]);
    assert.deepEqual(server.attachment, {
      user_id: "u2", email: "two@example.com", org_id: "org1",
    });

    const expectedUsers = [
      { user_id: "u1", email: "one@example.com", org_id: "org1", connections: 1 },
      { user_id: "u2", email: "two@example.com", org_id: "org1", connections: 1 },
    ];
    assert.deepEqual(server.sent[0], { type: "hello", presence: expectedUsers });
    assert.deepEqual(server.sent[1], { type: "presence", users: expectedUsers });
    assert.deepEqual(existing.sent, [{ type: "presence", users: expectedUsers }]);

    // Missing identity is refused before any socket is accepted.
    const refused = await room.fetch(new Request("https://room/ws", {
      headers: { Upgrade: "websocket" },
    }));
    assert.equal(refused.status, 401);
    assert.equal(ctx.accepted.length, 1);
  } finally {
    delete globalThis.WebSocketPair;
  }
});

test("publishEvent and roomPresence are no-op-safe without ROOMS", async () => {
  assert.equal(await publishEvent({}, "org1", "inbox.updated", {}), false);
  assert.equal(await publishEvent(null, "org1", "inbox.updated", {}), false);
  assert.deepEqual(await roomPresence({}, "org1"), []);
  assert.deepEqual(await roomPresence(null, "org1"), []);
});

test("publishEvent and roomPresence talk to the org room stub", async () => {
  const calls = [];
  const env = {
    ROOMS: {
      idFromName: (name) => `id:${name}`,
      get: (id) => ({
        fetch: async (url, init) => {
          calls.push({ id, url, init });
          if (url.endsWith("/presence")) {
            return Response.json({ users: [{ user_id: "u1", email: "one@example.com", connections: 1 }] });
          }
          return Response.json({ ok: true, delivered: 1 });
        },
      }),
    },
  };
  assert.equal(await publishEvent(env, "org1", "campaign.sent", { id: "c1" }), true);
  assert.equal(calls[0].id, "id:org:org1");
  assert.equal(calls[0].url, "https://room/publish");
  assert.deepEqual(JSON.parse(calls[0].init.body), { event: "campaign.sent", data: { id: "c1" } });

  assert.deepEqual(await roomPresence(env, "org1"), [
    { user_id: "u1", email: "one@example.com", connections: 1 },
  ]);

  const broken = {
    ROOMS: {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => { throw new Error("room down"); } }),
    },
  };
  assert.equal(await publishEvent(broken, "org1", "x", null), false);
  assert.deepEqual(await roomPresence(broken, "org1"), []);
});
