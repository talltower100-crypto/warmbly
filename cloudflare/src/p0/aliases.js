// S25 — API alias parity closure (M7 developer parity).
//
// What this module is
// -------------------
// 1. A generated inventory of native Warmbly API operations (resource x
//    action matrix below). Entries are tagged `status: "live"` when the
//    route exists in the v2 Worker today, `"p0-plan"` when the route is in
//    the master implementation plan (M1-M6 sibling slices) and will answer
//    once that slice is integrated, and `"developer"` for routes this
//    module itself serves. Nothing is counted that does not either route
//    today, route through an alias below, or sit in the agreed P0 plan.
// 2. Thin compatibility aliases shaped after the four competitor appendix
//    inventories (PlusVibe /api/v1, Smartlead /api/smartlead, Instantly
//    /api/v2, EmailBison /api/emailbison), deduped, with P2 families
//    (lifecycle broadcasts, prospect databases, dialer) excluded. Every
//    alias is a real route: it rewrites to a native /api/... path and
//    delegates (see dispatch contract below). There are no placeholder
//    entries.
// 3. Cheap missing native endpoints: POST /api/send (single-send
//    transactional), POST /api/utilities/verify-email,
//    POST /api/utilities/dns-check, GET /api/developer/endpoint-count,
//    GET /api/developer/inventory.
//
// Dispatch contract (coordinator wiring)
// --------------------------------------
// Aliases delegate by constructing an internal Request to the native path
// (same method, JSON body, query string minus api_key/workspace_id, and
// the caller's Authorization / x-api-key / Idempotency-Key headers
// forwarded verbatim) and calling `deps.dispatch(req, env)`. The
// coordinator should pass a dispatch that re-enters the full API router
// (handleAPI) so aliases reach v1/v2 routes and every P0 sibling module.
// A recursion guard header (x-warmbly-alias-depth) is set on the internal
// request; this module refuses to alias a request that already carries it,
// so alias -> native can never loop back into alias handling.
//
// Fallback when deps.dispatch is absent: simple list/get aliases for
// resources backed by a known table are answered with org-scoped D1 reads;
// everything else returns 503 `dispatch_not_wired` (honest, not faked).
//
// Auth notes: authentication itself is the coordinator's (x-api-key or
// Bearer; Smartlead-style ?api_key= acceptance is also coordinator-side —
// this module strips api_key before delegating so it never leaks into
// native handlers or logs). PlusVibe-shaped calls may carry workspace_id
// (query or body); when present it must equal the authenticated org or
// the call is rejected 403, so an alias can never widen scope.

import { failCode, requireWrite } from "./shared.js";

// ---------------------------------------------------------------------------
// Resource x action matrix. `live: true` = route exists in v2 today.
// actions: [name, method, subpath|null, opts?] — subpath null means the
// action hangs off /api/<resource>/{id}/<name>; a leading "/" subpath is
// absolute under /api. opts: { read, destructive, send, live }.
// ---------------------------------------------------------------------------
const A = (name, method, sub = null, opts = {}) => ({ name, method, sub, ...opts });

