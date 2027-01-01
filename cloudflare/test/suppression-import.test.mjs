// Suppression lists + lead import (CSV and XLSX) QA.
// A real .xlsx fixture is generated in-test (stored and deflated zip
// variants, shared-strings and inline-string cells) so the minimal XLSX
// reader is exercised against genuine Office Open XML structure.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync } from "node:zlib";
import worker, { WorkspaceRoom } from "../src/index.js";
import { findBlock, loadBlockSet } from "../src/blocklist.js";
import {
  parseCSV, parseXLSX, autoMapColumns, applyMappingOverride,
} from "../src/tabular.js";
import { createSubsequences } from "../src/p0/subsequences.js";
import { SUPPRESSION_LISTS_UI } from "../src/p0/suppression-lists-ui.js";
import { UI_HTML } from "../src/ui.js";

// ---- XLSX fixture builder (stored or deflated zip) ----
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files, deflate) {
  const chunks = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(text);
    const stored = deflate ? deflateRawSync(data) : data;
    const method = deflate ? 8 : 0;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, stored);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(stored.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + stored.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}
const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function makeXlsx(rows, { deflate = false, shared = true } = {}) {
  const strings = [];
  const stringIndex = (v) => {
    let i = strings.indexOf(v);
    if (i < 0) { strings.push(v); i = strings.length - 1; }
    return i;
  };
  const colRef = (i) => String.fromCharCode(65 + i);
  const sheetRows = rows.map((row, r) => {
    const cells = row.map((value, c) => {
      const ref = colRef(c) + (r + 1);
      if (value === "" || value == null) return "";
      if (typeof value === "number") return `<c r="${ref}"><v>${value}</v></c>`;
      if (shared) return `<c r="${ref}" t="s"><v>${stringIndex(String(value))}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(value)}</t></is></c>`;
    }).join("");
    return `<row r="${r + 1}">${cells}</row>`;
  }).join("");
  const files = {
    "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Leads" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
  };
  if (shared) {
    files["xl/sharedStrings.xml"] = `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">`
      + strings.map((s) => `<si><t>${xmlEsc(s)}</t></si>`).join("") + "</sst>";
  }
  return zipStore(files, deflate);
}
const xlsxBase64 = (rows, opts) => makeXlsx(rows, opts).toString("base64");

// ---- worker harness (same shape as blocklist-enforcement.test) ----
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
  };
}
function makeEnv() {
  const jobs = [];
  return {
    DB: fakeD1(), BODIES: fakeKV(), ROOMS: fakeRooms(),
    AI: { async run() { return { response: "ok" }; } },
    JOBS: { async send(m) { jobs.push(m); } }, _jobs: jobs,
SESSION_SECRET: "test-" + "session-secret",
SETUP_TOKEN: "test-" + "setup-token",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    APP_NAME: "Warmbly", TRANSPORT: "live", APP_URL: "https://warmbly.example.test",
  };
}
async function call(env, method, path, { token, body } = {}) {
  const res = await worker.fetch(new Request("https://warmbly.example.test" + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, {});
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, json: parsed, data: parsed?.data, text };
}
async function drainJobs(env) {
  for (const job of env._jobs.splice(0)) {
    await worker.queue({ messages: [{ body: job, ack() {}, retry() {} }] }, env, {});
  }
}
let sharedEnv = null;
function getSharedEnv() {
  if (!sharedEnv) sharedEnv = makeEnv();
  return sharedEnv;
}
async function signupOwner(env, label) {
  const suffix = label.toLowerCase().replace(/[^a-z0-9]+/g, "-") + "-" + Date.now().toString(36);
  const signup = await call(env, "POST", "/api/auth/signup", {
    body: { email: `owner-${suffix}@example.com`, password: "password-12345", name: "Owner", org_name: label },
  });
  assert.equal(signup.status, 201, signup.text);
  return { token: signup.data.token, orgId: signup.data.user.org_id, suffix };
}

