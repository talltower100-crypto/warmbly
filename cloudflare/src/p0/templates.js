// S36 — Template / prompt libraries, in-app checkers, signature builder.
// Seeded sequence templates by use case + a prompt library ship in code
// (read-only, id prefix "seed:"); workspaces save their own alongside.
// DNS checks go through DNS-over-HTTPS with an injectable resolver
// (deps.dnsFetch) so tests run on fixtures. Nothing here sends email.
import { requireWrite, pageLimit } from "./shared.js";
import { dnsQuery, parseTxt, parseSpf, parseDmarc, parseDkim, DKIM_SELECTORS, stripDot } from "./deliverability.js";

const parseJSON = (s, d) => { try { const v = JSON.parse(s || ""); return v == null ? d : v; } catch { return d; } };
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- seeded sequence templates ----------
const step = (subject, body, delay_days) => ({ subject, body, delay_days });
export const SEQUENCE_TEMPLATES = [
  { id: "seed:saas-demo", use_case: "saas", name: "SaaS demo booking (3 steps)",
    description: "Problem-led opener, proof bump, soft close for software teams.",
    steps: [
      step("Quick idea for {{company}}", "Hi {{first_name}},\n\nNoticed {{company}} is growing the team. Teams like yours usually lose hours each week to manual follow-up.\n\nWe help similar teams book more meetings without adding headcount. Worth a 15-minute look at how it would work for {{company}}?\n\nThanks,\n{{sender_name}}", 0),
      step("Re: Quick idea for {{company}}", "Hi {{first_name}}, floating this back up. Happy to share a short example from a team your size if useful. Open to it?", 3),
      step("Should I close the loop?", "Hi {{first_name}}, I will close the loop here. If pipeline becomes a priority next quarter, reply and I will send the details over.", 4),
    ] },
  { id: "seed:agency-clients", use_case: "agency", name: "Agency client acquisition (4 steps)",
    description: "For agencies selling lead generation or marketing services.",
    steps: [
      step("New clients for {{company}}", "Hi {{first_name}},\n\nWe help agencies add qualified client conversations each month without relying on referrals. One recent partner booked 11 calls in their first month.\n\nWant me to map out what that could look like for {{company}}?", 0),
      step("A quick example", "Hi {{first_name}}, here is the short version: targeted list, plain-text sequences, replies routed straight to your team. Worth a brief call this week?", 3),
      step("Re: New clients for {{company}}", "Hi {{first_name}}, still open to a quick look? I can share the exact sequence we would run for your niche.", 4),
      step("Last note from me", "Hi {{first_name}}, last note from me. Reply \"send\" and I will share the playbook, no call required.", 5),
    ] },
  { id: "seed:recruiting", use_case: "recruiting", name: "Candidate outreach (3 steps)",
    description: "Respectful role pitch for passive candidates.",
    steps: [
      step("{{title}} role that fits your background", "Hi {{first_name}},\n\nYour work at {{company}} stood out. We are hiring for a role where that experience maps directly, with real scope to lead.\n\nOpen to a short, no-pressure conversation?", 0),
      step("Re: role that fits your background", "Hi {{first_name}}, happy to send the role brief first so you can judge it on paper. Shall I?", 4),
      step("Closing the loop", "Hi {{first_name}}, I will leave it here. If timing changes, my door is open.", 5),
    ] },
  { id: "seed:events", use_case: "events", name: "Event invitation (3 steps)",
    description: "Invite, reminder with agenda, last seats.",
    steps: [
      step("Invitation: join us in person", "Hi {{first_name}},\n\nWe are hosting a small session for leaders at companies like {{company}} on what is working in outbound right now. Seats are limited so the discussion stays useful.\n\nWant me to hold you a seat?", 0),
      step("Agenda inside", "Hi {{first_name}}, quick agenda: two short talks, a live teardown, and time to compare notes with peers. Shall I save your place?", 4),
      step("Last few seats", "Hi {{first_name}}, last few seats left. Reply and I will confirm yours today.", 3),
    ] },
  { id: "seed:partnerships", use_case: "partnerships", name: "Partnership outreach (3 steps)",
    description: "Co-marketing and integration partner pitches.",
    steps: [
      step("Partner idea for {{company}}", "Hi {{first_name}},\n\nOur customers keep asking for what {{company}} does, and I suspect yours ask for us too. A joint session or integration could serve both sides.\n\nOpen to exploring it?", 0),
      step("Re: Partner idea for {{company}}", "Hi {{first_name}}, I drafted a one-page outline of what a first joint step could look like. Want me to send it?", 4),
      step("Worth a look?", "Hi {{first_name}}, final nudge. If partnerships sit with someone else, a pointer would mean a lot.", 5),
    ] },
  { id: "seed:reactivation", use_case: "reactivation", name: "Dormant lead reactivation (3 steps)",
    description: "Win back old leads and past conversations.",
    steps: [
      step("Still on your radar?", "Hi {{first_name}},\n\nWe spoke a while back about helping {{company}}. A lot has changed since, including pricing that is friendlier for teams your size.\n\nWorth another look?", 0),
      step("What changed", "Hi {{first_name}}, the short version: faster setup, better reporting, and support that answers in minutes. Happy to show you in 15 minutes.", 4),
      step("Should I archive this?", "Hi {{first_name}}, should I archive your file, or keep it open for next quarter?", 5),
    ] },
  { id: "seed:local-services", use_case: "local", name: "Local services (3 steps)",
    description: "For local businesses selling to nearby companies.",
    steps: [
      step("Helping {{company}} nearby", "Hi {{first_name}},\n\nWe work with a few businesses near {{company}} and help them stay booked without discounting. Happy to share what is working locally.\n\nOpen to a quick chat?", 0),
      step("Re: Helping {{company}} nearby", "Hi {{first_name}}, I can stop by or keep it to a short call, whichever is easier.", 3),
      step("Last try", "Hi {{first_name}}, last try from me. Reply any time and I will send the details.", 5),
    ] },
  { id: "seed:breakup", use_case: "follow_up", name: "Polite breakup (2 steps)",
    description: "Short closing sequence for unresponsive threads.",
    steps: [
      step("Permission to close?", "Hi {{first_name}}, I have not heard back, so I will assume timing is off. Reply \"later\" and I will check in next quarter instead.", 0),
      step("Closing your file", "Hi {{first_name}}, closing your file for now. If priorities shift, one reply reopens it.", 4),
    ] },
];

