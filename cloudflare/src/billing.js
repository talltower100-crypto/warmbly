// Warmbly v2 — Billing (Stripe).
// Pure helpers + Stripe API calls. No credentials live here: the coordinator
// passes the secret key / price ids in from Worker secrets / settings.
// All network goes through opts.fetchFn || fetch so tests never hit Stripe.

export const PLANS = {
  starter: {
    id: "starter",
    name: "Starter",
    price_cents: 2900,
    limits: { mailboxes: 3, contacts: 1000, sends_per_month: 5000 },
  },
  growth: {
    id: "growth",
    name: "Growth",
    price_cents: 7900,
    limits: { mailboxes: 10, contacts: 10000, sends_per_month: 30000 },
  },
  scale: {
    id: "scale",
    name: "Scale",
    price_cents: 19900,
    limits: { mailboxes: 50, contacts: 100000, sends_per_month: 200000 },
  },
};

export const DEFAULT_PLAN = "growth";

function resolvePlan(planId) {
  return PLANS[planId] ? planId : DEFAULT_PLAN;
}

// Limits object for a plan; unknown/missing plan ids fall back to growth.
// Returns a copy so callers can't mutate the catalog.
export function planLimits(planId) {
  return { ...PLANS[resolvePlan(planId)].limits };
}

// ok when currentCount is still below the plan limit for `resource`
// (i.e. one more can be added). Unknown resources are unlimited (limit null).
export function checkLimit(planId, resource, currentCount) {
  const plan = resolvePlan(planId);
  const limits = PLANS[plan].limits;
  const limit = Object.prototype.hasOwnProperty.call(limits, resource)
    ? limits[resource]
    : null;
  const count = Number.isFinite(Number(currentCount)) ? Number(currentCount) : 0;
  return { ok: limit === null || count < limit, limit, resource, plan };
}

function basicAuth(secretKey) {
  return "Basic " + btoa(String(secretKey) + ":");
}

async function readJson(res) {
  try {
    if (res && typeof res.json === "function") return await res.json();
  } catch { /* fall through */ }
  try {
    if (res && typeof res.text === "function") {
      const t = await res.text();
      return t ? JSON.parse(t) : null;
    }
  } catch { /* ignore */ }
  return null;
}

function stripeError(data, status) {
  const msg = data?.error?.message || data?.error?.code || data?.message;
  return msg ? String(msg) : `Stripe request failed (${status})`;
}

