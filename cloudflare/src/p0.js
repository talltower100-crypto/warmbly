// P0 aggregator (coordinator-owned). Slice modules live in src/p0/*.js and
// export createX(deps) -> { tables, columns, routes, publicRoutes, cron,
// queue, ui, openapi, hooks }. Modules are added here milestone by milestone
// as they are integrated and live-QA'd.
import { createPlatform } from "./p0/platform.js";
import { createCredits } from "./p0/credits.js";
import { createWebhooks2 } from "./p0/webhooks2.js";
import { createSecurity } from "./p0/security.js";
import { createTags } from "./p0/tags.js";
import { createLeads } from "./p0/leads.js";
import { createLabels } from "./p0/labels.js";
import { createCopy } from "./p0/copy.js";
import { createSubsequences } from "./p0/subsequences.js";
import { createSafety } from "./p0/safety.js";
import { createMailboxControls } from "./p0/mailbox-controls.js";
import { createTasksSteps } from "./p0/tasks-steps.js";
import { createDeliverability } from "./p0/deliverability.js";
import { createTrackingDomains } from "./p0/tracking-domains.js";
import { createGuardrails } from "./p0/guardrails.js";
import { createPlacement } from "./p0/placement.js";
import { createVerify } from "./p0/verify.js";
import { createInbox2 } from "./p0/inbox2.js";
import { createReplyAgent } from "./p0/reply-agent.js";
import { createNotifications } from "./p0/notifications.js";
import { createCopilot } from "./p0/copilot.js";
import { createEnrich } from "./p0/enrich.js";
import { createAnalytics } from "./p0/analytics.js";
import { createClients } from "./p0/clients.js";
import { createWorkspaces } from "./p0/workspaces.js";
import { createAliases } from "./p0/aliases.js";
import { createMcp } from "./p0/mcp.js";
import { createIntegrations2 } from "./p0/integrations2.js";
import { createProvisioning } from "./p0/provisioning.js";
import { createLeadFinder } from "./p0/lead-finder.js";
import { createPartnerApi } from "./p0/partner-api.js";
import { createDialer } from "./p0/dialer.js";
import { createVisitors } from "./p0/visitors.js";
import { createVoiceAgents } from "./p0/voice-agents.js";
import { createEnterpriseIdentity } from "./p0/enterprise-identity.js";
import { createLifecycle } from "./p0/lifecycle.js";
import { createTemplates } from "./p0/templates.js";
import { createScoring } from "./p0/scoring.js";
import { createBenchmarks } from "./p0/benchmarks.js";
import { createPackaging } from "./p0/packaging.js";
import { createSuppressionLists } from "./p0/suppression-lists.js";
import { createIcp } from "./p0/icp.js";
import { createPlaybooks } from "./p0/playbooks.js";
import { createSalesIntel } from "./p0/sales-intel.js";
import { createSalesforce } from "./p0/salesforce.js";
import { createChecklistPlus } from "./p0/checklist-plus.js";
import { createRoadmapPlus } from "./p0/roadmap-plus.js";
import { createPersonalisationPlus } from "./p0/personalisation-plus.js";
import { createLinkedInSteps } from "./p0/linkedin-steps.js";
import { createLeadTimezone } from "./p0/lead-timezone.js";
const MODULE_FACTORIES = [createPlatform, createCredits, createWebhooks2, createSecurity, createTags, createLeads, createLabels, createCopy, createSubsequences, createSafety, createMailboxControls, createTasksSteps, createDeliverability, createTrackingDomains, createGuardrails, createPlacement, createVerify, createInbox2, createReplyAgent, createNotifications, createCopilot, createEnrich, createAnalytics, createClients, createWorkspaces, createAliases, createMcp, createIntegrations2, createProvisioning, createLeadFinder, createPartnerApi, createDialer, createVisitors, createVoiceAgents, createEnterpriseIdentity, createLifecycle, createTemplates, createScoring, createBenchmarks, createPackaging, createSuppressionLists, createIcp, createPlaybooks, createSalesIntel, createSalesforce, createChecklistPlus, createRoadmapPlus, createPersonalisationPlus, createLinkedInSteps, createLeadTimezone];
export function registerP0(factory) { MODULE_FACTORIES.push(factory); }

export function createP0(deps) {
  const modules = MODULE_FACTORIES.map((f) => f(deps));
  async function migrate(env) {
    for (const m of modules) {
      for (const sql of m.tables || []) await deps.run(env, sql);
      for (const [table, cols] of Object.entries(m.columns || {})) {
        const existing = await deps.all(env, `PRAGMA table_info(${table})`);
        const have = new Set(existing.map((r) => r.name));
        for (const [col, type] of cols) {
          if (!have.has(col)) await deps.run(env, `ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
        }
      }
      if (m.seed) await m.seed(env);
    }
  }
  async function tryRoutes(kind, req, env, url, seg, auth) {
    for (const m of modules) {
      if (!m[kind]) continue;
      const res = await m[kind](req, env, url, seg, auth);
      if (res) return res;
    }
    return null;
  }
  return {
    modules,
    migrate,
    publicRoutes: (req, env, url, seg) => tryRoutes("publicRoutes", req, env, url, seg, null),
    routes: (req, env, url, seg, auth) => tryRoutes("routes", req, env, url, seg, auth),
    async cron(env) { for (const m of modules) if (m.cron) await m.cron(env); },
    async queue(env, body) {
      for (const m of modules) if (m.queue && (await m.queue(env, body))) return true;
      return false;
    },
    async hook(name, env, ctx) {
      for (const m of modules) if (m.hooks && m.hooks[name]) await m.hooks[name](env, ctx);
    },
    uiSnippets: () => modules.map((m) => {
      let ui = String(m.ui || "").trim();
      if (!ui) return "";
      if (!ui.startsWith("<script")) ui = "<script>\n" + ui;
      if (!ui.endsWith("</" + "script>")) ui = ui + "\n</" + "script>";
      return ui;
    }).filter(Boolean).join("\n"),
    openapiEntries: () => modules.flatMap((m) => m.openapi || []),
  };
}
