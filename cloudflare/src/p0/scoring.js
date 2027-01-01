// S37 — Lead scoring + send-time windows.
// A transparent weighted model over the workspace's OWN engagement only:
// every point is itemised so a score can be explained, never a black box.
// Per-lead best send windows come from when that lead actually engaged.
import { requireWrite, pageLimit } from "./shared.js";

const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const round1 = (n) => Math.round(n * 10) / 10;

export const DEFAULT_WEIGHTS = {
  base: 10,          // every reachable lead starts here
  per_open: 4, open_cap: 20,
  per_click: 9, click_cap: 27,
  per_reply: 18, reply_cap: 36,
  positive_reply: 15,
  recency_7d: 10, recency_30d: 5,
  senior_title: 6, has_company: 3, has_title: 3,
  bounce_penalty: -35, unsubscribe_penalty: -50, complaint_penalty: -60,
};
const SENIOR = /\b(ceo|cto|cfo|coo|cmo|founder|owner|partner|president|vp|vice president|director|head of|chief)\b/i;

export function scoreBand(score) {
  return score >= 70 ? "hot" : score >= 45 ? "warm" : score >= 25 ? "cool" : "cold";
}

// signals: {opens, clicks, replies, positive_replies, bounces, unsubscribed,
// complaints, last_engaged_at, title, company, status, now}
export function scoreLead(signals = {}, weights = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
  const factors = [];
  const add = (key, label, points, detail) => {
    if (points !== 0) factors.push({ key, label, points: round1(points), detail });
    return points;
  };
  let total = 0;
  total += add("base", "Reachable lead", w.base, "Baseline for a valid, mailable contact.");
  const opens = Math.max(0, signals.opens || 0), clicks = Math.max(0, signals.clicks || 0);
  const replies = Math.max(0, signals.replies || 0);
  total += add("opens", "Email opens", Math.min(w.open_cap, opens * w.per_open),
    opens + " open(s) at " + w.per_open + " points each, capped at " + w.open_cap + ".");
  total += add("clicks", "Link clicks", Math.min(w.click_cap, clicks * w.per_click),
    clicks + " click(s) at " + w.per_click + " points each, capped at " + w.click_cap + ".");
  total += add("replies", "Replies", Math.min(w.reply_cap, replies * w.per_reply),
    replies + " repl" + (replies === 1 ? "y" : "ies") + " at " + w.per_reply + " points each, capped at " + w.reply_cap + ".");
  if ((signals.positive_replies || 0) > 0) {
    total += add("positive_reply", "Positive reply", w.positive_reply,
      "At least one reply was classified positive or interested.");
  }
  if (signals.last_engaged_at) {
    const now = signals.now ? new Date(signals.now).getTime() : Date.now();
    const ageDays = (now - new Date(signals.last_engaged_at).getTime()) / 86400000;
    if (ageDays >= 0 && ageDays <= 7) {
      total += add("recency", "Engaged this week", w.recency_7d, "Last engagement within 7 days.");
    } else if (ageDays > 7 && ageDays <= 30) {
      total += add("recency", "Engaged this month", w.recency_30d, "Last engagement within 30 days.");
    }
  }
  if (signals.title && SENIOR.test(signals.title)) {
    total += add("senior_title", "Decision-maker title", w.senior_title, "\"" + signals.title + "\" usually owns budget.");
  } else if (signals.title) {
    total += add("has_title", "Known title", w.has_title, "Title on file: " + signals.title + ".");
  }
  if (signals.company) {
    total += add("has_company", "Known company", w.has_company, "Company on file: " + signals.company + ".");
  }
  if ((signals.bounces || 0) > 0 || signals.status === "bounced") {
    total += add("bounce", "Bounced before", w.bounce_penalty, "Mail to this lead has bounced.");
  }
  if (signals.unsubscribed || signals.status === "unsubscribed") {
    total += add("unsubscribed", "Unsubscribed", w.unsubscribe_penalty, "This lead opted out. Do not mail them.");
  }
  if ((signals.complaints || 0) > 0) {
    total += add("complaint", "Spam complaint", w.complaint_penalty, "This lead reported mail as spam.");
  }
  const score = round1(clamp(total, 0, 100));
  return { score, band: scoreBand(score), factors,
    explanation: factors.map((f) => (f.points > 0 ? "+" : "") + f.points + " " + f.label.toLowerCase()).join(", ")
      + " = " + score + " (" + scoreBand(score) + ")." };
}

