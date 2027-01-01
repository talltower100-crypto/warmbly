// Warmbly v2 — AI (Workers AI first-class, optional OpenAI key).
// Every function degrades to a built-in fallback and never throws, so the
// product works with no AI binding and no OpenAI credentials at all.
// Network (OpenAI only) goes through opts.fetchFn || fetch.

export const DEFAULT_AI_MODEL = "@cf/ibm-granite/granite-4.0-h-micro";
export const AI_FALLBACK_MODELS = [
  DEFAULT_AI_MODEL,
  "@cf/openai/gpt-oss-20b",
  "@cf/meta/llama-4-scout-17b-16e-instruct",
];

function workersAIText(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (typeof result.response === "string") return result.response;
  if (typeof result.result?.response === "string") return result.result.response;
  const choice = result.choices?.[0];
  if (typeof choice?.message?.content === "string") return choice.message.content;
  if (typeof choice?.text === "string") return choice.text;
  return "";
}

async function tryWorkersAI(env, { system, prompt, maxTokens }, opts) {
  if (!env?.AI || typeof env.AI.run !== "function") return null;
  const primary = opts.model || env.AI_MODEL || DEFAULT_AI_MODEL;
  const models = [...new Set([primary, ...AI_FALLBACK_MODELS])];
  let lastError = null;
  for (const model of models) {
    try {
      const result = await env.AI.run(model, {
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        max_tokens: maxTokens,
      });
      const text = workersAIText(result).trim();
      if (text) return { ok: true, text, provider: "workers_ai", model };
      lastError = new Error(`Empty response from ${model}`);
    } catch (e) {
      lastError = e;
    }
  }
  return { ok: false, text: "", provider: "workers_ai", error: String(lastError?.message || lastError || "Workers AI unavailable") };
}

async function tryOpenAI({ system, prompt, maxTokens }, opts) {
  const fetchFn = opts.fetchFn || fetch;
  const model = opts.openaiModel || "gpt-4o-mini";
  try {
    const res = await fetchFn("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.openaiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        max_tokens: maxTokens,
      }),
    });
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON body */ }
    if (!res.ok) {
      return { ok: false, text: "", provider: "openai", model, error: String(data?.error?.message || `OpenAI request failed (${res.status})`) };
    }
    const text = String(data?.choices?.[0]?.message?.content || "").trim();
    if (!text) return { ok: false, text: "", provider: "openai", model, error: "Empty response from OpenAI" };
    return { ok: true, text, provider: "openai", model };
  } catch (e) {
    return { ok: false, text: "", provider: "openai", model, error: String(e?.message || e) };
  }
}

// One completion. An OpenAI key in opts means the org brought its own key,
// so OpenAI goes first and Workers AI is the fallback; without a key it is
// Workers AI only. Total failure returns ok:false with provider "builtin"
// so callers drop to their built-in content.
export async function aiComplete(env, { system, prompt, maxTokens = 600 } = {}, opts = {}) {
  const req = {
    system: String(system || "You are a helpful assistant."),
    prompt: String(prompt || ""),
    maxTokens: Number.isFinite(Number(maxTokens)) ? Number(maxTokens) : 600,
  };
  try {
    const attempts = opts.openaiKey
      ? [() => tryOpenAI(req, opts), () => tryWorkersAI(env, req, opts)]
      : [() => tryWorkersAI(env, req, opts)];
    let lastError = "No AI provider configured";
    for (const attempt of attempts) {
      const result = await attempt();
      if (result?.ok) return result;
      if (result?.error) lastError = result.error;
    }
    return { ok: false, text: "", provider: "builtin", error: lastError };
  } catch (e) {
    return { ok: false, text: "", provider: "builtin", error: String(e?.message || e) };
  }
}

