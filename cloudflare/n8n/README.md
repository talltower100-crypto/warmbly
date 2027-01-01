# Warmbly for n8n

Two ways to use Warmbly from n8n today, plus the node description in
`warmbly.node.json` for a future community node package.

## 1. HTTP Request node (works now)

- Authentication: Header Auth credential — name `x-api-key`, value your
  Warmbly API key (Settings → API keys).
- Base URL: `https://warmbly.talltower100.workers.dev`
- Examples:
  - `GET /api/campaigns` — list campaigns
  - `POST /api/campaigns/{id}/launch` — launch (add a confirmation step!)
  - `POST /api/contacts` — create a lead `{"email": "...", "first_name": "..."}`
  - `POST /api/send` — single transactional email
  - `GET /api/credits/balance` — credit balance
- Responses are `{ "ok": true, "data": ... }`; read fields from `data`.

## 2. Webhook trigger (works now)

Add a Webhook node in n8n, copy its production URL, then in Warmbly
create a webhook (Settings → Webhooks, or `POST /api/webhooks`) for the
events you want — for example `email.replied`, `lead.interested`,
`lead.meeting_booked`, `email.bounced`. Verify the HMAC signature header
against your webhook secret before acting on payloads.

## Templates

- **Reply → CRM**: Webhook (`lead.interested`) → HTTP Request
  `POST /api/integrations2/gohighlevel/action`
  `{"action":"create_opportunity","contact":{...}}` → Slack message.
- **New lead → campaign**: Schedule → HTTP Request `GET /api/contacts`
  → filter → `POST /api/campaigns/{id}/...` enrollment via leads import.
- **Daily digest**: Schedule 08:00 → `GET /api/stats/overview` →
  `GET /api/credits/balance` → email/Slack summary.
- **Bounce guard**: Webhook (`email.bounced`) → `POST /api/suppressions`
  → notify owner if bounces spike.

## MCP alternative

Agents that speak MCP can skip n8n entirely: point them at
`POST https://warmbly.talltower100.workers.dev/mcp` (OAuth 2.1 with
read-only default scope, or an API key). See Developers in the app for
tool count and connected agents.