export const RESOURCES = [
  { key: "campaigns", singular: "campaign", toolset: "campaigns", table: "campaigns", live: true, liveCrud: ["list","create","get","update","delete"], actions: [
    A("launch", "POST", null, { send: true, live: true }), A("pause", "POST", null, { live: true }),
    A("resume", "POST", null, { send: true, live: true }), A("duplicate", "POST"),
    A("steps", "GET", null, { read: true, live: true }),
    A("mailboxes", "GET", null, { read: true, live: true }), A("sends", "GET", null, { read: true, live: true }),
    A("analytics", "GET", null, { read: true }), A("preview", "POST", null, { read: true }),
    A("send-test", "POST", null, { send: true }), A("forecast", "GET", null, { read: true }),
    A("bounces", "GET", null, { read: true }),
  ] },
  { key: "subsequences", singular: "subsequence", toolset: "campaigns", actions: [
    A("launch", "POST", null, { send: true }), A("pause", "POST"), A("duplicate", "POST"),
    A("analytics", "GET", null, { read: true }), A("rules", "GET", null, { read: true }),
  ] },
  { key: "campaign-folders", singular: "campaign-folder", toolset: "campaigns", actions: [
    A("move", "POST"),
  ] },
  { key: "contacts", singular: "contact", toolset: "leads", table: "contacts", live: true, liveCrud: ["list","create","get","update","delete"], aliases: { pv: "lead", sl: "leads", inn: "leads", eb: "leads" }, actions: [
    A("import", "POST", "/contacts/import", { live: true }), A("bulk", "POST", "/contacts/bulk"),
    A("status", "POST"), A("notes", "GET", null, { read: true }),
    A("activities", "GET", null, { read: true }), A("associates", "POST"),
    A("unsubscribe", "POST"), A("verify", "POST"),
  ] },
  { key: "lists", singular: "list", toolset: "leads", table: "lists", live: true, liveCrud: ["list","create","get","update","delete"], aliases: { inn: "lead-lists", eb: "lead-lists", pv: "lead-list", sl: "lead-lists" }, actions: [
    A("contacts", "GET", null, { read: true, live: true }), A("verification-stats", "GET", null, { read: true }),
    A("export", "GET", null, { read: true }),
  ] },
  { key: "mailboxes", singular: "mailbox", toolset: "mailboxes", table: "mailboxes", live: true, liveCrud: ["list","create","get","update","delete"], aliases: { pv: "account", sl: "email-accounts", inn: "accounts", eb: "sender-emails" }, actions: [
    A("test", "POST", null, { live: true }), A("sync", "POST", null, { live: true }),
    A("disconnect", "POST", null, { destructive: true, live: true }),
    A("oauth-url", "GET", null, { read: true, live: true }),
    A("warmup", "POST"), A("analytics", "GET", null, { read: true }),
    A("pause", "POST"), A("resume", "POST"),
  ] },
  { key: "warmup-pools", singular: "warmup-pool", toolset: "warmup", table: "warmup_pools", live: true, liveCrud: ["list","create","delete"], nativePath: "warmup/pools", actions: [
    A("participants", "GET", "/warmup/participants", { read: true, live: true }),
    A("run", "POST", "/warmup/run", { live: true }), A("stats", "GET", "/warmup/stats", { read: true, live: true }),
    A("tasks", "GET", "/warmup/tasks", { read: true, live: true }),
  ] },
  { key: "inbox", singular: "inbox-message", toolset: "unibox", table: "inbox_messages", live: true, liveCrud: ["list","get","update","delete"], aliases: { pv: "unibox", sl: "master-inbox", inn: "emails", eb: "replies" }, actions: [
    A("reply", "POST", null, { send: true, live: true }), A("forward", "POST", null, { send: true }),
    A("read", "POST"), A("unread-count", "GET", "/inbox/unread-count", { read: true }),
    A("snooze", "POST"), A("classify", "POST"), 
  ] },
  { key: "suppressions", singular: "suppression", toolset: "blocklist", table: "suppressions", live: true, liveCrud: ["list","create","get","update","delete"], aliases: { pv: "blocklist", sl: "blocklist", inn: "block-lists-entries", eb: "blacklisted-emails" }, actions: [
    A("bulk", "POST", "/suppressions/bulk"), A("check", "POST", "/suppressions/check", { read: true }),
    A("download", "GET", "/suppressions/download", { read: true }),
  ] },
  { key: "tags", singular: "tag", toolset: "tags", aliases: { inn: "custom-tags" }, actions: [
    A("attach", "POST"), A("detach", "POST"), A("mappings", "GET", "/tags/mappings", { read: true }),
  ] },
  { key: "labels", singular: "label", toolset: "labels", aliases: { inn: "lead-labels", pv: "label" }, actions: [
    A("apply", "POST"), A("remove", "POST"), A("ai-reply", "POST"),
  ] },
  { key: "custom-variables", singular: "custom-variable", toolset: "leads", actions: [] },
  { key: "webhooks", singular: "webhook", toolset: "webhooks", table: "webhooks", live: true, liveCrud: ["list","create","get","update","delete"], actions: [
    A("test", "POST", null, { live: true }), A("deliveries", "GET", null, { read: true, live: true }),
    A("replay", "POST"), A("event-types", "GET", "/webhooks/event-types", { read: true }),
    A("rotate-secret", "POST", null, { destructive: true }),
  ] },
  { key: "automations", singular: "automation", toolset: "automations", table: "automations", live: true, liveCrud: ["list","create","get","update","delete"], actions: [
    A("run", "POST"), A("validate", "POST", null, { read: true }), 
  ] },
  { key: "pipelines", singular: "pipeline", toolset: "crm", table: "pipelines", live: true, liveCrud: ["list","create"], nativePath: "crm/pipelines", crud: ["list", "create"], actions: [] },
  { key: "deals", singular: "deal", toolset: "crm", table: "deals", live: true, liveCrud: ["list","create","update","delete"], nativePath: "crm/deals", crud: ["list", "create", "update", "delete"], actions: [] },
  { key: "tasks", singular: "task", toolset: "crm", table: "tasks", live: true, liveCrud: ["list","create","update","delete"], nativePath: "crm/tasks", crud: ["list", "create", "update", "delete"], actions: [
    A("complete", "POST"),
  ] },
  { key: "members", singular: "member", toolset: "workspaces", live: true, liveCrud: ["list","update","delete"], crud: ["list", "update", "delete"], actions: [
    A("invite", "POST", "/members/invite", { live: true }),
    A("invites", "GET", "/members/invites", { read: true, live: true }),
  ] },
  { key: "workspaces", singular: "workspace", toolset: "workspaces", actions: [
    A("current", "GET", "/workspaces/current", { read: true }), A("copy", "POST", "/workspaces/copy"),
    A("status", "PATCH"), A("status-preview", "GET", null, { read: true }),
    A("usage", "GET", null, { read: true }), A("groups", "GET", "/workspace-groups", { read: true }),
  ] },
  { key: "api-keys", singular: "api-key", toolset: "developer", table: "api_keys", live: true, liveCrud: ["list","create","delete"], crud: ["list", "create", "delete"], actions: [
    A("rotate", "POST", null, { destructive: true }),
  ] },
  { key: "credits", singular: "credit", toolset: "billing", crud: [], actions: [
    A("balance", "GET", "/credits/balance", { read: true }), A("ledger", "GET", "/credits/ledger", { read: true }),
    A("topup", "POST", "/credits/topup"), A("usage", "GET", "/credits/usage", { read: true }),
  ] },
  { key: "billing", singular: "billing", toolset: "billing", live: true, liveCrud: ["list"], crud: ["list"], actions: [
    A("checkout", "POST", "/billing/checkout", { live: true }),
    A("portal", "POST", "/billing/portal", { live: true }),
    A("plan", "POST", "/billing/plan", { live: true }),
    A("invoices", "GET", "/billing/invoices", { read: true }),
  ] },
  { key: "verification", singular: "verification", toolset: "verification", crud: ["list", "create", "get"], actions: [
    A("check", "POST", "/verification/check"), A("bulk", "POST", "/verification/bulk"),
    A("results", "GET", null, { read: true }),
  ] },
  { key: "enrichment", singular: "enrichment", toolset: "enrichment", crud: ["list", "create", "get"], actions: [
    A("run", "POST"), A("estimate", "POST", "/enrichment/estimate", { read: true }),
    A("providers", "GET", "/enrichment/providers", { read: true }),
  ] },
  { key: "placement-tests", singular: "placement-test", toolset: "deliverability", actions: [
    A("run", "POST"), A("results", "GET", null, { read: true }),
    A("share", "POST"), A("analytics", "GET", "/placement-tests/analytics", { read: true }),
  ] },
  { key: "tracking-domains", singular: "tracking-domain", toolset: "deliverability", actions: [
    A("verify", "POST"), A("status", "GET", null, { read: true }),
  ] },
  { key: "deliverability", singular: "deliverability", toolset: "deliverability", crud: [], actions: [
    A("vitals", "GET", "/deliverability/vitals", { read: true }),
    A("dns-check", "POST", "/deliverability/dns-check", { read: true }),
    A("blocklist-check", "POST", "/deliverability/blocklist-check", { read: true }),
    A("spam-score", "POST", "/deliverability/spam-score", { read: true }),
    A("guardrails", "GET", "/deliverability/guardrails", { read: true }),
    A("recovery", "GET", "/deliverability/recovery", { read: true }),
  ] },
  { key: "analytics", singular: "analytics", toolset: "analytics", live: true, liveCrud: [], crud: [], actions: [
    A("overview", "GET", "/stats/overview", { read: true, live: true }),
    A("campaigns", "GET", "/stats/campaigns", { read: true, live: true }),
    A("daily", "GET", "/analytics/daily", { read: true }),
    A("steps", "GET", "/analytics/steps", { read: true }),
    A("mailboxes", "GET", "/analytics/mailboxes", { read: true }),
    A("replies", "GET", "/analytics/replies", { read: true }),
    A("labels", "GET", "/analytics/labels", { read: true }),
    A("forecast", "GET", "/analytics/forecast", { read: true }),
    A("export", "GET", "/analytics/export", { read: true }),
  ] },
  { key: "scheduled-emails", singular: "scheduled-email", toolset: "campaigns", table: "scheduled_sends", crud: ["list", "get", "delete"], actions: [
    A("cancel", "POST"),
  ] },
  { key: "notifications", singular: "notification", toolset: "notifications", crud: ["list", "update"], actions: [
    A("read-all", "POST", "/notifications/read-all"), A("preferences", "GET", "/notifications/preferences", { read: true }),
  ] },
  { key: "clients", singular: "client", toolset: "workspaces", actions: [
    A("invite", "POST"), A("branding", "GET", "/clients/branding", { read: true }),
    A("branding-update", "PUT", "/clients/branding"),
  ] },
  { key: "ai", singular: "ai", toolset: "ai", live: true, liveCrud: [], crud: [], actions: [
    A("classify", "POST", "/ai/classify", { live: true }),
    A("sequence", "POST", "/ai/sequence", { live: true }),
    A("subject-lines", "POST", "/ai/subject-lines", { live: true }),
    A("reply-draft", "POST", "/ai/reply-draft"),
    A("quality-score", "POST", "/ai/quality-score", { read: true }),
  ] },
  { key: "reply-agent", singular: "reply-agent-rule", toolset: "ai", nativePath: "reply-agent/rules", actions: [
    A("activities", "GET", "/reply-agent/activities", { read: true }),
    A("approve", "POST"), A("reject", "POST"),
  ] },
  { key: "settings", singular: "setting", toolset: "workspaces", live: true, liveCrud: ["list"], crud: ["list"], actions: [
    A("org", "PUT", "/settings/org", { live: true }),
    A("instance", "PUT", "/settings/instance", { live: true }),
    A("master-inbox", "GET", "/settings/master-inbox", { read: true }),
    A("master-inbox-update", "PUT", "/settings/master-inbox"),
  ] },
  { key: "audit-logs", singular: "audit-log", toolset: "security", crud: ["list"], actions: [
    A("export", "GET", "/audit-logs/export", { read: true }),
  ] },
  { key: "background-jobs", singular: "background-job", toolset: "developer", crud: ["list", "get"], actions: [
    A("cancel", "POST"),
  ] },
  { key: "activity", singular: "activity", toolset: "analytics", table: "activity", live: true, liveCrud: ["list"], crud: ["list"], actions: [] },
  { key: "attachments", singular: "attachment", toolset: "unibox", live: true, liveCrud: ["list","create","get","delete"], crud: ["list", "create", "get", "delete"], actions: [] },
  { key: "integrations", singular: "integration", toolset: "integrations", live: true, liveCrud: [], crud: [], actions: [
    A("sync", "POST", "/integrations/sync/{provider}", { live: true }),
    A("test", "POST", "/settings/test/{provider}", { live: true }),
  ] },
  { key: "icp", singular: "icp-profile", toolset: "leads", table: "icp_profiles", crud: ["list","create","get","update","delete"], actions: [
    A("generate", "POST", "/icp/generate"), A("default", "POST"), A("score", "POST", null, { read: true }),
  ] },
  { key: "lead-suggestions", singular: "lead-suggestion", toolset: "leads", table: "lead_suggestions", crud: ["list","get"], actions: [
    A("generate", "POST", "/lead-suggestions/generate"), A("accept", "POST"), A("dismiss", "POST"),
    A("restore", "POST"), A("feedback", "POST"),
  ] },
  { key: "playbooks", singular: "playbook", toolset: "campaigns", table: "sales_playbooks", crud: ["list","create","get","update","delete"], actions: [
    A("duplicate", "POST"), A("generate", "POST", "/playbooks/generate"),
    A("save-draft", "POST", "/playbooks/save-draft"),
  ] },
  { key: "sales-intel", singular: "sales-intel-company", toolset: "leads", crud: [], actions: [
    A("companies", "GET", "/sales-intel/companies", { read: true }),
    A("add-company", "POST", "/sales-intel/companies"),
    A("variables", "GET", "/sales-intel/variables", { read: true }),
    A("providers", "GET", "/sales-intel/providers", { read: true }),
  ] },
  { key: "global-lists", singular: "global-list", toolset: "leads", table: "pp_global_lists", crud: ["list","create","get","update","delete"], actions: [
    A("merge", "POST"), A("export", "GET", null, { read: true }),
  ] },
  { key: "lead-timezones", singular: "lead-timezone", toolset: "leads", crud: [], actions: [
    A("coverage", "GET", "/lead-timezones/coverage", { read: true }),
    A("detect", "POST", "/lead-timezones/detect", { read: true }),
    A("backfill", "POST", "/lead-timezones/backfill"),
    A("analytics", "GET", "/lead-timezones/analytics", { read: true }),
  ] },

];

