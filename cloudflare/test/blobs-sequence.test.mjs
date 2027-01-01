// node --test test/blobs-sequence.test.mjs   (from cloudflare/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  blobBackend, blobKey, putBlob, getBlob, deleteBlob,
  putBody, getBody, migrateBodies, MAX_BLOB_BYTES,
} from "../src/blobs.js";
import {
  stepDelayMs, applySendingWindow, nextStepAt, shouldStopSequence,
  scheduleSlot, scheduleFollowUp, cancelPendingForContact,
} from "../src/sequence.js";

// ---------- Fakes ----------

function fakeKV() {
  const store = new Map(); // key -> { bytes:Uint8Array, metadata }
  return {
    store,
    async put(key, value, opts = {}) {
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
      store.set(key, { bytes, metadata: opts.metadata || null });
    },
    async get(key, opts = {}) {
      const hit = store.get(key);
      if (!hit) return null;
      return opts.type === "arrayBuffer" ? hit.bytes.buffer.slice(0) : new TextDecoder().decode(hit.bytes);
    },
    async getWithMetadata(key, opts = {}) {
      const hit = store.get(key);
      if (!hit) return { value: null, metadata: null };
      const value = opts.type === "arrayBuffer" ? hit.bytes.buffer.slice(0) : new TextDecoder().decode(hit.bytes);
      return { value, metadata: hit.metadata };
    },
    async delete(key) { store.delete(key); },
    async list({ prefix = "", limit = 1000 } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort()
        .slice(0, limit).map((name) => ({ name, metadata: store.get(name).metadata }));
      return { keys, list_complete: true };
    },
  };
}

function fakeR2() {
  const store = new Map(); // key -> { bytes, httpMetadata, customMetadata }
  return {
    store,
    async put(key, value, opts = {}) {
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
      store.set(key, { bytes, httpMetadata: opts.httpMetadata || {}, customMetadata: opts.customMetadata || {} });
      return { key, size: bytes.byteLength };
    },
    async get(key) {
      const hit = store.get(key);
      if (!hit) return null;
      return {
        key, size: hit.bytes.byteLength,
        httpMetadata: hit.httpMetadata, customMetadata: hit.customMetadata,
        arrayBuffer: async () => hit.bytes.buffer.slice(0),
        text: async () => new TextDecoder().decode(hit.bytes),
      };
    },
    async head(key) {
      const hit = store.get(key);
      return hit ? { key, size: hit.bytes.byteLength } : null;
    },
    async delete(key) { store.delete(key); },
  };
}

