// UI regression gate: no raw code may ever render as visible page text.
// Fetches the dashboard HTML, strips script/style, and fails if the visible
// text contains code fragments. Also checks script-tag balance and that
// every P0 section registered. Usage: WARMBLY_URL=... node scripts/ui-gate.mjs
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
for (const section of ["tags-labels","campaign-tools","mailbox-fleet","deliverability-pro","unibox","copilot","prospects","analytics","agency","credits","security","developer","provisioning","lead-finder","dialer","visitors","voice-chat","enterprise-sso","lifecycle","templates","benchmarks"]) {
  check("section registered: " + section, html.includes('"' + section + '"'));
}
console.log(failed ? "\nUI gate FAILED: " + failed : "\nUI gate passed");
process.exit(failed ? 1 : 0);