const CRUD = {
  list: { method: "GET", suffix: "", read: true },
  create: { method: "POST", suffix: "" },
  get: { method: "GET", suffix: "/{id}", read: true },
  update: { method: "PATCH", suffix: "/{id}" },
  delete: { method: "DELETE", suffix: "/{id}", destructive: true },
};

function nativeBase(r) { return "/api/" + (r.nativePath || r.key); }

function buildNativeInventory() {
  const out = [];
  const seen = new Set();
  const push = (e) => {
    const k = e.method + " " + e.path;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(e);
  };
  for (const r of RESOURCES) {
    const base = nativeBase(r);
    const crud = r.crud || ["list", "create", "get", "update", "delete"];
    for (const op of crud) {
      const c = CRUD[op];
      push({ method: c.method, path: base + c.suffix, resource: r.key, op,
        readOnly: !!c.read, destructive: !!c.destructive, send: false,
        status: (r.liveCrud || []).includes(op) ? "live" : "p0-plan", toolset: r.toolset,
        summary: `${op} ${r.key}` });
    }
    for (const a of r.actions || []) {
      const path = a.sub ? "/api" + a.sub : `${base}/{id}/${a.name}`;
      push({ method: a.method, path, resource: r.key, op: a.name,
        readOnly: !!a.read, destructive: !!a.destructive, send: !!a.send,
        status: a.live ? "live" : "p0-plan", toolset: r.toolset,
        summary: `${a.name} ${r.singular}` });
    }
  }
  // Routes this module + mcp.js + integrations2.js serve directly.
  const developer = [
    ["POST", "/api/send", "send single transactional email", false, true],
    ["POST", "/api/utilities/verify-email", "verify one email address (syntax/role/disposable/suppression)", true, false],
    ["POST", "/api/utilities/dns-check", "check MX/SPF/DKIM/DMARC for a domain", true, false],
    ["GET", "/api/developer/endpoint-count", "recount API operations and MCP tools", true, false],
    ["GET", "/api/developer/inventory", "full native + alias operation inventory", true, false],
    ["GET", "/api/developer/mcp-tools", "list MCP tool registry", true, false],
    ["GET", "/api/developer/connected-agents", "list OAuth-connected agents", true, false],
    ["DELETE", "/api/developer/connected-agents/{id}", "revoke a connected agent", false, false],
    ["GET", "/api/integrations2", "list integration connectors and status", true, false],
    ["GET", "/api/integrations2/{provider}", "get one connector configuration", true, false],
    ["PUT", "/api/integrations2/{provider}", "configure a connector (token write-only, encrypted)", false, false],
    ["DELETE", "/api/integrations2/{provider}", "disconnect a connector", false, false],
    ["POST", "/api/integrations2/{provider}/test", "test a connector connection", false, false],
    ["POST", "/api/integrations2/{provider}/sync", "run a connector sync", false, false],
    ["POST", "/api/integrations2/{provider}/action", "run a connector action", false, false],
    ["GET", "/api/integrations2/{provider}/status", "connector sync status and errors", true, false],
    ["PUT", "/api/integrations2/{provider}/field-mapping", "save connector field mapping", false, false],
    ["GET", "/api/integrations2/{provider}/field-mapping", "get connector field mapping", true, false],
    ["GET", "/api/auth/me", "current user", true, false],
    ["GET", "/api/system", "system status", true, false],
  ];
  for (const [method, path, summary, readOnly, send] of developer) {
    push({ method, path, resource: "developer", op: summary.split(" ")[0],
      readOnly, destructive: method === "DELETE", send,
      status: path.startsWith("/api/auth") || path.startsWith("/api/system") ? "live" : "developer",
      toolset: "developer", summary });
  }
  return out;
}