function extractJSON(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/```(?:json)?/gi, "").trim();
  try { return JSON.parse(cleaned); } catch { /* keep looking */ }
  const starts = [cleaned.indexOf("{"), cleaned.indexOf("[")].filter((i) => i >= 0);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const end = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]"));
  if (end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
}

// Warmup mail reads as ordinary correspondence and never describes itself.
const BANNED_WORDING = [
  /\bwarm[\s-]?up\b/i,
  /\bwarmup\b/i,
  /\btests?\b/i,
  /\btesting\b/i,
  /\bsimulat\w*\b/i,
  /\bautomat\w*\b/i,
  /\bdiagnostic\b/i,
  /\bhypothetical\b/i,
  /\bfictional\b/i,
  /\bgenerated\b/i,
  /\bartificial intelligence\b/i,
  /\bAI\b/,
  /\bbot\b/i,
  /\brobot\b/i,
  /\bfake\b/i,
  /\bdummy\b/i,
  /\bseed (e-?mail|inbox|account)\b/i,
];

export function validateWarmupWording(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return !BANNED_WORDING.some((re) => re.test(text));
}

// Hand-written fallback threads: ordinary correspondence, six turns each,
// alternating writers. Every thread passes validateWarmupWording.
export const BUILTIN_WARMUP_THREADS = [
  {
    subject: "Q3 planning doc",
    turns: [
      "Hi, I finally got through the Q3 planning doc last night. The hiring section looks solid, but I think the timeline for the warehouse move is optimistic. Can we talk through it this week?",
      "Thanks for reading it so closely. I had the same worry about the warehouse dates. Thursday afternoon works for me if it works for you.",
      "Thursday is good. I will bring the vendor quotes so we can compare them against the budget line.",
      "Perfect. The cheaper quote looked fine until I saw the insurance clause, so I am leaning toward the second vendor.",
      "That was my read too. Their references checked out when I called last week.",
      "Great, then Thursday we decide. I will update the doc right after so everyone sees the final dates.",
    ],
  },
  {
    subject: "Lunch next week?",
    turns: [
      "It has been ages since we caught up properly. Are you around for lunch next week? That little place near the station reopened.",
      "I would love that. Tuesday or Wednesday both work for me. I have been meaning to try that place since it reopened.",
      "Wednesday then, around half past twelve? I will book a table since it gets busy.",
      "Booked in my calendar. How is the new role going, by the way? Last we spoke you were still deciding.",
      "Really well, thanks. The team is small but sharp, and the work is more varied than I expected.",
      "That is great to hear. Save the details for Wednesday, I want the full story over lunch.",
    ],
  },
  {
    subject: "Book recommendation",
    turns: [
      "Finished that novel you lent me. The ending genuinely surprised me, which almost never happens anymore.",
      "Right? I sat there for a minute just staring at the last page. The chapter with the lighthouse was my favorite.",
      "Same here. I have already ordered the author's earlier book from the library.",
      "That one is slower but the characters stay with you. Tell me when you start it and we can compare notes.",
      "Will do. I also owe you a recommendation in return. Have you read anything by the historian we talked about?",
      "Not yet, but it is on my list for the holiday. Send me the title again so I order the right one.",
    ],
  },
  {
    subject: "Train times for Friday",
    turns: [
      "Quick check on Friday: are you taking the early train or the one after the school run? I can meet you at the station either way.",
      "The later one, probably. The early train has been packed the last two weeks.",
      "Sensible. I will aim to be there when yours gets in and we can walk over together.",
      "Thanks. The venue is only ten minutes from the station, so we will still be early.",
      "Good, that gives us time for coffee first. There is a decent place right outside the main entrance.",
      "Coffee sounds perfect. See you on the platform Friday morning.",
    ],
  },
  {
    subject: "That soup recipe",
    turns: [
      "I made the soup you described on Sunday and it came out beautifully. The lemon at the end really lifts it.",
      "Glad it worked. Did you use the dried beans or the tinned ones? I find the dried ones hold up better.",
      "Tinned, because I forgot to soak anything. Still good, but I will plan ahead next time.",
      "A pinch of smoked paprika is worth trying too. My neighbor swears by it.",
      "Adding it to the list. We should cook together sometime instead of trading notes by email.",
      "Deal. My kitchen, next month, and I will handle dessert.",
    ],
  },
  {
    subject: "Moving our call",
    turns: [
      "Sorry to shuffle things, but a client call just landed on top of ours tomorrow. Could we move to Friday morning instead?",
      "No problem at all. Friday morning suits me fine. Same time?",
      "Same time works. I will send an updated invite so it is on both calendars.",
      "Thanks. I will have the numbers ready by then, which honestly makes Friday better anyway.",
      "Even better. Anything you need from my side before then?",
      "Just the latest forecast if you have it handy. Otherwise we can go through it together on the call.",
    ],
  },
  {
    subject: "Garden update",
    turns: [
      "The tomatoes finally turned red this week. After that cold spring I had almost given up on them.",
      "Wonderful. Ours are still stubbornly green, but the courgettes are taking over the whole bed.",
      "Courgettes always do. I will swap you a bag of tomatoes for a couple once ours ripen fully.",
      "You have a deal. Are you still thinking about putting in a small greenhouse this autumn?",
      "Yes, if the budget stretches. The secondhand ones go quickly, so I keep checking the listings.",
      "I will keep an eye out too and send anything decent your way.",
    ],
  },
  {
    subject: "Conference notes",
    turns: [
      "Back from the conference and my notebook is full. The session on pricing was worth the trip on its own.",
      "I heard that speaker was excellent. Did they share the slides afterwards?",
      "They did, I will forward them once I have sorted my notes. The part on annual plans was especially practical.",
      "Much appreciated. We are revisiting our own pricing next month, so the timing is perfect.",
      "Then we should sit down with the slides together. Half an hour next week?",
      "Yes please. Tuesday after the team standup works well for me.",
    ],
  },
];

function pickBuiltinThread(topic, persona) {
  const seedText = `${topic || ""}|${persona || ""}`;
  if (seedText.trim() !== "|") {
    let hash = 0;
    for (let i = 0; i < seedText.length; i++) hash = (hash * 31 + seedText.charCodeAt(i)) >>> 0;
    return BUILTIN_WARMUP_THREADS[hash % BUILTIN_WARMUP_THREADS.length];
  }
  return BUILTIN_WARMUP_THREADS[Math.floor(Math.random() * BUILTIN_WARMUP_THREADS.length)];
}

// A six-turn ordinary email thread. AI output is validated hard; anything
// off-spec falls back to the hand-written library.
export async function generateWarmupConversation(env, { topic, persona } = {}, opts = {}) {
  const result = await aiComplete(env, {
    system:
      "You write short, natural email threads between two colleagues or friends. " +
      "Reply with JSON only, no commentary.",
    prompt:
      `Write an ordinary email thread${topic ? ` about ${topic}` : ""}` +
      `${persona ? `, with one writer being ${persona}` : ""}. ` +
      'Return JSON exactly like {"subject": "...", "turns": ["...", "...", "...", "...", "...", "..."]} ' +
      "with exactly six turns alternating between the two writers. Each turn is one to three sentences. " +
      "It should read as everyday correspondence about real plans, work, or life.",
    maxTokens: 700,
  }, opts);

  if (result.ok) {
    const parsed = extractJSON(result.text);
    const subject = typeof parsed?.subject === "string" ? parsed.subject.trim() : "";
    const turns = Array.isArray(parsed?.turns)
      ? parsed.turns.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim())
      : [];
    if (
      subject &&
      turns.length >= 6 &&
      validateWarmupWording(subject) &&
      turns.slice(0, 6).every((t) => validateWarmupWording(t))
    ) {
      return { subject, turns: turns.slice(0, 6), provider: result.provider };
    }
  }

  const thread = pickBuiltinThread(topic, persona);
  return { subject: thread.subject, turns: [...thread.turns], provider: "builtin" };
}

const BOUNCE_PATTERNS = [
  /mailer-daemon/i,
  /postmaster@/i,
  /delivery status notification/i,
  /undeliverable/i,
  /delivery (has )?failed/i,
  /could not be delivered/i,
  /message not delivered/i,
  /address (not found|rejected|unknown)/i,
  /mailbox (is )?full/i,
  /user unknown/i,
  /\b550[ -]/,
  /permanent failure/i,
];
const OOO_PATTERNS = [
  /out of (the )?office/i,
  /on (annual )?leave/i,
  /on vacation/i,
  /away from (my|the) (desk|office|email)/i,
  /limited access to (my )?email/i,
  /will return on/i,
  /returning on/i,
  /back in the office/i,
  /currently away/i,
];
const UNSUBSCRIBE_PATTERNS = [
  /unsubscribe/i,
  /remove me/i,
  /opt[ -]?out/i,
  /stop emailing/i,
  /take me off/i,
  /do not (email|contact) me/i,
];
const NOT_INTERESTED_PATTERNS = [
  /not interested/i,
  /no thanks/i,
  /not a (good )?fit/i,
  /already (have|using|covered)/i,
  /too expensive/i,
  /no budget/i,
  /please pass/i,
  /not (right now|at this time)/i,
];
const INTERESTED_PATTERNS = [
  /\binterested\b/i,
  /tell me more/i,
  /send (me )?(more )?(details|info|pricing)/i,
  /book a (call|meeting|demo)/i,
  /let'?s (talk|chat|meet)/i,
  /sounds good/i,
  /how much (does|is|would)/i,
  /schedule/i,
  /set up a (call|meeting|demo)/i,
];

const CLASSIFICATIONS = ["interested", "not_interested", "out_of_office", "bounce", "unsubscribe", "unclassified"];

// Classify a campaign reply. Deterministic rules handle bounce / out of
// office / unsubscribe; interested vs not goes to AI with a keyword fallback.
export async function classifyReply(env, { subject, body } = {}, opts = {}) {
  const text = `${subject || ""}\n${body || ""}`;
  if (BOUNCE_PATTERNS.some((re) => re.test(text))) {
    return { classification: "bounce", confidence: 0.95, provider: "builtin" };
  }
  if (OOO_PATTERNS.some((re) => re.test(text))) {
    return { classification: "out_of_office", confidence: 0.9, provider: "builtin" };
  }
  if (UNSUBSCRIBE_PATTERNS.some((re) => re.test(text))) {
    return { classification: "unsubscribe", confidence: 0.9, provider: "builtin" };
  }

  const result = await aiComplete(env, {
    system: "You classify replies to outreach emails. Answer with one word only.",
    prompt:
      "Classify this reply as exactly one of: interested, not_interested, unclassified.\n\n" +
      `Subject: ${subject || ""}\n\n${String(body || "").slice(0, 2000)}`,
    maxTokens: 20,
  }, opts);

  if (result.ok) {
    const word = result.text.toLowerCase().match(/not_interested|interested|unclassified|out_of_office|bounce|unsubscribe/);
    if (word && CLASSIFICATIONS.includes(word[0])) {
      return { classification: word[0], confidence: 0.8, provider: result.provider };
    }
  }

  if (NOT_INTERESTED_PATTERNS.some((re) => re.test(text))) {
    return { classification: "not_interested", confidence: 0.7, provider: "builtin" };
  }
  if (INTERESTED_PATTERNS.some((re) => re.test(text))) {
    return { classification: "interested", confidence: 0.7, provider: "builtin" };
  }
  return { classification: "unclassified", confidence: 0.3, provider: "builtin" };
}

const STEP_DELAYS = [0, 3, 7, 14, 21, 30, 45, 60, 75, 90];

function builtinSequence({ product, audience, goal, steps }) {
  const what = product || "our platform";
  const who = audience || "teams like yours";
  const aim = goal || "a short intro call";
  const templates = [
    {
      subject: "Quick idea for {{company}}",
      body: `Hi {{first_name}},\n\nI work with ${who} on getting more from ${what}. Most tell us the manual follow-up is where things slip.\n\nOpen to ${aim} this week to see if it fits {{company}}?`,
    },
    {
      subject: "Re: Quick idea for {{company}}",
      body: `Hi {{first_name}},\n\nFloating this back up. Happy to share a two-minute overview of how ${what} works in practice, no long pitch.\n\nWorth a look?`,
    },
    {
      subject: "Should I close the loop?",
      body: `Hi {{first_name}},\n\nI do not want to keep landing in your inbox if the timing is wrong. If ${what} is not a priority right now, just say the word and I will close the loop.\n\nIf it is, ${aim} is all I am asking for.`,
    },
    {
      subject: "One last thought, {{first_name}}",
      body: `Hi {{first_name}},\n\nLast note from me. Teams similar to {{company}} usually start small, prove it on one workflow, then expand.\n\nIf that sounds useful, I can send the details over.`,
    },
  ];
  return Array.from({ length: steps }, (_, i) => ({
    ...templates[i % templates.length],
    delay_days: STEP_DELAYS[i] ?? STEP_DELAYS[STEP_DELAYS.length - 1],
  }));
}

// Multi-step outreach sequence with {{first_name}} / {{company}} placeholders.
export async function generateSequence(env, { product, audience, goal, steps = 3 } = {}, opts = {}) {
  const count = Math.min(10, Math.max(1, parseInt(steps, 10) || 3));
  const result = await aiComplete(env, {
    system: "You write concise, human cold outreach email sequences. Reply with JSON only.",
    prompt:
      `Write a ${count}-step outreach sequence for ${product || "our product"}, ` +
      `aimed at ${audience || "prospective customers"}, with the goal of ${goal || "booking a short call"}. ` +
      'Return JSON exactly like {"steps": [{"subject": "...", "body": "...", "delay_days": 0}]}. ' +
      "Use {{first_name}} and {{company}} placeholders. Keep each body under 90 words, plain text, no hype.",
    maxTokens: 1200,
  }, opts);

  if (result.ok) {
    const parsed = extractJSON(result.text);
    const rawSteps = Array.isArray(parsed) ? parsed : parsed?.steps;
    if (Array.isArray(rawSteps)) {
      const cleaned = rawSteps
        .filter((s) => s && typeof s.subject === "string" && typeof s.body === "string" && s.subject.trim() && s.body.trim())
        .slice(0, count)
        .map((s, i) => {
          let body = s.body.trim();
          if (!body.includes("{{first_name}}")) body = `Hi {{first_name}},\n\n${body}`;
          const delay = Number(s.delay_days);
          return {
            subject: s.subject.trim(),
            body,
            delay_days: Number.isFinite(delay) && delay >= 0 ? Math.round(delay) : (STEP_DELAYS[i] ?? 0),
          };
        });
      if (cleaned.length === count) return { steps: cleaned, provider: result.provider };
    }
  }

  return { steps: builtinSequence({ product, audience, goal, steps: count }), provider: "builtin" };
}

function builtinSubjectLines(context, count) {
  const topic = String(context || "").trim();
  const lines = topic
    ? [
        `Quick question on ${topic}`,
        `${topic}: worth a look?`,
        `Idea for {{company}} on ${topic}`,
        `{{first_name}}, thoughts on ${topic}?`,
        `Two minutes on ${topic}`,
        `How teams handle ${topic}`,
        `${topic} without the busywork`,
        `Re: ${topic}`,
        `A simpler take on ${topic}`,
        `Before your next ${topic} push`,
        `{{company}} + ${topic}`,
        `One idea, {{first_name}}`,
      ]
    : [
        "Quick question, {{first_name}}",
        "Idea for {{company}}",
        "Worth a look?",
        "Two minutes this week?",
        "How similar teams handle this",
        "Re: my last note",
        "A simpler way to do this",
        "Before your next push",
        "{{company}} + us",
        "One idea, {{first_name}}",
        "Open to a short intro?",
        "Should I close the loop?",
      ];
  return lines.slice(0, count);
}

// Subject line ideas for a campaign context, topped up from built-ins.
export async function suggestSubjectLines(env, { context, count = 8 } = {}, opts = {}) {
  const wanted = Math.min(20, Math.max(1, parseInt(count, 10) || 8));
  const result = await aiComplete(env, {
    system: "You write short, specific email subject lines. Reply with JSON only.",
    prompt:
      `Suggest ${wanted} email subject lines for this context: ${context || "a cold outreach campaign"}. ` +
      'Return a JSON array of strings, each under 60 characters. {{first_name}} and {{company}} placeholders are welcome.',
    maxTokens: 400,
  }, opts);

  if (result.ok) {
    const parsed = extractJSON(result.text);
    let lines = [];
    if (Array.isArray(parsed)) {
      lines = parsed.filter((s) => typeof s === "string");
    } else if (Array.isArray(parsed?.subjects)) {
      lines = parsed.subjects.filter((s) => typeof s === "string");
    } else {
      lines = result.text.split("\n");
    }
    const cleaned = [...new Set(
      lines
        .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").replace(/^["']|["']$/g, "").trim())
        .filter((s) => s.length >= 3 && s.length <= 90),
    )];
    if (cleaned.length) {
      const subjects = cleaned.slice(0, wanted);
      for (const extra of builtinSubjectLines(context, wanted)) {
        if (subjects.length >= wanted) break;
        if (!subjects.includes(extra)) subjects.push(extra);
      }
      return { subjects, provider: result.provider };
    }
  }

  return { subjects: builtinSubjectLines(context, wanted), provider: "builtin" };
}
