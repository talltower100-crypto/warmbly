// S41 — Flat agency packaging (pricing Option A).
// Agency tier: unlimited workspaces and seats, priced on send-volume
// buckets with metered overage instead of per-seat/per-workspace fees.
// Fair-use limits are soft: crossing one opens a raise request, it never
// silently hard-blocks an agency mid-campaign. Activation is gated on
// Stripe configuration; without it a selection is recorded as pending
// billing and nothing is charged.
import { requireWrite } from "./shared.js";

export const AGENCY_BUCKETS = [
  { id: "agency-100k", name: "Agency 100k", sends_per_month: 100000,
    price_cents: 49700, overage_cents_per_1000: 600 },
  { id: "agency-250k", name: "Agency 250k", sends_per_month: 250000,
    price_cents: 89700, overage_cents_per_1000: 500 },
  { id: "agency-500k", name: "Agency 500k", sends_per_month: 500000,
    price_cents: 149700, overage_cents_per_1000: 400 },
  { id: "agency-1m", name: "Agency 1M", sends_per_month: 1000000,
    price_cents: 249700, overage_cents_per_1000: 300 },
];
export const AGENCY_UNLIMITED = ["workspaces", "seats", "mailboxes", "contacts"];
// Soft fair-use guardrails: generous, raisable, never a silent hard stop.
export const SOFT_LIMITS = { mailboxes: 1000, workspaces: 500, seats: 1000, sends_per_day: 200000 };

export function bucketById(id) {
  return AGENCY_BUCKETS.find((b) => b.id === id) || null;
}

export function computeOverage(sends, bucket) {
  const used = Math.max(0, Math.round(Number(sends) || 0));
  if (!bucket) return { sends: used, included: null, overage_sends: 0,
    overage_blocks: 0, overage_cents: 0, pct_used: null, status: "unmetered" };
  const included = bucket.sends_per_month;
  const overage = Math.max(0, used - included);
  const blocks = overage ? Math.ceil(overage / 1000) : 0;
  const pct = included ? Math.round((used / included) * 1000) / 10 : 0;
  return { sends: used, included, remaining: Math.max(0, included - used),
    overage_sends: overage, overage_blocks: blocks,
    overage_cents: blocks * bucket.overage_cents_per_1000,
    pct_used: pct,
    status: overage > 0 ? "over" : pct >= 80 ? "warning" : "ok" };
}

// Soft limit verdict: allowed stays true past the line; needs_raise tells
// the UI to offer the raise flow instead of an error wall.
export function softLimitCheck(resource, count, approvedLimit) {
  const base = SOFT_LIMITS[resource];
  if (base == null) return { resource, count, limit: null, allowed: true,
    needs_raise: false, status: "unlimited" };
  const limit = Math.max(base, Number(approvedLimit) || 0);
  const n = Math.max(0, Number(count) || 0);
  return { resource, count: n, limit, allowed: true,
    needs_raise: n >= limit, status: n >= limit ? "raise_recommended" : n >= limit * 0.8 ? "approaching" : "ok",
    note: n >= limit
      ? "Past the fair-use guide for " + resource + ". Nothing is blocked; request a raise so we can plan capacity with you."
      : null };
}

