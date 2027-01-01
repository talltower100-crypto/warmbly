// S12-S16 fixture tests: fake D1 (node:sqlite), injected DNS-over-HTTPS,
// fake credit ledger. No network, no real email.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createDeliverability, classifyEsp, classifySeg, parseSpf, parseDmarc } from "../src/p0/deliverability.js";
import { createTrackingDomains, classifyBotEvent, resolveTrackingBase, hashIp } from "../src/p0/tracking-domains.js";
import { createGuardrails, classifyBounce, contentScore, checkDnsbl, evaluateConditions } from "../src/p0/guardrails.js";
import { createPlacement, normalizeFolder, placementScore, summarizeResults } from "../src/p0/placement.js";
import { createVerify, verifyEmailAddress, checkSyntax } from "../src/p0/verify.js";

const DKIM_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA" + "A".repeat(340);
const DNS = {
  "good.example.com|MX": ["10 aspmx.l.google.com.", "20 alt1.aspmx.l.google.com."],
  "good.example.com|TXT": ['"v=spf1 include:_spf.google.com -all"'],
  "_dmarc.good.example.com|TXT": ['"v=DMARC1; p=reject; rua=mailto:dmarc@good.example.com; pct=100"'],
  "google._domainkey.good.example.com|TXT": ['"v=DKIM1; k=rsa; p=' + DKIM_KEY + '"'],
  "track.good.example.com|CNAME": ["warmbly.talltower100.workers.dev."],
  "aspmx.l.google.com|A": ["142.250.0.1"],
  "1.0.250.142.in-addr.arpa|PTR": ["mail.google.com."],
  "mail.google.com|A": ["142.250.0.1"],
  "bad.example.com|MX": ["10 mail.protection.outlook.com."],
  "seg.example.com|MX": ["10 mx1.pphosted.com.", "20 aspmx.l.google.com."],
  "mime.example.com|MX": ["10 eu-smtp-inbound-1.mimecast.com."],
  "track.example.com|CNAME": ["warmbly.talltower100.workers.dev."],
  "wrong.example.com|CNAME": ["someone-else.example.net."],
  "company.com|MX": ["10 mail.company.com."],
  "gmail.com|MX": ["5 gmail-smtp-in.l.google.com."],
  "mailinator.com|MX": ["10 mail.mailinator.com."],
  "4.3.2.1.zen.spamhaus.org|A": ["127.0.0.2"],
  "listed.example.com.dbl.spamhaus.org|A": ["127.0.1.2"],
};
async function fixtureDns(url) {
  const u = new URL(url);
  const key = u.searchParams.get("name") + "|" + u.searchParams.get("type");
  const answers = DNS[key] || [];
  return { ok: true, status: 200, json: async () => ({
    Status: answers.length ? 0 : 3,
    Answer: answers.map((data) => ({ name: u.searchParams.get("name"), type: 0, TTL: 300, data })),
  }) };
}

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const prepare = (sql) => {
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
  };
  return { prepare, _db: db,
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; } };
}

const CORE_TABLES = [
  `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT, created_at TEXT)`,
  `CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, display_name TEXT, provider TEXT DEFAULT 'smtp',
    status TEXT DEFAULT 'connected', daily_cap INTEGER DEFAULT 50, spacing_minutes INTEGER DEFAULT 10,
    warmup_enabled INTEGER DEFAULT 1, health_score INTEGER DEFAULT 90, transport TEXT DEFAULT 'simulated',
    credential_encrypted TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, first_name TEXT, last_name TEXT,
    company TEXT, status TEXT DEFAULT 'active', created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT, name TEXT, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT, list_id TEXT, contact_id TEXT, created_at TEXT)`,
  `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT, name TEXT, status TEXT DEFAULT 'draft', list_id TEXT,
    daily_cap INTEGER DEFAULT 50, track_opens INTEGER DEFAULT 0, track_clicks INTEGER DEFAULT 1,
    created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE campaign_steps (id TEXT PRIMARY KEY, org_id TEXT, campaign_id TEXT, step_order INTEGER DEFAULT 1,
    subject TEXT, body TEXT, delay_days INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE campaign_mailboxes (id TEXT PRIMARY KEY, org_id TEXT, campaign_id TEXT, mailbox_id TEXT, created_at TEXT)`,
  `CREATE TABLE scheduled_sends (id TEXT PRIMARY KEY, org_id TEXT, campaign_id TEXT, step_id TEXT, contact_id TEXT,
    mailbox_id TEXT, to_email TEXT, subject TEXT, status TEXT DEFAULT 'queued', scheduled_at TEXT, sent_at TEXT,
    tracking_token TEXT, created_at TEXT)`,
  `CREATE TABLE tracking_events (id TEXT PRIMARY KEY, org_id TEXT, send_id TEXT, contact_id TEXT, campaign_id TEXT,
    event_type TEXT, url TEXT, user_agent TEXT, created_at TEXT)`,
  `CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT, email TEXT, reason TEXT, source TEXT, created_at TEXT)`,
  `CREATE TABLE inbox_messages (id TEXT PRIMARY KEY, org_id TEXT, mailbox_id TEXT, contact_id TEXT, campaign_id TEXT,
    from_email TEXT, subject TEXT, body TEXT, classification TEXT DEFAULT 'unclassified',
    provider_folder TEXT, direction TEXT DEFAULT 'inbound', received_at TEXT, created_at TEXT)`,
  `CREATE TABLE warmup_tasks (id TEXT PRIMARY KEY, org_id TEXT, from_mailbox_id TEXT, to_mailbox_id TEXT,
    status TEXT DEFAULT 'queued', created_at TEXT)`,
  `CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT, actor TEXT, action TEXT, entity_type TEXT,
    entity_id TEXT, detail TEXT, created_at TEXT)`,
  `CREATE TABLE org_settings (org_id TEXT, key TEXT, value_encrypted TEXT, value_plain TEXT, updated_at TEXT,
    PRIMARY KEY (org_id, key))`,
];

