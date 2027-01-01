// Auto-Sales Playbooks and Smart Campaigns.
// A seeded playbook library (read-only, id prefix "seed:") sits alongside
// workspace-custom playbooks in sales_playbooks. The smart generator turns
// a goal, audience, offer, tone, step count and sending window into a
// complete campaign plan for preview and editing. Nothing is created
// until the user explicitly saves, and saving always creates a DRAFT
// campaign (plus draft, inactive subsequences) in the existing campaign
// tables. This module never launches a campaign and never sends email.
// Copy uses the existing renderer syntax: {{first_name}} style variables
// and {option one|option two} spintax (see copy.js). Variants are stored
// in step_variants with the step copy as main variant A.
import { requireWrite, pageLimit } from "./shared.js";
import { validateSpintax } from "./copy.js";
import { TRIGGER_TYPES } from "./subsequences.js";
import { aiComplete } from "../ai.js";

const parseJSON = (s, d) => {
  if (s && typeof s === "object") return s;
  try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; }
};
// User text that lands inside generated copy: strip braces so it cannot
// break spintax or inject variables, and keep dashes plain hyphens.
const cleanText = (v, max = 300) => String(v ?? "")
  .replace(/[{}]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const cleanCopy = (v, max = 20000) => String(v ?? "").slice(0, max);
const stripEmDashes = (s) => String(s ?? "").replace(/\u2014/g, "-").replace(/\u2013/g, "-");
const clampNum = (v, d, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const isHHMM = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || ""));
function validTimezone(tz) {
  if (!tz) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

export const PLAYBOOK_TONES = ["direct", "friendly", "consultative", "bold", "formal"];
const TONE_GUIDANCE = {
  direct: "short, plain and to the point",
  friendly: "warm and conversational, like a peer",
  consultative: "curious and advisory, focused on their priorities",
  bold: "confident and specific, with a clear point of view",
  formal: "polished and professional, no slang",
};

// ---------- seeded playbook library ----------
function seedPlaybook(p) {
  return {
    source: "library", org_id: null, tone: "friendly", step_count: 4,
    send_window_start: "09:00", send_window_end: "17:00", timezone: "America/New_York",
    daily_cap: 50, spacing_minutes: 10, ...p,
  };
}
export const PLAYBOOK_LIBRARY = [
  seedPlaybook({
    id: "seed:new-market-outreach", category: "new_market", name: "New market outreach",
    description: "Open a new segment or territory with a problem-led sequence that earns a first conversation.",
    goal: "Book a first meeting with accounts in a market we have not sold to yet",
    audience: "operations leaders at growing companies",
    offer: "a short teardown of how similar teams handle this today",
    angles: ["Name the problem this segment feels first", "Proof from a similar team",
      "A useful resource with no call required", "A direct question about priorities",
      "Handle the timing objection", "Polite close with the door left open"],
    mailbox_strategy: "Spread volume across your healthiest connected mailboxes so a new segment never depends on one sender.",
  }),
  seedPlaybook({
    id: "seed:re-engagement", category: "re_engagement", name: "Re-engagement",
    description: "Win back dormant leads and past conversations with what has changed since you last spoke.",
    goal: "Restart conversations with leads who went quiet",
    audience: "past leads and former evaluators",
    offer: "a quick update on what changed and a fresh look at fit",
    angles: ["Acknowledge the gap without guilt", "What changed since we last spoke",
      "A smaller next step than last time", "Ask whether to close the file",
      "Final note with an easy reply"],
    mailbox_strategy: "Use the mailbox that originally spoke with these leads where you can, so the thread feels continuous.",
  }),
  seedPlaybook({
    id: "seed:event-follow-up", category: "event_follow_up", name: "Event follow-up",
    description: "Follow up after a conference, dinner or booth visit while the conversation is still fresh.",
    goal: "Turn event conversations into booked follow-up calls",
    audience: "people we met at the event",
    offer: "the slides, notes and one idea tailored to their team",
    angles: ["Reference the event and one thing they said", "Send the promised material",
      "One tailored idea for their team", "Propose two concrete times",
      "Close the loop kindly"],
    mailbox_strategy: "Send from the person they met, on a healthy mailbox, within the first sending window after the event.",
  }),
  seedPlaybook({
    id: "seed:competitor-displacement", category: "competitor_displacement", name: "Competitor displacement",
    description: "Reach teams using an alternative and make switching feel low risk and worthwhile.",
    goal: "Start evaluations with teams using a competing tool",
    audience: "teams running a competing platform today",
    offer: "a side by side comparison and a migration path with no downtime",
    angles: ["Name the gap users of the alternative complain about", "Proof from a team that switched",
      "How migration actually works", "A low risk pilot offer",
      "Ask what would need to be true to switch", "Polite close"],
    mailbox_strategy: "Keep daily volume modest and mailboxes healthy. Displacement copy earns scrutiny, so deliverability comes first.",
  }),
  seedPlaybook({
    id: "seed:expansion-upsell", category: "expansion", name: "Expansion and upsell",
    description: "Grow existing customers into more seats, teams or products based on value already delivered.",
    goal: "Expand usage inside accounts that already see value",
    audience: "champions and team leads at existing customers",
    offer: "a usage review showing where the next team would gain the same result",
    angles: ["Celebrate a result they already got", "Show the adjacent team with the same problem",
      "A short usage review offer", "Introduce the next product in plain terms",
      "Ask who else should see this"],
    mailbox_strategy: "Send from the account owner mailbox. Existing customers should hear from a person they know.",
  }),
  seedPlaybook({
    id: "seed:webinar-invite", category: "webinar", name: "Webinar invite",
    description: "Fill a live session with a clear agenda, a reminder path and a recording fallback.",
    goal: "Register qualified attendees for an upcoming live session",
    audience: "practitioners who own this problem day to day",
    offer: "a seat at a live session with a practical agenda and time for questions",
    angles: ["Invite with the outcome, not the agenda", "Agenda and who it is for",
      "A speaker proof point", "Last seats reminder",
      "Recording offer for anyone who cannot attend live"],
    mailbox_strategy: "Use healthy mailboxes and a sending window in the audience timezone so invites land in working hours.",
  }),
  seedPlaybook({
    id: "seed:partner-outreach", category: "partnerships", name: "Partner outreach",
    description: "Open co-marketing and integration partnerships where both customer bases overlap.",
    goal: "Agree a first joint step with a potential partner",
    audience: "partnership leads at complementary companies",
    offer: "a one page outline of a first joint session for shared customers",
    angles: ["Name the customer overlap", "A concrete first joint step",
      "Share the one page outline", "Ask for the right owner if it is not them",
      "Polite close"],
    mailbox_strategy: "A single named sender works best. Partnership mail should read as one person writing to another.",
  }),
];

// Subsequence suggestions every generated plan carries. Trigger types and
// config shapes match subsequences.js exactly.
export function subsequenceSuggestions(input = {}) {
  const offer = cleanText(input.offer, 160) || "the details";
  return [
    { name: "Positive reply next step", trigger_type: "reply_contains",
      trigger_label: "Reply shows interest",
      config: { contains: ["interested", "sounds good", "send details", "book", "call me", "tell me more"] },
      first_wait_days: 0, include: true,
      steps: [{ subject: "Next step for {{company}}",
        body: "{Hi|Hello} {{first_name}},\n\nThanks for the reply. Happy to walk through " + offer +
          " and what it would mean for {{company}}.\n\nWould a short call this week work, or should I send the details first?\n\n{Thanks|Best},",
        delay_days: 0 }] },
    { name: "Timing is later", trigger_type: "reply_contains",
      trigger_label: "Reply says timing is later",
      config: { contains: ["next quarter", "later", "not now", "busy", "circle back", "next year"] },
      first_wait_days: 30, include: true,
      steps: [{ subject: "Checking back in",
        body: "{Hi|Hello} {{first_name}},\n\nYou asked me to check back later, so here I am. Has timing opened up at {{company}}, or should I leave it a while longer?\n\n{Thanks|Best},",
        delay_days: 0 }] },
    { name: "Clicked but no reply", trigger_type: "activity_click",
      trigger_label: "Clicked a link but did not reply",
      config: {}, first_wait_days: 2, include: true,
      steps: [{ subject: "Was that useful?",
        body: "{Hi|Hello} {{first_name}},\n\nSaw the material caught your eye. If it raised questions for {{company}}, I am happy to answer them in two lines, no call needed.\n\n{Thanks|Best},",
        delay_days: 0 }] },
    { name: "Finished with no reply", trigger_type: "completed_no_reply",
      trigger_label: "Sequence finished with no reply",
      config: {}, first_wait_days: 14, include: true,
      steps: [{ subject: "One last idea for {{company}}",
        body: "{Hi|Hello} {{first_name}},\n\nLast idea from me: " + offer + ". If that is ever useful for {{company}}, one reply reopens it.\n\n{Thanks|Best},",
        delay_days: 0 }] },
  ];
}

// ---------- input normalization ----------
export function normalizeGenerateInput(body = {}, playbook = null) {
  const b = body || {};
  const sched = (b.schedule && typeof b.schedule === "object") ? b.schedule : {};
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== "");
  const input = {
    playbook_id: pick(b.playbook_id, playbook && playbook.id) || null,
    name: cleanText(pick(b.name, b.campaign_name), 160) || null,
    goal: cleanText(pick(b.goal, playbook && playbook.goal), 400),
    audience: cleanText(pick(b.audience, b.icp, b.audience_icp, playbook && playbook.audience), 300),
    offer: cleanText(pick(b.offer, playbook && playbook.offer), 300),
    tone: String(pick(b.tone, playbook && playbook.tone, "friendly")).toLowerCase(),
    step_count: pick(b.step_count, b.steps, b.number_of_steps, playbook && playbook.step_count, 4),
    send_window_start: pick(b.send_window_start, sched.start, sched.send_window_start,
      playbook && playbook.send_window_start, "09:00"),
    send_window_end: pick(b.send_window_end, sched.end, sched.send_window_end,
      playbook && playbook.send_window_end, "17:00"),
    timezone: pick(b.timezone, sched.timezone, playbook && playbook.timezone, "America/New_York"),
    daily_cap: pick(b.daily_cap, playbook && playbook.daily_cap, 50),
    spacing_minutes: pick(b.spacing_minutes, playbook && playbook.spacing_minutes, 10),
    list_id: pick(b.list_id) || null,
    mailbox_ids: Array.isArray(b.mailbox_ids) ? b.mailbox_ids.map(String) : [],
  };
  if (!PLAYBOOK_TONES.includes(input.tone)) input.tone = "friendly";
  input.step_count = Math.round(clampNum(input.step_count, 4, 1, 500));
  input.daily_cap = Math.round(clampNum(input.daily_cap, 50, 1, 10000));
  input.spacing_minutes = Math.round(clampNum(input.spacing_minutes, 10, 0, 1440));
  return input;
}

