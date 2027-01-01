// S22 — Analytics depth (P1-3). Aggregates reconcile to scheduled_sends,
// tracking_events, inbox_messages and deals; daily_stats is the cron rollup.
import { failCode, requireWrite } from "./shared.js";

const TABLES = [
  `CREATE TABLE IF NOT EXISTS daily_stats (org_id TEXT NOT NULL, day TEXT NOT NULL, campaign_id TEXT NOT NULL DEFAULT '', mailbox_id TEXT NOT NULL DEFAULT '', step_id TEXT NOT NULL DEFAULT '', variant TEXT NOT NULL DEFAULT '', sent INTEGER NOT NULL DEFAULT 0, opens INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0, replies INTEGER NOT NULL DEFAULT 0, positive_replies INTEGER NOT NULL DEFAULT 0, bounces INTEGER NOT NULL DEFAULT 0, unsubscribes INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, day, campaign_id, mailbox_id, step_id, variant))`,
  `CREATE TABLE IF NOT EXISTS analytics_reports (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, recipients TEXT, frequency TEXT NOT NULL DEFAULT 'weekly', campaign_id TEXT, enabled INTEGER NOT NULL DEFAULT 1, last_sent_at TEXT, next_due_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS analytics_report_deliveries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, report_id TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, summary TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_daily_stats_org_day ON daily_stats(org_id, day)`,
];
const SENT = ["sent", "simulated_sent", "delivered"];
const POSITIVE = ["interested", "positive", "meeting_booked", "meeting_completed", "closed"];
const OOO = ["out_of_office", "auto_reply", "ooo"];

export function classifyBounce(raw) {
  const s = String(raw || "").toLowerCase();
  const rules = [
    [/user unknown|no such user|mailbox not found|does not exist|invalid recipient|550 5\.1\.1|recipient.*rejected/, "mailbox_not_found", "hard", "recipient"],
    [/domain.*(not found|does not exist)|no mx|name service error|dns/, "domain_not_found", "hard", "recipient"],
    [/mailbox full|over quota|insufficient storage|552/, "mailbox_full", "soft", "recipient"],
    [/spam|junk|content.*reject|550 5\.7\.1/, "spam_content", "hard", "sender"],
    [/block|blacklist|blocklist|denied|policy/, "blocked", "hard", "sender"],
    [/spf|dkim|dmarc|authentication|unauthenticated/, "authentication", "hard", "sender"],
    [/rate|throttl|too many|temporarily|try again|421|450|451/, "temporary", "soft", "recipient"],
    [/disabled|inactive|suspended account/, "account_disabled", "hard", "recipient"],
    [/message too large|size limit|552 5\.3\.4/, "message_too_large", "hard", "sender"],
  ];
  for (const [re, reason, severity, side] of rules) if (re.test(s)) return { reason, severity, side };
  return { reason: "unknown", severity: "soft", side: "recipient" };
}

// Pure scheduler simulation: capacity is the tighter of the campaign cap and
// the sum of mailbox caps, on allowed weekdays, until the queue drains.
export function simulateForecast(input) {
  const today = input.today || new Date().toISOString().slice(0, 10);
  const horizon = Math.min(365, Math.max(1, input.horizon_days || 90));
  const campaigns = (input.campaigns || []).map((c) => {
    const blocked = [];
    if (c.status && !["active", "running", "launched", "sending"].includes(c.status)) blocked.push("Campaign is " + c.status + ".");
    const mailboxes = c.mailboxes || [];
    if (!mailboxes.length) blocked.push("No mailboxes are assigned to this campaign.");
    const usable = mailboxes.filter((m) => !["disconnected", "quarantined", "paused", "disabled"].includes(m.status || "connected"));
    if (mailboxes.length && !usable.length) blocked.push("Every assigned mailbox is disconnected, paused or quarantined.");
    const mailboxCap = usable.reduce((sum, m) => sum + Math.max(0, Number(m.daily_cap) || 0), 0);
    if (usable.length && mailboxCap === 0) blocked.push("Assigned mailboxes have a daily limit of zero.");
    const campaignCap = c.daily_cap == null ? Infinity : Math.max(0, Number(c.daily_cap) || 0);
    if (campaignCap === 0) blocked.push("The campaign daily limit is zero.");
    const dailyCapacity = Math.min(campaignCap, mailboxCap);
    const sentToday = usable.reduce((sum, m) => sum + Math.max(0, Number(m.sent_today) || 0), 0);
    const remaining = Math.max(0, Number(c.remaining) || 0);
    const sendDays = Array.isArray(c.send_days) && c.send_days.length ? c.send_days : [1, 2, 3, 4, 5];
    const dayByDay = [];
    let left = remaining, lastDate = null;
    for (let i = 0; i < horizon && left > 0; i++) {
      const date = new Date(today + "T00:00:00Z"); date.setUTCDate(date.getUTCDate() + i);
      const iso = date.toISOString().slice(0, 10);
      const isSendDay = sendDays.includes(date.getUTCDay());
      let planned = 0;
      if (isSendDay && !blocked.length && dailyCapacity > 0) {
        const capacityToday = i === 0 ? Math.max(0, dailyCapacity - Math.min(sentToday, dailyCapacity)) : dailyCapacity;
        planned = Math.min(left, capacityToday);
      }
      left -= planned;
      if (planned > 0) lastDate = iso;
      dayByDay.push({ date: iso, planned, cumulative: remaining - left, remaining: left, send_day: isSendDay });
      if (left === 0) break;
    }
    if (remaining > 0 && left > 0 && !blocked.length) blocked.push("The queue does not drain within " + horizon + " days at the current limits.");
    return { campaign_id: c.id || null, name: c.name || "", status: c.status || null, remaining,
      daily_capacity: dailyCapacity === Infinity ? mailboxCap : dailyCapacity,
      mailbox_capacity: mailboxCap, campaign_cap: campaignCap === Infinity ? null : campaignCap,
      today: { date: today, sent: sentToday, limit: dailyCapacity === Infinity ? mailboxCap : dailyCapacity,
        remaining_today: Math.max(0, (dailyCapacity === Infinity ? mailboxCap : dailyCapacity) - sentToday) },
      day_by_day: dayByDay, estimated_last_date: remaining === 0 ? today : lastDate,
      blocked_why: blocked, drains: left === 0 };
  });
  return { today, horizon_days: horizon, campaigns,
    total_remaining: campaigns.reduce((s, c) => s + c.remaining, 0),
    estimated_last_date: campaigns.map((c) => c.estimated_last_date).filter(Boolean).sort().pop() || null };
}

