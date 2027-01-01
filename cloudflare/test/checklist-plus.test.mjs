import test from "node:test";
import assert from "node:assert/strict";
import {
  createChecklistPlus, detectOoo, extractReturnDate, spamScore,
  detectRecipientEsp, mailboxProvider, selectMailboxForRecipient,
  sanitizeEmailHtml, htmlToPlainText, buildImageTag,
  normalizePositiveCategories, computeReplyMetrics, fallbackRewrite,
  validateImageUpload, matchGlobalBlock, planCampaignDuplicate,
} from "../src/p0/checklist-plus.js";

const NOW = new Date("2027-01-01T12:00:00Z"); // a Friday

test("OOO detector: subject, body, return date and resume", () => {
  const r = detectOoo({
    subject: "Automatic reply: Quick idea",
    body: "I am out of the office until Tuesday, January 5, 2027 with limited access to email. I will reply on my return.",
    now: NOW,
  });
  assert.equal(r.is_ooo, true);
  assert.equal(r.sentiment, "neutral");
  assert.equal(r.return_date, "2027-01-05T09:00:00.000Z");
  assert.equal(r.resume_at, "2027-01-06T09:00:00.000Z");
  assert.equal(r.exclude_from_reply_rate, true);
  assert.equal(r.stop_sequence, false);
  assert.ok(r.reasons.includes("out_of_office"));
});

test("OOO detector: weekday and relative return dates", () => {
  assert.equal(extractReturnDate("I will be back on Monday.", NOW),
    "2027-01-04T09:00:00.000Z");
  assert.equal(extractReturnDate("Returning in two weeks.", NOW),
    "2027-01-15T09:00:00.000Z");
  assert.equal(extractReturnDate("Out until 01/08/2027.", NOW),
    "2027-01-08T09:00:00.000Z");
  const noDate = detectOoo({ body: "I am on annual leave.", now: NOW, waitDays: 5 });
  assert.equal(noDate.is_ooo, true);
  assert.equal(noDate.return_date, null);
  assert.equal(noDate.resume_at, "2027-01-06T12:00:00.000Z");
});

test("OOO detector: no false positives", () => {
  assert.equal(detectOoo({ body: "Thanks, I will return your call tomorrow.", now: NOW }).is_ooo, false);
  assert.equal(detectOoo({
    subject: "Automatic reply: ticket received",
    body: "This is an automated response. Your ticket has been created.",
    now: NOW,
  }).is_ooo, false);
  assert.equal(detectOoo({ body: "Interested, lets talk Monday.", now: NOW }).is_ooo, false);
  assert.equal(detectOoo({ classification: "out_of_office", body: "Away.", now: NOW }).is_ooo, true);
});

test("positive categories are configurable and drive metrics", () => {
  assert.deepEqual(
    normalizePositiveCategories(["Meeting Booked", "referral", "out_of_office", "referral"]),
    ["meeting_booked", "referral"]);
  const replies = ["interested", "meeting_booked", "referral", "out_of_office",
    "not_interested", "interested"].map((classification) => ({ classification }));
  const defaults = computeReplyMetrics({ sent: 100, replies });
  assert.equal(defaults.positive_replies, 3);
  assert.equal(defaults.reply_rate, 6);
  assert.equal(defaults.reply_rate_excluding_ooo, 5);
  assert.equal(defaults.headline_reply_rate, 5);
  const custom = computeReplyMetrics({
    sent: 100, replies, positiveCategories: ["referral"], excludeOoo: false,
  });
  assert.equal(custom.positive_replies, 1);
  assert.equal(custom.positive_reply_rate, 1);
  assert.equal(custom.headline_reply_rate, 6);
});

test("ESP detection from domain and MX", () => {
  assert.equal(detectRecipientEsp({ email: "a@gmail.com" }).esp, "google");
  assert.equal(detectRecipientEsp({ email: "a@hotmail.com" }).esp, "microsoft");
  assert.equal(detectRecipientEsp({ email: "a@yahoo.co.uk" }).esp, "yahoo");
  assert.equal(detectRecipientEsp({
    email: "a@acme.com", mxHosts: ["acme-com.mail.protection.outlook.com"],
  }).esp, "microsoft");
  assert.equal(detectRecipientEsp({
    email: "a@acme.com", mxHosts: ["aspmx.l.google.com"],
  }).esp, "google");
  assert.equal(detectRecipientEsp({
    email: "a@acme.com", mxHosts: ["mx1.pphosted.com"],
  }).esp, "other");
  assert.equal(detectRecipientEsp({ email: "a@acme.com" }).esp, "unknown");
  assert.equal(mailboxProvider({ provider: "gmail", email: "x@acme.com" }), "google");
  assert.equal(mailboxProvider({ transport: "microsoft_graph", email: "x@acme.com" }), "microsoft");
  assert.equal(mailboxProvider({ provider: "smtp", email: "x@acme.com" }), "other");
});

