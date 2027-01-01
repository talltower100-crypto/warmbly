// S40 — Anonymised aggregate benchmarks + affiliate/referral basics.
// Benchmarks are opt-in and k-anonymous: pool numbers only appear when at
// least K_ANONYMITY distinct workspaces contribute, and no workspace is
// ever identifiable in a response. Referral payouts are ledger records
// only; moving money stays a human decision outside this module.
import { requireWrite, pageLimit } from "./shared.js";

const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };
export const K_ANONYMITY = 10;
export const METRICS = ["open_rate", "click_rate", "reply_rate", "bounce_rate"];
const round2 = (n) => Math.round(n * 100) / 100;

export function percentile(values, p) {
  const vals = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!vals.length) return null;
  const idx = clampIdx((p / 100) * (vals.length - 1), vals.length);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return round2(vals[lo] + (vals[hi] - vals[lo]) * (idx - lo));
}
function clampIdx(n, len) { return Math.min(len - 1, Math.max(0, n)); }

// rows: [{org_id, open_rate, click_rate, reply_rate, bounce_rate, sends}]
// ownOrgId identifies the caller's row for own-vs-pool; it is never echoed
// for anyone else. Returns pool:null below the k-anonymity threshold.
export function aggregateBenchmark(rows, ownOrgId, k = K_ANONYMITY) {
  const distinct = new Map();
  for (const r of rows || []) if (r && r.org_id && (r.sends || 0) > 0) distinct.set(r.org_id, r);
  const pool = [...distinct.values()];
  const own = ownOrgId ? distinct.get(ownOrgId) || null : null;
  const ownOut = own ? Object.fromEntries(METRICS.map((m) => [m, round2(own[m] || 0)])) : null;
  if (pool.length < k) {
    return { contributors: pool.length, threshold: k, pool: null, own: ownOut,
      note: "Pool benchmarks appear once at least " + k + " opted-in workspaces have sending data, so no single workspace can be identified." };
  }
  const poolOut = {};
  for (const m of METRICS) {
    const vals = pool.map((r) => Number(r[m]) || 0);
    poolOut[m] = { median: percentile(vals, 50), p25: percentile(vals, 25),
      p75: percentile(vals, 75),
      own_vs_median: ownOut ? round2(ownOut[m] - percentile(vals, 50)) : null };
  }
  return { contributors: pool.length, threshold: k, pool: poolOut, own: ownOut,
    note: "Anonymised across " + pool.length + " opted-in workspaces. Rates are percentages of sent mail." };
}

export function commissionCents(revenueCents, pct) {
  const rev = Math.max(0, Math.round(Number(revenueCents) || 0));
  const rate = Math.min(90, Math.max(0, Number(pct) || 0));
  return Math.round((rev * rate) / 100);
}

export function metricsFromCounts({ sent = 0, opens = 0, clicks = 0, replies = 0, bounces = 0 } = {}) {
  const rate = (n) => (sent > 0 ? round2((n / sent) * 100) : 0);
  return { sends: sent, open_rate: rate(opens), click_rate: rate(clicks),
    reply_rate: rate(replies), bounce_rate: rate(bounces) };
}

