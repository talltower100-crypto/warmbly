import test from "node:test";
import assert from "node:assert/strict";
import { UI_HTML } from "../src/ui.js";

// Every API path the coordinator contract allows the UI to reference.
// ":id" / ":provider" match one dynamic segment. A referenced literal that
// ends at a segment boundary (because the id is concatenated in JS) is
// accepted when it is a prefix of a contract path.
const CONTRACT_PATHS = [
  "/api/auth/login",
  "/api/auth/signup",
  "/api/auth/accept-invite",
  "/api/auth/me",
  "/api/auth/change-password",
  "/api/system",
  "/api/stats/overview",
  "/api/stats/campaigns",
  "/api/mailboxes",
  "/api/mailboxes/:id",
  "/api/mailboxes/:id/test",
  "/api/mailboxes/:id/sync",
  "/api/mailboxes/:id/oauth-url",
  "/api/mailboxes/:id/disconnect",
  "/api/campaigns",
  "/api/campaigns/:id",
  "/api/campaigns/:id/steps",
  "/api/campaigns/:id/steps/:id",
  "/api/campaigns/:id/mailboxes",
  "/api/campaigns/:id/launch",
  "/api/campaigns/:id/pause",
  "/api/campaigns/:id/resume",
  "/api/campaigns/:id/sends",
  "/api/contacts",
  "/api/contacts/:id",
  "/api/contacts/import",
  "/api/lists",
  "/api/lists/:id",
  "/api/lists/:id/contacts",
  "/api/suppressions",
  "/api/suppressions/:id",
  "/api/warmup/pools",
  "/api/warmup/pools/:id",
  "/api/warmup/participants",
  "/api/warmup/participants/:id",
  "/api/warmup/run",
  "/api/warmup/tasks",
  "/api/warmup/stats",
  "/api/warmup/verify",
  "/api/warmup/report",
  "/api/pool",
  "/api/pool/enroll",
  "/api/pool/unenroll",
  "/api/pool/run",
  "/api/inbox",
  "/api/inbox/:id",
  "/api/inbox/:id/reply",
  "/api/crm/pipelines",
  "/api/crm/deals",
  "/api/crm/deals/:id",
  "/api/crm/tasks",
  "/api/crm/tasks/:id",
  "/api/automations",
  "/api/automations/:id",
  "/api/api-keys",
  "/api/api-keys/:id",
  "/api/webhooks",
  "/api/webhooks/:id",
  "/api/webhooks/:id/test",
  "/api/webhooks/:id/deliveries",
  "/api/members",
  "/api/members/invites",
  "/api/members/invite",
  "/api/members/:id",
  "/api/settings",
  "/api/settings/instance",
  "/api/settings/org",
  "/api/settings/test/:provider",
  "/api/integrations/sync/:provider",
  "/api/billing",
  "/api/billing/checkout",
  "/api/billing/portal",
  "/api/ai/warmup-conversation",
  "/api/ai/classify",
  "/api/ai/sequence",
  "/api/ai/subject-lines",
  "/api/attachments",
  "/api/realtime",
  // Phase 3 settings/agency/developer surfaces (existing p0 APIs).
  "/api/api-keys/:id/revoke",
  "/api/notifications/preferences",
  "/api/notifications/push/test",
  "/api/workspaces",
  "/api/workspaces/usage",
  "/api/workspaces/provision",
  "/api/workspaces/:id",
  "/api/profile",
  "/api/profile/avatar",
  "/api/me/workspaces",
  "/api/me/workspaces/:id",
  "/api/me/workspaces/:id/switch",
  "/api/agency/switcher",
  "/api/blocklist",
  "/api/blocklist/:id",
  "/api/blocklist/check",
  "/api/blocklist/import",
  "/api/blocklist/settings",
  "/api/tags",
  "/api/tags/:id",
  "/api/tags/:id/merge",
  "/api/custom-variables",
  "/api/custom-variables/:id",
  "/api/labels",
  "/api/labels/:id",
  "/api/labels/settings",
  "/api/tracking-domains",
  "/api/tracking-domains/:id",
  "/api/tracking-domains/:id/verify",
  "/api/deliverability/esp-rules",
  "/api/deliverability/esp-rules/:id",
  "/api/deliverability/domain-caps",
  "/api/deliverability/domain-caps/:id",
  "/api/developer/connected-agents",
  "/api/developer/connected-agents/:id",
  "/api/developer/mcp-tools",
  "/api/developer/endpoint-count",
  "/api/openapi.json",
  "/api/jobs",
  "/api/integrations2",
  "/api/integrations2/:provider",
  "/api/integrations2/:provider/test",
  "/api/integrations2/:provider/sync",
  "/api/webhooks-v2",
  "/api/webhooks-v2/summary",
  "/api/webhooks-v2/events",
  "/api/webhooks-v2/deliveries",
  "/api/webhooks-v2/:id",
  "/api/webhooks-v2/:id/test",
  "/api/webhooks-v2/:id/deliveries",
  "/api/webhooks-v2/:id/rotate-secret",
  "/api/webhooks-v2/deliveries/:id/replay",
  "/api/clients",
  "/api/clients/:id",
  "/api/clients/:id/invite",
  "/api/clients/:id/permissions",
  "/api/clients/:id/campaigns",
  "/api/branding",
  "/api/branding/verify",
  "/api/provisioning/orders",
  "/api/provisioning/status",
  "/api/provisioning/domains/search",
  "/api/provisioning/orders/:id/purchase",
  "/api/provisioning/orders/:id/cancel",
  "/api/provisioning/orders/:id/dns/plan",
  "/api/provisioning/orders/:id/dns/apply",
  "/api/provisioning/orders/:id/mailboxes",
  "/api/mailboxes/import-csv",
  "/api/mailboxes/import-retry",
  "/api/mailboxes/oauth-queue",
  "/api/mailboxes/oauth-queue/:id/start",
  "/api/mailboxes/oauth-queue/:id/skip",
  "/api/mailboxes/oauth-queue/:id/retry",
  "/api/mailboxes/oauth-queue/:id/fail",
  "/api/mailboxes/oauth-admin-consent-url",
];