// In-memory D1 stand-in: pattern-matches the simple SQL shapes blobs.js and
// sequence.js emit. deps signatures mirror v1: all/one/run(env, sql, ...binds).
function fakeDb(tables = {}) {
  const db = {
    inbox_messages: [], campaign_steps: [], scheduled_sends: [],
    suppressions: [], contacts: [], tracking_events: [], campaigns: [],
    ...tables,
  };
  let uidN = 0;
  const query = (sql, binds) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT id, org_id, body FROM")) {
      const table = s.includes("inbox_messages") ? "inbox_messages" : "campaign_steps";
      return db[table]
        .filter((r) => r.body != null && r.body !== "" && !r.body_key)
        .slice(0, binds[0])
        .map((r) => ({ id: r.id, org_id: r.org_id, body: r.body }));
    }
    if (s.startsWith("SELECT * FROM campaign_steps WHERE id = ?")) {
      return db.campaign_steps.filter((r) => r.id === binds[0] && r.org_id === binds[1]);
    }
    if (s.startsWith("SELECT * FROM campaign_steps")) {
      return db.campaign_steps
        .filter((r) => r.org_id === binds[0] && r.campaign_id === binds[1] && r.step_order > binds[2])
        .sort((a, b) => a.step_order - b.step_order).slice(0, 1);
    }
    if (s.startsWith("SELECT * FROM campaigns")) {
      return db.campaigns.filter((r) => r.id === binds[0] && r.org_id === binds[1]);
    }
    if (s.startsWith("SELECT id, reason FROM suppressions")) {
      return db.suppressions.filter((r) => r.org_id === binds[0] && r.email === binds[1]).slice(0, 1);
    }
    if (s.startsWith("SELECT status FROM contacts")) {
      return db.contacts.filter((r) => r.id === binds[0] && r.org_id === binds[1]).slice(0, 1);
    }
    if (s.startsWith("SELECT id FROM inbox_messages")) {
      return db.inbox_messages
        .filter((r) => r.org_id === binds[0] && r.direction === "inbound" && r.contact_id === binds[1] && r.campaign_id === binds[2])
        .slice(0, 1);
    }
    if (s.startsWith("SELECT event_type FROM tracking_events")) {
      return db.tracking_events.filter((r) =>
        r.org_id === binds[0] && r.contact_id === binds[1] && r.campaign_id === binds[2] &&
        ["bounce", "unsubscribe"].includes(r.event_type));
    }
    if (s.startsWith("SELECT id FROM scheduled_sends")) {
      return db.scheduled_sends.filter((r) =>
        r.org_id === binds[0] && r.campaign_id === binds[1] && r.contact_id === binds[2] &&
        r.step_id === binds[3] && ["queued", "paused"].includes(r.status)).slice(0, 1);
    }
    throw new Error("fakeDb: unhandled query: " + s);
  };
  const deps = {
    all: async (_env, sql, ...binds) => query(sql, binds),
    one: async (_env, sql, ...binds) => query(sql, binds)[0] ?? null,
    run: async (_env, sql, ...binds) => {
      const s = sql.replace(/\s+/g, " ").trim();
      let m = /^UPDATE (inbox_messages|campaign_steps) SET body_key/.exec(s);
      if (m) {
        const row = db[m[1]].find((r) => r.id === binds[3]);
        if (!row) return { meta: { changes: 0 } };
        row.body_key = binds[0]; row.body_hash = binds[1]; row.body_size = binds[2]; row.body = null;
        return { meta: { changes: 1 } };
      }
      if (s.startsWith("INSERT INTO scheduled_sends")) {
        const cols = ["id", "org_id", "campaign_id", "step_id", "contact_id", "mailbox_id",
          "to_email", "subject", "status", "scheduled_at", "tracking_token", "created_at"];
        const row = {};
        cols.forEach((c, i) => { row[c] = binds[i]; });
        db.scheduled_sends.push(row);
        return { meta: { changes: 1 } };
      }
      if (s.startsWith("UPDATE scheduled_sends SET status = 'cancelled'")) {
        let changes = 0;
        for (const r of db.scheduled_sends) {
          if (r.org_id !== binds[0] || r.contact_id !== binds[1]) continue;
          if (s.includes("campaign_id = ?") && r.campaign_id !== binds[2]) continue;
          if (!["queued", "paused"].includes(r.status)) continue;
          r.status = "cancelled"; changes++;
        }
        return { meta: { changes } };
      }
      throw new Error("fakeDb: unhandled run: " + s);
    },
    uid: () => `00000000-0000-4000-8000-${String(++uidN).padStart(12, "0")}`,
    nowISO: () => "2026-01-15T12:00:00.000Z",
  };
  return { db, deps };
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// ---------- blobs.js ----------

test("blobBackend: r2 preferred over kv, kv fallback, null when unbound", () => {
  assert.equal(blobBackend({ BODIES_R2: {}, BODIES: {} }), "r2");
  assert.equal(blobBackend({ BODIES: {} }), "kv");
  assert.equal(blobBackend({ BODIES_R2: {} }), "r2");
  assert.equal(blobBackend({}), null);
  assert.equal(blobBackend(null), null);
});

test("blobKey: shape and segment sanitization", () => {
  assert.equal(blobKey("body", "org1", "msg1"), "body/org1/msg1");
  assert.equal(blobKey("attachment", "org1", "f1"), "attachment/org1/f1");
  assert.equal(blobKey("step", "org1", "s1"), "step/org1/s1");
  assert.equal(blobKey("body", "org/../x", "a/b c"), "body/org_.._x/a_b_c");
  assert.equal(blobKey("body", "..", ".."), "body/_/_");
  assert.equal(blobKey("body", "", null), "body/_/_");
});

