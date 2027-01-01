// S15 — Inbox placement tests. Seeds are operator-supplied (Q2): with no
// seeds configured the module is complete on fixtures and says so honestly.
// Real sends go only through deps.v2.deliverSend on connected mailboxes;
// simulated mailboxes produce simulated sends awaiting seed classification.
import { debitCreditsAdapter, fireEventAdapter } from "./deliverability.js";
import { contentScore, checkDnsbl } from "./guardrails.js";
import { requireWrite } from "./shared.js";

const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };
export const PLACEMENT_PROVIDERS = ["google", "microsoft", "gmail", "yahoo", "apple", "other"];
export const CLASSIFICATIONS = ["inbox", "promotion", "spam", "missing", "pending"];
export function normalizeFolder(folder) {
  const f = String(folder || "").toLowerCase().trim();
  if (["inbox", "primary", "focused"].includes(f)) return "inbox";
  if (["promotion", "promotions", "updates", "social", "other", "clutter"].includes(f)) return "promotion";
  if (["spam", "junk", "bulk"].includes(f)) return "spam";
  if (f === "missing" || f === "not_found" || f === "not found") return "missing";
  return CLASSIFICATIONS.includes(f) ? f : null;
}
export function placementScore(results) {
  const classified = (results || []).filter((r) => r.classification && r.classification !== "pending");
  if (!classified.length) return null;
  const points = classified.reduce((sum, r) =>
    sum + (r.classification === "inbox" ? 100 : r.classification === "promotion" ? 50 : 0), 0);
  return Math.round(points / classified.length);
}
export function summarizeResults(results) {
  const summary = { total: results.length, pending: 0, inbox: 0, promotion: 0, spam: 0, missing: 0,
    score: placementScore(results), by_provider: {}, by_sender: {} };
  for (const r of results) {
    const c = r.classification || "pending";
    if (summary[c] != null) summary[c]++;
    for (const [bucket, key] of [["by_provider", r.provider || "other"], ["by_sender", r.sender_email || "unknown"]]) {
      summary[bucket][key] = summary[bucket][key] || { total: 0, inbox: 0, promotion: 0, spam: 0, missing: 0, pending: 0 };
      summary[bucket][key].total++;
      if (summary[bucket][key][c] != null) summary[bucket][key][c]++;
    }
  }
  const done = summary.total - summary.pending;
  summary.inbox_rate = done ? Math.round(summary.inbox / done * 100) : null;
  return summary;
}

