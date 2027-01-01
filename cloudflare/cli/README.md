# Warmbly CLI

Thin JSON-output CLI over the Warmbly REST API. No dependencies; Node 18+.

```bash
export WARMBLY_API_KEY="your-api-key"          # Settings → API keys
export WARMBLY_BASE_URL="https://warmbly.talltower100.workers.dev"  # optional
export WARMBLY_WORKSPACE_ID="..."              # optional

node cli/warmbly.mjs campaigns list --limit 20
node cli/warmbly.mjs campaigns launch <campaign-id>
node cli/warmbly.mjs leads list --search acme
node cli/warmbly.mjs leads create --data '{"email":"a@acme.com","first_name":"Ada"}'
node cli/warmbly.mjs mailboxes test <mailbox-id>
node cli/warmbly.mjs inbox reply <message-id> --data '{"body":"Thanks — Thursday works."}'
node cli/warmbly.mjs analytics overview
node cli/warmbly.mjs credits balance
node cli/warmbly.mjs webhooks create --data '{"name":"CRM","url":"https://example.com/hook","event_type":"email.replied"}'
node cli/warmbly.mjs tags attach <tag-id> --data '{"contact_id":"..."}'
node cli/warmbly.mjs labels apply <label-id> --data '{"contact_id":"..."}'
node cli/warmbly.mjs send --to a@acme.com --subject "Hello" --body "One-off note"
node cli/warmbly.mjs verify a@acme.com
node cli/warmbly.mjs dns acme.com
node cli/warmbly.mjs integrations list
node cli/warmbly.mjs developer count
```

Output is always JSON on stdout (pipe to `jq`). Errors are JSON on stderr
with a non-zero exit code. Confirm before launching campaigns or sending —
the CLI does exactly what you tell it.