test("KV round-trip: put/get/delete with hash, size, contentType, metadata", async () => {
  const env = { BODIES: fakeKV() };
  const put = await putBlob(env, "body/org1/m1", "hello", { contentType: "text/plain" });
  assert.deepEqual(put, { key: "body/org1/m1", size: 5, hash: sha256("hello"), backend: "kv" });
  assert.deepEqual(env.BODIES.store.get("body/org1/m1").metadata,
    { contentType: "text/plain", size: 5, hash: sha256("hello") });

  const got = await getBlob(env, "body/org1/m1");
  assert.equal(got.text, "hello");
  assert.deepEqual([...got.bytes], [...new TextEncoder().encode("hello")]);
  assert.equal(got.contentType, "text/plain");
  assert.equal(got.size, 5);
  assert.equal(got.hash, sha256("hello"));

  assert.equal(await deleteBlob(env, "body/org1/m1"), true);
  assert.equal(await getBlob(env, "body/org1/m1"), null);
  assert.equal(await deleteBlob(env, "body/org1/m1"), false); // already gone
});

test("R2 round-trip and preference when both bindings exist", async () => {
  const env = { BODIES: fakeKV(), BODIES_R2: fakeR2() };
  const data = new Uint8Array([0, 1, 2, 250, 255]);
  const put = await putBlob(env, "attachment/org1/f1", data, { contentType: "application/pdf" });
  assert.equal(put.backend, "r2");
  assert.equal(put.size, 5);
  assert.equal(put.hash, sha256(data));
  assert.equal(env.BODIES.store.size, 0); // KV untouched
  const stored = env.BODIES_R2.store.get("attachment/org1/f1");
  assert.equal(stored.httpMetadata.contentType, "application/pdf");
  assert.equal(stored.customMetadata.hash, sha256(data));

  const got = await getBlob(env, "attachment/org1/f1");
  assert.deepEqual([...got.bytes], [0, 1, 2, 250, 255]);
  assert.equal(got.contentType, "application/pdf");
  assert.equal(got.hash, sha256(data));
  assert.equal(await deleteBlob(env, "attachment/org1/f1"), true);
  assert.equal(await deleteBlob(env, "attachment/org1/f1"), false);
  assert.equal(await getBlob(env, "attachment/org1/f1"), null);
});

test("putBlob accepts ArrayBuffer; unicode size/hash are byte-accurate", async () => {
  const env = { BODIES: fakeKV() };
  const buf = new TextEncoder().encode("héllo ✉").buffer;
  const put = await putBlob(env, "body/o/m", buf);
  assert.equal(put.size, buf.byteLength);
  assert.equal(put.hash, sha256(new Uint8Array(buf)));
  assert.equal((await getBlob(env, "body/o/m")).text, "héllo ✉");
});

test("25 MiB cap: at-limit allowed, over-limit throws exact error", async () => {
  const env = { BODIES_R2: fakeR2() };
  const atLimit = new Uint8Array(MAX_BLOB_BYTES);
  const put = await putBlob(env, "body/o/big", atLimit);
  assert.equal(put.size, MAX_BLOB_BYTES);
  await assert.rejects(
    () => putBlob(env, "body/o/toobig", new Uint8Array(MAX_BLOB_BYTES + 1)),
    { message: "Blob exceeds 25 MiB limit" },
  );
  assert.equal(env.BODIES_R2.store.has("body/o/toobig"), false);
});

test("no backend: put throws, get/delete degrade gracefully", async () => {
  await assert.rejects(() => putBlob({}, "k", "x"), /No blob storage bound/);
  assert.equal(await getBlob({}, "k"), null);
  assert.equal(await deleteBlob({}, "k"), false);
  assert.equal(await getBody({}, "k"), null);
});

test("putBody/getBody round-trip via blobKey", async () => {
  const env = { BODIES: fakeKV() };
  const put = await putBody(env, "org9", "msg9", "<p>Hi</p>");
  assert.equal(put.key, "body/org9/msg9");
  assert.equal(await getBody(env, put.key), "<p>Hi</p>");
  assert.equal(await getBody(env, "body/org9/missing"), null);
});

