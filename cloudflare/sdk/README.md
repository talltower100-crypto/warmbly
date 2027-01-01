# Warmbly SDK (JavaScript / TypeScript)

Thin wrapper over the Warmbly REST API. No dependencies, no build step;
types in `index.d.ts`, JSDoc in `index.mjs`.

```js
import { WarmblyClient } from "./index.mjs";

const warmbly = new WarmblyClient({
  apiKey: process.env.WARMBLY_API_KEY,          // or rely on the env var
  baseUrl: process.env.WARMBLY_BASE_URL,        // optional; hosted default
});

const campaigns = await warmbly.campaigns.list({ limit: 50 });
await warmbly.campaigns.launch(campaigns[0].id);          // confirm first!
const lead = await warmbly.leads.create({ email: "a@acme.com", first_name: "Ada" });
await warmbly.tags.attach(tagId, { contact_id: lead.id });
const check = await warmbly.verifyEmail("a@acme.com");
const dns = await warmbly.dnsCheck("acme.com");
const counts = await warmbly.developer.endpointCount();
```

Every resource (`campaigns`, `leads`, `mailboxes`, `inbox`, `tags`,
`labels`, `webhooks`, `lists`, `integrations`, …) exposes
`list/get/create/update/delete` plus named actions (`launch`, `pause`,
`reply`, `test`, `sync`, …). `warmbly.request(method, path, {query, body,
idempotencyKey})` reaches any endpoint directly, including compatibility
aliases (`/api/v1/...`, `/api/smartlead/...`, `/api/v2/...`,
`/api/emailbison/...`).

Responses unwrap the `{ ok, data }` envelope. Failures throw
`WarmblyError` with `.status` and the server message. A custom `fetchFn`
can be injected for tests or non-standard runtimes.
