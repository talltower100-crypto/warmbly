// Warmbly Cloudflare QA — runs against a deployed Worker.
// Usage: WARMBLY_URL=https://warmbly.talltower100.workers.dev \
//        WARMBLY_EMAIL=you@example.com WARMBLY_PASSWORD=... node scripts/qa.mjs
const BASE = (process.env.WARMBLY_URL || "https://warmbly.talltower100.workers.dev").replace(/\/$/, "");
const EMAIL = process.env.WARMBLY_EMAIL || "";
const PASSWORD = process.env.WARMBLY_PASSWORD || "";
const suffix = Date.now().toString(36);
let passed = 0, failed = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { passed++; console.log("  PASS " + name); }
  else { failed++; failures.push(name + (detail ? " — " + detail : "")); console.log("  FAIL " + name + (detail ? " — " + detail : "")); }
}
let token = "";
async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json", ...(opts.token !== undefined ? (opts.token ? { Authorization: "Bearer " + opts.token } : {}) : token ? { Authorization: "Bearer " + token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    redirect: opts.redirect || "follow",
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, headers: res.headers, json: data, data: data && data.data };
}
const created = { mailboxes: [], contacts: [], lists: [], suppressions: [], campaigns: [], pools: [], participants: [], deals: [], tasks: [], automations: [], apiKeys: [], webhooks: [] };

