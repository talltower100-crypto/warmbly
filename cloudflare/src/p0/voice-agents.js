// S39 — Voice/chat agents + AI website builder (PRD P2-11). Voice runs on
// the workspace's own ElevenLabs/Twilio accounts (BYOK gates, consent-law
// guards reused from the dialer). The website chat widget is a public
// embed script with AI replies (Workers AI when bound, honest fallback
// otherwise). The site builder generates static HTML stored in KV with a
// public preview route.
import { failCode, requireWrite, requireAbility, requireRole } from "./shared.js";
import { checkPhoneGuards, normalizePhone } from "./dialer.js";

function parseJSON(v, fb = {}) {
  if (v && typeof v === "object") return v;
  try { return JSON.parse(v || ""); } catch { return fb; }
}
export function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
export function slugify(s) {
  return String(s || "site").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 60) || "site";
}
// Deterministic static site from structured copy. All copy is escaped;
// the generator never emits scripts.
export function renderSiteHtml(copy) {
  const services = (copy.services || []).slice(0, 6).map((s) =>
    `      <section class="card"><h3>${escHtml(s.title || s)}</h3><p>${escHtml(s.description || "")}</p></section>`).join("\n");
  const color = /^#[0-9a-f]{6}$/i.test(copy.brand_color || "") ? copy.brand_color : "#2563eb";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(copy.business_name)} — ${escHtml(copy.headline)}</title>
<meta name="description" content="${escHtml(copy.subheadline || "")}">
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;color:#0f172a;line-height:1.6}
header{padding:20px 24px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e2e8f0}
.brand{font-weight:700;font-size:20px}
.hero{max-width:880px;margin:0 auto;padding:72px 24px 40px;text-align:center}
.hero h1{font-size:42px;line-height:1.15;margin:0 0 16px;overflow-wrap:break-word}
.hero p{font-size:19px;color:#475569}
.cta{display:inline-block;margin-top:24px;background:${color};color:#fff;padding:14px 28px;border-radius:10px;text-decoration:none;font-weight:600}
.grid{max-width:1024px;margin:0 auto;padding:24px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:16px}
.card{border:1px solid #e2e8f0;border-radius:14px;padding:20px}
.card h3{margin-top:0}
.about{max-width:760px;margin:0 auto;padding:24px}
footer{border-top:1px solid #e2e8f0;padding:24px;text-align:center;color:#64748b}
</style>
</head>
<body>
<header><div class="brand">${escHtml(copy.business_name)}</div><a class="cta" style="margin:0;padding:10px 18px" href="#contact">${escHtml(copy.cta_label || "Get started")}</a></header>
<main>
<section class="hero">
<h1>${escHtml(copy.headline)}</h1>
<p>${escHtml(copy.subheadline || "")}</p>
<a class="cta" href="#contact">${escHtml(copy.cta_label || "Get started")}</a>
</section>
<div class="grid">
${services}
</div>
<section class="about"><h2>About ${escHtml(copy.business_name)}</h2><p>${escHtml(copy.about || "")}</p></section>
<section class="about" id="contact"><h2>Contact</h2><p>${escHtml(copy.contact_text || "Reach out and we will get back to you shortly.")}</p>${copy.contact_email ? `<p><a href="mailto:${escHtml(copy.contact_email)}">${escHtml(copy.contact_email)}</a></p>` : ""}</section>
</main>
<footer>${escHtml(copy.business_name)}</footer>
</body>
</html>`;
}

export function createVoiceAgents(deps) {
  const { all, one, run, uid, nowISO } = deps;
  const json = deps.json || ((data, status = 200) =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status, headers: { "content-type": "application/json" } }));
  const bodyJSON = deps.bodyJSON || (async (req) => { try { return await req.json(); } catch { return {}; } });
  const fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
  const isEmail = deps.isEmail || ((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "")));

  const tables = [
    `CREATE TABLE IF NOT EXISTS voice_agents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'elevenlabs', credential_encrypted TEXT, voice_id TEXT, external_agent_id TEXT, phone_number TEXT, greeting TEXT, prompt TEXT, language TEXT NOT NULL DEFAULT 'en', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS chat_widgets (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, widget_key TEXT NOT NULL UNIQUE, greeting TEXT, system_prompt TEXT, brand_color TEXT, ai_enabled INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS chat_conversations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, widget_id TEXT NOT NULL, visitor_id TEXT, visitor_email TEXT, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS chat_messages (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, conversation_id TEXT NOT NULL, role TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ai_sites (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, prompt TEXT, copy TEXT, html_key TEXT, html TEXT, status TEXT NOT NULL DEFAULT 'draft', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_chat_messages_conv ON chat_messages(conversation_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_chat_conv_org ON chat_conversations(org_id, updated_at DESC)`,
  ];

  function agentView(row) {
    if (!row) return null;
    const { credential_encrypted, ...rest } = row;
    const configured = !!credential_encrypted;
    return { ...rest, configured, has_credential: configured,
      gate: configured ? null : row.provider === "elevenlabs"
        ? "Connect your own ElevenLabs account (API key, voice and agent) to enable this voice agent."
        : "Connect your own Twilio account in Dialer settings, then add its credentials here to enable this voice agent." };
  }
  function widgetView(row) {
    return row ? { ...row } : null;
  }
  async function aiText(env, system, user, maxTokens = 400) {
    if (!env?.AI || typeof env.AI.run !== "function") return null;
    try {
      const out = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct", {
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
        max_tokens: maxTokens,
      });
      const text = String(out?.response || out?.result?.response || "").trim();
      return text || null;
    } catch { return null; }
  }

  async function chatReply(env, widget, history, message) {
    if (widget.ai_enabled) {
      const transcript = history.slice(-8)
        .map((m) => `${m.role === "visitor" ? "Visitor" : "Assistant"}: ${m.body}`).join("\n");
      const reply = await aiText(env,
        (widget.system_prompt || "You are a helpful website assistant. Answer briefly, never invent prices or promises, and offer to connect the visitor with the team.") +
        " You are an AI assistant; say so if asked.",
        `${transcript}\nVisitor: ${message}\nAssistant:`, 300);
      if (reply) return { body: reply, source: "workers_ai" };
    }
    // Honest fallback: no AI binding (or AI off) never pretends otherwise.
    const emailMatch = String(message).match(/[^\s@]+@[^\s@]+\.[^\s@]+/);
    if (emailMatch) return { source: "fallback",
      body: "Thanks — I have noted your email and the team will follow up shortly. Anything else I can pass along?" };
    return { source: "fallback",
      body: "Thanks for your message. Our team will reply here shortly — leave your email if you would like the answer sent to your inbox." };
  }

  async function generateSite(env, orgId, input) {
    const business = String(input.business_name || "Your business").slice(0, 120);
    let copy = null;
    const ai = await aiText(env,
      "You write concise website copy. Reply with JSON only: {headline, subheadline, about, cta_label, services:[{title,description}]}. No markdown.",
      `Business: ${business}. What it does: ${String(input.description || "").slice(0, 1000)}. Tone: ${input.tone || "clear and friendly"}. Services: ${(input.services || []).join(", ")}`,
      700);
    if (ai) {
      try { copy = JSON.parse(ai.replace(/^```(json)?|```$/g, "").trim()); } catch { copy = null; }
    }
    if (!copy || !copy.headline) {
      const services = (input.services || []).length ? input.services
        : ["What we do", "Why choose us", "Get started"];
      copy = {
        headline: `${business}: ${String(input.description || "built around you").slice(0, 90)}`,
        subheadline: String(input.description || "").slice(0, 220) ||
          "Tell us what you need and we will take it from there.",
        about: String(input.description || `${business} helps customers get results without the runaround.`).slice(0, 600),
        cta_label: input.cta_label || "Get started",
        services: services.slice(0, 6).map((s) => typeof s === "string"
          ? { title: s, description: `Ask us about ${s.toLowerCase()} and we will walk you through it.` } : s),
      };
    }
    copy = { ...copy, business_name: business,
      brand_color: input.brand_color || "#2563eb",
      contact_email: input.contact_email && isEmail(input.contact_email) ? input.contact_email : null,
      contact_text: input.contact_text || null, cta_label: copy.cta_label || input.cta_label || "Get started" };
    const html = renderSiteHtml(copy);
    const id = uid(), t = nowISO();
    let slug = slugify(input.slug || business);
    const taken = await one(env, `SELECT id FROM ai_sites WHERE slug=?`, slug).catch(() => null);
    if (taken) slug = slug + "-" + uid().slice(0, 6);
    const htmlKey = `sites/${orgId}/${id}.html`;
    let storedInKv = false;
    try {
      if (env.BODIES_R2) { await env.BODIES_R2.put(htmlKey, html, { httpMetadata: { contentType: "text/html" } }); storedInKv = true; }
      else if (env.BODIES) { await env.BODIES.put(htmlKey, html, { metadata: { contentType: "text/html" } }); storedInKv = true; }
    } catch { storedInKv = false; }
    await run(env, `INSERT INTO ai_sites (id, org_id, name, slug, prompt, copy, html_key, html, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?, 'draft',?,?)`,
      id, orgId, business, slug, String(input.description || "").slice(0, 2000),
      JSON.stringify(copy), storedInKv ? htmlKey : null, html, t, t);
    return { site: await one(env, `SELECT id, org_id, name, slug, html_key, status, created_at, updated_at FROM ai_sites WHERE id=?`, id),
      copy, stored_in_kv: storedInKv, ai_used: !!ai };
  }

  function chatScript(widget, origin) {
    return `(function(){try{
var key=${JSON.stringify(widget.widget_key)},origin=${JSON.stringify(origin)};
var host=document.getElementById("warmbly-chat")||document.currentScript.parentNode;
var box=document.createElement("div");
box.style.cssText="font-family:system-ui,sans-serif;border:1px solid #e2e8f0;border-radius:14px;max-width:380px;padding:14px;background:#fff;color:#0f172a";
var title=document.createElement("div");title.textContent=${JSON.stringify(widget.name)};
title.style.cssText="font-weight:700;margin-bottom:8px";box.appendChild(title);
var log=document.createElement("div");log.style.cssText="max-height:280px;overflow:auto;display:flex;flex-direction:column;gap:8px;margin-bottom:10px";
box.appendChild(log);
function add(role,text){var d=document.createElement("div");d.textContent=text;
d.style.cssText="padding:8px 11px;border-radius:10px;max-width:85%;overflow-wrap:break-word;"+(role==="visitor"?"align-self:flex-end;background:#2563eb;color:#fff":"align-self:flex-start;background:#f1f5f9");
log.appendChild(d);log.scrollTop=log.scrollHeight;}
add("assistant",${JSON.stringify(widget.greeting || "Hi! How can we help?")});
var row=document.createElement("div");row.style.cssText="display:flex;gap:8px";
var input=document.createElement("input");input.placeholder="Type a message";
input.style.cssText="flex:1;padding:9px 11px;border:1px solid #cbd5e1;border-radius:9px;min-width:0";
var btn=document.createElement("button");btn.textContent="Send";
btn.style.cssText="padding:9px 14px;border:0;border-radius:9px;background:#2563eb;color:#fff;cursor:pointer";
row.appendChild(input);row.appendChild(btn);box.appendChild(row);host.appendChild(box);
var visitor=localStorage.getItem("warmbly_chat_visitor");
if(!visitor){visitor=Math.random().toString(36).slice(2)+Date.now().toString(36);localStorage.setItem("warmbly_chat_visitor",visitor);}
var conversation=null;
function send(){var text=input.value.trim();if(!text)return;input.value="";add("visitor",text);
fetch(origin+"/api/public/chat/"+key+"/messages",{method:"POST",headers:{"content-type":"application/json"},
body:JSON.stringify({visitor_id:visitor,conversation_id:conversation,message:text})})
.then(function(r){return r.json();}).then(function(r){
var d=r.data||r;conversation=d.conversation_id||conversation;
if(d.reply)add("assistant",d.reply);
}).catch(function(){add("assistant","Sorry, that did not send. Please try again.");});}
btn.addEventListener("click",send);
input.addEventListener("keydown",function(e){if(e.key==="Enter")send();});
}catch(e){}})();`;
  }

  async function routes(req, env, url, seg, auth) {
    const method = req.method;
    if (seg[0] !== "api" || !auth?.org_id) return null;
    const orgId = auth.org_id;
    const write = () => requireWrite(auth) || requireAbility(auth, "agents:write");

    if (seg[1] === "voice-agents") {
      if (!seg[2] && method === "GET") {
        const rows = await all(env, `SELECT * FROM voice_agents WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json(rows.map(agentView));
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        if (!b.name) return failCode("Name the voice agent.", 400, "missing_name");
        const provider = b.provider === "twilio" ? "twilio" : "elevenlabs";
        let credential = null;
        if (b.api_key) {
          if (!deps.encryptCredential) return failCode("Credential encryption is not available on this deployment.", 409, "encryption_unavailable");
          credential = await deps.encryptCredential(JSON.stringify({ api_key: String(b.api_key) }), env);
        }
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO voice_agents (id, org_id, name, provider, credential_encrypted, voice_id, external_agent_id, phone_number, greeting, prompt, language, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, String(b.name).slice(0, 160), provider,
          credential, b.voice_id || null, b.external_agent_id || null,
          b.phone_number ? normalizePhone(b.phone_number) : null, b.greeting || null,
          b.prompt || null, b.language || "en", b.enabled === false ? 0 : 1, t, t);
        return json(agentView(await one(env, `SELECT * FROM voice_agents WHERE id=?`, id)), 201);
      }
      if (seg[2]) {
        const agent = await one(env, `SELECT * FROM voice_agents WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!agent) return failCode("Voice agent not found.", 404, "not_found");
        if (!seg[3] && method === "GET") return json(agentView(agent));
        if (!seg[3] && (method === "PATCH" || method === "PUT")) {
          const b = await bodyJSON(req);
          let credential = agent.credential_encrypted;
          if (b.api_key) {
            if (!deps.encryptCredential) return failCode("Credential encryption is not available on this deployment.", 409, "encryption_unavailable");
            credential = await deps.encryptCredential(JSON.stringify({ api_key: String(b.api_key) }), env);
          }
          await run(env, `UPDATE voice_agents SET name=COALESCE(?, name), credential_encrypted=?,
            voice_id=COALESCE(?, voice_id), external_agent_id=COALESCE(?, external_agent_id),
            phone_number=COALESCE(?, phone_number), greeting=COALESCE(?, greeting),
            prompt=COALESCE(?, prompt), enabled=COALESCE(?, enabled), updated_at=? WHERE id=? AND org_id=?`,
            b.name || null, credential, b.voice_id || null, b.external_agent_id || null,
            b.phone_number ? normalizePhone(b.phone_number) : null, b.greeting || null,
            b.prompt || null, b.enabled === undefined ? null : b.enabled ? 1 : 0,
            nowISO(), agent.id, orgId);
          return json(agentView(await one(env, `SELECT * FROM voice_agents WHERE id=?`, agent.id)));
        }
        if (!seg[3] && method === "DELETE") {
          await run(env, `DELETE FROM voice_agents WHERE id=? AND org_id=?`, agent.id, orgId);
          return json({ deleted: true });
        }
        if (seg[3] === "test-call" && method === "POST") {
          const b = await bodyJSON(req);
          // Same hard gates as the dialer: opt-in, DNC, quiet hours.
          const guard = await checkPhoneGuards(deps, env, orgId, b.to || b.phone, "call");
          if (!guard.ok) return failCode(guard.error, guard.status || 403, guard.code);
          if (!agent.credential_encrypted) {
            return failCode(agentView(agent).gate, 409,
              agent.provider === "elevenlabs" ? "elevenlabs_not_configured" : "twilio_not_configured");
          }
          if (agent.provider === "elevenlabs") {
            if (!agent.external_agent_id || !agent.phone_number) {
              return failCode("Set the ElevenLabs agent ID and its phone number before placing a test call.",
                409, "elevenlabs_agent_incomplete");
            }
            let apiKey = null;
            try { apiKey = parseJSON(await deps.v2.decryptText(agent.credential_encrypted, env), {}).api_key; } catch {}
            if (!apiKey) return failCode("The stored ElevenLabs credential could not be read.", 409, "credential_unreadable");
            const res = await fetchImpl("https://api.elevenlabs.io/v1/convai/twilio/outbound-call", {
              method: "POST",
              headers: { "content-type": "application/json", "xi-api-key": apiKey },
              body: JSON.stringify({ agent_id: agent.external_agent_id,
                agent_phone_number_id: agent.phone_number, to_number: guard.phone }),
            }).catch(() => null);
            if (!res || !res.ok) {
              return failCode("ElevenLabs could not place the test call. Check the agent and phone number in your ElevenLabs account.",
                502, "elevenlabs_error");
            }
            const data = await res.json().catch(() => ({}));
            return json({ placed: true, provider: "elevenlabs",
              conversation_id: data.conversation_id || null, to: guard.phone });
          }
          // Twilio voice agent: place through the dialer's BYOK account.
          const dialerSettings = await one(env, `SELECT * FROM dialer_settings WHERE org_id=?`, orgId).catch(() => null);
          if (!dialerSettings?.account_sid || !dialerSettings.credential_encrypted) {
            return failCode("Connect your Twilio account in Dialer settings first.", 409, "twilio_not_configured");
          }
          return failCode("Use Dialer click-to-call for Twilio voice agents so recording, dispositions and consent records stay in one place.",
            409, "use_dialer");
        }
      }
      return null;
    }

    if (seg[1] === "chat-widgets") {
      if (!seg[2] && method === "GET") {
        return json(await all(env, `SELECT * FROM chat_widgets WHERE org_id=? ORDER BY created_at DESC`, orgId));
      }
      const denied = write(); if (denied) return denied;
      if (!seg[2] && method === "POST") {
        const b = await bodyJSON(req);
        if (!b.name) return failCode("Name the chat widget.", 400, "missing_name");
        const id = uid(), t = nowISO();
        await run(env, `INSERT INTO chat_widgets (id, org_id, name, widget_key, greeting, system_prompt, brand_color, ai_enabled, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, orgId, String(b.name).slice(0, 160),
          "cw_" + uid().replace(/-/g, ""), b.greeting || "Hi! How can we help?",
          b.system_prompt || null, b.brand_color || "#2563eb",
          b.ai_enabled === false ? 0 : 1, 1, t, t);
        return json(widgetView(await one(env, `SELECT * FROM chat_widgets WHERE id=?`, id)), 201);
      }
      if (seg[2]) {
        const widget = await one(env, `SELECT * FROM chat_widgets WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!widget) return failCode("Chat widget not found.", 404, "not_found");
        if (seg[3] === "embed-snippet" && method === "GET") {
          return json({ snippet: `<div id="warmbly-chat"></div><script async src="${url.origin}/chat/${widget.widget_key}.js"></script>`,
            script_url: `${url.origin}/chat/${widget.widget_key}.js` });
        }
        if (!seg[3] && (method === "PATCH" || method === "PUT")) {
          const b = await bodyJSON(req);
          await run(env, `UPDATE chat_widgets SET name=COALESCE(?, name), greeting=COALESCE(?, greeting),
            system_prompt=COALESCE(?, system_prompt), ai_enabled=COALESCE(?, ai_enabled),
            enabled=COALESCE(?, enabled), updated_at=? WHERE id=? AND org_id=?`,
            b.name || null, b.greeting || null, b.system_prompt || null,
            b.ai_enabled === undefined ? null : b.ai_enabled ? 1 : 0,
            b.enabled === undefined ? null : b.enabled ? 1 : 0, nowISO(), widget.id, orgId);
          return json(widgetView(await one(env, `SELECT * FROM chat_widgets WHERE id=?`, widget.id)));
        }
        if (!seg[3] && method === "DELETE") {
          await run(env, `DELETE FROM chat_widgets WHERE id=? AND org_id=?`, widget.id, orgId);
          return json({ deleted: true });
        }
      }
      return null;
    }

    if (seg[1] === "chat-conversations") {
      if (!seg[2] && method === "GET") {
        return json(await all(env, `SELECT c.*, w.name AS widget_name,
          (SELECT body FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
          FROM chat_conversations c LEFT JOIN chat_widgets w ON w.id=c.widget_id
          WHERE c.org_id=? ORDER BY c.updated_at DESC LIMIT 200`, orgId));
      }
      if (seg[2]) {
        const conv = await one(env, `SELECT * FROM chat_conversations WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!conv) return failCode("Conversation not found.", 404, "not_found");
        if (!seg[3] && method === "GET") {
          const messages = await all(env, `SELECT * FROM chat_messages WHERE conversation_id=? AND org_id=? ORDER BY created_at ASC`, conv.id, orgId);
          return json({ conversation: conv, messages });
        }
        if (seg[3] === "reply" && method === "POST") {
          const denied = write(); if (denied) return denied;
          const b = await bodyJSON(req);
          const body = String(b.body || b.message || "").trim().slice(0, 4000);
          if (!body) return failCode("Write a reply first.", 400, "empty_message");
          const id = uid(), t = nowISO();
          await run(env, `INSERT INTO chat_messages (id, org_id, conversation_id, role, body, created_at) VALUES (?,?,?,'agent',?,?)`,
            id, orgId, conv.id, body, t);
          await run(env, `UPDATE chat_conversations SET updated_at=? WHERE id=?`, t, conv.id);
          return json(await one(env, `SELECT * FROM chat_messages WHERE id=?`, id), 201);
        }
        if (seg[3] === "close" && method === "POST") {
          const denied = write(); if (denied) return denied;
          await run(env, `UPDATE chat_conversations SET status='closed', updated_at=? WHERE id=? AND org_id=?`,
            nowISO(), conv.id, orgId);
          return json({ closed: true });
        }
      }
      return null;
    }

    if (seg[1] === "ai-sites") {
      if (!seg[2] && method === "GET") {
        const rows = await all(env, `SELECT id, org_id, name, slug, html_key, status, created_at, updated_at
          FROM ai_sites WHERE org_id=? ORDER BY created_at DESC`, orgId);
        return json(rows.map((r) => ({ ...r, preview_url: `${url.origin}/sites/${r.slug}` })));
      }
      const denied = write(); if (denied) return denied;
      if (seg[2] === "generate" && method === "POST") {
        const b = await bodyJSON(req);
        if (!b.business_name || !b.description) {
          return failCode("Give the business name and a short description.", 400, "missing_fields");
        }
        const result = await generateSite(env, orgId, b);
        return json({ ...result, preview_url: `${url.origin}/sites/${result.site.slug}` }, 201);
      }
      if (seg[2]) {
        const site = await one(env, `SELECT * FROM ai_sites WHERE id=? AND org_id=?`, seg[2], orgId);
        if (!site) return failCode("Site not found.", 404, "not_found");
        if (!seg[3] && method === "GET") {
          const { html, ...rest } = site;
          return json({ ...rest, copy: parseJSON(site.copy), preview_url: `${url.origin}/sites/${site.slug}` });
        }
        if (seg[3] === "publish" && method === "POST") {
          const b = await bodyJSON(req);
          const status = b.status === "draft" ? "draft" : "published";
          await run(env, `UPDATE ai_sites SET status=?, updated_at=? WHERE id=? AND org_id=?`,
            status, nowISO(), site.id, orgId);
          return json({ id: site.id, slug: site.slug, status, preview_url: `${url.origin}/sites/${site.slug}` });
        }
        if (seg[3] === "regenerate" && method === "POST") {
          const b = await bodyJSON(req);
          const copy = parseJSON(site.copy);
          const result = await generateSite(env, orgId, {
            business_name: b.business_name || site.name,
            description: b.description || site.prompt,
            services: b.services || (copy.services || []).map((s) => s.title || s),
            brand_color: b.brand_color || copy.brand_color,
            contact_email: b.contact_email || copy.contact_email,
          });
          return json({ ...result, preview_url: `${url.origin}/sites/${result.site.slug}` }, 201);
        }
        if (!seg[3] && method === "DELETE") {
          await run(env, `DELETE FROM ai_sites WHERE id=? AND org_id=?`, site.id, orgId);
          try {
            if (site.html_key && env.BODIES_R2) await env.BODIES_R2.delete(site.html_key);
            else if (site.html_key && env.BODIES) await env.BODIES.delete(site.html_key);
          } catch {}
          return json({ deleted: true });
        }
      }
      return null;
    }
    return null;
  }

  async function publicRoutes(req, env, url, seg) {
    // Chat widget script: GET /chat/{key}.js
    if (seg[0] === "chat" && seg[1] && req.method === "GET") {
      const key = seg[1].replace(/\.js$/, "");
      const widget = await one(env, `SELECT * FROM chat_widgets WHERE widget_key=? AND enabled=1`, key).catch(() => null);
      if (!widget) return new Response("/* unknown widget */", { status: 404, headers: { "content-type": "application/javascript" } });
      return new Response(chatScript(widget, url.origin),
        { headers: { "content-type": "application/javascript", "cache-control": "public, max-age=300" } });
    }
    // Chat messages: POST/GET /api/public/chat/{key}/messages
    if (seg[0] === "api" && seg[1] === "public" && seg[2] === "chat" && seg[3] && seg[4] === "messages") {
      const widget = await one(env, `SELECT * FROM chat_widgets WHERE widget_key=? AND enabled=1`, seg[3]).catch(() => null);
      if (!widget) return failCode("Unknown chat widget.", 404, "not_found");
      if (req.method === "GET") {
        const convId = url.searchParams.get("conversation_id");
        const visitor = url.searchParams.get("visitor_id");
        const conv = convId ? await one(env, `SELECT * FROM chat_conversations WHERE id=? AND widget_id=? AND visitor_id=?`,
          convId, widget.id, visitor || "").catch(() => null) : null;
        if (!conv) return failCode("Conversation not found.", 404, "not_found");
        const messages = await all(env, `SELECT role, body, created_at FROM chat_messages WHERE conversation_id=? ORDER BY created_at ASC`, conv.id);
        return json({ conversation_id: conv.id, messages });
      }
      if (req.method === "POST") {
        const b = await bodyJSON(req);
        const message = String(b.message || b.body || "").trim().slice(0, 4000);
        if (!message) return failCode("Write a message first.", 400, "empty_message");
        const visitorId = String(b.visitor_id || uid()).slice(0, 128);
        let conv = b.conversation_id
          ? await one(env, `SELECT * FROM chat_conversations WHERE id=? AND widget_id=? AND visitor_id=?`,
              b.conversation_id, widget.id, visitorId).catch(() => null)
          : null;
        const t = nowISO();
        if (!conv) {
          const id = uid();
          await run(env, `INSERT INTO chat_conversations (id, org_id, widget_id, visitor_id, status, created_at, updated_at)
            VALUES (?,?,?,?, 'open',?,?)`, id, widget.org_id, widget.id, visitorId, t, t);
          conv = await one(env, `SELECT * FROM chat_conversations WHERE id=?`, id);
          try { if (deps.fireWebhooks) await deps.fireWebhooks(env, widget.org_id, "chat.started",
            { conversation_id: id, widget_id: widget.id }); } catch {}
        }
        await run(env, `INSERT INTO chat_messages (id, org_id, conversation_id, role, body, created_at)
          VALUES (?,?,?,'visitor',?,?)`, uid(), widget.org_id, conv.id, message, t);
        const emailMatch = message.match(/[^\s@]+@[^\s@]+\.[^\s@]+/);
        if (emailMatch && isEmail(emailMatch[0])) {
          await run(env, `UPDATE chat_conversations SET visitor_email=?, updated_at=? WHERE id=?`,
            emailMatch[0].toLowerCase(), t, conv.id);
        }
        const history = await all(env, `SELECT role, body FROM chat_messages WHERE conversation_id=? ORDER BY created_at ASC`, conv.id);
        const reply = await chatReply(env, widget, history, message);
        await run(env, `INSERT INTO chat_messages (id, org_id, conversation_id, role, body, created_at)
          VALUES (?,?,?,'assistant',?,?)`, uid(), widget.org_id, conv.id, reply.body, nowISO());
        await run(env, `UPDATE chat_conversations SET updated_at=? WHERE id=?`, nowISO(), conv.id);
        return json({ conversation_id: conv.id, reply: reply.body, reply_source: reply.source }, 201);
      }
      return null;
    }
    // Generated site preview: GET /sites/{slug}
    if (seg[0] === "sites" && seg[1] && req.method === "GET") {
      const site = await one(env, `SELECT * FROM ai_sites WHERE slug=?`, seg[1]).catch(() => null);
      if (!site) return new Response("Site not found.", { status: 404, headers: { "content-type": "text/plain" } });
      let html = null;
      if (site.html_key) {
        try {
          if (env.BODIES_R2) { const o = await env.BODIES_R2.get(site.html_key); if (o) html = await o.text(); }
          else if (env.BODIES) html = await env.BODIES.get(site.html_key, "text");
        } catch { html = null; }
      }
      html = html || site.html;
      if (!html) return new Response("Site content unavailable.", { status: 502, headers: { "content-type": "text/plain" } });
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8",
        "cache-control": site.status === "published" ? "public, max-age=300" : "no-store" } });
    }
    return null;
  }

  const openapi = [
    ["GET", "/api/voice-agents", "List voice agents with BYOK gate state", "Voice & Chat"],
    ["POST", "/api/voice-agents", "Create a voice agent (ElevenLabs/Twilio BYOK)", "Voice & Chat"],
    ["PATCH", "/api/voice-agents/{id}", "Update a voice agent", "Voice & Chat"],
    ["POST", "/api/voice-agents/{id}/test-call", "Place a consent-gated test call", "Voice & Chat"],
    ["GET", "/api/chat-widgets", "List website chat widgets", "Voice & Chat"],
    ["POST", "/api/chat-widgets", "Create a chat widget", "Voice & Chat"],
    ["GET", "/api/chat-widgets/{id}/embed-snippet", "Chat embed snippet", "Voice & Chat"],
    ["GET", "/api/chat-conversations", "List chat conversations", "Voice & Chat"],
    ["GET", "/api/chat-conversations/{id}", "Conversation with messages", "Voice & Chat"],
    ["POST", "/api/chat-conversations/{id}/reply", "Reply as the team", "Voice & Chat"],
    ["GET", "/api/ai-sites", "List generated sites", "Voice & Chat"],
    ["POST", "/api/ai-sites/generate", "Generate a static site into KV", "Voice & Chat"],
    ["POST", "/api/ai-sites/{id}/publish", "Publish or unpublish a site", "Voice & Chat"],
    ["POST", "/api/ai-sites/{id}/regenerate", "Regenerate site copy", "Voice & Chat"],
    ["GET", "/chat/{key}.js", "Public chat widget script", "Voice & Chat"],
    ["POST", "/api/public/chat/{key}/messages", "Public chat message with AI reply", "Voice & Chat"],
    ["GET", "/sites/{slug}", "Generated site preview", "Voice & Chat"],
  ].map(([method, path, summary, tag]) => ({ method, path, summary, tag }));

  const ui = `<script>
window.registerSection("voice-chat", "Voice & Chat", function () {
  shell(head("Voice & Chat", "AI voice agents on your own ElevenLabs or Twilio account, a website chat widget, and an AI website builder."));
  Promise.all([api("/api/voice-agents"), api("/api/chat-widgets"), api("/api/chat-conversations"), api("/api/ai-sites")])
    .then(function (r) {
      var agents = r[0] || [], widgets = r[1] || [], convs = r[2] || [], sites = r[3] || [];
      var agentRows = agents.map(function (a) {
        return "<tr><td>" + esc(a.name) + '<div class="muted">' + esc(a.provider) + "</div></td><td>"
          + (a.configured ? badge("connected", "ok") : badge("not connected")) + "</td><td>"
          + esc(a.phone_number || "—") + '</td><td><button class="btn-ghost" onclick="voiceTestCall(\\'' + a.id + '\\')">Test call</button></td></tr>'
          + (a.gate ? '<tr><td colspan="4" class="muted">' + esc(a.gate) + "</td></tr>" : "");
      });
      var widgetRows = widgets.map(function (w) {
        return "<tr><td>" + esc(w.name) + "</td><td>" + esc(w.greeting || "") + "</td><td>"
          + (w.ai_enabled ? badge("AI replies", "ok") : badge("team replies")) + '</td><td><button class="btn-ghost" onclick="voiceCopyEmbed(\\'' + w.id + '\\')">Copy embed</button></td></tr>';
      });
      var convRows = convs.slice(0, 30).map(function (c) {
        return "<tr><td>" + esc(c.widget_name || "Chat") + '<div class="muted">' + esc(c.visitor_email || "anonymous visitor") + "</div></td><td>"
          + esc(c.last_message || "") + "</td><td>" + badge(c.status) + "</td><td>" + fmtDate(c.updated_at) + "</td></tr>";
      });
      var siteRows = sites.map(function (s) {
        return "<tr><td>" + esc(s.name) + "</td><td>" + badge(s.status) + '</td><td><a href="' + esc(s.preview_url) + '" target="_blank" rel="noopener">Preview</a></td>'
          + '<td><button class="btn-ghost" onclick="voicePublishSite(\\'' + s.id + '\\')">Publish</button></td></tr>';
      });
      shell(head("Voice & Chat", "AI voice agents on your own ElevenLabs or Twilio account, a website chat widget, and an AI website builder.",
        '<button class="btn" onclick="voiceAddAgent()">New voice agent</button> <button class="btn-ghost" onclick="voiceAddWidget()">New chat widget</button> <button class="btn-ghost" onclick="voiceGenerateSite()">Generate website</button>')
        + "<h2>Voice agents</h2>" + table(["Agent", "Account", "Number", ""], agentRows)
        + "<h2>Chat widgets</h2>" + table(["Widget", "Greeting", "Replies", ""], widgetRows)
        + "<h2>Conversations</h2>" + table(["Widget", "Last message", "Status", "Updated"], convRows)
        + "<h2>Generated websites</h2>" + table(["Site", "Status", "Preview", ""], siteRows));
    }).catch(function (e) { toast(e.message || e, "error"); });
});
function voiceAddAgent() {
  openForm("New voice agent", [
    { name: "name", label: "Agent name", placeholder: "Appointment setter" },
    { name: "provider", label: "Provider", type: "select", options: [["elevenlabs", "ElevenLabs"], ["twilio", "Twilio"]] },
    { name: "api_key", label: "API key (stored encrypted, never shown again)" },
    { name: "external_agent_id", label: "ElevenLabs agent ID" },
    { name: "phone_number", label: "Agent phone number ID or number" },
    { name: "greeting", label: "Opening line", type: "textarea", rows: 2 },
    { name: "prompt", label: "Instructions", type: "textarea", rows: 3 }
  ], function (d) {
    return api("/api/voice-agents", { method: "POST", body: d })
      .then(function () { toast("Voice agent saved.", "success"); });
  }, "Save agent");
}
function voiceTestCall(id) {
  openForm("Test call", [
    { name: "to", label: "Call this number (recorded opt-in required)", placeholder: "+14155550123" }
  ], function (d) {
    return api("/api/voice-agents/" + id + "/test-call", { method: "POST", body: d })
      .then(function () { toast("Test call placed.", "success"); });
  }, "Place test call");
}
function voiceAddWidget() {
  openForm("New chat widget", [
    { name: "name", label: "Widget name", placeholder: "Website chat" },
    { name: "greeting", label: "Greeting", placeholder: "Hi! How can we help?" },
    { name: "system_prompt", label: "Assistant instructions", type: "textarea", rows: 3 }
  ], function (d) {
    return api("/api/chat-widgets", { method: "POST", body: d })
      .then(function () { toast("Chat widget created. Copy the embed onto your site.", "success"); });
  }, "Create widget");
}
function voiceCopyEmbed(id) {
  api("/api/chat-widgets/" + id + "/embed-snippet").then(function (r) {
    if (navigator.clipboard) navigator.clipboard.writeText(r.snippet);
    toast("Embed snippet copied.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function voiceGenerateSite() {
  openForm("Generate website", [
    { name: "business_name", label: "Business name" },
    { name: "description", label: "What the business does", type: "textarea", rows: 3 },
    { name: "services", label: "Services (comma separated)", placeholder: "Consulting, Audits, Training" },
    { name: "contact_email", label: "Contact email" }
  ], function (d) {
    var body = { business_name: d.business_name, description: d.description,
      services: String(d.services || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean),
      contact_email: d.contact_email || null };
    return api("/api/ai-sites/generate", { method: "POST", body: body })
      .then(function () { toast("Website generated. Open Preview to see it.", "success"); });
  }, "Generate website");
}
function voicePublishSite(id) {
  api("/api/ai-sites/" + id + "/publish", { method: "POST", body: { status: "published" } })
    .then(function () { toast("Site published.", "success"); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
</script>`;

  return { tables, columns: {}, routes, publicRoutes, cron: async () => {},
    queue: async () => false, hooks: {}, ui, openapi,
    _internals: { generateSite, chatReply, agentView } };
}