// hourWeights: array of 24 numbers (engagement weight per UTC hour), or a
// list of {hour, weight}. Returns the best 2-hour window.
export function bestSendWindow(hourWeights) {
  const hours = new Array(24).fill(0);
  if (Array.isArray(hourWeights)) {
    hourWeights.forEach((v, i) => {
      if (typeof v === "number" && i < 24) hours[i] += v;
      else if (v && typeof v === "object") hours[((v.hour % 24) + 24) % 24] += Number(v.weight) || 0;
    });
  }
  const total = hours.reduce((a, b) => a + b, 0);
  if (!total) {
    return { start_hour: 9, end_hour: 11, basis: "default", confidence: "low",
      label: "09:00-11:00", note: "No engagement history yet, so the weekday morning default applies." };
  }
  let best = 9, bestSum = -1;
  for (let h = 0; h < 24; h++) {
    const sum = hours[h] + hours[(h + 1) % 24];
    if (sum > bestSum) { bestSum = sum; best = h; }
  }
  const share = bestSum / total;
  const pad = (h) => String(h % 24).padStart(2, "0") + ":00";
  return { start_hour: best, end_hour: (best + 2) % 24, basis: "engagement",
    confidence: total >= 10 && share >= 0.3 ? "high" : total >= 4 ? "medium" : "low",
    label: pad(best) + "-" + pad(best + 2),
    note: Math.round(share * 100) + "% of this lead's engagement lands in this window (UTC)." };
}

const EVENT_WEIGHT = { reply: 5, replied: 5, click: 3, clicked: 3, open: 1, opened: 1 };