async function harness() {
  const env = { DB: fakeD1(), APP_URL: "https://warmbly.talltower100.workers.dev" };
  for (const sql of CORE_TABLES) env.DB._db.exec(sql);
  let n = 0;
  const credits = { balance: 100, debits: [] };
  const sentViaTransport = [];
  const all = async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).all()).results || [];
  const one = async (e, sql, ...b) => (await e.DB.prepare(sql).bind(...b).first()) || null;
  const run = (e, sql, ...b) => e.DB.prepare(sql).bind(...b).run();
  const deps = {
    all, one, run,
    uid: () => "id-" + (++n) + "-" + Math.random().toString(36).slice(2, 8),
    nowISO: () => new Date().toISOString(),
    today: () => new Date().toISOString().slice(0, 10),
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }),
      { status, headers: { "content-type": "application/json" } }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async (e, orgId, action, entityType, entityId, detail) => {
      await run(e, `INSERT INTO activity (id, org_id, actor, action, entity_type, entity_id, detail, created_at)
        VALUES (?,?,?,?,?,?,?,?)`, deps.uid(), orgId, "system", action, entityType, entityId, detail, deps.nowISO());
    },
    encryptCredential: async (plain) => "enc:" + Buffer.from(String(plain)).toString("base64"),
    isEmail: (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim()),
    domainOf: (email) => String(email || "").split("@")[1]?.toLowerCase() || "",
    clampInt: (v, d, lo, hi) => { const x = parseInt(v, 10); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; },
    sha256Hex: async (text) => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    },
    esc: (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
    dnsFetch: fixtureDns,
    debitCredits: async (e, orgId, amount, reason, meta) => {
      if (credits.balance < amount) return { ok: false, error: "Insufficient credits", balance: credits.balance };
      credits.balance -= amount;
      credits.debits.push({ orgId, amount, reason, meta });
      return { ok: true, balance: credits.balance };
    },
    fireWebhooks: async () => {},
    v2: {
      decryptText: async (stored) => stored && stored.startsWith("enc:")
        ? Buffer.from(stored.slice(4), "base64").toString() : null,
      deliverSend: async (e, send) => {
        sentViaTransport.push(send.to_email);
        await run(e, `UPDATE scheduled_sends SET status='sent', sent_at=? WHERE id=?`, deps.nowISO(), send.id);
        return "sent";
      },
    },
  };
  const modules = {
    deliverability: createDeliverability(deps),
    tracking: createTrackingDomains(deps),
    guardrails: createGuardrails(deps),
    placement: createPlacement(deps),
    verify: createVerify(deps),
  };
  for (const m of Object.values(modules)) {
    for (const sql of m.tables || []) await run(env, sql);
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const have = new Set((await all(env, `PRAGMA table_info(${table})`)).map((r) => r.name));
      for (const [col, type] of cols) {
        if (!have.has(col)) await run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
      }
    }
  }
  const orgId = "org-1";
  const now = deps.nowISO();
  await run(env, `INSERT INTO organizations (id, name, created_at) VALUES (?,?,?)`, orgId, "Acme", now);
  const auth = { org_id: orgId, user_id: "user-1", role: "admin", via: "session" };
  async function call(mod, method, path, body) {
    const url = new URL("https://warmbly.test" + path);
    const seg = url.pathname.split("/").filter(Boolean);
    const req = new Request(url, { method, headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await modules[mod].routes(req, env, url, seg, auth);
    assert.ok(res, mod + " " + method + " " + path + " returned no response");
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, body: parsed, text, data: parsed && parsed.data };
  }
  async function addMailbox(email, provider = "gmail", transport = "simulated") {
    const id = deps.uid();
    await run(env, `INSERT INTO mailboxes (id, org_id, email, provider, transport, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?)`, id, orgId, email, provider, transport, now, now);
    return id;
  }
  async function addContact(email) {
    const id = deps.uid();
    await run(env, `INSERT INTO contacts (id, org_id, email, first_name, company, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?)`, id, orgId, email, "Pat", "Acme", now, now);
    return id;
  }
  return { env, deps, modules, orgId, auth, call, addMailbox, addContact, credits, sentViaTransport, run, one, all };
}

