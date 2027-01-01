// S12 — Deliverability vitals, ESP/SEG detection, recipient-domain caps,
// blocklist depth. DNS via DNS-over-HTTPS (Cloudflare resolver); the resolver
// is injectable (deps.dnsFetch or setDnsResolverForTests) so tests run on
// fixtures with no network. No SMTP probing anywhere in this module.
import { failCode, requireWrite, pageLimit } from "./shared.js";
import { debitCredits } from "./credits.js";
import { fireEvent } from "./webhooks2.js";
import { applyLabel } from "./labels.js";
import { findBlock } from "../blocklist.js";

// ---------- injectable DNS-over-HTTPS ----------
let dnsFetchOverride = null;
export function setDnsResolverForTests(fn) { dnsFetchOverride = fn || null; }

export async function dnsQuery(name, type, fetchFn) {
  const doFetch = fetchFn || dnsFetchOverride || globalThis.fetch;
  const clean = String(name || "").trim().replace(/\.$/, "");
  if (!clean) return { status: -1, answers: [], error: "empty name" };
  const url = "https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(clean) +
    "&type=" + encodeURIComponent(type || "A");
  try {
    const res = await doFetch(url, { headers: { accept: "application/dns-json" } });
    if (!res || (res.ok === false)) return { status: -1, answers: [], error: "resolver HTTP " + (res ? res.status : "no response") };
    const data = typeof res.json === "function" ? await res.json() : res;
    const answers = (data.Answer || []).map((a) => String(a.data == null ? "" : a.data));
    return { status: data.Status == null ? 0 : data.Status, answers, raw: data };
  } catch (e) {
    return { status: -1, answers: [], error: String((e && e.message) || e).slice(0, 200) };
  }
}
export const stripDot = (s) => String(s || "").trim().replace(/\.$/, "").toLowerCase();
export function parseMx(answers) {
  return (answers || []).map((a) => {
    const m = String(a).trim().match(/^(\d+)\s+(\S+)$/);
    return m ? { priority: parseInt(m[1], 10), host: stripDot(m[2]) } : { priority: 0, host: stripDot(a) };
  }).filter((r) => r.host).sort((x, y) => x.priority - y.priority);
}
export function parseTxt(answers) {
  return (answers || []).map((a) => {
    const parts = String(a).match(/"([^"]*)"/g);
    return parts ? parts.map((p) => p.slice(1, -1)).join("") : String(a).trim();
  });
}

// ---------- ESP / SEG classification ----------
export const SEG_GATEWAYS = [
  ["proofpoint", ["pphosted.com", "proofpoint.com", "proofpointessentials.com"]],
  ["mimecast", ["mimecast.com", "mimecast.co.za"]],
  ["barracuda", ["barracudanetworks.com", "barracuda.com", "cudasvc.com"]],
  ["cisco_ironport", ["iphmx.com", "ironport.com", "cisco.com"]],
  ["symantec", ["messagelabs.com", "symanteccloud.com"]],
  ["trend_micro", ["trendmicro.com", "tmes.trendmicro.com"]],
  ["fortinet", ["fortimail.com", "fortinet.com"]],
  ["sophos", ["sophos.com", "reflexion.net"]],
  ["hornetsecurity", ["hornetsecurity.com", "antispameurope.com"]],
  ["spamtitan", ["spamtitan.com"]],
  ["mailguard", ["mailguard.com.au"]],
  ["forcepoint", ["forcepoint.com", "websense.com"]],
  ["zix", ["zixcorp.com", "zix.com"]],
  ["appriver", ["appriver.com"]],
  ["fusemail", ["fusemail.com", "fusemail.net"]],
  ["google_postini", ["psmtp.com"]],
  ["microsoft_forefront", ["mail.global.frontbridge.com"]],
  ["acronis", ["acronis.com"]],
  ["vipre", ["vipre.com"]],
  ["trustwave", ["trustwave.com"]],
  ["clearswift", ["clearswift.com"]],
  ["watchguard", ["watchguard.com"]],
];
const GOOGLE_MX = ["aspmx.l.google.com", "googlemail.com", "google.com", "smtp.google.com"];
const MICROSOFT_MX = ["mail.protection.outlook.com", "protection.outlook.com", "outlook.com", "microsoft.com", "hotmail.com"];

export function classifySeg(mxHosts) {
  const hosts = (Array.isArray(mxHosts) ? mxHosts : [mxHosts]).map((h) =>
    stripDot(typeof h === "string" ? h : (h && h.host) || ""));
  for (const host of hosts) {
    for (const [gateway, patterns] of SEG_GATEWAYS) {
      if (patterns.some((p) => host === p || host.endsWith("." + p) || host.includes(p))) {
        return { is_seg: true, gateway, matched_host: host };
      }
    }
  }
  return { is_seg: false, gateway: null, matched_host: null };
}

export function classifyEsp(mxHosts) {
  const hosts = (Array.isArray(mxHosts) ? mxHosts : [mxHosts]).map((h) =>
    stripDot(typeof h === "string" ? h : (h && h.host) || "")).filter(Boolean);
  if (!hosts.length) return { esp: "unknown", seg: null, is_seg: false, underlying: null, mx_hosts: [] };
  const seg = classifySeg(hosts);
  const has = (patterns) => hosts.some((h) => patterns.some((p) => h === p || h.endsWith("." + p) || h.includes(p)));
  const underlying = has(GOOGLE_MX) ? "google" : has(MICROSOFT_MX) ? "microsoft" : null;
  if (seg.is_seg) return { esp: "seg", seg: seg.gateway, is_seg: true, underlying, mx_hosts: hosts };
  if (underlying) return { esp: underlying, seg: null, is_seg: false, underlying, mx_hosts: hosts };
  return { esp: "other", seg: null, is_seg: false, underlying: null, mx_hosts: hosts };
}

// ---------- record parsers ----------
export function parseSpf(txtRecords) {
  const records = (txtRecords || []).filter((t) => /^v=spf1(\s|$)/i.test(t.trim()));
  if (!records.length) return { present: false, valid: false, issues: ["No SPF record found"] };
  const issues = [];
  if (records.length > 1) issues.push("Multiple SPF records published (invalid)");
  const record = records[0].trim();
  const terms = record.split(/\s+/).slice(1);
  const lookups = terms.filter((t) => /^[+\-~?]?(include:|a($|:)|mx($|:)|ptr($|:)|exists:|redirect=)/i.test(t)).length;
  if (lookups > 10) issues.push("SPF uses " + lookups + " DNS lookups (limit is 10)");
  const allTerm = terms.find((t) => /^[+\-~?]?all$/i.test(t));
  const qualifier = allTerm ? (allTerm[0] === "a" || allTerm[0] === "A" ? "+" : allTerm[0]) : null;
  if (!allTerm && !terms.some((t) => /^redirect=/i.test(t))) issues.push("SPF has no all mechanism");
  if (qualifier === "+") issues.push("SPF ends in +all, which authorizes anyone to send as this domain");
  if (qualifier === "?") issues.push("SPF ends in ?all (neutral), which gives receivers no guidance");
  if (terms.some((t) => /^[+\-~?]?ptr/i.test(t))) issues.push("SPF uses the deprecated ptr mechanism");
  return { present: true, valid: issues.length === 0, record, lookups, qualifier, issues };
}
export function parseDmarc(txtRecords) {
  const record = (txtRecords || []).find((t) => /^v=DMARC1(\s|;|$)/i.test(t.trim()));
  if (!record) return { present: false, valid: false, issues: ["No DMARC record found"] };
  const tags = {};
  for (const part of record.split(";")) {
    const m = part.trim().match(/^([a-z]+)\s*=\s*(.+)$/i);
    if (m) tags[m[1].toLowerCase()] = m[2].trim();
  }
  const issues = [];
  const policy = (tags.p || "").toLowerCase();
  if (!["none", "quarantine", "reject"].includes(policy)) issues.push("DMARC policy p= is missing or invalid");
  if (policy === "none") issues.push("DMARC policy is p=none (monitoring only, no enforcement)");
  const pct = tags.pct == null ? 100 : parseInt(tags.pct, 10);
  if (Number.isFinite(pct) && pct < 100) issues.push("DMARC applies to only " + pct + "% of mail (pct=" + pct + ")");
  if (!tags.rua) issues.push("DMARC has no aggregate report address (rua)");
  return { present: true, valid: policy !== "none" && ["quarantine", "reject"].includes(policy),
    record: record.trim(), policy: policy || null, subdomain_policy: tags.sp || null,
    pct: Number.isFinite(pct) ? pct : 100, rua: tags.rua || null, ruf: tags.ruf || null,
    adkim: tags.adkim || "r", aspf: tags.aspf || "r", issues };
}
export function parseDkim(txtRecords, selector) {
  const record = (txtRecords || []).find((t) => /v=DKIM1/i.test(t) || /(^|;)\s*p=/.test(t));
  if (!record) return { present: false, valid: false, selector: selector || null, issues: ["No DKIM record found for this selector"] };
  const tags = {};
  for (const part of record.split(";")) {
    const m = part.trim().match(/^([a-z]+)\s*=\s*(.*)$/i);
    if (m) tags[m[1].toLowerCase()] = m[2].trim();
  }
  const issues = [];
  const key = (tags.p || "").replace(/\s+/g, "");
  if (!key) issues.push("DKIM key is revoked (empty p=)");
  else if (key.length < 200) issues.push("DKIM key looks short (1024-bit or smaller); 2048-bit is recommended");
  if (tags.t && /y/.test(tags.t)) issues.push("DKIM is in testing mode (t=y)");
  return { present: true, valid: !!key && !issues.some((i) => i.includes("revoked")),
    selector: selector || null, record: record.trim(), key_type: tags.k || "rsa",
    key_bits_estimate: key ? Math.round(key.length * 6 / 8) * 8 : 0, issues };
}
export const DKIM_SELECTORS = ["google", "selector1", "selector2", "default", "k1", "k2", "s1", "s2", "dkim", "mail", "smtp", "mandrill", "sendgrid", "ses", "zoho", "protonmail", "fm1", "pm"];

