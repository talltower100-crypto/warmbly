// S14 — Mailbox automation/recovery rules, bounce taxonomy, content spam
// scoring, DNSBL checks. Rules are evaluated on cron with min-activity
// guards so a quiet mailbox is never throttled on noise; only the
// highest-priority matching rule applies and recovery never stacks.
import { dnsQuery, stripDot } from "./deliverability.js";
import { requireWrite } from "./shared.js";

const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };

// ---------- bounce taxonomy: sender/recipient x reason x hard/soft ----------
const BOUNCE_RULES = [
  // [reason, side, severity, patterns]
  ["mailbox_not_found", "recipient", "hard", [/user unknown/i, /no such user/i, /mailbox (not found|unavailable|does not exist)/i, /recipient (address )?rejected.*unknown/i, /invalid (recipient|mailbox|address)/i, /5\.1\.1/, /does not exist/i, /unknown recipient/i, /no mailbox/i]],
  ["domain_not_found", "recipient", "hard", [/domain (not found|does not exist|invalid)/i, /no mx/i, /name service error/i, /host (not found|unknown)/i, /5\.1\.2/, /dns.*(fail|error)/i]],
  ["mailbox_full", "recipient", "soft", [/mailbox (is )?full/i, /quota exceeded/i, /over quota/i, /storage (full|exceeded)/i, /5\.2\.2/, /insufficient storage/i]],
  ["message_too_large", "sender", "hard", [/message (too large|size exceeds|exceeds)/i, /size limit/i, /5\.2\.3/, /552.*size/i]],
  ["authentication_failure", "sender", "hard", [/spf/i, /dkim/i, /dmarc/i, /authentication (failed|failure|required)/i, /5\.7\.26/, /5\.7\.23/, /alignment/i]],
  ["blocked_spam", "sender", "hard", [/spam/i, /blacklist/i, /blocklist/i, /dnsbl/i, /listed (in|on)/i, /reputation/i, /5\.7\.1.*(spam|block)/i, /bulk mail/i]],
  ["blocked_policy", "sender", "hard", [/policy/i, /not authorized/i, /access denied/i, /relay(ing)? denied/i, /5\.7\./, /permission denied/i, /sender (rejected|denied|blocked)/i, /unauthenticated/i]],
  ["rate_limited", "sender", "soft", [/rate limit/i, /too many (messages|connections|recipients)/i, /throttl/i, /4\.7\.0/, /try again later/i, /temporarily (deferred|rejected)/i]],
  ["greylisted", "sender", "soft", [/greylist/i, /graylist/i, /4\.2\.0/, /please try again/i]],
  ["connection_timeout", "recipient", "soft", [/timed? ?out/i, /connection (refused|reset|closed|dropped)/i, /network (error|unreachable)/i, /4\.4\./]],
  ["dns_failure", "recipient", "soft", [/temporary dns/i, /dns (timeout|temporary)/i, /4\.4\.3/, /name resolution/i]],
  ["user_disabled", "recipient", "hard", [/account (disabled|inactive|closed|suspended)/i, /user (disabled|inactive)/i, /5\.2\.1/, /mailbox disabled/i, /addressee unknown.*disabled/i]],
  ["content_rejected", "sender", "hard", [/content (rejected|filtered|policy)/i, /message rejected/i, /attachment (rejected|not allowed|blocked)/i, /virus/i, /malware/i, /5\.6\./]],
  ["recipient_rejected", "recipient", "hard", [/recipient (rejected|refused)/i, /address rejected/i, /5\.1\.0/, /bad destination/i]],
  ["temporary_failure", "recipient", "soft", [/temporary (failure|error|problem)/i, /4\.\d\.\d/, /\b4[0-9][0-9]\b/]],
];
export const BOUNCE_TAXONOMY = BOUNCE_RULES.map(([reason, side, severity]) => ({ reason, side, severity }));

export function classifyBounce(text) {
  const t = String(text || "");
  const enhanced = (t.match(/\b([245]\.\d{1,3}\.\d{1,3})\b/) || [])[1] || null;
  const codeMatch = t.match(/\b([245][0-9][0-9])\b/);
  const smtpCode = codeMatch ? parseInt(codeMatch[1], 10) : null;
  for (const [reason, side, severity, patterns] of BOUNCE_RULES) {
    if (patterns.some((re) => re.test(t))) {
      return { side, reason, severity, hard: severity === "hard", soft: severity === "soft",
        retryable: severity === "soft", smtp_code: smtpCode, enhanced_code: enhanced };
    }
  }
  const hard = (enhanced && enhanced.startsWith("5")) || (smtpCode && smtpCode >= 500);
  return { side: "recipient", reason: "unknown", severity: hard ? "hard" : "soft",
    hard: !!hard, soft: !hard, retryable: !hard, smtp_code: smtpCode, enhanced_code: enhanced };
}