test("ESP matching selection: prefer, strict and off", () => {
  const mailboxes = [
    { id: "m1", email: "a@acme.com", provider: "microsoft", status: "connected", used_today: 0, health_score: 99 },
    { id: "m2", email: "b@acme.com", provider: "gmail", status: "connected", used_today: 20, health_score: 80 },
    { id: "m3", email: "c@acme.com", provider: "gmail", status: "quarantined", used_today: 0, health_score: 100 },
  ];
  const prefer = selectMailboxForRecipient({
    recipientEmail: "lead@gmail.com", mailboxes, mode: "prefer",
  });
  assert.equal(prefer.mailbox.id, "m2");
  assert.equal(prefer.matched, true);
  const strictMiss = selectMailboxForRecipient({
    recipientEmail: "lead@yahoo.com", mailboxes, mode: "strict",
  });
  assert.equal(strictMiss.mailbox, null);
  assert.match(strictMiss.reason, /strict/);
  const off = selectMailboxForRecipient({
    recipientEmail: "lead@gmail.com", mailboxes, mode: "off",
  });
  assert.equal(off.mailbox.id, "m1");
  const fallback = selectMailboxForRecipient({
    recipientEmail: "lead@yahoo.com", mailboxes, mode: "prefer",
  });
  assert.equal(fallback.mailbox.id, "m1");
  assert.equal(fallback.matched, false);
});

test("spam scorer itemises findings", () => {
  const bad = spamScore({
    subject: "ACT NOW!!! FREE MONEY",
    body: "Congratulations winner, click here for 100% free cash bonus. "
      + "https://bit.ly/x https://bit.ly/y https://bit.ly/z https://bit.ly/w",
  });
  assert.equal(bad.grade, "high");
  assert.equal(bad.ready, false);
  assert.ok(bad.findings.some((f) => f.code === "subject_caps"));
  assert.ok(bad.findings.some((f) => f.code === "shortener"));
  assert.ok(bad.findings.some((f) => f.code.startsWith("trigger_")));
  const good = spamScore({
    subject: "Quick idea for Acme",
    body: "Hi Alex, noticed Acme is hiring support staff. We help teams answer "
      + "common questions faster without adding headcount. Worth a short look "
      + "this week? Reply and I will send details. Unsubscribe any time.",
    has_unsubscribe: true,
  });
  assert.equal(good.grade, "low");
  assert.equal(good.ready, true);
  const imageHeavy = spamScore({
    subject: "Hello", body: '<p>Hi</p><img src="https://x.example/a.png">',
  });
  assert.ok(imageHeavy.findings.some((f) => f.code === "image_heavy"));
  assert.ok(imageHeavy.findings.some((f) => f.code === "image_alt"));
});

test("sanitizer strips scripts, handlers and bad urls, keeps formatting", () => {
  const clean = sanitizeEmailHtml(
    '<p onclick="evil()">Hi <strong>there</strong></p>'
    + '<script>alert(1)</script>'
    + '<a href="javascript:alert(1)">bad</a> '
    + '<a href="https://example.com">good</a>'
    + '<img src="https://example.com/a.png" alt="Chart" onerror="evil()">'
    + '<img src="data:text/html;base64,x" alt="no">'
    + "<ul><li>One</li><li>Two</li></ul>");
  assert.ok(!clean.includes("script"));
  assert.ok(!clean.includes("onclick"));
  assert.ok(!clean.includes("onerror"));
  assert.ok(!clean.includes("javascript:"));
  assert.ok(!clean.includes("data:text"));
  assert.ok(clean.includes("<strong>there</strong>"));
  assert.ok(clean.includes('href="https://example.com"'));
  assert.ok(clean.includes('alt="Chart"'));
  const text = htmlToPlainText(clean);
  assert.ok(text.includes("Hi there"));
  assert.ok(text.includes("[Image: Chart]"));
  assert.ok(text.includes("- One"));
  assert.ok(buildImageTag({ url: "https://example.com/a.png", alt: 'A "chart"' })
    .includes('alt="A &quot;chart&quot;"'));
  assert.equal(buildImageTag({ url: "javascript:alert(1)" }), "");
});