export function createBenchmarks(deps) {
  const { all, one, run, uid, nowISO, today, json, fail, bodyJSON, logActivity } = deps;

  async function orgMetrics(env, orgId, period) {
    const rows = await all(env, `SELECT event_type, COUNT(*) AS n FROM tracking_events
      WHERE org_id=? AND substr(created_at,1,7)=? GROUP BY event_type`, orgId, period).catch(() => []);
    const m = Object.fromEntries(rows.map((r) => [String(r.event_type).toLowerCase(), r.n]));
    const inbox = await one(env, `SELECT COUNT(*) AS n FROM inbox_messages
      WHERE org_id=? AND COALESCE(direction,'inbound')='inbound' AND substr(received_at,1,7)=?`,
      orgId, period).catch(() => null);
    return metricsFromCounts({
      sent: m.sent || m.send || 0,
      opens: m.open || m.opened || 0, clicks: m.click || m.clicked || 0,
      replies: Math.max(m.reply || m.replied || 0, (inbox && inbox.n) || 0),
      bounces: m.bounce || m.bounced || 0,
    });
  }

  async function snapshot(env, orgId, period) {
    const opt = await one(env, `SELECT * FROM benchmark_optins WHERE org_id=?`, orgId).catch(() => null);
    const metrics = await orgMetrics(env, orgId, period);
    await run(env, `INSERT INTO benchmark_snapshots (id, org_id, period, industry, company_size, sends, metrics, created_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(org_id, period) DO UPDATE SET sends=excluded.sends,
      metrics=excluded.metrics, industry=excluded.industry, company_size=excluded.company_size`,
      uid(), orgId, period, (opt && opt.industry) || null, (opt && opt.company_size) || null,
      metrics.sends, JSON.stringify(metrics), nowISO());
    return metrics;
  }

  async function poolRows(env, period, industry) {
    let sql = `SELECT s.org_id, s.sends, s.metrics FROM benchmark_snapshots s
      JOIN benchmark_optins o ON o.org_id=s.org_id AND o.opted_in=1
      WHERE s.period=? AND s.sends>0`;
    const binds = [period];
    if (industry) { sql += " AND s.industry=?"; binds.push(industry); }
    const rows = await all(env, sql, ...binds).catch(() => []);
    return rows.map((r) => ({ org_id: r.org_id, ...parseJSON(r.metrics, {}), sends: r.sends }));
  }

  async function referralSummary(env, orgId) {
    const code = await one(env, `SELECT * FROM referral_codes WHERE org_id=? AND status='active'
      ORDER BY created_at DESC LIMIT 1`, orgId).catch(() => null);
    const attributions = code ? await all(env, `SELECT id, status, created_at, converted_at
      FROM referral_attributions WHERE code=? ORDER BY created_at DESC LIMIT 100`, code.code).catch(() => []) : [];
    const payouts = await all(env, `SELECT * FROM referral_payouts WHERE org_id=?
      ORDER BY created_at DESC LIMIT 100`, orgId).catch(() => []);
    return { code: code ? { code: code.code, commission_pct: code.commission_pct,
        clicks: code.clicks || 0, created_at: code.created_at } : null,
      attributions, payouts,
      payout_totals: {
        pending_cents: payouts.filter((p) => p.status === "pending").reduce((a, p) => a + p.amount_cents, 0),
        approved_cents: payouts.filter((p) => p.status === "approved").reduce((a, p) => a + p.amount_cents, 0),
        paid_cents: payouts.filter((p) => p.status === "paid").reduce((a, p) => a + p.amount_cents, 0),
      } };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || !auth) return null;
    const method = req.method, orgId = auth.org_id;

    if (seg[1] === "benchmarks") {
      const period = url.searchParams.get("period") || today().slice(0, 7);
      if (method === "GET" && !seg[2]) {
        const opt = await one(env, `SELECT * FROM benchmark_optins WHERE org_id=?`, orgId).catch(() => null);
        const own = await orgMetrics(env, orgId, period);
        let result;
        if (opt && opt.opted_in) {
          await snapshot(env, orgId, period).catch(() => {});
          result = aggregateBenchmark(await poolRows(env, period, url.searchParams.get("industry")), orgId);
        } else {
          result = { contributors: 0, threshold: K_ANONYMITY, pool: null,
            own: Object.fromEntries(METRICS.map((m) => [m, own[m]])),
            note: "Opt in to see how you compare. Your rates join an anonymised pool; nothing identifies your workspace." };
        }
        return json({ period, opted_in: !!(opt && opt.opted_in),
          industry: (opt && opt.industry) || null, company_size: (opt && opt.company_size) || null,
          own_sends: own.sends, ...result });
      }
      if ((method === "PUT" || method === "POST") && seg[2] === "opt-in") {
        const w = requireWrite(auth); if (w) return w;
        const d = await bodyJSON(req);
        const opted = d.opted_in === true || d.opted_in === 1;
        await run(env, `INSERT INTO benchmark_optins (org_id, opted_in, industry, company_size, updated_at)
          VALUES (?,?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET opted_in=excluded.opted_in,
          industry=excluded.industry, company_size=excluded.company_size, updated_at=excluded.updated_at`,
          orgId, opted ? 1 : 0, d.industry || null, d.company_size || null, nowISO());
        if (opted) await snapshot(env, orgId, period).catch(() => {});
        await logActivity(env, orgId, opted ? "benchmarks_opted_in" : "benchmarks_opted_out",
          "benchmark", null, opted ? "Joined the anonymised benchmark pool" : "Left the benchmark pool");
        return json({ opted_in: opted, industry: d.industry || null, company_size: d.company_size || null });
      }
      if (method === "POST" && seg[2] === "snapshot") {
        const w = requireWrite(auth); if (w) return w;
        const d = await bodyJSON(req);
        return json({ period: d.period || period, metrics: await snapshot(env, orgId, d.period || period) });
      }
      return null;
    }

    if (seg[1] === "referrals") {
      if (method === "GET" && !seg[2]) return json(await referralSummary(env, orgId));
      if (method === "POST" && seg[2] === "code") {
        const w = requireWrite(auth); if (w) return w;
        const d = await bodyJSON(req);
        const existing = await one(env, `SELECT * FROM referral_codes WHERE org_id=? AND status='active'`, orgId).catch(() => null);
        if (existing) return json({ code: existing.code, commission_pct: existing.commission_pct, existing: true });
        const wanted = String(d.code || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 32);
        const code = wanted.length >= 3 ? wanted
          : "ref-" + uid().replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();
        const taken = await one(env, `SELECT id FROM referral_codes WHERE code=?`, code).catch(() => null);
        if (taken) return fail("That referral code is taken. Pick another.", 409);
        const pct = Math.min(90, Math.max(0, Number(d.commission_pct) || 20));
        await run(env, `INSERT INTO referral_codes (id, org_id, code, commission_pct, status, clicks, created_at)
          VALUES (?,?,?,?,'active',0,?)`, uid(), orgId, code, pct, nowISO());
        return json({ code, commission_pct: pct, share_path: "/r/" + code }, 201);
      }
      if (method === "POST" && seg[2] === "attribute") {
        const w = requireWrite(auth); if (w) return w;
        const d = await bodyJSON(req);
        const codeRow = await one(env, `SELECT * FROM referral_codes WHERE code=? AND status='active'`,
          String(d.code || "").toLowerCase()).catch(() => null);
        if (!codeRow) return fail("Referral code not found", 404);
        const referredOrg = d.referred_org_id || orgId;
        if (codeRow.org_id === referredOrg) return fail("A workspace cannot refer itself.", 422);
        // First touch wins: an existing attribution is never overwritten.
        const prior = await one(env, `SELECT * FROM referral_attributions WHERE referred_org_id=?`,
          referredOrg).catch(() => null);
        if (prior) return json({ attributed: false, reason: "already_attributed",
          code: prior.code, status: prior.status });
        const id = uid();
        await run(env, `INSERT INTO referral_attributions (id, code, referrer_org_id, referred_org_id, status, created_at)
          VALUES (?,?,?,?,'signed_up',?)`, id, codeRow.code, codeRow.org_id, referredOrg, nowISO());
        return json({ attributed: true, attribution_id: id, code: codeRow.code, status: "signed_up" }, 201);
      }
      if (method === "POST" && seg[2] === "convert") {
        const w = requireWrite(auth); if (w) return w;
        const d = await bodyJSON(req);
        const attr = await one(env, `SELECT * FROM referral_attributions WHERE id=? AND referrer_org_id=?`,
          d.attribution_id || "", orgId).catch(() => null);
        if (!attr) return fail("Attribution not found for this workspace", 404);
        if (attr.status === "converted") return fail("This referral has already converted.", 409);
        const codeRow = await one(env, `SELECT * FROM referral_codes WHERE code=?`, attr.code);
        const amount = commissionCents(d.revenue_cents, codeRow ? codeRow.commission_pct : 20);
        await run(env, `UPDATE referral_attributions SET status='converted', converted_at=? WHERE id=?`,
          nowISO(), attr.id);
        const payoutId = uid();
        await run(env, `INSERT INTO referral_payouts (id, org_id, attribution_id, amount_cents, currency, status, note, created_at, updated_at)
          VALUES (?,?,?,?,'USD','pending',?,?,?)`, payoutId, orgId, attr.id, amount,
          "Commission on " + (Math.round(Number(d.revenue_cents) || 0)) + " cents of referred revenue. Ledger record only; payout is processed outside Warmbly.",
          nowISO(), nowISO());
        await logActivity(env, orgId, "referral_converted", "referral", attr.id,
          amount + " cents commission recorded as pending");
        return json({ converted: true, payout_id: payoutId, amount_cents: amount, status: "pending" }, 201);
      }
      if ((method === "PATCH" || method === "POST") && seg[2] === "payouts" && seg[3]) {
        const w = requireWrite(auth); if (w) return w;
        if (!["owner", "admin"].includes(auth.role || "") && auth.via !== "api_key") {
          return fail("Workspace owner or admin access is required", 403);
        }
        const d = await bodyJSON(req);
        const status = ["pending", "approved", "paid", "void"].includes(d.status) ? d.status : null;
        if (!status) return fail("Status must be pending, approved, paid, or void.");
        const r = await run(env, `UPDATE referral_payouts SET status=?, updated_at=? WHERE id=? AND org_id=?`,
          status, nowISO(), seg[3], orgId);
        if (!(r.meta && r.meta.changes)) return fail("Payout record not found", 404);
        return json(await one(env, `SELECT * FROM referral_payouts WHERE id=?`, seg[3]));
      }
      return null;
    }
    return null;
  }

  // Public referral landing: counts the click, sends the visitor to signup
  // with the code attached. No personal data is recorded.
  async function publicRoutes(req, env, url, seg) {
    if (seg[0] === "r" && seg[1] && req.method === "GET") {
      const code = String(seg[1]).toLowerCase();
      const row = await one(env, `SELECT * FROM referral_codes WHERE code=? AND status='active'`, code).catch(() => null);
      if (row) await run(env, `UPDATE referral_codes SET clicks=COALESCE(clicks,0)+1 WHERE id=?`, row.id).catch(() => {});
      return new Response(null, { status: 302,
        headers: { location: "/?ref=" + encodeURIComponent(code) } });
    }
    return null;
  }

  async function cron(env) {
    try {
      const period = today().slice(0, 7);
      const opted = await all(env, `SELECT org_id FROM benchmark_optins WHERE opted_in=1 LIMIT 500`);
      for (const { org_id } of opted) await snapshot(env, org_id, period).catch(() => {});
    } catch {}
  }

  const ui = `<script>
function viewBenchmarks() {
  loading("Benchmarks");
  Promise.all([safe(api("/api/benchmarks"), null), safe(api("/api/referrals"), null)]).then(function (r) {
    var b = r[0] || {}, ref = r[1] || {};
    var labels = { open_rate: "Open rate", click_rate: "Click rate", reply_rate: "Reply rate", bounce_rate: "Bounce rate" };
    var rows = Object.keys(labels).map(function (m) {
      var pool = b.pool && b.pool[m];
      return "<tr><td><span class=\\"strong\\">" + labels[m] + "</span></td><td>"
        + (b.own && b.own[m] != null ? b.own[m] + "%" : "No data yet") + "</td><td>"
        + (pool ? pool.median + "%" : "Waiting for more workspaces") + "</td><td>"
        + (pool ? pool.p25 + "% to " + pool.p75 + "%" : "") + "</td><td>"
        + (pool && pool.own_vs_median != null ? (pool.own_vs_median > 0 ? "+" : "") + pool.own_vs_median + " pts" : "") + "</td></tr>";
    });
    var payoutRows = (ref.payouts || []).map(function (p) {
      return "<tr><td>" + esc(fmtDate(p.created_at)) + "</td><td>" + money(p.amount_cents) + "</td><td>"
        + statusBadge(p.status) + "</td></tr>";
    });
    var referralCard = ref.code
      ? '<div class="card"><h2>Referrals</h2><p class="muted">Share your link and earn '
        + esc(ref.code.commission_pct) + "% commission on referred revenue. "
        + esc(ref.code.clicks || 0) + " clicks so far, "
        + (ref.attributions || []).length + " signups attributed.</p>"
        + '<p><span class="strong">' + esc(location.origin + "/r/" + ref.code.code) + "</span></p></div>"
        + table(["Recorded", "Commission", "Status"], payoutRows)
      : '<div class="card"><h2>Referrals</h2><p class="muted">Create a referral code and earn commission when workspaces you invite become paying customers. Payouts are recorded here and settled outside Warmbly.</p>'
        + '<button class="btn" onclick="createReferralCode()">Create my referral code</button></div>';
    shell(head("Benchmarks", "How your sending compares with similar workspaces, anonymised so nobody can be identified.",
      '<button class="btn-ghost" onclick="toggleBenchmarkOptIn(' + (b.opted_in ? "false" : "true") + ')">'
      + (b.opted_in ? "Leave the pool" : "Join the pool") + "</button>")
      + '<div class="card"><p class="muted" style="margin:0">' + esc(b.note || "")
      + " Your sends this period: " + esc(b.own_sends || 0) + ".</p></div>"
      + table(["Metric", "You", "Pool median", "Middle half", "You vs median"], rows)
      + referralCard);
  }).catch(function (e) { failView("Benchmarks", e); });
}
function toggleBenchmarkOptIn(join) {
  if (!join) {
    confirmModal("Leave the benchmark pool?", "Your rates stop contributing and pool comparisons hide until you rejoin.", "Leave pool", function () {
      return api("/api/benchmarks/opt-in", { method: "POST", body: { opted_in: false } })
        .then(function () { toast("You have left the benchmark pool.", "success"); render(); });
    });
    return;
  }
  openForm("Join the benchmark pool", [
    { name: "industry", label: "Industry", placeholder: "Software, agency, recruiting" },
    { name: "company_size", label: "Company size", type: "select",
      options: [["1-10", "1 to 10"], ["11-50", "11 to 50"], ["51-200", "51 to 200"], ["201+", "201 or more"]] }
  ], function (d) {
    return api("/api/benchmarks/opt-in", { method: "POST",
      body: { opted_in: true, industry: d.industry, company_size: d.company_size } })
      .then(function () { toast("Welcome to the pool. Comparisons appear once enough workspaces contribute.", "success"); });
  }, "Join pool");
}
function createReferralCode() {
  openForm("Create referral code", [
    { name: "code", label: "Code", placeholder: "your-name", help: "Letters, numbers and dashes. Leave blank and we will pick one." }
  ], function (d) {
    return api("/api/referrals/code", { method: "POST", body: d })
      .then(function () { toast("Referral code created.", "success"); });
  }, "Create code");
}
registerSection("benchmarks", "Benchmarks", viewBenchmarks);
</script>`;

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS benchmark_optins (org_id TEXT PRIMARY KEY,
        opted_in INTEGER NOT NULL DEFAULT 0, industry TEXT, company_size TEXT, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS benchmark_snapshots (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        period TEXT NOT NULL, industry TEXT, company_size TEXT, sends INTEGER NOT NULL DEFAULT 0,
        metrics TEXT, created_at TEXT NOT NULL, UNIQUE(org_id, period))`,
      `CREATE TABLE IF NOT EXISTS referral_codes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE, commission_pct REAL NOT NULL DEFAULT 20,
        status TEXT NOT NULL DEFAULT 'active', clicks INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS referral_attributions (id TEXT PRIMARY KEY, code TEXT NOT NULL,
        referrer_org_id TEXT NOT NULL, referred_org_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'signed_up', created_at TEXT NOT NULL, converted_at TEXT)`,
      `CREATE TABLE IF NOT EXISTS referral_payouts (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        attribution_id TEXT, amount_cents INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USD',
        status TEXT NOT NULL DEFAULT 'pending', note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    ],
    columns: {},
    routes, publicRoutes, cron, queue: async () => false, hooks: {}, ui,
    openapi: [
      ["GET", "/api/benchmarks", "Own rates vs the anonymised pool (k-anonymity threshold applies)"],
      ["POST", "/api/benchmarks/opt-in", "Join or leave the benchmark pool, with industry and size cohort"],
      ["POST", "/api/benchmarks/snapshot", "Refresh this workspace's benchmark snapshot for a period"],
      ["GET", "/api/referrals", "Referral code, attributions and payout ledger"],
      ["POST", "/api/referrals/code", "Create a referral code"],
      ["POST", "/api/referrals/attribute", "Attribute a signup to a referral code (first touch wins)"],
      ["POST", "/api/referrals/convert", "Convert a referral and record commission in the payout ledger"],
      ["PATCH", "/api/referrals/payouts/{id}", "Update a payout ledger record status"],
    ].map(([method, path, summary]) => ({ method, path, summary, tag: "Benchmarks" })),
    aggregateBenchmark, snapshot,
  };
}