export function createPackaging(deps) {
  const { all, one, run, uid, nowISO, today, json, fail, bodyJSON, logActivity } = deps;
  const v2 = deps.v2 || {};

  async function stripeGate(env) {
    // Wired to the same instance settings billing uses. Missing keys or a
    // missing agency price id keeps activation dark with exact instructions.
    let inst = {};
    try { inst = (v2.instanceSettings ? await v2.instanceSettings(env) : {}) || {}; } catch {}
    const hasKey = !!(inst.stripe_secret_key || env.STRIPE_SECRET_KEY);
    const priceId = inst.stripe_price_agency || inst.stripe_price_id_agency || env.STRIPE_PRICE_AGENCY || null;
    return { configured: hasKey && !!priceId, has_key: hasKey, price_id_set: !!priceId,
      instructions: hasKey && priceId ? null
        : "Add the Stripe secret key and the agency price ID in Settings > Billing to activate paid agency packaging. Selections are saved as pending until then; nothing is charged." };
  }

  async function currentPackaging(env, orgId) {
    return one(env, `SELECT * FROM org_packaging WHERE org_id=?`, orgId).catch(() => null);
  }

  async function sendsInPeriod(env, orgId, period) {
    const row = await one(env, `SELECT COUNT(*) AS n FROM tracking_events
      WHERE org_id=? AND event_type IN ('sent','send') AND substr(created_at,1,7)=?`,
      orgId, period).catch(() => null);
    return (row && row.n) || 0;
  }

  async function usage(env, orgId, period) {
    const pkg = await currentPackaging(env, orgId);
    const bucket = pkg ? bucketById(pkg.bucket_id) : null;
    const sends = await sendsInPeriod(env, orgId, period);
    const seats = await one(env, `SELECT COUNT(*) AS n FROM users WHERE org_id=?`, orgId).catch(() => null);
    const mailboxes = await one(env, `SELECT COUNT(*) AS n FROM mailboxes WHERE org_id=?`, orgId).catch(() => null);
    const contacts = await one(env, `SELECT COUNT(*) AS n FROM contacts WHERE org_id=?`, orgId).catch(() => null);
    const raises = await all(env, `SELECT resource, MAX(requested_limit) AS lim FROM limit_raise_requests
      WHERE org_id=? AND status='approved' GROUP BY resource`, orgId).catch(() => []);
    const approved = Object.fromEntries(raises.map((r) => [r.resource, r.lim]));
    const counts = { seats: (seats && seats.n) || 0, mailboxes: (mailboxes && mailboxes.n) || 0,
      contacts: (contacts && contacts.n) || 0 };
    return { period, packaging: pkg ? { tier: pkg.tier, bucket_id: pkg.bucket_id,
        status: pkg.status, overage_enabled: pkg.overage_enabled !== 0 } : null,
      bucket, unlimited: AGENCY_UNLIMITED, counts,
      metering: computeOverage(sends, bucket),
      soft_limits: ["mailboxes", "seats"].map((r) => softLimitCheck(r, counts[r], approved[r])) };
  }

  async function meter(env, orgId, period) {
    const u = await usage(env, orgId, period);
    await run(env, `INSERT INTO usage_metering (id, org_id, period, bucket_id, sends, included,
        overage_sends, overage_cents, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(org_id, period) DO UPDATE SET bucket_id=excluded.bucket_id, sends=excluded.sends,
        included=excluded.included, overage_sends=excluded.overage_sends,
        overage_cents=excluded.overage_cents, recorded_at=excluded.recorded_at`,
      uid(), orgId, period, u.bucket ? u.bucket.id : null, u.metering.sends,
      u.metering.included, u.metering.overage_sends, u.metering.overage_cents, nowISO());
    return u;
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "packaging" || !auth) return null;
    const method = req.method, orgId = auth.org_id;
    const period = url.searchParams.get("period") || today().slice(0, 7);

    if (method === "GET" && !seg[2]) {
      const gate = await stripeGate(env);
      const org = await one(env, `SELECT plan, plan_status FROM organizations WHERE id=?`, orgId).catch(() => null);
      return json({ model: "flat_agency", unlimited: AGENCY_UNLIMITED,
        buckets: AGENCY_BUCKETS, soft_limits: SOFT_LIMITS,
        current_plan: org ? org.plan : null, plan_status: org ? org.plan_status : null,
        stripe: { configured: gate.configured, instructions: gate.instructions },
        usage: await usage(env, orgId, period),
        note: "Agency pricing is flat: unlimited workspaces and seats, priced on send volume with metered overage." });
    }
    if (method === "GET" && seg[2] === "usage") {
      const history = await all(env, `SELECT * FROM usage_metering WHERE org_id=?
        ORDER BY period DESC LIMIT 24`, orgId).catch(() => []);
      return json({ current: await usage(env, orgId, period), history });
    }
    if (method === "POST" && seg[2] === "select") {
      const w = requireWrite(auth); if (w) return w;
      if (!["owner", "admin"].includes(auth.role || "") && auth.via !== "api_key") {
        return fail("Workspace owner or admin access is required", 403);
      }
      const d = await bodyJSON(req);
      const bucket = bucketById(d.bucket_id);
      if (!bucket) return fail("Choose an agency send-volume bucket.");
      const gate = await stripeGate(env);
      const status = gate.configured ? "active" : "pending_billing";
      await run(env, `INSERT INTO org_packaging (org_id, tier, bucket_id, status, overage_enabled, created_at, updated_at)
        VALUES (?,'agency',?,?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET tier='agency',
        bucket_id=excluded.bucket_id, status=excluded.status,
        overage_enabled=excluded.overage_enabled, updated_at=excluded.updated_at`,
        orgId, bucket.id, status, d.overage_enabled === false ? 0 : 1, nowISO(), nowISO());
      // Plan-limit wiring is via /check (cross-checks v2.enforceLimit) and
      // the bucket meter. organizations.plan is left untouched until the
      // coordinator adds an "agency" entry to billing PLANS, so existing
      // plan-limit enforcement can never fall back to a smaller tier.
      await logActivity(env, orgId, "packaging_selected", "packaging", bucket.id,
        bucket.name + " (" + status + ")");
      return json({ selected: bucket, status, stripe_configured: gate.configured,
        instructions: gate.instructions,
        checkout_ready: gate.configured,
        note: gate.configured
          ? "Agency packaging is active. Overage meters automatically each period."
          : "Selection saved as pending billing. Nothing has been charged." },
        gate.configured ? 200 : 202);
    }
    if (method === "POST" && seg[2] === "meter") {
      const w = requireWrite(auth); if (w) return w;
      const d = await bodyJSON(req);
      const u = await meter(env, orgId, d.period || period);
      return json({ period: d.period || period, metering: u.metering, bucket: u.bucket });
    }
    if (method === "POST" && seg[2] === "check") {
      const d = await bodyJSON(req);
      const resource = String(d.resource || "");
      if (!(resource in SOFT_LIMITS) && !AGENCY_UNLIMITED.includes(resource)) {
        return fail("Resource must be one of: " + [...Object.keys(SOFT_LIMITS), ...AGENCY_UNLIMITED].join(", ") + ".");
      }
      const raises = await one(env, `SELECT MAX(requested_limit) AS lim FROM limit_raise_requests
        WHERE org_id=? AND resource=? AND status='approved'`, orgId, resource).catch(() => null);
      const verdict = softLimitCheck(resource, d.count, raises && raises.lim);
      // Cross-check the plan limiter when available so both systems agree.
      let planCheck = null;
      if (v2.enforceLimit && ["mailboxes", "contacts", "sends_per_month"].includes(resource)) {
        planCheck = await v2.enforceLimit(env, orgId, resource).catch(() => null);
      }
      return json({ ...verdict, plan_check: planCheck });
    }
    if (seg[2] === "raise-requests") {
      if (method === "GET" && !seg[3]) {
        return json(await all(env, `SELECT * FROM limit_raise_requests WHERE org_id=?
          ORDER BY created_at DESC LIMIT 100`, orgId).catch(() => []));
      }
      if (method === "POST" && !seg[3]) {
        const w = requireWrite(auth); if (w) return w;
        const d = await bodyJSON(req);
        const resource = String(d.resource || "");
        if (!(resource in SOFT_LIMITS)) return fail("Raise requests cover: " + Object.keys(SOFT_LIMITS).join(", ") + ".");
        const requested = Math.round(Number(d.requested_limit) || 0);
        if (requested <= SOFT_LIMITS[resource]) {
          return fail("Requested limit must be above the current fair-use guide of " + SOFT_LIMITS[resource] + ".");
        }
        const id = uid();
        await run(env, `INSERT INTO limit_raise_requests (id, org_id, resource, current_limit,
            requested_limit, reason, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,'pending',?,?)`, id, orgId, resource, SOFT_LIMITS[resource],
          requested, d.reason || null, nowISO(), nowISO());
        await logActivity(env, orgId, "limit_raise_requested", "packaging", id,
          resource + " to " + requested);
        return json(await one(env, `SELECT * FROM limit_raise_requests WHERE id=?`, id), 201);
      }
      if ((method === "PATCH" || method === "POST") && seg[3]) {
        const w = requireWrite(auth); if (w) return w;
        let instanceAdmin = false;
        try { instanceAdmin = v2.isInstanceAdmin ? !!(await v2.isInstanceAdmin(env, auth)) : false; } catch {}
        if (!instanceAdmin && auth.role !== "owner") {
          return fail("Only an instance admin or the workspace owner can decide raise requests.", 403);
        }
        const d = await bodyJSON(req);
        const status = ["approved", "denied", "pending"].includes(d.status) ? d.status : null;
        if (!status) return fail("Status must be approved, denied, or pending.");
        const r = await run(env, `UPDATE limit_raise_requests SET status=?, decided_by=?, updated_at=?
          WHERE id=? AND org_id=?`, status, auth.user_id || auth.email || "admin", nowISO(), seg[3], orgId);
        if (!(r.meta && r.meta.changes)) return fail("Raise request not found", 404);
        return json(await one(env, `SELECT * FROM limit_raise_requests WHERE id=?`, seg[3]));
      }
    }
    return null;
  }

  async function cron(env) {
    try {
      const period = today().slice(0, 7);
      const orgs = await all(env, `SELECT org_id FROM org_packaging WHERE tier='agency' LIMIT 500`);
      for (const { org_id } of orgs) await meter(env, org_id, period).catch(() => {});
    } catch {}
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS org_packaging (org_id TEXT PRIMARY KEY, tier TEXT NOT NULL DEFAULT 'standard',
        bucket_id TEXT, status TEXT NOT NULL DEFAULT 'pending_billing',
        overage_enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS usage_metering (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        period TEXT NOT NULL, bucket_id TEXT, sends INTEGER NOT NULL DEFAULT 0, included INTEGER,
        overage_sends INTEGER NOT NULL DEFAULT 0, overage_cents INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL, UNIQUE(org_id, period))`,
      `CREATE TABLE IF NOT EXISTS limit_raise_requests (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        resource TEXT NOT NULL, current_limit INTEGER, requested_limit INTEGER NOT NULL,
        reason TEXT, status TEXT NOT NULL DEFAULT 'pending', decided_by TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    ],
    columns: {},
    routes, publicRoutes: async () => null, cron, queue: async () => false, hooks: {}, ui: "",
    openapi: [
      ["GET", "/api/packaging", "Flat agency buckets, unlimited dimensions, Stripe gate and current usage"],
      ["POST", "/api/packaging/select", "Select an agency bucket (pending billing until Stripe is configured)"],
      ["GET", "/api/packaging/usage", "Current period metering and metering history"],
      ["POST", "/api/packaging/meter", "Meter a period and record overage"],
      ["POST", "/api/packaging/check", "Soft fair-use limit check with raise guidance"],
      ["GET", "/api/packaging/raise-requests", "List fair-use limit raise requests"],
      ["POST", "/api/packaging/raise-requests", "Request a fair-use limit raise"],
      ["PATCH", "/api/packaging/raise-requests/{id}", "Approve or deny a raise request"],
    ].map(([method, path, summary]) => ({ method, path, summary, tag: "Packaging" })),
    computeOverage, softLimitCheck, usage, meter,
  };
}
