// Checklist Plus: the gaps left by the 24-item checklist audit.
//
// Already present elsewhere and deliberately not rebuilt here: Gmail OAuth
// (transport/gmail.js, v2.js), warmup (index.js, v2.js, pool.js), spintax
// (p0/copy.js), webhooks (index.js, p0/webhooks2.js), agency view
// (p0/clients.js, p0/workspaces.js), master inbox assignment, labels and
// reply (p0/inbox2.js), bounce detection (ai.js, v2.js, p0/guardrails.js),
// custom tracking domains (p0/tracking-domains.js), unsubscribe links
// (index.js tracking handler), personalisation variables (p0/copy.js),
// open and click tracking (v2.js applyTracking, index.js handleTracking),
// multiple inboxes (campaign_mailboxes), campaign stats (p0/analytics.js),
// auto follow-ups (sequence.js) and auto stop on reply (sequence.js, v2.js).
//
// Built here because they were missing or shallow: configurable positive
// reply categories (analytics.js hard-codes its list), an out-of-office
// detector with a stored auto-resume record and a metric toggle, ESP
// matching mailbox selection (deliverability.js detects ESP and stores
// rules, but the send path in v2.js launchCampaign round-robins mailboxes
// and never consults them), hosted images for HTML email, a block list
// with workspace versus agency-wide scope (blocklist.js is per workspace),
// a writing assistant with shorten and formalize actions plus an itemised
// pre-launch spam check, a rich text editor component with a server-side
// sanitizer, and a full campaign duplicate (p0/safety.js duplicateCampaign
// copies only basic step columns and drops variants and subsequences).
//
// Coordinator integration points:
// 1. Register createChecklistPlus in p0.js MODULE_FACTORIES.
// 2. Send path: in v2.js launchCampaign, replace the round-robin slot pick
//    with selectMailboxForRecipient({ recipientEmail: contact.email,
//    mailboxes, mode: campaign.esp_matching_mode }) and in sequence.js
//    follow-up scheduling keep the originally matched mailbox. Also call
//    findGlobalBlock before scheduling and before deliverSend, next to the
//    existing findBlock calls in v2.js and sequence.js.
// 3. Inbound path: fire the inbox_message_received hook with subject, body,
//    classification, contact_id and campaign_id so out-of-office pauses are
//    recorded, or call detectOoo plus scheduleOooPause from v2.js
//    handleInboundMessage. Cron already resumes due pauses.
// 4. Step editor: mount window.WarmblyRichText in the campaign step editor
//    and save getHtml() as the HTML body and getText() as the plain body.
//    Run sanitizeEmailHtml server-side on save.
// 5. Analytics: read positive_categories and exclude_ooo_from_reply_rate
//    from checklist_settings instead of the hard-coded lists in
//    p0/analytics.js, or point the UI at the reply-metrics endpoint here.
import { failCode, requireWrite } from "./shared.js";
import { blobBackend, blobKey, putBlob, getBlob, deleteBlob } from "../blobs.js";
import { CHECKLIST_PLUS_UI } from "./checklist-plus-ui.js";

// ---------- positive reply categories ----------
export const DEFAULT_POSITIVE_CATEGORIES = [
  "interested", "positive", "meeting_booked", "meeting_completed", "closed",
];
export const KNOWN_REPLY_CATEGORIES = [
  ...DEFAULT_POSITIVE_CATEGORIES, "referral", "question", "not_interested",
  "wrong_person", "out_of_office", "automatic_reply", "bounce", "unsubscribe",
  "unclassified",
];
export function normalizeCategory(value) {
  return String(value || "").trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}
export function normalizePositiveCategories(list) {
  const raw = Array.isArray(list) ? list
    : String(list || "").split(",");
  const out = [];
  for (const item of raw) {
    const cat = normalizeCategory(item);
    if (cat && cat !== "out_of_office" && cat !== "automatic_reply"
      && !out.includes(cat)) out.push(cat);
  }
  return out.slice(0, 40);
}
export function isPositiveCategory(category, positiveCategories) {
  const cats = normalizePositiveCategories(
    positiveCategories && positiveCategories.length
      ? positiveCategories : DEFAULT_POSITIVE_CATEGORIES);
  return cats.includes(normalizeCategory(category));
}
const OOO_CATEGORIES = new Set(["out_of_office", "ooo", "auto_reply",
  "automatic_reply", "autoreply", "away"]);
export function isOooCategory(category) {
  return OOO_CATEGORIES.has(normalizeCategory(category));
}

// replies: [{ classification }] or [{ label }] or plain strings.
export function computeReplyMetrics(input = {}) {
  const sent = Math.max(0, Number(input.sent) || 0);
  const replies = (input.replies || []).map((r) =>
    normalizeCategory(typeof r === "string" ? r : (r && (r.classification || r.label || r.category)) || "unclassified"));
  const positiveCategories = normalizePositiveCategories(
    input.positiveCategories && input.positiveCategories.length
      ? input.positiveCategories : DEFAULT_POSITIVE_CATEGORIES);
  const excludeOoo = input.excludeOoo !== false;
  const ooo = replies.filter((c) => isOooCategory(c)).length;
  const positive = replies.filter((c) => positiveCategories.includes(c)).length;
  const byCategory = {};
  for (const c of replies) byCategory[c] = (byCategory[c] || 0) + 1;
  const rate = (n) => (sent ? Math.round((n / sent) * 10000) / 100 : 0);
  const headlineReplies = excludeOoo ? replies.length - ooo : replies.length;
  return {
    sent,
    replies: replies.length,
    out_of_office: ooo,
    replies_excluding_ooo: replies.length - ooo,
    positive_replies: positive,
    positive_categories: positiveCategories,
    exclude_ooo_from_reply_rate: excludeOoo,
    reply_rate: rate(replies.length),
    reply_rate_excluding_ooo: rate(replies.length - ooo),
    headline_reply_rate: rate(headlineReplies),
    positive_reply_rate: rate(positive),
    positive_share_of_replies: replies.length
      ? Math.round((positive / replies.length) * 10000) / 100 : 0,
    by_category: Object.entries(byCategory)
      .map(([category, count]) => ({ category, count,
        positive: positiveCategories.includes(category),
        out_of_office: isOooCategory(category) }))
      .sort((a, b) => b.count - a.count),
  };
}

// ---------- out of office detection ----------
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6,
  aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const WEEKDAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
  thursday: 4, friday: 5, saturday: 6 };
const atNineUtc = (d) => new Date(Date.UTC(
  d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 9, 0, 0));

