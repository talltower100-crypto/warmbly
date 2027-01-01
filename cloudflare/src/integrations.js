// Warmbly v2 — Integrations (Slack, HubSpot, Pipedrive, Zapier/Make).
// Credentials arrive as arguments from org settings; nothing is stored or
// logged here. All network goes through opts.fetchFn || fetch, and every
// function returns a result object instead of throwing.

async function readJson(res) {
  try {
    if (res && typeof res.json === "function") return await res.json();
  } catch { /* fall through */ }
  try {
    if (res && typeof res.text === "function") {
      const t = await res.text();
      return t ? JSON.parse(t) : null;
    }
  } catch { /* ignore */ }
  return null;
}

function errorDetail(data, status, label) {
  const msg =
    data?.message ||
    data?.error?.message ||
    data?.error ||
    data?.errors?.[0]?.message;
  const clean = typeof msg === "string" ? msg.slice(0, 200) : "";
  return clean ? `${label} ${status}: ${clean}` : `${label} request failed (${status})`;
}

const pick = (obj, keys) => {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
  }
  return undefined;
};

// --- Slack ------------------------------------------------------------------

export function isSlackWebhookUrl(url) {
  return typeof url === "string" && url.startsWith("https://hooks.slack.com/");
}

function slackText(event, payload = {}) {
  const who =
    pick(payload, ["contact_email", "email", "from", "contact_name", "name"]) || "a contact";
  const campaign = pick(payload, ["campaign_name", "campaign"]);
  switch (event) {
    case "reply_received": {
      const subject = pick(payload, ["subject"]);
      const snippet = pick(payload, ["snippet", "preview", "body"]);
      let text = `:speech_balloon: New reply from ${who}`;
      if (campaign) text += ` (campaign: ${campaign})`;
      if (subject) text += `\nSubject: ${subject}`;
      if (snippet) text += `\n> ${String(snippet).slice(0, 300)}`;
      return text;
    }
    case "bounce": {
      const reason = pick(payload, ["reason", "error", "detail"]);
      let text = `:warning: Email to ${who} bounced`;
      if (campaign) text += ` (campaign: ${campaign})`;
      if (reason) text += `\nReason: ${reason}`;
      return text;
    }
    case "campaign_completed": {
      let text = `:white_check_mark: Campaign completed: ${campaign || "Untitled campaign"}`;
      const sent = pick(payload, ["sent", "sent_count", "total_sent"]);
      const replies = pick(payload, ["replies", "reply_count", "total_replies"]);
      if (sent !== undefined) text += `\nSent: ${sent}`;
      if (replies !== undefined) text += `\nReplies: ${replies}`;
      return text;
    }
    case "warmup_quarantine": {
      const mailbox = pick(payload, ["mailbox_email", "mailbox", "email"]) || "a mailbox";
      const reason = pick(payload, ["reason", "detail"]);
      let text = `:no_entry: Mailbox quarantined from warmup: ${mailbox}`;
      if (reason) text += `\nReason: ${reason}`;
      return text;
    }
    case "deal_stage_changed": {
      const deal = pick(payload, ["deal_title", "title", "deal", "name"]) || "A deal";
      const from = pick(payload, ["from_stage", "previous_stage", "from"]);
      const to = pick(payload, ["to_stage", "new_stage", "stage", "to"]);
      let text = `:chart_with_upwards_trend: Deal stage changed: ${deal}`;
      if (from || to) text += `\n${from || "?"} -> ${to || "?"}`;
      return text;
    }
    case "unsubscribe": {
      let text = `:wave: ${who} unsubscribed`;
      if (campaign) text += ` (campaign: ${campaign})`;
      return text;
    }
    default: {
      let text = `Warmbly event: ${event}`;
      const details = Object.entries(payload || {})
        .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
        .slice(0, 6)
        .map(([k, v]) => `${k}: ${String(v).slice(0, 120)}`);
      if (details.length) text += `\n${details.join("\n")}`;
      return text;
    }
  }
}

export async function notifySlack(webhookUrl, event, payload = {}, opts = {}) {
  if (!isSlackWebhookUrl(webhookUrl)) {
    return { ok: false, error: "Slack webhook URL must start with https://hooks.slack.com/" };
  }
  const fetchFn = opts.fetchFn || fetch;
  try {
    const res = await fetchFn(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: slackText(event, payload || {}) }),
    });
    if (!res.ok) return { ok: false, status: res.status, error: `Slack webhook returned ${res.status}` };
    return { ok: true, status: res.status };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// --- Connection tests --------------------------------------------------------