test("migrateBodies: moves bodies to blobs, clears D1, idempotent", async () => {
  const env = { BODIES: fakeKV() };
  const { db, deps } = fakeDb({
    inbox_messages: [
      { id: "m1", org_id: "o1", body: "inbound body", body_key: null },
      { id: "m2", org_id: "o1", body: "", body_key: null },              // empty: skipped
      { id: "m3", org_id: "o1", body: null, body_key: "body/o1/m3" },    // done: skipped
      { id: "m4", org_id: "o1", body: "second", body_key: "" },          // empty key: migrate
    ],
    campaign_steps: [
      { id: "s1", org_id: "o1", campaign_id: "c1", step_order: 1, body: "step body", body_key: null },
    ],
  });
  const first = await migrateBodies(env, deps);
  assert.equal(first.migrated, 3);
  assert.equal(first.bytes, Buffer.byteLength("inbound body") + Buffer.byteLength("second") + Buffer.byteLength("step body"));
  assert.deepEqual(first.errors, []);

  const m1 = db.inbox_messages.find((r) => r.id === "m1");
  assert.equal(m1.body, null);
  assert.equal(m1.body_key, "body/o1/m1");
  assert.equal(m1.body_hash, sha256("inbound body"));
  assert.equal(m1.body_size, Buffer.byteLength("inbound body"));
  assert.equal(await getBody(env, m1.body_key), "inbound body");
  assert.equal(await getBody(env, db.campaign_steps[0].body_key), "step body");
  assert.equal(db.inbox_messages.find((r) => r.id === "m2").body, ""); // untouched

  const second = await migrateBodies(env, deps);
  assert.deepEqual(second, { migrated: 0, bytes: 0, errors: [] });
});

test("migrateBodies: limit caps total rows per call (resumable)", async () => {
  const env = { BODIES: fakeKV() };
  const rows = [1, 2, 3].map((i) => ({ id: `m${i}`, org_id: "o1", body: `b${i}`, body_key: null }));
  const { deps } = fakeDb({ inbox_messages: rows });
  assert.equal((await migrateBodies(env, deps, { limit: 2 })).migrated, 2);
  assert.equal((await migrateBodies(env, deps, { limit: 2 })).migrated, 1);
  assert.equal((await migrateBodies(env, deps, { limit: 2 })).migrated, 0);
});

test("migrateBodies: per-row failure is isolated, D1 body kept for retry", async () => {
  const kv = fakeKV();
  const realPut = kv.put.bind(kv);
  kv.put = async (key, ...rest) => {
    if (key === "body/o1/bad") throw new Error("kv exploded");
    return realPut(key, ...rest);
  };
  const env = { BODIES: kv };
  const { db, deps } = fakeDb({
    inbox_messages: [
      { id: "bad", org_id: "o1", body: "keep me", body_key: null },
      { id: "good", org_id: "o1", body: "move me", body_key: null },
    ],
  });
  const res = await migrateBodies(env, deps);
  assert.equal(res.migrated, 1);
  assert.equal(res.errors.length, 1);
  assert.deepEqual(res.errors[0], { table: "inbox_messages", id: "bad", error: "kv exploded" });
  assert.equal(db.inbox_messages.find((r) => r.id === "bad").body, "keep me");
  assert.equal(db.inbox_messages.find((r) => r.id === "good").body, null);
});

// ---------- sequence.js: pure logic ----------

test("stepDelayMs: delay_minutes wins, days fallback, zero/invalid safe", () => {
  assert.equal(stepDelayMs({ delay_minutes: 90, delay_days: 3 }), 90 * 60000);
  assert.equal(stepDelayMs({ delay_days: 3 }), 3 * 86400000);
  assert.equal(stepDelayMs({ delay_minutes: 0, delay_days: 2 }), 2 * 86400000);
  assert.equal(stepDelayMs({}), 0);
  assert.equal(stepDelayMs(null), 0);
  assert.equal(stepDelayMs({ delay_days: -1 }), 0);
});

test("applySendingWindow: UTC clamp before/inside/after, end exclusive", () => {
  const w = { windowStart: "09:00", windowEnd: "17:00", timezone: "UTC" };
  assert.equal(applySendingWindow(new Date("2026-01-15T07:30:00Z"), w).toISOString(), "2026-01-15T09:00:00.000Z");
  assert.equal(applySendingWindow(new Date("2026-01-15T12:00:00Z"), w).toISOString(), "2026-01-15T12:00:00.000Z");
  assert.equal(applySendingWindow(new Date("2026-01-15T09:00:00Z"), w).toISOString(), "2026-01-15T09:00:00.000Z");
  assert.equal(applySendingWindow(new Date("2026-01-15T17:00:00Z"), w).toISOString(), "2026-01-16T09:00:00.000Z");
  assert.equal(applySendingWindow(new Date("2026-01-15T23:59:00Z"), w).toISOString(), "2026-01-16T09:00:00.000Z");
  // month rollover
  assert.equal(applySendingWindow(new Date("2026-01-31T18:00:00Z"), w).toISOString(), "2026-02-01T09:00:00.000Z");
});

