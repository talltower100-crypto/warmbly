// Personalisation Plus slice B: images, video, global lists, client
// credits, CRM custom fields and audits, Chrome extension quick actions.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createPersonalisationPlus, renderPersonalisedImageSvg,
  renderVideoThumbnailSvg, renderVideoLandingHtml, parseVideoEmbed,
  personalisationVariables } from "../src/p0/personalisation-plus.js";
import { createCredits } from "../src/p0/credits.js";

function harness() {
  const db = new DatabaseSync(":memory:");
  const norm = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
  const all = async (env, sql, ...b) => db.prepare(sql).all(...b.map(norm));
  const one = async (env, sql, ...b) => db.prepare(sql).get(...b.map(norm)) ?? null;
  const run = async (env, sql, ...b) => {
    const r = db.prepare(sql).run(...b.map(norm));
    return { meta: { changes: Number(r.changes) }, changes: Number(r.changes) };
  };
  let n = 0;
  const deps = {
    all, one, run,
    uid: () => "id-" + (++n) + "-" + Math.random().toString(36).slice(2, 8),
    nowISO: () => new Date().toISOString(),
    today: () => "2027-01-01",
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    fail: (msg, status = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
    isEmail: (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim()),
    sha256Hex: async (s) => createHash("sha256").update(s).digest("hex"),
    esc: (s) => String(s ?? ""),
    v2: { isInstanceAdmin: async () => false, instanceSettings: async () => ({}) },
  };
  // env.DB shim so credits.js (which uses env.DB directly) runs on sqlite.
  const DB = { prepare: (sql) => {
    let binds = [];
    const stmt = {
      bind: (...b) => { binds = b.map(norm); return stmt; },
      all: async () => ({ results: db.prepare(sql).all(...binds) }),
      first: async () => db.prepare(sql).get(...binds) ?? null,
      run: async () => { const r = db.prepare(sql).run(...binds);
        return { meta: { changes: Number(r.changes) } }; },
    };
    return stmt;
  } };
  const env = { DB };
  const core = [
    `CREATE TABLE organizations (id TEXT PRIMARY KEY, name TEXT, agency_org_id TEXT, plan TEXT, created_at TEXT)`,
    `CREATE TABLE contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, status TEXT DEFAULT 'active', custom TEXT, created_at TEXT, updated_at TEXT, UNIQUE(org_id, email))`,
    `CREATE TABLE lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE list_contacts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, contact_id TEXT NOT NULL, created_at TEXT, UNIQUE(list_id, contact_id))`,
    `CREATE TABLE campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT DEFAULT 'draft', list_id TEXT, parent_id TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE suppressions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, reason TEXT, source TEXT, created_at TEXT, UNIQUE(org_id, email))`,
    `CREATE TABLE blocklist (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, reason TEXT, source TEXT, created_at TEXT)`,
    `CREATE TABLE suppression_lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT, workspace_wide INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE suppression_list_entries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, kind TEXT DEFAULT 'email', value TEXT NOT NULL, reason TEXT, source TEXT, created_at TEXT)`,
    `CREATE TABLE suppression_list_campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, list_id TEXT NOT NULL, campaign_id TEXT NOT NULL, created_at TEXT)`,
    `CREATE TABLE clients (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, workspace_org_id TEXT, name TEXT NOT NULL, email TEXT, status TEXT DEFAULT 'active', created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE workspace_groups (id TEXT PRIMARY KEY, owner_org_id TEXT NOT NULL, name TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE workspace_group_members (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, org_id TEXT NOT NULL, role TEXT DEFAULT 'member', created_at TEXT)`,
    `CREATE TABLE pipelines (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE stages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pipeline_id TEXT NOT NULL, name TEXT, stage_order INTEGER DEFAULT 1, created_at TEXT)`,
    `CREATE TABLE deals (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, pipeline_id TEXT, stage_id TEXT, contact_id TEXT, title TEXT, company TEXT, value_cents INTEGER DEFAULT 0, status TEXT DEFAULT 'open', expected_close TEXT, created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE tasks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, title TEXT, description TEXT, contact_id TEXT, deal_id TEXT, due_at TEXT, status TEXT DEFAULT 'open', priority TEXT DEFAULT 'normal', created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE org_settings (org_id TEXT NOT NULL, key TEXT NOT NULL, value_encrypted TEXT, value_plain TEXT, updated_at TEXT, PRIMARY KEY (org_id, key))`,
    `CREATE TABLE activity (id TEXT PRIMARY KEY, org_id TEXT, actor TEXT, action TEXT, entity_type TEXT, entity_id TEXT, detail TEXT, created_at TEXT)`,
  ];
  for (const sql of core) db.prepare(sql).run();
  const credits = createCredits(deps);
  for (const sql of credits.tables) db.prepare(sql).run();
  const mod = createPersonalisationPlus(deps);
  for (const sql of mod.tables) db.prepare(sql).run();
  return { db, deps, env, mod };
}
async function call(h, method, path, auth, body) {
  const url = new URL("https://warmbly.example.test" + path);
  const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const req = new Request(url, { method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await h.mod.routes(req, h.env, url, seg, auth);
  assert.ok(res, "route handled: " + method + " " + path);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, data: parsed?.data, json: parsed, text };
}
async function callPublic(h, path) {
  const url = new URL("https://warmbly.example.test" + path);
  const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const res = await h.mod.publicRoutes(new Request(url), h.env, url, seg);
  assert.ok(res, "public route handled: " + path);
  return { status: res.status, text: await res.text(), headers: res.headers };
}
const admin = (org) => ({ org_id: org, user_id: "user-" + org, email: "admin@" + org + ".test", role: "admin" });
function seed(h) {
  const t = "2027-01-01T00:00:00Z";
  h.db.prepare(`INSERT INTO organizations (id, name, agency_org_id, plan, created_at) VALUES (?,?,?,?,?)`)
    .run("agency", "Agency", null, "agency", t);
  h.db.prepare(`INSERT INTO organizations (id, name, agency_org_id, plan, created_at) VALUES (?,?,?,?,?)`)
    .run("client-ws", "Client WS", "agency", "growth", t);
  h.db.prepare(`INSERT INTO organizations (id, name, agency_org_id, plan, created_at) VALUES (?,?,?,?,?)`)
    .run("stranger", "Stranger", null, "growth", t);
  h.db.prepare(`INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, created_at, updated_at)
    VALUES ('c1','agency','alex@northwind.example','Alex','Rivera','Northwind','Head of Sales',?,?)`).run(t, t);
}

test("pure renderers escape values, fill variables and parse embeds", () => {
  const vars = personalisationVariables({ first_name: "Alex", company: "Northwind", title: "VP" });
  assert.equal(vars.logo_initial, "N");
  assert.equal(personalisationVariables({}).first_name, "there");
  const img = renderPersonalisedImageSvg(
    { template: "bold", headline: "Hi {{first_name}} <script>", bg_color: "red" },
    { first_name: "<Alex>", company: "Northwind" });
  assert.ok(img.svg.includes("&lt;Alex&gt;"));
  assert.ok(!img.svg.includes("<script>"));
  assert.ok(img.svg.includes("#fff7ed"), "invalid colour falls back");
  assert.ok(img.alt.includes("Northwind"));
  const thumb = renderVideoThumbnailSvg({ headline: "{{first_name}} watch", bg_image_url: "javascript:alert(1)" },
    { first_name: "Alex", company: "Northwind" });
  assert.ok(thumb.svg.includes("M306 116"), "play button present");
  assert.ok(!thumb.svg.includes("javascript:"));
  assert.equal(parseVideoEmbed("https://www.youtube.com/watch?v=abc123XYZ_-").provider, "youtube");
  assert.equal(parseVideoEmbed("https://youtu.be/abc123XYZ_-").embed_url,
    "https://www.youtube-nocookie.com/embed/abc123XYZ_-");
  assert.equal(parseVideoEmbed("https://vimeo.com/123456789").provider, "vimeo");
  assert.equal(parseVideoEmbed("https://cdn.example.com/v.mp4").provider, "file");
  assert.equal(parseVideoEmbed("http://www.youtube.com/watch?v=abc123XYZ_-"), null);
  const landing = renderVideoLandingHtml(
    { headline: "For {{company}}", video_url: "https://youtu.be/abc123XYZ_-",
      cta_label: "Book", cta_url: "https://example.com/book" },
    { company: "Northwind" });
  assert.ok(landing.includes("youtube-nocookie.com/embed/abc123XYZ_-"));
  assert.ok(landing.includes("For Northwind"));
  assert.ok(!landing.includes("org_id"));
});

test("image and video templates, preview, resolve and public opaque routes", async () => {
  const h = harness(); seed(h);
  const img = await call(h, "POST", "/api/personalised-images", admin("agency"),
    { name: "Hero", template: "split", headline: "Made for {{first_name}} at {{company}}" });
  assert.equal(img.status, 201);
  const bad = await call(h, "POST", "/api/personalised-images", admin("agency"),
    { name: "Bad", template: "nope" });
  assert.equal(bad.status, 400);
  const preview = await call(h, "POST", `/api/personalised-images/${img.data.id}/preview`,
    admin("agency"), { contact_id: "c1", persist: true });
  assert.equal(preview.status, 200);
  assert.ok(preview.data.svg.includes("Alex"));
  assert.ok(preview.data.alt.includes("Northwind"));
  assert.ok(preview.data.public_url.includes("/p/img/"));
  const vid = await call(h, "POST", "/api/personalised-videos", admin("agency"),
    { name: "Intro", headline: "{{first_name}}, a video for {{company}}",
      video_url: "https://www.youtube.com/watch?v=abc123XYZ_-",
      cta_label: "Book a call", cta_url: "https://example.com/book" });
  assert.equal(vid.status, 201);
  const resolved = await call(h, "POST", "/api/personalisation-plus/resolve", admin("agency"),
    { contact_id: "c1", image_template_id: img.data.id, video_template_id: vid.data.id });
  assert.equal(resolved.status, 200);
  assert.ok(resolved.data.personalized_image.includes("/p/img/"));
  assert.ok(resolved.data.personalized_image_html.includes("alt="));
  assert.ok(resolved.data.personalized_video_thumbnail.includes("/p/video/"));
  assert.ok(resolved.data.personalized_video_url.includes("/p/v/"));
  // Idempotent asset reuse for the same contact and template.
  const again = await call(h, "POST", "/api/personalisation-plus/resolve", admin("agency"),
    { contact_id: "c1", image_template_id: img.data.id });
  assert.equal(again.data.personalized_image, resolved.data.personalized_image);
  const pubImg = await callPublic(h, new URL(resolved.data.personalized_image).pathname);
  assert.equal(pubImg.status, 200);
  assert.ok(pubImg.headers.get("content-type").includes("image/svg+xml"));
  assert.ok(pubImg.text.includes("Alex"));
  assert.ok(!pubImg.text.includes("agency"), "no org leak in public image");
  const pubThumb = await callPublic(h, new URL(resolved.data.personalized_video_thumbnail).pathname);
  assert.ok(pubThumb.text.includes("M306 116"));
  const landing = await callPublic(h, new URL(resolved.data.personalized_video_url).pathname);
  assert.ok(landing.text.includes("youtube-nocookie.com/embed/abc123XYZ_-"));
  assert.ok(landing.text.includes("Alex, a video for Northwind"));
  assert.ok(!landing.text.includes("agency"));
  const missing = await callPublic(h, "/p/img/" + "a".repeat(36) + ".svg");
  assert.equal(missing.status, 404);
  // Cross-org template access is refused.
  const foreign = await call(h, "GET", `/api/personalised-images/${img.data.id}`, admin("stranger"));
  assert.equal(foreign.status, 404);
  const overview = await call(h, "GET", "/api/personalisation-plus", admin("agency"));
  assert.equal(overview.data.video_rendering, "provider_gated");
});

test("global lists: dedupe, suppression, sharing, merge, attach, export", async () => {
  const h = harness(); seed(h);
  const t = "2027-01-01T00:00:00Z";
  h.db.prepare(`INSERT INTO suppressions (id, org_id, email, reason, created_at) VALUES ('s1','agency','gone@northwind.example','unsubscribe',?)`).run(t);
  h.db.prepare(`INSERT INTO blocklist (id, org_id, kind, value, reason, created_at) VALUES ('b1','agency','domain','blocked.example','manual',?)`).run(t);
  const list = await call(h, "POST", "/api/global-lists", admin("agency"), { name: "Decision makers" });
  assert.equal(list.status, 201);
  const id = list.data.id;
  const added = await call(h, "POST", `/api/global-lists/${id}/members`, admin("agency"), {
    members: [
      { email: "Alex@Northwind.example", first_name: "Alex", company: "Northwind" },
      { email: "alex@northwind.example" },
      { email: "gone@northwind.example" },
      { email: "sam@blocked.example" },
      { email: "not-an-email" },
    ] });
  assert.deepEqual(
    { added: added.data.added, duplicates: added.data.duplicates,
      invalid: added.data.invalid, suppressed: added.data.suppressed_or_blocked },
    { added: 3, duplicates: 1, invalid: 1, suppressed: 2 });
  const detail = await call(h, "GET", `/api/global-lists/${id}`, admin("agency"));
  const byEmail = Object.fromEntries(detail.data.members.map((m) => [m.email, m.status]));
  assert.equal(byEmail["alex@northwind.example"], "active");
  assert.equal(byEmail["gone@northwind.example"], "suppressed");
  assert.equal(byEmail["sam@blocked.example"], "blocked");
  // Sharing: agency-owned workspace yes, stranger no.
  const shareBad = await call(h, "POST", `/api/global-lists/${id}/share`, admin("agency"),
    { workspace_id: "stranger", permission: "view" });
  assert.equal(shareBad.status, 403);
  const share = await call(h, "POST", `/api/global-lists/${id}/share`, admin("agency"),
    { workspace_id: "client-ws", permission: "view" });
  assert.equal(share.status, 200);
  const sharedView = await call(h, "GET", "/api/global-lists", admin("client-ws"));
  assert.equal(sharedView.data.length, 1);
  assert.equal(sharedView.data[0].access, "view");
  const viewOnlyAdd = await call(h, "POST", `/api/global-lists/${id}/members`, admin("client-ws"),
    { emails: ["new@northwind.example"] });
  assert.equal(viewOnlyAdd.status, 403);
  // Shared workspace attaches to its own campaign, suppressed skipped.
  h.db.prepare(`INSERT INTO campaigns (id, org_id, name, created_at, updated_at) VALUES ('camp1','client-ws','Client camp',?,?)`).run(t, t);
  const attach = await call(h, "POST", `/api/global-lists/${id}/attach-campaign`, admin("client-ws"),
    { campaign_id: "camp1" });
  assert.equal(attach.status, 200);
  assert.equal(attach.data.added, 1);
  assert.equal(attach.data.skipped_suppressed_or_blocked, 2);
  assert.equal(attach.data.created_contacts, 1);
  const attachAgain = await call(h, "POST", `/api/global-lists/${id}/attach-campaign`, admin("client-ws"),
    { campaign_id: "camp1" });
  assert.equal(attachAgain.data.already_in_campaign, 1);
  // Merge and export.
  const other = await call(h, "POST", "/api/global-lists", admin("agency"),
    { name: "More", members: [{ email: "alex@northwind.example" }, { email: "pat@northwind.example" }] });
  const merged = await call(h, "POST", `/api/global-lists/${id}/merge`, admin("agency"),
    { source_id: other.data.id, delete_source: true });
  assert.equal(merged.data.added, 1);
  assert.equal(merged.data.duplicates, 1);
  const exported = await call(h, "GET", `/api/global-lists/${id}/export`, admin("agency"));
  assert.ok(exported.data.csv.includes("pat@northwind.example"));
  assert.ok(exported.data.csv.includes("suppressed"));
  const recheck = await call(h, "POST", `/api/global-lists/${id}/recheck`, admin("agency"), {});
  assert.equal(recheck.data.checked, 4);
});

test("client credits: allocate from agency pool, limit, transfer, revoke, me, debit", async () => {
  const h = harness(); seed(h);
  const t = "2027-01-01T00:00:00Z";
  h.db.prepare(`INSERT INTO clients (id, org_id, workspace_org_id, name, email, created_at, updated_at)
    VALUES ('cl1','agency','client-ws','Client One','one@client.example',?,?)`).run(t, t);
  h.db.prepare(`INSERT INTO clients (id, org_id, workspace_org_id, name, email, created_at, updated_at)
    VALUES ('cl2','agency',NULL,'Client Two','two@client.example',?,?)`).run(t, t);
  const before = await call(h, "GET", "/api/client-credits", admin("agency"));
  assert.equal(before.data.clients.length, 2);
  const agencyBefore = before.data.agency_balance;
  assert.ok(agencyBefore >= 5000, "agency allotment granted by credits module");
  const settings = await call(h, "PUT", "/api/client-credits/cl1/settings", admin("agency"),
    { credit_limit: 600, low_balance_threshold: 100 });
  assert.equal(settings.data.credit_limit, 600);
  const overLimit = await call(h, "POST", "/api/client-credits/cl1/allocate", admin("agency"), { amount: 700 });
  assert.equal(overLimit.status, 400);
  assert.equal(overLimit.json.code, "credit_limit_exceeded");
  const alloc = await call(h, "POST", "/api/client-credits/cl1/allocate", admin("agency"),
    { amount: 500, reason: "January allocation" });
  assert.equal(alloc.status, 200);
  assert.equal(alloc.data.balance, 500);
  assert.equal(alloc.data.agency_balance, agencyBefore - 500);
  const transfer = await call(h, "POST", "/api/client-credits/transfer", admin("agency"),
    { from_client_id: "cl1", to_client_id: "cl2", amount: 200 });
  assert.equal(transfer.data.from.balance, 300);
  assert.equal(transfer.data.to.balance, 200);
  const debit = await call(h, "POST", "/api/client-credits/cl2/debit", admin("agency"),
    { amount: 150, reason: "Email verification" });
  assert.equal(debit.data.balance, 50);
  assert.equal(debit.data.low_balance, true);
  const debitTooMuch = await call(h, "POST", "/api/client-credits/cl2/debit", admin("agency"), { amount: 999 });
  assert.equal(debitTooMuch.status, 402);
  const revoke = await call(h, "POST", "/api/client-credits/cl1/revoke", admin("agency"), { amount: 100 });
  assert.equal(revoke.data.balance, 200);
  assert.equal(revoke.data.agency_balance, agencyBefore - 400);
  const ledger = await call(h, "GET", "/api/client-credits/cl1/ledger", admin("agency"));
  assert.deepEqual(ledger.data.ledger.map((l) => l.kind).sort(),
    ["allocation", "revoke", "transfer_out"]);
  const me = await call(h, "GET", "/api/client-credits/me",
    { org_id: "client-ws", role: "client", email: "one@client.example" });
  assert.equal(me.data.allocated, true);
  assert.equal(me.data.balance, 200);
  const clientAllocate = await call(h, "POST", "/api/client-credits/cl1/allocate",
    { org_id: "agency", role: "client", email: "one@client.example" }, { amount: 10 });
  assert.equal(clientAllocate.status, 403, "clients cannot allocate to themselves");
});

test("CRM custom fields, single deal, and audit endpoints", async () => {
  const h = harness(); seed(h);
  const t = "2027-01-01T00:00:00Z";
  h.db.prepare(`INSERT INTO pipelines (id, org_id, name, created_at, updated_at) VALUES ('p1','agency','Sales',?,?)`).run(t, t);
  h.db.prepare(`INSERT INTO stages (id, org_id, pipeline_id, name, stage_order, created_at) VALUES ('st1','agency','p1','Qualified',1,?)`).run(t);
  h.db.prepare(`INSERT INTO deals (id, org_id, pipeline_id, stage_id, contact_id, title, created_at, updated_at)
    VALUES ('d1','agency','p1','st1','c1','Northwind rollout',?,?)`).run(t, t);
  const field = await call(h, "POST", "/api/crm-plus/custom-fields", admin("agency"),
    { entity: "deal", name: "Budget Band", field_type: "select", options: ["small", "large"] });
  assert.equal(field.status, 201);
  assert.equal(field.data.name, "budget_band");
  const badValue = await call(h, "PUT", "/api/crm-plus/deal/d1/custom-values", admin("agency"),
    { values: { budget_band: "huge" } });
  assert.equal(badValue.status, 400);
  const set = await call(h, "PUT", "/api/crm-plus/deal/d1/custom-values", admin("agency"),
    { values: { budget_band: "large" } });
  assert.equal(set.data.values.budget_band, "large");
  const deal = await call(h, "GET", "/api/crm-plus/deals/d1", admin("agency"));
  assert.equal(deal.data.stage_name, "Qualified");
  assert.equal(deal.data.custom_values.budget_band, "large");
  const audit = await call(h, "GET", "/api/crm-plus/audit", admin("agency"));
  assert.equal(audit.data.counts.deals, 1);
  assert.ok(audit.data.audit.pipelines.includes("no pipeline rename"));
  const sync = await call(h, "GET", "/api/crm-plus/sync-audit", admin("agency"));
  assert.equal(sync.data.configured.hubspot, false);
  assert.ok(sync.data.audit.hubspot.gaps.includes("no pull"));
  assert.ok(sync.data.audit.pipedrive.gaps.includes("no organisations"));
});

test("chrome extension info and quick actions", async () => {
  const h = harness(); seed(h);
  const info = await call(h, "GET", "/api/chrome-extension", admin("agency"));
  assert.equal(info.data.manifest_version, 3);
  assert.ok(info.data.endpoints.every((e) => e.exists));
  assert.ok(info.data.packaging_note.includes("Chrome Web Store"));
  const check = await call(h, "POST", "/api/chrome-extension/quick-action", admin("agency"),
    { action: "check_lead", email: "alex@northwind.example" });
  assert.equal(check.data.exists, true);
  const list = await call(h, "POST", "/api/global-lists", admin("agency"), { name: "Captured" });
  const save = await call(h, "POST", "/api/chrome-extension/quick-action", admin("agency"),
    { action: "save_to_global_list", global_list_id: list.data.id,
      lead: { email: "sam@northwind.example", first_name: "Sam", company: "Northwind" } });
  assert.equal(save.status, 201);
  assert.equal(save.data.destination, "global_list");
  assert.equal(save.data.global_list.added, 1);
  const saveAgain = await call(h, "POST", "/api/chrome-extension/quick-action", admin("agency"),
    { action: "save_lead", lead: { email: "sam@northwind.example" } });
  assert.equal(saveAgain.data.matched_existing, true);
});

test("ui registers four sections, no em dashes, no raw template code", () => {
  const h = harness();
  const ui = h.mod.ui;
  for (const id of ["personalisation-plus", "global-lists", "client-credits", "chrome-extension"]) {
    assert.ok(ui.includes('registerSection("' + id + '"'), id);
  }
  assert.ok(!ui.includes("—"), "no em dashes in UI");
  assert.ok(!ui.includes("${"), "no template literal remnants in UI");
  assert.ok(h.mod.openapi.length >= 40);
  assert.ok(h.mod.tables.length >= 10);
});
