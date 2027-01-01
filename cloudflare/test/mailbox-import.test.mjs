// Bulk inbox import: CSV + XLSX, provider presets (Microsoft/Google/Zoho),
// one-at-a-time connection tests, per-row failure reporting, retry.
// Nothing is ever sent; the connection test is a stub keyed on the email.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync } from "node:zlib";
import { createMailboxControls, normalizeMailboxImportRow, detectMailboxProvider }
  from "../src/p0/mailbox-controls.js";
import { UI_HTML } from "../src/ui.js";

// ---- minimal XLSX fixture builder (deflated, shared strings) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function zipStore(files) {
  const chunks = [], central = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name), data = Buffer.from(text), stored = deflateRawSync(data);
    const crc = crc32(data), local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(stored.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, stored);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(stored.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf); offset += local.length + nameBuf.length + stored.length;
  }
  const centralBuf = Buffer.concat(central), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10); eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}
const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function xlsxBase64(rows) {
  const strings = [];
  const idx = (v) => { let i = strings.indexOf(v); if (i < 0) { strings.push(v); i = strings.length - 1; } return i; };
  const sheetRows = rows.map((row, r) => "<row r=\"" + (r + 1) + "\">" + row.map((value, c) => {
    if (value === "" || value == null) return "";
    const ref = String.fromCharCode(65 + c) + (r + 1);
    if (typeof value === "number") return `<c r="${ref}"><v>${value}</v></c>`;
    return `<c r="${ref}" t="s"><v>${idx(String(value))}</v></c>`;
  }).join("") + "</row>").join("");
  return zipStore({
    "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Inboxes" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
    "xl/sharedStrings.xml": `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">`
      + strings.map((s) => `<si><t>${xmlEsc(s)}</t></si>`).join("") + "</sst>",
  }).toString("base64");
}

// ---- harness ----
function makeWorld() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE mailboxes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL,
    display_name TEXT, provider TEXT NOT NULL DEFAULT 'smtp', status TEXT NOT NULL DEFAULT 'connected',
    daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10,
    warmup_enabled INTEGER NOT NULL DEFAULT 1, credential_encrypted TEXT, last_error TEXT,
    last_test_at TEXT, last_test_ok INTEGER, transport TEXT NOT NULL DEFAULT 'simulated',
    smtp_host TEXT, smtp_port INTEGER, imap_host TEXT, imap_port INTEGER, username TEXT,
    settings TEXT, tags TEXT, signature TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  let n = 0;
  const testOrder = [];
  const deps = {
    all: async (env, sql, ...b) => db.prepare(sql).all(...b.map((x) => x ?? null)),
    one: async (env, sql, ...b) => db.prepare(sql).get(...b.map((x) => x ?? null)) || null,
    run: async (env, sql, ...b) => ({ meta: { changes: Number(db.prepare(sql).run(...b.map((x) => x ?? null)).changes) } }),
    uid: () => "mb-" + (++n),
    nowISO: () => new Date().toISOString(),
    json: (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    isEmail: (s) => typeof s === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s.trim()),
    encryptCredential: async (plaintext) => "enc:" + plaintext.length,
    v2: {
      testOneMailbox: async (env, mailbox) => {
        testOrder.push(mailbox.email);
        if (String(mailbox.email).startsWith("bad")) {
          return { ok: false, checks: [{ name: "smtp_auth", ok: false,
            detail: "SMTP authentication failed for smtp.office365.com. Check the app password and that Authenticated SMTP is enabled." }] };
        }
        return { ok: true, checks: [{ name: "smtp_auth", ok: true, detail: "authenticated" },
          { name: "imap_login", ok: true, detail: "LOGIN accepted" }] };
      },
    },
  };
  const mod = createMailboxControls(deps);
  const AUTH = { org_id: "org1", user_id: "u1", role: "owner" };
  return { db, deps, testOrder,
    async call(method, path, body) {
      const url = new URL("https://example.com" + path);
      const seg = url.pathname.split("/").filter(Boolean);
      const req = new Request(url, { method, headers: { "content-type": "application/json" },
        body: body == null ? undefined : JSON.stringify(body) });
      const res = await mod.routes(req, {}, url, seg, AUTH);
      const text = await res.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return { status: res.status, text, data: parsed?.data };
    },
    row(email) { return db.prepare("SELECT * FROM mailboxes WHERE email=?").get(email); },
  };
}
const HEADERS = ["email", "provider", "display_name", "smtp_host", "smtp_port", "imap_host", "imap_port", "username", "password", "daily_cap"];