export function validateGenerateInput(input) {
  if (!input.goal && !input.offer && !input.audience) {
    return "Describe the goal, audience or offer so the generator has something to work with.";
  }
  if (!isHHMM(input.send_window_start) || !isHHMM(input.send_window_end)) {
    return "Sending window times must look like 09:00 and 17:00.";
  }
  if (input.send_window_start === input.send_window_end) {
    return "The sending window start and end cannot be the same time.";
  }
  if (!validTimezone(input.timezone)) {
    return "Choose a valid timezone, for example America/New_York or Europe/London.";
  }
  return null;
}

// ---------- deterministic generator (fallback, always available) ----------
const CATEGORY_OPENERS = {
  new_market: "Teams in your space usually feel this first as follow-up slips between people.",
  re_engagement: "We spoke a while back, and a lot has changed since then.",
  event_follow_up: "Good to connect at the event. One thing you mentioned stuck with me.",
  competitor_displacement: "Many teams on their current setup tell us the same gap keeps costing them time.",
  expansion: "Your team is already getting value, and the same pattern usually holds for the next team over.",
  webinar: "We are running a live session built around one practical outcome, not a product tour.",
  partnerships: "Our customers keep asking for what your team does, and I suspect yours ask for us too.",
  custom: "Noticed {{company}} is growing, and teams like yours usually feel it first in follow-up.",
};
const STEP_ROLES = ["proof", "bump", "insight", "question", "resource", "objection"];
const DELAYS = [0, 3, 3, 4, 5, 4, 7, 5];

function sentence(s) {
  const t = cleanText(s, 400);
  if (!t) return "";
  return /[.!?]$/.test(t) ? t : t + ".";
}
function lowerFirst(s) {
  const t = cleanText(s, 400);
  return t ? t.charAt(0).toLowerCase() + t.slice(1) : t;
}

function deterministicStep(i, total, input, playbook) {
  const audience = input.audience || "teams like yours";
  const offer = input.offer || "a short look at how this would work for your team";
  const goal = input.goal || "start a useful conversation";
  const category = (playbook && playbook.category) || "custom";
  const opener = CATEGORY_OPENERS[category] || CATEGORY_OPENERS.custom;
  const angles = (playbook && playbook.angles) || [];
  const angle = angles.length ? angles[Math.min(i, angles.length - 1)] : null;
  const isFirst = i === 0;
  const isLast = total > 2 && i === total - 1;
  const role = isFirst ? "opener" : isLast ? "breakup" : STEP_ROLES[(i - 1) % STEP_ROLES.length];
  const sign = "{Thanks|Best},";
  let subject, body, variantSubject, variantBody;
  if (role === "opener") {
    subject = "{Quick|Brief} idea for {{company}}";
    body = "{Hi|Hello} {{first_name}},\n\n" + opener + "\n\nWe help " + audience + " with " +
      lowerFirst(offer) + ". The aim is simple: " + lowerFirst(goal) + ".\n\n" +
      "{Worth a short look|Open to a brief look} at how it would work for {{company}}?\n\n" + sign;
    variantSubject = "Idea for the {{company}} team";
    variantBody = "{Hi|Hello} {{first_name}},\n\n" + opener + " We help " + audience + " with " +
      lowerFirst(offer) + ".\n\n{Shall I send the short version|Want me to send the details}?\n\n" + sign;
  } else if (role === "breakup") {
    subject = "Should I close the loop?";
    body = "{Hi|Hello} {{first_name}},\n\nI have not heard back, so I will assume timing is off at {{company}}. " +
      "If " + lowerFirst(goal) + " becomes a priority, one reply reopens it.\n\n" + sign;
    variantSubject = "Closing the loop";
    variantBody = "{Hi|Hello} {{first_name}},\n\nLast note from me. Reply \"later\" and I will check in next quarter instead of now.\n\n" + sign;
  } else if (role === "proof") {
    subject = "How a similar team handled this";
    body = "{Hi|Hello} {{first_name}},\n\nA team much like {{company}} started with " + lowerFirst(offer) +
      " and saw the difference within one quarter, without adding headcount.\n\n" +
      "Happy to share the short version if useful. {Open to it|Worth seeing}?\n\n" + sign;
    variantSubject = "A short example";
    variantBody = "{Hi|Hello} {{first_name}},\n\nHere is the short version: start small, measure replies, then scale what works. " +
      "That is how similar teams got to " + lowerFirst(goal) + ".\n\nWant the example?\n\n" + sign;
  } else if (role === "bump") {
    subject = "{Floating this up|Bringing this back up}";
    body = "{Hi|Hello} {{first_name}}, {floating this back up|bringing this back to the top} in case it slipped by. " +
      (angle ? sentence(angle) + " " : "") + "Still open to a brief look for {{company}}?\n\n" + sign;
    variantSubject = "Quick follow-up";
    variantBody = "{Hi|Hello} {{first_name}}, quick follow-up. I can send " + lowerFirst(offer) +
      " over with no call required. {Shall I|Want me to}?\n\n" + sign;
  } else if (role === "insight") {
    subject = "One thing we keep seeing";
    body = "{Hi|Hello} {{first_name}},\n\n" + (angle ? sentence(angle) : opener) +
      " It is usually the difference between steady pipeline and feast or famine for " + audience + ".\n\n" +
      "Does that match what you see at {{company}}?\n\n" + sign;
    variantSubject = "Does this ring true?";
    variantBody = "{Hi|Hello} {{first_name}},\n\nCurious whether this rings true at {{company}}: " +
      lowerFirst(opener) + " Happy to compare notes either way.\n\n" + sign;
  } else if (role === "question") {
    subject = "How are you handling this today?";
    body = "{Hi|Hello} {{first_name}},\n\nHow is {{company}} handling this today? Most " + audience +
      " we meet have a process that works until volume grows.\n\nIf it helps, I can share how others made the jump.\n\n" + sign;
    variantSubject = "A quick question";
    variantBody = "{Hi|Hello} {{first_name}}, who owns this at {{company}} today? If it sits with someone else, " +
      "a pointer would mean a lot.\n\n" + sign;
  } else if (role === "resource") {
    subject = "Something useful, no call needed";
    body = "{Hi|Hello} {{first_name}},\n\nPut together " + lowerFirst(offer) + " for teams like {{company}}. " +
      "Reply \"send\" and I will share it, no call required.\n\n" + sign;
    variantSubject = "Want me to send it?";
    variantBody = "{Hi|Hello} {{first_name}},\n\nHappy to send the details over so you can judge on paper. " +
      "It is built for " + audience + ".\n\n{Shall I send it|Want a copy}?\n\n" + sign;
  } else {
    subject = "Timing, budget, or not a fit?";
    body = "{Hi|Hello} {{first_name}},\n\nUsually silence means timing, budget, or simply not a fit at {{company}}. Any of those is fine. " +
      "If timing is the issue, I can check back next quarter. If it is fit, I will close the loop.\n\nWhich is it?\n\n" + sign;
    variantSubject = "One of three things";
    variantBody = "{Hi|Hello} {{first_name}},\n\nIf the goal of " + lowerFirst(goal) +
      " is already handled at {{company}}, tell me and I will step back.\n\n" + sign;
  }
  return {
    step_order: i + 1, role, angle: angle || null,
    subject, body, delay_days: isFirst ? 0 : DELAYS[Math.min(i, DELAYS.length - 1)],
    variants: [
      { name: "A", subject, body, traffic_split: 50, is_main: 1 },
      { name: "B", subject: variantSubject, body: variantBody, traffic_split: 50, is_main: 0 },
    ],
  };
}

export function buildDeterministicPlan(input, playbook = null) {
  const steps = [];
  for (let i = 0; i < input.step_count; i++) steps.push(deterministicStep(i, input.step_count, input, playbook));
  const baseName = input.name ||
    ((playbook && playbook.name) || "Smart campaign") +
    (input.audience ? " for " + input.audience : "");
  return {
    name: cleanText(baseName, 160),
    playbook_id: input.playbook_id || null,
    goal: input.goal, audience: input.audience, offer: input.offer, tone: input.tone,
    list_id: input.list_id || null,
    schedule: { send_window_start: input.send_window_start, send_window_end: input.send_window_end,
      timezone: input.timezone },
    send_window_start: input.send_window_start, send_window_end: input.send_window_end,
    timezone: input.timezone, daily_cap: input.daily_cap, spacing_minutes: input.spacing_minutes,
    steps,
    subsequence_suggestions: subsequenceSuggestions(input),
    mailbox_strategy: (playbook && playbook.mailbox_strategy) ||
      "Spread volume across your healthiest connected mailboxes and keep each mailbox under its daily cap.",
    source: "builtin",
    status: "draft",
    note: "Preview only. Nothing is created or sent until you save this as a draft campaign.",
  };
}