function contractRegex(path) {
  const escaped = path
    .split("/")
    .map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return new RegExp("^" + escaped + "$");
}

function isContractPath(referenced) {
  const clean = referenced.split("?")[0];
  if (CONTRACT_PATHS.some((p) => contractRegex(p).test(clean))) return true;
  // Concatenated dynamic segment: literal ends with "/" and is a prefix of a
  // contract path up to a dynamic segment, e.g. "/api/mailboxes/" + id.
  if (clean.endsWith("/")) {
    return CONTRACT_PATHS.some((p) => {
      const dyn = p.indexOf("/:");
      return dyn >= 0 && p.slice(0, dyn + 1) === clean;
    });
  }
  // Literal that stops right before a concatenated suffix segment, e.g.
  // "/api/settings/test/" is covered above; "/api/inbox" + filter is exact.
  return false;
}

test("exports a complete self-contained HTML document", () => {
  assert.equal(typeof UI_HTML, "string");
  assert.match(UI_HTML, /^<!doctype html>/i);
  assert.match(UI_HTML, /<title>Warmbly/);
  assert.ok(UI_HTML.includes('id="app"'));
  assert.ok(UI_HTML.includes('id="modal-root"'));
  assert.ok(UI_HTML.includes('id="toast-root"'));
  // No external assets or CDN.
  assert.doesNotMatch(UI_HTML, /<script[^>]+src=/i);
  assert.doesNotMatch(UI_HTML, /<link[^>]+href=/i);
  assert.doesNotMatch(UI_HTML, /<img[^>]+src="https?:/i);
});

test("embedded script is syntactically valid", () => {
  const match = UI_HTML.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match, "script block exists");
  // Parse only; do not execute (it touches localStorage/document).
  assert.doesNotThrow(() => new Function(match[1]));
  assert.ok(match[1].length > 10000, "script is substantial");
});

