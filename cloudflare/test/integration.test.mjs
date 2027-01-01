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

test("v2 end-to-end: signup, pool, sequences, blobs, billing, AI, settings, realtime", async () => {
  const env = makeEnv();

  const health = await call(env, "GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.transport, "live");
  assert.equal(health.data.storage_backend, "kv");
  assert.equal(health.data.ai, true);
  assert.equal(health.data.realtime, true);

  const ui = await call(env, "GET", "/");
  assert.equal(ui.status, 200);
  assert.ok(!ui.text.includes("Simulated transport"), "UI must not claim simulated transport");

  // Two customers sign up (cross-customer pool needs 2+ orgs).
  const a = await call(env, "POST", "/api/auth/signup", { body: { email: `a-${suffix}@example.com`, password: "password-a-123", name: "A Owner", org_name: "Org A" } });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const b = await call(env, "POST", "/api/auth/signup", { body: { email: `b-${suffix}@example.com`, password: "password-b-123", name: "B Owner", org_name: "Org B" } });
  assert.equal(b.status, 201, JSON.stringify(b.json));
  const tokenA = a.data.token, tokenB = b.data.token;

  // Invite + accept + roles.
  const invite = await call(env, "POST", "/api/members/invite", { token: tokenA, body: { email: `mate-${suffix}@example.com`, role: "member" } });
  assert.equal(invite.status, 201, JSON.stringify(invite.json));
  const accepted = await call(env, "POST", "/api/auth/accept-invite", { body: { token: invite.data.invite.token, email: `mate-${suffix}@example.com`, password: "password-m-123", name: "Mate" } });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
  assert.equal(accepted.data.user.role, "member");
  const members = await call(env, "GET", "/api/members", { token: tokenA });
  assert.equal(members.data.length, 2);

  // Mailboxes with explicit transports; app-password mailbox becomes smtp_imap.
  const mbA = await call(env, "POST", "/api/mailboxes", { token: tokenA, body: { email: `sender-a-${suffix}@alpha.example.com`, display_name: "Sender A", provider: "gmail", transport: "simulated", daily_cap: 50, spacing_minutes: 0 } });
  assert.equal(mbA.status, 201, JSON.stringify(mbA.json));
  const mbB = await call(env, "POST", "/api/mailboxes", { token: tokenB, body: { email: `sender-b-${suffix}@beta.example.org`, display_name: "Sender B", provider: "microsoft", transport: "simulated", daily_cap: 50, spacing_minutes: 0 } });
  assert.equal(mbB.status, 201);
  const mbSmtp = await call(env, "POST", "/api/mailboxes", { token: tokenA, body: { email: `smtp-${suffix}@alpha.example.com`, provider: "smtp", smtp_host: "smtp.example.com", smtp_port: 587, imap_host: "imap.example.com", imap_port: 993, credential: "app-password-123" } });
  assert.equal(mbSmtp.status, 201, JSON.stringify(mbSmtp.json));
  assert.equal(mbSmtp.data.transport, "smtp_imap");
  assert.equal(mbSmtp.data.has_credentials, true);
  assert.ok(!JSON.stringify(mbSmtp.json).includes("app-password-123"));

  // Connection test on simulated mailbox + OAuth URL gate (no app configured).
  const testSim = await call(env, "POST", `/api/mailboxes/${mbA.data.id}/test`, { token: tokenA, body: {} });
  assert.equal(testSim.data.ok, true);
  const oauthGate = await call(env, "GET", `/api/mailboxes/${mbA.data.id}/oauth-url?provider=gmail`, { token: tokenA });
  assert.equal(oauthGate.status, 503);
  assert.match(oauthGate.json.error, /OAuth app is not configured/);

  // Instance settings: first org (A) can save OAuth app; then OAuth URL works.
  const saveInst = await call(env, "PUT", "/api/settings/instance", { token: tokenA, body: { google_client_id: "test-client-id", google_client_secret: "test-client-secret", stripe_secret_key: "sk_test_local", stripe_webhook_secret: "whsec_local", stripe_price_starter: "price_starter" } });
  assert.equal(saveInst.status, 200, JSON.stringify(saveInst.json));
  const saveInstB = await call(env, "PUT", "/api/settings/instance", { token: tokenB, body: { google_client_id: "hijack" } });
  assert.equal(saveInstB.status, 403);
  const oauthUrl = await call(env, "GET", `/api/mailboxes/${mbA.data.id}/oauth-url?provider=gmail`, { token: tokenA });
  assert.equal(oauthUrl.status, 200, JSON.stringify(oauthUrl.json));
  assert.match(oauthUrl.data.url, /accounts\.google\.com/);
  assert.match(oauthUrl.data.url, /gmail\.send/);

  // Settings status never leaks secrets.
  const settings = await call(env, "GET", "/api/settings", { token: tokenA });
  assert.equal(settings.data.instance.google_oauth_configured, true);
  assert.equal(settings.data.instance.stripe_configured, true);
  assert.ok(!JSON.stringify(settings.json).includes("test-client-secret"));
  assert.ok(!JSON.stringify(settings.json).includes("sk_test_local"));
  assert.equal(settings.data.storage.backend, "kv");

  // Cross-org pool: enroll both, run, prove cross-org pairing + verification.
  for (const [token, id] of [[tokenA, mbA.data.id], [tokenB, mbB.data.id]]) {
    const enroll = await call(env, "POST", "/api/pool/enroll", { token, body: { mailbox_id: id, tier: "regular" } });
    assert.equal(enroll.status, 200, JSON.stringify(enroll.json));
  }
  const poolRun = await call(env, "POST", "/api/pool/run", { token: tokenA, body: {} });
  assert.equal(poolRun.status, 200, JSON.stringify(poolRun.json));
  assert.ok(poolRun.data.created > 0, "pool tasks created");
  const pool = await call(env, "GET", "/api/pool", { token: tokenA });
  assert.ok(pool.data.stats.participants >= 2);
  assert.ok(pool.data.stats.organizations >= 2, "pool spans organizations");
  const tasksA = await call(env, "GET", "/api/warmup/tasks", { token: tokenA });
  const crossOrg = tasksA.data.filter((t) => t.to_org_id && t.to_org_id !== t.org_id);
  assert.ok(crossOrg.length > 0, "cross-org warmup tasks exist");
  // Simulated sync on recipient verifies + replies.
  const syncB = await call(env, "POST", `/api/mailboxes/${mbB.data.id}/sync`, { token: tokenB, body: {} });
  assert.equal(syncB.data.ok, true);
  assert.ok(syncB.data.warmup_verified > 0, "warmup verified on sync");
  const tasksAfter = await call(env, "GET", "/api/warmup/tasks", { token: tokenA });
  assert.ok(tasksAfter.data.some((t) => ["verified", "replied", "rescued"].includes(t.status)));

  // Campaign with follow-up steps auto-scheduled (accelerated delay_minutes).
  const list = await call(env, "POST", "/api/lists", { token: tokenA, body: { name: "QA List " + suffix } });
  const contact = await call(env, "POST", "/api/contacts", { token: tokenA, body: { email: `lead-${suffix}@prospect.example.com`, first_name: "Lead", company: "Prospect Co", list_id: list.data.id } });
  assert.equal(contact.status, 201, JSON.stringify(contact.json));
  const campaign = await call(env, "POST", "/api/campaigns", { token: tokenA, body: { name: "QA Sequence " + suffix, list_id: list.data.id, daily_cap: 50, spacing_minutes: 0, mailbox_ids: [mbA.data.id] } });
  assert.equal(campaign.status, 201, JSON.stringify(campaign.json));
  const step1 = await call(env, "POST", `/api/campaigns/${campaign.data.id}/steps`, { token: tokenA, body: { subject: "Step one {{company}}", body: "Hi {{first_name}}, step one body that must live in blob storage.", delay_days: 0 } });
  assert.equal(step1.status, 201, JSON.stringify(step1.json));
  assert.ok(step1.data.body_key, "step body stored as blob");
  assert.match(step1.data.body, /blob storage/, "step body hydrated on read");
  const step2 = await call(env, "POST", `/api/campaigns/${campaign.data.id}/steps`, { token: tokenA, body: { subject: "Step two", body: "Following up.", delay_days: 0, delay_minutes: 1 } });
  const step3 = await call(env, "POST", `/api/campaigns/${campaign.data.id}/steps`, { token: tokenA, body: { subject: "Step three", body: "Last note.", delay_days: 0, delay_minutes: 1 } });
  assert.equal(step2.status, 201); assert.equal(step3.status, 201);

  // D1 must not hold step body text.
  const rawSteps = env.DB._db.prepare("SELECT body, body_key FROM campaign_steps WHERE campaign_id=?").all(campaign.data.id);
  assert.ok(rawSteps.every((r) => !r.body && r.body_key), "D1 step bodies cleared, blob keys present");

  const launch = await call(env, "POST", `/api/campaigns/${campaign.data.id}/launch`, { token: tokenA, body: {} });
  assert.equal(launch.status, 200, JSON.stringify(launch.json));
  assert.equal(launch.data.scheduled, 1);
  // Process queue job (step 1 sends simulated, step 2 auto-schedules).
  for (const job of env._jobs.splice(0)) await worker.queue({ messages: [{ body: job, ack() {}, retry() {} }] }, env, {});
  let sends = await call(env, "GET", `/api/campaigns/${campaign.data.id}/sends`, { token: tokenA });
  assert.equal(sends.data.filter((s) => s.step_id === step1.data.id && s.status === "simulated_sent").length, 1);
  const followUp = sends.data.find((s) => s.step_id === step2.data.id);
  assert.ok(followUp, "follow-up step auto-scheduled");
  assert.equal(followUp.status, "queued");
  // Accelerate: move follow-up due, process, step 3 schedules; then reply stops it.
  env.DB._db.prepare("UPDATE scheduled_sends SET scheduled_at=? WHERE id=?").run(new Date(Date.now() - 1000).toISOString(), followUp.id);
  await worker.scheduled({}, env, {});
  for (const job of env._jobs.splice(0)) await worker.queue({ messages: [{ body: job, ack() {}, retry() {} }] }, env, {});
  sends = await call(env, "GET", `/api/campaigns/${campaign.data.id}/sends`, { token: tokenA });
  assert.equal(sends.data.find((s) => s.id === followUp.id).status, "simulated_sent");
  const third = sends.data.find((s) => s.step_id === step3.data.id);
  assert.ok(third && third.status === "queued", "step 3 auto-scheduled");
  // Simulate a reply classification cancelling pending steps.
  const inboxMsg = await call(env, "GET", "/api/inbox", { token: tokenA });
  assert.equal(inboxMsg.status, 200);
  env.DB._db.prepare(`INSERT INTO inbox_messages (id, org_id, mailbox_id, contact_id, campaign_id, from_email, subject, body, classification, is_read, direction, received_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run("msg-" + suffix, a.data.user.org_id, mbA.data.id, contact.data.id, campaign.data.id,
    contact.data.email, "Re: Step one", "Sounds interesting, tell me more.", "unclassified", 0, "inbound", new Date().toISOString(), new Date().toISOString());
  const classify = await call(env, "PATCH", "/api/inbox/msg-" + suffix, { token: tokenA, body: { classification: "interested", is_read: true } });
  assert.equal(classify.status, 200, JSON.stringify(classify.json));
  sends = await call(env, "GET", `/api/campaigns/${campaign.data.id}/sends`, { token: tokenA });
  assert.equal(sends.data.find((s) => s.id === third.id).status, "cancelled", "reply stops sequence");

  // Pause/resume.
  const pause = await call(env, "POST", `/api/campaigns/${campaign.data.id}/pause`, { token: tokenA, body: {} });
  assert.equal(pause.data.status, "paused");
  const resume = await call(env, "POST", `/api/campaigns/${campaign.data.id}/resume`, { token: tokenA, body: {} });
  assert.equal(resume.data.status, "active");

  // Attachments round-trip via blob storage.
  const att = await call(env, "POST", "/api/attachments", { token: tokenA, body: { filename: "notes.txt", content_type: "text/plain", content_base64: Buffer.from("attachment-body-" + suffix).toString("base64") } });
  assert.equal(att.status, 201, JSON.stringify(att.json));
  const attGet = await call(env, "GET", "/api/attachments/" + att.data.id, { token: tokenA });
  assert.equal(attGet.text, "attachment-body-" + suffix);

  // Billing: plans, manual plan + limit enforcement, webhook signature.
  const billing = await call(env, "GET", "/api/billing", { token: tokenA });
  assert.equal(billing.data.plans.length, 3);
  assert.equal(billing.data.stripe_configured, true);
  const setPlan = await call(env, "POST", "/api/billing/plan", { token: tokenB, body: { plan: "starter" } });
  assert.equal(setPlan.status, 200, JSON.stringify(setPlan.json));
  // Org B seeded 4 mailboxes > starter limit 3, so creating another is blocked.
  const blocked = await call(env, "POST", "/api/mailboxes", { token: tokenB, body: { email: `extra-${suffix}@beta.example.org`, provider: "smtp" } });
  assert.equal(blocked.status, 402, JSON.stringify(blocked.json));
  const payload = JSON.stringify({ type: "checkout.session.completed", data: { object: { client_reference_id: b.data.user.org_id, customer: "cus_test", subscription: "sub_test", metadata: { org_id: b.data.user.org_id, plan: "growth" } } } });
  const ts = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("whsec_local"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${payload}`)))]
    .map((x) => x.toString(16).padStart(2, "0")).join("");
  const webhook = await call(env, "POST", "/api/billing/webhook", { body: payload, headers: { "stripe-signature": `t=${ts},v1=${sig}` } });
  assert.equal(webhook.status, 200, JSON.stringify(webhook.json));
  const billingB = await call(env, "GET", "/api/billing", { token: tokenB });
  assert.equal(billingB.data.plan, "growth");
  const badWebhook = await call(env, "POST", "/api/billing/webhook", { body: payload, headers: { "stripe-signature": `t=${ts},v1=deadbeef` } });
  assert.equal(badWebhook.status, 400);

  // AI endpoints (fake Workers AI).
  const subjects = await call(env, "POST", "/api/ai/subject-lines", { token: tokenA, body: { context: "agency growth", count: 3 } });
  assert.ok(subjects.data.subjects.length >= 1);
  const sequence = await call(env, "POST", "/api/ai/sequence", { token: tokenA, body: { product: "Warmbly", audience: "agencies", goal: "book calls", steps: 2 } });
  assert.ok(sequence.data.steps.length >= 1);
  const classifyAi = await call(env, "POST", "/api/ai/classify", { token: tokenA, body: { subject: "Re: hello", body: "Sounds great, send details" } });
  assert.equal(classifyAi.data.classification, "interested");
  const convo = await call(env, "POST", "/api/ai/warmup-conversation", { token: tokenA, body: { topic: "project" } });
  assert.ok(convo.data.turns.length >= 2);
  assert.ok(!/warmup|simulated/i.test(convo.data.turns.join(" ")));

  // Integrations settings + test gate (unconfigured -> honest detail, no call).
  const slackTest = await call(env, "POST", "/api/settings/test/slack", { token: tokenA, body: {} });
  assert.equal(slackTest.data.ok, false);
  assert.match(slackTest.data.detail, /Not configured/);
  const hubspotSync = await call(env, "POST", "/api/integrations/sync/hubspot", { token: tokenA, body: {} });
  assert.equal(hubspotSync.status, 400);

  // Realtime: unauthenticated rejected; DO publish/presence via fake namespace.
  const rtBad = await call(env, "GET", "/api/realtime?token=bad");
  assert.equal(rtBad.status, 401);
  const stub = env.ROOMS.get("org:" + a.data.user.org_id);
  const publish = await stub.fetch(new Request("https://room/publish", { method: "POST", body: JSON.stringify({ event: "inbox_message", data: { message_id: "x" } }) }));
  assert.equal(publish.status, 200);

  // System endpoint reflects live capabilities.
  const system = await call(env, "GET", "/api/system", { token: tokenA });
  assert.equal(system.data.transport, "live");
  assert.equal(system.data.bindings.kv_bodies, true);
  assert.equal(system.data.bindings.ai, true);
  assert.equal(system.data.bindings.realtime, true);
});