// ---------- mailbox suggestion ----------
const UNUSABLE_MAILBOX = new Set(["quarantined", "disconnected", "paused"]);
export function suggestMailboxes(mailboxes, dailyCap) {
  const rows = (mailboxes || []).map((m) => ({
    id: m.id, email: m.email, display_name: m.display_name || null,
    status: m.status || "connected", health_score: m.health_score == null ? 90 : Number(m.health_score),
    daily_cap: m.daily_cap == null ? 50 : Number(m.daily_cap), bounces: Number(m.bounces) || 0,
  }));
  const usable = rows.filter((m) => !UNUSABLE_MAILBOX.has(String(m.status).toLowerCase()));
  const healthy = usable.filter((m) => m.health_score >= 50);
  const pool = (healthy.length ? healthy : usable).slice().sort((a, b) =>
    (b.health_score - a.health_score) || (a.bounces - b.bounces) || (b.daily_cap - a.daily_cap));
  const picked = [];
  let capacity = 0;
  for (const m of pool) {
    if (picked.length >= 5) break;
    if (picked.length && capacity >= dailyCap) break;
    picked.push({ ...m, reason: "Health " + m.health_score + ", cap " + m.daily_cap + " per day" +
      (m.bounces ? ", " + m.bounces + " bounces recorded" : "") });
    capacity += Math.max(0, m.daily_cap);
  }
  const warnings = [];
  if (!rows.length) warnings.push("No mailboxes are connected yet. Connect one in Mailboxes before launching.");
  else if (!picked.length) warnings.push("No usable mailbox is available. Reconnect or unpause a mailbox before launching.");
  else if (capacity < dailyCap) {
    warnings.push("Suggested mailboxes can send about " + capacity + " per day, below the campaign cap of " +
      dailyCap + ". Sending will pace to mailbox caps, or add more mailboxes.");
  }
  return { mailbox_ids: picked.map((m) => m.id), mailboxes: picked,
    available_mailboxes: rows, capacity_per_day: capacity, warnings };
}

// ---------- plan validation for saving ----------
export function normalizePlanSteps(rawSteps) {
  if (!Array.isArray(rawSteps) || !rawSteps.length) return { error: "Add at least one step before saving." };
  if (rawSteps.length > 500) return { error: "A campaign plan can hold at most 500 steps in one save." };
  const steps = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i] || {};
    const subject = cleanCopy(s.subject, 300).trim();
    const body = cleanCopy(s.body, 20000).trim();
    if (!subject || !body) return { error: "Step " + (i + 1) + " needs both a subject and a body." };
    const spinError = validateSpintax(subject) || validateSpintax(body);
    if (spinError) return { error: "Step " + (i + 1) + ": " + spinError };
    const rawVariants = Array.isArray(s.variants) ? s.variants : [];
    const variants = [];
    for (const v of rawVariants.slice(0, 10)) {
      const vSubject = cleanCopy(v.subject ?? subject, 300).trim();
      const vBody = cleanCopy(v.body ?? body, 20000).trim();
      if (!vSubject || !vBody) continue;
      const vError = validateSpintax(vSubject) || validateSpintax(vBody);
      if (vError) return { error: "Step " + (i + 1) + " variant: " + vError };
      variants.push({ name: cleanText(v.name, 40) || String.fromCharCode(65 + variants.length),
        subject: vSubject, body: vBody,
        traffic_split: clampNum(v.traffic_split, 0, 0, 100), is_main: v.is_main ? 1 : 0 });
    }
    if (!variants.length) {
      variants.push({ name: "A", subject, body, traffic_split: 100, is_main: 1 });
    } else if (!variants.some((v) => v.is_main)) {
      variants.unshift({ name: "A", subject, body, traffic_split: 0, is_main: 1 });
    }
    const totalSplit = variants.reduce((a, v) => a + v.traffic_split, 0);
    if (totalSplit <= 0) {
      const each = Math.round((100 / variants.length) * 100) / 100;
      variants.forEach((v) => { v.traffic_split = each; });
    } else if (Math.abs(totalSplit - 100) > 1) {
      variants.forEach((v) => { v.traffic_split = Math.round((v.traffic_split / totalSplit) * 10000) / 100; });
    }
    steps.push({ step_order: i + 1, subject, body,
      delay_days: i === 0 ? 0 : Math.round(clampNum(s.delay_days, 3, 0, 365)), variants });
  }
  return { steps };
}

export function normalizeSubsequencePlan(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const s of raw.slice(0, 10)) {
    if (!s || s.include === false) continue;
    if (!TRIGGER_TYPES.includes(s.trigger_type)) continue;
    const steps = [];
    for (const st of (Array.isArray(s.steps) ? s.steps : []).slice(0, 20)) {
      const subject = cleanCopy(st.subject, 300).trim();
      const body = cleanCopy(st.body, 20000).trim();
      if (!subject || !body) continue;
      if (validateSpintax(subject) || validateSpintax(body)) continue;
      steps.push({ subject, body, delay_days: Math.round(clampNum(st.delay_days, 0, 0, 365)) });
    }
    if (!steps.length) continue;
    out.push({ name: cleanText(s.name, 160) || "Subsequence",
      trigger_type: s.trigger_type, trigger_label: cleanText(s.trigger_label, 160) || null,
      config: (s.config && typeof s.config === "object") ? s.config : {},
      first_wait_days: clampNum(s.first_wait_days, 0, 0, 365), steps, include: true });
  }
  return out;
}