export function computeAggregates({ sends = [], events = [], inbox = [], deals = [] }) {
  const sentRows = sends.filter((s) => SENT.includes(s.status));
  const bouncedRows = sends.filter((s) => s.status === "bounced" || s.status === "bounce");
  const opens = events.filter((e) => e.event_type === "open");
  const clicks = events.filter((e) => e.event_type === "click");
  const unsubscribes = events.filter((e) => e.event_type === "unsubscribe");
  const replies = inbox.filter((m) => (m.direction || "inbound") === "inbound");
  const positive = replies.filter((m) => POSITIVE.includes(m.classification));
  const ooo = replies.filter((m) => OOO.includes(m.classification));
  const contacted = new Set(sentRows.map((s) => s.contact_id || s.to_email)).size;
  const sent = sentRows.length;
  const rate = (n, d) => (d ? Math.round((n / d) * 10000) / 100 : 0);
  return {
    sent, contacted, opens: opens.length, unique_opens: new Set(opens.map((e) => e.contact_id || e.send_id)).size,
    clicks: clicks.length, unique_clicks: new Set(clicks.map((e) => e.contact_id || e.send_id)).size,
    replies: replies.length, positive_replies: positive.length, out_of_office: ooo.length,
    bounces: bouncedRows.length + events.filter((e) => e.event_type === "bounce").length,
    unsubscribes: unsubscribes.length,
    open_rate: rate(new Set(opens.map((e) => e.contact_id || e.send_id)).size, sent),
    click_rate: rate(new Set(clicks.map((e) => e.contact_id || e.send_id)).size, sent),
    reply_rate: rate(replies.length, sent),
    reply_rate_excluding_ooo: rate(replies.length - ooo.length, sent),
    positive_reply_rate: rate(positive.length, sent),
    bounce_rate: rate(bouncedRows.length, sent + bouncedRows.length),
    opportunities: deals.length,
    opportunity_value_cents: deals.reduce((s, d) => s + (Number(d.value_cents) || 0), 0),
    won_value_cents: deals.filter((d) => d.status === "won").reduce((s, d) => s + (Number(d.value_cents) || 0), 0),
  };
}

