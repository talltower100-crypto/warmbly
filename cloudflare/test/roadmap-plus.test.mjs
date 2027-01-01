import test from "node:test";
import assert from "node:assert/strict";
import {
  createRoadmapPlus, reminderState, isReminderDue, channelAvailability,
  planStepExecution, dedicatedIpPosition, mailboxHealthRates,
  aggregateGlobalAnalytics, isFreezeActive, activeFreeze,
  conditionMatches, evaluateConditionalRules,
} from "../src/p0/roadmap-plus.js";

const NOW = new Date("2027-01-01T12:00:00Z");

function fakeDeps(handlers = {}) {
  const calls = { all: [], one: [], run: [] };
  let n = 0;
  const deps = {
    all: async (env, sql, ...binds) => {
      calls.all.push({ sql, binds });
      return handlers.all ? handlers.all(sql, binds) : [];
    },
    one: async (env, sql, ...binds) => {
      calls.one.push({ sql, binds });
      return handlers.one ? handlers.one(sql, binds) : null;
    },
    run: async (env, sql, ...binds) => {
      calls.run.push({ sql, binds });
      return handlers.run ? handlers.run(sql, binds) : { meta: { changes: 1 } };
    },
    uid: () => "id-" + (++n),
    nowISO: () => NOW.toISOString(),
    json: (data, status = 200) => new Response(
      JSON.stringify({ ok: status < 400, data }),
      { status, headers: { "content-type": "application/json" } }),
    bodyJSON: async (req) => { try { return await req.json(); } catch { return {}; } },
    domainOf: (email) => String(email || "").split("@")[1]?.toLowerCase() || "",
  };
  return { deps, calls };
}
const req = (method, path, body) => new Request("https://example.test" + path, {
  method, headers: { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const call = async (mod, method, path, auth, body) => {
  const url = new URL("https://example.test" + path);
  const seg = url.pathname.split("/").filter(Boolean);
  const res = await mod.routes(req(method, path, body), {}, url, seg, auth);
  return { res, body: res ? await res.json() : null };
};
const owner = { org_id: "org1", user_id: "user1", role: "owner" };

test("contract: tables, columns, routes, ui, openapi, cron, hooks", () => {
  const { deps } = fakeDeps();
  const mod = createRoadmapPlus(deps);
  for (const key of ["tables", "columns", "routes", "ui", "openapi", "cron", "hooks"]) {
    assert.ok(key in mod, "missing " + key);
  }
  const ddl = mod.tables.join("\n");
  for (const table of ["mc_plans", "mc_steps", "mc_executions", "dedicated_ip_plans",
    "freeze_windows", "conditional_rules"]) {
    assert.match(ddl, new RegExp("CREATE TABLE IF NOT EXISTS " + table));
  }
  assert.deepEqual(mod.columns.inbox_reminders.map((c) => c[0]),
    ["message_id", "note", "completed_at", "dismissed_at", "notification_sent_at", "notification_id"]);
  for (const id of ["roadmap-reminders", "roadmap-multichannel", "roadmap-conditional-rules",
    "roadmap-freeze-windows", "roadmap-global-analytics", "roadmap-sending-identity"]) {
    assert.ok(mod.ui.includes('registerSection("' + id + '"'), "missing section " + id);
  }
  assert.ok(!mod.ui.includes("—"), "UI must not contain em dashes");
  // The embedded UI script must parse as browser JavaScript.
  new Function(mod.ui.slice("<script>".length, mod.ui.length - "</script>".length));
  assert.ok(mod.ui.includes("overflow-wrap:anywhere"), "UI text must wrap");
  assert.ok(mod.openapi.length >= 30);
  assert.ok(mod.openapi.every((e) => e.method && e.path.startsWith("/api/roadmap-plus/") && e.summary));
  assert.equal(typeof mod.isSendingFrozen, "function");
});

test("reminder due state: due, upcoming, completed, dismissed", () => {
  assert.equal(reminderState({ status: "open", due_at: "2027-01-01T11:00:00Z" }, NOW), "due");
  assert.equal(reminderState({ status: "due", due_at: "2027-01-01T12:00:00Z" }, NOW), "due");
  assert.equal(reminderState({ status: "open", due_at: "2027-01-02T12:00:00Z" }, NOW), "upcoming");
  assert.equal(reminderState({ status: "completed", due_at: "2026-12-31T12:00:00Z" }, NOW), "completed");
  assert.equal(reminderState({ status: "dismissed", due_at: "2026-12-31T12:00:00Z" }, NOW), "dismissed");
  assert.equal(isReminderDue({ status: "open", remind_at: "2027-01-01T00:00:00Z" }, NOW), true);
  assert.equal(isReminderDue({ status: "completed", due_at: "2027-01-01T00:00:00Z" }, NOW), false);
});

test("reminder due list route scopes to org and counts states", async () => {
  const rows = [
    { id: "r1", org_id: "org1", thread_id: "t1", title: "Due one", status: "open", due_at: "2027-01-01T10:00:00Z" },
    { id: "r2", org_id: "org1", thread_id: "t2", title: "Later", status: "open", due_at: "2027-01-03T10:00:00Z" },
    { id: "r3", org_id: "org1", thread_id: "t3", title: "Done", status: "completed", due_at: "2026-12-31T10:00:00Z" },
  ];
  const { deps, calls } = fakeDeps({ all: () => rows });
  const mod = createRoadmapPlus(deps);
  const { res, body } = await call(mod, "GET", "/api/roadmap-plus/reminders?state=due", owner);
  assert.equal(res.status, 200);
  assert.deepEqual(body.data.reminders.map((r) => r.id), ["r1"]);
  assert.deepEqual(body.data.counts, { due: 1, upcoming: 1, completed: 1, dismissed: 0 });
  assert.ok(calls.all[0].sql.includes("org_id=?"));
  assert.deepEqual(calls.all[0].binds, ["org1"]);
});

test("cron surfaces a due reminder into notifications exactly via claim", async () => {
  const due = [{ id: "r1", org_id: "org1", user_id: "user1", thread_id: "t1",
    title: "Call Acme", note: "Ask about renewal", status: "open",
    due_at: "2027-01-01T10:00:00Z", notification_sent_at: null }];
  const { deps, calls } = fakeDeps({
    all: (sql) => (sql.includes("FROM inbox_reminders") ? due : []),
  });
  const mod = createRoadmapPlus(deps);
  await mod.cron({}, NOW.toISOString());
  const insert = calls.run.find((c) => c.sql.includes("INSERT INTO notifications"));
  assert.ok(insert, "notification inserted");
  assert.ok(insert.binds.includes("Reminder due: Call Acme"));
  assert.ok(insert.binds.includes("org1"));
  const claim = calls.run.find((c) => c.sql.includes("notification_sent_at=?"));
  assert.ok(claim && claim.sql.includes("notification_sent_at IS NULL"));
});

test("auth and requireWrite guards", async () => {
  const { deps } = fakeDeps();
  const mod = createRoadmapPlus(deps);
  assert.equal((await call(mod, "GET", "/api/roadmap-plus/reminders", null)).res.status, 401);
  const client = { org_id: "org1", user_id: "u2", role: "client" };
  assert.equal((await call(mod, "POST", "/api/roadmap-plus/freeze-windows", client,
    { name: "x" })).res.status, 403);
  const readKey = { org_id: "org1", user_id: "u3", role: "owner", access_level: "read" };
  assert.equal((await call(mod, "DELETE", "/api/roadmap-plus/reminders/r1", readKey)).res.status, 403);
  assert.equal(await mod.routes(req("GET", "/api/other"), {},
    new URL("https://example.test/api/other"), ["api", "other"], owner), null);
});

test("channel gating: Twilio creds, from number, 10DLC, LinkedIn manual", () => {
  const none = channelAvailability({ connected_mailbox_count: 0, twilio: {} });
  const byChannel = Object.fromEntries(none.map((c) => [c.channel, c]));
  assert.equal(byChannel.email.status, "not_ready");
  assert.equal(byChannel.sms.status, "gated");
  assert.equal(byChannel.call.status, "gated");
  assert.match(byChannel.sms.reason, /your own Twilio/);
  assert.equal(byChannel.linkedin.status, "manual_only");
  assert.equal(byChannel.linkedin.can_automate, false);
  assert.match(byChannel.linkedin.reason, /never automates LinkedIn/);

  const noFrom = channelAvailability({ connected_mailbox_count: 2,
    twilio: { account_sid: "AC1", has_auth_token: true } });
  assert.equal(noFrom.find((c) => c.channel === "email").status, "ready");
  assert.equal(noFrom.find((c) => c.channel === "sms").status, "gated");

  const no10dlc = channelAvailability({ connected_mailbox_count: 1,
    twilio: { configured: true, from_number: "+15550001111", ten_dlc_status: "not_started" } });
  assert.equal(no10dlc.find((c) => c.channel === "sms").status, "ready_with_checks");
  assert.equal(no10dlc.find((c) => c.channel === "call").status, "ready");

  const ready = channelAvailability({ connected_mailbox_count: 1,
    twilio: { configured: true, from_number: "+15550001111", ten_dlc_status: "approved" } });
  assert.equal(ready.find((c) => c.channel === "sms").status, "ready");

  // Simulation never sends: gated stays gated, ready is ready_not_sent,
  // email is simulated, LinkedIn becomes a manual task.
  assert.equal(planStepExecution({ channel: "sms" }, none).status, "gated");
  assert.equal(planStepExecution({ channel: "sms" }, ready).status, "ready_not_sent");
  assert.equal(planStepExecution({ channel: "email" }, ready).status, "simulated");
  assert.equal(planStepExecution({ channel: "linkedin" }, ready).status, "manual_task");
  assert.match(planStepExecution({ channel: "email" }, ready).detail, /No email was sent/);
});

test("dedicated IP honesty: no fake claim, outside infra and paid IPs named", () => {
  const pos = dedicatedIpPosition();
  assert.equal(pos.dedicated_sending_ips_available, false);
  assert.match(pos.headline, /not available/);
  assert.match(pos.explanation, /outside mail infrastructure/);
  assert.match(pos.explanation, /rented IP addresses/);
  assert.match(pos.explanation, /paid for/);
  assert.match(pos.explanation, /will not claim otherwise/);
  assert.ok(pos.what_is_real_today.some((x) => /tracking domains/i.test(x)));
  assert.ok(pos.what_is_real_today.some((x) => /isolation/i.test(x)));
  assert.ok(pos.scoped_plan_components.length >= 4);
  assert.ok(pos.scoped_plan_components.every((c) => c.estimated_monthly_cost === null && c.cost_note));
  const allText = JSON.stringify(pos);
  assert.ok(!/dedicated (sending )?ips? (are|is) (included|available|active)/i.test(allText.replace("are not available", "")));
  assert.deepEqual(mailboxHealthRates({ sends_total: 200, bounces: 4, spam_reports: 1, health_score: 88 }),
    { sends_total: 200, bounces: 4, spam_reports: 1, bounce_rate_pct: 2,
      complaint_rate_pct: 0.5, health_score: 88 });
});

test("freeze active check: workspace, campaign scope, end exclusive, auto-resume", async () => {
  const ws = { id: "f1", scope: "workspace", enabled: 1,
    starts_at: "2026-12-24T00:00:00Z", ends_at: "2027-01-02T00:00:00Z" };
  const camp = { id: "f2", scope: "campaign", campaign_id: "c1", enabled: 1,
    starts_at: "2026-12-24T00:00:00Z", ends_at: "2027-01-05T00:00:00Z" };
  assert.equal(isFreezeActive(ws, NOW), true);
  assert.equal(isFreezeActive(ws, new Date("2027-01-02T00:00:00Z")), false, "resumes at ends_at");
  assert.equal(isFreezeActive({ ...ws, enabled: 0 }, NOW), false);
  assert.equal(isFreezeActive(camp, NOW, "c2"), false);
  assert.equal(isFreezeActive(camp, NOW, "c1"), true);
  assert.equal(isFreezeActive(camp, NOW, null), false);
  const active = activeFreeze([ws, camp], NOW, "c1");
  assert.equal(active.frozen, true);
  assert.equal(active.resume_at, "2027-01-05T00:00:00.000Z", "resume after the longest window");
  assert.equal(activeFreeze([ws], new Date("2027-01-03T00:00:00Z")).frozen, false);

  const { deps } = fakeDeps({ all: () => [ws, camp] });
  const mod = createRoadmapPlus(deps);
  const check = await mod.isSendingFrozen({}, "org1", "c1", NOW.toISOString());
  assert.equal(check.frozen, true);
  assert.equal(check.resume_at, "2027-01-05T00:00:00.000Z");
  assert.equal(check.windows.length, 2);
});

test("conditional evaluation: opened, clicked, replied, no-reply, pending, priority", () => {
  const rules = [
    { id: "a", name: "Clicked, send variant", condition_type: "clicked", wait_days: 0,
      action: "send_variant", variant_label: "Variant B", priority: 10, enabled: 1 },
    { id: "b", name: "No reply, subsequence", condition_type: "no_reply", wait_days: 3,
      action: "move_to_subsequence", subsequence_campaign_id: "c9", priority: 20, enabled: 1 },
    { id: "c", name: "Replied, stop", condition_type: "replied", wait_days: 0,
      action: "stop", priority: 5, enabled: 1 },
  ];
  let d = evaluateConditionalRules(rules, { clicked: true, days_since_last_send: 1 }, NOW);
  assert.equal(d.action, "send_variant");
  assert.equal(d.variant_label, "Variant B");

  d = evaluateConditionalRules(rules, { replied: true, clicked: true, days_since_last_send: 1 }, NOW);
  assert.equal(d.action, "stop", "lower priority number wins");

  d = evaluateConditionalRules(rules, { opened: true, days_since_last_send: 4 }, NOW);
  assert.equal(d.action, "move_to_subsequence");
  assert.equal(d.subsequence_campaign_id, "c9");

  d = evaluateConditionalRules(rules, { days_since_last_send: 1 }, NOW);
  assert.equal(d.action, "wait");
  assert.equal(d.pending, true);

  d = evaluateConditionalRules(rules, { replied: false, clicked: false, days_since_last_send: 9 }, NOW);
  assert.equal(d.action, "move_to_subsequence");

  assert.equal(conditionMatches({ condition_type: "opened", wait_days: 2 },
    { open_count: 3, days_since_last_send: 3 }, NOW).matched, true);
  assert.equal(conditionMatches({ condition_type: "not_opened", wait_days: 2 },
    { open_count: 0, days_since_last_send: 3 }, NOW).matched, true);
  assert.equal(conditionMatches({ condition_type: "not_clicked", wait_days: 2 },
    { click_count: 1, days_since_last_send: 3 }, NOW).matched, false);
  assert.equal(conditionMatches({ condition_type: "no_reply", wait_days: 3 },
    { reply_count: 1, days_since_last_send: 9 }, NOW).matched, false);
  const off = evaluateConditionalRules(
    [{ ...rules[0], enabled: 0 }], { clicked: true, days_since_last_send: 1 }, NOW);
  assert.equal(off.action, "continue");
});

test("conditional simulate route with inline rules sends nothing", async () => {
  const { deps, calls } = fakeDeps();
  const mod = createRoadmapPlus(deps);
  const { res, body } = await call(mod, "POST", "/api/roadmap-plus/conditional-rules/simulate", owner, {
    rules: [{ id: "a", name: "No reply", condition_type: "no_reply", wait_days: 3,
      action: "send_variant", variant_label: "B", priority: 1, enabled: 1 }],
    lead_state: { days_since_last_send: 5 },
  });
  assert.equal(res.status, 200);
  assert.equal(body.data.decision.action, "send_variant");
  assert.match(body.data.note, /No message was sent/);
  assert.equal(calls.run.length, 0);
});

test("analytics aggregation across workspaces with unique opens and bounce dedupe", () => {
  const out = aggregateGlobalAnalytics({
    workspaces: [{ id: "w1", name: "Alpha" }, { id: "w2", name: "Beta" }],
    campaigns: [
      { id: "c1", org_id: "w1", name: "Alpha Q1", status: "active" },
      { id: "c2", org_id: "w2", name: "Beta Q1", status: "active" },
    ],
    sends: [
      { id: "s1", org_id: "w1", campaign_id: "c1", status: "sent" },
      { id: "s2", org_id: "w1", campaign_id: "c1", status: "sent" },
      { id: "s3", org_id: "w1", campaign_id: "c1", status: "bounced" },
      { id: "s4", org_id: "w2", campaign_id: "c2", status: "delivered" },
      { id: "s5", org_id: "w2", campaign_id: "c2", status: "queued" },
    ],
    events: [
      { org_id: "w1", campaign_id: "c1", contact_id: "p1", event_type: "open" },
      { org_id: "w1", campaign_id: "c1", contact_id: "p1", event_type: "open" },
      { org_id: "w1", campaign_id: "c1", contact_id: "p2", event_type: "click" },
      { org_id: "w1", campaign_id: "c1", send_id: "s3", event_type: "bounce" },
      { org_id: "w2", campaign_id: "c2", contact_id: "p3", event_type: "open" },
    ],
    inbox: [
      { org_id: "w1", campaign_id: "c1", direction: "inbound", classification: "interested" },
      { org_id: "w1", campaign_id: "c1", direction: "inbound", classification: "not_interested" },
      { org_id: "w2", campaign_id: "c2", direction: "outbound", classification: "interested" },
    ],
  });
  assert.equal(out.workspace_count, 2);
  assert.equal(out.totals.sent, 3);
  assert.equal(out.totals.opens, 3);
  assert.equal(out.totals.unique_opens, 2);
  assert.equal(out.totals.unique_clicks, 1);
  assert.equal(out.totals.bounces, 1, "bounced send plus its event counts once");
  assert.equal(out.totals.replies, 2);
  assert.equal(out.totals.positive_replies, 1);
  const alpha = out.per_workspace.find((w) => w.workspace_id === "w1");
  assert.equal(alpha.sent, 2);
  assert.equal(alpha.campaign_count, 1);
  assert.equal(alpha.open_rate_pct, 50);
  assert.equal(out.per_campaign[0].campaign_id, "c1");
});

test("global analytics route only queries accessible workspaces", async () => {
  const { deps, calls } = fakeDeps({
    all: (sql) => {
      if (sql.includes("workspace_memberships")) return [{ org_id: "org2", role: "admin", name: "Beta" }];
      if (sql.includes("FROM organizations WHERE agency_org_id")) return [];
      if (sql.includes("workspace_group_members")) return [];
      if (sql.includes("FROM campaigns")) return [{ id: "c1", org_id: "org1", name: "Alpha Q1", status: "active" }];
      if (sql.includes("FROM scheduled_sends")) return [{ id: "s1", org_id: "org1", campaign_id: "c1", status: "sent" }];
      if (sql.includes("FROM tracking_events")) return [];
      if (sql.includes("FROM inbox_messages")) return [];
      return [];
    },
    one: (sql) => (sql.includes("FROM organizations WHERE id=?") ? { name: "Alpha" } : null),
  });
  const mod = createRoadmapPlus(deps);
  const { res, body } = await call(mod, "GET", "/api/roadmap-plus/global-analytics?days=30", owner);
  assert.equal(res.status, 200);
  assert.equal(body.data.workspace_count, 2);
  assert.equal(body.data.totals.sent, 1);
  assert.equal(body.data.scope, "all_accessible_workspaces");
  const sendsQuery = calls.all.find((c) => c.sql.includes("FROM scheduled_sends"));
  assert.ok(sendsQuery.binds.includes("org1") && sendsQuery.binds.includes("org2"));
  assert.ok(!sendsQuery.binds.includes("org-other"));
});
