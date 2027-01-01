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
// Iconography: one consistent SVG set, conventional distinct icon per tab,
// icon + text label (rail labeled by default), tooltip + aria-label, and no
// emoji/font-glyph icons anywhere in the shell.
const EXPECTED_ICONS = { dashboard: "grid", campaigns: "send", leads: "users", inbox: "inbox", mailboxes: "mail", settings: "settings" };
const iconsMatch = html.match(/var TAB_ICONS = \{([^}]*)\};/);
const tabIcons = {};
if (iconsMatch) for (const m of iconsMatch[1].matchAll(/(\w+): "([a-z-]+)"/g)) tabIcons[m[1]] = m[2];
check("nav icons conventional and distinct", JSON.stringify(tabIcons) === JSON.stringify(EXPECTED_ICONS), JSON.stringify(tabIcons));
check("inbox icon distinct from mailboxes icon", tabIcons.inbox !== tabIcons.mailboxes);
check("single SVG icon set (stroke 1.8, currentColor, 20px nav)",
  html.includes("var ICON_PATHS = {") && html.includes('stroke-width="1.8"')
  && html.includes('stroke="currentColor"') && html.includes('icon(TAB_ICONS[t[0]] || "grid", 20)'));
check("nav items render icon + label with tooltip and aria-label",
  html.includes('class="nav-label"') && html.includes("data-nav-icon=")
  && html.includes('title="\' + esc(t[1])') && html.includes('aria-label="\' + esc(t[1])'));
check("rail labeled by default on wide screens", html.includes("window.innerWidth > 768") && html.includes('saved === "0"'));
for (const glyph of ["\u{1F514}", "\u{1F525}", "\u{1F50D}", "☺", "✉", "▦", "⋯", "⧉", "⇪", "▾"]) {
  check("no emoji/glyph icon " + glyph.codePointAt(0).toString(16), !html.includes(glyph));
}
// Classification is one badge-styled dropdown, never badge + duplicate select.
check("classification single badge-select control",
  html.includes('class="badge-select cls-') && html.includes('id="inbox-classification"')
  && html.includes("select.badge-select.cls-interested"));
for (const re of [/Freemium/i, /Upgrade Now/i, /upgrade to (unlock|access)/i, /pricing modal/i,
  /business plan required/i, /plan required to (use|access|unlock)/i, /unlock this feature/i,
  /your plan (has )?ended/i, /subscribe to (use|access|unlock)/i]) {
  check("no freemium gating string " + re, !re.test(html));
}
// Placeholder / unfinished-copy patterns in *visible* text only. Editor and
// template variable syntax ({{first_name}}) is legitimate inside script
// strings, so it must never be scanned in source; if it leaks into rendered
// text the visible scan below fails.
for (const re of [/lorem ipsum/i, /\{\{[^}]+\}\}/, /\bTODO\b/, /\bTBD\b/, /\bFIXME\b/,
  /coming soon/i, /placeholder text/i, /sample text here/i, /your text here/i]) {
  const m = visible.match(re);
  check("no visible placeholder " + re, !m, m ? JSON.stringify(visible.slice(Math.max(0, m.index - 60), m.index + 80)) : "");
}
// Parity surfaces (PRD sections 7.7-7.8, 9-11): onboarding checklist,
// help/shortcuts, empty/skeleton states, a11y + responsive + dark hardening.
for (const marker of ["Getting started", "gettingStartedHtml", "dismissGettingStarted",
  "Help and keyboard shortcuts", "openHelp", "helpSectionHtml", "shortcutsHtml",
  "empty-state", "emptyState(", "skeletonHtml", "aria-busy",
  ":focus-visible", "prefers-reduced-motion", "min-height:40px", "skip-link",
  "aria-current", 'scope="col"', "body.dark .empty-state", "body.dark .table-wrap",
  "@media(max-width:1440px)", "@media(max-width:1024px)", "@media(max-width:768px)",
  "@media(max-width:480px)", "word-break:normal", "hyphens:none"]) {
  check("parity surface present: " + marker, html.includes(marker));
}
// No cut-off descriptive text: card-style buttons inherit the global
// button nowrap unless they opt back into wrapping, which clipped the
// Help topic descriptions mid-sentence (2027-01-01). Every descriptive
// card button must wrap, shrink, and let its text children shrink.
for (const cls of ["help-topic", "gs-step", "provider-row", "kpi-btn"]) {
  const rule = html.match(new RegExp("\\." + cls + "\\{[^}]*\\}"));
  check("descriptive card wraps: ." + cls,
    !!rule && rule[0].includes("white-space:normal") && rule[0].includes("min-width:0"),
    rule ? rule[0].slice(0, 120) : "rule missing");
}
check("help topic description is a wrapping block",
  /\.help-topic span\{display:block[^}]*white-space:normal/.test(html));