test("applySendingWindow: no/invalid window leaves instant unchanged", () => {
  const d = new Date("2026-01-15T03:00:00Z");
  assert.equal(applySendingWindow(d, {}).toISOString(), d.toISOString());
  assert.equal(applySendingWindow(d).toISOString(), d.toISOString());
  assert.equal(applySendingWindow(d, { windowStart: "09:00" }).toISOString(), d.toISOString());
  assert.equal(applySendingWindow(d, { windowStart: "9am", windowEnd: "17:00" }).toISOString(), d.toISOString());
  assert.equal(applySendingWindow(d, { windowStart: "09:00", windowEnd: "09:00" }).toISOString(), d.toISOString());
});

test("applySendingWindow: America/New_York winter (EST) and summer (EDT)", () => {
  const w = { windowStart: "09:00", windowEnd: "17:00", timezone: "America/New_York" };
  // 12:00Z = 07:00 EST -> 09:00 EST = 14:00Z
  assert.equal(applySendingWindow(new Date("2026-01-15T12:00:00Z"), w).toISOString(), "2026-01-15T14:00:00.000Z");
  // 12:00Z = 08:00 EDT -> 09:00 EDT = 13:00Z
  assert.equal(applySendingWindow(new Date("2026-07-15T12:00:00Z"), w).toISOString(), "2026-07-15T13:00:00.000Z");
  // 23:30Z = 18:30 EST (after end) -> next local day 09:00 EST = Jan 16 14:00Z
  assert.equal(applySendingWindow(new Date("2026-01-15T23:30:00Z"), w).toISOString(), "2026-01-16T14:00:00.000Z");
  // 15:00Z = 10:00 EST inside -> unchanged
  assert.equal(applySendingWindow(new Date("2026-01-15T15:00:00Z"), w).toISOString(), "2026-01-15T15:00:00.000Z");
});

test("applySendingWindow: Asia/Tokyo (UTC+9, date line crossing)", () => {
  const w = { windowStart: "09:00", windowEnd: "17:00", timezone: "Asia/Tokyo" };
  // 01:00Z = 10:00 JST inside
  assert.equal(applySendingWindow(new Date("2026-01-15T01:00:00Z"), w).toISOString(), "2026-01-15T01:00:00.000Z");
  // Jan 15 20:00Z = Jan 16 05:00 JST, before start -> Jan 16 09:00 JST = Jan 16 00:00Z
  assert.equal(applySendingWindow(new Date("2026-01-15T20:00:00Z"), w).toISOString(), "2026-01-16T00:00:00.000Z");
  // 09:30Z = 18:30 JST after end -> Jan 16 09:00 JST = Jan 16 00:00Z
  assert.equal(applySendingWindow(new Date("2026-01-15T09:30:00Z"), w).toISOString(), "2026-01-16T00:00:00.000Z");
});

test("applySendingWindow: DST transition days in America/New_York", () => {
  const w = { windowStart: "09:00", windowEnd: "17:00", timezone: "America/New_York" };
  // Spring forward 2026-03-08: 12:30Z = 08:30 EDT -> 09:00 EDT = 13:00Z
  assert.equal(applySendingWindow(new Date("2026-03-08T12:30:00Z"), w).toISOString(), "2026-03-08T13:00:00.000Z");
  // Day before (EST): 12:30Z = 07:30 EST -> 09:00 EST = 14:00Z
  assert.equal(applySendingWindow(new Date("2026-03-07T12:30:00Z"), w).toISOString(), "2026-03-07T14:00:00.000Z");
  // Fall back 2026-11-01: 13:30Z = 08:30 EST -> 09:00 EST = 14:00Z
  assert.equal(applySendingWindow(new Date("2026-11-01T13:30:00Z"), w).toISOString(), "2026-11-01T14:00:00.000Z");
  // After-end clamp landing on spring-forward day: Mar 7 23:00Z = 18:00 EST
  // -> Mar 8 09:00 EDT = 13:00Z (not 14:00Z)
  assert.equal(applySendingWindow(new Date("2026-03-07T23:00:00Z"), w).toISOString(), "2026-03-08T13:00:00.000Z");
});