test("writing fallback preserves variables and spintax", () => {
  const original = "Hi {{first_name}}, I hope this email finds you well. "
    + "I just wanted to reach out in order to share a {quick|brief} idea for {{company}}.";
  const improved = fallbackRewrite(original, "improve");
  assert.ok(improved.includes("{{first_name}}"));
  assert.ok(improved.includes("{quick|brief}"));
  assert.ok(!improved.includes("finds you well"));
  const formal = fallbackRewrite("Hi Alex, thanks! We can't wait and don't delay.", "formalize");
  assert.ok(formal.includes("Hello Alex"));
  assert.ok(formal.includes("thank you"));
  assert.ok(formal.includes("cannot"));
  assert.ok(!formal.includes("!"));
  const short = fallbackRewrite(
    "One point here. Two point here. Three point here. Four point here.", "shorten");
  assert.ok(short.length < 70);
});

test("image validation sniffs type and rejects svg", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 0, 1, 2, 3]);
  assert.deepEqual(validateImageUpload(png, "image/png"),
    { ok: true, contentType: "image/png" });
  assert.equal(validateImageUpload(png, "image/svg+xml").ok, false);
  assert.equal(validateImageUpload(new Uint8Array([1, 2, 3]), "image/png").ok, false);
});

test("global block matcher honours scope", () => {
  const entries = [
    { id: "1", scope: "workspace", org_id: "org-a", owner_org_id: "org-a",
      kind: "domain", value: "blocked.com" },
    { id: "2", scope: "global", org_id: "agency", owner_org_id: "agency",
      kind: "email", value: "never@acme.com" },
  ];
  assert.equal(matchGlobalBlock(entries, "x@blocked.com", "org-a").scope, "workspace");
  assert.equal(matchGlobalBlock(entries, "x@blocked.com", "org-b"), null);
  assert.equal(matchGlobalBlock(entries, "never@acme.com", "org-b", "agency").scope, "global");
  assert.equal(matchGlobalBlock(entries, "never@acme.com", "org-b", "other"), null);
  assert.equal(matchGlobalBlock(entries, "fine@acme.com", "org-a", "agency"), null);
});

test("duplicate plan defaults", () => {
  const plan = planCampaignDuplicate({ name: "Q1 outreach", list_id: "list-1" }, {});
  assert.equal(plan.name, "Q1 outreach (copy)");
  assert.equal(plan.status, "draft");
  assert.equal(plan.list_id, "list-1");
  const noLeads = planCampaignDuplicate(
    { name: "Q1", list_id: "list-1" }, { include_leads: false, name: "Q2" });
  assert.equal(noLeads.name, "Q2");
  assert.equal(noLeads.list_id, null);
});