test("provider presets prefill Microsoft, Google, Zoho and default username", () => {
  const ms = normalizeMailboxImportRow({ email: "A@Company.com", provider: "microsoft", password: "x" });
  assert.equal(ms.provider, "microsoft");
  assert.equal(ms.smtp_host, "smtp.office365.com"); assert.equal(ms.smtp_port, 587);
  assert.equal(ms.imap_host, "outlook.office365.com"); assert.equal(ms.imap_port, 993);
  assert.equal(ms.username, "a@company.com");
  const g = normalizeMailboxImportRow({ email: "b@company.com", provider: "gmail" });
  assert.equal(g.provider, "google"); assert.equal(g.smtp_host, "smtp.gmail.com"); assert.equal(g.imap_host, "imap.gmail.com");
  const z = normalizeMailboxImportRow({ email: "c@zoho.com" });
  assert.equal(z.provider, "zoho"); assert.equal(z.smtp_host, "smtp.zoho.com");
  assert.equal(detectMailboxProvider({ email: "d@outlook.com" }), "microsoft");
  assert.equal(detectMailboxProvider({ email: "e@company.com", smtp_host: "smtp.office365.com" }), "microsoft");
  const explicit = normalizeMailboxImportRow({ email: "f@company.com", provider: "microsoft", smtp_host: "relay.company.com", smtp_port: 2525 });
  assert.equal(explicit.smtp_host, "relay.company.com"); assert.equal(explicit.smtp_port, 2525);
  assert.equal(explicit.imap_host, "outlook.office365.com");
});

