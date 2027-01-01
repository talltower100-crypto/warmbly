# Warmbly — Cloudflare edition

A Cloudflare-native Warmbly: one Worker serving the dashboard, REST API,
campaign/warmup engines, realtime, and tracking, backed by D1, KV, Queues,
a Durable Object, Workers AI, and Cron.

**Live transport**: Gmail API, Microsoft Graph, and SMTP/IMAP sending with
inbox sync, a cross-organization warmup pool, auto-scheduled follow-up
sequences, Stripe billing, Workers AI features, and Slack/HubSpot/Pipedrive/
Zapier integrations. Simulated sending is an explicit per-mailbox choice,
never a silent default. Full rationale, parity matrix, and activation guide:
[`../docs/CLOUDFLARE.md`](../docs/CLOUDFLARE.md).

Live: https://warmbly.talltower100.workers.dev — sign in, or create a new
workspace from the login page. To send for real, connect a mailbox
(app password over SMTP/IMAP needs no OAuth app; Google/Microsoft OAuth app
credentials go in Settings > Mailbox providers).

## Layout

- `src/index.js` — v1 API surface, tracking, Worker entry (fetch/queue/cron,
  realtime WebSocket route, OAuth callback).
- `src/v2.js` — v2 integration: schema, settings, engines, routes.
- `src/transport/` — MIME, SMTP, IMAP, Gmail API, Microsoft Graph.
- `src/realtime.js` — `WorkspaceRoom` Durable Object (presence + fanout).
- `src/pool.js` — cross-organization warmup pool matching/generation.
- `src/blobs.js` — KV/R2 blob storage for bodies and attachments.
- `src/account.js` — profile pictures (upload/change/remove, KV blob,
  stable `/api/users/:id/avatar` URL, initials fallback) and the workspace
  switcher: `workspace_memberships` gives one login many workspaces with
  per-workspace roles; switching issues a session token re-scoped to the
  chosen workspace (`/api/me/workspaces`), persisted as the active
  workspace, with create/rename for owners and admins.
- `src/sequence.js` — follow-up scheduling, sending windows, stop rules.
- `src/billing.js`, `src/ai.js`, `src/integrations.js` — Stripe, Workers
  AI/OpenAI, Slack/HubSpot/Pipedrive.
- `src/ui.js` — dashboard UI.
- `wrangler.jsonc` — Worker `warmbly`; D1 `DB` (`warmbly-db`), KV `BODIES`
  (`warmbly-bodies`), Queue `JOBS` (`warmbly-jobs`), Durable Object `ROOMS`,
  Workers AI `AI`, cron `*/5 * * * *`. Secrets: `SESSION_SECRET`,
  `ENCRYPTION_KEY`, `SETUP_TOKEN` (set via `wrangler secret put`, never
  committed). Schema auto-migrates additively on first request.
- `test/` — unit/protocol/integration tests. `scripts/qa.mjs` — live QA.

## Scripts

```bash
npm run build   # syntax-check all modules (Workers Builds runs this)
npm test        # unit + protocol + local integration tests, no network
npm run deploy  # wrangler deploy
npm run qa      # live QA against the deployed Worker (self-cleaning)
```

Workers Builds: root directory `/cloudflare`, build `npm run build`,
deploy `npx wrangler deploy`, branch `main`. Pushes to `main` auto-deploy.

## P0 modules (v3)

`src/p0/` holds the 28 competitor-parity modules (S1-S28), aggregated by
`src/p0.js` with shared contracts in `src/p0/shared.js`. CLI in `cli/`,
SDK in `sdk/`, n8n notes in `n8n/`. Tests: `npm test` includes
`test/p0-*.test.mjs` plus a P0 integration smoke test.