export function createScoring(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity } = deps;

  async function weightsFor(env, orgId) {
    const row = await one(env, `SELECT weights, enabled FROM scoring_settings WHERE org_id=?`, orgId).catch(() => null);
    return { weights: { ...DEFAULT_WEIGHTS, ...parseJSON(row && row.weights, {}) },
      enabled: !row || row.enabled !== 0 };
  }

  async function signalsFor(env, orgId, contactIds) {
    const placeholders = contactIds.map(() => "?").join(",");
    const events = await all(env, `SELECT contact_id, event_type, COUNT(*) AS n, MAX(created_at) AS last_at
      FROM tracking_events WHERE org_id=? AND contact_id IN (${placeholders})
      GROUP BY contact_id, event_type`, orgId, ...contactIds).catch(() => []);
    const inbox = await all(env, `SELECT contact_id, COUNT(*) AS n,
        SUM(CASE WHEN classification IN ('positive','interested','meeting_booked') THEN 1 ELSE 0 END) AS positive,
        MAX(received_at) AS last_at
      FROM inbox_messages WHERE org_id=? AND contact_id IN (${placeholders})
        AND COALESCE(direction,'inbound')='inbound' GROUP BY contact_id`,
      orgId, ...contactIds).catch(() => []);
    const byId = new Map(contactIds.map((id) => [id, { opens: 0, clicks: 0, replies: 0,
      positive_replies: 0, bounces: 0, complaints: 0, last_engaged_at: null }]));
    const touch = (s, at) => { if (at && (!s.last_engaged_at || at > s.last_engaged_at)) s.last_engaged_at = at; };
    for (const e of events) {
      const s = byId.get(e.contact_id); if (!s) continue;
      const t = String(e.event_type || "").toLowerCase();
      if (t === "open" || t === "opened") { s.opens += e.n; touch(s, e.last_at); }
      else if (t === "click" || t === "clicked") { s.clicks += e.n; touch(s, e.last_at); }
      else if (t === "reply" || t === "replied") { s.replies += e.n; touch(s, e.last_at); }
      else if (t === "bounce" || t === "bounced") s.bounces += e.n;
      else if (t === "complaint" || t === "spam_report") s.complaints += e.n;
      else if (t === "unsubscribe" || t === "unsubscribed") s.unsubscribed = true;
    }
    for (const m of inbox) {
      const s = byId.get(m.contact_id); if (!s) continue;
      s.replies = Math.max(s.replies, m.n || 0);
      s.positive_replies = m.positive || 0;
      touch(s, m.last_at);
    }
    return byId;
  }

  async function windowFor(env, orgId, contactId) {
    const rows = await all(env, `SELECT event_type, created_at FROM tracking_events
      WHERE org_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 500`, orgId, contactId).catch(() => []);
    const weights = rows.filter((r) => EVENT_WEIGHT[String(r.event_type || "").toLowerCase()])
      .map((r) => ({ hour: new Date(r.created_at).getUTCHours(),
        weight: EVENT_WEIGHT[String(r.event_type).toLowerCase()] }));
    return bestSendWindow(weights);
  }

  async function recompute(env, orgId, contacts) {
    const { weights } = await weightsFor(env, orgId);
    const signals = await signalsFor(env, orgId, contacts.map((c) => c.id));
    const out = [];
    for (const c of contacts) {
      const s = { ...signals.get(c.id), title: c.title, company: c.company, status: c.status };
      const scored = scoreLead(s, weights);
      const win = await windowFor(env, orgId, c.id);
      await run(env, `UPDATE contacts SET lead_score=?, lead_score_band=?, lead_score_reasons=?,
        best_send_hour=?, best_send_window=?, score_updated_at=? WHERE id=? AND org_id=?`,
        scored.score, scored.band, JSON.stringify(scored.factors), win.start_hour,
        win.label, nowISO(), c.id, orgId).catch(() => {});
      await run(env, `INSERT INTO lead_score_history (id, org_id, contact_id, score, band, reasons, created_at)
        VALUES (?,?,?,?,?,?,?)`, uid(), orgId, c.id, scored.score, scored.band,
        JSON.stringify(scored.factors), nowISO()).catch(() => {});
      out.push({ contact_id: c.id, email: c.email, ...scored, send_window: win, signals: s });
    }
    return out;
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "scoring" || !auth) return null;
    const method = req.method, orgId = auth.org_id;

    if (method === "GET" && (seg[2] === "model" || !seg[2])) {
      const { weights, enabled } = await weightsFor(env, orgId);
      const bands = await all(env, `SELECT COALESCE(lead_score_band,'unscored') AS band, COUNT(*) AS n
        FROM contacts WHERE org_id=? GROUP BY band`, orgId).catch(() => []);
      return json({ enabled, weights, bands,
        note: "Scores use only this workspace's own engagement. Every point is itemised per lead." });
    }
    if ((method === "PUT" || method === "PATCH") && seg[2] === "settings") {
      const w = requireWrite(auth); if (w) return w;
      const d = await bodyJSON(req);
      const clean = {};
      for (const [k, v] of Object.entries(d.weights || {})) {
        if (k in DEFAULT_WEIGHTS && Number.isFinite(Number(v))) clean[k] = clamp(Number(v), -100, 100);
      }
      await run(env, `INSERT INTO scoring_settings (org_id, weights, enabled, updated_at) VALUES (?,?,?,?)
        ON CONFLICT(org_id) DO UPDATE SET weights=excluded.weights, enabled=excluded.enabled, updated_at=excluded.updated_at`,
        orgId, JSON.stringify(clean), d.enabled === false ? 0 : 1, nowISO());
      return json(await weightsFor(env, orgId));
    }
    if (method === "POST" && seg[2] === "recompute") {
      const w = requireWrite(auth); if (w) return w;
      const d = await bodyJSON(req);
      let contacts;
      if (Array.isArray(d.contact_ids) && d.contact_ids.length) {
        const ph = d.contact_ids.slice(0, 500).map(() => "?").join(",");
        contacts = await all(env, `SELECT * FROM contacts WHERE org_id=? AND id IN (${ph})`,
          orgId, ...d.contact_ids.slice(0, 500));
      } else {
        contacts = await all(env, `SELECT * FROM contacts WHERE org_id=?
          ORDER BY COALESCE(score_updated_at,'') ASC LIMIT ?`, orgId,
          Math.min(500, Math.max(1, parseInt(d.limit, 10) || 200)));
      }
      const results = contacts.length ? await recompute(env, orgId, contacts) : [];
      await logActivity(env, orgId, "lead_scores_recomputed", "contact", null, results.length + " leads scored");
      return json({ recomputed: results.length, results: results.slice(0, 100) });
    }
    if (method === "GET" && seg[2] === "leads" && !seg[3]) {
      const band = url.searchParams.get("band");
      const min = parseFloat(url.searchParams.get("min_score") || "");
      let sql = `SELECT id, email, first_name, last_name, company, title, status, lead_score,
        lead_score_band, best_send_hour, best_send_window, score_updated_at
        FROM contacts WHERE org_id=?`;
      const binds = [orgId];
      if (band) { sql += " AND lead_score_band=?"; binds.push(band); }
      if (Number.isFinite(min)) { sql += " AND lead_score>=?"; binds.push(min); }
      sql += " ORDER BY lead_score DESC LIMIT ?";
      binds.push(pageLimit(url, 100, 500));
      return json(await all(env, sql, ...binds).catch(() => []));
    }
    if (seg[2] === "leads" && seg[3]) {
      const contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!contact) return fail("Lead not found", 404);
      if (method === "GET" || (method === "POST" && seg[4] === "recompute")) {
        if (method === "POST") { const w = requireWrite(auth); if (w) return w; }
        const [result] = await recompute(env, orgId, [contact]);
        const history = await all(env, `SELECT score, band, created_at FROM lead_score_history
          WHERE org_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 20`, orgId, contact.id).catch(() => []);
        return json({ contact: { id: contact.id, email: contact.email, first_name: contact.first_name,
          last_name: contact.last_name, company: contact.company, title: contact.title, status: contact.status },
          ...result, history });
      }
    }
    if (method === "GET" && seg[2] === "send-windows") {
      const rows = await all(env, `SELECT best_send_hour AS hour, COUNT(*) AS leads FROM contacts
        WHERE org_id=? AND best_send_hour IS NOT NULL GROUP BY best_send_hour ORDER BY hour`, orgId).catch(() => []);
      return json({ hours_utc: rows,
        note: "Best two-hour windows from each lead's own engagement, in UTC. Unscored leads use 09:00-11:00." });
    }
    return null;
  }

  async function cron(env) {
    try {
      const orgs = await all(env, `SELECT DISTINCT org_id FROM contacts LIMIT 100`);
      for (const { org_id } of orgs) {
        const { enabled } = await weightsFor(env, org_id);
        if (!enabled) continue;
        const contacts = await all(env, `SELECT * FROM contacts WHERE org_id=?
          ORDER BY COALESCE(score_updated_at,'') ASC LIMIT 200`, org_id);
        if (contacts.length) await recompute(env, org_id, contacts);
      }
    } catch {}
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS scoring_settings (org_id TEXT PRIMARY KEY, weights TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS lead_score_history (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        contact_id TEXT NOT NULL, score REAL NOT NULL, band TEXT, reasons TEXT, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_lead_score_history ON lead_score_history(org_id, contact_id, created_at)`,
    ],
    columns: { contacts: [
      ["lead_score", "REAL"], ["lead_score_band", "TEXT"], ["lead_score_reasons", "TEXT"],
      ["best_send_hour", "INTEGER"], ["best_send_window", "TEXT"], ["score_updated_at", "TEXT"],
    ] },
    routes, publicRoutes: async () => null, cron, queue: async () => false,
    hooks: {
      tracking_event: async (env, ctx) => {
        if (ctx && ctx.org_id && ctx.contact_id) {
          const c = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, ctx.contact_id, ctx.org_id).catch(() => null);
          if (c) await recompute(env, ctx.org_id, [c]).catch(() => {});
        }
      },
    },
    ui: "",
    openapi: [
      ["GET", "/api/scoring/model", "Scoring weights, band counts and how the model works"],
      ["PUT", "/api/scoring/settings", "Tune scoring weights or turn scoring off"],
      ["POST", "/api/scoring/recompute", "Recompute scores for leads (all stale first, or named ids)"],
      ["GET", "/api/scoring/leads", "Leads ranked by reply-likelihood score, filterable by band"],
      ["GET", "/api/scoring/leads/{id}", "One lead's score with a full point-by-point explanation and send window"],
      ["POST", "/api/scoring/leads/{id}/recompute", "Recompute one lead now"],
      ["GET", "/api/scoring/send-windows", "Distribution of best send hours across scored leads"],
    ].map(([method, path, summary]) => ({ method, path, summary, tag: "Lead scoring" })),
    scoreLead, bestSendWindow, recompute,
  };
}