// ---------- S12 ----------
test("ESP and SEG classification from MX fixtures", () => {
  assert.equal(classifyEsp(["aspmx.l.google.com"]).esp, "google");
  assert.equal(classifyEsp(["acme-com.mail.protection.outlook.com"]).esp, "microsoft");
  const seg = classifyEsp(["mx1.pphosted.com", "aspmx.l.google.com"]);
  assert.equal(seg.esp, "seg");
  assert.equal(seg.seg, "proofpoint");
  assert.equal(seg.underlying, "google");
  assert.equal(classifySeg(["eu-smtp-inbound-1.mimecast.com"]).gateway, "mimecast");
  assert.equal(classifySeg(["mx1.iphmx.com"]).gateway, "cisco_ironport");
  assert.equal(classifyEsp(["mail.acme.com"]).esp, "other");
  assert.equal(classifyEsp([]).esp, "unknown");
});

test("SPF and DMARC parsers flag weak records", () => {
  assert.equal(parseSpf(["v=spf1 include:_spf.google.com -all"]).valid, true);
  assert.ok(parseSpf(["v=spf1 +all"]).issues.some((i) => i.includes("+all")));
  assert.equal(parseSpf([]).present, false);
  assert.equal(parseDmarc(["v=DMARC1; p=reject; rua=mailto:d@x.com"]).valid, true);
  assert.equal(parseDmarc(["v=DMARC1; p=none"]).valid, false);
});

test("vitals check scores a healthy domain and flags a bare one", async () => {
  const h = await harness();
  const good = await h.call("deliverability", "POST", "/api/deliverability/vitals", { domain: "good.example.com" });
  assert.equal(good.status, 201);
  assert.equal(good.data.status, "healthy");
  assert.ok(good.data.score >= 95, "score " + good.data.score);
  assert.equal(good.data.esp, "google");
  assert.equal(good.data.spf.valid, true);
  assert.equal(good.data.dkim.present, true);
  assert.equal(good.data.dmarc.policy, "reject");
  assert.equal(good.data.cname.present, true);
  assert.equal(good.data.rdns.forward_confirmed, true);

  const bad = await h.call("deliverability", "POST", "/api/deliverability/vitals", { domain: "bad.example.com" });
  assert.equal(bad.data.status, "critical");
  assert.equal(bad.data.esp, "microsoft");
  assert.ok(bad.data.alerts.some((a) => a.code === "spf_missing"));
  assert.ok(bad.data.alerts.some((a) => a.code === "dmarc_missing"));

  const bulk = await h.call("deliverability", "POST", "/api/deliverability/vitals/bulk", {});
  assert.equal(bulk.data.checked, 2);
  const alerts = await h.call("deliverability", "GET", "/api/deliverability/alerts");
  assert.equal(alerts.data.length, 1);
  assert.equal(alerts.data[0].domain, "bad.example.com");
});

test("esp-detect tags leads with system tags", async () => {
  const h = await harness();
  const contactId = await h.addContact("pat@seg.example.com");
  const out = await h.call("deliverability", "POST", "/api/deliverability/esp-detect",
    { emails: ["pat@seg.example.com"], apply_to_leads: true });
  assert.equal(out.data.results[0].esp, "seg");
  assert.equal(out.data.results[0].seg, "proofpoint");
  assert.equal(out.data.tagged, 1);
  const contact = await h.one(h.env, `SELECT esp, seg FROM contacts WHERE id=?`, contactId);
  assert.equal(contact.esp, "seg");
  const tag = await h.one(h.env, `SELECT tag FROM lead_system_tags WHERE contact_id=?`, contactId);
  assert.equal(tag.tag, "esp:seg:proofpoint");
});

test("ESP routing rules evaluate match, skip, and ignore", async () => {
  const h = await harness();
  await h.call("deliverability", "POST", "/api/deliverability/esp-rules",
    { recipient_esp: "seg", action: "skip", priority: 10 });
  await h.call("deliverability", "POST", "/api/deliverability/esp-rules",
    { recipient_esp: "google", action: "match", sender_provider: "gmail", priority: 5 });
  const seg = await h.call("deliverability", "POST", "/api/deliverability/esp-rules/evaluate",
    { email: "a@seg.example.com", sender_provider: "gmail" });
  assert.equal(seg.data.allowed, false);
  assert.ok(seg.data.stopped_reason);
  const mismatch = await h.call("deliverability", "POST", "/api/deliverability/esp-rules/evaluate",
    { recipient_esp: "google", sender_provider: "microsoft" });
  assert.equal(mismatch.data.allowed, false);
  const match = await h.call("deliverability", "POST", "/api/deliverability/esp-rules/evaluate",
    { recipient_esp: "google", sender_provider: "gmail" });
  assert.equal(match.data.allowed, true);
  const ignore = await h.call("deliverability", "POST", "/api/deliverability/esp-rules/evaluate",
    { recipient_esp: "other", sender_provider: "smtp" });
  assert.equal(ignore.data.action, "ignore");
  assert.equal(ignore.data.allowed, true);
});