async function main() {
  console.log("Warmbly QA against " + BASE);
  // Health + auth
  const health = await api("/health", { token: "" });
  check("health endpoint", health.status === 200 && health.data && health.data.status === "ok", "status " + health.status);
  check("health reports simulated transport", health.data && health.data.transport === "simulated");
  if (!EMAIL || !PASSWORD) { check("WARMBLY_EMAIL/WARMBLY_PASSWORD provided", false, "set both env vars"); return finish(); }
  const badLogin = await api("/api/auth/login", { method: "POST", token: "", body: { email: EMAIL, password: "wrong-password-" + suffix } });
  check("login rejects bad password", badLogin.status === 401, "status " + badLogin.status);
  const login = await api("/api/auth/login", { method: "POST", token: "", body: { email: EMAIL, password: PASSWORD } });
  check("login succeeds", login.status === 200 && !!login.data?.token, "status " + login.status);
  token = login.data?.token || "";
  const me = await api("/api/auth/me");
  check("auth/me returns the user", me.status === 200 && me.data?.email === EMAIL.toLowerCase());
  const system = await api("/api/system");
  check("system endpoint reports bindings", system.status === 200 && system.data?.bindings?.database === true && system.data?.transport === "simulated");
  const overview = await api("/api/stats/overview");
  check("stats overview has counts, rates, 14-day series", overview.status === 200 && overview.data?.counts && overview.data?.rates && overview.data?.series?.length === 14);
  const campaignStats = await api("/api/stats/campaigns");
  check("stats campaigns returns array", campaignStats.status === 200 && Array.isArray(campaignStats.data));

  // Mailbox CRUD + credential write-only
  const mb = await api("/api/mailboxes", { method: "POST", body: { email: `qa-${suffix}@qa-one.example.com`, display_name: "QA Sender", provider: "smtp", daily_cap: 25, spacing_minutes: 10, warmup_enabled: true, credential: "qa-secret-" + suffix } });
  check("mailbox create", mb.status === 201 && !!mb.data?.id, "status " + mb.status + " " + JSON.stringify(mb.json));
  if (mb.data?.id) created.mailboxes.push(mb.data.id);
  check("mailbox credential never returned", mb.data && !("credential" in mb.data) && !("credential_encrypted" in mb.data) && !JSON.stringify(mb.json).includes("qa-secret-" + suffix));
  check("mailbox has_credentials true", mb.data?.has_credentials === true);
  const mbGet = await api("/api/mailboxes/" + mb.data.id);
  check("mailbox get hides credential", mbGet.status === 200 && mbGet.data?.has_credentials === true && !JSON.stringify(mbGet.json).includes("qa-secret-"));
  const mb2 = await api("/api/mailboxes", { method: "POST", body: { email: `qa-${suffix}@qa-two.example.org`, display_name: "QA Partner", provider: "gmail", daily_cap: 25, spacing_minutes: 10, warmup_enabled: true } });
  check("second mailbox create (no credential)", mb2.status === 201 && mb2.data?.has_credentials === false);
  if (mb2.data?.id) created.mailboxes.push(mb2.data.id);

  // List + contacts + import + suppression
  const list = await api("/api/lists", { method: "POST", body: { name: "QA List " + suffix, description: "QA" } });
  check("list create", list.status === 201 && !!list.data?.id);
  if (list.data?.id) created.lists.push(list.data.id);
  const contact = await api("/api/contacts", { method: "POST", body: { email: `qa-contact-${suffix}@example.com`, first_name: "Quinn", last_name: "Tester", company: "QA Co", list_id: list.data.id } });
  check("contact create", contact.status === 201 && !!contact.data?.id);
  if (contact.data?.id) created.contacts.push(contact.data.id);
  const importRows = [1, 2, 3, 4].map((i) => ({ email: `qa-import-${suffix}-${i}@example.com`, first_name: "Import" + i, company: "QA Co" }));
  const imp = await api("/api/contacts/import", { method: "POST", body: { contacts: importRows, list_id: list.data.id } });
  check("contact bulk import", imp.status === 200 && imp.data?.imported === 4, JSON.stringify(imp.data));
  (imp.data?.contact_ids || []).forEach((id) => created.contacts.push(id));
  const listContacts = await api("/api/lists/" + list.data.id + "/contacts");
  check("list membership includes imported contacts", listContacts.status === 200 && listContacts.data?.length === 5, "got " + listContacts.data?.length);
  const sup = await api("/api/suppressions", { method: "POST", body: { email: `qa-suppressed-${suffix}@example.com`, reason: "manual" } });
  check("suppression create", sup.status === 201 && !!sup.data?.id);
  if (sup.data?.id) created.suppressions.push(sup.data.id);

  // Campaign create + steps + launch (cap respected) + pause
  const campaign = await api("/api/campaigns", { method: "POST", body: { name: "QA Campaign " + suffix, list_id: list.data.id, daily_cap: 2, spacing_minutes: 10, mailbox_ids: [mb.data.id, mb2.data.id] } });
  check("campaign create", campaign.status === 201 && !!campaign.data?.id);
  if (campaign.data?.id) created.campaigns.push(campaign.data.id);
  const step1 = await api(`/api/campaigns/${campaign.data.id}/steps`, { method: "POST", body: { subject: "Hello from QA", body: "Hi {{first_name}}, this is a QA sequence step." } });
  check("campaign step 1 create", step1.status === 201 && step1.data?.step_order === 1);
  const step2 = await api(`/api/campaigns/${campaign.data.id}/steps`, { method: "POST", body: { subject: "Following up", body: "Just floating this up.", delay_days: 3 } });
  check("campaign step 2 create", step2.status === 201 && step2.data?.step_order === 2);
  const launch = await api(`/api/campaigns/${campaign.data.id}/launch`, { method: "POST", body: {} });
  check("campaign launch schedules sends", launch.status === 200 && launch.data?.scheduled === 5, JSON.stringify(launch.data));
  const sends = await api(`/api/campaigns/${campaign.data.id}/sends`);
  check("scheduled sends exist", sends.status === 200 && sends.data?.length === 5, "got " + sends.data?.length);
  const todayStr = new Date().toISOString().slice(0, 10);
  const perMailboxToday = {};
  for (const s of sends.data || []) {
    if (String(s.scheduled_at).slice(0, 10) === todayStr && ["queued", "simulated_sent"].includes(s.status)) perMailboxToday[s.mailbox_id] = (perMailboxToday[s.mailbox_id] || 0) + 1;
  }
  check("launch respects per-mailbox daily cap (2)", Object.values(perMailboxToday).every((n) => n <= 2), JSON.stringify(perMailboxToday));
  const pause = await api(`/api/campaigns/${campaign.data.id}/pause`, { method: "POST", body: {} });
  check("campaign pause", pause.status === 200 && pause.data?.status === "paused");

  // Warmup pool / participants / run / verify
  const pool = await api("/api/warmup/pools", { method: "POST", body: { name: "QA Pool " + suffix, pool_type: "regular" } });
  check("warmup pool create", pool.status === 201 && !!pool.data?.id);
  if (pool.data?.id) created.pools.push(pool.data.id);
  const joined = new Date(Date.now() - 5 * 86400000).toISOString();
  const p1 = await api("/api/warmup/participants", { method: "POST", body: { pool_id: pool.data.id, mailbox_id: mb.data.id, joined_at: joined } });
  check("warmup participant create with ramp 15 after 5 days", p1.status === 201 && p1.data?.ramp_today === 15, JSON.stringify(p1.data));
  if (p1.data?.id) created.participants.push(p1.data.id);
  const p2 = await api("/api/warmup/participants", { method: "POST", body: { pool_id: pool.data.id, mailbox_id: mb2.data.id, joined_at: joined } });
  check("warmup second participant", p2.status === 201);
  if (p2.data?.id) created.participants.push(p2.data.id);
  const runRes = await api("/api/warmup/run", { method: "POST", body: { pool_id: pool.data.id } });
  const poolTasks = (runRes.data?.tasks || []).filter((t) => t.pool_id === pool.data.id);
  check("warmup run generates tasks", runRes.status === 200 && runRes.data?.created > 0 && poolTasks.length > 0, JSON.stringify(runRes.data?.created));
  check("warmup partner is never self", poolTasks.every((t) => t.from_mailbox_id !== t.to_mailbox_id));
  check("warmup tasks are queued_simulated", poolTasks.every((t) => t.status === "queued_simulated"));
  const goodToken = poolTasks[0]?.token;
  const verifyGood = await api("/api/warmup/verify", { method: "POST", body: { token: goodToken } });
  check("warmup token verifies", verifyGood.status === 200 && verifyGood.data?.valid === true);
  const verifyBad = await api("/api/warmup/verify", { method: "POST", body: { token: (goodToken || "x") + "tampered" } });
  check("warmup tampered token rejected", verifyBad.status === 200 && verifyBad.data?.valid === false);
  const warmupStats = await api("/api/warmup/stats");
  check("warmup stats", warmupStats.status === 200 && typeof warmupStats.data?.tasks_today === "number");
  const report = await api("/api/warmup/report", { method: "POST", body: { mailbox_id: mb2.data.id, type: "spam" } });
  check("warmup spam report increments without quarantine at 1", report.status === 200 && report.data?.mailbox?.spam_reports >= 1 && report.data?.quarantined === false);

  // Inbox list + classify + reply
  const inbox = await api("/api/inbox");
  check("inbox list", inbox.status === 200 && Array.isArray(inbox.data) && inbox.data.length > 0);
  const firstMsg = (inbox.data || []).find((m) => m.direction === "inbound");
  if (firstMsg) {
    const classify = await api("/api/inbox/" + firstMsg.id, { method: "PATCH", body: { classification: firstMsg.classification, is_read: true } });
    check("inbox classify/read patch", classify.status === 200 && classify.data?.is_read === 1);
  } else check("inbox has an inbound message to classify", false);

  // CRM pipeline / deal / task
  const pipelines = await api("/api/crm/pipelines");
  check("crm pipelines with stages", pipelines.status === 200 && pipelines.data?.length > 0 && pipelines.data[0].stages?.length > 0);
  const pipe = pipelines.data[0];
  const deal = await api("/api/crm/deals", { method: "POST", body: { title: "QA Deal " + suffix, company: "QA Co", pipeline_id: pipe.id, stage_id: pipe.stages[0].id, value_cents: 123400 } });
  check("crm deal create", deal.status === 201 && !!deal.data?.id);
  if (deal.data?.id) created.deals.push(deal.data.id);
  const dealMove = await api("/api/crm/deals/" + deal.data.id, { method: "PATCH", body: { stage_id: pipe.stages[1].id } });
  check("crm deal stage move", dealMove.status === 200 && dealMove.data?.stage_id === pipe.stages[1].id);
  const task = await api("/api/crm/tasks", { method: "POST", body: { title: "QA Task " + suffix, priority: "high", deal_id: deal.data.id } });
  check("crm task create", task.status === 201 && !!task.data?.id);
  if (task.data?.id) created.tasks.push(task.data.id);

  // Automation
  const automation = await api("/api/automations", { method: "POST", body: { name: "QA Automation " + suffix, trigger_type: "reply_classified", trigger_classification: "interested", action_type: "create_task", action_config: { title: "QA follow-up", due_in_hours: 2 } } });
  check("automation create", automation.status === 201 && !!automation.data?.id);
  if (automation.data?.id) created.automations.push(automation.data.id);

  // API key create + use
  const key = await api("/api/api-keys", { method: "POST", body: { name: "QA key " + suffix } });
  check("api key create returns key once", key.status === 201 && typeof key.data?.key === "string" && key.data.key.startsWith("wmb_"));
  if (key.data?.id) created.apiKeys.push(key.data.id);
  const keyUse = await api("/api/stats/overview", { token: key.data?.key || "" });
  check("api key authenticates", keyUse.status === 200 && !!keyUse.data?.counts);
  const keyList = await api("/api/api-keys");
  check("api key list shows prefix only", keyList.status === 200 && !JSON.stringify(keyList.json).includes(key.data?.key || "___none___"));

  // Webhook create + test delivery recorded
  const hook = await api("/api/webhooks", { method: "POST", body: { name: "QA Hook " + suffix, url: "https://example.com/warmbly-qa-" + suffix, event_type: "reply_classified" } });
  check("webhook create", hook.status === 201 && !!hook.data?.id);
  if (hook.data?.id) created.webhooks.push(hook.data.id);
  const hookTest = await api(`/api/webhooks/${hook.data.id}/test`, { method: "POST", body: {} });
  check("webhook test delivery attempted", hookTest.status === 200 && !!hookTest.data?.delivery?.id, JSON.stringify(hookTest.data));
  const deliveries = await api(`/api/webhooks/${hook.data.id}/deliveries`);
  check("webhook delivery recorded", deliveries.status === 200 && deliveries.data?.length >= 1);

  // Tracking pixel / click / unsubscribe
  const trackToken = (sends.data || [])[0]?.tracking_token;
  check("scheduled send has tracking token", !!trackToken);
  if (trackToken) {
    const pixel = await fetch(BASE + "/t/o/" + trackToken);
    check("tracking pixel is a GIF", pixel.status === 200 && (pixel.headers.get("content-type") || "").includes("image/gif"));
    const click = await fetch(BASE + "/t/c/" + trackToken + "?u=" + encodeURIComponent("https://example.com/landing"), { redirect: "manual" });
    check("tracking click redirects", click.status === 302 && (click.headers.get("location") || "").includes("example.com/landing"), "status " + click.status);
    const unsub = await fetch(BASE + "/u/" + trackToken);
    const unsubText = await unsub.text();
    check("unsubscribe page confirms", unsub.status === 200 && /unsubscribed/i.test(unsubText));
    const supList = await api("/api/suppressions");
    const sendEmail = (sends.data || [])[0]?.to_email;
    check("unsubscribe adds suppression", (supList.data || []).some((s) => s.email === sendEmail), "looking for " + sendEmail);
  }

  // Dashboard HTML
  const home = await fetch(BASE + "/");
  const homeText = await home.text();
  check("dashboard served at /", home.status === 200 && homeText.includes("Warmbly") && homeText.includes("Simulated transport"));
  check("dashboard has no dev labeling", !/demo account|sample data|test data/i.test(homeText));

  await cleanup();
  finish();
}
async function cleanup() {
  const del = async (path) => { try { await api(path, { method: "DELETE" }); } catch {} };
  for (const id of created.webhooks) await del("/api/webhooks/" + id);
  for (const id of created.apiKeys) await del("/api/api-keys/" + id);
  for (const id of created.automations) await del("/api/automations/" + id);
  for (const id of created.tasks) await del("/api/crm/tasks/" + id);
  for (const id of created.deals) await del("/api/crm/deals/" + id);
  for (const id of created.campaigns) await del("/api/campaigns/" + id);
  for (const id of created.participants) await del("/api/warmup/participants/" + id);
  for (const id of created.pools) await del("/api/warmup/pools/" + id);
  for (const id of created.suppressions) await del("/api/suppressions/" + id);
  for (const id of created.contacts) await del("/api/contacts/" + id);
  for (const id of created.lists) await del("/api/lists/" + id);
  for (const id of created.mailboxes) await del("/api/mailboxes/" + id);
  console.log("Cleanup done.");
}
function finish() {
  console.log("\nQA: " + passed + " passed, " + failed + " failed");
  if (failures.length) { console.log("Failures:"); failures.forEach((f) => console.log("  - " + f)); }
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("QA crashed:", e); failed++; finish(); });