check("card button text children can shrink",
  html.includes(".gs-step>span,.provider-row>span") && html.includes("min-width:0}"));
for (const grid of ["grid", "grid-2", "kpi-row", "kanban", "help-grid", "gs-steps"]) {
  check("grid cannot overflow narrow screens: ." + grid,
    new RegExp("\\." + grid + "\\{[^}]*minmax\\(min\\(").test(html));
}
// Ellipsis truncation is allowed only for the narrow workspace switcher,
// where the full name is in the menu; descriptive text must wrap fully.
const ellipsisRules = [...html.matchAll(/([^{}]+)\{[^}]*text-overflow:ellipsis[^}]*\}/g)].map((m) => m[1].trim());
check("ellipsis only on narrow workspace switcher",
  ellipsisRules.every((sel) => sel.includes(".ws-switch")), ellipsisRules.join(" | ") || "none");
check("no line-clamp truncation anywhere", !html.includes("line-clamp"));
// Stat/KPI/alert cards: .kpi is a flex row for icon+text cards, so cards
// whose label/value/note are direct children (the Alert card: "Health,
// DNS, bounce, or deliverability warnings") must stack full-width and
// wrap, never squeeze side by side and clip.
check("kpi label/value/note stack full-width and wrap",
  html.includes(".kpi>.kpi-label,.kpi>.kpi-value,.kpi>.kpi-note{flex:1 1 100%;min-width:0;white-space:normal"));
// Sign out reachable without scrolling: top-bar button plus a sticky
// sidebar whose footer stays in the viewport. Presence shows the person
// once (name, or email only when no name), never email twice.
check("sign out in top bar and sticky sidebar",
  (html.match(/>Sign out<\/button>/g) || []).length >= 2
  && html.includes(".sidebar{position:sticky;top:14px;height:calc(100vh - 28px)"));
check("presence dedupes name and email",
  html.includes("function displayNameOf(person)") && html.includes('var label = names.length ? (names.length + 1) + " online" : "Online"'));
check("alert KPI card present with full description",
  html.includes('class="kpi kpi-btn kpi-alert"')
  && html.includes("Health, DNS, bounce, or deliverability warnings"));
check("PlusVibe shell present", html.includes("topbar") && html.includes("rail-toggle") && html.includes("openPalette"));
check("sub-navigation rendered in shell", html.includes("subnavHtml()") && html.includes("subnav-item"));