test("applySendingWindow: overnight window and bad timezone fallback", () => {
  const w = { windowStart: "22:00", windowEnd: "06:00", timezone: "UTC" };
  assert.equal(applySendingWindow(new Date("2026-01-15T23:00:00Z"), w).toISOString(), "2026-01-15T23:00:00.000Z");
  assert.equal(applySendingWindow(new Date("2026-01-15T03:00:00Z"), w).toISOString(), "2026-01-15T03:00:00.000Z");
  assert.equal(applySendingWindow(new Date("2026-01-15T12:00:00Z"), w).toISOString(), "2026-01-15T22:00:00.000Z");
  const bad = { windowStart: "09:00", windowEnd: "17:00", timezone: "Not/AZone" };
  assert.equal(applySendingWindow(new Date("2026-01-15T07:00:00Z"), bad).toISOString(), "2026-01-15T09:00:00.000Z");
});

test("nextStepAt: delay then window clamp", () => {
  const campaign = { send_window_start: "09:00", send_window_end: "17:00", timezone: "America/New_York" };
  // Sent Thu 2026-01-15 15:00Z (10:00 EST), +2 days -> Sat 10:00 EST inside window
  assert.equal(
    nextStepAt({ sentAt: "2026-01-15T15:00:00Z", step: { delay_days: 2 }, campaign }),
    "2026-01-17T15:00:00.000Z",
  );
  // Sent 21:00Z (16:00 EST) + 90 min -> 17:30 EST after end -> next day 09:00 EST = 14:00Z
  assert.equal(
    nextStepAt({ sentAt: "2026-01-15T21:00:00Z", step: { delay_minutes: 90 }, campaign }),
    "2026-01-16T14:00:00.000Z",
  );
  // No window on campaign -> plain delay
  assert.equal(
    nextStepAt({ sentAt: "2026-01-15T21:00:00Z", step: { delay_days: 1 }, campaign: {} }),
    "2026-01-16T21:00:00.000Z",
  );
});

test("shouldStopSequence matrix", () => {
  assert.deepEqual(shouldStopSequence({}), { stop: false });
  assert.deepEqual(shouldStopSequence({ contactStatus: "active", campaignStatus: "active" }), { stop: false });
  assert.deepEqual(shouldStopSequence({ replied: true }), { stop: true, reason: "replied" });
  assert.deepEqual(shouldStopSequence({ bounced: true }), { stop: true, reason: "bounced" });
  assert.deepEqual(shouldStopSequence({ unsubscribed: true }), { stop: true, reason: "unsubscribed" });
  assert.deepEqual(shouldStopSequence({ suppressed: true }), { stop: true, reason: "suppressed" });
  assert.deepEqual(shouldStopSequence({ contactStatus: "unsubscribed" }), { stop: true, reason: "contact_not_active" });
  assert.deepEqual(shouldStopSequence({ contactStatus: "bounced" }), { stop: true, reason: "contact_not_active" });
  assert.deepEqual(shouldStopSequence({ campaignStatus: "paused" }),
    { stop: true, hold: true, reason: "campaign_paused" });
  assert.deepEqual(shouldStopSequence({ campaignStatus: "completed" }),
    { stop: true, reason: "campaign_completed" });
  // Permanent stop outranks pause hold
  assert.deepEqual(shouldStopSequence({ replied: true, campaignStatus: "paused" }),
    { stop: true, reason: "replied" });
});

test("scheduleSlot: spacing within day, cap rollover to next days", () => {
  const now = "2026-01-15T09:00:00.000Z";
  assert.equal(scheduleSlot({ now, usedToday: 0, dailyCap: 50, spacingMinutes: 10 }), now);
  assert.equal(scheduleSlot({ now, usedToday: 3, dailyCap: 50, spacingMinutes: 10 }),
    "2026-01-15T09:30:00.000Z");
  // Exactly at cap -> first slot tomorrow
  assert.equal(scheduleSlot({ now, usedToday: 50, dailyCap: 50, spacingMinutes: 10 }),
    "2026-01-16T09:00:00.000Z");
  // cap + 2 -> tomorrow + 2 spacings
  assert.equal(scheduleSlot({ now, usedToday: 52, dailyCap: 50, spacingMinutes: 10 }),
    "2026-01-16T09:20:00.000Z");
  // Two full days overflow
  assert.equal(scheduleSlot({ now, usedToday: 101, dailyCap: 50, spacingMinutes: 5 }),
    "2026-01-17T09:05:00.000Z");
  // Degenerate cap falls back to v1 default (50); zero spacing respected
  assert.equal(scheduleSlot({ now, usedToday: 1, dailyCap: 0, spacingMinutes: 0 }), now);
  assert.equal(scheduleSlot({ now, usedToday: 50, dailyCap: 0, spacingMinutes: 0 }),
    "2026-01-16T09:00:00.000Z");
});

