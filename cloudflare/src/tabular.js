// Minimal CSV + XLSX tabular parsing with no external dependencies.
// XLSX is a zip of XML: entries are located via the central directory,
// stored entries are read directly and deflated entries are inflated with
// DecompressionStream("deflate-raw") (available in Workers and Node 18+).
// Only the first worksheet is read; shared strings, inline strings, plain
// values and booleans are supported, which covers lead/suppression sheets
// exported from Excel, Google Sheets and common CRMs.

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const isValidEmail = (s) => EMAIL_RE.test(String(s || "").trim());

export function normalizeHeader(value) {
  return String(value || "").trim().toLowerCase()
    .replace(/[\s\-./]+/g, "_").replace(/[^a-z0-9_]/g, "").replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const HEADER_ALIASES = {
  email: ["email", "email_address", "e_mail", "mail", "work_email", "business_email",
    "contact_email", "lead_email", "primary_email", "emailaddress"],
  first_name: ["first_name", "firstname", "first", "given_name", "fname"],
  last_name: ["last_name", "lastname", "last", "surname", "family_name", "lname"],
  full_name: ["full_name", "name", "contact_name", "lead_name", "person_name"],
  company: ["company", "company_name", "organization", "organisation", "account",
    "account_name", "business", "employer", "org"],
  title: ["title", "job_title", "jobtitle", "position", "role", "job_role"],
  phone: ["phone", "phone_number", "mobile", "telephone", "cell"],
  website: ["website", "web_site", "url", "domain", "company_website", "homepage"],
  kind: ["kind", "type", "entry_type"],
  value: ["value", "address", "entry", "suppression", "blocked"],
  reason: ["reason", "notes", "note", "comment"],
};
const ALIAS_TO_FIELD = {};
for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
  for (const a of aliases) if (!(a in ALIAS_TO_FIELD)) ALIAS_TO_FIELD[a] = field;
}
export const KNOWN_IMPORT_FIELDS = ["email", "first_name", "last_name", "full_name", "company", "title", "phone", "website"];

// ---- CSV ----
function detectDelimiter(text) {
  const firstLine = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] || "";
  let best = ",", bestCount = 0, inQuotes = false;
  const counts = { ",": 0, ";": 0, "\t": 0, "|": 0 };
  for (const ch of firstLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch in counts) counts[ch]++;
  }
  for (const [d, n] of Object.entries(counts)) if (n > bestCount) { best = d; bestCount = n; }
  return best;
}

export function parseCSVRows(text) {
  const src = String(text || "").replace(/^\uFEFF/, "");
  const delim = detectDelimiter(src);
  const rows = [];
  let row = [], cell = "", inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell); cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows
    .map((r) => r.map((c) => String(c == null ? "" : c).trim()))
    .filter((r) => r.some((c) => c !== ""));
}

// Decide whether row 1 is a header. A row containing an email address is
// data; a row naming a known column is a header; otherwise a multi-column
// first row is treated as a header (custom fields) and a single-column
// first row as data (a bare list of addresses/domains).
export function tableFromRows(allRows) {
  const rows = (allRows || []).map((r) => (Array.isArray(r) ? r.map((c) => String(c == null ? "" : c).trim()) : [String(r == null ? "" : r).trim()]))
    .filter((r) => r.some((c) => c !== ""));
  if (!rows.length) return { headers: [], rows: [], has_header: false };
  const first = rows[0];
  const hasEmail = first.some((c) => isValidEmail(c));
  const hasKnownHeader = first.some((c) => ALIAS_TO_FIELD[normalizeHeader(c)]);
  const hasHeader = !hasEmail && (hasKnownHeader || first.length > 1);
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => { const out = r.slice(); while (out.length < width) out.push(""); return out; };
  if (hasHeader) {
    const seen = {};
    const headers = pad(first).map((h, i) => {
      let name = h || ("column_" + (i + 1));
      if (seen[name.toLowerCase()]) name = name + " (" + (i + 1) + ")";
      seen[name.toLowerCase()] = true;
      return name;
    });
    return { headers, rows: rows.slice(1).map(pad), has_header: true };
  }
  return {
    headers: Array.from({ length: width }, (_, i) => "column_" + (i + 1)),
    rows: rows.map(pad), has_header: false,
  };
}

export function parseCSV(text) {
  return { ...tableFromRows(parseCSVRows(text)), format: "csv" };
}