// ---------- credit adapter (S4 credits.js) ----------
// deps.debitCredits may override in tests; otherwise the cross-module
// debitCredits(env, orgId, amount, reason, meta) is used. It throws
// { code: "insufficient_credits", status: 402 } when the pool is short.
export async function debitCreditsAdapter(deps, env, orgId, amount, meta = {}) {
  const debit = (deps && deps.debitCredits) || debitCredits;
  try {
    const out = await debit(env, orgId, amount, meta.reason || "Credit use", meta);
    if (out && out.ok === false) return { ok: false, amount, balance: out.balance == null ? null : out.balance,
      error: out.error || "Insufficient credits" };
    return { ok: true, deferred: false, amount, balance: out && out.balance != null ? out.balance : null };
  } catch (e) {
    if (e && (e.code === "insufficient_credits" || e.status === 402)) {
      return { ok: false, amount, balance: e.balance == null ? null : e.balance,
        error: "Insufficient credits for this action. Top up in Credits to continue." };
    }
    throw e;
  }
}
export async function fireEventAdapter(deps, env, orgId, event, payload) {
  try { await fireEvent(env, orgId, event, payload); return "webhooks2"; } catch {}
  if (deps && deps.fireWebhooks) { await deps.fireWebhooks(env, orgId, event, payload); return "fireWebhooks"; }
  return null;
}
export async function applyLabelAdapter(deps, env, orgId, contactId, label) {
  try { await applyLabel(env, orgId, contactId, label, "system"); return true; } catch { return false; }
}