test("preserves v1 sections, theme, and helpers", () => {
  for (const section of [
    "Dashboard", "Campaigns", "Contacts", "Mailboxes", "Warmup",
    "Inbox", "CRM", "Automations", "Deliverability", "Settings",
  ]) {
    assert.ok(UI_HTML.includes(section), "section " + section);
  }
  // Orange/cream theme and sidebar layout from v1.
  assert.ok(UI_HTML.includes("#ea580c"));
  assert.ok(UI_HTML.includes("#faf7f4"));
  assert.ok(UI_HTML.includes(".sidebar"));
  assert.ok(UI_HTML.includes("warmbly_token"));
  assert.ok(UI_HTML.includes("function openForm"));
  assert.ok(UI_HTML.includes("function api("));
  assert.ok(UI_HTML.includes("function esc("));
  // Words are never clipped or split mid-word; badges/buttons do not wrap.
  assert.ok(UI_HTML.includes("word-break:normal"));
  assert.ok(UI_HTML.includes("white-space:nowrap"));
});

test("removes simulated-transport claims and browser dialogs", () => {
  assert.ok(!UI_HTML.includes("Simulated transport"));
  assert.ok(!UI_HTML.includes("simulated transport"));
  assert.ok(!UI_HTML.includes("simulated_sent"));
  assert.ok(!UI_HTML.includes("alert("));
  assert.ok(!UI_HTML.includes("window.confirm"));
  assert.ok(!UI_HTML.includes("demo account"));
});

test("auth: sign in, signup, accept invite, connected toast", () => {
  assert.ok(UI_HTML.includes("Sign in"));
  assert.ok(UI_HTML.includes("Create workspace"));
  assert.ok(UI_HTML.includes("/api/auth/signup"));
  assert.ok(UI_HTML.includes("org_name"));
  assert.ok(UI_HTML.includes("/api/auth/accept-invite"));
  assert.ok(UI_HTML.includes("Accept invitation"));
  assert.ok(UI_HTML.includes('params.get("invite")'));
  assert.ok(UI_HTML.includes('params.get("connected")'));
  assert.ok(UI_HTML.includes("Mailbox connected"));
  assert.ok(UI_HTML.includes("/api/auth/change-password"));
});

test("sidebar transport badge and realtime presence", () => {
  assert.ok(UI_HTML.includes("Live transport"));
  assert.ok(UI_HTML.includes("Connect a mailbox"));
  assert.ok(UI_HTML.includes("presence"));
  assert.ok(UI_HTML.includes("online"));
  assert.ok(UI_HTML.includes("/api/realtime?token="));
  assert.ok(UI_HTML.includes("wss://"));
  assert.ok(UI_HTML.includes('JSON.stringify({ type: "ping" })'));
  assert.ok(UI_HTML.includes("25000"));
  // Reconnect with backoff and polling only as fallback.
  assert.ok(UI_HTML.includes("scheduleReconnect"));
  assert.ok(UI_HTML.includes("Math.pow(2"));
  assert.ok(UI_HTML.includes("startPollingFallback"));
  for (const eventName of [
    "inbox_message", "campaign_send", "tracking_open", "tracking_click",
    "reply", "warmup_activity", "deal_changed", "task_changed", "mailbox_health",
  ]) {
    assert.ok(UI_HTML.includes(eventName), "realtime event " + eventName);
  }
  assert.ok(UI_HTML.includes("function toast("));
});

test("mailboxes: transports, OAuth, test, sync, disconnect, pool", () => {
  for (const marker of [
    "gmail_api", "microsoft_graph", "smtp_imap",
    "Connect with Google", "Connect with Microsoft",
    "oauth-url?provider=", "Test connection", "Sync now", "Disconnect",
    "smtp_host", "smtp_port", "imap_host", "imap_port", "username",
    "app password", "last_test_at", "last_synced_at", "last_error",
    "pool_enrolled", "pool_tier", "Join global pool", "Leave pool",
    "/api/pool/enroll", "/api/pool/unenroll",
  ]) {
    assert.ok(UI_HTML.includes(marker), "mailbox marker " + marker);
  }
});