// ---- XLSX (zip + XML) ----
function readZipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory record: scan backwards for its signature.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid .xlsx file (zip directory not found).");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries = new Map();
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    // Local header carries its own name/extra lengths.
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    entries.set(name, { method, data: bytes.subarray(dataStart, dataStart + compressedSize) });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function inflateRaw(data) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This runtime cannot inflate .xlsx files; upload CSV instead.");
  }
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function entryText(entries, name) {
  const entry = entries.get(name);
  if (!entry) return null;
  const bytes = entry.method === 8 ? await inflateRaw(entry.data)
    : entry.method === 0 ? entry.data
    : (() => { throw new Error("Unsupported .xlsx compression method " + entry.method + "."); })();
  return new TextDecoder().decode(bytes);
}

export function decodeXmlEntities(text) {
  return String(text || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// Concatenate every <t> run inside an XML fragment (rich text safe).
function xmlTextRuns(fragment) {
  const parts = [];
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(fragment))) parts.push(decodeXmlEntities(m[1]));
  return parts.join("");
}

function columnIndex(ref) {
  const letters = String(ref || "").match(/^[A-Z]+/i);
  if (!letters) return -1;
  let n = 0;
  for (const ch of letters[0].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export async function parseXLSX(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error("Not a valid .xlsx file.");
  }
  const entries = readZipEntries(bytes);

  const shared = [];
  const sharedXml = await entryText(entries, "xl/sharedStrings.xml");
  if (sharedXml) {
    const re = /<si>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(sharedXml))) shared.push(xmlTextRuns(m[1]));
  }

  // First worksheet in workbook order, falling back to sheet1 / any sheet.
  let sheetName = null;
  const workbookXml = await entryText(entries, "xl/workbook.xml");
  const relsXml = await entryText(entries, "xl/_rels/workbook.xml.rels");
  if (workbookXml && relsXml) {
    const relTargets = {};
    for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
      const id = (m[0].match(/\bId="([^"]+)"/) || [])[1];
      const target = (m[0].match(/\bTarget="([^"]+)"/) || [])[1];
      if (id && target) relTargets[id] = target.replace(/^\//, "").replace(/^xl\//, "");
    }
    const sheetTag = workbookXml.match(/<sheet\b[^>]*>/);
    if (sheetTag) {
      const rid = (sheetTag[0].match(/\br:id="([^"]+)"/) || sheetTag[0].match(/\bId="([^"]+)"/) || [])[1];
      if (rid && relTargets[rid]) sheetName = "xl/" + relTargets[rid];
    }
  }
  if (!sheetName || !entries.has(sheetName)) {
    sheetName = entries.has("xl/worksheets/sheet1.xml") ? "xl/worksheets/sheet1.xml"
      : [...entries.keys()].filter((k) => /^xl\/worksheets\/[^/]+\.xml$/.test(k)).sort()[0];
  }
  if (!sheetName) throw new Error("No worksheet found in the .xlsx file.");
  const sheetXml = await entryText(entries, sheetName);

  const rows = [];
  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>|<row\b[^>]*\/>/g)) {
    const inner = rowMatch[1] || "";
    const cells = [];
    let nextCol = 0;
    for (const cellMatch of inner.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g)) {
      const attrs = cellMatch[1] || cellMatch[3] || "";
      const body = cellMatch[2] || "";
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/i) || [])[1];
      const col = ref ? columnIndex(ref) : nextCol;
      nextCol = col + 1;
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || "";
      let value = "";
      if (type === "inlineStr") value = xmlTextRuns(body);
      else {
        const v = body.match(/<v>([\s\S]*?)<\/v>/);
        const raw = v ? decodeXmlEntities(v[1]) : "";
        if (type === "s") value = shared[parseInt(raw, 10)] ?? "";
        else if (type === "b") value = raw === "1" ? "true" : raw === "0" ? "false" : raw;
        else value = raw; // numbers, formula string results (t="str"), errors
      }
      while (cells.length <= col) cells.push("");
      cells[col] = String(value).trim();
    }
    rows.push(cells);
  }
  return { ...tableFromRows(rows), format: "xlsx", sheet: sheetName };
}