export const PROMPT_TEMPLATES = [
  { id: "seed:prompt-icebreaker", use_case: "personalization", name: "Icebreaker from company news",
    description: "Turn a recent company signal into a one-line opener.",
    prompt: "Write a one-sentence opener for {{first_name}} at {{company}} based on this signal: {{signal}}. Keep it specific, warm, and under 25 words. Do not mention AI or scraping." },
  { id: "seed:prompt-pain", use_case: "copywriting", name: "Pain-point first email",
    description: "Draft a plain-text first email around one pain point.",
    prompt: "Draft a plain-text cold email to a {{title}} at {{company}}. Lead with this pain: {{pain}}. One proof point, one soft call to action, under 90 words, no hype words." },
  { id: "seed:prompt-bump", use_case: "copywriting", name: "Bump email variants",
    description: "Three short follow-ups that add value instead of nagging.",
    prompt: "Write three bump emails under 40 words each for this thread. Each adds one new useful detail. Vary the angle: proof, resource, question.\n\nThread: {{thread}}" },
  { id: "seed:prompt-objection", use_case: "replies", name: "Objection reply draft",
    description: "Calm reply to a price or timing objection.",
    prompt: "Draft a reply to this objection: {{objection}}. Acknowledge it, reframe around outcome, offer a smaller next step. Under 70 words, no pressure." },
  { id: "seed:prompt-subjects", use_case: "copywriting", name: "Subject line set",
    description: "Ten short, honest subject lines.",
    prompt: "Write ten subject lines under five words for an email about {{topic}} to {{title}}s. Plain, specific, no clickbait, no emoji." },
  { id: "seed:prompt-research", use_case: "research", name: "Account research brief",
    description: "Summarize what matters before outreach.",
    prompt: "Summarize {{company}} for outbound: what they sell, who buys, likely priorities this year, and two angles worth testing. Flag anything uncertain." },
];