// Fake deps: enough SQL pattern matching to exercise routes and duplicate.
function fakeDeps() {
  const state = {
    settings: null, blocks: [], images: [], resumes: [], inserts: [],
    updates: [], seq: 0,
  };
  const source = {
    id: "c1", org_id: "org1", name: "Q1 outreach", status: "active",
    list_id: "list1", daily_cap: 40, spacing_minutes: 12, track_opens: 1,
    track_clicks: 1, settings: '{"open_tracking":true}', folder_id: "f1",
    notes: "keep me", esp_matching_mode: "strict", seg_policy: "skip",
    launched_at: "2026-12-01T00:00:00Z", parent_id: null, kind: "campaign",
    created_at: "2026-11-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
  };
  const child = { ...source, id: "sub1", name: "Interested follow-up",
    parent_id: "c1", kind: "subsequence", list_id: null };
  const stepsByCampaign = {
    c1: [
      { id: "s1", org_id: "org1", campaign_id: "c1", step_order: 1,
        subject: "Hi {{first_name}}", body: "<p>Hello</p>", delay_days: 0,
        variation_mode: "round_robin", preheader: "pre", kind: "email",
        created_at: "x", updated_at: "x" },
      { id: "s2", org_id: "org1", campaign_id: "c1", step_order: 2,
        subject: "Re: hi", body: "Bump", delay_days: 3, kind: "email",
        created_at: "x", updated_at: "x" },
    ],
    sub1: [
      { id: "ss1", org_id: "org1", campaign_id: "sub1", step_order: 1,
        subject: "Thanks", body: "Call?", delay_days: 1, kind: "email",
        created_at: "x", updated_at: "x" },
    ],
  };
  const deps = {
    uid: () => "id-" + (++state.seq),
    nowISO: () => "2027-01-01T12:00:00.000Z",
    json: (data, status = 200) => new Response(
      JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(
      JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    async one(env, sql, ...binds) {
      if (sql.includes("checklist_settings")) return state.settings;
      if (sql.includes("FROM organizations")) {
        return binds[0] === "org1"
          ? { id: "org1", agency_org_id: "agency1" } : { id: binds[0], agency_org_id: null };
      }
      if (sql.includes("FROM campaigns WHERE id=?")) {
        if (binds[0] === "c1") return source;
        if (binds[0] === "sub1") return child;
        const ins = state.inserts.filter((i) => i.table === "campaigns")
          .find((i) => i.obj.id === binds[0]);
        return ins ? ins.obj : null;
      }
      if (sql.includes("list_contacts")) return { n: 3 };
      if (sql.includes("scheduled_sends") && sql.includes("COUNT")) return { n: 100 };
      if (sql.includes("FROM email_images WHERE id=?")) {
        return state.images.find((i) => i.id === binds[0]) || null;
      }
      if (sql.includes("FROM global_blocklist WHERE owner_org_id=?")) {
        return state.blocks.find((b) => b.value === binds[4]) || null;
      }
      if (sql.includes("FROM global_blocklist WHERE id=?")) {
        return state.blocks.find((b) => b.id === binds[0]) || null;
      }
      if (sql.includes("FROM ooo_resumes WHERE org_id=? AND contact_id=?")) {
        return state.resumes.find((r) => r.contact_id === binds[1]
          && r.status === "pending") || null;
      }
      if (sql.includes("FROM contacts WHERE id=?")) {
        return { id: binds[0], org_id: "org1", status: "contacted",
          status_before_pause: null, email: "lead@acme.com" };
      }
      return null;
    },
    async all(env, sql, ...binds) {
      if (sql.includes("suppression_list_campaigns") || sql.includes("campaign_tags")) {
        throw new Error("no such table");
      }
      if (sql.includes("FROM campaign_steps")) return stepsByCampaign[binds[1]] || [];
      if (sql.includes("FROM step_variants")) {
        return binds[1] === "s1" ? [{
          id: "v1", org_id: "org1", campaign_id: "c1", step_id: "s1", name: "B",
          subject: "Alt", preheader: null, body: "Alt body", traffic_split: 50,
          is_active: 1, is_main: 0, created_at: "x", updated_at: "x",
        }] : [];
      }
      if (sql.includes("FROM campaign_mailboxes")) {
        return binds[1] === "c1" ? [{ mailbox_id: "m1" }, { mailbox_id: "m2" }] : [];
      }
      if (sql.includes("FROM subsequence_rules")) {
        return binds[1] === "c1" ? [{
          id: "r1", org_id: "org1", parent_campaign_id: "c1",
          subsequence_campaign_id: "sub1", trigger_type: "label",
          config: '{"label":"interested"}', first_wait_days: 1,
          settings: "{}", is_active: 1,
        }] : [];
      }
      if (sql.includes("FROM inbox_messages")) {
        return ["interested", "referral", "out_of_office", "not_interested"]
          .map((classification) => ({ classification }));
      }
      if (sql.includes("FROM global_blocklist")) return state.blocks;
      if (sql.includes("FROM email_images")) return state.images;
      if (sql.includes("FROM ooo_resumes")) return state.resumes;
      if (sql.includes("FROM mailboxes")) {
        return [{ id: "m1", email: "a@acme.com", provider: "gmail", status: "connected" }];
      }
      return [];
    },
    async run(env, sql, ...binds) {
      state.updates.push({ sql, binds });
      const insert = sql.match(/INSERT(?: OR IGNORE)? INTO (\w+) \(([^)]+)\)/);
      if (insert) {
        const cols = insert[2].split(",").map((s) => s.trim());
        const obj = {};
        cols.forEach((col, i) => { obj[col] = binds[i]; });
        state.inserts.push({ table: insert[1], obj, sql });
        if (insert[1] === "checklist_settings") {
          state.settings = { org_id: obj.org_id,
            positive_categories: obj.positive_categories,
            exclude_ooo_from_reply_rate: obj.exclude_ooo_from_reply_rate,
            ooo_wait_days: obj.ooo_wait_days,
            esp_matching_default: obj.esp_matching_default,
            global_blocklist_default_scope: obj.global_blocklist_default_scope,
            updated_at: obj.updated_at };
        }
        if (insert[1] === "global_blocklist") state.blocks.push(obj);
        if (insert[1] === "email_images") state.images.push(obj);
        if (insert[1] === "ooo_resumes") state.resumes.push({ ...obj, status: "pending" });
      }
      return { meta: { changes: 1 } };
    },
  };
  return { deps, state, source };
}
const auth = { org_id: "org1", user_id: "u1", role: "admin" };
async function call(mod, method, path, body, env = {}) {
  const url = new URL("https://warmbly.example" + path);
  const seg = url.pathname.split("/").filter(Boolean);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await mod.routes(req, env, url, seg, auth);
  assert.ok(res, "route should match " + path);
  return { status: res.status, json: await res.json() };
}

test("module shape: tables, columns, ui, openapi, hooks", () => {
  const { deps } = fakeDeps();
  const mod = createChecklistPlus(deps);
  assert.ok(mod.tables.some((t) => t.includes("checklist_settings")));
  assert.ok(mod.tables.some((t) => t.includes("ooo_resumes")));
  assert.ok(mod.tables.some((t) => t.includes("global_blocklist")));
  assert.ok(mod.columns.campaigns.some(([c]) => c === "esp_matching_mode"));
  assert.ok(mod.ui.includes('registerSection("checklist-plus"'));
  assert.ok(mod.ui.includes("WarmblyRichText"));
  assert.ok(!mod.ui.includes("—"));
  assert.ok(mod.openapi.length >= 20);
  assert.equal(typeof mod.hooks.inbox_message_received, "function");
  assert.equal(typeof mod.findGlobalBlock, "function");
  assert.equal(typeof mod.selectMailboxForRecipient, "function");
});

test("settings and reply metrics routes use the saved categories", async () => {
  const { deps } = fakeDeps();
  const mod = createChecklistPlus(deps);
  const put = await call(mod, "PUT", "/api/checklist-plus/settings", {
    positive_categories: ["referral"], exclude_ooo_from_reply_rate: true,
    esp_matching_default: "strict",
  });
  assert.equal(put.status, 200);
  assert.deepEqual(put.json.data.positive_categories, ["referral"]);
  const metrics = await call(mod, "GET", "/api/checklist-plus/stats/reply-metrics");
  assert.equal(metrics.json.data.sent, 100);
  assert.equal(metrics.json.data.positive_replies, 1);
  assert.equal(metrics.json.data.reply_rate_excluding_ooo, 3);
});

test("duplicate copies steps, variants, settings, mailboxes, subsequences", async () => {
  const { deps, state } = fakeDeps();
  const mod = createChecklistPlus(deps);
  const res = await call(mod, "POST", "/api/checklist-plus/campaigns/c1/duplicate", {
    include_leads: true,
  });
  assert.equal(res.status, 201);
  const data = res.json.data;
  assert.equal(data.campaign.name, "Q1 outreach (copy)");
  assert.equal(data.campaign.status, "draft");
  assert.equal(data.campaign.settings, '{"open_tracking":true}');
  assert.equal(data.campaign.esp_matching_mode, "strict");
  assert.equal(data.campaign.list_id, "list1");
  assert.equal(data.steps_copied, 2);
  assert.equal(data.variants_copied, 1);
  assert.equal(data.mailboxes_copied, 2);
  assert.equal(data.subsequences_copied, 1);
  assert.equal(data.lead_count, 3);
  const childInsert = state.inserts.filter((i) => i.table === "campaigns")
    .find((i) => i.obj.name === "Interested follow-up");
  assert.ok(childInsert);
  assert.equal(childInsert.obj.parent_id, data.campaign.id);
  const variantInsert = state.inserts.find((i) => i.table === "step_variants");
  assert.ok(variantInsert);
  assert.notEqual(variantInsert.obj.step_id, "s1");
  const ruleInsert = state.inserts.find((i) => i.table === "subsequence_rules");
  assert.equal(ruleInsert.obj.parent_campaign_id, data.campaign.id);
  assert.equal(ruleInsert.obj.subsequence_campaign_id, childInsert.obj.id);

  const noLeads = await call(mod, "POST", "/api/checklist-plus/campaigns/c1/duplicate", {
    include_leads: false, include_subsequences: false, name: "Q2 outreach",
  });
  assert.equal(noLeads.json.data.campaign.name, "Q2 outreach");
  assert.equal(noLeads.json.data.campaign.list_id, null);
  assert.equal(noLeads.json.data.subsequences_copied, 0);
});

test("OOO apply records a resume and pauses the lead", async () => {
  const { deps, state } = fakeDeps();
  const mod = createChecklistPlus(deps);
  const res = await call(mod, "POST", "/api/checklist-plus/ooo/detect", {
    subject: "Automatic reply",
    body: "I am out of the office until January 5, 2027.",
    apply: true, contact_id: "lead1", campaign_id: "c1",
  });
  assert.equal(res.json.data.is_ooo, true);
  assert.equal(res.json.data.scheduled, true);
  assert.equal(state.resumes.length, 1);
  assert.equal(state.resumes[0].resume_at, "2027-01-06T09:00:00.000Z");
  assert.ok(state.updates.some((u) => u.sql.includes("UPDATE contacts SET status='paused'")));
  assert.ok(state.updates.some((u) => u.sql.includes("UPDATE scheduled_sends SET status='paused'")));
});

test("global block list route scopes to the agency and enforces", async () => {
  const { deps, state } = fakeDeps();
  const mod = createChecklistPlus(deps);
  const add = await call(mod, "POST", "/api/checklist-plus/global-blocklist", {
    value: "*@Blocked.com", scope: "global", reason: "Competitor",
  });
  assert.equal(add.status, 201);
  assert.equal(add.json.data.kind, "domain");
  assert.equal(add.json.data.value, "blocked.com");
  assert.equal(add.json.data.owner_org_id, "agency1");
  const hit = await mod.findGlobalBlock({}, "org1", "person@blocked.com");
  assert.ok(hit);
  assert.equal(hit.scope, "global");
  assert.equal(state.blocks.length, 1);
});

test("image upload hosts bytes and serves them publicly", async () => {
  const { deps } = fakeDeps();
  const mod = createChecklistPlus(deps);
  const store = new Map();
  const env = { BODIES: {
    async put(key, bytes, opts) { store.set(key, { bytes, metadata: opts.metadata }); },
    async getWithMetadata(key) {
      const hit = store.get(key);
      return hit ? { value: hit.bytes.buffer, metadata: hit.metadata }
        : { value: null, metadata: null };
    },
    async delete(key) { store.delete(key); },
  } };
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 0, 1, 2, 3, 4]);
  const up = await call(mod, "POST", "/api/checklist-plus/images", {
    content_base64: png.toString("base64"), content_type: "image/png",
    filename: "chart.png", alt_text: "Growth chart",
  }, env);
  assert.equal(up.status, 201);
  assert.ok(up.json.data.url.startsWith("https://warmbly.example/api/checklist-plus/images/"));
  assert.ok(up.json.data.html.includes('alt="Growth chart"'));
  const url = new URL(up.json.data.url);
  const seg = url.pathname.split("/").filter(Boolean);
  const served = await mod.publicRoutes(new Request(url), env, url, seg);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");
  const bytes = new Uint8Array(await served.arrayBuffer());
  assert.equal(bytes[0], 0x89);
});

test("writing assistant falls back deterministically without AI", async () => {
  const { deps } = fakeDeps();
  const mod = createChecklistPlus(deps);
  const res = await call(mod, "POST", "/api/checklist-plus/writing-assistant", {
    action: "formalize", subject: "Hello",
    body: "Hi {{first_name}}, thanks! We can't wait to show {{company}}.",
  });
  assert.equal(res.json.data.source, "builtin");
  assert.ok(res.json.data.text.includes("{{first_name}}"));
  assert.ok(res.json.data.text.includes("cannot"));
  assert.ok(res.json.data.spam);
});
