// Warmbly v2 dashboard UI. Single self-contained HTML document, no external assets.
// The embedded script deliberately uses string concatenation only (no backticks,
// no dollar-brace sequences) so it can live inside this template literal safely.
export const UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Warmbly — Cold email and warmup</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#faf7f4;color:#1f1b16;word-break:normal;overflow-wrap:break-word}
a{color:#c2410c}
button{font:inherit;cursor:pointer;white-space:nowrap}
.btn{background:#ea580c;color:#fff;border:0;border-radius:8px;padding:9px 16px;font-weight:600;white-space:nowrap}
.btn:hover{background:#c2410c}
.btn:disabled{opacity:.55;cursor:default}
.btn-ghost{background:#fff;color:#1f1b16;border:1px solid #e7ded4;border-radius:8px;padding:8px 14px;font-weight:600;white-space:nowrap}
.btn-ghost:hover{border-color:#ea580c;color:#c2410c}
.btn-danger{background:#fff;color:#991b1b;border:1px solid #fecaca;border-radius:8px;padding:8px 14px;font-weight:600;white-space:nowrap}
.btn-danger:hover{background:#fef2f2}
.btn-sm{padding:5px 10px;font-size:13px;border-radius:6px}
input,select,textarea{width:100%;padding:9px 11px;border:1px solid #ddd2c4;border-radius:8px;font:inherit;background:#fff;min-width:0;word-break:normal}
input:disabled,select:disabled,textarea:disabled{background:#f5f0ea;color:#78716c}
textarea{line-height:1.5;resize:vertical}
label{display:block;font-size:13px;font-weight:600;margin:12px 0 5px;color:#57534e;word-break:normal}
.help{font-size:13px;color:#78716c;line-height:1.55;margin:6px 0 0}
.login-wrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:linear-gradient(135deg,#fff7ed,#faf7f4 55%,#ffedd5)}
.login-card{background:#fff;border:1px solid #f0e2d0;border-radius:16px;padding:36px;max-width:440px;width:100%;box-shadow:0 18px 50px rgba(194,65,12,.12)}
.brand{display:flex;align-items:center;gap:10px;font-size:24px;font-weight:800;letter-spacing:-.02em;white-space:nowrap}
.flame{width:34px;height:34px;border-radius:10px;background:linear-gradient(145deg,#f97316,#dc2626);color:#fff;display:flex;align-items:center;justify-content:center;font-size:19px;flex:0 0 auto}
.auth-tabs{display:flex;gap:8px;margin:20px 0 4px}
.auth-tab{flex:1;padding:9px 10px;border-radius:8px;border:1px solid #e7ded4;background:#fff;font-weight:650;color:#57534e;white-space:nowrap}
.auth-tab.active{background:#ea580c;border-color:#ea580c;color:#fff}
.layout{display:flex;min-height:100vh}
.sidebar{width:232px;flex:0 0 232px;background:#1c1410;color:#f5ede4;padding:20px 14px;display:flex;flex-direction:column;gap:4px}
.sidebar .brand{color:#fff;padding:4px 8px 16px;font-size:21px}
.nav-item{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:9px;color:#e7dccf;text-decoration:none;font-weight:550;white-space:nowrap}
.nav-item:hover{background:#2c2018;color:#fff}
.nav-item.active{background:#ea580c;color:#fff}
.subnav{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 20px}
.subnav-item{display:inline-flex;align-items:center;padding:8px 14px;border-radius:999px;border:1px solid #e7ded4;background:#fff;color:#57534e;text-decoration:none;font-weight:600;font-size:14px;white-space:nowrap}
.subnav-item:hover{border-color:#ea580c;color:#c2410c}
.subnav-item.active{background:#1c1410;border-color:#1c1410;color:#fff}
.side-foot{margin-top:auto;font-size:12.5px;color:#c9b8a6;padding:10px 8px;line-height:1.55}
.presence{display:flex;align-items:center;gap:7px;margin-top:10px;color:#e7dccf;font-weight:600;white-space:nowrap}
.presence-dot{width:9px;height:9px;border-radius:99px;background:#22c55e;flex:0 0 auto;box-shadow:0 0 0 3px rgba(34,197,94,.22)}
.presence-dot.off{background:#a8a29e;box-shadow:none}
.presence-names{color:#c9b8a6;font-size:12px;line-height:1.5;margin-top:2px;word-break:normal}
.badge{display:inline-block;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:700;background:#ffedd5;color:#9a3412;white-space:nowrap}
.badge-green{background:#dcfce7;color:#166534}
.badge-gray{background:#f5f0ea;color:#57534e}
.badge-red{background:#fee2e2;color:#991b1b}
.badge-blue{background:#dbeafe;color:#1e40af}
.badge-amber{background:#fef3c7;color:#92400e}
.main{flex:1;min-width:0;padding:28px 32px 60px;max-width:1280px}
.page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:20px}
h1{font-size:27px;margin:0 0 5px;letter-spacing:-.02em}
h2{font-size:18px;margin:0 0 12px}
h3{font-size:15px;margin:0 0 8px}
.sub{color:#78716c;margin:0;line-height:1.55}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;margin-bottom:18px}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin-bottom:18px}
.card{background:#fff;border:1px solid #eee3d6;border-radius:14px;padding:18px;min-width:0;margin-bottom:18px}
.card .card{margin-bottom:0}
.stat-label{font-size:12.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#a08b76;white-space:nowrap}
.stat-value{font-size:30px;font-weight:800;margin:6px 0 2px;letter-spacing:-.02em}
.stat-note{color:#78716c;font-size:13px;line-height:1.5}
.table-wrap{overflow-x:auto;background:#fff;border:1px solid #eee3d6;border-radius:14px;margin-bottom:18px}
table{border-collapse:collapse;width:100%;min-width:640px}
th,td{text-align:left;padding:12px 14px;border-bottom:1px solid #f4ece2;font-size:14px;vertical-align:top;word-break:normal}
th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#a08b76;background:#fdfaf6;white-space:nowrap}
tr:last-child td{border-bottom:0}
.muted{color:#78716c;font-size:13px;line-height:1.5}
.strong{font-weight:650}
.chart{display:flex;align-items:flex-end;gap:6px;height:150px;padding-top:10px}
.bar-col{flex:1;display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0}
.bar{width:100%;max-width:34px;background:linear-gradient(180deg,#fb923c,#ea580c);border-radius:5px 5px 0 0;min-height:3px}
.bar-label{font-size:10.5px;color:#a08b76;white-space:nowrap}
.modal-bg{position:fixed;inset:0;background:rgba(28,20,16,.55);display:flex;align-items:flex-start;justify-content:center;padding:36px 16px;z-index:50;overflow-y:auto}
.modal{background:#fff;border-radius:16px;padding:26px;max-width:560px;width:100%}
.modal-wide{max-width:760px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.row-tight{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.spacer{flex:1}
.notice{background:#fff7ed;border:1px solid #fed7aa;color:#7c2d12;border-radius:12px;padding:13px 16px;margin-bottom:18px;font-size:14px;line-height:1.55}
.notice-green{background:#f0fdf4;border-color:#bbf7d0;color:#14532d}
.notice-amber{background:#fffbeb;border-color:#fde68a;color:#78350f}
.error{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:10px;padding:11px 14px;margin:12px 0;font-size:14px;line-height:1.5}
.success{background:#f0fdf4;border:1px solid #bbf7d0;color:#14532d;border-radius:10px;padding:11px 14px;margin:12px 0;font-size:14px;line-height:1.5}
.kanban{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;margin-bottom:18px}
.stage{background:#f7f1ea;border:1px solid #eee3d6;border-radius:14px;padding:14px;min-width:0}
.deal{background:#fff;border:1px solid #eee3d6;border-radius:10px;padding:12px;margin-bottom:10px}
.health{height:8px;background:#f0e6da;border-radius:99px;overflow:hidden;min-width:80px}
.health>div{height:100%;background:#22c55e}
.usage{height:10px;background:#f0e6da;border-radius:99px;overflow:hidden;margin:8px 0 4px}
.usage>div{height:100%;background:linear-gradient(90deg,#fb923c,#ea580c);border-radius:99px}
.plan-card{border:1px solid #eee3d6;border-radius:14px;padding:18px;background:#fff;min-width:0}
.plan-card.current{border-color:#ea580c;box-shadow:0 10px 30px rgba(234,88,12,.12)}
.plan-price{font-size:28px;font-weight:800;letter-spacing:-.02em}
.chip{display:inline-block;padding:7px 12px;border:1px solid #fed7aa;background:#fff7ed;color:#7c2d12;border-radius:999px;font-size:13px;font-weight:600;margin:0 6px 8px 0;white-space:normal;text-align:left}
.chip:hover{border-color:#ea580c}
.copy-row{display:flex;gap:8px;align-items:center}
.copy-row input{flex:1;min-width:0}
.check-row{display:flex;gap:10px;align-items:flex-start;margin-top:14px}
.check-row input{width:auto;margin-top:3px;flex:0 0 auto}
.check-row label{margin:0}
.kv{display:flex;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:1px solid #f4ece2;font-size:14px}
.kv:last-child{border-bottom:0}
.pre-wrap{white-space:pre-wrap;line-height:1.6;font-size:14px;word-break:normal}
#toast-root{position:fixed;right:18px;bottom:18px;z-index:90;display:flex;flex-direction:column;gap:10px;max-width:min(380px,calc(100vw - 36px))}
.toast{background:#1c1410;color:#fff7ed;border-radius:12px;padding:13px 16px;font-size:14px;line-height:1.5;box-shadow:0 16px 40px rgba(28,20,16,.28);cursor:pointer;word-break:normal}
.toast-error{background:#7f1d1d;color:#fef2f2}
.toast-success{background:#14532d;color:#f0fdf4}
.section-title{margin:28px 0 12px}
.inline-select{width:auto;min-width:130px;padding:6px 8px;font-size:13px}
@media(max-width:820px){.layout{flex-direction:column}.sidebar{width:100%;flex:none;flex-direction:row;flex-wrap:wrap;align-items:center}.sidebar .brand{padding:4px 8px}.side-foot{display:block;width:100%;margin-top:6px}.main{padding:20px 16px 48px}}

/* PlusVibe parity design tokens (Phase 0) */
:root{--pv-bg:#eef2f7;--pv-sheet:#fff;--pv-border:#dbe4f0;--pv-text:#17233b;--pv-muted:#64748b;--pv-primary:#4f46e5;--pv-primary-dark:#4338ca;--pv-accent:#f43f5e;--pv-green:#16a34a;--pv-amber:#d97706;--pv-red:#dc2626;--pv-radius:14px;--pv-shadow:0 18px 50px rgba(23,35,59,.10)}
body{background:var(--pv-bg);color:var(--pv-text)}
a{color:var(--pv-primary)}
.btn{background:var(--pv-primary);border-radius:9px}.btn:hover{background:var(--pv-primary-dark)}
.btn-ghost{border-color:var(--pv-border);color:var(--pv-text)}.btn-ghost:hover{border-color:var(--pv-primary);color:var(--pv-primary)}
input,select,textarea{border-color:var(--pv-border);border-radius:9px}
input:focus,select:focus,textarea:focus{outline:2px solid #c7d2fe;border-color:var(--pv-primary)}
.layout{margin:14px;background:var(--pv-sheet);border:1px solid var(--pv-border);border-radius:20px;box-shadow:var(--pv-shadow);min-height:calc(100vh - 28px);overflow:hidden}
.sidebar{width:64px;flex:0 0 64px;background:#fbfcfe;color:var(--pv-text);border-right:1px solid var(--pv-border);padding:16px 8px;align-items:center;transition:width .18s ease,flex-basis .18s ease}
.sidebar.expanded{width:216px;flex-basis:216px;align-items:stretch}
.sidebar .brand{color:var(--pv-text);padding:4px 6px 16px;font-size:19px;justify-content:center}
.sidebar:not(.expanded) .brand-name,.sidebar:not(.expanded) .nav-label,.sidebar:not(.expanded) .side-foot{display:none}
.nav-item{color:#334155;justify-content:center;padding:11px 10px;border-radius:10px}
.sidebar.expanded .nav-item{justify-content:flex-start}
.nav-item:hover{background:#eef2ff;color:var(--pv-primary)}
.nav-item.active{background:var(--pv-primary);color:#fff}
.nav-icon{font-size:18px;line-height:1;flex:0 0 auto}
.rail-toggle{margin-top:auto;background:#fff;border:1px solid var(--pv-border);border-radius:9px;padding:8px;color:var(--pv-muted);width:100%}
.main{max-width:none;padding:0 28px 56px}
.topbar{display:flex;align-items:center;gap:14px;padding:16px 0;border-bottom:1px solid #edf2f7;margin-bottom:20px;flex-wrap:wrap}
.topbar .ws-switch{font-weight:700;border:1px solid var(--pv-border);background:#fff;border-radius:9px;padding:8px 13px;white-space:nowrap}
.topbar .spacer{flex:1}
.icon-btn{width:38px;height:38px;border-radius:10px;border:1px solid var(--pv-border);background:#fff;color:#334155;display:inline-flex;align-items:center;justify-content:center}
.avatar{width:38px;height:38px;border-radius:999px;background:linear-gradient(145deg,var(--pv-primary),var(--pv-accent));color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:800}
.usage-pill{border:1px solid var(--pv-border);border-radius:999px;padding:7px 12px;font-size:13px;font-weight:650;color:#334155;background:#f8fafc;white-space:nowrap}
.card{border-color:var(--pv-border);border-radius:var(--pv-radius)}
.subnav-item{border-color:var(--pv-border);color:#475569}.subnav-item:hover{border-color:var(--pv-primary);color:var(--pv-primary)}
.subnav-item.active{background:var(--pv-primary);border-color:var(--pv-primary);color:#fff}
table th{background:#f8fafc;color:#475569}
.kpi-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px;margin:0 0 18px}
.kpi{background:#fff;border:1px solid var(--pv-border);border-radius:var(--pv-radius);padding:16px}
.kpi .kpi-label{color:var(--pv-muted);font-size:13px;font-weight:650}
.kpi .kpi-value{color:var(--pv-primary);font-size:26px;font-weight:800;margin-top:4px}
.filter-chips{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
.filter-chip{display:inline-flex;gap:7px;align-items:center;background:#eef2ff;color:#3730a3;border:1px solid #c7d2fe;border-radius:999px;padding:5px 11px;font-size:13px;font-weight:650}
.bulk-bar{position:sticky;bottom:16px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:#17233b;color:#fff;border-radius:13px;padding:12px 16px;box-shadow:0 16px 40px rgba(23,35,59,.28);z-index:40}
.skeleton{background:linear-gradient(90deg,#eef2f7,#f8fafc,#eef2f7);border-radius:10px;min-height:18px}
.drawer{position:fixed;top:0;right:0;height:100dvh;width:min(720px,94vw);background:#fff;z-index:80;box-shadow:-18px 0 50px rgba(23,35,59,.22);overflow:auto;padding:22px}
.drawer-backdrop{position:fixed;inset:0;background:rgba(15,23,42,.42);z-index:79}
body.dark{--pv-bg:#0b1220;--pv-sheet:#111827;--pv-border:#263449;--pv-text:#e5edf8;--pv-muted:#9fb0c3}
body.dark .card,body.dark .kpi,body.dark input,body.dark select,body.dark textarea,body.dark .btn-ghost,body.dark .subnav-item,body.dark .icon-btn,body.dark .topbar .ws-switch{background:#162033;color:var(--pv-text)}
body.dark .sidebar{background:#0f172a}
@media(max-width:820px){.layout{margin:0;border-radius:0;min-height:100vh}.sidebar{width:56px;flex-basis:56px;flex-direction:column;flex-wrap:nowrap}.sidebar.expanded{width:190px;flex-basis:190px}.main{padding:0 14px 44px}}
</style>
</head>
<body>
<div id="app"></div>
<div id="modal-root"></div>
<div id="toast-root" aria-live="polite"></div>
<script>
var token = localStorage.getItem("warmbly_token") || "";
var me = null;
var requestedSection = new URLSearchParams(location.search).get("section") || "";
var section = requestedSection || "dashboard";
var loginMode = "signin";
var inviteToken = "";
var pendingConnected = "";
var presenceUsers = [];
var ws = null;
var wsFailures = 0;
var wsPingTimer = null;
var wsReconnectTimer = null;
var pollTimer = null;
var refreshTimer = null;
var scrollRestoreY = null;
var suppressScrollRestore = false;
var hasLiveMailbox = null;
var NL = String.fromCharCode(10);
window._lists = [];
window._mailboxes = [];
window._pools = [];
window._campaigns = [];
window._subjectsByPrefix = {};
window._aiSeqSteps = [];
window._aiSeqCampaign = "";
window._inboxFilter = "";
window._confirmCb = null;

function el(id) { return document.getElementById(id); }
function val(id) { var n = el(id); return n ? String(n.value || "").trim() : ""; }
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function q(v) { return esc(JSON.stringify(String(v == null ? "" : v))); }
function api(path, opts) {
  opts = opts || {};
  var h = { "Content-Type": "application/json" };
  if (token) h.Authorization = "Bearer " + token;
  return fetch(path, {
    method: opts.method || "GET",
    headers: h,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (!r.ok || !j.ok) throw new Error(j.error || ("Request failed (" + r.status + ")"));
      return j.data;
    });
  });
}
function safe(p, fallback) { return p.catch(function () { return fallback; }); }
function badge(text, kind) { return '<span class="badge ' + (kind || "") + '">' + esc(text) + "</span>"; }
function statusBadge(s) {
  s = String(s || "unknown");
  if (["active", "connected", "interested", "won", "verified", "delivered", "sent", "done", "open"].indexOf(s) >= 0) return badge(s.replace(/_/g, " "), "badge-green");
  if (["quarantined", "bounce", "bounced", "failed", "error", "disconnected"].indexOf(s) >= 0) return badge(s.replace(/_/g, " "), "badge-red");
  if (["paused", "not_interested", "out_of_office", "draft", "queued", "scheduled"].indexOf(s) >= 0) return badge(s.replace(/_/g, " "), "badge-gray");
  return badge(s.replace(/_/g, " "), "badge-blue");
}
function money(c) { return "$" + ((Number(c) || 0) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 }); }
function fmtDate(s) {
  if (!s) return "Never";
  var d = new Date(s);
  if (isNaN(d)) return esc(s);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
function toast(msg, kind) {
  var root = el("toast-root");
  if (!root) return;
  var node = document.createElement("div");
  node.className = "toast" + (kind === "error" ? " toast-error" : kind === "success" ? " toast-success" : "");
  node.textContent = String(msg || "");
  node.title = "Dismiss";
  node.onclick = function () { if (node.parentNode) node.parentNode.removeChild(node); };
  root.appendChild(node);
  setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 6500);
}
function copyText(text, msg) {
  var done = function () { toast(msg || "Copied to clipboard.", "success"); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(String(text || "")).then(done).catch(function () { fallbackCopy(text, done); });
  } else fallbackCopy(text, done);
}
function fallbackCopy(text, done) {
  var ta = document.createElement("textarea");
  ta.value = String(text || "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand("copy"); done(); } catch (e) { toast("Select the text and copy it manually.", "error"); }
  document.body.removeChild(ta);
}
function transportLabel(t) {
  if (t === "gmail_api") return "Gmail API";
  if (t === "microsoft_graph") return "Microsoft Graph";
  if (t === "smtp_imap") return "SMTP / IMAP";
  if (t === "simulated") return "Recorded only";
  return t ? String(t).replace(/_/g, " ") : "Not connected";
}
function transportBadge(m) {
  var t = m && m.transport;
  if (t && t !== "simulated") return badge(transportLabel(t), "badge-green");
  if (t === "simulated") return badge(transportLabel(t), "badge-amber");
  return badge("Not connected", "badge-gray");
}
function setLiveFromMailboxes(list) {
  if (!Array.isArray(list)) return;
  hasLiveMailbox = list.some(function (m) { return m && m.transport && m.transport !== "simulated"; });
  updateSidebarMeta();
}
function refreshTransport() {
  if (!token) return;
  api("/api/mailboxes").then(function (list) {
    window._mailboxes = list || [];
    setLiveFromMailboxes(window._mailboxes);
  }).catch(function () {});
}
function presenceHtml() {
  var n = presenceUsers.length;
  var names = presenceUsers.map(function (u) { return u.email || u.user_id || "Teammate"; });
  var label = n === 1 ? "1 online" : n + " online";
  var title = names.length ? names.join(", ") : "No teammates online right now";
  return '<div class="presence" title="' + esc(title) + '"><span class="presence-dot' + (n ? "" : " off") + '"></span><span>' + esc(label) + "</span></div>"
    + (names.length ? '<div class="presence-names">' + esc(names.join(", ")) + "</div>" : "");
}
function transportSidebarHtml() {
  if (hasLiveMailbox === true) {
    return badge("Live transport", "badge-green")
      + '<div style="margin-top:8px">Connected mailboxes send and sync for real.</div>';
  }
  if (hasLiveMailbox === false) {
    return badge("Connect a mailbox", "badge-amber")
      + '<div style="margin-top:8px">Connect Gmail, Microsoft, or SMTP / IMAP to start live sending.</div>';
  }
  return badge("Checking mailboxes", "badge-gray")
    + '<div style="margin-top:8px">Checking your mailbox connections.</div>';
}
function updateSidebarMeta() {
  var t = el("side-transport");
  if (t) t.innerHTML = transportSidebarHtml();
  var p = el("side-presence");
  if (p) p.innerHTML = presenceHtml();
}
// Exactly six top-level tabs. Every section lives under one tab and stays
// reachable through that tab's sub-navigation; go(section) deep links keep
// working and activate the parent tab plus the section's sub-tab.
var TABS = [["dashboard", "Dashboard"], ["campaigns", "Campaigns"], ["leads", "Leads"], ["inbox", "Inbox"], ["mailboxes", "Mailboxes"], ["settings", "Settings"]];
var TAB_GROUPS = {
  dashboard: [["dashboard", "Dashboard"], ["analytics", "Analytics"], ["benchmarks", "Benchmarks"], ["credits", "Credits"]],
  campaigns: [["campaigns", "Campaigns"], ["campaign-tools", "Campaign Tools"], ["templates", "Templates"], ["automations", "Automations"], ["lifecycle", "Lifecycle"], ["dialer", "Dialer"], ["voice-chat", "Voice & Chat"]],
  leads: [["contacts", "Contacts"], ["prospects", "Prospects"], ["lead-finder", "Lead Finder"], ["tags-labels", "Tags & Labels"], ["visitors", "Visitors"], ["crm", "CRM"]],
  inbox: [["inbox", "Inbox"], ["unibox", "Unibox"], ["copilot", "Copilot"]],
  mailboxes: [["mailboxes", "Mailboxes"], ["warmup", "Warmup"], ["mailbox-fleet", "Mailbox Fleet"], ["deliverability", "Deliverability"], ["deliverability-pro", "Deliverability Pro"], ["provisioning", "Provisioning"]],
  settings: [["settings", "Settings"], ["agency", "Agency"], ["developer", "Developer"], ["developers", "Developers"], ["webhooks", "Webhooks"], ["security", "Security"], ["enterprise-sso", "Enterprise SSO"]]
};
var SECTION_TAB = {};
TABS.forEach(function (t) {
  (TAB_GROUPS[t[0]] || []).forEach(function (s) { SECTION_TAB[s[0]] = t[0]; });
});
function tabForSection(s) { return SECTION_TAB[s] || "settings"; }
function subnavHtml() {
  var items = TAB_GROUPS[tabForSection(section)] || [];
  if (items.length < 2) return "";
  return '<nav class="subnav" aria-label="Section">' + items.map(function (s) {
    return '<a href="?section=' + encodeURIComponent(s[0]) + '" class="subnav-item' + (section === s[0] ? " active" : "") + '" onclick="go(' + q(s[0]) + ');return false">' + esc(s[1]) + "</a>";
  }).join("") + "</nav>";
}
var TAB_ICONS = { dashboard: "\u25A6", campaigns: "\u27A4", leads: "\u263A", inbox: "\u2709", mailboxes: "\u2709", settings: "\u2699" };
function railExpanded() { try { return localStorage.getItem("warmbly_rail") === "1"; } catch (e) { return false; } }
function toggleRail() { try { localStorage.setItem("warmbly_rail", railExpanded() ? "0" : "1"); } catch (e) {} render(); }
function toggleDark() { document.body.classList.toggle("dark"); try { localStorage.setItem("warmbly_dark", document.body.classList.contains("dark") ? "1" : "0"); } catch (e) {} }
function openPalette() {
  var items = [];
  TABS.forEach(function (t) { (TAB_GROUPS[t[0]] || []).forEach(function (s) { items.push(s); }); });
  openModal("Jump to", '<input id="palette-q" placeholder="Search sections" oninput="filterPalette()"><div id="palette-list" style="margin-top:12px;display:grid;gap:6px">'
    + items.map(function (s) { return '<button class="btn-ghost" data-palette="' + esc(s[1].toLowerCase()) + '" style="text-align:left" onclick="closeForm();go(' + q(s[0]) + ')">' + esc(s[1]) + "</button>"; }).join("") + "</div>");
  setTimeout(function () { var n = el("palette-q"); if (n) n.focus(); }, 30);
}
function filterPalette() {
  var needle = val("palette-q").toLowerCase();
  document.querySelectorAll("[data-palette]").forEach(function (n) {
    n.style.display = n.getAttribute("data-palette").indexOf(needle) >= 0 ? "" : "none";
  });
}
document.addEventListener("keydown", function (e) {
  if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "k") { e.preventDefault(); openPalette(); }
  if (e.key === "Escape") closeForm();
});
try { if (localStorage.getItem("warmbly_dark") === "1") document.body.classList.add("dark"); } catch (e) {}
function shell(content) {
  var activeTab = tabForSection(section);
  var expanded = railExpanded();
  var nav = TABS.map(function (t) {
    return '<a href="#" class="nav-item' + (activeTab === t[0] ? " active" : "") + '" title="' + esc(t[1]) + '" aria-label="' + esc(t[1]) + '" onclick="goTab(' + q(t[0]) + ');return false"><span class="nav-icon" aria-hidden="true">' + (TAB_ICONS[t[0]] || "\u2022") + '</span><span class="nav-label">' + esc(t[1]) + "</span></a>";
  }).join("");
  var email = me ? (me.email || "") : "";
  var initials = email ? email.slice(0, 1).toUpperCase() : "W";
  var topbar = '<header class="topbar"><button class="ws-switch" onclick="go(' + q("agency") + ')" title="Workspaces">My Workspace \u25BE</button>'
    + '<button class="btn-ghost btn-sm" onclick="openPalette()">Search \u00B7 Ctrl K</button><span class="spacer"></span>'
    + '<span class="usage-pill" id="usage-pill">All features included</span>'
    + '<button class="icon-btn" title="Notifications" aria-label="Notifications" onclick="go(' + q("settings") + ')">\uD83D\uDD14</button>'
    + '<button class="icon-btn" title="Toggle dark mode" aria-label="Toggle dark mode" onclick="toggleDark()">\u263E</button>'
    + '<span class="avatar" title="' + esc(email) + '">' + esc(initials) + "</span></header>";
  el("app").innerHTML = '<div class="layout"><aside class="sidebar' + (expanded ? " expanded" : "") + '"><div class="brand"><span class="flame">&#128293;</span><span class="brand-name">Warmbly</span></div>' + nav
    + '<button class="rail-toggle" onclick="toggleRail()" aria-label="Expand or collapse navigation">' + (expanded ? "\u00AB Collapse" : "\u00BB") + "</button>"
    + '<div class="side-foot"><div id="side-transport">' + transportSidebarHtml() + '</div><div id="side-presence">' + presenceHtml() + "</div>"
    + '<div style="margin-top:12px">' + esc(email) + '<br><a href="#" onclick="logout();return false">Sign out</a></div></div></aside>'
    + '<main class="main">' + topbar + subnavHtml() + content + "</main></div>";
  if (scrollRestoreY != null && !suppressScrollRestore) {
    window.scrollTo(0, scrollRestoreY);
    scrollRestoreY = null;
  }
}
function goTab(tab) {
  var items = TAB_GROUPS[tab] || [];
  go(items.length ? items[0][0] : "dashboard");
}
function go(s) {
  section = s;
  try { history.replaceState(null, "", location.pathname + "?section=" + encodeURIComponent(s)); } catch (e) {}
  render();
}
function logout() {
  token = "";
  me = null;
  presenceUsers = [];
  hasLiveMailbox = null;
  localStorage.removeItem("warmbly_token");
  stopRealtime();
  loginMode = "signin";
  renderLogin();
}
function head(title, sub, actions) {
  return '<div class="page-head"><div><h1>' + esc(title) + '</h1><p class="sub">' + esc(sub) + '</p></div><div class="row">' + (actions || "") + "</div></div>";
}
function loading(title) {
  suppressScrollRestore = true;
  shell(head(title, "Loading your workspace…"));
  suppressScrollRestore = false;
}
function failView(title, e) {
  shell(head(title, "Something needs attention") + '<div class="error">' + esc(e.message || e) + '</div><button class="btn-ghost" onclick="render()">Try again</button>');
}
function table(headers, rows) {
  if (!rows.length) return '<div class="card"><p class="muted" style="margin:0">Nothing here yet.</p></div>';
  return '<div class="table-wrap"><table><thead><tr>' + headers.map(function (h) { return "<th>" + esc(h) + "</th>"; }).join("") + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
}
function statCard(label, value, note) {
  return '<div class="card" style="margin-bottom:0"><div class="stat-label">' + esc(label) + '</div><div class="stat-value">' + esc(value) + '</div><div class="stat-note">' + esc(note) + "</div></div>";
}
function closeForm() { el("modal-root").innerHTML = ""; }
function openModal(title, bodyHtml, wide) {
  el("modal-root").innerHTML = '<div class="modal-bg" onclick="if(event.target===this)closeForm()"><div class="modal' + (wide ? " modal-wide" : "") + '"><h2>' + esc(title) + '</h2><div id="form-error"></div>' + bodyHtml + "</div></div>";
}
function formError(e) {
  var n = el("form-error");
  if (n) n.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>";
  else toast(e.message || e, "error");
}
function showResult(title, bodyHtml) {
  openModal(title, bodyHtml + '<div class="row" style="margin-top:20px"><button class="btn" onclick="closeForm()">Done</button></div>', true);
}
function confirmModal(title, text, btnLabel, cb) {
  window._confirmCb = cb;
  openModal(title, '<p class="sub">' + esc(text) + '</p><div class="row" style="margin-top:20px"><button class="btn" onclick="runConfirm()">' + esc(btnLabel || "Confirm") + '</button><button class="btn-ghost" onclick="closeForm()">Cancel</button></div>');
}
function runConfirm() {
  var cb = window._confirmCb;
  window._confirmCb = null;
  closeForm();
  if (cb) Promise.resolve(cb()).catch(function (e) { toast(e.message || e, "error"); });
}
function fieldHtml(f) {
  var html = "";
  if (f.type === "checkbox") {
    html += '<div class="check-row"><input id="f-' + esc(f.name) + '" type="checkbox"' + (f.value ? " checked" : "") + '><div><label for="f-' + esc(f.name) + '">' + esc(f.label) + "</label>";
    if (f.help) html += '<p class="help">' + esc(f.help) + "</p>";
    return html + "</div></div>";
  }
  html += "<label>" + esc(f.label) + "</label>";
  if (f.type === "select") {
    html += '<select id="f-' + esc(f.name) + '">' + (f.options || []).map(function (o) {
      return '<option value="' + esc(o[0]) + '"' + (String(f.value == null ? "" : f.value) === String(o[0]) ? " selected" : "") + ">" + esc(o[1]) + "</option>";
    }).join("") + "</select>";
  } else if (f.type === "textarea") {
    html += '<textarea id="f-' + esc(f.name) + '" rows="' + (f.rows || 5) + '" placeholder="' + esc(f.placeholder || "") + '">' + esc(f.value || "") + "</textarea>";
  } else {
    html += '<input id="f-' + esc(f.name) + '" type="' + esc(f.type || "text") + '" placeholder="' + esc(f.placeholder || "") + '" value="' + esc(f.value == null ? "" : f.value) + '"' + (f.autocomplete ? ' autocomplete="' + esc(f.autocomplete) + '"' : "") + ">";
  }
  if (f.help) html += '<p class="help">' + esc(f.help) + "</p>";
  return html;
}
function openForm(title, fields, onSubmit, submitLabel) {
  var body = fields.map(fieldHtml).join("")
    + '<div class="row" style="margin-top:20px"><button class="btn" id="form-submit">' + esc(submitLabel || "Save") + '</button><button class="btn-ghost" onclick="closeForm()">Cancel</button></div>';
  openModal(title, body);
  el("form-submit").onclick = function () {
    var data = {};
    fields.forEach(function (f) {
      var node = el("f-" + f.name);
      if (!node) { data[f.name] = ""; return; }
      if (f.type === "checkbox") data[f.name] = !!node.checked;
      else {
        var v = String(node.value || "").trim();
        if (f.type === "number" && v !== "") v = Number(v);
        data[f.name] = v;
      }
    });
    var btn = el("form-submit");
    btn.disabled = true;
    Promise.resolve(onSubmit(data)).then(function (keepOpen) {
      if (keepOpen !== true) { closeForm(); render(); }
    }).catch(function (e) {
      btn.disabled = false;
      formError(e);
    });
  };
}

// ---------- Realtime presence and live updates ----------
function stopRealtime() {
  if (wsPingTimer) clearInterval(wsPingTimer);
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  if (pollTimer) clearInterval(pollTimer);
  wsPingTimer = null;
  wsReconnectTimer = null;
  pollTimer = null;
  if (ws) {
    try { ws.onclose = null; ws.close(); } catch (e) {}
    ws = null;
  }
}
function startPollingFallback() {
  if (pollTimer || !token) return;
  pollTimer = setInterval(function () {
    if (!token || el("modal-root").innerHTML) return;
    scrollRestoreY = window.scrollY || 0;
    render();
  }, 30000);
}
function connectRealtime() {
  if (!token || ws) return;
  var proto = location.protocol === "https:" ? "wss://" : "ws://";
  var url = proto + location.host + "/api/realtime?token=" + encodeURIComponent(token);
  try { ws = new WebSocket(url); } catch (e) { scheduleReconnect(); return; }
  ws.onopen = function () {
    wsFailures = 0;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (wsPingTimer) clearInterval(wsPingTimer);
    wsPingTimer = setInterval(function () {
      if (ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: "ping" })); } catch (e) {}
      }
    }, 25000);
  };
  ws.onmessage = function (ev) {
    var msg = null;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (!msg) return;
    if (msg.type === "hello" || msg.type === "presence") {
      presenceUsers = Array.isArray(msg.users) ? msg.users : [];
      updateSidebarMeta();
      return;
    }
    if (msg.type === "pong") return;
    if (msg.type === "event") handleRealtimeEvent(msg.event, msg.data || {});
  };
  ws.onerror = function () {
    try { ws.close(); } catch (e) {}
  };
  ws.onclose = function () {
    ws = null;
    if (wsPingTimer) { clearInterval(wsPingTimer); wsPingTimer = null; }
    if (token) scheduleReconnect();
  };
}
function scheduleReconnect() {
  wsFailures += 1;
  if (wsFailures >= 3) startPollingFallback();
  var delay = Math.min(30000, 1000 * Math.pow(2, Math.min(wsFailures, 5)));
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  wsReconnectTimer = setTimeout(function () {
    wsReconnectTimer = null;
    if (token) connectRealtime();
  }, delay);
}
function eventSections(eventName) {
  var map = {
    inbox_message: ["inbox", "dashboard"],
    reply: ["inbox", "dashboard", "crm"],
    campaign_send: ["campaigns", "dashboard", "deliverability"],
    tracking_open: ["campaigns", "dashboard", "deliverability"],
    tracking_click: ["campaigns", "dashboard", "deliverability"],
    warmup_activity: ["warmup", "mailboxes", "dashboard"],
    deal_changed: ["crm", "dashboard"],
    task_changed: ["crm", "dashboard"],
    mailbox_health: ["mailboxes", "deliverability", "warmup", "dashboard"]
  };
  return map[eventName] || ["dashboard"];
}
function eventMessage(eventName, data) {
  var detail = data.subject || data.email || data.name || data.title || data.message || data.from_email || "";
  var labels = {
    inbox_message: "New message in your inbox",
    reply: "New reply received",
    campaign_send: "Campaign email sent",
    tracking_open: "Campaign email opened",
    tracking_click: "Campaign link clicked",
    warmup_activity: "Warmup activity",
    deal_changed: "Deal updated",
    task_changed: "Task updated",
    mailbox_health: "Mailbox health changed"
  };
  var label = labels[eventName] || "Workspace updated";
  return detail ? label + ": " + detail : label;
}
function handleRealtimeEvent(eventName, data) {
  toast(eventMessage(eventName, data || {}));
  if (eventName === "mailbox_health") refreshTransport();
  if (eventSections(eventName).indexOf(section) < 0) return;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(function () {
    refreshTimer = null;
    if (!token || el("modal-root").innerHTML) return;
    scrollRestoreY = window.scrollY || 0;
    render();
  }, 800);
}

// ---------- Auth ----------
function renderLogin(error) {
  var connectedNote = pendingConnected
    ? '<div class="success">Mailbox connected' + (pendingConnected !== "1" ? " (" + esc(pendingConnected) + ")" : "") + ". Sign in to see it in Mailboxes.</div>"
    : "";
  var body = "";
  if (loginMode === "invite") {
    body = '<p class="sub" style="margin:12px 0 6px">You have been invited to a Warmbly workspace. Create your account to join.</p>'
      + connectedNote
      + (error ? '<div class="error">' + esc(error) + "</div>" : "")
      + '<label>Your name</label><input id="invite-name" type="text" autocomplete="name" placeholder="Your name">'
      + '<label>Email</label><input id="invite-email" type="email" autocomplete="email" placeholder="you@company.com">'
      + '<label>Password</label><input id="invite-password" type="password" autocomplete="new-password" placeholder="Choose a password">'
      + '<button class="btn" style="width:100%;margin-top:20px" onclick="doAcceptInvite()">Accept invitation</button>'
      + '<p class="muted" style="margin-top:16px">Already have an account? <a href="#" onclick="setLoginMode(' + q("signin") + ');return false">Sign in</a></p>';
  } else if (loginMode === "signup") {
    body = '<p class="sub" style="margin:12px 0 6px">Create your workspace for cold email campaigns and mailbox warmup.</p>'
      + '<div class="auth-tabs"><button class="auth-tab" onclick="setLoginMode(' + q("signin") + ')">Sign in</button><button class="auth-tab active" onclick="setLoginMode(' + q("signup") + ')">Create workspace</button></div>'
      + connectedNote
      + (error ? '<div class="error">' + esc(error) + "</div>" : "")
      + '<label>Your name</label><input id="signup-name" type="text" autocomplete="name" placeholder="Your name">'
      + '<label>Workspace name</label><input id="signup-org" type="text" autocomplete="organization" placeholder="Your company">'
      + '<label>Email</label><input id="signup-email" type="email" autocomplete="email" placeholder="you@company.com">'
      + '<label>Password</label><input id="signup-password" type="password" autocomplete="new-password" placeholder="Choose a password">'
      + '<button class="btn" style="width:100%;margin-top:20px" onclick="doSignup()">Create workspace</button>';
  } else {
    body = '<p class="sub" style="margin:12px 0 6px">Cold email campaigns and mailbox warmup, in one workspace.</p>'
      + '<div class="auth-tabs"><button class="auth-tab active" onclick="setLoginMode(' + q("signin") + ')">Sign in</button><button class="auth-tab" onclick="setLoginMode(' + q("signup") + ')">Create workspace</button></div>'
      + connectedNote
      + (error ? '<div class="error">' + esc(error) + "</div>" : "")
      + '<label>Email</label><input id="login-email" type="email" autocomplete="email" placeholder="you@company.com">'
      + '<label>Password</label><input id="login-password" type="password" autocomplete="current-password" placeholder="Your password">'
      + '<button class="btn" style="width:100%;margin-top:20px" onclick="doLogin()">Sign in</button>'
      + '<p class="muted" style="margin-top:16px">Connect Gmail, Microsoft, or SMTP / IMAP mailboxes for live sending, warmup, and reply sync.</p>';
  }
  el("app").innerHTML = '<div class="login-wrap"><div class="login-card"><div class="brand"><span class="flame">&#128293;</span>Warmbly</div>' + body + "</div></div>";
}
function setLoginMode(mode) { loginMode = mode; renderLogin(); }
function afterAuth(data) {
  token = data.token;
  me = data.user;
  localStorage.setItem("warmbly_token", token);
  section = requestedSection || "dashboard";
  requestedSection = "";
  inviteToken = "";
  if (window.history && history.replaceState) history.replaceState(null, "", location.pathname + (section === "dashboard" ? "" : "?section=" + encodeURIComponent(section)));
  connectRealtime();
  refreshTransport();
  render();
  if (pendingConnected) {
    toast("Mailbox connected" + (pendingConnected !== "1" ? " (" + pendingConnected + ")" : "") + ".", "success");
    pendingConnected = "";
    section = "mailboxes";
    render();
  }
}
function doLogin() {
  api("/api/auth/login", { method: "POST", body: { email: val("login-email"), password: el("login-password").value } })
    .then(afterAuth)
    .catch(function (e) { renderLogin(e.message); });
}
function doSignup() {
  api("/api/auth/signup", { method: "POST", body: { name: val("signup-name"), org_name: val("signup-org"), email: val("signup-email"), password: el("signup-password").value } })
    .then(afterAuth)
    .catch(function (e) { renderLogin(e.message); });
}
function doAcceptInvite() {
  api("/api/auth/accept-invite", { method: "POST", body: { token: inviteToken, name: val("invite-name"), email: val("invite-email"), password: el("invite-password").value } })
    .then(afterAuth)
    .catch(function (e) { renderLogin(e.message); });
}

// ---------- Dashboard ----------
function viewDashboard() {
  loading("Dashboard");
  Promise.all([api("/api/stats/overview"), safe(api("/api/mailboxes"), [])]).then(function (r) {
    var d = r[0] || {};
    var mailboxes = r[1] || [];
    window._mailboxes = mailboxes;
    setLiveFromMailboxes(mailboxes);
    var counts = d.counts || {};
    var events = d.events || {};
    var rates = d.rates || {};
    var series = d.series || [];
    var max = Math.max.apply(null, series.map(function (s) { return s.sent || 0; }).concat([1]));
    var chart = series.map(function (s) {
      var h = Math.round((s.sent || 0) / max * 110) + 3;
      return '<div class="bar-col"><div class="muted">' + (s.sent || 0) + '</div><div class="bar" style="height:' + h + 'px"></div><div class="bar-label">' + esc(String(s.date || "").slice(5)) + "</div></div>";
    }).join("");
    var activity = (d.activity || []).map(function (a) {
      return "<tr><td>" + esc(String(a.action || "").replace(/_/g, " ")) + "</td><td>" + esc(a.detail || "") + '</td><td class="muted">' + fmtDate(a.created_at) + "</td></tr>";
    });
    var notice = hasLiveMailbox
      ? '<div class="notice notice-green"><strong>Live transport is on.</strong> Campaigns and warmup send through your connected mailboxes, and replies sync back into your inbox.</div>'
      : '<div class="notice notice-amber"><strong>Connect a mailbox to start live sending.</strong> Add Gmail, Microsoft, or SMTP / IMAP in Mailboxes, then test the connection. <button class="btn btn-sm" style="margin-left:8px" onclick="go(' + q("mailboxes") + ')">Connect a mailbox</button></div>';
    shell(head("Dashboard", "Your outreach at a glance: campaigns, warmup and replies.")
      + notice
      + '<div class="grid">'
      + statCard("Sent", events.sent || 0, "All campaigns")
      + statCard("Open rate", (rates.open_rate || 0) + "%", (events.opens || 0) + " opens")
      + statCard("Reply rate", (rates.reply_rate || 0) + "%", (events.replies || 0) + " replies")
      + statCard("Bounce rate", (rates.bounce_rate || 0) + "%", (events.bounces || 0) + " bounces")
      + statCard("Active campaigns", counts.active_campaigns || 0, (counts.campaigns || 0) + " total")
      + statCard("Unread replies", counts.unread_inbox || 0, "In your inbox")
      + statCard("Mailboxes", counts.mailboxes || 0, "Sending accounts")
      + statCard("Warmup today", counts.warmup_tasks_today || 0, "Tasks scheduled")
      + "</div>"
      + '<div class="card"><h2>Sends, last 14 days</h2><div class="chart">' + chart + "</div></div>"
      + "<h2>Recent activity</h2>" + table(["Event", "Detail", "When"], activity));
  }).catch(function (e) { failView("Dashboard", e); });
}

// ---------- Campaigns ----------
function timezoneOptions() {
  var detected = "";
  try { detected = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) {}
  var zones = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Toronto", "America/Sao_Paulo", "Europe/London", "Europe/Berlin", "Europe/Paris", "Africa/Lagos", "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney", "Pacific/Auckland", "UTC"];
  if (detected && zones.indexOf(detected) < 0) zones.unshift(detected);
  return zones.map(function (z) { return [z, z.replace(/_/g, " ")]; });
}
function detectedTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch (e) { return "UTC"; }
}
function viewCampaigns() {
  loading("Campaigns");
  Promise.all([api("/api/campaigns"), api("/api/lists"), api("/api/mailboxes")]).then(function (r) {
    var campaigns = r[0] || [];
    window._campaigns = campaigns;
    window._lists = r[1] || [];
    window._mailboxes = r[2] || [];
    setLiveFromMailboxes(window._mailboxes);
    var rows = campaigns.map(function (c) {
      var windowText = (c.send_window_start || c.send_window_end)
        ? esc(c.send_window_start || "") + " to " + esc(c.send_window_end || "") + '<div class="muted">' + esc(c.timezone || "") + "</div>"
        : '<span class="muted">Any time</span>';
      var primary = "";
      if (c.status === "active") primary = '<button class="btn-ghost btn-sm" onclick="pauseCampaign(' + q(c.id) + ')">Pause</button>';
      else if (c.status === "paused") primary = '<button class="btn btn-sm" onclick="resumeCampaign(' + q(c.id) + ')">Resume</button>';
      else primary = '<button class="btn btn-sm" onclick="launchCampaign(' + q(c.id) + ')">Launch</button>';
      return '<tr><td><span class="strong">' + esc(c.name) + '</span><div class="muted">' + (c.step_count || 0) + " steps</div></td>"
        + "<td>" + statusBadge(c.status) + "</td>"
        + "<td>" + (c.sent_count || 0) + ' sent<div class="muted">' + (c.scheduled_count || 0) + " scheduled</div></td>"
        + "<td>" + (c.daily_cap || 0) + '/day<div class="muted">' + (c.spacing_minutes || 0) + " min spacing</div></td>"
        + "<td>" + windowText + "</td>"
        + '<td><div class="row-tight">' + primary
        + '<button class="btn-ghost btn-sm" onclick="addStep(' + q(c.id) + ')">Add step</button>'
        + '<button class="btn-ghost btn-sm" onclick="aiSequenceFor(' + q(c.id) + ')">Generate sequence with AI</button>'
        + '<button class="btn-ghost btn-sm" onclick="assignMailbox(' + q(c.id) + ')">Assign mailbox</button>'
        + '<button class="btn-ghost btn-sm" onclick="viewSteps(' + q(c.id) + ')">Steps</button>'
        + '<button class="btn-ghost btn-sm" onclick="viewSends(' + q(c.id) + ')">Sends</button>'
        + '<button class="btn-danger btn-sm" onclick="deleteCampaign(' + q(c.id) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    shell(head("Campaigns", "Multi-step sequences with per-mailbox caps, spacing, and sending windows.",
      '<button class="btn" onclick="newCampaign()">New campaign</button><button class="btn-ghost" onclick="aiSequencePicker()">Generate sequence with AI</button>')
      + table(["Campaign", "Status", "Volume", "Pacing", "Sending window", "Actions"], rows));
  }).catch(function (e) { failView("Campaigns", e); });
}
function newCampaign() {
  openForm("New campaign", [
    { name: "name", label: "Campaign name", placeholder: "Agency Growth Outreach" },
    { name: "list_id", label: "Contact list", type: "select", options: window._lists.map(function (l) { return [l.id, l.name + " (" + (l.contact_count || 0) + " contacts)"]; }) },
    { name: "daily_cap", label: "Daily cap per mailbox", type: "number", value: "50" },
    { name: "spacing_minutes", label: "Spacing between sends (minutes)", type: "number", value: "10" },
    { name: "send_window_start", label: "Sending window starts", type: "time", value: "09:00" },
    { name: "send_window_end", label: "Sending window ends", type: "time", value: "17:00" },
    { name: "timezone", label: "Timezone", type: "select", options: timezoneOptions(), value: detectedTimezone() },
    { name: "subject", label: "Step 1 subject", placeholder: "Quick idea for {{company}}" },
    { name: "body", label: "Step 1 body", type: "textarea", placeholder: "Hi {{first_name}}, …" }
  ], function (d) {
    var payload = {
      name: d.name, list_id: d.list_id, daily_cap: d.daily_cap, spacing_minutes: d.spacing_minutes,
      send_window_start: d.send_window_start, send_window_end: d.send_window_end, timezone: d.timezone,
      mailbox_ids: window._mailboxes.slice(0, 2).map(function (m) { return m.id; })
    };
    return api("/api/campaigns", { method: "POST", body: payload }).then(function (c) {
      if (d.subject && d.body) return api("/api/campaigns/" + c.id + "/steps", { method: "POST", body: { subject: d.subject, body: d.body, delay_days: 0, delay_minutes: 0 } });
      return c;
    }).then(function () { toast("Campaign created.", "success"); });
  }, "Create campaign");
}
function addStep(id) {
  var campaign = window._campaigns.filter(function (c) { return String(c.id) === String(id); })[0];
  var body = '<label>Subject</label><input id="step-subject" type="text" placeholder="Following up">'
    + '<label>Subject-line ideas</label><div class="copy-row"><input id="step-context" type="text" placeholder="What is this email about?" value="' + esc(campaign ? campaign.name : "") + '"><button class="btn-ghost" onclick="suggestSubjects(' + q("step") + ')">Suggest subject lines</button></div>'
    + '<div id="step-results" style="margin-top:10px"></div>'
    + '<label>Body</label><textarea id="step-body" rows="6" placeholder="Hi {{first_name}}, …"></textarea>'
    + '<label>Wait before this step (days)</label><input id="step-delay-days" type="number" value="3">'
    + '<label>Additional wait (minutes, advanced)</label><input id="step-delay-minutes" type="number" value="0">'
    + '<p class="help">Use days for normal follow-ups. Add minutes when you need a shorter or more precise gap.</p>'
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="submitStep(' + q(id) + ')">Add step</button><button class="btn-ghost" onclick="closeForm()">Cancel</button></div>';
  openModal("Add sequence step", body);
}
function submitStep(id) {
  var payload = {
    subject: val("step-subject"),
    body: val("step-body"),
    delay_days: Number(val("step-delay-days") || 0),
    delay_minutes: Number(val("step-delay-minutes") || 0)
  };
  if (!payload.subject || !payload.body) { formError(new Error("Subject and body are required.")); return; }
  api("/api/campaigns/" + id + "/steps", { method: "POST", body: payload })
    .then(function () { closeForm(); toast("Step added.", "success"); render(); })
    .catch(formError);
}
function suggestSubjects(prefix) {
  var context = val(prefix + "-context");
  var out = el(prefix + "-results");
  if (out) out.innerHTML = '<p class="muted">Generating subject lines…</p>';
  api("/api/ai/subject-lines", { method: "POST", body: { context: context, count: 6 } }).then(function (d) {
    var subjects = d.subjects || [];
    window._subjectsByPrefix[prefix] = subjects;
    if (!out) return;
    if (!subjects.length) { out.innerHTML = '<p class="muted">No suggestions returned. Try a more specific context.</p>'; return; }
    out.innerHTML = subjects.map(function (s, i) {
      return '<button class="chip" onclick="pickSubject(' + q(prefix) + "," + i + ')">' + esc(s) + "</button>";
    }).join("") + (d.provider ? '<div class="muted">Generated with ' + esc(d.provider) + "</div>" : "");
  }).catch(function (e) {
    if (out) out.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>";
  });
}
function pickSubject(prefix, i) {
  var subjects = window._subjectsByPrefix[prefix] || [];
  var subject = subjects[i] || "";
  var target = el(prefix + "-subject");
  if (target) target.value = subject;
  else copyText(subject, "Subject line copied.");
}
function aiSequencePicker() {
  if (!window._campaigns.length) { toast("Create a campaign first, then generate its sequence.", "error"); return; }
  openForm("Generate sequence with AI", [
    { name: "campaign_id", label: "Campaign", type: "select", options: window._campaigns.map(function (c) { return [c.id, c.name]; }) }
  ], function (d) {
    aiSequenceFor(d.campaign_id);
    return true;
  }, "Continue");
}
function aiSequenceFor(id) {
  window._aiSeqCampaign = id;
  window._aiSeqSteps = [];
  var body = '<p class="sub">Describe the offer and audience. Warmbly drafts the steps, you review them, then they are added to this campaign.</p>'
    + '<label>Product or offer</label><input id="ai-seq-product" type="text" placeholder="What you sell">'
    + '<label>Audience</label><input id="ai-seq-audience" type="text" placeholder="Who receives this">'
    + '<label>Goal</label><input id="ai-seq-goal" type="text" placeholder="Book a short call">'
    + '<label>Number of steps</label><input id="ai-seq-steps" type="number" value="4">'
    + '<div id="ai-seq-results" style="margin-top:14px"></div>'
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="aiSeqGenerate()">Generate sequence</button>'
    + '<button class="btn-ghost" id="ai-seq-add" style="display:none" onclick="aiSeqAdd()">Add these steps to campaign</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>';
  openModal("Generate sequence with AI", body, true);
}
function renderAiSteps(steps, provider) {
  if (!steps.length) return '<p class="muted">No steps returned.</p>';
  return steps.map(function (s, i) {
    return '<div class="card"><div class="strong">Step ' + (i + 1) + ": " + esc(s.subject || "") + '</div>'
      + '<div class="muted">Wait ' + esc(s.delay_days == null ? 0 : s.delay_days) + " days</div>"
      + '<div class="pre-wrap" style="margin-top:8px">' + esc(s.body || "") + "</div></div>";
  }).join("") + (provider ? '<p class="muted">Generated with ' + esc(provider) + "</p>" : "");
}
function aiSeqGenerate() {
  var out = el("ai-seq-results");
  out.innerHTML = '<p class="muted">Generating your sequence…</p>';
  api("/api/ai/sequence", { method: "POST", body: { product: val("ai-seq-product"), audience: val("ai-seq-audience"), goal: val("ai-seq-goal"), steps: Number(val("ai-seq-steps") || 4) } })
    .then(function (d) {
      window._aiSeqSteps = d.steps || [];
      out.innerHTML = renderAiSteps(window._aiSeqSteps, d.provider);
      var add = el("ai-seq-add");
      if (add && window._aiSeqSteps.length && window._aiSeqCampaign) add.style.display = "";
    })
    .catch(function (e) { out.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>"; });
}
function aiSeqAdd() {
  var id = window._aiSeqCampaign;
  var steps = window._aiSeqSteps.slice();
  if (!id || !steps.length) return;
  var chain = Promise.resolve();
  steps.forEach(function (s) {
    chain = chain.then(function () {
      return api("/api/campaigns/" + id + "/steps", { method: "POST", body: { subject: s.subject, body: s.body, delay_days: s.delay_days || 0, delay_minutes: s.delay_minutes || 0 } });
    });
  });
  chain.then(function () {
    closeForm();
    toast(steps.length + " AI steps added to the campaign.", "success");
    render();
  }).catch(formError);
}
function assignMailbox(id) {
  openForm("Assign mailbox", [
    { name: "mailbox_id", label: "Mailbox", type: "select", options: window._mailboxes.map(function (m) { return [m.id, m.email]; }) }
  ], function (d) {
    return api("/api/campaigns/" + id + "/mailboxes", { method: "POST", body: d }).then(function () { toast("Mailbox assigned.", "success"); });
  }, "Assign");
}
function viewSteps(id) {
  api("/api/campaigns/" + id + "/steps").then(function (steps) {
    var rows = (steps || []).map(function (s, i) {
      return '<div class="card"><div class="row"><span class="strong">Step ' + (i + 1) + ": " + esc(s.subject || "") + '</span><span class="spacer"></span>'
        + '<button class="btn-danger btn-sm" onclick="deleteStep(' + q(id) + "," + q(s.id) + ')">Delete step</button></div>'
        + '<div class="muted">Wait ' + esc(s.delay_days || 0) + " days" + (s.delay_minutes ? " and " + esc(s.delay_minutes) + " minutes" : "") + "</div>"
        + '<div class="pre-wrap" style="margin-top:8px">' + esc(s.body || "") + "</div></div>";
    }).join("");
    showResult("Campaign steps", rows || '<p class="muted">No steps yet. Add a step or generate a sequence with AI.</p>');
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteStep(campaignId, stepId) {
  confirmModal("Delete this step?", "The step will be removed from the sequence.", "Delete step", function () {
    return api("/api/campaigns/" + campaignId + "/steps/" + stepId, { method: "DELETE" }).then(function () {
      toast("Step deleted.", "success");
      render();
    });
  });
}
function viewSends(id) {
  api("/api/campaigns/" + id + "/sends").then(function (sends) {
    var rows = (sends || []).slice(0, 100).map(function (s) {
      return "<tr><td>" + esc(s.contact_email || s.email || s.contact_id || "") + "</td><td>" + statusBadge(s.status) + '</td><td class="muted">' + fmtDate(s.scheduled_at || s.sent_at || s.created_at) + "</td></tr>";
    });
    showResult("Campaign sends", table(["Contact", "Status", "When"], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function launchCampaign(id) {
  api("/api/campaigns/" + id + "/launch", { method: "POST", body: {} }).then(function (r) {
    toast("Campaign launched. " + (r.scheduled || 0) + " sends scheduled.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function pauseCampaign(id) {
  api("/api/campaigns/" + id + "/pause", { method: "POST", body: {} }).then(function () {
    toast("Campaign paused.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function resumeCampaign(id) {
  api("/api/campaigns/" + id + "/resume", { method: "POST", body: {} }).then(function (r) {
    toast("Campaign resumed." + (r && r.scheduled ? " " + r.scheduled + " sends scheduled." : ""), "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteCampaign(id) {
  confirmModal("Delete this campaign?", "Its steps and scheduled sends will be removed.", "Delete campaign", function () {
    return api("/api/campaigns/" + id, { method: "DELETE" }).then(function () {
      toast("Campaign deleted.", "success");
      render();
    });
  });
}

// ---------- Contacts ----------
function viewContacts() {
  loading("Contacts");
  Promise.all([api("/api/contacts?limit=300"), api("/api/lists"), api("/api/suppressions")]).then(function (r) {
    var contacts = r[0] || [];
    var lists = r[1] || [];
    var suppressions = r[2] || [];
    window._lists = lists;
    var rows = contacts.map(function (c) {
      return '<tr><td><span class="strong">' + esc(((c.first_name || "") + " " + (c.last_name || "")).trim() || c.email) + '</span><div class="muted">' + esc(c.email) + "</div></td>"
        + "<td>" + esc(c.company || "—") + '<div class="muted">' + esc(c.title || "") + "</div></td>"
        + "<td>" + statusBadge(c.status) + "</td>"
        + '<td><button class="btn-danger btn-sm" onclick="deleteContact(' + q(c.id) + ')">Delete</button></td></tr>';
    });
    var listRows = lists.map(function (l) {
      return '<tr><td><span class="strong">' + esc(l.name) + '</span><div class="muted">' + esc(l.description || "") + "</div></td>"
        + "<td>" + (l.contact_count || 0) + " contacts</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="viewListContacts(' + q(l.id) + ')">View contacts</button>'
        + '<button class="btn-danger btn-sm" onclick="deleteList(' + q(l.id) + ')">Delete</button></div></td></tr>';
    });
    var supRows = suppressions.map(function (s) {
      return "<tr><td>" + esc(s.email) + "</td><td>" + badge(s.reason || "manual", "badge-gray") + '</td><td class="muted">' + fmtDate(s.created_at) + "</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="deleteSuppression(' + q(s.id) + ')">Remove</button></td></tr>';
    });
    shell(head("Contacts", "Everyone you reach out to, organized into lists.",
      '<button class="btn" onclick="newContact()">Add contact</button><button class="btn-ghost" onclick="importContacts()">Import contacts</button><button class="btn-ghost" onclick="newList()">New list</button><button class="btn-ghost" onclick="newSuppression()">Suppress email</button>')
      + table(["Contact", "Company", "Status", ""], rows)
      + '<h2 class="section-title">Lists</h2>' + table(["List", "Size", ""], listRows)
      + '<h2 class="section-title">Suppressions</h2><p class="sub" style="margin-bottom:12px">Suppressed addresses are never enrolled in a campaign.</p>'
      + table(["Email", "Reason", "Added", ""], supRows));
  }).catch(function (e) { failView("Contacts", e); });
}
function newContact() {
  openForm("Add contact", [
    { name: "email", label: "Email", type: "email" },
    { name: "first_name", label: "First name" },
    { name: "last_name", label: "Last name" },
    { name: "company", label: "Company" },
    { name: "title", label: "Title" },
    { name: "list_id", label: "Add to list", type: "select", options: [["", "No list"]].concat(window._lists.map(function (l) { return [l.id, l.name]; })) }
  ], function (d) {
    if (!d.list_id) delete d.list_id;
    return api("/api/contacts", { method: "POST", body: d }).then(function () { toast("Contact added.", "success"); });
  }, "Add contact");
}
function importContacts() {
  openForm("Import contacts", [
    { name: "list_id", label: "Add imported contacts to list", type: "select", options: [["", "No list"]].concat(window._lists.map(function (l) { return [l.id, l.name]; })) },
    { name: "csv", label: "Contacts, one per line", type: "textarea", rows: 9, placeholder: "email, first name, last name, company, title", help: "Paste CSV rows. A header row starting with email is skipped automatically." }
  ], function (d) {
    var contacts = [];
    String(d.csv || "").split(NL).forEach(function (line) {
      var parts = line.split(",").map(function (p) { return p.trim(); });
      if (!parts[0] || parts[0].toLowerCase() === "email") return;
      contacts.push({ email: parts[0], first_name: parts[1] || "", last_name: parts[2] || "", company: parts[3] || "", title: parts[4] || "" });
    });
    if (!contacts.length) throw new Error("Paste at least one contact with an email address.");
    var payload = { contacts: contacts };
    if (d.list_id) payload.list_id = d.list_id;
    return api("/api/contacts/import", { method: "POST", body: payload }).then(function (r) {
      toast("Imported " + (r.imported || 0) + " contacts" + (r.skipped ? ", skipped " + r.skipped : "") + ".", "success");
    });
  }, "Import contacts");
}
function newList() {
  openForm("New list", [
    { name: "name", label: "List name" },
    { name: "description", label: "Description" }
  ], function (d) {
    return api("/api/lists", { method: "POST", body: d }).then(function () { toast("List created.", "success"); });
  }, "Create list");
}
function viewListContacts(id) {
  api("/api/lists/" + id + "/contacts").then(function (contacts) {
    var rows = (contacts || []).map(function (c) {
      return '<tr><td><span class="strong">' + esc(((c.first_name || "") + " " + (c.last_name || "")).trim() || c.email) + '</span><div class="muted">' + esc(c.email) + "</div></td><td>" + esc(c.company || "—") + "</td></tr>";
    });
    showResult("List contacts", table(["Contact", "Company"], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteContact(id) {
  confirmModal("Delete this contact?", "They will be removed from your workspace.", "Delete contact", function () {
    return api("/api/contacts/" + id, { method: "DELETE" }).then(function () { toast("Contact deleted.", "success"); render(); });
  });
}
function deleteList(id) {
  confirmModal("Delete this list?", "Contacts stay in your workspace; only the list is removed.", "Delete list", function () {
    return api("/api/lists/" + id, { method: "DELETE" }).then(function () { toast("List deleted.", "success"); render(); });
  });
}
function newSuppression() {
  openForm("Suppress an email", [
    { name: "email", label: "Email", type: "email" },
    { name: "reason", label: "Reason", type: "select", options: [["manual", "Manual"], ["unsubscribe", "Unsubscribe"], ["bounce", "Bounce"], ["complaint", "Complaint"]] }
  ], function (d) {
    return api("/api/suppressions", { method: "POST", body: d }).then(function () { toast("Address suppressed.", "success"); });
  }, "Suppress email");
}
function deleteSuppression(id) {
  confirmModal("Remove this suppression?", "The address could be enrolled in campaigns again.", "Remove suppression", function () {
    return api("/api/suppressions/" + id, { method: "DELETE" }).then(function () { toast("Suppression removed.", "success"); render(); });
  });
}

// ---------- Mailboxes ----------
function poolTierOptions(selected) {
  return [["regular", "Regular tier"], ["premium", "Premium tier"]].map(function (o) {
    return '<option value="' + o[0] + '"' + (selected === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
  }).join("");
}
function viewMailboxes() {
  loading("Mailboxes");
  api("/api/mailboxes").then(function (mailboxes) {
    mailboxes = mailboxes || [];
    window._mailboxes = mailboxes;
    setLiveFromMailboxes(mailboxes);
    var rows = mailboxes.map(function (m, i) {
      var oauthBtn = "";
      if (m.transport === "gmail_api" || m.provider === "gmail") oauthBtn = '<button class="btn btn-sm" onclick="connectOAuth(' + q(m.id) + "," + q("gmail") + ')">Connect with Google</button>';
      else if (m.transport === "microsoft_graph" || m.provider === "microsoft") oauthBtn = '<button class="btn btn-sm" onclick="connectOAuth(' + q(m.id) + "," + q("microsoft") + ')">Connect with Microsoft</button>';
      var poolCell = m.pool_enrolled
        ? badge("In global pool", "badge-green") + '<div class="muted">' + esc(m.pool_tier || "regular") + " tier</div>"
          + '<button class="btn-ghost btn-sm" style="margin-top:6px" onclick="poolUnenroll(' + q(m.id) + ')">Leave pool</button>'
        : '<select class="inline-select" id="pool-tier-' + i + '">' + poolTierOptions(m.pool_tier || "regular") + "</select>"
          + '<div style="margin-top:6px"><button class="btn-ghost btn-sm" onclick="poolEnrollFromMailbox(' + q(m.id) + "," + i + ')">Join global pool</button></div>';
      var health = Math.max(0, Math.min(100, Number(m.health_score) || 0));
      return '<tr><td><span class="strong">' + esc(m.email) + '</span><div class="muted">' + esc(m.display_name || "") + '</div><div style="margin-top:6px">' + transportBadge(m) + " " + badge(m.provider || "mailbox", "badge-blue") + "</div></td>"
        + "<td>" + statusBadge(m.status) + '<div class="health" style="margin-top:8px"><div style="width:' + health + '%"></div></div><div class="muted">Health ' + health + "</div></td>"
        + "<td>" + (m.daily_cap || 0) + '/day<div class="muted">' + (m.spacing_minutes || 0) + " min spacing</div>"
        + '<div style="margin-top:6px">' + (m.warmup_enabled ? badge("Warmup on", "badge-green") : badge("Warmup off", "badge-gray")) + "</div></td>"
        + '<td><div class="muted">Credentials: ' + (m.has_credentials ? "stored securely" : "not stored yet") + "</div>"
        + '<div class="muted">Last test: ' + fmtDate(m.last_test_at) + (m.last_test_at ? (m.last_test_ok ? " (passed)" : " (failed)") : "") + "</div>"
        + '<div class="muted">Last sync: ' + fmtDate(m.last_synced_at) + "</div>"
        + (m.last_error ? '<div class="muted" style="color:#991b1b">Last error: ' + esc(m.last_error) + "</div>" : "")
        + "</td>"
        + "<td>" + poolCell + "</td>"
        + '<td><div class="row-tight">' + oauthBtn
        + '<button class="btn-ghost btn-sm" onclick="testMailbox(' + q(m.id) + ')">Test connection</button>'
        + '<button class="btn-ghost btn-sm" onclick="syncMailbox(' + q(m.id) + ')">Sync now</button>'
        + '<button class="btn-ghost btn-sm" onclick="editMailbox(' + i + ')">Edit</button>'
        + '<button class="btn-ghost btn-sm" onclick="disconnectMailbox(' + q(m.id) + ')">Disconnect</button>'
        + '<button class="btn-danger btn-sm" onclick="deleteMailbox(' + q(m.id) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    var notice = hasLiveMailbox
      ? '<div class="notice notice-green"><strong>Live transport is on.</strong> Connected mailboxes send for real and sync replies, bounces, and warmup mail back into Warmbly. Credentials are encrypted at rest and never shown again.</div>'
      : '<div class="notice notice-amber"><strong>Connect a mailbox to enable live sending.</strong> Choose Gmail API, Microsoft Graph, or SMTP / IMAP below. Credentials are encrypted at rest and never shown again.</div>';
    shell(head("Mailboxes", "The sending accounts behind your campaigns and warmup.",
      '<button class="btn" onclick="newMailbox()">Connect mailbox</button>')
      + notice
      + table(["Mailbox", "Status", "Pacing", "Connection", "Global pool", "Actions"], rows));
  }).catch(function (e) { failView("Mailboxes", e); });
}
function toggleMailboxFields() {
  var transport = val("mb-transport");
  var smtp = el("mb-smtp-fields");
  var oauth = el("mb-oauth-note");
  var recorded = el("mb-recorded-note");
  var credHelp = el("mb-credential-help");
  if (smtp) smtp.style.display = transport === "smtp_imap" ? "" : "none";
  if (oauth) oauth.style.display = (transport === "gmail_api" || transport === "microsoft_graph") ? "" : "none";
  if (recorded) recorded.style.display = transport === "simulated" ? "" : "none";
  if (credHelp) {
    if (transport === "smtp_imap") credHelp.textContent = "Use an app password from your mail provider when one is available, rather than your main account password.";
    else if (transport === "gmail_api" || transport === "microsoft_graph") credHelp.textContent = "Optional alternative: paste an app password instead of connecting with OAuth. Leave blank if you will connect with the provider button after saving.";
    else credHelp.textContent = "Optional. Recorded-only mailboxes do not deliver mail.";
  }
  var provider = el("mb-provider");
  if (provider) {
    if (transport === "gmail_api") provider.value = "gmail";
    else if (transport === "microsoft_graph") provider.value = "microsoft";
    else if (transport === "smtp_imap") provider.value = "smtp";
  }
}
function mailboxProviderChanged() {
  var provider = val("mb-provider");
  var transport = el("mb-transport");
  if (!transport) return;
  if (provider === "gmail") transport.value = "gmail_api";
  else if (provider === "microsoft") transport.value = "microsoft_graph";
  else if (provider === "smtp") transport.value = "smtp_imap";
  toggleMailboxFields();
}
function newMailbox() {
  var body = '<label>Email address</label><input id="mb-email" type="email" placeholder="you@company.com">'
    + '<label>Display name</label><input id="mb-display-name" type="text" placeholder="Your name">'
    + '<label>Provider</label><select id="mb-provider" onchange="mailboxProviderChanged()">'
    + '<option value="gmail">Gmail / Google Workspace</option><option value="microsoft">Microsoft 365 / Outlook</option><option value="smtp">SMTP / IMAP</option></select>'
    + '<label>Transport</label><select id="mb-transport" onchange="toggleMailboxFields()">'
    + '<option value="gmail_api">Gmail API</option><option value="microsoft_graph">Microsoft Graph</option><option value="smtp_imap">SMTP / IMAP</option><option value="simulated">Recorded only (no delivery)</option></select>'
    + '<div id="mb-oauth-note" class="notice" style="margin-top:14px">Save the mailbox first, then use <strong>Connect with Google</strong> or <strong>Connect with Microsoft</strong> to authorize sending and syncing. An app password below also works if your provider allows it.</div>'
    + '<div id="mb-recorded-note" class="notice notice-amber" style="margin-top:14px;display:none">Recorded-only mailboxes schedule and record sends without delivering them. Choose a live transport when you are ready to send for real.</div>'
    + '<div id="mb-smtp-fields" style="display:none">'
    + '<label>SMTP host</label><input id="mb-smtp-host" type="text" placeholder="smtp.example.com">'
    + '<label>SMTP port</label><input id="mb-smtp-port" type="number" value="587">'
    + '<label>IMAP host</label><input id="mb-imap-host" type="text" placeholder="imap.example.com">'
    + '<label>IMAP port</label><input id="mb-imap-port" type="number" value="993">'
    + '<label>Username</label><input id="mb-username" type="text" placeholder="Usually your full email address">'
    + "</div>"
    + '<label>App password or credential (optional, encrypted)</label><input id="mb-credential" type="password" autocomplete="new-password">'
    + '<p class="help" id="mb-credential-help"></p>'
    + '<label>Daily cap</label><input id="mb-daily-cap" type="number" value="50">'
    + '<label>Spacing (minutes)</label><input id="mb-spacing" type="number" value="10">'
    + '<div class="check-row"><input id="mb-pool-enroll" type="checkbox"><div><label for="mb-pool-enroll">Enroll in the global warmup pool</label>'
    + '<p class="help">Exchange warmup mail with mailboxes in other workspaces.</p></div></div>'
    + '<label>Pool tier</label><select id="mb-pool-tier">' + poolTierOptions("regular") + "</select>"
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="submitMailbox()">Connect mailbox</button><button class="btn-ghost" onclick="closeForm()">Cancel</button></div>';
  openModal("Connect mailbox", body);
  toggleMailboxFields();
}
function submitMailbox() {
  var transport = val("mb-transport");
  var payload = {
    email: val("mb-email"),
    display_name: val("mb-display-name"),
    provider: val("mb-provider"),
    transport: transport,
    daily_cap: Number(val("mb-daily-cap") || 50),
    spacing_minutes: Number(val("mb-spacing") || 10),
    warmup_enabled: true
  };
  if (!payload.email) { formError(new Error("Email address is required.")); return; }
  if (transport === "smtp_imap") {
    payload.smtp_host = val("mb-smtp-host");
    payload.smtp_port = Number(val("mb-smtp-port") || 587);
    payload.imap_host = val("mb-imap-host");
    payload.imap_port = Number(val("mb-imap-port") || 993);
    payload.username = val("mb-username") || payload.email;
  }
  var credential = el("mb-credential").value;
  if (credential) payload.credential = credential;
  var enroll = el("mb-pool-enroll").checked;
  var tier = val("mb-pool-tier") || "regular";
  api("/api/mailboxes", { method: "POST", body: payload }).then(function (m) {
    var next = Promise.resolve();
    if (enroll && m && m.id) {
      next = api("/api/pool/enroll", { method: "POST", body: { mailbox_id: m.id, tier: tier } })
        .catch(function (e) { toast("Mailbox saved, but pool enrollment failed: " + (e.message || e), "error"); });
    }
    return next.then(function () {
      refreshTransport();
      if (transport === "gmail_api" || transport === "microsoft_graph") {
        var provider = transport === "gmail_api" ? "gmail" : "microsoft";
        var label = provider === "gmail" ? "Connect with Google" : "Connect with Microsoft";
        showResult("Mailbox saved", '<p class="sub">One more step: authorize Warmbly with your provider so it can send and sync this mailbox.</p>'
          + '<div class="row" style="margin-top:16px"><button class="btn" onclick="connectOAuth(' + q(m.id) + "," + q(provider) + ')">' + label + "</button>"
          + '<button class="btn-ghost" onclick="closeForm();render()">Do this later</button></div>');
      } else if (transport === "smtp_imap") {
        showResult("Mailbox saved", '<p class="sub">Test the SMTP and IMAP connection now to confirm your hosts and app password work.</p>'
          + '<div class="row" style="margin-top:16px"><button class="btn" onclick="testMailbox(' + q(m.id) + ')">Test connection</button>'
          + '<button class="btn-ghost" onclick="closeForm();render()">Do this later</button></div>');
      } else {
        closeForm();
        toast("Mailbox saved.", "success");
        render();
      }
    });
  }).catch(formError);
}
function editMailbox(index) {
  var m = window._mailboxes[index];
  if (!m) return;
  openForm("Edit mailbox", [
    { name: "display_name", label: "Display name", value: m.display_name || "" },
    { name: "transport", label: "Transport", type: "select", value: m.transport || "simulated", options: [["gmail_api", "Gmail API"], ["microsoft_graph", "Microsoft Graph"], ["smtp_imap", "SMTP / IMAP"], ["simulated", "Recorded only (no delivery)"]] },
    { name: "smtp_host", label: "SMTP host", value: m.smtp_host || "" },
    { name: "smtp_port", label: "SMTP port", type: "number", value: m.smtp_port || "" },
    { name: "imap_host", label: "IMAP host", value: m.imap_host || "" },
    { name: "imap_port", label: "IMAP port", type: "number", value: m.imap_port || "" },
    { name: "username", label: "Username", value: m.username || "" },
    { name: "credential", label: "New app password or credential (blank keeps current)", type: "password" },
    { name: "daily_cap", label: "Daily cap", type: "number", value: m.daily_cap || 50 },
    { name: "spacing_minutes", label: "Spacing (minutes)", type: "number", value: m.spacing_minutes || 10 },
    { name: "warmup_enabled", label: "Warmup enabled", type: "select", value: m.warmup_enabled ? "true" : "false", options: [["true", "Warmup on"], ["false", "Warmup off"]] }
  ], function (d) {
    d.warmup_enabled = d.warmup_enabled === "true";
    if (!d.credential) delete d.credential;
    ["smtp_port", "imap_port"].forEach(function (k) { if (d[k] === "") delete d[k]; });
    return api("/api/mailboxes/" + m.id, { method: "PATCH", body: d }).then(function () {
      toast("Mailbox updated.", "success");
      refreshTransport();
    });
  }, "Save mailbox");
}
function connectOAuth(id, provider) {
  api("/api/mailboxes/" + id + "/oauth-url?provider=" + encodeURIComponent(provider)).then(function (d) {
    if (d && d.url) location.href = d.url;
    else toast("The provider did not return a connect link. Check Settings, then try again.", "error");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function testMailbox(id) {
  toast("Testing mailbox connection…");
  api("/api/mailboxes/" + id + "/test", { method: "POST", body: {} }).then(function (r) {
    var checks = (r.checks || []).map(function (c) {
      return '<div class="kv"><span>' + esc(c.name || "Check") + (c.detail ? '<div class="muted">' + esc(c.detail) + "</div>" : "") + "</span>"
        + (c.ok ? badge("Passed", "badge-green") : badge("Failed", "badge-red")) + "</div>";
    }).join("");
    var profile = "";
    if (r.profile) {
      profile = '<h3 style="margin-top:16px">Provider profile</h3>' + Object.keys(r.profile).map(function (k) {
        return '<div class="kv"><span class="muted">' + esc(k.replace(/_/g, " ")) + "</span><span>" + esc(r.profile[k]) + "</span></div>";
      }).join("");
    }
    showResult("Connection test", '<p>' + (r.ok ? badge("Connection works", "badge-green") : badge("Connection needs attention", "badge-red"))
      + " " + badge(transportLabel(r.transport), "badge-blue") + "</p>" + checks + profile);
    refreshTransport();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function syncMailbox(id) {
  toast("Syncing mailbox…");
  api("/api/mailboxes/" + id + "/sync", { method: "POST", body: {} }).then(function (r) {
    var body = '<div class="kv"><span>Messages fetched</span><span class="strong">' + esc(r.fetched || 0) + "</span></div>"
      + '<div class="kv"><span>New messages</span><span class="strong">' + esc(r.new_messages || 0) + "</span></div>"
      + '<div class="kv"><span>Replies</span><span class="strong">' + esc(r.replies || 0) + "</span></div>"
      + '<div class="kv"><span>Bounces</span><span class="strong">' + esc(r.bounces || 0) + "</span></div>"
      + '<div class="kv"><span>Warmup verified</span><span class="strong">' + esc(r.warmup_verified || 0) + "</span></div>"
      + '<div class="kv"><span>Rescued from spam</span><span class="strong">' + esc(r.rescued || 0) + "</span></div>"
      + (r.error ? '<div class="error">' + esc(r.error) + "</div>" : '<div class="success">Sync complete.</div>');
    showResult("Mailbox sync", body);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function disconnectMailbox(id) {
  confirmModal("Disconnect this mailbox?", "Warmbly will stop sending and syncing through it until you reconnect.", "Disconnect", function () {
    return api("/api/mailboxes/" + id + "/disconnect", { method: "POST", body: {} }).then(function () {
      toast("Mailbox disconnected.", "success");
      refreshTransport();
      render();
    });
  });
}
function deleteMailbox(id) {
  confirmModal("Delete this mailbox?", "The mailbox and its stored credentials will be removed.", "Delete mailbox", function () {
    return api("/api/mailboxes/" + id, { method: "DELETE" }).then(function () {
      toast("Mailbox deleted.", "success");
      refreshTransport();
      render();
    });
  });
}
function poolEnrollFromMailbox(id, index) {
  var tier = val("pool-tier-" + index) || "regular";
  api("/api/pool/enroll", { method: "POST", body: { mailbox_id: id, tier: tier } }).then(function () {
    toast("Mailbox enrolled in the global warmup pool.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function poolUnenroll(id) {
  api("/api/pool/unenroll", { method: "POST", body: { mailbox_id: id } }).then(function () {
    toast("Mailbox removed from the global warmup pool.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}

// ---------- Warmup ----------
function viewWarmup() {
  loading("Warmup");
  Promise.all([
    api("/api/warmup/stats"),
    api("/api/warmup/pools"),
    api("/api/mailboxes"),
    safe(api("/api/pool"), { stats: {}, enrolled: [] }),
    safe(api("/api/warmup/tasks"), [])
  ]).then(function (r) {
    var stats = r[0] || {};
    var pools = r[1] || [];
    var pool = r[3] || {};
    var poolStats = pool.stats || {};
    var enrolled = pool.enrolled || [];
    var tasks = r[4] || [];
    window._pools = pools;
    window._mailboxes = r[2] || [];
    setLiveFromMailboxes(window._mailboxes);
    var participants = stats.participants || [];
    var rows = participants.map(function (p) {
      return '<tr><td><span class="strong">' + esc(p.mailbox_email) + "</span></td><td>" + statusBadge(p.status) + "</td>"
        + "<td>" + (p.ramp_today || 0) + ' / day<div class="muted">Ramp ' + (p.ramp_start || 0) + " +" + (p.ramp_increment || 0) + "/day, ceiling " + (p.ramp_ceiling || 0) + "</div></td>"
        + "<td>Health " + (p.health_score || 0) + "</td>"
        + '<td><div class="row-tight">'
        + (p.status === "active"
          ? '<button class="btn-ghost btn-sm" onclick="participantStatus(' + q(p.id) + "," + q("paused") + ')">Pause</button>'
          : '<button class="btn-ghost btn-sm" onclick="participantStatus(' + q(p.id) + "," + q("active") + ')">Resume</button>')
        + '<button class="btn-ghost btn-sm" onclick="reportMailbox(' + q(p.mailbox_id) + "," + q("spam") + ')">Report spam</button>'
        + '<button class="btn-ghost btn-sm" onclick="reportMailbox(' + q(p.mailbox_id) + "," + q("bounce") + ')">Report bounce</button>'
        + '<button class="btn-danger btn-sm" onclick="removeParticipant(' + q(p.id) + ')">Remove</button>'
        + "</div></td></tr>";
    });
    var poolRows = pools.map(function (p) {
      return '<tr><td><span class="strong">' + esc(p.name) + '</span><div class="muted">' + esc(p.description || "") + "</div></td>"
        + "<td>" + badge(p.pool_type || "regular", "badge-blue") + "</td><td>" + (p.participant_count || 0) + " mailboxes</td>"
        + '<td><button class="btn-danger btn-sm" onclick="deletePool(' + q(p.id) + ')">Delete</button></td></tr>';
    });
    var myEnrolled = enrolled.filter(function (e) { return e.is_mine; });
    var enrolledRows = myEnrolled.map(function (e) {
      return '<tr><td><span class="strong">' + esc(e.email) + "</span></td><td>" + badge(e.tier || "regular", "badge-blue") + "</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="poolUnenroll(' + q(e.mailbox_id) + ')">Leave pool</button></td></tr>';
    });
    var byTier = poolStats.by_tier || {};
    var tierText = Object.keys(byTier).map(function (k) { return k + ": " + byTier[k]; }).join(", ");
    var taskRows = tasks.slice(0, 25).map(function (t) {
      return "<tr><td>" + esc(t.from_email || "") + '</td><td>' + esc(t.to_email || "") + "</td><td>" + statusBadge(t.status) + '</td><td class="muted">' + fmtDate(t.created_at) + "</td></tr>";
    });
    var mailboxOptions = window._mailboxes.map(function (m) {
      return '<option value="' + esc(m.id) + '">' + esc(m.email) + "</option>";
    }).join("");
    shell(head("Warmup", "Steady, natural correspondence that builds and protects sender reputation.",
      '<button class="btn" onclick="runWarmup()">Run today&#39;s warmup</button><button class="btn-ghost" onclick="newPool()">New pool</button><button class="btn-ghost" onclick="addParticipant()">Add mailbox to pool</button>')
      + '<div class="card"><div class="row"><div><h2 style="margin-bottom:4px">Global warmup pool</h2>'
      + '<p class="sub">Exchange warmup mail with mailboxes in other workspaces. Replies, rescues, and verification happen through live mailbox sync.</p></div>'
      + '<span class="spacer"></span><button class="btn" onclick="runPool()">Run pool now</button></div>'
      + '<div class="grid" style="margin-top:16px">'
      + statCard("Pool participants", poolStats.participants || 0, tierText || "All tiers")
      + statCard("Organizations", poolStats.organizations || 0, "Workspaces in the pool")
      + statCard("Pool tasks today", poolStats.tasks_today || 0, (poolStats.sent_today || 0) + " sent today")
      + statCard("Verified today", poolStats.verified_today || 0, "Warmup mail confirmed")
      + "</div>"
      + '<div class="row"><select class="inline-select" id="pool-enroll-mailbox" style="min-width:220px">' + mailboxOptions + "</select>"
      + '<select class="inline-select" id="pool-enroll-tier">' + poolTierOptions("regular") + "</select>"
      + '<button class="btn-ghost" onclick="poolEnrollFromWarmup()">Enroll mailbox</button></div>'
      + (enrolledRows.length ? '<h3 style="margin-top:18px">Your mailboxes in the pool</h3>' + table(["Mailbox", "Tier", ""], enrolledRows) : '<p class="muted" style="margin-top:14px">None of your mailboxes are in the global pool yet.</p>')
      + "</div>"
      + '<div class="grid">'
      + statCard("Tasks today", stats.tasks_today || 0, "Across your pools")
      + statCard("Participants", participants.length, "Mailboxes warming")
      + statCard("Pools", pools.length, "Warmup pools")
      + "</div>"
      + table(["Mailbox", "Status", "Today&#39;s volume", "Health", "Actions"], rows)
      + '<h2 class="section-title">Your pools</h2>' + table(["Pool", "Type", "Members", ""], poolRows)
      + '<h2 class="section-title">Recent warmup tasks</h2>' + table(["From", "To", "Status", "Created"], taskRows));
  }).catch(function (e) { failView("Warmup", e); });
}
function runWarmup() {
  api("/api/warmup/run", { method: "POST", body: {} }).then(function (r) {
    toast((r.created || 0) + " warmup tasks scheduled for today.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function runPool() {
  api("/api/pool/run", { method: "POST", body: {} }).then(function (r) {
    var msg = "Global pool run complete: " + (r.created || 0) + " tasks created, " + (r.sent || 0) + " sent";
    if (r.simulated) msg += ", " + r.simulated + " recorded for mailboxes without live transport";
    toast(msg + ".", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function poolEnrollFromWarmup() {
  var mailboxId = val("pool-enroll-mailbox");
  if (!mailboxId) { toast("Connect a mailbox first.", "error"); return; }
  api("/api/pool/enroll", { method: "POST", body: { mailbox_id: mailboxId, tier: val("pool-enroll-tier") || "regular" } }).then(function () {
    toast("Mailbox enrolled in the global warmup pool.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function newPool() {
  openForm("New warmup pool", [
    { name: "name", label: "Pool name" },
    { name: "pool_type", label: "Pool type", type: "select", options: [["regular", "Regular"], ["premium", "Premium"]] },
    { name: "description", label: "Description" }
  ], function (d) {
    return api("/api/warmup/pools", { method: "POST", body: d }).then(function () { toast("Pool created.", "success"); });
  }, "Create pool");
}
function addParticipant() {
  openForm("Add mailbox to pool", [
    { name: "pool_id", label: "Pool", type: "select", options: window._pools.map(function (p) { return [p.id, p.name]; }) },
    { name: "mailbox_id", label: "Mailbox", type: "select", options: window._mailboxes.map(function (m) { return [m.id, m.email]; }) }
  ], function (d) {
    return api("/api/warmup/participants", { method: "POST", body: d }).then(function () { toast("Mailbox added to pool.", "success"); });
  }, "Add mailbox");
}
function participantStatus(id, status) {
  api("/api/warmup/participants/" + id, { method: "PATCH", body: { status: status } }).then(function () {
    toast("Warmup participant " + status + ".", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function removeParticipant(id) {
  confirmModal("Remove from warmup pool?", "This mailbox will stop warming in this pool.", "Remove", function () {
    return api("/api/warmup/participants/" + id, { method: "DELETE" }).then(function () { toast("Participant removed.", "success"); render(); });
  });
}
function deletePool(id) {
  confirmModal("Delete this pool?", "Its participants will be removed from the pool.", "Delete pool", function () {
    return api("/api/warmup/pools/" + id, { method: "DELETE" }).then(function () { toast("Pool deleted.", "success"); render(); });
  });
}
function reportMailbox(mailboxId, type) {
  api("/api/warmup/report", { method: "POST", body: { mailbox_id: mailboxId, type: type } }).then(function (r) {
    toast(r && r.quarantined ? "Mailbox quarantined for review." : "Report recorded.", r && r.quarantined ? "error" : "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}

// ---------- Inbox ----------
function viewInbox() {
  loading("Inbox");
  var path = "/api/inbox" + (window._inboxFilter ? "?classification=" + encodeURIComponent(window._inboxFilter) : "");
  api(path).then(function (messages) {
    messages = messages || [];
    var filters = [["", "All classifications"], ["interested", "Interested"], ["not_interested", "Not interested"], ["out_of_office", "Out of office"], ["bounce", "Bounce"], ["unclassified", "Unclassified"]];
    var filterHtml = '<div class="row" style="margin-bottom:14px"><label style="margin:0">Show</label><select class="inline-select" onchange="setInboxFilter(this.value)">'
      + filters.map(function (f) { return '<option value="' + f[0] + '"' + (window._inboxFilter === f[0] ? " selected" : "") + ">" + f[1] + "</option>"; }).join("")
      + "</select></div>";
    var rows = messages.map(function (m) {
      var cls = ["interested", "not_interested", "out_of_office", "bounce", "unclassified"].map(function (c) {
        return '<option value="' + c + '"' + (m.classification === c ? " selected" : "") + ">" + c.replace(/_/g, " ") + "</option>";
      }).join("");
      return '<tr><td><span class="strong">' + esc(m.from_name || m.from_email) + '</span><div class="muted">' + esc(m.from_email) + "</div>"
        + (m.mailbox_email ? '<div class="muted">via ' + esc(m.mailbox_email) + "</div>" : "")
        + (m.is_read ? "" : " " + badge("Unread")) + "</td>"
        + '<td><span class="strong">' + esc(m.subject || "") + '</span><div class="muted">' + esc(String(m.body || "").slice(0, 140)) + "</div></td>"
        + "<td>" + statusBadge(m.classification) + '<div style="margin-top:6px"><select class="inline-select" onchange="classify(' + q(m.id) + ',this.value)">' + cls + "</select></div></td>"
        + '<td class="muted">' + fmtDate(m.received_at)
        + '<div class="row-tight" style="margin-top:8px">'
        + '<button class="btn-ghost btn-sm" onclick="openMessage(' + q(m.id) + ')">Open</button>'
        + '<button class="btn btn-sm" onclick="replyTo(' + q(m.id) + ')">Reply</button>'
        + '<button class="btn-ghost btn-sm" onclick="snoozeMessage(' + q(m.id) + ')">Snooze</button>'
        + '<button class="btn-ghost btn-sm" onclick="toggleRead(' + q(m.id) + "," + (m.is_read ? "false" : "true") + ')">' + (m.is_read ? "Mark unread" : "Mark read") + "</button>"
        + '<button class="btn-danger btn-sm" onclick="deleteMessage(' + q(m.id) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    shell(head("Inbox", "Every reply across your mailboxes, classified and ready to action.") + filterHtml + table(["From", "Message", "Classification", "Received"], rows));
  }).catch(function (e) { failView("Inbox", e); });
}
function setInboxFilter(value) { window._inboxFilter = value; render(); }
function classify(id, value) {
  api("/api/inbox/" + id, { method: "PATCH", body: { classification: value, is_read: true } }).then(function () {
    toast("Message classified as " + value.replace(/_/g, " ") + ".", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function openMessage(id) {
  api("/api/inbox/" + id).then(function (m) {
    showResult(m.subject || "Message",
      '<p class="muted">From ' + esc(m.from_name || "") + " &lt;" + esc(m.from_email || "") + "&gt; · " + fmtDate(m.received_at) + "</p>"
      + "<p>" + statusBadge(m.classification) + "</p>"
      + '<div class="pre-wrap">' + esc(m.body || "") + "</div>"
      + '<div class="row" style="margin-top:18px"><button class="btn" onclick="replyTo(' + q(m.id) + ')">Reply</button></div>');
    if (!m.is_read) api("/api/inbox/" + id, { method: "PATCH", body: { is_read: true } }).catch(function () {});
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function replyTo(id) {
  openForm("Reply", [
    { name: "body", label: "Your reply", type: "textarea", rows: 7 }
  ], function (d) {
    return api("/api/inbox/" + id + "/reply", { method: "POST", body: d }).then(function (r) {
      toast("Reply sent" + (r && r.transport ? " via " + transportLabel(r.transport) : "") + ".", "success");
    });
  }, "Send reply");
}
function snoozeMessage(id) {
  var until = new Date(Date.now() + 86400000).toISOString();
  api("/api/inbox/" + id, { method: "PATCH", body: { snoozed_until: until, is_read: true } }).then(function () {
    toast("Snoozed until tomorrow.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function toggleRead(id, isRead) {
  api("/api/inbox/" + id, { method: "PATCH", body: { is_read: isRead } }).then(render).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteMessage(id) {
  confirmModal("Delete this message?", "It will be removed from your inbox.", "Delete message", function () {
    return api("/api/inbox/" + id, { method: "DELETE" }).then(function () { toast("Message deleted.", "success"); render(); });
  });
}

// ---------- CRM ----------
function viewCRM() {
  loading("CRM");
  Promise.all([api("/api/crm/pipelines"), api("/api/crm/deals"), api("/api/crm/tasks")]).then(function (r) {
    var pipelines = r[0] || [];
    var deals = r[1] || [];
    var tasks = r[2] || [];
    var pipe = pipelines[0];
    window._pipe = pipe;
    window._pipelines = pipelines;
    var board = "";
    if (pipe) {
      board = '<div class="kanban">' + (pipe.stages || []).map(function (s) {
        var inStage = deals.filter(function (d) { return String(d.stage_id) === String(s.id); });
        return '<div class="stage"><h2>' + esc(s.name) + ' <span class="muted">(' + inStage.length + ")</span></h2>"
          + inStage.map(function (d) {
            var stageOptions = (pipe.stages || []).map(function (st) {
              return '<option value="' + esc(st.id) + '"' + (String(d.stage_id) === String(st.id) ? " selected" : "") + ">" + esc(st.name) + "</option>";
            }).join("");
            return '<div class="deal"><div class="strong">' + esc(d.title) + '</div><div class="muted">' + esc(d.company || "") + "</div>"
              + '<div style="margin-top:6px">' + money(d.value_cents) + "</div>"
              + '<label>Move to stage</label><select onchange="moveDeal(' + q(d.id) + ',this.value)">' + stageOptions + "</select>"
              + '<div style="margin-top:8px"><button class="btn-danger btn-sm" onclick="deleteDeal(' + q(d.id) + ')">Delete deal</button></div></div>';
          }).join("") + "</div>";
      }).join("") + "</div>";
    } else {
      board = '<div class="card"><p class="muted" style="margin:0">No pipeline yet. Create one to start tracking deals.</p></div>';
    }
    var taskRows = tasks.map(function (t) {
      return '<tr><td><span class="strong">' + esc(t.title) + "</span></td><td>" + badge(t.priority || "normal", t.priority === "high" ? "" : "badge-gray") + "</td>"
        + "<td>" + statusBadge(t.status) + '</td><td class="muted">' + fmtDate(t.due_at) + "</td>"
        + '<td><div class="row-tight">' + (t.status === "open" ? '<button class="btn-ghost btn-sm" onclick="completeTask(' + q(t.id) + ')">Complete</button>' : "")
        + '<button class="btn-danger btn-sm" onclick="deleteTask(' + q(t.id) + ')">Delete</button></div></td></tr>';
    });
    shell(head("CRM", "Replies become pipeline: deals, stages and follow-up tasks.",
      '<button class="btn" onclick="newDeal()">New deal</button><button class="btn-ghost" onclick="newTask()">New task</button><button class="btn-ghost" onclick="newPipeline()">New pipeline</button>')
      + (pipelines.length > 1 ? '<p class="muted" style="margin-bottom:12px">Pipelines: ' + esc(pipelines.map(function (p) { return p.name; }).join(", ")) + ". Showing " + esc(pipe.name) + ".</p>" : "")
      + board
      + '<h2 class="section-title">Tasks</h2>' + table(["Task", "Priority", "Status", "Due", ""], taskRows));
  }).catch(function (e) { failView("CRM", e); });
}
function newPipeline() {
  openForm("New pipeline", [
    { name: "name", label: "Pipeline name", placeholder: "Sales pipeline" },
    { name: "stages", label: "Stages, separated by commas", placeholder: "New, Qualified, Proposal, Won" }
  ], function (d) {
    var stages = String(d.stages || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    return api("/api/crm/pipelines", { method: "POST", body: { name: d.name, stages: stages } }).then(function () { toast("Pipeline created.", "success"); });
  }, "Create pipeline");
}
function newDeal() {
  var stages = window._pipe ? (window._pipe.stages || []) : [];
  openForm("New deal", [
    { name: "title", label: "Deal title" },
    { name: "company", label: "Company" },
    { name: "value", label: "Value ($)", type: "number" },
    { name: "stage_id", label: "Stage", type: "select", options: stages.map(function (s) { return [s.id, s.name]; }) }
  ], function (d) {
    d.pipeline_id = window._pipe ? window._pipe.id : null;
    d.value_cents = Math.round(Number(d.value || 0) * 100);
    delete d.value;
    return api("/api/crm/deals", { method: "POST", body: d }).then(function () { toast("Deal created.", "success"); });
  }, "Create deal");
}
function moveDeal(id, stageId) {
  api("/api/crm/deals/" + id, { method: "PATCH", body: { stage_id: stageId } }).then(function () {
    toast("Deal moved.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteDeal(id) {
  confirmModal("Delete this deal?", "It will be removed from the pipeline.", "Delete deal", function () {
    return api("/api/crm/deals/" + id, { method: "DELETE" }).then(function () { toast("Deal deleted.", "success"); render(); });
  });
}
function newTask() {
  openForm("New task", [
    { name: "title", label: "Task" },
    { name: "priority", label: "Priority", type: "select", options: [["normal", "Normal"], ["high", "High"], ["low", "Low"]] },
    { name: "due_at", label: "Due date", type: "date" }
  ], function (d) {
    if (!d.due_at) delete d.due_at;
    return api("/api/crm/tasks", { method: "POST", body: d }).then(function () { toast("Task created.", "success"); });
  }, "Create task");
}
function completeTask(id) {
  api("/api/crm/tasks/" + id, { method: "PATCH", body: { status: "done" } }).then(function () {
    toast("Task completed.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteTask(id) {
  confirmModal("Delete this task?", "It will be removed from your task list.", "Delete task", function () {
    return api("/api/crm/tasks/" + id, { method: "DELETE" }).then(function () { toast("Task deleted.", "success"); render(); });
  });
}

// ---------- Automations ----------
function viewAutomations() {
  loading("Automations");
  api("/api/automations").then(function (autos) {
    autos = autos || [];
    var rows = autos.map(function (a) {
      return '<tr><td><span class="strong">' + esc(a.name) + "</span></td>"
        + "<td>When " + esc(String(a.trigger_type || "").replace(/_/g, " ")) + (a.trigger_classification ? " (" + esc(String(a.trigger_classification).replace(/_/g, " ")) + ")" : "") + "</td>"
        + "<td>" + esc(String(a.action_type || "").replace(/_/g, " ")) + "</td>"
        + "<td>" + (a.enabled ? badge("On", "badge-green") : badge("Off", "badge-gray")) + "</td>"
        + "<td>" + (a.run_count || 0) + " runs</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="toggleAutomation(' + q(a.id) + "," + (a.enabled ? "false" : "true") + ')">' + (a.enabled ? "Turn off" : "Turn on") + "</button>"
        + '<button class="btn-danger btn-sm" onclick="deleteAutomation(' + q(a.id) + ')">Delete</button></div></td></tr>';
    });
    shell(head("Automations", "Reply playbooks that run themselves.",
      '<button class="btn" onclick="newAutomation()">New automation</button>')
      + table(["Automation", "Trigger", "Action", "State", "Runs", ""], rows));
  }).catch(function (e) { failView("Automations", e); });
}
function newAutomation() {
  openForm("New automation", [
    { name: "name", label: "Name" },
    { name: "trigger_type", label: "Trigger", type: "select", options: [["reply_classified", "Reply classified"], ["bounce", "Bounce"], ["unsubscribe", "Unsubscribe"], ["deal_stage_changed", "Deal stage changed"]] },
    { name: "trigger_classification", label: "Classification (for reply trigger)", type: "select", options: [["", "Any"], ["interested", "Interested"], ["not_interested", "Not interested"], ["out_of_office", "Out of office"]] },
    { name: "action_type", label: "Action", type: "select", options: [["create_task", "Create follow-up task"], ["add_suppression", "Suppress the address"], ["webhook", "Send webhook"]] }
  ], function (d) {
    if (!d.trigger_classification) delete d.trigger_classification;
    d.action_config = { title: "Follow up from automation", due_in_hours: 24 };
    return api("/api/automations", { method: "POST", body: d }).then(function () { toast("Automation created.", "success"); });
  }, "Create automation");
}
function toggleAutomation(id, enabled) {
  api("/api/automations/" + id, { method: "PATCH", body: { enabled: enabled } }).then(render).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteAutomation(id) {
  confirmModal("Delete this automation?", "It will stop running immediately.", "Delete automation", function () {
    return api("/api/automations/" + id, { method: "DELETE" }).then(function () { toast("Automation deleted.", "success"); render(); });
  });
}

// ---------- Deliverability ----------
function viewDeliverability() {
  loading("Deliverability");
  Promise.all([api("/api/stats/overview"), api("/api/mailboxes"), api("/api/suppressions"), safe(api("/api/stats/campaigns"), [])]).then(function (r) {
    var d = r[0] || {};
    var mailboxes = r[1] || [];
    var suppressions = r[2] || [];
    var campaignStats = r[3] || [];
    window._mailboxes = mailboxes;
    setLiveFromMailboxes(mailboxes);
    var rates = d.rates || {};
    var events = d.events || {};
    var rows = mailboxes.map(function (m) {
      return '<tr><td><span class="strong">' + esc(m.email) + '</span><div style="margin-top:6px">' + transportBadge(m) + "</div></td>"
        + "<td>" + statusBadge(m.status) + "</td><td>Health " + (m.health_score || 0) + "</td>"
        + "<td>" + (m.spam_reports || 0) + " spam reports</td><td>" + (m.bounces || 0) + " bounces</td><td>" + (m.sends_total || 0) + " sends</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="testMailbox(' + q(m.id) + ')">Test connection</button>'
        + '<button class="btn-ghost btn-sm" onclick="syncMailbox(' + q(m.id) + ')">Sync now</button></div></td></tr>';
    });
    var campRows = campaignStats.map(function (c) {
      var s = c.stats || {};
      return '<tr><td><span class="strong">' + esc(c.name) + "</span></td><td>" + statusBadge(c.status) + "</td>"
        + "<td>" + (s.sent || 0) + "</td><td>" + (s.open_rate || 0) + "%</td><td>" + (s.reply_rate || 0) + "%</td><td>" + (s.bounces || 0) + "</td></tr>";
    });
    shell(head("Deliverability", "Bounces, complaints, suppression and mailbox health.")
      + '<div class="grid">'
      + statCard("Bounce rate", (rates.bounce_rate || 0) + "%", (events.bounces || 0) + " bounces")
      + statCard("Open rate", (rates.open_rate || 0) + "%", (events.opens || 0) + " opens")
      + statCard("Reply rate", (rates.reply_rate || 0) + "%", (events.replies || 0) + " replies")
      + statCard("Suppressed", suppressions.length, "Addresses protected")
      + "</div>"
      + '<div class="notice">A mailbox is quarantined automatically at 3 spam reports or a bounce rate above 5%, and its warmup pauses until you review it.</div>'
      + table(["Mailbox", "Status", "Health", "Spam", "Bounces", "Volume", "Actions"], rows)
      + '<h2 class="section-title">Campaign performance</h2>'
      + table(["Campaign", "Status", "Sent", "Open rate", "Reply rate", "Bounces"], campRows));
  }).catch(function (e) { failView("Deliverability", e); });
}

// ---------- Settings ----------
function configuredBadge(isConfigured) {
  return isConfigured ? badge("Configured", "badge-green") : badge("Not configured", "badge-gray");
}
function limitText(v) {
  if (v == null || Number(v) < 0) return "Unlimited";
  return String(v);
}
function usageBar(label, used, limit) {
  var pct = 0;
  if (limit != null && Number(limit) > 0) pct = Math.min(100, Math.round(Number(used || 0) / Number(limit) * 100));
  return '<div style="margin-bottom:14px"><div class="row"><span class="strong">' + esc(label) + '</span><span class="spacer"></span><span class="muted">'
    + esc(used || 0) + " of " + esc(limitText(limit)) + '</span></div><div class="usage"><div style="width:' + pct + '%"></div></div></div>';
}
function viewSettings() {
  loading("Settings");
  Promise.all([
    safe(api("/api/system"), {}),
    safe(api("/api/settings"), {}),
    safe(api("/api/billing"), {}),
    safe(api("/api/members"), []),
    safe(api("/api/members/invites"), []),
    safe(api("/api/api-keys"), []),
    safe(api("/api/webhooks"), []),
    safe(api("/api/attachments"), [])
  ]).then(function (r) {
    var sys = r[0] || {};
    var settings = r[1] || {};
    var billing = r[2] || {};
    var members = r[3] || [];
    var invites = r[4] || [];
    var keys = r[5] || [];
    var hooks = r[6] || [];
    var attachments = r[7] || [];
    var instance = settings.instance || {};
    var org = settings.org || {};
    var ai = settings.ai || {};
    var storage = settings.storage || {};
    var transport = settings.transport || {};
    var canManage = !!instance.can_manage_instance;
    var redirectUri = location.origin + "/oauth/callback";
    var disabled = canManage ? "" : " disabled";

    var memberRows = members.map(function (m) {
      var roles = ["owner", "admin", "member"];
      if (roles.indexOf(m.role) < 0 && m.role) roles.push(m.role);
      var options = roles.map(function (role) {
        return '<option value="' + esc(role) + '"' + (m.role === role ? " selected" : "") + ">" + esc(role) + "</option>";
      }).join("");
      return '<tr><td><span class="strong">' + esc(m.name || m.email) + '</span><div class="muted">' + esc(m.email) + "</div></td>"
        + '<td><select class="inline-select" onchange="changeMemberRole(' + q(m.id) + ',this.value)">' + options + "</select></td>"
        + '<td class="muted">' + fmtDate(m.created_at) + "</td>"
        + '<td><button class="btn-danger btn-sm" onclick="removeMember(' + q(m.id) + ')">Remove</button></td></tr>';
    });
    var inviteRows = invites.map(function (inv) {
      return "<tr><td>" + esc(inv.email) + "</td><td>" + badge(inv.role || "member", "badge-blue") + "</td>"
        + '<td class="muted">' + (inv.accepted_at ? "Accepted " + fmtDate(inv.accepted_at) : "Expires " + fmtDate(inv.expires_at)) + "</td></tr>";
    });
    var keyRows = keys.map(function (k) {
      return '<tr><td><span class="strong">' + esc(k.name) + "</span></td><td>" + esc(k.key_prefix || "") + "…</td>"
        + '<td class="muted">' + fmtDate(k.created_at) + "</td>"
        + '<td><button class="btn-danger btn-sm" onclick="deleteKey(' + q(k.id) + ')">Revoke</button></td></tr>';
    });
    var hookRows = hooks.map(function (h) {
      return '<tr><td><span class="strong">' + esc(h.name) + '</span><div class="muted">' + esc(h.url) + "</div></td>"
        + "<td>" + badge(h.event_type || "*", "badge-blue") + "</td>"
        + "<td>" + (h.enabled ? badge("On", "badge-green") : badge("Off", "badge-gray")) + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="testHook(' + q(h.id) + ')">Send test</button>'
        + '<button class="btn-ghost btn-sm" onclick="hookDeliveries(' + q(h.id) + ')">Deliveries</button>'
        + '<button class="btn-danger btn-sm" onclick="deleteHook(' + q(h.id) + ')">Delete</button></div></td></tr>';
    });
    var attachmentRows = attachments.map(function (a) {
      return '<tr><td><span class="strong">' + esc(a.filename) + '</span><div class="muted">' + esc(a.content_type || "") + "</div></td>"
        + "<td>" + esc(a.size == null ? "" : Math.round(Number(a.size) / 1024) + " KB") + '</td><td class="muted">' + fmtDate(a.created_at) + "</td></tr>";
    });
    var limits = billing.limits || {};
    var usage = billing.usage || {};
    var plans = billing.plans || [];
    var planCards = plans.map(function (p) {
      var pl = p.limits || {};
      var current = billing.plan === p.id;
      return '<div class="plan-card' + (current ? " current" : "") + '"><div class="row"><h3 style="margin:0">' + esc(p.name || p.id) + "</h3>"
        + (current ? badge("Current plan", "badge-green") : "") + "</div>"
        + '<div class="plan-price" style="margin:10px 0 4px">' + money(p.price_cents) + '<span class="muted" style="font-size:14px;font-weight:500"> / month</span></div>'
        + '<p class="muted">' + esc(limitText(pl.mailboxes)) + " mailboxes · " + esc(limitText(pl.contacts)) + " contacts · " + esc(limitText(pl.sends_per_month)) + " sends per month</p>"
        + (current
          ? '<button class="btn-ghost" disabled>Current plan</button>'
          : '<button class="btn" onclick="billingCheckout(' + q(p.id) + ')">Upgrade to ' + esc(p.name || p.id) + "</button>")
        + "</div>";
    }).join("");
    var bindings = sys.bindings || {};
    function bindingRow(label, ok) {
      return '<div class="kv"><span>' + esc(label) + "</span>" + (ok ? badge("Connected", "badge-green") : badge("Not connected", "badge-gray")) + "</div>";
    }

    shell(head("Settings", "Workspace, members, providers, billing, integrations, AI, and API access.")

      + '<div class="card"><h2>Workspace</h2>'
      + '<p class="sub">' + esc(me ? (me.org_name || "") : "") + " · " + esc(me ? (me.email || "") : "") + (me && me.role ? " · " + esc(me.role) : "") + "</p>"
      + '<p style="margin:12px 0 0">' + (hasLiveMailbox ? badge("Live transport", "badge-green") : badge("Connect a mailbox", "badge-amber"))
      + ' <span class="muted">' + esc(sys.transport_note || "Connect Gmail, Microsoft, or SMTP / IMAP mailboxes for live sending.") + "</span></p>"
      + '<h3 style="margin-top:20px">Change password</h3>'
      + '<label>Current password</label><input id="pw-current" type="password" autocomplete="current-password">'
      + '<label>New password</label><input id="pw-new" type="password" autocomplete="new-password">'
      + '<label>Confirm new password</label><input id="pw-confirm" type="password" autocomplete="new-password">'
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="changePassword()">Change password</button></div></div>'

      + '<div class="card"><h2>Members and invites</h2>'
      + table(["Member", "Role", "Joined", ""], memberRows)
      + '<h3>Invite a teammate</h3>'
      + '<label>Email</label><input id="invite-member-email" type="email" placeholder="teammate@company.com">'
      + '<label>Role</label><select id="invite-member-role"><option value="admin">Admin</option><option value="member" selected>Member</option></select>'
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="inviteMember()">Create invite</button></div>'
      + '<p class="help">You will get a copyable accept link to share with your teammate.</p>'
      + '<h3 style="margin-top:20px">Invites</h3>' + table(["Email", "Role", "Status"], inviteRows)
      + "</div>"

      + '<div class="card"><h2>Mailbox providers</h2>'
      + (canManage
        ? '<p class="sub">OAuth credentials for Gmail and Microsoft mailbox connections, plus Stripe billing keys. Blank fields keep their current values.</p>'
        : '<div class="notice notice-amber">Instance provider settings are managed by the instance owner. Ask them to configure Google, Microsoft, and Stripe credentials here. You can still connect mailboxes with an app password or SMTP / IMAP.</div>')
      + '<label>OAuth redirect URI</label><div class="copy-row"><input id="oauth-redirect" type="text" readonly value="' + esc(redirectUri) + '">'
      + '<button class="btn-ghost" onclick="copyText(document.getElementById(' + q("oauth-redirect") + ').value,' + q("Redirect URI copied.") + ')">Copy</button></div>'
      + '<p class="help">Add this exact redirect URI to your Google and Microsoft OAuth apps.</p>'
      + '<div class="grid-2" style="margin-top:8px"><div><h3>Google ' + configuredBadge(instance.google_oauth_configured) + "</h3>"
      + '<label>Google client ID</label><input id="inst-google-id" type="text"' + disabled + ' placeholder="' + (instance.google_oauth_configured ? "Configured, leave blank to keep" : "Google OAuth client ID") + '">'
      + '<label>Google client secret</label><input id="inst-google-secret" type="password"' + disabled + ' autocomplete="new-password" placeholder="Leave blank to keep current"></div>'
      + '<div><h3>Microsoft ' + configuredBadge(instance.microsoft_oauth_configured) + "</h3>"
      + '<label>Microsoft client ID</label><input id="inst-microsoft-id" type="text"' + disabled + ' placeholder="' + (instance.microsoft_oauth_configured ? "Configured, leave blank to keep" : "Microsoft OAuth client ID") + '">'
      + '<label>Microsoft client secret</label><input id="inst-microsoft-secret" type="password"' + disabled + ' autocomplete="new-password" placeholder="Leave blank to keep current"></div></div>'
      + '<h3 style="margin-top:8px">Stripe billing ' + configuredBadge(instance.stripe_configured) + " " + (instance.stripe_webhook_configured ? badge("Webhook configured", "badge-green") : badge("Webhook not configured", "badge-gray")) + "</h3>"
      + '<label>Stripe secret key</label><input id="inst-stripe-secret" type="password"' + disabled + ' autocomplete="new-password" placeholder="Leave blank to keep current">'
      + '<label>Stripe webhook secret</label><input id="inst-stripe-webhook" type="password"' + disabled + ' autocomplete="new-password" placeholder="Leave blank to keep current">'
      + '<label>Stripe price ID, Starter</label><input id="inst-price-starter" type="text"' + disabled + ' placeholder="price_...">'
      + '<label>Stripe price ID, Growth</label><input id="inst-price-growth" type="text"' + disabled + ' placeholder="price_...">'
      + '<label>Stripe price ID, Scale</label><input id="inst-price-scale" type="text"' + disabled + ' placeholder="price_...">'
      + (canManage ? '<div class="row" style="margin-top:16px"><button class="btn" onclick="saveInstanceSettings()">Save provider settings</button></div>' : "")
      + "</div>"

      + '<div class="card"><h2>Billing</h2>'
      + '<p class="sub">Current plan: <span class="strong">' + esc(billing.plan || "starter") + "</span> · Status: " + esc(billing.status || "active")
      + (billing.current_period_end ? " · Current period ends " + fmtDate(billing.current_period_end) : "") + "</p>"
      + (billing.stripe_configured
        ? ""
        : '<div class="notice notice-amber" style="margin-top:14px">Stripe is not configured yet, so checkout is unavailable. Paste your Stripe secret key, webhook secret, and price IDs in <strong>Mailbox providers</strong> above, then upgrades and the billing portal will work here.</div>')
      + '<div style="margin-top:16px">'
      + usageBar("Mailboxes", usage.mailboxes, limits.mailboxes)
      + usageBar("Contacts", usage.contacts, limits.contacts)
      + usageBar("Sends this month", usage.sends_this_month, limits.sends_per_month)
      + "</div>"
      + '<div class="grid-2">' + planCards + "</div>"
      + '<div class="row"><button class="btn-ghost" onclick="billingPortal()">Manage billing</button></div></div>'

      + '<div class="card"><h2>Integrations</h2>'
      + '<h3>Slack ' + configuredBadge(org.slack_configured) + "</h3>"
      + '<label>Slack webhook URL</label><input id="org-slack" type="url" placeholder="' + (org.slack_configured ? "Configured, leave blank to keep" : "https://hooks.slack.com/services/...") + '">'
      + '<div class="row" style="margin-top:12px"><button class="btn-ghost" onclick="testIntegration(' + q("slack") + ')">Test Slack</button></div>'
      + '<h3 style="margin-top:22px">HubSpot ' + configuredBadge(org.hubspot_configured) + "</h3>"
      + '<label>HubSpot token</label><input id="org-hubspot" type="password" autocomplete="new-password" placeholder="' + (org.hubspot_configured ? "Configured, leave blank to keep" : "HubSpot private app token") + '">'
      + '<div class="row" style="margin-top:12px"><button class="btn-ghost" onclick="testIntegration(' + q("hubspot") + ')">Test HubSpot</button>'
      + '<button class="btn-ghost" onclick="syncIntegration(' + q("hubspot") + ')">Sync HubSpot now</button></div>'
      + '<h3 style="margin-top:22px">Pipedrive ' + configuredBadge(org.pipedrive_configured) + "</h3>"
      + '<label>Pipedrive token</label><input id="org-pipedrive" type="password" autocomplete="new-password" placeholder="' + (org.pipedrive_configured ? "Configured, leave blank to keep" : "Pipedrive API token") + '">'
      + '<div class="row" style="margin-top:12px"><button class="btn-ghost" onclick="testIntegration(' + q("pipedrive") + ')">Test Pipedrive</button>'
      + '<button class="btn-ghost" onclick="syncIntegration(' + q("pipedrive") + ')">Sync Pipedrive now</button></div>'
      + '<div class="row" style="margin-top:18px"><button class="btn" onclick="saveOrgSettings()">Save integrations</button></div>'
      + '<div class="notice" style="margin-top:18px;margin-bottom:0"><strong>Zapier and Make:</strong> use the API keys and webhooks below. Create an API key for actions into Warmbly, and add a webhook to send reply and deal events to your Zapier or Make scenario URL.</div>'
      + "</div>"

      + '<div class="card"><h2>AI</h2>'
      + '<p class="sub">Workers AI: ' + (ai.workers_ai ? badge("Available", "badge-green") : badge("Not available", "badge-gray"))
      + (ai.model ? ' <span class="muted">Model: ' + esc(ai.model) + "</span>" : "") + "</p>"
      + '<label>OpenAI API key (optional) ' + configuredBadge(org.openai_configured) + '</label><input id="org-openai" type="password" autocomplete="new-password" placeholder="' + (org.openai_configured ? "Configured, leave blank to keep" : "Optional, Workers AI works without it") + '">'
      + '<label>AI model override (optional)</label><input id="org-ai-model" type="text" placeholder="Leave blank for the default model">'
      + '<div class="row" style="margin-top:14px"><button class="btn" onclick="saveOrgSettings()">Save AI settings</button>'
      + '<button class="btn-ghost" onclick="testIntegration(' + q("openai") + ')">Test OpenAI</button></div>'

      + '<h3 style="margin-top:24px">Subject lines</h3>'
      + '<label>Context</label><div class="copy-row"><input id="ai-tools-context" type="text" placeholder="What is the email about?">'
      + '<button class="btn-ghost" onclick="suggestSubjects(' + q("ai-tools") + ')">Generate subject lines</button></div>'
      + '<div id="ai-tools-results" style="margin-top:10px"></div>'

      + '<h3 style="margin-top:24px">Sequence generator</h3>'
      + '<label>Product or offer</label><input id="ai-set-product" type="text">'
      + '<label>Audience</label><input id="ai-set-audience" type="text">'
      + '<label>Goal</label><input id="ai-set-goal" type="text" placeholder="Book a short call">'
      + '<label>Number of steps</label><input id="ai-set-steps" type="number" value="4">'
      + '<div class="row" style="margin-top:14px"><button class="btn-ghost" onclick="aiSettingsSequence()">Generate sequence</button></div>'
      + '<div id="ai-set-results" style="margin-top:12px"></div>'

      + '<h3 style="margin-top:24px">Warmup conversation preview</h3>'
      + '<label>Topic</label><div class="copy-row"><input id="ai-warmup-topic" type="text" placeholder="A natural topic for two colleagues">'
      + '<button class="btn-ghost" onclick="aiWarmupConversation()">Preview conversation</button></div>'
      + '<div id="ai-warmup-results" style="margin-top:12px"></div>'

      + '<h3 style="margin-top:24px">Reply classifier tester</h3>'
      + '<label>Subject</label><input id="ai-classify-subject" type="text">'
      + '<label>Reply body</label><textarea id="ai-classify-body" rows="4"></textarea>'
      + '<div class="row" style="margin-top:14px"><button class="btn-ghost" onclick="aiClassify()">Classify reply</button></div>'
      + '<div id="ai-classify-results" style="margin-top:12px"></div>'
      + "</div>"

      + '<div class="card"><h2>Attachments</h2>'
      + '<p class="sub">Files you can attach to campaign and reply mail.</p>'
      + '<label>Upload a file</label><input id="att-file" type="file">'
      + '<div class="row" style="margin-top:14px"><button class="btn-ghost" onclick="uploadAttachment()">Upload attachment</button></div>'
      + '<div style="margin-top:16px">' + table(["File", "Size", "Uploaded"], attachmentRows) + "</div></div>"

      + '<div class="row" style="margin-bottom:12px"><h2 style="margin:0">API keys</h2><span class="spacer"></span><button class="btn" onclick="newKey()">Create API key</button></div>'
      + table(["Name", "Key", "Created", ""], keyRows)
      + '<div class="row" style="margin:26px 0 12px"><h2 style="margin:0">Webhooks</h2><span class="spacer"></span><button class="btn-ghost" onclick="newHook()">Add webhook</button></div>'
      + table(["Webhook", "Event", "State", ""], hookRows)

      + '<div class="card"><h2>System status</h2>'
      + '<div class="kv"><span>App</span><span>' + esc(sys.app || "Warmbly") + (sys.version ? " " + esc(sys.version) : "") + "</span></div>"
      + '<div class="kv"><span>Transport</span><span>' + esc(sys.transport || "live") + "</span></div>"
      + '<div class="kv"><span>Gmail API</span>' + (transport.gmail_api ? badge("Available", "badge-green") : badge("Configure Google OAuth", "badge-amber")) + "</div>"
      + '<div class="kv"><span>Microsoft Graph</span>' + (transport.microsoft_graph ? badge("Available", "badge-green") : badge("Configure Microsoft OAuth", "badge-amber")) + "</div>"
      + '<div class="kv"><span>SMTP / IMAP</span>' + (transport.smtp_imap ? badge("Available", "badge-green") : badge("Unavailable", "badge-gray")) + "</div>"
      + '<div class="kv"><span>Storage</span><span>' + esc(storage.backend || sys.storage_backend || "database") + "</span></div>"
      + '<div class="kv"><span>AI model</span><span>' + esc(ai.model || sys.ai_model || "Workers AI") + "</span></div>"
      + bindingRow("Database", bindings.database)
      + bindingRow("Queue", bindings.queue)
      + bindingRow("Message body storage", bindings.kv_bodies)
      + bindingRow("Workers AI", bindings.ai)
      + bindingRow("Realtime presence", bindings.realtime)
      + "</div>");
  }).catch(function (e) { failView("Settings", e); });
}
function changePassword() {
  var current = el("pw-current").value;
  var next = el("pw-new").value;
  var confirm = el("pw-confirm").value;
  if (!current || !next) { toast("Enter your current and new password.", "error"); return; }
  if (next !== confirm) { toast("New passwords do not match.", "error"); return; }
  api("/api/auth/change-password", { method: "POST", body: { current_password: current, new_password: next } }).then(function () {
    toast("Password changed.", "success");
    el("pw-current").value = "";
    el("pw-new").value = "";
    el("pw-confirm").value = "";
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function inviteMember() {
  var email = val("invite-member-email");
  var role = val("invite-member-role") || "member";
  if (!email) { toast("Enter the teammate email address.", "error"); return; }
  api("/api/members/invite", { method: "POST", body: { email: email, role: role } }).then(function (d) {
    var invite = (d && d.invite) || d || {};
    var link = location.origin + "/?invite=" + (invite.token || "");
    showResult("Invite created",
      '<p class="sub">Share this accept link with ' + esc(invite.email || email) + ". It is shown once here, so copy it now.</p>"
      + '<label>Accept link</label><div class="copy-row"><input id="invite-link" type="text" readonly value="' + esc(link) + '">'
      + '<button class="btn" onclick="copyText(document.getElementById(' + q("invite-link") + ').value,' + q("Invite link copied.") + ')">Copy link</button></div>'
      + '<p class="help">Role: ' + esc(invite.role || role) + (invite.expires_at ? " · Expires " + fmtDate(invite.expires_at) : "") + "</p>");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function changeMemberRole(id, role) {
  api("/api/members/" + id, { method: "PATCH", body: { role: role } }).then(function () {
    toast("Member role updated to " + role + ".", "success");
  }).catch(function (e) { toast(e.message || e, "error"); render(); });
}
function removeMember(id) {
  confirmModal("Remove this member?", "They will lose access to this workspace.", "Remove member", function () {
    return api("/api/members/" + id, { method: "DELETE" }).then(function () { toast("Member removed.", "success"); render(); });
  });
}
function saveInstanceSettings() {
  var payload = {
    google_client_id: val("inst-google-id"),
    google_client_secret: el("inst-google-secret").value,
    microsoft_client_id: val("inst-microsoft-id"),
    microsoft_client_secret: el("inst-microsoft-secret").value,
    stripe_secret_key: el("inst-stripe-secret").value,
    stripe_webhook_secret: el("inst-stripe-webhook").value,
    stripe_price_starter: val("inst-price-starter"),
    stripe_price_growth: val("inst-price-growth"),
    stripe_price_scale: val("inst-price-scale")
  };
  api("/api/settings/instance", { method: "PUT", body: payload }).then(function () {
    toast("Provider settings saved. Blank fields kept their current values.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function saveOrgSettings() {
  var payload = {};
  var slack = el("org-slack");
  var hubspot = el("org-hubspot");
  var pipedrive = el("org-pipedrive");
  var openai = el("org-openai");
  var model = el("org-ai-model");
  if (slack) payload.slack_webhook_url = slack.value.trim();
  if (hubspot) payload.hubspot_token = hubspot.value;
  if (pipedrive) payload.pipedrive_token = pipedrive.value;
  if (openai) payload.openai_api_key = openai.value;
  if (model) payload.ai_model = model.value.trim();
  api("/api/settings/org", { method: "PUT", body: payload }).then(function () {
    toast("Settings saved. Blank fields kept their current values.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function testIntegration(provider) {
  toast("Testing " + provider + "…");
  api("/api/settings/test/" + encodeURIComponent(provider), { method: "POST", body: {} }).then(function (r) {
    toast((r && r.detail) || (provider + (r && r.ok ? " connection works." : " test finished.")), r && r.ok ? "success" : "error");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function syncIntegration(provider) {
  toast("Syncing " + provider + "…");
  api("/api/integrations/sync/" + encodeURIComponent(provider), { method: "POST", body: {} }).then(function (r) {
    var msg = provider + " sync complete: " + (r.contacts_synced || 0) + " contacts, " + (r.deals_synced || 0) + " deals";
    if (r.errors && r.errors.length) msg += ". Errors: " + r.errors.join("; ");
    toast(msg, r.errors && r.errors.length ? "error" : "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function billingCheckout(plan) {
  api("/api/billing/checkout", { method: "POST", body: { plan: plan } }).then(function (d) {
    if (d && d.url) location.href = d.url;
    else toast("Checkout is unavailable until Stripe is configured in Mailbox providers above.", "error");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function billingPortal() {
  api("/api/billing/portal", { method: "POST", body: {} }).then(function (d) {
    if (d && d.url) location.href = d.url;
    else toast("The billing portal is unavailable until Stripe is configured in Mailbox providers above.", "error");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function aiSettingsSequence() {
  var out = el("ai-set-results");
  out.innerHTML = '<p class="muted">Generating your sequence…</p>';
  api("/api/ai/sequence", { method: "POST", body: { product: val("ai-set-product"), audience: val("ai-set-audience"), goal: val("ai-set-goal"), steps: Number(val("ai-set-steps") || 4) } })
    .then(function (d) { out.innerHTML = renderAiSteps(d.steps || [], d.provider); })
    .catch(function (e) { out.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>"; });
}
function aiWarmupConversation() {
  var out = el("ai-warmup-results");
  out.innerHTML = '<p class="muted">Drafting a conversation…</p>';
  api("/api/ai/warmup-conversation", { method: "POST", body: { topic: val("ai-warmup-topic") } }).then(function (d) {
    var turns = (d.turns || []).map(function (t) {
      if (typeof t === "string") return '<div class="card"><div class="pre-wrap">' + esc(t) + "</div></div>";
      var who = t.from || t.sender || t.role || "";
      var text = t.body || t.text || t.message || "";
      return '<div class="card">' + (who ? '<div class="strong">' + esc(who) + "</div>" : "") + '<div class="pre-wrap" style="margin-top:6px">' + esc(text) + "</div></div>";
    }).join("");
    out.innerHTML = (d.subject ? '<p><span class="strong">Subject:</span> ' + esc(d.subject) + "</p>" : "") + turns
      + (d.provider ? '<p class="muted">Generated with ' + esc(d.provider) + "</p>" : "");
  }).catch(function (e) { out.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>"; });
}
function aiClassify() {
  var out = el("ai-classify-results");
  out.innerHTML = '<p class="muted">Classifying…</p>';
  api("/api/ai/classify", { method: "POST", body: { subject: val("ai-classify-subject"), body: val("ai-classify-body") } }).then(function (d) {
    out.innerHTML = "<p>" + statusBadge(d.classification || "unclassified")
      + (d.confidence != null ? ' <span class="muted">Confidence ' + esc(Math.round(Number(d.confidence) * (Number(d.confidence) <= 1 ? 100 : 1))) + "%</span>" : "")
      + (d.provider ? ' <span class="muted">via ' + esc(d.provider) + "</span>" : "") + "</p>";
  }).catch(function (e) { out.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>"; });
}
function uploadAttachment() {
  var input = el("att-file");
  var file = input && input.files && input.files[0];
  if (!file) { toast("Choose a file first.", "error"); return; }
  var reader = new FileReader();
  reader.onload = function () {
    var result = String(reader.result || "");
    var comma = result.indexOf(",");
    var base64 = comma >= 0 ? result.slice(comma + 1) : result;
    api("/api/attachments", { method: "POST", body: { filename: file.name, content_type: file.type || "application/octet-stream", content_base64: base64 } })
      .then(function (d) {
        toast("Uploaded " + (d.filename || file.name) + ".", "success");
        render();
      })
      .catch(function (e) { toast(e.message || e, "error"); });
  };
  reader.onerror = function () { toast("Could not read that file.", "error"); };
  reader.readAsDataURL(file);
}
function newKey() {
  openForm("Create API key", [
    { name: "name", label: "Key name", placeholder: "Production integration" }
  ], function (d) {
    return api("/api/api-keys", { method: "POST", body: d }).then(function (k) {
      showResult("Your API key",
        '<p class="sub">Copy this key now. It is shown once and will not be shown again.</p>'
        + '<label>API key</label><div class="copy-row"><input id="new-api-key" type="text" readonly value="' + esc(k.key || "") + '">'
        + '<button class="btn" onclick="copyText(document.getElementById(' + q("new-api-key") + ').value,' + q("API key copied.") + ')">Copy key</button></div>');
      return true;
    });
  }, "Create API key");
}
function deleteKey(id) {
  confirmModal("Revoke this API key?", "Anything using it will stop working immediately.", "Revoke key", function () {
    return api("/api/api-keys/" + id, { method: "DELETE" }).then(function () { toast("API key revoked.", "success"); render(); });
  });
}
function newHook() {
  openForm("Add webhook", [
    { name: "name", label: "Name" },
    { name: "url", label: "Endpoint URL", placeholder: "https://example.com/hooks/warmbly" },
    { name: "event_type", label: "Event", type: "select", options: [["reply_classified", "Reply classified"], ["deal_stage_changed", "Deal stage changed"], ["*", "All events"]] }
  ], function (d) {
    return api("/api/webhooks", { method: "POST", body: d }).then(function () { toast("Webhook added.", "success"); });
  }, "Add webhook");
}
function testHook(id) {
  api("/api/webhooks/" + id + "/test", { method: "POST", body: {} }).then(function (r) {
    var delivery = (r && r.delivery) || r || {};
    toast("Test delivery: " + (delivery.status || "sent") + (delivery.status_code ? " (HTTP " + delivery.status_code + ")" : ""), "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function hookDeliveries(id) {
  api("/api/webhooks/" + id + "/deliveries").then(function (deliveries) {
    var rows = (deliveries || []).map(function (d) {
      return "<tr><td>" + esc(d.event_type || "") + "</td><td>" + statusBadge(d.status) + "</td><td>" + esc(d.status_code || "") + '</td><td class="muted">' + fmtDate(d.created_at) + "</td></tr>";
    });
    showResult("Webhook deliveries", table(["Event", "Status", "HTTP", "When"], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteHook(id) {
  confirmModal("Delete this webhook?", "Warmbly will stop sending events to it.", "Delete webhook", function () {
    return api("/api/webhooks/" + id, { method: "DELETE" }).then(function () { toast("Webhook deleted.", "success"); render(); });
  });
}

// ---------- Boot ----------
window.__extraViews = {};
window.registerSection = function (name, label, fn) {
  window.__extraViews[name] = fn;
  var tab = SECTION_TAB[name];
  if (tab) {
    var entry = (TAB_GROUPS[tab] || []).filter(function (s) { return s[0] === name; })[0];
    if (entry && label) entry[1] = label;
  } else {
    // Unmapped sections land under Settings so the sidebar stays at six tabs.
    SECTION_TAB[name] = "settings";
    TAB_GROUPS.settings.push([name, label || name]);
  }
};
function render() {
  if (!token) { renderLogin(); return; }
  var views = {
    dashboard: viewDashboard, campaigns: viewCampaigns, contacts: viewContacts, mailboxes: viewMailboxes,
    warmup: viewWarmup, inbox: viewInbox, crm: viewCRM, automations: viewAutomations,
    deliverability: viewDeliverability, settings: viewSettings
  };
  Object.assign(views, window.__extraViews || {});
  if (!views[section]) section = "dashboard";
  views[section]();
}
(function boot() {
  var params = new URLSearchParams(location.search);
  inviteToken = params.get("invite") || "";
  pendingConnected = params.get("connected") || "";
  if (inviteToken) {
    loginMode = "invite";
    renderLogin();
    return;
  }
  if (token) {
    api("/api/auth/me").then(function (u) {
      me = u;
      connectRealtime();
      refreshTransport();
      render();
      if (pendingConnected) {
        toast("Mailbox connected" + (pendingConnected !== "1" ? " (" + pendingConnected + ")" : "") + ".", "success");
        pendingConnected = "";
        if (window.history && history.replaceState) history.replaceState(null, "", location.pathname);
        section = "mailboxes";
        render();
      }
    }).catch(function () {
      token = "";
      localStorage.removeItem("warmbly_token");
      renderLogin();
    });
  } else {
    renderLogin();
  }
})();
</script>
</body>
</html>
`;
