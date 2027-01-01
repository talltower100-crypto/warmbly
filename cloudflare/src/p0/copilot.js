// S20 Copilot/KB/agents + automations builder: account-aware chat with
// confirmed (whitelisted) actions, knowledge base with keyword index and
// optional Workers AI embeddings, specialist agents, graph automations.
import { failCode, pageLimit, requireWrite } from "./shared.js";
import { aiComplete } from "../ai.js";

export const WHITELISTED_ACTIONS = ["pause_campaign", "resume_campaign", "archive_thread",
  "assign_thread", "create_task", "add_suppression", "mark_notifications_read", "run_agent",
  "pause_mailbox_warmup", "create_reminder"];
const NODE_TYPES = ["trigger", "if", "delay", "ai", "http", "approval", "action"];

function parseJSON(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === "object") return v;
  try { return JSON.parse(v); } catch { return fallback; }
}
export function isWhitelistedAction(type) { return WHITELISTED_ACTIONS.includes(type); }

function isPrivateHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return true;
  const m = host.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) return true;
  return false;
}
export function assertPublicHttpsUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return { error: "A valid URL is required." }; }
  if (url.protocol !== "https:") return { error: "Only HTTPS URLs are allowed." };
  if (isPrivateHost(url.hostname)) return { error: "That host is not allowed." };
  return { url };
}
export function chunkText(text, size = 800, overlap = 100) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const chunks = [];
  for (let i = 0; i < clean.length; i += Math.max(1, size - overlap)) {
    chunks.push(clean.slice(i, i + size));
    if (i + size >= clean.length) break;
  }
  return chunks.slice(0, 500);
}
export function extractTextFromHtml(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, " ").trim();
}
function keywordsOf(text) {
  const counts = new Map();
  for (const w of String(text || "").toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || []) {
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([w]) => w).join(" ");
}
function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

export function validateGraph(graph) {
  const errors = [];
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  if (!nodes.length) errors.push("Graph needs at least one node.");
  if (nodes.length > 100) errors.push("Graph is limited to 100 nodes.");
  const ids = new Set();
  let triggers = 0;
  for (const node of nodes) {
    if (!node.id) { errors.push("Every node needs an id."); continue; }
    if (ids.has(node.id)) errors.push("Duplicate node id: " + node.id);
    ids.add(node.id);
    if (!NODE_TYPES.includes(node.type)) errors.push("Unknown node type: " + node.type);
    if (node.type === "trigger") triggers++;
    const cfg = node.config || {};
    if (node.type === "delay" && cfg.minutes !== undefined &&
        (Number(cfg.minutes) < 0 || Number(cfg.minutes) > 43200)) {
      errors.push("Delay node " + node.id + " must be between 0 and 43200 minutes.");
    }
    if (node.type === "ai" && !String(cfg.prompt || "").trim()) {
      errors.push("AI node " + node.id + " needs a prompt.");
    }
    if (node.type === "http") {
      const check = assertPublicHttpsUrl(cfg.url || "");
      if (check.error) errors.push("HTTP node " + node.id + ": " + check.error);
      if (cfg.method && !["GET", "POST", "PUT", "PATCH"].includes(String(cfg.method).toUpperCase())) {
        errors.push("HTTP node " + node.id + " uses an unsupported method.");
      }
    }
    if (node.type === "action" && !isWhitelistedAction(cfg.action_type)) {
      errors.push("Action node " + node.id + " uses a non-whitelisted action: " + (cfg.action_type || "(none)"));
    }
    if (node.type === "if" && !cfg.field) errors.push("IF node " + node.id + " needs a field to check.");
  }
  if (triggers !== 1) errors.push("Graph needs exactly one trigger node.");
  const adjacency = new Map([...ids].map((id) => [id, []]));
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) {
      errors.push("Edge references an unknown node: " + edge.from + " -> " + edge.to);
      continue;
    }
    adjacency.get(edge.from).push(edge.to);
  }
  // Cycle check (iterative DFS).
  const state = new Map();
  const visit = (id) => {
    state.set(id, 1);
    for (const next of adjacency.get(id) || []) {
      if (state.get(next) === 1) return true;
      if (!state.get(next) && visit(next)) return true;
    }
    state.set(id, 2);
    return false;
  };
  for (const id of ids) {
    if (!state.get(id) && visit(id)) { errors.push("Graph contains a cycle."); break; }
  }
  const trigger = nodes.find((n) => n.type === "trigger");
  if (trigger && nodes.length > 1 && !(adjacency.get(trigger.id) || []).length) {
    errors.push("Trigger node is not connected to anything.");
  }
  return { valid: errors.length === 0, errors };
}