// ---------- content spam scoring (SpamAssassin-style rules) ----------
const SPAM_PHRASES = [
  ["free money", 2.5], ["risk-free", 1.8], ["risk free", 1.8], ["act now", 1.8], ["limited time", 1.5],
  ["guaranteed", 1.5], ["100% free", 2.2], ["no obligation", 1.5], ["winner", 1.8], ["you have won", 2.5],
  ["cash bonus", 2.2], ["make money", 2.0], ["work from home", 1.2], ["double your", 2.0],
  ["miracle", 1.5], ["urgent", 1.2], ["immediate action", 1.8], ["click here", 1.5],
  ["buy now", 1.5], ["order now", 1.2], ["special promotion", 1.2], ["lowest price", 1.5],
  ["cheap", 0.8], ["discount", 0.6], ["save big", 1.5], ["credit card", 0.8], ["wire transfer", 2.0],
  ["bitcoin", 1.5], ["crypto", 1.0], ["dear friend", 1.5], ["dear sir", 1.2], ["congratulations", 1.2],
  ["claim your", 1.8], ["exclusive deal", 1.2], ["once in a lifetime", 1.8], ["satisfaction guaranteed", 1.8],
  ["no credit check", 2.0], ["pre-approved", 1.5], ["apply now", 1.0], ["while supplies last", 1.5],
];
export function contentScore(subject, body, opts = {}) {
  const subj = String(subject || "");
  const text = String(body || "");
  const plain = text.replace(/<[^>]+>/g, " ");
  const rules = [];
  const add = (id, description, points) => { if (points) rules.push({ id, description, points: +points.toFixed(2) }); };

  if (!subj.trim()) add("NO_SUBJECT", "No subject line", 1.5);
  if (subj.length > 90) add("LONG_SUBJECT", "Subject is longer than 90 characters", 0.8);
  const subjLetters = subj.replace(/[^A-Za-z]/g, "");
  if (subjLetters.length >= 8 && subjLetters === subjLetters.toUpperCase()) add("SUBJECT_ALL_CAPS", "Subject is all capitals", 1.8);
  if (/^\s*(re|fwd?)\s*:/i.test(subj) && opts.is_reply !== true) add("FAKE_REPLY_SUBJECT", "Subject pretends to be a reply or forward", 1.5);
  const bangs = (subj.match(/!/g) || []).length + (plain.match(/!/g) || []).length;
  if (bangs >= 3) add("EXCESSIVE_EXCLAMATION", bangs + " exclamation marks", Math.min(2, 0.4 * bangs));
  if (/\$\$\$|€€€|£££/.test(subj + plain)) add("MONEY_SYMBOLS", "Repeated currency symbols", 1.5);
  if (/\b\d{1,3}%\s*(off|free|discount)/i.test(subj + plain)) add("PERCENT_PROMO", "Percentage discount promotion", 1.0);

  const hay = (subj + "\n" + plain).toLowerCase();
  let phrasePoints = 0;
  for (const [phrase, points] of SPAM_PHRASES) {
    if (hay.includes(phrase)) { phrasePoints += points; add("PHRASE_" + phrase.replace(/[^a-z0-9]+/gi, "_").toUpperCase(),
      'Spam-associated phrase "' + phrase + '"', points); }
  }
  const urls = plain.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  if (urls.length >= 5) add("MANY_URLS", urls.length + " links in one message", Math.min(2.5, 0.3 * urls.length));
  const shorteners = urls.filter((u) => /bit\.ly|tinyurl|t\.co|goo\.gl|ow\.ly|rb\.gy|cutt\.ly|shorturl/i.test(u));
  if (shorteners.length) add("URL_SHORTENER", "Link shortener hides the destination", 1.8);
  const ipUrls = urls.filter((u) => /https?:\/\/\d+\.\d+\.\d+\.\d+/i.test(u));
  if (ipUrls.length) add("IP_URL", "Link uses a raw IP address", 2.0);
  const words = plain.trim().split(/\s+/).filter(Boolean).length;
  if (words > 0 && urls.length / Math.max(words, 1) > 0.1 && urls.length >= 2) {
    add("LINK_HEAVY", "Links make up a large share of the message", 1.2);
  }
  if (/<img/i.test(text) && words < 20) add("IMAGE_HEAVY", "Mostly images with very little text", 1.5);
  if (/<[^>]+>/.test(text) && !plain.trim()) add("HTML_ONLY", "HTML with no readable text", 2.0);
  if (opts.has_unsubscribe === false || (words > 40 && !/unsubscribe|opt.?out|stop receiving/i.test(plain))) {
    add("NO_UNSUBSCRIBE", "No unsubscribe wording in a longer message", 1.0);
  }
  const bodyLetters = plain.replace(/[^A-Za-z]/g, "");
  if (bodyLetters.length > 100) {
    const caps = (plain.match(/[A-Z]/g) || []).length;
    if (caps / bodyLetters.length > 0.4) add("BODY_CAPS", "Large share of the body is capitals", 1.2);
  }
  if (/[A-Za-z]\s{2,}[A-Za-z]/.test(plain) && words < 30) add("SPACED_TEXT", "Unusual spacing can look like filter evasion", 0.8);
  if (/\b(v1agra|fr33|m0ney|c@sh|pr1ze|w1nner)\b/i.test(plain)) add("OBFUSCATED_WORDS", "Obfuscated spam words", 2.5);
  if (words > 0 && words < 10 && urls.length >= 1) add("SHORT_WITH_LINK", "Very short message whose main content is a link", 1.2);

  const score = +rules.reduce((sum, r) => sum + r.points, 0).toFixed(2);
  const grade = score >= 5 ? "high" : score >= 2.5 ? "medium" : "low";
  return { score, grade, rules,
    summary: grade === "high" ? "This copy is likely to trip spam filters. Rewrite the flagged phrases and links."
      : grade === "medium" ? "Some filter risk. Address the flagged items before sending at volume."
      : "No major spam-filter signals in this copy." };
}

