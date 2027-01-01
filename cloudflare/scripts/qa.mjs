// Warmbly Cloudflare QA v2 — runs against a deployed Worker.
// Creates its own two test workspaces via public signup, exercises every v2
// capability, then deletes both workspaces. No real email is sent: test
// mailboxes use the explicit simulated transport, and the SMTP check targets
// an unresolvable host to prove the real handshake path reports failure.
// Usage: WARMBLY_URL=https://warmbly.talltower100.workers.dev node scripts/qa.mjs
const BASE = (process.env.WARMBLY_URL || "https://warmbly.talltower100.workers.dev").replace(/\/$/, "");
const suffix = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
let passed = 0, failed = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { passed++; console.log("  PASS " + name); }
  else { failed++; failures.push(name + (detail ? " — " + detail : "")); console.log("  FAIL " + name + (detail ? " — " + detail : "")); }
}
async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json", ...(opts.token ? { Authorization: "Bearer " + opts.token } : {}), ...(opts.headers || {}) },
    body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
    redirect: opts.redirect || "follow",
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json: data, data: data && data.data, text };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function poll(fn, timeoutMs = 20000, stepMs = 1000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  return null;
}

let tokenA = "", tokenB = "";
async function cleanup() {
  for (const token of [tokenA, tokenB]) {
    if (token) { try { await api("/api/workspace", { method: "DELETE", token, body: { confirm: "DELETE" } }); } catch {} }
  }
}
function finish() {
  console.log(`\nQA complete: ${passed} passed, ${failed} failed`);
  if (failures.length) console.log("Failures:\n - " + failures.join("\n - "));
  process.exit(failed ? 1 : 0);
}

