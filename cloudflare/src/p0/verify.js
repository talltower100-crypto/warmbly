// S16 — Email verification + shared bounce-risk list.
// Built-in checks (syntax, MX, disposable, role, catch-all signal) always
// run. Mailbox-level depth comes only from a configured provider (generic
// HTTP or a named preset) with the workspace's own encrypted key — SMTP
// probing is never done from Cloudflare IPs. Without a key the provider
// gate is reported honestly and built-in results still return.
import { dnsQuery, parseMx, classifyEsp, debitCreditsAdapter } from "./deliverability.js";
import { requireWrite } from "./shared.js";

const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };

export const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.net", "10minutemail.com", "tempmail.com",
  "temp-mail.org", "throwawaymail.com", "yopmail.com", "getnada.com", "nada.email", "sharklasers.com",
  "guerrillamailblock.com", "grr.la", "pokemail.net", "spam4.me", "bccto.me", "chacuo.net",
  "dispostable.com", "maildrop.cc", "mailnesia.com", "mintemail.com", "mohmal.com", "mytemp.email",
  "tempinbox.com", "trashmail.com", "trashmail.net", "wegwerfmail.de", "fakeinbox.com", "mailcatch.com",
  "inboxbear.com", "emailondeck.com", "temp-mail.io", "burnermail.io", "anonbox.net", "harakirimail.com",
  "jetable.org", "luxusmail.org", "mailsac.com", "minuteinbox.com", "moakt.com", "mt2015.com",
  "nowmymail.com", "spambog.com", "tempr.email", "throwaway.email", "tmpmail.org", "tmail.ws",
]);
export const ROLE_LOCALPARTS = new Set([
  "admin", "administrator", "info", "support", "sales", "contact", "hello", "team", "office",
  "billing", "accounts", "marketing", "hr", "jobs", "careers", "press", "media", "legal",
  "privacy", "abuse", "postmaster", "webmaster", "hostmaster", "noreply", "no-reply", "donotreply",
  "enquiries", "inquiries", "help", "service", "customerservice", "customersupport", "feedback",
  "newsletter", "notifications", "alerts", "system", "root", "security", "compliance", "orders",
]);
const TYPO_DOMAINS = {
  "gmial.com": "gmail.com", "gmal.com": "gmail.com", "gmail.co": "gmail.com", "gnail.com": "gmail.com",
  "yahooo.com": "yahoo.com", "yaho.com": "yahoo.com", "hotmial.com": "hotmail.com",
  "hotmal.com": "hotmail.com", "outlok.com": "outlook.com", "outlook.co": "outlook.com",
  "icloud.co": "icloud.com", "aol.co": "aol.com",
};
const FREE_DOMAINS = new Set(["gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "icloud.com",
  "aol.com", "proton.me", "protonmail.com", "gmx.com", "mail.com", "yandex.com", "live.com", "msn.com"]);
// Domains widely configured catch-all; signal only, never proof.
const CATCH_ALL_SIGNAL_DOMAINS = new Set(["example.com", "test.com", "yourdomain.com", "domain.com"]);