export function createAnalytics(deps) {
  const { all, one, run, uid, nowISO, today, json, bodyJSON, logActivity, clampInt } = deps;

  async function clientCampaignIds(env, auth) {
    if (!auth || auth.role !== "client") return null;
    if (Array.isArray(auth.client_campaign_ids)) return auth.client_campaign_ids;
    try {
      const rows = auth.client_id
        ? await all(env, `SELECT campaign_id FROM client_campaigns WHERE client_id=? AND org_id=?`, auth.client_id, auth.org_id)
        : await all(env, `SELECT cc.campaign_id FROM client_campaigns cc JOIN client_members cm ON cm.client_id=cc.client_id
            WHERE cm.org_id=? AND (cm.user_id=? OR cm.email=?)`, auth.org_id, auth.user_id || "", auth.email || "");
      return rows.map((r) => r.campaign_id);
    } catch { return []; }
  }
  function range(url) {
    const to = url.searchParams.get("to") || today();
    const days = clampInt(url.searchParams.get("days"), 30, 1, 365);
    const from = url.searchParams.get("from") || new Date(Date.parse(to + "T00:00:00Z") - (days - 1) * 86400000).toISOString().slice(0, 10);
    return { from, to };
  }
  async function load(env, auth, url, extra = {}) {
    const orgId = auth.org_id;
    const { from, to } = range(url);
    const campaignId = extra.campaign_id || url.searchParams.get("campaign_id");
    const mailboxId = url.searchParams.get("mailbox_id");
    const provider = url.searchParams.get("provider");
    const allowed = await clientCampaignIds(env, auth);
    const inScope = (id) => allowed === null || (id && allowed.includes(id));
    let sends = await all(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND substr(COALESCE(sent_at, scheduled_at, created_at),1,10) BETWEEN ? AND ? ORDER BY created_at ASC`,
      orgId, from, to).catch(() => []);
    let events = await all(env, `SELECT * FROM tracking_events WHERE org_id=? AND substr(created_at,1,10) BETWEEN ? AND ? ORDER BY created_at ASC`,
      orgId, from, to).catch(() => []);
    let inbox = await all(env, `SELECT * FROM inbox_messages WHERE org_id=? AND substr(received_at,1,10) BETWEEN ? AND ? ORDER BY received_at ASC`,
      orgId, from, to).catch(() => []);
    let deals = await all(env, `SELECT * FROM deals WHERE org_id=? AND substr(created_at,1,10) BETWEEN ? AND ?`, orgId, from, to).catch(() => []);
    const mailboxes = await all(env, `SELECT * FROM mailboxes WHERE org_id=?`, orgId).catch(() => []);
    const campaigns = await all(env, `SELECT * FROM campaigns WHERE org_id=?`, orgId).catch(() => []);
    const mailboxById = Object.fromEntries(mailboxes.map((m) => [m.id, m]));
    // Tag filter: resolve through the tags tables when that slice is present.
    const tag = url.searchParams.get("tag") || url.searchParams.get("tag_id");
    let tagCampaigns = null, tagMailboxes = null;
    if (tag) {
      try {
        const rows = await all(env, `SELECT tg.record_type AS taggable_type, tg.record_id AS taggable_id FROM taggables tg JOIN tags t ON t.id=tg.tag_id
          WHERE tg.org_id=? AND (t.id=? OR t.name=?)`, orgId, tag, tag);
        tagCampaigns = new Set(rows.filter((r) => r.taggable_type === "campaign").map((r) => r.taggable_id));
        tagMailboxes = new Set(rows.filter((r) => ["mailbox", "sender"].includes(r.taggable_type)).map((r) => r.taggable_id));
      } catch { tagCampaigns = new Set(); tagMailboxes = new Set(); }
    }
    const keepSend = (s) => inScope(s.campaign_id)
      && (!campaignId || s.campaign_id === campaignId)
      && (!mailboxId || s.mailbox_id === mailboxId)
      && (!provider || mailboxById[s.mailbox_id]?.provider === provider || mailboxById[s.mailbox_id]?.transport === provider)
      && (!tag || tagCampaigns.has(s.campaign_id) || tagMailboxes.has(s.mailbox_id));
    sends = sends.filter(keepSend);
    const sendIds = new Set(sends.map((s) => s.id));
    events = events.filter((e) => inScope(e.campaign_id) && (!campaignId || e.campaign_id === campaignId)
      && (!mailboxId && !provider && !tag || !e.send_id || sendIds.has(e.send_id)));
    inbox = inbox.filter((m) => inScope(m.campaign_id) && (!campaignId || m.campaign_id === campaignId)
      && (!mailboxId || m.mailbox_id === mailboxId));
    if (allowed !== null) deals = [];
    return { from, to, sends, events, inbox, deals, mailboxes, campaigns, mailboxById, allowed };
  }
  const groupBy = (rows, keyFn) => {
    const out = new Map();
    for (const r of rows) { const k = keyFn(r); if (!out.has(k)) out.set(k, []); out.get(k).push(r); }
    return out;
  };
  function series(data) {
    const days = new Map();
    const bucket = (day) => {
      if (!days.has(day)) days.set(day, { date: day, sent: 0, opens: 0, clicks: 0, replies: 0, positive_replies: 0, bounces: 0, unsubscribes: 0 });
      return days.get(day);
    };
    for (const s of data.sends) {
      const day = String(s.sent_at || s.scheduled_at || s.created_at || "").slice(0, 10);
      if (!day) continue;
      if (SENT.includes(s.status)) bucket(day).sent++;
      if (s.status === "bounced") bucket(day).bounces++;
    }
    for (const e of data.events) {
      const day = String(e.created_at || "").slice(0, 10); if (!day) continue;
      if (e.event_type === "open") bucket(day).opens++;
      else if (e.event_type === "click") bucket(day).clicks++;
      else if (e.event_type === "unsubscribe") bucket(day).unsubscribes++;
      else if (e.event_type === "bounce") bucket(day).bounces++;
    }
    for (const m of data.inbox) {
      const day = String(m.received_at || "").slice(0, 10); if (!day) continue;
      if ((m.direction || "inbound") === "inbound") { bucket(day).replies++; if (POSITIVE.includes(m.classification)) bucket(day).positive_replies++; }
    }
    return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  }
  async function precompute(env, orgId = null, daysBack = 2) {
    const orgs = orgId ? [{ id: orgId }] : await all(env, `SELECT id FROM organizations`).catch(() => []);
    const since = new Date(Date.now() - daysBack * 86400000).toISOString().slice(0, 10);
    let written = 0;
    for (const org of orgs) {
      const sends = await all(env, `SELECT * FROM scheduled_sends WHERE org_id=? AND substr(COALESCE(sent_at, scheduled_at, created_at),1,10) >= ?`, org.id, since).catch(() => []);
      const events = await all(env, `SELECT * FROM tracking_events WHERE org_id=? AND substr(created_at,1,10) >= ?`, org.id, since).catch(() => []);
      const inbox = await all(env, `SELECT * FROM inbox_messages WHERE org_id=? AND substr(received_at,1,10) >= ?`, org.id, since).catch(() => []);
      await run(env, `DELETE FROM daily_stats WHERE org_id=? AND day >= ?`, org.id, since).catch(() => {});
      const buckets = new Map();
      const bucket = (day, campaign, mailbox, step, variant) => {
        const key = [day, campaign || "", mailbox || "", step || "", variant || ""].join("|");
        if (!buckets.has(key)) buckets.set(key, { day, campaign_id: campaign || "", mailbox_id: mailbox || "",
          step_id: step || "", variant: variant || "", sent: 0, opens: 0, clicks: 0, replies: 0, positive_replies: 0, bounces: 0, unsubscribes: 0 });
        return buckets.get(key);
      };
      const sendById = Object.fromEntries(sends.map((s) => [s.id, s]));
      for (const s of sends) {
        const b = bucket(String(s.sent_at || s.scheduled_at || s.created_at).slice(0, 10), s.campaign_id, s.mailbox_id, s.step_id, s.variant_id || s.variant || "");
        if (SENT.includes(s.status)) b.sent++;
        if (s.status === "bounced") b.bounces++;
      }
      for (const e of events) {
        const s = sendById[e.send_id] || {};
        const b = bucket(String(e.created_at).slice(0, 10), e.campaign_id || s.campaign_id, s.mailbox_id, s.step_id, s.variant_id || s.variant || "");
        if (e.event_type === "open") b.opens++; else if (e.event_type === "click") b.clicks++;
        else if (e.event_type === "unsubscribe") b.unsubscribes++; else if (e.event_type === "bounce") b.bounces++;
      }
      for (const m of inbox) {
        if ((m.direction || "inbound") !== "inbound") continue;
        const b = bucket(String(m.received_at).slice(0, 10), m.campaign_id, m.mailbox_id, "", "");
        b.replies++; if (POSITIVE.includes(m.classification)) b.positive_replies++;
      }
      for (const b of buckets.values()) {
        await run(env, `INSERT OR REPLACE INTO daily_stats (org_id, day, campaign_id, mailbox_id, step_id, variant, sent, opens, clicks, replies, positive_replies, bounces, unsubscribes, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, org.id, b.day, b.campaign_id, b.mailbox_id, b.step_id, b.variant,
          b.sent, b.opens, b.clicks, b.replies, b.positive_replies, b.bounces, b.unsubscribes, nowISO());
        written++;
      }
    }
    return written;
  }
  async function forecastData(env, auth, url) {
    const allowed = await clientCampaignIds(env, auth);
    let campaigns = await all(env, `SELECT * FROM campaigns WHERE org_id=?`, auth.org_id).catch(() => []);
    if (allowed !== null) campaigns = campaigns.filter((c) => allowed.includes(c.id));
    const campaignId = url.searchParams.get("campaign_id");
    if (campaignId) campaigns = campaigns.filter((c) => c.id === campaignId);
    const out = [];
    for (const c of campaigns) {
      const remaining = await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE org_id=? AND campaign_id=? AND status IN ('queued','scheduled','pending')`,
        auth.org_id, c.id).catch(() => ({ n: 0 }));
      const mailboxes = await all(env, `SELECT m.* FROM campaign_mailboxes cm JOIN mailboxes m ON m.id=cm.mailbox_id
        WHERE cm.campaign_id=? AND cm.org_id=? AND m.org_id=?`, c.id, auth.org_id, auth.org_id).catch(() => []);
      const withSent = [];
      for (const m of mailboxes) {
        const sentToday = await one(env, `SELECT COUNT(*) AS n FROM scheduled_sends WHERE org_id=? AND mailbox_id=? AND status IN ('sent','simulated_sent','delivered') AND substr(sent_at,1,10)=?`,
          auth.org_id, m.id, today()).catch(() => ({ n: 0 }));
        withSent.push({ id: m.id, email: m.email, status: m.status, daily_cap: m.daily_cap, sent_today: sentToday?.n || 0 });
      }
      let sendDays = [1, 2, 3, 4, 5];
      try { const cfg = JSON.parse(c.settings || "{}"); if (Array.isArray(cfg.send_days)) sendDays = cfg.send_days; } catch {}
      out.push({ id: c.id, name: c.name, status: c.status, remaining: remaining?.n || 0,
        daily_cap: c.daily_cap, send_days: sendDays, mailboxes: withSent });
    }
    return simulateForecast({ today: today(), horizon_days: clampInt(url.searchParams.get("horizon_days"), 90, 1, 365), campaigns: out });
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[1] !== "analytics") return null;
    if (!auth) return failCode("Sign in required.", 401, "unauthorized");
    const method = req.method, orgId = auth.org_id;
    const page = seg[2] || "overview";
    if (method !== "GET") { const w = requireWrite(auth); if (w) return w; }

    if (page === "forecast" && method === "GET") return json(await forecastData(env, auth, url));
    if (page === "reports") {
      if (auth.role === "client") return failCode("Client access cannot manage report schedules.", 403, "client_read_only");
      if (method === "GET" && !seg[3])
        return json(await all(env, `SELECT * FROM analytics_reports WHERE org_id=? ORDER BY created_at DESC`, orgId));
      if (method === "POST" && !seg[3]) {
        const d = await bodyJSON(req);
        if (!d.name || !d.recipients) return failCode("Report name and recipient addresses are required.");
        const id = uid(), t = nowISO();
        const next = new Date(Date.now() + (d.frequency === "daily" ? 1 : 7) * 86400000).toISOString();
        await run(env, `INSERT INTO analytics_reports (id, org_id, name, recipients, frequency, campaign_id, enabled, next_due_at, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`, id, orgId, String(d.name).slice(0, 160),
          JSON.stringify(Array.isArray(d.recipients) ? d.recipients : String(d.recipients).split(",").map((s) => s.trim()).filter(Boolean)),
          d.frequency === "daily" ? "daily" : "weekly", d.campaign_id || null, d.enabled === false ? 0 : 1, next, t, t);
        return json({ id, next_due_at: next, delivery: "Reports are recorded in the workspace until a system sending domain is connected." }, 201);
      }
      const report = seg[3] ? await one(env, `SELECT * FROM analytics_reports WHERE id=? AND org_id=?`, seg[3], orgId) : null;
      if (seg[3] && !report) return failCode("Report schedule not found.", 404, "not_found");
      if (method === "PATCH" && report) {
        const d = await bodyJSON(req);
        await run(env, `UPDATE analytics_reports SET name=?, frequency=?, enabled=?, updated_at=? WHERE id=? AND org_id=?`,
          String(d.name || report.name).slice(0, 160), d.frequency || report.frequency,
          d.enabled === undefined ? report.enabled : (d.enabled ? 1 : 0), nowISO(), report.id, orgId);
        return json({ updated: true });
      }
      if (method === "DELETE" && report) {
        await run(env, `DELETE FROM analytics_reports WHERE id=? AND org_id=?`, report.id, orgId);
        return json({ deleted: true });
      }
      if (method === "POST" && seg[4] === "send" && report) {
        const data = await load(env, auth, url, { campaign_id: report.campaign_id });
        const summary = computeAggregates(data);
        const id = uid();
        await run(env, `INSERT INTO analytics_report_deliveries (id, org_id, report_id, status, detail, summary, created_at) VALUES (?,?,?,?,?,?,?)`,
          id, orgId, report.id, "recorded", "Recorded in the workspace. Connect a system sending domain to email scheduled reports.",
          JSON.stringify(summary), nowISO());
        await run(env, `UPDATE analytics_reports SET last_sent_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), report.id);
        return json({ delivery_id: id, status: "recorded", summary });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (method !== "GET") return failCode("Not found.", 404, "not_found");

    if (page === "mailboxes" && !url.searchParams.get("from")
      && Number(url.searchParams.get("days") || 30) > 90) url.searchParams.set("days", "90");
    const data = await load(env, auth, url, page === "campaigns" && seg[3] ? { campaign_id: seg[3] } : {});
    const totals = computeAggregates(data);
    const campaignName = Object.fromEntries(data.campaigns.map((c) => [c.id, c.name]));

    if (page === "overview" || page === "dashboard") {
      return json({ from: data.from, to: data.to, totals, series: series(data),
        campaigns: data.campaigns.filter((c) => data.allowed === null || data.allowed.includes(c.id)).length,
        mailboxes: data.mailboxes.length });
    }
    if (page === "campaigns") {
      if (seg[3]) {
        const campaign = data.campaigns.find((c) => c.id === seg[3]);
        if (!campaign || (data.allowed !== null && !data.allowed.includes(seg[3])))
          return failCode("Campaign not found.", 404, "not_found");
        const steps = await all(env, `SELECT * FROM campaign_steps WHERE campaign_id=? AND org_id=? ORDER BY step_order`, seg[3], orgId).catch(() => []);
        return json({ campaign: { id: campaign.id, name: campaign.name, status: campaign.status },
          from: data.from, to: data.to, totals, series: series(data),
          steps: steps.map((s) => ({ step_id: s.id, step_order: s.step_order,
            ...computeAggregates({ sends: data.sends.filter((x) => x.step_id === s.id),
              events: data.events, inbox: data.inbox.filter((m) => m.campaign_id === seg[3]), deals: [] }) })) });
      }
      const ids = [...new Set([...data.sends.map((s) => s.campaign_id), ...data.inbox.map((m) => m.campaign_id)].filter(Boolean))];
      return json(ids.map((id) => ({ campaign_id: id, name: campaignName[id] || "Campaign",
        ...computeAggregates({ sends: data.sends.filter((s) => s.campaign_id === id),
          events: data.events.filter((e) => e.campaign_id === id),
          inbox: data.inbox.filter((m) => m.campaign_id === id), deals: [] }) })));
    }
    if (page === "steps" || page === "variants") {
      const key = page === "steps" ? (s) => s.step_id || "unknown" : (s) => s.variant_id || s.variant || "default";
      const groups = groupBy(data.sends, key);
      return json([...groups.entries()].map(([id, sends]) => ({
        [page === "steps" ? "step_id" : "variant"]: id,
        campaign_id: sends[0]?.campaign_id || null,
        ...computeAggregates({ sends, events: data.events.filter((e) => sends.some((s) => s.id === e.send_id)), inbox: [], deals: [] }) })));
    }
    if (page === "mailboxes") {
      const days = Math.min(90, Math.max(1, Math.round((Date.parse(data.to) - Date.parse(data.from)) / 86400000) + 1));
      return json(data.mailboxes.map((m) => ({ mailbox_id: m.id, email: m.email, provider: m.provider,
        transport: m.transport || null, daily_cap: m.daily_cap, window_days: days,
        ...computeAggregates({ sends: data.sends.filter((s) => s.mailbox_id === m.id),
          events: data.events.filter((e) => data.sends.some((s) => s.id === e.send_id && s.mailbox_id === m.id)),
          inbox: data.inbox.filter((x) => x.mailbox_id === m.id), deals: [] }) })));
    }
    if (page === "categories" || page === "sentiment") {
      const counts = {};
      for (const m of data.inbox) if ((m.direction || "inbound") === "inbound")
        counts[m.classification || "unclassified"] = (counts[m.classification || "unclassified"] || 0) + 1;
      const sentiment = { positive: 0, neutral: 0, negative: 0, out_of_office: 0, unclassified: 0 };
      for (const [k, v] of Object.entries(counts)) {
        if (POSITIVE.includes(k)) sentiment.positive += v;
        else if (OOO.includes(k)) sentiment.out_of_office += v;
        else if (["not_interested", "negative", "unsubscribe", "wrong_person"].includes(k)) sentiment.negative += v;
        else if (k === "unclassified") sentiment.unclassified += v;
        else sentiment.neutral += v;
      }
      return json({ categories: Object.entries(counts).map(([category, count]) => ({ category, count })), sentiment, totals });
    }
    if (page === "daily" || page === "events") {
      if (page === "daily") return json({ from: data.from, to: data.to, series: series(data) });
      const normalized = [
        ...data.sends.filter((s) => SENT.includes(s.status)).map((s) => ({ date: String(s.sent_at || s.created_at).slice(0, 10), type: "sent", campaign_id: s.campaign_id, mailbox_id: s.mailbox_id, step_id: s.step_id })),
        ...data.events.map((e) => ({ date: String(e.created_at).slice(0, 10), type: e.event_type, campaign_id: e.campaign_id, contact_id: e.contact_id })),
        ...data.inbox.filter((m) => (m.direction || "inbound") === "inbound").map((m) => ({ date: String(m.received_at).slice(0, 10), type: "reply", campaign_id: m.campaign_id, mailbox_id: m.mailbox_id, category: m.classification })),
      ].filter((e) => e.date);
      const byDate = groupBy(normalized, (e) => e.date + "|" + e.type);
      return json({ events: [...byDate.entries()].map(([k, rows]) => ({ date: k.split("|")[0], type: k.split("|")[1], count: rows.length }))
        .sort((a, b) => a.date.localeCompare(b.date)) });
    }
    if (page === "bounces") {
      const bounced = data.sends.filter((s) => s.status === "bounced" || s.status === "bounce");
      const classified = bounced.map((s) => ({ send_id: s.id, to_email: s.to_email, campaign_id: s.campaign_id,
        mailbox_id: s.mailbox_id, at: s.sent_at || s.created_at, error: s.error || null,
        ...classifyBounce(s.error || s.bounce_reason || "") }));
      if (seg[3] === "list") return json({ bounces: classified.slice(0, 1000) });
      const summary = {};
      for (const b of classified) {
        const key = b.side + ":" + b.reason + ":" + b.severity;
        summary[key] = (summary[key] || 0) + 1;
      }
      return json({ total: classified.length, bounce_rate: totals.bounce_rate,
        summary: Object.entries(summary).map(([k, count]) => { const [side, reason, severity] = k.split(":"); return { side, reason, severity, count }; }),
        bounces: classified.slice(0, 100) });
    }
    if (page === "followups") {
      const followUpSends = data.sends.filter((s) => (s.step_order || 0) > 1 || (s.step_id && data.sends.some((x) => x.campaign_id === s.campaign_id && x.step_id !== s.step_id)));
      const followUpReplies = data.inbox.filter((m) => (m.direction || "inbound") === "inbound" && m.in_reply_to);
      const sent = followUpSends.filter((s) => SENT.includes(s.status)).length;
      return json({ follow_up_sent: sent, follow_up_replies: followUpReplies.length,
        follow_up_reply_rate: sent ? Math.round((followUpReplies.length / sent) * 10000) / 100 : 0, totals });
    }
    if (page === "opportunities") {
      const byStatus = groupBy(data.deals, (d) => d.status || "open");
      return json({ total: data.deals.length, value_cents: totals.opportunity_value_cents,
        won_value_cents: totals.won_value_cents,
        by_status: [...byStatus.entries()].map(([status, rows]) => ({ status, count: rows.length,
          value_cents: rows.reduce((s, d) => s + (Number(d.value_cents) || 0), 0) })) });
    }
    if (page === "reply-rates") {
      return json({ sent: totals.sent, replies: totals.replies, out_of_office: totals.out_of_office,
        reply_rate: totals.reply_rate, reply_rate_excluding_ooo: totals.reply_rate_excluding_ooo,
        positive_reply_rate: totals.positive_reply_rate });
    }
    if (page === "activity") {
      const activity = auth.role === "client" ? [] : await all(env,
        `SELECT id, actor, action, entity_type, entity_id, detail, created_at FROM activity WHERE org_id=? AND substr(created_at,1,10) BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 1000`,
        orgId, data.from, data.to).catch(() => []);
      const stream = [
        ...activity.map((a) => ({ at: a.created_at, type: a.action, detail: a.detail || "", entity_type: a.entity_type, entity_id: a.entity_id })),
        ...data.events.map((e) => ({ at: e.created_at, type: "email_" + e.event_type, detail: e.url || "", entity_type: "campaign", entity_id: e.campaign_id })),
      ].sort((a, b) => String(b.at).localeCompare(String(a.at)));
      if (seg[3] === "export" || url.searchParams.get("format") === "csv") {
        const csv = ["at,type,detail,entity_type,entity_id",
          ...stream.map((r) => [r.at, r.type, r.detail, r.entity_type, r.entity_id]
            .map((v) => '"' + String(v ?? "").replace(/"/g, '""') + '"').join(","))].join("\n");
        return new Response(csv, { headers: { "Content-Type": "text/csv",
          "Content-Disposition": 'attachment; filename="activity.csv"' } });
      }
      return json({ activity: stream.slice(0, 500) });
    }
    if (page === "benchmarks") {
      const ids = [...new Set(data.sends.map((s) => s.campaign_id).filter(Boolean))];
      const perCampaign = ids.map((id) => ({ campaign_id: id, name: campaignName[id] || "Campaign",
        ...computeAggregates({ sends: data.sends.filter((s) => s.campaign_id === id),
          events: data.events.filter((e) => e.campaign_id === id),
          inbox: data.inbox.filter((m) => m.campaign_id === id), deals: [] }) }));
      const median = (key) => {
        const vals = perCampaign.map((c) => c[key]).sort((a, b) => a - b);
        return vals.length ? vals[Math.floor(vals.length / 2)] : 0;
      };
      return json({ basis: "Your own campaigns in this workspace and date range.",
        median_open_rate: median("open_rate"), median_reply_rate: median("reply_rate"),
        median_bounce_rate: median("bounce_rate"), campaigns: perCampaign });
    }
    if (page === "daily-stats") {
      return json(await all(env, `SELECT * FROM daily_stats WHERE org_id=? AND day BETWEEN ? AND ? ORDER BY day ASC LIMIT 2000`,
        orgId, data.from, data.to).catch(() => []));
    }
    return failCode("Not found.", 404, "not_found");
  }

  const ui = `<script>
function viewAnalytics() {
  loading("Analytics");
  Promise.all([safe(api("/api/analytics/overview?days=30"), null), safe(api("/api/analytics/forecast"), null),
    safe(api("/api/analytics/bounces?days=30"), null)]).then(function (r) {
    var overview = r[0] || { totals: {}, series: [] }, forecast = r[1] || { campaigns: [] }, bounces = r[2] || {};
    var t = overview.totals || {};
    function card(label, value, note) {
      return '<div class="card" style="margin-bottom:0"><div class="stat-label">' + esc(label) + '</div><div class="stat-value">'
        + esc(value) + '</div><div class="stat-note">' + esc(note) + "</div></div>";
    }
    var cards = '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr));gap:14px;margin-bottom:18px">'
      + card("Sent", t.sent || 0, (t.contacted || 0) + " people contacted")
      + card("Open rate", (t.open_rate || 0) + "%", (t.unique_opens || 0) + " unique opens")
      + card("Reply rate", (t.reply_rate || 0) + "%", (t.positive_replies || 0) + " positive replies")
      + card("Bounce rate", (t.bounce_rate || 0) + "%", (t.bounces || 0) + " bounces")
      + card("Opportunities", t.opportunities || 0, money(t.opportunity_value_cents || 0) + " in pipeline")
      + "</div>";
    var seriesRows = (overview.series || []).slice(-14).map(function (d) {
      return "<tr><td>" + esc(d.date) + "</td><td>" + d.sent + "</td><td>" + d.opens + "</td><td>" + d.clicks
        + "</td><td>" + d.replies + "</td><td>" + d.bounces + "</td></tr>";
    });
    var forecastRows = (forecast.campaigns || []).map(function (c) {
      return "<tr><td><span class=\\"strong\\">" + esc(c.name) + "</span></td><td>" + c.remaining + " queued</td>"
        + "<td>" + c.today.sent + " of " + c.today.limit + " today</td><td>"
        + esc(c.estimated_last_date || "Not scheduled") + "</td><td class=\\"muted\\">"
        + esc((c.blocked_why || []).join(" ") || "Sending on schedule") + "</td></tr>";
    });
    var bounceRows = (bounces.summary || []).map(function (b) {
      return "<tr><td>" + esc(String(b.reason).replace(/_/g, " ")) + "</td><td>" + esc(b.side) + "</td><td>"
        + statusBadge(b.severity) + "</td><td>" + b.count + "</td></tr>";
    });
    shell(head("Analytics", "Performance across campaigns, mailboxes and steps, with a sending forecast that matches your limits.",
      '<button class="btn-ghost" onclick="scheduleReport()">Schedule a report</button>')
      + cards
      + '<div class="card"><h2>Daily activity</h2></div>'
      + table(["Date", "Sent", "Opens", "Clicks", "Replies", "Bounces"], seriesRows)
      + '<div class="card"><h2>Sending forecast</h2><p class="muted">Estimated last email date'
      + (forecast.estimated_last_date ? ": " + esc(forecast.estimated_last_date) : "") + ".</p></div>"
      + table(["Campaign", "Queue", "Today", "Last email", "Notes"], forecastRows)
      + '<div class="card"><h2>Bounces by reason</h2></div>'
      + table(["Reason", "Side", "Severity", "Count"], bounceRows));
  }).catch(function (e) { failView("Analytics", e); });
}
function scheduleReport() {
  openForm("Schedule a report", [{ name: "name", label: "Report name" },
    { name: "recipients", label: "Recipient email addresses", help: "Separate addresses with commas." },
    { name: "frequency", label: "Frequency", type: "select", options: [["weekly", "Weekly"], ["daily", "Daily"]] }], function (d) {
    return api("/api/analytics/reports", { method: "POST", body: d }).then(function () {
      toast("Report schedule saved.", "success");
    });
  }, "Save schedule");
}
registerSection("analytics", "Analytics", viewAnalytics);
</script>`;

  const openapi = [
    ["GET", "/api/analytics/overview", "Workspace totals and daily series"],
    ["GET", "/api/analytics/dashboard", "Dashboard summary and chart series"],
    ["GET", "/api/analytics/campaigns", "Per-campaign analytics"],
    ["GET", "/api/analytics/campaigns/{id}", "One campaign with step analytics"],
    ["GET", "/api/analytics/steps", "Step analytics"], ["GET", "/api/analytics/variants", "Variant analytics"],
    ["GET", "/api/analytics/mailboxes", "Per-mailbox stats, up to 90 days"],
    ["GET", "/api/analytics/categories", "Reply categories and sentiment"],
    ["GET", "/api/analytics/daily", "Day-wise series"], ["GET", "/api/analytics/events", "Normalized events by date"],
    ["GET", "/api/analytics/bounces", "Bounce summary with taxonomy"],
    ["GET", "/api/analytics/bounces/list", "Bounce list with taxonomy"],
    ["GET", "/api/analytics/followups", "Follow-up reply rate"],
    ["GET", "/api/analytics/opportunities", "Opportunity value rollups"],
    ["GET", "/api/analytics/reply-rates", "Reply rate with and without out-of-office"],
    ["GET", "/api/analytics/activity", "Activity stream"],
    ["GET", "/api/analytics/activity/export", "Activity stream as CSV"],
    ["GET", "/api/analytics/forecast", "Sending forecast from scheduler simulation"],
    ["GET", "/api/analytics/benchmarks", "Own-data campaign benchmarks"],
    ["GET", "/api/analytics/reports", "Scheduled report emails"],
    ["POST", "/api/analytics/reports", "Schedule a report email"],
    ["POST", "/api/analytics/reports/{id}/send", "Record a report delivery now"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Analytics" }));

  return { tables: TABLES, columns: {}, routes, publicRoutes: async () => null,
    queue: async () => false,
    cron: async (env) => {
      await precompute(env).catch(() => {});
      const due = await all(env, `SELECT * FROM analytics_reports WHERE enabled=1 AND next_due_at IS NOT NULL AND next_due_at <= ? LIMIT 50`,
        nowISO()).catch(() => []);
      for (const report of due) {
        await run(env, `INSERT INTO analytics_report_deliveries (id, org_id, report_id, status, detail, created_at) VALUES (?,?,?,?,?,?)`,
          uid(), report.org_id, report.id, "recorded",
          "Recorded in the workspace. Connect a system sending domain to email scheduled reports.", nowISO()).catch(() => {});
        const next = new Date(Date.now() + (report.frequency === "daily" ? 1 : 7) * 86400000).toISOString();
        await run(env, `UPDATE analytics_reports SET last_sent_at=?, next_due_at=?, updated_at=? WHERE id=?`,
          nowISO(), next, nowISO(), report.id).catch(() => {});
      }
    },
    hooks: {}, ui, openapi, precompute, forecastData };
}