// ---------- DNSBL checks via DoH ----------
export const DNSBL_LISTS = [
  { zone: "zen.spamhaus.org", kind: "ip", name: "Spamhaus ZEN" },
  { zone: "bl.spamcop.net", kind: "ip", name: "SpamCop" },
  { zone: "b.barracudacentral.org", kind: "ip", name: "Barracuda" },
  { zone: "dnsbl.sorbs.net", kind: "ip", name: "SORBS" },
  { zone: "psbl.surriel.com", kind: "ip", name: "PSBL" },
  { zone: "dbl.spamhaus.org", kind: "domain", name: "Spamhaus DBL" },
  { zone: "multi.surbl.org", kind: "domain", name: "SURBL" },
  { zone: "multi.uribl.com", kind: "domain", name: "URIBL" },
];
export async function checkDnsbl(target, opts = {}) {
  const value = String(target || "").trim().toLowerCase();
  const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(value);
  const kind = opts.kind || (isIp ? "ip" : "domain");
  const lists = DNSBL_LISTS.filter((l) => l.kind === kind);
  const results = [];
  for (const list of lists) {
    const query = kind === "ip"
      ? value.split(".").reverse().join(".") + "." + list.zone
      : stripDot(value) + "." + list.zone;
    const res = await dnsQuery(query, "A", opts.fetchFn || null);
    const codes = res.answers.filter((a) => /^127\./.test(a));
    // 127.255.255.x means the list refused the query (rate limit / open resolver).
    const refused = codes.some((c) => c.startsWith("127.255.255."));
    const listed = codes.length > 0 && !refused;
    results.push({ list: list.name, zone: list.zone, listed,
      status: refused ? "unknown" : listed ? "listed" : res.error ? "unknown" : "clear",
      codes, detail: refused ? "The list refused this query, so the result is unknown." : null });
  }
  return { target: value, kind, listed: results.some((r) => r.listed),
    listed_on: results.filter((r) => r.listed).map((r) => r.list), results };
}

const METRICS = ["bounce_rate_3d", "warmup_health_7d", "warmup_health_google_7d",
  "warmup_health_microsoft_7d", "reply_rate_7d", "reply_rate_14d", "reply_rate_30d", "health_score"];