export const NATIVE_INVENTORY = buildNativeInventory();

// ---------------------------------------------------------------------------
// Alias generation from the four appendix inventories. Each family lists the
// resources that competitor exposes (P2 families excluded); shapes follow
// that competitor's conventions. Every alias maps to a native operation
// that exists in NATIVE_INVENTORY (asserted in tests).
// ---------------------------------------------------------------------------
const FAMILIES = {
  plusvibe: { prefix: "/api/v1", nameKey: "pv",
    resources: ["campaigns", "contacts", "mailboxes", "inbox", "suppressions", "tags", "labels", "webhooks", "workspaces", "members", "lists", "analytics"] },
  smartlead: { prefix: "/api/smartlead", nameKey: "sl",
    resources: ["campaigns", "contacts", "mailboxes", "inbox", "suppressions", "tags", "webhooks", "warmup-pools", "analytics"] },
  instantly: { prefix: "/api/v2", nameKey: "inn",
    resources: ["campaigns", "mailboxes", "contacts", "lists", "labels", "suppressions", "webhooks", "verification", "inbox", "tags"] },
  emailbison: { prefix: "/api/emailbison", nameKey: "eb",
    resources: ["campaigns", "contacts", "mailboxes", "inbox", "tags", "suppressions", "webhooks", "lists", "scheduled-emails"] },
};

