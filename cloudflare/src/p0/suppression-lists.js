// Suppression lists (first-class, named, reusable) + lead list import
// from CSV/XLSX. Suppression lists are distinct from the Block List
// (`blocklist`) and from unsubscribe/bounce records (`suppressions`), but
// all three are enforced together by src/blocklist.js findBlock/loadBlockSet
// at launch, follow-up scheduling, subsequence enrollment and send time.
// A list is workspace-wide by default, or scoped to selected campaigns
// (scope follows the subsequence parent chain).
import { failCode, requireWrite, requireAbility, pageLimit } from "./shared.js";
import { findBlock, loadBlockSet, normalizeDomain, normalizeEmail } from "../blocklist.js";
import {
  parseTabularPayload, autoMapColumns, applyMappingOverride, normalizeHeader,
  isValidEmail, toCSV, KNOWN_IMPORT_FIELDS,
} from "../tabular.js";
import { SUPPRESSION_LISTS_UI } from "./suppression-lists-ui.js";

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const MAX_ROWS = 10000;

export function normalizeSuppressionEntry(raw) {
  // raw: string | { kind, value|email|domain, reason }
  let kind = null, value = "", reason = null;
  if (typeof raw === "string") value = raw;
  else if (raw && typeof raw === "object") {
    kind = raw.kind || raw.type || null;
    value = raw.value ?? raw.email ?? raw.domain ?? raw.address ?? "";
    reason = raw.reason || raw.note || null;
    if (!kind && raw.domain) kind = "domain";
    if (!kind && raw.email) kind = "email";
  }
  value = String(value || "").trim().toLowerCase();
  if (!value) return { ok: false, value, error: "empty" };
  if (value.startsWith("*@") || value.startsWith("@")) {
    kind = "domain";
    value = normalizeDomain(value);
  } else if (!kind) {
    kind = value.includes("@") ? "email" : "domain";
  }
  if (kind === "domain") {
    value = normalizeDomain(value);
    if (!DOMAIN_RE.test(value)) return { ok: false, kind, value, error: "invalid_domain" };
  } else {
    kind = "email";
    value = normalizeEmail(value);
    if (!isValidEmail(value)) return { ok: false, kind, value, error: "invalid_email" };
  }
  return { ok: true, kind, value, reason: reason ? String(reason).slice(0, 300) : null };
}

// Interpret a parsed table (paste/CSV/XLSX) as suppression entries.
// Accepts kind,value,reason columns; an email/address/value column with an
// optional reason column; or a bare single column of emails/domains.
export function entriesFromTable(table) {
  if (!table || !table.headers.length) return [];
  const headers = table.headers.map(normalizeHeader);
  const col = (...names) => headers.findIndex((h) => names.includes(h));
  const kindCol = col("kind", "type", "entry_type");
  const valueCol = col("value", "email", "email_address", "address", "domain", "entry", "suppression", "blocked");
  const reasonCol = col("reason", "notes", "note", "comment");
  const out = [];
  for (const row of table.rows) {
    if (kindCol >= 0 && valueCol >= 0) {
      out.push({ kind: String(row[kindCol] || "").trim().toLowerCase() || null,
        value: row[valueCol], reason: reasonCol >= 0 ? row[reasonCol] : null });
    } else if (valueCol >= 0) {
      out.push({ value: row[valueCol], reason: reasonCol >= 0 ? row[reasonCol] : null });
    } else {
      // No recognized header: first non-empty cell is the entry; a second
      // cell, when present, is treated as the reason.
      const cells = row.map((c) => String(c || "").trim());
      const first = cells.findIndex((c) => c !== "");
      if (first < 0) continue;
      out.push({ value: cells[first], reason: cells[first + 1] || null });
    }
  }
  return out;
}