const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };
const cleanDomain = (d) => stripDot(String(d || "").trim().replace(/^https?:\/\//, "").split("/")[0].split("@").pop());

export function createDeliverability(deps) {
  const { all, one, run, uid, nowISO, today, json, fail, bodyJSON, logActivity, isEmail, domainOf, clampInt } = deps;
  const dns = (name, type) => dnsQuery(name, type, deps.dnsFetch || null);

  async function checkVitals(domain, opts = {}) {
    const d = cleanDomain(domain);
    const alerts = [];
    const alert = (level, code, message) => alerts.push({ level, code, message });
    const [mxRes, txtRes, dmarcRes] = await Promise.all([
      dns(d, "MX"), dns(d, "TXT"), dns("_dmarc." + d, "TXT"),
    ]);
    const mx = parseMx(mxRes.answers);
    const espInfo = classifyEsp(mx);
    if (!mx.length) alert("critical", "mx_missing", "No MX records: this domain cannot receive mail or bounces.");
    else if (mx.length === 1 && mx[0].host === "") alert("critical", "mx_null", "Null MX published: domain declares it never sends or receives mail.");
    const spf = parseSpf(parseTxt(txtRes.answers));
    if (!spf.present) alert("critical", "spf_missing", "No SPF record. Receivers cannot verify authorized senders.");
    else spf.issues.forEach((i) => alert(i.includes("+all") || i.includes("Multiple") ? "critical" : "warning", "spf_issue", i));
    const dmarc = parseDmarc(parseTxt(dmarcRes.answers));
    if (!dmarc.present) alert("critical", "dmarc_missing", "No DMARC record. Spoofing protection and reporting are off.");
    else dmarc.issues.forEach((i) => alert(dmarc.policy === "none" ? "warning" : "info", "dmarc_issue", i));

    // DKIM: caller selector first, then common selectors until one answers.
    let dkim = { present: false, valid: false, selector: null, issues: ["No DKIM record found on common selectors"] };
    const selectors = opts.dkim_selector ? [String(opts.dkim_selector)] : DKIM_SELECTORS;
    for (const sel of selectors) {
      const res = await dns(sel + "._domainkey." + d, "TXT");
      const parsed = parseDkim(parseTxt(res.answers), sel);
      if (parsed.present) { dkim = parsed; break; }
      const cname = await dns(sel + "._domainkey." + d, "CNAME");
      if (cname.answers.length) {
        const target = stripDot(cname.answers[0]);
        const tres = await dns(target, "TXT");
        const tparsed = parseDkim(parseTxt(tres.answers), sel);
        dkim = tparsed.present ? { ...tparsed, cname_target: target }
          : { present: true, valid: false, selector: sel, cname_target: target, issues: ["DKIM CNAME points to " + target + " but no key was found there"] };
        break;
      }
    }
    if (!dkim.present) alert("warning", "dkim_missing", "No DKIM record found" + (opts.dkim_selector ? " for selector " + opts.dkim_selector : " on common selectors") + ".");
    else dkim.issues.forEach((i) => alert(i.includes("revoked") ? "critical" : "warning", "dkim_issue", i));

    // Tracking / alignment CNAME (explicit host, else track.<domain>).
    const cnameHost = opts.cname_host ? cleanDomain(opts.cname_host) : "track." + d;
    const cnameRes = await dns(cnameHost, "CNAME");
    const cname = { host: cnameHost, present: cnameRes.answers.length > 0,
      target: cnameRes.answers.length ? stripDot(cnameRes.answers[0]) : null };
    if (!cname.present) alert("info", "tracking_cname_missing", "No CNAME at " + cnameHost + " (needed for a custom tracking domain).");

    // Reverse DNS: explicit sending IP, else first MX host address.
    let rdns = { present: false, ip: opts.sending_ip || null, ptr: null, forward_confirmed: false };
    let ip = opts.sending_ip || null;
    if (!ip && mx.length) {
      const a = await dns(mx[0].host, "A");
      ip = a.answers[0] || null;
    }
    if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
      const rev = ip.split(".").reverse().join(".") + ".in-addr.arpa";
      const ptrRes = await dns(rev, "PTR");
      const ptr = ptrRes.answers.length ? stripDot(ptrRes.answers[0]) : null;
      let forward = false;
      if (ptr) {
        const fwd = await dns(ptr, "A");
        forward = fwd.answers.includes(ip);
      }
      rdns = { present: !!ptr, ip, ptr, forward_confirmed: forward };
      if (!ptr) alert("warning", "rdns_missing", "No reverse DNS (PTR) for " + ip + ".");
      else if (!forward) alert("warning", "rdns_unconfirmed", "PTR " + ptr + " does not resolve back to " + ip + " (FCrDNS).");
    } else {
      alert("info", "rdns_unknown", "Reverse DNS could not be checked (no sending IP or MX address).");
    }

    let score = 100;
    for (const a of alerts) score -= a.level === "critical" ? 25 : a.level === "warning" ? 10 : 2;
    score = Math.max(0, Math.min(100, score));
    const status = alerts.some((a) => a.level === "critical") ? "critical"
      : alerts.some((a) => a.level === "warning") ? "warning" : "healthy";
    return { domain: d, status, score, esp: espInfo.esp, seg: espInfo.seg, is_seg: espInfo.is_seg,
      underlying_esp: espInfo.underlying, mx, spf, dkim, dmarc, cname, rdns, alerts,
      checked_at: nowISO() };
  }

  async function storeVitals(env, orgId, v) {
    const existing = await one(env, `SELECT id FROM domain_vitals WHERE org_id=? AND domain=?`, orgId, v.domain);
    const id = existing ? existing.id : uid();
    const checks = JSON.stringify({ mx: v.mx, spf: v.spf, dkim: v.dkim, dmarc: v.dmarc, cname: v.cname, rdns: v.rdns });
    if (existing) {
      await run(env, `UPDATE domain_vitals SET status=?, score=?, esp=?, seg=?, checks=?, alerts=?, alert_state=?, checked_at=?, updated_at=? WHERE id=?`,
        v.status, v.score, v.esp, v.seg, checks, JSON.stringify(v.alerts), v.status, v.checked_at, nowISO(), id);
    } else {
      await run(env, `INSERT INTO domain_vitals (id, org_id, domain, status, score, esp, seg, checks, alerts, alert_state, checked_at, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, v.domain, v.status, v.score, v.esp, v.seg, checks, JSON.stringify(v.alerts), v.status, v.checked_at, nowISO(), nowISO());
    }
    return { id, ...v };
  }
  const presentVitals = (r) => r ? { id: r.id, domain: r.domain, status: r.status, score: r.score,
    esp: r.esp, seg: r.seg, alert_state: r.alert_state, acknowledged_at: r.acknowledged_at,
    ...parseJSON(r.checks, {}), alerts: parseJSON(r.alerts, []), checked_at: r.checked_at,
    created_at: r.created_at, updated_at: r.updated_at } : null;

  async function detectEsp(domain) {
    const d = cleanDomain(domain);
    const res = await dns(d, "MX");
    const mx = parseMx(res.answers);
    return { domain: d, mx, ...classifyEsp(mx) };
  }

  // ----- recipient-domain caps -----
  async function checkDomainCap(env, orgId, opts = {}) {
    const recipientDomain = cleanDomain(opts.recipient_domain || domainOf(opts.email || "") || "");
    const campaignId = opts.campaign_id || "";
    const day = opts.day || today();
    const caps = await all(env, `SELECT * FROM recipient_domain_caps WHERE org_id=? AND enabled=1
      AND (recipient_domain=? OR recipient_domain='*') AND (campaign_id='' OR campaign_id=?)`,
      orgId, recipientDomain, campaignId);
    if (!caps.length) return { allowed: true, recipient_domain: recipientDomain, cap: null, used: 0, remaining: null };
    const cap = Math.min(...caps.map((c) => c.daily_cap));
    const counter = await one(env, `SELECT count FROM recipient_domain_counters
      WHERE org_id=? AND recipient_domain=? AND day=? AND campaign_id=?`,
      orgId, recipientDomain, day, campaignId);
    let used = counter ? counter.count : 0;
    const allowedBefore = used < cap;
    if (opts.increment && allowedBefore) {
      await run(env, `INSERT INTO recipient_domain_counters (id, org_id, campaign_id, recipient_domain, day, count, created_at, updated_at)
        VALUES (?,?,?,?,?,1,?,?) ON CONFLICT(org_id, campaign_id, recipient_domain, day)
        DO UPDATE SET count=count+1, updated_at=excluded.updated_at`,
        uid(), orgId, campaignId, recipientDomain, day, nowISO(), nowISO());
      used += 1;
    }
    return { allowed: allowedBefore, recipient_domain: recipientDomain,
      campaign_id: campaignId || null, day, cap, used, remaining: Math.max(0, cap - used),
      reason: used >= cap ? "Daily cap of " + cap + " reached for " + recipientDomain : null };
  }

  // ----- blocklist -----
  async function blocklistSettings(env, orgId) {
    const rows = await all(env, `SELECT key, value FROM deliverability_settings WHERE org_id=?`, orgId);
    const out = { auto_add_on_unsubscribe: false, auto_add_on_bounce: false, auto_add_on_label: false, skip_webhooks_default: false };
    for (const r of rows) if (r.key in out) out[r.key] = r.value === "1";
    return out;
  }
  async function addBlocklist(env, orgId, entry) {
    const kind = entry.kind === "domain" ? "domain" : "email";
    const value = kind === "domain" ? cleanDomain(entry.value) : String(entry.value || "").trim().toLowerCase();
    if (!value || (kind === "email" && !isEmail(value))) return { error: "A valid " + kind + " is required" };
    const existing = await one(env, `SELECT * FROM blocklist WHERE org_id=? AND kind=? AND value=?`, orgId, kind, value);
    if (existing) return { entry: existing, created: false };
    const id = uid();
    await run(env, `INSERT INTO blocklist (id, org_id, kind, value, reason, source, skip_webhooks, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, id, orgId, kind, value, entry.reason || null, entry.source || "manual",
      entry.skip_webhooks ? 1 : 0, nowISO(), nowISO());
    const row = await one(env, `SELECT * FROM blocklist WHERE id=?`, id);
    if (!entry.skip_webhooks) {
      await fireEventAdapter(deps, env, orgId, kind === "domain" ? "blocklist.domain_added" : "blocklist.email_added",
        { kind, value, reason: entry.reason || null, source: entry.source || "manual" });
    }
    await logActivity(env, orgId, "blocklist_added", "blocklist", id, kind + " " + value);
    return { entry: row, created: true };
  }
  async function isBlocked(env, orgId, email, campaignId) {
    const hit = await findBlock(one, env, orgId, email, { campaignId });
    if (!hit) return { blocked: false, match: null, kind: null, value: null, source: null, store: null };
    return { blocked: true, kind: hit.kind, value: hit.value, reason: hit.reason,
      source: hit.source, store: hit.store,
      match: { id: hit.id, kind: hit.kind, value: hit.value, reason: hit.reason, source: hit.source } };
  }
  // Normalize the accepted block/unblock shapes (Settings UI + Unibox):
  // {kind, value} | {email} | {domain} | {email, domain} | {email, scope:"domain"}
  function blockTargets(d) {
    const targets = [];
    if (d && d.email && d.scope === "domain") {
      targets.push({ kind: "domain", value: cleanDomain(d.domain || domainOf(String(d.email).toLowerCase())) });
    } else {
      if (d && d.email) targets.push({ kind: "email", value: String(d.email).trim().toLowerCase() });
      if (d && d.domain) targets.push({ kind: "domain", value: cleanDomain(d.domain) });
    }
    if (!targets.length && d && (d.value || d.kind)) {
      const kind = d.kind === "domain" ? "domain" : "email";
      targets.push({ kind, value: kind === "domain" ? cleanDomain(d.value) : String(d.value || "").trim().toLowerCase() });
    }
    return targets.filter((t) => t.value);
  }
  async function cancelPendingForBlock(env, orgId, kind, value) {
    const r = kind === "domain"
      ? await run(env, `UPDATE scheduled_sends SET status='cancelled', error=? WHERE org_id=? AND status IN ('queued','paused') AND lower(to_email) LIKE ?`,
          "blocked:domain:" + value, orgId, "%@" + value).catch(() => null)
      : await run(env, `UPDATE scheduled_sends SET status='cancelled', error=? WHERE org_id=? AND status IN ('queued','paused') AND lower(to_email)=?`,
          "blocked:email:" + value, orgId, value).catch(() => null);
    return (r && r.meta && r.meta.changes) || 0;
  }
  async function removeBlocklist(env, orgId, kind, value) {
    const row = await one(env, `SELECT * FROM blocklist WHERE org_id=? AND kind=? AND lower(value)=?`, orgId, kind, value);
    let removed = 0;
    if (row) {
      await run(env, `DELETE FROM blocklist WHERE id=? AND org_id=?`, row.id, orgId);
      removed++;
      if (!row.skip_webhooks) {
        await fireEventAdapter(deps, env, orgId,
          kind === "domain" ? "blocklist.domain_removed" : "blocklist.email_removed", { kind, value });
      }
    }
    // Also clear block-action suppressions for the same target. Unsubscribe
    // and bounce suppressions are compliance records and stay; the caller
    // is told via remaining_suppression so the UI can explain.
    const supValues = kind === "domain" ? ["*@" + value, "@" + value] : [value];
    for (const v of supValues) {
      const r = await run(env,
        `DELETE FROM suppressions WHERE org_id=? AND lower(email)=?
           AND (source IS NULL OR source IN ('manual','unibox','label_action') OR source LIKE 'blocklist%')`,
        orgId, v).catch(() => null);
      removed += (r && r.meta && r.meta.changes) || 0;
    }
    const remaining = kind === "email"
      ? await findBlock(one, env, orgId, value)
      : await one(env, `SELECT id FROM suppressions WHERE org_id=? AND lower(email) IN (?,?) LIMIT 1`,
          orgId, "*@" + value, "@" + value).catch(() => null);
    await logActivity(env, orgId, "blocklist_removed", "blocklist", row ? row.id : null, kind + " " + value);
    return { deleted: removed > 0, removed, kind, value, remaining_suppression: !!remaining };
  }
  async function autoAdd(env, orgId, event, email, extra = {}) {
    const settings = await blocklistSettings(env, orgId);
    const gate = { unsubscribe: settings.auto_add_on_unsubscribe, bounce: settings.auto_add_on_bounce,
      label: settings.auto_add_on_label }[event];
    if (!gate || !email) return { added: false, reason: "auto-add is off for " + event };
    const out = await addBlocklist(env, orgId, { kind: "email", value: email, reason: event,
      source: "auto:" + event, skip_webhooks: extra.skip_webhooks != null ? extra.skip_webhooks : settings.skip_webhooks_default });
    return { added: !!out.created, entry: out.entry || null };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || !auth) return null;
    const method = req.method;
    const orgId = auth.org_id;
    const write = () => requireWrite(auth);

    // ---- vitals ----
    if (seg[1] === "deliverability" && seg[2] === "vitals") {
      if (method === "GET" && !seg[3]) {
        const domain = url.searchParams.get("domain");
        if (domain) {
          const row = await one(env, `SELECT * FROM domain_vitals WHERE org_id=? AND domain=?`, orgId, cleanDomain(domain));
          return row ? json(presentVitals(row)) : fail("No vitals stored for that domain yet. Run a check first.", 404);
        }
        const rows = await all(env, `SELECT * FROM domain_vitals WHERE org_id=? ORDER BY domain LIMIT ?`,
          orgId, pageLimit(url, 100, 500));
        return json(rows.map(presentVitals));
      }
      if (method === "POST" && !seg[3]) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        const domain = cleanDomain(d.domain || domainOf(d.email || ""));
        if (!domain || !domain.includes(".")) return fail("Provide a domain to check, for example your sending domain.");
        const v = await checkVitals(domain, d);
        return json(await storeVitals(env, orgId, v), 201);
      }
      if (method === "POST" && (seg[3] === "bulk" || seg[3] === "bulk-recheck" || seg[3] === "recheck")) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        let domains = Array.isArray(d.domains) ? d.domains.map(cleanDomain).filter(Boolean) : [];
        if (!domains.length) {
          domains = (await all(env, `SELECT domain FROM domain_vitals WHERE org_id=? ORDER BY checked_at ASC LIMIT 100`, orgId)).map((r) => r.domain);
        }
        if (!domains.length) {
          domains = [...new Set((await all(env, `SELECT email FROM mailboxes WHERE org_id=? LIMIT 200`, orgId)).map((r) => domainOf(r.email)).filter(Boolean))];
        }
        const results = [];
        for (const domain of domains.slice(0, 100)) {
          results.push(await storeVitals(env, orgId, await checkVitals(domain, d)));
        }
        return json({ checked: results.length, results });
      }
      if (seg[3] && method === "POST" && seg[4] === "ack") {
        const w = write(); if (w) return w;
        await run(env, `UPDATE domain_vitals SET acknowledged_at=?, alert_state='acknowledged', updated_at=? WHERE id=? AND org_id=?`,
          nowISO(), nowISO(), seg[3], orgId);
        const row = await one(env, `SELECT * FROM domain_vitals WHERE id=? AND org_id=?`, seg[3], orgId);
        return row ? json(presentVitals(row)) : fail("Vitals record not found", 404);
      }
      if (seg[3] && method === "DELETE") {
        const w = write(); if (w) return w;
        await run(env, `DELETE FROM domain_vitals WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
      return null;
    }
    if (seg[1] === "deliverability" && seg[2] === "alerts" && method === "GET") {
      const rows = await all(env, `SELECT * FROM domain_vitals WHERE org_id=? AND status IN ('warning','critical') ORDER BY score ASC`, orgId);
      return json(rows.map(presentVitals));
    }

    // ---- ESP detection + system tag on leads ----
    if (seg[1] === "deliverability" && seg[2] === "esp-detect" && method === "POST") {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      const targets = [];
      if (Array.isArray(d.emails)) targets.push(...d.emails);
      if (d.email) targets.push(d.email);
      if (d.domain) targets.push("x@" + cleanDomain(d.domain));
      if (Array.isArray(d.domains)) targets.push(...d.domains.map((x) => "x@" + cleanDomain(x)));
      if (!targets.length) return fail("Provide an email, a domain, or a list of either.");
      const byDomain = new Map();
      const results = [];
      for (const t of targets.slice(0, 500)) {
        const domain = domainOf(String(t).toLowerCase()) || cleanDomain(t);
        if (!byDomain.has(domain)) byDomain.set(domain, await detectEsp(domain));
        results.push({ email: String(t).includes("@") ? String(t).toLowerCase() : null, ...byDomain.get(domain) });
      }
      let tagged = 0;
      if (d.apply_to_leads) {
        const emails = results.map((r) => r.email).filter(Boolean);
        const contacts = emails.length
          ? await all(env, `SELECT id, email FROM contacts WHERE org_id=? AND email IN (${emails.map(() => "?").join(",")})`, orgId, ...emails)
          : await all(env, `SELECT id, email FROM contacts WHERE org_id=? LIMIT 1000`, orgId);
        const cache = new Map(byDomain);
        for (const c of contacts) {
          const domain = domainOf(c.email);
          if (!cache.has(domain)) cache.set(domain, await detectEsp(domain));
          const info = cache.get(domain);
          await run(env, `UPDATE contacts SET esp=?, seg=?, esp_checked_at=?, updated_at=? WHERE id=? AND org_id=?`,
            info.esp, info.seg, nowISO(), nowISO(), c.id, orgId);
          const tag = "esp:" + info.esp + (info.seg ? ":" + info.seg : "");
          await run(env, `INSERT OR IGNORE INTO lead_system_tags (id, org_id, contact_id, tag, source, created_at) VALUES (?,?,?,?,?,?)`,
            uid(), orgId, c.id, tag, "esp-detect", nowISO());
          await applyLabelAdapter(deps, env, orgId, c.id, tag);
          tagged++;
        }
      }
      return json({ results, tagged });
    }

    // ---- workspace ESP routing rules ----
    if (seg[1] === "deliverability" && seg[2] === "esp-rules") {
      if (method === "GET" && !seg[3]) {
        return json(await all(env, `SELECT * FROM esp_routing_rules WHERE org_id=? ORDER BY priority DESC, created_at ASC`, orgId));
      }
      if (method === "POST" && seg[3] === "evaluate") {
        const d = await bodyJSON(req);
        let recipientEsp = d.recipient_esp || null;
        let recipientSeg = d.recipient_seg || null;
        if (!recipientEsp && (d.email || d.domain)) {
          const info = await detectEsp(domainOf(d.email || "") || d.domain);
          recipientEsp = info.esp; recipientSeg = info.seg;
        }
        const rules = await all(env, `SELECT * FROM esp_routing_rules WHERE org_id=? AND enabled=1 ORDER BY priority DESC, created_at ASC`, orgId);
        for (const rule of rules) {
          if (rule.recipient_esp !== "*" && rule.recipient_esp !== recipientEsp) continue;
          if (rule.recipient_seg && rule.recipient_seg !== recipientSeg) continue;
          const senderProvider = d.sender_provider || null;
          const senderTags = Array.isArray(d.sender_tags) ? d.sender_tags : [];
          let allowed = true, reason = "Rule matched.";
          if (rule.action === "skip") { allowed = false; reason = "Workspace rule skips " + recipientEsp + " recipients."; }
          else if (rule.action === "match") {
            allowed = !rule.sender_provider || rule.sender_provider === senderProvider ||
              (rule.sender_provider === "google" && senderProvider === "gmail") ||
              (rule.sender_provider === "microsoft" && senderProvider === "outlook");
            if (rule.sender_tag && !senderTags.includes(rule.sender_tag)) allowed = false;
            reason = allowed ? "Sender matches the recipient provider rule." : "Sender does not match the required provider or tag for " + recipientEsp + ".";
          } else if (rule.action === "mismatch") {
            allowed = rule.sender_provider !== senderProvider;
            reason = allowed ? "Sender differs from the recipient provider, as required." : "Rule requires a sender provider different from " + recipientEsp + ".";
          }
          return json({ recipient_esp: recipientEsp, recipient_seg: recipientSeg, action: rule.action,
            allowed, reason, rule_id: rule.id, stopped_reason: allowed ? null : reason });
        }
        return json({ recipient_esp: recipientEsp, recipient_seg: recipientSeg, action: "ignore",
          allowed: true, reason: "No workspace ESP rule matched.", rule_id: null, stopped_reason: null });
      }
      if (method === "POST" && !seg[3]) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        if (!d.recipient_esp) return fail("Choose the recipient provider this rule applies to.");
        if (!["match", "mismatch", "ignore", "skip"].includes(d.action || "ignore")) return fail("Action must be match, mismatch, ignore, or skip.");
        const id = uid();
        await run(env, `INSERT INTO esp_routing_rules (id, org_id, recipient_esp, recipient_seg, action, sender_provider, sender_tag, priority, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, String(d.recipient_esp).toLowerCase(), d.recipient_seg || null,
          d.action || "ignore", d.sender_provider || null, d.sender_tag || null,
          clampInt(d.priority, 0, -100, 100), d.enabled === false ? 0 : 1, nowISO(), nowISO());
        return json(await one(env, `SELECT * FROM esp_routing_rules WHERE id=?`, id), 201);
      }
      if (seg[3] && (method === "PATCH" || method === "PUT")) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        const sets = [], vals = [];
        for (const f of ["recipient_esp", "recipient_seg", "action", "sender_provider", "sender_tag", "priority"]) {
          if (d[f] !== undefined) { sets.push(f + "=?"); vals.push(d[f]); }
        }
        if (d.enabled !== undefined) { sets.push("enabled=?"); vals.push(d.enabled ? 1 : 0); }
        if (!sets.length) return fail("Nothing to update.");
        sets.push("updated_at=?"); vals.push(nowISO(), seg[3], orgId);
        await run(env, `UPDATE esp_routing_rules SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
        const row = await one(env, `SELECT * FROM esp_routing_rules WHERE id=? AND org_id=?`, seg[3], orgId);
        return row ? json(row) : fail("Rule not found", 404);
      }
      if (seg[3] && method === "DELETE") {
        const w = write(); if (w) return w;
        await run(env, `DELETE FROM esp_routing_rules WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
      return null;
    }

    // ---- recipient-domain caps ----
    if (seg[1] === "deliverability" && seg[2] === "domain-caps") {
      if (method === "GET" && !seg[3]) {
        const rows = await all(env, `SELECT * FROM recipient_domain_caps WHERE org_id=? ORDER BY created_at DESC`, orgId);
        const day = today();
        for (const r of rows) {
          const c = await one(env, `SELECT COALESCE(SUM(count),0) AS n FROM recipient_domain_counters
            WHERE org_id=? AND recipient_domain=? AND day=?`, orgId, r.recipient_domain, day);
          r.used_today = c ? c.n : 0;
        }
        return json(rows);
      }
      if (method === "POST" && seg[3] === "check") {
        const d = await bodyJSON(req);
        return json(await checkDomainCap(env, orgId, d));
      }
      if (method === "POST" && !seg[3]) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        const domain = d.recipient_domain === "*" ? "*" : cleanDomain(d.recipient_domain || "");
        if (!domain) return fail("Provide a recipient domain, or * for every domain.");
        const cap = clampInt(d.daily_cap, 0, 1, 100000);
        if (!cap) return fail("Daily cap must be at least 1.");
        const id = uid();
        await run(env, `INSERT INTO recipient_domain_caps (id, org_id, campaign_id, recipient_domain, daily_cap, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,1,?,?) ON CONFLICT(org_id, campaign_id, recipient_domain)
          DO UPDATE SET daily_cap=excluded.daily_cap, enabled=1, updated_at=excluded.updated_at`,
          id, orgId, d.campaign_id || "", domain, cap, nowISO(), nowISO());
        return json(await one(env, `SELECT * FROM recipient_domain_caps WHERE org_id=? AND campaign_id=? AND recipient_domain=?`,
          orgId, d.campaign_id || "", domain), 201);
      }
      if (seg[3] && method === "DELETE") {
        const w = write(); if (w) return w;
        await run(env, `DELETE FROM recipient_domain_caps WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
      return null;
    }

    // ---- blocklist ----
    if (seg[1] === "blocklist") {
      if (method === "GET" && !seg[2]) {
        const where = ["org_id=?"], binds = [orgId];
        const kind = url.searchParams.get("kind");
        if (kind === "email" || kind === "domain") { where.push("kind=?"); binds.push(kind); }
        const source = url.searchParams.get("source");
        if (source) { where.push("source=?"); binds.push(source); }
        const q = String(url.searchParams.get("q") || url.searchParams.get("search") || "").trim().toLowerCase();
        if (q) { where.push("(lower(value) LIKE ? OR lower(COALESCE(reason,'')) LIKE ?)"); binds.push("%" + q + "%", "%" + q + "%"); }
        const rows = await all(env,
          `SELECT * FROM blocklist WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ?`,
          ...binds, pageLimit(url, 200, 1000));
        return json(rows);
      }
      if (method === "GET" && seg[2] === "export") {
        const rows = await all(env, `SELECT kind, value, reason, source, created_at FROM blocklist WHERE org_id=? ORDER BY kind, value`, orgId);
        const csv = "kind,value,reason,source,created_at\n" + rows.map((r) =>
          [r.kind, r.value, r.reason || "", r.source || "", r.created_at].map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(",")).join("\n") + "\n";
        return new Response(csv, { headers: { "content-type": "text/csv",
          "content-disposition": 'attachment; filename="blocklist.csv"' } });
      }
      if (method === "GET" && seg[2] === "settings") return json(await blocklistSettings(env, orgId));
      if ((method === "PUT" || method === "PATCH" || method === "POST") && seg[2] === "settings") {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        for (const key of ["auto_add_on_unsubscribe", "auto_add_on_bounce", "auto_add_on_label", "skip_webhooks_default"]) {
          if (d[key] === undefined) continue;
          await run(env, `INSERT INTO deliverability_settings (org_id, key, value, updated_at) VALUES (?,?,?,?)
            ON CONFLICT(org_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
            orgId, key, d[key] ? "1" : "0", nowISO());
        }
        return json(await blocklistSettings(env, orgId));
      }
      if (method === "POST" && seg[2] === "check") {
        const d = await bodyJSON(req);
        if (!d.email) return fail("Provide an email address to check.");
        return json(await isBlocked(env, orgId, d.email, d.campaign_id || null));
      }
      if (method === "POST" && seg[2] === "auto-add") {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        if (!["unsubscribe", "bounce", "label"].includes(d.event || "")) return fail("Event must be unsubscribe, bounce, or label.");
        return json(await autoAdd(env, orgId, d.event, d.email, d));
      }
      if (method === "POST" && seg[2] === "import") {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        const lines = String(d.csv || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const entries = Array.isArray(d.entries) ? d.entries : lines.map((line) => {
          const cells = line.split(",").map((c) => c.replace(/^"|"$/g, "").trim());
          if (/^kind$/i.test(cells[0])) return null;
          if (cells.length >= 2 && ["email", "domain"].includes(cells[0].toLowerCase())) {
            return { kind: cells[0].toLowerCase(), value: cells[1], reason: cells[2] || null };
          }
          const value = cells[0];
          return { kind: value.includes("@") ? "email" : "domain", value, reason: cells[1] || null };
        }).filter(Boolean);
        let added = 0, skipped = 0;
        for (const e of entries.slice(0, 5000)) {
          const out = await addBlocklist(env, orgId, { ...e, source: "csv_import",
            skip_webhooks: d.skip_webhooks != null ? d.skip_webhooks : true });
          if (out.created) added++; else skipped++;
        }
        return json({ added, skipped, total: entries.length });
      }
      if (method === "POST" && seg[2] === "unblock") {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        const targets = blockTargets(d);
        if (!targets.length) return fail("Provide an email or domain to unblock.");
        const results = [];
        for (const t of targets) results.push(await removeBlocklist(env, orgId, t.kind, t.value));
        return json(results.length === 1 ? results[0] : { results });
      }
      if (method === "POST" && !seg[2]) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        const targets = blockTargets(d);
        if (!targets.length) return fail("Provide an email or domain to block.");
        const settings = await blocklistSettings(env, orgId);
        const entries = [];
        let anyCreated = false;
        for (const t of targets) {
          const out = await addBlocklist(env, orgId, { kind: t.kind, value: t.value,
            reason: d.reason, source: d.source || "manual",
            skip_webhooks: d.skip_webhooks != null ? d.skip_webhooks : settings.skip_webhooks_default });
          if (out.error) return fail(out.error);
          anyCreated = anyCreated || out.created;
          const cancelled = await cancelPendingForBlock(env, orgId, t.kind, out.entry.value);
          entries.push({ ...out.entry, created: out.created, cancelled_sends: cancelled });
        }
        return json(entries.length === 1 ? entries[0] : { entries }, anyCreated ? 201 : 200);
      }
      if (method === "DELETE" && !seg[2]) {
        const w = write(); if (w) return w;
        const targets = blockTargets({ kind: url.searchParams.get("kind"), value: url.searchParams.get("value"),
          email: url.searchParams.get("email"), domain: url.searchParams.get("domain") });
        if (!targets.length) return fail("Provide kind and value, or email, or domain to unblock.");
        const results = [];
        for (const t of targets) results.push(await removeBlocklist(env, orgId, t.kind, t.value));
        return json(results.length === 1 ? results[0] : { results });
      }
      if (seg[2] && method === "DELETE") {
        const w = write(); if (w) return w;
        const row = await one(env, `SELECT * FROM blocklist WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!row) return fail("Blocklist entry not found", 404);
        return json(await removeBlocklist(env, orgId, row.kind, String(row.value).toLowerCase()));
      }
      return null;
    }
    return null;
  }

  async function cron(env) {
    // Daily-ish vitals refresh: recheck the stalest domains (bounded).
    try {
      const cutoff = new Date(Date.now() - 86400000).toISOString();
      const rows = await all(env, `SELECT org_id, domain FROM domain_vitals
        WHERE checked_at < ? ORDER BY checked_at ASC LIMIT 25`, cutoff);
      for (const r of rows) await storeVitals(env, r.org_id, await checkVitals(r.domain));
    } catch {}
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS domain_vitals (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, domain TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unknown', score INTEGER NOT NULL DEFAULT 0, esp TEXT, seg TEXT,
        checks TEXT, alerts TEXT, alert_state TEXT NOT NULL DEFAULT 'unknown', acknowledged_at TEXT,
        checked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, domain))`,
      `CREATE TABLE IF NOT EXISTS esp_routing_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        recipient_esp TEXT NOT NULL, recipient_seg TEXT, action TEXT NOT NULL DEFAULT 'ignore',
        sender_provider TEXT, sender_tag TEXT, priority INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS recipient_domain_caps (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL DEFAULT '', recipient_domain TEXT NOT NULL, daily_cap INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(org_id, campaign_id, recipient_domain))`,
      `CREATE TABLE IF NOT EXISTS recipient_domain_counters (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL DEFAULT '', recipient_domain TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, campaign_id, recipient_domain, day))`,
      `CREATE TABLE IF NOT EXISTS blocklist (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'email', value TEXT NOT NULL, reason TEXT, source TEXT,
        skip_webhooks INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(org_id, kind, value))`,
      `CREATE TABLE IF NOT EXISTS lead_system_tags (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        contact_id TEXT NOT NULL, tag TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL,
        UNIQUE(org_id, contact_id, tag))`,
      `CREATE TABLE IF NOT EXISTS deliverability_settings (org_id TEXT NOT NULL, key TEXT NOT NULL,
        value TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (org_id, key))`,
      `CREATE INDEX IF NOT EXISTS idx_vitals_org ON domain_vitals(org_id, status)`,
      `CREATE INDEX IF NOT EXISTS idx_blocklist_org ON blocklist(org_id, kind, value)`,
      `CREATE INDEX IF NOT EXISTS idx_domain_counters ON recipient_domain_counters(org_id, day, recipient_domain)`,
    ],
    columns: {
      contacts: [["esp", "TEXT"], ["seg", "TEXT"], ["esp_checked_at", "TEXT"]],
      campaigns: [["seg_policy", "TEXT NOT NULL DEFAULT 'skip'"], ["esp_routing_policy", "TEXT NOT NULL DEFAULT 'ignore'"]],
    },
    routes, cron,
    hooks: {
      unsubscribe: (env, ctx) => autoAdd(env, ctx.org_id || ctx.orgId, "unsubscribe", ctx.email, ctx),
      lead_unsubscribed: (env, ctx) => autoAdd(env, ctx.org_id || ctx.orgId, "unsubscribe", ctx.email, ctx),
      bounce: (env, ctx) => autoAdd(env, ctx.org_id || ctx.orgId, "bounce", ctx.email, ctx),
      email_bounced: (env, ctx) => autoAdd(env, ctx.org_id || ctx.orgId, "bounce", ctx.email, ctx),
      label_applied: (env, ctx) => autoAdd(env, ctx.org_id || ctx.orgId, "label", ctx.email, ctx),
    },
    // Bound helpers for the coordinator / send path.
    checkVitals, detectEsp, checkDomainCap, isBlocked, addBlocklist,
    ui: DELIVERABILITY_UI,
    openapi: [
      { method: "GET", path: "/api/deliverability/vitals", summary: "List domain vitals (SPF, DKIM, DMARC, MX, CNAME, reverse DNS)", tag: "Deliverability" },
      { method: "POST", path: "/api/deliverability/vitals", summary: "Check and store vitals for a domain", tag: "Deliverability" },
      { method: "POST", path: "/api/deliverability/vitals/bulk", summary: "Bulk recheck stored or supplied domains", tag: "Deliverability" },
      { method: "POST", path: "/api/deliverability/vitals/{id}/ack", summary: "Acknowledge a vitals alert", tag: "Deliverability" },
      { method: "GET", path: "/api/deliverability/alerts", summary: "Domains in warning or critical state", tag: "Deliverability" },
      { method: "POST", path: "/api/deliverability/esp-detect", summary: "Detect recipient ESP and SEG gateway from MX, optionally tag leads", tag: "Deliverability" },
      { method: "GET", path: "/api/deliverability/esp-rules", summary: "List workspace ESP routing rules", tag: "Deliverability" },
      { method: "POST", path: "/api/deliverability/esp-rules", summary: "Create an ESP routing rule", tag: "Deliverability" },
      { method: "POST", path: "/api/deliverability/esp-rules/evaluate", summary: "Evaluate ESP routing for a recipient and sender", tag: "Deliverability" },
      { method: "GET", path: "/api/deliverability/domain-caps", summary: "List per-recipient-domain daily caps", tag: "Deliverability" },
      { method: "POST", path: "/api/deliverability/domain-caps", summary: "Set a per-recipient-domain daily cap", tag: "Deliverability" },
      { method: "POST", path: "/api/deliverability/domain-caps/check", summary: "Check (and optionally count) a send against domain caps", tag: "Deliverability" },
      { method: "GET", path: "/api/blocklist", summary: "List blocklist entries", tag: "Blocklist" },
      { method: "POST", path: "/api/blocklist", summary: "Add an email or domain to the blocklist", tag: "Blocklist" },
      { method: "POST", path: "/api/blocklist/import", summary: "Import blocklist entries from CSV", tag: "Blocklist" },
      { method: "GET", path: "/api/blocklist/export", summary: "Export the blocklist as CSV", tag: "Blocklist" },
      { method: "POST", path: "/api/blocklist/unblock", summary: "Unblock by email and/or domain (Unibox shape)", tag: "Blocklist" },
      { method: "DELETE", path: "/api/blocklist", summary: "Unblock via ?kind=&value= or ?email= / ?domain=", tag: "Blocklist" },
      { method: "DELETE", path: "/api/blocklist/{id}", summary: "Remove a blocklist entry by id", tag: "Blocklist" },
      { method: "POST", path: "/api/blocklist/check", summary: "Check whether an address is blocked", tag: "Blocklist" },
      { method: "GET", path: "/api/blocklist/settings", summary: "Blocklist auto-add settings", tag: "Blocklist" },
      { method: "PUT", path: "/api/blocklist/settings", summary: "Update blocklist auto-add settings", tag: "Blocklist" },
    ],
  };
}

// Standalone cap check for other modules: checkDomainCap(deps, env, orgId, opts).
export async function checkDomainCap(deps, env, orgId, opts) {
  return createDeliverability(deps).checkDomainCap(env, orgId, opts);
}

// ---------- Deliverability Pro UI (covers S12-S16 surfaces) ----------
const DELIVERABILITY_UI = `<script>
window._dpTab = "vitals";
function dpTabs() {
  var tabs = [["vitals","Domain vitals"],["tracking","Tracking domains"],["placement","Placement tests"],["verify","Verification"],["rules","Rules and blocklist"]];
  return '<div class="row" style="margin-bottom:16px;flex-wrap:wrap">' + tabs.map(function (t) {
    return '<button class="' + (window._dpTab === t[0] ? "btn" : "btn-ghost") + '" onclick="window._dpTab=' + q(t[0]) + ';render()">' + esc(t[1]) + "</button>";
  }).join("") + "</div>";
}
function dpScoreBadge(v) {
  var kind = v.status === "healthy" ? "badge-green" : v.status === "warning" ? "badge-amber" : "badge-red";
  return badge(v.status + " · " + v.score, kind);
}
function viewDeliverabilityPro() {
  var tab = window._dpTab || "vitals";
  if (tab === "tracking") return dpTracking();
  if (tab === "placement") return dpPlacement();
  if (tab === "verify") return dpVerify();
  if (tab === "rules") return dpRules();
  loading("Deliverability Pro");
  safe(api("/api/deliverability/vitals"), []).then(function (rows) {
    var body = rows.map(function (v) {
      var alerts = (v.alerts || []).filter(function (a) { return a.level !== "info"; })
        .map(function (a) { return esc(a.message); }).join("<br>");
      return "<tr><td>" + esc(v.domain) + "</td><td>" + dpScoreBadge(v) + "</td><td>" + esc(v.esp || "unknown")
        + (v.seg ? " via " + esc(v.seg) : "") + "</td><td>" + badge(v.spf && v.spf.present ? "SPF" : "No SPF", v.spf && v.spf.valid ? "badge-green" : "badge-red")
        + " " + badge(v.dkim && v.dkim.present ? "DKIM" : "No DKIM", v.dkim && v.dkim.valid ? "badge-green" : "badge-amber")
        + " " + badge(v.dmarc && v.dmarc.present ? "DMARC " + (v.dmarc.policy || "") : "No DMARC", v.dmarc && v.dmarc.valid ? "badge-green" : "badge-amber")
        + '</td><td class="muted">' + (alerts || "No warnings.") + '</td><td class="muted">' + fmtDate(v.checked_at) + "</td></tr>";
    });
    shell(head("Deliverability Pro", "Domain authentication, tracking domains, placement, verification and guardrails in one place.",
      '<button class="btn-ghost" onclick="dpBulkRecheck()">Recheck all</button><button class="btn" onclick="dpCheckDomain()">Check a domain</button>')
      + dpTabs() + table(["Domain", "Health", "Provider", "Authentication", "Needs attention", "Checked"], body));
  }).catch(function (e) { failView("Deliverability Pro", e); });
}
function dpCheckDomain() {
  openForm("Check a domain", [
    { name: "domain", label: "Sending domain", placeholder: "example.com" },
    { name: "dkim_selector", label: "DKIM selector (optional)", placeholder: "google" }
  ], function (d) {
    return api("/api/deliverability/vitals", { method: "POST", body: d }).then(function (v) {
      toast(v.domain + " scored " + v.score + " (" + v.status + ").", v.status === "healthy" ? "success" : "error");
    });
  }, "Run check");
}
function dpBulkRecheck() {
  api("/api/deliverability/vitals/bulk", { method: "POST", body: {} }).then(function (r) {
    toast("Rechecked " + (r.checked || 0) + " domains.", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dpTracking() {
  loading("Deliverability Pro");
  safe(api("/api/tracking-domains"), []).then(function (rows) {
    var body = rows.map(function (t) {
      return "<tr><td>" + esc(t.hostname) + "</td><td>" + statusBadge(t.status) + '</td><td class="muted">CNAME to '
        + esc(t.expected_cname || "") + '</td><td class="muted">' + esc(t.failure_reason || "") + "</td>"
        + '<td><button class="btn-ghost" onclick="dpVerifyTracking(' + q(t.id) + ')">Verify</button> '
        + '<button class="btn-ghost" onclick="dpApplyTracking(' + q(t.id) + ')">Apply to workspace</button></td></tr>';
    });
    shell(head("Deliverability Pro", "Open tracking and unsubscribe links need a verified tracking domain.",
      '<button class="btn" onclick="dpAddTracking()">Add tracking domain</button>')
      + dpTabs() + table(["Hostname", "Status", "DNS record", "Detail", ""], body));
  }).catch(function (e) { failView("Deliverability Pro", e); });
}
function dpAddTracking() {
  openForm("Add tracking domain", [
    { name: "hostname", label: "Hostname", placeholder: "track.example.com", help: "Point a CNAME at the target shown after saving, then verify." }
  ], function (d) {
    return api("/api/tracking-domains", { method: "POST", body: d }).then(function () { toast("Tracking domain added. Add the CNAME, then verify.", "success"); });
  }, "Add domain");
}
function dpVerifyTracking(id) {
  api("/api/tracking-domains/" + id + "/verify", { method: "POST", body: {} }).then(function (t) {
    toast(t.hostname + " is " + t.status + ".", t.status === "verified" ? "success" : "error"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dpApplyTracking(id) {
  confirmModal("Apply to the whole workspace?", "New tracking and unsubscribe links will use this domain. Links already sent keep working on the old host.", "Apply domain", function () {
    return api("/api/tracking-domains/" + id + "/apply", { method: "POST", body: { scope: "workspace" } })
      .then(function () { toast("Tracking domain applied.", "success"); render(); });
  });
}
window._dpTests = [];
window._dpSeeds = [];
window._dpPlacementSearch = "";
window._dpPlacementType = "";
window._dpPlacementStatus = "";
function dpPlacementSummary(t) {
  return t.latest_summary || {};
}
function dpInboxRate(t) {
  var s = dpPlacementSummary(t);
  if (s.inbox_rate != null) return s.inbox_rate;
  var done = (s.total || 0) - (s.pending || 0);
  return done ? Math.round((s.inbox || 0) / done * 100) : null;
}
function dpSpamRate(t) {
  var s = dpPlacementSummary(t);
  var done = (s.total || 0) - (s.pending || 0);
  return done ? Math.round((s.spam || 0) / done * 100) : null;
}
function dpSegBar(t) {
  var s = dpPlacementSummary(t);
  var total = s.total || 0;
  if (!total) return '<span class="muted">No runs yet</span>';
  var parts = [["inbox", s.inbox || 0], ["promotion", s.promotion || 0], ["spam", s.spam || 0], ["missing", s.missing || 0], ["pending", s.pending || 0]];
  return '<div class="seg-bar" title="Inbox ' + (s.inbox || 0) + ", promotions " + (s.promotion || 0) + ", spam " + (s.spam || 0) + ", missing " + (s.missing || 0) + '">'
    + parts.filter(function (p) { return p[1] > 0; }).map(function (p) {
        return '<span class="seg-' + p[0] + '" style="width:' + Math.round(p[1] / total * 100) + '%"></span>';
      }).join("") + "</div>"
    + '<div class="muted">Inbox ' + (s.inbox || 0) + " · Promotions " + (s.promotion || 0) + " · Spam " + (s.spam || 0) + "</div>";
}
function filteredPlacementTests() {
  var needle = window._dpPlacementSearch.toLowerCase();
  return window._dpTests.filter(function (t) {
    if (window._dpPlacementType && t.type !== window._dpPlacementType) return false;
    if (window._dpPlacementStatus && t.status !== window._dpPlacementStatus) return false;
    if (!needle) return true;
    return String(t.name || "").toLowerCase().indexOf(needle) >= 0;
  });
}
function dpPlacement() {
  loading("Deliverability Pro");
  Promise.all([safe(api("/api/placement/tests"), []), safe(api("/api/placement/seeds"), [])]).then(function (out) {
    var tests = out[0] || [], seeds = out[1] || [];
    window._dpTests = tests;
    window._dpSeeds = seeds;
    var recurring = tests.filter(function (t) { return t.type === "recurring" && t.status === "active"; }).length;
    var rates = tests.map(dpInboxRate).filter(function (r) { return r != null; });
    var avgInbox = rates.length ? Math.round(rates.reduce(function (a, b) { return a + b; }, 0) / rates.length) + "%" : "—";
    var neverRun = tests.filter(function (t) { return !t.latest_summary; }).length;
    var enabledSeeds = seeds.filter(function (s) { return s.enabled; }).length;
    var seedBody = seeds.map(function (s) {
      return "<tr><td>" + esc(s.email) + "</td><td>" + esc(String(s.provider || "").replace(/_/g, " ")) + "</td><td>"
        + statusBadge(s.enabled ? "active" : "paused") + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="dpToggleSeed(' + q(s.id) + "," + (s.enabled ? "false" : "true") + ')">'
        + (s.enabled ? "Disable" : "Enable") + "</button>"
        + '<button class="btn-danger btn-sm" onclick="dpDeleteSeed(' + q(s.id) + ')">Remove</button></div></td></tr>';
    });
    var typeOptions = [["", "All types"], ["one_off", "One-off"], ["recurring", "Recurring"], ["manual", "Manual seeds"], ["external", "External code"]].map(function (o) {
      return '<option value="' + o[0] + '"' + (window._dpPlacementType === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
    }).join("");
    var statusOptions = [["", "All statuses"], ["active", "Active"], ["paused", "Paused"]].map(function (o) {
      return '<option value="' + o[0] + '"' + (window._dpPlacementStatus === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
    }).join("");
    shell(head("Deliverability Pro", "Seed inboxes show whether mail lands in the inbox, promotions, or spam.",
      '<button class="btn-ghost" onclick="dpAddSeed()">Add seed inbox</button><button class="btn" onclick="dpAddPlacement()">New placement test</button>')
      + dpTabs()
      + kpiRow([
        kpiCard("Placement tests", tests.length, neverRun + " have not run yet", ""),
        kpiCard("Recurring active", recurring, "Running on a schedule", "blue"),
        kpiCard("Average inbox rate", avgInbox, rates.length ? "Across " + rates.length + " tested campaigns" : "Run a test to measure placement", "green"),
        kpiCard("Seed inboxes", enabledSeeds + " of " + seeds.length, seeds.length ? "Enabled for placement runs" : "Add seed inboxes to start testing", seeds.length ? "amber" : "rose")
      ])
      + (seeds.length ? "" : '<div class="notice notice-amber"><strong>No seed inboxes configured yet.</strong> '
          + "Add seed addresses you control at Google, Microsoft and other providers, then create a placement test. "
          + '<button class="btn btn-sm" style="margin-left:8px" onclick="dpAddSeed()">Add seed inbox</button></div>')
      + '<div class="toolbar">' + searchBox("placement-search", "Search placement tests", window._dpPlacementSearch, "dpPlacementSearchInput(this)", "clearDpPlacementSearch()")
      + '<select id="placement-type" aria-label="Filter by type" onchange="setDpPlacementType(this.value)">' + typeOptions + "</select>"
      + '<select id="placement-status" aria-label="Filter by status" onchange="setDpPlacementStatus(this.value)">' + statusOptions + "</select>"
      + '<span class="result-count" id="placement-count"></span></div>'
      + '<div id="placement-chips"></div><div id="placement-results"></div>'
      + '<h2 class="section-title">Seed inboxes</h2>'
      + (seedBody.length ? table(["Seed address", "Provider", "Status", "Actions"], seedBody)
          : emptyState("No seed inboxes yet", "Seed inboxes are addresses you control that receive test sends so Warmbly can report inbox, promotions or spam placement per provider.",
              '<button class="btn" onclick="dpAddSeed()">Add seed inbox</button>')));
    paintPlacement();
  }).catch(function (e) { failView("Deliverability Pro", e); });
}
function dpPlacementSearchInput(node) {
  window._dpPlacementSearch = String(node.value || "").trim();
  paintPlacement();
}
function clearDpPlacementSearch() {
  window._dpPlacementSearch = "";
  var node = el("placement-search");
  if (node) node.value = "";
  paintPlacement();
}
function setDpPlacementType(value) {
  window._dpPlacementType = value || "";
  var node = el("placement-type");
  if (node) node.value = window._dpPlacementType;
  paintPlacement();
}
function setDpPlacementStatus(value) {
  window._dpPlacementStatus = value || "";
  var node = el("placement-status");
  if (node) node.value = window._dpPlacementStatus;
  paintPlacement();
}
function clearDpPlacementFilters() {
  window._dpPlacementSearch = "";
  window._dpPlacementType = "";
  window._dpPlacementStatus = "";
  var search = el("placement-search");
  if (search) search.value = "";
  var type = el("placement-type");
  if (type) type.value = "";
  var status = el("placement-status");
  if (status) status.value = "";
  paintPlacement();
}
function paintPlacement() {
  var results = el("placement-results");
  if (!results) return;
  var tests = filteredPlacementTests();
  var count = el("placement-count");
  if (count) count.textContent = "Showing " + tests.length + " of " + window._dpTests.length + " tests";
  var chips = [];
  if (window._dpPlacementSearch) chips.push({ label: "Search: " + window._dpPlacementSearch, clear: "clearDpPlacementSearch()" });
  if (window._dpPlacementType) chips.push({ label: "Type: " + window._dpPlacementType.replace(/_/g, " "), clear: "setDpPlacementType('')" });
  if (window._dpPlacementStatus) chips.push({ label: "Status: " + window._dpPlacementStatus, clear: "setDpPlacementStatus('')" });
  el("placement-chips").innerHTML = filterChips(chips, "clearDpPlacementFilters()");
  if (!window._dpTests.length) {
    results.innerHTML = emptyState("No placement tests yet", "Create a test with your real subject and body. Warmbly sends it from your mailboxes to seed inboxes and reports inbox, promotions and spam placement per provider.",
      '<button class="btn" onclick="dpAddPlacement()">New placement test</button>');
    return;
  }
  if (!tests.length) {
    results.innerHTML = emptyState("No tests match", "No placement test matches the current search and filters.",
      '<button class="btn-ghost" onclick="clearDpPlacementFilters()">Clear filters</button>');
    return;
  }
  var rows = tests.map(function (t) {
    var s = dpPlacementSummary(t);
    var inboxRate = dpInboxRate(t);
    var spamRate = dpSpamRate(t);
    var schedule = t.type === "recurring"
      ? '<div class="muted">Every ' + esc((t.schedule && t.schedule.interval_days) || 1) + " days"
        + (t.next_run_at ? " · next " + fmtDate(t.next_run_at) : "") + "</div>"
      : "";
    return '<tr><td><span class="strong">' + esc(t.name) + "</span>" + schedule + "</td>"
      + "<td>" + esc(String(t.type || "").replace(/_/g, " ")) + "</td>"
      + "<td>" + statusBadge(t.status) + "</td>"
      + "<td>" + (inboxRate == null ? '<span class="muted">—</span>' : "<span class=\\"strong\\">" + inboxRate + "%</span>") + "</td>"
      + "<td>" + (spamRate == null ? '<span class="muted">—</span>' : spamRate + "%") + "</td>"
      + "<td>" + dpSegBar(t) + (s.score == null ? "" : '<div class="muted">Score ' + esc(s.score) + "</div>") + "</td>"
      + '<td class="muted">' + fmtDate(t.last_run_at) + "</td>"
      + '<td><div class="row-tight"><button class="btn btn-sm" onclick="dpPlacementDetail(' + q(t.id) + ')">View results</button>'
      + '<button class="btn-ghost btn-sm" onclick="dpRunPlacement(' + q(t.id) + ')">Run now</button>'
      + '<button class="btn-ghost btn-sm" onclick="dpSharePlacement(' + q(t.id) + ')">Share link</button>'
      + (t.status === "active"
          ? '<button class="btn-ghost btn-sm" onclick="dpTogglePlacement(' + q(t.id) + "," + q("paused") + ')">Pause</button>'
          : '<button class="btn-ghost btn-sm" onclick="dpTogglePlacement(' + q(t.id) + "," + q("active") + ')">Resume</button>')
      + '<button class="btn-danger btn-sm" onclick="dpDeletePlacement(' + q(t.id) + ')">Delete</button></div></td></tr>';
  });
  results.innerHTML = '<div class="table-wrap"><table><thead><tr>'
    + "<th>Test</th><th>Type</th><th>Status</th><th>Inbox rate</th><th>Spam rate</th><th>Latest placement</th><th>Last run</th><th>Actions</th>"
    + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
}
function dpPlacementDetail(id) {
  var test = window._dpTests.filter(function (t) { return String(t.id) === String(id); })[0] || {};
  Promise.all([
    safe(api("/api/placement/tests/" + id + "/results"), { results: [], summary: {} }),
    safe(api("/api/placement/tests/" + id + "/runs"), [])
  ]).then(function (out) {
    var results = (out[0] && out[0].results) || [];
    var summary = (out[0] && out[0].summary) || {};
    var runs = out[1] || [];
    var byProvider = summary.by_provider || {};
    var providerRows = Object.keys(byProvider).sort().map(function (provider) {
      var b = byProvider[provider] || {};
      var done = (b.total || 0) - (b.pending || 0);
      return "<tr><td><span class=\\"strong\\">" + esc(String(provider).replace(/_/g, " ")) + "</span></td>"
        + "<td>" + (b.total || 0) + "</td><td>" + (b.inbox || 0) + "</td><td>" + (b.promotion || 0) + "</td>"
        + "<td>" + (b.spam || 0) + "</td><td>" + (b.missing || 0) + "</td>"
        + "<td>" + (done ? Math.round((b.inbox || 0) / done * 100) + "%" : "—") + "</td></tr>";
    });
    var resultRows = results.slice(0, 200).map(function (r) {
      var cls = String(r.classification || "pending");
      var kind = cls === "inbox" ? "badge-green" : cls === "spam" ? "badge-red" : cls === "promotion" ? "badge-amber" : "badge-gray";
      return "<tr><td>" + esc(r.seed_email || "") + "</td><td>" + esc(String(r.provider || "").replace(/_/g, " ")) + "</td>"
        + "<td>" + esc(r.sender_email || "") + "</td><td>" + badge(cls.replace(/_/g, " "), kind) + "</td>"
        + '<td class="muted">' + fmtDate(r.classified_at || r.sent_at || r.created_at) + "</td></tr>";
    });
    var runRows = runs.map(function (r) {
      var s = r.summary || {};
      return "<tr><td>" + fmtDate(r.started_at) + "</td><td>" + statusBadge(r.status) + "</td>"
        + "<td>" + (r.score == null ? "—" : esc(r.score)) + "</td>"
        + "<td>" + (s.inbox_rate == null ? "—" : s.inbox_rate + "%") + "</td>"
        + '<td class="muted">Inbox ' + (s.inbox || 0) + " · Promotions " + (s.promotion || 0) + " · Spam " + (s.spam || 0) + " · Missing " + (s.missing || 0) + "</td></tr>";
    });
    var content = test.content || {};
    openModal((test.name || "Placement test") + " results",
      kpiRow([
        kpiCard("Inbox rate", summary.inbox_rate == null ? "—" : summary.inbox_rate + "%", (summary.inbox || 0) + " of " + ((summary.total || 0) - (summary.pending || 0)) + " classified seeds", "green"),
        kpiCard("Spam", summary.spam || 0, "Seeds that landed in spam", "rose"),
        kpiCard("Promotions", summary.promotion || 0, "Seeds in promotions or other folders", "amber"),
        kpiCard("Missing or pending", (summary.missing || 0) + (summary.pending || 0), "Not found yet or awaiting classification", "blue")
      ])
      + "<h2>Placement by provider</h2>"
      + (providerRows.length ? table(["Provider", "Seeds", "Inbox", "Promotions", "Spam", "Missing", "Inbox rate"], providerRows)
          : '<p class="muted">No results yet. Run the test, then sync seed inboxes to classify where each send landed.</p>')
      + '<h2 class="section-title">Per-seed results</h2>'
      + (resultRows.length ? table(["Seed address", "Provider", "Sender", "Placement", "Checked"], resultRows)
          : '<p class="muted">No seed results recorded yet.</p>')
      + '<h2 class="section-title">Run history</h2>'
      + (runRows.length ? table(["Started", "Status", "Score", "Inbox rate", "Breakdown"], runRows)
          : '<p class="muted">This test has not run yet.</p>')
      + (content.subject || content.body
          ? '<h2 class="section-title">Content snapshot</h2><div class="card"><div class="strong">' + esc(content.subject || "") + '</div><div class="pre-wrap" style="margin-top:8px">' + esc(content.body || "") + "</div></div>"
          : "")
      + '<div id="placement-fix" style="margin-top:14px"></div>'
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="dpRunPlacement(' + q(id) + ')">Run now</button>'
      + '<button class="btn-ghost" onclick="dpSyncPlacement(' + q(id) + ')">Sync seed inboxes</button>'
      + '<button class="btn-ghost" onclick="dpFixPlacement(' + q(id) + ')">Get fix suggestions</button>'
      + '<button class="btn-ghost" onclick="dpSharePlacement(' + q(id) + ')">Share link</button>'
      + '<button class="btn-ghost" onclick="closeForm()">Close</button></div>', true);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dpSyncPlacement(id) {
  api("/api/placement/tests/" + id + "/sync-results", { method: "POST", body: {} }).then(function (r) {
    toast("Classified " + (r.classified || 0) + " seed results, " + (r.pending || 0) + " still pending.", "success");
    dpPlacementDetail(id);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dpFixPlacement(id) {
  var node = el("placement-fix");
  if (node) node.innerHTML = '<p class="muted">Checking copy, authentication and blocklist signals…</p>';
  api("/api/placement/tests/" + id + "/fix-suggestions", { method: "POST", body: {} }).then(function (r) {
    var suggestions = (r && r.suggestions) || [];
    if (!node) return;
    node.innerHTML = "<h2>Fix suggestions</h2>" + (suggestions.length
      ? suggestions.map(function (s) {
          return '<div class="card"><span class="strong">' + esc(String(s.area || "general").replace(/_/g, " ")) + "</span>"
            + '<div>' + esc(s.issue || "") + '</div><div class="muted">' + esc(s.fix || "") + "</div></div>";
        }).join("")
      : '<p class="muted">No copy or authentication issues found for this test.</p>')
      + (r && r.note ? '<p class="help">' + esc(r.note) + "</p>" : "");
  }).catch(function (e) {
    if (node) node.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>";
  });
}
function dpTogglePlacement(id, status) {
  api("/api/placement/tests/" + id, { method: "PATCH", body: { status: status } }).then(function () {
    toast(status === "paused" ? "Placement test paused." : "Placement test resumed.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dpDeletePlacement(id) {
  var test = window._dpTests.filter(function (t) { return String(t.id) === String(id); })[0];
  confirmModal("Delete this placement test?",
    (test ? test.name + " and its run history will be removed." : "Its run history will be removed."),
    "Delete test", function () {
      return api("/api/placement/tests/" + id, { method: "DELETE" }).then(function () {
        toast("Placement test deleted.", "success");
        render();
      });
    });
}
function dpToggleSeed(id, enabled) {
  api("/api/placement/seeds/" + id, { method: "PATCH", body: { enabled: enabled } }).then(function () {
    toast(enabled ? "Seed inbox enabled." : "Seed inbox disabled.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dpDeleteSeed(id) {
  confirmModal("Remove this seed inbox?", "Future placement runs will not send to it. Past results stay in run history.",
    "Remove seed", function () {
      return api("/api/placement/seeds/" + id, { method: "DELETE" }).then(function () {
        toast("Seed inbox removed.", "success");
        render();
      });
    });
}
function dpAddSeed() {
  openForm("Add seed inbox", [
    { name: "email", label: "Seed email address", placeholder: "seed@example.com" },
    { name: "provider", label: "Provider", type: "select", options: [["google", "Google Workspace"], ["microsoft", "Microsoft 365"], ["gmail", "Gmail"], ["yahoo", "Yahoo"], ["apple", "Apple"], ["other", "Other"]] }
  ], function (d) {
    return api("/api/placement/seeds", { method: "POST", body: d }).then(function () { toast("Seed inbox added.", "success"); });
  }, "Add seed");
}
function dpAddPlacement() {
  openForm("New placement test", [
    { name: "name", label: "Test name", placeholder: "Weekly inbox check" },
    { name: "type", label: "Type", type: "select", options: [["one_off", "One-off"], ["recurring", "Recurring"], ["manual", "Manual seeds"], ["external", "External code"]] },
    { name: "subject", label: "Subject", placeholder: "Quick question" },
    { name: "body", label: "Message", type: "textarea", rows: 5, placeholder: "Write the message exactly as recipients will see it." },
    { name: "sender_count", label: "Sender mailboxes per run", type: "number", value: "3", help: "Warmbly picks this many sending mailboxes for each run. One credit per sender per run." },
    { name: "interval_days", label: "Recurring interval (days)", type: "number", value: "7", help: "Only used for recurring tests." },
    { name: "recovery_enabled", label: "Pause senders if placement drops", type: "checkbox", help: "Recovery automation pauses tested mailboxes when the inbox rate falls below your threshold." },
    { name: "recovery_threshold", label: "Inbox rate threshold (%)", type: "number", value: "70" }
  ], function (d) {
    var payload = {
      name: d.name,
      type: d.type,
      content: { subject: d.subject, body: d.body },
      sender_selection: { mode: "random", count: Math.max(1, Number(d.sender_count) || 1) },
      schedule: d.type === "recurring" ? { interval_days: Math.max(1, Number(d.interval_days) || 7) } : {},
      recovery: d.recovery_enabled
        ? { enabled: true, inbox_rate_threshold: Math.max(0, Math.min(100, Number(d.recovery_threshold) || 70)), action: "pause_mailbox", scope: "tested" }
        : { enabled: false }
    };
    return api("/api/placement/tests", { method: "POST", body: payload })
      .then(function () { toast("Placement test created. Run it to send to your seed inboxes.", "success"); });
  }, "Create test");
}
function dpRunPlacement(id) {
  api("/api/placement/tests/" + id + "/run", { method: "POST", body: {} }).then(function (r) {
    toast("Placement run started for " + (r.senders || 0) + " senders.", "success");
    closeForm();
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dpSharePlacement(id) {
  api("/api/placement/tests/" + id + "/share", { method: "POST", body: {} }).then(function (r) {
    copyText(location.origin + r.share_path, "Share link copied. Anyone with the link can view results.");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dpVerify() {
  loading("Deliverability Pro");
  Promise.all([safe(api("/api/verify/tasks"), []), safe(api("/api/verify/provider"), {})]).then(function (out) {
    var tasks = out[0], provider = out[1] || {};
    var body = tasks.map(function (t) {
      return "<tr><td>" + esc(String(t.kind || "").replace(/_/g, " ")) + "</td><td>" + statusBadge(t.status) + '</td><td class="muted">'
        + (t.processed || 0) + " of " + (t.total || 0) + '</td><td class="muted">Valid ' + (t.valid_count || 0)
        + " · Invalid " + (t.invalid_count || 0) + " · Risky " + (t.risky_count || 0) + '</td><td class="muted">' + fmtDate(t.created_at) + "</td></tr>";
    });
    var note = provider.configured
      ? "Deep verification provider connected: " + esc(provider.provider || "") + "."
      : "Built-in checks are on (syntax, mail servers, disposable and role addresses). Connect a verification provider for mailbox-level depth.";
    shell(head("Deliverability Pro", note,
      '<button class="btn-ghost" onclick="dpVerifyBulk()">Verify a list</button><button class="btn" onclick="dpVerifyOne()">Verify an address</button>')
      + dpTabs() + table(["Check", "Status", "Progress", "Results", "Started"], body));
  }).catch(function (e) { failView("Deliverability Pro", e); });
}
function dpVerifyOne() {
  openForm("Verify an address", [{ name: "email", label: "Email address", placeholder: "person@company.com" }], function (d) {
    return api("/api/verify", { method: "POST", body: d }).then(function (r) {
      toast(d.email + " is " + String(r.status || "").toLowerCase() + ".", r.status === "VALID" ? "success" : "error");
    });
  }, "Verify");
}
function dpVerifyBulk() {
  openForm("Verify a list", [{ name: "emails", label: "Email addresses, one per line", type: "textarea", rows: 8 }], function (d) {
    var emails = String(d.emails || "").split(/\\s+/).filter(Boolean);
    return api("/api/verify/bulk", { method: "POST", body: { emails: emails } }).then(function (t) {
      toast("Verification started for " + (t.total || emails.length) + " addresses.", "success");
    });
  }, "Start verification");
}
function dpRules() {
  loading("Deliverability Pro");
  Promise.all([safe(api("/api/deliverability/rules"), []), safe(api("/api/blocklist"), []),
    safe(api("/api/deliverability/recovery"), [])]).then(function (out) {
    var rules = out[0], blocked = out[1], recovery = out[2];
    var ruleBody = rules.map(function (r) {
      return "<tr><td>" + esc(r.name) + "</td><td>" + esc(String(r.scope_type || "all").replace(/_/g, " ")) + "</td><td>"
        + statusBadge(r.enabled ? "active" : "paused") + '</td><td class="muted">Priority ' + (r.priority || 0)
        + '</td><td class="muted">' + fmtDate(r.last_triggered_at) + "</td></tr>";
    });
    var blockBody = blocked.map(function (b) {
      return "<tr><td><span class=\\"strong\\">" + esc(b.value) + "</span></td><td>" + badge(b.kind, b.kind === "domain" ? "badge-amber" : "badge-red")
        + '</td><td class="muted">' + esc(b.reason || "") + '</td><td class="muted">' + esc(String(b.source || "manual").replace(/_/g, " "))
        + '</td><td class="muted">' + fmtDate(b.created_at)
        + '</td><td><button class="btn-ghost btn-sm" onclick="dpUnblock(' + q(b.id) + ')">Unblock</button></td></tr>';
    });
    var recBody = recovery.map(function (r) {
      return "<tr><td>" + esc(r.mailbox_email || r.mailbox_id) + "</td><td>" + statusBadge(r.status) + '</td><td class="muted">Until '
        + fmtDate(r.expires_at) + '</td><td><button class="btn-ghost" onclick="dpForceExit(' + q(r.mailbox_id) + ')">End recovery</button></td></tr>';
    });
    shell(head("Deliverability Pro", "Automation rules slow mailboxes down before providers do, and the blocklist stops sends outright.",
      '<button class="btn-ghost" onclick="dpAddBlock()">Block an address</button><button class="btn" onclick="dpAddRule()">New automation rule</button>')
      + dpTabs() + "<h2 style='margin:8px 0 12px'>Automation and recovery rules</h2>"
      + table(["Rule", "Applies to", "Status", "Priority", "Last triggered"], ruleBody)
      + "<h2 style='margin:24px 0 12px'>Mailboxes in recovery</h2>"
      + table(["Mailbox", "Status", "Recovery window", ""], recBody)
      + "<h2 style='margin:24px 0 12px'>Block List</h2><p class=\\"sub\\" style=\\"margin-bottom:12px\\">Blocked people and domains never receive campaign sends. Unblock here or from the Unibox thread.</p>"
      + table(["Blocked", "Kind", "Reason", "Source", "Blocked on", "Actions"], blockBody));
  }).catch(function (e) { failView("Deliverability Pro", e); });
}
function dpAddRule() {
  openForm("New automation rule", [
    { name: "name", label: "Rule name", placeholder: "Slow down on bounces" },
    { name: "bounce_rate", label: "Trigger when the 3-day bounce rate is above (%)", type: "number", value: 5 },
    { name: "min_sent", label: "Only after at least this many sends", type: "number", value: 50 },
    { name: "daily_cap", label: "Recovery daily cap per mailbox", type: "number", value: 10 },
    { name: "duration_days", label: "Recovery length (days)", type: "number", value: 3 }
  ], function (d) {
    return api("/api/deliverability/rules", { method: "POST", body: {
      name: d.name, scope_type: "all",
      conditions: [{ metric: "bounce_rate_3d", op: ">", value: Number(d.bounce_rate), min_sent: Number(d.min_sent) }],
      action: { daily_cap: Number(d.daily_cap), duration_days: Number(d.duration_days), revert: true }
    } }).then(function () { toast("Rule created.", "success"); });
  }, "Create rule");
}
function dpAddBlock() {
  openForm("Block an address or domain", [
    { name: "value", label: "Email address or domain", placeholder: "person@company.com" },
    { name: "reason", label: "Reason (optional)" }
  ], function (d) {
    var kind = String(d.value || "").indexOf("@") >= 0 ? "email" : "domain";
    return api("/api/blocklist", { method: "POST", body: { kind: kind, value: d.value, reason: d.reason } })
      .then(function () { toast("Added to the blocklist.", "success"); });
  }, "Block");
}
function dpUnblock(id) {
  confirmModal("Remove from the blocklist?", "Sends to this address or domain will be allowed again.", "Remove", function () {
    return api("/api/blocklist/" + id, { method: "DELETE" }).then(function () { toast("Removed from the blocklist.", "success"); render(); });
  });
}
function dpForceExit(mailboxId) {
  confirmModal("End recovery now?", "The mailbox returns to the limits it had before recovery started.", "End recovery", function () {
    return api("/api/deliverability/recovery/" + mailboxId + "/force-exit", { method: "POST", body: {} })
      .then(function () { toast("Recovery ended.", "success"); render(); });
  });
}
if (window.registerSection) registerSection("deliverability-pro", "Deliverability Pro", viewDeliverabilityPro);
</script>`;