export function checkSyntax(email) {
  const e = String(email || "").trim().toLowerCase();
  const issues = [];
  if (!e) issues.push("Address is empty");
  if (e.length > 254) issues.push("Address is longer than 254 characters");
  const parts = e.split("@");
  if (parts.length !== 2) issues.push("Address must contain exactly one @");
  const [local, domain] = parts;
  if (local) {
    if (local.length > 64) issues.push("Local part is longer than 64 characters");
    if (/^\.|\.$|\.\./.test(local)) issues.push("Local part has leading, trailing, or doubled dots");
    if (!/^[a-z0-9!#$%&'*+\-/=?^_`{|}~.]+$/.test(local)) issues.push("Local part contains invalid characters");
  }
  if (domain) {
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
      issues.push("Domain is not a valid hostname");
    }
    const tld = domain.split(".").pop();
    if (!/^[a-z]{2,}$/.test(tld)) issues.push("Top-level domain looks invalid");
  }
  return { valid: issues.length === 0, email: e, local: local || null, domain: domain || null, issues };
}

// Provider presets. Each is called only when the workspace saved a key;
// a custom URL always overrides the preset endpoint (generic HTTP provider).
export const VERIFY_PROVIDERS = {
  generic: { name: "Generic HTTP provider", needs_url: true },
  millionverifier: { name: "MillionVerifier",
    url: (key, email) => "https://api.millionverifier.com/api/v3/?api=" + encodeURIComponent(key) + "&email=" + encodeURIComponent(email),
    map: (j) => ({ ok: "VALID", invalid: "INVALID", catch_all: "RISKY", unknown: "RISKY", disposable: "RISKY" })[String(j.result || "").toLowerCase()] || null },
  neverbounce: { name: "NeverBounce",
    url: (key, email) => "https://api.neverbounce.com/v4/single/check?key=" + encodeURIComponent(key) + "&email=" + encodeURIComponent(email),
    map: (j) => ({ valid: "VALID", invalid: "INVALID", catchall: "RISKY", unknown: "RISKY", disposable: "RISKY" })[String(j.result || "").toLowerCase()] || null },
  zerobounce: { name: "ZeroBounce",
    url: (key, email) => "https://api.zerobounce.net/v2/validate?api_key=" + encodeURIComponent(key) + "&email=" + encodeURIComponent(email),
    map: (j) => ({ valid: "VALID", invalid: "INVALID", "catch-all": "RISKY", unknown: "RISKY", "do_not_mail": "INVALID", spamtrap: "INVALID", abuse: "RISKY" })[String(j.status || "").toLowerCase()] || null },
};
function mapGeneric(j) {
  const raw = String((j && (j.status || j.result || j.verdict)) || "").toLowerCase();
  if (["valid", "ok", "deliverable", "safe"].includes(raw)) return "VALID";
  if (["invalid", "undeliverable", "bad", "spamtrap"].includes(raw)) return "INVALID";
  if (["risky", "catch_all", "catch-all", "catchall", "unknown", "disposable", "role"].includes(raw)) return "RISKY";
  if (j && typeof j.deliverable === "boolean") return j.deliverable ? "VALID" : "INVALID";
  return null;
}

async function readProviderConfig(env, orgId, deps) {
  const all = deps && deps.all ? deps.all : async (e, sql, ...binds) =>
    (await e.DB.prepare(sql).bind(...binds).all()).results || [];
  let rows = [];
  try { rows = await all(env, `SELECT key, value_encrypted, value_plain FROM org_settings WHERE org_id=?`, orgId); } catch {}
  const get = (k) => rows.find((r) => r.key === k) || null;
  const provider = (get("verify_provider") || {}).value_plain || null;
  const url = (get("verify_provider_url") || {}).value_plain || null;
  let apiKey = null;
  const keyRow = get("verify_api_key");
  if (keyRow && keyRow.value_encrypted && deps && deps.v2 && deps.v2.decryptText) {
    apiKey = await deps.v2.decryptText(keyRow.value_encrypted, env);
  } else if (keyRow && keyRow.value_plain) {
    apiKey = null; // never accept a plaintext-stored key
  }
  return { provider, url, api_key: apiKey, configured: !!(provider && apiKey && (url || VERIFY_PROVIDERS[provider])) };
}

async function callProvider(env, config, email, fetchFn) {
  const preset = VERIFY_PROVIDERS[config.provider] || VERIFY_PROVIDERS.generic;
  const doFetch = fetchFn || globalThis.fetch;
  try {
    let res;
    if (config.url) {
      res = await doFetch(config.url, { method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + config.api_key },
        body: JSON.stringify({ email }) });
    } else if (preset.url) {
      res = await doFetch(preset.url(config.api_key, email), { headers: { accept: "application/json" } });
    } else return { ok: false, error: "Provider URL is not configured" };
    if (!res || res.ok === false) return { ok: false, error: "Provider HTTP " + (res ? res.status : "no response") };
    const j = typeof res.json === "function" ? await res.json() : res;
    const status = (preset.map && preset.map(j)) || mapGeneric(j);
    if (!status) return { ok: false, error: "Provider response could not be interpreted" };
    return { ok: true, status, provider: config.provider,
      catch_all: /catch/i.test(String(j.result || j.status || "")),
      disposable: /disposable/i.test(String(j.result || j.status || "")) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}

// Core check, shared by the module and the standalone export.
export async function verifyEmailCore(env, orgId, email, opts = {}) {
  const deps = opts.deps || {};
  const syntax = checkSyntax(email);
  const checks = { syntax: syntax.valid, syntax_issues: syntax.issues, mx: null, mx_hosts: [],
    disposable: false, role: false, catch_all_signal: false, free_provider: false,
    typo_suggestion: null, esp: null, seg: null, provider: null, provider_status: null };
  if (!syntax.valid) {
    return { email: syntax.email, status: "INVALID", checks, reason: syntax.issues[0] || "Invalid address format",
      provider_used: false, byok: false };
  }
  const domain = syntax.domain;
  checks.disposable = DISPOSABLE_DOMAINS.has(domain);
  checks.role = ROLE_LOCALPARTS.has(syntax.local.split("+")[0]);
  checks.free_provider = FREE_DOMAINS.has(domain);
  checks.typo_suggestion = TYPO_DOMAINS[domain] || null;
  checks.catch_all_signal = CATCH_ALL_SIGNAL_DOMAINS.has(domain);

  const mxRes = await dnsQuery(domain, "MX", opts.dnsFetch || deps.dnsFetch || null);
  const mx = parseMx(mxRes.answers);
  checks.mx_hosts = mx.map((m) => m.host);
  checks.mx = mx.length > 0 && !(mx.length === 1 && mx[0].host === "");
  const espInfo = classifyEsp(mx);
  checks.esp = espInfo.esp; checks.seg = espInfo.seg;
  if (mxRes.error) checks.mx_error = mxRes.error;

  const config = opts.provider_config || await readProviderConfig(env, orgId, deps);
  checks.provider = config.provider || null;
  checks.provider_status = config.configured ? "configured"
    : config.provider ? "not_configured_missing_key" : "not_configured";

  let status, reason;
  if (checks.typo_suggestion) { status = "RISKY"; reason = "Domain looks like a typo of " + checks.typo_suggestion; }
  else if (!checks.mx && !mxRes.error) { status = "INVALID"; reason = "Domain has no mail servers (MX records)"; }
  else if (checks.disposable) { status = "RISKY"; reason = "Disposable email domain"; }
  else if (checks.catch_all_signal) { status = "RISKY"; reason = "Domain accepts mail for any address (catch-all signal)"; }
  else if (checks.role) { status = "RISKY"; reason = "Role account (shared inbox such as info@ or sales@)"; }
  else if (mxRes.error) { status = "RISKY"; reason = "Mail servers could not be confirmed right now"; }
  else { status = "VALID"; reason = "Syntax and mail servers check out"; }

  let providerUsed = false;
  if (config.configured && status !== "INVALID") {
    const out = await callProvider(env, config, syntax.email, opts.providerFetch || deps.providerFetch || null);
    if (out.ok) {
      providerUsed = true;
      status = out.status;
      reason = "Provider verdict: " + out.status.toLowerCase();
      if (out.catch_all) checks.catch_all_signal = true;
      if (out.disposable) checks.disposable = true;
    } else {
      checks.provider_error = out.error;
      if (status === "VALID") { status = "RISKY"; reason = "Provider check failed, so mailbox existence is unconfirmed"; }
    }
  }
  return { email: syntax.email, status, checks, reason, provider_used: providerUsed,
    byok: !!config.configured, provider_status: checks.provider_status };
}

// Standalone export per contract: verifyEmailAddress(env, orgId, email).
// Uses env.DB + global fetch unless env.__p0deps carries injected deps.
export async function verifyEmailAddress(env, orgId, email, opts = {}) {
  return verifyEmailCore(env, orgId, email, { ...opts, deps: opts.deps || (env && env.__p0deps) || {} });
}

export function createVerify(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, isEmail, clampInt, sha256Hex } = deps;
  const CHUNK = 100;

  async function applyToLead(env, orgId, result) {
    const contact = await one(env, `SELECT id, status FROM contacts WHERE org_id=? AND email=?`, orgId, result.email);
    if (!contact) return false;
    await run(env, `UPDATE contacts SET verification_status=?, verification_checked_at=?, verification_detail=?,
      status=CASE WHEN ?='INVALID' AND status='active' THEN 'invalid' ELSE status END, updated_at=? WHERE id=?`,
      result.status, nowISO(), JSON.stringify({ reason: result.reason, checks: result.checks }),
      result.status, nowISO(), contact.id);
    return true;
  }

  async function recordResult(env, orgId, taskId, result, creditDebited) {
    await run(env, `INSERT INTO verification_results (id, org_id, task_id, email, status, reason, checks,
      provider, credit_debited, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      uid(), orgId, taskId, result.email, result.status, result.reason, JSON.stringify(result.checks),
      result.provider_used ? result.checks.provider : "built-in", creditDebited ? 0.5 : 0, nowISO());
    await applyToLead(env, orgId, result);
  }

  // Verify one address with credit handling: 0.5 credit on success only;
  // a workspace provider key (BYOK) bypasses the credit charge.
  async function verifyOne(env, orgId, email, taskId) {
    const result = await verifyEmailCore(env, orgId, email, { deps });
    let credit = { ok: true, amount: 0, deferred: false };
    if (!result.byok) {
      credit = await debitCreditsAdapter(deps, env, orgId, 0.5,
        { reason: "email_verification", ref: taskId || result.email });
      if (!credit.ok) return { ...result, credit_error: credit.error || "Insufficient credits" };
    }
    if (taskId) await recordResult(env, orgId, taskId, result, !result.byok);
    else await applyToLead(env, orgId, result);
    return { ...result, credit_debited: result.byok ? 0 : 0.5, credit };
  }

  async function createTask(env, orgId, kind, emails, source = {}) {
    const running = await one(env, `SELECT COUNT(*) AS n FROM verification_tasks
      WHERE org_id=? AND status IN ('queued','running')`, orgId);
    if (running && running.n >= 5) {
      return { error: "Five verification tasks are already running for this workspace. Wait for one to finish.", status: 429 };
    }
    const clean = [...new Set((emails || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))];
    const id = uid();
    const expires = new Date(Date.now() + 30 * 86400000).toISOString();
    await run(env, `INSERT INTO verification_tasks (id, org_id, kind, status, total, processed,
      valid_count, invalid_count, risky_count, source, emails, expires_at, created_at, updated_at)
      VALUES (?,?,?,'queued',?,0,0,0,0,?,?,?,?,?)`,
      id, orgId, kind, clean.length, JSON.stringify(source), JSON.stringify(clean), expires, nowISO(), nowISO());
    return { task: await one(env, `SELECT * FROM verification_tasks WHERE id=?`, id) };
  }

  async function processTask(env, task, limit = CHUNK) {
    const emails = parseJSON(task.emails, []);
    const done = new Set((await all(env, `SELECT email FROM verification_results WHERE task_id=?`, task.id)).map((r) => r.email));
    const pending = emails.filter((e) => !done.has(e));
    await run(env, `UPDATE verification_tasks SET status='running', updated_at=? WHERE id=?`, nowISO(), task.id);
    let creditError = null;
    for (const email of pending.slice(0, limit)) {
      const out = await verifyOne(env, task.org_id, email, task.id);
      if (out.credit_error) { creditError = out.credit_error; break; }
    }
    const counts = await one(env, `SELECT COUNT(*) AS processed,
      SUM(CASE WHEN status='VALID' THEN 1 ELSE 0 END) AS valid_count,
      SUM(CASE WHEN status='INVALID' THEN 1 ELSE 0 END) AS invalid_count,
      SUM(CASE WHEN status='RISKY' THEN 1 ELSE 0 END) AS risky_count
      FROM verification_results WHERE task_id=?`, task.id);
    const processed = counts ? counts.processed : 0;
    const complete = processed >= task.total;
    const status = creditError ? "partial" : complete ? "completed" : "partial";
    await run(env, `UPDATE verification_tasks SET status=?, processed=?, valid_count=?, invalid_count=?,
      risky_count=?, error=?, completed_at=?, updated_at=? WHERE id=?`,
      status, processed, counts.valid_count || 0, counts.invalid_count || 0, counts.risky_count || 0,
      creditError, complete ? nowISO() : null, nowISO(), task.id);
    return one(env, `SELECT * FROM verification_tasks WHERE id=?`, task.id);
  }

  const presentTask = (t) => t ? { ...t, emails: undefined, source: parseJSON(t.source, {}) } : null;

  async function bounceRiskHash(email) { return sha256Hex("bounce-risk:" + String(email || "").trim().toLowerCase()); }
  async function checkBounceRisk(env, orgId, email) {
    const optIn = await one(env, `SELECT enabled FROM bounce_risk_optins WHERE org_id=?`, orgId);
    if (!optIn || !optIn.enabled) return { risk: false, opted_in: false, reason: null };
    const hash = await bounceRiskHash(email);
    const row = await one(env, `SELECT * FROM bounce_risk_hashes WHERE email_hash=?`, hash);
    return { risk: !!row, opted_in: true, reason: row ? row.reason : null,
      reports: row ? row.reports : 0, status: row ? "Skipped" : null };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || !auth || seg[1] !== "verify") return null;
    const method = req.method, orgId = auth.org_id;
    const write = () => requireWrite(auth);

    if (method === "GET" && seg[2] === "provider") {
      const config = await readProviderConfig(env, orgId, deps);
      return json({ provider: config.provider, configured: config.configured,
        has_key: !!config.api_key, has_url: !!config.url,
        providers: Object.entries(VERIFY_PROVIDERS).map(([id, p]) => ({ id, name: p.name, needs_url: !!p.needs_url })),
        note: config.configured
          ? "Mailbox-level verification runs through your provider key, so no credits are charged."
          : "No provider key saved. Built-in syntax, mail-server, disposable, and role checks still run; mailbox existence needs a provider." });
    }
    if ((method === "PUT" || method === "POST" || method === "PATCH") && seg[2] === "provider") {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      if (d.provider && !VERIFY_PROVIDERS[d.provider]) return fail("Unknown verification provider.");
      const put = async (key, plain, encrypted) => {
        await run(env, `INSERT INTO org_settings (org_id, key, value_encrypted, value_plain, updated_at)
          VALUES (?,?,?,?,?) ON CONFLICT(org_id, key) DO UPDATE SET value_encrypted=excluded.value_encrypted,
          value_plain=excluded.value_plain, updated_at=excluded.updated_at`,
          orgId, key, encrypted || null, plain || null, nowISO());
      };
      if (d.provider !== undefined) await put("verify_provider", d.provider || null, null);
      if (d.url !== undefined) await put("verify_provider_url", d.url || null, null);
      if (d.api_key) {
        const encrypted = await deps.encryptCredential(String(d.api_key), env);
        if (!encrypted) return fail("Encryption is not configured on this workspace, so the key cannot be stored safely.", 503);
        await put("verify_api_key", null, encrypted);
      }
      const config = await readProviderConfig(env, orgId, deps);
      return json({ provider: config.provider, configured: config.configured, has_key: !!config.api_key });
    }

    if (seg[2] === "bounce-risk") {
      if (method === "GET" && !seg[3]) {
        const optIn = await one(env, `SELECT enabled FROM bounce_risk_optins WHERE org_id=?`, orgId);
        return json({ opted_in: !!(optIn && optIn.enabled),
          note: "Only hashed addresses are shared. Raw addresses never leave your workspace." });
      }
      if (method === "POST" && seg[3] === "opt-in") {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        await run(env, `INSERT INTO bounce_risk_optins (org_id, enabled, updated_at) VALUES (?,?,?)
          ON CONFLICT(org_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at`,
          orgId, d.enabled ? 1 : 0, nowISO());
        return json({ opted_in: !!d.enabled });
      }
      if (method === "POST" && seg[3] === "report") {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        if (!isEmail(d.email || "")) return fail("Provide the bounced email address.");
        const optIn = await one(env, `SELECT enabled FROM bounce_risk_optins WHERE org_id=?`, orgId);
        if (!optIn || !optIn.enabled) return fail("Opt in to the shared bounce-risk list before reporting.", 422);
        const hash = await bounceRiskHash(d.email);
        await run(env, `INSERT INTO bounce_risk_hashes (email_hash, reason, reports, first_reported_at, last_reported_at)
          VALUES (?,?,1,?,?) ON CONFLICT(email_hash) DO UPDATE SET reports=reports+1,
          reason=excluded.reason, last_reported_at=excluded.last_reported_at`,
          hash, d.reason || "hard_bounce", nowISO(), nowISO());
        return json({ reported: true, stored: "hash_only" });
      }
      if (method === "POST" && seg[3] === "check") {
        const d = await bodyJSON(req);
        if (!d.email) return fail("Provide an email address to check.");
        return json(await checkBounceRisk(env, orgId, d.email));
      }
      return null;
    }

    if (method === "POST" && !seg[2]) {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      if (!d.email) return fail("Provide an email address to verify.");
      const out = await verifyOne(env, orgId, d.email, null);
      if (out.credit_error) return fail(out.credit_error, 402);
      return json(out);
    }
    if (method === "POST" && (seg[2] === "bulk" || seg[2] === "standalone")) {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      const emails = Array.isArray(d.emails) ? d.emails : [];
      const max = seg[2] === "standalone" ? 100 : 1000;
      if (!emails.length) return fail("Provide a list of email addresses.");
      if (emails.length > max) return fail("At most " + max + " addresses per " + seg[2] + " call.");
      const created = await createTask(env, orgId, seg[2], emails, d.source || {});
      if (created.error) return fail(created.error, created.status || 400);
      const task = await processTask(env, created.task, seg[2] === "standalone" ? 100 : CHUNK);
      const results = await all(env, `SELECT email, status, reason, credit_debited FROM verification_results
        WHERE task_id=? ORDER BY created_at ASC LIMIT 1000`, task.id);
      return json({ ...presentTask(task), results }, 201);
    }
    if (method === "POST" && seg[2] === "hooks" && (seg[3] === "on-upload" || seg[3] === "in-campaign")) {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      let contacts = [];
      if (seg[3] === "on-upload") {
        contacts = d.list_id
          ? await all(env, `SELECT c.* FROM list_contacts lc JOIN contacts c ON c.id=lc.contact_id
              WHERE lc.org_id=? AND lc.list_id=? LIMIT 1000`, orgId, d.list_id)
          : await all(env, `SELECT * FROM contacts WHERE org_id=? AND (verification_status IS NULL OR verification_status='NOT_CHECKED')
              ORDER BY created_at DESC LIMIT 1000`, orgId);
      } else {
        if (!d.campaign_id) return fail("Provide the campaign to verify.");
        const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, d.campaign_id, orgId);
        if (!campaign) return fail("Campaign not found", 404);
        contacts = campaign.list_id
          ? await all(env, `SELECT c.* FROM list_contacts lc JOIN contacts c ON c.id=lc.contact_id
              WHERE lc.org_id=? AND lc.list_id=? AND c.status='active'
              AND c.id NOT IN (SELECT contact_id FROM scheduled_sends WHERE campaign_id=? AND contact_id IS NOT NULL)
              LIMIT 1000`, orgId, campaign.list_id, d.campaign_id)
          : [];
      }
      const created = await createTask(env, orgId, seg[3] === "on-upload" ? "on_upload" : "in_campaign",
        contacts.map((c) => c.email), { list_id: d.list_id || null, campaign_id: d.campaign_id || null });
      if (created.error) return fail(created.error, created.status || 400);
      const task = d.process_now === false ? created.task : await processTask(env, created.task, CHUNK);
      return json({ ...presentTask(task), campaign_waits: seg[3] === "in-campaign" && task.status !== "completed" }, 201);
    }
    if (method === "GET" && seg[2] === "campaign-gate" && seg[3]) {
      const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!campaign) return fail("Campaign not found", 404);
      const running = await one(env, `SELECT * FROM verification_tasks WHERE org_id=? AND kind='in_campaign'
        AND status IN ('queued','running','partial') ORDER BY created_at DESC LIMIT 1`, orgId);
      const risky = campaign.list_id ? await one(env, `SELECT COUNT(*) AS n FROM list_contacts lc
        JOIN contacts c ON c.id=lc.contact_id WHERE lc.list_id=? AND c.verification_status='RISKY'`, campaign.list_id) : null;
      const invalid = campaign.list_id ? await one(env, `SELECT COUNT(*) AS n FROM list_contacts lc
        JOIN contacts c ON c.id=lc.contact_id WHERE lc.list_id=? AND c.verification_status='INVALID'`, campaign.list_id) : null;
      const riskyAllowed = campaign.verify_risky_allowed === 1;
      return json({ campaign_id: seg[3],
        blocked: !!(running && parseJSON(running.source, {}).campaign_id === seg[3]),
        reason: running && parseJSON(running.source, {}).campaign_id === seg[3]
          ? "Verification is still running for this campaign." : null,
        risky_count: risky ? risky.n : 0, invalid_count: invalid ? invalid.n : 0,
        risky_allowed: riskyAllowed, invalid_auto_skipped: true });
    }
    if (method === "GET" && seg[2] === "tasks" && !seg[3]) {
      const rows = await all(env, `SELECT * FROM verification_tasks WHERE org_id=? ORDER BY created_at DESC LIMIT 100`, orgId);
      return json(rows.map(presentTask));
    }
    if (seg[2] === "tasks" && seg[3]) {
      const task = await one(env, `SELECT * FROM verification_tasks WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!task) return fail("Verification task not found", 404);
      if (method === "GET" && !seg[4]) return json(presentTask(task));
      if (method === "GET" && seg[4] === "results") {
        const rows = await all(env, `SELECT * FROM verification_results WHERE task_id=? AND org_id=?
          ORDER BY created_at ASC LIMIT 1000`, task.id, orgId);
        return json(rows.map((r) => ({ ...r, checks: parseJSON(r.checks, {}) })));
      }
      if (method === "POST" && seg[4] === "resume") {
        const w = write(); if (w) return w;
        return json(presentTask(await processTask(env, task, CHUNK)));
      }
    }
    return null;
  }

  async function queue(env, body) {
    if (!body || body.type !== "verification_task" || !body.task_id) return false;
    const task = await one(env, `SELECT * FROM verification_tasks WHERE id=?`, body.task_id);
    if (task) await processTask(env, task, CHUNK);
    return true;
  }

  async function cron(env) {
    try {
      await run(env, `DELETE FROM verification_results WHERE task_id IN
        (SELECT id FROM verification_tasks WHERE expires_at<?)`, nowISO());
      await run(env, `DELETE FROM verification_tasks WHERE expires_at<?`, nowISO());
      const tasks = await all(env, `SELECT * FROM verification_tasks WHERE status IN ('queued','partial')
        ORDER BY created_at ASC LIMIT 5`);
      for (const task of tasks) {
        if (task.error && /credit/i.test(task.error)) continue;
        await processTask(env, task, CHUNK);
      }
    } catch {}
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS verification_tasks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'bulk', status TEXT NOT NULL DEFAULT 'queued', total INTEGER NOT NULL DEFAULT 0,
        processed INTEGER NOT NULL DEFAULT 0, valid_count INTEGER NOT NULL DEFAULT 0,
        invalid_count INTEGER NOT NULL DEFAULT 0, risky_count INTEGER NOT NULL DEFAULT 0,
        source TEXT, emails TEXT, error TEXT, expires_at TEXT, completed_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS verification_results (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        task_id TEXT, email TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, checks TEXT, provider TEXT,
        credit_debited REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS bounce_risk_hashes (email_hash TEXT PRIMARY KEY, reason TEXT,
        reports INTEGER NOT NULL DEFAULT 1, first_reported_at TEXT, last_reported_at TEXT)`,
      `CREATE TABLE IF NOT EXISTS bounce_risk_optins (org_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_verify_tasks_org ON verification_tasks(org_id, status, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_verify_results_task ON verification_results(task_id, status)`,
    ],
    columns: {
      contacts: [["verification_status", "TEXT NOT NULL DEFAULT 'NOT_CHECKED'"],
        ["verification_checked_at", "TEXT"], ["verification_detail", "TEXT"]],
      campaigns: [["verify_risky_allowed", "INTEGER NOT NULL DEFAULT 0"],
        ["verify_before_send", "INTEGER NOT NULL DEFAULT 0"]],
    },
    routes, cron, queue,
    hooks: {
      contacts_imported: async (env, ctx) => {
        const orgId = ctx.org_id || ctx.orgId;
        const emails = ctx.emails || (ctx.email ? [ctx.email] : []);
        if (!orgId || !emails.length) return null;
        const created = await createTask(env, orgId, "on_upload", emails, { list_id: ctx.list_id || null });
        return created.task ? processTask(env, created.task, CHUNK) : null;
      },
      campaign_launch: async (env, ctx) => {
        const orgId = ctx.org_id || ctx.orgId;
        if (!orgId || !ctx.campaign_id) return null;
        const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, ctx.campaign_id, orgId);
        if (!campaign || !campaign.verify_before_send || !campaign.list_id) return null;
        const contacts = await all(env, `SELECT c.email FROM list_contacts lc JOIN contacts c ON c.id=lc.contact_id
          WHERE lc.org_id=? AND lc.list_id=? AND (c.verification_status IS NULL OR c.verification_status='NOT_CHECKED') LIMIT 1000`, orgId, campaign.list_id);
        if (!contacts.length) return null;
        const created = await createTask(env, orgId, "in_campaign", contacts.map((c) => c.email),
          { campaign_id: ctx.campaign_id });
        return created.task ? processTask(env, created.task, CHUNK) : null;
      },
    },
    verifyOne, checkBounceRisk,
    shouldSkipForBounceRisk: async (env, orgId, email) => (await checkBounceRisk(env, orgId, email)).risk,
    ui: "",
    openapi: [
      { method: "POST", path: "/api/verify", summary: "Verify one email address (0.5 credit, BYOK bypass)", tag: "Verification" },
      { method: "POST", path: "/api/verify/bulk", summary: "Bulk verification up to 1,000 addresses", tag: "Verification" },
      { method: "POST", path: "/api/verify/standalone", summary: "Standalone list verification up to 100 per call, partial results", tag: "Verification" },
      { method: "GET", path: "/api/verify/tasks", summary: "Verification tasks (30-day retention, 5 concurrent per workspace)", tag: "Verification" },
      { method: "GET", path: "/api/verify/tasks/{id}/results", summary: "Verification results for a task", tag: "Verification" },
      { method: "POST", path: "/api/verify/hooks/on-upload", summary: "Start on-upload verification for a list", tag: "Verification" },
      { method: "POST", path: "/api/verify/hooks/in-campaign", summary: "Verify uncontacted campaign leads; campaign waits", tag: "Verification" },
      { method: "GET", path: "/api/verify/campaign-gate/{campaignId}", summary: "Campaign launch gate from verification state", tag: "Verification" },
      { method: "GET", path: "/api/verify/provider", summary: "Verification provider configuration state", tag: "Verification" },
      { method: "PUT", path: "/api/verify/provider", summary: "Save provider and encrypted API key", tag: "Verification" },
      { method: "POST", path: "/api/verify/bounce-risk/opt-in", summary: "Opt in or out of the shared hashed bounce-risk list", tag: "Verification" },
      { method: "POST", path: "/api/verify/bounce-risk/report", summary: "Report a hard bounce (hash only)", tag: "Verification" },
      { method: "POST", path: "/api/verify/bounce-risk/check", summary: "Check the shared bounce-risk list", tag: "Verification" },
    ],
  };
}
