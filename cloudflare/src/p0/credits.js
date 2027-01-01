// P0 S4 — Credit ledger: one shared fractional pool for verification,
// enrichment, placement and AI. Debit only on success (callers debit after
// the paid action succeeds); the conditional UPDATE is the double-spend
// guard. Standalone exports use env.DB directly so later slices can import
// { debitCredits, creditBalance, grantCredits } without deps.
import { failCode, cursorWhere, pageLimit, pageResult, requireWrite, requireRole } from "./shared.js";

const dbAll = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).all()).results || [];
const dbOne = async (env, sql, ...b) => (await env.DB.prepare(sql).bind(...b).first()) || null;
const dbRun = (env, sql, ...b) => env.DB.prepare(sql).bind(...b).run();
const uid = () => crypto.randomUUID();
const nowISO = () => new Date().toISOString();
const changesOf = (r) => Number(r?.meta?.changes ?? r?.changes ?? 0);
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;

// Q5 Option A: flat monthly allotments per tier, one shared pool, top-ups.
export const PLAN_CREDITS = { starter: 1000, growth: 5000, scale: 20000, agency: 100000 };
export const DEFAULT_CREDIT_PLAN = "growth";
// Top-up price: 1 cent per credit, packs of 500+.
export const CREDIT_PRICE_CENTS = 1;
export const TOPUP_PACKS = [500, 1000, 5000, 10000, 50000];

async function orgPlan(env, orgId) {
  try {
    const row = await dbOne(env, `SELECT plan FROM organizations WHERE id=?`, orgId);
    return PLAN_CREDITS[row?.plan] ? row.plan : DEFAULT_CREDIT_PLAN;
  } catch { return DEFAULT_CREDIT_PLAN; }
}
const periodOf = (d = new Date()) => d.toISOString().slice(0, 7);

// Ensure a balance row exists and this month's allotment has been granted.
// The period flip is conditional so concurrent first-reads grant once.
export async function ensureCreditBalance(env, orgId) {
  const t = nowISO(), period = periodOf();
  const plan = await orgPlan(env, orgId);
  const allotment = PLAN_CREDITS[plan];
  await dbRun(env, `INSERT OR IGNORE INTO credit_balances
    (org_id, balance, low_balance_threshold, plan_allotment, allotment_period, created_at, updated_at)
    VALUES (?,0,100,?,NULL,?,?)`, orgId, allotment, t, t);
  const flip = await dbRun(env, `UPDATE credit_balances
    SET balance=balance+?, plan_allotment=?, allotment_period=?, updated_at=?
    WHERE org_id=? AND (allotment_period IS NULL OR allotment_period<>?)`,
    allotment, allotment, period, t, orgId, period);
  if (changesOf(flip)) {
    const row = await dbOne(env, `SELECT balance FROM credit_balances WHERE org_id=?`, orgId);
    await dbRun(env, `INSERT INTO credit_ledger (id, org_id, amount, balance_after, kind, reason, meta, created_at)
      VALUES (?,?,?,?, 'allotment', ?, ?, ?)`,
      uid(), orgId, allotment, round4(row?.balance || 0),
      `Monthly ${plan} plan allotment`, JSON.stringify({ plan, period }), t);
  }
  return dbOne(env, `SELECT * FROM credit_balances WHERE org_id=?`, orgId);
}

export async function creditBalance(env, orgId) {
  const row = await ensureCreditBalance(env, orgId);
  return round4(row?.balance || 0);
}