// Create a Stripe Checkout session (subscription mode) for an org upgrading
// to `plan`. org/plan ride along in metadata + client_reference_id so the
// webhook can map the resulting subscription back to the org.
export async function createCheckoutSession(
  { secretKey, priceId, orgId, orgName, email, successUrl, cancelUrl, plan } = {},
  opts = {},
) {
  if (!secretKey) return { ok: false, error: "Stripe secret key not configured" };
  if (!priceId) return { ok: false, error: "Stripe price id not configured for plan" };
  if (!successUrl || !cancelUrl) return { ok: false, error: "successUrl and cancelUrl are required" };

  const planId = resolvePlan(plan);
  const form = new URLSearchParams();
  form.set("mode", "subscription");
  form.set("line_items[0][price]", String(priceId));
  form.set("line_items[0][quantity]", "1");
  if (email) form.set("customer_email", String(email));
  if (orgId) form.set("client_reference_id", String(orgId));
  if (orgId) form.set("metadata[org_id]", String(orgId));
  form.set("metadata[plan]", planId);
  if (orgName) form.set("metadata[org_name]", String(orgName));
  if (orgId) form.set("subscription_data[metadata][org_id]", String(orgId));
  form.set("subscription_data[metadata][plan]", planId);
  form.set("success_url", String(successUrl));
  form.set("cancel_url", String(cancelUrl));

  const fetchFn = opts.fetchFn || fetch;
  try {
    const res = await fetchFn("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: basicAuth(secretKey),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const data = await readJson(res);
    if (!res.ok) return { ok: false, error: stripeError(data, res.status) };
    return { ok: true, id: data?.id, url: data?.url };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// Stripe Billing Portal session so an org can manage/cancel its subscription.
export async function createPortalSession({ secretKey, customerId, returnUrl } = {}, opts = {}) {
  if (!secretKey) return { ok: false, error: "Stripe secret key not configured" };
  if (!customerId) return { ok: false, error: "No Stripe customer for this organization" };
  if (!returnUrl) return { ok: false, error: "returnUrl is required" };

  const form = new URLSearchParams();
  form.set("customer", String(customerId));
  form.set("return_url", String(returnUrl));

  const fetchFn = opts.fetchFn || fetch;
  try {
    const res = await fetchFn("https://api.stripe.com/v1/billing_portal/sessions", {
      method: "POST",
      headers: {
        Authorization: basicAuth(secretKey),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const data = await readJson(res);
    if (!res.ok) return { ok: false, error: stripeError(data, res.status) };
    return { ok: true, url: data?.url };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Verify a Stripe webhook signature header ("t=...,v1=...") against the raw
// payload text. Rejects timestamps outside toleranceSec (replay guard).
// Never throws; returns false on anything malformed.
export async function verifyStripeSignature(payloadText, signatureHeader, webhookSecret, toleranceSec = 300) {
  try {
    if (!payloadText || !signatureHeader || !webhookSecret) return false;
    let timestamp = null;
    const signatures = [];
    for (const part of String(signatureHeader).split(",")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const key = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      if (key === "t") timestamp = value;
      else if (key === "v1") signatures.push(value);
    }
    if (!timestamp || signatures.length === 0) return false;
    const ts = Number(timestamp);
    if (!Number.isFinite(ts)) return false;
    const tolerance = Number.isFinite(Number(toleranceSec)) ? Number(toleranceSec) : 300;
    if (Math.abs(Math.floor(Date.now() / 1000) - ts) > tolerance) return false;

    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(String(webhookSecret)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${payloadText}`));
    const expected = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
    let matched = false;
    for (const candidate of signatures) {
      if (timingSafeEqualHex(expected, candidate.toLowerCase())) matched = true;
    }
    return matched;
  } catch {
    return false;
  }
}

function idOf(value) {
  if (!value) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "object" && value.id) return String(value.id);
  return undefined;
}

function periodEndISO(obj) {
  // Older API versions put current_period_end on the subscription; newer
  // ones moved it onto subscription items.
  const raw =
    obj?.current_period_end ??
    obj?.items?.data?.[0]?.current_period_end ??
    null;
  const secs = Number(raw);
  if (!Number.isFinite(secs) || secs <= 0) return undefined;
  return new Date(secs * 1000).toISOString();
}

// Normalize a Stripe webhook event into the subscription state the
// coordinator persists on the org. Returns null for events we don't handle
// or that can't be attributed to an org (no metadata org_id / reference).
export function subscriptionFromEvent(event) {
  const type = event?.type;
  const obj = event?.data?.object;
  if (!type || !obj || typeof obj !== "object") return null;

  const meta =
    obj.metadata ||
    obj.subscription_details?.metadata ||
    obj.parent?.subscription_details?.metadata ||
    {};
  const orgId = meta.org_id || obj.client_reference_id || undefined;
  if (!orgId) return null;

  const out = { org_id: String(orgId) };
  if (meta.plan && PLANS[meta.plan]) out.plan = meta.plan;

  if (type === "checkout.session.completed") {
    out.status = "active";
    const customer = idOf(obj.customer);
    const subscription = idOf(obj.subscription);
    if (customer) out.stripe_customer_id = customer;
    if (subscription) out.stripe_subscription_id = subscription;
    return out;
  }

  if (
    type === "customer.subscription.created" ||
    type === "customer.subscription.updated" ||
    type === "customer.subscription.deleted"
  ) {
    out.status = type === "customer.subscription.deleted" ? "canceled" : String(obj.status || "active");
    const customer = idOf(obj.customer);
    if (customer) out.stripe_customer_id = customer;
    if (obj.id) out.stripe_subscription_id = String(obj.id);
    const end = periodEndISO(obj);
    if (end) out.current_period_end = end;
    return out;
  }

  if (type === "invoice.payment_failed") {
    out.status = "past_due";
    const customer = idOf(obj.customer);
    const subscription =
      idOf(obj.subscription) || idOf(obj.parent?.subscription_details?.subscription);
    if (customer) out.stripe_customer_id = customer;
    if (subscription) out.stripe_subscription_id = subscription;
    return out;
  }

  return null;
}
