// S2 — Tags + custom-variable registry (PRD P0-1).
// Tags attach to leads (contacts), campaigns, mailboxes and lists, single or
// bulk, one webhook per record actually changed unless skip_webhooks is set.
// Custom variables are defined first in a per-workspace registry; names are
// case-insensitive and reserved/built-in names are blocked. validateVariables
// is exported standalone (env.DB direct) so sequence saving can reject unknown
// {{variables}} with a named error.
import { failCode, cursorWhere, pageLimit, pageResult, requireWrite, requireAbility } from "./shared.js";

export const BUILTIN_VARIABLES = [
  "first_name", "last_name", "full_name", "name", "email", "company", "title",
  "phone", "website", "domain", "city", "state", "country", "industry",
  "sender_name", "sender_email", "signature", "unsubscribe_url",
  "current_date", "current_year", "campaign_name", "mailbox_email",
];
const RESERVED = new Set([...BUILTIN_VARIABLES,
  "id", "org_id", "workspace_id", "status", "label", "label_id", "esp", "seg",
  "created_at", "updated_at", "password", "token", "api_key", "secret"]);

export function normalizeVariableName(raw) {
  return String(raw || "").trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/[^a-z0-9_]/g, "");
}

// Extract {{variable}} / {{ variable | fallback }} / {% if variable %} names.
export function extractVariables(template) {
  const texts = [];
  const collect = (v) => {
    if (typeof v === "string") texts.push(v);
    else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object") Object.values(v).forEach(collect);
  };
  collect(template);
  const found = new Set();
  for (const text of texts) {
    for (const m of text.matchAll(/\{\{\s*([A-Za-z][A-Za-z0-9_ ]*?)\s*(?:\||\}\})/g)) {
      found.add(normalizeVariableName(m[1]));
    }
    for (const m of text.matchAll(/\{%\s*(?:if|unless|elsif)\s+([A-Za-z][A-Za-z0-9_]*)/g)) {
      found.add(normalizeVariableName(m[1]));
    }
  }
  return [...found].filter(Boolean);
}

// Standalone: returns the unknown variable names in a template (not built-in,
// not in the workspace registry). Empty array means the template is valid.
export async function validateVariables(env, orgId, template) {
  const names = extractVariables(template);
  const unknown = names.filter((n) => !RESERVED.has(n));
  if (!unknown.length) return [];
  let registered = new Set();
  try {
    const rows = await env.DB.prepare(
      `SELECT name_lower FROM custom_variables WHERE org_id=?`).bind(orgId).all();
    registered = new Set((rows.results || []).map((r) => r.name_lower));
  } catch { /* registry table not migrated yet: everything non-built-in is unknown */ }
  return unknown.filter((n) => !registered.has(n));
}

const DEFAULT_TAGS = [
  // [name, kind, color, description]
  ["Hot lead", "custom", "#dc2626", "High-intent lead worth prioritising"],
  ["VIP", "custom", "#7c3aed", "Very important account or contact"],
  ["Needs follow-up", "custom", "#d97706", "Waiting on a follow-up touch"],
  ["ESP: Gmail", "esp", "#2563eb", "Mailbox or lead on Google Workspace / Gmail"],
  ["ESP: Outlook", "esp", "#0369a1", "Mailbox or lead on Microsoft 365 / Outlook"],
  ["ESP: Yahoo", "esp", "#6d28d9", "Mailbox or lead on Yahoo Mail"],
  ["ESP: iCloud", "esp", "#475569", "Mailbox or lead on iCloud Mail"],
  ["ESP: Other", "esp", "#64748b", "Mailbox or lead on another email provider"],
  ["SEG: Proofpoint", "seg", "#b45309", "Behind a Proofpoint secure email gateway"],
  ["SEG: Mimecast", "seg", "#be123c", "Behind a Mimecast secure email gateway"],
  ["SEG: Barracuda", "seg", "#0f766e", "Behind a Barracuda secure email gateway"],
  ["SEG: Cisco", "seg", "#1d4ed8", "Behind a Cisco secure email gateway"],
  ["SEG: None detected", "seg", "#65a30d", "No secure email gateway detected"],
];
const RECORD_TABLES = { lead: "contacts", contact: "contacts", campaign: "campaigns", mailbox: "mailboxes", list: "lists" };

export function createTags(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity } = deps;

  async function fire(env, orgId, event, payload) {
    if (typeof deps.fireEvent === "function") return deps.fireEvent(env, orgId, event, payload);
    try {
      const mod = await import("./webhooks2.js");
      if (mod && typeof mod.fireEvent === "function") return mod.fireEvent(env, orgId, event, payload);
    } catch { /* webhooks2 not integrated yet: fall through to v1 webhooks */ }
    if (typeof deps.fireWebhooks === "function") return deps.fireWebhooks(env, orgId, event, payload);
  }

  async function ensureSeeded(env, orgId) {
    const existing = await one(env, `SELECT COUNT(*) AS n FROM tags WHERE org_id=?`, orgId);
    if (existing && existing.n > 0) return 0;
    const t = nowISO();
    let created = 0;
    for (const [name, kind, color, description] of DEFAULT_TAGS) {
      const r = await run(env,
        `INSERT OR IGNORE INTO tags (id, org_id, name, name_lower, color, description, kind, is_system, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        uid(), orgId, name, name.toLowerCase(), color, description, kind, kind === "custom" ? 0 : 1, t, t);
      created += (r && r.meta && r.meta.changes) || 0;
    }
    return created;
  }

  const presentTag = (r) => r && ({
    id: r.id, name: r.name, color: r.color, description: r.description,
    kind: r.kind, is_system: !!r.is_system,
    record_count: r.record_count != null ? Number(r.record_count) : undefined,
    created_at: r.created_at, updated_at: r.updated_at,
  });
  const FIELD_TYPES = ["text", "number", "date", "boolean", "url", "email"];
  const presentVariable = (r) => r && ({
    id: r.id, name: r.name, label: r.label, default_value: r.default_value,
    description: r.description,
    field_type: FIELD_TYPES.includes(r.field_type) ? r.field_type : "text",
    required: !!r.required,
    sort_order: r.sort_order != null ? Number(r.sort_order) : 0,
    created_at: r.created_at, updated_at: r.updated_at,
  });

  async function getTag(env, orgId, idOrName) {
    return (await one(env, `SELECT * FROM tags WHERE org_id=? AND id=?`, orgId, idOrName))
      || (await one(env, `SELECT * FROM tags WHERE org_id=? AND name_lower=?`, orgId, String(idOrName || "").toLowerCase()));
  }

  async function attachOrRemove(env, orgId, tag, body, action) {
    const recordType = String(body.record_type || "lead").toLowerCase();
    const table = RECORD_TABLES[recordType];
    if (!table) return failCode(`Unknown record_type "${recordType}". Use lead, campaign, mailbox or list.`, 400, "invalid_record_type");
    const ids = [...new Set([].concat(body.record_ids || body.record_id || body.ids || []).filter(Boolean).map(String))];
    if (!ids.length) return failCode("record_id or record_ids is required.", 400, "missing_record_ids");
    if (ids.length > 1000) return failCode("Attach or remove at most 1000 records at a time.", 400, "too_many_records");
    const skipWebhooks = !!(body.skip_webhooks ?? body.skipWebhooks);
    const results = [];
    for (const recordId of ids) {
      const record = await one(env, `SELECT id FROM ${table} WHERE id=? AND org_id=?`, recordId, orgId);
      if (!record) { results.push({ record_id: recordId, ok: false, error: "Record not found in this workspace." }); continue; }
      let changed = false;
      if (action === "attach") {
        const r = await run(env,
          `INSERT OR IGNORE INTO taggables (id, org_id, tag_id, record_type, record_id, created_at) VALUES (?,?,?,?,?,?)`,
          uid(), orgId, tag.id, recordType === "contact" ? "lead" : recordType, recordId, nowISO());
        changed = !!((r && r.meta && r.meta.changes) || 0);
      } else {
        const r = await run(env,
          `DELETE FROM taggables WHERE org_id=? AND tag_id=? AND record_type IN (?, 'contact') AND record_id=?`,
          orgId, tag.id, recordType, recordId);
        changed = !!((r && r.meta && r.meta.changes) || 0);
      }
      results.push({ record_id: recordId, ok: true, changed });
      if (changed && !skipWebhooks) {
        await fire(env, orgId, action === "attach" ? "tag.attached" : "tag.removed", {
          tag: { id: tag.id, name: tag.name, kind: tag.kind },
          record_type: recordType === "contact" ? "lead" : recordType, record_id: recordId,
        });
      }
    }
    const changedCount = results.filter((r) => r.changed).length;
    return json({ tag: presentTag(tag), record_type: recordType, results, changed: changedCount, skip_webhooks: skipWebhooks });
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || !["tags", "custom-variables", "taggables"].includes(seg[1])) return null;
    const method = req.method;
    const orgId = auth.org_id;
    const write = () => requireWrite(auth) || requireAbility(auth, seg[1] === "custom-variables" ? "custom_variables:write" : "tags:write");
    const read = () => requireAbility(auth, seg[1] === "custom-variables" ? "custom_variables:read" : "tags:read");

    // ---- taggables lookup (tags on one record) ----
    if (seg[1] === "taggables" && method === "GET") {
      const denied = read(); if (denied) return denied;
      const recordType = String(url.searchParams.get("record_type") || "lead").toLowerCase();
      const recordId = url.searchParams.get("record_id") || "";
      if (!recordId) return failCode("record_id is required.", 400, "missing_record_id");
      const rows = await all(env,
        `SELECT t.* FROM taggables tg JOIN tags t ON t.id=tg.tag_id
         WHERE tg.org_id=? AND tg.record_type=? AND tg.record_id=? ORDER BY t.name_lower`,
        orgId, recordType === "contact" ? "lead" : recordType, recordId);
      return json({ data: rows.map(presentTag) });
    }

    // ---- custom variables ----
    if (seg[1] === "custom-variables") {
      if (seg.length === 2 && method === "GET") {
        const denied = read(); if (denied) return denied;
        const rows = await all(env, `SELECT * FROM custom_variables WHERE org_id=? ORDER BY sort_order ASC, name_lower`, orgId);
        return json({ data: rows.map(presentVariable), builtin: BUILTIN_VARIABLES });
      }
      if (seg.length === 2 && method === "POST") {
        const denied = write(); if (denied) return denied;
        const body = await bodyJSON(req);
        const name = normalizeVariableName(body.name);
        if (!/^[a-z][a-z0-9_]*$/.test(name)) return failCode("Variable names must start with a letter and use only letters, numbers and underscores.", 400, "invalid_variable_name");
        if (RESERVED.has(name)) return failCode(`"${name}" is a reserved variable name and cannot be redefined.`, 400, "reserved_variable", { variable: name });
        const dupe = await one(env, `SELECT id FROM custom_variables WHERE org_id=? AND name_lower=?`, orgId, name);
        if (dupe) return failCode(`A custom variable named "${name}" already exists.`, 409, "variable_exists");
        const t = nowISO(), id = uid();
        await run(env,
          `INSERT INTO custom_variables (id, org_id, name, name_lower, label, default_value, description, field_type, required, sort_order, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, name, name, body.label || null,
          body.default_value != null ? String(body.default_value) : (body.default != null ? String(body.default) : null),
          body.description || null,
          FIELD_TYPES.includes(body.field_type) ? body.field_type : "text",
          body.required ? 1 : 0,
          Number.isFinite(Number(body.sort_order)) ? Math.trunc(Number(body.sort_order)) : 0, t, t);
        const row = await one(env, `SELECT * FROM custom_variables WHERE id=? AND org_id=?`, id, orgId);
        return json(presentVariable(row), 201);
      }
      if (seg[2] === "validate" && method === "POST") {
        const denied = read(); if (denied) return denied;
        const body = await bodyJSON(req);
        const template = body.template ?? body.text ?? body.subject ?? "";
        const combined = [body.subject, body.body, body.template, body.text].filter((v) => v != null);
        const unknown = await validateVariables(env, orgId, combined.length ? combined : template);
        return json({ valid: unknown.length === 0, unknown, variables: extractVariables(combined.length ? combined : template) });
      }
      if (seg.length === 3) {
        const row = await one(env, `SELECT * FROM custom_variables WHERE org_id=? AND (id=? OR name_lower=?)`,
          orgId, seg[2], normalizeVariableName(seg[2]));
        if (method === "GET") {
          const denied = read(); if (denied) return denied;
          return row ? json(presentVariable(row)) : failCode("Custom variable not found.", 404, "not_found");
        }
        const denied = write(); if (denied) return denied;
        if (!row) return failCode("Custom variable not found.", 404, "not_found");
        if (method === "PATCH" || method === "PUT") {
          const body = await bodyJSON(req);
          if (body.name != null && normalizeVariableName(body.name) !== row.name_lower) {
            return failCode("Variable names cannot be renamed; create a new variable instead.", 400, "variable_rename_blocked");
          }
          await run(env,
            `UPDATE custom_variables SET label=?, default_value=?, description=?, field_type=?, required=?, sort_order=?, updated_at=? WHERE id=? AND org_id=?`,
            body.label !== undefined ? body.label : row.label,
            body.default_value !== undefined ? (body.default_value == null ? null : String(body.default_value))
              : (body.default !== undefined ? (body.default == null ? null : String(body.default)) : row.default_value),
            body.description !== undefined ? body.description : row.description,
            FIELD_TYPES.includes(body.field_type) ? body.field_type : (row.field_type || "text"),
            body.required !== undefined ? (body.required ? 1 : 0) : (row.required ? 1 : 0),
            body.sort_order !== undefined && Number.isFinite(Number(body.sort_order))
              ? Math.trunc(Number(body.sort_order)) : (row.sort_order || 0),
            nowISO(), row.id, orgId);
          return json(presentVariable(await one(env, `SELECT * FROM custom_variables WHERE id=?`, row.id)));
        }
        if (method === "DELETE") {
          await run(env, `DELETE FROM lead_custom_values WHERE org_id=? AND name_lower=?`, orgId, row.name_lower);
          await run(env, `DELETE FROM custom_variables WHERE id=? AND org_id=?`, row.id, orgId);
          return json({ deleted: true, id: row.id, name: row.name });
        }
      }
      return null;
    }

    // ---- tags ----
    if (seg.length === 2 && method === "GET") {
      const denied = read(); if (denied) return denied;
      await ensureSeeded(env, orgId);
      const where = ["t.org_id=?"], binds = [orgId];
      const kind = url.searchParams.get("kind");
      if (kind) { where.push("t.kind=?"); binds.push(kind); }
      const search = url.searchParams.get("search") || url.searchParams.get("q");
      if (search) { where.push("t.name_lower LIKE ?"); binds.push("%" + search.toLowerCase() + "%"); }
      const rows = await all(env,
        `SELECT t.*, (SELECT COUNT(*) FROM taggables tg WHERE tg.tag_id=t.id AND tg.org_id=t.org_id) AS record_count
         FROM tags t WHERE ${where.join(" AND ")} ORDER BY t.kind, t.name_lower`, ...binds);
      return json({ data: rows.map(presentTag) });
    }
    if (seg.length === 2 && method === "POST") {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      const name = String(body.name || "").trim();
      if (!name) return failCode("A tag name is required.", 400, "missing_name");
      const dupe = await one(env, `SELECT id FROM tags WHERE org_id=? AND name_lower=?`, orgId, name.toLowerCase());
      if (dupe) return failCode(`A tag named "${name}" already exists.`, 409, "tag_exists");
      const t = nowISO(), id = uid();
      await run(env,
        `INSERT INTO tags (id, org_id, name, name_lower, color, description, kind, is_system, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, name, name.toLowerCase(), body.color || "#64748b", body.description || null,
        ["custom", "esp", "seg"].includes(body.kind) ? body.kind : "custom", 0, t, t);
      if (logActivity) await logActivity(env, orgId, "tag_created", "tag", id, name, auth.email || auth.user_id);
      return json(presentTag(await one(env, `SELECT * FROM tags WHERE id=?`, id)), 201);
    }
    // Bulk multi-tag attach/remove: {tag_ids, record_type, record_ids, skip_webhooks}
    if ((seg[2] === "attach" || seg[2] === "remove") && seg.length === 3 && method === "POST") {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      const tagIds = [...new Set([].concat(body.tag_ids || body.tag_id || []).filter(Boolean).map(String))];
      if (!tagIds.length) return failCode("tag_ids is required.", 400, "missing_tag_ids");
      const out = [];
      for (const tagId of tagIds) {
        const tag = await getTag(env, orgId, tagId);
        if (!tag) { out.push({ tag_id: tagId, ok: false, error: "Tag not found." }); continue; }
        const res = await attachOrRemove(env, orgId, tag, body, seg[2]);
        const payload = await res.json().catch(() => ({}));
        out.push({ tag_id: tag.id, ok: res.status < 400, ...(payload.data || payload) });
      }
      return json({ results: out });
    }
    if (seg.length >= 3) {
      const tag = await getTag(env, orgId, seg[2]);
      if (seg.length === 3 && method === "GET") {
        const denied = read(); if (denied) return denied;
        if (!tag) return failCode("Tag not found.", 404, "not_found");
        const count = await one(env, `SELECT COUNT(*) AS n FROM taggables WHERE org_id=? AND tag_id=?`, orgId, tag.id);
        return json(presentTag({ ...tag, record_count: count ? count.n : 0 }));
      }
      const denied = write(); if (denied) return denied;
      if (!tag) return failCode("Tag not found.", 404, "not_found");
      if (seg.length === 3 && (method === "PATCH" || method === "PUT")) {
        const body = await bodyJSON(req);
        let name = tag.name;
        if (body.name != null && String(body.name).trim() !== tag.name) {
          if (tag.is_system) return failCode("System tags cannot be renamed.", 400, "system_tag_rename_blocked");
          name = String(body.name).trim();
          if (!name) return failCode("A tag name is required.", 400, "missing_name");
          const dupe = await one(env, `SELECT id FROM tags WHERE org_id=? AND name_lower=? AND id<>?`, orgId, name.toLowerCase(), tag.id);
          if (dupe) return failCode(`A tag named "${name}" already exists.`, 409, "tag_exists");
        }
        await run(env, `UPDATE tags SET name=?, name_lower=?, color=?, description=?, updated_at=? WHERE id=? AND org_id=?`,
          name, name.toLowerCase(),
          body.color !== undefined ? body.color : tag.color,
          body.description !== undefined ? body.description : tag.description,
          nowISO(), tag.id, orgId);
        return json(presentTag(await one(env, `SELECT * FROM tags WHERE id=?`, tag.id)));
      }
      if (seg.length === 3 && method === "DELETE") {
        if (tag.is_system) return failCode("System tags cannot be deleted.", 400, "system_tag_delete_blocked");
        await run(env, `DELETE FROM taggables WHERE org_id=? AND tag_id=?`, orgId, tag.id);
        await run(env, `DELETE FROM tags WHERE id=? AND org_id=?`, tag.id, orgId);
        return json({ deleted: true, id: tag.id, name: tag.name });
      }
      if (seg.length === 4 && seg[3] === "merge" && method === "POST") {
        if (tag.is_system) return failCode("System tags cannot be merged away.", 400, "system_tag_merge_blocked");
        const body = await bodyJSON(req);
        const target = await getTag(env, orgId, body.target_id || body.target || "");
        if (!target) return failCode("Choose an existing tag to merge into.", 400, "merge_target_not_found");
        if (target.id === tag.id) return failCode("A tag cannot be merged into itself.", 400, "merge_self");
        const before = await one(env, `SELECT COUNT(*) AS n FROM taggables WHERE org_id=? AND tag_id=?`, orgId, tag.id);
        await run(env,
          `INSERT OR IGNORE INTO taggables (id, org_id, tag_id, record_type, record_id, created_at)
           SELECT lower(hex(randomblob(16))), org_id, ?, record_type, record_id, created_at
           FROM taggables WHERE org_id=? AND tag_id=?`, target.id, orgId, tag.id);
        await run(env, `DELETE FROM taggables WHERE org_id=? AND tag_id=?`, orgId, tag.id);
        await run(env, `DELETE FROM tags WHERE id=? AND org_id=?`, tag.id, orgId);
        const after = await one(env, `SELECT COUNT(*) AS n FROM taggables WHERE org_id=? AND tag_id=?`, orgId, target.id);
        if (logActivity) await logActivity(env, orgId, "tag_merged", "tag", target.id,
          tag.name + " merged into " + target.name, auth.email || auth.user_id);
        return json({ merged: true, source: presentTag(tag), target: presentTag(target),
          moved_records: before ? Number(before.n) : 0, target_record_count: after ? Number(after.n) : 0 });
      }
      if (seg.length === 4 && seg[3] === "attach" && method === "POST") {
        return attachOrRemove(env, orgId, tag, await bodyJSON(req), "attach");
      }
      if (seg.length === 4 && (seg[3] === "remove" || seg[3] === "detach") && (method === "POST" || method === "DELETE")) {
        return attachOrRemove(env, orgId, tag, await bodyJSON(req), "remove");
      }
      if (seg.length === 4 && seg[3] === "records" && method === "GET") {
        const where = ["tg.org_id=?", "tg.tag_id=?"], binds = [orgId, tag.id];
        const recordType = url.searchParams.get("record_type");
        if (recordType) { where.push("tg.record_type=?"); binds.push(recordType === "contact" ? "lead" : recordType); }
        const cur = cursorWhere(url, "tg");
        const limit = pageLimit(url);
        const rows = await all(env,
          `SELECT tg.id, tg.record_type, tg.record_id, tg.created_at FROM taggables tg
           WHERE ${where.join(" AND ")}${cur.sql} ORDER BY tg.created_at DESC, tg.id DESC LIMIT ?`,
          ...binds, ...cur.binds, limit + 1);
        return json(pageResult(rows, limit));
      }
    }
    return null;
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS tags (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, name_lower TEXT NOT NULL, color TEXT, description TEXT, kind TEXT NOT NULL DEFAULT 'custom', is_system INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, name_lower))`,
      `CREATE TABLE IF NOT EXISTS taggables (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, tag_id TEXT NOT NULL, record_type TEXT NOT NULL, record_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(tag_id, record_type, record_id))`,
      `CREATE INDEX IF NOT EXISTS idx_taggables_record ON taggables(org_id, record_type, record_id)`,
      `CREATE INDEX IF NOT EXISTS idx_taggables_tag ON taggables(org_id, tag_id)`,
      `CREATE TABLE IF NOT EXISTS custom_variables (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, name_lower TEXT NOT NULL, label TEXT, default_value TEXT, description TEXT, field_type TEXT NOT NULL DEFAULT 'text', required INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, name_lower))`,
      `CREATE TABLE IF NOT EXISTS lead_custom_values (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, variable_id TEXT, name_lower TEXT NOT NULL, value TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(lead_id, name_lower))`,
      `CREATE INDEX IF NOT EXISTS idx_lead_custom_values_lead ON lead_custom_values(org_id, lead_id)`,
    ],
    columns: {
      custom_variables: [
        ["field_type", "TEXT NOT NULL DEFAULT 'text'"],
        ["required", "INTEGER NOT NULL DEFAULT 0"],
        ["sort_order", "INTEGER NOT NULL DEFAULT 0"],
      ],
    },
    routes,
    publicRoutes: null,
    cron: null,
    queue: null,
    hooks: {},
    ui: "",
    openapi: [
      { method: "GET", path: "/api/tags", summary: "List tags (seeds ESP/SEG defaults on first use)", tag: "Tags" },
      { method: "POST", path: "/api/tags", summary: "Create a tag", tag: "Tags" },
      { method: "GET", path: "/api/tags/{id}", summary: "Get a tag with its record count", tag: "Tags" },
      { method: "PATCH", path: "/api/tags/{id}", summary: "Update a tag", tag: "Tags" },
      { method: "DELETE", path: "/api/tags/{id}", summary: "Delete a tag and its attachments", tag: "Tags" },
      { method: "POST", path: "/api/tags/{id}/attach", summary: "Attach a tag to one or many records (lead/campaign/mailbox/list); skip_webhooks supported", tag: "Tags" },
      { method: "POST", path: "/api/tags/{id}/remove", summary: "Remove a tag from one or many records; skip_webhooks supported", tag: "Tags" },
      { method: "POST", path: "/api/tags/attach", summary: "Attach many tags to many records", tag: "Tags" },
      { method: "POST", path: "/api/tags/remove", summary: "Remove many tags from many records", tag: "Tags" },
      { method: "POST", path: "/api/tags/{id}/merge", summary: "Merge a tag into another tag, moving its records", tag: "Tags" },
      { method: "GET", path: "/api/tags/{id}/records", summary: "List records carrying a tag (cursor paged)", tag: "Tags" },
      { method: "GET", path: "/api/taggables", summary: "List tags on one record (?record_type=&record_id=)", tag: "Tags" },
      { method: "GET", path: "/api/custom-variables", summary: "List custom variables and built-ins", tag: "Custom variables" },
      { method: "POST", path: "/api/custom-variables", summary: "Define a custom variable (reserved names blocked)", tag: "Custom variables" },
      { method: "GET", path: "/api/custom-variables/{id}", summary: "Get a custom variable", tag: "Custom variables" },
      { method: "PATCH", path: "/api/custom-variables/{id}", summary: "Update a custom variable default/label", tag: "Custom variables" },
      { method: "DELETE", path: "/api/custom-variables/{id}", summary: "Delete a custom variable and its lead values", tag: "Custom variables" },
      { method: "POST", path: "/api/custom-variables/validate", summary: "Validate template variables; returns unknown names", tag: "Custom variables" },
    ],
    // Exposed for coordinator/other slices and tests.
    ensureSeeded, validateVariables: (env, orgId, template) => validateVariables(env, orgId, template),
  };
}