test("per-recipient-domain caps enforce workspace and campaign limits", async () => {
  const h = await harness();
  await h.call("deliverability", "POST", "/api/deliverability/domain-caps",
    { recipient_domain: "company.com", daily_cap: 2 });
  const check = (extra = {}) => h.call("deliverability", "POST", "/api/deliverability/domain-caps/check",
    { email: "a@company.com", increment: true, ...extra });
  assert.equal((await check()).data.allowed, true);
  assert.equal((await check()).data.remaining, 0);
  const third = await check();
  assert.equal(third.data.allowed, false);
  assert.ok(third.data.reason.includes("cap"));
  const other = await h.call("deliverability", "POST", "/api/deliverability/domain-caps/check",
    { email: "a@elsewhere.com" });
  assert.equal(other.data.allowed, true);
  assert.equal(other.data.cap, null);
});

test("blocklist covers email and domain, CSV round trip, auto-add gate", async () => {
  const h = await harness();
  await h.call("deliverability", "POST", "/api/blocklist", { kind: "domain", value: "blocked.com", reason: "asked" });
  const hit = await h.call("deliverability", "POST", "/api/blocklist/check", { email: "x@blocked.com" });
  assert.equal(hit.data.blocked, true);
  const miss = await h.call("deliverability", "POST", "/api/blocklist/check", { email: "x@fine.com" });
  assert.equal(miss.data.blocked, false);
  const imp = await h.call("deliverability", "POST", "/api/blocklist/import",
    { csv: "kind,value,reason\nemail,a@b.com,spam\nc@d.com,manual\n" });
  assert.equal(imp.data.added, 2);
  const exp = await h.call("deliverability", "GET", "/api/blocklist/export");
  assert.ok(exp.text.includes("blocked.com"));
  assert.ok(exp.text.includes("a@b.com"));
  const gated = await h.call("deliverability", "POST", "/api/blocklist/auto-add",
    { event: "unsubscribe", email: "gone@fine.com" });
  assert.equal(gated.data.added, false);
  await h.call("deliverability", "PUT", "/api/blocklist/settings", { auto_add_on_unsubscribe: true });
  const added = await h.call("deliverability", "POST", "/api/blocklist/auto-add",
    { event: "unsubscribe", email: "gone@fine.com" });
  assert.equal(added.data.added, true);
});

// ---------- S13 ----------
test("bot and scanner filtering", () => {
  assert.equal(classifyBotEvent("Mozilla/5.0 (compatible; GoogleImageProxy)").is_bot, true);
  assert.equal(classifyBotEvent("Mimecast Link Scanner").category, "mimecast_scanner");
  assert.equal(classifyBotEvent("curl/8.0").is_bot, true);
  assert.equal(classifyBotEvent("Mozilla/5.0", "66.249.1.1").is_bot, true);
  assert.equal(classifyBotEvent("Mozilla/5.0", "1.2.3.4", { purpose: "prefetch" }).category, "prefetch");
  assert.equal(classifyBotEvent("Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/605 Safari/605", "203.0.113.9").is_bot, false);
});

test("tracking domain verification, guardrail, apply, old host", async () => {
  const h = await harness();
  const mailboxId = await h.addMailbox("alex@good.example.com");
  const campaignId = h.deps.uid();
  await h.run(h.env, `INSERT INTO campaigns (id, org_id, name, track_opens, created_at, updated_at) VALUES (?,?,?,0,?,?)`,
    campaignId, h.orgId, "Launch", h.deps.nowISO(), h.deps.nowISO());
  await h.run(h.env, `INSERT INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at) VALUES (?,?,?,?,?)`,
    h.deps.uid(), h.orgId, campaignId, mailboxId, h.deps.nowISO());

  const refused = await h.call("tracking", "POST", "/api/campaigns/" + campaignId + "/tracking-settings",
    { track_opens: true });
  assert.equal(refused.status, 422);
  assert.ok(refused.body.error.includes("verified tracking domain"));

  const created = await h.call("tracking", "POST", "/api/tracking-domains", { hostname: "track.example.com" });
  assert.equal(created.status, 201);
  assert.equal(created.data.status, "pending");
  assert.ok(created.data.dns_instructions.includes("CNAME"));
  const stillRefused = await h.call("tracking", "POST", "/api/tracking-domains/guardrail/check",
    { mailbox_id: mailboxId, track_opens: true });
  assert.equal(stillRefused.status, 422);

  const verified = await h.call("tracking", "POST", "/api/tracking-domains/" + created.data.id + "/verify", {});
  assert.equal(verified.data.status, "verified");
  const applied = await h.call("tracking", "POST", "/api/tracking-domains/" + created.data.id + "/apply",
    { scope: "mailbox", mailbox_id: mailboxId });
  assert.equal(applied.data.applied, 1);
  const allowed = await h.call("tracking", "POST", "/api/campaigns/" + campaignId + "/tracking-settings",
    { track_opens: true, unsubscribe_link: true });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.track_opens, true);

  const base = await resolveTrackingBase(h.env, { id: mailboxId, org_id: h.orgId });
  assert.equal(base, "https://track.example.com");
  const retired = await h.call("tracking", "DELETE", "/api/tracking-domains/" + created.data.id);
  assert.equal(retired.data.retired, true);
  const resolve = await h.call("tracking", "GET", "/api/tracking-domains/resolve?host=track.example.com");
  assert.equal(resolve.data.resolves, true);

  const wrong = await h.call("tracking", "POST", "/api/tracking-domains", { hostname: "wrong.example.com" });
  const wrongVerified = await h.call("tracking", "POST", "/api/tracking-domains/" + wrong.data.id + "/verify", {});
  assert.equal(wrongVerified.data.status, "failed");
  assert.ok(wrongVerified.data.failure_reason.includes("instead of"));
  assert.ok(await hashIp("203.0.113.9", "salt"));
});