export function extractReturnDate(text, now = new Date()) {
  const s = String(text || "");
  const lower = s.toLowerCase();
  const base = now instanceof Date ? now : new Date(now);
  const candidates = [];
  const add = (date, index, kind) => {
    if (date && !isNaN(date.getTime())) {
      candidates.push({ date: atNineUtc(date), index, kind });
    }
  };
  let m;
  const isoRe = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/g;
  while ((m = isoRe.exec(s))) add(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])), m.index, "iso");
  const namedRe = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d{2}))?/g;
  while ((m = namedRe.exec(lower))) {
    let year = m[3] ? +m[3] : base.getUTCFullYear();
    let d = new Date(Date.UTC(year, MONTHS[m[1]], +m[2]));
    if (!m[3] && d.getTime() < base.getTime() - 86400000) {
      d = new Date(Date.UTC(year + 1, MONTHS[m[1]], +m[2]));
    }
    add(d, m.index, "named");
  }
  const flippedRe = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:,?\s*(20\d{2}))?/g;
  while ((m = flippedRe.exec(lower))) {
    let year = m[3] ? +m[3] : base.getUTCFullYear();
    let d = new Date(Date.UTC(year, MONTHS[m[2]], +m[1]));
    if (!m[3] && d.getTime() < base.getTime() - 86400000) {
      d = new Date(Date.UTC(year + 1, MONTHS[m[2]], +m[1]));
    }
    add(d, m.index, "named");
  }
  const slashRe = /\b(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}|\d{2}))?\b/g;
  while ((m = slashRe.exec(s))) {
    if (+m[1] < 1 || +m[1] > 12 || +m[2] < 1 || +m[2] > 31) continue;
    let year = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : base.getUTCFullYear();
    let d = new Date(Date.UTC(year, +m[1] - 1, +m[2]));
    if (!m[3] && d.getTime() < base.getTime() - 86400000) {
      d = new Date(Date.UTC(year + 1, +m[1] - 1, +m[2]));
    }
    add(d, m.index, "numeric");
  }
  // Weekday return: "back on Monday", "returning Tuesday", "until Friday".
  const weekdayRe = /\b(?:back|return|returning|returns|until|through|till|resume|resuming|in the office|at my desk)\b[^.\n]{0,30}?\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/g;
  while ((m = weekdayRe.exec(lower))) {
    const target = WEEKDAYS[m[1]];
    const d = atNineUtc(base);
    let delta = (target - d.getUTCDay() + 7) % 7;
    if (delta === 0) delta = 7;
    d.setUTCDate(d.getUTCDate() + delta);
    add(d, m.index, "weekday");
  }
  const NUMWORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
    seven: 7, a: 1, an: 1 };
  const relRe = /\bin\s+(\d+|one|two|three|four|five|six|seven|a|an)\s+(day|week)s?\b/g;
  while ((m = relRe.exec(lower))) {
    const n = NUMWORDS[m[1]] || parseInt(m[1], 10);
    const d = atNineUtc(base);
    d.setUTCDate(d.getUTCDate() + n * (m[2] === "week" ? 7 : 1));
    add(d, m.index, "relative");
  }
  if (/\btomorrow\b/.test(lower)) {
    const d = atNineUtc(base);
    d.setUTCDate(d.getUTCDate() + 1);
    add(d, lower.indexOf("tomorrow"), "relative");
  }
  if (!candidates.length) return null;
  // Prefer a date stated near a return phrase over an unrelated date.
  const scored = candidates.map((c) => {
    const before = lower.slice(Math.max(0, c.index - 90), c.index);
    const nearReturn = /\b(return|back|until|through|till|resume|away|office|leave|vacation|holiday)\b/.test(before);
    const future = c.date.getTime() >= base.getTime() - 86400000;
    return { ...c, score: (nearReturn ? 2 : 0) + (future ? 1 : 0) };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
  return scored[0].date.toISOString();
}

const OOO_SUBJECT = [
  [/^\s*(automatic reply|auto[-\s]?reply|out of office|away from (the )?office)\b/i, "subject_auto_reply"],
  [/\b(out of (the )?office|automatic reply|auto[-\s]?reply)\b/i, "subject_out_of_office"],
];
const OOO_BODY = [
  [/\bout of (the )?office\b/i, "out_of_office"],
  [/\b(on (annual |parental |maternity |paternity |sick )?leave|on vacation|on holiday|away on leave)\b/i, "on_leave"],
  [/\b(away from (my |the )?(desk|office|email)|currently away|i am away|i'm away)\b/i, "away"],
  [/\blimited (or no )?access to (my )?email\b/i, "limited_email_access"],
  [/\b(will (reply|respond|get back to you) (when|once|after) i (return|am back|get back)|respond upon my return|reply on my return)\b/i, "reply_on_return"],
  [/\b(back in the office|returning to the office|return to (the )?office)\b/i, "back_in_office"],
  [/\b(this is an automated (reply|response|message)|automated response)\b/i, "automated_response"],
];
export function detectOoo(input = {}) {
  const subject = String(input.subject || "");
  const body = String(input.body || input.text || "");
  const now = input.now ? new Date(input.now) : new Date();
  const waitDays = Math.min(60, Math.max(1, Number(input.waitDays ?? input.wait_days) || 7));
  const reasons = [];
  if (isOooCategory(input.classification)) reasons.push("classification");
  for (const [re, code] of OOO_SUBJECT) if (re.test(subject)) reasons.push(code);
  for (const [re, code] of OOO_BODY) if (re.test(body)) reasons.push(code);
  let unique = [...new Set(reasons)];
  // A ticket acknowledgement is not an absence, even with an automatic
  // reply subject, unless the body also says the person is away.
  const absence = ["out_of_office", "on_leave", "away", "limited_email_access",
    "reply_on_return", "back_in_office", "classification"];
  if (/\b(ticket|case|request|support)\b[^.\n]{0,60}\b(received|created|opened|logged)\b/i.test(body)
    && !unique.some((r) => absence.includes(r))) {
    unique = unique.filter((r) => r === "automated_response");
  }
  const strong = unique.filter((r) => r !== "automated_response");
  const isOoo = strong.length > 0;
  const returnDate = isOoo ? extractReturnDate(subject + "\n" + body, now) : null;
  let resumeAt = null;
  if (isOoo) {
    resumeAt = returnDate
      ? new Date(new Date(returnDate).getTime() + 86400000).toISOString()
      : new Date(now.getTime() + waitDays * 86400000).toISOString();
    if (new Date(resumeAt).getTime() <= now.getTime()) {
      resumeAt = new Date(now.getTime() + 86400000).toISOString();
    }
  }
  return {
    is_ooo: isOoo,
    sentiment: isOoo ? "neutral" : null,
    category: isOoo ? "out_of_office" : null,
    confidence: isOoo ? Math.min(0.98, 0.72 + strong.length * 0.1) : 0,
    reasons: unique,
    return_date: returnDate,
    resume_at: resumeAt,
    exclude_from_reply_rate: isOoo,
    stop_sequence: false,
    pause_followups: isOoo,
  };
}

// ---------- ESP matching ----------
export const ESP_DOMAIN_TABLE = {
  google: ["gmail.com", "googlemail.com", "google.com"],
  microsoft: ["outlook.com", "hotmail.com", "live.com", "msn.com",
    "outlook.co.uk", "hotmail.co.uk", "live.co.uk"],
  yahoo: ["yahoo.com", "yahoo.co.uk", "yahoo.ca", "yahoo.com.au", "ymail.com",
    "rocketmail.com", "aol.com"],
};
const ESP_MX_PATTERNS = [
  ["google", ["aspmx.l.google.com", "googlemail.com", "google.com", "smtp.google.com"]],
  ["microsoft", ["mail.protection.outlook.com", "protection.outlook.com",
    "outlook.com", "microsoft.com", "hotmail.com"]],
  ["yahoo", ["yahoodns.net", "yahoo.com", "aol.com"]],
];
const SEG_MX = ["pphosted.com", "proofpoint.com", "mimecast.com",
  "barracudanetworks.com", "iphmx.com", "messagelabs.com", "spamtitan.com",
  "hornetsecurity.com", "sophos.com"];
export function domainOfEmail(email) {
  const s = String(email || "").trim().toLowerCase();
  const at = s.lastIndexOf("@");
  return (at >= 0 ? s.slice(at + 1) : s).replace(/\.$/, "");
}
export function detectRecipientEsp(input = {}) {
  const domain = domainOfEmail(input.email || input.domain || "");
  const mxHosts = (input.mxHosts || input.mx_hosts || [])
    .map((h) => String(typeof h === "string" ? h : (h && (h.host || h.exchange)) || "")
      .toLowerCase().replace(/\.$/, "")).filter(Boolean);
  for (const [esp, domains] of Object.entries(ESP_DOMAIN_TABLE)) {
    if (domains.includes(domain)) {
      return { esp, domain, basis: "recipient_domain", matched: domain, mx_hosts: mxHosts };
    }
  }
  for (const [esp, patterns] of ESP_MX_PATTERNS) {
    const hit = mxHosts.find((h) => patterns.some((p) => h === p || h.endsWith("." + p)));
    if (hit) return { esp, domain, basis: "mx_record", matched: hit, mx_hosts: mxHosts };
  }
  const seg = mxHosts.find((h) => SEG_MX.some((p) => h === p || h.endsWith("." + p)));
  if (seg) {
    return { esp: "other", domain, basis: "security_gateway", matched: seg,
      seg: true, mx_hosts: mxHosts };
  }
  if (mxHosts.length) return { esp: "other", domain, basis: "mx_record", matched: mxHosts[0], mx_hosts: mxHosts };
  if (["icloud.com", "me.com", "mac.com"].includes(domain)) {
    return { esp: "other", domain, basis: "recipient_domain", matched: "apple", mx_hosts: mxHosts };
  }
  return { esp: domain ? "unknown" : "unknown", domain, basis: "no_signal",
    matched: null, mx_hosts: mxHosts };
}
export function mailboxProvider(mailbox = {}) {
  const raw = String(mailbox.provider || mailbox.transport || "").toLowerCase();
  if (/gmail|google/.test(raw)) return "google";
  if (/microsoft|outlook|office365|exchange|hotmail/.test(raw)) return "microsoft";
  if (/yahoo|aol/.test(raw)) return "yahoo";
  const byDomain = detectRecipientEsp({ email: mailbox.email || "" });
  if (byDomain.basis === "recipient_domain" && byDomain.esp !== "other") return byDomain.esp;
  return "other";
}
export function normalizeEspMode(mode) {
  const m = String(mode || "").toLowerCase();
  if (["strict", "same_provider_only", "only"].includes(m)) return "strict";
  if (["prefer", "match", "matching", "on", "true", "1"].includes(m)) return "prefer";
  return "off";
}
// Pure selection for the send path. mailboxes may carry used_today,
// health_score, daily_cap and status. Returns the chosen mailbox plus a
// plain reason the UI and logs can show.
export function selectMailboxForRecipient(input = {}) {
  const mode = normalizeEspMode(input.mode || "prefer");
  const detected = input.recipientEsp || input.recipient_esp
    ? { esp: input.recipientEsp || input.recipient_esp, basis: "supplied" }
    : detectRecipientEsp({ email: input.recipientEmail || input.recipient_email || "",
        mxHosts: input.mxHosts || input.mx_hosts });
  const usable = (input.mailboxes || []).filter((m) => m
    && !["quarantined", "disconnected", "paused", "disabled"].includes(
      String(m.status || "connected").toLowerCase()));
  if (!usable.length) {
    return { mailbox: null, recipient_esp: detected.esp, mode,
      matched: false, reason: "No usable mailbox is assigned." };
  }
  const rank = (m) => {
    const same = mailboxProvider(m) === detected.esp
      && ["google", "microsoft", "yahoo"].includes(detected.esp);
    return {
      same: mode === "off" ? 0 : (same ? 1 : 0),
      used: Number(m.used_today ?? m.usedToday) || 0,
      health: Number(m.health_score) || 0,
    };
  };
  const sorted = [...usable].sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    return rb.same - ra.same || ra.used - rb.used || rb.health - ra.health
      || String(a.email || "").localeCompare(String(b.email || ""));
  });
  const chosen = sorted[0];
  const chosenProvider = mailboxProvider(chosen);
  const matched = chosenProvider === detected.esp
    && ["google", "microsoft", "yahoo"].includes(detected.esp);
  if (mode === "strict" && ["google", "microsoft", "yahoo"].includes(detected.esp) && !matched) {
    return { mailbox: null, recipient_esp: detected.esp, mode, matched: false,
      reason: "No " + detected.esp + " mailbox is assigned, and strict matching is on." };
  }
  return {
    mailbox: chosen,
    mailbox_provider: chosenProvider,
    recipient_esp: detected.esp,
    recipient_basis: detected.basis,
    mode,
    matched,
    reason: matched
      ? "Same provider as the recipient (" + detected.esp + ")."
      : mode === "off"
        ? "Provider matching is off, so the least used mailbox was chosen."
        : "No same-provider mailbox was available, so the least used mailbox was chosen.",
  };
}
export const pickEspMailbox = selectMailboxForRecipient;

// ---------- rich text sanitizer ----------
const ALLOWED_TAGS = new Set(["p", "br", "div", "span", "strong", "b", "em",
  "i", "u", "s", "a", "ul", "ol", "li", "img", "h1", "h2", "h3", "h4",
  "blockquote", "table", "thead", "tbody", "tr", "td", "th", "hr"]);
const DROP_WITH_CONTENT = new Set(["script", "style", "iframe", "object",
  "embed", "form", "button", "input", "textarea", "select", "link", "meta",
  "title", "head", "noscript", "svg", "math", "video", "audio", "source"]);
const escAttr = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const escText = (s) => String(s ?? "").replace(/[&<>]/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
function decodeEntities(s) {
  return String(s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&nbsp;/gi, " ").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&amp;/gi, "&");
}
function safeUrl(value, kind) {
  const url = decodeEntities(String(value || "")).trim();
  if (!url) return null;
  if (/^\{\{[^}]+\}\}$/.test(url)) return url;
  if (/^(javascript|vbscript|data)\s*:/i.test(url)) return null;
  if (kind === "href" && /^(https?:|mailto:|tel:)/i.test(url)) return url;
  if (kind === "src" && (/^https?:/i.test(url) || url.startsWith("/api/"))) return url;
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  return null;
}
function safeStyle(value) {
  const parts = [];
  for (const decl of String(value || "").split(";")) {
    const idx = decl.indexOf(":");
    if (idx < 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (!["color", "background-color", "font-size", "font-weight",
      "font-style", "text-align", "text-decoration", "max-width", "width",
      "height", "margin", "padding", "line-height"].includes(prop)) continue;
    if (/url\s*\(|expression|javascript/i.test(val)) continue;
    if (!/^[a-z0-9#%.,\s()+-]+$/i.test(val)) continue;
    parts.push(prop + ":" + val);
  }
  return parts.join(";");
}
export function sanitizeEmailHtml(html) {
  let input = String(html || "");
  input = input.replace(/<!--[\s\S]*?-->/g, "");
  let out = "";
  let dropDepth = 0;
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)|</g;
  let m;
  while ((m = tokenRe.exec(input))) {
    if (m[5] !== undefined) {
      if (!dropDepth) out += escText(decodeEntities(m[5]));
      continue;
    }
    if (m[2] === undefined) { if (!dropDepth) out += "&lt;"; continue; }
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (DROP_WITH_CONTENT.has(tag)) {
      if (!closing && m[4] !== "/") dropDepth++;
      else if (closing && dropDepth) dropDepth--;
      continue;
    }
    if (dropDepth) continue;
    if (!ALLOWED_TAGS.has(tag)) continue;
    if (closing) {
      if (!["br", "img", "hr"].includes(tag)) out += "</" + tag + ">";
      continue;
    }
    const attrText = m[3] || "";
    const attrs = {};
    const attrRe = /([a-zA-Z-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
    let a;
    while ((a = attrRe.exec(attrText))) {
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";
    }
    const kept = [];
    if (tag === "a") {
      const href = safeUrl(attrs.href, "href");
      if (href) kept.push('href="' + escAttr(href) + '"');
      if (attrs.title) kept.push('title="' + escAttr(decodeEntities(attrs.title)) + '"');
      kept.push('rel="noopener noreferrer"');
    }
    if (tag === "img") {
      const src = safeUrl(attrs.src, "src");
      if (!src) continue;
      kept.push('src="' + escAttr(src) + '"');
      kept.push('alt="' + escAttr(decodeEntities(attrs.alt || "")) + '"');
      for (const dim of ["width", "height"]) {
        if (/^\d{1,4}$/.test(attrs[dim] || "")) kept.push(dim + '="' + attrs[dim] + '"');
      }
    }
    const style = safeStyle(attrs.style);
    if (style) kept.push('style="' + escAttr(style) + '"');
    out += "<" + tag + (kept.length ? " " + kept.join(" ") : "") + ">";
  }
  return out.trim();
}
export function htmlToPlainText(html) {
  let s = sanitizeEmailHtml(html);
  s = s.replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi,
    (_, alt) => (alt ? "[Image: " + decodeEntities(alt) + "]" : ""));
  s = s.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
    const label = decodeEntities(text.replace(/<[^>]+>/g, "")).trim();
    const url = decodeEntities(href);
    return label && label !== url ? label + " (" + url + ")" : url;
  });
  s = s.replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|blockquote|tr)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(s).replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n").trim();
}
export function buildImageTag({ url, alt = "", width } = {}) {
  const src = safeUrl(url, "src");
  if (!src) return "";
  const w = /^\d{1,4}$/.test(String(width || "")) ? ' width="' + width + '"' : "";
  return '<img src="' + escAttr(src) + '" alt="' + escAttr(alt) + '"' + w
    + ' style="max-width:100%;height:auto">';
}

// ---------- spam checker ----------
const SPAM_TRIGGERS = [
  ["free money", 14], ["100% free", 14], ["risk-free", 10], ["risk free", 10],
  ["act now", 10], ["limited time", 8], ["guaranteed", 9], ["winner", 10],
  ["you have won", 14], ["cash bonus", 12], ["make money", 12],
  ["double your", 12], ["miracle", 9], ["click here", 9], ["buy now", 8],
  ["no obligation", 9], ["earn money", 11], ["urgent", 6], ["cheap", 5],
  ["discount", 4], ["congratulations", 7], ["prize", 8], ["wire transfer", 12],
  ["dear friend", 8], ["claim your", 10], ["no credit check", 12],
  ["pre-approved", 9], ["while supplies last", 9], ["special promotion", 7],
  ["lowest price", 9], ["satisfaction guaranteed", 11],
];
export function spamScore(input = {}) {
  const subject = String(input.subject || "");
  const body = String(input.body || input.html || input.text || "");
  const plain = /<[a-z][\s\S]*>/i.test(body) ? htmlToPlainText(body) : body;
  const findings = [];
  const add = (code, label, points, advice) => {
    if (points > 0) findings.push({ code, label, points, advice });
  };
  const hay = (subject + "\n" + plain).toLowerCase();
  for (const [phrase, points] of SPAM_TRIGGERS) {
    if (hay.includes(phrase)) {
      add("trigger_" + phrase.replace(/[^a-z0-9]+/g, "_"),
        'Spam trigger phrase "' + phrase + '"', points,
        "Reword this phrase in plain, specific language.");
    }
  }
  const subjLetters = subject.replace(/[^A-Za-z]/g, "");
  if (!subject.trim()) add("no_subject", "No subject line", 12, "Add a short, specific subject.");
  else if (subject.length > 90) add("long_subject", "Subject is longer than 90 characters", 6, "Shorten the subject.");
  if (subjLetters.length >= 8 && subjLetters === subjLetters.toUpperCase()) {
    add("subject_caps", "Subject is all capitals", 14, "Use normal sentence case.");
  }
  if (/^\s*(re|fwd?)\s*:/i.test(subject) && input.is_reply !== true) {
    add("fake_reply", "Subject pretends to be a reply or forward", 12,
      "Only use Re: on a real reply in the same thread.");
  }
  const words = plain.trim().split(/\s+/).filter(Boolean);
  const letters = plain.replace(/[^A-Za-z]/g, "");
  const caps = (plain.match(/[A-Z]/g) || []).length;
  if (letters.length > 80 && caps / letters.length > 0.35) {
    add("body_caps", "A large share of the body is capitals", 12, "Use normal sentence case.");
  }
  const bangs = (subject.match(/!/g) || []).length + (plain.match(/!/g) || []).length;
  if (bangs >= 3) add("exclamation", bangs + " exclamation marks", Math.min(12, bangs * 3),
    "Keep at most one exclamation mark.");
  const links = body.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  if (links.length >= 4) add("many_links", links.length + " links in one email",
    Math.min(16, links.length * 3), "Keep one main link in cold outreach.");
  else if (links.length >= 2 && words.length < 60) {
    add("link_heavy", "Links make up a large share of a short email", 8,
      "Add useful text or remove a link.");
  }
  if (links.some((u) => /bit\.ly|tinyurl|t\.co|goo\.gl|ow\.ly|rb\.gy|cutt\.ly/i.test(u))) {
    add("shortener", "A link shortener hides the destination", 14,
      "Link to the real page on your own domain.");
  }
  if (links.some((u) => /https?:\/\/\d+\.\d+\.\d+\.\d+/i.test(u))) {
    add("ip_link", "A link uses a raw IP address", 16, "Use your domain name instead.");
  }
  const images = (body.match(/<img\b/gi) || []).length;
  const imagesNoAlt = (body.match(/<img\b(?![^>]*\balt="[^"]+")[^>]*>/gi) || []).length;
  if (images && words.length < 25) {
    add("image_heavy", "Mostly images with very little text", 14,
      "Filters cannot read images. Add real text around them.");
  } else if (images >= 3) {
    add("many_images", images + " images in one email", 8, "One image is usually enough.");
  }
  if (imagesNoAlt) {
    add("image_alt", imagesNoAlt + " image(s) have no alt text", imagesNoAlt * 3,
      "Add alt text so the message makes sense with images blocked.");
  }
  const hasUnsubscribe = input.has_unsubscribe === true
    || input.hasUnsubscribe === true
    || /unsubscribe|opt[-\s]?out|stop receiving/i.test(plain);
  if (!hasUnsubscribe && words.length > 25) {
    add("no_unsubscribe", "No unsubscribe wording found", 10,
      "Add an unsubscribe link and a plain opt-out line.");
  }
  if (words.length > 0 && words.length < 12 && links.length) {
    add("short_with_link", "Very short email whose main content is a link", 10,
      "Say who you are and why you are writing.");
  }
  if (/\$\$\$|€€€|£££|\b\d{1,3}%\s*(off|free|discount)\b/i.test(subject + plain)) {
    add("money_promo", "Money or percentage promotion wording", 8,
      "Describe the offer in specific, calm terms.");
  }
  if (/\b(v1agra|fr33|m0ney|c@sh|pr1ze|w1nner)\b/i.test(plain)) {
    add("obfuscated", "Obfuscated spam words", 18, "Remove these words entirely.");
  }
  const score = Math.min(100, findings.reduce((sum, f) => sum + f.points, 0));
  const grade = score >= 45 ? "high" : score >= 20 ? "medium" : "low";
  return {
    score, grade, findings: findings.sort((a, b) => b.points - a.points),
    word_count: words.length, link_count: links.length, image_count: images,
    has_unsubscribe: hasUnsubscribe,
    ready: grade !== "high",
    summary: grade === "high"
      ? "This copy is likely to trip spam filters. Fix the findings before launching."
      : grade === "medium"
        ? "Some filter risk. Address the findings before sending at volume."
        : "No major spam filter signals in this copy.",
  };
}

// ---------- writing assistant fallback ----------
const FILLER = [
  [/\bI hope this (email|message) finds you well\.?\s*/gi, ""],
  [/\bjust (wanted|want) to (reach out|check in|touch base)\b/gi, "am writing"],
  [/\bI wanted to reach out\b/gi, "I am writing"],
  [/\bin order to\b/gi, "to"],
  [/\bdue to the fact that\b/gi, "because"],
  [/\bat this point in time\b/gi, "now"],
  [/\ba lot of\b/gi, "many"],
  [/\breally\s+/gi, ""],
  [/\bvery\s+/gi, ""],
  [/\bplease do not hesitate to\b/gi, "please"],
];
const CONTRACTIONS = [
  [/\bcan't\b/gi, "cannot"], [/\bwon't\b/gi, "will not"],
  [/\bdon't\b/gi, "do not"], [/\bdoesn't\b/gi, "does not"],
  [/\bdidn't\b/gi, "did not"], [/\bisn't\b/gi, "is not"],
  [/\baren't\b/gi, "are not"], [/\bI'm\b/g, "I am"],
  [/\bwe're\b/gi, "we are"], [/\byou're\b/gi, "you are"],
  [/\blet's\b/gi, "let us"], [/\bthanks\b/gi, "thank you"],
  [/\bHi\b/g, "Hello"], [/\bHey\b/g, "Hello"],
];
export function fallbackRewrite(text, action = "improve") {
  let out = String(text || "").trim();
  if (!out) return "";
  for (const [re, rep] of FILLER) out = out.replace(re, rep);
  if (action === "formalize") {
    for (const [re, rep] of CONTRACTIONS) out = out.replace(re, rep);
    out = out.replace(/!+/g, ".");
  }
  if (action === "shorten") {
    out = out.split(/\n{2,}/).map((para) => {
      const sentences = para.split(/(?<=[.!?])\s+/).filter(Boolean);
      return sentences.slice(0, Math.max(1, Math.ceil(sentences.length * 0.65))).join(" ");
    }).join("\n\n");
  }
  if (action === "rewrite") {
    out = out.replace(/\bquick idea\b/gi, "short suggestion")
      .replace(/\bworth a (short )?look\b/gi, "open to a brief look")
      .replace(/\bfloating this back up\b/gi, "bringing this back to the top of your inbox");
  }
  out = out.replace(/[ \t]{2,}/g, " ").replace(/\s+([,.!?])/g, "$1")
    .replace(/\n{3,}/g, "\n\n").trim();
  if (out && !/[.!?]$/.test(out) && !out.endsWith("}}")) out += ".";
  return out;
}
export const WRITING_ACTIONS = ["improve", "shorten", "formalize", "rewrite"];

// ---------- hosted images ----------
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export function sniffImageType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}
export function validateImageUpload(bytes, declaredType) {
  if (!bytes || !bytes.length) return { ok: false, status: 400, error: "Choose an image to upload." };
  if (bytes.length > MAX_IMAGE_BYTES) {
    return { ok: false, status: 413, error: "Email images can be at most 5 MB. Resize the image and try again." };
  }
  const declared = String(declaredType || "").toLowerCase().split(";")[0].trim();
  if (declared === "image/svg+xml") {
    return { ok: false, status: 415, error: "SVG images are not supported in email. Use PNG, JPEG, GIF or WebP." };
  }
  const sniffed = sniffImageType(bytes);
  if (!sniffed) return { ok: false, status: 415, error: "That file is not a PNG, JPEG, GIF or WebP image." };
  const normalized = declared === "image/jpg" ? "image/jpeg" : declared;
  if (normalized && normalized !== sniffed && normalized !== "application/octet-stream") {
    return { ok: false, status: 415, error: "The file contents do not match its declared image type." };
  }
  return { ok: true, contentType: sniffed };
}
function decodeBase64Image(value) {
  let s = String(value || "").trim();
  const comma = s.indexOf(",");
  if (s.startsWith("data:") && comma >= 0) s = s.slice(comma + 1);
  s = s.replace(/\s+/g, "");
  if (!s) return null;
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

// ---------- global block list matching ----------
export function normalizeBlockValue(kind, value) {
  let v = String(value || "").trim().toLowerCase();
  if (v.startsWith("*@")) v = v.slice(2);
  else if (v.startsWith("@")) v = v.slice(1);
  if (kind === "domain" && v.includes("@")) v = v.split("@").pop();
  return v.replace(/\.$/, "");
}
export function inferBlockKind(value) {
  const v = String(value || "").trim();
  if (v.startsWith("*@") || v.startsWith("@")) return "domain";
  return v.includes("@") ? "email" : "domain";
}
// Pure matcher. entries carry scope, org_id and owner_org_id. A global
// entry applies when its owner is this workspace or its agency parent.
export function matchGlobalBlock(entries, email, orgId, agencyOrgId = null) {
  const to = String(email || "").trim().toLowerCase();
  const domain = domainOfEmail(to);
  if (!to || !domain) return null;
  for (const entry of entries || []) {
    if (!entry) continue;
    const applies = entry.scope === "global"
      ? (entry.owner_org_id === orgId || (agencyOrgId && entry.owner_org_id === agencyOrgId))
      : entry.org_id === orgId;
    if (!applies) continue;
    const value = normalizeBlockValue(entry.kind, entry.value);
    if (entry.kind === "domain" && value === domain) {
      return { blocked: true, kind: "domain", value: domain, scope: entry.scope,
        reason: entry.reason || null, source: entry.source || "global_blocklist",
        store: "global_blocklist", id: entry.id, org_id: entry.org_id,
        owner_org_id: entry.owner_org_id };
    }
    if (entry.kind !== "domain" && value === to) {
      return { blocked: true, kind: "email", value: to, scope: entry.scope,
        reason: entry.reason || null, source: entry.source || "global_blocklist",
        store: "global_blocklist", id: entry.id, org_id: entry.org_id,
        owner_org_id: entry.owner_org_id };
    }
  }
  return null;
}

// ---------- duplicate planning ----------
export function planCampaignDuplicate(source = {}, opts = {}) {
  const suffix = opts.name_suffix ?? opts.nameSuffix ?? " (copy)";
  return {
    name: String(opts.name || ((source.name || "Campaign") + suffix)).slice(0, 200),
    status: "draft",
    include_leads: opts.include_leads !== false && opts.includeLeads !== false,
    include_subsequences: opts.include_subsequences !== false
      && opts.includeSubsequences !== false,
    include_mailboxes: opts.include_mailboxes !== false
      && opts.includeMailboxes !== false,
    list_id: (opts.include_leads !== false && opts.includeLeads !== false)
      ? (source.list_id || null) : null,
  };
}
const IDENT = /^[a-z_][a-z0-9_]*$/i;

// ---------- module ----------
export function createChecklistPlus(deps = {}) {
  const all = deps.all, one = deps.one, run = deps.run;
  const uid = deps.uid || (() => crypto.randomUUID());
  const nowISO = deps.nowISO || (() => new Date().toISOString());
  const json = deps.json || ((data, status = 200) => new Response(
    JSON.stringify({ ok: status < 400, data }),
    { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => {
    try { return await req.json(); } catch { return {}; }
  });
  const logActivity = deps.logActivity || (async () => {});

  const tables = [
    `CREATE TABLE IF NOT EXISTS checklist_settings (org_id TEXT PRIMARY KEY,
      positive_categories TEXT, exclude_ooo_from_reply_rate INTEGER NOT NULL DEFAULT 1,
      ooo_wait_days INTEGER NOT NULL DEFAULT 7,
      esp_matching_default TEXT NOT NULL DEFAULT 'prefer',
      global_blocklist_default_scope TEXT NOT NULL DEFAULT 'workspace',
      updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ooo_resumes (id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL, contact_id TEXT, campaign_id TEXT, message_id TEXT,
      return_date TEXT, resume_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', reason TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_ooo_resumes_due ON ooo_resumes(status, resume_at)`,
    `CREATE INDEX IF NOT EXISTS idx_ooo_resumes_org ON ooo_resumes(org_id, contact_id, status)`,
    `CREATE TABLE IF NOT EXISTS email_images (id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL, blob_key TEXT NOT NULL, filename TEXT,
      content_type TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
      hash TEXT, alt_text TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_email_images_org ON email_images(org_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS global_blocklist (id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL, owner_org_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'workspace', kind TEXT NOT NULL DEFAULT 'email',
      value TEXT NOT NULL, reason TEXT, source TEXT, created_by TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(owner_org_id, scope, org_id, kind, value))`,
    `CREATE INDEX IF NOT EXISTS idx_global_blocklist_lookup
      ON global_blocklist(owner_org_id, kind, value)`,
  ];
  const columns = {
    campaigns: [["esp_matching_mode", "TEXT NOT NULL DEFAULT 'prefer'"]],
    contacts: [["ooo_return_date", "TEXT"]],
    inbox_messages: [["ooo_return_date", "TEXT"]],
  };

  async function settingsFor(env, orgId) {
    const row = await one(env,
      `SELECT * FROM checklist_settings WHERE org_id=?`, orgId).catch(() => null);
    let cats = DEFAULT_POSITIVE_CATEGORIES;
    if (row && row.positive_categories) {
      try { cats = normalizePositiveCategories(JSON.parse(row.positive_categories)); }
      catch { cats = normalizePositiveCategories(row.positive_categories); }
      if (!cats.length) cats = DEFAULT_POSITIVE_CATEGORIES;
    }
    return {
      org_id: orgId,
      positive_categories: cats,
      known_categories: KNOWN_REPLY_CATEGORIES,
      exclude_ooo_from_reply_rate: !row || row.exclude_ooo_from_reply_rate !== 0,
      ooo_wait_days: row ? Number(row.ooo_wait_days) || 7 : 7,
      esp_matching_default: normalizeEspMode(row && row.esp_matching_default || "prefer"),
      global_blocklist_default_scope:
        row && row.global_blocklist_default_scope === "global" ? "global" : "workspace",
      updated_at: row ? row.updated_at : null,
    };
  }
  async function agencyParent(env, orgId) {
    const org = await one(env,
      `SELECT id, agency_org_id FROM organizations WHERE id=?`, orgId).catch(() => null);
    return (org && org.agency_org_id) || null;
  }
  async function ownerOrg(env, orgId) {
    return (await agencyParent(env, orgId)) || orgId;
  }

  // Enforcement helper for the coordinator send path. Consult this next to
  // findBlock in blocklist.js; it covers the scoped table built here.
  async function findGlobalBlock(env, orgId, email) {
    const to = String(email || "").trim().toLowerCase();
    const domain = domainOfEmail(to);
    if (!orgId || !to || !domain) return null;
    const parent = await agencyParent(env, orgId);
    const owners = parent && parent !== orgId ? [orgId, parent] : [orgId];
    const marks = owners.map(() => "?").join(",");
    const rows = await all(env,
      `SELECT * FROM global_blocklist
        WHERE ((scope='workspace' AND org_id=?) OR (scope='global' AND owner_org_id IN (${marks})))
          AND ((kind='email' AND lower(value)=?) OR (kind='domain' AND lower(value)=?))
        LIMIT 20`, orgId, ...owners, to, domain).catch(() => []);
    return matchGlobalBlock(rows, to, orgId, parent);
  }

  async function pauseContact(env, orgId, contactId, resumeAt, returnDate, campaignId) {
    if (!contactId) return;
    const contact = await one(env,
      `SELECT * FROM contacts WHERE id=? AND org_id=?`, contactId, orgId).catch(() => null);
    if (contact) {
      try {
        await run(env,
          `UPDATE contacts SET status='paused',
             status_before_pause=CASE WHEN status='paused' THEN status_before_pause ELSE status END,
             status_reason='Out of office', paused_at=?, paused_until=?,
             ooo_return_date=?, updated_at=? WHERE id=? AND org_id=?`,
          nowISO(), resumeAt, returnDate, nowISO(), contactId, orgId);
      } catch {
        await run(env, `UPDATE contacts SET status='paused', updated_at=? WHERE id=? AND org_id=?`,
          nowISO(), contactId, orgId).catch(() => {});
      }
    }
    if (campaignId) {
      await run(env,
        `UPDATE scheduled_sends SET status='paused'
          WHERE org_id=? AND contact_id=? AND campaign_id=? AND status='queued'`,
        orgId, contactId, campaignId).catch(() => {});
    } else if (contactId) {
      await run(env,
        `UPDATE scheduled_sends SET status='paused'
          WHERE org_id=? AND contact_id=? AND status='queued'`,
        orgId, contactId).catch(() => {});
    }
  }
  async function resumeContact(env, orgId, contactId) {
    if (!contactId) return;
    const contact = await one(env,
      `SELECT * FROM contacts WHERE id=? AND org_id=?`, contactId, orgId).catch(() => null);
    if (contact && contact.status === "paused") {
      const back = ["not_contacted", "contacted", "completed", "replied"]
        .includes(contact.status_before_pause) ? contact.status_before_pause : "contacted";
      try {
        await run(env,
          `UPDATE contacts SET status=?, status_before_pause=NULL, status_reason=NULL,
             paused_at=NULL, paused_until=NULL, ooo_return_date=NULL, updated_at=?
           WHERE id=? AND org_id=?`, back, nowISO(), contactId, orgId);
      } catch {
        await run(env, `UPDATE contacts SET status=?, updated_at=? WHERE id=? AND org_id=?`,
          back, nowISO(), contactId, orgId).catch(() => {});
      }
    }
    await run(env,
      `UPDATE scheduled_sends SET status='queued',
         scheduled_at=CASE WHEN scheduled_at<? THEN ? ELSE scheduled_at END
       WHERE org_id=? AND contact_id=? AND status='paused'`,
      nowISO(), nowISO(), orgId, contactId).catch(() => {});
  }
  async function scheduleOooPause(env, orgId, ctx = {}) {
    const settings = await settingsFor(env, orgId);
    const detected = ctx.detected || detectOoo({
      subject: ctx.subject, body: ctx.body || ctx.text,
      classification: ctx.classification, waitDays: settings.ooo_wait_days,
      now: ctx.now,
    });
    if (!detected.is_ooo) return { scheduled: false, detected };
    const contactId = ctx.contact_id || ctx.lead_id || null;
    const existing = contactId ? await one(env,
      `SELECT * FROM ooo_resumes WHERE org_id=? AND contact_id=? AND status='pending'
        ORDER BY resume_at DESC LIMIT 1`, orgId, contactId).catch(() => null) : null;
    let record = existing;
    if (existing && existing.resume_at >= detected.resume_at) {
      // Keep the later resume already on record.
    } else if (existing) {
      await run(env,
        `UPDATE ooo_resumes SET return_date=?, resume_at=?, campaign_id=?,
           message_id=?, reason=?, updated_at=? WHERE id=? AND org_id=?`,
        detected.return_date, detected.resume_at, ctx.campaign_id || existing.campaign_id,
        ctx.message_id || existing.message_id, detected.reasons.join(","),
        nowISO(), existing.id, orgId);
      record = { ...existing, return_date: detected.return_date, resume_at: detected.resume_at };
    } else {
      const id = uid(), t = nowISO();
      await run(env,
        `INSERT INTO ooo_resumes (id, org_id, contact_id, campaign_id, message_id,
           return_date, resume_at, status, reason, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,'pending',?,?,?)`,
        id, orgId, contactId, ctx.campaign_id || null, ctx.message_id || null,
        detected.return_date, detected.resume_at, detected.reasons.join(","), t, t);
      record = { id, org_id: orgId, contact_id: contactId,
        campaign_id: ctx.campaign_id || null, return_date: detected.return_date,
        resume_at: detected.resume_at, status: "pending" };
    }
    await pauseContact(env, orgId, contactId, detected.resume_at,
      detected.return_date, ctx.campaign_id || null);
    if (ctx.message_id) {
      await run(env, `UPDATE inbox_messages SET ooo_return_date=? WHERE id=? AND org_id=?`,
        detected.return_date, ctx.message_id, orgId).catch(() => {});
    }
    await logActivity(env, orgId, "ooo_pause_scheduled", "contact", contactId,
      "Out of office until " + (detected.return_date || "return date not stated")
      + ", resumes " + detected.resume_at).catch(() => {});
    return { scheduled: true, detected, resume: record };
  }
  async function cron(env) {
    const due = await all(env,
      `SELECT * FROM ooo_resumes WHERE status='pending' AND resume_at<=?
        ORDER BY resume_at ASC LIMIT 200`, nowISO()).catch(() => []);
    for (const row of due) {
      await resumeContact(env, row.org_id, row.contact_id);
      await run(env,
        `UPDATE ooo_resumes SET status='resumed', updated_at=? WHERE id=?`,
        nowISO(), row.id).catch(() => {});
      await logActivity(env, row.org_id, "ooo_resumed", "contact", row.contact_id,
        "Out-of-office pause ended, follow-ups resumed").catch(() => {});
    }
    return { resumed: due.length };
  }

  async function replyMetrics(env, orgId, opts = {}) {
    const settings = await settingsFor(env, orgId);
    const days = Math.min(365, Math.max(1, parseInt(opts.days, 10) || 365));
    const since = new Date(Date.now() - days * 86400000).toISOString();
    let sentSql = `SELECT COUNT(*) AS n FROM scheduled_sends
      WHERE org_id=? AND status IN ('sent','simulated_sent','delivered')
        AND COALESCE(sent_at, created_at)>=?`;
    const sentBinds = [orgId, since];
    let replySql = `SELECT classification FROM inbox_messages
      WHERE org_id=? AND COALESCE(direction,'inbound')='inbound' AND received_at>=?`;
    const replyBinds = [orgId, since];
    if (opts.campaign_id) {
      sentSql += " AND campaign_id=?"; sentBinds.push(opts.campaign_id);
      replySql += " AND campaign_id=?"; replyBinds.push(opts.campaign_id);
    }
    const sentRow = await one(env, sentSql, ...sentBinds).catch(() => null);
    const replies = await all(env, replySql + " LIMIT 20000", ...replyBinds).catch(() => []);
    return {
      campaign_id: opts.campaign_id || null, days,
      ...computeReplyMetrics({
        sent: sentRow ? sentRow.n : 0, replies,
        positiveCategories: settings.positive_categories,
        excludeOoo: settings.exclude_ooo_from_reply_rate,
      }),
    };
  }

  async function lookupMx(domain) {
    try {
      const res = await fetch(
        "https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(domain) + "&type=MX",
        { headers: { accept: "application/dns-json" } });
      if (!res.ok) return [];
      const data = await res.json();
      return (data.Answer || []).map((a) => String(a.data || "").split(/\s+/).pop()).filter(Boolean);
    } catch { return []; }
  }

  function presentImage(row, origin) {
    if (!row) return null;
    const path = "/api/checklist-plus/images/" + row.id + "/file";
    const url = origin ? origin + path : path;
    return { id: row.id, filename: row.filename, content_type: row.content_type,
      size: row.size, alt_text: row.alt_text || "", url, path,
      html: buildImageTag({ url, alt: row.alt_text || "" }),
      created_at: row.created_at, updated_at: row.updated_at };
  }

  async function insertRow(env, table, obj) {
    const keys = Object.keys(obj).filter((k) => IDENT.test(k));
    const sql = "INSERT INTO " + table + " (" + keys.join(",") + ") VALUES ("
      + keys.map(() => "?").join(",") + ")";
    await run(env, sql, ...keys.map((k) => obj[k] ?? null));
    return obj;
  }
  async function copyLinkRows(env, orgId, table, fromCampaignId, toCampaignId) {
    let copied = 0;
    const rows = await all(env,
      "SELECT * FROM " + table + " WHERE org_id=? AND campaign_id=?",
      orgId, fromCampaignId).catch(() => []);
    for (const row of rows || []) {
      const obj = { ...row, id: uid(), org_id: orgId, campaign_id: toCampaignId };
      if ("created_at" in obj) obj.created_at = nowISO();
      if ("updated_at" in obj) obj.updated_at = nowISO();
      try { await insertRow(env, table, obj); copied++; } catch {}
    }
    return copied;
  }

  async function duplicateCampaign(env, orgId, source, opts = {}, depth = 0) {
    const plan = planCampaignDuplicate(source, opts);
    const t = nowISO();
    const campaignId = uid();
    const campaignObj = { ...source };
    delete campaignObj.id;
    delete campaignObj.launched_at;
    delete campaignObj.last_bounce_pause_at;
    Object.assign(campaignObj, {
      id: campaignId, org_id: orgId, name: plan.name, status: "draft",
      list_id: plan.list_id,
      parent_id: opts.parent_id ?? null,
      kind: opts.kind || source.kind || "campaign",
      created_at: t, updated_at: t,
    });
    if (campaignObj.daily_cap == null) campaignObj.daily_cap = 50;
    if (campaignObj.spacing_minutes == null) campaignObj.spacing_minutes = 10;
    if (campaignObj.track_opens == null) campaignObj.track_opens = 1;
    if (campaignObj.track_clicks == null) campaignObj.track_clicks = 1;
    await insertRow(env, "campaigns", campaignObj);

    const steps = await all(env,
      `SELECT * FROM campaign_steps WHERE org_id=? AND campaign_id=? ORDER BY step_order ASC`,
      orgId, source.id).catch(() => []);
    const stepIdMap = new Map();
    let variantsCopied = 0;
    for (const step of steps) {
      const newStepId = uid();
      stepIdMap.set(step.id, newStepId);
      const stepObj = { ...step };
      delete stepObj.id;
      Object.assign(stepObj, { id: newStepId, org_id: orgId,
        campaign_id: campaignId, created_at: t, updated_at: t });
      if (stepObj.subject == null) stepObj.subject = "";
      if (stepObj.body == null && !stepObj.body_key) stepObj.body = "";
      await insertRow(env, "campaign_steps", stepObj);
      const variants = await all(env,
        `SELECT * FROM step_variants WHERE org_id=? AND step_id=? ORDER BY created_at ASC`,
        orgId, step.id).catch(() => []);
      for (const variant of variants || []) {
        const variantObj = { ...variant };
        delete variantObj.id;
        Object.assign(variantObj, { id: uid(), org_id: orgId,
          campaign_id: campaignId, step_id: newStepId,
          created_at: t, updated_at: t });
        try { await insertRow(env, "step_variants", variantObj); variantsCopied++; }
        catch {}
      }
    }

    let mailboxesCopied = 0;
    if (plan.include_mailboxes) {
      const mailboxes = await all(env,
        `SELECT mailbox_id FROM campaign_mailboxes WHERE org_id=? AND campaign_id=?`,
        orgId, source.id).catch(() => []);
      for (const mb of mailboxes || []) {
        try {
          await run(env,
            `INSERT OR IGNORE INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at)
             VALUES (?,?,?,?,?)`, uid(), orgId, campaignId, mb.mailbox_id, t);
          mailboxesCopied++;
        } catch {}
      }
    }
    const suppressionLinks = await copyLinkRows(
      env, orgId, "suppression_list_campaigns", source.id, campaignId);
    const tagLinks = await copyLinkRows(
      env, orgId, "campaign_tags", source.id, campaignId);

    let subsequencesCopied = 0;
    if (plan.include_subsequences && depth < 2) {
      const rules = await all(env,
        `SELECT * FROM subsequence_rules WHERE org_id=? AND parent_campaign_id=?`,
        orgId, source.id).catch(() => []);
      for (const rule of rules || []) {
        const child = await one(env,
          `SELECT * FROM campaigns WHERE id=? AND org_id=?`,
          rule.subsequence_campaign_id, orgId).catch(() => null);
        if (!child) continue;
        const childCopy = await duplicateCampaign(env, orgId, child, {
          ...opts, name: child.name, parent_id: campaignId,
          kind: child.kind || "subsequence",
        }, depth + 1);
        try {
          await run(env,
            `INSERT INTO subsequence_rules (id, org_id, parent_campaign_id,
               subsequence_campaign_id, trigger_type, config, first_wait_days,
               settings, is_active, activated_at, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
            uid(), orgId, campaignId, childCopy.campaign.id, rule.trigger_type,
            rule.config, rule.first_wait_days, rule.settings,
            rule.is_active, t, t, t);
          subsequencesCopied++;
        } catch {}
      }
    }

    let leadCount = 0;
    if (plan.include_leads && plan.list_id) {
      const row = await one(env,
        `SELECT COUNT(*) AS n FROM list_contacts WHERE org_id=? AND list_id=?`,
        orgId, plan.list_id).catch(() => null);
      leadCount = row ? row.n : 0;
    }
    const campaign = await one(env,
      `SELECT * FROM campaigns WHERE id=? AND org_id=?`, campaignId, orgId)
      .catch(() => campaignObj);
    return {
      campaign: campaign || campaignObj,
      source_campaign_id: source.id,
      steps_copied: steps.length,
      variants_copied: variantsCopied,
      mailboxes_copied: mailboxesCopied,
      subsequences_copied: subsequencesCopied,
      suppression_links_copied: suppressionLinks,
      tag_links_copied: tagLinks,
      leads_included: plan.include_leads && !!plan.list_id,
      lead_count: leadCount,
      status: "draft",
    };
  }

  async function writingAssistant(env, body) {
    const action = WRITING_ACTIONS.includes(body.action) ? body.action : "improve";
    const original = String(body.body || body.text || "").slice(0, 8000);
    const subject = String(body.subject || "").slice(0, 300);
    const fallback = fallbackRewrite(original, action);
    const variables = [...original.matchAll(/\{\{\s*([\w.]+)/g)].map((m) => m[1]);
    let text = fallback, source = "builtin";
    if (env && env.AI && typeof env.AI.run === "function") {
      try {
        const instruction = {
          improve: "Improve clarity and flow. Keep the same meaning and length.",
          shorten: "Make it shorter. Cut filler and keep every key point.",
          formalize: "Make it formal and professional. No contractions or slang.",
          rewrite: "Rewrite it in fresh words with the same meaning.",
        }[action];
        const out = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct", {
          messages: [
            { role: "system", content: "You edit cold outreach email copy. "
              + "Keep every {{variable}} and {spintax|option} exactly as written. "
              + "No hype, no spam phrases, no exclamation marks. Return only the edited email body." },
            { role: "user", content: instruction + "\n\n" + original },
          ],
        });
        const aiText = String(out?.response || out?.result?.response || "").trim();
        const keepsVariables = variables.every((v) => aiText.includes("{{" + v));
        if (aiText && keepsVariables) { text = aiText; source = "workers_ai"; }
      } catch {}
    }
    return { action, text, subject, source,
      spam: spamScore({ subject, body: text, has_unsubscribe: body.has_unsubscribe }) };
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "checklist-plus" || !auth || !auth.org_id) return null;
    const method = req.method, orgId = auth.org_id;
    const origin = url ? url.origin : "";
    const write = () => requireWrite(auth);

    if (seg[2] === "settings" && !seg[3]) {
      if (method === "GET") return json(await settingsFor(env, orgId));
      if (method === "PUT" || method === "PATCH" || method === "POST") {
        const denied = write(); if (denied) return denied;
        const d = await bodyJSON(req);
        const current = await settingsFor(env, orgId);
        const cats = d.positive_categories !== undefined
          ? normalizePositiveCategories(d.positive_categories)
          : current.positive_categories;
        if (!cats.length) {
          return failCode("Choose at least one positive reply category.", 400, "no_positive_categories");
        }
        const espDefault = d.esp_matching_default !== undefined
          ? normalizeEspMode(d.esp_matching_default) : current.esp_matching_default;
        const scopeDefault = d.global_blocklist_default_scope !== undefined
          ? (d.global_blocklist_default_scope === "global" ? "global" : "workspace")
          : current.global_blocklist_default_scope;
        await run(env,
          `INSERT INTO checklist_settings (org_id, positive_categories,
             exclude_ooo_from_reply_rate, ooo_wait_days, esp_matching_default,
             global_blocklist_default_scope, updated_at) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(org_id) DO UPDATE SET
             positive_categories=excluded.positive_categories,
             exclude_ooo_from_reply_rate=excluded.exclude_ooo_from_reply_rate,
             ooo_wait_days=excluded.ooo_wait_days,
             esp_matching_default=excluded.esp_matching_default,
             global_blocklist_default_scope=excluded.global_blocklist_default_scope,
             updated_at=excluded.updated_at`,
          orgId, JSON.stringify(cats),
          d.exclude_ooo_from_reply_rate === undefined
            ? (current.exclude_ooo_from_reply_rate ? 1 : 0)
            : (d.exclude_ooo_from_reply_rate ? 1 : 0),
          Math.min(60, Math.max(1, Number(d.ooo_wait_days) || current.ooo_wait_days)),
          espDefault, scopeDefault, nowISO());
        return json(await settingsFor(env, orgId));
      }
    }

    if (seg[2] === "stats" && seg[3] === "reply-metrics" && method === "GET") {
      return json(await replyMetrics(env, orgId, {
        campaign_id: url.searchParams.get("campaign_id") || null,
        days: url.searchParams.get("days"),
      }));
    }

    if (seg[2] === "ooo" && seg[3] === "detect" && method === "POST") {
      const d = await bodyJSON(req);
      const settings = await settingsFor(env, orgId);
      const detected = detectOoo({ subject: d.subject, body: d.body || d.text,
        classification: d.classification, waitDays: settings.ooo_wait_days });
      if (d.apply) {
        const denied = write(); if (denied) return denied;
        if (!d.contact_id && !d.lead_id) {
          return failCode("Choose the lead to pause, or leave apply off to only test the reply.",
            400, "missing_contact");
        }
        const result = await scheduleOooPause(env, orgId, { ...d, detected });
        return json({ ...detected, scheduled: result.scheduled, resume: result.resume || null });
      }
      return json(detected);
    }
    if (seg[2] === "ooo" && seg[3] === "resumes" && !seg[4] && method === "GET") {
      const rows = await all(env,
        `SELECT r.*, c.email AS contact_email FROM ooo_resumes r
           LEFT JOIN contacts c ON c.id=r.contact_id AND c.org_id=r.org_id
          WHERE r.org_id=? ORDER BY r.resume_at ASC LIMIT 200`, orgId).catch(() => []);
      return json(rows);
    }
    if (seg[2] === "ooo" && seg[3] === "resumes" && seg[4] && seg[5] === "cancel"
      && method === "POST") {
      const denied = write(); if (denied) return denied;
      const row = await one(env,
        `SELECT * FROM ooo_resumes WHERE id=? AND org_id=?`, seg[4], orgId).catch(() => null);
      if (!row) return failCode("Out-of-office pause not found.", 404, "not_found");
      await run(env, `UPDATE ooo_resumes SET status='cancelled', updated_at=? WHERE id=? AND org_id=?`,
        nowISO(), row.id, orgId);
      await resumeContact(env, orgId, row.contact_id);
      return json({ ...row, status: "cancelled" });
    }

    if (seg[2] === "esp" && seg[3] === "detect" && method === "POST") {
      const d = await bodyJSON(req);
      const domain = domainOfEmail(d.email || d.domain || "");
      let mxHosts = d.mx_hosts || d.mxHosts || null;
      if (!mxHosts && d.lookup_mx && domain) mxHosts = await lookupMx(domain);
      return json(detectRecipientEsp({ email: d.email, domain, mxHosts }));
    }
    if (seg[2] === "esp" && seg[3] === "select" && method === "POST") {
      const d = await bodyJSON(req);
      const settings = await settingsFor(env, orgId);
      let mode = d.mode ? normalizeEspMode(d.mode) : settings.esp_matching_default;
      let mailboxes = Array.isArray(d.mailboxes) ? d.mailboxes : null;
      if (d.campaign_id) {
        const campaign = await one(env,
          `SELECT * FROM campaigns WHERE id=? AND org_id=?`, d.campaign_id, orgId).catch(() => null);
        if (!campaign) return failCode("Campaign not found.", 404, "not_found");
        if (!d.mode) {
          mode = normalizeEspMode(campaign.esp_matching_mode
            || campaign.esp_routing_policy || settings.esp_matching_default);
        }
        if (!mailboxes) {
          mailboxes = await all(env,
            `SELECT m.* FROM campaign_mailboxes cm JOIN mailboxes m ON m.id=cm.mailbox_id
              WHERE cm.org_id=? AND cm.campaign_id=?`, orgId, d.campaign_id).catch(() => []);
        }
      }
      if (!mailboxes) {
        mailboxes = await all(env,
          `SELECT * FROM mailboxes WHERE org_id=? ORDER BY created_at ASC`, orgId).catch(() => []);
      }
      const domain = domainOfEmail(d.recipient_email || d.email || "");
      let mxHosts = d.mx_hosts || d.mxHosts || null;
      if (!mxHosts && d.lookup_mx && domain) mxHosts = await lookupMx(domain);
      const result = selectMailboxForRecipient({
        recipientEmail: d.recipient_email || d.email, mxHosts, mailboxes, mode,
      });
      return json({ ...result,
        mailbox: result.mailbox ? {
          id: result.mailbox.id, email: result.mailbox.email,
          provider: result.mailbox.provider, status: result.mailbox.status,
        } : null });
    }
    if (seg[2] === "campaigns" && seg[3] && seg[4] === "esp-matching"
      && (method === "PUT" || method === "PATCH" || method === "POST")) {
      const denied = write(); if (denied) return denied;
      const d = await bodyJSON(req);
      const campaign = await one(env,
        `SELECT id FROM campaigns WHERE id=? AND org_id=?`, seg[3], orgId).catch(() => null);
      if (!campaign) return failCode("Campaign not found.", 404, "not_found");
      const mode = normalizeEspMode(d.mode || d.esp_matching_mode);
      await run(env, `UPDATE campaigns SET esp_matching_mode=?, updated_at=? WHERE id=? AND org_id=?`,
        mode, nowISO(), seg[3], orgId);
      return json({ campaign_id: seg[3], esp_matching_mode: mode });
    }
    if (seg[2] === "campaigns" && seg[3] && seg[4] === "duplicate" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const d = await bodyJSON(req);
      const source = await one(env,
        `SELECT * FROM campaigns WHERE id=? AND org_id=?`, seg[3], orgId).catch(() => null);
      if (!source) return failCode("Campaign not found.", 404, "not_found");
      const result = await duplicateCampaign(env, orgId, source, d);
      await logActivity(env, orgId, "campaign_duplicated", "campaign",
        result.campaign.id, "Duplicated " + source.name + " as " + result.campaign.name)
        .catch(() => {});
      return json(result, 201);
    }

    if (seg[2] === "images" && !seg[3]) {
      if (method === "GET") {
        const rows = await all(env,
          `SELECT * FROM email_images WHERE org_id=? ORDER BY created_at DESC LIMIT 200`,
          orgId).catch(() => []);
        return json(rows.map((r) => presentImage(r, origin)));
      }
      if (method === "POST") {
        const denied = write(); if (denied) return denied;
        if (!blobBackend(env)) {
          return failCode("Image storage is not configured yet. Ask your admin to bind blob storage.",
            503, "storage_not_configured");
        }
        let bytes = null, declaredType = "", filename = "image", altText = "";
        const contentType = String(req.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("multipart/form-data")) {
          let form;
          try { form = await req.formData(); }
          catch { return failCode("That upload could not be read. Try again.", 400, "bad_upload"); }
          const file = form.get("file") || form.get("image");
          if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") {
            return failCode("Choose an image to upload.", 400, "missing_image");
          }
          bytes = new Uint8Array(await file.arrayBuffer());
          declaredType = file.type || "";
          filename = String(file.name || "image").slice(0, 160);
          altText = String(form.get("alt_text") || "").slice(0, 300);
        } else {
          const d = await bodyJSON(req);
          bytes = decodeBase64Image(d.content_base64 || d.data_url || d.image_base64 || "");
          declaredType = d.content_type || "";
          filename = String(d.filename || "image").slice(0, 160);
          altText = String(d.alt_text || "").slice(0, 300);
          if (!bytes) return failCode("Choose an image to upload.", 400, "missing_image");
        }
        const checked = validateImageUpload(bytes, declaredType);
        if (!checked.ok) return failCode(checked.error, checked.status, "invalid_image");
        const id = uid(), t = nowISO();
        const key = blobKey("email-image", orgId, id);
        const stored = await putBlob(env, key, bytes, { contentType: checked.contentType });
        await run(env,
          `INSERT INTO email_images (id, org_id, blob_key, filename, content_type,
             size, hash, alt_text, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, key, filename, checked.contentType, stored.size,
          stored.hash, altText, t, t);
        const row = await one(env, `SELECT * FROM email_images WHERE id=? AND org_id=?`, id, orgId);
        return json(presentImage(row, origin), 201);
      }
    }
    if (seg[2] === "images" && seg[3] && !seg[4]) {
      const row = await one(env,
        `SELECT * FROM email_images WHERE id=? AND org_id=?`, seg[3], orgId).catch(() => null);
      if (!row) return failCode("Image not found.", 404, "not_found");
      if (method === "GET") return json(presentImage(row, origin));
      const denied = write(); if (denied) return denied;
      if (method === "PATCH" || method === "PUT") {
        const d = await bodyJSON(req);
        await run(env, `UPDATE email_images SET alt_text=?, updated_at=? WHERE id=? AND org_id=?`,
          String(d.alt_text ?? row.alt_text ?? "").slice(0, 300), nowISO(), row.id, orgId);
        const updated = await one(env, `SELECT * FROM email_images WHERE id=? AND org_id=?`, row.id, orgId);
        return json(presentImage(updated, origin));
      }
      if (method === "DELETE") {
        await deleteBlob(env, row.blob_key).catch(() => false);
        await run(env, `DELETE FROM email_images WHERE id=? AND org_id=?`, row.id, orgId);
        return json({ deleted: true, id: row.id });
      }
    }

    if (seg[2] === "global-blocklist" && seg[3] === "check" && method === "POST") {
      const d = await bodyJSON(req);
      const email = String(d.email || "").trim().toLowerCase();
      if (!email.includes("@")) return failCode("Enter an email address to check.", 400, "invalid_email");
      const hit = await findGlobalBlock(env, orgId, email);
      return json({ email, blocked: !!hit, match: hit,
        note: "This checks the scoped block list. The workspace Block List and suppressions also apply at send time." });
    }
    if (seg[2] === "global-blocklist" && !seg[3]) {
      if (method === "GET") {
        const parent = await agencyParent(env, orgId);
        const owners = parent && parent !== orgId ? [orgId, parent] : [orgId];
        const marks = owners.map(() => "?").join(",");
        const rows = await all(env,
          `SELECT * FROM global_blocklist
            WHERE (scope='workspace' AND org_id=?) OR (scope='global' AND owner_org_id IN (${marks}))
            ORDER BY created_at DESC LIMIT 500`, orgId, ...owners).catch(() => []);
        return json(rows);
      }
      if (method === "POST") {
        const denied = write(); if (denied) return denied;
        const d = await bodyJSON(req);
        const settings = await settingsFor(env, orgId);
        const scope = d.scope === "global" || d.scope === "workspace"
          ? d.scope : settings.global_blocklist_default_scope;
        const kind = d.kind === "domain" || d.kind === "email"
          ? d.kind : inferBlockKind(d.value);
        const value = normalizeBlockValue(kind, d.value);
        if (!value || (kind === "email" && !value.includes("@"))
          || (kind === "domain" && !value.includes("."))) {
          return failCode("Enter a valid email address or domain to block.", 400, "invalid_block_value");
        }
        const owner = await ownerOrg(env, orgId);
        const id = uid(), t = nowISO();
        await run(env,
          `INSERT INTO global_blocklist (id, org_id, owner_org_id, scope, kind,
             value, reason, source, created_by, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(owner_org_id, scope, org_id, kind, value)
           DO UPDATE SET reason=excluded.reason, updated_at=excluded.updated_at`,
          id, orgId, owner, scope, kind, value,
          d.reason ? String(d.reason).slice(0, 300) : null,
          d.source || "checklist_plus", auth.user_id || null, t, t);
        const row = await one(env,
          `SELECT * FROM global_blocklist WHERE owner_org_id=? AND scope=? AND org_id=? AND kind=? AND value=?`,
          owner, scope, orgId, kind, value).catch(() => null);
        return json(row || { id, org_id: orgId, owner_org_id: owner, scope, kind, value }, 201);
      }
    }
    if (seg[2] === "global-blocklist" && seg[3] && method === "DELETE") {
      const denied = write(); if (denied) return denied;
      const owner = await ownerOrg(env, orgId);
      const row = await one(env,
        `SELECT * FROM global_blocklist WHERE id=? AND (org_id=? OR owner_org_id=?)`,
        seg[3], orgId, owner).catch(() => null);
      if (!row) return failCode("Block list entry not found.", 404, "not_found");
      // A child workspace cannot remove an agency-wide entry it did not create.
      if (row.scope === "global" && row.org_id !== orgId && owner !== orgId) {
        return failCode("This entry was set by your agency. Ask an agency admin to remove it.",
          403, "agency_entry");
      }
      await run(env, `DELETE FROM global_blocklist WHERE id=?`, row.id);
      return json({ deleted: true, id: row.id });
    }

    if (seg[2] === "writing-assistant" && method === "POST") {
      const denied = write(); if (denied) return denied;
      const d = await bodyJSON(req);
      if (!String(d.body || d.text || "").trim()) {
        return failCode("Write something first, then ask for help with it.", 400, "missing_body");
      }
      return json(await writingAssistant(env, d));
    }
    if (seg[2] === "spam-check" && method === "POST") {
      const d = await bodyJSON(req);
      return json(spamScore({ subject: d.subject, body: d.body ?? d.html ?? d.text,
        has_unsubscribe: d.has_unsubscribe, is_reply: d.is_reply }));
    }
    if (seg[2] === "rich-text" && seg[3] === "sanitize" && method === "POST") {
      const d = await bodyJSON(req);
      const clean = sanitizeEmailHtml(d.html || "");
      return json({ html: clean, text: htmlToPlainText(clean) });
    }
    if (seg[2] === "overview" && method === "GET") {
      const [settings, metrics] = await Promise.all([
        settingsFor(env, orgId), replyMetrics(env, orgId, {}),
      ]);
      return json({ settings, metrics });
    }
    return null;
  }

  // Public: email clients cannot send an Authorization header. Image ids
  // are unguessable UUIDs and the response is only the hosted image.
  async function publicRoutes(req, env, url, seg) {
    if (seg[0] === "api" && seg[1] === "checklist-plus" && seg[2] === "images"
      && seg[3] && seg[4] === "file" && (req.method === "GET" || req.method === "HEAD")) {
      const row = await one(env,
        `SELECT * FROM email_images WHERE id=?`, seg[3]).catch(() => null);
      if (!row) return failCode("Image not found.", 404, "not_found");
      const blob = await getBlob(env, row.blob_key).catch(() => null);
      if (!blob) return failCode("Image not found.", 404, "not_found");
      const etag = '"' + (row.hash || blob.hash) + '"';
      const headers = {
        "Content-Type": row.content_type || blob.contentType || "application/octet-stream",
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=86400",
        "ETag": etag,
        "Access-Control-Allow-Origin": "*",
      };
      if (req.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(req.method === "HEAD" ? null : blob.bytes, { headers });
    }
    return null;
  }

  const onInbound = async (env, ctx = {}) => {
    const orgId = ctx.org_id || ctx.orgId;
    if (!orgId) return;
    await scheduleOooPause(env, orgId, ctx).catch(() => {});
  };

  return {
    tables, columns, routes, publicRoutes, cron,
    queue: async () => false,
    hooks: {
      inbox_message_received: onInbound,
      reply_received: onInbound,
      message_synced: onInbound,
    },
    ui: CHECKLIST_PLUS_UI,
    openapi: [
      ["GET", "/api/checklist-plus/settings", "Positive categories, out-of-office and provider matching settings"],
      ["PUT", "/api/checklist-plus/settings", "Save checklist settings"],
      ["GET", "/api/checklist-plus/stats/reply-metrics", "Reply and positive reply rates using the configured categories"],
      ["POST", "/api/checklist-plus/ooo/detect", "Detect an out-of-office reply and optionally pause follow-ups"],
      ["GET", "/api/checklist-plus/ooo/resumes", "Out-of-office pauses and scheduled resumes"],
      ["POST", "/api/checklist-plus/ooo/resumes/{id}/cancel", "Cancel an out-of-office pause and resume now"],
      ["POST", "/api/checklist-plus/esp/detect", "Detect recipient provider from domain or MX records"],
      ["POST", "/api/checklist-plus/esp/select", "Preview the mailbox provider matching would choose"],
      ["PUT", "/api/checklist-plus/campaigns/{id}/esp-matching", "Set campaign provider matching mode"],
      ["POST", "/api/checklist-plus/campaigns/{id}/duplicate", "Duplicate a campaign with steps, variants, settings and subsequences"],
      ["GET", "/api/checklist-plus/images", "List hosted email images"],
      ["POST", "/api/checklist-plus/images", "Upload a hosted email image"],
      ["PATCH", "/api/checklist-plus/images/{id}", "Update image alt text"],
      ["DELETE", "/api/checklist-plus/images/{id}", "Delete a hosted image"],
      ["GET", "/api/checklist-plus/global-blocklist", "List workspace and agency-wide block entries"],
      ["POST", "/api/checklist-plus/global-blocklist", "Add a workspace or agency-wide block entry"],
      ["DELETE", "/api/checklist-plus/global-blocklist/{id}", "Remove a block entry"],
      ["POST", "/api/checklist-plus/global-blocklist/check", "Check an address against the scoped block list"],
      ["POST", "/api/checklist-plus/writing-assistant", "Improve, shorten, formalize or rewrite email copy"],
      ["POST", "/api/checklist-plus/spam-check", "Itemised pre-launch spam check"],
      ["POST", "/api/checklist-plus/rich-text/sanitize", "Sanitize rich text HTML and return a plain text version"],
      ["GET", "/api/checklist-plus/overview", "Settings plus reply metrics"],
    ].map(([method, path, summary]) => ({ method, path, summary, tag: "Checklist Plus" })),
    // Bound helpers for the coordinator send and inbound paths.
    settingsFor, replyMetrics, scheduleOooPause, findGlobalBlock,
    duplicateCampaign, detectOoo, selectMailboxForRecipient,
    spamScore, sanitizeEmailHtml,
  };
}