// Debit `amount` credits. Throws { code: "insufficient_credits", status: 402,
// balance } when the pool cannot cover it — nothing is charged in that case.
export async function debitCredits(env, orgId, amount, reason, meta = {}) {
  const amt = round4(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    const e = new Error("Credit amount must be a positive number."); e.code = "invalid_amount"; e.status = 400; throw e;
  }
  await ensureCreditBalance(env, orgId);
  const upd = await dbRun(env, `UPDATE credit_balances SET balance=round(balance-?,4), updated_at=?
    WHERE org_id=? AND balance>=?`, amt, nowISO(), orgId, amt);
  if (!changesOf(upd)) {
    const row = await dbOne(env, `SELECT balance FROM credit_balances WHERE org_id=?`, orgId);
    const e = new Error("Insufficient credits for this action. Top up in Credits to continue.");
    e.code = "insufficient_credits"; e.status = 402; e.balance = round4(row?.balance || 0); e.required = amt;
    throw e;
  }
  const row = await dbOne(env, `SELECT balance FROM credit_balances WHERE org_id=?`, orgId);
  const balance = round4(row?.balance || 0);
  try {
    await dbRun(env, `INSERT INTO credit_ledger (id, org_id, amount, balance_after, kind, reason, meta, created_at)
      VALUES (?,?,?,?, 'debit', ?, ?, ?)`,
      uid(), orgId, -amt, balance, String(reason || "Credit use").slice(0, 200),
      JSON.stringify(meta || {}).slice(0, 2000), nowISO());
  } catch (err) {
    // Ledger is the audit trail: if it cannot be written, refund the debit.
    await dbRun(env, `UPDATE credit_balances SET balance=round(balance+?,4), updated_at=? WHERE org_id=?`, amt, nowISO(), orgId);
    throw err;
  }
  return { ok: true, debited: amt, balance };
}