// ---------- sequence.js: D1 helpers ----------

function sequenceFixture(overrides = {}) {
  const steps = [
    { id: "step1", org_id: "o1", campaign_id: "c1", step_order: 1, subject: "Intro", delay_days: 0 },
    { id: "step2", org_id: "o1", campaign_id: "c1", step_order: 2, subject: "Bump", delay_days: 3 },
    { id: "step3", org_id: "o1", campaign_id: "c1", step_order: 3, subject: "Last try", delay_minutes: 90 },
  ];
  const campaign = { id: "c1", org_id: "o1", status: "active" };
  const send = {
    id: "send1", org_id: "o1", campaign_id: "c1", step_id: "step1",
    contact_id: "ct1", mailbox_id: "mb1", to_email: "lead@example.com",
    subject: "Intro", status: "simulated_sent", sent_at: "2026-01-15T12:00:00.000Z",
  };
  const { db, deps } = fakeDb({
    campaign_steps: steps,
    campaigns: [campaign],
    contacts: [{ id: "ct1", org_id: "o1", email: "lead@example.com", status: "active" }],
    scheduled_sends: [{ ...send }],
    ...overrides,
  });
  return { db, deps, steps, campaign, send };
}

test("scheduleFollowUp: step 2 queued at delay with token/subject/mailbox", async () => {
  const { db, deps, steps, campaign, send } = sequenceFixture();
  const res = await scheduleFollowUp({}, deps, { send, campaign, steps });
  assert.equal(res.scheduled, true);
  assert.equal(res.step_id, "step2");
  assert.equal(res.scheduled_at, "2026-01-18T12:00:00.000Z"); // sent_at + 3 days
  const row = db.scheduled_sends.find((r) => r.id === res.send_id);
  assert.equal(row.status, "queued");
  assert.equal(row.subject, "Bump");
  assert.equal(row.mailbox_id, "mb1");
  assert.equal(row.to_email, "lead@example.com");
  assert.equal(row.contact_id, "ct1");
  assert.match(row.tracking_token, /^[0-9a-f]{32}$/); // uid with dashes stripped
  assert.equal(row.created_at, "2026-01-15T12:00:00.000Z");
});

test("scheduleFollowUp: loads steps from D1 when not provided; delay_minutes + window", async () => {
  const { deps, campaign, send } = sequenceFixture();
  const windowed = { ...campaign, send_window_start: "09:00", send_window_end: "17:00", timezone: "UTC" };
  // Current = step2 sent 16:00Z, step3 delay 90m -> 17:30Z after end -> next day 09:00Z
  const send2 = { ...send, id: "send2", step_id: "step2", sent_at: "2026-01-15T16:00:00.000Z" };
  const res = await scheduleFollowUp({}, deps, { send: send2, campaign: windowed });
  assert.equal(res.scheduled, true);
  assert.equal(res.step_id, "step3");
  assert.equal(res.scheduled_at, "2026-01-16T09:00:00.000Z");
});

test("scheduleFollowUp: stop on reply (inbound inbox message)", async () => {
  const { db, deps, steps, campaign, send } = sequenceFixture({
    inbox_messages: [{
      id: "m1", org_id: "o1", direction: "inbound", contact_id: "ct1", campaign_id: "c1",
    }],
  });
  const res = await scheduleFollowUp({}, deps, { send, campaign, steps });
  assert.deepEqual(res, { scheduled: false, reason: "replied" });
  assert.equal(db.scheduled_sends.length, 1); // nothing queued
});