test("XLSX bulk import: Microsoft rows prefilled, tested one at a time, failures reported, retry works", async () => {
  const w = makeWorld();
  const xlsx = xlsxBase64([HEADERS,
    ["ms1@company.com", "microsoft", "MS One", "", "", "", "", "", "app-pass-1", 30],
    ["bad@company.com", "microsoft", "Bad Creds", "", "", "", "", "", "wrong-pass", 30],
    ["ms1@company.com", "microsoft", "Duplicate", "", "", "", "", "", "app-pass-1", 30],
    ["not-an-email", "microsoft", "Broken", "", "", "", "", "", "x", 30],
    ["g1@company.com", "google", "G One", "", "", "", "", "", "app-pass-2", 25],
  ]);
  // Preview: provider shown, passwords never echoed, nothing created.
  let r = await w.call("POST", "/api/mailboxes/import-csv", { filename: "inboxes.xlsx", file_base64: xlsx, preview: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.count, 5);
  assert.equal(r.data.preview[0].provider, "microsoft");
  assert.equal(r.data.preview[0].smtp_host, "smtp.office365.com");
  assert.equal(r.data.preview[2].error, "duplicate_in_file");
  assert.equal(r.data.preview[3].error, "invalid_email");
  assert.ok(!r.text.includes("app-pass"), "preview must not echo passwords");
  assert.equal(w.row("ms1@company.com"), undefined);

  // One-at-a-time processing with offset/limit, as the UI drives it.
  const results = [];
  for (let i = 0; i < 5; i++) {
    const one = await w.call("POST", "/api/mailboxes/import-csv",
      { filename: "inboxes.xlsx", file_base64: xlsx, offset: i, limit: 1 });
    assert.equal(one.status, 201, one.text);
    assert.ok(!one.text.includes("app-pass") && !one.text.includes("wrong-pass"));
    results.push(one.data.results[0]);
  }
  assert.deepEqual(w.testOrder, ["ms1@company.com", "bad@company.com", "g1@company.com"]);
  assert.equal(results[0].connection_ok, true); assert.equal(results[0].status, "connected");
  assert.equal(results[0].warmup_enabled, true);
  assert.equal(results[1].connection_ok, false); assert.equal(results[1].status, "disconnected");
  assert.match(results[1].error, /SMTP authentication failed/);
  assert.equal(results[1].warmup_enabled, false);
  assert.equal(results[2].error, "already_exists");
  assert.equal(results[3].error, "invalid_email");
  assert.equal(results[4].connection_ok, true); assert.equal(results[4].provider, "google");

  const ms = w.row("ms1@company.com");
  assert.equal(ms.provider, "microsoft");
  assert.equal(ms.smtp_host, "smtp.office365.com"); assert.equal(ms.smtp_port, 587);
  assert.equal(ms.imap_host, "outlook.office365.com"); assert.equal(ms.imap_port, 993);
  assert.equal(ms.username, "ms1@company.com");
  assert.equal(ms.warmup_enabled, 1); assert.equal(ms.status, "connected");
  assert.ok(ms.credential_encrypted && !ms.credential_encrypted.includes("app-pass"));
  const bad = w.row("bad@company.com");
  assert.equal(bad.status, "disconnected"); assert.equal(bad.warmup_enabled, 0);
  assert.match(bad.last_error, /app password/);

  // Retry without re-uploading: still fails with the same specific reason.
  r = await w.call("POST", "/api/mailboxes/import-retry", { ids: [bad.id, ms.id] });
  assert.equal(r.data.results[0].connection_ok, false);
  assert.match(r.data.results[0].error, /SMTP authentication failed/);
  assert.equal(r.data.results[1].connection_ok, true);
  assert.equal(w.row("ms1@company.com").warmup_enabled, 1);
});

test("CSV bulk import with provider column and blank hosts", async () => {
  const w = makeWorld();
  const csv = HEADERS.join(",") + "\n"
    + "ms2@company.com,microsoft,MS Two,,,,,,app-pass-3,30\n"
    + "plain@company.com,smtp,Plain,smtp.company.com,587,imap.company.com,993,plain@company.com,app-pass-4,20\n";
  const r = await w.call("POST", "/api/mailboxes/import-csv", { csv });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.data.created, 2); assert.equal(r.data.connected, 2); assert.equal(r.data.failed, 0);
  assert.ok(!r.text.includes("app-pass"));
  assert.equal(w.row("ms2@company.com").smtp_host, "smtp.office365.com");
  assert.equal(w.row("ms2@company.com").provider, "microsoft");
  assert.equal(w.row("plain@company.com").provider, "smtp");
});

test("bulk import UI offers XLSX, template, progress, retry, and app password guidance", () => {
  for (const needle of [".xlsx", "Download CSV template", "bulkProgress", "Retry failed accounts",
      "app password", "OAuth consent has to be given one account at a time",
      "Microsoft / Outlook", "smtp.office365.com"]) {
    assert.ok(UI_HTML.includes(needle), "UI missing: " + needle);
  }
  assert.ok(!UI_HTML.includes("Import many SMTP / IMAP accounts at once from a CSV file."));
});

