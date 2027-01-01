// S2 — Lead depth (PRD P0-1). The lead table is `contacts`; this module adds
// status/reason/pause/assignment/ESP/SEG/label columns plus activities,
// associates, bulk upsert, import options and campaign move/remove/stop.
// Pause flips queued scheduled_sends to 'paused'; resume flips them back to
// 'queued' on the same step (scheduled_at bumped to now if it has passed).
import { failCode, cursorWhere, pageLimit, pageResult, requireWrite, requireAbility } from "./shared.js";
import { normalizeVariableName } from "./tags.js";

export const LEAD_STATUSES = [
  "not_contacted", "contacted", "completed", "paused",
  "skipped", "bounced", "replied", "unsubscribed",
];
// Legacy contacts.status value from v1 seeding.
const normalizeStatus = (s) => (s === "active" || !s ? "not_contacted" : s);

export function createLeads(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON, logActivity, isEmail } = deps;
  const validEmail = typeof isEmail === "function" ? isEmail : (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || ""));

  async function fire(env, orgId, event, payload) {
    if (typeof deps.fireEvent === "function") return deps.fireEvent(env, orgId, event, payload);
    try {
      const mod = await import("./webhooks2.js");
      if (mod && typeof mod.fireEvent === "function") return mod.fireEvent(env, orgId, event, payload);
    } catch { /* fall through */ }
    if (typeof deps.fireWebhooks === "function") return deps.fireWebhooks(env, orgId, event, payload);
  }
  async function tableExists(env, name) {
    const row = await one(env, `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, name);
    return !!row;
  }
  async function recordActivity(env, orgId, leadId, type, detail, meta, actor) {
    try {
      await run(env,
        `INSERT INTO lead_activities (id, org_id, lead_id, type, detail, meta, actor, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        uid(), orgId, leadId, type, detail || null,
        meta ? JSON.stringify(meta).slice(0, 2000) : null, actor || null, nowISO());
      await run(env, `UPDATE contacts SET last_activity_at=? WHERE id=? AND org_id=?`, nowISO(), leadId, orgId);
    } catch { /* activities are audit, never block the action */ }
  }
  const getLead = (env, orgId, id) => one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, id, orgId);
  const getLeadByEmail = (env, orgId, email) =>
    one(env, `SELECT * FROM contacts WHERE org_id=? AND email=?`, orgId, String(email || "").trim().toLowerCase());

  function presentLead(r, extra = {}) {
    if (!r) return null;
    let custom = null;
    try { custom = r.custom ? JSON.parse(r.custom) : null; } catch { custom = null; }
    return {
      id: r.id, email: r.email, first_name: r.first_name, last_name: r.last_name,
      company: r.company, title: r.title,
      status: normalizeStatus(r.status), status_reason: r.status_reason || null,
      paused_at: r.paused_at || null, paused_until: r.paused_until || null,
      assigned_to: r.assigned_to || null, esp: r.esp || null, seg: r.seg || null,
      label_id: r.label_id || null, last_activity_at: r.last_activity_at || null,
      verification_status: r.verification_status || null,
      custom, created_at: r.created_at, updated_at: r.updated_at, ...extra,
    };
  }

  async function enrich(env, orgId, rows) {
    if (!rows.length) return rows.map((r) => presentLead(r));
    const ids = rows.map((r) => r.id);
    const marks = ids.map(() => "?").join(",");
    const tagsByLead = {}, labelNames = {};
    if (await tableExists(env, "taggables")) {
      const tagRows = await all(env,
        `SELECT tg.record_id, t.id, t.name, t.color, t.kind FROM taggables tg JOIN tags t ON t.id=tg.tag_id
         WHERE tg.org_id=? AND tg.record_type='lead' AND tg.record_id IN (${marks})`, orgId, ...ids);
      for (const t of tagRows) (tagsByLead[t.record_id] ||= []).push({ id: t.id, name: t.name, color: t.color, kind: t.kind });
    }
    if (await tableExists(env, "labels")) {
      const labelRows = await all(env, `SELECT id, name FROM labels WHERE org_id=?`, orgId);
      for (const l of labelRows) labelNames[l.id] = l.name;
    }
    return rows.map((r) => presentLead(r, {
      tags: tagsByLead[r.id] || [],
      label: r.label_id ? { id: r.label_id, name: labelNames[r.label_id] || null } : null,
    }));
  }

  async function customValuesFor(env, orgId, leadId) {
    if (!(await tableExists(env, "lead_custom_values"))) return {};
    const rows = await all(env,
      `SELECT name_lower, value FROM lead_custom_values WHERE org_id=? AND lead_id=? ORDER BY name_lower`, orgId, leadId);
    const registry = {};
    if (await tableExists(env, "custom_variables")) {
      for (const v of await all(env, `SELECT name_lower, default_value FROM custom_variables WHERE org_id=?`, orgId)) {
        if (v.default_value != null) registry[v.name_lower] = v.default_value;
      }
    }
    const out = { ...registry };
    for (const r of rows) out[r.name_lower] = r.value;
    return out;
  }

  async function setCustomValues(env, orgId, leadId, values) {
    const applied = {};
    for (const [rawName, rawValue] of Object.entries(values || {})) {
      const name = normalizeVariableName(rawName);
      if (!/^[a-z][a-z0-9_]*$/.test(name)) continue;
      const t = nowISO();
      // Additional Fields auto-map: register unknown variables on first use.
      try {
        await run(env,
          `INSERT OR IGNORE INTO custom_variables (id, org_id, name, name_lower, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
          uid(), orgId, name, name, t, t);
      } catch { /* registry table absent */ }
      if (rawValue === null || rawValue === undefined) {
        await run(env, `DELETE FROM lead_custom_values WHERE org_id=? AND lead_id=? AND name_lower=?`, orgId, leadId, name);
        applied[name] = null;
      } else {
        await run(env,
          `INSERT INTO lead_custom_values (id, org_id, lead_id, name_lower, value, created_at, updated_at) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(lead_id, name_lower) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
          uid(), orgId, leadId, name, String(rawValue), t, t);
        applied[name] = String(rawValue);
      }
    }
    return applied;
  }

  async function pauseLead(env, orgId, lead, reason, until, actor) {
    const prev = normalizeStatus(lead.status);
    const sends = await run(env,
      `UPDATE scheduled_sends SET status='paused' WHERE org_id=? AND contact_id=? AND status='queued'`, orgId, lead.id);
    await run(env,
      `UPDATE contacts SET status='paused', status_before_pause=?, status_reason=?, paused_at=?, paused_until=?, updated_at=? WHERE id=? AND org_id=?`,
      prev === "paused" ? (lead.status_before_pause || "contacted") : prev,
      reason || null, nowISO(), until || null, nowISO(), lead.id, orgId);
    await recordActivity(env, orgId, lead.id, "paused", reason || "Lead paused", { until: until || null }, actor);
    return { paused_sends: (sends && sends.meta && sends.meta.changes) || 0 };
  }

  async function resumeLead(env, orgId, lead, actor) {
    const sends = await run(env,
      `UPDATE scheduled_sends SET status='queued', scheduled_at=MAX(scheduled_at, ?)
       WHERE org_id=? AND contact_id=? AND status='paused'`, nowISO(), orgId, lead.id);
    let status = lead.status_before_pause;
    if (!LEAD_STATUSES.includes(status) || status === "paused") {
      const sent = await one(env,
        `SELECT id FROM scheduled_sends WHERE org_id=? AND contact_id=? AND status IN ('sent','simulated_sent') LIMIT 1`, orgId, lead.id);
      status = sent ? "contacted" : "not_contacted";
    }
    await run(env,
      `UPDATE contacts SET status=?, status_before_pause=NULL, status_reason=NULL, paused_at=NULL, paused_until=NULL, updated_at=? WHERE id=? AND org_id=?`,
      status, nowISO(), lead.id, orgId);
    await recordActivity(env, orgId, lead.id, "resumed", "Lead resumed at the same step", { status }, actor);
    return { resumed_sends: (sends && sends.meta && sends.meta.changes) || 0, status };
  }

  async function roundRobinUser(env, orgId, candidateIds) {
    let users;
    const memberWhere = candidateIds && candidateIds.length
      ? " AND u.id IN (" + candidateIds.map(() => "?").join(",") + ")" : "";
    const memberBinds = candidateIds && candidateIds.length ? candidateIds : [];
    try {
      // Members include logins whose home workspace is elsewhere.
      users = await all(env, `SELECT u.id, u.email, u.name, u.avatar_key, u.avatar_hash FROM users u
        LEFT JOIN workspace_memberships m ON m.user_id=u.id AND m.org_id=?
        WHERE (u.org_id=? OR m.id IS NOT NULL)${memberWhere} ORDER BY u.created_at, u.id`,
        orgId, orgId, ...memberBinds);
    } catch {
      users = await all(env, `SELECT id, email, name FROM users WHERE org_id=?${memberWhere.replace("u.id", "id")} ORDER BY created_at, id`,
        orgId, ...memberBinds);
    }
    if (!users.length) return null;
    let best = null;
    for (const u of users) {
      const row = await one(env, `SELECT COUNT(*) AS n FROM contacts WHERE org_id=? AND assigned_to=?`, orgId, u.id);
      const n = row ? Number(row.n) : 0;
      if (!best || n < best.n) best = { user: u, n };
    }
    return best.user;
  }

  const LEAD_FIELDS = ["first_name", "last_name", "company", "title", "esp", "seg"];

  async function upsertLead(env, orgId, row, mode, actor) {
    // mode: 'put' replace provided-or-null, 'patch' merge provided only.
    const email = String(row.email || "").trim().toLowerCase();
    if (!validEmail(email)) return { email: row.email || null, ok: false, error: "A valid email address is required." };
    const existing = await getLeadByEmail(env, orgId, email);
    const t = nowISO();
    const status = row.status != null ? String(row.status) : null;
    if (status && !LEAD_STATUSES.includes(status)) return { email, ok: false, error: `Unknown lead status "${status}".` };
    let leadId, created = false;
    if (!existing) {
      leadId = uid(); created = true;
      await run(env,
        `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, esp, seg, assigned_to, status_reason, custom, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        leadId, orgId, email,
        row.first_name ?? null, row.last_name ?? null, row.company ?? null, row.title ?? null,
        status || "not_contacted", row.esp ?? null, row.seg ?? null,
        row.assigned_to ?? null, row.status_reason ?? null,
        row.custom && typeof row.custom === "object" ? JSON.stringify(row.custom) : null, t, t);
      await recordActivity(env, orgId, leadId, "created", "Lead created", null, actor);
    } else {
      leadId = existing.id;
      const sets = [], vals = [];
      for (const f of LEAD_FIELDS) {
        if (mode === "put" || row[f] !== undefined) { sets.push(`${f}=?`); vals.push(row[f] ?? null); }
      }
      if (mode === "put" || status !== null) { sets.push("status=?"); vals.push(status || normalizeStatus(existing.status)); }
      if (mode === "put" || row.assigned_to !== undefined) { sets.push("assigned_to=?"); vals.push(row.assigned_to ?? null); }
      if (mode === "put" || row.status_reason !== undefined) { sets.push("status_reason=?"); vals.push(row.status_reason ?? null); }
      if (mode === "put" || row.custom !== undefined) {
        sets.push("custom=?");
        vals.push(row.custom && typeof row.custom === "object" ? JSON.stringify(row.custom) : null);
      }
      sets.push("updated_at=?"); vals.push(t, leadId, orgId);
      await run(env, `UPDATE contacts SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      await recordActivity(env, orgId, leadId, "updated", `Lead ${mode === "put" ? "replaced" : "updated"} via bulk upsert`, null, actor);
    }
    const customValues = row.custom_values || row.custom_variables || row.variables;
    if (customValues && typeof customValues === "object") await setCustomValues(env, orgId, leadId, customValues);
    await fire(env, orgId, created ? "lead.created" : "lead.updated", { lead: { id: leadId, email } });
    return { id: leadId, email, ok: true, created };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "leads") return null;
    // Label routes belong to labels.js.
    if (seg[3] === "label" || seg[3] === "labels") return null;
    const method = req.method;
    const orgId = auth.org_id;
    const actor = auth.email || auth.user_id || null;
    const write = () => requireWrite(auth) || requireAbility(auth, "leads:write");
    const read = () => requireAbility(auth, "leads:read");

    // ---- collection-level actions (before /:id) ----
    if (seg.length === 2 && method === "GET") {
      const denied = read(); if (denied) return denied;
      const where = ["c.org_id=?"], binds = [orgId];
      const p = url.searchParams;
      const status = p.get("status");
      if (status) {
        if (!LEAD_STATUSES.includes(status)) return failCode(`Unknown lead status "${status}".`, 400, "invalid_status");
        if (status === "not_contacted") where.push("(c.status='not_contacted' OR c.status='active')");
        else { where.push("c.status=?"); binds.push(status); }
      }
      for (const [param, col] of [["esp", "c.esp"], ["seg", "c.seg"], ["assigned_to", "c.assigned_to"]]) {
        if (p.get(param)) { where.push(`${col}=?`); binds.push(p.get(param)); }
      }
      const label = p.get("label") || p.get("label_id");
      if (label) {
        if (await tableExists(env, "labels")) {
          where.push("(c.label_id=? OR c.label_id IN (SELECT id FROM labels WHERE org_id=? AND name_lower=?))");
          binds.push(label, orgId, label.toLowerCase());
        } else { where.push("c.label_id=?"); binds.push(label); }
      }
      const tag = p.get("tag") || p.get("tag_id");
      if (tag && (await tableExists(env, "taggables"))) {
        where.push(`c.id IN (SELECT tg.record_id FROM taggables tg JOIN tags t ON t.id=tg.tag_id
          WHERE tg.org_id=? AND tg.record_type='lead' AND (t.id=? OR t.name_lower=?))`);
        binds.push(orgId, tag, tag.toLowerCase());
      }
      const campaign = p.get("campaign") || p.get("campaign_id");
      if (campaign) {
        where.push(`(c.id IN (SELECT contact_id FROM scheduled_sends WHERE org_id=? AND campaign_id=?)
          OR c.id IN (SELECT lc.contact_id FROM list_contacts lc JOIN campaigns cp ON cp.list_id=lc.list_id
                      WHERE lc.org_id=? AND cp.id=?))`);
        binds.push(orgId, campaign, orgId, campaign);
      }
      if (p.get("list_id")) {
        where.push("c.id IN (SELECT contact_id FROM list_contacts WHERE org_id=? AND list_id=?)");
        binds.push(orgId, p.get("list_id"));
      }
      const search = p.get("search") || p.get("q");
      if (search) {
        const like = "%" + search.toLowerCase() + "%";
        where.push(`(LOWER(c.email) LIKE ? OR LOWER(COALESCE(c.first_name,'')) LIKE ? OR LOWER(COALESCE(c.last_name,'')) LIKE ?
          OR LOWER(COALESCE(c.company,'')) LIKE ? OR LOWER(COALESCE(c.title,'')) LIKE ? OR LOWER(COALESCE(c.custom,'')) LIKE ?)`);
        binds.push(like, like, like, like, like, like);
      }
      const cur = cursorWhere(url, "c");
      const limit = pageLimit(url);
      const rows = await all(env,
        `SELECT c.* FROM contacts c WHERE ${where.join(" AND ")}${cur.sql}
         ORDER BY c.created_at DESC, c.id DESC LIMIT ?`, ...binds, ...cur.binds, limit + 1);
      const page = pageResult(rows, limit);
      return json({ data: await enrich(env, orgId, page.data), has_more: page.has_more, next_starting_after: page.next_starting_after });
    }

    if (seg.length === 3 && seg[2] === "summary" && method === "GET") {
      const denied = read(); if (denied) return denied;
      const byStatus = {};
      for (const s of LEAD_STATUSES) byStatus[s] = 0;
      for (const r of await all(env, `SELECT status, COUNT(*) AS n FROM contacts WHERE org_id=? GROUP BY status`, orgId)) {
        const s = normalizeStatus(r.status);
        if (s in byStatus) byStatus[s] += Number(r.n);
      }
      const group = async (col) => {
        const out = {};
        for (const r of await all(env,
          `SELECT ${col} AS k, COUNT(*) AS n FROM contacts WHERE org_id=? AND ${col} IS NOT NULL GROUP BY ${col}`, orgId)) {
          out[r.k] = Number(r.n);
        }
        return out;
      };
      const byLabel = {};
      if (await tableExists(env, "labels")) {
        for (const r of await all(env,
          `SELECT l.name AS k, COUNT(*) AS n FROM contacts c JOIN labels l ON l.id=c.label_id
           WHERE c.org_id=? GROUP BY l.name`, orgId)) byLabel[r.k] = Number(r.n);
      }
      const total = await one(env, `SELECT COUNT(*) AS n FROM contacts WHERE org_id=?`, orgId);
      return json({ total: total ? Number(total.n) : 0, by_status: byStatus, by_esp: await group("esp"), by_seg: await group("seg"), by_label: byLabel });
    }

    if (seg.length === 3 && (seg[2] === "pause" || seg[2] === "resume") && method === "POST") {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      const ids = [...new Set([].concat(body.ids || body.lead_ids || body.id || []).filter(Boolean).map(String))];
      if (!ids.length) return failCode("ids is required.", 400, "missing_ids");
      const results = [];
      for (const id of ids.slice(0, 1000)) {
        const lead = await getLead(env, orgId, id);
        if (!lead) { results.push({ id, ok: false, error: "Lead not found." }); continue; }
        const out = seg[2] === "pause"
          ? await pauseLead(env, orgId, lead, body.reason, body.until || body.paused_until, actor)
          : await resumeLead(env, orgId, lead, actor);
        results.push({ id, ok: true, ...out });
      }
      return json({ results, changed: results.filter((r) => r.ok).length });
    }

    if (seg.length === 3 && seg[2] === "assign" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      const ids = [...new Set([].concat(body.ids || body.lead_ids || body.id || []).filter(Boolean).map(String))];
      if (!ids.length) return failCode("ids is required.", 400, "missing_ids");
      const results = [];
      for (const id of ids.slice(0, 1000)) {
        const lead = await getLead(env, orgId, id);
        if (!lead) { results.push({ id, ok: false, error: "Lead not found." }); continue; }
        let assignee = body.assigned_to || body.user_id || null;
        if (body.round_robin) {
          const user = await roundRobinUser(env, orgId, body.user_ids);
          assignee = user ? user.id : null;
          if (!assignee) { results.push({ id, ok: false, error: "No workspace members to assign to." }); continue; }
        }
        await run(env, `UPDATE contacts SET assigned_to=?, updated_at=? WHERE id=? AND org_id=?`, assignee, nowISO(), id, orgId);
        await recordActivity(env, orgId, id, "assigned", assignee ? "Lead assigned" : "Lead unassigned", { assigned_to: assignee }, actor);
        results.push({ id, ok: true, assigned_to: assignee });
      }
      return json({ results });
    }

    if (seg.length === 3 && seg[2] === "bulk" && (method === "PUT" || method === "PATCH" || method === "POST")) {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      const rows = Array.isArray(body) ? body : (body.leads || body.rows || []);
      if (!Array.isArray(rows) || !rows.length) return failCode("leads array is required.", 400, "missing_leads");
      if (rows.length > 1000) return failCode("Bulk upsert at most 1000 leads at a time.", 400, "too_many_leads");
      const mode = method === "PATCH" || body.mode === "patch" ? "patch" : "put";
      const results = [];
      for (const row of rows) results.push(await upsertLead(env, orgId, row || {}, mode, actor));
      return json({
        mode, results,
        created: results.filter((r) => r.ok && r.created).length,
        updated: results.filter((r) => r.ok && !r.created).length,
        failed: results.filter((r) => !r.ok).length,
      });
    }

    if (seg.length === 3 && seg[2] === "import" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      const rows = body.rows || body.leads || [];
      if (!Array.isArray(rows) || !rows.length) return failCode("rows array is required (CSV rows as JSON objects).", 400, "missing_rows");
      if (rows.length > 5000) return failCode("Import at most 5000 rows at a time.", 400, "too_many_rows");
      const opts = {
        overwrite: !!(body.overwrite ?? body.options?.overwrite),
        skip_if_active: !!(body.skip_if_active ?? body.options?.skip_if_active),
        skip_if_paused: !!(body.skip_if_paused ?? body.options?.skip_if_paused),
        resume_completed: !!(body.resume_completed ?? body.options?.resume_completed),
        verify_on_upload: !!(body.verify_on_upload ?? body.options?.verify_on_upload),
        list_id: body.list_id || body.options?.list_id || null,
      };
      // Mapping may be {email: "Email Address"} or {"Email Address": "email"}.
      const KNOWN = ["email", "first_name", "last_name", "company", "title", "esp", "seg", "status"];
      const mapping = {};
      for (const [k, v] of Object.entries(body.mapping || {})) {
        if (KNOWN.includes(k)) mapping[k] = v;
        else if (KNOWN.includes(v)) mapping[v] = k;
        else mapping[normalizeVariableName(v)] = k; // custom variable target
      }
      const stats = { total: rows.length, created: 0, updated: 0, skipped: 0, resumed: 0, failed: 0 };
      const results = [];
      for (const raw of rows) {
        const row = {}, customValues = {};
        const mappedSources = new Set(Object.values(mapping));
        for (const field of KNOWN) {
          const source = mapping[field] || field;
          if (raw[source] !== undefined) row[field] = raw[source];
        }
        for (const [target, source] of Object.entries(mapping)) {
          if (!KNOWN.includes(target) && raw[source] !== undefined) customValues[target] = raw[source];
        }
        for (const [k, v] of Object.entries(raw)) {
          if (!KNOWN.includes(k) && !mappedSources.has(k) && v !== "" && v != null) customValues[normalizeVariableName(k)] = v;
        }
        const email = String(row.email || "").trim().toLowerCase();
        if (!validEmail(email)) { stats.failed++; results.push({ email: row.email || null, ok: false, error: "A valid email address is required." }); continue; }
        const existing = await getLeadByEmail(env, orgId, email);
        if (existing) {
          const status = normalizeStatus(existing.status);
          if (opts.skip_if_paused && status === "paused") { stats.skipped++; results.push({ id: existing.id, email, ok: true, skipped: "paused" }); continue; }
          if (opts.skip_if_active && ["not_contacted", "contacted"].includes(status)) { stats.skipped++; results.push({ id: existing.id, email, ok: true, skipped: "active" }); continue; }
          if (!opts.overwrite && !(opts.resume_completed && status === "completed")) {
            stats.skipped++; results.push({ id: existing.id, email, ok: true, skipped: "existing" }); continue;
          }
          if (opts.overwrite) {
            const sets = [], vals = [];
            for (const f of LEAD_FIELDS) if (row[f] !== undefined && row[f] !== "") { sets.push(`${f}=?`); vals.push(row[f]); }
            if (sets.length) {
              sets.push("updated_at=?"); vals.push(nowISO(), existing.id, orgId);
              await run(env, `UPDATE contacts SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
            }
            stats.updated++;
          }
          if (opts.resume_completed && status === "completed") {
            await run(env,
              `UPDATE contacts SET status='contacted', status_reason=NULL, paused_at=NULL, paused_until=NULL, updated_at=? WHERE id=? AND org_id=?`,
              nowISO(), existing.id, orgId);
            await recordActivity(env, orgId, existing.id, "resumed", "Completed lead resumed on import", null, actor);
            stats.resumed++;
          }
          if (opts.verify_on_upload) {
            await run(env, `UPDATE contacts SET verification_status='pending', updated_at=? WHERE id=? AND org_id=?`, nowISO(), existing.id, orgId);
          }
          if (Object.keys(customValues).length) await setCustomValues(env, orgId, existing.id, customValues);
          if (opts.list_id) {
            await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
              uid(), orgId, opts.list_id, existing.id, nowISO());
          }
          results.push({ id: existing.id, email, ok: true, updated: opts.overwrite, resumed: opts.resume_completed && status === "completed" });
          continue;
        }
        const created = await upsertLead(env, orgId, { ...row, email, custom_values: customValues }, "patch", actor);
        if (!created.ok) { stats.failed++; results.push(created); continue; }
        stats.created++;
        if (opts.verify_on_upload) {
          await run(env, `UPDATE contacts SET verification_status='pending' WHERE id=? AND org_id=?`, created.id, orgId);
        }
        if (opts.list_id) {
          await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
            uid(), orgId, opts.list_id, created.id, nowISO());
        }
        results.push(created);
      }
      const jobId = uid();
      await run(env,
        `INSERT INTO lead_import_jobs (id, org_id, options, stats, status, created_at) VALUES (?,?,?,?,?,?)`,
        jobId, orgId, JSON.stringify(opts), JSON.stringify(stats), "completed", nowISO());
      return json({ import_id: jobId, options: opts, stats, results }, 201);
    }
    if (seg.length === 4 && seg[2] === "import" && method === "GET") {
      const denied = read(); if (denied) return denied;
      const job = await one(env, `SELECT * FROM lead_import_jobs WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!job) return failCode("Import not found.", 404, "not_found");
      return json({ id: job.id, status: job.status, options: JSON.parse(job.options || "{}"), stats: JSON.parse(job.stats || "{}"), created_at: job.created_at });
    }

    if (seg.length < 3) return null;
    const leadId = seg[2];

    // ---- single lead ----
    if (seg.length === 3 && method === "GET") {
      const denied = read(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const [enriched] = await enrich(env, orgId, [lead]);
      const associates = await all(env, `SELECT * FROM lead_associates WHERE org_id=? AND lead_id=? ORDER BY created_at`, orgId, leadId);
      const activities = await all(env, `SELECT * FROM lead_activities WHERE org_id=? AND lead_id=? ORDER BY created_at DESC, id DESC LIMIT 50`, orgId, leadId);
      const campaigns = await all(env,
        `SELECT DISTINCT cp.id, cp.name, cp.status FROM campaigns cp WHERE cp.org_id=? AND (
           cp.id IN (SELECT campaign_id FROM scheduled_sends WHERE org_id=? AND contact_id=?)
           OR cp.list_id IN (SELECT list_id FROM list_contacts WHERE org_id=? AND contact_id=?))`,
        orgId, orgId, leadId, orgId, leadId);
      return json({
        ...enriched, custom_values: await customValuesFor(env, orgId, leadId),
        associates, activities: activities.map(presentActivity), campaigns,
      });
    }
    if (seg.length === 3 && (method === "PATCH" || method === "PUT")) {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const body = await bodyJSON(req);
      if (body.status != null && !LEAD_STATUSES.includes(body.status)) {
        return failCode(`Unknown lead status "${body.status}".`, 400, "invalid_status");
      }
      if (body.email != null && String(body.email).trim().toLowerCase() !== lead.email) {
        return failCode("Use the replace endpoint to change a lead email address.", 400, "use_replace");
      }
      const sets = [], vals = [];
      for (const f of [...LEAD_FIELDS, "status", "status_reason", "assigned_to"]) {
        if (body[f] !== undefined) { sets.push(`${f}=?`); vals.push(body[f]); }
      }
      if (body.custom !== undefined) {
        sets.push("custom=?");
        vals.push(body.custom && typeof body.custom === "object" ? JSON.stringify(body.custom) : null);
      }
      if (sets.length) {
        sets.push("updated_at=?"); vals.push(nowISO(), leadId, orgId);
        await run(env, `UPDATE contacts SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      }
      const cv = body.custom_values || body.custom_variables;
      if (cv && typeof cv === "object") await setCustomValues(env, orgId, leadId, cv);
      await recordActivity(env, orgId, leadId, "updated", "Lead updated", null, actor);
      const [enriched] = await enrich(env, orgId, [await getLead(env, orgId, leadId)]);
      return json({ ...enriched, custom_values: await customValuesFor(env, orgId, leadId) });
    }
    if (seg.length === 3 && method === "DELETE") {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      await run(env, `UPDATE scheduled_sends SET status='cancelled' WHERE org_id=? AND contact_id=? AND status IN ('queued','paused')`, orgId, leadId);
      await run(env, `DELETE FROM list_contacts WHERE org_id=? AND contact_id=?`, orgId, leadId);
      if (await tableExists(env, "taggables")) await run(env, `DELETE FROM taggables WHERE org_id=? AND record_type='lead' AND record_id=?`, orgId, leadId);
      await run(env, `DELETE FROM lead_associates WHERE org_id=? AND lead_id=?`, orgId, leadId);
      await run(env, `DELETE FROM contacts WHERE id=? AND org_id=?`, leadId, orgId);
      return json({ deleted: true, id: leadId, email: lead.email });
    }

    if (seg.length === 4 && seg[3] === "pause" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const body = await bodyJSON(req);
      const out = await pauseLead(env, orgId, lead, body.reason, body.until || body.paused_until, actor);
      const [enriched] = await enrich(env, orgId, [await getLead(env, orgId, leadId)]);
      return json({ ...enriched, ...out });
    }
    if (seg.length === 4 && seg[3] === "resume" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const out = await resumeLead(env, orgId, lead, actor);
      const [enriched] = await enrich(env, orgId, [await getLead(env, orgId, leadId)]);
      return json({ ...enriched, ...out });
    }
    if (seg.length === 4 && seg[3] === "assign" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const body = await bodyJSON(req);
      let assignee = body.assigned_to !== undefined ? body.assigned_to : (body.user_id ?? null);
      if (body.round_robin) {
        const user = await roundRobinUser(env, orgId, body.user_ids);
        if (!user) return failCode("No workspace members to assign to.", 400, "no_members");
        assignee = user.id;
      }
      await run(env, `UPDATE contacts SET assigned_to=?, updated_at=? WHERE id=? AND org_id=?`, assignee, nowISO(), leadId, orgId);
      await recordActivity(env, orgId, leadId, "assigned", assignee ? "Lead assigned" : "Lead unassigned", { assigned_to: assignee }, actor);
      const [enriched] = await enrich(env, orgId, [await getLead(env, orgId, leadId)]);
      return json(enriched);
    }

    if (seg.length === 4 && seg[3] === "replace" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const body = await bodyJSON(req);
      const email = String(body.email || "").trim().toLowerCase();
      if (!validEmail(email)) return failCode("A valid replacement email address is required.", 400, "invalid_email");
      if (email === lead.email) return failCode("Replacement email is the same as the current email.", 400, "same_email");
      let replacement = await getLeadByEmail(env, orgId, email);
      const t = nowISO();
      if (!replacement) {
        const id = uid();
        await run(env,
          `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, esp, seg, assigned_to, label_id, custom, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, email,
          body.first_name ?? lead.first_name, body.last_name ?? lead.last_name,
          body.company ?? lead.company, body.title ?? lead.title,
          normalizeStatus(lead.status) === "paused" ? "paused" : "not_contacted",
          lead.esp, lead.seg, lead.assigned_to, lead.label_id, lead.custom, t, t);
        replacement = await getLead(env, orgId, id);
      }
      // Transfer campaign position: pending sends, lists, tags, values, associates.
      const sends = await run(env,
        `UPDATE scheduled_sends SET contact_id=?, to_email=? WHERE org_id=? AND contact_id=? AND status IN ('queued','paused')`,
        replacement.id, email, orgId, leadId);
      for (const lc of await all(env, `SELECT list_id FROM list_contacts WHERE org_id=? AND contact_id=?`, orgId, leadId)) {
        await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
          uid(), orgId, lc.list_id, replacement.id, t);
      }
      if (await tableExists(env, "taggables")) {
        for (const tg of await all(env, `SELECT tag_id FROM taggables WHERE org_id=? AND record_type='lead' AND record_id=?`, orgId, leadId)) {
          await run(env, `INSERT OR IGNORE INTO taggables (id, org_id, tag_id, record_type, record_id, created_at) VALUES (?,?,?,'lead',?,?)`,
            uid(), orgId, tg.tag_id, replacement.id, t);
        }
      }
      if (await tableExists(env, "lead_custom_values")) {
        for (const cv of await all(env, `SELECT name_lower, value FROM lead_custom_values WHERE org_id=? AND lead_id=?`, orgId, leadId)) {
          await setCustomValues(env, orgId, replacement.id, { [cv.name_lower]: cv.value });
        }
      }
      for (const a of await all(env, `SELECT email, name, relation FROM lead_associates WHERE org_id=? AND lead_id=?`, orgId, leadId)) {
        await run(env, `INSERT OR IGNORE INTO lead_associates (id, org_id, lead_id, email, name, relation, created_at) VALUES (?,?,?,?,?,?,?)`,
          uid(), orgId, replacement.id, a.email, a.name, a.relation, t);
      }
      await run(env,
        `UPDATE contacts SET status='skipped', status_reason=?, paused_at=NULL, paused_until=NULL, updated_at=? WHERE id=? AND org_id=?`,
        `Replaced by ${email}`, t, leadId, orgId);
      await recordActivity(env, orgId, leadId, "replaced", `Replaced by ${email}`, { replacement_id: replacement.id }, actor);
      await recordActivity(env, orgId, replacement.id, "created", `Replacement for ${lead.email}`, { replaced_id: leadId }, actor);
      const [enriched] = await enrich(env, orgId, [await getLead(env, orgId, replacement.id)]);
      return json({ ...enriched, replaced_id: leadId, transferred_sends: (sends && sends.meta && sends.meta.changes) || 0 }, 201);
    }

    // Campaign move / remove / stop.
    const campaignAction = async (campaignId, action, body) => {
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const campaign = campaignId ? await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, campaignId, orgId) : null;
      if (campaignId && !campaign) return failCode("Campaign not found.", 404, "not_found");
      if (action === "stop") {
        const r = await run(env,
          `UPDATE scheduled_sends SET status='cancelled' WHERE org_id=? AND contact_id=? AND campaign_id=? AND status IN ('queued','paused')`,
          orgId, leadId, campaignId);
        await recordActivity(env, orgId, leadId, "campaign_stopped", `Stopped in campaign ${campaign.name}`, { campaign_id: campaignId }, actor);
        return json({ lead_id: leadId, campaign_id: campaignId, action, cancelled_sends: (r && r.meta && r.meta.changes) || 0 });
      }
      if (action === "remove") {
        const r = await run(env,
          `UPDATE scheduled_sends SET status='cancelled' WHERE org_id=? AND contact_id=? AND campaign_id=? AND status IN ('queued','paused')`,
          orgId, leadId, campaignId);
        if (campaign.list_id) {
          await run(env, `DELETE FROM list_contacts WHERE org_id=? AND list_id=? AND contact_id=?`, orgId, campaign.list_id, leadId);
        }
        await recordActivity(env, orgId, leadId, "campaign_removed", `Removed from campaign ${campaign.name}`, { campaign_id: campaignId }, actor);
        return json({ lead_id: leadId, campaign_id: campaignId, action, cancelled_sends: (r && r.meta && r.meta.changes) || 0 });
      }
      // move
      const toId = body.to_campaign_id || body.campaign_id || body.target_campaign_id;
      if (!toId) return failCode("to_campaign_id is required.", 400, "missing_target_campaign");
      const target = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, toId, orgId);
      if (!target) return failCode("Target campaign not found.", 404, "not_found");
      let cancelled = 0;
      if (campaignId) {
        const r = await run(env,
          `UPDATE scheduled_sends SET status='cancelled' WHERE org_id=? AND contact_id=? AND campaign_id=? AND status IN ('queued','paused')`,
          orgId, leadId, campaignId);
        cancelled = (r && r.meta && r.meta.changes) || 0;
        if (campaign.list_id && body.keep_in_source_list !== true) {
          await run(env, `DELETE FROM list_contacts WHERE org_id=? AND list_id=? AND contact_id=?`, orgId, campaign.list_id, leadId);
        }
      }
      if (target.list_id) {
        await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
          uid(), orgId, target.list_id, leadId, nowISO());
      }
      let scheduled = 0;
      if (body.schedule === true) {
        const pending = await one(env,
          `SELECT id FROM scheduled_sends WHERE org_id=? AND contact_id=? AND campaign_id=? AND status IN ('queued','paused') LIMIT 1`,
          orgId, leadId, toId);
        const step = await one(env,
          `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order LIMIT 1`, orgId, toId);
        const mailbox = await one(env,
          `SELECT mailbox_id FROM campaign_mailboxes WHERE org_id=? AND campaign_id=? LIMIT 1`, orgId, toId);
        if (!pending && step && mailbox) {
          await run(env,
            `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, status, scheduled_at, tracking_token, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
            uid(), orgId, toId, step.id, leadId, mailbox.mailbox_id, lead.email, step.subject,
            normalizeStatus(lead.status) === "paused" ? "paused" : "queued", nowISO(), uid(), nowISO());
          scheduled = 1;
        }
      }
      await recordActivity(env, orgId, leadId, "campaign_moved", `Moved to campaign ${target.name}`,
        { from_campaign_id: campaignId || null, to_campaign_id: toId }, actor);
      return json({ lead_id: leadId, from_campaign_id: campaignId || null, to_campaign_id: toId, action, cancelled_sends: cancelled, scheduled_sends: scheduled });
    };
    if (seg.length === 4 && seg[3] === "move" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const body = await bodyJSON(req);
      return campaignAction(body.from_campaign_id || null, "move", body);
    }
    if (seg.length === 6 && seg[3] === "campaigns" && ["move", "remove", "stop"].includes(seg[5]) && method === "POST") {
      const denied = write(); if (denied) return denied;
      return campaignAction(seg[4], seg[5], await bodyJSON(req));
    }

    // Associates (reply-from addresses).
    if (seg.length === 4 && seg[3] === "associates" && method === "GET") {
      const denied = read(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      return json({ data: await all(env, `SELECT * FROM lead_associates WHERE org_id=? AND lead_id=? ORDER BY created_at`, orgId, leadId) });
    }
    if (seg.length === 4 && seg[3] === "associates" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const body = await bodyJSON(req);
      const email = String(body.email || "").trim().toLowerCase();
      if (!validEmail(email)) return failCode("A valid associate email address is required.", 400, "invalid_email");
      const id = uid();
      await run(env,
        `INSERT INTO lead_associates (id, org_id, lead_id, email, name, relation, created_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(lead_id, email) DO UPDATE SET name=excluded.name, relation=excluded.relation`,
        id, orgId, leadId, email, body.name || null, body.relation || "reply_from", nowISO());
      await recordActivity(env, orgId, leadId, "associate_added", `Associate ${email} added`, null, actor);
      const row = await one(env, `SELECT * FROM lead_associates WHERE org_id=? AND lead_id=? AND email=?`, orgId, leadId, email);
      return json(row, 201);
    }
    if (seg.length === 5 && seg[3] === "associates" && (method === "DELETE" || method === "PATCH")) {
      const denied = write(); if (denied) return denied;
      const row = await one(env, `SELECT * FROM lead_associates WHERE id=? AND org_id=? AND lead_id=?`, seg[4], orgId, leadId);
      if (!row) return failCode("Associate not found.", 404, "not_found");
      if (method === "DELETE") {
        await run(env, `DELETE FROM lead_associates WHERE id=? AND org_id=?`, seg[4], orgId);
        return json({ deleted: true, id: seg[4] });
      }
      const body = await bodyJSON(req);
      await run(env, `UPDATE lead_associates SET name=?, relation=? WHERE id=? AND org_id=?`,
        body.name !== undefined ? body.name : row.name,
        body.relation !== undefined ? body.relation : row.relation, seg[4], orgId);
      return json(await one(env, `SELECT * FROM lead_associates WHERE id=?`, seg[4]));
    }

    // Activities timeline + notes.
    if (seg.length === 4 && seg[3] === "activities" && method === "GET") {
      const denied = read(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const cur = cursorWhere(url, "a");
      const limit = pageLimit(url);
      const rows = await all(env,
        `SELECT a.* FROM lead_activities a WHERE a.org_id=? AND a.lead_id=?${cur.sql}
         ORDER BY a.created_at DESC, a.id DESC LIMIT ?`, orgId, leadId, ...cur.binds, limit + 1);
      const page = pageResult(rows, limit);
      return json({ data: page.data.map(presentActivity), has_more: page.has_more, next_starting_after: page.next_starting_after });
    }
    if (seg.length === 4 && (seg[3] === "activities" || seg[3] === "notes") && method === "POST") {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const body = await bodyJSON(req);
      const detail = String(body.detail || body.body || body.note || "").trim();
      if (!detail) return failCode("A note or activity detail is required.", 400, "missing_detail");
      const type = seg[3] === "notes" ? "note" : String(body.type || "note").slice(0, 60);
      await recordActivity(env, orgId, leadId, type, detail, body.meta || null, actor);
      const row = await one(env,
        `SELECT * FROM lead_activities WHERE org_id=? AND lead_id=? ORDER BY created_at DESC, id DESC LIMIT 1`, orgId, leadId);
      return json(presentActivity(row), 201);
    }

    // Custom values per lead.
    if (seg.length === 4 && seg[3] === "custom-values" && method === "GET") {
      const denied = read(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      return json({ lead_id: leadId, values: await customValuesFor(env, orgId, leadId) });
    }
    if (seg.length === 4 && seg[3] === "custom-values" && (method === "PUT" || method === "PATCH" || method === "POST")) {
      const denied = write(); if (denied) return denied;
      const lead = await getLead(env, orgId, leadId);
      if (!lead) return failCode("Lead not found.", 404, "not_found");
      const body = await bodyJSON(req);
      const values = body.values || body.custom_values || body;
      if (!values || typeof values !== "object" || Array.isArray(values)) {
        return failCode("values object is required.", 400, "missing_values");
      }
      if (method === "PUT") {
        // Replace: clear values not present in the payload.
        const keep = new Set(Object.keys(values).map(normalizeVariableName));
        for (const r of await all(env, `SELECT name_lower FROM lead_custom_values WHERE org_id=? AND lead_id=?`, orgId, leadId)) {
          if (!keep.has(r.name_lower)) {
            await run(env, `DELETE FROM lead_custom_values WHERE org_id=? AND lead_id=? AND name_lower=?`, orgId, leadId, r.name_lower);
          }
        }
      }
      const applied = await setCustomValues(env, orgId, leadId, values);
      await recordActivity(env, orgId, leadId, "custom_values_updated", "Custom values updated", { names: Object.keys(applied) }, actor);
      return json({ lead_id: leadId, values: await customValuesFor(env, orgId, leadId) });
    }
    if (seg.length === 5 && seg[3] === "custom-values" && method === "DELETE") {
      const denied = write(); if (denied) return denied;
      const name = normalizeVariableName(seg[4]);
      await run(env, `DELETE FROM lead_custom_values WHERE org_id=? AND lead_id=? AND name_lower=?`, orgId, leadId, name);
      return json({ deleted: true, lead_id: leadId, name });
    }
    return null;
  }

  function presentActivity(r) {
    if (!r) return null;
    let meta = null;
    try { meta = r.meta ? JSON.parse(r.meta) : null; } catch { meta = null; }
    return { id: r.id, lead_id: r.lead_id, type: r.type, detail: r.detail, meta, actor: r.actor, created_at: r.created_at };
  }

  async function cron(env) {
    // Auto-resume leads whose pause-until (e.g. out-of-office return) has passed.
    let due = [];
    try {
      due = await all(env,
        `SELECT * FROM contacts WHERE status='paused' AND paused_until IS NOT NULL AND paused_until<=? LIMIT 500`, nowISO());
    } catch { return; }
    for (const lead of due) await resumeLead(env, lead.org_id, lead, "system");
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS lead_activities (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, type TEXT NOT NULL, detail TEXT, meta TEXT, actor TEXT, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_lead_activities_lead ON lead_activities(org_id, lead_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS lead_associates (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, email TEXT NOT NULL, name TEXT, relation TEXT, created_at TEXT NOT NULL, UNIQUE(lead_id, email))`,
      `CREATE TABLE IF NOT EXISTS lead_import_jobs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, options TEXT, stats TEXT, status TEXT NOT NULL DEFAULT 'completed', created_at TEXT NOT NULL)`,
      // Also declared by tags.js; harmless if already created.
      `CREATE TABLE IF NOT EXISTS custom_variables (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, name_lower TEXT NOT NULL, label TEXT, default_value TEXT, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, name_lower))`,
      `CREATE TABLE IF NOT EXISTS lead_custom_values (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, lead_id TEXT NOT NULL, variable_id TEXT, name_lower TEXT NOT NULL, value TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(lead_id, name_lower))`,
    ],
    columns: {
      contacts: [
        ["status", "TEXT NOT NULL DEFAULT 'not_contacted'"],
        ["status_reason", "TEXT"],
        ["status_before_pause", "TEXT"],
        ["paused_at", "TEXT"],
        ["paused_until", "TEXT"],
        ["assigned_to", "TEXT"],
        ["esp", "TEXT"],
        ["seg", "TEXT"],
        ["label_id", "TEXT"],
        ["last_activity_at", "TEXT"],
        ["verification_status", "TEXT"],
      ],
    },
    routes,
    publicRoutes: null,
    cron,
    queue: null,
    hooks: {},
    ui: "",
    openapi: [
      { method: "GET", path: "/api/leads", summary: "List leads (cursor paged; filter status/esp/seg/label/tag/campaign/search)", tag: "Leads" },
      { method: "GET", path: "/api/leads/summary", summary: "Lead counts by status, ESP, SEG and label", tag: "Leads" },
      { method: "GET", path: "/api/leads/{id}", summary: "Get a lead with tags, custom values, associates, activities and campaigns", tag: "Leads" },
      { method: "PATCH", path: "/api/leads/{id}", summary: "Update a lead", tag: "Leads" },
      { method: "DELETE", path: "/api/leads/{id}", summary: "Delete a lead and cancel its pending sends", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/pause", summary: "Pause a lead (pending sends pause with it)", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/resume", summary: "Resume a lead at the same step", tag: "Leads" },
      { method: "POST", path: "/api/leads/pause", summary: "Pause many leads", tag: "Leads" },
      { method: "POST", path: "/api/leads/resume", summary: "Resume many leads", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/assign", summary: "Assign a lead (or round-robin)", tag: "Leads" },
      { method: "POST", path: "/api/leads/assign", summary: "Assign many leads (or round-robin)", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/replace", summary: "Replace a lead email, transferring campaign position", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/move", summary: "Move a lead to another campaign", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/campaigns/{campaignId}/move", summary: "Move a lead out of a campaign into another", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/campaigns/{campaignId}/remove", summary: "Remove a lead from a campaign", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/campaigns/{campaignId}/stop", summary: "Stop a lead in a campaign (keeps list membership)", tag: "Leads" },
      { method: "PUT", path: "/api/leads/bulk", summary: "Bulk upsert leads with replace semantics", tag: "Leads" },
      { method: "PATCH", path: "/api/leads/bulk", summary: "Bulk upsert leads with merge semantics", tag: "Leads" },
      { method: "POST", path: "/api/leads/import", summary: "Import CSV rows as JSON with column mapping and import options", tag: "Leads" },
      { method: "GET", path: "/api/leads/import/{id}", summary: "Get an import job with its options and stats", tag: "Leads" },
      { method: "GET", path: "/api/leads/{id}/associates", summary: "List associated reply-from addresses", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/associates", summary: "Add an associated reply-from address", tag: "Leads" },
      { method: "PATCH", path: "/api/leads/{id}/associates/{associateId}", summary: "Update an associate", tag: "Leads" },
      { method: "DELETE", path: "/api/leads/{id}/associates/{associateId}", summary: "Remove an associate", tag: "Leads" },
      { method: "GET", path: "/api/leads/{id}/activities", summary: "Lead activity timeline (cursor paged)", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/activities", summary: "Add a lead activity", tag: "Leads" },
      { method: "POST", path: "/api/leads/{id}/notes", summary: "Add a note to a lead", tag: "Leads" },
      { method: "GET", path: "/api/leads/{id}/custom-values", summary: "Get lead custom values (defaults applied)", tag: "Leads" },
      { method: "PUT", path: "/api/leads/{id}/custom-values", summary: "Replace lead custom values", tag: "Leads" },
      { method: "PATCH", path: "/api/leads/{id}/custom-values", summary: "Merge lead custom values", tag: "Leads" },
      { method: "DELETE", path: "/api/leads/{id}/custom-values/{name}", summary: "Delete one lead custom value", tag: "Leads" },
    ],
  };
}