test("scheduleFollowUp: stop on suppression / bounce event / inactive contact", async () => {
  let f = sequenceFixture({
    suppressions: [{ id: "sup1", org_id: "o1", email: "lead@example.com", reason: "manual" }],
  });
  assert.deepEqual(await scheduleFollowUp({}, f.deps, { send: f.send, campaign: f.campaign, steps: f.steps }),
    { scheduled: false, reason: "suppressed" });

  f = sequenceFixture({
    suppressions: [{ id: "sup1", org_id: "o1", email: "lead@example.com", reason: "unsubscribe" }],
  });
  assert.deepEqual(await scheduleFollowUp({}, f.deps, { send: f.send, campaign: f.campaign, steps: f.steps }),
    { scheduled: false, reason: "unsubscribed" });

  f = sequenceFixture({
    tracking_events: [{ id: "e1", org_id: "o1", contact_id: "ct1", campaign_id: "c1", event_type: "bounce" }],
  });
  assert.deepEqual(await scheduleFollowUp({}, f.deps, { send: f.send, campaign: f.campaign, steps: f.steps }),
    { scheduled: false, reason: "bounced" });

  f = sequenceFixture({
    contacts: [{ id: "ct1", org_id: "o1", email: "lead@example.com", status: "unsubscribed" }],
  });
  assert.deepEqual(await scheduleFollowUp({}, f.deps, { send: f.send, campaign: f.campaign, steps: f.steps }),
    { scheduled: false, reason: "contact_not_active" });
});

test("scheduleFollowUp: paused campaign is a hold, completed stops", async () => {
  const { deps, steps, campaign, send } = sequenceFixture();
  assert.deepEqual(
    await scheduleFollowUp({}, deps, { send, campaign: { ...campaign, status: "paused" }, steps }),
    { scheduled: false, reason: "campaign_paused", hold: true },
  );
  assert.deepEqual(
    await scheduleFollowUp({}, deps, { send, campaign: { ...campaign, status: "completed" }, steps }),
    { scheduled: false, reason: "campaign_completed" },
  );
});

test("scheduleFollowUp: already-scheduled guard (queued or paused)", async () => {
  const { db, deps, steps, campaign, send } = sequenceFixture();
  const first = await scheduleFollowUp({}, deps, { send, campaign, steps });
  assert.equal(first.scheduled, true);
  const second = await scheduleFollowUp({}, deps, { send, campaign, steps });
  assert.deepEqual(second, { scheduled: false, reason: "already_scheduled" });
  assert.equal(db.scheduled_sends.filter((r) => r.step_id === "step2").length, 1);
});

test("scheduleFollowUp: sequence complete after last step", async () => {
  const { deps, steps, campaign, send } = sequenceFixture();
  const lastSend = { ...send, id: "send3", step_id: "step3" };
  assert.deepEqual(await scheduleFollowUp({}, deps, { send: lastSend, campaign, steps }),
    { scheduled: false, reason: "sequence_complete" });
});

test("scheduleFollowUp: unknown current step does not enroll blindly", async () => {
  const { deps, steps, campaign, send } = sequenceFixture();
  assert.deepEqual(
    await scheduleFollowUp({}, deps, { send: { ...send, step_id: "nope" }, campaign, steps }),
    { scheduled: false, reason: "current_step_not_found" },
  );
});

test("cancelPendingForContact: counts, campaign scope, terminal rows untouched", async () => {
  const { db, deps } = fakeDb({
    scheduled_sends: [
      { id: "a", org_id: "o1", contact_id: "ct1", campaign_id: "c1", status: "queued" },
      { id: "b", org_id: "o1", contact_id: "ct1", campaign_id: "c1", status: "paused" },
      { id: "c", org_id: "o1", contact_id: "ct1", campaign_id: "c2", status: "queued" },
      { id: "d", org_id: "o1", contact_id: "ct1", campaign_id: "c1", status: "simulated_sent" },
      { id: "e", org_id: "o1", contact_id: "ct2", campaign_id: "c1", status: "queued" },
      { id: "f", org_id: "o2", contact_id: "ct1", campaign_id: "c1", status: "queued" },
    ],
  });
  assert.equal(await cancelPendingForContact({}, deps, { orgId: "o1", contactId: "ct1", campaignId: "c1", reason: "replied" }), 2);
  assert.equal(db.scheduled_sends.find((r) => r.id === "c").status, "queued"); // other campaign
  assert.equal(await cancelPendingForContact({}, deps, { orgId: "o1", contactId: "ct1", reason: "replied" }), 1);
  assert.equal(db.scheduled_sends.find((r) => r.id === "d").status, "simulated_sent");
  assert.equal(db.scheduled_sends.find((r) => r.id === "e").status, "queued");
  assert.equal(db.scheduled_sends.find((r) => r.id === "f").status, "queued");
  assert.equal(await cancelPendingForContact({}, deps, { orgId: "o1", contactId: "ct1" }), 0);
});