// ---------- spam-word / content checker (pure) ----------
export const SPAM_PHRASES = [
  "free money", "act now", "limited time", "buy now", "click here", "guaranteed",
  "risk free", "risk-free", "no obligation", "winner", "you have won", "cash bonus",
  "double your", "earn extra", "work from home", "make money fast", "100% free",
  "urgent", "congratulations", "dear friend", "this is not spam", "miracle",
  "best price", "lowest price", "special promotion", "exclusive deal", "once in a lifetime",
  "order now", "apply now", "call now", "don't delete", "important information regarding",
  "credit card", "no credit check", "pre-approved", "viagra", "weight loss", "crypto investment",
];
export function spamCheck(subject, body) {
  const subj = String(subject || ""), text = String(body || "");
  const hay = (subj + "\n" + text).toLowerCase();
  const findings = [];
  let score = 0;
  const hits = SPAM_PHRASES.filter((p) => hay.includes(p));
  if (hits.length) {
    score += Math.min(40, hits.length * 8);
    findings.push({ rule: "spam_phrases", severity: hits.length > 2 ? "high" : "medium",
      detail: "Spam-associated phrases found: " + hits.join(", ") + "." });
  }
  const letters = text.replace(/[^A-Za-z]/g, "");
  const capsRatio = letters.length ? (text.replace(/[^A-Z]/g, "").length / letters.length) : 0;
  if (capsRatio > 0.3 && letters.length > 40) {
    score += 15;
    findings.push({ rule: "shouting", severity: "medium",
      detail: Math.round(capsRatio * 100) + "% of letters are capitalised. Sentence case reads as a person, not a blast." });
  }
  const excl = (subj + text).split("!").length - 1;
  if (excl > 2) {
    score += Math.min(12, excl * 3);
    findings.push({ rule: "exclamation", severity: "low", detail: excl + " exclamation marks. One at most is plenty." });
  }
  const links = (text.match(/https?:\/\//gi) || []).length;
  const words = text.split(/\s+/).filter(Boolean).length;
  if (links > 2) {
    score += Math.min(15, (links - 2) * 5);
    findings.push({ rule: "link_density", severity: "medium", detail: links + " links in one email. Cold email works best with zero or one." });
  }
  if (words > 0 && words < 25) {
    score += 5;
    findings.push({ rule: "too_short", severity: "low", detail: "Only " + words + " words. Very short mail can look like a template blast." });
  }
  if (words > 220) {
    score += 8;
    findings.push({ rule: "too_long", severity: "low", detail: words + " words. Aim for under 125 in a first email." });
  }
  if (/\$\s?\d/.test(text) && /free|save|discount/i.test(text)) {
    score += 8;
    findings.push({ rule: "money_offer", severity: "medium", detail: "Money amounts combined with discount language trip filters." });
  }
  if (!/\{\{\s*first_name\s*\}\}|hi [A-Z]|hello [A-Z]/i.test(text) && words > 0) {
    score += 5;
    findings.push({ rule: "no_greeting", severity: "low", detail: "No personal greeting found. A first name helps it read as one-to-one." });
  }
  if (subj.length > 60) {
    score += 5;
    findings.push({ rule: "long_subject", severity: "low", detail: "Subject is " + subj.length + " characters. Under 50 survives mobile inboxes." });
  }
  if (/^(re|fwd):/i.test(subj.trim())) {
    score += 10;
    findings.push({ rule: "fake_thread", severity: "high", detail: "Subject pretends to be a reply or forward. Filters and readers both punish this." });
  }
  score = Math.min(100, score);
  const grade = score < 15 ? "clean" : score < 35 ? "mostly_clean" : score < 60 ? "risky" : "likely_filtered";
  return { score, grade, findings, words, links,
    note: "A content check only. Authentication, list quality and sending history matter more." };
}

// ---------- SPF / DKIM / DMARC checker (DoH, injectable) ----------
export async function checkDomainAuth(domain, dnsFn, selectors) {
  const host = stripDot(String(domain || "").trim().replace(/^https?:\/\//, "").split("/")[0].split("@").pop());
  if (!host || !host.includes(".")) return { domain: host, error: "Provide a domain such as example.com." };
  const dns = dnsFn || ((name, type) => dnsQuery(name, type, null));
  const [txt, dmarcTxt, mx] = await Promise.all([
    dns(host, "TXT"), dns("_dmarc." + host, "TXT"), dns(host, "MX"),
  ]);
  const spf = parseSpf(parseTxt(txt.answers));
  const dmarc = parseDmarc(parseTxt(dmarcTxt.answers));
  const tried = (Array.isArray(selectors) && selectors.length ? selectors : DKIM_SELECTORS).slice(0, 20);
  let dkim = { present: false, valid: false, selector: null, issues: ["No DKIM record found for common selectors"] };
  const found = [];
  for (const sel of tried) {
    const res = await dns(sel + "._domainkey." + host, "TXT");
    const parsed = parseDkim(parseTxt(res.answers), sel);
    if (parsed.present) { found.push(parsed); if (!dkim.present) dkim = parsed; }
  }
  const checks = [
    { name: "SPF", pass: !!spf.valid, detail: spf.present ? (spf.issues.join(" ") || "SPF record looks healthy.") : "No SPF record. Add one listing every service that sends for this domain." },
    { name: "DKIM", pass: !!dkim.valid, detail: dkim.present
      ? "Selector " + dkim.selector + " found" + (dkim.issues.length ? ": " + dkim.issues.join(" ") : " and looks healthy.")
      : "No DKIM key found for common selectors. Enable DKIM signing with your mailbox provider and publish the key." },
    { name: "DMARC", pass: !!dmarc.valid, detail: dmarc.present ? (dmarc.issues.join(" ") || "DMARC is enforcing at p=" + dmarc.policy + ".") : "No DMARC record. Start with p=none and a report address, then tighten." },
    { name: "MX", pass: (mx.answers || []).length > 0, detail: (mx.answers || []).length
      ? (mx.answers.length + " MX record(s) receive mail for this domain.")
      : "No MX records. Replies to this domain have nowhere to land." },
  ];
  const passed = checks.filter((c) => c.pass).length;
  return { domain: host, score: Math.round((passed / checks.length) * 100), checks,
    spf, dmarc, dkim, dkim_selectors_found: found.map((f) => f.selector),
    mx: mx.answers || [], checked_at: new Date().toISOString() };
}

// ---------- signature builder (pure) ----------
export function buildSignature(fields = {}, style = "simple") {
  const f = {
    name: String(fields.name || "").trim(), title: String(fields.title || "").trim(),
    company: String(fields.company || "").trim(), email: String(fields.email || "").trim(),
    phone: String(fields.phone || "").trim(), website: String(fields.website || "").trim(),
    booking_url: String(fields.booking_url || "").trim(), tagline: String(fields.tagline || "").trim(),
  };
  const roleLine = [f.title, f.company].filter(Boolean).join(" at ");
  const contactBits = [f.email, f.phone, f.website].filter(Boolean);
  const textLines = ["Best,", f.name, roleLine, contactBits.join(" | ")].filter(Boolean);
  if (f.booking_url) textLines.push("Book a time: " + f.booking_url);
  if (f.tagline) textLines.push(f.tagline);
  const accent = style === "branded" ? "#ea580c" : "#334155";
  const htmlParts = ['<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1e293b;line-height:1.5">'];
  htmlParts.push("<div>Best,</div>");
  if (f.name) htmlParts.push('<div style="font-weight:bold;color:' + accent + '">' + escHtml(f.name) + "</div>");
  if (roleLine) htmlParts.push("<div>" + escHtml(roleLine) + "</div>");
  if (contactBits.length) {
    htmlParts.push("<div>" + contactBits.map((c) =>
      c.includes("@") ? '<a href="mailto:' + escHtml(c) + '" style="color:' + accent + '">' + escHtml(c) + "</a>"
        : /^https?:\/\//.test(c) || c.includes(".") ? '<a href="' + escHtml(/^https?:\/\//.test(c) ? c : "https://" + c) + '" style="color:' + accent + '">' + escHtml(c) + "</a>"
        : escHtml(c)).join(" | ") + "</div>");
  }
  if (f.booking_url) htmlParts.push('<div><a href="' + escHtml(f.booking_url) + '" style="color:' + accent + '">Book a time</a></div>');
  if (f.tagline) htmlParts.push('<div style="color:#64748b">' + escHtml(f.tagline) + "</div>");
  htmlParts.push("</div>");
  return { fields: f, style, text: textLines.join("\n"), html: htmlParts.join("") };
}

export function createTemplates(deps) {
  const { all, one, run, uid, nowISO, json, fail, bodyJSON, logActivity } = deps;
  const dns = (name, type) => dnsQuery(name, type, deps.dnsFetch || null);

  const hydrate = (row) => row ? { ...row, steps: parseJSON(row.steps, []),
    prompt: row.prompt || null, source: row.org_id ? "workspace" : "library" } : null;
  async function findTemplate(env, orgId, id) {
    const seed = SEQUENCE_TEMPLATES.find((t) => t.id === id) || PROMPT_TEMPLATES.find((t) => t.id === id);
    if (seed) return { ...seed, kind: seed.steps ? "sequence" : "prompt", source: "library", org_id: null };
    const row = await one(env, `SELECT * FROM content_templates WHERE id=? AND org_id=?`, id, orgId).catch(() => null);
    return hydrate(row);
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api" || seg[1] !== "templates" || !auth) return null;
    const method = req.method, orgId = auth.org_id;
    const write = () => requireWrite(auth);

    // Checkers
    if (seg[2] === "checkers" && seg[3] === "dns" && method === "POST") {
      const d = await bodyJSON(req);
      const out = await checkDomainAuth(d.domain, dns, d.selectors);
      return out.error ? fail(out.error) : json(out);
    }
    if (seg[2] === "checkers" && seg[3] === "spam" && method === "POST") {
      const d = await bodyJSON(req);
      if (!d.subject && !d.body) return fail("Provide a subject, a body, or both to check.");
      return json(spamCheck(d.subject, d.body));
    }

    // Signatures
    if (seg[2] === "signatures") {
      if (method === "POST" && seg[3] === "preview") {
        const d = await bodyJSON(req);
        return json(buildSignature(d.fields || d, d.style));
      }
      if (method === "GET" && !seg[3]) {
        return json(await all(env, `SELECT * FROM email_signatures WHERE org_id=? ORDER BY created_at DESC LIMIT ?`,
          orgId, pageLimit(url, 100, 500)));
      }
      if (method === "POST" && !seg[3]) {
        const w = write(); if (w) return w;
        const d = await bodyJSON(req);
        if (!d.name && !(d.fields && d.fields.name)) return fail("Give the signature a name.");
        const built = buildSignature(d.fields || d, d.style);
        const id = uid();
        await run(env, `INSERT INTO email_signatures (id, org_id, name, style, fields, html, text, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, id, orgId, d.name || built.fields.name, built.style,
          JSON.stringify(built.fields), built.html, built.text, nowISO(), nowISO());
        return json(await one(env, `SELECT * FROM email_signatures WHERE id=?`, id), 201);
      }
      if (seg[3]) {
        const row = await one(env, `SELECT * FROM email_signatures WHERE id=? AND org_id=?`, seg[3], orgId);
        if (!row) return fail("Signature not found", 404);
        if (method === "GET") return json({ ...row, fields: parseJSON(row.fields, {}) });
        const w = write(); if (w) return w;
        if (method === "POST" && seg[4] === "apply") {
          const d = await bodyJSON(req);
          if (!d.mailbox_id) return fail("Choose a mailbox to apply this signature to.");
          const r = await run(env, `UPDATE mailboxes SET signature_html=?, signature_text=?, updated_at=? WHERE id=? AND org_id=?`,
            row.html, row.text, nowISO(), d.mailbox_id, orgId);
          if (!(r.meta && r.meta.changes)) return fail("Mailbox not found", 404);
          await logActivity(env, orgId, "signature_applied", "mailbox", d.mailbox_id, row.name);
          return json({ applied: true, mailbox_id: d.mailbox_id, signature_id: row.id });
        }
        if (method === "PATCH" || method === "PUT") {
          const d = await bodyJSON(req);
          const built = buildSignature(d.fields || parseJSON(row.fields, {}), d.style || row.style);
          await run(env, `UPDATE email_signatures SET name=?, style=?, fields=?, html=?, text=?, updated_at=? WHERE id=? AND org_id=?`,
            d.name || row.name, built.style, JSON.stringify(built.fields), built.html, built.text, nowISO(), row.id, orgId);
          return json(await one(env, `SELECT * FROM email_signatures WHERE id=?`, row.id));
        }
        if (method === "DELETE") {
          await run(env, `DELETE FROM email_signatures WHERE id=? AND org_id=?`, row.id, orgId);
          return json({ deleted: true });
        }
      }
      return null;
    }

    // Prompt library
    if (seg[2] === "prompts") {
      if (method === "GET" && !seg[3]) {
        const useCase = url.searchParams.get("use_case");
        const custom = await all(env, `SELECT * FROM content_templates WHERE org_id=? AND kind='prompt' ORDER BY created_at DESC`, orgId).catch(() => []);
        const allPrompts = [...PROMPT_TEMPLATES.map((t) => ({ ...t, kind: "prompt", source: "library" })),
          ...custom.map(hydrate)];
        return json(useCase ? allPrompts.filter((t) => t.use_case === useCase) : allPrompts);
      }
      if (method === "POST" && seg[3] && seg[4] === "render") {
        const tpl = await findTemplate(env, orgId, seg[3]);
        if (!tpl || tpl.kind !== "prompt") return fail("Prompt template not found", 404);
        const d = await bodyJSON(req);
        const vars = d.variables || d || {};
        const rendered = String(tpl.prompt || "").replace(/\{\{\s*(\w+)\s*\}\}/g,
          (m, k) => (vars[k] != null && vars[k] !== "" ? String(vars[k]) : m));
        return json({ id: tpl.id, name: tpl.name, prompt: rendered,
          missing: [...rendered.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]) });
      }
      return null;
    }

    // Sequence templates
    if (method === "GET" && !seg[2]) {
      const useCase = url.searchParams.get("use_case");
      const custom = await all(env, `SELECT * FROM content_templates WHERE org_id=? AND kind='sequence' ORDER BY created_at DESC`, orgId).catch(() => []);
      const library = SEQUENCE_TEMPLATES.map((t) => ({ ...t, kind: "sequence", source: "library" }));
      const combined = [...library, ...custom.map(hydrate)];
      return json({ use_cases: [...new Set(combined.map((t) => t.use_case))],
        templates: useCase ? combined.filter((t) => t.use_case === useCase) : combined });
    }
    if (method === "POST" && !seg[2]) {
      const w = write(); if (w) return w;
      const d = await bodyJSON(req);
      const kind = d.kind === "prompt" ? "prompt" : "sequence";
      if (!d.name) return fail("Give the template a name.");
      if (kind === "sequence" && (!Array.isArray(d.steps) || !d.steps.length)) {
        return fail("A sequence template needs at least one step with a subject and body.");
      }
      if (kind === "prompt" && !d.prompt) return fail("A prompt template needs prompt text.");
      const steps = (d.steps || []).slice(0, 12).map((s, i) => ({
        subject: String(s.subject || "Step " + (i + 1)), body: String(s.body || ""),
        delay_days: Math.max(0, Math.min(60, parseInt(s.delay_days, 10) || 0)) }));
      const id = uid();
      await run(env, `INSERT INTO content_templates (id, org_id, kind, use_case, name, description, steps, prompt, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, id, orgId, kind, d.use_case || "custom", d.name,
        d.description || null, JSON.stringify(steps), d.prompt || null, nowISO(), nowISO());
      return json(hydrate(await one(env, `SELECT * FROM content_templates WHERE id=?`, id)), 201);
    }
    if (seg[2]) {
      const tpl = await findTemplate(env, orgId, seg[2]);
      if (!tpl) return fail("Template not found", 404);
      if (method === "GET" && !seg[3]) return json(tpl);
      const w = write(); if (w) return w;
      if (method === "POST" && seg[3] === "apply") {
        if (tpl.kind !== "sequence") return fail("Only sequence templates can be applied to a campaign.", 422);
        const d = await bodyJSON(req);
        if (!d.campaign_id) return fail("Choose a campaign to apply this template to.");
        const campaign = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, d.campaign_id, orgId);
        if (!campaign) return fail("Campaign not found", 404);
        const mode = d.mode === "append" ? "append" : "replace";
        let order = 0;
        if (mode === "replace") {
          await run(env, `DELETE FROM campaign_steps WHERE campaign_id=? AND org_id=?`, campaign.id, orgId);
        } else {
          const max = await one(env, `SELECT COALESCE(MAX(step_order),0) AS n FROM campaign_steps WHERE campaign_id=?`, campaign.id);
          order = max ? max.n : 0;
        }
        const created = [];
        for (const s of tpl.steps || []) {
          const id = uid(); order++;
          await run(env, `INSERT INTO campaign_steps (id, org_id, campaign_id, step_order, subject, body, delay_days, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?)`, id, orgId, campaign.id, order, s.subject, s.body,
            s.delay_days || 0, nowISO(), nowISO());
          created.push(id);
        }
        await logActivity(env, orgId, "template_applied", "campaign", campaign.id,
          tpl.name + " (" + created.length + " steps, " + mode + ")");
        return json({ applied: true, campaign_id: campaign.id, template_id: tpl.id,
          mode, steps_created: created.length, step_ids: created }, 201);
      }
      if (tpl.source === "library") return fail("Library templates are read-only. Save a copy to edit it.", 403);
      if (method === "PATCH" || method === "PUT") {
        const d = await bodyJSON(req);
        await run(env, `UPDATE content_templates SET name=?, description=?, use_case=?,
          steps=CASE WHEN ? IS NOT NULL THEN ? ELSE steps END,
          prompt=CASE WHEN ? IS NOT NULL THEN ? ELSE prompt END, updated_at=? WHERE id=? AND org_id=?`,
          d.name || tpl.name, d.description ?? tpl.description, d.use_case || tpl.use_case,
          d.steps ? JSON.stringify(d.steps) : null, d.steps ? JSON.stringify(d.steps) : null,
          d.prompt ?? null, d.prompt ?? null, nowISO(), tpl.id, orgId);
        return json(hydrate(await one(env, `SELECT * FROM content_templates WHERE id=?`, tpl.id)));
      }
      if (method === "DELETE") {
        await run(env, `DELETE FROM content_templates WHERE id=? AND org_id=?`, tpl.id, orgId);
        return json({ deleted: true });
      }
    }
    return null;
  }

  const ui = `<script>
function viewTemplates() {
  loading("Templates");
  Promise.all([safe(api("/api/templates"), { templates: [] }), safe(api("/api/templates/prompts"), []),
    safe(api("/api/templates/signatures"), []), safe(api("/api/campaigns"), [])]).then(function (r) {
    var templates = (r[0] && r[0].templates) || [], prompts = r[1] || [], sigs = r[2] || [], campaigns = r[3] || [];
    window._tplCampaigns = campaigns;
    var rows = templates.map(function (t) {
      return "<tr><td><span class=\\"strong\\">" + esc(t.name) + "</span><div class=\\"muted\\">" + esc(t.description || "") + "</div></td>"
        + "<td>" + badge(String(t.use_case || "").replace(/_/g, " "), "badge-blue") + "</td>"
        + "<td>" + ((t.steps || []).length) + " steps</td><td>" + esc(t.source === "library" ? "Library" : "Yours") + "</td>"
        + "<td><button class=\\"btn-ghost\\" onclick=\\"applyTemplate(" + q(t.id) + ")\\">Apply to campaign</button></td></tr>";
    });
    var promptRows = prompts.map(function (t) {
      return "<tr><td><span class=\\"strong\\">" + esc(t.name) + "</span><div class=\\"muted\\">" + esc(t.description || "") + "</div></td>"
        + "<td>" + badge(String(t.use_case || "").replace(/_/g, " "), "badge-gray") + "</td></tr>";
    });
    var sigRows = sigs.map(function (s) {
      return "<tr><td><span class=\\"strong\\">" + esc(s.name) + "</span></td><td>" + esc(fmtDate(s.updated_at)) + "</td></tr>";
    });
    shell(head("Templates", "Proven sequences by use case, a prompt library, deliverability checkers and a signature builder.",
      '<button class="btn-ghost" onclick="checkDomainForm()">Check a domain</button>'
      + '<button class="btn-ghost" onclick="checkSpamForm()">Check email copy</button>'
      + '<button class="btn" onclick="signatureForm()">Build a signature</button>')
      + '<div class="card"><h2>Sequence templates</h2><p class="muted">Apply one to a campaign, then make it yours. Library templates never change under you.</p></div>'
      + table(["Template", "Use case", "Length", "Source", ""], rows)
      + '<div class="card"><h2>Prompt library</h2><p class="muted">Reusable prompts for personalization, copy and replies. Render one through the API with your variables filled in.</p></div>'
      + table(["Prompt", "Use case"], promptRows)
      + '<div class="card"><h2>Signatures</h2><p class="muted">Build once, apply to any mailbox.</p></div>'
      + table(["Signature", "Updated"], sigRows));
  }).catch(function (e) { failView("Templates", e); });
}
function applyTemplate(id) {
  var campaigns = window._tplCampaigns || [];
  if (!campaigns.length) { toast("Create a campaign first, then apply a template to it.", "error"); return; }
  openForm("Apply template", [
    { name: "campaign_id", label: "Campaign", type: "select",
      options: campaigns.map(function (c) { return [c.id, c.name]; }) },
    { name: "mode", label: "Existing steps", type: "select",
      options: [["replace", "Replace existing steps"], ["append", "Add after existing steps"]] }
  ], function (d) {
    return api("/api/templates/" + encodeURIComponent(id) + "/apply", { method: "POST", body: d })
      .then(function (r) { toast("Template applied: " + r.steps_created + " steps added.", "success"); });
  }, "Apply template");
}
function checkDomainForm() {
  openForm("Check domain authentication", [
    { name: "domain", label: "Sending domain", placeholder: "example.com",
      help: "Checks SPF, DKIM, DMARC and MX records live." }
  ], function (d) {
    return api("/api/templates/checkers/dns", { method: "POST", body: d }).then(function (r) {
      var lines = (r.checks || []).map(function (c) {
        return "<tr><td>" + esc(c.name) + "</td><td>" + (c.pass ? badge("Pass", "badge-green") : badge("Fix", "badge-amber"))
          + "</td><td>" + esc(c.detail) + "</td></tr>";
      });
      showResult("Authentication for " + r.domain,
        '<p class="sub">Score ' + r.score + " out of 100, checked " + esc(fmtDate(r.checked_at)) + ".</p>"
        + table(["Record", "Result", "Detail"], lines));
      return true;
    });
  }, "Run check");
}
function checkSpamForm() {
  openForm("Check email copy", [
    { name: "subject", label: "Subject line" },
    { name: "body", label: "Email body", type: "textarea", rows: 8 }
  ], function (d) {
    return api("/api/templates/checkers/spam", { method: "POST", body: d }).then(function (r) {
      var lines = (r.findings || []).map(function (f) {
        return "<tr><td>" + badge(f.severity, f.severity === "high" ? "badge-red" : "badge-amber")
          + "</td><td>" + esc(f.detail) + "</td></tr>";
      });
      showResult("Copy check",
        '<p class="sub">Risk score ' + r.score + " out of 100 (" + esc(String(r.grade).replace(/_/g, " ")) + "). " + esc(r.note) + "</p>"
        + (lines.length ? table(["Severity", "Finding"], lines) : '<p class="muted">No issues found. This reads like a person wrote it.</p>'));
      return true;
    });
  }, "Run check");
}
function signatureForm() {
  openForm("Build a signature", [
    { name: "name", label: "Full name" }, { name: "title", label: "Job title" },
    { name: "company", label: "Company" }, { name: "email", label: "Email" },
    { name: "phone", label: "Phone" }, { name: "website", label: "Website" },
    { name: "booking_url", label: "Booking link" },
    { name: "style", label: "Style", type: "select", options: [["simple", "Simple"], ["branded", "Branded"]] }
  ], function (d) {
    return api("/api/templates/signatures", { method: "POST", body: { name: d.name, style: d.style, fields: d } })
      .then(function () { toast("Signature saved. Apply it to a mailbox from the API or mailbox settings.", "success"); });
  }, "Save signature");
}
registerSection("templates", "Templates", viewTemplates);
</script>`;

  return {
    tables: [
      `CREATE TABLE IF NOT EXISTS content_templates (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'sequence', use_case TEXT, name TEXT NOT NULL, description TEXT,
        steps TEXT, prompt TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS idx_content_templates_org ON content_templates(org_id, kind, use_case)`,
      `CREATE TABLE IF NOT EXISTS email_signatures (id TEXT PRIMARY KEY, org_id TEXT NOT NULL,
        name TEXT NOT NULL, style TEXT NOT NULL DEFAULT 'simple', fields TEXT, html TEXT, text TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    ],
    columns: { mailboxes: [["signature_html", "TEXT"], ["signature_text", "TEXT"]] },
    routes, publicRoutes: async () => null, cron: async () => {}, queue: async () => false,
    hooks: {}, ui,
    openapi: [
      ["GET", "/api/templates", "Seeded sequence template library by use case plus workspace templates"],
      ["POST", "/api/templates", "Save a workspace sequence or prompt template"],
      ["GET", "/api/templates/{id}", "One template (library or workspace)"],
      ["PATCH", "/api/templates/{id}", "Edit a workspace template"],
      ["DELETE", "/api/templates/{id}", "Delete a workspace template"],
      ["POST", "/api/templates/{id}/apply", "Apply a sequence template to a campaign (replace or append steps)"],
      ["GET", "/api/templates/prompts", "Prompt library by use case"],
      ["POST", "/api/templates/prompts/{id}/render", "Render a prompt with variables filled in"],
      ["POST", "/api/templates/checkers/dns", "Check SPF, DKIM, DMARC and MX for a domain via DNS-over-HTTPS"],
      ["POST", "/api/templates/checkers/spam", "Check subject and body for spam-associated content"],
      ["GET", "/api/templates/signatures", "List saved signatures"],
      ["POST", "/api/templates/signatures", "Build and save a signature"],
      ["POST", "/api/templates/signatures/preview", "Preview a signature without saving"],
      ["POST", "/api/templates/signatures/{id}/apply", "Apply a signature to a mailbox"],
      ["PATCH", "/api/templates/signatures/{id}", "Edit a signature"],
      ["DELETE", "/api/templates/signatures/{id}", "Delete a signature"],
    ].map(([method, path, summary]) => ({ method, path, summary, tag: "Templates" })),
  };
}
