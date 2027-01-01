# Warmbly — Cloudflare edition

A Cloudflare-native Warmbly: one Worker serving the dashboard, REST API,
campaign/warmup engines, and tracking, backed by D1, Queues, and Cron.
Transport is **simulated** — sends are scheduled and recorded, not
delivered, until a mailbox provider is connected. Full rationale, parity
matrix, and deploy guide: [`../docs/CLOUDFLARE.md`](../docs/CLOUDFLARE.md).

## Quickstart

```bash
cd cloudflare
npx wrangler secret put SESSION_SECRET   # session JWT + warmup token signing
npx wrangler secret put ENCRYPTION_KEY   # 32-byte base64/hex, credential encryption
npx wrangler secret put SETUP_TOKEN      # guards first-run setup
npx wrangler deploy
```

Then create the workspace (only works while no users exist):

```bash
curl -X POST https://warmbly.talltower100.workers.dev/api/setup \
  -H 'Content-Type: application/json' -H 'x-setup-token: <SETUP_TOKEN>' \
  -d '{"email":"you@example.com","password":"a-strong-password","name":"Your Name","org_name":"Your Workspace"}'
```

Sign in at https://warmbly.talltower100.workers.dev.

## Layout

- `src/index.js` — the entire app: UI, API, engines, tracking (no imports,
  no dependencies). Schema auto-migrates on first request.
- `wrangler.jsonc` — Worker `warmbly`, D1 `DB` (`warmbly-db`), Queue
  `JOBS` (`warmbly-jobs`), cron `*/5 * * * *`.
- `scripts/qa.mjs` — end-to-end QA against a deployed Worker.

## Scripts

```bash
npm run build   # node --check the Worker + QA script (Workers Builds runs this)
npm run deploy  # wrangler deploy
npm run qa      # WARMBLY_EMAIL=... WARMBLY_PASSWORD=... npm run qa
```

Workers Builds: root directory `/cloudflare`, build `npm run build`,
deploy `npx wrangler deploy`.

Workers Builds: pushes to `main` auto-build (`npm run build`) and deploy (`npx wrangler deploy`) from `/cloudflare`.