test("warmup global pool plus v1 pools and participants", () => {
  for (const marker of [
    "Global warmup pool", "Run pool now", "/api/pool/run",
    "participants", "organizations", "tasks_today", "verified_today",
    "/api/warmup/pools", "/api/warmup/participants", "/api/warmup/run",
    "/api/warmup/stats", "/api/warmup/tasks", "/api/warmup/report",
    "New pool", "Add mailbox to pool",
  ]) {
    assert.ok(UI_HTML.includes(marker), "warmup marker " + marker);
  }
});

test("campaigns: resume, sending window, AI sequence and subjects", () => {
  for (const marker of [
    "Resume", "/resume", "send_window_start", "send_window_end", "timezone",
    "Generate sequence with AI", "/api/ai/sequence",
    "Suggest subject lines", "/api/ai/subject-lines",
    "delay_days", "delay_minutes",
    "Launch", "Pause", "Add step", "Assign mailbox",
  ]) {
    assert.ok(UI_HTML.includes(marker), "campaign marker " + marker);
  }
});

test("settings: members, providers, billing, integrations, AI, system", () => {
  for (const marker of [
    "Members and invites", "/api/members/invite", "/api/members/invites",
    "/?invite=", "Copy link",
    "Mailbox providers", "google_client_id", "google_client_secret",
    "microsoft_client_id", "microsoft_client_secret",
    "/oauth/callback", "can_manage_instance",
    "Billing", "/api/billing/checkout", "/api/billing/portal",
    "Manage billing", "usageBar", "Every feature stays available",
    "stripe_secret_key", "stripe_webhook_secret",
    "stripe_price_starter", "stripe_price_growth", "stripe_price_scale",
    "Integrations", "slack_webhook_url", "hubspot_token", "pipedrive_token",
    "/api/settings/test/", "/api/integrations/sync/",
    "Sync HubSpot now", "Sync Pipedrive now", "Zapier", "Make",
    "Workers AI", "openai_api_key",
    "/api/ai/warmup-conversation", "/api/ai/classify",
    "Warmup conversation preview", "Reply classifier tester",
    "API keys", "Webhooks", "System status",
    "kv_bodies", "realtime", "/api/attachments", "Upload attachment",
  ]) {
    assert.ok(UI_HTML.includes(marker), "settings marker " + marker);
  }
});

test("inbox, CRM, automations, contacts, deliverability preserved", () => {
  for (const marker of [
    "/api/inbox", "classification", "snoozed_until", "Reply", "Snooze",
    "/api/crm/pipelines", "/api/crm/deals", "/api/crm/tasks",
    "New deal", "New task", "Complete",
    "/api/automations", "New automation",
    "/api/contacts/import", "Import contacts", "Suppress email",
    "/api/stats/overview", "/api/stats/campaigns", "quarantined",
  ]) {
    assert.ok(UI_HTML.includes(marker), "feature marker " + marker);
  }
});

test("settings phase 3: persistent sub-nav, block list, tags, labels, DFY", () => {
  for (const marker of [
    "settings-nav", "Search settings", "filterSettingsNav",
    "Account Settings", "Workspace Settings", "Plan & Billing", "Profile Settings",
    "Block List", "never emailed", "/api/blocklist/check", "Import", "Export CSV",
    "Tag Manager", "/merge", "Additional Fields", "field_type", "Move up",
    "AI Reply Labels", "Test the classifier", "Categorization prompt",
    "Deliverability Settings", "Tracking domains", "Provider matching", "Per-domain daily caps",
    "Account API Keys", "Workspace API Keys", "shown once", "Connected apps and MCP",
    "MCP endpoint", "Client Access", "Preview as client", "Edit branding",
    "DFY Subscriptions", "Buy DFY inboxes", "dfyWizard", "Nothing has been charged yet",
    "event-picker", "Select all events", "Delivery log", "Rotate secret",
    "bring your own key", "Claude", "Gemini", "DeepSeek", "Test connection",
    "Notifications", "Notification preferences",
  ]) {
    assert.ok(UI_HTML.includes(marker), "phase3 marker " + marker);
  }
  // No freemium/pricing gating language in settings surfaces.
  assert.ok(!UI_HTML.includes("Upgrade to"));
  assert.ok(!UI_HTML.includes("pricing modal"));
});

