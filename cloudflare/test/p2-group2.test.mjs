// P2 group 2 (S31 dialer, S32 visitors, S39 voice/chat + site builder).
// In-memory SQLite D1 stand-in, fixture Twilio/provider fetch, fake KV.
// No network, no real calls, texts, or charges.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createDialer, normalizePhone, quietHoursCheck, twilioSignature } from "../src/p0/dialer.js";
import { createVisitors, visitorRuleMatches, complianceComplete } from "../src/p0/visitors.js";
import { createVoiceAgents, renderSiteHtml, slugify } from "../src/p0/voice-agents.js";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  function prepare(sql) {
    let binds = [];
    const stmt = {
      bind(...args) { binds = args.map(norm); return stmt; },
      async all() { return { results: db.prepare(sql).all(...binds) }; },
      async first() { return db.prepare(sql).get(...binds) ?? null; },
      async run() { const info = db.prepare(sql).run(...binds); return { meta: { changes: Number(info.changes) } }; },
    };
    return stmt;
  }
  return { prepare, async batch(s) { const o = []; for (const x of s) o.push(await x.run()); return o; }, _db: db };
}
function fakeKV() {
  const store = new Map();
  return { store,
    async put(k, v) { store.set(k, v); },
    async get(k, type) {
      const v = store.get(k); if (v === undefined) return null;
      if (type === "text") return typeof v === "string" ? v : new TextDecoder().decode(v);
      if (type === "arrayBuffer") return typeof v === "string" ? new TextEncoder().encode(v).buffer : v;
      return v;
    },
    async delete(k) { store.delete(k); } };
}

