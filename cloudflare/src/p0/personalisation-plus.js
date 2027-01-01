// Personalisation Plus (roadmap slice B, items 4, 5, 7, 8, 9, 12, 13).
// Image and video personalisation rendered server-side as SVG, global
// lead lists with agency cross-workspace sharing, white-label client
// credit allocation, a small CRM custom-field gap fill, CRM sync audit
// reporting, and Chrome extension info plus quick actions.
// Public asset routes use opaque ids and never expose org or template ids.
// True per-recipient video rendering is provider-gated and labelled as
// such; the video flow here is a personalised thumbnail plus a landing
// page embedding a video the user supplies. Nothing is faked.
import { failCode, requireWrite, requireRole, pageLimit } from "./shared.js";
import { findBlock } from "../blocklist.js";
import { debitCredits, grantCredits, creditBalance } from "./credits.js";

const escXml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clean = (s, max = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const isEmail = (s) => typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
export const IMAGE_TEMPLATES = ["classic", "bold", "minimal", "split"];
export const PERSONALISATION_VARIABLES = [
  "first_name", "last_name", "full_name", "company", "role", "title",
  "logo_initial", "sender_name", "personalized_image",
  "personalized_video_thumbnail", "personalized_video_url",
];

export function safeColor(value, fallback) {
  const v = String(value || "").trim();
  return /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(v) ? v : fallback;
}
export function safeHttpsUrl(value) {
  try {
    const u = new URL(String(value || "").trim());
    return u.protocol === "https:" ? u.toString() : null;
  } catch { return null; }
}

// Normalise contact-ish input into the variable set templates can use.
// Missing values fall back to friendly generic words, never raw braces.
export function personalisationVariables(input = {}) {
  const first = clean(input.first_name || input.firstName || "", 60);
  const last = clean(input.last_name || input.lastName || "", 60);
  const company = clean(input.company || input.company_name || "", 80);
  const role = clean(input.role || input.title || input.job_title || "", 80);
  const full = clean(input.full_name || [first, last].filter(Boolean).join(" "), 100);
  return {
    first_name: first || "there",
    last_name: last,
    full_name: full || first || "there",
    company: company || "your team",
    role: role || "",
    title: role || "",
    logo_initial: (company.replace(/[^A-Za-z0-9]/g, "").slice(0, 1) || "W").toUpperCase(),
    sender_name: clean(input.sender_name || "", 80),
    email: clean(input.email || "", 160).toLowerCase(),
  };
}
export function fillTemplate(text, vars) {
  return String(text || "").replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, key) => {
    const v = vars[String(key).toLowerCase()];
    return v == null || v === "" ? "" : String(v);
  }).replace(/\s+/g, " ").trim();
}
function wrapLines(text, maxChars, maxLines) {
  const words = clean(text, 300).split(" ").filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    if ((line + " " + w).trim().length > maxChars && line) { lines.push(line); line = w; }
    else line = (line + " " + w).trim();
    if (lines.length >= maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) {
    lines[maxLines - 1] = lines[maxLines - 1].replace(/\.?$/, "...");
  }
  return lines.length ? lines : [""];
}

export function renderPersonalisedImageSvg(template = {}, varsInput = {}) {
  const vars = personalisationVariables(varsInput);
  const kind = IMAGE_TEMPLATES.includes(template.template) ? template.template : "classic";
  const bg = safeColor(template.bg_color, "#fff7ed");
  const fg = safeColor(template.fg_color, "#1e293b");
  const accent = safeColor(template.accent_color, "#ea580c");
  const width = Math.min(1200, Math.max(320, parseInt(template.width, 10) || 640));
  const height = Math.min(800, Math.max(180, parseInt(template.height, 10) || 360));
  const headline = fillTemplate(template.headline || "Made for {{first_name}} at {{company}}", vars);
  const sub = fillTemplate(template.subheadline ||
    (vars.role ? "{{role}} at {{company}}" : "A quick note for {{company}}"), vars);
  const alt = fillTemplate(template.alt_template ||
    "Personalised image for {{full_name}} at {{company}}", vars);
  const headLines = wrapLines(headline, kind === "bold" ? 22 : 30, 3);
  const subLines = wrapLines(sub, 44, 2);
  const cx = kind === "split" ? width * 0.62 : width / 2;
  const anchor = kind === "split" ? "start" : "middle";
  const tx = kind === "split" ? width * 0.34 : cx;
  const headSize = kind === "bold" ? 52 : kind === "minimal" ? 34 : 42;
  const startY = height / 2 - (headLines.length * (headSize + 8)) / 2 + headSize / 2;
  const headSvg = headLines.map((l, i) =>
    `<text x="${tx}" y="${startY + i * (headSize + 8)}" text-anchor="${anchor}" font-family="Arial, Helvetica, sans-serif" font-size="${headSize}" font-weight="700" fill="${fg}">${escXml(l)}</text>`).join("");
  const subY = startY + headLines.length * (headSize + 8) + 8;
  const subSvg = subLines.map((l, i) =>
    `<text x="${tx}" y="${subY + i * 26}" text-anchor="${anchor}" font-family="Arial, Helvetica, sans-serif" font-size="20" fill="${fg}" opacity="0.75">${escXml(l)}</text>`).join("");
  const badge = kind === "minimal" ? "" :
    `<circle cx="${kind === "split" ? width * 0.17 : width / 2}" cy="${kind === "split" ? height / 2 : 64}" r="34" fill="${accent}"/>` +
    `<text x="${kind === "split" ? width * 0.17 : width / 2}" y="${(kind === "split" ? height / 2 : 64) + 12}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="34" font-weight="700" fill="#ffffff">${escXml(vars.logo_initial)}</text>`;
  const bar = kind === "classic" || kind === "bold"
    ? `<rect x="0" y="${height - 12}" width="${width}" height="12" fill="${accent}"/>` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escXml(alt)}">`
    + `<title>${escXml(alt)}</title><rect width="${width}" height="${height}" fill="${bg}"/>`
    + badge + headSvg + subSvg + bar + `</svg>`;
  return { svg, alt, width, height, variables: vars };
}

export function parseVideoEmbed(rawUrl) {
  const url = safeHttpsUrl(rawUrl);
  if (!url) return null;
  const u = new URL(url);
  const host = u.hostname.replace(/^www\./, "").toLowerCase();
  if (host === "youtube.com" || host === "m.youtube.com" || host === "youtube-nocookie.com") {
    const id = u.searchParams.get("v") ||
      (u.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,})/) || [])[1];
    if (id && /^[A-Za-z0-9_-]{6,}$/.test(id)) {
      return { provider: "youtube", id, embed_url: "https://www.youtube-nocookie.com/embed/" + id };
    }
  }
  if (host === "youtu.be") {
    const id = u.pathname.slice(1).split("/")[0];
    if (/^[A-Za-z0-9_-]{6,}$/.test(id)) {
      return { provider: "youtube", id, embed_url: "https://www.youtube-nocookie.com/embed/" + id };
    }
  }
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const id = (u.pathname.match(/(\d{5,})/) || [])[1];
    if (id) return { provider: "vimeo", id, embed_url: "https://player.vimeo.com/video/" + id };
  }
  if (/\.(mp4|webm)(\?|$)/i.test(url)) return { provider: "file", id: null, embed_url: url };
  return { provider: "link", id: null, embed_url: url };
}

export function renderVideoThumbnailSvg(template = {}, varsInput = {}) {
  const vars = personalisationVariables(varsInput);
  const bg = safeColor(template.bg_color, "#0f172a");
  const fg = safeColor(template.fg_color, "#ffffff");
  const accent = safeColor(template.accent_color, "#ea580c");
  const headline = fillTemplate(template.headline || "{{first_name}}, a short video for {{company}}", vars);
  const sub = fillTemplate(template.subheadline || "Recorded for {{full_name}}", vars);
  const alt = fillTemplate(template.alt_template ||
    "Video thumbnail for {{full_name}} at {{company}}. Select to watch the video.", vars);
  const bgUrl = safeHttpsUrl(template.bg_image_url);
  const headLines = wrapLines(headline, 34, 2);
  const headSvg = headLines.map((l, i) =>
    `<text x="320" y="${248 + i * 34}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="28" font-weight="700" fill="${fg}">${escXml(l)}</text>`).join("");
  const duration = clean(template.duration_label || "", 20);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360" role="img" aria-label="${escXml(alt)}">`
    + `<title>${escXml(alt)}</title><rect width="640" height="360" fill="${bg}"/>`
    + (bgUrl ? `<image href="${escXml(bgUrl)}" width="640" height="360" preserveAspectRatio="xMidYMid slice" opacity="0.55"/><rect width="640" height="360" fill="${bg}" opacity="0.35"/>` : "")
    + `<circle cx="320" cy="140" r="46" fill="${accent}"/>`
    + `<path d="M306 116 L306 164 L348 140 Z" fill="#ffffff"/>`
    + headSvg
    + `<text x="320" y="${248 + headLines.length * 34 + 6}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="18" fill="${fg}" opacity="0.85">${escXml(sub)}</text>`
    + (duration ? `<rect x="548" y="314" width="72" height="28" rx="6" fill="#000000" opacity="0.65"/><text x="584" y="333" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="15" fill="#ffffff">${escXml(duration)}</text>` : "")
    + `<circle cx="52" cy="52" r="26" fill="${accent}"/><text x="52" y="62" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" fill="#ffffff">${escXml(vars.logo_initial)}</text>`
    + `</svg>`;
  return { svg, alt, width: 640, height: 360, variables: vars };
}