function evalCondition(cfg, context) {
  const actual = context?.[cfg.field];
  const expected = cfg.value;
  switch (cfg.operator || "eq") {
    case "eq": return String(actual ?? "") === String(expected ?? "");
    case "neq": return String(actual ?? "") !== String(expected ?? "");
    case "gt": return Number(actual) > Number(expected);
    case "gte": return Number(actual) >= Number(expected);
    case "lt": return Number(actual) < Number(expected);
    case "lte": return Number(actual) <= Number(expected);
    case "contains": return String(actual ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
    case "exists": return actual !== undefined && actual !== null && actual !== "";
    default: return false;
  }
}

export function createCopilot(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, isEmail } = deps;
  const emit = async (env, orgId, event, data) => { try { await deps.v2?.emit?.(env, orgId, event, data); } catch {} };

  const tables = [
    `CREATE TABLE IF NOT EXISTS kb_sources (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL,
      source_type TEXT NOT NULL DEFAULT 'text', url TEXT, content TEXT, status TEXT NOT NULL DEFAULT 'ready',
      chunk_count INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS kb_chunks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, source_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL, keywords TEXT, embedding_json TEXT,
      created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ai_agents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL,
      agent_type TEXT NOT NULL DEFAULT 'custom', schedule TEXT, enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT, budget_credits INTEGER NOT NULL DEFAULT 100, approval_first INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, agent_id TEXT,
      run_type TEXT, status TEXT NOT NULL DEFAULT 'running', summary TEXT, actions_json TEXT,
      credits_used INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS copilot_actions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT,
      action_type TEXT NOT NULL, params_json TEXT, summary TEXT, status TEXT NOT NULL DEFAULT 'proposed',
      result_json TEXT, expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS automation_graphs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL,
      graph_json TEXT NOT NULL DEFAULT '{"nodes":[],"edges":[]}', enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS automation_graph_runs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, graph_id TEXT,
      status TEXT NOT NULL DEFAULT 'running', steps_json TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS copilot_chats (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT,
      question TEXT, answer TEXT, created_at TEXT NOT NULL)`,
  ];
  const columns = {};

  async function accountStats(env, orgId) {
    const count = async (sql, ...binds) => Number((await one(env, sql, ...binds).catch(() => null))?.n || 0);
    const since7 = new Date(Date.now() - 7 * 86400000).toISOString();
    const [campaigns, activeCampaigns, mailboxes, unhealthy, contacts, suppressed,
      sends7, replies7, unread, pendingAgent, notificationsUnread] = await Promise.all([
      count(`SELECT COUNT(*) AS n FROM campaigns WHERE org_id=?`, orgId),
      count(`SELECT COUNT(*) AS n FROM campaigns WHERE org_id=? AND status='active'`, orgId),
      count(`SELECT COUNT(*) AS n FROM mailboxes WHERE org_id=?`, orgId),
      count(`SELECT COUNT(*) AS n FROM mailboxes WHERE org_id=? AND (status='quarantined' OR health_score<60)`, orgId),
      count(`SELECT COUNT(*) AS n FROM contacts WHERE org_id=?`, orgId),
      count(`SELECT COUNT(*) AS n FROM suppressions WHERE org_id=?`, orgId),
      count(`SELECT COUNT(*) AS n FROM tracking_events WHERE org_id=? AND event_type='sent' AND created_at>=?`, orgId, since7),
      count(`SELECT COUNT(*) AS n FROM inbox_messages WHERE org_id=? AND direction='inbound' AND received_at>=?`, orgId, since7),
      count(`SELECT COUNT(*) AS n FROM inbox_messages WHERE org_id=? AND direction='inbound' AND is_read=0`, orgId),
      count(`SELECT COUNT(*) AS n FROM agent_replies WHERE org_id=? AND status='pending'`, orgId),
      count(`SELECT COUNT(*) AS n FROM notifications WHERE org_id=? AND is_read=0`, orgId),
    ]);
    const topCampaigns = await all(env, `SELECT id, name, status FROM campaigns WHERE org_id=?
      ORDER BY updated_at DESC LIMIT 5`, orgId).catch(() => []);
    const mailboxRows = await all(env, `SELECT id, email, status, health_score, bounces, spam_reports
      FROM mailboxes WHERE org_id=? ORDER BY health_score ASC LIMIT 10`, orgId).catch(() => []);
    return { campaigns, active_campaigns: activeCampaigns, mailboxes, unhealthy_mailboxes: unhealthy,
      contacts, suppressed, sends_7d: sends7, replies_7d: replies7, unread_replies: unread,
      pending_agent_drafts: pendingAgent, unread_notifications: notificationsUnread,
      top_campaigns: topCampaigns, mailbox_health: mailboxRows };
  }

  async function embed(env, text) {
    if (!env?.AI || typeof env.AI.run !== "function") return null;
    try {
      const result = await env.AI.run("@cf/baai/bge-small-en-v1.5", { text: [String(text).slice(0, 2000)] });
      const vector = result?.data?.[0] || result?.result?.data?.[0];
      return Array.isArray(vector) ? vector : null;
    } catch { return null; }
  }

  async function ingestSource(env, orgId, source, text) {
    const chunks = chunkText(text);
    await run(env, `DELETE FROM kb_chunks WHERE org_id=? AND source_id=?`, orgId, source.id);
    let embedded = 0;
    for (let i = 0; i < chunks.length; i++) {
      const vector = embedded < 50 ? await embed(env, chunks[i]) : null;
      if (vector) embedded++;
      await run(env, `INSERT INTO kb_chunks (id, org_id, source_id, chunk_index, text, keywords, embedding_json, created_at)
        VALUES (?,?,?,?,?,?,?,?)`, uid(), orgId, source.id, i, chunks[i], keywordsOf(chunks[i]),
        vector ? JSON.stringify(vector) : null, nowISO());
    }
    await run(env, `UPDATE kb_sources SET chunk_count=?, status='ready', error=NULL, updated_at=? WHERE id=?`,
      chunks.length, nowISO(), source.id);
    return chunks.length;
  }

  async function searchKb(env, orgId, query, limit = 5) {
    const words = String(query || "").toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || [];
    const rows = await all(env, `SELECT c.*, s.name AS source_name FROM kb_chunks c
      JOIN kb_sources s ON s.id=c.source_id WHERE c.org_id=? ORDER BY c.created_at DESC LIMIT 1000`, orgId).catch(() => []);
    const queryVector = await embed(env, query);
    const scored = rows.map((row) => {
      const text = String(row.text).toLowerCase();
      const keywordScore = words.reduce((sum, w) => sum + (text.includes(w) ? 1 : 0), 0);
      const vectorScore = queryVector ? cosine(queryVector, parseJSON(row.embedding_json, null)) : 0;
      return { ...row, score: keywordScore + vectorScore * 5, keyword_score: keywordScore };
    }).filter((r) => r.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
    return scored.map(({ embedding_json, ...rest }) => rest);
  }

  async function proposeAction(env, orgId, auth, actionType, params, summary) {
    if (!isWhitelistedAction(actionType)) {
      return { error: "That action is not available to Copilot. Allowed actions: " + WHITELISTED_ACTIONS.join(", ") + ".",
        status: 403, code: "action_not_whitelisted" };
    }
    const id = uid();
    await run(env, `INSERT INTO copilot_actions (id, org_id, user_id, action_type, params_json, summary,
      status, expires_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, auth?.user_id || null, actionType, JSON.stringify(params || {}),
      summary || actionType.replace(/_/g, " "), "proposed",
      new Date(Date.now() + 3600000).toISOString(), nowISO(), nowISO());
    return { action: await one(env, `SELECT * FROM copilot_actions WHERE id=?`, id) };
  }

  async function executeAction(env, orgId, auth, action) {
    const params = parseJSON(action.params_json, {});
    switch (action.action_type) {
      case "pause_campaign": case "resume_campaign": {
        const campaign = params.campaign_id
          ? await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, params.campaign_id, orgId)
          : await one(env, `SELECT * FROM campaigns WHERE org_id=? AND lower(name)=lower(?)`, orgId, params.campaign_name || "");
        if (!campaign) return { error: "Campaign not found", status: 404 };
        const status = action.action_type === "pause_campaign" ? "paused" : "active";
        await run(env, `UPDATE campaigns SET status=?, updated_at=? WHERE id=? AND org_id=?`, status, nowISO(), campaign.id, orgId);
        await emit(env, orgId, "campaign_status_changed", { campaign_id: campaign.id, status });
        return { result: { campaign_id: campaign.id, name: campaign.name, status } };
      }
      case "archive_thread": {
        const thread = await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, params.thread_id || "", orgId).catch(() => null);
        if (!thread) return { error: "Thread not found", status: 404 };
        await run(env, `UPDATE threads SET archived=1, folder='archive', updated_at=? WHERE id=?`, nowISO(), thread.id);
        return { result: { thread_id: thread.id, archived: true } };
      }
      case "assign_thread": {
        const thread = await one(env, `SELECT * FROM threads WHERE id=? AND org_id=?`, params.thread_id || "", orgId).catch(() => null);
        if (!thread) return { error: "Thread not found", status: 404 };
        await run(env, `UPDATE threads SET assigned_to=?, updated_at=? WHERE id=?`, params.assigned_to || auth?.user_id || null, nowISO(), thread.id);
        return { result: { thread_id: thread.id, assigned_to: params.assigned_to || auth?.user_id || null } };
      }
      case "create_task": {
        const id = uid();
        await run(env, `INSERT INTO tasks (id, org_id, title, description, contact_id, deal_id, due_at, status, priority, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, params.title || "Follow up", params.description || null,
          params.contact_id || null, null, params.due_at || new Date(Date.now() + 86400000).toISOString(),
          "open", params.priority || "normal", nowISO(), nowISO());
        return { result: { task_id: id, title: params.title || "Follow up" } };
      }
      case "add_suppression": {
        const email = String(params.email || "").trim().toLowerCase();
        if (!isEmail(email)) return { error: "A valid email is required", status: 400 };
        await run(env, `INSERT OR IGNORE INTO suppressions (id, org_id, email, reason, source, created_at)
          VALUES (?,?,?,?,?,?)`, uid(), orgId, email, params.reason || "copilot", "copilot", nowISO());
        return { result: { email, suppressed: true } };
      }
      case "mark_notifications_read": {
        await run(env, `UPDATE notifications SET is_read=1, read_at=? WHERE org_id=? AND is_read=0`, nowISO(), orgId).catch(() => {});
        return { result: { marked: true } };
      }
      case "pause_mailbox_warmup": {
        const mailbox = params.mailbox_id
          ? await one(env, `SELECT * FROM mailboxes WHERE id=? AND org_id=?`, params.mailbox_id, orgId)
          : await one(env, `SELECT * FROM mailboxes WHERE org_id=? AND lower(email)=lower(?)`, orgId, params.mailbox_email || "");
        if (!mailbox) return { error: "Mailbox not found", status: 404 };
        await run(env, `UPDATE mailboxes SET warmup_enabled=0, updated_at=? WHERE id=? AND org_id=?`, nowISO(), mailbox.id, orgId);
        return { result: { mailbox_id: mailbox.id, email: mailbox.email, warmup_enabled: false } };
      }
      case "create_reminder": {
        if (!params.thread_id) return { error: "thread_id is required", status: 400 };
        const id = uid();
        await run(env, `INSERT INTO inbox_reminders (id, org_id, thread_id, user_id, title, due_at, status, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, id, orgId, params.thread_id, auth?.user_id || null,
          params.title || "Follow up", params.due_at || new Date(Date.now() + 86400000).toISOString(),
          "open", nowISO(), nowISO()).catch(() => { throw new Error("Reminders need the Unibox module"); });
        return { result: { reminder_id: id } };
      }
      case "run_agent": {
        const agent = await one(env, `SELECT * FROM ai_agents WHERE id=? AND org_id=?`, params.agent_id || "", orgId);
        if (!agent) return { error: "Agent not found", status: 404 };
        const runResult = await runAgent(env, orgId, auth, agent);
        return { result: runResult };
      }
      default:
        return { error: "That action is not available to Copilot.", status: 403, code: "action_not_whitelisted" };
    }
  }

  async function chat(env, orgId, auth, question) {
    const q = String(question || "").trim();
    if (!q) return { error: "Ask Copilot a question first.", status: 400 };
    const lower = q.toLowerCase();
    const stats = await accountStats(env, orgId);
    const links = [];
    let proposed = null;
    let answer = null;

    // Imperative requests become proposed actions, never direct writes.
    const pauseMatch = lower.match(/\bpause (?:the )?campaign[:\s]+(.+)$/);
    const resumeMatch = lower.match(/\b(?:resume|activate|start) (?:the )?campaign[:\s]+(.+)$/);
    const suppressMatch = lower.match(/\b(?:blocklist|suppress|block)\s+([^\s]+@[^\s]+)/);
    if (/\b(delete|remove|send|email|charge|refund|export all)\b/.test(lower) &&
        /\b(campaign|mailbox|contact|lead|everyone|all)\b/.test(lower) && !pauseMatch && !suppressMatch) {
      answer = "I cannot do that directly. Copilot can propose a small set of safe actions for your " +
        "confirmation: pause or resume a campaign, archive or assign a thread, create a task, " +
        "add an address to the blocklist, or run an agent. Nothing runs until you confirm it.";
    } else if (pauseMatch || resumeMatch) {
      const name = (pauseMatch || resumeMatch)[1].trim().replace(/[?.!]$/, "");
      const campaign = await one(env, `SELECT * FROM campaigns WHERE org_id=? AND lower(name) LIKE lower(?)`,
        orgId, "%" + name + "%");
      if (!campaign) answer = `I could not find a campaign matching "${name}". Your campaigns are: ` +
        (stats.top_campaigns.map((c) => c.name).join(", ") || "none yet") + ".";
      else {
        const type = pauseMatch ? "pause_campaign" : "resume_campaign";
        const res = await proposeAction(env, orgId, auth, type, { campaign_id: campaign.id },
          `${pauseMatch ? "Pause" : "Resume"} campaign "${campaign.name}"`);
        proposed = res.action;
        answer = `I can ${pauseMatch ? "pause" : "resume"} "${campaign.name}" (currently ${campaign.status}). ` +
          "Confirm the proposed action below and I will do it — nothing has changed yet.";
        links.push({ label: "Campaigns", section: "campaigns", url: "/?section=campaigns" });
      }
    } else if (suppressMatch) {
      const email = suppressMatch[1].replace(/[?.!,]$/, "");
      const res = await proposeAction(env, orgId, auth, "add_suppression", { email },
        "Add " + email + " to the blocklist");
      proposed = res.action;
      answer = `I can add ${email} to the blocklist so it is never emailed again. Confirm below to apply it.`;
    } else if (/\b(mailbox\w*|deliverability|health|bounce\w*|spam|warmup)\b/.test(lower)) {
      const worst = stats.mailbox_health.slice(0, 3)
        .map((m) => `${m.email} (health ${m.health_score}, ${m.bounces || 0} bounces, ${m.spam_reports || 0} spam reports)`)
        .join("; ");
      answer = `You have ${stats.mailboxes} mailboxes, ${stats.unhealthy_mailboxes} needing attention. ` +
        (worst ? `Lowest health: ${worst}. ` : "") +
        (stats.unhealthy_mailboxes
          ? "Consider pausing warmup on the weakest mailbox and checking its DNS records before sending more."
          : "Mailbox health looks fine right now.");
      links.push({ label: "Mailboxes", section: "mailboxes", url: "/?section=mailboxes" },
        { label: "Deliverability", section: "deliverability", url: "/?section=deliverability" });
    } else if (/\b(repl\w+|inbox|unibox|unread|agent drafts?)\b/.test(lower)) {
      answer = `In the last 7 days you received ${stats.replies_7d} replies. ${stats.unread_replies} are unread` +
        (stats.pending_agent_drafts ? ` and ${stats.pending_agent_drafts} AI agent drafts are waiting for your approval in the Unibox.` : ".");
      links.push({ label: "Unibox", section: "unibox", url: "/?section=unibox" });
    } else if (/\b(campaign\w*|sends?|sending|performance|stats|how are we|summary|overview)\b/.test(lower)) {
      answer = `You have ${stats.campaigns} campaigns (${stats.active_campaigns} active), ${stats.contacts} contacts ` +
        `and ${stats.mailboxes} mailboxes. In the last 7 days: ${stats.sends_7d} sends and ${stats.replies_7d} replies. ` +
        (stats.top_campaigns.length
          ? "Recent campaigns: " + stats.top_campaigns.map((c) => `${c.name} (${c.status})`).join(", ") + "."
          : "No campaigns yet — create one to start sending.");
      links.push({ label: "Campaigns", section: "campaigns", url: "/?section=campaigns" },
        { label: "Dashboard", section: "dashboard", url: "/?section=dashboard" });
    }

    const kbHits = await searchKb(env, orgId, q, 3);
    if (!answer && kbHits.length) {
      answer = "From your knowledge base:\n\n" + kbHits.map((h) =>
        `• (${h.source_name}) ${String(h.text).slice(0, 400)}`).join("\n\n");
    } else if (answer && kbHits.length && /\b(what|how|why|policy|offer|product|price)\b/.test(lower)) {
      answer += "\n\nRelevant knowledge base note: " + String(kbHits[0].text).slice(0, 300);
    }
    if (!answer) {
      const ai = await aiComplete(env, {
        system: "You are Copilot for a cold email workspace. Answer using only the account summary " +
          "provided. Never claim to have taken an action. Keep it under 120 words.",
        prompt: `Account summary: ${JSON.stringify({ ...stats, mailbox_health: undefined, top_campaigns: undefined })}\n\nQuestion: ${q}`,
        maxTokens: 300,
      }, {}).catch(() => ({ ok: false }));
      answer = ai?.ok && ai.text.trim()
        ? ai.text.trim()
        : `Here is where things stand: ${stats.active_campaigns} active campaigns, ${stats.sends_7d} sends and ` +
          `${stats.replies_7d} replies in the last 7 days, ${stats.unread_replies} unread replies, ` +
          `${stats.mailboxes} mailboxes (${stats.unhealthy_mailboxes} needing attention). ` +
          "Ask me about campaigns, mailbox health, replies, or ask me to pause a campaign.";
      links.push({ label: "Dashboard", section: "dashboard", url: "/?section=dashboard" });
    }
    await run(env, `INSERT INTO copilot_chats (id, org_id, user_id, question, answer, created_at)
      VALUES (?,?,?,?,?,?)`, uid(), orgId, auth?.user_id || null, q.slice(0, 2000), answer.slice(0, 4000), nowISO()).catch(() => {});
    return { answer, stats, links, proposed_action: proposed
      ? { id: proposed.id, action_type: proposed.action_type, summary: proposed.summary,
          params: parseJSON(proposed.params_json, {}), status: proposed.status, expires_at: proposed.expires_at }
      : null,
      kb_sources: kbHits.map((h) => ({ source_id: h.source_id, source_name: h.source_name, score: h.score })) };
  }

  const AGENT_TEMPLATES = [
    { agent_type: "deliverability", name: "Deliverability agent",
      description: "Reviews mailbox health, bounces and spam reports, then proposes fixes for your approval.",
      schedule: "daily", budget_credits: 50, approval_first: true,
      config: { min_health: 60, max_bounce_rate: 0.05 } },
    { agent_type: "lead_finder", name: "Lead finder top-up",
      description: "Keeps active campaigns above a lead floor by flagging shortfalls and creating follow-up tasks.",
      schedule: "daily", budget_credits: 50, approval_first: true,
      config: { min_leads_per_campaign: 100 } },
  ];

  async function runAgent(env, orgId, auth, agent) {
    const config = parseJSON(agent.config_json, {});
    const runId = uid();
    await run(env, `INSERT INTO agent_runs (id, org_id, agent_id, run_type, status, started_at, created_at)
      VALUES (?,?,?,?,?,?,?)`, runId, orgId, agent.id, agent.agent_type, "running", nowISO(), nowISO());
    const proposedActions = [];
    let summary = "";
    let creditsUsed = 0;
    try {
      if (agent.agent_type === "deliverability") {
        const mailboxes = await all(env, `SELECT * FROM mailboxes WHERE org_id=? ORDER BY health_score ASC`, orgId);
        creditsUsed = Math.max(1, mailboxes.length);
        if (creditsUsed > (agent.budget_credits || 0)) {
          summary = `Run blocked: checking ${mailboxes.length} mailboxes would use ${creditsUsed} credits, ` +
            `over this agent's budget of ${agent.budget_credits}.`;
          await run(env, `UPDATE agent_runs SET status='blocked_budget', summary=?, credits_used=0, finished_at=? WHERE id=?`,
            summary, nowISO(), runId);
          return { run_id: runId, status: "blocked_budget", summary, proposed_actions: [], credits_used: 0 };
        }
        const minHealth = Number(config.min_health ?? 60);
        const weak = mailboxes.filter((m) => m.health_score < minHealth || m.status === "quarantined" ||
          (m.sends_total > 0 && m.bounces / m.sends_total > Number(config.max_bounce_rate ?? 0.05)));
        for (const m of weak.slice(0, 10)) {
          const res = await proposeAction(env, orgId, auth, "pause_mailbox_warmup",
            { mailbox_id: m.id }, `Pause warmup on ${m.email} (health ${m.health_score})`);
          if (res.action) proposedActions.push({ id: res.action.id, action_type: "pause_mailbox_warmup",
            summary: res.action.summary, status: "proposed" });
        }
        summary = weak.length
          ? `${weak.length} of ${mailboxes.length} mailboxes need attention (${weak.map((m) => m.email).join(", ")}). ` +
            "Proposed warmup pauses are waiting for your approval; nothing was changed automatically."
          : `All ${mailboxes.length} mailboxes look healthy. No changes proposed.`;
      } else if (agent.agent_type === "lead_finder") {
        const floor = Number(config.min_leads_per_campaign ?? 100);
        const campaigns = await all(env, `SELECT c.id, c.name,
          (SELECT COUNT(DISTINCT contact_id) FROM scheduled_sends s WHERE s.campaign_id=c.id) AS leads
          FROM campaigns c WHERE c.org_id=? AND c.status='active'`, orgId);
        creditsUsed = Math.max(1, campaigns.length);
        if (creditsUsed > (agent.budget_credits || 0)) {
          summary = `Run blocked: it would use ${creditsUsed} credits, over this agent's budget of ${agent.budget_credits}.`;
          await run(env, `UPDATE agent_runs SET status='blocked_budget', summary=?, credits_used=0, finished_at=? WHERE id=?`,
            summary, nowISO(), runId);
          return { run_id: runId, status: "blocked_budget", summary, proposed_actions: [], credits_used: 0 };
        }
        const short = campaigns.filter((c) => Number(c.leads || 0) < floor);
        for (const c of short.slice(0, 10)) {
          const res = await proposeAction(env, orgId, auth, "create_task",
            { title: `Top up leads for "${c.name}"`, description: `${c.leads || 0} leads enrolled; floor is ${floor}.` },
            `Create a lead top-up task for "${c.name}"`);
          if (res.action) proposedActions.push({ id: res.action.id, action_type: "create_task",
            summary: res.action.summary, status: "proposed" });
        }
        summary = short.length
          ? `${short.length} active campaigns are below the ${floor}-lead floor. Top-up tasks are proposed for your approval.`
          : `Every active campaign is at or above the ${floor}-lead floor.`;
      } else {
        const stats = await accountStats(env, orgId);
        creditsUsed = 1;
        summary = `Workspace check: ${stats.active_campaigns} active campaigns, ${stats.replies_7d} replies ` +
          `in 7 days, ${stats.unhealthy_mailboxes} mailboxes needing attention.`;
      }
    } catch (e) {
      summary = "Agent run failed: " + String(e?.message || e).slice(0, 200);
      await run(env, `UPDATE agent_runs SET status='failed', summary=?, finished_at=? WHERE id=?`, summary, nowISO(), runId);
      return { run_id: runId, status: "failed", summary, proposed_actions: [], credits_used: 0 };
    }
    await run(env, `UPDATE agent_runs SET status='completed', summary=?, actions_json=?, credits_used=?, finished_at=? WHERE id=?`,
      summary, JSON.stringify(proposedActions), creditsUsed, nowISO(), runId);
    await run(env, `UPDATE ai_agents SET last_run_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), agent.id);
    await emit(env, orgId, "agent_run_completed", { agent_id: agent.id, run_id: runId });
    return { run_id: runId, status: "completed", summary, proposed_actions: proposedActions, credits_used: creditsUsed };
  }

  async function runGraph(env, orgId, auth, graphRow, input = {}, { testRun = false } = {}) {
    const graph = parseJSON(graphRow.graph_json, { nodes: [], edges: [] });
    const validation = validateGraph(graph);
    if (!validation.valid) return { error: "Graph is invalid: " + validation.errors.join(" "), status: 400, errors: validation.errors };
    const runId = uid();
    await run(env, `INSERT INTO automation_graph_runs (id, org_id, graph_id, status, created_at)
      VALUES (?,?,?,?,?)`, runId, orgId, graphRow.id, "running", nowISO());
    const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    const outgoing = new Map();
    for (const edge of graph.edges || []) {
      if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
      outgoing.get(edge.from).push(edge);
    }
    const context = { ...(input.context || input || {}) };
    const steps = [];
    let status = "completed";
    const queue = [graph.nodes.find((n) => n.type === "trigger")];
    const visited = new Set();
    while (queue.length) {
      const node = queue.shift();
      if (!node || visited.has(node.id)) continue;
      visited.add(node.id);
      const cfg = node.config || {};
      const step = { node_id: node.id, type: node.type, status: "completed" };
      let followEdges = outgoing.get(node.id) || [];
      try {
        if (node.type === "if") {
          const passed = evalCondition(cfg, context);
          step.result = passed;
          followEdges = followEdges.filter((e) =>
            e.condition === undefined || e.condition === null || Boolean(e.condition) === passed ||
            String(e.condition) === String(passed));
          if (!followEdges.length && (outgoing.get(node.id) || []).length && !passed) step.note = "Condition not met";
        } else if (node.type === "delay") {
          step.result = { delayed_minutes: Number(cfg.minutes || 0), simulated: testRun };
          if (!testRun && Number(cfg.minutes || 0) > 0) step.note = "Delay recorded; resume is handled by the scheduler.";
        } else if (node.type === "ai") {
          const prompt = String(cfg.prompt || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => String(context[k] ?? m));
          if (testRun && cfg.fixture_response !== undefined) step.result = cfg.fixture_response;
          else {
            const ai = await aiComplete(env, { system: "Follow the instruction exactly and answer briefly.",
              prompt, maxTokens: 300 }, {}).catch(() => ({ ok: false }));
            step.result = ai?.ok ? ai.text.trim() : "AI unavailable; step recorded without output.";
          }
          context[cfg.output_key || "ai_output"] = step.result;
        } else if (node.type === "http") {
          if (testRun || cfg.fixture_response !== undefined) {
            step.result = cfg.fixture_response ?? { status: 200, mocked: true };
          } else {
            const check = assertPublicHttpsUrl(cfg.url || "");
            if (check.error) throw new Error(check.error);
            const res = await fetch(check.url, { method: String(cfg.method || "POST").toUpperCase(),
              headers: { "content-type": "application/json" },
              body: String(cfg.method || "POST").toUpperCase() === "GET" ? undefined
                : JSON.stringify(cfg.body || context) });
            step.result = { status: res.status, ok: res.ok };
          }
          context[cfg.output_key || "http_result"] = step.result;
        } else if (node.type === "approval") {
          if (!context.approved) {
            step.status = "waiting_approval";
            status = "waiting_approval";
            steps.push(step);
            break;
          }
          step.result = { approved: true };
        } else if (node.type === "action") {
          if (!isWhitelistedAction(cfg.action_type)) throw new Error("Action is not whitelisted");
          if (testRun) {
            step.result = { would_execute: cfg.action_type, params: cfg.params || {} };
          } else {
            const proposal = await proposeAction(env, orgId, auth, cfg.action_type, cfg.params || {},
              cfg.summary || cfg.action_type.replace(/_/g, " "));
            step.result = { proposed_action_id: proposal.action?.id || null, needs_confirmation: true };
            status = "waiting_approval";
          }
        } else if (node.type === "trigger") {
          step.result = { trigger: cfg.trigger_type || "manual" };
        }
      } catch (e) {
        step.status = "failed";
        step.error = String(e?.message || e).slice(0, 300);
        status = "failed";
        steps.push(step);
        break;
      }
      steps.push(step);
      for (const edge of followEdges) {
        const next = nodes.get(edge.to);
        if (next) queue.push(next);
      }
    }
    await run(env, `UPDATE automation_graph_runs SET status=?, steps_json=?, finished_at=? WHERE id=?`,
      status, JSON.stringify(steps), nowISO(), runId);
    await emit(env, orgId, "automation_graph_run", { graph_id: graphRow.id, run_id: runId, status });
    return { run_id: runId, status, steps, context, test_run: testRun };
  }

  function presentAgent(a) {
    return { ...a, enabled: !!a.enabled, approval_first: a.approval_first == null ? true : !!a.approval_first,
      config: parseJSON(a.config_json, {}) };
  }
  function presentGraph(g) {
    return { ...g, enabled: !!g.enabled, graph: parseJSON(g.graph_json, { nodes: [], edges: [] }) };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "copilot") return null;
    if (!auth?.org_id) return failCode("Authentication required.", 401, "unauthorized");
    const orgId = auth.org_id;
    const method = req.method;
    if (method !== "GET") { const g = requireWrite(auth); if (g) return g; }

    if (seg[2] === "chat" && method === "POST") {
      const d = await bodyJSON(req);
      const result = await chat(env, orgId, auth, d.question || d.message || d.prompt);
      if (result.error) return fail(result.error, result.status || 400);
      return json(result);
    }
    if (seg[2] === "actions" && seg[3] === "propose" && method === "POST") {
      const d = await bodyJSON(req);
      const res = await proposeAction(env, orgId, auth, d.action_type, d.params || {}, d.summary);
      if (res.error) return failCode(res.error, res.status || 400, res.code || "bad_request");
      return json({ id: res.action.id, action_type: res.action.action_type, summary: res.action.summary,
        params: parseJSON(res.action.params_json, {}), status: res.action.status,
        expires_at: res.action.expires_at }, 201);
    }
    if (seg[2] === "actions" && !seg[3] && method === "GET") {
      const rows = await all(env, `SELECT * FROM copilot_actions WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgId);
      return json(rows.map((r) => ({ ...r, params: parseJSON(r.params_json, {}), result: parseJSON(r.result_json, null) })));
    }
    if (seg[2] === "actions" && seg[3] && (seg[4] === "confirm" || seg[4] === "reject") && method === "POST") {
      const action = await one(env, `SELECT * FROM copilot_actions WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!action) return fail("Proposed action not found", 404);
      if (action.status !== "proposed") return fail("This action was already " + action.status, 409);
      if (seg[4] === "reject") {
        await run(env, `UPDATE copilot_actions SET status='rejected', updated_at=? WHERE id=?`, nowISO(), action.id);
        return json({ id: action.id, status: "rejected" });
      }
      if (action.expires_at && action.expires_at < nowISO()) {
        await run(env, `UPDATE copilot_actions SET status='expired', updated_at=? WHERE id=?`, nowISO(), action.id);
        return fail("This proposed action has expired. Ask Copilot again.", 410);
      }
      if (!isWhitelistedAction(action.action_type)) {
        return failCode("That action is not available to Copilot.", 403, "action_not_whitelisted");
      }
      const executed = await executeAction(env, orgId, auth, action);
      if (executed.error) {
        await run(env, `UPDATE copilot_actions SET status='failed', result_json=?, updated_at=? WHERE id=?`,
          JSON.stringify({ error: executed.error }), nowISO(), action.id);
        return fail(executed.error, executed.status || 400);
      }
      await run(env, `UPDATE copilot_actions SET status='executed', result_json=?, updated_at=? WHERE id=?`,
        JSON.stringify(executed.result), nowISO(), action.id);
      await logActivity(env, orgId, "copilot_action_executed", "copilot_action", action.id, action.summary || action.action_type);
      await emit(env, orgId, "copilot_action_executed", { action_id: action.id, action_type: action.action_type });
      return json({ id: action.id, status: "executed", action_type: action.action_type, result: executed.result });
    }

    // Knowledge base
    if (seg[2] === "kb" && seg[3] === "search" && method === "GET") {
      const q = url.searchParams.get("q") || "";
      if (!q.trim()) return fail("Search query q is required");
      return json({ query: q, results: await searchKb(env, orgId, q, pageLimit(url, 5, 50)) });
    }
    if (seg[2] === "kb" && seg[3] === "sources" && !seg[4] && method === "GET") {
      const rows = await all(env, `SELECT id, org_id, name, source_type, url, status, chunk_count, error,
        created_at, updated_at FROM kb_sources WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, orgId);
      return json(rows);
    }
    if (seg[2] === "kb" && seg[3] === "sources" && !seg[4] && method === "POST") {
      const d = await bodyJSON(req);
      const sourceType = ["website", "text", "pdf_text", "manual"].includes(d.source_type) ? d.source_type : "text";
      if (!String(d.name || "").trim()) return fail("Source name is required");
      let text = String(d.text || d.content || "");
      if (sourceType === "website") {
        const check = assertPublicHttpsUrl(d.url || "");
        if (check.error) return fail(check.error);
        try {
          const res = await fetch(check.url, { headers: { "user-agent": "WarmblyCopilot/1.0" },
            redirect: "follow" });
          if (!res.ok) return fail("Website could not be fetched (" + res.status + ")", 502);
          const html = (await res.text()).slice(0, 1000000);
          text = extractTextFromHtml(html);
        } catch (e) {
          return fail("Website could not be fetched: " + String(e?.message || e).slice(0, 160), 502);
        }
      }
      if (sourceType === "pdf_text" && !text.trim()) {
        return fail("Paste the extracted PDF text in the text field; binary PDF upload is not supported yet.");
      }
      if (!text.trim()) return fail("Source text is required");
      const id = uid();
      await run(env, `INSERT INTO kb_sources (id, org_id, name, source_type, url, content, status, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`, id, orgId, d.name, sourceType, d.url || null,
        text.slice(0, 200000), "indexing", nowISO(), nowISO());
      const source = await one(env, `SELECT * FROM kb_sources WHERE id=?`, id);
      const chunkCount = await ingestSource(env, orgId, source, text);
      const { content, ...rest } = await one(env, `SELECT * FROM kb_sources WHERE id=?`, id);
      return json({ ...rest, chunk_count: chunkCount }, 201);
    }
    if (seg[2] === "kb" && seg[3] === "sources" && seg[4]) {
      const source = await one(env, `SELECT * FROM kb_sources WHERE id=? AND org_id=?`, seg[4], orgId);
      if (!source) return fail("Knowledge source not found", 404);
      if (method === "GET") {
        const chunks = await all(env, `SELECT id, chunk_index, text, keywords FROM kb_chunks
          WHERE org_id=? AND source_id=? ORDER BY chunk_index ASC LIMIT 100`, orgId, source.id);
        const { content, ...rest } = source;
        return json({ ...rest, chunks });
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM kb_chunks WHERE org_id=? AND source_id=?`, orgId, source.id);
        await run(env, `DELETE FROM kb_sources WHERE id=? AND org_id=?`, source.id, orgId);
        return json({ deleted: true });
      }
      if (method === "PATCH" || method === "PUT") {
        const d = await bodyJSON(req);
        await run(env, `UPDATE kb_sources SET name=COALESCE(?, name), updated_at=? WHERE id=? AND org_id=?`,
          d.name || null, nowISO(), source.id, orgId);
        if (d.text || d.content) {
          const text = String(d.text || d.content);
          await run(env, `UPDATE kb_sources SET content=?, updated_at=? WHERE id=?`, text.slice(0, 200000), nowISO(), source.id);
          await ingestSource(env, orgId, source, text);
        }
        const { content, ...rest } = await one(env, `SELECT * FROM kb_sources WHERE id=?`, source.id);
        return json(rest);
      }
    }

    // Specialist agents
    if (seg[2] === "agents" && seg[3] === "templates" && method === "GET") return json(AGENT_TEMPLATES);
    if (seg[2] === "agents" && !seg[3] && method === "GET") {
      const rows = await all(env, `SELECT * FROM ai_agents WHERE org_id=? ORDER BY created_at DESC`, orgId);
      return json(rows.map(presentAgent));
    }
    if (seg[2] === "agents" && !seg[3] && method === "POST") {
      const d = await bodyJSON(req);
      const template = AGENT_TEMPLATES.find((t) => t.agent_type === d.agent_type);
      const name = d.name || template?.name;
      if (!name) return fail("Agent name is required");
      const id = uid();
      await run(env, `INSERT INTO ai_agents (id, org_id, name, agent_type, schedule, enabled, config_json,
        budget_credits, approval_first, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, name, d.agent_type || "custom", d.schedule || template?.schedule || null,
        d.enabled === false ? 0 : 1, JSON.stringify(d.config || template?.config || {}),
        Math.max(0, parseInt(d.budget_credits ?? template?.budget_credits ?? 100, 10) || 0),
        d.approval_first === false ? 0 : 1, nowISO(), nowISO());
      return json(presentAgent(await one(env, `SELECT * FROM ai_agents WHERE id=?`, id)), 201);
    }
    if (seg[2] === "agents" && seg[3]) {
      const agent = await one(env, `SELECT * FROM ai_agents WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!agent) return fail("Agent not found", 404);
      if (!seg[4] && method === "GET") {
        const runs = await all(env, `SELECT * FROM agent_runs WHERE org_id=? AND agent_id=?
          ORDER BY created_at DESC LIMIT 20`, orgId, agent.id);
        return json({ ...presentAgent(agent), runs });
      }
      if (!seg[4] && method === "DELETE") {
        await run(env, `DELETE FROM ai_agents WHERE id=? AND org_id=?`, agent.id, orgId);
        return json({ deleted: true });
      }
      if (!seg[4] && (method === "PATCH" || method === "PUT")) {
        const d = await bodyJSON(req);
        await run(env, `UPDATE ai_agents SET name=COALESCE(?, name), schedule=COALESCE(?, schedule),
          enabled=?, config_json=?, budget_credits=?, approval_first=?, updated_at=? WHERE id=? AND org_id=?`,
          d.name || null, d.schedule || null,
          d.enabled !== undefined ? (d.enabled ? 1 : 0) : agent.enabled,
          d.config !== undefined ? JSON.stringify(d.config || {}) : agent.config_json,
          d.budget_credits !== undefined ? Math.max(0, parseInt(d.budget_credits, 10) || 0) : agent.budget_credits,
          d.approval_first !== undefined ? (d.approval_first ? 1 : 0) : agent.approval_first,
          nowISO(), agent.id, orgId);
        return json(presentAgent(await one(env, `SELECT * FROM ai_agents WHERE id=?`, agent.id)));
      }
      if (seg[4] === "run" && method === "POST") {
        if (!agent.enabled) return fail("This agent is turned off", 409);
        return json(await runAgent(env, orgId, auth, agent));
      }
    }

    // Automations builder
    if (seg[2] === "automations" && seg[3] === "validate" && method === "POST") {
      const d = await bodyJSON(req);
      return json(validateGraph(d.graph || d));
    }
    if (seg[2] === "automations" && !seg[3] && method === "GET") {
      const rows = await all(env, `SELECT * FROM automation_graphs WHERE org_id=? ORDER BY created_at DESC`, orgId);
      return json(rows.map(presentGraph));
    }
    if (seg[2] === "automations" && !seg[3] && method === "POST") {
      const d = await bodyJSON(req);
      if (!String(d.name || "").trim()) return fail("Automation name is required");
      const graph = d.graph || { nodes: d.nodes || [], edges: d.edges || [] };
      const validation = validateGraph(graph);
      if (!validation.valid && d.allow_invalid !== true) {
        return failCode("Graph is invalid: " + validation.errors.join(" "), 400, "invalid_graph", { errors: validation.errors });
      }
      const id = uid();
      await run(env, `INSERT INTO automation_graphs (id, org_id, name, graph_json, enabled, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?)`, id, orgId, d.name, JSON.stringify(graph), d.enabled === false ? 0 : 1, nowISO(), nowISO());
      return json(presentGraph(await one(env, `SELECT * FROM automation_graphs WHERE id=?`, id)), 201);
    }
    if (seg[2] === "automations" && seg[3]) {
      const graphRow = await one(env, `SELECT * FROM automation_graphs WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!graphRow) return fail("Automation not found", 404);
      if (!seg[4] && method === "GET") return json(presentGraph(graphRow));
      if (!seg[4] && method === "DELETE") {
        await run(env, `DELETE FROM automation_graphs WHERE id=? AND org_id=?`, graphRow.id, orgId);
        return json({ deleted: true });
      }
      if (!seg[4] && (method === "PATCH" || method === "PUT")) {
        const d = await bodyJSON(req);
        const graph = d.graph || parseJSON(graphRow.graph_json, { nodes: [], edges: [] });
        const validation = validateGraph(graph);
        if (!validation.valid && d.allow_invalid !== true) {
          return failCode("Graph is invalid: " + validation.errors.join(" "), 400, "invalid_graph", { errors: validation.errors });
        }
        await run(env, `UPDATE automation_graphs SET name=COALESCE(?, name), graph_json=?, enabled=?, updated_at=?
          WHERE id=? AND org_id=?`, d.name || null, JSON.stringify(graph),
          d.enabled !== undefined ? (d.enabled ? 1 : 0) : graphRow.enabled, nowISO(), graphRow.id, orgId);
        return json(presentGraph(await one(env, `SELECT * FROM automation_graphs WHERE id=?`, graphRow.id)));
      }
      if (seg[4] === "validate" && method === "POST") {
        const d = await bodyJSON(req);
        return json(validateGraph(d.graph || parseJSON(graphRow.graph_json, {})));
      }
      if ((seg[4] === "test-run" || seg[4] === "run") && method === "POST") {
        const d = await bodyJSON(req);
        const result = await runGraph(env, orgId, auth, graphRow, d, { testRun: seg[4] === "test-run" });
        if (result.error) return failCode(result.error, result.status || 400, "invalid_graph", { errors: result.errors || [] });
        return json(result);
      }
      if (seg[4] === "runs" && method === "GET") {
        const rows = await all(env, `SELECT * FROM automation_graph_runs WHERE org_id=? AND graph_id=?
          ORDER BY created_at DESC LIMIT 50`, orgId, graphRow.id);
        return json(rows.map((r) => ({ ...r, steps: parseJSON(r.steps_json, []) })));
      }
    }
    return fail("Not found", 404);
  }

  // Slack agent endpoint: signature-gated stub. Requires SLACK_SIGNING_SECRET
  // and SLACK_ORG_ID in the Worker environment; without them it reports the
  // gate honestly instead of accepting unauthenticated requests.
  async function publicRoutes(req, env, url, seg) {
    if (url.pathname !== "/api/copilot/slack" || req.method !== "POST") return null;
    if (!env.SLACK_SIGNING_SECRET) {
      return failCode("Slack agent is not configured. Set SLACK_SIGNING_SECRET and SLACK_ORG_ID to enable it.",
        503, "slack_not_configured");
    }
    const timestamp = req.headers.get("x-slack-request-timestamp") || "";
    const signature = req.headers.get("x-slack-signature") || "";
    if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
      return failCode("Slack request timestamp is stale.", 401, "slack_stale");
    }
    const raw = await req.text();
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SLACK_SIGNING_SECRET),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key,
      new TextEncoder().encode(`v0:${timestamp}:${raw}`));
    const expected = "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (expected.length !== signature.length ||
        ![...expected].every((c, i) => c === signature[i])) {
      return failCode("Slack signature verification failed.", 401, "slack_bad_signature");
    }
    const params = new URLSearchParams(raw);
    const payload = parseJSON(params.get("payload"), null);
    const text = params.get("text") || payload?.event?.text || "";
    if (!env.SLACK_ORG_ID) {
      return json({ response_type: "ephemeral",
        text: "Slack is verified, but no workspace is linked yet. Set SLACK_ORG_ID to finish setup." });
    }
    const result = await chat(env, env.SLACK_ORG_ID, null, text || "Give me a workspace summary");
    return json({ response_type: "ephemeral", text: result.answer || result.error || "Copilot is unavailable." });
  }

  async function cron(env) {
    // Daily specialist agents (schedule='daily') run once per day.
    const agents = await all(env, `SELECT * FROM ai_agents WHERE enabled=1 AND schedule='daily'`).catch(() => []);
    const today = nowISO().slice(0, 10);
    for (const agent of agents) {
      if (agent.last_run_at && String(agent.last_run_at).slice(0, 10) === today) continue;
      await runAgent(env, agent.org_id, null, agent).catch(() => {});
    }
    await run(env, `UPDATE copilot_actions SET status='expired', updated_at=?
      WHERE status='proposed' AND expires_at IS NOT NULL AND expires_at<?`, nowISO(), nowISO()).catch(() => {});
  }

  const openapi = [
    ["POST", "/api/copilot/chat", "Ask Copilot an account-aware question; writes return as proposed actions"],
    ["POST", "/api/copilot/actions/propose", "Propose a whitelisted Copilot action for confirmation"],
    ["POST", "/api/copilot/actions/{id}/confirm", "Confirm and execute a proposed Copilot action"],
    ["POST", "/api/copilot/actions/{id}/reject", "Reject a proposed Copilot action"],
    ["GET", "/api/copilot/kb/sources", "List knowledge base sources"],
    ["POST", "/api/copilot/kb/sources", "Add a website, text or PDF-text knowledge source"],
    ["GET", "/api/copilot/kb/search", "Search the knowledge base"],
    ["GET", "/api/copilot/agents/templates", "List specialist agent templates"],
    ["GET", "/api/copilot/agents", "List specialist agents"],
    ["POST", "/api/copilot/agents", "Create a specialist agent"],
    ["POST", "/api/copilot/agents/{id}/run", "Run a specialist agent (approval-first, budget-capped)"],
    ["GET", "/api/copilot/automations", "List automation graphs"],
    ["POST", "/api/copilot/automations", "Create an automation graph"],
    ["POST", "/api/copilot/automations/validate", "Validate an automation graph"],
    ["POST", "/api/copilot/automations/{id}/test-run", "Fixture test-run an automation graph"],
    ["POST", "/api/copilot/automations/{id}/run", "Run an automation graph"],
    ["POST", "/api/copilot/slack", "Slack agent endpoint (signature-gated)"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Copilot" }));

  return { tables, columns, routes, publicRoutes, cron, openapi, ui: COPILOT_UI,
    chat, searchKb, runAgent, runGraph, proposeAction };
}

const COPILOT_UI = `<script>
window._copilotAnswer = null;
function copilotAsk() {
  var node = el("copilot-question");
  var question = node ? String(node.value || "").trim() : "";
  if (!question) { toast("Ask Copilot a question first.", "error"); return; }
  api("/api/copilot/chat", { method: "POST", body: { question: question } }).then(function (result) {
    window._copilotAnswer = result;
    render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function copilotConfirm(id) {
  api("/api/copilot/actions/" + id + "/confirm", { method: "POST", body: {} }).then(function () {
    toast("Action confirmed and done.", "success");
    window._copilotAnswer = null;
    render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function copilotReject(id) {
  api("/api/copilot/actions/" + id + "/reject", { method: "POST", body: {} }).then(function () {
    toast("Action dismissed. Nothing was changed.", "success");
    window._copilotAnswer = null;
    render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function copilotAddKb() {
  openForm("Add knowledge source", [
    { name: "name", label: "Name", type: "text" },
    { name: "source_type", label: "Source type", type: "select", value: "text",
      options: [["text", "Pasted text"], ["website", "Website"], ["pdf_text", "PDF text"]] },
    { name: "url", label: "Website URL (for website sources)", type: "text" },
    { name: "text", label: "Text (for text and PDF sources)", type: "textarea", rows: 6 }
  ], function (d) {
    return api("/api/copilot/kb/sources", { method: "POST", body: d })
      .then(function () { toast("Knowledge source added.", "success"); });
  }, "Add source");
}
function copilotSearchKb() {
  var node = el("copilot-kb-search");
  var q = node ? String(node.value || "").trim() : "";
  if (!q) { toast("Type a search first.", "error"); return; }
  api("/api/copilot/kb/search?q=" + encodeURIComponent(q)).then(function (result) {
    var rows = (result.results || []).map(function (r) {
      return "<tr><td>" + esc(r.source_name || "") + '</td><td><span class="pre-wrap">'
        + esc(String(r.text || "").slice(0, 400)) + "</span></td></tr>";
    });
    showResult("Knowledge base results", table(["Source", "Match"], rows));
  }).catch(function (e) { toast(e.message, "error"); });
}
function copilotCreateAgent(type) {
  api("/api/copilot/agents", { method: "POST", body: { agent_type: type } }).then(function () {
    toast("Agent created. It proposes changes for your approval.", "success"); render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function copilotRunAgent(id) {
  api("/api/copilot/agents/" + id + "/run", { method: "POST", body: {} }).then(function (result) {
    showResult("Agent run", '<p class="pre-wrap">' + esc(result.summary || "") + "</p>"
      + ((result.proposed_actions || []).length
        ? '<p class="muted">' + result.proposed_actions.length + " proposed actions are waiting for confirmation.</p>" : ""));
    render();
  }).catch(function (e) { toast(e.message, "error"); });
}
function copilotNewAutomation() {
  var graph = {
    nodes: [
      { id: "start", type: "trigger", config: { trigger_type: "reply_received" } },
      { id: "check", type: "if", config: { field: "classification", operator: "eq", value: "interested" } },
      { id: "task", type: "action", config: { action_type: "create_task", params: { title: "Follow up with interested lead" } } }
    ],
    edges: [
      { from: "start", to: "check" },
      { from: "check", to: "task", condition: true }
    ]
  };
  openForm("New automation", [
    { name: "name", label: "Automation name", type: "text", value: "Interested reply follow-up" },
    { name: "graph", label: "Graph (JSON)", type: "textarea", rows: 10, value: JSON.stringify(graph, null, 2) }
  ], function (d) {
    var parsed;
    try { parsed = JSON.parse(d.graph); } catch (e) { throw new Error("Graph JSON is not valid."); }
    return api("/api/copilot/automations", { method: "POST", body: { name: d.name, graph: parsed } })
      .then(function () { toast("Automation created.", "success"); });
  }, "Create automation");
}
function copilotTestAutomation(id) {
  api("/api/copilot/automations/" + id + "/test-run", { method: "POST",
    body: { context: { classification: "interested", approved: true } } }).then(function (result) {
    var rows = (result.steps || []).map(function (s) {
      return "<tr><td>" + esc(s.node_id) + "</td><td>" + esc(s.type) + "</td><td>" + statusBadge(s.status) + "</td></tr>";
    });
    showResult("Automation test run", table(["Node", "Type", "Status"], rows));
  }).catch(function (e) { toast(e.message, "error"); });
}
function viewCopilot() {
  loading("Copilot");
  Promise.all([
    api("/api/copilot/kb/sources").catch(function () { return []; }),
    api("/api/copilot/agents").catch(function () { return []; }),
    api("/api/copilot/agents/templates").catch(function () { return []; }),
    api("/api/copilot/automations").catch(function () { return []; }),
    api("/api/notifications?limit=10").catch(function () { return { data: [], unread_count: 0 }; })
  ]).then(function (parts) {
    var sources = parts[0] || [], agents = parts[1] || [], templates = parts[2] || [],
      automations = parts[3] || [], notifs = parts[4] || {};
    var answer = window._copilotAnswer;
    var answerHtml = "";
    if (answer) {
      answerHtml = '<div class="card"><h3>Copilot</h3><p class="pre-wrap">' + esc(answer.answer || "") + "</p>";
      if (answer.proposed_action) {
        answerHtml += '<div class="notice">Proposed action: <span class="strong">'
          + esc(answer.proposed_action.summary || "") + "</span>. Nothing runs until you confirm.</div>"
          + '<div class="row"><button class="btn btn-sm" onclick="copilotConfirm(' + q(answer.proposed_action.id) + ')">Confirm action</button>'
          + '<button class="btn-ghost btn-sm" onclick="copilotReject(' + q(answer.proposed_action.id) + ')">Dismiss</button></div>';
      }
      if ((answer.links || []).length) {
        answerHtml += '<div class="row" style="margin-top:12px">' + answer.links.map(function (l) {
          return '<button class="btn-ghost btn-sm" onclick="go(' + q(l.section) + ')">' + esc(l.label) + "</button>";
        }).join("") + "</div>";
      }
      answerHtml += "</div>";
    }
    var kbRows = sources.map(function (s) {
      return "<tr><td><span class=\\"strong\\">" + esc(s.name) + "</span></td><td>" + esc(String(s.source_type).replace(/_/g, " "))
        + "</td><td>" + esc(s.chunk_count) + " sections</td><td>" + statusBadge(s.status) + "</td></tr>";
    });
    var agentRows = agents.map(function (a) {
      return "<tr><td><span class=\\"strong\\">" + esc(a.name) + "</span></td><td>" + esc(String(a.agent_type).replace(/_/g, " "))
        + "</td><td>" + esc(a.schedule || "Manual") + "</td><td>" + esc(a.budget_credits) + " credits</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="copilotRunAgent(' + q(a.id) + ')">Run now</button></td></tr>';
    });
    var templateBtns = templates.map(function (t) {
      return '<button class="btn-ghost btn-sm" onclick="copilotCreateAgent(' + q(t.agent_type) + ')">Add '
        + esc(t.name.toLowerCase()) + "</button>";
    }).join("");
    var autoRows = automations.map(function (g) {
      var nodeCount = g.graph && g.graph.nodes ? g.graph.nodes.length : 0;
      return "<tr><td><span class=\\"strong\\">" + esc(g.name) + "</span></td><td>" + nodeCount + " steps</td><td>"
        + (g.enabled ? badge("On", "badge-green") : badge("Off", "badge-gray")) + "</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="copilotTestAutomation(' + q(g.id) + ')">Test run</button></td></tr>';
    });
    var notifRows = (notifs.data || []).map(function (n) {
      return "<tr><td>" + (n.is_read ? "" : badge("New", "badge-blue") + " ") + esc(n.title)
        + '<div class="muted">' + esc(n.body || "") + '</div></td><td class="muted">' + fmtDate(n.created_at) + "</td></tr>";
    });
    shell(head("Copilot", "Ask about your account, teach Copilot from your knowledge base, and run approval-first agents.",
      '<button class="btn" onclick="copilotAddKb()">Add knowledge source</button>'
      + '<button class="btn-ghost" onclick="copilotNewAutomation()">New automation</button>')
      + '<div class="card"><h3>Ask Copilot</h3>'
      + '<div class="row"><input id="copilot-question" style="flex:1" placeholder="How are campaigns doing? Or: pause campaign Spring outreach">'
      + '<button class="btn" onclick="copilotAsk()">Ask</button></div>'
      + '<p class="help">Copilot answers from your live account data. Any change it suggests needs your confirmation first.</p></div>'
      + answerHtml
      + '<h2 class="section-title">Knowledge base</h2>'
      + '<div class="row" style="margin-bottom:12px"><input id="copilot-kb-search" style="max-width:320px" placeholder="Search your knowledge base">'
      + '<button class="btn-ghost btn-sm" onclick="copilotSearchKb()">Search</button></div>'
      + table(["Source", "Type", "Indexed", "Status"], kbRows)
      + '<h2 class="section-title">Agents</h2>'
      + '<div class="row" style="margin-bottom:12px">' + templateBtns + "</div>"
      + table(["Agent", "Type", "Schedule", "Budget", "Actions"], agentRows)
      + '<h2 class="section-title">Automations</h2>'
      + table(["Automation", "Steps", "State", "Actions"], autoRows)
      + '<h2 class="section-title">Notifications (' + (notifs.unread_count || 0) + " unread)</h2>"
      + table(["Notification", "When"], notifRows));
  }).catch(function (e) { failView("Copilot", e); });
}
registerSection("copilot", "Copilot", viewCopilot);
</script>`;