test("every referenced API path is in the contract", () => {
  const referenced = [...UI_HTML.matchAll(/\/api\/[A-Za-z0-9/_\-?=&.]+/g)].map((m) => m[0]);
  assert.ok(referenced.length >= 40, "UI references many API paths, got " + referenced.length);
  const unknown = [...new Set(referenced)].filter((p) => !isContractPath(p));
  assert.deepEqual(unknown, [], "unknown API paths: " + unknown.join(", "));
  // Dynamic suffixes concatenated after an id must also be contract suffixes.
  for (const suffix of [
    '"/test"', '"/sync"', '"/disconnect"', '"/launch"', '"/pause"',
    '"/resume"', '"/sends"', '"/steps"', '"/mailboxes"', '"/reply"',
    '"/deliveries"',
  ]) {
    assert.ok(UI_HTML.includes(suffix), "dynamic suffix " + suffix);
  }
});

test("interpolated data is escaped and ids are quoted safely", () => {
  assert.ok(UI_HTML.includes("function q("));
  assert.ok(UI_HTML.includes("JSON.stringify"));
  // Toasts use textContent, never innerHTML with event data.
  assert.ok(UI_HTML.includes("node.textContent"));
});

test("iconography: one SVG set, labeled rail, no emoji glyph icons", () => {
  // Conventional, distinct icon per destination (inbox tray != mail envelope).
  assert.ok(UI_HTML.includes('var TAB_ICONS = { dashboard: "grid", campaigns: "send", leads: "users", inbox: "inbox", mailboxes: "mail", settings: "settings" }'));
  assert.ok(UI_HTML.includes("var ICON_PATHS = {"));
  assert.ok(UI_HTML.includes('stroke-width="1.8"'));
  assert.ok(UI_HTML.includes('stroke="currentColor"'));
  assert.ok(UI_HTML.includes('icon(TAB_ICONS[t[0]] || "grid", 20)'));
  // Icon + text label, tooltip and aria-label on every rail item.
  assert.ok(UI_HTML.includes('class="nav-label"'));
  assert.ok(UI_HTML.includes("data-nav-icon="));
  // Labeled by default on wide screens; explicit toggle choice remembered.
  assert.ok(UI_HTML.includes("window.innerWidth > 768"));
  assert.ok(UI_HTML.includes('saved === "0"'));
  // Top bar / search / actions use the same set, not emoji or font glyphs.
  for (const name of ["bell", "moon", "search", "flame", "more", "chart", "copy", "x"]) {
    assert.ok(UI_HTML.includes('icon("' + name + '"'), "icon " + name);
  }
  for (const glyph of ["\u{1F514}", "\u{1F525}", "\u{1F50D}", "☺", "✉", "▦", "⋯", "⧉", "⇪", "▾", "✕"]) {
    assert.ok(!UI_HTML.includes(glyph), "no glyph icon " + glyph);
  }
  // KPI and empty-state chips use icons, not the label's first letter.
  assert.ok(UI_HTML.includes("icon(kpiIconName(label), 20)"));
  assert.ok(!UI_HTML.includes('esc(String(label || "?").slice(0, 1))'));
});

test("classification is a single badge-styled control, not badge + dropdown", () => {
  assert.ok(UI_HTML.includes('class="badge-select cls-'));
  assert.ok(UI_HTML.includes('id="inbox-classification"'));
  assert.ok(UI_HTML.includes("select.badge-select.cls-interested"));
  // The pane header no longer repeats the classification as a badge.
  assert.ok(!UI_HTML.includes('"<span class=\\"spacer\\"></span>" + statusBadge(m.classification'));
  // Warmup state is one badge-toggle in the status column.
  assert.ok(UI_HTML.includes('class="badge-toggle '));
});