// ---- pure parser tests ----
test("CSV parsing: quotes, semicolons, header detection, email pattern fallback", () => {
  const table = parseCSV('Email Address;First Name;Company\n"ada@example.com";Ada;"Analytical, Inc"\n');
  assert.deepEqual(table.headers, ["Email Address", "First Name", "Company"]);
  assert.equal(table.rows[0][2], "Analytical, Inc");
  const auto = autoMapColumns(table.headers, table.rows);
  assert.equal(auto.mapping.email, 0);
  assert.equal(auto.mapping.first_name, 1);
  assert.equal(auto.mapping.company, 2);

  // No header row: first row is data, email column found by value pattern.
  const bare = parseCSV("Ada,ada@example.com\nGrace,grace@example.com\n");
  assert.equal(bare.has_header, false);
  assert.equal(bare.rows.length, 2);
  assert.equal(autoMapColumns(bare.headers, bare.rows).mapping.email, 1);

  // Manual override beats auto-mapping, in both shapes.
  const headers = ["Contact", "Organisation", "Email"];
  const rows = [["ada@example.com", "Analytical", "wrong@example.com"]];
  const auto2 = autoMapColumns(headers, rows);
  assert.equal(auto2.mapping.email, 2, "header wins before override");
  const overridden = applyMappingOverride(headers, auto2, { email: "Contact", company: "Organisation" });
  assert.equal(overridden.mapping.email, 0);
  assert.equal(overridden.mapping.company, 1);
  const overridden2 = applyMappingOverride(headers, auto2, { Contact: "email", Email: "ignore" });
  assert.equal(overridden2.mapping.email, 0);
});

test("XLSX parsing: stored shared-strings and deflated inline-string fixtures", async () => {
  const rows = [
    ["Email", "First Name", "Company", "Score"],
    ["ada@example.com", "Ada", "Analytical & Co", 42],
    ["grace@example.com", "Grace", "Compiler <Labs>", 7],
  ];
  for (const opts of [{ deflate: false, shared: true }, { deflate: true, shared: false }, { deflate: true, shared: true }]) {
    const table = await parseXLSX(makeXlsx(rows, opts));
    assert.equal(table.format, "xlsx");
    assert.deepEqual(table.headers, ["Email", "First Name", "Company", "Score"]);
    assert.equal(table.rows.length, 2);
    assert.equal(table.rows[0][0], "ada@example.com");
    assert.equal(table.rows[0][2], "Analytical & Co");
    assert.equal(table.rows[0][3], "42");
    assert.equal(table.rows[1][2], "Compiler <Labs>");
    assert.equal(autoMapColumns(table.headers, table.rows).mapping.email, 0);
  }
  await assert.rejects(() => parseXLSX(Buffer.from("not a zip")), /Not a valid .xlsx/);
});