export function createSuppressionLists(deps) {
  const { all, one, run, uid, nowISO, json, logActivity } = deps;
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });

  async function readPayload(req) {
    const type = req.headers.get("content-type") || "";
    if (type.includes("multipart/form-data")) {
      const form = await req.formData().catch(() => null);
      if (!form) return {};
      const body = {};
      for (const [key, value] of form.entries()) {
        if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
          const bytes = new Uint8Array(await value.arrayBuffer());
          let bin = "";
          for (let i = 0; i < bytes.length; i += 8192) {
            bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
          }
          body.file_base64 = btoa(bin);
          body.filename = value.name || body.filename || "";
        } else if (key === "mapping" || key === "campaign_ids" || key === "options") {
          try { body[key] = JSON.parse(String(value)); } catch { body[key] = value; }
        } else body[key] = value;
      }
      if (typeof body.campaign_ids === "string") {
        body.campaign_ids = body.campaign_ids.split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (body.workspace_wide !== undefined) {
        body.workspace_wide = ["1", "true", "yes"].includes(String(body.workspace_wide).toLowerCase());
      }
      if (body.overwrite !== undefined) {
        body.overwrite = ["1", "true", "yes"].includes(String(body.overwrite).toLowerCase());
      }
      return body;
    }
    return bodyJSON(req);
  }

  const getList = (env, orgId, id) =>
    one(env, `SELECT * FROM suppression_lists WHERE id=? AND org_id=?`, id, orgId);

  async function presentList(env, orgId, row) {
    const counts = await one(env,
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN kind='email' THEN 1 ELSE 0 END) AS emails,
              SUM(CASE WHEN kind='domain' THEN 1 ELSE 0 END) AS domains
         FROM suppression_list_entries WHERE org_id=? AND list_id=?`, orgId, row.id)
      .catch(() => null);
    const campaigns = await all(env,
      `SELECT c.id, c.name, c.status FROM suppression_list_campaigns s
         JOIN campaigns c ON c.id=s.campaign_id
        WHERE s.org_id=? AND s.list_id=? ORDER BY c.name`, orgId, row.id).catch(() => []);
    return {
      id: row.id, name: row.name, description: row.description || null,
      workspace_wide: !!row.workspace_wide,
      scope: row.workspace_wide ? "workspace" : "campaigns",
      entry_count: counts?.n || 0,
      email_count: counts?.emails || 0,
      domain_count: counts?.domains || 0,
      campaign_ids: campaigns.map((c) => c.id),
      campaigns,
      created_at: row.created_at, updated_at: row.updated_at,
    };
  }

  async function setCampaigns(env, orgId, listId, campaignIds) {
    const ids = [...new Set((campaignIds || []).map(String).filter(Boolean))];
    const valid = [];
    for (const id of ids) {
      const campaign = await one(env, `SELECT id FROM campaigns WHERE id=? AND org_id=?`, id, orgId);
      if (!campaign) return { error: "Campaign not found: " + id };
      valid.push(id);
    }
    await run(env, `DELETE FROM suppression_list_campaigns WHERE org_id=? AND list_id=?`, orgId, listId);
    for (const id of valid) {
      await run(env,
        `INSERT OR IGNORE INTO suppression_list_campaigns (id, org_id, list_id, campaign_id, created_at) VALUES (?,?,?,?,?)`,
        uid(), orgId, listId, id, nowISO());
    }
    return { campaign_ids: valid };
  }

  // Cancel already-queued sends that a newly added entry now suppresses.
  // Workspace-wide lists cancel everywhere; campaign-scoped lists cancel
  // in the selected campaigns and their subsequence children. Anything
  // missed here is still stopped by findBlock at send time.
  async function cancelQueuedForEntry(env, orgId, list, entry) {
    let campaignClause = "", binds = [];
    if (!list.workspace_wide) {
      const rows = await all(env,
        `SELECT campaign_id FROM suppression_list_campaigns WHERE org_id=? AND list_id=?`,
        orgId, list.id).catch(() => []);
      const ids = rows.map((r) => r.campaign_id);
      if (!ids.length) return 0;
      const marks = ids.map(() => "?").join(",");
      campaignClause = ` AND (campaign_id IN (${marks})
        OR campaign_id IN (SELECT id FROM campaigns WHERE org_id=? AND parent_id IN (${marks})))`;
      binds = [...ids, orgId, ...ids];
    }
    const match = entry.kind === "domain" ? "lower(to_email) LIKE ?" : "lower(to_email)=?";
    const value = entry.kind === "domain" ? "%@" + entry.value : entry.value;
    const result = await run(env,
      `UPDATE scheduled_sends SET status='cancelled', error=?
        WHERE org_id=? AND status IN ('queued','paused') AND ${match}${campaignClause}`,
      "blocked:" + entry.kind + ":" + entry.value, orgId, value, ...binds).catch(() => null);
    return (result && result.meta && result.meta.changes) || 0;
  }

  async function bulkAddEntries(env, orgId, list, rawEntries, source) {
    const existingRows = await all(env,
      `SELECT kind, value FROM suppression_list_entries WHERE org_id=? AND list_id=?`, orgId, list.id);
    const existing = new Set(existingRows.map((r) => r.kind + ":" + String(r.value).toLowerCase()));
    const seen = new Set();
    const stats = { total: rawEntries.length, added: 0, duplicates: 0, invalid: 0, cancelled_sends: 0 };
    const invalidSamples = [], addedEntries = [];
    for (const raw of rawEntries.slice(0, MAX_ROWS)) {
      const entry = normalizeSuppressionEntry(raw);
      if (!entry.ok) {
        stats.invalid++;
        if (invalidSamples.length < 20) invalidSamples.push({ value: entry.value || null, error: entry.error });
        continue;
      }
      const key = entry.kind + ":" + entry.value;
      if (seen.has(key) || existing.has(key)) { stats.duplicates++; continue; }
      seen.add(key);
      const id = uid();
      await run(env,
        `INSERT OR IGNORE INTO suppression_list_entries
           (id, org_id, list_id, kind, value, reason, source, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        id, orgId, list.id, entry.kind, entry.value, entry.reason, source || "manual", nowISO());
      stats.added++;
      addedEntries.push({ id, ...entry });
      stats.cancelled_sends += await cancelQueuedForEntry(env, orgId, list, entry);
    }
    if (rawEntries.length > MAX_ROWS) stats.truncated = rawEntries.length - MAX_ROWS;
    await run(env, `UPDATE suppression_lists SET updated_at=? WHERE id=? AND org_id=?`, nowISO(), list.id, orgId);
    if (logActivity) {
      await logActivity(env, orgId, "suppression_list_entries_added", "suppression_list", list.id,
        stats.added + " added to " + list.name + " (" + stats.duplicates + " duplicates, " + stats.invalid + " invalid)");
    }
    return { ...stats, invalid_samples: invalidSamples, entries: addedEntries.slice(0, 200) };
  }

  async function entriesFromBody(body) {
    const raw = [];
    if (Array.isArray(body.entries)) raw.push(...body.entries);
    if (Array.isArray(body.emails)) raw.push(...body.emails.map((email) => ({ kind: "email", value: email })));
    if (Array.isArray(body.domains)) raw.push(...body.domains.map((domain) => ({ kind: "domain", value: domain })));
    if (body.email) raw.push({ kind: "email", value: body.email, reason: body.reason });
    if (body.domain) raw.push({ kind: "domain", value: body.domain, reason: body.reason });
    if (body.value) raw.push({ kind: body.kind, value: body.value, reason: body.reason });
    const table = await parseTabularPayload(body);
    if (table) raw.push(...entriesFromTable(table));
    return raw;
  }

  // ---------- lead import ----------
  async function setCustomValues(env, orgId, leadId, values) {
    for (const [name, value] of Object.entries(values)) {
      if (value === "" || value == null) continue;
      const t = nowISO();
      try {
        await run(env,
          `INSERT OR IGNORE INTO custom_variables (id, org_id, name, name_lower, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
          uid(), orgId, name, name, t, t);
        await run(env,
          `INSERT INTO lead_custom_values (id, org_id, lead_id, name_lower, value, created_at, updated_at) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(lead_id, name_lower) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
          uid(), orgId, leadId, name, String(value), t, t);
      } catch { /* registry tables absent in partial harnesses; contacts.custom still holds values */ }
    }
  }

  async function resolveLeadList(env, orgId, body) {
    // Returns { listIds, list, campaign } or { error, status }.
    const listIds = [];
    let list = null, campaign = null;
    if (body.list_id) {
      list = await one(env, `SELECT * FROM lists WHERE id=? AND org_id=?`, body.list_id, orgId);
      if (!list) return { error: "Lead list not found.", status: 404 };
      listIds.push(list.id);
    } else if (body.list_name || body.new_list_name) {
      const name = String(body.list_name || body.new_list_name).trim();
      if (!name) return { error: "List name is required.", status: 400 };
      list = await one(env, `SELECT * FROM lists WHERE org_id=? AND lower(name)=?`, orgId, name.toLowerCase());
      if (!list) {
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
          id, orgId, name, body.list_description || null, t, t);
        list = await one(env, `SELECT * FROM lists WHERE id=?`, id);
      }
      listIds.push(list.id);
    }
    if (body.campaign_id) {
      campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, body.campaign_id, orgId);
      if (!campaign) return { error: "Campaign not found.", status: 404 };
      if (!campaign.list_id) {
        const name = campaign.name + " leads";
        let campaignList = await one(env, `SELECT * FROM lists WHERE org_id=? AND lower(name)=?`, orgId, name.toLowerCase());
        if (!campaignList) {
          const id = uid(), t = nowISO();
          await run(env, `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
            id, orgId, name, "Leads imported directly into " + campaign.name, t, t);
          campaignList = await one(env, `SELECT * FROM lists WHERE id=?`, id);
        }
        await run(env, `UPDATE campaigns SET list_id=?, updated_at=? WHERE id=? AND org_id=?`,
          campaignList.id, nowISO(), campaign.id, orgId);
        campaign = { ...campaign, list_id: campaignList.id };
      }
      if (!listIds.includes(campaign.list_id)) listIds.push(campaign.list_id);
    }
    return { listIds, list, campaign };
  }

  function mappingView(headers, mapping, custom) {
    const view = {};
    for (const field of KNOWN_IMPORT_FIELDS) {
      view[field] = mapping[field] === undefined ? null : headers[mapping[field]];
    }
    return {
      mapping: view,
      custom_columns: custom.map((c) => ({ header: c.header, field: c.name })),
    };
  }

  async function previewImport(body) {
    const table = await parseTabularPayload(body);
    if (!table || !table.headers.length) return { error: "Upload a CSV or XLSX file, or paste CSV rows." };
    const auto = autoMapColumns(table.headers, table.rows);
    const { mapping, custom } = applyMappingOverride(table.headers, auto, body.mapping);
    const sample = table.rows.slice(0, 5).map((row) => {
      const out = {};
      for (const field of KNOWN_IMPORT_FIELDS) {
        if (mapping[field] !== undefined) out[field] = row[mapping[field]] || "";
      }
      for (const c of custom) out[c.name] = row[c.index] || "";
      return out;
    });
    return {
      format: table.format, has_header: table.has_header,
      headers: table.headers, total_rows: table.rows.length,
      ...mappingView(table.headers, mapping, custom),
      email_column: mapping.email === undefined ? null : table.headers[mapping.email],
      sample,
    };
  }

  async function importLeads(env, orgId, auth, body) {
    const table = await parseTabularPayload(body);
    if (!table || !table.headers.length) return { error: "Upload a CSV or XLSX file, or paste CSV rows.", status: 400 };
    if (table.rows.length > MAX_ROWS) {
      return { error: "Import at most " + MAX_ROWS + " rows at a time.", status: 400, code: "too_many_rows" };
    }
    const auto = autoMapColumns(table.headers, table.rows);
    const { mapping, custom } = applyMappingOverride(table.headers, auto, body.mapping);
    if (mapping.email === undefined) {
      return { error: "No email column found. Map a column to Email and try again.",
        status: 400, code: "missing_email_column", headers: table.headers,
        ...mappingView(table.headers, mapping, custom) };
    }
    const dest = await resolveLeadList(env, orgId, body);
    if (dest.error) return dest;
    const overwrite = !!(body.overwrite ?? body.update_existing ?? body.options?.overwrite);
    const blockSet = await loadBlockSet(all, env, orgId, { campaignId: body.campaign_id || null });
    const existingRows = await all(env, `SELECT id, email, status, custom FROM contacts WHERE org_id=?`, orgId);
    const existingByEmail = new Map(existingRows.map((r) => [String(r.email).toLowerCase(), r]));

    const stats = { total: table.rows.length, imported: 0, created: 0, updated: 0, skipped: 0,
      duplicate: 0, duplicate_in_file: 0, duplicate_existing: 0, existing: 0,
      blocked: 0, suppressed: 0, unsubscribed: 0, invalid: 0, list_added: 0 };
    const results = [];
    const seen = new Set();
    const cell = (row, field) => (mapping[field] === undefined ? "" : String(row[mapping[field]] || "").trim());

    for (const row of table.rows) {
      const email = cell(row, "email").toLowerCase();
      const record = (status, extra = {}) => {
        if (results.length < 500) results.push({ email: email || null, status, ...extra });
      };
      if (!isValidEmail(email)) { stats.invalid++; record("invalid"); continue; }
      if (seen.has(email)) { stats.duplicate++; stats.duplicate_in_file++; record("duplicate"); continue; }
      seen.add(email);

      const existing = existingByEmail.get(email) || null;
      const classification = blockSet.classify(email)
        || (existing && existing.status === "unsubscribed" ? "unsubscribed" : null);
      if (classification) {
        stats[classification]++;
        record(classification);
        continue;
      }

      let firstName = cell(row, "first_name"), lastName = cell(row, "last_name");
      const fullName = cell(row, "full_name");
      if (fullName && !firstName && !lastName) {
        const parts = fullName.split(/\s+/);
        firstName = parts[0] || "";
        lastName = parts.slice(1).join(" ");
      }
      const fields = { first_name: firstName || null, last_name: lastName || null,
        company: cell(row, "company") || null, title: cell(row, "title") || null };
      const customValues = {};
      for (const c of custom) {
        const v = String(row[c.index] || "").trim();
        if (v) customValues[c.name] = v;
      }
      if (cell(row, "phone")) customValues.phone = cell(row, "phone");
      if (cell(row, "website")) customValues.website = cell(row, "website");

      let contactId;
      if (existing) {
        stats.existing++;
        contactId = existing.id;
        if (overwrite) {
          const sets = [], vals = [];
          for (const [f, v] of Object.entries(fields)) if (v) { sets.push(f + "=?"); vals.push(v); }
          let mergedCustom = {};
          try { mergedCustom = existing.custom ? JSON.parse(existing.custom) : {}; } catch { mergedCustom = {}; }
          if (Object.keys(customValues).length) {
            sets.push("custom=?");
            vals.push(JSON.stringify({ ...mergedCustom, ...customValues }));
          }
          if (dest.campaign && ["not_contacted", "active"].includes(existing.status)) {
            sets.push("status='active'");
          }
          if (sets.length) {
            sets.push("updated_at=?"); vals.push(nowISO(), contactId, orgId);
            await run(env, `UPDATE contacts SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
          }
          if (Object.keys(customValues).length) await setCustomValues(env, orgId, contactId, customValues);
          stats.updated++; stats.imported++;
          record("updated", { id: contactId });
        } else {
          stats.duplicate++; stats.duplicate_existing++;
          record("duplicate_existing", { id: contactId });
          if (dest.campaign && ["not_contacted"].includes(existing.status)) {
            await run(env, `UPDATE contacts SET status='active', updated_at=? WHERE id=? AND org_id=?`,
              nowISO(), contactId, orgId);
          }
        }
      } else {
        contactId = uid();
        const t = nowISO();
        await run(env,
          `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, custom, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          contactId, orgId, email, fields.first_name, fields.last_name, fields.company, fields.title,
          "active", Object.keys(customValues).length ? JSON.stringify(customValues) : null, t, t);
        existingByEmail.set(email, { id: contactId, email, status: "active" });
        if (Object.keys(customValues).length) await setCustomValues(env, orgId, contactId, customValues);
        stats.created++; stats.imported++;
        record("imported", { id: contactId });
      }
      for (const listId of dest.listIds) {
        const added = await run(env,
          `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
          uid(), orgId, listId, contactId, nowISO());
        if (added && added.meta && added.meta.changes) stats.list_added++;
      }
    }
    stats.skipped = stats.total - stats.imported;

    let campaignLaunch = null;
    if (dest.campaign && dest.campaign.status === "active" && deps.v2 && deps.v2.launchCampaign) {
      try {
        const fresh = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, dest.campaign.id, orgId);
        campaignLaunch = await deps.v2.launchCampaign(env, orgId, fresh);
      } catch (e) {
        campaignLaunch = { error: String(e && e.message || e).slice(0, 200) };
      }
    }

    const importId = uid();
    const options = { format: table.format, list_id: dest.list ? dest.list.id : null,
      list_ids: dest.listIds, campaign_id: dest.campaign ? dest.campaign.id : null, overwrite,
      mapping: mappingView(table.headers, mapping, custom).mapping };
    try {
      await run(env, `INSERT INTO lead_import_jobs (id, org_id, options, stats, status, created_at) VALUES (?,?,?,?,?,?)`,
        importId, orgId, JSON.stringify(options), JSON.stringify(stats), "completed", nowISO());
    } catch { /* job table is declared by leads.js too */ }
    if (logActivity) {
      await logActivity(env, orgId, "leads_imported", "list", dest.list ? dest.list.id : null,
        stats.imported + " imported, " + stats.skipped + " skipped from " + table.format.toUpperCase());
    }
    return {
      import_id: importId, format: table.format, headers: table.headers,
      ...mappingView(table.headers, mapping, custom),
      list: dest.list ? { id: dest.list.id, name: dest.list.name } : null,
      list_ids: dest.listIds,
      campaign: dest.campaign ? { id: dest.campaign.id, name: dest.campaign.name, status: dest.campaign.status } : null,
      campaign_launch: campaignLaunch,
      stats, results, results_truncated: table.rows.length > results.length,
    };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || !auth) return null;
    const method = req.method;
    const orgId = auth.org_id;

    // ---- lead import (CSV + XLSX) ----
    const isLeadImport = (seg[1] === "lead-import")
      || (seg[1] === "leads" && seg[2] === "import-file")
      || (seg[1] === "lead-lists" && seg[2] === "import");
    if (isLeadImport) {
      const rest = seg[1] === "lead-import" ? seg.slice(2) : seg.slice(3);
      if (method === "POST" && rest[0] === "preview") {
        const denied = requireAbility(auth, "leads:read"); if (denied) return denied;
        const body = await readPayload(req);
        try {
          const preview = await previewImport(body);
          return preview.error ? failCode(preview.error, 400, "invalid_import") : json(preview);
        } catch (e) { return failCode(String(e && e.message || e), 400, "parse_error"); }
      }
      if (method === "POST" && !rest.length) {
        const denied = requireWrite(auth) || requireAbility(auth, "leads:write");
        if (denied) return denied;
        const body = await readPayload(req);
        try {
          const result = await importLeads(env, orgId, auth, body);
          if (result.error) return failCode(result.error, result.status || 400, result.code || "import_failed", result);
          return json(result, 201);
        } catch (e) { return failCode(String(e && e.message || e), 400, "parse_error"); }
      }
      if (method === "GET" && rest.length === 1) {
        const denied = requireAbility(auth, "leads:read"); if (denied) return denied;
        const job = await one(env, `SELECT * FROM lead_import_jobs WHERE id=? AND org_id=?`, rest[0], orgId).catch(() => null);
        if (!job) return failCode("Import not found.", 404, "not_found");
        return json({ id: job.id, status: job.status,
          options: JSON.parse(job.options || "{}"), stats: JSON.parse(job.stats || "{}"),
          created_at: job.created_at });
      }
      return null;
    }

    // ---- suppression lists ----
    if (seg[1] !== "suppression-lists") return null;
    const read = () => requireAbility(auth, "blocklist:read");
    const write = () => requireWrite(auth) || requireAbility(auth, "blocklist:write");

    if (!seg[2]) {
      if (method === "GET") {
        const denied = read(); if (denied) return denied;
        const rows = await all(env,
          `SELECT * FROM suppression_lists WHERE org_id=? ORDER BY name`, orgId);
        const out = [];
        for (const row of rows) out.push(await presentList(env, orgId, row));
        return json(out);
      }
      if (method === "POST") {
        const denied = write(); if (denied) return denied;
        const body = await readPayload(req);
        const name = String(body.name || "").trim();
        if (!name) return failCode("Give the suppression list a name.", 400, "missing_name");
        const dupe = await one(env,
          `SELECT id FROM suppression_lists WHERE org_id=? AND lower(name)=?`, orgId, name.toLowerCase());
        if (dupe) return failCode("A suppression list with that name already exists.", 409, "duplicate_name");
        const workspaceWide = body.workspace_wide === undefined
          ? !(Array.isArray(body.campaign_ids) && body.campaign_ids.length)
          : !!body.workspace_wide;
        const id = uid(), t = nowISO();
        await run(env,
          `INSERT INTO suppression_lists (id, org_id, name, description, workspace_wide, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?)`,
          id, orgId, name, body.description || null, workspaceWide ? 1 : 0, t, t);
        if (Array.isArray(body.campaign_ids) && body.campaign_ids.length) {
          const set = await setCampaigns(env, orgId, id, body.campaign_ids);
          if (set.error) {
            await run(env, `DELETE FROM suppression_lists WHERE id=? AND org_id=?`, id, orgId);
            return failCode(set.error, 404, "campaign_not_found");
          }
        }
        let bulk = null;
        try {
          const raw = await entriesFromBody(body);
          if (raw.length) {
            const list = await getList(env, orgId, id);
            bulk = await bulkAddEntries(env, orgId, list, raw, body.source || "import");
          }
        } catch (e) { return failCode(String(e && e.message || e), 400, "parse_error"); }
        if (logActivity) await logActivity(env, orgId, "suppression_list_created", "suppression_list", id, name);
        const created = await presentList(env, orgId, await getList(env, orgId, id));
        return json(bulk ? { ...created, bulk } : created, 201);
      }
      return null;
    }

    if (seg[2] === "check" && method === "POST") {
      const denied = read(); if (denied) return denied;
      const body = await bodyJSON(req);
      if (!body.email) return failCode("Provide an email address to check.", 400, "missing_email");
      const hit = await findBlock(one, env, orgId, body.email, { campaignId: body.campaign_id || null });
      return json(hit
        ? { blocked: true, email: normalizeEmail(body.email), ...hit }
        : { blocked: false, email: normalizeEmail(body.email) });
    }

    const list = await getList(env, orgId, seg[2]);
    if (!list) return failCode("Suppression list not found.", 404, "not_found");

    if (!seg[3]) {
      if (method === "GET") {
        const denied = read(); if (denied) return denied;
        const presented = await presentList(env, orgId, list);
        const entries = await all(env,
          `SELECT * FROM suppression_list_entries WHERE org_id=? AND list_id=?
            ORDER BY kind, value LIMIT ?`, orgId, list.id, pageLimit(url, 500, 5000));
        return json({ ...presented, entries });
      }
      if (method === "PATCH" || method === "PUT") {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        if (body.name !== undefined) {
          const name = String(body.name || "").trim();
          if (!name) return failCode("Give the suppression list a name.", 400, "missing_name");
          const dupe = await one(env,
            `SELECT id FROM suppression_lists WHERE org_id=? AND lower(name)=? AND id<>?`,
            orgId, name.toLowerCase(), list.id);
          if (dupe) return failCode("A suppression list with that name already exists.", 409, "duplicate_name");
          await run(env, `UPDATE suppression_lists SET name=? WHERE id=? AND org_id=?`, name, list.id, orgId);
        }
        if (body.description !== undefined) {
          await run(env, `UPDATE suppression_lists SET description=? WHERE id=? AND org_id=?`,
            body.description || null, list.id, orgId);
        }
        if (body.workspace_wide !== undefined) {
          await run(env, `UPDATE suppression_lists SET workspace_wide=? WHERE id=? AND org_id=?`,
            body.workspace_wide ? 1 : 0, list.id, orgId);
        }
        if (Array.isArray(body.campaign_ids)) {
          const set = await setCampaigns(env, orgId, list.id, body.campaign_ids);
          if (set.error) return failCode(set.error, 404, "campaign_not_found");
          if (body.workspace_wide === undefined && body.campaign_ids.length) {
            await run(env, `UPDATE suppression_lists SET workspace_wide=0 WHERE id=? AND org_id=?`, list.id, orgId);
          }
        }
        await run(env, `UPDATE suppression_lists SET updated_at=? WHERE id=? AND org_id=?`, nowISO(), list.id, orgId);
        // Newly scoped/widened lists also cancel queued sends they now cover.
        const fresh = await getList(env, orgId, list.id);
        let cancelled = 0;
        if (body.workspace_wide || Array.isArray(body.campaign_ids)) {
          const entries = await all(env,
            `SELECT kind, value FROM suppression_list_entries WHERE org_id=? AND list_id=?`, orgId, list.id);
          for (const entry of entries) cancelled += await cancelQueuedForEntry(env, orgId, fresh, entry);
        }
        const presented = await presentList(env, orgId, fresh);
        return json({ ...presented, cancelled_sends: cancelled });
      }
      if (method === "DELETE") {
        const denied = write(); if (denied) return denied;
        const counts = await one(env,
          `SELECT COUNT(*) AS n FROM suppression_list_entries WHERE org_id=? AND list_id=?`, orgId, list.id);
        await run(env, `DELETE FROM suppression_list_entries WHERE org_id=? AND list_id=?`, orgId, list.id);
        await run(env, `DELETE FROM suppression_list_campaigns WHERE org_id=? AND list_id=?`, orgId, list.id);
        await run(env, `DELETE FROM suppression_lists WHERE id=? AND org_id=?`, list.id, orgId);
        if (logActivity) await logActivity(env, orgId, "suppression_list_deleted", "suppression_list", list.id, list.name);
        return json({ deleted: true, id: list.id, removed_entries: counts?.n || 0 });
      }
      return null;
    }

    if (seg[3] === "campaigns") {
      if (method === "PUT" || method === "POST") {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        const ids = body.campaign_ids || (body.campaign_id ? [body.campaign_id] : []);
        let next = ids;
        if (method === "POST") {
          const current = await all(env,
            `SELECT campaign_id FROM suppression_list_campaigns WHERE org_id=? AND list_id=?`, orgId, list.id);
          next = [...current.map((r) => r.campaign_id), ...ids];
        }
        const set = await setCampaigns(env, orgId, list.id, next);
        if (set.error) return failCode(set.error, 404, "campaign_not_found");
        if (body.workspace_wide !== undefined) {
          await run(env, `UPDATE suppression_lists SET workspace_wide=? WHERE id=? AND org_id=?`,
            body.workspace_wide ? 1 : 0, list.id, orgId);
        } else if (next.length) {
          await run(env, `UPDATE suppression_lists SET workspace_wide=0 WHERE id=? AND org_id=?`, list.id, orgId);
        }
        return json(await presentList(env, orgId, await getList(env, orgId, list.id)));
      }
      if (method === "DELETE" && seg[4]) {
        const denied = write(); if (denied) return denied;
        await run(env, `DELETE FROM suppression_list_campaigns WHERE org_id=? AND list_id=? AND campaign_id=?`,
          orgId, list.id, seg[4]);
        return json(await presentList(env, orgId, await getList(env, orgId, list.id)));
      }
      return null;
    }

    if (seg[3] === "export" && method === "GET") {
      const denied = read(); if (denied) return denied;
      const rows = await all(env,
        `SELECT kind, value, reason, source, created_at FROM suppression_list_entries
          WHERE org_id=? AND list_id=? ORDER BY kind, value`, orgId, list.id);
      const csv = toCSV(["kind", "value", "reason", "source", "created_at", "list"],
        rows.map((r) => [r.kind, r.value, r.reason || "", r.source || "", r.created_at, list.name]));
      const filename = list.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "suppression-list";
      return new Response(csv, { headers: { "content-type": "text/csv",
        "content-disposition": 'attachment; filename="' + filename + '.csv"' } });
    }

    if (seg[3] === "entries" || seg[3] === "import" || seg[3] === "bulk") {
      if (method === "GET" && seg[3] === "entries" && !seg[4]) {
        const denied = read(); if (denied) return denied;
        const q = String(url.searchParams.get("q") || url.searchParams.get("search") || "").trim().toLowerCase();
        const limit = pageLimit(url, 500, 5000);
        const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
        const rows = q
          ? await all(env, `SELECT * FROM suppression_list_entries WHERE org_id=? AND list_id=?
              AND lower(value) LIKE ? ORDER BY kind, value LIMIT ? OFFSET ?`,
              orgId, list.id, "%" + q + "%", limit, offset)
          : await all(env, `SELECT * FROM suppression_list_entries WHERE org_id=? AND list_id=?
              ORDER BY kind, value LIMIT ? OFFSET ?`, orgId, list.id, limit, offset);
        const total = await one(env,
          `SELECT COUNT(*) AS n FROM suppression_list_entries WHERE org_id=? AND list_id=?`, orgId, list.id);
        return json({ entries: rows, total: total?.n || 0, limit, offset });
      }
      if (method === "POST" && seg[3] === "entries" && seg[4] === "remove") {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        let removed = 0;
        for (const id of body.entry_ids || body.ids || []) {
          const r = await run(env,
            `DELETE FROM suppression_list_entries WHERE org_id=? AND list_id=? AND id=?`, orgId, list.id, id);
          removed += (r && r.meta && r.meta.changes) || 0;
        }
        const raw = await entriesFromBody(body).catch(() => []);
        for (const item of raw) {
          const entry = normalizeSuppressionEntry(item);
          if (!entry.ok) continue;
          const r = await run(env,
            `DELETE FROM suppression_list_entries WHERE org_id=? AND list_id=? AND kind=? AND lower(value)=?`,
            orgId, list.id, entry.kind, entry.value);
          removed += (r && r.meta && r.meta.changes) || 0;
        }
        return json({ removed, list: await presentList(env, orgId, await getList(env, orgId, list.id)) });
      }
      if (method === "POST" && !seg[4]) {
        const denied = write(); if (denied) return denied;
        const body = await readPayload(req);
        try {
          const raw = await entriesFromBody(body);
          if (!raw.length) {
            return failCode("Paste addresses, or upload a CSV or XLSX file with emails or domains.",
              400, "missing_entries");
          }
          const result = await bulkAddEntries(env, orgId, list, raw,
            body.source || (body.file_base64 || body.xlsx_base64 ? "file_import" : "bulk_add"));
          return json({ ...result, list: await presentList(env, orgId, await getList(env, orgId, list.id)) }, 201);
        } catch (e) { return failCode(String(e && e.message || e), 400, "parse_error"); }
      }
      if (method === "DELETE" && seg[3] === "entries" && seg[4]) {
        const denied = write(); if (denied) return denied;
        const entry = await one(env,
          `SELECT * FROM suppression_list_entries WHERE org_id=? AND list_id=? AND id=?`, orgId, list.id, seg[4]);
        if (!entry) return failCode("Entry not found.", 404, "not_found");
        await run(env, `DELETE FROM suppression_list_entries WHERE org_id=? AND list_id=? AND id=?`,
          orgId, list.id, seg[4]);
        // Tell the caller if another store still stops this address, so
        // "removed" is never mistaken for "will be emailed again".
        const remaining = entry.kind === "email"
          ? await findBlock(one, env, orgId, entry.value)
          : await findBlock(one, env, orgId, "probe@" + entry.value);
        return json({ deleted: true, id: seg[4], kind: entry.kind, value: entry.value,
          remaining_suppression: !!remaining, remaining: remaining || null });
      }
      if (method === "DELETE" && seg[3] === "entries" && !seg[4]) {
        const denied = write(); if (denied) return denied;
        const entry = normalizeSuppressionEntry({
          kind: url.searchParams.get("kind"), value: url.searchParams.get("value")
            || url.searchParams.get("email") || url.searchParams.get("domain"),
        });
        if (!entry.ok) return failCode("Provide kind and value, or email, or domain.", 400, "missing_value");
        const r = await run(env,
          `DELETE FROM suppression_list_entries WHERE org_id=? AND list_id=? AND kind=? AND lower(value)=?`,
          orgId, list.id, entry.kind, entry.value);
        return json({ deleted: ((r && r.meta && r.meta.changes) || 0) > 0, kind: entry.kind, value: entry.value });
      }
      return null;
    }
    return null;
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS suppression_lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        name TEXT NOT NULL, description TEXT, workspace_wide INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_suppression_lists_name ON suppression_lists(org_id, lower(name))`,
      `CREATE TABLE IF NOT EXISTS suppression_list_entries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        list_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'email', value TEXT NOT NULL,
        reason TEXT, source TEXT, created_at TEXT NOT NULL, UNIQUE(list_id, kind, value))`,
      `CREATE INDEX IF NOT EXISTS idx_suppression_entries_org ON suppression_list_entries(org_id, kind, value)`,
      `CREATE INDEX IF NOT EXISTS idx_suppression_entries_list ON suppression_list_entries(list_id, kind, value)`,
      `CREATE TABLE IF NOT EXISTS suppression_list_campaigns (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        list_id TEXT NOT NULL, campaign_id TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(list_id, campaign_id))`,
      `CREATE INDEX IF NOT EXISTS idx_suppression_campaigns ON suppression_list_campaigns(org_id, campaign_id)`,
      // Also declared by leads.js; harmless if already created.
      `CREATE TABLE IF NOT EXISTS lead_import_jobs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, options TEXT, stats TEXT, status TEXT NOT NULL DEFAULT 'completed', created_at TEXT NOT NULL)`,
    ],
    routes,
    ui: SUPPRESSION_LISTS_UI,
    openapi: [
      { method: "GET", path: "/api/suppression-lists", summary: "List suppression lists with counts and campaign scope", tag: "Suppression Lists" },
      { method: "POST", path: "/api/suppression-lists", summary: "Create a suppression list (optionally with entries from paste/CSV/XLSX)", tag: "Suppression Lists" },
      { method: "GET", path: "/api/suppression-lists/{id}", summary: "Get a suppression list with entries", tag: "Suppression Lists" },
      { method: "PATCH", path: "/api/suppression-lists/{id}", summary: "Rename, rescope (workspace-wide or campaigns)", tag: "Suppression Lists" },
      { method: "DELETE", path: "/api/suppression-lists/{id}", summary: "Delete a suppression list and its entries", tag: "Suppression Lists" },
      { method: "POST", path: "/api/suppression-lists/check", summary: "Check an address against every suppression store", tag: "Suppression Lists" },
      { method: "GET", path: "/api/suppression-lists/{id}/entries", summary: "List/search suppression entries", tag: "Suppression Lists" },
      { method: "POST", path: "/api/suppression-lists/{id}/entries", summary: "Bulk add entries via paste, CSV or XLSX", tag: "Suppression Lists" },
      { method: "POST", path: "/api/suppression-lists/{id}/entries/remove", summary: "Bulk remove entries by id or value", tag: "Suppression Lists" },
      { method: "DELETE", path: "/api/suppression-lists/{id}/entries/{entryId}", summary: "Remove one entry (re-enables unless another store applies)", tag: "Suppression Lists" },
      { method: "GET", path: "/api/suppression-lists/{id}/export", summary: "Export a suppression list as CSV", tag: "Suppression Lists" },
      { method: "PUT", path: "/api/suppression-lists/{id}/campaigns", summary: "Replace campaign selection for a scoped list", tag: "Suppression Lists" },
      { method: "DELETE", path: "/api/suppression-lists/{id}/campaigns/{campaignId}", summary: "Remove a campaign from a scoped list", tag: "Suppression Lists" },
      { method: "POST", path: "/api/lead-import/preview", summary: "Preview CSV/XLSX columns, auto-mapping and sample rows", tag: "Leads" },
      { method: "POST", path: "/api/lead-import", summary: "Import leads from CSV/XLSX with column mapping into a list and/or campaign", tag: "Leads" },
      { method: "GET", path: "/api/lead-import/{id}", summary: "Get a lead import job with stats", tag: "Leads" },
    ],
    // Bound helpers for tests / other modules.
    bulkAddEntries, importLeads, previewImport, presentList,
  };
}