test("bulk OAuth queue: Microsoft sheet, skip, retry, resume, admin consent link", async () => {
  const w = makeWorld();
  // Queue table comes from the module migration.
  const { createMailboxControls: create } = await import("../src/p0/mailbox-controls.js");
  assert.ok(create);
  w.db.exec(`CREATE TABLE IF NOT EXISTS oauth_import_queue (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
    provider TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, mailbox_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending', error TEXT, position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, provider, email))`);
  w.db.exec(`CREATE TABLE IF NOT EXISTS instance_settings (key TEXT PRIMARY KEY, value_encrypted TEXT, value_plain TEXT, updated_at TEXT)`);

  const xlsx = xlsxBase64([["email", "display_name"],
    ["one@company.com", "One"], ["two@company.com", "Two"], ["bad-row", "Broken"]]);
  let r = await w.call("POST", "/api/mailboxes/oauth-queue",
    { provider: "microsoft", filename: "ms.xlsx", file_base64: xlsx });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.data.items.length, 3);
  assert.equal(r.data.items[0].status, "pending");
  assert.equal(r.data.items[2].error, "invalid_email");
  assert.equal(r.data.next.email, "one@company.com");
  const mb = w.row("one@company.com");
  assert.equal(mb.provider, "microsoft");
  assert.equal(mb.transport, "microsoft_graph");
  assert.equal(mb.status, "disconnected");
  assert.equal(mb.warmup_enabled, 0);
  assert.equal(mb.smtp_host, "smtp.office365.com");

  const first = r.data.items[0], second = r.data.items[1];
  r = await w.call("POST", "/api/mailboxes/oauth-queue/" + first.id + "/skip", {});
  assert.equal(r.data.item.status, "skipped");
  r = await w.call("POST", "/api/mailboxes/oauth-queue/" + second.id + "/start", {});
  assert.equal(r.data.item.status, "in_progress");
  assert.equal(r.data.oauth_provider, "microsoft");
  assert.equal(r.data.mailbox_id, w.row("two@company.com").id);
  r = await w.call("POST", "/api/mailboxes/oauth-queue/" + second.id + "/fail",
    { error: "Sign-in was not completed: access_denied" });
  assert.equal(r.data.item.status, "failed");
  // Resume: queue state survives and next points at the failed account.
  r = await w.call("GET", "/api/mailboxes/oauth-queue?provider=microsoft");
  assert.equal(r.data.total, 2);
  assert.equal(r.data.counts.skipped, 1);
  assert.equal(r.data.next.email, "two@company.com");
  r = await w.call("POST", "/api/mailboxes/oauth-queue/" + second.id + "/retry", {});
  assert.equal(r.data.item.status, "in_progress");

  // Admin consent needs the Microsoft client ID configured first.
  r = await w.call("GET", "/api/mailboxes/oauth-admin-consent-url?tenant=company.com");
  assert.equal(r.status, 503, r.text);
  w.db.prepare("INSERT INTO instance_settings VALUES ('microsoft_client_id', NULL, 'client-123', 'now')").run();
  r = await w.call("GET", "/api/mailboxes/oauth-admin-consent-url?tenant=company.com");
  assert.equal(r.status, 200, r.text);
  assert.match(r.data.url, /login\.microsoftonline\.com\/company\.com\/adminconsent/);
  assert.match(r.data.url, /client_id=client-123/);
  assert.match(r.data.url, /admin-consent-callback/);
});

test("bulk OAuth queue: Google pasted list shares the same queue engine", async () => {
  const w = makeWorld();
  w.db.exec(`CREATE TABLE IF NOT EXISTS oauth_import_queue (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
    provider TEXT NOT NULL, email TEXT NOT NULL, display_name TEXT, mailbox_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending', error TEXT, position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, provider, email))`);
  let r = await w.call("POST", "/api/mailboxes/oauth-queue",
    { provider: "google", text: "g-one@company.com\ng-two@company.com\n" });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.data.total, 2);
  const mb = w.row("g-one@company.com");
  assert.equal(mb.provider, "google");
  assert.equal(mb.transport, "gmail_api");
  assert.equal(mb.smtp_host, "smtp.gmail.com");
  r = await w.call("POST", "/api/mailboxes/oauth-queue/" + r.data.items[0].id + "/start", {});
  assert.equal(r.data.oauth_provider, "gmail");
  // Re-adding the same sheet does not duplicate queue items or mailboxes.
  r = await w.call("POST", "/api/mailboxes/oauth-queue",
    { provider: "google", text: "g-one@company.com\ng-two@company.com\n" });
  r = await w.call("GET", "/api/mailboxes/oauth-queue?provider=google");
  assert.equal(r.data.total, 2);
});

test("connect picker labels bulk options per provider", () => {
  for (const label of ["Bulk Google (OAuth)", "Bulk Microsoft (OAuth)",
      "Bulk SMTP / IMAP (CSV/XLSX)", "Bulk Zoho (CSV/XLSX)",
      "Sheet of Microsoft email addresses, no passwords",
      "Sheet with hosts, usernames, and app passwords",
      "Microsoft 365 admin consent", "Domain-wide delegation"]) {
    assert.ok(UI_HTML.includes(label), "picker/UI missing: " + label);
  }
  assert.ok(!UI_HTML.includes("Bulk OAuth sign-in\""));
});
