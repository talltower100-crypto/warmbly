# Warmbly on Cloudflare

Warmbly's upstream stack is a large multi-service system. This fork adds a
**Cloudflare-native edition** in [`cloudflare/`](../cloudflare/): a Cloudflare
Worker (dashboard UI + REST API + campaign/warmup engines + tracking) backed
by D1, KV, Queues, a Durable Object, Workers AI, and Cron Triggers. The
upstream tree is untouched, everything here is additive, and the Apache-2.0
attribution is preserved.

Live instance for this fork: https://warmbly.talltower100.workers.dev
(Worker `warmbly`, D1 `warmbly-db`, KV `warmbly-bodies`, Queue `warmbly-jobs`,
Durable Object `WorkspaceRoom`, Workers AI, cron every 5 minutes).
Pushes to `main` auto-build and deploy via Cloudflare Workers Builds
(root `/cloudflare`, build `npm run build`, deploy `npx wrangler deploy`).

## Architecture decision

Upstream Warmbly cannot be lift-and-shifted onto Cloudflare Workers: Go
backend/workers/consumer (1,285 API routes), Rust tracking, Elixir/Phoenix
realtime, Postgres (~347 tables), Redis, and NATS have no Workers runtime.
So this edition reimplements the product surface natively on Cloudflare
primitives, preserving upstream's hard defaults: campaign cap 50/day/mailbox,
10-minute spacing, warmup ramp 10/day +1/day to a 40/day ceiling, partner
selection avoiding recent pairings, HMAC warmup tokens, quarantine at 3 spam
reports or a bounce rate above 5%.

## Former v1 limits: solved

| v1 limit | v2 solution |
|---|---|
| Simulated transport only | Real sending + inbox sync per mailbox: **Gmail API** and **Microsoft Graph** (full OAuth connect flow, token refresh, encrypted tokens), **SMTP/IMAP** over Workers TCP sockets (465 implicit TLS, 587 STARTTLS, AUTH PLAIN/LOGIN/XOAUTH2; IMAP 993 with spam-folder rescue), including app-password connections that need no OAuth app. MIME with tracking pixel/click rewriting, List-Unsubscribe, threading headers. Connection-test endpoint performs a real handshake. Simulated remains only as an explicit per-mailbox choice. |
| Single-tenant dry-run warmup | Public signup, invites and roles (owner/admin/member) create real multi-customer workspaces. The **global warmup pool** matches partners **across organizations** (only the mailbox address, tier and health cross org boundaries; never contact or campaign data), sends through each mailbox's real transport, verifies HMAC tokens on inbox sync, rescues warmup mail from spam, and auto-replies. Real exchange activates automatically once two or more real mailboxes are enrolled. |
| Polling instead of realtime | **Durable Object** (`WorkspaceRoom`, WebSocket hibernation) per workspace: presence, live event fanout (inbox, sends, opens, clicks, replies, warmup, deals, billing), dashboard subscribes over `wss` and updates without refresh. Polling is only a reconnect fallback. |
| Email bodies in D1 | **Blob storage abstraction**: KV namespace `warmbly-bodies` today (R2 is not enabled on this account; if it is enabled later and bound as `BODIES_R2`, the same code prefers R2 with no API change). Bodies and attachments (up to 25 MiB) live as blobs with hash/size metadata in D1; existing D1 bodies were migrated and the D1 body columns cleared. Attachment upload/download endpoints included. |
| Follow-up steps not auto-scheduled | Sequence engine: step N+1 auto-schedules when step N sends, honoring per-step delay (days or minutes), campaign sending window and timezone, and per-mailbox caps/spacing. Stops automatically on reply, bounce, unsubscribe or suppression; pause holds pending steps, resume releases them. Queue + Cron process due steps through the mailbox's transport. |
| Billing not ported | **Stripe**: Starter/Growth/Scale plans with mailbox/contact/monthly-send limits enforced in the app, Checkout Sessions, Customer Portal, and a signature-verified webhook driving subscription state. Keys and price IDs are pasted in Settings (encrypted, write-only); pasting them turns billing on with no code change. |
| AI not ported | **Workers AI** by default (small model, configurable), optional OpenAI key in Settings. Wired into warmup conversation generation, reply classification, sequence copy generation, and subject-line suggestions, with built-in content fallback if AI is unavailable. |
| Integrations not ported | **Slack** event notifications, **HubSpot** and **Pipedrive** contact/deal sync with test-connection, **Zapier/Make** via webhooks plus the REST API and API keys. Tokens are encrypted and write-only; sync status and errors are recorded. |