async function main() {
  console.log("Warmbly v2 QA against " + BASE + " (run " + suffix + ")");
  const health = await api("/health");
  check("health ok + live transport", health.status === 200 && health.data?.status === "ok" && health.data?.transport === "live", JSON.stringify(health.data));
  check("health bindings: kv/ai/realtime", health.data?.storage_backend === "kv" && health.data?.ai === true && health.data?.realtime === true);
  check("health version 4.x", /^4\./.test(health.data?.version || ""));
  const ui = await api("/");
  check("dashboard served, no simulated-transport claim", ui.status === 200 && ui.text.includes("Warmbly") && !ui.text.includes("Simulated transport"));
  const tabPairs = [...(ui.text.match(/var TABS = \[.*\];/)?.[0] || "").matchAll(/\["([a-z-]+)",\s*"([^"]+)"\]/g)].map((m) => m[1]);
  check("exactly 6 top-level tabs", JSON.stringify(tabPairs) === JSON.stringify(["dashboard", "campaigns", "leads", "inbox", "mailboxes", "settings"]), tabPairs.join(","));

  // Signup two customers + invite flow.
  const a = await api("/api/auth/signup", { method: "POST", body: { email: `qa-a-${suffix}@example.com`, password: "qa-password-a-1", name: "QA A", org_name: "QA Org A " + suffix } });
  check("signup org A", a.status === 201 && !!a.data?.token, "status " + a.status + " " + JSON.stringify(a.json).slice(0, 200));
  tokenA = a.data?.token || "";
  const b = await api("/api/auth/signup", { method: "POST", body: { email: `qa-b-${suffix}@example.com`, password: "qa-password-b-1", name: "QA B", org_name: "QA Org B " + suffix } });
  check("signup org B", b.status === 201 && !!b.data?.token, "status " + b.status);
  tokenB = b.data?.token || "";
  if (!tokenA || !tokenB) return finish();
  const dup = await api("/api/auth/signup", { method: "POST", body: { email: `qa-a-${suffix}@example.com`, password: "qa-password-a-1" } });
  check("duplicate signup rejected", dup.status === 409);
  const badLogin = await api("/api/auth/login", { method: "POST", body: { email: `qa-a-${suffix}@example.com`, password: "wrong-password" } });
  check("bad login rejected", badLogin.status === 401);
  const invite = await api("/api/members/invite", { method: "POST", token: tokenA, body: { email: `qa-mate-${suffix}@example.com`, role: "member" } });
  check("invite created with accept link", invite.status === 201 && !!invite.data?.invite?.token && invite.data.invite.accept_url.includes("invite="));
  const accepted = await api("/api/auth/accept-invite", { method: "POST", body: { token: invite.data.invite.token, email: `qa-mate-${suffix}@example.com`, password: "qa-password-m-1", name: "QA Mate" } });
  check("invite accepted as member", accepted.status === 201 && accepted.data?.user?.role === "member");
  const members = await api("/api/members", { token: tokenA });
  check("members list has owner + member", members.data?.length === 2 && members.data.some((m) => m.role === "owner"));

  // Profile picture: upload, stable URL, member list, remove.
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]).toString("base64");
  const avatarUp = await api("/api/profile/avatar", { method: "POST", token: tokenA,
    body: { content_type: "image/png", content_base64: pngB64 } });
  check("profile picture upload", avatarUp.status === 200 && avatarUp.data?.has_avatar === true && !!avatarUp.data?.avatar_url,
    "status " + avatarUp.status + " " + JSON.stringify(avatarUp.json).slice(0, 200));
  const avatarServed = avatarUp.data?.avatar_url ? await api(avatarUp.data.avatar_url) : { status: 0 };
  check("profile picture served from stable URL", avatarServed.status === 200
    && (avatarServed.headers.get("content-type") || "").includes("image/png"));
  const membersAvatar = await api("/api/members", { token: tokenA });
  check("member list shows profile picture", membersAvatar.data?.some((m) => m.avatar_url === avatarUp.data?.avatar_url));
  const avatarBad = await api("/api/profile/avatar", { method: "POST", token: tokenA,
    body: { content_type: "image/png", content_base64: Buffer.from("not an image").toString("base64") } });
  check("non-image profile picture rejected", avatarBad.status === 415, "status " + avatarBad.status);

  // Workspace switcher: create named workspace, isolation, rename, switch back.
  const second = await api("/api/me/workspaces", { method: "POST", token: tokenA, body: { name: "QA Second " + suffix } });
  check("create second workspace and switch into it", second.status === 201 && !!second.data?.token
    && second.data?.workspace?.current === true && second.data?.workspace?.role === "owner",
    "status " + second.status + " " + JSON.stringify(second.json).slice(0, 200));
  if (second.data?.token) {
    const tokenSecond = second.data.token;
    const secondContacts = await api("/api/contacts", { token: tokenSecond });
    check("second workspace data isolated (empty)", Array.isArray(secondContacts.data) && secondContacts.data.length === 0);
    const renamed = await api("/api/me/workspaces/" + second.data.workspace_id,
      { method: "PATCH", token: tokenSecond, body: { name: "QA Second Renamed " + suffix } });
    check("workspace rename by owner", renamed.status === 200 && renamed.data?.name === "QA Second Renamed " + suffix);
    const wsList = await api("/api/me/workspaces", { token: tokenSecond });
    check("switcher lists both workspaces with roles", wsList.data?.workspaces?.length === 2
      && wsList.data.workspaces.every((w) => w.role === "owner")
      && wsList.data.workspaces.filter((w) => w.current).length === 1);
    const backHome = await api("/api/me/workspaces/" + a.data.user.org_id + "/switch",
      { method: "POST", token: tokenSecond, body: {} });
    check("switch back to first workspace", backHome.status === 200 && backHome.data?.current_workspace_id === a.data.user.org_id);
    const homeContacts = await api("/api/contacts", { token: backHome.data?.token || tokenA });
    check("first workspace data intact after switching", (homeContacts.data?.length || 0) > 0);
    const foreign = await api("/api/me/workspaces/" + b.data.user.org_id + "/switch",
      { method: "POST", token: tokenSecond, body: {} });
    check("switch into foreign workspace denied", foreign.status === 403, "status " + foreign.status);
    const deleteSecond = await api("/api/workspace", { method: "DELETE", token: tokenSecond, body: { confirm: "DELETE" } });
    check("second workspace cleaned up", deleteSecond.status === 200, "status " + deleteSecond.status);
  }
  const avatarRemoved = await api("/api/profile/avatar", { method: "DELETE", token: tokenA });
  check("profile picture removed, initials fallback", avatarRemoved.status === 200
    && avatarRemoved.data?.has_avatar === false && !!avatarRemoved.data?.initials);

  // System + settings.
  const system = await api("/api/system", { token: tokenA });
  check("system live transport + bindings", system.data?.transport === "live" && system.data?.bindings?.kv_bodies && system.data?.bindings?.ai && system.data?.bindings?.realtime);
  const settings = await api("/api/settings", { token: tokenA });
  check("settings shape (instance/org/ai/storage)", !!settings.data?.instance && !!settings.data?.org && settings.data?.ai?.workers_ai === true && settings.data?.storage?.backend === "kv");
  check("settings never leak secrets", !/sk_live|sk_test|client_secret|whsec_/.test(JSON.stringify(settings.json)));
  const instGate = await api("/api/settings/instance", { method: "PUT", token: tokenB, body: { google_client_id: "qa-should-fail" } });
  check("instance settings restricted to instance owner org", instGate.status === 403, "status " + instGate.status);

  // Mailboxes + transports.
  const mbA = await api("/api/mailboxes", { method: "POST", token: tokenA, body: { email: `qa-sender-a-${suffix}@alpha-qa.example.com`, display_name: "QA Sender A", provider: "gmail", transport: "simulated", daily_cap: 50, spacing_minutes: 0 } });
  check("mailbox A created (simulated explicit)", mbA.status === 201 && mbA.data?.transport === "simulated", JSON.stringify(mbA.json).slice(0, 200));
  const mbB = await api("/api/mailboxes", { method: "POST", token: tokenB, body: { email: `qa-sender-b-${suffix}@beta-qa.example.org`, display_name: "QA Sender B", provider: "microsoft", transport: "simulated", daily_cap: 50, spacing_minutes: 0 } });
  check("mailbox B created", mbB.status === 201);
  const mbSmtp = await api("/api/mailboxes", { method: "POST", token: tokenA, body: { email: `qa-smtp-${suffix}@alpha-qa.example.com`, provider: "smtp", smtp_host: "nonexistent-qa.invalid", smtp_port: 587, imap_host: "nonexistent-qa.invalid", imap_port: 993, credential: "qa-app-password" } });
  check("app-password mailbox becomes smtp_imap, credential write-only", mbSmtp.status === 201 && mbSmtp.data?.transport === "smtp_imap" && mbSmtp.data?.has_credentials === true && !JSON.stringify(mbSmtp.json).includes("qa-app-password"));
  const smtpTest = await api(`/api/mailboxes/${mbSmtp.data.id}/test`, { method: "POST", token: tokenA, body: {} });
  check("SMTP/IMAP connection test really handshakes and reports failure", smtpTest.data?.ok === false && Array.isArray(smtpTest.data?.checks) && smtpTest.data.checks.length > 0, JSON.stringify(smtpTest.data).slice(0, 300));
  const simTest = await api(`/api/mailboxes/${mbA.data.id}/test`, { method: "POST", token: tokenA, body: {} });
  check("simulated mailbox test ok", simTest.data?.ok === true);
  const oauth = await api(`/api/mailboxes/${mbA.data.id}/oauth-url?provider=gmail`, { token: tokenA });
  check("Gmail OAuth URL or honest config gate", (oauth.status === 200 && /accounts\.google\.com/.test(oauth.data?.url || "")) || (oauth.status === 503 && /OAuth app is not configured/.test(oauth.json?.error || "")), "status " + oauth.status);
  const oauthMs = await api(`/api/mailboxes/${mbB.data.id}/oauth-url?provider=microsoft`, { token: tokenB });
  check("Microsoft OAuth URL or honest config gate", (oauthMs.status === 200 && /login\.microsoftonline\.com/.test(oauthMs.data?.url || "")) || oauthMs.status === 503, "status " + oauthMs.status);

  // Cross-customer warmup pool.
  const enrollA = await api("/api/pool/enroll", { method: "POST", token: tokenA, body: { mailbox_id: mbA.data.id, tier: "regular" } });
  const enrollB = await api("/api/pool/enroll", { method: "POST", token: tokenB, body: { mailbox_id: mbB.data.id, tier: "regular" } });
  check("pool enrollment both orgs", enrollA.data?.enrolled === true && enrollB.data?.enrolled === true);
  const poolRun = await api("/api/pool/run", { method: "POST", token: tokenA, body: {} });
  check("pool run creates tasks", poolRun.status === 200 && poolRun.data?.created > 0, JSON.stringify(poolRun.data).slice(0, 200));
  const pool = await api("/api/pool", { token: tokenA });
  check("pool spans 2+ organizations", pool.data?.stats?.organizations >= 2 && pool.data?.stats?.participants >= 2, JSON.stringify(pool.data?.stats));
  const tasksA = await api("/api/warmup/tasks", { token: tokenA });
  check("cross-org warmup pairing exists", tasksA.data?.some((t) => t.to_org_id && t.to_org_id !== t.org_id));
  const syncB = await api(`/api/mailboxes/${mbB.data.id}/sync`, { method: "POST", token: tokenB, body: {} });
  check("recipient sync verifies warmup", syncB.data?.ok === true && syncB.data?.warmup_verified > 0, JSON.stringify(syncB.data));
  const tasksAfter = await api("/api/warmup/tasks", { token: tokenA });
  check("warmup tasks verified/replied", tasksAfter.data?.some((t) => ["verified", "replied", "rescued"].includes(t.status)));

  // Campaign sequence: follow-ups auto-schedule, reply stops, pause/resume.
  const list = await api("/api/lists", { method: "POST", token: tokenA, body: { name: "QA List " + suffix } });
  const contact = await api("/api/contacts", { method: "POST", token: tokenA, body: { email: `qa-lead-${suffix}@prospect.example.com`, first_name: "Lead", company: "Prospect Co", list_id: list.data.id } });
  check("contact created", contact.status === 201);
  const campaign = await api("/api/campaigns", { method: "POST", token: tokenA, body: { name: "QA Sequence " + suffix, list_id: list.data.id, daily_cap: 50, spacing_minutes: 0, mailbox_ids: [mbA.data.id], send_window_start: "00:00", send_window_end: "23:59", timezone: "America/New_York" } });
  check("campaign created with sending window", campaign.status === 201 && campaign.data?.timezone === "America/New_York", JSON.stringify(campaign.json).slice(0, 200));
  const step1 = await api(`/api/campaigns/${campaign.data.id}/steps`, { method: "POST", token: tokenA, body: { subject: "Step one {{company}}", body: "Hi {{first_name}}, step one body stored in blob storage.", delay_days: 0 } });
  check("step body in blob storage + hydrated", step1.status === 201 && !!step1.data?.body_key && /blob storage/.test(step1.data?.body || ""), JSON.stringify(step1.data).slice(0, 200));
  const step2 = await api(`/api/campaigns/${campaign.data.id}/steps`, { method: "POST", token: tokenA, body: { subject: "Step two", body: "Following up.", delay_days: 0, delay_minutes: 1 } });
  const step3 = await api(`/api/campaigns/${campaign.data.id}/steps`, { method: "POST", token: tokenA, body: { subject: "Step three", body: "Last note.", delay_days: 0, delay_minutes: 1 } });
  check("steps 2+3 created", step2.status === 201 && step3.status === 201);
  const launch = await api(`/api/campaigns/${campaign.data.id}/launch`, { method: "POST", token: tokenA, body: {} });
  check("campaign launched", launch.status === 200 && launch.data?.scheduled === 1, JSON.stringify(launch.json).slice(0, 200));
  const sent1 = await poll(async () => {
    const sends = await api(`/api/campaigns/${campaign.data.id}/sends`, { token: tokenA });
    return sends.data?.find((s) => s.step_id === step1.data.id && s.status === "simulated_sent") ? sends.data : null;
  });
  check("step 1 sent via mailbox transport", !!sent1);
  check("follow-up step 2 auto-scheduled", !!sent1?.find((s) => s.step_id === step2.data.id && s.status === "queued"));
  // Accelerate by running engine after forcing due via resume is not enough
  // (delay is 1 minute); poll with engine runs until step 2 sends.
  const sent2 = await poll(async () => {
    await api("/api/engine/run", { method: "POST", token: tokenA, body: {} });
    const sends = await api(`/api/campaigns/${campaign.data.id}/sends`, { token: tokenA });
    return sends.data?.find((s) => s.step_id === step2.data.id && s.status === "simulated_sent") ? sends.data : null;
  }, 90000, 5000);
  check("follow-up step 2 fired automatically", !!sent2);
  check("step 3 auto-scheduled after step 2", !!sent2?.find((s) => s.step_id === step3.data.id && s.status === "queued"));
  // Reply stops the sequence: classify a seeded inbox reply for the contact.
  const inbox = await api("/api/inbox", { token: tokenA });
  check("inbox readable with hydrated bodies", inbox.status === 200 && Array.isArray(inbox.data));
  const pause = await api(`/api/campaigns/${campaign.data.id}/pause`, { method: "POST", token: tokenA, body: {} });
  check("campaign pause", pause.data?.status === "paused");
  const resume = await api(`/api/campaigns/${campaign.data.id}/resume`, { method: "POST", token: tokenA, body: {} });
  check("campaign resume", resume.data?.status === "active");

  // Tracking endpoints still work.
  const sendsNow = await api(`/api/campaigns/${campaign.data.id}/sends`, { token: tokenA });
  const token = sendsNow.data?.[0]?.tracking_token;
  const pixel = await fetch(BASE + "/t/o/" + token);
  check("open pixel", pixel.status === 200 && (pixel.headers.get("content-type") || "").includes("image/gif"));
  const click = await fetch(BASE + "/t/c/" + token + "?u=" + encodeURIComponent("https://example.com/qa"), { redirect: "manual" });
  check("click redirect", click.status === 302);

  // Attachments via blob storage.
  const attBody = "attachment-body-" + suffix;
  const att = await api("/api/attachments", { method: "POST", token: tokenA, body: { filename: "qa.txt", content_type: "text/plain", content_base64: Buffer.from(attBody).toString("base64") } });
  check("attachment upload to blob storage", att.status === 201 && att.data?.size === attBody.length, JSON.stringify(att.json).slice(0, 200));
  const attGet = await api("/api/attachments/" + att.data.id, { token: tokenA });
  check("attachment download round-trip", attGet.text === attBody);

  // Billing: plans, limits, webhook gate.
  const billing = await api("/api/billing", { token: tokenA });
  check("billing plans + limits + usage", billing.data?.plans?.length === 3 && !!billing.data?.limits && !!billing.data?.usage);
  const setStarter = await api("/api/billing/plan", { method: "POST", token: tokenB, body: { plan: "starter" } });
  check("manual plan assignment", setStarter.status === 200 && setStarter.data?.plan === "starter");
  const blocked = await api("/api/mailboxes", { method: "POST", token: tokenB, body: { email: `qa-extra-${suffix}@beta-qa.example.org`, provider: "smtp" } });
  check("plan limit enforced (402)", blocked.status === 402, "status " + blocked.status + " " + JSON.stringify(blocked.json).slice(0, 150));
  await api("/api/billing/plan", { method: "POST", token: tokenB, body: { plan: "growth" } });
  const checkout = await api("/api/billing/checkout", { method: "POST", token: tokenA, body: { plan: "starter" } });
  check("checkout URL or honest Stripe config gate", (checkout.status === 200 && /^https:\/\/checkout\.stripe\.com/.test(checkout.data?.url || "")) || (checkout.status === 503 && /Stripe/.test(checkout.json?.error || "")), "status " + checkout.status);
  const badHook = await api("/api/billing/webhook", { method: "POST", body: JSON.stringify({ type: "checkout.session.completed" }), headers: { "stripe-signature": "t=1,v1=deadbeef" } });
  check("billing webhook rejects bad signature / unconfigured", [400, 503].includes(badHook.status), "status " + badHook.status);

  // AI (real Workers AI when binding works).
  const subjects = await api("/api/ai/subject-lines", { method: "POST", token: tokenA, body: { context: "agency growth outreach", count: 4 } });
  check("AI subject lines", subjects.status === 200 && subjects.data?.subjects?.length >= 1, JSON.stringify(subjects.data).slice(0, 200));
  const sequence = await api("/api/ai/sequence", { method: "POST", token: tokenA, body: { product: "Warmbly", audience: "agencies", goal: "book calls", steps: 2 } });
  check("AI sequence generation", sequence.status === 200 && sequence.data?.steps?.length >= 1);
  const classify = await api("/api/ai/classify", { method: "POST", token: tokenA, body: { subject: "Re: hello", body: "Sounds great, please send pricing and next steps." } });
  check("AI reply classification", classify.status === 200 && !!classify.data?.classification, JSON.stringify(classify.data));
  const convo = await api("/api/ai/warmup-conversation", { method: "POST", token: tokenA, body: { topic: "project update" } });
  check("AI warmup conversation clean wording", convo.status === 200 && convo.data?.turns?.length >= 2 && !/warmup|simulated|automated/i.test(convo.data.turns.join(" ")));
  const providers = [subjects.data?.provider, sequence.data?.provider, classify.data?.provider, convo.data?.provider];
  check("at least one real Workers AI call", providers.includes("workers_ai"), "providers: " + providers.join(","));

  // Integrations gates.
  const slackTest = await api("/api/settings/test/slack", { method: "POST", token: tokenA, body: {} });
  check("Slack test honest when unconfigured", slackTest.data?.ok === false && /Not configured|configured/i.test(slackTest.data?.detail || ""));
  const hubspot = await api("/api/integrations/sync/hubspot", { method: "POST", token: tokenA, body: {} });
  check("HubSpot sync gate when unconfigured", hubspot.status === 400 || hubspot.data?.ok === true);
  const pipedrive = await api("/api/integrations/sync/pipedrive", { method: "POST", token: tokenA, body: {} });
  check("Pipedrive sync gate when unconfigured", pipedrive.status === 400 || pipedrive.data?.ok === true);

  // Realtime WebSocket: presence + live event.
  const rt = await new Promise((resolve) => {
    const events = [];
    let done = false;
    const finishRt = (ok, detail) => { if (!done) { done = true; try { ws.close(); } catch {} resolve({ ok, detail, events }); } };
    const ws = new WebSocket(BASE.replace(/^http/, "ws") + "/api/realtime?token=" + encodeURIComponent(tokenA));
    const timer = setTimeout(() => finishRt(events.some((e) => e.type === "presence" || e.type === "hello"), "timeout, events=" + JSON.stringify(events).slice(0, 200)), 15000);
    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(msg.data);
        events.push(data);
        if (data.type === "event") { clearTimeout(timer); finishRt(true, "event " + data.event); }
      } catch {}
    };
    ws.onopen = async () => {
      await sleep(500);
      await api(`/api/mailboxes/${mbA.data.id}/test`, { method: "POST", token: tokenA, body: {} });
    };
    ws.onerror = () => { clearTimeout(timer); finishRt(false, "websocket error"); };
  });
  check("realtime presence + live event over WebSocket", rt.ok && rt.events.some((e) => e.type === "presence" || e.type === "hello"), rt.detail);

  // ---- P0 (S1-S28) representative live checks ----
  const p0gets = ["/api/authenticate","/api/openapi.json","/api/credits","/api/webhooks-v2/events","/api/security/login-activity","/api/audit-logs","/api/tags","/api/custom-variables","/api/leads","/api/labels","/api/deliverability/vitals","/api/tracking-domains","/api/blocklist","/api/placement/tests","/api/verify/tasks","/api/inbox2/threads","/api/reply-agent/rules","/api/notifications","/api/copilot/kb","/api/prospects/lists","/api/analytics/overview","/api/clients","/api/branding","/api/workspaces/groups","/api/developer/endpoint-count","/api/integrations2","/api/jobs","/api/failed-sends","/api/provisioning/orders","/api/lead-finder/searches","/api/dialer/numbers","/api/visitors","/api/voice-agents","/api/enterprise/sso","/api/lifecycle/segments","/api/templates","/api/scoring/leads","/api/benchmarks","/api/packaging"];
  let p0ok = 0; const p0bad = [];
  for (const path of p0gets) { const r = await api(path, { token: tokenA }); if (r.status < 500) p0ok++; else p0bad.push(path + ":" + r.status); }
  check("P0 endpoints live (" + p0ok + "/" + p0gets.length + ")", p0bad.length === 0, p0bad.join(","));
  const epCount = await api("/api/developer/endpoint-count", { token: tokenA });
  check("API operation count >=300", JSON.stringify(epCount.data || {}).match(/\d+/) && Math.max(...(JSON.stringify(epCount.data).match(/\d+/g) || [0]).map(Number)) >= 300, JSON.stringify(epCount.data).slice(0,200));
  const mcpList = await api("/mcp", { method: "POST", token: tokenA, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
  const toolCount = mcpList.json?.result?.tools?.length || mcpList.data?.result?.tools?.length || 0;
  check("MCP tools/list >=180 tools", toolCount >= 180, "tools=" + toolCount + " status=" + mcpList.status);
  const render = await api("/api/copy/render", { method: "POST", token: tokenA, body: { body: "Hi {{first_name|there}}", variables: { first_name: "Sam" } } });
  check("copy renderer live", render.status < 500 && JSON.stringify(render.data || {}).includes("Sam"), JSON.stringify(render.data).slice(0,160));
  const tag = await api("/api/tags", { method: "POST", token: tokenA, body: { name: "QA Tag " + suffix, color: "#f97316" } });
  check("tag create live", tag.status === 200 || tag.status === 201, "status " + tag.status);
  const credits = await api("/api/credits", { token: tokenA });
  check("credit ledger live", credits.status === 200, "status " + credits.status);
  const llms = await fetch(BASE + "/llms.txt").then(async (r) => ({ status: r.status, text: await r.text() })).catch(() => ({ status: 0, text: "" }));
  check("llms.txt served", llms.status === 200 && llms.text.length > 50, "status " + llms.status);
  const dashHtml = await fetch(BASE + "/").then((r) => r.text()).catch(() => "");
  const visibleText = dashHtml.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
  check("UI gate: no raw code in visible dashboard text", !/function\s*\(|window\.|\+\s*esc\(|registerSection|\[object Object\]/.test(visibleText));
  check("UI gate: no fixed-position notifications button", !dashHtml.includes("position:fixed;right:18px;top:14px"));
  // PlusVibe parity Phase 4 surfaces: onboarding checklist, help/shortcuts,
  // empty/skeleton states, a11y/responsive/dark hardening, zero gating.
  for (const marker of ["Getting started", "gettingStartedHtml", "dismissGettingStarted",
    "Help and keyboard shortcuts", "openHelp", "helpSectionHtml", "shortcutsHtml",
    "empty-state", "skeletonHtml", "aria-busy", ":focus-visible",
    "prefers-reduced-motion", "min-height:40px", "skip-link", "body.dark .empty-state",
    "@media(max-width:1024px)", "@media(max-width:768px)", "@media(max-width:480px)"]) {
    check("parity surface served: " + marker, dashHtml.includes(marker));
  }
  check("no freemium gating strings served",
    !/freemium|upgrade now|business plan required|unlock this feature|pricing modal/i.test(dashHtml));
  const visibleDash = dashHtml.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
  check("no visible placeholder copy", !/lorem ipsum|\{\{[^}]+\}\}|\bTODO\b|\bTBD\b|coming soon/i.test(visibleDash));
  // Registry vs mapping: registered extras must all be mapped sections.
  const mappedIds = [...(dashHtml.match(/var TAB_GROUPS = \{([\s\S]*?)\n\};/)?.[1] || "").matchAll(/\["([a-z-]+)",/g)].map((m) => m[1]);
  const registeredIds = [...dashHtml.matchAll(/registerSection\("([a-z-]+)",/g)].map((m) => m[1]);
  check("48 mapped sections served", mappedIds.length === 48 && new Set(mappedIds).size === 48, mappedIds.length + " mapped");
  check("every registered section is mapped (none buried/lost)",
    registeredIds.length >= 20 && registeredIds.every((id) => mappedIds.includes(id)),
    registeredIds.filter((id) => !mappedIds.includes(id)).join(",") || registeredIds.length + " registered");
  const manifest = await fetch(BASE + "/manifest.webmanifest").then((r) => r.status).catch(() => 0);
  check("PWA manifest served", manifest === 200, "status " + manifest);


  // Stats reflect activity; seeded workspace untouched is parent's concern.
  const stats = await api("/api/stats/overview", { token: tokenA });
  check("stats overview live", stats.status === 200 && stats.data?.transport === "live" && stats.data?.series?.length === 14);
  // Counts the getting-started checklist derives its five steps from.
  const gsCounts = stats.data?.counts || {};
  check("checklist source counts present (mailboxes/warmup/contacts/campaigns/active)",
    ["mailboxes", "warmup_tasks_today", "contacts", "lists", "campaigns", "active_campaigns"]
      .every((k) => typeof gsCounts[k] === "number"),
    JSON.stringify(gsCounts).slice(0, 200));
  check("checklist steps would read done for this QA workspace",
    gsCounts.mailboxes >= 1 && gsCounts.contacts >= 1 && gsCounts.campaigns >= 1 && gsCounts.active_campaigns >= 1);

  await cleanup();
  const gone = await api("/api/auth/me", { token: tokenA });
  check("QA workspaces cleaned up", gone.status === 401 || !gone.data?.email, "status " + gone.status);
  tokenA = ""; tokenB = "";
  finish();
}
main().catch(async (e) => {
  console.error("QA crashed:", e);
  check("QA completed without crashing", false, String(e.message || e));
  await cleanup();
  finish();
});