// ---------- module ----------
export function createPlaybooks(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity } = deps;
  const ai = deps.aiComplete || aiComplete;

  const tables = [
    `CREATE TABLE IF NOT EXISTS sales_playbooks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      name TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'custom', description TEXT,
      goal TEXT, audience TEXT, offer TEXT, tone TEXT NOT NULL DEFAULT 'friendly',
      step_count INTEGER NOT NULL DEFAULT 4, send_window_start TEXT, send_window_end TEXT,
      timezone TEXT, daily_cap INTEGER NOT NULL DEFAULT 50, spacing_minutes INTEGER NOT NULL DEFAULT 10,
      config TEXT, created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_sales_playbooks_org ON sales_playbooks(org_id, category)`,
    `CREATE TABLE IF NOT EXISTS playbook_generations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
      playbook_id TEXT, campaign_id TEXT, input TEXT, plan TEXT, source TEXT NOT NULL DEFAULT 'builtin',
      status TEXT NOT NULL DEFAULT 'preview', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_playbook_generations_org ON playbook_generations(org_id, created_at)`,
    // Mirrors copy.js and subsequences.js (IF NOT EXISTS) so draft creation
    // writes real variants and subsequence rules regardless of module order.
    `CREATE TABLE IF NOT EXISTS step_variants (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, campaign_id TEXT NOT NULL, step_id TEXT NOT NULL, name TEXT NOT NULL, subject TEXT, preheader TEXT, body TEXT, traffic_split REAL NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, is_main INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS subsequence_rules (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, parent_campaign_id TEXT NOT NULL, subsequence_campaign_id TEXT NOT NULL UNIQUE, trigger_type TEXT NOT NULL, config TEXT, first_wait_days REAL NOT NULL DEFAULT 0, settings TEXT, is_active INTEGER NOT NULL DEFAULT 1, activated_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS subsequence_enrollments (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, parent_campaign_id TEXT NOT NULL, subsequence_campaign_id TEXT NOT NULL, rule_id TEXT, contact_id TEXT NOT NULL, trigger_source TEXT, trigger_detail TEXT, status TEXT NOT NULL DEFAULT 'enrolled', scheduled_send_id TEXT, enrolled_at TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(subsequence_campaign_id, contact_id))`,
  ];
  const columns = {
    campaigns: [["playbook_id", "TEXT"], ["playbook_plan", "TEXT"],
      ["parent_id", "TEXT"], ["kind", "TEXT NOT NULL DEFAULT 'campaign'"]],
  };

  function hydrate(row) {
    if (!row) return null;
    const config = parseJSON(row.config, {});
    return { ...row, source: "workspace",
      angles: config.angles || [], subsequence_suggestions: config.subsequence_suggestions || null,
      mailbox_strategy: config.mailbox_strategy || null, config: undefined };
  }
  async function findPlaybook(env, orgId, id) {
    const seed = PLAYBOOK_LIBRARY.find((p) => p.id === id);
    if (seed) return { ...seed, subsequence_suggestions: subsequenceSuggestions(seed) };
    const row = await one(env, `SELECT * FROM sales_playbooks WHERE id=? AND org_id=?`, id, orgId).catch(() => null);
    return hydrate(row);
  }
  function playbookFields(body, existing = {}) {
    const b = body || {};
    const input = normalizeGenerateInput({ ...existing, ...b }, null);
    const config = {
      angles: Array.isArray(b.angles) ? b.angles.map((a) => cleanText(a, 200)).filter(Boolean).slice(0, 30)
        : (existing.angles || []),
      subsequence_suggestions: Array.isArray(b.subsequence_suggestions)
        ? normalizeSubsequencePlan(b.subsequence_suggestions)
        : (existing.subsequence_suggestions || null),
      mailbox_strategy: cleanText(b.mailbox_strategy ?? existing.mailbox_strategy, 500) || null,
    };
    return {
      name: cleanText(b.name ?? existing.name, 160),
      category: cleanText(b.category ?? existing.category ?? "custom", 60).replace(/\s+/g, "_") || "custom",
      description: cleanText(b.description ?? existing.description, 600) || null,
      goal: input.goal || null, audience: input.audience || null, offer: input.offer || null,
      tone: input.tone, step_count: input.step_count,
      send_window_start: input.send_window_start, send_window_end: input.send_window_end,
      timezone: input.timezone, daily_cap: input.daily_cap, spacing_minutes: input.spacing_minutes,
      config,
    };
  }
  async function loadMailboxes(env, orgId) {
    return all(env, `SELECT id, email, display_name, status, health_score, daily_cap, bounces
      FROM mailboxes WHERE org_id=? ORDER BY health_score DESC, created_at ASC`, orgId).catch(() => []);
  }

  // Workers AI first when bound; any failure, bad JSON or invalid copy
  // falls back per step to the deterministic plan, so generation always
  // returns a complete, editable preview.
  async function generatePlan(env, input, playbook) {
    const plan = buildDeterministicPlan(input, playbook);
    let source = "builtin";
    try {
      const prompt = [
        "Write a " + input.step_count + "-step cold email sequence. Return JSON only, no markdown.",
        "Shape: {\"name\": string, \"steps\": [{\"subject\": string, \"body\": string, \"delay_days\": number, \"variant_subject\": string, \"variant_body\": string}]}",
        "Exactly " + input.step_count + " steps. Tone: " + input.tone + " (" + TONE_GUIDANCE[input.tone] + ").",
        "Goal: " + (input.goal || "start a useful conversation") + ".",
        "Audience: " + (input.audience || "teams like yours") + ".",
        "Offer: " + (input.offer || "a short look at how this would work") + ".",
        playbook && playbook.angles && playbook.angles.length
          ? "Step angles in order: " + playbook.angles.join("; ") + "." : "",
        "Use {{first_name}} and {{company}} variables where natural. Add spintax like {Hi|Hello} and {Worth a look|Open to it} to greetings and calls to action.",
        "Plain text, under 110 words per email, one soft call to action, no hype, no spam phrases, no fake reply subjects, no em dashes.",
        "First step delay_days 0, later steps 3 to 7. The last step is a polite close when there are more than two steps.",
      ].filter(Boolean).join("\n");
      let timer = null;
      const result = await Promise.race([
        ai(env, { system: "You write concise, human sales email sequences and return strict JSON.",
          prompt, maxTokens: Math.min(8000, 500 + input.step_count * 400) }),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, text: "" }), 25000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (result && result.ok && result.text) {
        const cleaned = stripEmDashes(result.text).replace(/```(?:json)?/gi, "").trim();
        const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}");
        const parsed = start >= 0 && end > start ? JSON.parse(cleaned.slice(start, end + 1)) : null;
        const aiSteps = parsed && Array.isArray(parsed.steps) ? parsed.steps : [];
        if (aiSteps.length) {
          let used = 0;
          plan.steps = plan.steps.map((fallback, i) => {
            const s = aiSteps[i];
            if (!s) return fallback;
            const subject = cleanCopy(s.subject, 300).trim();
            const body = cleanCopy(s.body, 20000).trim();
            if (!subject || !body || validateSpintax(subject) || validateSpintax(body)) return fallback;
            if (!/\{\{\s*first_name\s*\}\}/.test(body)) return fallback;
            const vSubject = cleanCopy(s.variant_subject, 300).trim();
            const vBody = cleanCopy(s.variant_body, 20000).trim();
            const variantOk = vSubject && vBody && !validateSpintax(vSubject) && !validateSpintax(vBody);
            used++;
            return { ...fallback, subject, body,
              delay_days: i === 0 ? 0 : Math.round(clampNum(s.delay_days, fallback.delay_days, 0, 365)),
              variants: [
                { name: "A", subject, body, traffic_split: 50, is_main: 1 },
                variantOk
                  ? { name: "B", subject: vSubject, body: vBody, traffic_split: 50, is_main: 0 }
                  : fallback.variants[1],
              ] };
          });
          if (used) {
            source = "workers_ai";
            if (parsed.name && !input.name) plan.name = cleanText(parsed.name, 160) || plan.name;
          }
        }
      }
    } catch { /* deterministic plan already built */ }
    plan.source = source;
    return plan;
  }

  async function insertCampaign(env, orgId, fields) {
    const t = nowISO();
    try {
      await run(env, `INSERT INTO campaigns (id, org_id, name, status, list_id, daily_cap, spacing_minutes,
        track_opens, track_clicks, send_window_start, send_window_end, timezone, playbook_id, playbook_plan,
        parent_id, kind, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        fields.id, orgId, fields.name, "draft", fields.list_id || null, fields.daily_cap,
        fields.spacing_minutes, 1, 1, fields.send_window_start || null, fields.send_window_end || null,
        fields.timezone || null, fields.playbook_id || null, fields.playbook_plan || null,
        fields.parent_id || null, fields.kind || "campaign", t, t);
    } catch {
      // Older schema without the additive columns: still a real draft.
      await run(env, `INSERT INTO campaigns (id, org_id, name, status, list_id, daily_cap, spacing_minutes,
        track_opens, track_clicks, send_window_start, send_window_end, timezone, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        fields.id, orgId, fields.name, "draft", fields.list_id || null, fields.daily_cap,
        fields.spacing_minutes, 1, 1, fields.send_window_start || null, fields.send_window_end || null,
        fields.timezone || null, t, t);
    }
  }

  // Explicit save only. Creates a draft campaign, its steps and variants,
  // mailbox links, and draft inactive subsequences. Never schedules sends.
  async function saveDraft(env, orgId, auth, body) {
    const plan = (body && body.plan && typeof body.plan === "object") ? body.plan : (body || {});
    const input = normalizeGenerateInput({ ...plan, ...(body || {}), plan: undefined }, null);
    const name = cleanText(plan.name || body.name, 160);
    if (!name) return { error: fail("Give the draft campaign a name.", 400) };
    const scheduleError = validateGenerateInput({ ...input, goal: input.goal || name });
    if (scheduleError) return { error: fail(scheduleError, 400) };
    const checked = normalizePlanSteps(plan.steps);
    if (checked.error) return { error: fail(checked.error, 400) };
    const subPlan = body.create_subsequences === false ? []
      : normalizeSubsequencePlan(plan.subsequence_suggestions || body.subsequence_suggestions);
    if (input.list_id) {
      const list = await one(env, `SELECT id FROM lists WHERE id=? AND org_id=?`, input.list_id, orgId).catch(() => null);
      if (!list) return { error: fail("Lead list not found.", 404) };
    }
    const wantedMailboxes = (Array.isArray(body.mailbox_ids) ? body.mailbox_ids
      : Array.isArray(plan.mailbox_ids) ? plan.mailbox_ids
      : (plan.mailbox_suggestion && plan.mailbox_suggestion.mailbox_ids) || []).map(String);
    const mailboxIds = [];
    for (const mid of [...new Set(wantedMailboxes)].slice(0, 50)) {
      const mb = await one(env, `SELECT id FROM mailboxes WHERE id=? AND org_id=?`, mid, orgId).catch(() => null);
      if (!mb) return { error: fail("A selected mailbox was not found in this workspace.", 404) };
      mailboxIds.push(mid);
    }
    const campaignId = uid(), t = nowISO();
    const created = { campaignIds: [campaignId], stepIds: [], variantIds: [], ruleIds: [] };
    const storedPlan = { playbook_id: plan.playbook_id || input.playbook_id || null,
      goal: input.goal, audience: input.audience, offer: input.offer, tone: input.tone,
      source: plan.source || "builtin", subsequence_suggestions: subPlan,
      mailbox_ids: mailboxIds, saved_as: "draft" };
    try {
      await insertCampaign(env, orgId, { id: campaignId, name, list_id: input.list_id,
        daily_cap: input.daily_cap, spacing_minutes: input.spacing_minutes,
        send_window_start: input.send_window_start, send_window_end: input.send_window_end,
        timezone: input.timezone, playbook_id: storedPlan.playbook_id,
        playbook_plan: JSON.stringify(storedPlan) });
      let variantsCreated = 0;
      for (const step of checked.steps) {
        const stepId = uid();
        await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, stepId, orgId, campaignId, step.step_order,
          step.subject, step.body, step.delay_days, t, t);
        created.stepIds.push(stepId);
        for (const v of step.variants) {
          try {
            const variantId = uid();
            await run(env, `INSERT INTO step_variants (id, org_id, campaign_id, step_id, name, subject, preheader, body, traffic_split, is_active, is_main, created_at, updated_at)
              VALUES (?,?,?,?,?,?,NULL,?,?,1,?,?,?)`, variantId, orgId, campaignId, stepId,
              v.name, v.subject, v.body, v.traffic_split, v.is_main, t, t);
            created.variantIds.push(variantId);
            variantsCreated++;
          } catch { /* step copy itself is saved; variants are additive */ }
        }
      }
      for (const mid of mailboxIds) {
        await run(env, `INSERT OR IGNORE INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at)
          VALUES (?,?,?,?,?)`, uid(), orgId, campaignId, mid, t);
      }
      const subsequences = [];
      for (const sub of subPlan) {
        try {
          const childId = uid();
          await insertCampaign(env, orgId, { id: childId,
            name: cleanText(name + " - " + sub.name, 160), list_id: null,
            daily_cap: input.daily_cap, spacing_minutes: input.spacing_minutes,
            send_window_start: input.send_window_start, send_window_end: input.send_window_end,
            timezone: input.timezone, playbook_id: storedPlan.playbook_id,
            playbook_plan: JSON.stringify({ ...storedPlan, subsequence: sub.name }),
            parent_id: campaignId, kind: "subsequence" });
          created.campaignIds.push(childId);
          let order = 1;
          for (const st of sub.steps) {
            const stepId = uid();
            await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?)`, stepId, orgId, childId, order++, st.subject, st.body,
              st.delay_days, t, t);
            created.stepIds.push(stepId);
          }
          for (const mid of mailboxIds) {
            await run(env, `INSERT OR IGNORE INTO campaign_mailboxes (id, org_id, campaign_id, mailbox_id, created_at)
              VALUES (?,?,?,?,?)`, uid(), orgId, childId, mid, t);
          }
          const ruleId = uid();
          // Draft child plus inactive rule: nothing enrolls or sends until
          // the user reviews and activates it in Campaign Tools.
          await run(env, `INSERT INTO subsequence_rules (id, org_id, parent_campaign_id, subsequence_campaign_id,
            trigger_type, config, first_wait_days, settings, is_active, activated_at, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,0,NULL,?,?)`, ruleId, orgId, campaignId, childId,
            sub.trigger_type, JSON.stringify(sub.config || {}), sub.first_wait_days,
            JSON.stringify({ source: "playbook", send_from_last_reply: true }), t, t);
          created.ruleIds.push(ruleId);
          subsequences.push({ id: childId, rule_id: ruleId, name: sub.name,
            trigger_type: sub.trigger_type, trigger_label: sub.trigger_label,
            status: "draft", is_active: false, first_wait_days: sub.first_wait_days });
        } catch {
          subsequences.push({ name: sub.name, trigger_type: sub.trigger_type,
            trigger_label: sub.trigger_label, status: "planned",
            note: "Saved in the campaign plan. Create it from Campaign Tools when ready." });
        }
      }
      if (body.generation_id) {
        await run(env, `UPDATE playbook_generations SET campaign_id=?, status='saved', updated_at=?
          WHERE id=? AND org_id=?`, campaignId, nowISO(), body.generation_id, orgId).catch(() => {});
      }
      if (logActivity) {
        await logActivity(env, orgId, "playbook_draft_created", "campaign", campaignId,
          name + " (" + checked.steps.length + " steps, draft)");
      }
      const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, campaignId, orgId);
      return { result: {
        campaign, campaign_id: campaignId, name, status: "draft",
        steps_created: checked.steps.length, variants_created: variantsCreated,
        mailbox_ids: mailboxIds, subsequences_created: subsequences.filter((s) => s.id),
        subsequence_plan: subPlan,
        note: "Saved as a draft. Review the steps, list and mailboxes, then launch from Campaigns when ready. Subsequences stay draft and inactive until you turn them on.",
      } };
    } catch (e) {
      // Best effort rollback so a failed save leaves no half-built draft.
      for (const ruleId of created.ruleIds) {
        await run(env, `DELETE FROM subsequence_rules WHERE id=? AND org_id=?`, ruleId, orgId).catch(() => {});
      }
      for (const cid of created.campaignIds.slice().reverse()) {
        await run(env, `DELETE FROM campaign_mailboxes WHERE campaign_id=? AND org_id=?`, cid, orgId).catch(() => {});
        await run(env, `DELETE FROM step_variants WHERE campaign_id=? AND org_id=?`, cid, orgId).catch(() => {});
        await run(env, `DELETE FROM campaign_steps WHERE campaign_id=? AND org_id=?`, cid, orgId).catch(() => {});
        await run(env, `DELETE FROM campaigns WHERE id=? AND org_id=?`, cid, orgId).catch(() => {});
      }
      return { error: fail("The draft could not be saved. Nothing was launched or sent.", 500) };
    }
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "playbooks" || !auth || !auth.org_id) return null;
    const method = req.method, orgId = auth.org_id;

    // Smart campaign generator: preview only, creates no campaign.
    if ((seg[2] === "generate" && !seg[3] && method === "POST") ||
        (seg[2] && seg[3] === "generate" && method === "POST" &&
         !["save-draft", "generations"].includes(seg[2]))) {
      const denied = requireWrite(auth);
      if (denied) return denied;
      const body = await bodyJSON(req);
      const playbookId = seg[3] === "generate" ? seg[2] : body.playbook_id;
      let playbook = null;
      if (playbookId) {
        playbook = await findPlaybook(env, orgId, playbookId);
        if (!playbook) return fail("Playbook not found.", 404);
      }
      const input = normalizeGenerateInput(body, playbook);
      const invalid = validateGenerateInput(input);
      if (invalid) return fail(invalid, 400);
      if (input.list_id) {
        const list = await one(env, `SELECT id FROM lists WHERE id=? AND org_id=?`, input.list_id, orgId).catch(() => null);
        if (!list) return fail("Lead list not found.", 404);
      }
      const plan = await generatePlan(env, input, playbook);
      if (playbook && Array.isArray(playbook.subsequence_suggestions) &&
          playbook.subsequence_suggestions.length && playbook.source === "workspace") {
        plan.subsequence_suggestions = normalizeSubsequencePlan(playbook.subsequence_suggestions);
      }
      const suggestion = suggestMailboxes(await loadMailboxes(env, orgId), input.daily_cap);
      const preferred = input.mailbox_ids.filter((id) =>
        suggestion.available_mailboxes.some((m) => String(m.id) === String(id)));
      if (preferred.length) {
        suggestion.mailbox_ids = preferred;
        suggestion.mailboxes = suggestion.available_mailboxes
          .filter((m) => preferred.includes(String(m.id)))
          .map((m) => ({ ...m, reason: "Chosen by you. Health " + m.health_score +
            ", cap " + m.daily_cap + " per day" }));
      }
      plan.mailbox_suggestion = suggestion;
      plan.mailbox_ids = suggestion.mailbox_ids;
      plan.warnings = suggestion.warnings;
      const generationId = uid(), t = nowISO();
      // Store the plan without the mailbox directory to keep rows small.
      const stored = { ...plan, mailbox_suggestion: { ...suggestion, available_mailboxes: undefined } };
      await run(env, `INSERT INTO playbook_generations (id, org_id, playbook_id, campaign_id, input, plan, source, status, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,'preview',?,?)`,
        generationId, orgId, input.playbook_id, null, JSON.stringify(input),
        JSON.stringify(stored), plan.source, t, t).catch(() => {});
      return json({ generation_id: generationId, plan });
    }

    // Explicit save as draft. Also reachable as /generate/save.
    if (method === "POST" && ((seg[2] === "save-draft" && !seg[3]) ||
        (seg[2] === "generate" && seg[3] === "save"))) {
      const denied = requireWrite(auth);
      if (denied) return denied;
      const body = await bodyJSON(req);
      const out = await saveDraft(env, orgId, auth, body);
      return out.error || json(out.result, 201);
    }

    if (seg[2] === "generations") {
      if (method === "GET" && !seg[3]) {
        const rows = await all(env, `SELECT id, playbook_id, campaign_id, source, status, created_at, updated_at
          FROM playbook_generations WHERE org_id=? ORDER BY created_at DESC LIMIT ?`,
          orgId, pageLimit(url, 50, 200)).catch(() => []);
        return json(rows);
      }
      if (method === "GET" && seg[3]) {
        const row = await one(env, `SELECT * FROM playbook_generations WHERE id=? AND org_id=?`,
          seg[3], orgId).catch(() => null);
        if (!row) return fail("Generation not found.", 404);
        return json({ ...row, input: parseJSON(row.input, {}), plan: parseJSON(row.plan, null) });
      }
      return null;
    }

    // Library plus workspace playbooks.
    if (!seg[2] && method === "GET") {
      const custom = await all(env, `SELECT * FROM sales_playbooks WHERE org_id=? ORDER BY created_at DESC`,
        orgId).catch(() => []);
      const playbooks = [
        ...PLAYBOOK_LIBRARY.map((p) => ({ ...p, subsequence_suggestions: subsequenceSuggestions(p) })),
        ...custom.map(hydrate),
      ];
      const category = url.searchParams.get("category");
      return json({ categories: [...new Set(playbooks.map((p) => p.category))],
        tones: PLAYBOOK_TONES,
        playbooks: category ? playbooks.filter((p) => p.category === category) : playbooks });
    }
    if (!seg[2] && method === "POST") {
      const denied = requireWrite(auth);
      if (denied) return denied;
      const body = await bodyJSON(req);
      const fields = playbookFields(body);
      if (!fields.name) return fail("Give the playbook a name.", 400);
      const invalid = validateGenerateInput(
        { ...normalizeGenerateInput(fields, null), goal: fields.goal || fields.name });
      if (invalid) return fail(invalid, 400);
      const id = uid(), t = nowISO();
      await run(env, `INSERT INTO sales_playbooks (id, org_id, name, category, description, goal, audience,
        offer, tone, step_count, send_window_start, send_window_end, timezone, daily_cap, spacing_minutes,
        config, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, orgId, fields.name, fields.category, fields.description, fields.goal, fields.audience,
        fields.offer, fields.tone, fields.step_count, fields.send_window_start, fields.send_window_end,
        fields.timezone, fields.daily_cap, fields.spacing_minutes, JSON.stringify(fields.config),
        auth.user_id || null, t, t);
      if (logActivity) await logActivity(env, orgId, "playbook_created", "playbook", id, fields.name);
      return json(await findPlaybook(env, orgId, id), 201);
    }
    if (seg[2]) {
      const playbook = await findPlaybook(env, orgId, seg[2]);
      if (!playbook) return fail("Playbook not found.", 404);
      if (method === "GET" && !seg[3]) return json(playbook);
      const denied = requireWrite(auth);
      if (denied) return denied;
      if (method === "POST" && seg[3] === "duplicate") {
        const body = await bodyJSON(req);
        const fields = playbookFields({ ...playbook, name: body.name || playbook.name + " copy" }, playbook);
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO sales_playbooks (id, org_id, name, category, description, goal, audience,
          offer, tone, step_count, send_window_start, send_window_end, timezone, daily_cap, spacing_minutes,
          config, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, orgId, fields.name, fields.category, fields.description, fields.goal, fields.audience,
          fields.offer, fields.tone, fields.step_count, fields.send_window_start, fields.send_window_end,
          fields.timezone, fields.daily_cap, fields.spacing_minutes, JSON.stringify(fields.config),
          auth.user_id || null, t, t);
        return json(await findPlaybook(env, orgId, id), 201);
      }
      if (playbook.source === "library") {
        return fail("Library playbooks are read-only. Copy one to your workspace to edit it.", 403);
      }
      if ((method === "PATCH" || method === "PUT") && !seg[3]) {
        const body = await bodyJSON(req);
        const fields = playbookFields(body, playbook);
        if (!fields.name) return fail("Give the playbook a name.", 400);
        const invalid = validateGenerateInput(
          { ...normalizeGenerateInput(fields, null), goal: fields.goal || fields.name });
        if (invalid) return fail(invalid, 400);
        await run(env, `UPDATE sales_playbooks SET name=?, category=?, description=?, goal=?, audience=?,
          offer=?, tone=?, step_count=?, send_window_start=?, send_window_end=?, timezone=?, daily_cap=?,
          spacing_minutes=?, config=?, updated_at=? WHERE id=? AND org_id=?`,
          fields.name, fields.category, fields.description, fields.goal, fields.audience, fields.offer,
          fields.tone, fields.step_count, fields.send_window_start, fields.send_window_end,
          fields.timezone, fields.daily_cap, fields.spacing_minutes, JSON.stringify(fields.config),
          nowISO(), playbook.id, orgId);
        return json(await findPlaybook(env, orgId, playbook.id));
      }
      if (method === "DELETE" && !seg[3]) {
        await run(env, `DELETE FROM sales_playbooks WHERE id=? AND org_id=?`, playbook.id, orgId);
        if (logActivity) await logActivity(env, orgId, "playbook_deleted", "playbook", playbook.id, playbook.name);
        return json({ deleted: true });
      }
    }
    return null;
  }

  const ui = `<script>
window._pbPlaybooks = [];
window._pbPlan = null;
window._pbGenerationId = null;
window._pbLists = [];
window._pbSavedCampaignId = null;
function pbCategoryLabel(c) {
  var labels = { new_market: "New market", re_engagement: "Re-engagement",
    event_follow_up: "Event follow-up", competitor_displacement: "Competitor displacement",
    expansion: "Expansion", webinar: "Webinar", partnerships: "Partnerships", custom: "Custom" };
  return labels[c] || String(c || "Custom").replace(/_/g, " ");
}
function pbToneOptions(selected) {
  return [["direct", "Direct"], ["friendly", "Friendly"], ["consultative", "Consultative"],
    ["bold", "Bold"], ["formal", "Formal"]].map(function (o) {
      return '<option value="' + esc(o[0]) + '"' + (selected === o[0] ? " selected" : "") + ">" + esc(o[1]) + "</option>";
    }).join("");
}
function pbTimezoneOptions(selected) {
  var zones = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
    "America/Toronto", "America/Sao_Paulo", "Europe/London", "Europe/Berlin", "Europe/Paris",
    "Africa/Lagos", "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo",
    "Australia/Sydney", "Pacific/Auckland", "UTC"];
  try {
    var detected = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    if (detected && zones.indexOf(detected) < 0) zones.unshift(detected);
  } catch (e) {}
  if (selected && zones.indexOf(selected) < 0) zones.unshift(selected);
  return zones.map(function (z) {
    return '<option value="' + esc(z) + '"' + (selected === z ? " selected" : "") + ">" + esc(z) + "</option>";
  }).join("");
}
function viewPlaybooks() {
  loading("Playbooks");
  Promise.all([safe(api("/api/playbooks"), { playbooks: [] }), safe(api("/api/lists"), [])]).then(function (r) {
    window._pbPlaybooks = (r[0] && r[0].playbooks) || [];
    window._pbLists = Array.isArray(r[1]) ? r[1] : ((r[1] && r[1].data) || []);
    var cards = window._pbPlaybooks.map(function (p) {
      var mine = p.source !== "library";
      return '<div class="card" style="margin-bottom:0;overflow-wrap:anywhere">'
        + '<div class="row-tight">' + badge(pbCategoryLabel(p.category), "badge-blue")
        + badge(mine ? "Your playbook" : "Library", mine ? "badge-green" : "badge-gray") + "</div>"
        + '<h2 style="margin:10px 0 6px">' + esc(p.name) + "</h2>"
        + '<p class="muted" style="margin:0 0 10px">' + esc(p.description || "") + "</p>"
        + '<p style="margin:0 0 6px"><span class="strong">Goal:</span> ' + esc(p.goal || "Not set") + "</p>"
        + '<p style="margin:0 0 6px"><span class="strong">Audience:</span> ' + esc(p.audience || "Not set") + "</p>"
        + '<p class="muted" style="margin:0 0 12px">' + (p.step_count || 4) + " steps by default, "
        + esc(p.tone || "friendly") + " tone, up to " + (p.daily_cap || 50) + " sends per day, "
        + esc(p.send_window_start || "09:00") + " to " + esc(p.send_window_end || "17:00") + " "
        + esc(p.timezone || "") + "</p>"
        + '<div class="row-tight">'
        + '<button class="btn btn-sm" onclick="pbUsePlaybook(' + q(p.id) + ')">Use in generator</button>'
        + '<button class="btn-ghost btn-sm" onclick="pbViewPlaybook(' + q(p.id) + ')">View structure</button>'
        + (mine
          ? '<button class="btn-ghost btn-sm" onclick="pbEditPlaybook(' + q(p.id) + ')">Edit</button>'
            + '<button class="btn-danger btn-sm" onclick="pbDeletePlaybook(' + q(p.id) + "," + q(p.name) + ')">Delete</button>'
          : '<button class="btn-ghost btn-sm" onclick="pbCopyPlaybook(' + q(p.id) + ')">Copy to my playbooks</button>')
        + "</div></div>";
    }).join("");
    var playbookOptions = '<option value="">No playbook, start from my brief</option>'
      + window._pbPlaybooks.map(function (p) {
          return '<option value="' + esc(p.id) + '">' + esc(p.name) + "</option>";
        }).join("");
    var listOptions = '<option value="">No lead list yet</option>'
      + window._pbLists.map(function (l) {
          return '<option value="' + esc(l.id) + '">' + esc(l.name) + "</option>";
        }).join("");
    shell(head("Playbooks",
      "Proven sales playbooks plus a smart generator that drafts a complete campaign for your review. Saving always creates a draft. Nothing launches or sends on its own.",
      '<button class="btn-ghost" onclick="pbNewPlaybook()">New custom playbook</button>'
      + '<button class="btn" onclick="pbScrollToGenerator()">Smart campaign generator</button>')
      + '<div class="card" id="pb-generator"><h2>Smart campaign generator</h2>'
      + '<p class="muted">Describe the outcome you want. You will preview and edit every step, variant, mailbox and follow-up path before anything is saved.</p>'
      + '<label for="pb-playbook">Playbook</label><select id="pb-playbook" onchange="pbPlaybookPicked()">' + playbookOptions + "</select>"
      + '<label for="pb-name">Campaign name (optional)</label><input id="pb-name" placeholder="Leave blank and we will name it from the playbook and audience">'
      + '<label for="pb-goal">Goal</label><input id="pb-goal" placeholder="Book a first meeting with new accounts">'
      + '<label for="pb-audience">Audience or ideal customer</label><input id="pb-audience" placeholder="Operations leaders at growing companies">'
      + '<label for="pb-offer">Offer</label><input id="pb-offer" placeholder="A short teardown of how similar teams handle this">'
      + '<div class="grid-2" style="margin-bottom:0">'
      + '<div><label for="pb-tone">Tone</label><select id="pb-tone">' + pbToneOptions("friendly") + "</select></div>"
      + '<div><label for="pb-steps">Number of steps</label><input id="pb-steps" type="number" min="1" value="4">'
      + '<p class="help">Choose any number. Longer sequences keep adding proof, insight and question steps before a polite close.</p></div>'
      + '<div><label for="pb-window-start">Sending window starts</label><input id="pb-window-start" type="time" value="09:00"></div>'
      + '<div><label for="pb-window-end">Sending window ends</label><input id="pb-window-end" type="time" value="17:00"></div>'
      + '<div><label for="pb-timezone">Timezone</label><select id="pb-timezone">' + pbTimezoneOptions("America/New_York") + "</select></div>"
      + '<div><label for="pb-cap">Daily cap</label><input id="pb-cap" type="number" min="1" value="50"></div>'
      + '<div><label for="pb-spacing">Spacing between sends (minutes)</label><input id="pb-spacing" type="number" min="0" value="10"></div>'
      + '<div><label for="pb-list">Lead list (optional)</label><select id="pb-list">' + listOptions + "</select></div>"
      + "</div>"
      + '<div class="row" style="margin-top:16px"><button class="btn" id="pb-generate-btn" onclick="pbGenerate()">Generate preview</button>'
      + '<span class="muted">Preview only. No campaign is created yet.</span></div></div>'
      + '<div id="pb-preview"></div>'
      + "<h2>Playbook library</h2>"
      + '<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))">'
      + (cards || '<div class="card"><p class="muted">No playbooks yet. Create a custom playbook to get started.</p></div>')
      + "</div>");
  }).catch(function (e) { failView("Playbooks", e); });
}
function pbScrollToGenerator() {
  var node = el("pb-generator");
  if (node) node.scrollIntoView({ behavior: "smooth", block: "start" });
}
function pbFind(id) {
  return window._pbPlaybooks.filter(function (p) { return String(p.id) === String(id); })[0] || null;
}
function pbFillGenerator(p) {
  if (!p) return;
  el("pb-playbook").value = p.id;
  el("pb-goal").value = p.goal || "";
  el("pb-audience").value = p.audience || "";
  el("pb-offer").value = p.offer || "";
  el("pb-tone").value = p.tone || "friendly";
  el("pb-steps").value = p.step_count || 4;
  el("pb-window-start").value = p.send_window_start || "09:00";
  el("pb-window-end").value = p.send_window_end || "17:00";
  el("pb-timezone").innerHTML = pbTimezoneOptions(p.timezone || "America/New_York");
  el("pb-cap").value = p.daily_cap || 50;
  el("pb-spacing").value = p.spacing_minutes == null ? 10 : p.spacing_minutes;
}
function pbUsePlaybook(id) {
  pbFillGenerator(pbFind(id));
  pbScrollToGenerator();
  toast("Playbook loaded into the generator. Adjust the brief, then generate a preview.", "success");
}
function pbPlaybookPicked() {
  var p = pbFind(val("pb-playbook"));
  if (p) pbFillGenerator(p);
}
function pbViewPlaybook(id) {
  var p = pbFind(id);
  if (!p) return;
  var angleRows = (p.angles || []).map(function (a, i) {
    return "<tr><td>Step " + (i + 1) + "</td><td>" + esc(a) + "</td></tr>";
  });
  var subRows = (p.subsequence_suggestions || []).map(function (s) {
    return "<tr><td><span class=\\"strong\\">" + esc(s.name) + "</span></td><td>"
      + esc(s.trigger_label || "Follow-up path") + "</td><td>"
      + (s.first_wait_days ? "Waits " + s.first_wait_days + " days" : "Starts right away") + "</td></tr>";
  });
  showResult(p.name,
    '<p class="sub">' + esc(p.description || "") + "</p>"
    + '<p><span class="strong">Goal:</span> ' + esc(p.goal || "Not set") + "<br>"
    + '<span class="strong">Audience:</span> ' + esc(p.audience || "Not set") + "<br>"
    + '<span class="strong">Offer:</span> ' + esc(p.offer || "Not set") + "<br>"
    + '<span class="strong">Mailbox guidance:</span> ' + esc(p.mailbox_strategy || "Use your healthiest connected mailboxes.") + "</p>"
    + "<h2>Step structure</h2>"
    + (angleRows.length ? table(["Step", "Angle"], angleRows)
      : '<p class="muted">The generator builds the step angles from your goal, audience and offer.</p>')
    + "<h2>Follow-up paths</h2>"
    + (subRows.length ? table(["Path", "Starts when", "Timing"], subRows)
      : '<p class="muted">Follow-up paths are suggested during generation.</p>')
    + '<div class="row" style="margin-top:16px"><button class="btn" onclick="closeForm();pbUsePlaybook(' + q(p.id) + ')">Use in generator</button></div>');
}
function pbPlaybookForm(p) {
  p = p || {};
  openForm(p.id ? "Edit playbook" : "New custom playbook", [
    { name: "name", label: "Playbook name", value: p.name || "", placeholder: "Q3 partner push" },
    { name: "category", label: "Category", value: p.category || "custom",
      help: "For example new_market, re_engagement, expansion or your own label." },
    { name: "description", label: "Description", type: "textarea", rows: 3, value: p.description || "" },
    { name: "goal", label: "Goal", value: p.goal || "" },
    { name: "audience", label: "Audience or ideal customer", value: p.audience || "" },
    { name: "offer", label: "Offer", value: p.offer || "" },
    { name: "tone", label: "Tone", type: "select", value: p.tone || "friendly",
      options: [["direct", "Direct"], ["friendly", "Friendly"], ["consultative", "Consultative"],
        ["bold", "Bold"], ["formal", "Formal"]] },
    { name: "step_count", label: "Default number of steps", type: "number", value: p.step_count || 4 },
    { name: "daily_cap", label: "Default daily cap", type: "number", value: p.daily_cap || 50 },
    { name: "send_window_start", label: "Sending window starts", value: p.send_window_start || "09:00",
      help: "Use 24 hour time, for example 09:00." },
    { name: "send_window_end", label: "Sending window ends", value: p.send_window_end || "17:00" },
    { name: "timezone", label: "Timezone", value: p.timezone || "America/New_York" },
    { name: "mailbox_strategy", label: "Mailbox guidance", type: "textarea", rows: 2, value: p.mailbox_strategy || "" }
  ], function (d) {
    var path = p.id ? "/api/playbooks/" + encodeURIComponent(p.id) : "/api/playbooks";
    return api(path, { method: p.id ? "PATCH" : "POST", body: d }).then(function () {
      toast(p.id ? "Playbook saved." : "Playbook created.", "success");
    });
  }, p.id ? "Save playbook" : "Create playbook");
}
function pbNewPlaybook() { pbPlaybookForm(null); }
function pbEditPlaybook(id) { pbPlaybookForm(pbFind(id)); }
function pbCopyPlaybook(id) {
  api("/api/playbooks/" + encodeURIComponent(id) + "/duplicate", { method: "POST", body: {} })
    .then(function () { toast("Copied to your playbooks. Edit it any time.", "success"); render(); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function pbDeletePlaybook(id, name) {
  confirmModal("Delete this playbook?",
    name + " will be removed from your workspace. Campaigns already saved from it are not changed.",
    "Delete playbook", function () {
      return api("/api/playbooks/" + encodeURIComponent(id), { method: "DELETE" })
        .then(function () { toast("Playbook deleted.", "success"); render(); });
    });
}

function pbGenerate() {
  var body = {
    playbook_id: val("pb-playbook") || null,
    name: val("pb-name") || null,
    goal: val("pb-goal"), audience: val("pb-audience"), offer: val("pb-offer"),
    tone: val("pb-tone"), step_count: Number(val("pb-steps")) || 4,
    send_window_start: val("pb-window-start") || "09:00",
    send_window_end: val("pb-window-end") || "17:00",
    timezone: val("pb-timezone"), daily_cap: Number(val("pb-cap")) || 50,
    spacing_minutes: Number(val("pb-spacing")) || 0,
    list_id: val("pb-list") || null
  };
  var btn = el("pb-generate-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Generating preview..."; }
  api("/api/playbooks/generate", { method: "POST", body: body }).then(function (r) {
    window._pbPlan = r.plan;
    window._pbGenerationId = r.generation_id;
    window._pbSavedCampaignId = null;
    pbPaintPreview();
    var node = el("pb-preview");
    if (node) node.scrollIntoView({ behavior: "smooth", block: "start" });
    toast("Preview ready. Edit any step, then save as a draft when it reads right.", "success");
  }).catch(function (e) {
    toast(e.message || e, "error");
  }).then(function () {
    var b = el("pb-generate-btn");
    if (b) { b.disabled = false; b.textContent = "Generate preview"; }
  });
}
function pbGatherPlan() {
  var plan = window._pbPlan;
  if (!plan) return null;
  var nameNode = el("pb-plan-name");
  if (nameNode) plan.name = String(nameNode.value || "").trim();
  (plan.steps || []).forEach(function (step, i) {
    var subject = el("pb-step-subject-" + i);
    var body = el("pb-step-body-" + i);
    var delay = el("pb-step-delay-" + i);
    if (subject) step.subject = subject.value;
    if (body) step.body = body.value;
    if (delay) step.delay_days = Number(delay.value) || 0;
    step.variants = step.variants || [];
    var main = step.variants.filter(function (v) { return v.is_main; })[0];
    if (!main) { main = { name: "A", traffic_split: 50, is_main: 1 }; step.variants.unshift(main); }
    main.subject = step.subject;
    main.body = step.body;
    var alt = step.variants.filter(function (v) { return !v.is_main; })[0];
    var altSubject = el("pb-step-variant-subject-" + i);
    var altBody = el("pb-step-variant-body-" + i);
    if (altSubject && altBody && (altSubject.value.trim() || altBody.value.trim())) {
      if (!alt) { alt = { name: "B", traffic_split: 50, is_main: 0 }; step.variants.push(alt); }
      alt.subject = altSubject.value;
      alt.body = altBody.value;
    } else if (alt && altSubject && altBody) {
      step.variants = step.variants.filter(function (v) { return v !== alt; });
      main.traffic_split = 100;
    }
  });
  var mailboxIds = [];
  document.querySelectorAll(".pb-mailbox-check").forEach(function (node) {
    if (node.checked) mailboxIds.push(node.value);
  });
  plan.mailbox_ids = mailboxIds;
  (plan.subsequence_suggestions || []).forEach(function (s, i) {
    var node = el("pb-sub-include-" + i);
    if (node) s.include = !!node.checked;
  });
  return plan;
}
function pbPaintPreview() {
  var plan = window._pbPlan;
  var host = el("pb-preview");
  if (!plan || !host) return;
  var suggestion = plan.mailbox_suggestion || {};
  var suggested = {};
  (suggestion.mailbox_ids || []).forEach(function (id) { suggested[String(id)] = true; });
  var reasons = {};
  (suggestion.mailboxes || []).forEach(function (m) { reasons[String(m.id)] = m.reason || ""; });
  var mailboxRows = (suggestion.available_mailboxes || []).map(function (m) {
    var checked = (plan.mailbox_ids || []).map(String).indexOf(String(m.id)) >= 0 ? " checked" : "";
    return '<div class="check-row"><input class="pb-mailbox-check" type="checkbox" value="' + esc(m.id) + '"' + checked + ">"
      + "<div><label>" + esc(m.email) + "</label>"
      + '<p class="help">' + esc(reasons[String(m.id)] ||
          ("Status " + String(m.status || "connected") + ", health " + (m.health_score == null ? "not scored" : m.health_score)
            + ", cap " + (m.daily_cap == null ? 50 : m.daily_cap) + " per day"))
      + (suggested[String(m.id)] ? " Suggested for this campaign." : "") + "</p></div></div>";
  }).join("");
  var warnings = (plan.warnings || []).map(function (w) {
    return '<div class="notice notice-amber" style="margin-bottom:10px">' + esc(w) + "</div>";
  }).join("");
  var stepCards = (plan.steps || []).map(function (step, i) {
    var alt = (step.variants || []).filter(function (v) { return !v.is_main; })[0] || {};
    return '<div class="card" style="overflow-wrap:anywhere">'
      + '<div class="row" style="justify-content:space-between"><h2 style="margin:0">Step ' + (i + 1) + "</h2>"
      + '<button class="btn-danger btn-sm" onclick="pbRemoveStep(' + i + ')">Remove step</button></div>'
      + '<label for="pb-step-subject-' + i + '">Subject</label>'
      + '<input id="pb-step-subject-' + i + '" value="' + esc(step.subject || "") + '">'
      + '<label for="pb-step-body-' + i + '">Body</label>'
      + '<textarea id="pb-step-body-' + i + '" rows="7">' + esc(step.body || "") + "</textarea>"
      + '<label for="pb-step-delay-' + i + '">Wait before this step (days)</label>'
      + '<input id="pb-step-delay-' + i + '" type="number" min="0" value="' + (step.delay_days || 0) + '"'
      + (i === 0 ? " disabled" : "") + ">"
      + (i === 0 ? '<p class="help">The first step sends when you launch, so it has no wait.</p>' : "")
      + "<h3>Variant B</h3>"
      + '<p class="muted">Half of leads see variant A above and half see variant B, so you can compare replies. Clear both fields to run one version only.</p>'
      + '<label for="pb-step-variant-subject-' + i + '">Variant B subject</label>'
      + '<input id="pb-step-variant-subject-' + i + '" value="' + esc(alt.subject || "") + '">'
      + '<label for="pb-step-variant-body-' + i + '">Variant B body</label>'
      + '<textarea id="pb-step-variant-body-' + i + '" rows="5">' + esc(alt.body || "") + "</textarea>"
      + "</div>";
  }).join("");
  var subRows = (plan.subsequence_suggestions || []).map(function (s, i) {
    var first = (s.steps || [])[0] || {};
    return '<div class="check-row"><input id="pb-sub-include-' + i + '" type="checkbox"'
      + (s.include === false ? "" : " checked") + ">"
      + "<div><label>" + esc(s.name) + "</label>"
      + '<p class="help">Starts when: ' + esc(s.trigger_label || "a matching reply arrives") + ". "
      + (s.first_wait_days ? "Waits " + s.first_wait_days + " days first. " : "Starts right away. ")
      + "First subject: " + esc(first.subject || "") + "</p></div></div>";
  }).join("");
  host.innerHTML = '<div class="card" style="overflow-wrap:anywhere"><h2>Campaign preview</h2>'
    + '<p class="muted">' + (plan.source === "workers_ai"
        ? "Drafted with Workers AI from your brief. Read every step before saving."
        : "Drafted from your brief with the built-in playbook writer. Read every step before saving.")
    + " Personalisation such as first name and company fills in per lead at send time. "
    + "Wording in curly braces with a divider rotates between leads, so the same lead always sees one consistent version.</p>"
    + warnings
    + '<label for="pb-plan-name">Campaign name</label><input id="pb-plan-name" value="' + esc(plan.name || "") + '">'
    + '<p style="margin:12px 0 0"><span class="strong">Schedule:</span> '
    + esc(plan.send_window_start || "09:00") + " to " + esc(plan.send_window_end || "17:00") + " "
    + esc(plan.timezone || "") + ", up to " + (plan.daily_cap || 50) + " per day, "
    + (plan.spacing_minutes || 0) + " minutes between sends.</p>"
    + '<p class="muted">' + esc(plan.mailbox_strategy || "") + "</p>"
    + "<h3>Mailboxes</h3>"
    + (mailboxRows || '<p class="muted">No mailboxes are connected yet. You can still save the draft and assign mailboxes later in Campaigns.</p>')
    + "<h3>Follow-up paths</h3>"
    + '<p class="muted">Checked paths are saved as draft subsequences that stay off until you review and turn them on in Campaign Tools.</p>'
    + (subRows || '<p class="muted">No follow-up paths suggested.</p>')
    + "</div>"
    + stepCards
    + '<div class="card"><div class="row">'
    + '<button class="btn-ghost" onclick="pbAddStep()">Add another step</button>'
    + '<button class="btn" id="pb-save-btn" onclick="pbSaveDraft()">Save as draft campaign</button>'
    + '<span class="muted">Saving creates a draft only. You launch it yourself from Campaigns when ready.</span>'
    + "</div><div id='pb-save-result' style='margin-top:14px'></div></div>";
}
function pbAddStep() {
  var plan = pbGatherPlan();
  if (!plan) return;
  plan.steps.push({ step_order: plan.steps.length + 1, subject: "One more idea for {{company}}",
    body: "{Hi|Hello} {{first_name}},\\n\\nOne more idea for {{company}}. {Worth a short look|Open to it}?\\n\\n{Thanks|Best},",
    delay_days: 4,
    variants: [
      { name: "A", subject: "One more idea for {{company}}",
        body: "{Hi|Hello} {{first_name}},\\n\\nOne more idea for {{company}}. {Worth a short look|Open to it}?\\n\\n{Thanks|Best},",
        traffic_split: 50, is_main: 1 },
      { name: "B", subject: "Quick idea",
        body: "{Hi|Hello} {{first_name}}, happy to send the short version with no call required. {Shall I|Want me to}?\\n\\n{Thanks|Best},",
        traffic_split: 50, is_main: 0 }
    ] });
  window._pbSavedCampaignId = null;
  pbPaintPreview();
}
function pbRemoveStep(index) {
  var plan = pbGatherPlan();
  if (!plan) return;
  if (plan.steps.length <= 1) { toast("A campaign needs at least one step.", "error"); return; }
  plan.steps.splice(index, 1);
  plan.steps.forEach(function (s, i) { s.step_order = i + 1; if (i === 0) s.delay_days = 0; });
  window._pbSavedCampaignId = null;
  pbPaintPreview();
}
function pbSaveDraft() {
  if (window._pbSavedCampaignId) {
    toast("This preview is already saved as a draft. Generate a new preview to save another.", "error");
    return;
  }
  var plan = pbGatherPlan();
  if (!plan) return;
  if (!String(plan.name || "").trim()) { toast("Give the draft campaign a name first.", "error"); return; }
  var btn = el("pb-save-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Saving draft..."; }
  api("/api/playbooks/save-draft", { method: "POST",
    body: { plan: plan, generation_id: window._pbGenerationId, mailbox_ids: plan.mailbox_ids } })
    .then(function (r) {
      window._pbSavedCampaignId = r.campaign_id;
      toast("Draft campaign saved. Nothing has been launched or sent.", "success");
      var host = el("pb-save-result");
      if (host) {
        host.innerHTML = '<div class="notice notice-green" style="overflow-wrap:anywhere">'
          + "<strong>Draft saved:</strong> " + esc(r.name) + " with " + r.steps_created + " steps, "
          + r.variants_created + " variants and " + (r.mailbox_ids || []).length + " mailboxes assigned. "
          + ((r.subsequences_created || []).length
              ? (r.subsequences_created.length + " follow-up paths saved as draft and inactive. ")
              : "")
          + esc(r.note || "") + "</div>"
          + '<div class="row" style="margin-top:12px">'
          + '<button class="btn" onclick="pbOpenDraft(' + q(r.campaign_id) + ')">Open draft sequence</button>'
          + '<button class="btn-ghost" onclick="go(' + q("campaigns") + ')">Go to Campaigns</button></div>';
      }
      var saveBtn = el("pb-save-btn");
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saved as draft"; }
    }).catch(function (e) {
      toast(e.message || e, "error");
      var b = el("pb-save-btn");
      if (b) { b.disabled = false; b.textContent = "Save as draft campaign"; }
    });
}
function pbOpenDraft(id) {
  if (typeof viewSteps === "function") viewSteps(id);
  else go("campaigns");
}
registerSection("playbooks", "Playbooks", viewPlaybooks);
</script>`;

  const openapi = [
    ["GET", "/api/playbooks", "Playbook library plus workspace playbooks"],
    ["POST", "/api/playbooks", "Create a workspace playbook"],
    ["GET", "/api/playbooks/{id}", "One playbook (library or workspace)"],
    ["PATCH", "/api/playbooks/{id}", "Edit a workspace playbook"],
    ["DELETE", "/api/playbooks/{id}", "Delete a workspace playbook"],
    ["POST", "/api/playbooks/{id}/duplicate", "Copy a playbook into the workspace"],
    ["POST", "/api/playbooks/generate", "Generate a smart campaign preview from goal, audience, offer, tone, step count, schedule and daily cap"],
    ["POST", "/api/playbooks/{id}/generate", "Generate a smart campaign preview from a playbook"],
    ["POST", "/api/playbooks/save-draft", "Save an edited preview as a draft campaign with steps, variants, mailboxes and draft subsequences"],
    ["POST", "/api/playbooks/generate/save", "Alias for saving an edited preview as a draft campaign"],
    ["GET", "/api/playbooks/generations", "Recent smart campaign generations"],
    ["GET", "/api/playbooks/generations/{id}", "One generation with its preview plan"],
  ].map(([method, path, summary]) => ({ method, path, summary, tag: "Playbooks" }));

  return { tables, columns, routes, publicRoutes: async () => null,
    cron: async () => {}, queue: async () => false, hooks: {}, ui, openapi,
    _internals: { generatePlan, saveDraft, findPlaybook } };
}