// ---------- S14 ----------
test("bounce classifier table", () => {
  const cases = [
    ["550 5.1.1 User unknown", "recipient", "mailbox_not_found", "hard"],
    ["550 5.1.2 Domain not found", "recipient", "domain_not_found", "hard"],
    ["552 5.2.2 Mailbox is full", "recipient", "mailbox_full", "soft"],
    ["552 Message too large", "sender", "message_too_large", "hard"],
    ["554 5.7.1 Message rejected as spam, listed on blocklist", "sender", "blocked_spam", "hard"],
    ["550 5.7.26 SPF authentication failed", "sender", "authentication_failure", "hard"],
    ["421 4.7.0 Rate limit exceeded, try again later", "sender", "rate_limited", "soft"],
    ["450 Greylisted, please try again", "sender", "greylisted", "soft"],
    ["451 Temporary failure", "recipient", "temporary_failure", "soft"],
    ["550 5.2.1 Account disabled", "recipient", "user_disabled", "hard"],
    ["Connection timed out", "recipient", "connection_timeout", "soft"],
  ];
  for (const [text, side, reason, severity] of cases) {
    const out = classifyBounce(text);
    assert.equal(out.side, side, text);
    assert.equal(out.reason, reason, text);
    assert.equal(out.severity, severity, text);
    assert.equal(out.retryable, severity === "soft", text);
  }
});

test("content score separates clean copy from spammy copy", () => {
  const clean = contentScore("Quick question about your onboarding",
    "Hi Pat,\n\nSaw your team is hiring. We help similar teams cut onboarding time. Open to a short call Thursday?\n\nThanks,\nAlex\nUnsubscribe anytime.");
  assert.equal(clean.grade, "low");
  const spammy = contentScore("FREE MONEY!!! ACT NOW",
    "Congratulations winner! Claim your 100% free cash bonus, risk-free guaranteed. Click here http://bit.ly/x now. Buy now, limited time!!!");
  assert.equal(spammy.grade, "high");
  assert.ok(spammy.score > clean.score + 5);
  assert.ok(spammy.rules.some((r) => r.id === "URL_SHORTENER"));
});

test("DNSBL checks via fixture DoH", async () => {
  const ip = await checkDnsbl("1.2.3.4", { fetchFn: fixtureDns });
  assert.equal(ip.listed, true);
  assert.deepEqual(ip.listed_on, ["Spamhaus ZEN"]);
  const domain = await checkDnsbl("listed.example.com", { fetchFn: fixtureDns });
  assert.equal(domain.listed, true);
  const clear = await checkDnsbl("good.example.com", { fetchFn: fixtureDns });
  assert.equal(clear.listed, false);
});