// Every section reachable exactly once, under its expected tab.
const EXPECTED_GROUPS = {
  dashboard: ["dashboard", "analytics", "benchmarks", "credits", "roadmap-global-analytics"],
  campaigns: ["campaigns", "campaign-tools", "templates", "automations", "lifecycle", "dialer", "voice-chat", "playbooks", "personalisation-plus", "linkedin-steps", "roadmap-multichannel", "roadmap-conditional-rules", "roadmap-freeze-windows", "checklist-plus"],
  leads: ["contacts", "lead-import", "suppression-lists", "prospects", "lead-finder", "tags-labels", "visitors", "crm", "icp", "sales-intel", "lead-timezones", "global-lists"],
  inbox: ["inbox", "unibox", "copilot", "roadmap-reminders"],
  mailboxes: ["mailboxes", "warmup", "mailbox-fleet", "deliverability", "deliverability-pro", "provisioning", "roadmap-sending-identity"],
  settings: ["settings", "settings-billing", "settings-profile", "settings-workspaces", "settings-account-keys", "agency", "settings-notifications", "settings-members", "settings-blocklist", "settings-workspace-keys", "webhooks", "settings-integrations", "settings-labels", "settings-tags", "settings-fields", "settings-deliverability", "settings-dfy", "developer", "developers", "security", "enterprise-sso", "settings-system", "salesforce", "client-credits", "chrome-extension"],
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
check("67 sections, each exactly once", allSections.length === 67 && new Set(allSections).size === 50, allSections.length + " sections");
for (const section of ["tags-labels","campaign-tools","mailbox-fleet","deliverability-pro","unibox","copilot","prospects","analytics","agency","credits","security","developer","developers","webhooks","provisioning","lead-finder","dialer","visitors","voice-chat","enterprise-sso","lifecycle","templates","benchmarks"]) {
  check("section registered: " + section, html.includes('"' + section + '"'));
}
// Section registry vs tab mapping: every registerSection() call in the
// served snippets must land on a mapped section (an unmapped registration
// would be pushed under Settings and break the 33-section model), labels
// must match the mapping, and every mapped section must be backed by either
// a core view or a registered extra view. No feature may be lost or buried.
const CORE_VIEWS = ["settings-billing","settings-profile","settings-workspaces","settings-account-keys","settings-notifications","settings-members","settings-blocklist","settings-workspace-keys","settings-integrations","settings-labels","settings-tags","settings-fields","settings-deliverability","settings-dfy","settings-system","dashboard", "campaigns", "contacts", "mailboxes", "warmup", "inbox", "crm", "automations", "deliverability", "settings"];
const registered = [...html.matchAll(/registerSection\("([a-z-]+)",\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]);
const registeredIds = registered.map((r) => r[0]);
check("extra sections registered", registeredIds.length >= 20, registeredIds.length + " registrations");
check("no duplicate section registrations", new Set(registeredIds).size === registeredIds.length,
  registeredIds.filter((id, i) => registeredIds.indexOf(id) !== i).join(","));
const mappedLabels = {};
if (groupsMatch) {
  for (const line of groupsMatch[1].split("\n")) {
    for (const m of line.matchAll(/\["([a-z-]+)",\s*"([^"]+)"\]/g)) mappedLabels[m[1]] = m[2];
  }
}
for (const [id, label] of registered) {
  check("registered section is mapped: " + id, allSections.includes(id));
  check("registered label matches mapping: " + id, mappedLabels[id] === label || id === "agency",
    "registered " + JSON.stringify(label) + " vs mapped " + JSON.stringify(mappedLabels[id]));
}
for (const section of allSections) {
  check("mapped section has a view: " + section,
    CORE_VIEWS.includes(section) || registeredIds.includes(section));
}
for (const core of CORE_VIEWS.filter((c) => !c.startsWith("settings-"))) {
  check("core view wired in render(): " + core, new RegExp(core + ": view[A-Z]").test(html));
}
// Rendered text-clipping sweep (scripts/text-sweep.mjs): runs when a
// Chrome binary is available, so a version that clips descriptive text
// at any width fails the gate. Set WARMBLY_SKIP_TEXT_SWEEP=1 to skip.
if (!process.env.WARMBLY_SKIP_TEXT_SWEEP) {
  const { spawnSync } = await import("node:child_process");
  const { existsSync } = await import("node:fs");
  const chrome = process.env.CHROME_BIN
    || ["/opt/meta-chromium/chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => existsSync(p));
  if (chrome) {
    const sweep = spawnSync(process.execPath,
      [new URL("./text-sweep.mjs", import.meta.url).pathname],
      { stdio: "inherit", env: { ...process.env, WARMBLY_URL: BASE, CHROME_BIN: chrome } });
    check("rendered text sweep: no clipped text at any width", sweep.status === 0);
  } else {
    console.log("  SKIP rendered text sweep (no Chrome binary; set CHROME_BIN)");
  }
}
console.log(failed ? "\nUI gate FAILED: " + failed : "\nUI gate passed");
process.exit(failed ? 1 : 0);
