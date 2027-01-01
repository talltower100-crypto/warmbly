# Warmbly on Cloudflare

Warmbly's upstream stack is a large multi-service system. This fork adds a
**Cloudflare-native edition** in [`cloudflare/`](../cloudflare/): a single
Cloudflare Worker (dashboard UI + REST API + campaign/warmup engines +
tracking) backed by D1, Queues, and Cron Triggers. The upstream tree is
untouched — everything here is additive.

Live instance for this fork: https://warmbly.talltower100.workers.dev
(Worker `warmbly`, D1 `warmbly-db`, Queue `warmbly-jobs`, cron every 5 minutes).

## The honest architecture decision

Upstream Warmbly cannot be lift-and-shifted onto Cloudflare Workers:

- **Go backend + workers + consumer** (`cmd/`, `internal/` — 3,212 Go files,
  1,285 API routes) have no Go runtime on Workers.
- **Rust tracking service** (`tracking/`, axum/tokio) and **Elixir/Phoenix
  realtime** (`realtime/`) likewise do not run on Workers.
- **Postgres 16** with ~347 tables (487 migrations, UUID/JSONB/array/enum
  types) is not D1/SQLite; the repository layer is raw Postgres SQL.
- **Redis** (cache + realtime pub/sub) and **NATS JetStream / Kafka** (event
  bus) have no direct equivalents in this account's bindings.
- **Long-lived IMAP/SMTP connections**, per-mailbox send pacing from worker
  fleets, and websocket fanout/presence assume always-on processes.

So the Cloudflare edition is a **reimplementation of the product surface** —
campaigns, sequences, contacts/lists/suppressions, mailboxes, warmup pools
with ramping, unified inbox with classification, CRM pipeline/deals/tasks,
automations, deliverability stats, tracking, API keys, webhooks — in one
self-contained Worker module (`cloudflare/src/index.js`, no dependencies).
It preserves upstream's hard product defaults: campaign cap 50/day/mailbox,
10-minute (600s) spacing, warmup ramp starting at 10/day, +1/day, ceiling
40/day.

### Transport: simulated, on purpose

**No real email is sent by this edition.** `TRANSPORT=simulated`: campaign
and warmup sends are scheduled, paced, queued, processed, and recorded
exactly as they would be live (`status = simulated_sent`), and the dashboard
says so plainly ("Simulated transport" badge). Live sending requires
connecting a real mailbox provider (Gmail / Microsoft OAuth or SMTP/IMAP
credentials plus a sending path) — that is the main blocked item below, not
something to fake.

## Mapping: upstream → Cloudflare

| Upstream | Cloudflare edition | Notes |
|---|---|---|
| Postgres 16 (~347 tables) | **D1** (`warmbly-db`, 25 tables) | Auto-migrated on first request (`CREATE TABLE IF NOT EXISTS`, idempotent). UUID text ids, `org_id` scoping, ISO timestamps. |
| Redis (cache, pub/sub) | **D1** (no KV used) | State that must survive lives in D1; no cache layer needed at this scale. |
| NATS JetStream / Kafka event bus | **Queues** (`warmbly-jobs`) | Producer + consumer in the same Worker; direct-processing fallback if the binding is absent. |
| Go worker fleet (send/sync), consumer, scheduler | **Cron Trigger** (`*/5 * * * *`) + **Queue consumer** | Processes due sends; generates daily warmup tasks (idempotent per day). |
| Rust tracking service | **Worker endpoints** `/t/o/:token`, `/t/c/:token`, `/u/:token` | 1×1 GIF open pixel, click redirect with URL validation, unsubscribe → suppression. No scanner filtering yet. |
| Elixir/Phoenix realtime + presence | **Polling / page refresh** (degraded) | No websockets or presence in v1. |
| Blob storage (filesystem/S3 message bodies) | **D1 text columns** (degraded) | R2 is not enabled on this account, so bodies are stored as text in D1; no attachments/large bodies. |
| Envelope encryption (local AES key / AWS KMS) | **Worker secrets + AES-GCM** | Mailbox credentials encrypted with `ENCRYPTION_KEY` (32-byte base64/hex), stored as `iv:ciphertext`, write-only via the API, never returned. |
| `AUTH_SECRET` JWT sessions | **HS256 JWT** signed with `SESSION_SECRET` | PBKDF2-SHA256 password hashing (WebCrypto). API keys stored as SHA-256 hashes, shown once. |
| React dashboard (`web/`, 95 pages) | **Single-page vanilla JS dashboard** served by the Worker | Dashboard, Campaigns, Contacts, Mailboxes, Warmup, Inbox, CRM, Automations, Deliverability, Settings. |
| Static-edge + portal Workers (`deploy/cloudflare/`, `portal/`) | Unchanged upstream | Already Workers-native; not part of this edition. |

## Parity matrix

### Works

- Auth (login, session JWT, API keys), first-run setup with a seeded,
  operating workspace (mailboxes, contacts, lists, campaigns with history,
  warmup pool, inbox replies, CRM pipeline/deals/tasks, automations).
- Mailboxes CRUD with encrypted write-only credentials, caps, spacing,
  health scores, quarantine on spam/bounce thresholds.
- Contacts, bulk import, lists, suppressions.
- Campaigns with multi-step sequences, mailbox assignment, launch
  (round-robin across mailboxes respecting per-mailbox daily cap and
  spacing, suppression- and duplicate-aware enrollment), pause.
