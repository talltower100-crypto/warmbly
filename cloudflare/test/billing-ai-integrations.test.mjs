import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  PLANS,
  DEFAULT_PLAN,
  planLimits,
  checkLimit,
  createCheckoutSession,
  createPortalSession,
  verifyStripeSignature,
  subscriptionFromEvent,
} from "../src/billing.js";
import {
  DEFAULT_AI_MODEL,
  AI_FALLBACK_MODELS,
  aiComplete,
  generateWarmupConversation,
  BUILTIN_WARMUP_THREADS,
  validateWarmupWording,
  classifyReply,
  generateSequence,
  suggestSubjectLines,
} from "../src/ai.js";
import {
  notifySlack,
  testIntegration,
  syncHubSpot,
  syncPipedrive,
  zapierPayload,
} from "../src/integrations.js";

// --- helpers -----------------------------------------------------------------

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

// Mock fetch: handler(url, init, callIndex) -> response. Records calls.
function mockFetch(handler) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length - 1);
  };
  fetchFn.calls = calls;
  return fetchFn;
}

const fakeAI = (impl) => ({ AI: { run: impl } });

// --- billing: plans & limits ---------------------------------------------------

test("plans catalog matches contract", () => {
  assert.equal(DEFAULT_PLAN, "growth");
  assert.deepEqual(PLANS.starter, {
    id: "starter", name: "Starter", price_cents: 2900,
    limits: { mailboxes: 3, contacts: 1000, sends_per_month: 5000 },
  });
  assert.equal(PLANS.growth.price_cents, 7900);
  assert.deepEqual(PLANS.growth.limits, { mailboxes: 10, contacts: 10000, sends_per_month: 30000 });
  assert.equal(PLANS.scale.price_cents, 19900);
  assert.deepEqual(PLANS.scale.limits, { mailboxes: 50, contacts: 100000, sends_per_month: 200000 });
});

test("planLimits falls back to growth for unknown plans and returns a copy", () => {
  assert.deepEqual(planLimits("nope"), PLANS.growth.limits);
  assert.deepEqual(planLimits(undefined), PLANS.growth.limits);
  const copy = planLimits("starter");
  copy.mailboxes = 999;
  assert.equal(PLANS.starter.limits.mailboxes, 3);
});

test("checkLimit boundaries", () => {
  assert.deepEqual(checkLimit("starter", "mailboxes", 2),
    { ok: true, limit: 3, resource: "mailboxes", plan: "starter" });
  assert.equal(checkLimit("starter", "mailboxes", 3).ok, false);
  assert.equal(checkLimit("starter", "mailboxes", 4).ok, false);
  assert.equal(checkLimit("scale", "sends_per_month", 199999).ok, true);
  assert.equal(checkLimit("scale", "sends_per_month", 200000).ok, false);
  const unknownPlan = checkLimit("bogus", "contacts", 9999);
  assert.equal(unknownPlan.plan, "growth");
  assert.equal(unknownPlan.ok, true);
  const unknownResource = checkLimit("starter", "widgets", 1000000);
  assert.equal(unknownResource.ok, true);
  assert.equal(unknownResource.limit, null);
});

// --- billing: checkout & portal --------------------------------------------------

test("createCheckoutSession form-encodes subscription checkout with metadata", async () => {
  const fetchFn = mockFetch(() => jsonResponse(200, { id: "cs_123", url: "https://checkout.stripe.com/x" }));
  const res = await createCheckoutSession({
    secretKey: "sk_test_abc", priceId: "price_1", orgId: "org_9", orgName: "Acme",
    email: "a@b.com", successUrl: "https://app/ok", cancelUrl: "https://app/no", plan: "scale",
  }, { fetchFn });
  assert.deepEqual(res, { ok: true, id: "cs_123", url: "https://checkout.stripe.com/x" });
  assert.equal(fetchFn.calls.length, 1);
  const { url, init } = fetchFn.calls[0];
  assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Basic " + Buffer.from("sk_test_abc:").toString("base64"));
  assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");
  const form = new URLSearchParams(init.body);
  assert.equal(form.get("mode"), "subscription");
  assert.equal(form.get("line_items[0][price]"), "price_1");
  assert.equal(form.get("line_items[0][quantity]"), "1");
  assert.equal(form.get("customer_email"), "a@b.com");
  assert.equal(form.get("client_reference_id"), "org_9");
  assert.equal(form.get("metadata[org_id]"), "org_9");
  assert.equal(form.get("metadata[plan]"), "scale");
  assert.equal(form.get("subscription_data[metadata][org_id]"), "org_9");
  assert.equal(form.get("subscription_data[metadata][plan]"), "scale");
  assert.equal(form.get("success_url"), "https://app/ok");
  assert.equal(form.get("cancel_url"), "https://app/no");
});