function aliasName(r, fam) {
  return (r.aliases && r.aliases[fam.nameKey]) || r.key;
}

// Native target lookup: resource + op -> inventory entry.
function nativeTarget(resourceKey, op) {
  return NATIVE_INVENTORY.find((e) => e.resource === resourceKey && e.op === op) || null;
}

function buildAliasInventory() {
  const out = [];
  const seen = new Set();
  const push = (family, method, path, resourceKey, op) => {
    const target = nativeTarget(resourceKey, op);
    if (!target) return; // never invent an alias with nowhere to land
    const k = method + " " + path;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ family, method, path, resource: resourceKey, op,
      nativeMethod: target.method, nativePath: target.path,
      readOnly: target.readOnly, destructive: target.destructive, send: target.send,
      toolset: target.toolset, summary: `${family}-shaped ${op} ${resourceKey}` });
  };

  for (const [family, fam] of Object.entries(FAMILIES)) {
    for (const key of fam.resources) {
      const r = RESOURCES.find((x) => x.key === key);
      if (!r) continue;
      const name = aliasName(r, fam);
      const singular = name.replace(/s$/, "");
      const withUpdate = ["campaigns", "contacts", "mailboxes", "tags", "labels", "webhooks", "lists", "workspaces"].includes(key);
      if (family === "plusvibe") {
        // PlusVibe verb-y shapes: /campaign/list-all, /lead/add, /lead/get...
        push(family, "GET", `${fam.prefix}/${singular}/list-all`, key, "list");
        push(family, "POST", `${fam.prefix}/${singular}/add`, key, "create");
        push(family, "GET", `${fam.prefix}/${singular}/get`, key, "get");
        if (withUpdate) push(family, "PATCH", `${fam.prefix}/${singular}/update`, key, "update");
        push(family, "DELETE", `${fam.prefix}/${singular}/delete`, key, "delete");
      } else {
        // REST shapes (Smartlead / Instantly / EmailBison).
        push(family, "GET", `${fam.prefix}/${name}`, key, "list");
        push(family, "POST", `${fam.prefix}/${name}`, key, "create");
        push(family, "GET", `${fam.prefix}/${name}/{id}`, key, "get");
        if (withUpdate) push(family, "PATCH", `${fam.prefix}/${name}/{id}`, key, "update");
        push(family, "DELETE", `${fam.prefix}/${name}/{id}`, key, "delete");
      }
      // Key actions per resource, in each family's shape.
      const KEY_ACTIONS = { campaigns: ["launch", "pause"], mailboxes: ["test", "sync"],
        inbox: ["reply"], webhooks: ["test"], contacts: ["status"], tags: ["attach"],
        labels: ["apply"], subsequences: ["launch", "pause"] };
      for (const a of r.actions || []) {
        if (a.sub) continue; // collection-level actions stay native-only
        if (!(KEY_ACTIONS[key] || []).includes(a.name)) continue;
        if (family === "plusvibe") {
          push(family, a.method, `${fam.prefix}/${singular}/${a.name}`, key, a.name);
        } else {
          push(family, a.method, `${fam.prefix}/${name}/{id}/${a.name}`, key, a.name);
        }
      }
    }
  }
  // Named shapes called out in the PRD appendices.
  const named = [
    ["plusvibe", "GET", "/api/v1/authenticate", "workspaces", "current"],
    ["plusvibe", "GET", "/api/v1/workspaces", "workspaces", "list"],
    ["plusvibe", "POST", "/api/v1/campaign/add/campaign", "campaigns", "create"],
    ["plusvibe", "GET", "/api/v1/campaign/get/name", "campaigns", "get"],
    ["plusvibe", "GET", "/api/v1/lead/workspace-leads", "contacts", "list"],
    ["plusvibe", "GET", "/api/v1/unibox/campaign-emails", "inbox", "list"],
    ["smartlead", "POST", "/api/smartlead/campaigns/create", "campaigns", "create"],
    ["smartlead", "GET", "/api/smartlead/campaigns/{id}/statistics", "campaigns", "analytics"],
    ["instantly", "POST", "/api/v2/email-verification", "verification", "check"],
    ["instantly", "GET", "/api/v2/emails/unread/count", "inbox", "unread-count"],
    ["instantly", "POST", "/api/v2/campaigns/{id}/activate", "campaigns", "launch"],
    ["emailbison", "GET", "/api/emailbison/workspaces/{id}/master-inbox-settings", "settings", "master-inbox"],
    ["emailbison", "PUT", "/api/emailbison/workspaces/{id}/master-inbox-settings", "settings", "master-inbox-update"],
    ["emailbison", "POST", "/api/emailbison/campaigns/{id}/stats", "campaigns", "analytics"],
  ];
  for (const [family, method, path, key, op] of named) push(family, method, path, key, op);
  return out;
}