export async function testIntegration(provider, config = {}, opts = {}) {
  const fetchFn = opts.fetchFn || fetch;
  const token = config?.token || config?.api_key || config?.apiKey;
  try {
    switch (provider) {
      case "slack": {
        const url = config?.webhook_url || config?.webhookUrl;
        if (!url) return { ok: false, detail: "Slack webhook URL not configured" };
        if (!isSlackWebhookUrl(url)) {
          return { ok: false, detail: "Slack webhook URL must start with https://hooks.slack.com/" };
        }
        const res = await fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Warmbly connection test" }),
        });
        return res.ok
          ? { ok: true, detail: "Slack webhook accepted the test message" }
          : { ok: false, detail: `Slack webhook returned ${res.status}` };
      }
      case "hubspot": {
        if (!token) return { ok: false, detail: "HubSpot token not configured" };
        const res = await fetchFn("https://api.hubapi.com/crm/v3/objects/contacts?limit=1", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) return { ok: true, detail: "Connected to HubSpot" };
        return { ok: false, detail: errorDetail(await readJson(res), res.status, "HubSpot") };
      }
      case "pipedrive": {
        if (!token) return { ok: false, detail: "Pipedrive API token not configured" };
        const res = await fetchFn(
          `https://api.pipedrive.com/v1/users/me?api_token=${encodeURIComponent(token)}`,
        );
        if (res.ok) return { ok: true, detail: "Connected to Pipedrive" };
        return { ok: false, detail: errorDetail(await readJson(res), res.status, "Pipedrive") };
      }
      case "openai": {
        if (!token) return { ok: false, detail: "OpenAI API key not configured" };
        const res = await fetchFn("https://api.openai.com/v1/models", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) return { ok: true, detail: "Connected to OpenAI" };
        return { ok: false, detail: errorDetail(await readJson(res), res.status, "OpenAI") };
      }
      case "stripe": {
        const secretKey = config?.secret_key || config?.secretKey || token;
        if (!secretKey) return { ok: false, detail: "Stripe secret key not configured" };
        const res = await fetchFn("https://api.stripe.com/v1/balance", {
          headers: { Authorization: "Basic " + btoa(String(secretKey) + ":") },
        });
        if (res.ok) return { ok: true, detail: "Connected to Stripe" };
        return { ok: false, detail: errorDetail(await readJson(res), res.status, "Stripe") };
      }
      default:
        return { ok: false, detail: `Unknown integration provider: ${provider}` };
    }
  } catch (e) {
    return { ok: false, detail: String(e?.message || e) };
  }
}

// --- HubSpot sync --------------------------------------------------------------

function splitName(contact) {
  let first = pick(contact, ["first_name", "firstname", "firstName"]);
  let last = pick(contact, ["last_name", "lastname", "lastName"]);
  if (!first && !last && contact?.name) {
    const parts = String(contact.name).trim().split(/\s+/);
    first = parts[0];
    last = parts.slice(1).join(" ") || undefined;
  }
  return { first, last };
}