test("automation rules respect min-activity guards and priority, recovery reverts", async () => {
  const h = await harness();
  const mailboxId = await h.addMailbox("alex@good.example.com");
  // 100 sends, 10 bounces in the last 3 days => 10% bounce rate.
  for (let i = 0; i < 100; i++) {
    const sendId = h.deps.uid();
    await h.run(h.env, `INSERT INTO scheduled_sends (id, org_id, mailbox_id, to_email, status, scheduled_at, tracking_token, created_at)
      VALUES (?,?,?,?,?,?,?,?)`, sendId, h.orgId, mailboxId, "x@company.com", "sent", h.deps.nowISO(), sendId, h.deps.nowISO());
    await h.run(h.env, `INSERT INTO tracking_events (id, org_id, send_id, event_type, created_at) VALUES (?,?,?,?,?)`,
      h.deps.uid(), h.orgId, sendId, "sent", h.deps.nowISO());
    if (i < 10) {
      await h.run(h.env, `INSERT INTO tracking_events (id, org_id, send_id, event_type, created_at) VALUES (?,?,?,?,?)`,
        h.deps.uid(), h.orgId, sendId, "bounce", h.deps.nowISO());
    }
  }
  const guard = evaluateConditions(
    [{ metric: "bounce_rate_3d", op: ">", value: 5, min_sent: 500 }], "AND",
    { bounce_rate_3d: 10, sent_3d: 100, sent_7d: 100, contacted: 100 });
  assert.equal(guard.matched, false);
  assert.equal(guard.results[0].guarded, true);

  await h.call("guardrails", "POST", "/api/deliverability/rules", {
    name: "Gentle slowdown", priority: 1,
    conditions: [{ metric: "bounce_rate_3d", op: ">", value: 5, min_sent: 50 }],
    action: { daily_cap: 25, duration_days: 2, revert: true } });
  await h.call("guardrails", "POST", "/api/deliverability/rules", {
    name: "Hard slowdown", priority: 9,
    conditions: [{ metric: "bounce_rate_3d", op: ">", value: 5, min_sent: 50 }],
    action: { daily_cap: 5, spacing_minutes: 60, duration_days: 3, revert: true } });

  const dry = await h.call("guardrails", "POST", "/api/deliverability/rules/evaluate", { dry_run: true });
  assert.equal(dry.data.outcomes.length, 1);
  assert.equal(dry.data.outcomes[0].rule_name, "Hard slowdown");

  await h.modules.guardrails.cron(h.env);
  const mb = await h.one(h.env, `SELECT daily_cap, spacing_minutes FROM mailboxes WHERE id=?`, mailboxId);
  assert.equal(mb.daily_cap, 5);
  assert.equal(mb.spacing_minutes, 60);
  const recovery = await h.call("guardrails", "GET", "/api/deliverability/recovery");
  assert.equal(recovery.data.length, 1);
  // No stacking on a second cron pass.
  await h.modules.guardrails.cron(h.env);
  const triggers = await h.call("guardrails", "GET", "/api/deliverability/rules/triggers");
  assert.equal(triggers.data.length, 1);

  const exited = await h.call("guardrails", "POST",
    "/api/deliverability/recovery/" + mailboxId + "/force-exit", {});
  assert.equal(exited.data.status, "force_exited");
  const restored = await h.one(h.env, `SELECT daily_cap, spacing_minutes FROM mailboxes WHERE id=?`, mailboxId);
  assert.equal(restored.daily_cap, 50);
  assert.equal(restored.spacing_minutes, 10);
});

// ---------- S15 ----------
test("placement classification helpers", () => {
  assert.equal(normalizeFolder("Promotions"), "promotion");
  assert.equal(normalizeFolder("Junk"), "spam");
  assert.equal(normalizeFolder("Primary"), "inbox");
  assert.equal(placementScore([
    { classification: "inbox" }, { classification: "promotion" },
    { classification: "spam" }, { classification: "pending" }]), 50);
  const s = summarizeResults([
    { classification: "inbox", provider: "google", sender_email: "a@x.com" },
    { classification: "spam", provider: "google", sender_email: "a@x.com" }]);
  assert.equal(s.inbox_rate, 50);
  assert.equal(s.by_provider.google.spam, 1);
});

test("placement run, ingest classification, share link, credit debit", async () => {
  const h = await harness();
  await h.addMailbox("alex@good.example.com", "gmail", "simulated");
  await h.addMailbox("sam@good.example.com", "gmail", "simulated");
  for (const [email, provider] of [["seed1@gmail.com", "gmail"], ["seed2@outlook.com", "microsoft"]]) {
    const out = await h.call("placement", "POST", "/api/placement/seeds", { email, provider });
    assert.equal(out.status, 201);
  }
  const created = await h.call("placement", "POST", "/api/placement/tests", {
    name: "Weekly check", type: "one_off",
    config: { providers: { gmail: 1, microsoft: 1 } },
    content: { subject: "Quick question", body: "Hi there, quick question." },
    sender_selection: { mode: "random", count: 2 },
  });
  assert.equal(created.status, 201);
  const testId = created.data.id;
  const balanceBefore = h.credits.balance;
  const runOut = await h.call("placement", "POST", "/api/placement/tests/" + testId + "/run", {});
  assert.equal(runOut.status, 201);
  assert.equal(runOut.data.senders, 2);
  assert.equal(runOut.data.results, 4);
  assert.equal(runOut.data.simulated, 4);
  assert.equal(h.credits.balance, balanceBefore - 2);
  assert.equal(h.credits.debits.at(-1).amount, 2);

  const ingest = async (seedEmail, folder) => h.call("placement", "POST", "/api/placement/results/ingest",
    { run_id: runOut.data.run_id, seed_email: seedEmail, folder });
  await ingest("seed1@gmail.com", "inbox");
  await ingest("seed2@outlook.com", "spam");
  const results = await h.call("placement", "GET", "/api/placement/tests/" + testId + "/results");
  assert.equal(results.data.summary.inbox, 2);
  assert.equal(results.data.summary.spam, 2);
  assert.equal(results.data.summary.score, 50);
  assert.equal(results.data.summary.inbox_rate, 50);

  const share = await h.call("placement", "POST", "/api/placement/tests/" + testId + "/share", {});
  assert.ok(share.data.share_path.startsWith("/placement/share/"));
  const url = new URL("https://warmbly.test" + share.data.share_path + "?format=json");
  const seg = url.pathname.split("/").filter(Boolean);
  const pub = await h.modules.placement.publicRoutes(new Request(url), h.env, url, seg, null);
  const payload = JSON.parse(await pub.text());
  assert.equal(payload.data.read_only, true);
  assert.equal(payload.data.latest_run.score, 50);
  assert.equal(payload.data.results.length, 4);
});