test("createCheckoutSession surfaces Stripe errors and missing config without network", async () => {
  const fetchFn = mockFetch(() => jsonResponse(402, { error: { message: "card declined" } }));
  const res = await createCheckoutSession({
    secretKey: "sk", priceId: "price_1", orgId: "o", successUrl: "s", cancelUrl: "c", plan: "growth",
  }, { fetchFn });
  assert.deepEqual(res, { ok: false, error: "card declined" });

  const noKey = await createCheckoutSession({ priceId: "p", successUrl: "s", cancelUrl: "c" }, { fetchFn });
  assert.equal(noKey.ok, false);
  assert.match(noKey.error, /not configured/);
  assert.equal(fetchFn.calls.length, 1); // no extra network call
});

test("createPortalSession posts customer and return url", async () => {
  const fetchFn = mockFetch(() => jsonResponse(200, { url: "https://billing.stripe.com/p" }));
  const res = await createPortalSession(
    { secretKey: "sk_x", customerId: "cus_1", returnUrl: "https://app/billing" },
    { fetchFn },
  );
  assert.deepEqual(res, { ok: true, url: "https://billing.stripe.com/p" });
  assert.equal(fetchFn.calls[0].url, "https://api.stripe.com/v1/billing_portal/sessions");
  const form = new URLSearchParams(fetchFn.calls[0].init.body);
  assert.equal(form.get("customer"), "cus_1");
  assert.equal(form.get("return_url"), "https://app/billing");
  const missing = await createPortalSession({ secretKey: "sk_x" }, { fetchFn });
  assert.equal(missing.ok, false);
});

// --- billing: webhook signature ----------------------------------------------------

function stripeHeader(payload, secret, ts = Math.floor(Date.now() / 1000)) {
  const sig = createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

test("verifyStripeSignature accepts valid, rejects tampered/wrong-secret/stale/malformed", async () => {
  const payload = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });
  const secret = "whsec_test";
  assert.equal(await verifyStripeSignature(payload, stripeHeader(payload, secret), secret), true);
  assert.equal(await verifyStripeSignature(payload + " ", stripeHeader(payload, secret), secret), false);
  assert.equal(await verifyStripeSignature(payload, stripeHeader(payload, "whsec_other"), secret), false);
  const stale = Math.floor(Date.now() / 1000) - 3600;
  assert.equal(await verifyStripeSignature(payload, stripeHeader(payload, secret, stale), secret), false);
  assert.equal(await verifyStripeSignature(payload, stripeHeader(payload, secret, stale), secret, 7200), true);
  assert.equal(await verifyStripeSignature(payload, "garbage", secret), false);
  assert.equal(await verifyStripeSignature(payload, "", secret), false);
  assert.equal(await verifyStripeSignature("", stripeHeader(payload, secret), secret), false);
  // Multiple v1 values (key rotation): any match wins.
  const ts = Math.floor(Date.now() / 1000);
  const good = createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex");
  assert.equal(await verifyStripeSignature(payload, `t=${ts},v1=${"0".repeat(64)},v1=${good}`, secret), true);
});

// --- billing: subscriptionFromEvent --------------------------------------------------