## Mapping: upstream to Cloudflare

| Upstream | Cloudflare edition |
|---|---|
| Postgres (~347 tables) | D1 `warmbly-db` (auto-migrating, additive migrations; v1 data and logins keep working) |
| Redis pub/sub + Elixir realtime | Durable Object WebSocket rooms with presence |
| NATS/Kafka event bus | Queues `warmbly-jobs` + Cron `*/5 * * * *` |
| Go worker fleet (send/sync) | Worker transport modules (Gmail/Graph/SMTP/IMAP) driven by Queue/Cron |
| Rust tracking | Worker endpoints `/t/o/:token`, `/t/c/:token`, `/u/:token` |
| Blob store (filesystem/S3) | KV `warmbly-bodies` (R2-ready abstraction) |
| Envelope encryption | AES-GCM with `ENCRYPTION_KEY`; credentials/tokens/secrets write-only, never returned |
| React dashboard | Single-page dashboard served by the Worker (10 sections + Settings for providers, billing, integrations, AI, members) |

## Activation: what the operator supplies

These are account-setup steps in Settings, not code limits:

1. **Send for real**: connect a mailbox. Fastest path needs no OAuth app:
   Mailboxes > Connect mailbox > SMTP/IMAP with an app password
   (Gmail: `smtp.gmail.com:587` / `imap.gmail.com:993`; Microsoft:
   `smtp.office365.com:587` / `outlook.office365.com:993`). Or paste a
   Google/Microsoft OAuth client ID + secret in Settings > Mailbox providers
   (redirect URI shown there: `/oauth/callback`), then use
   "Connect with Google/Microsoft" on the mailbox.
2. **Warmup pool**: enroll connected mailboxes in Warmup > Global pool.
   Cross-customer exchange starts when at least two real mailboxes (any
   workspaces) are enrolled.
3. **Billing**: paste Stripe secret key, webhook secret, and the three price
   IDs in Settings > Billing; point the Stripe webhook at
   `/api/billing/webhook`.
4. **Integrations**: paste Slack webhook URL, HubSpot private-app token,
   and/or Pipedrive API token in Settings > Integrations; use Test and
   Sync now. Zapier/Make: add a webhook in Settings and use an API key.
5. **AI**: Workers AI works out of the box. Paste an OpenAI key in
   Settings > AI to prefer OpenAI.
6. **R2 (optional)**: if R2 is enabled on the account later, bind a bucket
   as `BODIES_R2` in `wrangler.jsonc`; new blobs go to R2 automatically.

## QA

- Unit/protocol tests: `cd cloudflare && npm test`
  (mock SMTP/IMAP servers, mocked Gmail/Graph/Stripe/HubSpot/Pipedrive
  fixtures, pool matching, realtime presence, blob/sequence logic, UI
  contract, plus a local integration harness running the real Worker
  handlers against in-memory D1/KV/AI/DO stand-ins).
- Live QA: `node scripts/qa-cloudflare.mjs` creates two throwaway
  workspaces via signup, exercises transport gates, cross-org pool,
  sequences, blobs, billing limits, AI, integrations gates and the realtime
  WebSocket against the deployed Worker, then deletes both workspaces.
  No real email is sent (test mailboxes are explicitly simulated; the SMTP
  check targets an unresolvable host).