test("placement refuses without seeds and caps seeds per provider", async () => {
  const h = await harness();
  await h.addMailbox("alex@good.example.com");
  const tooMany = await h.call("placement", "POST", "/api/placement/tests", {
    name: "Too many", config: { providers: { gmail: 9 } }, content: { subject: "Hi", body: "Hi" } });
  assert.equal(tooMany.status, 400);
  const created = await h.call("placement", "POST", "/api/placement/tests", {
    name: "No seeds", config: { providers: { gmail: 1 } }, content: { subject: "Hi", body: "Hi" } });
  const runOut = await h.call("placement", "POST", "/api/placement/tests/" + created.data.id + "/run", {});
  assert.equal(runOut.status, 422);
  assert.ok(runOut.body.error.includes("seed"));
  assert.equal(h.credits.debits.length, 0);
});

// ---------- S16 ----------
test("verification classification fixtures and credit debit", async () => {
  const h = await harness();
  const contactId = await h.addContact("pat@nomx.example.org");
  const cases = [
    ["pat@company.com", "VALID"],
    ["not-an-address", "INVALID"],
    ["pat@nomx.example.org", "INVALID"],
    ["info@company.com", "RISKY"],
    ["x@mailinator.com", "RISKY"],
    ["pat@gmial.com", "RISKY"],
  ];
  for (const [email, expected] of cases) {
    const out = await h.call("verify", "POST", "/api/verify", { email });
    assert.equal(out.data.status, expected, email + " -> " + JSON.stringify(out.data));
    assert.equal(out.data.credit_debited, 0.5);
  }
  assert.equal(h.credits.debits.length, cases.length);
  assert.ok(h.credits.debits.every((d) => d.amount === 0.5));
  const contact = await h.one(h.env, `SELECT verification_status, status FROM contacts WHERE id=?`, contactId);
  assert.equal(contact.verification_status, "INVALID");
  assert.equal(contact.status, "invalid"); // auto-skipped by launch (status='active' filter)

  const standalone = await verifyEmailAddress(
    { DB: h.env.DB, __p0deps: h.deps }, h.orgId, "pat@company.com");
  assert.equal(standalone.status, "VALID");
  assert.equal(checkSyntax("a..b@company.com").valid, false);
});

test("bulk verification task lifecycle and provider gate", async () => {
  const h = await harness();
  const provider = await h.call("verify", "GET", "/api/verify/provider");
  assert.equal(provider.data.configured, false);
  assert.ok(provider.data.note.includes("Built-in"));

  const bulk = await h.call("verify", "POST", "/api/verify/bulk",
    { emails: ["a@company.com", "b@company.com", "info@company.com", "bad"] });
  assert.equal(bulk.status, 201);
  assert.equal(bulk.data.status, "completed");
  assert.equal(bulk.data.valid_count, 2);
  assert.equal(bulk.data.risky_count, 1);
  assert.equal(bulk.data.invalid_count, 1);
  assert.equal(bulk.data.results.length, 4);

  const tooMany = await h.call("verify", "POST", "/api/verify/standalone",
    { emails: Array.from({ length: 101 }, (_, i) => "u" + i + "@company.com") });
  assert.equal(tooMany.status, 400);
});

test("shared bounce-risk list stores hashes only and gates on opt-in", async () => {
  const h = await harness();
  const before = await h.call("verify", "POST", "/api/verify/bounce-risk/check", { email: "dead@company.com" });
  assert.equal(before.data.risk, false);
  assert.equal(before.data.opted_in, false);
  const refused = await h.call("verify", "POST", "/api/verify/bounce-risk/report", { email: "dead@company.com" });
  assert.equal(refused.status, 422);
  await h.call("verify", "POST", "/api/verify/bounce-risk/opt-in", { enabled: true });
  const reported = await h.call("verify", "POST", "/api/verify/bounce-risk/report",
    { email: "dead@company.com", reason: "mailbox_not_found" });
  assert.equal(reported.data.stored, "hash_only");
  const after = await h.call("verify", "POST", "/api/verify/bounce-risk/check", { email: "dead@company.com" });
  assert.equal(after.data.risk, true);
  assert.equal(after.data.status, "Skipped");
  const rows = await h.all(h.env, `SELECT * FROM bounce_risk_hashes`);
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes("dead@company.com"));
});