- Warmup pools/participants, daily task generation with upstream ramp
  (10 +1/day → 40), partner selection avoiding same mailbox/domain and
  pairings from the last 7 days, HMAC-signed recipient-bound task tokens,
  token verification, spam/bounce reporting with auto-quarantine
  (≥3 spam reports or >5% bounce rate).
- Unified inbox: list, classify (interested / not interested / out of
  office / bounce), read/snooze, recorded replies.
- CRM: pipelines/stages, deals (stage moves fire automations/webhooks),
  tasks.
- Automations on reply-classified / bounce / unsubscribe / deal-stage
  events: create task, add suppression, move deal stage, webhook.
- Webhooks with recorded deliveries and test sends; tracking pixel/click/
  unsubscribe; stats overview (counts, rates, 14-day series) and
  per-campaign stats; activity log.

### Degraded

- **Warmup pool network** — single-tenant dry-run: tasks are generated and
  token-verified within your own mailboxes; there is no cross-customer
  monitored pool, reciprocity weighting, or placement feedback yet.
- **Realtime** — no websocket presence/live edits; the dashboard refreshes
  on navigation (upstream: Phoenix channels).
- **Message bodies / attachments** — text in D1; no R2 object storage
  (not enabled on this account), so no large bodies or attachments.
- **Tracking** — no scanner/bot filtering or IP hashing (upstream Rust
  service has both).
- **Follow-up steps** — step 1 is scheduled at launch; later steps are
  stored with delays but not yet auto-scheduled on reply/no-reply logic.
- **Deliverability** — health/quarantine/suppression work; no placement
  tests, sending-domain (SPF/DKIM/DMARC) checks, or email verification.

### Blocked / not ported

- **Real sending and sync** — Gmail/Microsoft OAuth, SMTP/IMAP send and
  inbox sync are blocked until provider credentials and a sending path are
  connected. Until then transport stays simulated; nothing is delivered.
- **Billing** (Stripe), **AI features** (generation, reply classification
  models, advisor), **integrations** (HubSpot/Pipedrive/Salesforce/Slack/
  Zapier/Make), **agency/partner** management, **forms/portal** hosting,
  **admin control panel**, **marketing site**, **docs site**, and the
  **iOS app** are not ported in v1.
- **Multi-user/org management** — one admin user per workspace in v1
  (schema is org-scoped, so this can grow).

## Deploy

The Worker is one file with no build step and no dependencies.

**Workers Builds (git-connected):**

- Root directory: `/cloudflare`
- Build command: `npm run build` (syntax-checks the Worker and QA script)
- Deploy command: `npx wrangler deploy`

**Manual:**

```bash
cd cloudflare
npx wrangler deploy
```

Bindings are declared in `cloudflare/wrangler.jsonc`: D1 `DB`
(`warmbly-db`), Queue producer/consumer `JOBS` (`warmbly-jobs`,
batch 10 / 5s), cron `*/5 * * * *`, vars `APP_NAME=Warmbly`,
`TRANSPORT=simulated`. The schema migrates itself on first request.

### Secrets

Set these as Worker secrets (never in `wrangler.jsonc` or git):

| Secret | Purpose |
|---|---|
| `SESSION_SECRET` | Signs session JWTs and warmup task tokens. Without it the API returns 503 (except `/health`). |
| `ENCRYPTION_KEY` | 32-byte key (base64 or 64-char hex) for AES-GCM mailbox-credential encryption. Required only when storing credentials. |
| `SETUP_TOKEN` | Guards `POST /api/setup` (header `x-setup-token`); setup only works while no users exist. |

```bash
cd cloudflare
npx wrangler secret put SESSION_SECRET
npx wrangler secret put ENCRYPTION_KEY
npx wrangler secret put SETUP_TOKEN
```

### First run

```bash
curl -X POST https://warmbly.talltower100.workers.dev/api/setup \
  -H 'Content-Type: application/json' \
  -H 'x-setup-token: <SETUP_TOKEN>' \
  -d '{"email":"you@example.com","password":"a-strong-password","name":"Your Name","org_name":"Your Workspace"}'
```

This creates the organization and admin user and seeds an operating
workspace. Then sign in at https://warmbly.talltower100.workers.dev.

## QA

```bash
WARMBLY_URL=https://warmbly.talltower100.workers.dev \
WARMBLY_EMAIL=you@example.com WARMBLY_PASSWORD=... \
node cloudflare/scripts/qa.mjs
# or from the repo root:
node scripts/qa-cloudflare.mjs
```

The suite covers health, login, stats, mailbox credential write-only
behavior, contacts/lists/suppressions/import, campaign launch with cap
enforcement and pause, warmup run/ramp/token verification, inbox
classification, CRM, automations, API keys, webhook test delivery, and
tracking pixel/click/unsubscribe. It cleans up what it creates and exits
non-zero on any failure (`QA: X passed, Y failed`).

## Upstream scale (why this is a reimplementation)

From the audit of `warmbly/warmbly` (Apache-2.0): ~10,114 tree entries;
Go 3,212 files, TypeScript/TSX ~2,895, SQL 995, Swift 444, Elixir 71,
Rust 22; 16 Docker Compose services (Postgres, Redis, NATS, backend,
consumer, worker fleet, Rust tracking, Phoenix realtime, web, admin,
forms, portal, updater, seed, Mailpit, Dovecot); ~347 Postgres tables
across 487 migrations; 1,285 API route registrations; 95 dashboard pages.
The only already-Workers-native upstream pieces are the portal Worker and
the static-edge Worker under `deploy/cloudflare/`.