const BASE_SCHEMA = [
  `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT, created_at TEXT)`,
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT DEFAULT 'active', custom TEXT, created_at TEXT, updated_at TEXT, UNIQUE(org_id,email))`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT, name TEXT, status TEXT DEFAULT 'draft', list_id TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE campaign_steps (id TEXT PRIMARY KEY, org_id TEXT, campaign_id TEXT, step_order INTEGER DEFAULT 1, subject TEXT, body TEXT, delay_days INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT, campaign_id TEXT, step_id TEXT, contact_id TEXT, mailbox_id TEXT, to_email TEXT, subject TEXT, status TEXT DEFAULT 'queued', scheduled_at TEXT, sent_at TEXT, tracking_token TEXT UNIQUE, step_order INTEGER, created_at TEXT)`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT, name TEXT, description TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT, list_id TEXT, contact_id TEXT, created_at TEXT, UNIQUE(list_id,contact_id))`,
  `CREATE TABLE lead_labels (id TEXT PRIMARY KEY, org_id TEXT, lead_id TEXT, label_id TEXT, label_name TEXT, source TEXT, confidence REAL, previous_label_id TEXT, actions_fired TEXT, note TEXT, actor TEXT, idempotency_key TEXT, created_at TEXT)`,
  `CREATE TABLE subsequence_enrollments (id TEXT PRIMARY KEY, org_id TEXT, parent_campaign_id TEXT, subsequence_campaign_id TEXT, rule_id TEXT, contact_id TEXT, trigger_source TEXT, trigger_detail TEXT, status TEXT DEFAULT 'enrolled', scheduled_send_id TEXT, enrolled_at TEXT, created_at TEXT, UNIQUE(subsequence_campaign_id,contact_id))`,
  `CREATE TABLE org_settings (org_id TEXT, key TEXT, value_encrypted TEXT, value_plain TEXT, updated_at TEXT, PRIMARY KEY(org_id,key))`,
];

async function setup(opts = {}) {
  const env = { DB: fakeD1(), BODIES: fakeKV(), ...(opts.env || {}) };
  for (const sql of BASE_SCHEMA) await env.DB.prepare(sql).run();
  const twilioCalls = [];
  const fetchImpl = opts.fetchImpl || (async (url, init = {}) => {
    twilioCalls.push({ url: String(url), init });
    if (String(url).includes("api.twilio.com") || String(url).includes("twilio.test")) {
      if (String(url).endsWith(".mp3")) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return Response.json({ sid: "CA_fixture_1", status: "queued",
        phone_number: "+14155550123", capabilities: { voice: true, sms: true } });
    }
    if (String(url).includes("hooks.slack.com")) return new Response("ok");
    if (String(url).includes("provider.test")) {
      return Response.json({ company: { name: "Fixture Co", domain: "fixture.example",
        industry: "Software", employees: 250 },
        person: { name: "Pat Fixture", email: "pat@fixture.example", title: "VP Sales" } });
    }
    return new Response("not found", { status: 404 });
  });
  const events = [];
  const deps = {
    all: async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).all()).results,
    one: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).first(),
    run: async (e, sql, ...b) => e.DB.prepare(sql).bind(...b).run(),
    uid: () => crypto.randomUUID(),
    // 15:00 UTC = 10:00 New York: inside calling hours by default.
    nowISO: () => opts.now || "2026-01-05T15:00:00.000Z",
    today: () => "2026-01-05",
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    encryptCredential: async (plain) => "enc:" + Buffer.from(String(plain)).toString("base64"),
    isEmail: (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "").trim()),
    domainOf: (email) => String(email || "").split("@")[1] || "",
    fireWebhooks: async (e, orgId, event, payload) => { events.push({ orgId, event, payload }); },
    fetchImpl,
    v2: {
      decryptText: async (stored) => stored && stored.startsWith("enc:")
        ? Buffer.from(stored.slice(4), "base64").toString() : null,
      notifyIntegrations: async () => {},
    },
  };
  const modules = [createDialer(deps), createVisitors(deps), createVoiceAgents(deps)];
  for (const m of modules) {
    for (const sql of m.tables || []) await deps.run(env, sql);
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const have = new Set((await deps.all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
      for (const [col, type] of cols) {
        if (!have.has(col)) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
      }
    }
  }
  const org = "org1", t = "2026-01-05T15:00:00.000Z";
  await deps.run(env, `INSERT INTO organizations VALUES (?,?,?)`, org, "Acme", t);
  const auth = { org_id: org, user_id: "u1", email: "one@acme.test", role: "owner", via: "session" };
  async function call(method, path, body, authOverride) {
    const url = new URL("https://example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const req = new Request(url, { method, headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    for (const m of modules) {
      const res = await m.routes(req, env, url, seg, authOverride || auth);
      if (res) return { status: res.status, body: await res.json().catch(() => ({})) };
    }
    return { status: 404, body: { ok: false, error: "no route" } };
  }
  async function publicCall(method, path, body, headers = {}) {
    const url = new URL("https://example.test" + path);
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const isForm = body instanceof URLSearchParams;
    const req = new Request(url, { method,
      headers: isForm ? { "content-type": "application/x-www-form-urlencoded", ...headers }
        : { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : isForm ? body.toString() : JSON.stringify(body) });
    for (const m of modules) {
      const res = await m.publicRoutes(req, env, url, seg);
      if (res) {
        const text = await res.text();
        let parsed = null; try { parsed = JSON.parse(text); } catch {}
        return { status: res.status, text, body: parsed, headers: res.headers };
      }
    }
    return { status: 404, text: "", body: null };
  }
  async function configureTwilio(extra = {}) {
    return call("PUT", "/api/dialer/settings", {
      account_sid: "AC_fixture", auth_token: "fixture-token",
      from_number: "+14155550123", timezone: "America/New_York", ...extra });
  }
  async function consent(phone, extra = {}) {
    return call("POST", "/api/phone-consents", { phone, channel: "all",
      source: "Demo form", evidence: "I agree to calls and texts.", ...extra });
  }
  return { env, deps, modules, events, twilioCalls, org, auth, call, publicCall, configureTwilio, consent };
}

test("phone normalization and quiet-hours window cannot widen past 8-21", () => {
  assert.equal(normalizePhone("(415) 555-0123"), "+14155550123");
  assert.equal(normalizePhone("0044 20 7946 0958"), "+442079460958");
  assert.equal(normalizePhone("123"), null);
  const night = quietHoursCheck({ at: new Date("2026-01-05T04:00:00Z"), timeZone: "America/New_York" });
  assert.equal(night.ok, false); assert.equal(night.code, "quiet_hours");
  const widened = quietHoursCheck({ at: new Date("2026-01-05T12:30:00Z"),
    timeZone: "UTC", allowedStart: 0, allowedEnd: 24 });
  assert.equal(widened.ok, true); // 12:30 UTC inside clamped window
  const early = quietHoursCheck({ at: new Date("2026-01-05T06:00:00Z"),
    timeZone: "UTC", allowedStart: 0, allowedEnd: 24 });
  assert.equal(early.ok, false); // clamp keeps 08:00 floor
  assert.equal(quietHoursCheck({ timeZone: "Not/AZone" }).code, "timezone_unknown");
});

test("consent guards: no opt-in, DNC, and quiet hours all block calls and SMS", async () => {
  const s = await setup();
  await s.configureTwilio({ ten_dlc_status: "approved" });
  // No consent record.
  let res = await s.call("POST", "/api/calls", { to: "+14155550199" });
  assert.equal(res.status, 403); assert.equal(res.body.code, "consent_required");
  res = await s.call("POST", "/api/sms", { to: "+14155550199", body: "hi" });
  assert.equal(res.status, 403); assert.equal(res.body.code, "consent_required");
  // Consent without evidence is refused.
  res = await s.call("POST", "/api/phone-consents", { phone: "+14155550199" });
  assert.equal(res.status, 400); assert.equal(res.body.code, "consent_evidence_required");
  await s.consent("+14155550199");
  // DNC overrides consent.
  await s.call("POST", "/api/dnc", { phone: "+14155550199", reason: "asked" });
  res = await s.call("POST", "/api/calls", { to: "+14155550199" });
  assert.equal(res.status, 403); assert.equal(res.body.code, "do_not_call");
  // Quiet hours: recipient in Tokyo at 15:00 UTC is midnight local.
  await s.consent("+14155550188", { timezone: "Asia/Tokyo" });
  res = await s.call("POST", "/api/calls", { to: "+14155550188" });
  assert.equal(res.status, 403); assert.equal(res.body.code, "quiet_hours");
  assert.equal(s.twilioCalls.length, 0, "no Twilio request may fire when a guard blocks");
});

test("Twilio BYOK gate is honest and credentials are write-only", async () => {
  const s = await setup();
  await s.consent("+14155550199");
  let res = await s.call("GET", "/api/dialer/settings");
  assert.equal(res.body.data.configured, false);
  assert.match(res.body.data.gate, /your own Twilio/);
  res = await s.call("POST", "/api/calls", { to: "+14155550199" });
  assert.equal(res.status, 409); // no from-number / not configured, never fake success
  const saved = await s.configureTwilio();
  assert.equal(saved.body.data.configured, true);
  assert.equal(saved.body.data.has_auth_token, true);
  assert.equal(JSON.stringify(saved.body).includes("fixture-token"), false);
  assert.equal(saved.body.data.credential_encrypted, undefined);
  // Number purchase needs explicit confirmation.
  res = await s.call("POST", "/api/phone-numbers/buy", { number: "+14155550124" });
  assert.equal(res.status, 409); assert.equal(res.body.code, "purchase_confirmation_required");
});

test("click-to-call and SMS go through fixture Twilio; 10DLC gates US SMS", async () => {
  const s = await setup();
  await s.configureTwilio(); // 10DLC not approved yet
  await s.consent("+14155550199");
  let res = await s.call("POST", "/api/sms", { to: "+14155550199", body: "hello" });
  assert.equal(res.status, 409); assert.equal(res.body.code, "ten_dlc_not_approved");
  await s.configureTwilio({ ten_dlc_status: "approved" });
  res = await s.call("POST", "/api/calls", { to: "+14155550199" });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.provider_call_sid, "CA_fixture_1");
  res = await s.call("POST", "/api/sms", { to: "+14155550199", body: "hello" });
  assert.equal(res.status, 201);
  const paths = s.twilioCalls.map((c) => c.url);
  assert.ok(paths.some((u) => u.includes("/Calls.json")));
  assert.ok(paths.some((u) => u.includes("/Messages.json")));
  const guide = await s.call("GET", "/api/dialer/10dlc-guidance");
  assert.ok(guide.body.data.steps.length >= 5);
});

test("disposition branching labels, enrolls subsequence, do_not_call suppresses", async () => {
  const s = await setup();
  await s.configureTwilio({ ten_dlc_status: "approved" });
  const t = "2026-01-05T15:00:00.000Z";
  await s.deps.run(s.env, `INSERT INTO contacts (id,org_id,email,first_name,phone,created_at,updated_at) VALUES ('c1',?,'lead@x.test','Lead','+14155550199',?,?)`, s.org, t, t);
  await s.deps.run(s.env, `INSERT INTO campaigns VALUES ('parent',?,'Parent','active',NULL,?,?)`, s.org, t, t);
  await s.deps.run(s.env, `INSERT INTO campaigns VALUES ('child',?,'Child','active',NULL,?,?)`, s.org, t, t);
  await s.deps.run(s.env, `INSERT INTO campaign_steps VALUES ('st1',?,'child',1,'Following up','body',0,?,?)`, s.org, t, t);
  await s.consent("+14155550199", { contact_id: "c1" });
  await s.call("POST", "/api/dispositions", { disposition: "interested", label: "Hot lead",
    subsequence_campaign_id: "child", parent_campaign_id: "parent" });
  const placed = await s.call("POST", "/api/calls", { to: "+14155550199", contact_id: "c1" });
  const res = await s.call("POST", `/api/calls/${placed.body.data.id}/disposition`,
    { disposition: "interested", notes: "Wants pricing" });
  assert.equal(res.status, 200);
  const types = res.body.data.actions.map((a) => a.type);
  assert.ok(types.includes("label") && types.includes("subsequence"));
  const labels = await s.deps.all(s.env, `SELECT * FROM lead_labels WHERE org_id=?`, s.org);
  assert.equal(labels[0].label_name, "Hot lead");
  const enroll = await s.deps.all(s.env, `SELECT * FROM subsequence_enrollments WHERE org_id=?`, s.org);
  assert.equal(enroll.length, 1); assert.ok(enroll[0].scheduled_send_id);
  // do_not_call disposition adds DNC and revokes consent.
  const placed2 = await s.call("POST", "/api/calls", { to: "+14155550199", contact_id: "c1" });
  await s.call("POST", `/api/calls/${placed2.body.data.id}/disposition`, { disposition: "do_not_call" });
  const blocked = await s.call("POST", "/api/calls", { to: "+14155550199" });
  assert.equal(blocked.body.code, "do_not_call");
});

test("Twilio webhooks verify signature; STOP revokes; recording stores to KV", async () => {
  const s = await setup();
  await s.configureTwilio({ ten_dlc_status: "approved" });
  await s.consent("+14155550199");
  const placed = await s.call("POST", "/api/calls", { to: "+14155550199" });
  assert.equal(placed.status, 201);
  const orgQ = `?org=${s.org}`;
  async function signed(path, params, token = "fixture-token") {
    const url = "https://example.test" + path;
    const sig = await twilioSignature(url, params, token);
    return s.publicCall("POST", path, new URLSearchParams(params), { "x-twilio-signature": sig });
  }
  // Bad signature rejected.
  let res = await signed(`/webhooks/twilio/status${orgQ}`,
    { CallSid: "CA_fixture_1", CallStatus: "completed" }, "wrong-token");
  assert.equal(res.status, 403); assert.equal(res.body.code, "invalid_signature");
  // Good status + recording webhooks.
  res = await signed(`/webhooks/twilio/status${orgQ}`,
    { CallSid: "CA_fixture_1", CallStatus: "completed", CallDuration: "95" });
  assert.equal(res.status, 200);
  res = await signed(`/webhooks/twilio/recording${orgQ}`,
    { CallSid: "CA_fixture_1", RecordingSid: "RE_1",
      RecordingUrl: "https://api.twilio.com/recordings/RE_1", RecordingDuration: "90" });
  assert.equal(res.status, 200);
  const call = await s.deps.one(s.env, `SELECT * FROM calls WHERE provider_call_sid='CA_fixture_1'`);
  assert.equal(call.status, "completed");
  assert.equal(call.duration_seconds, 95);
  assert.equal(call.recording_status, "stored");
  assert.ok(call.recording_key.startsWith("recordings/"));
  assert.ok(s.env.BODIES.store.has(call.recording_key));
  // Transcription gates honestly without Workers AI.
  res = await s.call("POST", `/api/calls/${call.id}/transcribe`, {});
  assert.equal(res.status, 409); assert.equal(res.body.code, "transcription_not_configured");
  // Inbound SMS STOP revokes consent and adds DNC.
  res = await signed(`/webhooks/twilio/sms${orgQ}`,
    { From: "+14155550199", To: "+14155550123", Body: "STOP", MessageSid: "SM_1" });
  assert.equal(res.status, 200);
  const after = await s.call("POST", "/api/sms", { to: "+14155550199", body: "hi" });
  assert.equal(after.body.code, "do_not_call");
  // Inbound voice forwards when configured.
  await s.configureTwilio({ forward_to: "+14155550100" });
  res = await signed(`/webhooks/twilio/voice${orgQ}`,
    { From: "+14155550177", To: "+14155550123", CallSid: "CA_in_1" });
  assert.equal(res.status, 200);
  assert.match(res.text, /<Dial>\+14155550100<\/Dial>/);
});

test("visitor pixel, company-level default, compliance gate, auto-add rule", async () => {
  const s = await setup();
  const site = await s.call("POST", "/api/visitor-sites", { name: "Main", domain: "acme.test" });
  assert.equal(site.status, 201);
  assert.match(site.body.data.provider_gate, /provider/);
  const key = site.body.data.pixel_key;
  const pixel = await s.publicCall("GET", `/pixel/${key}.js`);
  assert.equal(pixel.status, 200);
  assert.match(pixel.text, /visitors\/collect/);
  // Provider webhook fixture with person data: stripped at company level.
  let res = await s.publicCall("POST", `/webhooks/visitors/${key}`, {
    page_url: "https://acme.test/pricing",
    company: { name: "Fixture Co", domain: "fixture.example", industry: "Software", employees: 250 },
    person: { name: "Pat Fixture", email: "pat@fixture.example", title: "VP Sales" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.identified_level, "company");
  let visit = await s.deps.one(s.env, `SELECT * FROM visitor_visits ORDER BY created_at DESC LIMIT 1`);
  assert.equal(visit.person_email, null, "person identity must not be stored by default");
  // Person-level cannot enable without full checklist.
  res = await s.call("PUT", `/api/visitor-sites/${site.body.data.id}/compliance`,
    { lawful_basis_person_level: true, checklist: { privacy_notice: true } });
  assert.equal(res.status, 409); assert.equal(res.body.code, "compliance_incomplete");
  const full = Object.fromEntries(
    ["privacy_notice", "lawful_basis", "provider_dpa", "opt_out", "retention", "no_sensitive"]
      .map((k) => [k, true]));
  assert.equal(complianceComplete(full), true);
  res = await s.call("PUT", `/api/visitor-sites/${site.body.data.id}/compliance`,
    { lawful_basis_person_level: true, checklist: full });
  assert.equal(res.body.data.person_level_enabled, true);
  // Rule: auto-add to campaign + Slack notify on match.
  const t = "2026-01-05T15:00:00.000Z";
  await s.deps.run(s.env, `INSERT INTO campaigns VALUES ('camp1',?,'Visitors','active',NULL,?,?)`, s.org, t, t);
  await s.deps.run(s.env, `INSERT INTO campaign_steps VALUES ('st1',?,'camp1',1,'Saw you visited','body',0,?,?)`, s.org, t, t);
  await s.call("POST", "/api/visitor-rules", { name: "Software 100+", industry_contains: "Software",
    min_employees: 100, campaign_id: "camp1",
    slack_webhook_url: "https://hooks.slack.com/services/T/B/x" });
  res = await s.publicCall("POST", `/webhooks/visitors/${key}`, {
    page_url: "https://acme.test/pricing",
    company: { name: "Fixture Co", domain: "fixture.example", industry: "Software", employees: 250 },
    person: { name: "Pat Fixture", email: "pat@fixture.example", title: "VP Sales" } });
  assert.equal(res.body.data.identified_level, "person");
  assert.equal(res.body.data.actions[0].notified, true);
  assert.ok(res.body.data.actions[0].contact_id);
  const contact = await s.deps.one(s.env, `SELECT * FROM contacts WHERE email='pat@fixture.example'`);
  assert.ok(contact);
  const sends = await s.deps.all(s.env, `SELECT * FROM scheduled_sends WHERE campaign_id='camp1'`);
  assert.equal(sends.length, 1);
  assert.ok(s.twilioCalls.some((c) => c.url.includes("hooks.slack.com")));
  assert.equal(visitorRuleMatches({ enabled: 1, min_employees: 500 }, { employees: 250 }), false);
  const companies = await s.call("GET", "/api/visitors/companies");
  assert.equal(companies.body.data[0].company_domain, "fixture.example");
});

test("visitor BYOK provider identification and anonymous gate", async () => {
  const s = await setup();
  const site = await s.call("POST", "/api/visitor-sites", { name: "Main", domain: "acme.test" });
  const key = site.body.data.pixel_key;
  // No provider: visit recorded anonymously, status says why.
  let res = await s.publicCall("POST", "/api/public/visitors/collect",
    { key, visitor_id: "v1", page_url: "https://acme.test/" });
  assert.equal(res.body.data.identified_level, "anonymous");
  assert.equal(res.body.data.identification_status, "provider_not_configured");
  // Connect BYOK provider fixture: company identified, person still stripped.
  await s.call("PUT", `/api/visitor-sites/${site.body.data.id}/provider`,
    { provider: "rb2b", api_key: "fixture-key", base_url: "https://provider.test" });
  res = await s.publicCall("POST", "/api/public/visitors/collect",
    { key, visitor_id: "v1", page_url: "https://acme.test/pricing" });
  assert.equal(res.body.data.identified_level, "company");
  const visit = await s.deps.one(s.env,
    `SELECT * FROM visitor_visits WHERE identified_level='company' LIMIT 1`);
  assert.equal(visit.company_name, "Fixture Co");
  assert.equal(visit.person_email, null);
});

test("chat widget script, conversation, AI fallback and Workers AI reply", async () => {
  const s = await setup();
  const widget = await s.call("POST", "/api/chat-widgets",
    { name: "Website chat", greeting: "Hi there!" });
  assert.equal(widget.status, 201);
  const key = widget.body.data.widget_key;
  const script = await s.publicCall("GET", `/chat/${key}.js`);
  assert.equal(script.status, 200);
  assert.match(script.text, /Hi there!/);
  assert.doesNotMatch(script.text, /position:\s*fixed/);
  let res = await s.publicCall("POST", `/api/public/chat/${key}/messages`,
    { visitor_id: "v9", message: "Do you offer onboarding?" });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.reply_source, "fallback");
  const convId = res.body.data.conversation_id;
  res = await s.publicCall("POST", `/api/public/chat/${key}/messages`,
    { visitor_id: "v9", conversation_id: convId, message: "My email is sam@x.test" });
  assert.match(res.body.data.reply, /noted your email/);
  const conv = await s.deps.one(s.env, `SELECT * FROM chat_conversations WHERE id=?`, convId);
  assert.equal(conv.visitor_email, "sam@x.test");
  const listed = await s.call("GET", "/api/chat-conversations");
  assert.equal(listed.body.data.length, 1);
  // Workers AI bound: reply comes from the model.
  const s2 = await setup({ env: { AI: { run: async () => ({ response: "Yes, onboarding is included." }) } } });
  const w2 = await s2.call("POST", "/api/chat-widgets", { name: "Chat" });
  res = await s2.publicCall("POST", `/api/public/chat/${w2.body.data.widget_key}/messages`,
    { visitor_id: "v1", message: "Onboarding?" });
  assert.equal(res.body.data.reply_source, "workers_ai");
  assert.match(res.body.data.reply, /onboarding is included/);
});

test("voice agent BYOK gates and consent-gated test call", async () => {
  const s = await setup();
  const agent = await s.call("POST", "/api/voice-agents", { name: "Setter", provider: "elevenlabs" });
  assert.equal(agent.body.data.configured, false);
  assert.match(agent.body.data.gate, /ElevenLabs/);
  // No consent: blocked before provider gate.
  let res = await s.call("POST", `/api/voice-agents/${agent.body.data.id}/test-call`,
    { to: "+14155550199" });
  assert.equal(res.body.code, "consent_required");
  await s.consent("+14155550199");
  res = await s.call("POST", `/api/voice-agents/${agent.body.data.id}/test-call`,
    { to: "+14155550199" });
  assert.equal(res.status, 409); assert.equal(res.body.code, "elevenlabs_not_configured");
});

test("AI site generation stores HTML in KV and serves preview, escaped", async () => {
  const s = await setup();
  const res = await s.call("POST", "/api/ai-sites/generate", {
    business_name: "Pine <script>alert(1)</script> Co",
    description: "Bookkeeping for agencies",
    services: ["Monthly books", "Payroll"], contact_email: "hi@pine.example" });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.stored_in_kv, true);
  assert.ok(res.body.data.site.html_key.startsWith("sites/"));
  assert.ok(s.env.BODIES.store.has(res.body.data.site.html_key));
  const preview = await s.publicCall("GET", `/sites/${res.body.data.site.slug}`);
  assert.equal(preview.status, 200);
  assert.match(preview.text, /Bookkeeping for agencies/);
  assert.doesNotMatch(preview.text, /<script>alert/);
  assert.match(preview.text, /Monthly books/);
  const pub = await s.call("POST", `/api/ai-sites/${res.body.data.site.id}/publish`,
    { status: "published" });
  assert.equal(pub.body.data.status, "published");
  assert.equal(slugify("Hello World!"), "hello-world");
  assert.doesNotMatch(renderSiteHtml({ business_name: "X", headline: "<b>hi</b>" }), /<b>hi<\/b>/);
});

test("UI sections and openapi are present, no floating buttons or raw code markers", async () => {
  const s = await setup();
  const [dialer, visitors, voice] = s.modules;
  assert.match(dialer.ui, /registerSection\("dialer", "Dialer"/);
  assert.match(visitors.ui, /registerSection\("visitors", "Visitors"/);
  assert.match(voice.ui, /registerSection\("voice-chat", "Voice & Chat"/);
  for (const m of s.modules) {
    assert.ok(m.ui.startsWith("<script>") && m.ui.trimEnd().endsWith("</script>"));
    assert.doesNotMatch(m.ui, /position:\s*(fixed|absolute)/);
    assert.doesNotMatch(m.ui, /\[object Object\]|undefined|NaN/);
    assert.ok(m.openapi.length >= 10);
    assert.ok(m.tables.length >= 3);
  }
});