export function normalizeConditions(input) {
  if (Array.isArray(input)) {
    return input.filter((c) => c && METRICS.includes(c.metric)).map((c) => ({
      metric: c.metric, op: [">", ">=", "<", "<="].includes(c.op) ? c.op : ">",
      value: Number(c.value) || 0,
      min_sent: c.min_sent == null ? null : Number(c.min_sent),
      min_contacted: c.min_contacted == null ? null : Number(c.min_contacted),
    }));
  }
  if (input && typeof input === "object") {
    const out = [];
    for (const metric of METRICS) {
      for (const [suffix, op] of [["_gt", ">"], ["_gte", ">="], ["_lt", "<"], ["_lte", "<="]]) {
        if (input[metric + suffix] != null) {
          out.push({ metric, op, value: Number(input[metric + suffix]),
            min_sent: input.min_sent == null ? null : Number(input.min_sent),
            min_contacted: input.min_contacted == null ? null : Number(input.min_contacted) });
        }
      }
    }
    return out;
  }
  return [];
}
export function evaluateConditions(conditions, logic, metrics) {
  const results = (conditions || []).map((c) => {
    const actual = metrics[c.metric];
    const volume = c.metric.startsWith("reply_rate") ? metrics.contacted
      : c.metric.startsWith("bounce_rate") ? metrics.sent_3d : metrics.sent_7d;
    const guard = c.min_contacted != null ? c.min_contacted : c.min_sent;
    if (actual == null) return { ...c, actual: null, met: false, guarded: true, reason: "No data for this metric yet" };
    if (guard != null && (volume == null || volume < guard)) {
      return { ...c, actual, met: false, guarded: true,
        reason: "Only " + (volume || 0) + " sends so far; rule needs at least " + guard };
    }
    const met = c.op === ">" ? actual > c.value : c.op === ">=" ? actual >= c.value
      : c.op === "<" ? actual < c.value : actual <= c.value;
    return { ...c, actual, met, guarded: false, reason: null };
  });
  if (!results.length) return { matched: false, results };
  const matched = String(logic || "AND").toUpperCase() === "OR"
    ? results.some((r) => r.met) : results.every((r) => r.met);
  return { matched, results };
}