export function base64ToBytes(base64) {
  const clean = String(base64 || "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Parse an uploaded/pasted payload in any accepted shape:
// { csv } { text } { xlsx_base64 } { file_base64, filename } { rows: [[..]] }
// { records: [{..}] } — returns { headers, rows, has_header, format }.
export async function parseTabularPayload(body = {}) {
  if (Array.isArray(body.rows) && body.rows.length && Array.isArray(body.rows[0])) {
    return { ...tableFromRows(body.rows), format: "rows" };
  }
  const records = body.records || (Array.isArray(body.rows) && body.rows.length && typeof body.rows[0] === "object" ? body.rows : null)
    || body.leads || body.contacts || null;
  if (Array.isArray(records) && records.length) {
    const headers = [];
    for (const r of records) for (const k of Object.keys(r || {})) if (!headers.includes(k)) headers.push(k);
    return {
      headers, has_header: true, format: "records",
      rows: records.map((r) => headers.map((h) => (r && r[h] != null ? String(r[h]) : ""))),
    };
  }
  const filename = String(body.filename || body.file_name || "").toLowerCase();
  const b64 = body.xlsx_base64 || body.file_base64 || body.base64 || null;
  if (b64) {
    const bytes = base64ToBytes(b64);
    const looksXlsx = filename.endsWith(".xlsx") || body.xlsx_base64
      || (bytes[0] === 0x50 && bytes[1] === 0x4b);
    if (looksXlsx) return parseXLSX(bytes);
    return parseCSV(new TextDecoder().decode(bytes));
  }
  const text = body.csv ?? body.text ?? body.paste ?? body.content ?? null;
  if (typeof text === "string" && text.trim()) {
    if (filename.endsWith(".xlsx")) throw new Error("Send .xlsx files as file_base64 (or multipart upload), not text.");
    return parseCSV(text);
  }
  return null;
}

// Auto-map header columns to known fields; the email column falls back to
// whichever column's values look like email addresses. Returns
// { mapping: { field: columnIndex }, custom: [{ index, header, name }] }.
export function autoMapColumns(headers, rows) {
  const mapping = {};
  const used = new Set();
  (headers || []).forEach((header, i) => {
    const field = ALIAS_TO_FIELD[normalizeHeader(header)];
    if (field && KNOWN_IMPORT_FIELDS.includes(field) && mapping[field] === undefined) {
      mapping[field] = i; used.add(i);
    }
  });
  if (mapping.email === undefined) {
    let best = -1, bestScore = 0;
    (headers || []).forEach((_, i) => {
      let hits = 0, seen = 0;
      for (const row of (rows || []).slice(0, 100)) {
        const v = String(row[i] || "").trim();
        if (!v) continue;
        seen++;
        if (isValidEmail(v)) hits++;
      }
      const score = seen ? hits / seen : 0;
      if (hits > 0 && score > bestScore) { bestScore = score; best = i; }
    });
    if (best >= 0) { mapping.email = best; used.add(best); }
  }
  const custom = [];
  (headers || []).forEach((header, i) => {
    if (used.has(i)) return;
    let name = normalizeHeader(header);
    if (!name) name = "column_" + (i + 1);
    if (!/^[a-z]/.test(name)) name = "field_" + name;
    custom.push({ index: i, header, name });
  });
  return { mapping, custom };
}

// Apply a manual mapping override. Accepted shapes:
// { email: "Email Address" } { email: 2 } { "Email Address": "email" }
// { "City": "custom:city" } { "City": "ignore" }
export function applyMappingOverride(headers, auto, override) {
  const mapping = { ...auto.mapping };
  let custom = auto.custom.slice();
  if (!override || typeof override !== "object") return { mapping, custom };
  const indexOfHeader = (name) => {
    if (typeof name === "number") return name;
    const exact = headers.indexOf(name);
    if (exact >= 0) return exact;
    const norm = normalizeHeader(name);
    return headers.findIndex((h) => normalizeHeader(h) === norm);
  };
  for (const [key, value] of Object.entries(override)) {
    if (KNOWN_IMPORT_FIELDS.includes(key)) {
      const idx = indexOfHeader(value);
      if (idx >= 0 && idx < headers.length) {
        mapping[key] = idx;
        custom = custom.filter((c) => c.index !== idx);
      } else if (value === null || value === "" || value === "ignore") {
        delete mapping[key];
      }
    } else {
      const idx = indexOfHeader(key);
      if (idx < 0) continue;
      if (KNOWN_IMPORT_FIELDS.includes(value)) {
        mapping[value] = idx;
        custom = custom.filter((c) => c.index !== idx);
      } else if (value === "ignore" || value === null || value === "") {
        custom = custom.filter((c) => c.index !== idx);
        for (const f of Object.keys(mapping)) if (mapping[f] === idx) delete mapping[f];
      } else {
        const name = normalizeHeader(String(value).replace(/^custom:/, ""));
        custom = custom.filter((c) => c.index !== idx);
        if (name) custom.push({ index: idx, header: headers[idx], name: /^[a-z]/.test(name) ? name : "field_" + name });
        for (const f of Object.keys(mapping)) if (mapping[f] === idx) delete mapping[f];
      }
    }
  }
  return { mapping, custom };
}

export function csvEscape(value) {
  const s = String(value == null ? "" : value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export function toCSV(headers, rows) {
  return [headers, ...rows].map((r) => r.map(csvEscape).join(",")).join("\n") + "\n";
}
