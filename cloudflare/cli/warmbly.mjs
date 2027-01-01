#!/usr/bin/env node
// Warmbly CLI — thin JSON-output client over the REST API.
//
//   WARMBLY_API_KEY=... warmbly campaigns list --limit 20
//   WARMBLY_API_KEY=... warmbly campaigns launch <id>
//   WARMBLY_API_KEY=... warmbly send --to a@b.com --subject Hi --body "..."
//
// Env: WARMBLY_API_KEY (required), WARMBLY_BASE_URL (default hosted
// Worker), WARMBLY_WORKSPACE_ID (optional). Output is always JSON on
// stdout; errors are JSON on stderr with a non-zero exit code.

import { WarmblyClient, WarmblyError } from "../sdk/index.mjs";

const HELP = `Warmbly CLI

Usage: warmbly <resource> <command> [id] [--flags]

Resources and commands:
  campaigns    list | get <id> | create --data '{...}' | launch <id> | pause <id> | resume <id> | delete <id>
  leads        list | get <id> | create --data '{...}' | import --data '{...}'
  mailboxes    list | get <id> | test <id> | sync <id>
  inbox        list | get <id> | reply <id> --data '{"body":"..."}'
  analytics    overview | campaigns
  credits      balance | ledger
  webhooks     list | create --data '{...}' | test <id> | delete <id>
  tags         list | create --data '{...}' | attach <id> --data '{...}'
  labels       list | create --data '{...}' | apply <id> --data '{...}'
  lists        list | create --data '{...}'
  integrations list | status <provider> | test <provider> | sync <provider>
  developer    count | tools | agents
  send         --to <email> --subject <text> --body <text> [--mailbox <id>]
  verify       <email>
  dns          <domain>
  me

Flags: --limit N --search TEXT --data JSON --idempotency-key KEY
Env:   WARMBLY_API_KEY, WARMBLY_BASE_URL, WARMBLY_WORKSPACE_ID
Output is JSON.`;

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith("--")) { flags[key] = next; i++; }
      else flags[key] = true;
    } else positional.push(arg);
  }
  return { positional, flags };
}

function parseData(flags) {
  if (!flags.data) return {};
  try { return JSON.parse(flags.data); }
  catch { throw new WarmblyError("--data must be valid JSON", 400); }
}

export async function run(argv, { env = process.env, fetchFn, stdout = console.log, stderr = console.error } = {}) {
  const { positional, flags } = parseArgs(argv);
  const [resource, command, id] = positional;
  if (!resource || resource === "help" || flags.help) {
    stdout(HELP);
    return 0;
  }
  const client = new WarmblyClient({
    apiKey: env.WARMBLY_API_KEY, baseUrl: env.WARMBLY_BASE_URL,
    workspaceId: env.WARMBLY_WORKSPACE_ID, fetchFn,
  });
  if (!client.apiKey) {
    stderr(JSON.stringify({ ok: false, error: "WARMBLY_API_KEY is required" }));
    return 2;
  }
  const query = {};
  if (flags.limit) query.limit = flags.limit;
  if (flags.search) query.search = flags.search;
  const data = parseData(flags);

  const crud = (name) => {
    const r = client[name];
    switch (command) {
      case "list": return r.list(query);
      case "get": return r.get(id);
      case "create": return r.create(data);
      case "update": return r.update(id, data);
      case "delete": return r.delete(id);
      default:
        if (typeof r[command] === "function") return r[command](id, data);
        throw new WarmblyError(`Unknown command: ${resource} ${command || ""}. Run "warmbly help".`, 400);
    }
  };

  try {
    let result;
    switch (resource) {
      case "campaigns": result = await crud("campaigns"); break;
      case "leads": case "contacts":
        result = command === "import"
          ? await client.request("POST", "/api/contacts/import", { body: data })
          : await crud("leads");
        break;
      case "mailboxes": result = await crud("mailboxes"); break;
      case "inbox": result = await crud("inbox"); break;
      case "webhooks": result = await crud("webhooks"); break;
      case "tags": result = await crud("tags"); break;
      case "labels": result = await crud("labels"); break;
      case "lists": result = await crud("lists"); break;
      case "analytics":
        result = command === "campaigns" ? await client.analytics.campaigns(query)
          : await client.analytics.overview();
        break;
      case "credits":
        result = command === "ledger" ? await client.credits.ledger(query)
          : await client.credits.balance();
        break;
      case "integrations":
        if (!command || command === "list") result = await client.integrations.list(query);
        else if (command === "status") result = await client.integrations.status(id);
        else if (command === "test") result = await client.integrations.test(id, data);
        else if (command === "sync") result = await client.integrations.sync(id, data);
        else throw new WarmblyError(`Unknown command: integrations ${command}`, 400);
        break;
      case "developer":
        if (command === "tools") result = await client.developer.mcpTools();
        else if (command === "agents") result = await client.developer.connectedAgents();
        else result = await client.developer.endpointCount();
        break;
      case "send":
        result = await client.send({ to: flags.to, subject: flags.subject, body: flags.body,
          mailbox_id: flags.mailbox, ...data });
        break;
      case "verify": result = await client.verifyEmail(command); break;
      case "dns": result = await client.dnsCheck(command); break;
      case "me": result = await client.me(); break;
      default:
        throw new WarmblyError(`Unknown resource: ${resource}. Run "warmbly help".`, 400);
    }
    stdout(JSON.stringify(result, null, 2));
    return 0;
  } catch (e) {
    stderr(JSON.stringify({ ok: false, error: e.message || String(e), status: e.status || null }));
    return 1;
  }
}

const isMain = typeof process !== "undefined" && process.argv?.[1] &&
  import.meta.url === new URL("file://" + process.argv[1]).href;
if (isMain) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