export function createGuardrails(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity, clampInt, domainOf } = deps;

  async function mailboxMetrics(env, mailbox) {
    const since = (days) => new Date(Date.now() - days * 86400000).toISOString();
    const count = async (types, days, extra = "", binds = []) => {
      const row = await one(env, `SELECT COUNT(*) AS n FROM tracking_events te
        JOIN scheduled_sends ss ON ss.id=te.send_id
        WHERE te.org_id=? AND ss.mailbox_id=? AND te.event_type IN (${types.map(() => "?").join(",")})
        AND te.created_at>=? ${extra}`, mailbox.org_id, mailbox.id, ...types, since(days), ...binds);
      return row ? row.n : 0;
    };
    const [sent3, bounce3, sent7, sent14, sent30, reply7, reply14, reply30] = await Promise.all([
      count(["sent"], 3), count(["bounce"], 3), count(["sent"], 7), count(["sent"], 14),
      count(["sent"], 30), count(["reply"], 7), count(["reply"], 14), count(["reply"], 30),
    ]);
    const warm = await one(env, `SELECT COUNT(*) AS total,
      SUM(CASE WHEN status IN ('verified','completed','replied') THEN 1 ELSE 0 END) AS ok
      FROM warmup_tasks WHERE from_mailbox_id=? AND created_at>=?`, mailbox.id, since(7));
    const warmHealth = warm && warm.total >= 5 ? Math.round((warm.ok || 0) / warm.total * 100) : null;
    const perEsp = {};
    for (const [key, domains] of [["google", ["gmail.com", "googlemail.com"]], ["microsoft", ["outlook.com", "hotmail.com", "live.com"]]]) {
      const rows = await all(env, `SELECT wt.status AS status, m.email AS email FROM warmup_tasks wt
        JOIN mailboxes m ON m.id=wt.to_mailbox_id WHERE wt.from_mailbox_id=? AND wt.created_at>=? LIMIT 500`,
        mailbox.id, since(7));
      const subset = rows.filter((r) => domains.includes(domainOf(r.email)));
      perEsp[key] = subset.length >= 5
        ? Math.round(subset.filter((r) => ["verified", "completed", "replied"].includes(r.status)).length / subset.length * 100)
        : null;
    }
    const rate = (num, den) => den > 0 ? +(num / den * 100).toFixed(2) : null;
    return {
      bounce_rate_3d: rate(bounce3, sent3), sent_3d: sent3, bounces_3d: bounce3,
      warmup_health_7d: warmHealth != null ? warmHealth : mailbox.health_score,
      warmup_health_google_7d: perEsp.google, warmup_health_microsoft_7d: perEsp.microsoft,
      reply_rate_7d: rate(reply7, sent7), reply_rate_14d: rate(reply14, sent14),
      reply_rate_30d: rate(reply30, sent30), sent_7d: sent7, contacted: sent30,
      health_score: mailbox.health_score,
    };
  }

  function ruleApplies(rule, mailbox) {
    const scope = parseJSON(rule.scope_value, {});
    switch (rule.scope_type) {
      case "provider": return (scope.providers || [scope.provider]).filter(Boolean)
        .map((p) => String(p).toLowerCase()).includes(String(mailbox.provider || "").toLowerCase());
      case "tags": {
        const tags = parseJSON(mailbox.tags, Array.isArray(mailbox.tags) ? mailbox.tags : []);
        const wanted = scope.tags || [];
        return wanted.some((t) => (Array.isArray(tags) ? tags : []).includes(t));
      }
      case "specific": return (scope.mailbox_ids || []).includes(mailbox.id);
      default: return true;
    }
  }

  async function startRecovery(env, rule, mailbox, metrics, evaluation) {
    const action = parseJSON(rule.action, {});
    const previous = { daily_cap: mailbox.daily_cap, spacing_minutes: mailbox.spacing_minutes,
      warmup_enabled: mailbox.warmup_enabled, status: mailbox.status };
    const durationDays = clampInt(action.duration_days, 3, 1, 90);
    const expires = new Date(Date.now() + durationDays * 86400000).toISOString();
    const id = uid();
    await run(env, `INSERT INTO recovery_state (id, org_id, mailbox_id, rule_id, status, action, previous,
      trigger_metrics, started_at, expires_at, created_at, updated_at) VALUES (?,?,?,?,'active',?,?,?,?,?,?,?)`,
      id, mailbox.org_id, mailbox.id, rule.id, JSON.stringify(action), JSON.stringify(previous),
      JSON.stringify({ metrics, evaluation: evaluation.results }), nowISO(), expires, nowISO(), nowISO());
    const sets = [], vals = [];
    if (action.notify_only) {
      // Record the firing (and brief recovery window) without changing limits.
    } else if (action.throttle_pct != null) {
      const pct = Math.min(95, Math.max(1, Number(action.throttle_pct) || 50));
      sets.push("daily_cap=?");
      vals.push(Math.max(0, Math.floor((Number(mailbox.daily_cap) || 0) * (1 - pct / 100))));
    } else if (action.daily_cap != null) { sets.push("daily_cap=?"); vals.push(clampInt(action.daily_cap, 10, 0, 10000)); }
    if (!action.notify_only && action.spacing_minutes != null) { sets.push("spacing_minutes=?"); vals.push(clampInt(action.spacing_minutes, 30, 1, 1440)); }
    if (!action.notify_only && action.warmup_enabled != null) { sets.push("warmup_enabled=?"); vals.push(action.warmup_enabled ? 1 : 0); }
    if (!action.notify_only && action.pause) { sets.push("status='paused'"); }
    if (sets.length) {
      sets.push("updated_at=?"); vals.push(nowISO(), mailbox.id);
      await run(env, `UPDATE mailboxes SET ${sets.join(",")} WHERE id=?`, ...vals);
    }
    await run(env, `INSERT INTO automation_rule_triggers (id, org_id, rule_id, mailbox_id, metrics, action, created_at)
      VALUES (?,?,?,?,?,?,?)`, uid(), mailbox.org_id, rule.id, mailbox.id,
      JSON.stringify(metrics), JSON.stringify(action), nowISO());
    await run(env, `UPDATE automation_rules SET last_triggered_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), rule.id);
    await logActivity(env, mailbox.org_id, "mailbox_recovery_started", "mailbox", mailbox.id,
      mailbox.email + " entered recovery under rule " + rule.name);
    return one(env, `SELECT * FROM recovery_state WHERE id=?`, id);
  }

  async function endRecovery(env, state, status) {
    const action = parseJSON(state.action, {});
    const previous = parseJSON(state.previous, {});
    if (action.revert !== false && status !== "customized") {
      await run(env, `UPDATE mailboxes SET daily_cap=?, spacing_minutes=?, warmup_enabled=?,
        status=CASE WHEN status='paused' THEN ? ELSE status END, updated_at=? WHERE id=?`,
        previous.daily_cap == null ? 50 : previous.daily_cap,
        previous.spacing_minutes == null ? 10 : previous.spacing_minutes,
        previous.warmup_enabled == null ? 1 : previous.warmup_enabled,
        previous.status && previous.status !== "paused" ? previous.status : "connected",
        nowISO(), state.mailbox_id);
    }
    await run(env, `UPDATE recovery_state SET status=?, ended_at=?, updated_at=? WHERE id=?`,
      status, nowISO(), nowISO(), state.id);
    await logActivity(env, state.org_id, "mailbox_recovery_ended", "mailbox", state.mailbox_id,
      "Recovery " + status.replace(/_/g, " "));
    return one(env, `SELECT * FROM recovery_state WHERE id=?`, state.id);
  }

  async function evaluateOrg(env, orgId, opts = {}) {
    const rules = await all(env, `SELECT * FROM automation_rules WHERE org_id=? AND enabled=1
      ORDER BY priority DESC, created_at ASC`, orgId);
    const mailboxes = await all(env, `SELECT * FROM mailboxes WHERE org_id=? AND status!='quarantined' LIMIT 500`, orgId);
    const outcomes = [];
    for (const mailbox of mailboxes) {
      const active = await one(env, `SELECT * FROM recovery_state WHERE mailbox_id=? AND status='active'`, mailbox.id);
      if (active) { outcomes.push({ mailbox_id: mailbox.id, skipped: "already_in_recovery" }); continue; }
      const metrics = await mailboxMetrics(env, mailbox);
      for (const rule of rules) {
        if (!ruleApplies(rule, mailbox)) continue;
        const evaluation = evaluateConditions(parseJSON(rule.conditions, []), rule.condition_logic, metrics);
        if (!evaluation.matched) continue;
        // Highest-priority matching rule only; never stack recovery.
        if (opts.dry_run) {
          outcomes.push({ mailbox_id: mailbox.id, email: mailbox.email, rule_id: rule.id,
            rule_name: rule.name, matched: true, metrics, evaluation: evaluation.results });
        } else {
          const state = await startRecovery(env, rule, mailbox, metrics, evaluation);
          outcomes.push({ mailbox_id: mailbox.id, email: mailbox.email, rule_id: rule.id,
            rule_name: rule.name, matched: true, recovery_id: state.id, expires_at: state.expires_at, metrics });
        }
        break;
      }
    }
    return outcomes;
  }

  const presentRule = (r) => r ? { ...r, scope_value: parseJSON(r.scope_value, {}),
    conditions: parseJSON(r.conditions, []), action: parseJSON(r.action, {}), enabled: !!r.enabled } : null;
  const presentRecovery = (r) => r ? { ...r, action: parseJSON(r.action, {}),
    previous: parseJSON(r.previous, {}), trigger_metrics: parseJSON(r.trigger_metrics, {}) } : null;

  async function routes(req, env, url, seg, auth) {
    // Email Accounts automation UI alias: mailbox guardrail rules are also
    // reachable as /api/automations?kind=mailbox_rules (the generic
    // automations resource keeps working without the kind marker).
    if (seg[0] === "api" && auth && seg[1] === "automations" &&
        url.searchParams.get("kind") === "mailbox_rules") {
      seg = ["api", "deliverability", "rules", ...seg.slice(2)];
      if (req.method === "POST" && !seg[3] && url.searchParams.get("action") === "evaluate") seg.push("evaluate");
      if (req.method === "GET" && !seg[3] && url.searchParams.get("view") === "triggers") seg.push("triggers");
    }
    if (seg[0] !== "api" || !auth || seg[1] !== "deliverability") return null;
    const method = req.method, orgId = auth.org_id;
    const write = () => requireWrite(auth);

    if (seg[2] === "bounce" && seg[3] === "classify" && method === "POST") {
      const d = await bodyJSON(req);
      if (!d.text && !d.message) return fail("Provide the bounce message text to classify.");
      return json(classifyBounce(d.text || d.message));
    }
    if (seg[2] === "bounce" && seg[3] === "taxonomy" && method === "GET") return json(BOUNCE_TAXONOMY);
    if (seg[2] === "content-score" && method === "POST") {
      const d = await bodyJSON(req);
      return json(contentScore(d.subject, d.body, d));
    }
    if (seg[2] === "dnsbl" && method === "POST") {
      const d = await bodyJSON(req);
      const target = d.ip || d.domain || d.target;
      if (!target) return fail("Provide a domain or IP address to check against blocklists.");
      return json(await checkDnsbl(target, { kind: d.kind, fetchFn: deps.dnsFetch || null }));
    }

    if (seg[2] === "recovery") {
      if (method === "GET" && !seg[3]) {
        const rows = await all(env, `SELECT rs.*, m.email AS mailbox_email FROM recovery_state rs
          JOIN mailboxes m ON m.id=rs.mailbox_id WHERE rs.org_id=? AND rs.status='active' ORDER BY rs.started_at DESC`, orgId);
        return json(rows.map(presentRecovery));
      }
      if (method === "POST" && seg[3] && seg[4] === "force-exit") {
        const w = write(); if (w) return w;
        const state = await one(env, `SELECT * FROM recovery_state WHERE org_id=? AND mailbox_id=? AND status='active'`,
          orgId, seg[3]);
        if (!state) return fail("That mailbox is not in recovery.", 404);
        return json(presentRecovery(await endRecovery(env, state, "force_exited")));
      }
      return null;
    }

    if (seg[2] !== "rules") return null;
    if (method === "GET" && !seg[3]) {
      return json((await all(env, `SELECT * FROM automation_rules WHERE org_id=? ORDER BY priority DESC, created_at ASC`, orgId)).map(presentRule));
    }
    if (method === "GET" && seg[3] === "triggers") {
      const rows = await all(env, `SELECT t.*, r.name AS rule_name, m.email AS mailbox_email
        FROM automation_rule_triggers t LEFT JOIN automation_rules r ON r.id=t.rule_id
        LEFT JOIN mailboxes m ON m.id=t.mailbox_id WHERE t.org_id=? ORDER BY t.created_at DESC LIMIT 200`, orgId);
      return json(rows.map((r) => ({ ...r, metrics: parseJSON(r.metrics, {}), action: parseJSON(r.action, {}) })));
    }
    if (method === "POST" && seg[3] === "evaluate") {
      const d = await bodyJSON(req);
      return json({ outcomes: await evaluateOrg(env, orgId, { dry_run: d.dry_run !== false }) });
    }
    if (method === "POST" && !seg[3]) {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      if (!d.name) return fail("Give the rule a name.");
      const conditions = normalizeConditions(d.conditions);
      if (!conditions.length) return fail("Add at least one condition, such as a bounce rate above a threshold.");
      const scopeType = ["all", "provider", "tags", "specific"].includes(d.scope_type) ? d.scope_type : "all";
      const id = uid();
      await run(env, `INSERT INTO automation_rules (id, org_id, name, scope_type, scope_value, conditions,
        condition_logic, priority, action, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, String(d.name).slice(0, 200), scopeType, JSON.stringify(d.scope_value || {}),
        JSON.stringify(conditions), String(d.condition_logic || "AND").toUpperCase() === "OR" ? "OR" : "AND",
        clampInt(d.priority, 0, -100, 100), JSON.stringify(d.action || { daily_cap: 10, duration_days: 3, revert: true }),
        d.enabled === false ? 0 : 1, nowISO(), nowISO());
      return json(presentRule(await one(env, `SELECT * FROM automation_rules WHERE id=?`, id)), 201);
    }
    if (seg[3]) {
      const rule = await one(env, `SELECT * FROM automation_rules WHERE id=? AND org_id=?`, seg[3], orgId);
      if (!rule) return fail("Rule not found", 404);
      if (method === "GET") return json(presentRule(rule));
      const w = write(); if (w) return w;
      if (method === "PATCH" || method === "PUT") {
        const d = await bodyJSON(req);
        const sets = [], vals = [];
        if (d.name !== undefined) { sets.push("name=?"); vals.push(String(d.name).slice(0, 200)); }
        if (d.scope_type !== undefined) { sets.push("scope_type=?"); vals.push(d.scope_type); }
        if (d.scope_value !== undefined) { sets.push("scope_value=?"); vals.push(JSON.stringify(d.scope_value)); }
        if (d.conditions !== undefined) { sets.push("conditions=?"); vals.push(JSON.stringify(normalizeConditions(d.conditions))); }
        if (d.condition_logic !== undefined) { sets.push("condition_logic=?"); vals.push(String(d.condition_logic).toUpperCase() === "OR" ? "OR" : "AND"); }
        if (d.priority !== undefined) { sets.push("priority=?"); vals.push(clampInt(d.priority, 0, -100, 100)); }
        if (d.action !== undefined) { sets.push("action=?"); vals.push(JSON.stringify(d.action)); }
        if (d.enabled !== undefined) { sets.push("enabled=?"); vals.push(d.enabled ? 1 : 0); }
        if (!sets.length) return fail("Nothing to update.");
        sets.push("updated_at=?"); vals.push(nowISO(), seg[3], orgId);
        await run(env, `UPDATE automation_rules SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
        return json(presentRule(await one(env, `SELECT * FROM automation_rules WHERE id=?`, seg[3])));
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM automation_rules WHERE id=? AND org_id=?`, seg[3], orgId);
        return json({ deleted: true });
      }
    }
    return null;
  }

  async function cron(env) {
    try {
      const expired = await all(env, `SELECT * FROM recovery_state WHERE status='active' AND expires_at<=? LIMIT 100`, nowISO());
      for (const state of expired) await endRecovery(env, state, "expired");
      const orgs = await all(env, `SELECT DISTINCT org_id FROM automation_rules WHERE enabled=1 LIMIT 100`);
      for (const o of orgs) await evaluateOrg(env, o.org_id);
    } catch {}
  }

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS automation_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL,
        scope_type TEXT NOT NULL DEFAULT 'all', scope_value TEXT, conditions TEXT, condition_logic TEXT NOT NULL DEFAULT 'AND',
        priority INTEGER NOT NULL DEFAULT 0, action TEXT, enabled INTEGER NOT NULL DEFAULT 1,
        last_triggered_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS recovery_state (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, mailbox_id TEXT NOT NULL,
        rule_id TEXT, status TEXT NOT NULL DEFAULT 'active', action TEXT, previous TEXT, trigger_metrics TEXT,
        started_at TEXT NOT NULL, expires_at TEXT NOT NULL, ended_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS automation_rule_triggers (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        rule_id TEXT, mailbox_id TEXT, metrics TEXT, action TEXT, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_rules_org ON automation_rules(org_id, enabled, priority)`,
      `CREATE INDEX IF NOT EXISTS idx_recovery_mailbox ON recovery_state(mailbox_id, status)`,
    ],
    columns: {
      mailboxes: [["tags", "TEXT"]],
      inbox_messages: [["bounce_reason", "TEXT"], ["bounce_severity", "TEXT"], ["bounce_side", "TEXT"]],
      scheduled_sends: [["bounce_reason", "TEXT"], ["bounce_severity", "TEXT"], ["bounce_side", "TEXT"]],
      tracking_events: [["bounce_reason", "TEXT"]],
    },
    routes, cron,
    evaluateOrg, mailboxMetrics,
    ui: "",
    openapi: [
      { method: "GET", path: "/api/deliverability/rules", summary: "List mailbox automation and recovery rules", tag: "Guardrails" },
      { method: "POST", path: "/api/deliverability/rules", summary: "Create an automation rule", tag: "Guardrails" },
      { method: "PATCH", path: "/api/deliverability/rules/{id}", summary: "Update an automation rule", tag: "Guardrails" },
      { method: "DELETE", path: "/api/deliverability/rules/{id}", summary: "Delete an automation rule", tag: "Guardrails" },
      { method: "POST", path: "/api/deliverability/rules/evaluate", summary: "Dry-run rule evaluation across mailboxes", tag: "Guardrails" },
      { method: "GET", path: "/api/deliverability/rules/triggers", summary: "Rule trigger history", tag: "Guardrails" },
      { method: "GET", path: "/api/deliverability/recovery", summary: "Mailboxes currently in recovery", tag: "Guardrails" },
      { method: "POST", path: "/api/deliverability/recovery/{mailboxId}/force-exit", summary: "End recovery early and revert limits", tag: "Guardrails" },
      { method: "POST", path: "/api/deliverability/bounce/classify", summary: "Classify a bounce message (side, reason, hard or soft)", tag: "Guardrails" },
      { method: "GET", path: "/api/deliverability/bounce/taxonomy", summary: "Bounce taxonomy table", tag: "Guardrails" },
      { method: "POST", path: "/api/deliverability/content-score", summary: "Spam-filter content score for a subject and body", tag: "Guardrails" },
      { method: "POST", path: "/api/deliverability/dnsbl", summary: "Check a domain or IP against DNS blocklists", tag: "Guardrails" },
    ],
  };
}
