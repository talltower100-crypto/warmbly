// UI regression gate: no raw code may ever render as visible page text, and
// the sidebar must show exactly six top-level tabs with every section still
// reachable through its tab's sub-navigation. Fetches the dashboard HTML,
// strips script/style, and fails if the visible text contains code
// fragments. Also checks script-tag balance and that every section
// registered. Usage: WARMBLY_URL=... node scripts/ui-gate.mjs
const BASE = (process.env.WARMBLY_URL || "https://warmbly.talltower100.workers.dev").replace(/\/$/, "");
const res = await fetch(BASE + "/");
const html = await res.text();
let failed = 0;
const check = (name, cond, detail = "") => { console.log((cond ? "  PASS " : "  FAIL ") + name + (detail ? " — " + detail : "")); if (!cond) failed++; };
check("dashboard served", res.status === 200, "status " + res.status);
const opens = (html.match(/<script[\s>]/g) || []).length;
const closes = (html.match(/<\/script>/g) || []).length;
check("script tags balanced", opens === closes, opens + " open / " + closes + " close");
const visible = html
  .replace(/<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<style[\s\S]*?<\/style>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&[a-z]+;/g, " ");
const patterns = [/function\s*\(/, /window\./, /\+\s*esc\(/, /\+\s*table\(/, /registerSection/, /=>/, /\[object Object\]/, /\bundefined\b/, /\bNaN\b/, /const\s+\w+\s*=/, /var\s+\w+\s*=/, /onclick=/];
for (const re of patterns) {
  const m = visible.match(re);
  check("no visible code fragment " + re, !m, m ? JSON.stringify(visible.slice(Math.max(0, m.index - 60), m.index + 80)) : "");
}

// Exactly six top-level sidebar tabs, in order.
const EXPECTED_TABS = [["dashboard", "Dashboard"], ["campaigns", "Campaigns"], ["leads", "Leads"], ["inbox", "Inbox"], ["mailboxes", "Mailboxes"], ["settings", "Settings"]];
const tabsMatch = html.match(/var TABS = \[.*\];/);
const tabPairs = tabsMatch ? [...tabsMatch[0].matchAll(/\["([a-z-]+)",\s*"([^"]+)"\]/g)].map((m) => [m[1], m[2]]) : [];
check("exactly 6 top-level tabs", tabPairs.length === 6, tabPairs.map((t) => t[0]).join(",") || "none found");
check("tab ids and labels", JSON.stringify(tabPairs) === JSON.stringify(EXPECTED_TABS), JSON.stringify(tabPairs));
check("sidebar renders from TABS only", html.includes("TABS.map(") && !html.includes("NAV.splice") && !html.includes("var NAV"));
for (const re of [/Freemium/i, /Upgrade Now/i, /upgrade to (unlock|access)/i, /pricing modal/i]) {
  check("no freemium gating string " + re, !re.test(html));
}
check("PlusVibe shell present", html.includes("topbar") && html.includes("rail-toggle") && html.includes("openPalette"));
check("sub-navigation rendered in shell", html.includes("subnavHtml()") && html.includes("subnav-item"));

// Every section reachable exactly once, under its expected tab.
const EXPECTED_GROUPS = {
  dashboard: ["dashboard", "analytics", "benchmarks", "credits"],
  campaigns: ["campaigns", "campaign-tools", "templates", "automations", "lifecycle", "dialer", "voice-chat"],
  leads: ["contacts", "prospects", "lead-finder", "tags-labels", "visitors", "crm"],
  inbox: ["inbox", "unibox", "copilot"],
  mailboxes: ["mailboxes", "warmup", "mailbox-fleet", "deliverability", "deliverability-pro", "provisioning"],
  settings: ["settings", "agency", "developer", "developers", "webhooks", "security", "enterprise-sso"],
};
const groupsMatch = html.match(/var TAB_GROUPS = \{([\s\S]*?)\n\};/);
const groups = {};
if (groupsMatch) {
  for (const line of groupsMatch[1].split("\n")) {
    const m = line.match(/^\s*([a-z]+):\s*\[(.*)\],?$/);
    if (m) groups[m[1]] = [...m[2].matchAll(/\["([a-z-]+)",/g)].map((x) => x[1]);
  }
}
for (const [tab, sections] of Object.entries(EXPECTED_GROUPS)) {
  check("tab group " + tab, JSON.stringify(groups[tab] || []) === JSON.stringify(sections), (groups[tab] || []).join(",") || "missing");
}
const allSections = Object.values(groups).flat();
check("33 sections, each exactly once", allSections.length === 33 && new Set(allSections).size === 33, allSections.length + " sections");
for (const section of ["tags-labels","campaign-tools","mailbox-fleet","deliverability-pro","unibox","copilot","prospects","analytics","agency","credits","security","developer","developers","webhooks","provisioning","lead-finder","dialer","visitors","voice-chat","enterprise-sso","lifecycle","templates","benchmarks"]) {
  check("section registered: " + section, html.includes('"' + section + '"'));
}
console.log(failed ? "\nUI gate FAILED: " + failed : "\nUI gate passed");
process.exit(failed ? 1 : 0);