// ---- suppression lists end to end ----
test("suppression lists: CRUD, paste/CSV/XLSX bulk add, export, scope, enforcement, removal", async () => {
  const env = getSharedEnv();
  const { token, orgId, suffix } = await signupOwner(env, "Suppression QA");

  const mailbox = await call(env, "POST", "/api/mailboxes", {
    token, body: { email: `sender-${suffix}@alpha.example.com`, display_name: "Sender", provider: "gmail", transport: "simulated", daily_cap: 50, spacing_minutes: 0 },
  });
  assert.equal(mailbox.status, 201, mailbox.text);

  // Workspace-wide list created with pasted entries.
  const created = await call(env, "POST", "/api/suppression-lists", {
    token,
    body: { name: "Existing customers", description: "Never pitch", workspace_wide: true,
      text: "customer@prospect.example.com\n*@never.example.com\nnot-an-email@@\ncustomer@prospect.example.com\n" },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.data.scope, "workspace");
  assert.equal(created.data.bulk.added, 2);
  assert.equal(created.data.bulk.duplicates, 1);
  assert.equal(created.data.bulk.invalid, 1);
  const wsListId = created.data.id;

  const dupeName = await call(env, "POST", "/api/suppression-lists", {
    token, body: { name: "existing customers" },
  });
  assert.equal(dupeName.status, 409, dupeName.text);

  // Bulk add via XLSX upload (deflated, shared strings).
  const xlsxAdd = await call(env, "POST", `/api/suppression-lists/${wsListId}/entries`, {
    token,
    body: { filename: "suppression.xlsx",
      file_base64: xlsxBase64([
        ["kind", "value", "reason"],
        ["email", "xlsx-person@prospect.example.com", "from xlsx"],
        ["domain", "xlsx-blocked.example.com", "from xlsx"],
        ["email", "customer@prospect.example.com", "duplicate"],
        ["email", "broken@@", "invalid"],
      ], { deflate: true, shared: true }) },
  });
  assert.equal(xlsxAdd.status, 201, xlsxAdd.text);
  assert.equal(xlsxAdd.data.added, 2);
  assert.equal(xlsxAdd.data.duplicates, 1);
  assert.equal(xlsxAdd.data.invalid, 1);

  // Bulk add via CSV text with email/reason columns.
  const csvAdd = await call(env, "POST", `/api/suppression-lists/${wsListId}/import`, {
    token, body: { csv: "email,reason\ncsv-person@prospect.example.com,from csv\n" },
  });
  assert.equal(csvAdd.data.added, 1, csvAdd.text);

  const listed = await call(env, "GET", "/api/suppression-lists", { token });
  const wsListed = listed.data.find((l) => l.id === wsListId);
  assert.equal(wsListed.entry_count, 5);
  assert.equal(wsListed.email_count, 3);
  assert.equal(wsListed.domain_count, 2);

  const exported = await call(env, "GET", `/api/suppression-lists/${wsListId}/export`, { token });
  assert.match(exported.text, /customer@prospect\.example\.com/);
  assert.match(exported.text, /xlsx-blocked\.example\.com/);

  // Contacts + two campaigns sharing one lead list.
  const leadList = await call(env, "POST", "/api/lists", { token, body: { name: "Suppression QA leads" } });
  const emails = [
    "welcome@prospect.example.com",
    "customer@prospect.example.com",
    "anyone@never.example.com",
    "scoped@prospect.example.com",
  ];
  for (const email of emails) {
    const c = await call(env, "POST", "/api/contacts", { token, body: { email, list_id: leadList.data.id } });
    assert.equal(c.status, 201, c.text);
  }
  async function makeCampaign(name) {
    const campaign = await call(env, "POST", "/api/campaigns", {
      token, body: { name, list_id: leadList.data.id, daily_cap: 50, spacing_minutes: 0, mailbox_ids: [mailbox.data.id] },
    });
    assert.equal(campaign.status, 201, campaign.text);
    const step = await call(env, "POST", `/api/campaigns/${campaign.data.id}/steps`, {
      token, body: { subject: "Hello", body: "Hi there.", delay_days: 0 },
    });
    assert.equal(step.status, 201, step.text);
    return { campaign: campaign.data, step: step.data };
  }
  const a = await makeCampaign("Campaign A");
  const b = await makeCampaign("Campaign B");

  // Campaign-scoped list applied to A only.
  const scoped = await call(env, "POST", "/api/suppression-lists", {
    token, body: { name: "A only", workspace_wide: false, campaign_ids: [a.campaign.id],
      entries: [{ kind: "email", value: "scoped@prospect.example.com" }] },
  });
  assert.equal(scoped.status, 201, scoped.text);
  assert.equal(scoped.data.scope, "campaigns");
  assert.deepEqual(scoped.data.campaign_ids, [a.campaign.id]);

  const checkNoCampaign = await call(env, "POST", "/api/suppression-lists/check", {
    token, body: { email: "scoped@prospect.example.com" },
  });
  assert.equal(checkNoCampaign.data.blocked, false, "scoped list does not apply workspace-wide");
  const checkA = await call(env, "POST", "/api/suppression-lists/check", {
    token, body: { email: "scoped@prospect.example.com", campaign_id: a.campaign.id },
  });
  assert.equal(checkA.data.blocked, true);
  assert.equal(checkA.data.store, "suppression_list");
  assert.equal(checkA.data.list_name, "A only");
  const checkWs = await call(env, "POST", "/api/suppression-lists/check", {
    token, body: { email: "someone@never.example.com" },
  });
  assert.equal(checkWs.data.blocked, true);
  assert.equal(checkWs.data.kind, "domain");

  // Launch enforcement: A schedules only welcome; B also schedules scoped.
  const launchA = await call(env, "POST", `/api/campaigns/${a.campaign.id}/launch`, { token, body: {} });
  assert.equal(launchA.data.scheduled, 1, launchA.text);
  await drainJobs(env);
  const launchB = await call(env, "POST", `/api/campaigns/${b.campaign.id}/launch`, { token, body: {} });
  assert.equal(launchB.data.scheduled, 2, launchB.text);
  await drainJobs(env);
  let sendsA = await call(env, "GET", `/api/campaigns/${a.campaign.id}/sends`, { token });
  assert.deepEqual(sendsA.data.map((s) => s.to_email), ["welcome@prospect.example.com"]);
  let sendsB = await call(env, "GET", `/api/campaigns/${b.campaign.id}/sends`, { token });
  assert.deepEqual(sendsB.data.map((s) => s.to_email).sort(),
    ["scoped@prospect.example.com", "welcome@prospect.example.com"]);

  // Send-time enforcement: queue sends as if scheduled before suppression.
  const now = new Date().toISOString();
  const insertSend = env.DB._db.prepare(
    `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, step_order, created_at)
     VALUES (?,?,?,?,NULL,?,?,?,'queued',?,?,1,?)`);
  insertSend.run("qa-ws", orgId, b.campaign.id, b.step.id, mailbox.data.id,
    "customer@prospect.example.com", "Hello", now, "tok-ws-" + suffix, now);
  insertSend.run("qa-scoped-a", orgId, a.campaign.id, a.step.id, mailbox.data.id,
    "scoped@prospect.example.com", "Hello", now, "tok-sa-" + suffix, now);
  insertSend.run("qa-scoped-b", orgId, b.campaign.id, b.step.id, mailbox.data.id,
    "scoped@prospect.example.com", "Hello", now, "tok-sb-" + suffix, now);
  await worker.scheduled({}, env, {});
  await drainJobs(env);
  sendsA = await call(env, "GET", `/api/campaigns/${a.campaign.id}/sends`, { token });
  sendsB = await call(env, "GET", `/api/campaigns/${b.campaign.id}/sends`, { token });
  const byId = Object.fromEntries([...sendsA.data, ...sendsB.data].map((s) => [s.id, s]));
  assert.equal(byId["qa-ws"].status, "cancelled", "workspace-wide list cancels at send time");
  assert.equal(byId["qa-scoped-a"].status, "cancelled", "campaign-scoped list cancels in its campaign");
  assert.equal(byId["qa-scoped-b"].status, "simulated_sent", "scoped list does not stop other campaigns");

  // Subsequence parent chain: a list scoped to A also covers A's child.
  const childId = "qa-child-" + suffix;
  env.DB._db.prepare(
    `INSERT INTO campaigns (id, org_id, name, status, list_id, daily_cap, spacing_minutes, track_opens, track_clicks, created_at, updated_at, parent_id, kind)
     VALUES (?,?,?,?,?,50,0,1,1,?,?,?,'subsequence')`)
    .run(childId, orgId, "A subsequence", "active", leadList.data.id, now, now, a.campaign.id);
  const one = async (e, sql, ...binds) => e.DB.prepare(sql).bind(...binds).first();
  const all = async (e, sql, ...binds) => (await e.DB.prepare(sql).bind(...binds).all()).results;
  const childHit = await findBlock(one, env, orgId, "scoped@prospect.example.com", { campaignId: childId });
  assert.equal(childHit.store, "suppression_list", "parent-scoped list covers subsequence");
  const blockSetChild = await loadBlockSet(all, env, orgId, { campaignId: childId });
  assert.equal(blockSetChild.classify("scoped@prospect.example.com"), "suppressed");
  assert.equal(blockSetChild.classify("welcome@prospect.example.com"), null);

  // Subsequence enrollment guard refuses suppressed contacts.
  const deps = {
    all, one,
    run: async (e, sql, ...binds) => e.DB.prepare(sql).bind(...binds).run(),
    uid: () => crypto.randomUUID(),
    nowISO: () => new Date().toISOString(),
    json: (data, status = 200) => new Response(JSON.stringify({ ok: true, data }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    logActivity: async () => {},
  };
  const subseq = createSubsequences(deps);
  const childStepId = "qa-child-step-" + suffix;
  env.DB._db.prepare(
    `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at)
     VALUES (?,?,?,1,'Child hello','Hi',0,?,?)`).run(childStepId, orgId, childId, now, now);
  const scopedContact = env.DB._db.prepare(
    `SELECT * FROM contacts WHERE org_id=? AND email='scoped@prospect.example.com'`).get(orgId);
  const rule = { id: "qa-rule-" + suffix, org_id: orgId, parent_campaign_id: a.campaign.id,
    subsequence_campaign_id: childId, trigger_type: "any_reply", config: "{}", first_wait_days: 0, settings: "{}" };
  const refused = await subseq._internals.enroll(env,
    { orgId, rule, contact: scopedContact, source: "manual" });
  assert.equal(refused.enrolled, false);
  assert.equal(refused.reason, "suppressed");

  // Removal re-enables: delete the scoped entry, enrollment + check clear.
  const scopedEntries = await call(env, "GET", `/api/suppression-lists/${scoped.data.id}/entries`, { token });
  const entryId = scopedEntries.data.entries[0].id;
  const removed = await call(env, "DELETE", `/api/suppression-lists/${scoped.data.id}/entries/${entryId}`, { token });
  assert.equal(removed.data.deleted, true, removed.text);
  assert.equal(removed.data.remaining_suppression, false);
  const recheck = await call(env, "POST", "/api/suppression-lists/check", {
    token, body: { email: "scoped@prospect.example.com", campaign_id: a.campaign.id },
  });
  assert.equal(recheck.data.blocked, false, "removal re-enables the address");
  const enrolled = await subseq._internals.enroll(env,
    { orgId, rule, contact: scopedContact, source: "manual" });
  assert.equal(enrolled.enrolled, true, "enrollment works after removal");

  // Distinct-but-interoperable: Block List entry still reported as its own
  // store, and deleting the suppression list does not clear it.
  await call(env, "POST", "/api/blocklist", { token, body: { email: "both@prospect.example.com" } });
  await call(env, "POST", `/api/suppression-lists/${wsListId}/entries`, {
    token, body: { entries: ["both@prospect.example.com"] },
  });
  const bothCheck = await call(env, "POST", "/api/suppression-lists/check", {
    token, body: { email: "both@prospect.example.com" },
  });
  assert.equal(bothCheck.data.blocked, true);
  assert.ok(["blocklist", "suppression_list"].includes(bothCheck.data.store));
  const deletedList = await call(env, "DELETE", `/api/suppression-lists/${wsListId}`, { token });
  assert.equal(deletedList.data.deleted, true);
  assert.ok(deletedList.data.removed_entries >= 6);
  const afterDelete = await call(env, "POST", "/api/suppression-lists/check", {
    token, body: { email: "both@prospect.example.com" },
  });
  assert.equal(afterDelete.data.blocked, true, "Block List still applies after list deletion");
  assert.equal(afterDelete.data.store, "blocklist");
  const customerAfter = await call(env, "POST", "/api/suppression-lists/check", {
    token, body: { email: "customer@prospect.example.com" },
  });
  assert.equal(customerAfter.data.blocked, false, "deleting the list re-enables its-only addresses");
});

// ---- lead import end to end ----
test("lead import CSV+XLSX: mapping, counts, list + campaign destinations, multipart", async () => {
  const env = getSharedEnv();
  const { token, orgId, suffix } = await signupOwner(env, "Import QA");
  const mailbox = await call(env, "POST", "/api/mailboxes", {
    token, body: { email: `sender-${suffix}@alpha.example.com`, display_name: "Sender", provider: "gmail", transport: "simulated", daily_cap: 50, spacing_minutes: 0 },
  });
  assert.equal(mailbox.status, 201, mailbox.text);

  // Pre-existing state for every skip reason.
  await call(env, "POST", "/api/blocklist", { token, body: { email: "blocked@prospect.example.com" } });
  await call(env, "POST", "/api/suppression-lists", {
    token, body: { name: "Do not pitch", text: "suppressed@prospect.example.com\n*@suppressed-domain.example.com\n" },
  });
  const unsub = await call(env, "POST", "/api/suppressions", {
    token, body: { email: "unsubscribed@prospect.example.com", reason: "unsubscribe", source: "campaign" },
  });
  assert.equal(unsub.status, 201, unsub.text);
  const existing = await call(env, "POST", "/api/contacts", {
    token, body: { email: "existing@prospect.example.com", first_name: "Old", company: "Old Co" },
  });
  assert.equal(existing.status, 201, existing.text);

  const campaign = await call(env, "POST", "/api/campaigns", {
    token, body: { name: "Import target", daily_cap: 50, spacing_minutes: 0, mailbox_ids: [mailbox.data.id] },
  });
  assert.equal(campaign.status, 201, campaign.text);
  await call(env, "POST", `/api/campaigns/${campaign.data.id}/steps`, {
    token, body: { subject: "Hello", body: "Hi there.", delay_days: 0 },
  });

  const csv = [
    "Email Address,First Name,Last Name,Company,City",
    "ada@prospect.example.com,Ada,Lovelace,Analytical Engines,London",
    "grace@prospect.example.com,Grace,Hopper,Compiler Labs,New York",
    "ada@prospect.example.com,Ada,Again,Duplicate Co,London",
    "existing@prospect.example.com,New,Name,New Co,Paris",
    "blocked@prospect.example.com,Blocked,Person,Blocked Co,Rome",
    "suppressed@prospect.example.com,Suppressed,Person,Suppressed Co,Berlin",
    "anyone@suppressed-domain.example.com,Domain,Person,Domain Co,Madrid",
    "unsubscribed@prospect.example.com,Unsub,Person,Unsub Co,Oslo",
    "not-an-email,Bad,Row,Bad Co,Nowhere",
  ].join("\n");

  const preview = await call(env, "POST", "/api/lead-import/preview", { token, body: { csv } });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.data.mapping.email, "Email Address");
  assert.equal(preview.data.mapping.first_name, "First Name");
  assert.equal(preview.data.mapping.company, "Company");
  assert.deepEqual(preview.data.custom_columns, [{ header: "City", field: "city" }]);
  assert.equal(preview.data.total_rows, 9);
  assert.equal(preview.data.sample[0].email, "ada@prospect.example.com");

  const imported = await call(env, "POST", "/api/lead-import", {
    token, body: { csv, list_name: "Imported leads", campaign_id: campaign.data.id },
  });
  assert.equal(imported.status, 201, imported.text);
  const s = imported.data.stats;
  assert.equal(s.total, 9);
  assert.equal(s.imported, 2);
  assert.equal(s.created, 2);
  assert.equal(s.duplicate, 2, "in-file duplicate + existing contact");
  assert.equal(s.duplicate_in_file, 1);
  assert.equal(s.duplicate_existing, 1);
  assert.equal(s.blocked, 1);
  assert.equal(s.suppressed, 2, "suppression list email + domain");
  assert.equal(s.unsubscribed, 1);
  assert.equal(s.invalid, 1);
  assert.equal(s.skipped, 7);
  assert.equal(imported.data.list.name, "Imported leads");
  assert.equal(imported.data.campaign.id, campaign.data.id);

  // Imported contacts carry mapped + custom fields and sit in both lists.
  const ada = env.DB._db.prepare(
    `SELECT * FROM contacts WHERE org_id=? AND email='ada@prospect.example.com'`).get(orgId);
  assert.equal(ada.first_name, "Ada");
  assert.equal(ada.company, "Analytical Engines");
  assert.equal(JSON.parse(ada.custom).city, "London");
  const memberships = env.DB._db.prepare(
    `SELECT COUNT(*) AS n FROM list_contacts WHERE org_id=? AND contact_id=?`).get(orgId, ada.id);
  assert.equal(memberships.n, 2, "named list + campaign list");
  const blockedContact = env.DB._db.prepare(
    `SELECT id FROM contacts WHERE org_id=? AND email='blocked@prospect.example.com'`).get(orgId);
  assert.equal(blockedContact, undefined, "blocked rows are not created");

  const job = await call(env, "GET", `/api/lead-import/${imported.data.import_id}`, { token });
  assert.equal(job.data.stats.imported, 2);

  // XLSX import with manual mapping override + overwrite of existing.
  const xlsx = xlsxBase64([
    ["Contact", "Organisation", "Given Name"],
    ["existing@prospect.example.com", "Updated Co", "Updated"],
    ["katherine@prospect.example.com", "Orbital Math", "Katherine"],
    ["suppressed@prospect.example.com", "Nope", "Nope"],
  ], { deflate: true, shared: false });
  const xlsxPreview = await call(env, "POST", "/api/lead-import/preview", {
    token, body: { filename: "leads.xlsx", file_base64: xlsx },
  });
  assert.equal(xlsxPreview.data.format, "xlsx", xlsxPreview.text);
  assert.equal(xlsxPreview.data.mapping.email, "Contact", "email column detected by value pattern");
  const xlsxImport = await call(env, "POST", "/api/lead-import", {
    token,
    body: { filename: "leads.xlsx", file_base64: xlsx, list_name: "Imported leads",
      overwrite: true, mapping: { company: "Organisation", first_name: "Given Name" } },
  });
  assert.equal(xlsxImport.status, 201, xlsxImport.text);
  assert.equal(xlsxImport.data.stats.created, 1);
  assert.equal(xlsxImport.data.stats.updated, 1);
  assert.equal(xlsxImport.data.stats.suppressed, 1);
  const updated = env.DB._db.prepare(
    `SELECT * FROM contacts WHERE org_id=? AND email='existing@prospect.example.com'`).get(orgId);
  assert.equal(updated.company, "Updated Co");
  assert.equal(updated.first_name, "Updated");

  // No email column at all is a clear, mappable error.
  const noEmail = await call(env, "POST", "/api/lead-import", {
    token, body: { csv: "Name,City\nAda,London\n" },
  });
  assert.equal(noEmail.status, 400);
  assert.equal(noEmail.json.code, "missing_email_column");

  // Multipart upload of a real .xlsx file.
  const form = new FormData();
  form.append("file", new File([makeXlsx([
    ["email", "first_name"],
    ["multipart@prospect.example.com", "Multi"],
  ], { deflate: true })], "leads.xlsx",
    { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  form.append("list_name", "Multipart leads");
  const multipartRes = await worker.fetch(new Request("https://warmbly.example.test/api/lead-import", {
    method: "POST", headers: { Authorization: "Bearer " + token }, body: form,
  }), env, {});
  const multipartJson = await multipartRes.json();
  assert.equal(multipartRes.status, 201, JSON.stringify(multipartJson));
  assert.equal(multipartJson.data.stats.imported, 1);
  assert.equal(multipartJson.data.list.name, "Multipart leads");

  // Import directly into an ACTIVE campaign schedules sends immediately.
  const launch = await call(env, "POST", `/api/campaigns/${campaign.data.id}/launch`, { token, body: {} });
  assert.equal(launch.status, 200, launch.text);
  await drainJobs(env);
  const activeImport = await call(env, "POST", "/api/lead-import", {
    token, body: { csv: "email,first_name\nlate@prospect.example.com,Late\nsuppressed@prospect.example.com,Nope\n",
      campaign_id: campaign.data.id },
  });
  assert.equal(activeImport.status, 201, activeImport.text);
  assert.equal(activeImport.data.stats.imported, 1);
  assert.equal(activeImport.data.stats.suppressed, 1);
  assert.ok(activeImport.data.campaign_launch.scheduled >= 1,
    "active campaign schedules the newly imported lead: " + JSON.stringify(activeImport.data.campaign_launch));
  await drainJobs(env);
  const sends = await call(env, "GET", `/api/campaigns/${campaign.data.id}/sends`, { token });
  const recipients = sends.data.map((x) => x.to_email);
  assert.ok(recipients.includes("late@prospect.example.com"));
  assert.ok(!recipients.includes("suppressed@prospect.example.com"));
  assert.ok(!recipients.includes("blocked@prospect.example.com"));
  assert.ok(!recipients.includes("unsubscribed@prospect.example.com"));
});

test("UI: suppression lists + import sections registered under Leads, no raw code", () => {
  assert.ok(UI_HTML.includes('["lead-import", "Import Leads"]'));
  assert.ok(UI_HTML.includes('["suppression-lists", "Suppression Lists"]'));
  assert.ok(SUPPRESSION_LISTS_UI.includes('registerSection("suppression-lists", "Suppression Lists"'));
  assert.ok(SUPPRESSION_LISTS_UI.includes('registerSection("lead-import", "Import Leads"'));
  assert.ok(SUPPRESSION_LISTS_UI.includes('accept=".csv,.xlsx,.txt"'));
  assert.ok(SUPPRESSION_LISTS_UI.includes("/api/suppression-lists"));
  assert.ok(SUPPRESSION_LISTS_UI.includes("/api/lead-import/preview"));
  // String concatenation only in the embedded script.
  const inner = SUPPRESSION_LISTS_UI.replace(/^<script>/, "").replace(/<\/script>$/, "");
  assert.ok(!inner.includes("`"), "no template literals in embedded UI script");
  assert.ok(!inner.includes("${"), "no template interpolation in embedded UI script");
  assert.doesNotThrow(() => new Function(inner));
  for (const banned of [/freemium/i, /upgrade to/i, /pricing modal/i, /lorem ipsum/i]) {
    assert.ok(!banned.test(SUPPRESSION_LISTS_UI), String(banned));
  }
});