test("subscriptionFromEvent handles checkout completion", () => {
  const out = subscriptionFromEvent({
    type: "checkout.session.completed",
    data: { object: {
      client_reference_id: "org_1", customer: "cus_1", subscription: "sub_1",
      metadata: { org_id: "org_1", plan: "growth" },
    } },
  });
  assert.deepEqual(out, {
    org_id: "org_1", plan: "growth", status: "active",
    stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1",
  });
});

test("subscriptionFromEvent handles subscription lifecycle and period end", () => {
  const end = 1893456000; // 2030-01-01T00:00:00Z
  for (const [type, status] of [
    ["customer.subscription.created", "trialing"],
    ["customer.subscription.updated", "past_due"],
    ["customer.subscription.deleted", "canceled"],
  ]) {
    const out = subscriptionFromEvent({
      type,
      data: { object: {
        id: "sub_2", customer: "cus_2", status: type.endsWith("deleted") ? "canceled" : status,
        current_period_end: end, metadata: { org_id: "org_2", plan: "scale" },
      } },
    });
    assert.equal(out.org_id, "org_2");
    assert.equal(out.plan, "scale");
    assert.equal(out.status, status);
    assert.equal(out.stripe_subscription_id, "sub_2");
    assert.equal(out.current_period_end, new Date(end * 1000).toISOString());
  }
  // Newer API shape: period end on items.
  const itemsShape = subscriptionFromEvent({
    type: "customer.subscription.updated",
    data: { object: {
      id: "sub_3", customer: { id: "cus_3" }, status: "active",
      items: { data: [{ current_period_end: end }] },
      metadata: { org_id: "org_3" },
    } },
  });
  assert.equal(itemsShape.stripe_customer_id, "cus_3");
  assert.equal(itemsShape.current_period_end, new Date(end * 1000).toISOString());
  assert.equal(itemsShape.plan, undefined);
});

test("subscriptionFromEvent handles invoice payment failure and ignores the rest", () => {
  const out = subscriptionFromEvent({
    type: "invoice.payment_failed",
    data: { object: {
      customer: "cus_4", subscription: "sub_4",
      subscription_details: { metadata: { org_id: "org_4", plan: "starter" } },
    } },
  });
  assert.deepEqual(out, {
    org_id: "org_4", plan: "starter", status: "past_due",
    stripe_customer_id: "cus_4", stripe_subscription_id: "sub_4",
  });
  assert.equal(subscriptionFromEvent({ type: "charge.succeeded", data: { object: { metadata: { org_id: "o" } } } }), null);
  assert.equal(subscriptionFromEvent({ type: "customer.subscription.updated", data: { object: { id: "s", status: "active" } } }), null);
  assert.equal(subscriptionFromEvent(null), null);
  assert.equal(subscriptionFromEvent({}), null);
});

// --- AI: aiComplete ------------------------------------------------------------------

test("aiComplete uses Workers AI and parses response shapes", async () => {
  const env = fakeAI(async (model, input) => {
    assert.equal(model, DEFAULT_AI_MODEL);
    assert.equal(input.messages[0].role, "system");
    assert.equal(input.messages[1].content, "hi");
    return { response: "hello there" };
  });
  const res = await aiComplete(env, { system: "s", prompt: "hi" });
  assert.deepEqual(res, { ok: true, text: "hello there", provider: "workers_ai", model: DEFAULT_AI_MODEL });

  const nested = await aiComplete(fakeAI(async () => ({ result: { response: "nested" } })), { prompt: "x" });
  assert.equal(nested.text, "nested");
  const choices = await aiComplete(
    fakeAI(async () => ({ choices: [{ message: { content: "choice text" } }] })),
    { prompt: "x" },
  );
  assert.equal(choices.text, "choice text");
});