export const ALIAS_INVENTORY = buildAliasInventory();

export function countOperations() {
  const nativeKeys = new Set(NATIVE_INVENTORY.map((e) => e.method + " " + e.path));
  const aliasKeys = new Set(ALIAS_INVENTORY.map((e) => e.method + " " + e.path));
  const total = new Set([...nativeKeys, ...aliasKeys]);
  const byFamily = {};
  for (const a of ALIAS_INVENTORY) byFamily[a.family] = (byFamily[a.family] || 0) + 1;
  const byStatus = {};
  for (const n of NATIVE_INVENTORY) byStatus[n.status] = (byStatus[n.status] || 0) + 1;
  return {
    native_operations: nativeKeys.size,
    alias_operations: aliasKeys.size,
    total_operations: total.size,
    native_by_status: byStatus,
    aliases_by_family: byFamily,
    counting_method:
      "Distinct method+path-pattern operations. Native = resource x action matrix " +
      "(live v2 routes + P0-plan sibling routes + developer routes served by this slice). " +
      "Aliases = PlusVibe/Smartlead/Instantly/EmailBison-shaped paths generated from the " +
      "appendix inventories, deduped, P2 families (lifecycle, prospect database, dialer) excluded. " +
      "Path patterns with {id}/{provider} count once.",
  };
}

export const OPERATION_COUNTS = countOperations();

// Compile alias patterns once: /api/v1/lead/get -> regex + param names.
const COMPILED = ALIAS_INVENTORY.map((a) => {
  const params = [];
  const pattern = a.path.replace(/\{(\w+)\}/g, (_, p) => { params.push(p); return "([^/]+)"; });
  return { ...a, params, regex: new RegExp("^" + pattern + "$") };
});

const TABLE_BY_RESOURCE = Object.fromEntries(
  RESOURCES.filter((r) => r.table).map((r) => [r.key, r.table]));
const SECRET_COLUMNS = ["credential_encrypted", "key_hash", "password_hash", "secret"];

function stripSecrets(row) {
  if (!row || typeof row !== "object") return row;
  const out = { ...row };
  for (const c of SECRET_COLUMNS) delete out[c];
  return out;
}

const DISPOSABLE = new Set(["mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com", "throwaway.email", "yopmail.com"]);
const ROLE_LOCAL = new Set(["admin", "info", "support", "sales", "hello", "contact", "noreply", "no-reply", "postmaster", "webmaster"]);

