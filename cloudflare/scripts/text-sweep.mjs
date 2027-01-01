// Rendered text-clipping sweep: signs up a throwaway workspace, drives
// every registered section in headless Chrome at desktop and narrow
// widths, and fails if any text-bearing element clips or spills its text
// (scrollWidth/scrollHeight beyond client size). Intentional truncation
// is allowed only when the full text is in a title tooltip. The
// workspace is deleted afterwards; no email is sent.
// Usage: WARMBLY_URL=... CHROME_BIN=/path/to/chrome node scripts/text-sweep.mjs
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";

const BASE = (process.env.WARMBLY_URL || "https://warmbly.talltower100.workers.dev").replace(/\/$/, "");
const CHROME = process.env.CHROME_BIN || ["/opt/meta-chromium/chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => existsSync(p));
if (!CHROME) { console.log("text sweep skipped: no Chrome binary (set CHROME_BIN)"); process.exit(0); }
const WIDTHS = [1440, 1024, 900, 768, 390];
const suffix = Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json", ...(opts.token ? { Authorization: "Bearer " + opts.token } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const j = await res.json().catch(() => ({}));
  return { status: res.status, data: j.data };
}

// Sections from the served TAB_GROUPS so the sweep always covers all.
const html = await (await fetch(BASE + "/")).text();
const groupsMatch = html.match(/var TAB_GROUPS = \{([\s\S]*?)\n\};/);
const sections = groupsMatch ? [...groupsMatch[1].matchAll(/\["([a-z-]+)",/g)].map((m) => m[1]) : [];
if (!sections.length) { console.error("text sweep: no sections found"); process.exit(1); }

const signup = await api("/api/auth/signup", { method: "POST", body: {
  email: `sweep-${suffix}@example.com`, password: "sweep-password-1",
  name: "Sweep QA", org_name: "Sweep QA " + suffix } });
const token = signup.data?.token;
if (!token) { console.error("text sweep: signup failed", signup.status); process.exit(1); }
// Seed long names/emails so tables and cards carry realistic worst-case text.
await api("/api/mailboxes", { method: "POST", token, body: {
  email: `sweep-sender-with-a-long-address-${suffix}@a-very-long-sending-domain.example.com`,
  display_name: "Sweep Sender With A Long Display Name", provider: "gmail", transport: "simulated" } });
const list = await api("/api/lists", { method: "POST", token, body: { name: "Sweep prospects with a long list name " + suffix } });
if (list.data?.id) {
  await api("/api/contacts", { method: "POST", token, body: {
    email: `a.prospect.with.a.long.address-${suffix}@prospect-company.example.com`,
    first_name: "Alexandria", last_name: "Longlastname", company: "Prospect Company With A Long Name", list_id: list.data.id } });
  await api("/api/campaigns", { method: "POST", token, body: {
    name: "Sweep campaign with a long descriptive name " + suffix, list_id: list.data.id } });
}

// Serve the live HTML from localhost and proxy /api to the live Worker:
// headless Chrome in some sandboxes cannot use the egress proxy, while
// Node fetch can. The page, CSS and data are the real deployed ones.
const appPort = 9400 + Math.floor(Math.random() * 300);
const appServer = createServer(async (req, res) => {
  try {
    if (req.url.startsWith("/api/") || req.url === "/health") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const upstream = await fetch(BASE + req.url, {
        method: req.method,
        headers: { "Content-Type": "application/json",
          ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}) },
        body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
      });
      res.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") || "application/json" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  } catch (e) {
    res.writeHead(502); res.end(String(e && e.message || e));
  }
});
await new Promise((r) => appServer.listen(appPort, "127.0.0.1", r));
const APP = `http://127.0.0.1:${appPort}`;
const port = 9300 + Math.floor(Math.random() * 400);
const chrome = spawn(CHROME, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-proxy-server",
  `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1",
  "--user-data-dir=/tmp/warmbly-sweep-" + suffix, "about:blank"], { stdio: "ignore" });

async function cdp() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("chrome debugging endpoint not ready");
}

let offenders = [], checked = 0, sectionsChecked = 0;
try {
  const ws = new WebSocket(await cdp());
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let id = 0; const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const i = ++id; pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result?.result?.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: APP + "/" });
  for (let i = 0; i < 50; i++) {
    const href = await evaluate("location.href").catch(() => "");
    if (href.startsWith(APP)) break;
    await sleep(200);
  }
  await sleep(1200);
  await evaluate(`localStorage.setItem("warmbly_token", ${JSON.stringify(token)}); location.reload();`);
  await sleep(2500);

  const MEASURE = `(() => {
    const out = []; let n = 0;
    const els = document.querySelectorAll("body *");
    for (const e of els) {
      if (e.closest(".sr-only, script, style, svg, .table-wrap, .subnav, .thread-items, .ws-menu")) continue;
      if (["INPUT","SELECT","TEXTAREA","OPTION","BR","HR","IMG","CANVAS"].includes(e.tagName)) continue;
      const text = [...e.childNodes].filter(c => c.nodeType === 3).map(c => c.textContent.trim()).join(" ").trim();
      if (!text) continue;
      const r = e.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const cs = getComputedStyle(e);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      n++;
      const dw = e.scrollWidth - e.clientWidth, dh = e.scrollHeight - e.clientHeight;
      const clippedX = dw > 1, clippedY = dh > 1 && cs.overflowY !== "visible";
      if (!clippedX && !clippedY) continue;
      const title = e.getAttribute("title") || "";
      if (title && title.includes(text.slice(0, 24))) continue; // full text in tooltip
      out.push({ tag: e.tagName.toLowerCase(), cls: (e.className.baseVal ?? e.className ?? "").toString().slice(0, 60),
        text: text.slice(0, 80), dw, dh, overflow: cs.overflow, whiteSpace: cs.whiteSpace,
        w: Math.round(r.width), h: Math.round(r.height) });
    }
    return { n, out };
  })()`;

  for (const width of WIDTHS) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    for (const section of sections) {
      await evaluate(`go(${JSON.stringify(section)})`);
      await sleep(650);
      const res = await evaluate(MEASURE);
      checked += res.n; sectionsChecked++;
      for (const o of res.out) offenders.push({ width, section, ...o });
    }
    // Help modal + provider picker are overlays, sweep them too.
    await evaluate(`openHelp()`);
    await sleep(400);
    let res = await evaluate(MEASURE);
    checked += res.n;
    for (const o of res.out) offenders.push({ width, section: "(help modal)", ...o });
    await evaluate(`closeForm()`);
  }
  ws.close();
} finally {
  chrome.kill();
  appServer.close();
  await api("/api/workspace", { method: "DELETE", token, body: { confirm: "DELETE" } }).catch(() => {});
}

// Dedupe identical offenders across widths/sections for reporting.
const seen = new Map();
for (const o of offenders) {
  const k = [o.cls, o.text].join("|");
  if (!seen.has(k)) seen.set(k, o);
}
console.log(`text sweep: ${sectionsChecked} section renders (${sections.length} sections x ${WIDTHS.length} widths), ${checked} text elements checked`);
if (seen.size) {
  console.log(`FAIL: ${seen.size} unique clipped/spilling text elements (${offenders.length} occurrences):`);
  for (const o of seen.values()) {
    console.log(`  [${o.width}px ${o.section}] <${o.tag} class="${o.cls}"> "${o.text}" dw=${o.dw} dh=${o.dh} overflow=${o.overflow} whiteSpace=${o.whiteSpace} box=${o.w}x${o.h}`);
  }
  process.exit(1);
}
console.log("text sweep passed: no clipped or spilling text");