test("provider BYOK: generic provider verdict, no credit charge", async () => {
  const h = await harness();
  h.deps.providerFetch = async (url, opts) => {
    assert.ok(String(opts.headers.authorization).startsWith("Bearer "));
    return { ok: true, json: async () => ({ status: "invalid" }) };
  };
  // Rebuild verify module with provider fetch injected.
  h.modules.verify = createVerify(h.deps);
  const saved = await h.call("verify", "PUT", "/api/verify/provider",
    { provider: "generic", url: "https://verify.example.com/check", api_key: "test-key-not-real" });
  assert.equal(saved.data.configured, true);
  assert.equal(saved.data.has_key, true);
  const debitsBefore = h.credits.debits.length;
  const out = await h.call("verify", "POST", "/api/verify", { email: "pat@company.com" });
  assert.equal(out.data.status, "INVALID");
  assert.equal(out.data.provider_used, true);
  assert.equal(out.data.credit_debited, 0);
  assert.equal(h.credits.debits.length, debitsBefore);
  const row = await h.one(h.env, `SELECT value_encrypted, value_plain FROM org_settings WHERE key='verify_api_key'`);
  assert.ok(row.value_encrypted && !row.value_encrypted.includes("test-key-not-real"));
  assert.equal(row.value_plain, null);
});

test("placement recurring cron, missing after an hour, recovery pause", async () => {
  const h = await harness();
  const mailboxId = await h.addMailbox("alex@good.example.com", "gmail", "simulated");
  await h.call("placement", "POST", "/api/placement/seeds", { email: "seed1@gmail.com", provider: "gmail" });
  const created = await h.call("placement", "POST", "/api/placement/tests", {
    name: "Recurring", type: "recurring",
    config: { providers: { gmail: 1 } },
    schedule: { frequency: "daily", interval_days: 1 },
    content: { subject: "Hi", body: "Hello there." },
    recovery: { enabled: true, inbox_rate_threshold: 50, window: "last", scope: "tested", action: "pause_mailbox" },
  });
  const testId = created.data.id;
  assert.ok(created.data.next_run_at);
  // Force due, then cron runs it.
  await h.run(h.env, `UPDATE placement_tests SET next_run_at=? WHERE id=?`,
    new Date(Date.now() - 60000).toISOString(), testId);
  await h.modules.placement.cron(h.env);
  const runs = await h.call("placement", "GET", "/api/placement/tests/" + testId + "/runs");
  assert.equal(runs.data.length, 1);
  // Age the pending result past one hour; cron marks it missing and the
  // recovery automation pauses the sender (inbox rate 0 < 50).
  await h.run(h.env, `UPDATE placement_results SET sent_at=? WHERE test_id=?`,
    new Date(Date.now() - 2 * 3600000).toISOString(), testId);
  await h.modules.placement.cron(h.env);
  const results = await h.call("placement", "GET", "/api/placement/tests/" + testId + "/results");
  assert.equal(results.data.summary.missing, 1);
  assert.equal(results.data.summary.score, 0);
  const mb = await h.one(h.env, `SELECT status FROM mailboxes WHERE id=?`, mailboxId);
  assert.equal(mb.status, "paused");
});

test("on-upload verification hook and campaign gate", async () => {
  const h = await harness();
  const listId = h.deps.uid();
  await h.run(h.env, `INSERT INTO lists (id, org_id, name, created_at, updated_at) VALUES (?,?,?,?,?)`,
    listId, h.orgId, "Prospects", h.deps.nowISO(), h.deps.nowISO());
  for (const email of ["a@company.com", "b@nomx.example.org"]) {
    const cid = await h.addContact(email);
    await h.run(h.env, `INSERT INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
      h.deps.uid(), h.orgId, listId, cid, h.deps.nowISO());
  }
  const hook = await h.call("verify", "POST", "/api/verify/hooks/on-upload", { list_id: listId });
  assert.equal(hook.status, 201);
  assert.equal(hook.data.status, "completed");
  assert.equal(hook.data.valid_count, 1);
  assert.equal(hook.data.invalid_count, 1);
  const campaignId = h.deps.uid();
  await h.run(h.env, `INSERT INTO campaigns (id, org_id, name, list_id, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
    campaignId, h.orgId, "Launch", listId, h.deps.nowISO(), h.deps.nowISO());
  const gate = await h.call("verify", "GET", "/api/verify/campaign-gate/" + campaignId);
  assert.equal(gate.data.blocked, false);
  assert.equal(gate.data.invalid_count, 1);
  assert.equal(gate.data.invalid_auto_skipped, true);
});