export async function grantCredits(env, orgId, amount, reason, meta = {}) {
  const amt = round4(amount);
  if (!Number.isFinite(amt) || amt === 0) {
    const e = new Error("Credit amount must be a non-zero number."); e.code = "invalid_amount"; e.status = 400; throw e;
  }
  await ensureCreditBalance(env, orgId);
  await dbRun(env, `UPDATE credit_balances SET balance=round(balance+?,4), updated_at=? WHERE org_id=?`, amt, nowISO(), orgId);
  const row = await dbOne(env, `SELECT balance FROM credit_balances WHERE org_id=?`, orgId);
  const balance = round4(row?.balance || 0);
  const kind = meta.kind || (amt > 0 ? "grant" : "adjustment");
  await dbRun(env, `INSERT INTO credit_ledger (id, org_id, amount, balance_after, kind, reason, meta, expires_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    uid(), orgId, amt, balance, kind, String(reason || "Credit grant").slice(0, 200),
    JSON.stringify(meta || {}).slice(0, 2000), meta.expires_at || null, nowISO());
  return { ok: true, granted: amt, balance };
}

export function insufficientCreditsResponse(err) {
  return failCode(err?.message || "Insufficient credits.", 402, "insufficient_credits",
    { balance: err?.balance ?? null, required: err?.required ?? null });
}

// BYOK bypass: when the workspace saved its own provider key, actions on
// that provider must not debit credits. Checks org_settings (encrypted or
// plain value present); never returns the key itself.
const BYOK_KEYS = {
  openai: ["openai_api_key"], ai: ["openai_api_key"],
  verification: ["verification_api_key", "email_verification_api_key"],
  enrich: ["enrichment_api_key"], enrichment: ["enrichment_api_key"],
  placement: ["placement_api_key"],
};
export async function hasByok(env, orgId, provider) {
  const keys = BYOK_KEYS[String(provider || "").toLowerCase()] ||
    [`${String(provider || "").toLowerCase().replace(/[^a-z0-9]+/g, "_")}_api_key`];
  try {
    for (const key of keys) {
      const row = await dbOne(env, `SELECT value_encrypted, value_plain FROM org_settings WHERE org_id=? AND key=?`, orgId, key);
      if (row && (row.value_encrypted || row.value_plain)) return true;
    }
  } catch {}
  return false;
}

// Idempotent top-up fulfilment for the Stripe webhook (coordinator wires
// checkout.session.completed with metadata.kind === "credit_topup" here).
export async function fulfillTopup(env, { sessionId, orgId, credits } = {}) {
  if (!sessionId || !orgId || !credits) return { ok: false, error: "sessionId, orgId and credits are required" };
  const existing = await dbOne(env, `SELECT * FROM credit_purchases WHERE stripe_session_id=?`, sessionId).catch(() => null);
  if (existing && existing.status === "paid") return { ok: true, already_fulfilled: true, balance: await creditBalance(env, orgId) };
  const t = nowISO();
  if (existing) {
    const flip = await dbRun(env, `UPDATE credit_purchases SET status='paid', updated_at=? WHERE id=? AND status<>'paid'`, t, existing.id);
    if (!changesOf(flip)) return { ok: true, already_fulfilled: true, balance: await creditBalance(env, orgId) };
  } else {
    await dbRun(env, `INSERT INTO credit_purchases (id, org_id, credits, amount_cents, stripe_session_id, status, created_at, updated_at)
      VALUES (?,?,?,?,?,'paid',?,?)`, uid(), orgId, round4(credits), Math.round(credits * CREDIT_PRICE_CENTS), sessionId, t, t);
  }
  const granted = await grantCredits(env, orgId, credits, "Credit top-up", { kind: "topup", stripe_session_id: sessionId });
  return { ok: true, balance: granted.balance };
}

async function creditSummary(env, orgId) {
  const row = await ensureCreditBalance(env, orgId);
  const plan = await orgPlan(env, orgId);
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const usageRows = await dbAll(env, `SELECT reason, COUNT(*) AS actions, round(SUM(-amount),4) AS credits
    FROM credit_ledger WHERE org_id=? AND amount<0 AND created_at>=? GROUP BY reason ORDER BY credits DESC LIMIT 20`, orgId, since);
  const total = usageRows.reduce((s, r) => s + Number(r.credits || 0), 0);
  const balance = round4(row?.balance || 0);
  const threshold = round4(row?.low_balance_threshold ?? 100);
  return {
    balance, plan, monthly_allotment: PLAN_CREDITS[plan], allotment_period: row?.allotment_period || periodOf(),
    low_balance_threshold: threshold, low_balance: balance <= threshold,
    usage: { last_30_days_credits: round4(total), by_reason: usageRows },
    topup_packs: TOPUP_PACKS.map((c) => ({ credits: c, price_cents: c * CREDIT_PRICE_CENTS })),
  };
}

export function createCredits(deps) {
  const json = deps.json || ((data, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const R = (method, path, summary, tag = "Credits") => ({ method, path, summary, tag });
  const openapi = [
    R("GET", "/api/credits", "Credit balance, plan allotment, usage and recent ledger"),
    R("GET", "/api/credits/ledger", "Credit ledger (cursor paginated)"),
    R("POST", "/api/credits/topup", "Start a Stripe checkout to buy credits"),
    R("POST", "/api/credits/grant", "Grant credits to a workspace (instance admin)"),
    R("PUT", "/api/credits/settings", "Set the low-balance alert threshold"),
  ];

  async function ledgerPage(env, orgId, url) {
    const limit = pageLimit(url);
    const cw = cursorWhere(url);
    const rows = await dbAll(env, `SELECT id, org_id, amount, balance_after, kind, reason, meta, expires_at, created_at
      FROM credit_ledger WHERE org_id=?${cw.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
      orgId, ...cw.binds, limit + 1);
    const page = pageResult(rows, limit);
    page.data = page.data.map((r) => { let meta = {}; try { meta = JSON.parse(r.meta || "{}"); } catch {} return { ...r, meta }; });
    return page;
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "credits") return null;
    const method = req.method;

    if (method === "GET" && !seg[2]) {
      const summary = await creditSummary(env, auth.org_id);
      return json({ ...summary, ledger: await ledgerPage(env, auth.org_id, url) });
    }
    if (method === "GET" && seg[2] === "ledger") return json(await ledgerPage(env, auth.org_id, url));

    if (method === "POST" && seg[2] === "topup") {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const roleErr = requireRole(auth, ["owner", "admin"]); if (roleErr) return roleErr;
      const d = await bodyJSON(req);
      const credits = round4(d.credits);
      if (!Number.isFinite(credits) || credits < 100 || credits > 1000000) {
        return failCode("Choose between 100 and 1,000,000 credits.", 400, "invalid_topup");
      }
      const inst = deps.v2?.instanceSettings ? await deps.v2.instanceSettings(env) : {};
      const secret = inst.stripe_secret_key || env.STRIPE_SECRET_KEY;
      if (!secret) {
        return failCode("Card payments are not configured yet. Add a Stripe secret key in Settings > Billing, then top-ups will open here.",
          503, "billing_not_configured");
      }
      const origin = new URL(req.url).origin;
      const form = new URLSearchParams();
      form.set("mode", "payment");
      form.set("line_items[0][price_data][currency]", "usd");
      form.set("line_items[0][price_data][unit_amount]", String(Math.round(credits * CREDIT_PRICE_CENTS)));
      form.set("line_items[0][price_data][product_data][name]", `${credits.toLocaleString()} Warmbly credits`);
      form.set("line_items[0][quantity]", "1");
      form.set("client_reference_id", auth.org_id);
      form.set("metadata[kind]", "credit_topup");
      form.set("metadata[org_id]", auth.org_id);
      form.set("metadata[credits]", String(credits));
      if (auth.email) form.set("customer_email", auth.email);
      form.set("success_url", origin + "/?credits=topup-success");
      form.set("cancel_url", origin + "/?credits=topup-cancelled");
      let session;
      try {
        const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
          method: "POST",
          headers: { Authorization: "Bearer " + secret, "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        });
        session = await res.json().catch(() => null);
        if (!res.ok || !session?.url) {
          return failCode("Stripe could not start this checkout. Check the billing configuration and try again.", 502, "stripe_error");
        }
      } catch {
        return failCode("Stripe could not be reached. Try again in a moment.", 502, "stripe_error");
      }
      const t = nowISO();
      await dbRun(env, `INSERT INTO credit_purchases (id, org_id, credits, amount_cents, stripe_session_id, status, created_at, updated_at)
        VALUES (?,?,?,?,?,'pending',?,?)`, uid(), auth.org_id, credits, Math.round(credits * CREDIT_PRICE_CENTS), session.id, t, t);
      return json({ checkout_url: session.url, session_id: session.id, credits, amount_cents: Math.round(credits * CREDIT_PRICE_CENTS) });
    }

    if (method === "POST" && seg[2] === "grant") {
      const isAdmin = deps.v2?.isInstanceAdmin ? await deps.v2.isInstanceAdmin(env, auth) : false;
      if (!isAdmin) return failCode("Only the instance admin can grant credits.", 403, "forbidden");
      const d = await bodyJSON(req);
      const orgId = d.org_id || d.workspace_id || auth.org_id;
      const org = await dbOne(env, `SELECT id FROM organizations WHERE id=?`, orgId);
      if (!org) return failCode("Workspace not found.", 404, "not_found");
      try {
        const result = await grantCredits(env, orgId, d.amount, d.reason || "Manual grant",
          { kind: "grant", granted_by: auth.email || auth.user_id || null, expires_at: d.expires_at || null });
        if (deps.logActivity) await deps.logActivity(env, orgId, "credits_granted", "credits", orgId, `${d.amount} credits: ${d.reason || "Manual grant"}`, auth.email || "admin");
        return json({ org_id: orgId, ...result });
      } catch (e) { return failCode(e.message, e.status || 400, e.code || "invalid_amount"); }
    }

    if ((method === "PUT" || method === "PATCH" || method === "POST") && seg[2] === "settings") {
      const writeErr = requireWrite(auth); if (writeErr) return writeErr;
      const roleErr = requireRole(auth, ["owner", "admin"]); if (roleErr) return roleErr;
      const d = await bodyJSON(req);
      const threshold = round4(d.low_balance_threshold);
      if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1000000) {
        return failCode("Low-balance threshold must be between 0 and 1,000,000 credits.", 400, "invalid_threshold");
      }
      await ensureCreditBalance(env, auth.org_id);
      await dbRun(env, `UPDATE credit_balances SET low_balance_threshold=?, updated_at=? WHERE org_id=?`, threshold, nowISO(), auth.org_id);
      return json(await creditSummary(env, auth.org_id));
    }
    return failCode("Not found.", 404, "not_found");
  }

  async function cron(env) {
    // Monthly allotments for every workspace that has a balance row, plus
    // expiry clawback for grants that carried an expires_at.
    try {
      const orgs = await dbAll(env, `SELECT org_id FROM credit_balances`);
      for (const o of orgs) await ensureCreditBalance(env, o.org_id);
    } catch {}
    try {
      const expired = await dbAll(env, `SELECT * FROM credit_ledger
        WHERE amount>0 AND expires_at IS NOT NULL AND expires_at<? AND expired_at IS NULL LIMIT 100`, nowISO());
      for (const lot of expired) {
        const row = await dbOne(env, `SELECT balance FROM credit_balances WHERE org_id=?`, lot.org_id);
        const claw = Math.min(round4(row?.balance || 0), round4(lot.amount));
        await dbRun(env, `UPDATE credit_ledger SET expired_at=? WHERE id=?`, nowISO(), lot.id);
        if (claw > 0) {
          await dbRun(env, `UPDATE credit_balances SET balance=round(balance-?,4), updated_at=? WHERE org_id=?`, claw, nowISO(), lot.org_id);
          const after = await dbOne(env, `SELECT balance FROM credit_balances WHERE org_id=?`, lot.org_id);
          await dbRun(env, `INSERT INTO credit_ledger (id, org_id, amount, balance_after, kind, reason, meta, created_at)
            VALUES (?,?,?,?, 'expiry', 'Credits expired', ?, ?)`,
            uid(), lot.org_id, -claw, round4(after?.balance || 0), JSON.stringify({ lot_id: lot.id }), nowISO());
        }
      }
    } catch {}
    // Low-balance owner notification (activity + integrations), once per day
    // per workspace via the activity log as the marker.
    try {
      const low = await dbAll(env, `SELECT * FROM credit_balances WHERE balance<=low_balance_threshold`);
      for (const row of low) {
        const marker = await dbOne(env, `SELECT id FROM activity WHERE org_id=? AND action='credits_low_balance' AND substr(created_at,1,10)=?`,
          row.org_id, nowISO().slice(0, 10)).catch(() => null);
        if (marker) continue;
        if (deps.logActivity) await deps.logActivity(env, row.org_id, "credits_low_balance", "credits", row.org_id,
          `Credit balance is ${round4(row.balance)}, at or below the ${round4(row.low_balance_threshold)} alert threshold.`);
        if (deps.v2?.notifyIntegrations) {
          await deps.v2.notifyIntegrations(env, row.org_id, "system.alert",
            { type: "credits_low_balance", balance: round4(row.balance), threshold: round4(row.low_balance_threshold) });
        }
      }
    } catch {}
  }

  const ui = `<script>
window.registerSection("credits", "Credits", function () {
  shell(head("Credits", "One shared pool for email verification, enrichment, placement tests and AI actions. Credits are only charged when an action succeeds."));
  api("/api/credits?limit=30").then(function (c) {
    var rows = ((c.ledger && c.ledger.data) || []).map(function (l) {
      var amt = Number(l.amount);
      return "<tr><td>" + esc(l.reason || l.kind) + '<div class="muted">' + esc(String(l.kind).replace(/_/g, " ")) + "</div></td>"
        + "<td>" + (amt >= 0 ? "+" : "") + amt.toLocaleString() + "</td><td>" + Number(l.balance_after).toLocaleString() + "</td>"
        + '<td class="muted">' + fmtDate(l.created_at) + "</td></tr>";
    });
    var usage = ((c.usage && c.usage.by_reason) || []).map(function (u) {
      return "<tr><td>" + esc(u.reason) + "</td><td>" + Number(u.actions).toLocaleString() + "</td><td>" + Number(u.credits).toLocaleString() + "</td></tr>";
    });
    var packs = (c.topup_packs || []).map(function (p) {
      return '<button class="btn-ghost" onclick="creditsTopup(' + p.credits + ')">' + p.credits.toLocaleString()
        + " credits · $" + (p.price_cents / 100).toLocaleString() + "</button>";
    }).join(" ");
    shell(head("Credits", "One shared pool for email verification, enrichment, placement tests and AI actions. Credits are only charged when an action succeeds.")
      + (c.low_balance ? '<div class="error">Your credit balance is low. Top up below so verification, enrichment and AI actions keep running.</div>' : "")
      + '<div class="card"><div class="stat-label">Balance</div><div class="stat-value">' + Number(c.balance).toLocaleString() + " credits</div>"
      + '<div class="stat-note">' + esc(String(c.plan).replace(/_/g, " ")) + " plan · " + Number(c.monthly_allotment).toLocaleString()
      + " credits included monthly · " + Number((c.usage || {}).last_30_days_credits || 0).toLocaleString() + " used in the last 30 days</div>"
      + '<div class="row" style="margin-top:14px">' + packs + "</div>"
      + '<div class="row" style="margin-top:14px"><button class="btn-ghost" onclick="creditsThreshold(' + Number(c.low_balance_threshold) + ')">Low-balance alert at '
      + Number(c.low_balance_threshold).toLocaleString() + " credits</button></div></div>"
      + "<h2>Usage, last 30 days</h2>" + table(["Action", "Times", "Credits"], usage)
      + "<h2>Ledger</h2>" + table(["Description", "Change", "Balance after", "When"], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
});
function creditsTopup(credits) {
  api("/api/credits/topup", { method: "POST", body: { credits: credits } }).then(function (r) {
    if (r.checkout_url) { window.location.href = r.checkout_url; }
    else toast("Checkout could not be started.", "error");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function creditsThreshold(current) {
  openForm("Low-balance alert", [
    { name: "low_balance_threshold", label: "Alert me at or below (credits)", type: "number", value: current }
  ], function (d) {
    return api("/api/credits/settings", { method: "PUT", body: { low_balance_threshold: Number(d.low_balance_threshold) } })
      .then(function () { toast("Low-balance alert saved.", "success"); });
  }, "Save alert");
}
</script>`;

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS credit_balances (org_id TEXT PRIMARY KEY, balance REAL NOT NULL DEFAULT 0, low_balance_threshold REAL NOT NULL DEFAULT 100, plan_allotment REAL, allotment_period TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS credit_ledger (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, amount REAL NOT NULL, balance_after REAL NOT NULL, kind TEXT NOT NULL, reason TEXT, meta TEXT, expires_at TEXT, expired_at TEXT, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_credit_ledger_org ON credit_ledger(org_id, created_at DESC, id DESC)`,
      `CREATE TABLE IF NOT EXISTS credit_purchases (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, credits REAL NOT NULL, amount_cents INTEGER NOT NULL, stripe_session_id TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    ],
    columns: {},
    routes,
    publicRoutes: async () => null,
    cron,
    queue: async () => false,
    hooks: {
      // Coordinator: call from the Stripe webhook on checkout.session.completed.
      stripeCheckoutCompleted: async (env, ctx) => {
        if (ctx?.metadata?.kind === "credit_topup") {
          await fulfillTopup(env, { sessionId: ctx.id, orgId: ctx.metadata.org_id, credits: Number(ctx.metadata.credits) });
        }
      },
    },
    ui, openapi,
  };
}