export async function syncHubSpot(token, { contacts = [], deals = [] } = {}, opts = {}) {
  const out = { ok: false, contacts_synced: 0, deals_synced: 0, errors: [] };
  if (!token) {
    out.errors.push("HubSpot token not configured");
    return out;
  }
  const fetchFn = opts.fetchFn || fetch;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const base = "https://api.hubapi.com/crm/v3/objects";

  for (const contact of (contacts || []).slice(0, 100)) {
    const email = pick(contact, ["email", "contact_email"]);
    if (!email) {
      out.errors.push("contact skipped: missing email");
      continue;
    }
    try {
      const { first, last } = splitName(contact);
      const properties = { email: String(email) };
      if (first) properties.firstname = String(first);
      if (last) properties.lastname = String(last);
      const company = pick(contact, ["company", "company_name", "organization"]);
      if (company) properties.company = String(company);
      const jobtitle = pick(contact, ["job_title", "jobtitle", "title"]);
      if (jobtitle) properties.jobtitle = String(jobtitle);

      const searchRes = await fetchFn(`${base}/contacts/search`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: String(email) }] }],
          properties: ["email"],
          limit: 1,
        }),
      });
      const searchData = await readJson(searchRes);
      if (!searchRes.ok) {
        out.errors.push(`contact ${email}: ${errorDetail(searchData, searchRes.status, "HubSpot search")}`);
        continue;
      }
      const existingId = searchData?.results?.[0]?.id;
      const res = existingId
        ? await fetchFn(`${base}/contacts/${existingId}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ properties }),
          })
        : await fetchFn(`${base}/contacts`, {
            method: "POST",
            headers,
            body: JSON.stringify({ properties }),
          });
      if (!res.ok) {
        out.errors.push(`contact ${email}: ${errorDetail(await readJson(res), res.status, "HubSpot")}`);
        continue;
      }
      out.contacts_synced++;
    } catch (e) {
      out.errors.push(`contact ${email}: ${String(e?.message || e)}`);
    }
  }

  for (const deal of (deals || []).slice(0, 100)) {
    const name = pick(deal, ["dealname", "title", "name", "deal_title"]);
    if (!name) {
      out.errors.push("deal skipped: missing name");
      continue;
    }
    try {
      const properties = { dealname: String(name) };
      const amount = pick(deal, ["amount", "value"]);
      if (amount !== undefined) properties.amount = String(amount);
      const pipeline = pick(deal, ["pipeline"]);
      if (pipeline) properties.pipeline = String(pipeline);
      const stage = pick(deal, ["dealstage", "stage", "stage_name"]);
      if (stage) properties.dealstage = String(stage);
      const res = await fetchFn(`${base}/deals`, {
        method: "POST",
        headers,
        body: JSON.stringify({ properties }),
      });
      if (!res.ok) {
        out.errors.push(`deal ${name}: ${errorDetail(await readJson(res), res.status, "HubSpot")}`);
        continue;
      }
      out.deals_synced++;
    } catch (e) {
      out.errors.push(`deal ${name}: ${String(e?.message || e)}`);
    }
  }

  out.ok = out.errors.length === 0;
  return out;
}

// --- Pipedrive sync --------------------------------------------------------------

export async function syncPipedrive(token, { contacts = [], deals = [] } = {}, opts = {}) {
  const out = { ok: false, contacts_synced: 0, deals_synced: 0, errors: [] };
  if (!token) {
    out.errors.push("Pipedrive API token not configured");
    return out;
  }
  const fetchFn = opts.fetchFn || fetch;
  const auth = `api_token=${encodeURIComponent(token)}`;
  const base = "https://api.pipedrive.com/v1";
  const jsonHeaders = { "Content-Type": "application/json" };

  for (const contact of (contacts || []).slice(0, 100)) {
    const email = pick(contact, ["email", "contact_email"]);
    if (!email) {
      out.errors.push("contact skipped: missing email");
      continue;
    }
    try {
      const { first, last } = splitName(contact);
      const name =
        pick(contact, ["name"]) ||
        [first, last].filter(Boolean).join(" ") ||
        String(email).split("@")[0];
      const person = { name: String(name), email: [{ value: String(email), primary: true }] };
      const phone = pick(contact, ["phone"]);
      if (phone) person.phone = [{ value: String(phone), primary: true }];

      const searchRes = await fetchFn(
        `${base}/persons/search?term=${encodeURIComponent(email)}&fields=email&exact_match=true&${auth}`,
      );
      const searchData = await readJson(searchRes);
      if (!searchRes.ok) {
        out.errors.push(`contact ${email}: ${errorDetail(searchData, searchRes.status, "Pipedrive search")}`);
        continue;
      }
      const existingId = searchData?.data?.items?.[0]?.item?.id;
      const res = existingId
        ? await fetchFn(`${base}/persons/${existingId}?${auth}`, {
            method: "PUT",
            headers: jsonHeaders,
            body: JSON.stringify(person),
          })
        : await fetchFn(`${base}/persons?${auth}`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify(person),
          });
      if (!res.ok) {
        out.errors.push(`contact ${email}: ${errorDetail(await readJson(res), res.status, "Pipedrive")}`);
        continue;
      }
      out.contacts_synced++;
    } catch (e) {
      out.errors.push(`contact ${email}: ${String(e?.message || e)}`);
    }
  }

  for (const deal of (deals || []).slice(0, 100)) {
    const title = pick(deal, ["title", "name", "dealname", "deal_title"]);
    if (!title) {
      out.errors.push("deal skipped: missing title");
      continue;
    }
    try {
      const body = { title: String(title) };
      const value = pick(deal, ["value", "amount"]);
      if (value !== undefined) body.value = Number(value);
      body.currency = String(pick(deal, ["currency"]) || "USD");
      const stageId = pick(deal, ["stage_id", "stage"]);
      if (stageId !== undefined && /^\d+$/.test(String(stageId))) body.stage_id = Number(stageId);
      const res = await fetchFn(`${base}/deals?${auth}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        out.errors.push(`deal ${title}: ${errorDetail(await readJson(res), res.status, "Pipedrive")}`);
        continue;
      }
      out.deals_synced++;
    } catch (e) {
      out.errors.push(`deal ${title}: ${String(e?.message || e)}`);
    }
  }

  out.ok = out.errors.length === 0;
  return out;
}

// --- Zapier / Make -----------------------------------------------------------------

// Payload shape fired through the existing webhooks table for Zapier/Make
// catch hooks. The coordinator owns delivery; this just stamps the envelope.
export function zapierPayload(event, data) {
  return { event, data: data ?? {}, sent_at: new Date().toISOString() };
}