export function createAliases(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, isEmail, domainOf, clampInt } = deps;

  async function dispatchNative(req, env, alias, params, auth) {
    // Build native path, substituting {id} from alias params, query, or body.
    const url = new URL(req.url);
    let body = null;
    if (!["GET", "HEAD"].includes(req.method)) {
      body = await bodyJSON(req.clone ? req.clone() : req).catch(() => ({}));
      if (!body || typeof body !== "object") body = {};
    }
    const workspaceId = url.searchParams.get("workspace_id") || (body && body.workspace_id);
    if (workspaceId && auth && String(workspaceId) !== String(auth.org_id)) {
      return failCode("workspace_id does not match the authenticated workspace.", 403, "workspace_mismatch");
    }
    let nativePath = alias.nativePath;
    for (const p of ["id", "provider"]) {
      if (nativePath.includes("{" + p + "}")) {
        const v = params[p] || url.searchParams.get(p) || url.searchParams.get(p === "id" ? alias.resource.replace(/s$/, "") + "_id" : p)
          || (body && (body[p] || body[alias.resource.replace(/s$/, "") + "_id"] || body.campaign_id || body.lead_id || body.contact_id));
        if (!v) return failCode(`Missing ${p} for this operation.`, 400, "missing_id");
        nativePath = nativePath.replace("{" + p + "}", encodeURIComponent(String(v)));
      }
    }
    const query = new URLSearchParams(url.searchParams);
    query.delete("api_key"); // Smartlead-style key: coordinator auth consumed it; never forward
    query.delete("workspace_id");
    const qs = query.toString();
    const target = new URL(nativePath + (qs ? "?" + qs : ""), url.origin);

    if (typeof deps.dispatch === "function") {
      const headers = new Headers();
      for (const h of ["authorization", "x-api-key", "idempotency-key", "content-type"]) {
        const v = req.headers.get(h);
        if (v) headers.set(h, v);
      }
      headers.set("x-warmbly-alias-depth", "1");
      headers.set("x-warmbly-alias-family", alias.family);
      const internal = new Request(target.toString(), {
        method: alias.nativeMethod,
        headers,
        body: ["GET", "HEAD"].includes(alias.nativeMethod) ? undefined : JSON.stringify(body || {}),
      });
      const res = await deps.dispatch(internal, env);
      if (res) return res;
      return failCode("Native route did not answer.", 404, "native_not_found");
    }

    // Fallback: org-scoped D1 reads for simple list/get aliases.
    const table = TABLE_BY_RESOURCE[alias.resource];
    if (table && auth && alias.nativeMethod === "GET") {
      try {
        if (alias.op === "list") {
          const limit = clampInt ? clampInt(url.searchParams.get("limit"), 50, 1, 500) : 50;
          const rows = await all(env, `SELECT * FROM ${table} WHERE org_id=? ORDER BY created_at DESC LIMIT ?`, auth.org_id, limit);
          return json(rows.map(stripSecrets));
        }
        if (alias.op === "get") {
          const id = nativePath.split("/").pop();
          const row = await one(env, `SELECT * FROM ${table} WHERE id=? AND org_id=?`, decodeURIComponent(id), auth.org_id);
          return row ? json(stripSecrets(row)) : fail("Not found", 404);
        }
      } catch { /* table may not exist yet for p0-plan resources */ }
    }
    return failCode(
      "Alias routing needs the coordinator dispatch wiring (deps.dispatch). See aliases.js header.",
      503, "dispatch_not_wired");
  }

  async function handleSend(req, env, auth) {
    const denied = requireWrite(auth);
    if (denied) return denied;
    const d = await bodyJSON(req);
    const to = String(d.to || d.email || "").trim().toLowerCase();
    if (!isEmail(to)) return fail("A valid recipient email address is required");
    if (!d.subject || !String(d.subject).trim()) return fail("A subject is required");
    if (!d.body && !d.text && !d.html) return fail("A message body is required");
    const suppressed = await one(env, `SELECT id FROM suppressions WHERE org_id=? AND email=?`, auth.org_id, to).catch(() => null);
    if (suppressed) return failCode("Recipient is on the blocklist for this workspace.", 422, "suppressed");
    let mailbox = null;
    if (d.mailbox_id) {
      mailbox = await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, d.mailbox_id, auth.org_id);
      if (!mailbox) return fail("Mailbox not found", 404);
    } else {
      mailbox = await one(env, `SELECT * FROM mailboxes WHERE org_id=? AND status='connected' ORDER BY created_at LIMIT 1`, auth.org_id).catch(() => null);
    }
    if (!mailbox) return failCode("Connect a mailbox before sending.", 503, "no_mailbox");
    if (mailbox.status === "quarantined") return failCode("That mailbox is quarantined.", 422, "mailbox_quarantined");
    const id = uid();
    const token = uid().replace(/-/g, "");
    const bodyText = String(d.body || d.text || d.html || "");
    // Queued as a scheduled_send with kind='transactional' and the body on
    // the row (columns added below). Coordinator note: v2 deliverSend must
    // prefer send.body when present (it currently reads the campaign step
    // body only) for queued transactional sends to deliver their content.
    await run(env,
      `INSERT INTO scheduled_sends (id, org_id, campaign_id, step_id, contact_id, mailbox_id, to_email, subject, body, kind, status, scheduled_at, tracking_token, created_at)
       VALUES (?,?,NULL,NULL,?,?,?,?,?, 'transactional','queued',?,?,?)`,
      id, auth.org_id, d.contact_id || null, mailbox.id, to,
      String(d.subject).slice(0, 500), bodyText.slice(0, 100000), nowISO(), token, nowISO());
    if (logActivity) await logActivity(env, auth.org_id, "transactional_send_queued", "scheduled_send", id, to);
    return json({ id, status: "queued", to, mailbox_id: mailbox.id, kind: "transactional" }, 202);
  }

  async function verifyEmail(req, env, auth) {
    const d = await bodyJSON(req);
    const email = String(d.email || "").trim().toLowerCase();
    if (!email) return fail("An email address is required");
    // Delegate to the verification sibling when the coordinator wired dispatch.
    if (typeof deps.dispatch === "function") {
      const headers = new Headers({ "content-type": "application/json", "x-warmbly-alias-depth": "1" });
      for (const h of ["authorization", "x-api-key"]) { const v = req.headers.get(h); if (v) headers.set(h, v); }
      try {
        const res = await deps.dispatch(new Request(new URL("/api/verification/check", req.url).toString(),
          { method: "POST", headers, body: JSON.stringify({ email }) }), env);
        if (res && res.status !== 404 && res.status !== 503) return res;
      } catch { /* fall through to builtin */ }
    }
    const syntax = isEmail(email);
    const domain = domainOf(email);
    const local = email.split("@")[0] || "";
    const suppressed = syntax && auth
      ? !!(await one(env, `SELECT id FROM suppressions WHERE org_id=? AND email=?`, auth.org_id, email).catch(() => null))
      : false;
    const disposable = DISPOSABLE.has(domain);
    const role = ROLE_LOCAL.has(local);
    const status = !syntax ? "invalid" : suppressed ? "suppressed" : disposable ? "risky" : role ? "risky" : "valid";
    return json({ email, status, syntax_valid: syntax, domain, disposable, role_account: role,
      suppressed, source: "builtin", note: "Syntax/role/disposable/blocklist checks only; mailbox-level verification needs the verification provider." });
  }

  async function dnsCheck(req, env, auth) {
    const d = await bodyJSON(req);
    const domain = String(d.domain || domainOf(d.email || "") || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
    if (!domain || !domain.includes(".")) return fail("A domain is required");
    if (typeof deps.dispatch === "function") {
      const headers = new Headers({ "content-type": "application/json", "x-warmbly-alias-depth": "1" });
      for (const h of ["authorization", "x-api-key"]) { const v = req.headers.get(h); if (v) headers.set(h, v); }
      try {
        const res = await deps.dispatch(new Request(new URL("/api/deliverability/dns-check", req.url).toString(),
          { method: "POST", headers, body: JSON.stringify({ domain }) }), env);
        if (res && res.status !== 404 && res.status !== 503) return res;
      } catch { /* fall through to builtin */ }
    }
    const fetchFn = deps.fetchFn || globalThis.fetch;
    async function lookup(name, type) {
      try {
        const res = await fetchFn(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
          { headers: { accept: "application/dns-json" } });
        if (!res || !res.ok) return { ok: false, records: [], error: `DNS lookup failed (${res ? res.status : "no response"})` };
        const data = await res.json();
        const records = (data.Answer || []).map((a) => String(a.data || "").replace(/^"|"$/g, ""));
        return { ok: records.length > 0, records };
      } catch (e) {
        return { ok: false, records: [], error: "DNS lookup unavailable" };
      }
    }
    const [mx, spfTxt, dmarcTxt, dkimTxt] = await Promise.all([
      lookup(domain, "MX"), lookup(domain, "TXT"),
      lookup("_dmarc." + domain, "TXT"),
      lookup((d.dkim_selector || "default") + "._domainkey." + domain, "TXT"),
    ]);
    const spf = spfTxt.records.find((r) => r.startsWith("v=spf1")) || null;
    const dmarc = dmarcTxt.records.find((r) => r.startsWith("v=DMARC1")) || null;
    const dkim = dkimTxt.records.find((r) => r.includes("v=DKIM1") || r.includes("p=")) || null;
    return json({ domain, source: "builtin-doh",
      mx: { ok: mx.ok, records: mx.records, ...(mx.error ? { error: mx.error } : {}) },
      spf: { ok: !!spf, record: spf },
      dmarc: { ok: !!dmarc, record: dmarc },
      dkim: { ok: !!dkim, selector: d.dkim_selector || "default", record: dkim } });
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api") return null;
    const method = req.method;

    if (seg[1] === "developer" && seg[2] === "endpoint-count" && method === "GET") {
      let mcpTools = null;
      try {
        const mcp = await import("./mcp.js");
        mcpTools = mcp.TOOL_REGISTRY.length;
      } catch { /* mcp module integrated alongside; count stays null if absent */ }
      return json({ ...countOperations(), mcp_tools: mcpTools, version: deps.version || null });
    }
    if (seg[1] === "developer" && seg[2] === "inventory" && method === "GET") {
      return json({ counts: countOperations(), native: NATIVE_INVENTORY, aliases: ALIAS_INVENTORY });
    }
    if (seg[1] === "send" && method === "POST") return handleSend(req, env, auth);
    if (seg[1] === "utilities" && seg[2] === "verify-email" && method === "POST") return verifyEmail(req, env, auth);
    if (seg[1] === "utilities" && seg[2] === "dns-check" && method === "POST") return dnsCheck(req, env, auth);

    // Alias families only; native paths fall through to their owners.
    if (!["v1", "v2", "smartlead", "emailbison"].includes(seg[1])) return null;
    if (req.headers.get("x-warmbly-alias-depth")) return null; // recursion guard
    const path = "/" + seg.join("/");
    for (const a of COMPILED) {
      if (a.method !== method) continue;
      const m = a.regex.exec(path);
      if (!m) continue;
      const params = {};
      a.params.forEach((p, i) => { params[p] = decodeURIComponent(m[i + 1]); });
      if (!a.readOnly) {
        const denied = requireWrite(auth);
        if (denied) return denied;
      }
      return dispatchNative(req, env, a, params, auth);
    }
    return null;
  }

  const openapi = [
    ...ALIAS_INVENTORY.map((a) => ({ method: a.method, path: a.path, summary: a.summary, tag: "Aliases: " + a.family })),
    { method: "POST", path: "/api/send", summary: "Send a single transactional email", tag: "Developer" },
    { method: "POST", path: "/api/utilities/verify-email", summary: "Verify one email address", tag: "Developer" },
    { method: "POST", path: "/api/utilities/dns-check", summary: "Check MX/SPF/DKIM/DMARC for a domain", tag: "Developer" },
    { method: "GET", path: "/api/developer/endpoint-count", summary: "Recount API operations and MCP tools", tag: "Developer" },
    { method: "GET", path: "/api/developer/inventory", summary: "Full operation inventory", tag: "Developer" },
  ];

  return {
    tables: [],
    columns: { scheduled_sends: [["body", "TEXT"], ["kind", "TEXT"]] },
    routes,
    publicRoutes: async () => null,
    cron: null, queue: null, hooks: {},
    ui: "",
    openapi,
    inventory: { native: NATIVE_INVENTORY, aliases: ALIAS_INVENTORY, counts: OPERATION_COUNTS },
  };
}