export function renderVideoLandingHtml(template = {}, varsInput = {}) {
  const vars = personalisationVariables(varsInput);
  const headline = fillTemplate(template.headline || "{{first_name}}, a short video for {{company}}", vars);
  const sub = fillTemplate(template.subheadline || "Recorded for {{full_name}}", vars);
  const ctaLabel = clean(template.cta_label || "Book a call", 60);
  const ctaUrl = safeHttpsUrl(template.cta_url);
  const embed = parseVideoEmbed(template.video_url);
  let player = "";
  if (embed && (embed.provider === "youtube" || embed.provider === "vimeo")) {
    player = `<div class="frame"><iframe src="${escXml(embed.embed_url)}" title="${escXml(headline)}" allow="accelerometer; autoplay; encrypted-media; picture-in-picture" allowfullscreen></iframe></div>`;
  } else if (embed && embed.provider === "file") {
    player = `<div class="frame"><video controls preload="metadata" src="${escXml(embed.embed_url)}"></video></div>`;
  } else if (embed) {
    player = `<p><a class="cta" href="${escXml(embed.embed_url)}" rel="noopener noreferrer">Watch the video</a></p>`;
  } else {
    player = `<p class="muted">The video link for this page is not available right now.</p>`;
  }
  const accent = safeColor(template.accent_color, "#ea580c");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="robots" content="noindex, nofollow"><title>${escXml(headline)}</title>`
    + `<style>body{font-family:Arial,Helvetica,sans-serif;margin:0;background:#0f172a;color:#fff}`
    + `main{max-width:860px;margin:0 auto;padding:40px 20px 56px}h1{font-size:32px;line-height:1.25;overflow-wrap:break-word}`
    + `.muted{opacity:.8}.frame{position:relative;padding-top:56.25%;background:#000;border-radius:12px;overflow:hidden}`
    + `.frame iframe,.frame video{position:absolute;inset:0;width:100%;height:100%;border:0}`
    + `.cta{display:inline-block;margin-top:24px;background:${accent};color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:700}</style></head>`
    + `<body><main><h1>${escXml(headline)}</h1><p class="muted">${escXml(sub)}</p>${player}`
    + (ctaUrl ? `<p><a class="cta" href="${escXml(ctaUrl)}" rel="noopener noreferrer">${escXml(ctaLabel)}</a></p>` : "")
    + `</main></body></html>`;
}

const TABLES = [
  `CREATE TABLE IF NOT EXISTS pp_image_templates (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, template TEXT NOT NULL DEFAULT 'classic', headline TEXT, subheadline TEXT, alt_template TEXT, bg_color TEXT, fg_color TEXT, accent_color TEXT, width INTEGER NOT NULL DEFAULT 640, height INTEGER NOT NULL DEFAULT 360, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pp_video_templates (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, headline TEXT, subheadline TEXT, alt_template TEXT, cta_label TEXT, cta_url TEXT, video_url TEXT, bg_image_url TEXT, duration_label TEXT, bg_color TEXT, fg_color TEXT, accent_color TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pp_assets (id TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, org_id TEXT NOT NULL, kind TEXT NOT NULL, template_id TEXT, contact_id TEXT, dedupe_key TEXT, variables TEXT, alt_text TEXT, views INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(org_id, kind, dedupe_key))`,
  `CREATE INDEX IF NOT EXISTS idx_pp_assets_org ON pp_assets(org_id, kind, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS pp_global_lists (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pp_global_list_members (id TEXT PRIMARY KEY, list_id TEXT NOT NULL, org_id TEXT NOT NULL, email TEXT NOT NULL, first_name TEXT, last_name TEXT, company TEXT, title TEXT, source_org_id TEXT, contact_id TEXT, status TEXT NOT NULL DEFAULT 'active', block_reason TEXT, block_store TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(list_id, email))`,
  `CREATE INDEX IF NOT EXISTS idx_pp_glm_list ON pp_global_list_members(list_id, status, email)`,
  `CREATE TABLE IF NOT EXISTS pp_global_list_shares (id TEXT PRIMARY KEY, list_id TEXT NOT NULL, owner_org_id TEXT NOT NULL, workspace_org_id TEXT NOT NULL, permission TEXT NOT NULL DEFAULT 'view', created_at TEXT NOT NULL, UNIQUE(list_id, workspace_org_id))`,
  `CREATE TABLE IF NOT EXISTS pp_client_credit_balances (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, client_id TEXT NOT NULL, workspace_org_id TEXT, balance REAL NOT NULL DEFAULT 0, credit_limit REAL, low_balance_threshold REAL NOT NULL DEFAULT 50, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, client_id))`,
  `CREATE TABLE IF NOT EXISTS pp_client_credit_ledger (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, client_id TEXT NOT NULL, amount REAL NOT NULL, balance_after REAL NOT NULL, kind TEXT NOT NULL, reason TEXT, counterparty_client_id TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_pp_ccl_client ON pp_client_credit_ledger(org_id, client_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS pp_crm_custom_fields (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, entity TEXT NOT NULL DEFAULT 'deal', name TEXT NOT NULL, label TEXT, field_type TEXT NOT NULL DEFAULT 'text', options TEXT, required INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, entity, name))`,
  `CREATE TABLE IF NOT EXISTS pp_crm_custom_values (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, entity TEXT NOT NULL, record_id TEXT NOT NULL, field_name TEXT NOT NULL, value TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id, entity, record_id, field_name))`,
];

const CRM_AUDIT = {
  pipelines: "Exists: pipelines and stages tables, GET and POST /api/crm/pipelines (stages created with the pipeline), board UI showing the first pipeline. Gaps: no pipeline rename or delete, no stage add, rename, reorder or delete after creation, board does not switch between multiple pipelines.",
  deals: "Exists: deals table, GET list, POST create, PATCH (including stage move with activity, automation and webhook), DELETE. Gaps: no single-deal GET, no owner or assignee, no probability, no close-date reporting, no deal custom fields (added in this module), no duplicate detection.",
  tasks: "Exists: CRM tasks table with GET, POST, PATCH, DELETE, plus campaign manual tasks in tasks-steps.js. Gaps: no assignee on CRM tasks, no reminders, no recurring tasks, no task custom fields (definitions added in this module).",
  custom_fields: "Exists: lead custom variables (custom_variables and lead_custom_values in leads.js) with defaults and per-lead values, plus contacts.custom JSON. Gaps: variables are untyped, lead-only, with no select options or required flag. This module adds typed definitions and values for deal, contact and task records.",
};
const SYNC_AUDIT = {
  hubspot: {
    exists: "Token in org settings (Settings, Integrations), connection test against the contacts API, manual sync button. Sync pushes up to 100 contacts (search by email, then create or patch firstname, lastname, company, jobtitle) and up to 100 deals (always creates a new deal with dealname, amount, pipeline, dealstage).",
    gaps: "One-way push only, no pull, no incremental or scheduled sync, no field mapping UI, no associations between contacts, companies and deals, deals are not deduplicated or updated, no custom properties, no engagement or activity sync, no sync log or per-record error history beyond the immediate response, no OAuth (private app token only).",
  },
  pipedrive: {
    exists: "API token in org settings, connection test, manual sync button. Sync pushes up to 100 contacts as persons (exact email search, then create or update name, email, phone) and up to 100 deals (always creates, with title, value, currency, numeric stage id).",
    gaps: "One-way push only, no pull, no organisations, no person to deal linking, deals are not deduplicated or updated, no custom fields, no activities or notes, no field mapping, no scheduled sync, no sync log, token passed as a query parameter by the provider API design.",
  },
  shared: "Both syncs run synchronously from the settings button, cap at 100 records each, and report counts plus error strings. Neither stores external record ids, so repeat deal syncs create duplicates in the CRM. Fix order if depth is wanted: store external ids and upsert deals, add field mapping, then scheduled incremental sync with a log.",
};
const EXTENSION_INFO = {
  name: "Warmbly Lead Capture",
  version: "1.0.0",
  manifest_version: 3,
  description: "Save a lead from the profile or company page you are viewing into a Warmbly list or campaign. You review every field before anything is sent.",
  permissions: ["activeTab", "storage", "scripting"],
  host_permissions: ["https://warmbly.talltower100.workers.dev/*"],
  optional_host_permissions: ["https://*/*"],
  endpoints: [
    { method: "GET", path: "/api/lists", used_for: "Destination picker lists", exists: true, evidence: "Generic CRUD resource lists in src/index.js, org scoped, returns id and name plus contact_count." },
    { method: "GET", path: "/api/campaigns", used_for: "Destination picker campaigns", exists: true, evidence: "Generic CRUD resource campaigns in src/index.js, org scoped, returns id, name and list_id." },
    { method: "POST", path: "/api/contacts/import", used_for: "Save the reviewed lead", exists: true, evidence: "Dedicated import route in src/index.js: dedupes by lowercased email, returns imported, skipped and contact_ids, adds to list_id when given." },
    { method: "POST", path: "/api/chrome-extension/quick-action", used_for: "Quick actions added by this module: check a lead, save to a global list", exists: true, evidence: "Served by personalisation-plus.js once integrated." },
  ],
  install_steps: [
    "Open chrome://extensions in Chrome or any Chromium browser.",
    "Turn on Developer mode (top right).",
    "Click Load unpacked and choose the extension folder from the Warmbly repo (cloudflare/extension).",
    "Pin Warmbly Lead Capture from the puzzle-piece menu.",
    "Create an API key in Warmbly under Settings, then API keys, with write access to contacts.",
    "Click the extension icon, open Connection settings, confirm the Warmbly address, paste the API key, and save the connection.",
  ],
  packaging_note: "The extension is not published to the Chrome Web Store. The unpacked install needs no store account. Publishing needs a Chrome Web Store developer account, a privacy policy URL, store listing assets, and review; the manifest already declares only activeTab, storage and scripting plus the Warmbly host, with other origins optional and requested only for a self-hosted address.",
  privacy_note: "The popup reads only fields visible on the tab you clicked, shows them for review, and sends nothing until you click Save lead. There is no background collection, crawling or automation.",
};

export function createPersonalisationPlus(deps) {
  const { all, one, run, uid, nowISO, json, bodyJSON } = deps;
  const R = (method, path, summary, tag) => ({ method, path, summary, tag });
  const openapi = [
    R("GET", "/api/personalisation-plus", "Personalisation overview, variables and gated notes", "Personalisation"),
    R("GET", "/api/personalised-images", "List image templates", "Personalisation"),
    R("POST", "/api/personalised-images", "Create an image template", "Personalisation"),
    R("PATCH", "/api/personalised-images/{id}", "Update an image template", "Personalisation"),
    R("DELETE", "/api/personalised-images/{id}", "Delete an image template", "Personalisation"),
    R("POST", "/api/personalised-images/{id}/preview", "Preview a personalised image as SVG", "Personalisation"),
    R("GET", "/api/personalised-videos", "List video templates", "Personalisation"),
    R("POST", "/api/personalised-videos", "Create a video template", "Personalisation"),
    R("PATCH", "/api/personalised-videos/{id}", "Update a video template", "Personalisation"),
    R("DELETE", "/api/personalised-videos/{id}", "Delete a video template", "Personalisation"),
    R("POST", "/api/personalised-videos/{id}/preview", "Preview a personalised video thumbnail", "Personalisation"),
    R("POST", "/api/personalisation-plus/resolve", "Resolve personalized_image and video variables for a contact", "Personalisation"),
    R("GET", "/p/img/{publicId}.svg", "Public personalised image (opaque id)", "Personalisation"),
    R("GET", "/p/video/{publicId}.svg", "Public personalised video thumbnail (opaque id)", "Personalisation"),
    R("GET", "/p/v/{publicId}", "Public personalised video landing page (opaque id)", "Personalisation"),
    R("GET", "/api/global-lists", "List global lead lists including shared ones", "Global lists"),
    R("POST", "/api/global-lists", "Create a global lead list", "Global lists"),
    R("GET", "/api/global-lists/{id}", "Get a global list with members and shares", "Global lists"),
    R("PATCH", "/api/global-lists/{id}", "Rename a global list", "Global lists"),
    R("DELETE", "/api/global-lists/{id}", "Delete a global list", "Global lists"),
    R("POST", "/api/global-lists/{id}/members", "Add members (deduped, suppression checked)", "Global lists"),
    R("DELETE", "/api/global-lists/{id}/members/{memberId}", "Remove a member", "Global lists"),
    R("POST", "/api/global-lists/{id}/recheck", "Recheck members against suppression and block lists", "Global lists"),
    R("POST", "/api/global-lists/{id}/share", "Share with an agency-owned workspace", "Global lists"),
    R("DELETE", "/api/global-lists/{id}/share/{workspaceId}", "Remove a workspace share", "Global lists"),
    R("POST", "/api/global-lists/{id}/merge", "Merge another global list into this one", "Global lists"),
    R("POST", "/api/global-lists/{id}/attach-campaign", "Add active members to a campaign list", "Global lists"),
    R("GET", "/api/global-lists/{id}/export", "Export members as CSV", "Global lists"),
    R("GET", "/api/client-credits", "Client credit balances for the agency", "Client credits"),
    R("GET", "/api/client-credits/me", "Your own client credit balance", "Client credits"),
    R("POST", "/api/client-credits/{clientId}/allocate", "Allocate agency credits to a client", "Client credits"),
    R("POST", "/api/client-credits/{clientId}/revoke", "Return client credits to the agency pool", "Client credits"),
    R("POST", "/api/client-credits/transfer", "Transfer credits between clients", "Client credits"),
    R("POST", "/api/client-credits/{clientId}/debit", "Debit a client balance for a completed action", "Client credits"),
    R("PUT", "/api/client-credits/{clientId}/settings", "Set client credit limit and low-balance threshold", "Client credits"),
    R("GET", "/api/client-credits/{clientId}/ledger", "Client credit transfer ledger", "Client credits"),
    R("GET", "/api/crm-plus/audit", "Custom CRM depth audit", "CRM"),
    R("GET", "/api/crm-plus/sync-audit", "HubSpot and Pipedrive sync depth audit", "CRM"),
    R("GET", "/api/crm-plus/custom-fields", "List typed CRM custom field definitions", "CRM"),
    R("POST", "/api/crm-plus/custom-fields", "Create a typed CRM custom field", "CRM"),
    R("DELETE", "/api/crm-plus/custom-fields/{id}", "Delete a CRM custom field definition", "CRM"),
    R("GET", "/api/crm-plus/{entity}/{recordId}/custom-values", "Custom values for a CRM record", "CRM"),
    R("PUT", "/api/crm-plus/{entity}/{recordId}/custom-values", "Set custom values for a CRM record", "CRM"),
    R("GET", "/api/crm-plus/deals/{id}", "One deal with stage, tasks and custom values", "CRM"),
    R("GET", "/api/chrome-extension", "Chrome extension manifest, endpoints and install steps", "Extension"),
    R("POST", "/api/chrome-extension/quick-action", "Extension quick actions: check lead, save lead, save to global list", "Extension"),
  ];

  const opaqueId = () => {
    try {
      const bytes = crypto.getRandomValues(new Uint8Array(18));
      return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    } catch { return uid().replace(/-/g, "") + uid().replace(/-/g, "").slice(0, 8); }
  };
  async function dedupeKey(parts) {
    const text = parts.join("|");
    if (deps.sha256Hex) { try { return (await deps.sha256Hex(text)).slice(0, 40); } catch {} }
    let h = 0; for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
    return "h" + (h >>> 0).toString(16) + "-" + text.length;
  }
  async function contactVars(env, orgId, d) {
    let contact = null;
    if (d.contact_id) {
      contact = await one(env, `SELECT * FROM contacts WHERE id=? AND org_id=?`, d.contact_id, orgId).catch(() => null);
      if (!contact) return { error: failCode("Contact not found.", 404, "not_found") };
    } else if (d.email) {
      contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND lower(email)=?`,
        orgId, String(d.email).trim().toLowerCase()).catch(() => null);
    }
    const vars = { ...(contact || {}), ...(d.variables || {}), ...(d.vars || {}) };
    for (const k of ["first_name", "last_name", "company", "title", "role", "sender_name", "email"]) {
      if (d[k] !== undefined) vars[k] = d[k];
    }
    return { contact, vars };
  }
  async function ensureAsset(env, orgId, kind, template, contact, vars) {
    const key = await dedupeKey([kind, template.id, contact?.id || "",
      vars.email || "", vars.first_name || "", vars.company || "", vars.role || vars.title || ""]);
    const existing = await one(env,
      `SELECT * FROM pp_assets WHERE org_id=? AND kind=? AND dedupe_key=?`, orgId, kind, key);
    if (existing) return existing;
    const rendered = kind === "image"
      ? renderPersonalisedImageSvg(template, vars)
      : renderVideoThumbnailSvg(template, vars);
    const row = { id: uid(), public_id: opaqueId(), org_id: orgId, kind,
      template_id: template.id, contact_id: contact?.id || null, dedupe_key: key,
      variables: JSON.stringify(personalisationVariables(vars)), alt_text: rendered.alt,
      views: 0, created_at: nowISO() };
    await run(env, `INSERT INTO pp_assets (id, public_id, org_id, kind, template_id, contact_id, dedupe_key, variables, alt_text, views, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,0,?)`, row.id, row.public_id, row.org_id, row.kind, row.template_id,
      row.contact_id, row.dedupe_key, row.variables, row.alt_text, row.created_at);
    return row;
  }
  const originOf = (req, d) => {
    const given = safeHttpsUrl(d?.origin || d?.base_url);
    if (given) return given.replace(/\/$/, "");
    try { return new URL(req.url).origin; } catch { return ""; }
  };

  // ---- template CRUD (images and videos share the shape) ----
  const TEMPLATE_KINDS = {
    "personalised-images": { table: "pp_image_templates", kind: "image",
      fields: ["name", "template", "headline", "subheadline", "alt_template", "bg_color", "fg_color", "accent_color", "width", "height"] },
    "personalised-videos": { table: "pp_video_templates", kind: "video",
      fields: ["name", "headline", "subheadline", "alt_template", "cta_label", "cta_url", "video_url", "bg_image_url", "duration_label", "bg_color", "fg_color", "accent_color"] },
  };
  function validateTemplate(kind, d, partial) {
    if (!partial && !clean(d.name)) return "Name is required.";
    if (kind === "image" && d.template !== undefined && !IMAGE_TEMPLATES.includes(d.template)) {
      return "Template must be one of: " + IMAGE_TEMPLATES.join(", ") + ".";
    }
    for (const f of ["bg_color", "fg_color", "accent_color"]) {
      if (d[f] && safeColor(d[f], null) === null) return f + " must be a hex colour like #ea580c.";
    }
    for (const f of ["cta_url", "video_url", "bg_image_url"]) {
      if (d[f] && !safeHttpsUrl(d[f])) return f + " must be an https URL.";
    }
    return null;
  }
  async function templateRoutes(req, env, url, seg, auth) {
    const cfg = TEMPLATE_KINDS[seg[1]];
    if (!cfg) return null;
    const method = req.method;
    if (method === "GET" && !seg[2]) {
      return json(await all(env, `SELECT * FROM ${cfg.table} WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, auth.org_id));
    }
    if (method === "POST" && !seg[2]) {
      const w = requireWrite(auth); if (w) return w;
      const d = await bodyJSON(req);
      const err = validateTemplate(cfg.kind, d, false);
      if (err) return failCode(err, 400, "invalid_template");
      const id = uid(), t = nowISO();
      const cols = ["id", "org_id"], vals = [id, auth.org_id];
      for (const f of cfg.fields) {
        if (d[f] === undefined) continue;
        cols.push(f); vals.push(typeof d[f] === "string" ? clean(d[f], 500) : d[f]);
      }
      cols.push("created_at", "updated_at"); vals.push(t, t);
      await run(env, `INSERT INTO ${cfg.table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...vals);
      return json(await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, id, auth.org_id), 201);
    }
    if (!seg[2]) return failCode("Not found.", 404, "not_found");
    const row = await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, seg[2], auth.org_id);
    if (!row) return failCode("Template not found.", 404, "not_found");
    if (method === "GET" && !seg[3]) return json(row);
    if (method === "POST" && seg[3] === "preview") {
      const d = await bodyJSON(req);
      const { contact, vars, error } = await contactVars(env, auth.org_id, d);
      if (error) return error;
      const merged = { ...row, ...(d.template_overrides || {}) };
      const rendered = cfg.kind === "image"
        ? renderPersonalisedImageSvg(merged, vars)
        : renderVideoThumbnailSvg(merged, vars);
      const asset = d.persist ? await ensureAsset(env, auth.org_id, cfg.kind, row, contact, vars) : null;
      const origin = originOf(req, d);
      return json({ svg: rendered.svg, alt: rendered.alt, width: rendered.width, height: rendered.height,
        variables: rendered.variables,
        data_uri: "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(rendered.svg))),
        public_url: asset ? origin + (cfg.kind === "image" ? "/p/img/" + asset.public_id + ".svg"
          : "/p/video/" + asset.public_id + ".svg") : null,
        landing_url: asset && cfg.kind === "video" ? origin + "/p/v/" + asset.public_id : null });
    }
    const w = requireWrite(auth); if (w) return w;
    if (method === "PATCH" || method === "PUT") {
      const d = await bodyJSON(req);
      const err = validateTemplate(cfg.kind, d, true);
      if (err) return failCode(err, 400, "invalid_template");
      const sets = [], vals = [];
      for (const f of cfg.fields) {
        if (d[f] === undefined) continue;
        sets.push(f + "=?"); vals.push(typeof d[f] === "string" ? clean(d[f], 500) : d[f]);
      }
      if (!sets.length) return failCode("Nothing to update.", 400, "nothing_to_update");
      sets.push("updated_at=?"); vals.push(nowISO(), seg[2], auth.org_id);
      await run(env, `UPDATE ${cfg.table} SET ${sets.join(",")} WHERE id=? AND org_id=?`, ...vals);
      return json(await one(env, `SELECT * FROM ${cfg.table} WHERE id=? AND org_id=?`, seg[2], auth.org_id));
    }
    if (method === "DELETE") {
      await run(env, `DELETE FROM pp_assets WHERE template_id=? AND org_id=?`, seg[2], auth.org_id);
      await run(env, `DELETE FROM ${cfg.table} WHERE id=? AND org_id=?`, seg[2], auth.org_id);
      return json({ deleted: true });
    }
    return failCode("Not found.", 404, "not_found");
  }

  async function resolveRoute(req, env, auth) {
    const d = await bodyJSON(req);
    const { contact, vars, error } = await contactVars(env, auth.org_id, d);
    if (error) return error;
    const origin = originOf(req, d);
    const out = { variables: personalisationVariables(vars) };
    const imageId = d.image_template_id || d.template_id;
    if (imageId) {
      const tpl = await one(env, `SELECT * FROM pp_image_templates WHERE id=? AND org_id=?`, imageId, auth.org_id);
      if (!tpl) return failCode("Image template not found.", 404, "not_found");
      const asset = await ensureAsset(env, auth.org_id, "image", tpl, contact, vars);
      out.personalized_image = origin + "/p/img/" + asset.public_id + ".svg";
      out.personalized_image_alt = asset.alt_text;
      out.personalized_image_html = `<img src="${out.personalized_image}" alt="${escXml(asset.alt_text)}" width="640" style="max-width:100%;height:auto">`;
    }
    if (d.video_template_id) {
      const tpl = await one(env, `SELECT * FROM pp_video_templates WHERE id=? AND org_id=?`, d.video_template_id, auth.org_id);
      if (!tpl) return failCode("Video template not found.", 404, "not_found");
      const asset = await ensureAsset(env, auth.org_id, "video", tpl, contact, vars);
      out.personalized_video_thumbnail = origin + "/p/video/" + asset.public_id + ".svg";
      out.personalized_video_url = origin + "/p/v/" + asset.public_id;
      out.personalized_video_alt = asset.alt_text;
      out.personalized_video_html = `<a href="${out.personalized_video_url}"><img src="${out.personalized_video_thumbnail}" alt="${escXml(asset.alt_text)}" width="640" style="max-width:100%;height:auto"></a>`;
    }
    if (!imageId && !d.video_template_id) {
      return failCode("Provide image_template_id and/or video_template_id.", 400, "template_required");
    }
    out.note = "Use {{personalized_image}}, {{personalized_video_thumbnail}} and {{personalized_video_url}} in campaign copy; the send path resolves them per contact through this endpoint.";
    return json(out);
  }

  // ---- global lead lists ----
  async function ownedWorkspace(env, auth, workspaceId) {
    if (!workspaceId) return false;
    if (workspaceId === auth.org_id) return true;
    const org = await one(env, `SELECT id, agency_org_id FROM organizations WHERE id=?`, workspaceId).catch(() => null);
    if (org && org.agency_org_id === auth.org_id) return true;
    try {
      const grouped = await one(env, `SELECT m.id FROM workspace_group_members m JOIN workspace_groups g ON g.id=m.group_id
        WHERE m.org_id=? AND g.owner_org_id=?`, workspaceId, auth.org_id);
      if (grouped) return true;
    } catch {}
    return false;
  }
  async function globalListAccess(env, auth, id) {
    const list = await one(env, `SELECT * FROM pp_global_lists WHERE id=?`, id);
    if (!list) return null;
    if (list.org_id === auth.org_id) return { list, access: "owner" };
    const share = await one(env, `SELECT * FROM pp_global_list_shares WHERE list_id=? AND workspace_org_id=?`,
      id, auth.org_id).catch(() => null);
    if (share) return { list, access: share.permission === "edit" ? "edit" : "view" };
    return null;
  }
  async function memberBlock(env, orgIds, email) {
    for (const orgId of [...new Set(orgIds.filter(Boolean))]) {
      const hit = await findBlock(one, env, orgId, email).catch(() => null);
      if (hit) return hit;
    }
    return null;
  }
  async function addMembers(env, auth, list, rows) {
    let added = 0, duplicates = 0, invalid = 0, suppressed = 0;
    const seen = new Set();
    for (const raw of (rows || []).slice(0, 2000)) {
      const email = clean(raw.email || raw, 160).toLowerCase();
      if (!isEmail(email)) { invalid++; continue; }
      if (seen.has(email)) { duplicates++; continue; }
      seen.add(email);
      const existing = await one(env, `SELECT id FROM pp_global_list_members WHERE list_id=? AND email=?`, list.id, email);
      if (existing) { duplicates++; continue; }
      const block = await memberBlock(env, [list.org_id, auth.org_id], email);
      const status = block ? (block.store === "blocklist" ? "blocked" : "suppressed") : "active";
      if (block) suppressed++;
      const t = nowISO();
      await run(env, `INSERT INTO pp_global_list_members (id, list_id, org_id, email, first_name, last_name, company, title, source_org_id, contact_id, status, block_reason, block_store, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, uid(), list.id, list.org_id, email,
        clean(raw.first_name || "", 80) || null, clean(raw.last_name || "", 80) || null,
        clean(raw.company || "", 120) || null, clean(raw.title || raw.role || "", 120) || null,
        auth.org_id, raw.contact_id || null, status,
        block ? clean(block.reason || block.store || "blocked", 120) : null,
        block ? block.store : null, t, t);
      added++;
    }
    await run(env, `UPDATE pp_global_lists SET updated_at=? WHERE id=?`, nowISO(), list.id);
    return { added, duplicates, invalid, suppressed_or_blocked: suppressed };
  }
  async function listSummary(env, auth, list, access) {
    const counts = await all(env, `SELECT status, COUNT(*) AS n FROM pp_global_list_members WHERE list_id=? GROUP BY status`, list.id);
    const by = Object.fromEntries(counts.map((r) => [r.status, r.n]));
    const shares = list.org_id === auth.org_id
      ? await all(env, `SELECT s.*, o.name AS workspace_name FROM pp_global_list_shares s LEFT JOIN organizations o ON o.id=s.workspace_org_id WHERE s.list_id=?`, list.id).catch(() => [])
      : [];
    return { ...list, access, member_count: counts.reduce((s, r) => s + r.n, 0),
      active_count: by.active || 0, suppressed_count: (by.suppressed || 0) + (by.blocked || 0), shares };
  }
  const csvCell = (v) => '"' + String(v ?? "").replace(/"/g, '""') + '"';

  async function globalListRoutes(req, env, url, seg, auth) {
    const method = req.method;
    if (method === "GET" && !seg[2]) {
      const owned = await all(env, `SELECT * FROM pp_global_lists WHERE org_id=? ORDER BY created_at DESC LIMIT 200`, auth.org_id);
      const shared = await all(env, `SELECT l.*, s.permission FROM pp_global_lists l
        JOIN pp_global_list_shares s ON s.list_id=l.id WHERE s.workspace_org_id=? ORDER BY l.created_at DESC LIMIT 200`, auth.org_id).catch(() => []);
      const out = [];
      for (const l of owned) out.push(await listSummary(env, auth, l, "owner"));
      for (const l of shared) out.push(await listSummary(env, auth, l, l.permission === "edit" ? "edit" : "view"));
      return json(out);
    }
    if (method === "POST" && !seg[2]) {
      const w = requireWrite(auth); if (w) return w;
      const d = await bodyJSON(req);
      if (!clean(d.name)) return failCode("Name is required.", 400, "name_required");
      const id = uid(), t = nowISO();
      await run(env, `INSERT INTO pp_global_lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
        id, auth.org_id, clean(d.name, 160), clean(d.description || "", 500) || null, t, t);
      const list = await one(env, `SELECT * FROM pp_global_lists WHERE id=?`, id);
      let importResult = null;
      if (Array.isArray(d.members) && d.members.length) importResult = await addMembers(env, auth, list, d.members);
      return json({ ...(await listSummary(env, auth, list, "owner")), import: importResult }, 201);
    }
    if (!seg[2]) return failCode("Not found.", 404, "not_found");
    const found = await globalListAccess(env, auth, seg[2]);
    if (!found) return failCode("Global list not found.", 404, "not_found");
    const { list, access } = found;
    const canEdit = access === "owner" || access === "edit";
    if (method === "GET" && !seg[3]) {
      const limit = pageLimit(url, 200, 1000);
      const members = await all(env, `SELECT * FROM pp_global_list_members WHERE list_id=? ORDER BY email LIMIT ?`, list.id, limit);
      return json({ ...(await listSummary(env, auth, list, access)), members });
    }
    if (method === "GET" && seg[3] === "export") {
      const members = await all(env, `SELECT * FROM pp_global_list_members WHERE list_id=? ORDER BY email LIMIT 10000`, list.id);
      const csv = ["email,first_name,last_name,company,title,status,block_reason"]
        .concat(members.map((m) => [m.email, m.first_name, m.last_name, m.company, m.title, m.status, m.block_reason].map(csvCell).join(",")))
        .join("\n") + "\n";
      if (url.searchParams.get("format") === "csv") {
        return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="global-list.csv"' } });
      }
      return json({ filename: clean(list.name, 80).replace(/[^A-Za-z0-9]+/g, "-") + ".csv", csv, count: members.length });
    }
    const w = requireWrite(auth); if (w) return w;
    if ((method === "PATCH" || method === "PUT") && !seg[3]) {
      if (!canEdit) return failCode("This shared list is view only.", 403, "view_only");
      const d = await bodyJSON(req);
      await run(env, `UPDATE pp_global_lists SET name=?, description=?, updated_at=? WHERE id=?`,
        clean(d.name || list.name, 160), d.description === undefined ? list.description : clean(d.description, 500) || null,
        nowISO(), list.id);
      return json(await listSummary(env, auth, await one(env, `SELECT * FROM pp_global_lists WHERE id=?`, list.id), access));
    }
    if (method === "DELETE" && !seg[3]) {
      if (access !== "owner") return failCode("Only the owning workspace can delete this list.", 403, "forbidden");
      await run(env, `DELETE FROM pp_global_list_members WHERE list_id=?`, list.id);
      await run(env, `DELETE FROM pp_global_list_shares WHERE list_id=?`, list.id);
      await run(env, `DELETE FROM pp_global_lists WHERE id=? AND org_id=?`, list.id, auth.org_id);
      return json({ deleted: true });
    }
    if (method === "POST" && seg[3] === "members") {
      if (!canEdit) return failCode("This shared list is view only.", 403, "view_only");
      const d = await bodyJSON(req);
      let rows = Array.isArray(d.members) ? d.members
        : Array.isArray(d.emails) ? d.emails.map((email) => ({ email }))
        : typeof d.emails === "string" ? d.emails.split(/[\s,;]+/).filter(Boolean).map((email) => ({ email })) : [];
      if (d.from_list_id) {
        const src = await one(env, `SELECT * FROM lists WHERE id=? AND org_id=?`, d.from_list_id, auth.org_id);
        if (!src) return failCode("Source list not found in this workspace.", 404, "not_found");
        rows = rows.concat(await all(env, `SELECT c.id AS contact_id, c.email, c.first_name, c.last_name, c.company, c.title
          FROM list_contacts lc JOIN contacts c ON c.id=lc.contact_id WHERE lc.org_id=? AND lc.list_id=? LIMIT 2000`, auth.org_id, src.id));
      }
      if (d.from_campaign_id) {
        const camp = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, d.from_campaign_id, auth.org_id);
        if (!camp) return failCode("Source campaign not found in this workspace.", 404, "not_found");
        if (!camp.list_id) return failCode("That campaign has no list yet, so there are no members to copy.", 400, "campaign_has_no_list");
        rows = rows.concat(await all(env, `SELECT c.id AS contact_id, c.email, c.first_name, c.last_name, c.company, c.title
          FROM list_contacts lc JOIN contacts c ON c.id=lc.contact_id WHERE lc.org_id=? AND lc.list_id=? LIMIT 2000`, auth.org_id, camp.list_id));
      }
      if (!rows.length) return failCode("Provide members, emails, from_list_id or from_campaign_id.", 400, "members_required");
      return json(await addMembers(env, auth, list, rows));
    }
    if (method === "DELETE" && seg[3] === "members" && seg[4]) {
      if (!canEdit) return failCode("This shared list is view only.", 403, "view_only");
      await run(env, `DELETE FROM pp_global_list_members WHERE id=? AND list_id=?`, seg[4], list.id);
      return json({ removed: true });
    }
    if (method === "POST" && seg[3] === "recheck") {
      if (!canEdit) return failCode("This shared list is view only.", 403, "view_only");
      const members = await all(env, `SELECT * FROM pp_global_list_members WHERE list_id=? LIMIT 5000`, list.id);
      let changed = 0;
      for (const m of members) {
        const block = await memberBlock(env, [list.org_id, auth.org_id], m.email);
        const status = block ? (block.store === "blocklist" ? "blocked" : "suppressed") : "active";
        if (status !== m.status) changed++;
        await run(env, `UPDATE pp_global_list_members SET status=?, block_reason=?, block_store=?, updated_at=? WHERE id=?`,
          status, block ? clean(block.reason || block.store, 120) : null, block ? block.store : null, nowISO(), m.id);
      }
      return json({ checked: members.length, changed,
        note: "Suppressed and blocked members stay on the list for visibility and are skipped when attaching to a campaign." });
    }
    if (method === "POST" && seg[3] === "share") {
      if (access !== "owner") return failCode("Only the owning workspace can share this list.", 403, "forbidden");
      const d = await bodyJSON(req);
      const workspaceId = d.workspace_id || d.workspace_org_id;
      if (!workspaceId || workspaceId === auth.org_id) return failCode("Choose another workspace to share with.", 400, "workspace_required");
      if (!(await ownedWorkspace(env, auth, workspaceId))) {
        return failCode("You can only share with workspaces your agency owns.", 403, "workspace_not_owned");
      }
      const permission = d.permission === "edit" ? "edit" : "view";
      await run(env, `INSERT INTO pp_global_list_shares (id, list_id, owner_org_id, workspace_org_id, permission, created_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(list_id, workspace_org_id) DO UPDATE SET permission=excluded.permission`,
        uid(), list.id, auth.org_id, workspaceId, permission, nowISO());
      return json(await listSummary(env, auth, list, access));
    }
    if (method === "DELETE" && seg[3] === "share" && seg[4]) {
      if (access !== "owner") return failCode("Only the owning workspace can change sharing.", 403, "forbidden");
      await run(env, `DELETE FROM pp_global_list_shares WHERE list_id=? AND workspace_org_id=?`, list.id, seg[4]);
      return json({ removed: true });
    }
    if (method === "POST" && seg[3] === "merge") {
      if (!canEdit) return failCode("This shared list is view only.", 403, "view_only");
      const d = await bodyJSON(req);
      const sourceId = d.source_id || d.source_list_id;
      const src = sourceId ? await globalListAccess(env, auth, sourceId) : null;
      if (!src || src.list.id === list.id) return failCode("Choose a different source global list you can access.", 400, "source_required");
      const rows = await all(env, `SELECT * FROM pp_global_list_members WHERE list_id=? LIMIT 5000`, src.list.id);
      const result = await addMembers(env, auth, list, rows);
      if (d.delete_source && src.access === "owner") {
        await run(env, `DELETE FROM pp_global_list_members WHERE list_id=?`, src.list.id);
        await run(env, `DELETE FROM pp_global_list_shares WHERE list_id=?`, src.list.id);
        await run(env, `DELETE FROM pp_global_lists WHERE id=? AND org_id=?`, src.list.id, auth.org_id);
      }
      return json({ merged_from: src.list.name, ...result });
    }
    if (method === "POST" && seg[3] === "attach-campaign") {
      const d = await bodyJSON(req);
      const camp = await one(env, `SELECT * FROM campaigns WHERE id=? AND org_id=?`, d.campaign_id, auth.org_id);
      if (!camp) return failCode("Campaign not found in this workspace.", 404, "not_found");
      let listId = camp.list_id;
      if (!listId) {
        listId = uid();
        const t = nowISO();
        await run(env, `INSERT INTO lists (id, org_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
          listId, auth.org_id, clean(list.name, 160), "Created from a global lead list.", t, t);
        await run(env, `UPDATE campaigns SET list_id=?, updated_at=? WHERE id=? AND org_id=?`, listId, t, camp.id, auth.org_id);
      }
      const members = await all(env, `SELECT * FROM pp_global_list_members WHERE list_id=? ORDER BY email LIMIT 5000`, list.id);
      let added = 0, already = 0, skippedSuppressed = 0, createdContacts = 0;
      for (const m of members) {
        if (m.status !== "active") { skippedSuppressed++; continue; }
        const block = await memberBlock(env, [auth.org_id], m.email);
        if (block) { skippedSuppressed++; continue; }
        let contact = await one(env, `SELECT id FROM contacts WHERE org_id=? AND lower(email)=?`, auth.org_id, m.email);
        if (!contact) {
          const cid = uid(), t = nowISO();
          await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,'active',?,?)`, cid, auth.org_id, m.email, m.first_name, m.last_name, m.company, m.title, t, t);
          contact = { id: cid }; createdContacts++;
        }
        const existing = await one(env, `SELECT id FROM list_contacts WHERE list_id=? AND contact_id=?`, listId, contact.id);
        if (existing) { already++; continue; }
        await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
          uid(), auth.org_id, listId, contact.id, nowISO());
        added++;
      }
      return json({ campaign_id: camp.id, list_id: listId, added, already_in_campaign: already,
        skipped_suppressed_or_blocked: skippedSuppressed, created_contacts: createdContacts });
    }
    return failCode("Not found.", 404, "not_found");
  }

  // ---- white-label client credits ----
  async function clientRow(env, auth, clientId) {
    return one(env, `SELECT * FROM clients WHERE id=? AND org_id=?`, clientId, auth.org_id).catch(() => null);
  }
  async function ensureClientBalance(env, auth, client) {
    const t = nowISO();
    await run(env, `INSERT OR IGNORE INTO pp_client_credit_balances
      (id, org_id, client_id, workspace_org_id, balance, low_balance_threshold, created_at, updated_at)
      VALUES (?,?,?,?,0,50,?,?)`, uid(), auth.org_id, client.id, client.workspace_org_id || null, t, t);
    if (client.workspace_org_id) {
      await run(env, `UPDATE pp_client_credit_balances SET workspace_org_id=? WHERE org_id=? AND client_id=?`,
        client.workspace_org_id, auth.org_id, client.id);
    }
    return one(env, `SELECT * FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`, auth.org_id, client.id);
  }
  const presentBalance = (b, client) => b && ({
    client_id: b.client_id, client_name: client?.name || null,
    workspace_org_id: b.workspace_org_id, balance: round4(b.balance),
    credit_limit: b.credit_limit == null ? null : round4(b.credit_limit),
    low_balance_threshold: round4(b.low_balance_threshold ?? 50),
    low_balance: round4(b.balance) <= round4(b.low_balance_threshold ?? 50),
    updated_at: b.updated_at,
  });
  async function ledgerClient(env, auth, clientId, amount, balanceAfter, kind, reason, counterparty) {
    await run(env, `INSERT INTO pp_client_credit_ledger (id, org_id, client_id, amount, balance_after, kind, reason, counterparty_client_id, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, uid(), auth.org_id, clientId, round4(amount), round4(balanceAfter),
      kind, clean(reason || kind, 200), counterparty || null, nowISO());
  }
  // Debit a client allocation after a paid action succeeds. Exported on the
  // module object so the coordinator can wire it into credit-consuming
  // actions for client workspaces. Throws code insufficient_client_credits.
  async function debitClientCredits(env, agencyOrgId, clientId, amount, reason) {
    const amt = round4(amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      const e = new Error("Credit amount must be a positive number."); e.code = "invalid_amount"; e.status = 400; throw e;
    }
    const upd = await run(env, `UPDATE pp_client_credit_balances SET balance=round(balance-?,4), updated_at=?
      WHERE org_id=? AND client_id=? AND balance>=?`, amt, nowISO(), agencyOrgId, clientId, amt);
    const changed = Number(upd?.meta?.changes ?? upd?.changes ?? 0);
    if (!changed) {
      const row = await one(env, `SELECT balance FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`, agencyOrgId, clientId);
      const e = new Error("This client does not have enough allocated credits. Ask the agency to allocate more.");
      e.code = "insufficient_client_credits"; e.status = 402; e.balance = round4(row?.balance || 0); e.required = amt;
      throw e;
    }
    const row = await one(env, `SELECT * FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`, agencyOrgId, clientId);
    await ledgerClient(env, { org_id: agencyOrgId }, clientId, -amt, row.balance, "usage", reason || "Credit use", null);
    return { ok: true, debited: amt, balance: round4(row.balance),
      low_balance: round4(row.balance) <= round4(row.low_balance_threshold ?? 50) };
  }

  async function clientCreditRoutes(req, env, url, seg, auth) {
    const method = req.method;
    if (method === "GET" && seg[2] === "me") {
      let row = null, client = null;
      if (auth.client_id) {
        row = await one(env, `SELECT * FROM pp_client_credit_balances WHERE client_id=?`, auth.client_id).catch(() => null);
      }
      if (!row) {
        row = await one(env, `SELECT * FROM pp_client_credit_balances WHERE workspace_org_id=? ORDER BY updated_at DESC`, auth.org_id).catch(() => null);
      }
      if (!row && auth.email) {
        client = await one(env, `SELECT * FROM clients WHERE lower(email)=? ORDER BY created_at DESC`,
          String(auth.email).toLowerCase()).catch(() => null);
        if (client) row = await one(env, `SELECT * FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`,
          client.org_id, client.id).catch(() => null);
      }
      if (!row) {
        return json({ allocated: false, balance: 0, low_balance: true,
          note: "No credits have been allocated to this client yet. Allocations are made by the agency from its own credit pool. No card is charged here." });
      }
      if (!client) client = await one(env, `SELECT * FROM clients WHERE id=?`, row.client_id).catch(() => null);
      const ledger = await all(env, `SELECT * FROM pp_client_credit_ledger WHERE org_id=? AND client_id=? ORDER BY created_at DESC LIMIT 50`,
        row.org_id, row.client_id).catch(() => []);
      return json({ allocated: true, ...presentBalance(row, client), ledger,
        note: "Credits are allocated by your agency. No card is charged here." });
    }
    if (method === "GET" && !seg[2]) {
      const clients = await all(env, `SELECT * FROM clients WHERE org_id=? ORDER BY name LIMIT 500`, auth.org_id).catch(() => null);
      if (!clients) return failCode("Client access is not set up yet. Create clients first, then allocate credits.", 503, "clients_not_configured");
      const out = [];
      for (const c of clients) out.push(presentBalance(await ensureClientBalance(env, auth, c), c));
      let agencyBalance = null;
      try { agencyBalance = await creditBalance(env, auth.org_id); } catch {}
      return json({ agency_balance: agencyBalance, clients: out,
        note: "Allocating moves credits out of the agency pool into a client balance. Revoking returns them. No card is charged here." });
    }
    if (method === "POST" && seg[2] === "transfer") {
      const w = requireWrite(auth); if (w) return w;
      const r = requireRole(auth, ["owner", "admin"]); if (r) return r;
      const d = await bodyJSON(req);
      const amt = round4(d.amount);
      if (!Number.isFinite(amt) || amt <= 0) return failCode("Amount must be a positive number.", 400, "invalid_amount");
      if (!d.from_client_id || !d.to_client_id || d.from_client_id === d.to_client_id) {
        return failCode("Choose two different clients.", 400, "clients_required");
      }
      const from = await clientRow(env, auth, d.from_client_id);
      const to = await clientRow(env, auth, d.to_client_id);
      if (!from || !to) return failCode("Client not found.", 404, "not_found");
      const fromBal = await ensureClientBalance(env, auth, from);
      const toBal = await ensureClientBalance(env, auth, to);
      if (toBal.credit_limit != null && round4(toBal.balance + amt) > round4(toBal.credit_limit)) {
        return failCode("That transfer would exceed the receiving client credit limit.", 400, "credit_limit_exceeded",
          { credit_limit: round4(toBal.credit_limit), balance: round4(toBal.balance) });
      }
      const upd = await run(env, `UPDATE pp_client_credit_balances SET balance=round(balance-?,4), updated_at=?
        WHERE org_id=? AND client_id=? AND balance>=?`, amt, nowISO(), auth.org_id, from.id, amt);
      if (!Number(upd?.meta?.changes ?? upd?.changes ?? 0)) {
        return failCode("The sending client does not have enough allocated credits.", 402, "insufficient_client_credits",
          { balance: round4(fromBal.balance), required: amt });
      }
      await run(env, `UPDATE pp_client_credit_balances SET balance=round(balance+?,4), updated_at=? WHERE org_id=? AND client_id=?`,
        amt, nowISO(), auth.org_id, to.id);
      const newFrom = await one(env, `SELECT * FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`, auth.org_id, from.id);
      const newTo = await one(env, `SELECT * FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`, auth.org_id, to.id);
      await ledgerClient(env, auth, from.id, -amt, newFrom.balance, "transfer_out", d.reason || "Transfer to " + to.name, to.id);
      await ledgerClient(env, auth, to.id, amt, newTo.balance, "transfer_in", d.reason || "Transfer from " + from.name, from.id);
      return json({ from: presentBalance(newFrom, from), to: presentBalance(newTo, to) });
    }
    if (!seg[2]) return failCode("Not found.", 404, "not_found");
    const client = await clientRow(env, auth, seg[2]);
    if (!client) return failCode("Client not found.", 404, "not_found");
    if (method === "GET" && seg[3] === "ledger") {
      const bal = await ensureClientBalance(env, auth, client);
      const ledger = await all(env, `SELECT * FROM pp_client_credit_ledger WHERE org_id=? AND client_id=? ORDER BY created_at DESC LIMIT ?`,
        auth.org_id, client.id, pageLimit(url, 100, 500));
      return json({ ...presentBalance(bal, client), ledger });
    }
    const w = requireWrite(auth); if (w) return w;
    const r = requireRole(auth, ["owner", "admin"]); if (r) return r;
    const d = await bodyJSON(req);
    if ((method === "PUT" || method === "PATCH" || method === "POST") && seg[3] === "settings") {
      const bal = await ensureClientBalance(env, auth, client);
      const limit = d.credit_limit === null || d.credit_limit === "" ? null : round4(d.credit_limit);
      const threshold = d.low_balance_threshold === undefined ? bal.low_balance_threshold : round4(d.low_balance_threshold);
      if (limit !== null && (!Number.isFinite(limit) || limit < 0)) return failCode("Credit limit must be zero or more, or blank for no limit.", 400, "invalid_limit");
      if (!Number.isFinite(threshold) || threshold < 0) return failCode("Low-balance threshold must be zero or more.", 400, "invalid_threshold");
      await run(env, `UPDATE pp_client_credit_balances SET credit_limit=?, low_balance_threshold=?, updated_at=? WHERE org_id=? AND client_id=?`,
        limit, threshold, nowISO(), auth.org_id, client.id);
      return json(presentBalance(await one(env, `SELECT * FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`, auth.org_id, client.id), client));
    }
    const amt = round4(d.amount);
    if (method === "POST" && ["allocate", "revoke", "debit"].includes(seg[3])) {
      if (!Number.isFinite(amt) || amt <= 0) return failCode("Amount must be a positive number.", 400, "invalid_amount");
      const bal = await ensureClientBalance(env, auth, client);
      if (seg[3] === "allocate") {
        if (bal.credit_limit != null && round4(bal.balance + amt) > round4(bal.credit_limit)) {
          return failCode("That allocation would exceed this client credit limit.", 400, "credit_limit_exceeded",
            { credit_limit: round4(bal.credit_limit), balance: round4(bal.balance) });
        }
        try {
          await debitCredits(env, auth.org_id, amt, "Allocated to client " + client.name, { client_id: client.id });
        } catch (e) {
          return failCode(e.message || "Agency credit pool cannot cover this allocation.", e.status || 402,
            e.code || "insufficient_credits", { balance: e.balance ?? null, required: amt });
        }
        await run(env, `UPDATE pp_client_credit_balances SET balance=round(balance+?,4), updated_at=? WHERE org_id=? AND client_id=?`,
          amt, nowISO(), auth.org_id, client.id);
        const after = await one(env, `SELECT * FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`, auth.org_id, client.id);
        await ledgerClient(env, auth, client.id, amt, after.balance, "allocation", d.reason || "Agency allocation", null);
        let agencyBalance = null; try { agencyBalance = await creditBalance(env, auth.org_id); } catch {}
        return json({ ...presentBalance(after, client), agency_balance: agencyBalance });
      }
      if (seg[3] === "revoke") {
        const upd = await run(env, `UPDATE pp_client_credit_balances SET balance=round(balance-?,4), updated_at=?
          WHERE org_id=? AND client_id=? AND balance>=?`, amt, nowISO(), auth.org_id, client.id, amt);
        if (!Number(upd?.meta?.changes ?? upd?.changes ?? 0)) {
          return failCode("This client does not have that many allocated credits to return.", 402, "insufficient_client_credits",
            { balance: round4(bal.balance), required: amt });
        }
        await grantCredits(env, auth.org_id, amt, "Returned from client " + client.name, { client_id: client.id, kind: "grant" });
        const after = await one(env, `SELECT * FROM pp_client_credit_balances WHERE org_id=? AND client_id=?`, auth.org_id, client.id);
        await ledgerClient(env, auth, client.id, -amt, after.balance, "revoke", d.reason || "Returned to agency pool", null);
        let agencyBalance = null; try { agencyBalance = await creditBalance(env, auth.org_id); } catch {}
        return json({ ...presentBalance(after, client), agency_balance: agencyBalance });
      }
      try {
        const result = await debitClientCredits(env, auth.org_id, client.id, amt, d.reason || "Credit use");
        return json({ client_id: client.id, ...result });
      } catch (e) {
        return failCode(e.message, e.status || 400, e.code || "invalid_amount",
          { balance: e.balance ?? null, required: e.required ?? amt });
      }
    }
    return failCode("Not found.", 404, "not_found");
  }

  // ---- CRM custom fields, audits, extension ----
  const CRM_ENTITIES = ["deal", "contact", "task"];
  async function crmRoutes(req, env, url, seg, auth) {
    const method = req.method;
    if (method === "GET" && seg[2] === "audit") {
      const counts = {};
      for (const [key, table] of [["pipelines", "pipelines"], ["stages", "stages"], ["deals", "deals"], ["tasks", "tasks"]]) {
        const row = await one(env, `SELECT COUNT(*) AS n FROM ${table} WHERE org_id=?`, auth.org_id).catch(() => null);
        counts[key] = row ? row.n : null;
      }
      return json({ counts, audit: CRM_AUDIT,
        added_here: "Typed custom field definitions and values for deal, contact and task records, plus a single-deal view with stage, tasks and custom values." });
    }
    if (method === "GET" && seg[2] === "sync-audit") {
      const configured = {};
      for (const [name, key] of [["hubspot", "hubspot_token"], ["pipedrive", "pipedrive_token"]]) {
        const row = await one(env, `SELECT key FROM org_settings WHERE org_id=? AND key=?`, auth.org_id, key).catch(() => null);
        configured[name] = !!row;
      }
      return json({ configured, audit: SYNC_AUDIT,
        note: "Audit only in this slice. Sync behaviour is unchanged." });
    }
    if (seg[2] === "custom-fields") {
      if (method === "GET" && !seg[3]) {
        const rows = await all(env, `SELECT * FROM pp_crm_custom_fields WHERE org_id=? ORDER BY entity, name`, auth.org_id);
        return json(rows.map((r) => ({ ...r, options: safeParse(r.options, []), required: !!r.required })));
      }
      const w = requireWrite(auth); if (w) return w;
      if (method === "POST" && !seg[3]) {
        const d = await bodyJSON(req);
        const entity = CRM_ENTITIES.includes(d.entity) ? d.entity : "deal";
        const name = clean(d.name || "", 60).toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
        if (!name) return failCode("Field name is required.", 400, "name_required");
        const type = ["text", "number", "date", "select", "boolean"].includes(d.field_type) ? d.field_type : "text";
        const options = Array.isArray(d.options) ? d.options.map((o) => clean(o, 80)).filter(Boolean).slice(0, 50) : [];
        if (type === "select" && !options.length) return failCode("Select fields need at least one option.", 400, "options_required");
        const id = uid(), t = nowISO();
        try {
          await run(env, `INSERT INTO pp_crm_custom_fields (id, org_id, entity, name, label, field_type, options, required, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`, id, auth.org_id, entity, name, clean(d.label || name, 120), type,
            JSON.stringify(options), d.required ? 1 : 0, t, t);
        } catch (e) {
          if (String(e.message || e).includes("UNIQUE")) return failCode("A field with that name already exists for this record type.", 409, "duplicate_field");
          throw e;
        }
        const row = await one(env, `SELECT * FROM pp_crm_custom_fields WHERE id=?`, id);
        return json({ ...row, options: safeParse(row.options, []), required: !!row.required }, 201);
      }
      if (method === "DELETE" && seg[3]) {
        const row = await one(env, `SELECT * FROM pp_crm_custom_fields WHERE id=? AND org_id=?`, seg[3], auth.org_id);
        if (!row) return failCode("Custom field not found.", 404, "not_found");
        await run(env, `DELETE FROM pp_crm_custom_values WHERE org_id=? AND entity=? AND field_name=?`, auth.org_id, row.entity, row.name);
        await run(env, `DELETE FROM pp_crm_custom_fields WHERE id=? AND org_id=?`, seg[3], auth.org_id);
        return json({ deleted: true });
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (method === "GET" && seg[2] === "deals" && seg[3]) {
      const deal = await one(env, `SELECT d.*, s.name AS stage_name, p.name AS pipeline_name, c.email AS contact_email
        FROM deals d LEFT JOIN stages s ON s.id=d.stage_id LEFT JOIN pipelines p ON p.id=d.pipeline_id
        LEFT JOIN contacts c ON c.id=d.contact_id WHERE d.id=? AND d.org_id=?`, seg[3], auth.org_id).catch(() => null);
      if (!deal) return failCode("Deal not found.", 404, "not_found");
      const tasks = await all(env, `SELECT * FROM tasks WHERE org_id=? AND deal_id=? ORDER BY status, due_at`, auth.org_id, seg[3]).catch(() => []);
      return json({ ...deal, tasks, custom_values: await customValues(env, auth.org_id, "deal", seg[3]) });
    }
    if (CRM_ENTITIES.includes(seg[2]) && seg[3] && seg[4] === "custom-values") {
      const entity = seg[2], recordId = seg[3];
      const table = entity === "deal" ? "deals" : entity === "contact" ? "contacts" : "tasks";
      const record = await one(env, `SELECT id FROM ${table} WHERE id=? AND org_id=?`, recordId, auth.org_id).catch(() => null);
      if (!record) return failCode("Record not found.", 404, "not_found");
      if (method === "GET") return json({ entity, record_id: recordId, values: await customValues(env, auth.org_id, entity, recordId) });
      if (method === "PUT" || method === "PATCH" || method === "POST") {
        const w = requireWrite(auth); if (w) return w;
        const d = await bodyJSON(req);
        const values = d.values && typeof d.values === "object" ? d.values : d;
        const defs = await all(env, `SELECT * FROM pp_crm_custom_fields WHERE org_id=? AND entity=?`, auth.org_id, entity);
        const byName = Object.fromEntries(defs.map((f) => [f.name, f]));
        for (const [name, value] of Object.entries(values || {})) {
          const def = byName[name];
          if (!def) return failCode("Unknown custom field: " + name + ". Create it first.", 400, "unknown_field");
          if (value === null || value === "") {
            if (def.required) return failCode(def.label + " is required.", 400, "field_required");
            await run(env, `DELETE FROM pp_crm_custom_values WHERE org_id=? AND entity=? AND record_id=? AND field_name=?`,
              auth.org_id, entity, recordId, name);
            continue;
          }
          const text = clean(value, 500);
          if (def.field_type === "number" && !Number.isFinite(Number(text))) return failCode(def.label + " must be a number.", 400, "invalid_value");
          if (def.field_type === "date" && !/^\d{4}-\d{2}-\d{2}/.test(text)) return failCode(def.label + " must be a date.", 400, "invalid_value");
          if (def.field_type === "select" && !safeParse(def.options, []).includes(text)) return failCode(def.label + " must be one of the listed options.", 400, "invalid_value");
          const t = nowISO();
          await run(env, `INSERT INTO pp_crm_custom_values (id, org_id, entity, record_id, field_name, value, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(org_id, entity, record_id, field_name)
            DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
            uid(), auth.org_id, entity, recordId, name, text, t, t);
        }
        return json({ entity, record_id: recordId, values: await customValues(env, auth.org_id, entity, recordId) });
      }
    }
    return failCode("Not found.", 404, "not_found");
  }
  function safeParse(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }
  async function customValues(env, orgId, entity, recordId) {
    const rows = await all(env, `SELECT field_name, value FROM pp_crm_custom_values WHERE org_id=? AND entity=? AND record_id=?`,
      orgId, entity, recordId).catch(() => []);
    return Object.fromEntries(rows.map((r) => [r.field_name, r.value]));
  }

  async function extensionRoutes(req, env, seg, auth) {
    if (req.method === "GET" && !seg[2]) return json(EXTENSION_INFO);
    if (req.method === "POST" && seg[2] === "quick-action") {
      const d = await bodyJSON(req);
      const action = clean(d.action || "save_lead", 40);
      const email = clean(d.email || d.lead?.email || "", 160).toLowerCase();
      if (action === "check_lead") {
        if (!isEmail(email)) return failCode("A valid email address is required.", 400, "email_required");
        const contact = await one(env, `SELECT id, email, first_name, last_name, company, title, status FROM contacts WHERE org_id=? AND lower(email)=?`,
          auth.org_id, email).catch(() => null);
        const block = await memberBlock(env, [auth.org_id], email);
        return json({ email, exists: !!contact, contact, suppressed_or_blocked: !!block,
          block_store: block ? block.store : null });
      }
      const w = requireWrite(auth); if (w) return w;
      if (action === "save_lead" || action === "save_to_global_list") {
        const lead = d.lead && typeof d.lead === "object" ? d.lead : d;
        if (!isEmail(email)) return failCode("A valid email address is required.", 400, "email_required");
        let contact = await one(env, `SELECT * FROM contacts WHERE org_id=? AND lower(email)=?`, auth.org_id, email);
        let created = false;
        if (!contact) {
          const id = uid(), t = nowISO();
          await run(env, `INSERT INTO contacts (id, org_id, email, first_name, last_name, company, title, status, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,'active',?,?)`, id, auth.org_id, email,
            clean(lead.first_name || "", 80) || null, clean(lead.last_name || "", 80) || null,
            clean(lead.company || "", 120) || null, clean(lead.title || "", 120) || null, t, t);
          contact = await one(env, `SELECT * FROM contacts WHERE id=?`, id);
          created = true;
        }
        let destination = "contacts";
        if (d.list_id) {
          const list = await one(env, `SELECT id FROM lists WHERE id=? AND org_id=?`, d.list_id, auth.org_id);
          if (!list) return failCode("List not found.", 404, "not_found");
          await run(env, `INSERT OR IGNORE INTO list_contacts (id, org_id, list_id, contact_id, created_at) VALUES (?,?,?,?,?)`,
            uid(), auth.org_id, d.list_id, contact.id, nowISO());
          destination = "list";
        }
        let globalResult = null;
        if (d.global_list_id || action === "save_to_global_list") {
          if (!d.global_list_id) return failCode("Choose a global list.", 400, "global_list_required");
          const found = await globalListAccess(env, auth, d.global_list_id);
          if (!found || found.access === "view") return failCode("Global list not found or view only.", 404, "not_found");
          globalResult = await addMembers(env, auth, found.list, [{ ...lead, email, contact_id: contact.id }]);
          destination = "global_list";
        }
        const block = await memberBlock(env, [auth.org_id], email);
        return json({ saved: true, created, matched_existing: !created, destination,
          contact_id: contact.id, global_list: globalResult,
          suppressed_or_blocked: !!block, block_store: block ? block.store : null }, created ? 201 : 200);
      }
      return failCode("Unknown quick action. Use check_lead, save_lead or save_to_global_list.", 400, "unknown_action");
    }
    return failCode("Not found.", 404, "not_found");
  }

  async function routes(req, env, url, seg, auth) {
    if (seg[0] !== "api") return null;
    if (seg[1] === "personalised-images" || seg[1] === "personalised-videos") {
      return templateRoutes(req, env, url, seg, auth);
    }
    if (seg[1] === "personalisation-plus") {
      if (req.method === "GET" && !seg[2]) {
        const images = await all(env, `SELECT COUNT(*) AS n FROM pp_image_templates WHERE org_id=?`, auth.org_id).catch(() => [{ n: 0 }]);
        const videos = await all(env, `SELECT COUNT(*) AS n FROM pp_video_templates WHERE org_id=?`, auth.org_id).catch(() => [{ n: 0 }]);
        return json({ image_templates: images[0]?.n || 0, video_templates: videos[0]?.n || 0,
          templates: IMAGE_TEMPLATES, variables: PERSONALISATION_VARIABLES,
          video_rendering: "provider_gated",
          video_note: "Personalised thumbnails and landing pages embedding your own YouTube, Vimeo or mp4 video work now. Rendering a different video per recipient needs a video personalisation provider account and is not simulated here." });
      }
      if (req.method === "POST" && seg[2] === "resolve") {
        const w = requireWrite(auth); if (w) return w;
        return resolveRoute(req, env, auth);
      }
      return failCode("Not found.", 404, "not_found");
    }
    if (seg[1] === "global-lists") return globalListRoutes(req, env, url, seg, auth);
    if (seg[1] === "client-credits") return clientCreditRoutes(req, env, url, seg, auth);
    if (seg[1] === "crm-plus") return crmRoutes(req, env, url, seg, auth);
    if (seg[1] === "chrome-extension") return extensionRoutes(req, env, seg, auth);
    return null;
  }

  async function publicRoutes(req, env, url, seg) {
    if (req.method !== "GET" && req.method !== "HEAD") return null;
    if (seg[0] !== "p" || !seg[1] || !seg[2]) return null;
    const publicId = String(seg[2]).replace(/\.svg$/i, "");
    if (!/^[a-f0-9]{24,64}$/i.test(publicId)) return null;
    const asset = await one(env, `SELECT * FROM pp_assets WHERE public_id=?`, publicId).catch(() => null);
    if (!asset) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
    const vars = safeParse(asset.variables, {});
    if (seg[1] === "img" && asset.kind === "image") {
      const tpl = await one(env, `SELECT * FROM pp_image_templates WHERE id=?`, asset.template_id).catch(() => null);
      if (!tpl) return new Response("Not found", { status: 404 });
      const { svg } = renderPersonalisedImageSvg(tpl, vars);
      await run(env, `UPDATE pp_assets SET views=views+1 WHERE id=?`, asset.id).catch(() => {});
      if (env.BODIES && typeof env.BODIES.put === "function") {
        try { await env.BODIES.put("pp/" + publicId + ".svg", svg, { metadata: { contentType: "image/svg+xml" } }); } catch {}
      }
      return new Response(svg, { headers: { "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
    }
    if (seg[1] === "video" && asset.kind === "video") {
      const tpl = await one(env, `SELECT * FROM pp_video_templates WHERE id=?`, asset.template_id).catch(() => null);
      if (!tpl) return new Response("Not found", { status: 404 });
      const { svg } = renderVideoThumbnailSvg(tpl, vars);
      await run(env, `UPDATE pp_assets SET views=views+1 WHERE id=?`, asset.id).catch(() => {});
      return new Response(svg, { headers: { "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" } });
    }
    if (seg[1] === "v" && asset.kind === "video") {
      const tpl = await one(env, `SELECT * FROM pp_video_templates WHERE id=?`, asset.template_id).catch(() => null);
      if (!tpl) return new Response("Not found", { status: 404 });
      await run(env, `UPDATE pp_assets SET views=views+1 WHERE id=?`, asset.id).catch(() => {});
      return new Response(renderVideoLandingHtml(tpl, vars), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, max-age=300",
          "x-robots-tag": "noindex, nofollow" } });
    }
    return null;
  }

  const ui = `<script>
window._ppImages = [];
window._ppVideos = [];
window._glLists = [];
window._ccClients = [];
function ppVarHelp() {
  return "Variables you can use in headlines: first name, last name, full name, company, role and logo initial, written with double braces, for example {{first_name}} at {{company}}.";
}
window.registerSection("personalisation-plus", "Personalisation", function () {
  shell(head("Personalisation", "Personalised images and video thumbnails rendered for each contact, plus a landing page for your own video."));
  Promise.all([safe(api("/api/personalised-images"), []), safe(api("/api/personalised-videos"), []),
    safe(api("/api/personalisation-plus"), null)]).then(function (r) {
    window._ppImages = r[0] || [];
    window._ppVideos = r[1] || [];
    var imgRows = window._ppImages.map(function (t) {
      return "<tr><td><span class=\\"strong\\">" + esc(t.name) + "</span><div class=\\"muted\\">" + esc(t.headline || "") + "</div></td>"
        + "<td>" + badge(t.template || "classic", "badge-blue") + "</td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="ppPreview(' + q("image") + "," + q(t.id) + ')">Preview</button>'
        + '<button class="btn-ghost btn-sm" onclick="ppResolve(' + q("image") + "," + q(t.id) + ')">Get variable</button>'
        + '<button class="btn-danger btn-sm" onclick="ppDelete(' + q("image") + "," + q(t.id) + "," + q(t.name) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    var vidRows = window._ppVideos.map(function (t) {
      return "<tr><td><span class=\\"strong\\">" + esc(t.name) + "</span><div class=\\"muted\\">" + esc(t.headline || "") + "</div></td>"
        + "<td>" + (t.video_url ? badge("Video linked", "badge-green") : badge("No video yet", "badge-amber")) + "</td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="ppPreview(' + q("video") + "," + q(t.id) + ')">Preview</button>'
        + '<button class="btn-ghost btn-sm" onclick="ppResolve(' + q("video") + "," + q(t.id) + ')">Get variables</button>'
        + '<button class="btn-danger btn-sm" onclick="ppDelete(' + q("video") + "," + q(t.id) + "," + q(t.name) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    shell(head("Personalisation", "Personalised images and video thumbnails rendered for each contact, plus a landing page for your own video.",
      '<button class="btn" onclick="ppNewImage()">New image template</button>'
      + '<button class="btn-ghost" onclick="ppNewVideo()">New video template</button>')
      + '<div class="card"><p class="muted" style="margin:0">' + esc(ppVarHelp())
      + " In campaign copy, the personalized image variable inserts the hosted image for that contact, and the video variables insert the thumbnail and landing page link. Rendering a different video per recipient needs a video personalisation provider account, so that part is provider-gated and is not simulated here.</p></div>"
      + '<div id="pp-preview"></div>'
      + "<h2>Image templates</h2>"
      + (imgRows.length ? table(["Template", "Style", "Actions"], imgRows)
        : '<div class="card"><p class="muted" style="margin:0">No image templates yet. Create one, preview it with a sample contact, then use the personalized image variable in a campaign.</p></div>')
      + "<h2>Video templates</h2>"
      + (vidRows.length ? table(["Template", "Video", "Actions"], vidRows)
        : '<div class="card"><p class="muted" style="margin:0">No video templates yet. Add a YouTube, Vimeo or mp4 link and each contact gets a personalised thumbnail and landing page.</p></div>'));
  }).catch(function (e) { toast(e.message || e, "error"); });
});
function ppNewImage() {
  openForm("New image template", [
    { name: "name", label: "Template name", placeholder: "Outreach hero" },
    { name: "template", label: "Style", type: "select", options: [["classic", "Classic"], ["bold", "Bold"], ["minimal", "Minimal"], ["split", "Split"]] },
    { name: "headline", label: "Headline", value: "Made for {{first_name}} at {{company}}", help: ppVarHelp() },
    { name: "subheadline", label: "Subheadline", value: "{{role}} at {{company}}" },
    { name: "bg_color", label: "Background colour", value: "#fff7ed" },
    { name: "fg_color", label: "Text colour", value: "#1e293b" },
    { name: "accent_color", label: "Accent colour", value: "#ea580c" },
    { name: "alt_template", label: "Alt text for screen readers and blocked images", value: "Personalised image for {{full_name}} at {{company}}" }
  ], function (d) {
    return api("/api/personalised-images", { method: "POST", body: d })
      .then(function () { toast("Image template created.", "success"); });
  }, "Create template");
}
function ppNewVideo() {
  openForm("New video template", [
    { name: "name", label: "Template name", placeholder: "Intro video" },
    { name: "headline", label: "Headline", value: "{{first_name}}, a short video for {{company}}", help: ppVarHelp() },
    { name: "subheadline", label: "Subheadline", value: "Recorded for {{full_name}}" },
    { name: "video_url", label: "Video link (YouTube, Vimeo or mp4)", placeholder: "https://www.youtube.com/watch?v=..." },
    { name: "bg_image_url", label: "Thumbnail background image link (optional)", placeholder: "https://" },
    { name: "duration_label", label: "Duration label (optional)", placeholder: "1:24" },
    { name: "cta_label", label: "Button label on the landing page", value: "Book a call" },
    { name: "cta_url", label: "Button link (optional)", placeholder: "https://" },
    { name: "bg_color", label: "Background colour", value: "#0f172a" },
    { name: "accent_color", label: "Accent colour", value: "#ea580c" }
  ], function (d) {
    return api("/api/personalised-videos", { method: "POST", body: d })
      .then(function () { toast("Video template created.", "success"); });
  }, "Create template");
}
function ppPreview(kind, id) {
  openForm("Preview with sample contact", [
    { name: "first_name", label: "First name", value: "Alex" },
    { name: "last_name", label: "Last name", value: "Rivera" },
    { name: "company", label: "Company", value: "Northwind" },
    { name: "title", label: "Role", value: "Head of Sales" }
  ], function (d) {
    var path = kind === "image" ? "/api/personalised-images/" : "/api/personalised-videos/";
    return api(path + id + "/preview", { method: "POST", body: { variables: d, persist: true } }).then(function (r) {
      var node = el("pp-preview");
      if (node) {
        node.innerHTML = '<div class="card"><h2>Preview</h2>'
          + '<img src="' + esc(r.data_uri) + '" alt="' + esc(r.alt) + '" style="max-width:100%;height:auto;border-radius:8px">'
          + '<p class="muted">Alt text: ' + esc(r.alt) + "</p>"
          + (r.public_url ? '<p class="muted" style="overflow-wrap:anywhere">Hosted link: ' + esc(r.public_url) + "</p>" : "")
          + (r.landing_url ? '<p class="muted" style="overflow-wrap:anywhere">Landing page: ' + esc(r.landing_url) + "</p>" : "")
          + "</div>";
        node.scrollIntoView({ behavior: "smooth" });
      }
      toast("Preview ready.", "success");
      return true;
    });
  }, "Preview");
}
function ppResolve(kind, id) {
  openForm("Resolve variables for a contact", [
    { name: "email", label: "Contact email (must already be a contact, or fill the sample fields)", placeholder: "alex@northwind.example" },
    { name: "first_name", label: "First name", value: "Alex" },
    { name: "company", label: "Company", value: "Northwind" },
    { name: "title", label: "Role", value: "Head of Sales" }
  ], function (d) {
    var body = { variables: { first_name: d.first_name, company: d.company, title: d.title } };
    if (d.email) body.email = d.email;
    if (kind === "image") body.image_template_id = id; else body.video_template_id = id;
    return api("/api/personalisation-plus/resolve", { method: "POST", body: body }).then(function (r) {
      var lines = [];
      if (r.personalized_image) lines.push("personalized_image: " + r.personalized_image);
      if (r.personalized_video_thumbnail) lines.push("personalized_video_thumbnail: " + r.personalized_video_thumbnail);
      if (r.personalized_video_url) lines.push("personalized_video_url: " + r.personalized_video_url);
      var node = el("pp-preview");
      if (node) {
        node.innerHTML = '<div class="card"><h2>Resolved variables</h2>'
          + lines.map(function (l) { return '<p class="muted" style="overflow-wrap:anywhere">' + esc(l) + "</p>"; }).join("")
          + '<p class="muted">' + esc(r.note || "") + "</p></div>";
        node.scrollIntoView({ behavior: "smooth" });
      }
      toast("Variables resolved.", "success");
      return true;
    });
  }, "Resolve");
}
function ppDelete(kind, id, name) {
  var path = kind === "image" ? "/api/personalised-images/" : "/api/personalised-videos/";
  api(path + id, { method: "DELETE", body: {} }).then(function () {
    toast("Deleted " + name + ". Hosted links for it stop working.", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}

window.registerSection("global-lists", "Global Lists", function () {
  shell(head("Global Lists", "Lead lists that live across campaigns and can be shared with workspaces your agency owns."));
  api("/api/global-lists").then(function (lists) {
    window._glLists = lists || [];
    var rows = window._glLists.map(function (l) {
      var shareNote = (l.shares || []).length
        ? '<div class="muted">Shared with ' + l.shares.length + " workspace" + (l.shares.length === 1 ? "" : "s") + "</div>" : "";
      return "<tr><td><span class=\\"strong\\">" + esc(l.name) + "</span>"
        + (l.description ? '<div class="muted">' + esc(l.description) + "</div>" : "") + shareNote + "</td>"
        + "<td>" + Number(l.member_count || 0).toLocaleString() + " members"
        + '<div class="muted">' + Number(l.active_count || 0).toLocaleString() + " active, "
        + Number(l.suppressed_count || 0).toLocaleString() + " suppressed or blocked</div></td>"
        + "<td>" + badge(l.access === "owner" ? "Owned here" : l.access === "edit" ? "Shared, can edit" : "Shared, view only",
            l.access === "owner" ? "badge-green" : "badge-blue") + "</td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="glView(' + q(l.id) + ')">Members</button>'
        + '<button class="btn-ghost btn-sm" onclick="glAdd(' + q(l.id) + ')">Add</button>'
        + '<button class="btn-ghost btn-sm" onclick="glAttach(' + q(l.id) + ')">Add to campaign</button>'
        + '<button class="btn-ghost btn-sm" onclick="glShare(' + q(l.id) + ')">Share</button>'
        + '<button class="btn-ghost btn-sm" onclick="glMerge(' + q(l.id) + ')">Merge</button>'
        + '<button class="btn-ghost btn-sm" onclick="glExport(' + q(l.id) + ')">Export CSV</button>'
        + '<button class="btn-ghost btn-sm" onclick="glRecheck(' + q(l.id) + ')">Recheck suppression</button>'
        + '<button class="btn-danger btn-sm" onclick="glDelete(' + q(l.id) + "," + q(l.name) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    shell(head("Global Lists", "Lead lists that live across campaigns and can be shared with workspaces your agency owns. Members are deduped by email, and suppressed or blocked addresses are flagged and skipped when a list joins a campaign.",
      '<button class="btn" onclick="glNew()">New global list</button>')
      + '<div id="gl-detail"></div>'
      + (rows.length ? table(["List", "Members", "Access", "Actions"], rows)
        : '<div class="card"><p class="muted" style="margin:0">No global lists yet. Create one, add members by email or copy them from a list or campaign, then share it with a client workspace or add it to any campaign.</p></div>'));
  }).catch(function (e) { toast(e.message || e, "error"); });
});
function glNew() {
  openForm("New global list", [
    { name: "name", label: "List name", placeholder: "Q1 decision makers" },
    { name: "description", label: "Description (optional)" },
    { name: "emails", label: "Member emails (optional, one per line)", type: "textarea", rows: 5 }
  ], function (d) {
    var members = String(d.emails || "").split(/[\\s,;]+/).filter(Boolean).map(function (email) { return { email: email }; });
    return api("/api/global-lists", { method: "POST", body: { name: d.name, description: d.description, members: members } })
      .then(function () { toast("Global list created.", "success"); });
  }, "Create list");
}
function glView(id) {
  api("/api/global-lists/" + id + "?limit=200").then(function (l) {
    var rows = (l.members || []).map(function (m) {
      return "<tr><td>" + esc(m.email) + '<div class="muted">' + esc([m.first_name, m.last_name].filter(Boolean).join(" ")) + "</div></td>"
        + "<td>" + esc(m.company || "") + '<div class="muted">' + esc(m.title || "") + "</div></td>"
        + "<td>" + badge(m.status, m.status === "active" ? "badge-green" : "badge-red")
        + (m.block_reason ? '<div class="muted">' + esc(m.block_reason) + "</div>" : "") + "</td></tr>";
    });
    var node = el("gl-detail");
    if (node) {
      node.innerHTML = '<div class="card"><h2>' + esc(l.name) + " members</h2>"
        + (rows.length ? table(["Email", "Company", "Status"], rows)
          : '<p class="muted">No members yet. Use Add to paste emails or copy from a list or campaign.</p>')
        + "</div>";
      node.scrollIntoView({ behavior: "smooth" });
    }
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function glAdd(id) {
  Promise.all([safe(api("/api/lists"), []), safe(api("/api/campaigns"), [])]).then(function (r) {
    var listOptions = [["", "Do not copy from a list"]].concat((r[0] || []).map(function (l) { return [l.id, l.name]; }));
    var campOptions = [["", "Do not copy from a campaign"]].concat((r[1] || []).map(function (c) { return [c.id, c.name]; }));
    openForm("Add members", [
      { name: "emails", label: "Emails (one per line)", type: "textarea", rows: 6 },
      { name: "from_list_id", label: "Or copy from a list", type: "select", options: listOptions },
      { name: "from_campaign_id", label: "Or copy from a campaign", type: "select", options: campOptions }
    ], function (d) {
      var body = { emails: String(d.emails || "").split(/[\\s,;]+/).filter(Boolean) };
      if (d.from_list_id) body.from_list_id = d.from_list_id;
      if (d.from_campaign_id) body.from_campaign_id = d.from_campaign_id;
      return api("/api/global-lists/" + id + "/members", { method: "POST", body: body }).then(function (res) {
        toast("Added " + res.added + ", duplicates " + res.duplicates + ", suppressed or blocked " + res.suppressed_or_blocked + ".", "success");
      });
    }, "Add members");
  });
}
function glAttach(id) {
  safe(api("/api/campaigns"), []).then(function (campaigns) {
    if (!campaigns.length) { toast("Create a campaign first, then add this list to it.", "error"); return; }
    openForm("Add to campaign", [
      { name: "campaign_id", label: "Campaign", type: "select",
        options: campaigns.map(function (c) { return [c.id, c.name]; }),
        help: "Active members join the campaign list. Suppressed and blocked members are skipped, and duplicates are matched by email." }
    ], function (d) {
      return api("/api/global-lists/" + id + "/attach-campaign", { method: "POST", body: d }).then(function (res) {
        toast("Added " + res.added + " to the campaign, " + res.already_in_campaign + " already there, "
          + res.skipped_suppressed_or_blocked + " skipped as suppressed or blocked.", "success");
      });
    }, "Add to campaign");
  });
}
function glShare(id) {
  openForm("Share with a workspace", [
    { name: "workspace_id", label: "Workspace id (must be owned by your agency)", help: "Find workspace ids under Settings, then Workspaces. Shared workspaces can view and use the list in their own campaigns." },
    { name: "permission", label: "Permission", type: "select", options: [["view", "View and use"], ["edit", "View, use and edit members"]] }
  ], function (d) {
    return api("/api/global-lists/" + id + "/share", { method: "POST", body: d })
      .then(function () { toast("List shared.", "success"); });
  }, "Share list");
}
function glMerge(id) {
  var others = window._glLists.filter(function (l) { return l.id !== id; });
  if (!others.length) { toast("Create another global list first, then merge it into this one.", "error"); return; }
  openForm("Merge another list into this one", [
    { name: "source_id", label: "Source list", type: "select", options: others.map(function (l) { return [l.id, l.name]; }),
      help: "Members are deduped by email and suppression is rechecked." },
    { name: "delete_source", label: "Delete the source list after merging", type: "checkbox" }
  ], function (d) {
    return api("/api/global-lists/" + id + "/merge", { method: "POST", body: d }).then(function (res) {
      toast("Merged " + res.added + " new members, " + res.duplicates + " duplicates skipped.", "success");
    });
  }, "Merge");
}
function glExport(id) {
  api("/api/global-lists/" + id + "/export").then(function (r) {
    var blob = new Blob([r.csv], { type: "text/csv" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = r.filename || "global-list.csv";
    a.click();
    URL.revokeObjectURL(a.href);
    toast("Exported " + r.count + " members.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function glRecheck(id) {
  api("/api/global-lists/" + id + "/recheck", { method: "POST", body: {} }).then(function (r) {
    toast("Checked " + r.checked + " members, " + r.changed + " changed status.", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function glDelete(id, name) {
  api("/api/global-lists/" + id, { method: "DELETE", body: {} }).then(function () {
    toast("Deleted " + name + ".", "success"); render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}

window.registerSection("client-credits", "Client Credits", function () {
  shell(head("Client Credits", "Allocate credits from the agency pool to each white-label client."));
  Promise.all([safe(api("/api/client-credits"), null), safe(api("/api/client-credits/me"), null)]).then(function (r) {
    var agency = r[0], me = r[1];
    if (!agency && me) {
      shell(head("Client Credits", "Credits allocated to you by your agency. No card is charged here.")
        + (me.low_balance ? '<div class="error">Your allocated credit balance is low. Ask your agency to allocate more so verification, enrichment and AI actions keep running.</div>' : "")
        + '<div class="card"><div class="stat-label">Your balance</div><div class="stat-value">'
        + Number(me.balance || 0).toLocaleString() + " credits</div>"
        + '<div class="stat-note">' + esc(me.note || "") + "</div></div>");
      return;
    }
    window._ccClients = (agency && agency.clients) || [];
    var rows = window._ccClients.map(function (c) {
      return "<tr><td><span class=\\"strong\\">" + esc(c.client_name || c.client_id) + "</span></td>"
        + "<td>" + Number(c.balance).toLocaleString() + " credits"
        + (c.low_balance ? " " + badge("Low balance", "badge-amber") : "")
        + '<div class="muted">Alert at ' + Number(c.low_balance_threshold).toLocaleString()
        + (c.credit_limit != null ? ", limit " + Number(c.credit_limit).toLocaleString() : ", no limit") + "</div></td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="ccMove(' + q("allocate") + "," + q(c.client_id) + "," + q(c.client_name || "") + ')">Allocate</button>'
        + '<button class="btn-ghost btn-sm" onclick="ccMove(' + q("revoke") + "," + q(c.client_id) + "," + q(c.client_name || "") + ')">Return</button>'
        + '<button class="btn-ghost btn-sm" onclick="ccSettings(' + q(c.client_id) + "," + q(c.client_name || "") + ')">Limit and alert</button>'
        + '<button class="btn-ghost btn-sm" onclick="ccLedger(' + q(c.client_id) + "," + q(c.client_name || "") + ')">Ledger</button>'
        + "</div></td></tr>";
    });
    shell(head("Client Credits", "Allocate credits from the agency pool to each white-label client. Returning credits puts them back in the agency pool. No card is charged here.",
      '<button class="btn-ghost" onclick="ccTransfer()">Transfer between clients</button>')
      + '<div class="card"><div class="stat-label">Agency pool</div><div class="stat-value">'
      + (agency && agency.agency_balance != null ? Number(agency.agency_balance).toLocaleString() + " credits" : "See Credits")
      + '</div><div class="stat-note">' + esc((agency && agency.note) || "") + "</div></div>"
      + '<div id="cc-detail"></div>'
      + (rows.length ? table(["Client", "Allocated balance", "Actions"], rows)
        : '<div class="card"><p class="muted" style="margin:0">No clients yet. Create clients under Client Access, then allocate credits to them here.</p></div>'));
  }).catch(function (e) { toast(e.message || e, "error"); });
});
function ccMove(kind, clientId, name) {
  openForm(kind === "allocate" ? "Allocate credits to " + name : "Return credits from " + name, [
    { name: "amount", label: "Credits", type: "number", value: 500,
      help: kind === "allocate" ? "Moves credits out of the agency pool into this client balance." : "Moves credits back into the agency pool." },
    { name: "reason", label: "Reason (optional)" }
  ], function (d) {
    return api("/api/client-credits/" + clientId + "/" + kind, { method: "POST",
      body: { amount: Number(d.amount), reason: d.reason } })
      .then(function () { toast(kind === "allocate" ? "Credits allocated." : "Credits returned.", "success"); });
  }, kind === "allocate" ? "Allocate" : "Return credits");
}
function ccTransfer() {
  if (window._ccClients.length < 2) { toast("You need at least two clients to transfer credits.", "error"); return; }
  var options = window._ccClients.map(function (c) { return [c.client_id, c.client_name || c.client_id]; });
  openForm("Transfer credits between clients", [
    { name: "from_client_id", label: "From client", type: "select", options: options },
    { name: "to_client_id", label: "To client", type: "select", options: options },
    { name: "amount", label: "Credits", type: "number", value: 100 },
    { name: "reason", label: "Reason (optional)" }
  ], function (d) {
    d.amount = Number(d.amount);
    return api("/api/client-credits/transfer", { method: "POST", body: d })
      .then(function () { toast("Credits transferred.", "success"); });
  }, "Transfer");
}
function ccSettings(clientId, name) {
  openForm("Limit and alert for " + name, [
    { name: "credit_limit", label: "Credit limit (blank for no limit)", type: "number" },
    { name: "low_balance_threshold", label: "Low-balance alert at or below", type: "number", value: 50 }
  ], function (d) {
    return api("/api/client-credits/" + clientId + "/settings", { method: "PUT", body: {
      credit_limit: d.credit_limit === "" ? null : Number(d.credit_limit),
      low_balance_threshold: Number(d.low_balance_threshold) } })
      .then(function () { toast("Client credit settings saved.", "success"); });
  }, "Save settings");
}
function ccLedger(clientId, name) {
  api("/api/client-credits/" + clientId + "/ledger").then(function (r) {
    var rows = (r.ledger || []).map(function (l) {
      var amt = Number(l.amount);
      return "<tr><td>" + esc(l.reason || l.kind) + '<div class="muted">' + esc(String(l.kind).replace(/_/g, " ")) + "</div></td>"
        + "<td>" + (amt >= 0 ? "+" : "") + amt.toLocaleString() + "</td><td>" + Number(l.balance_after).toLocaleString() + "</td>"
        + '<td class="muted">' + fmtDate(l.created_at) + "</td></tr>";
    });
    var node = el("cc-detail");
    if (node) {
      node.innerHTML = '<div class="card"><h2>' + esc(name) + " credit ledger</h2>"
        + (rows.length ? table(["Description", "Change", "Balance after", "When"], rows)
          : '<p class="muted">No allocations, transfers or usage yet.</p>') + "</div>";
      node.scrollIntoView({ behavior: "smooth" });
    }
  }).catch(function (e) { toast(e.message || e, "error"); });
}

window.registerSection("chrome-extension", "Chrome Extension", function () {
  shell(head("Chrome Extension", "Save a lead from the page you are viewing into a Warmbly list or campaign."));
  api("/api/chrome-extension").then(function (info) {
    var steps = (info.install_steps || []).map(function (s, i) {
      return "<tr><td>" + (i + 1) + "</td><td>" + esc(s) + "</td></tr>";
    });
    var endpoints = (info.endpoints || []).map(function (e) {
      return "<tr><td>" + esc(e.method) + " " + esc(e.path) + "</td><td>" + esc(e.used_for) + "</td><td>"
        + badge(e.exists ? "Available" : "Missing", e.exists ? "badge-green" : "badge-red") + "</td></tr>";
    });
    shell(head("Chrome Extension", "Save a lead from the page you are viewing into a Warmbly list or campaign. You review every field before anything is sent.")
      + '<div class="card"><h2>' + esc(info.name) + " " + esc(info.version) + "</h2>"
      + '<p class="muted">' + esc(info.description) + "</p>"
      + '<p class="muted">' + esc(info.privacy_note) + "</p>"
      + '<p class="muted">Permissions: ' + esc((info.permissions || []).join(", "))
      + ". Host access: " + esc((info.host_permissions || []).join(", ")) + ".</p></div>"
      + "<h2>Install steps</h2>" + table(["Step", "What to do"], steps)
      + '<div class="card"><h2>Packaging</h2><p class="muted" style="margin:0">' + esc(info.packaging_note) + "</p></div>"
      + "<h2>API endpoints the extension uses</h2>" + table(["Endpoint", "Used for", "Status"], endpoints)
      + '<div class="card"><h2>Quick actions</h2><p class="muted" style="margin:0">'
      + "The extension popup saves to contacts, a list or a campaign list. Quick actions can also check whether a lead already exists or is suppressed, and save a lead straight into a global list.</p></div>");
  }).catch(function (e) { toast(e.message || e, "error"); });
});
</script>`;

  return {
    tables: TABLES,
    columns: {},
    routes,
    publicRoutes,
    cron: async () => {},
    queue: async () => false,
    hooks: {},
    ui,
    openapi,
    // Coordinator integration points (not HTTP): resolve variables in the
    // send path, and debit a client allocation after a paid action.
    resolvePersonalisation: async (env, orgId, input) => {
      const { contact, vars } = await contactVars(env, orgId, input || {});
      const out = { variables: personalisationVariables(vars) };
      if (input?.image_template_id) {
        const tpl = await one(env, `SELECT * FROM pp_image_templates WHERE id=? AND org_id=?`, input.image_template_id, orgId);
        if (tpl) {
          const asset = await ensureAsset(env, orgId, "image", tpl, contact, vars);
          out.personalized_image = "/p/img/" + asset.public_id + ".svg";
          out.personalized_image_alt = asset.alt_text;
        }
      }
      if (input?.video_template_id) {
        const tpl = await one(env, `SELECT * FROM pp_video_templates WHERE id=? AND org_id=?`, input.video_template_id, orgId);
        if (tpl) {
          const asset = await ensureAsset(env, orgId, "video", tpl, contact, vars);
          out.personalized_video_thumbnail = "/p/video/" + asset.public_id + ".svg";
          out.personalized_video_url = "/p/v/" + asset.public_id;
          out.personalized_video_alt = asset.alt_text;
        }
      }
      return out;
    },
    debitClientCredits,
    audit: { crm: CRM_AUDIT, sync: SYNC_AUDIT, extension: EXTENSION_INFO },
  };
}