export function createPlacement(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, isEmail, domainOf, clampInt, sha256Hex } = deps;
  const v2 = deps.v2 || {};

  const presentTest = async (env, t) => {
    if (!t) return null;
    const latest = await one(env, `SELECT * FROM placement_runs WHERE test_id=? ORDER BY started_at DESC LIMIT 1`, t.id);
    return { ...t, config: parseJSON(t.config, {}), schedule: parseJSON(t.schedule, {}),
      content: parseJSON(t.content, {}), sender_selection: parseJSON(t.sender_selection, {}),
      recovery: parseJSON(t.recovery, {}), automations: parseJSON(t.automations, {}),
      latest_run: latest ? { ...latest, summary: parseJSON(latest.summary, {}) } : null,
      latest_summary: latest ? parseJSON(latest.summary, {}) : null,
      share_path: t.share_token ? "/placement/share/" + t.share_token : null };
  };

  async function selectSenders(env, orgId, selection = {}) {
    const mode = selection.mode || (selection.mailbox_ids && selection.mailbox_ids.length ? "manual" : "random");
    let rows = await all(env, `SELECT * FROM mailboxes WHERE org_id=? AND status!='quarantined' ORDER BY created_at ASC LIMIT 500`, orgId);
    if (mode === "manual" && Array.isArray(selection.mailbox_ids)) {
      const wanted = new Set(selection.mailbox_ids);
      rows = rows.filter((m) => wanted.has(m.id));
    } else if (mode === "provider" && selection.provider) {
      rows = rows.filter((m) => String(m.provider || "").toLowerCase() === String(selection.provider).toLowerCase());
    } else if (mode === "domain" && selection.domain) {
      rows = rows.filter((m) => domainOf(m.email) === String(selection.domain).toLowerCase());
    } else if (mode === "tag" && selection.tag) {
      rows = rows.filter((m) => {
        const tags = parseJSON(m.tags, []);
        return Array.isArray(tags) && tags.includes(selection.tag);
      });
    }
    // Dedupe by address; random mode shuffles then caps.
    const seen = new Set();
    rows = rows.filter((m) => { const k = m.email.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    if (mode === "random") {
      for (let i = rows.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rows[i], rows[j]] = [rows[j], rows[i]];
      }
    }
    const count = clampInt(selection.count, rows.length || 1, 1, 100);
    return rows.slice(0, mode === "manual" ? rows.length : count);
  }

  async function selectSeeds(env, orgId, test) {
    const config = parseJSON(test.config, {});
    if (test.type === "manual" && Array.isArray(config.seed_emails) && config.seed_emails.length) {
      return config.seed_emails.filter(isEmail).map((email) => ({
        email: email.toLowerCase(), provider: config.provider || "other", mailbox_id: null, manual: true }));
    }
    const providers = config.providers && typeof config.providers === "object" && Object.keys(config.providers).length
      ? config.providers : { google: 1, microsoft: 1, gmail: 1, yahoo: 1, apple: 1 };
    const seeds = [];
    for (const [provider, countRaw] of Object.entries(providers)) {
      const count = clampInt(countRaw, 0, 0, 4); // at most 4 seeds per provider per sender
      if (!count) continue;
      const rows = await all(env, `SELECT * FROM placement_seeds WHERE org_id=? AND provider=? AND enabled=1
        ORDER BY created_at ASC LIMIT ?`, orgId, provider, count);
      seeds.push(...rows);
    }
    return seeds;
  }

  async function resolveContent(env, orgId, test) {
    const content = parseJSON(test.content, {});
    if (content.campaign_id) {
      const steps = await all(env, `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC LIMIT 20`,
        orgId, content.campaign_id);
      if (steps.length) {
        const step = content.random_variation
          ? steps[Math.floor(Math.random() * steps.length)] : steps[0];
        let body = step.body || "";
        if (!body && v2.hydrateStep) { const h = await v2.hydrateStep(env, { ...step }); body = h.body || ""; }
        const lead = await one(env, `SELECT * FROM contacts WHERE org_id=? AND status='active' ORDER BY created_at ASC LIMIT 1`, orgId);
        const fill = (s) => String(s || "")
          .replace(/\{\{\s*first_name\s*\}\}/gi, lead ? lead.first_name || "there" : "there")
          .replace(/\{\{\s*company\s*\}\}/gi, lead ? lead.company || "your team" : "your team")
          .replace(/\{\{\s*last_name\s*\}\}/gi, lead ? lead.last_name || "" : "");
        return { subject: fill(step.subject), body: fill(body), source: "campaign", campaign_id: content.campaign_id };
      }
    }
    return { subject: content.subject || "Quick question", body: content.body || "Hi there,\n\nQuick question for you.\n\nThanks",
      source: "manual", campaign_id: null };
  }

  function nextRunAt(schedule, from = new Date()) {
    const intervalDays = clampInt(schedule.interval_days, schedule.frequency === "weekly" ? 7 : 1, 1, 90);
    const next = new Date(from.getTime() + intervalDays * 86400000);
    if (Array.isArray(schedule.weekdays) && schedule.weekdays.length) {
      for (let i = 0; i < 14 && !schedule.weekdays.includes(next.getUTCDay()); i++) {
        next.setUTCDate(next.getUTCDate() + 1);
      }
    }
    if (schedule.time) {
      const m = String(schedule.time).match(/^(\d{1,2}):(\d{2})$/);
      if (m) next.setUTCHours(parseInt(m[1], 10), parseInt(m[2], 10), 0, 0);
    }
    if (schedule.end_at && next.toISOString() > schedule.end_at) return null;
    return next.toISOString();
  }

  async function runTest(env, orgId, test, opts = {}) {
    const config = parseJSON(test.config, {});
    const senders = await selectSenders(env, orgId, parseJSON(test.sender_selection, {}));
    if (!senders.length) return { error: "No sending mailboxes match this test. Connect a mailbox or widen the sender selection.", status: 422 };
    const seeds = await selectSeeds(env, orgId, test);
    if (!seeds.length) {
      return { error: "No seed inboxes are configured for the selected providers. Add operator seed inboxes first, or use a manual test with seed addresses.",
        status: 422, code: "seeds_not_configured" };
    }
    const content = await resolveContent(env, orgId, test);
    const externalCode = test.type === "external"
      ? "WP-" + (await sha256Hex(uid())).slice(0, 10).toUpperCase() : null;
    const body = externalCode ? content.body + "\n\n" + externalCode : content.body;

    // Credits: 1 per sender per run, debited before any send.
    const debit = await debitCreditsAdapter(deps, env, orgId, senders.length,
      { reason: "placement_test", ref: test.id, unit: "sender_run" });
    if (!debit.ok) return { error: debit.error || "Insufficient credits for this placement run.", status: 402 };

    const runId = uid();
    await run(env, `INSERT INTO placement_runs (id, org_id, test_id, status, external_code, credit_debit, started_at, created_at, updated_at)
      VALUES (?,?,?,'running',?,?,?,?,?)`, runId, orgId, test.id, externalCode, senders.length, nowISO(), nowISO(), nowISO());

    // One step row carries subject/body for deliverSend (campaign_id is the
    // test-scoped marker; there is no FK on campaign_steps.campaign_id).
    const stepId = uid();
    await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at)
      VALUES (?,?,?,1,?,?,0,?,?)`, stepId, orgId, "placement:" + test.id, content.subject, body, nowISO(), nowISO());

    const spread = config.delivery === "spread";
    const spreadMinutes = clampInt(config.spread_minutes, 30, 1, 1440);
    let slot = 0, sent = 0, simulated = 0, queued = 0;
    for (const sender of senders) {
      for (const seed of seeds) {
        const resultId = uid();
        const sendId = uid();
        const scheduledAt = spread
          ? new Date(Date.now() + slot * (spreadMinutes * 60000 / Math.max(1, senders.length * seeds.length))).toISOString()
          : nowISO();
        slot++;
        await run(env, `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id,
          to_email, subject, status, scheduled_at, tracking_token, created_at)
          VALUES (?,?,NULL,?,NULL,?,?,?,'queued',?,?,?)`,
          sendId, orgId, stepId, sender.id, seed.email, content.subject, scheduledAt,
          (await sha256Hex(sendId + uid())).slice(0, 32), nowISO());
        await run(env, `INSERT INTO placement_results (id, org_id, run_id, test_id, sender_mailbox_id, sender_email,
          seed_email, seed_mailbox_id, provider, classification, send_id, sent_at, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
          resultId, orgId, runId, test.id, sender.id, sender.email, seed.email, seed.mailbox_id || null,
          seed.provider || "other", sendId, nowISO(), nowISO(), nowISO());
        const isSimulated = !sender.transport || sender.transport === "simulated" || config.simulated === true;
        if (spread && scheduledAt > nowISO()) { queued++; continue; }
        if (isSimulated || !v2.deliverSend) {
          await run(env, `UPDATE scheduled_sends SET status='simulated_sent', sent_at=? WHERE id=?`, nowISO(), sendId);
          simulated++;
        } else {
          const sendRow = await one(env, `SELECT * FROM scheduled_sends WHERE id=?`, sendId);
          const outcome = await v2.deliverSend(env, sendRow);
          if (outcome === "sent" || outcome === "simulated_sent") sent++;
          else {
            await run(env, `UPDATE placement_results SET detail=?, updated_at=? WHERE id=?`,
              "Send outcome: " + outcome, nowISO(), resultId);
          }
        }
      }
    }
    const schedule = parseJSON(test.schedule, {});
    const next = test.type === "recurring" ? nextRunAt(schedule) : null;
    await run(env, `UPDATE placement_tests SET last_run_at=?, next_run_at=?, updated_at=? WHERE id=?`,
      nowISO(), next, nowISO(), test.id);
    await logActivity(env, orgId, "placement_run_started", "placement_test", test.id,
      test.name + ": " + senders.length + " senders, " + seeds.length + " seeds");
    return { run_id: runId, test_id: test.id, senders: senders.length, seeds: seeds.length,
      results: senders.length * seeds.length, sent, simulated, queued,
      external_code: externalCode, credit_debit: senders.length, credit: debit,
      plain_text: !!config.plain_text, delivery: spread ? "spread" : "sequential" };
  }

  async function finishRunIfComplete(env, runId) {
    const results = await all(env, `SELECT * FROM placement_results WHERE run_id=?`, runId);
    if (!results.length || results.some((r) => r.classification === "pending")) return null;
    const runRow = await one(env, `SELECT * FROM placement_runs WHERE id=?`, runId);
    if (!runRow || runRow.status === "completed") return runRow;
    const summary = summarizeResults(results);
    await run(env, `UPDATE placement_runs SET status='completed', score=?, summary=?, completed_at=?, updated_at=? WHERE id=?`,
      summary.score, JSON.stringify(summary), nowISO(), nowISO(), runId);
    const test = await one(env, `SELECT * FROM placement_tests WHERE id=?`, runRow.test_id);
    if (test) await applyResultAutomations(env, test, runRow, summary, results);
    return one(env, `SELECT * FROM placement_runs WHERE id=?`, runId);
  }

  async function applyResultAutomations(env, test, runRow, summary, results) {
    const orgId = test.org_id;
    const automations = parseJSON(test.automations, {});
    const recovery = parseJSON(test.recovery, {});
    const actions = [];
    const inboxRate = summary.inbox_rate;
    // Recovery automation: threshold over last / avg-2 / avg-3 runs or per account.
    if (recovery.enabled && recovery.inbox_rate_threshold != null) {
      let rate = inboxRate;
      if (["avg_2", "avg_3"].includes(recovery.window)) {
        const runs = await all(env, `SELECT summary FROM placement_runs WHERE test_id=? AND status='completed'
          ORDER BY completed_at DESC LIMIT ?`, test.id, recovery.window === "avg_2" ? 2 : 3);
        const rates = runs.map((r) => parseJSON(r.summary, {}).inbox_rate).filter((v) => v != null);
        rate = rates.length ? Math.round(rates.reduce((a, b) => a + b, 0) / rates.length) : inboxRate;
      }
      if (rate != null && rate < recovery.inbox_rate_threshold) {
        const scope = recovery.scope || "tested";
        let targets = [...new Set(results.map((r) => r.sender_mailbox_id).filter(Boolean))];
        if (scope === "domain" || scope === "provider" || scope === "tag") {
          const senderRows = await all(env, `SELECT * FROM mailboxes WHERE org_id=?`, orgId);
          const tested = senderRows.filter((m) => targets.includes(m.id));
          const domains = new Set(tested.map((m) => domainOf(m.email)));
          const providers = new Set(tested.map((m) => m.provider));
          targets = senderRows.filter((m) =>
            scope === "domain" ? domains.has(domainOf(m.email))
            : scope === "provider" ? providers.has(m.provider)
            : (parseJSON(m.tags, []) || []).some((t) => (recovery.tags || []).includes(t))).map((m) => m.id);
        }
        for (const mailboxId of targets) {
          if (recovery.action === "reduce_cap") {
            await run(env, `UPDATE mailboxes SET daily_cap=MAX(1, daily_cap/2), updated_at=? WHERE id=? AND org_id=?`,
              nowISO(), mailboxId, orgId);
          } else {
            await run(env, `UPDATE mailboxes SET status='paused', updated_at=? WHERE id=? AND org_id=?`,
              nowISO(), mailboxId, orgId);
          }
          actions.push({ type: recovery.action || "pause_mailbox", mailbox_id: mailboxId, inbox_rate: rate });
        }
      }
    }
    if (automations.pause_campaign_below != null && inboxRate != null && inboxRate < automations.pause_campaign_below) {
      const content = parseJSON(test.content, {});
      if (content.campaign_id) {
        await run(env, `UPDATE campaigns SET status='paused', updated_at=? WHERE id=? AND org_id=?`,
          nowISO(), content.campaign_id, orgId);
        actions.push({ type: "pause_campaign", campaign_id: content.campaign_id, inbox_rate: inboxRate });
      }
    }
    if (automations.webhook || automations.notify) {
      await fireEventAdapter(deps, env, orgId, "system.alert",
        { kind: "placement_completed", test_id: test.id, run_id: runRow.id, summary });
      actions.push({ type: "webhook" });
    }
    if (actions.length) {
      await logActivity(env, orgId, "placement_automation", "placement_test", test.id,
        actions.map((a) => a.type).join(", ") + " at inbox rate " + inboxRate + "%");
    }
    return actions;
  }

  async function classifyResult(env, result, classification, detail) {
    await run(env, `UPDATE placement_results SET classification=?, detail=?, classified_at=?, updated_at=? WHERE id=?`,
      classification, detail || null, nowISO(), nowISO(), result.id);
    return finishRunIfComplete(env, result.run_id);
  }

  async function syncSeedInboxes(env, orgId, testId) {
    // Classification reads only: match synced seed inbox mail by external
    // code or subject, then map the provider folder to a placement.
    const pending = await all(env, `SELECT pr.*, run.external_code AS external_code
      FROM placement_results pr JOIN placement_runs run ON run.id=pr.run_id
      WHERE pr.org_id=? AND pr.classification='pending' AND pr.seed_mailbox_id IS NOT NULL
      ${testId ? "AND pr.test_id=?" : ""} LIMIT 200`, ...(testId ? [orgId, testId] : [orgId]));
    let classified = 0;
    for (const result of pending) {
      const messages = await all(env, `SELECT * FROM inbox_messages WHERE mailbox_id=? AND received_at>=?
        ORDER BY received_at DESC LIMIT 50`, result.seed_mailbox_id, result.sent_at || result.created_at);
      const hit = messages.find((m) =>
        (result.external_code && String(m.body || "").includes(result.external_code)) ||
        String(m.from_email || "").toLowerCase() === String(result.sender_email || "").toLowerCase());
      if (!hit) continue;
      const folder = hit.provider_folder || hit.classification || "inbox";
      const classification = normalizeFolder(folder) || "inbox";
      await classifyResult(env, result, classification, "Seed inbox folder: " + folder);
      classified++;
    }
    return { classified, pending: pending.length - classified };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || !auth || seg[1] !== "placement") return null;
    const method = req.method, orgId = auth.org_id;
    const write = () => requireWrite(auth);

    if (seg[2] === "seeds") {
      if (method === "GET" && !seg[3]) {
        return json(await all(env, `SELECT * FROM placement_seeds WHERE org_id=? ORDER BY provider, email`, orgId));
      }
      if (method === "POST" && !seg[3]) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        if (!isEmail(d.email || "")) return fail("Provide a valid seed email address.");
        const provider = PLACEMENT_PROVIDERS.includes(d.provider) ? d.provider : "other";
        const id = uid();
        await run(env, `INSERT INTO placement_seeds (id, org_id, email, provider, mailbox_id, label, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,1,?,?) ON CONFLICT(org_id, email) DO UPDATE SET provider=excluded.provider,
          mailbox_id=excluded.mailbox_id, label=excluded.label, enabled=1, updated_at=excluded.updated_at`,
          id, orgId, d.email.toLowerCase(), provider, d.mailbox_id || null, d.label || null, nowISO(), nowISO());
        return json(await one(env, `SELECT * FROM placement_seeds WHERE org_id=? AND email=?`, orgId, d.email.toLowerCase()), 201);
      }
      if (seg[3] && method === "DELETE") {
        const w = write(); if (w) return w;
        await run(env, `DELETE FROM placement_seeds WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
      if (seg[3] && (method === "PATCH" || method === "PUT")) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        if (d.enabled !== undefined) {
          await run(env, `UPDATE placement_seeds SET enabled=?, updated_at=? WHERE id=? AND org_id=?`,
            d.enabled ? 1 : 0, nowISO(), seg[3], orgId);
        }
        const row = await one(env, `SELECT * FROM placement_seeds WHERE id=? AND org_id=?`, seg[3], orgId);
        return row ? json(row) : fail("Seed not found", 404);
      }
      return null;
    }

    if (seg[2] === "results" && seg[3] === "ingest" && method === "POST") {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      const classification = normalizeFolder(d.classification || d.folder);
      if (!classification || classification === "pending") {
        return fail("Classification must be inbox, promotion, spam, or missing.");
      }
      let query = `SELECT pr.* FROM placement_results pr JOIN placement_runs run ON run.id=pr.run_id
        WHERE pr.org_id=? AND pr.classification='pending'`;
      const binds = [orgId];
      if (d.result_id) { query += " AND pr.id=?"; binds.push(d.result_id); }
      if (d.run_id) { query += " AND pr.run_id=?"; binds.push(d.run_id); }
      if (d.test_id) { query += " AND pr.test_id=?"; binds.push(d.test_id); }
      if (d.external_code) { query += " AND run.external_code=?"; binds.push(d.external_code); }
      if (d.seed_email) { query += " AND pr.seed_email=?"; binds.push(String(d.seed_email).toLowerCase()); }
      if (d.sender_email) { query += " AND pr.sender_email=?"; binds.push(String(d.sender_email).toLowerCase()); }
      const matches = await all(env, query + " ORDER BY pr.created_at ASC LIMIT 100", ...binds);
      if (!matches.length) return fail("No pending placement result matches that ingest.", 404);
      for (const m of matches) await classifyResult(env, m, classification, d.detail || "Ingested classification");
      const runIds = [...new Set(matches.map((m) => m.run_id))];
      const runs = [];
      for (const id of runIds) {
        const r = await one(env, `SELECT * FROM placement_runs WHERE id=?`, id);
        if (r) runs.push({ ...r, summary: parseJSON(r.summary, {}) });
      }
      return json({ classified: matches.length, classification, runs });
    }

    if (seg[2] === "fix" && method === "POST") {
      const d = await bodyJSON(req);
      return json(await fixSuggestions(env, orgId, d));
    }

    if (seg[2] !== "tests") return null;
    if (method === "GET" && !seg[3]) {
      const rows = await all(env, `SELECT * FROM placement_tests WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, orgId);
      const out = [];
      for (const t of rows) out.push(await presentTest(env, t));
      return json(out);
    }
    if (method === "POST" && !seg[3]) {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      if (!d.name) return fail("Give the placement test a name.");
      const type = ["recurring", "one_off", "manual", "external"].includes(d.type) ? d.type : "one_off";
      const config = d.config || {};
      if (config.providers) {
        for (const [p, c] of Object.entries(config.providers)) {
          if (Number(c) > 4) return fail("At most 4 seeds per provider per sender (" + p + " asked for " + c + ").");
        }
      }
      const schedule = d.schedule || {};
      const id = uid();
      await run(env, `INSERT INTO placement_tests (id, org_id, name, type, status, config, schedule, content,
        sender_selection, recovery, automations, share_token, next_run_at, created_at, updated_at)
        VALUES (?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, String(d.name).slice(0, 200), type, JSON.stringify(config), JSON.stringify(schedule),
        JSON.stringify(d.content || {}), JSON.stringify(d.sender_selection || {}),
        JSON.stringify(d.recovery || {}), JSON.stringify(d.automations || {}),
        (await sha256Hex(uid() + id)).slice(0, 32),
        type === "recurring" ? nextRunAt(schedule, schedule.start_at ? new Date(schedule.start_at) : new Date()) : null,
        nowISO(), nowISO());
      return json(await presentTest(env, await one(env, `SELECT * FROM placement_tests WHERE id=?`, id)), 201);
    }
    if (!seg[3]) return null;
    const test = await one(env, `SELECT * FROM placement_tests WHERE id=? AND org_id=?`, seg[3], orgId);
    if (!test) return fail("Placement test not found", 404);
    if (method === "GET" && !seg[4]) return json(await presentTest(env, test));
    if (method === "GET" && seg[4] === "results") {
      const runId = url.searchParams.get("run_id");
      const results = runId
        ? await all(env, `SELECT * FROM placement_results WHERE org_id=? AND test_id=? AND run_id=? ORDER BY provider, seed_email`, orgId, test.id, runId)
        : await all(env, `SELECT * FROM placement_results WHERE org_id=? AND test_id=? ORDER BY created_at DESC LIMIT 500`, orgId, test.id);
      return json({ results, summary: summarizeResults(results) });
    }
    if (method === "GET" && seg[4] === "runs") {
      const runs = await all(env, `SELECT * FROM placement_runs WHERE org_id=? AND test_id=? ORDER BY started_at DESC LIMIT 100`, orgId, test.id);
      return json(runs.map((r) => ({ ...r, summary: parseJSON(r.summary, {}) })));
    }
    const w = write(); if (w) return w;
    if (method === "POST" && seg[4] === "run") {
      const out = await runTest(env, orgId, test);
      if (out.error) return fail(out.error, out.status || 422);
      return json(out, 201);
    }
    if (method === "POST" && seg[4] === "sync-results") {
      return json(await syncSeedInboxes(env, orgId, test.id));
    }
    if (method === "POST" && seg[4] === "share") {
      const d = await bodyJSON(req);
      let token = test.share_token;
      if (d.rotate || !token) {
        token = (await sha256Hex(uid() + test.id)).slice(0, 32);
        await run(env, `UPDATE placement_tests SET share_token=?, updated_at=? WHERE id=?`, token, nowISO(), test.id);
      }
      return json({ share_path: "/placement/share/" + token, share_token: token });
    }
    if (method === "POST" && seg[4] === "fix-suggestions") {
      const content = await resolveContent(env, orgId, test);
      const sender = (await selectSenders(env, orgId, parseJSON(test.sender_selection, {})))[0];
      return json(await fixSuggestions(env, orgId,
        { subject: content.subject, body: content.body, domain: sender ? domainOf(sender.email) : null, test_id: test.id }));
    }
    if (method === "PATCH" || method === "PUT") {
      const d = await bodyJSON(req);
      const sets = [], vals = [];
      if (d.name !== undefined) { sets.push("name=?"); vals.push(String(d.name).slice(0, 200)); }
      if (d.status !== undefined && ["active", "paused"].includes(d.status)) { sets.push("status=?"); vals.push(d.status); }
      for (const f of ["config", "schedule", "content", "sender_selection", "recovery", "automations"]) {
        if (d[f] !== undefined) { sets.push(f + "=?"); vals.push(JSON.stringify(d[f])); }
      }
      if (!sets.length) return fail("Nothing to update.");
      sets.push("updated_at=?"); vals.push(nowISO(), test.id, orgId);
      await run(env, `UPDATE placement_tests SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      return json(await presentTest(env, await one(env, `SELECT * FROM placement_tests WHERE id=?`, test.id)));
    }
    if (method === "DELETE") {
      await run(env, `DELETE FROM placement_tests WHERE id=? AND org_id=?`, test.id, orgId);
      return json({ deleted: true });
    }
    return null;
  }

  async function fixSuggestions(env, orgId, d) {
    const score = contentScore(d.subject, d.body, d);
    const suggestions = score.rules.map((r) => ({ area: "copy", issue: r.description,
      fix: "Rewrite or remove this element; it adds " + r.points + " spam-score points." }));
    let vitals = null;
    if (d.domain) {
      vitals = await one(env, `SELECT * FROM domain_vitals WHERE org_id=? AND domain=?`, orgId, d.domain).catch(() => null);
      if (vitals) {
        for (const a of parseJSON(vitals.alerts, []).filter((x) => x.level !== "info")) {
          suggestions.push({ area: "authentication", issue: a.message,
            fix: "Fix this DNS record, then recheck domain vitals before the next run." });
        }
      } else {
        suggestions.push({ area: "authentication", issue: "No vitals stored for " + d.domain + ".",
          fix: "Run a domain vitals check so SPF, DKIM, and DMARC gaps are visible." });
      }
      const dnsbl = await checkDnsbl(d.domain, { fetchFn: deps.dnsFetch || null }).catch(() => null);
      if (dnsbl && dnsbl.listed) {
        suggestions.push({ area: "blocklists", issue: d.domain + " is listed on " + dnsbl.listed_on.join(", ") + ".",
          fix: "Request delisting from each list and pause volume from this domain until clear." });
      }
    }
    if (!suggestions.length) {
      suggestions.push({ area: "copy", issue: "No major copy or authentication issues found.",
        fix: "Look at sender volume, list quality, and engagement history next." });
    }
    let aiNote = null;
    if (env.AI && typeof env.AI.run === "function") {
      try {
        const out = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct", { messages: [
          { role: "system", content: "You are a deliverability coach. Give three short, concrete fixes. Never promise inbox placement." },
          { role: "user", content: "Subject: " + (d.subject || "") + "\nIssues: " +
            suggestions.map((s) => s.issue).join("; ") },
        ] });
        aiNote = String((out && (out.response || out.result)) || "").slice(0, 2000) || null;
      } catch { aiNote = null; }
    }
    return { content_score: score, suggestions, ai_suggestions: aiNote,
      source: aiNote ? "ai+rules" : "rules",
      note: "Suggestions reduce known risk signals; no change can guarantee inbox placement." };
  }

  async function publicRoutes(req, env, url, seg) {
    if (seg[0] !== "placement" || seg[1] !== "share" || !seg[2] || req.method !== "GET") return null;
    const test = await one(env, `SELECT * FROM placement_tests WHERE share_token=?`, seg[2]);
    if (!test) return fail("This share link is not valid.", 404);
    const runs = await all(env, `SELECT * FROM placement_runs WHERE test_id=? ORDER BY started_at DESC LIMIT 20`, test.id);
    const latest = runs[0] || null;
    const results = latest
      ? await all(env, `SELECT provider, sender_email, seed_email, classification, classified_at
          FROM placement_results WHERE run_id=? ORDER BY provider, seed_email`, latest.id) : [];
    const payload = { name: test.name, type: test.type, read_only: true,
      latest_run: latest ? { started_at: latest.started_at, completed_at: latest.completed_at,
        status: latest.status, score: latest.score, summary: parseJSON(latest.summary, {}) } : null,
      results, runs: runs.map((r) => ({ started_at: r.started_at, status: r.status, score: r.score })) };
    if (url.searchParams.get("format") === "json") return json(payload);
    const esc = deps.esc || ((s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])));
    const rows = results.map((r) => "<tr><td>" + esc(r.provider) + "</td><td>" + esc(r.sender_email) +
      "</td><td>" + esc(r.seed_email) + "</td><td>" + esc(r.classification) + "</td></tr>").join("");
    const html = "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>" +
      "<title>" + esc(test.name) + " placement results</title>" +
      "<style>body{font-family:system-ui,sans-serif;margin:40px auto;max-width:820px;padding:0 20px;color:#1c1917}" +
      "table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e7e5e4;padding:10px;text-align:left}" +
      ".muted{color:#78716c}</style></head><body><h1>" + esc(test.name) + "</h1>" +
      "<p class='muted'>Inbox placement results" + (latest ? " · score " + esc(latest.score == null ? "pending" : latest.score) : "") +
      " · read-only share link</p>" +
      (results.length ? "<table><thead><tr><th>Provider</th><th>Sender</th><th>Seed</th><th>Placement</th></tr></thead><tbody>" +
        rows + "</tbody></table>" : "<p>No runs yet.</p>") + "</body></html>";
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }

  async function cron(env) {
    try {
      // Missing after one hour.
      const cutoff = new Date(Date.now() - 3600000).toISOString();
      const stale = await all(env, `SELECT * FROM placement_results WHERE classification='pending'
        AND sent_at IS NOT NULL AND sent_at < ? LIMIT 200`, cutoff);
      for (const r of stale) await classifyResult(env, r, "missing", "Not seen in the seed inbox within one hour");
      // Seed inbox sync for linked seeds, grouped by org.
      const orgs = await all(env, `SELECT DISTINCT org_id FROM placement_results
        WHERE classification='pending' AND seed_mailbox_id IS NOT NULL LIMIT 50`);
      for (const o of orgs) await syncSeedInboxes(env, o.org_id, null);
      // Recurring tests that are due.
      const due = await all(env, `SELECT * FROM placement_tests WHERE type='recurring' AND status='active'
        AND next_run_at IS NOT NULL AND next_run_at<=? LIMIT 20`, nowISO());
      for (const test of due) {
        const schedule = parseJSON(test.schedule, {});
        if (schedule.end_at && nowISO() > schedule.end_at) {
          await run(env, `UPDATE placement_tests SET status='paused', next_run_at=NULL, updated_at=? WHERE id=?`, nowISO(), test.id);
          continue;
        }
        await runTest(env, test.org_id, test).catch(() => null);
      }
    } catch {}
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS placement_seeds (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'other', mailbox_id TEXT, label TEXT, enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, email))`,
      `CREATE TABLE IF NOT EXISTS placement_tests (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'one_off', status TEXT NOT NULL DEFAULT 'active', config TEXT, schedule TEXT,
        content TEXT, sender_selection TEXT, recovery TEXT, automations TEXT, share_token TEXT UNIQUE,
        last_run_at TEXT, next_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS placement_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, test_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running', external_code TEXT, credit_debit REAL NOT NULL DEFAULT 0,
        score INTEGER, summary TEXT, started_at TEXT NOT NULL, completed_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS placement_results (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, run_id TEXT NOT NULL,
        test_id TEXT NOT NULL, sender_mailbox_id TEXT, sender_email TEXT, seed_email TEXT NOT NULL,
        seed_mailbox_id TEXT, provider TEXT, classification TEXT NOT NULL DEFAULT 'pending', send_id TEXT,
        detail TEXT, sent_at TEXT, classified_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_placement_results_run ON placement_results(run_id, classification)`,
      `CREATE INDEX IF NOT EXISTS idx_placement_tests_due ON placement_tests(type, status, next_run_at)`,
    ],
    columns: {},
    routes, publicRoutes, cron,
    runTest, syncSeedInboxes,
    ui: "",
    openapi: [
      { method: "GET", path: "/api/placement/seeds", summary: "List operator seed inboxes", tag: "Placement" },
      { method: "POST", path: "/api/placement/seeds", summary: "Add a seed inbox", tag: "Placement" },
      { method: "GET", path: "/api/placement/tests", summary: "List placement tests", tag: "Placement" },
      { method: "POST", path: "/api/placement/tests", summary: "Create a placement test (recurring, one-off, manual, external code)", tag: "Placement" },
      { method: "POST", path: "/api/placement/tests/{id}/run", summary: "Run a placement test (1 credit per sender)", tag: "Placement" },
      { method: "GET", path: "/api/placement/tests/{id}/results", summary: "Placement results and summary", tag: "Placement" },
      { method: "GET", path: "/api/placement/tests/{id}/runs", summary: "Placement run history", tag: "Placement" },
      { method: "POST", path: "/api/placement/results/ingest", summary: "Ingest a seed classification (fixture or seed sync)", tag: "Placement" },
      { method: "POST", path: "/api/placement/tests/{id}/sync-results", summary: "Classify from linked seed inboxes", tag: "Placement" },
      { method: "POST", path: "/api/placement/tests/{id}/share", summary: "Get or rotate the public share link", tag: "Placement" },
      { method: "GET", path: "/placement/share/{token}", summary: "Public read-only placement results", tag: "Placement" },
      { method: "POST", path: "/api/placement/tests/{id}/fix-suggestions", summary: "Fix suggestions from copy, vitals, and blocklist checks", tag: "Placement" },
    ],
  };
}