test("aiComplete falls back through models on error, honors env.AI_MODEL", async () => {
  const tried = [];
  const env = {
    AI_MODEL: "@cf/custom/model",
    AI: { run: async (model) => {
      tried.push(model);
      if (model !== AI_FALLBACK_MODELS[1]) throw new Error("model unavailable");
      return { response: "second wind" };
    } },
  };
  const res = await aiComplete(env, { prompt: "x" });
  assert.equal(res.ok, true);
  assert.equal(res.text, "second wind");
  assert.equal(res.model, AI_FALLBACK_MODELS[1]);
  assert.deepEqual(tried, ["@cf/custom/model", DEFAULT_AI_MODEL, AI_FALLBACK_MODELS[1]]);
});

test("aiComplete prefers OpenAI when a key is provided, falls back to Workers AI", async () => {
  const fetchFn = mockFetch(() => jsonResponse(200, { choices: [{ message: { content: "from openai" } }] }));
  const env = fakeAI(async () => ({ response: "from workers" }));
  const res = await aiComplete(env, { prompt: "x" }, { openaiKey: "sk-openai", fetchFn });
  assert.equal(res.provider, "openai");
  assert.equal(res.text, "from openai");
  assert.equal(fetchFn.calls[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(fetchFn.calls[0].init.headers.Authorization, "Bearer sk-openai");
  assert.equal(JSON.parse(fetchFn.calls[0].init.body).model, "gpt-4o-mini");

  const failingFetch = mockFetch(() => jsonResponse(401, { error: { message: "bad key" } }));
  const fallback = await aiComplete(env, { prompt: "x" }, { openaiKey: "sk-bad", fetchFn: failingFetch });
  assert.equal(fallback.provider, "workers_ai");
  assert.equal(fallback.text, "from workers");
});

test("aiComplete never throws and reports builtin when nothing is available", async () => {
  const res = await aiComplete({}, { prompt: "x" });
  assert.equal(res.ok, false);
  assert.equal(res.provider, "builtin");
  assert.equal(res.text, "");
  const broken = await aiComplete(fakeAI(async () => { throw new Error("down"); }), { prompt: "x" });
  assert.equal(broken.ok, false);
  assert.equal(broken.provider, "builtin");
});

// --- AI: warmup wording & conversations ----------------------------------------------

test("validateWarmupWording rejects self-describing wording, accepts ordinary mail", () => {
  for (const bad of [
    "This is a warmup email",
    "Just warming up the inbox, warm-up time",
    "This is a test message",
    "simulated conversation",
    "automated reply",
    "generated by AI",
    "artificial intelligence wrote this",
    "a diagnostic check",
    "hypothetical scenario",
    "fictional thread",
  ]) {
    assert.equal(validateWarmupWording(bad), false, bad);
  }
  for (const good of [
    "The latest draft looks great, contest results aside",
    "Lunch on Thursday sounds perfect",
    "I attested to the figures in the report",
  ]) {
    assert.equal(validateWarmupWording(good), true, good);
  }
  assert.equal(validateWarmupWording(""), false);
  assert.equal(validateWarmupWording(null), false);
});

test("built-in warmup library: ~8 threads, six turns, all clean", () => {
  assert.ok(BUILTIN_WARMUP_THREADS.length >= 8);
  for (const thread of BUILTIN_WARMUP_THREADS) {
    assert.equal(thread.turns.length, 6, thread.subject);
    assert.equal(validateWarmupWording(thread.subject), true, thread.subject);
    for (const turn of thread.turns) assert.equal(validateWarmupWording(turn), true, turn);
  }
});

test("generateWarmupConversation falls back to builtin without AI", async () => {
  const res = await generateWarmupConversation({}, { topic: "gardening" });
  assert.equal(res.provider, "builtin");
  assert.equal(res.turns.length, 6);
  assert.ok(res.subject);
  assert.ok(res.turns.every((t) => validateWarmupWording(t)));
});

test("generateWarmupConversation uses valid AI output, rejects banned wording", async () => {
  const good = {
    subject: "Weekend plans",
    turns: [
      "Are we still on for Saturday?", "Yes, I booked the court for ten.",
      "Great, I will bring coffee.", "Perfect, see you there.",
      "Do not forget your racket this time.", "Ha, it is already by the door.",
    ],
  };
  const env = fakeAI(async () => ({ response: JSON.stringify(good) }));
  const res = await generateWarmupConversation(env, { topic: "tennis" });
  assert.equal(res.provider, "workers_ai");
  assert.equal(res.subject, "Weekend plans");
  assert.deepEqual(res.turns, good.turns);

  const banned = { subject: "Warmup thread", turns: Array(6).fill("This is a test of the automated system.") };
  const env2 = fakeAI(async () => ({ response: JSON.stringify(banned) }));
  const res2 = await generateWarmupConversation(env2, {});
  assert.equal(res2.provider, "builtin");
  assert.ok(res2.turns.every((t) => validateWarmupWording(t)));

  const env3 = fakeAI(async () => ({ response: "not json at all" }));
  assert.equal((await generateWarmupConversation(env3, {})).provider, "builtin");
});

// --- AI: classifyReply ------------------------------------------------------------------

test("classifyReply deterministic rules: bounce, out of office, unsubscribe", async () => {
  const noAI = {};
  assert.equal((await classifyReply(noAI, {
    subject: "Delivery Status Notification (Failure)",
    body: "mailer-daemon: your message could not be delivered",
  })).classification, "bounce");
  assert.equal((await classifyReply(noAI, {
    subject: "Re: intro", body: "I am out of office until Monday and will reply on my return.",
  })).classification, "out_of_office");
  assert.equal((await classifyReply(noAI, {
    subject: "Re: intro", body: "Please unsubscribe me from this list.",
  })).classification, "unsubscribe");
  // Out-of-office auto-replies with an unsubscribe footer stay out_of_office.
  assert.equal((await classifyReply(noAI, {
    subject: "Automatic reply", body: "I am on vacation this week.\nUnsubscribe",
  })).classification, "out_of_office");
});

test("classifyReply uses AI for interested vs not, keyword fallback without AI", async () => {
  const env = fakeAI(async () => ({ response: "interested" }));
  const aiRes = await classifyReply(env, { subject: "Re: intro", body: "Yes, send over the pricing details." });
  assert.equal(aiRes.classification, "interested");
  assert.equal(aiRes.provider, "workers_ai");
  assert.ok(aiRes.confidence > 0 && aiRes.confidence <= 1);

  assert.equal((await classifyReply({}, { body: "Not interested, thanks." })).classification, "not_interested");
  assert.equal((await classifyReply({}, { body: "Sounds good, let's talk next week." })).classification, "interested");
  const unclassified = await classifyReply({}, { body: "Received, will pass this along internally." });
  assert.equal(unclassified.classification, "unclassified");
});

// --- AI: sequences & subject lines --------------------------------------------------------

test("generateSequence builtin fallback has placeholders and delays", async () => {
  const res = await generateSequence({}, { product: "Pinewell", audience: "agency owners", goal: "a demo", steps: 3 });
  assert.equal(res.provider, "builtin");
  assert.equal(res.steps.length, 3);
  assert.deepEqual(res.steps.map((s) => s.delay_days), [0, 3, 7]);
  for (const step of res.steps) {
    assert.ok(step.subject);
    assert.ok(step.body.includes("{{first_name}}"), step.body);
  }
  assert.ok(res.steps.some((s) => s.body.includes("Pinewell")));
});

test("generateSequence parses AI JSON and normalizes placeholders", async () => {
  const env = fakeAI(async () => ({ response: JSON.stringify({ steps: [
    { subject: "Hello", body: "We help teams grow.", delay_days: 0 },
    { subject: "Bump", body: "Hi {{first_name}}, circling back.", delay_days: 4 },
  ] }) }));
  const res = await generateSequence(env, { product: "X", steps: 2 });
  assert.equal(res.provider, "workers_ai");
  assert.equal(res.steps.length, 2);
  assert.ok(res.steps[0].body.includes("{{first_name}}"));
  assert.equal(res.steps[1].delay_days, 4);
});

test("suggestSubjectLines builtin and AI paths", async () => {
  const builtin = await suggestSubjectLines({}, { context: "invoicing", count: 5 });
  assert.equal(builtin.provider, "builtin");
  assert.equal(builtin.subjects.length, 5);
  assert.ok(builtin.subjects.some((s) => s.includes("invoicing")));

  const env = fakeAI(async () => ({ response: JSON.stringify(["One idea", "Quick question"]) }));
  const ai = await suggestSubjectLines(env, { context: "invoicing", count: 4 });
  assert.equal(ai.provider, "workers_ai");
  assert.equal(ai.subjects.length, 4); // topped up from built-ins
  assert.equal(ai.subjects[0], "One idea");
});

// --- integrations: Slack --------------------------------------------------------------------

const SLACK_URL = "https://hooks.slack.com/services/T000/B000/xyz";

test("notifySlack posts human-readable text per event", async () => {
  const fetchFn = mockFetch(() => jsonResponse(200, {}));
  const res = await notifySlack(SLACK_URL, "reply_received",
    { email: "sam@acme.com", campaign_name: "Q3 push", subject: "Re: intro", snippet: "Tell me more" },
    { fetchFn });
  assert.deepEqual(res, { ok: true, status: 200 });
  const body = JSON.parse(fetchFn.calls[0].init.body);
  assert.match(body.text, /New reply from sam@acme\.com/);
  assert.match(body.text, /Q3 push/);
  assert.match(body.text, /Tell me more/);

  const cases = [
    ["bounce", { email: "x@y.com", reason: "mailbox full" }, /bounced/],
    ["campaign_completed", { campaign_name: "Launch", sent: 500, replies: 12 }, /Campaign completed: Launch/],
    ["warmup_quarantine", { mailbox_email: "a@b.com", reason: "spam complaints" }, /quarantined/],
    ["deal_stage_changed", { title: "Acme deal", from_stage: "Lead", to_stage: "Won" }, /Lead -> Won/],
    ["unsubscribe", { email: "x@y.com" }, /unsubscribed/],
    ["something_else", { foo: "bar" }, /Warmbly event: something_else/],
  ];
  for (const [event, payload, pattern] of cases) {
    const f = mockFetch(() => jsonResponse(200, {}));
    const r = await notifySlack(SLACK_URL, event, payload, { fetchFn: f });
    assert.equal(r.ok, true, event);
    assert.match(JSON.parse(f.calls[0].init.body).text, pattern, event);
  }
});

test("notifySlack validates the webhook URL and reports failures", async () => {
  const fetchFn = mockFetch(() => jsonResponse(200, {}));
  for (const bad of ["https://example.com/hook", "http://hooks.slack.com/services/x", "", null]) {
    const res = await notifySlack(bad, "reply_received", {}, { fetchFn });
    assert.equal(res.ok, false, String(bad));
  }
  assert.equal(fetchFn.calls.length, 0);
  const failing = mockFetch(() => jsonResponse(404, {}));
  const res = await notifySlack(SLACK_URL, "bounce", { email: "x@y.com" }, { fetchFn: failing });
  assert.equal(res.ok, false);
  assert.equal(res.status, 404);
});

// --- integrations: testIntegration --------------------------------------------------------------

test("testIntegration covers every provider", async () => {
  const ok = mockFetch(() => jsonResponse(200, {}));
  assert.equal((await testIntegration("slack", { webhook_url: SLACK_URL }, { fetchFn: ok })).ok, true);
  assert.equal(JSON.parse(ok.calls[0].init.body).text, "Warmbly connection test");

  const hs = mockFetch(() => jsonResponse(200, { results: [] }));
  assert.equal((await testIntegration("hubspot", { token: "pat-1" }, { fetchFn: hs })).ok, true);
  assert.equal(hs.calls[0].url, "https://api.hubapi.com/crm/v3/objects/contacts?limit=1");
  assert.equal(hs.calls[0].init.headers.Authorization, "Bearer pat-1");

  const pd = mockFetch(() => jsonResponse(200, { data: { id: 1 } }));
  assert.equal((await testIntegration("pipedrive", { token: "pd key" }, { fetchFn: pd })).ok, true);
  assert.equal(pd.calls[0].url, "https://api.pipedrive.com/v1/users/me?api_token=pd%20key");

  const oa = mockFetch(() => jsonResponse(200, { data: [] }));
  assert.equal((await testIntegration("openai", { token: "sk-1" }, { fetchFn: oa })).ok, true);
  assert.equal(oa.calls[0].url, "https://api.openai.com/v1/models");

  const st = mockFetch(() => jsonResponse(200, { available: [] }));
  assert.equal((await testIntegration("stripe", { secret_key: "sk_live_x" }, { fetchFn: st })).ok, true);
  assert.equal(st.calls[0].url, "https://api.stripe.com/v1/balance");
  assert.equal(st.calls[0].init.headers.Authorization,
    "Basic " + Buffer.from("sk_live_x:").toString("base64"));
});

test("testIntegration reports missing config, auth failure, unknown provider", async () => {
  const never = mockFetch(() => { throw new Error("should not be called"); });
  assert.equal((await testIntegration("hubspot", {}, { fetchFn: never })).ok, false);
  assert.equal((await testIntegration("slack", { webhook_url: "https://evil.example/x" }, { fetchFn: never })).ok, false);
  assert.equal((await testIntegration("carrier-pigeon", {}, { fetchFn: never })).ok, false);
  assert.equal(never.calls.length, 0);

  const denied = mockFetch(() => jsonResponse(401, { message: "Authentication credentials not found" }));
  const res = await testIntegration("hubspot", { token: "bad" }, { fetchFn: denied });
  assert.equal(res.ok, false);
  assert.match(res.detail, /401/);
  assert.ok(!res.detail.includes("bad") || res.detail.includes("Authentication"));
});

// --- integrations: HubSpot sync -------------------------------------------------------------------

test("syncHubSpot creates new contacts, updates existing, creates deals", async () => {
  const fetchFn = mockFetch((url, init) => {
    if (url.endsWith("/contacts/search")) {
      const { filterGroups } = JSON.parse(init.body);
      const email = filterGroups[0].filters[0].value;
      return jsonResponse(200, email === "old@acme.com" ? { results: [{ id: "42" }] } : { results: [] });
    }
    return jsonResponse(201, { id: "99" });
  });
  const res = await syncHubSpot("pat-1", {
    contacts: [
      { email: "new@acme.com", first_name: "Nia", last_name: "New", company: "Acme", job_title: "VP Sales" },
      { email: "old@acme.com", name: "Ollie Old" },
    ],
    deals: [{ title: "Acme expansion", amount: 12000, pipeline: "default", stage: "qualifiedtobuy" }],
  }, { fetchFn });
  assert.deepEqual(res, { ok: true, contacts_synced: 2, deals_synced: 1, errors: [] });

  const create = fetchFn.calls.find((c) => c.url.endsWith("/objects/contacts") && c.init.method === "POST");
  const props = JSON.parse(create.init.body).properties;
  assert.deepEqual(props, {
    email: "new@acme.com", firstname: "Nia", lastname: "New", company: "Acme", jobtitle: "VP Sales",
  });
  const update = fetchFn.calls.find((c) => c.url.endsWith("/objects/contacts/42"));
  assert.equal(update.init.method, "PATCH");
  assert.equal(JSON.parse(update.init.body).properties.firstname, "Ollie");
  const deal = fetchFn.calls.find((c) => c.url.endsWith("/objects/deals"));
  assert.deepEqual(JSON.parse(deal.init.body).properties, {
    dealname: "Acme expansion", amount: "12000", pipeline: "default", dealstage: "qualifiedtobuy",
  });
  assert.ok(fetchFn.calls.every((c) => c.init.headers.Authorization === "Bearer pat-1"));
});

test("syncHubSpot records per-item errors and caps input at 100", async () => {
  const fetchFn = mockFetch((url) => {
    if (url.endsWith("/contacts/search")) return jsonResponse(200, { results: [] });
    return jsonResponse(400, { message: "Property values were not valid" });
  });
  const res = await syncHubSpot("pat-1", {
    contacts: [{ email: "a@b.com" }, { name: "No Email" }],
    deals: [{ amount: 5 }],
  }, { fetchFn });
  assert.equal(res.ok, false);
  assert.equal(res.contacts_synced, 0);
  assert.equal(res.errors.length, 3);
  assert.match(res.errors[0], /a@b\.com/);
  assert.match(res.errors[1], /missing email/);
  assert.match(res.errors[2], /missing name/);

  const okFetch = mockFetch((url) =>
    url.endsWith("/contacts/search") ? jsonResponse(200, { results: [] }) : jsonResponse(201, { id: "1" }));
  const many = Array.from({ length: 105 }, (_, i) => ({ email: `u${i}@x.com` }));
  const capped = await syncHubSpot("pat-1", { contacts: many }, { fetchFn: okFetch });
  assert.equal(capped.contacts_synced, 100);

  const noToken = await syncHubSpot("", { contacts: [{ email: "a@b.com" }] }, { fetchFn: okFetch });
  assert.equal(noToken.ok, false);
  assert.match(noToken.errors[0], /not configured/);
});

// --- integrations: Pipedrive sync -------------------------------------------------------------------

test("syncPipedrive creates/updates persons and creates deals", async () => {
  const fetchFn = mockFetch((url) => {
    if (url.includes("/persons/search")) {
      return jsonResponse(200, url.includes("old%40acme.com")
        ? { data: { items: [{ item: { id: 7 } }] } }
        : { data: { items: [] } });
    }
    return jsonResponse(201, { data: { id: 1 } });
  });
  const res = await syncPipedrive("pd-token", {
    contacts: [
      { email: "new@acme.com", first_name: "Nia", last_name: "New" },
      { email: "old@acme.com", name: "Ollie Old" },
    ],
    deals: [{ title: "Acme deal", amount: 5000, stage: 3 }],
  }, { fetchFn });
  assert.deepEqual(res, { ok: true, contacts_synced: 2, deals_synced: 1, errors: [] });

  const create = fetchFn.calls.find((c) => c.url.includes("/persons?") && c.init.method === "POST");
  assert.deepEqual(JSON.parse(create.init.body), {
    name: "Nia New", email: [{ value: "new@acme.com", primary: true }],
  });
  const update = fetchFn.calls.find((c) => c.url.includes("/persons/7"));
  assert.equal(update.init.method, "PUT");
  const deal = fetchFn.calls.find((c) => c.url.includes("/deals?"));
  assert.deepEqual(JSON.parse(deal.init.body), {
    title: "Acme deal", value: 5000, currency: "USD", stage_id: 3,
  });
  assert.ok(fetchFn.calls.every((c) => c.url.includes("api_token=pd-token")));
});

test("syncPipedrive records errors instead of throwing", async () => {
  const fetchFn = mockFetch(() => jsonResponse(401, { error: "unauthorized" }));
  const res = await syncPipedrive("bad", {
    contacts: [{ email: "a@b.com" }, {}],
    deals: [{ title: "Deal" }],
  }, { fetchFn });
  assert.equal(res.ok, false);
  assert.equal(res.contacts_synced, 0);
  assert.equal(res.deals_synced, 0);
  assert.equal(res.errors.length, 3);
  assert.match(res.errors[0], /401/);

  const noToken = await syncPipedrive(null, { contacts: [] }, { fetchFn });
  assert.equal(noToken.ok, false);
});

// --- integrations: Zapier payload ----------------------------------------------------------------------

test("zapierPayload stamps the envelope", () => {
  const payload = zapierPayload("reply_received", { email: "a@b.com" });
  assert.equal(payload.event, "reply_received");
  assert.deepEqual(payload.data, { email: "a@b.com" });
  assert.ok(!Number.isNaN(Date.parse(payload.sent_at)));
  assert.deepEqual(zapierPayload("ping").data, {});
});
