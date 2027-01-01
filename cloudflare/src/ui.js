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
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr));gap:14px;margin-bottom:18px}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:14px;margin-bottom:18px}
.card{background:#fff;border:1px solid #eee3d6;border-radius:14px;padding:18px;min-width:0;margin-bottom:18px}
.card .card{margin-bottom:0}
.stat-label{font-size:12.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#a08b76;white-space:normal}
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
.kanban{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(210px,100%),1fr));gap:14px;margin-bottom:18px}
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
.sidebar{position:sticky;top:14px;height:calc(100vh - 28px);overflow-y:auto;width:64px;flex:0 0 64px;background:#fbfcfe;color:var(--pv-text);border-right:1px solid var(--pv-border);padding:16px 8px;align-items:center;transition:width .18s ease,flex-basis .18s ease}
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
.avatar{width:38px;height:38px;border-radius:999px;background:linear-gradient(145deg,var(--pv-primary),var(--pv-accent));color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:800;position:relative;overflow:hidden;flex:0 0 auto;font-size:14px}
.avatar img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.avatar-lg{width:84px;height:84px;font-size:30px}
.avatar-sm{width:34px;height:34px;font-size:13px}
.avatar-btn{border:0;background:transparent;padding:0;border-radius:999px;line-height:0}
.member-cell{display:flex;gap:11px;align-items:center;min-width:0}
.ws-menu-wrap{position:relative}
.ws-menu{position:absolute;top:calc(100% + 8px);left:0;z-index:65;background:#fff;border:1px solid var(--pv-border);border-radius:14px;box-shadow:0 22px 50px rgba(23,35,59,.20);padding:8px;min-width:300px;max-width:min(380px,92vw);max-height:70vh;overflow:auto}
.ws-menu-head{font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:var(--pv-muted);padding:8px 10px 6px;white-space:nowrap}
.ws-item-row{display:flex;align-items:stretch;gap:4px}
.ws-item{flex:1;min-width:0;display:flex;align-items:center;gap:10px;border:0;background:transparent;border-radius:10px;padding:9px 10px;text-align:left;color:var(--pv-text);white-space:normal}
.ws-item:hover:not(:disabled){background:#eef2ff}
.ws-item.current{background:#eef2ff;cursor:default}
.ws-item-main{flex:1;min-width:0}
.ws-item-name{font-weight:700;word-break:normal;overflow-wrap:break-word}
.ws-item-meta{font-size:12.5px;color:var(--pv-muted);margin-top:2px;white-space:normal;overflow-wrap:break-word}
.ws-check{color:var(--pv-primary);font-weight:900;flex:0 0 auto}
.ws-rename{align-self:center}
.ws-menu-foot{border-top:1px solid var(--pv-border);margin-top:6px;padding:8px 4px 4px;display:grid;gap:4px}
.ws-menu-action{border:0;background:transparent;border-radius:10px;padding:9px 10px;text-align:left;font-weight:650;color:var(--pv-text);white-space:normal}
.ws-menu-action:hover{background:#eef2ff;color:var(--pv-primary)}
.profile-pic-row{display:flex;gap:18px;align-items:center;flex-wrap:wrap}
body.dark .ws-menu{background:#162033;color:var(--pv-text)}
body.dark .ws-item{color:var(--pv-text)}
body.dark .ws-item:hover:not(:disabled),body.dark .ws-item.current,body.dark .ws-menu-action:hover{background:#1e2c47}
.usage-pill{border:1px solid var(--pv-border);border-radius:999px;padding:7px 12px;font-size:13px;font-weight:650;color:#334155;background:#f8fafc;white-space:nowrap}
.card{border-color:var(--pv-border);border-radius:var(--pv-radius)}
.subnav-item{border-color:var(--pv-border);color:#475569}.subnav-item:hover{border-color:var(--pv-primary);color:var(--pv-primary)}
.subnav-item.active{background:var(--pv-primary);border-color:var(--pv-primary);color:#fff}
table th{background:#f8fafc;color:#475569}
.kpi-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr));gap:14px;margin:0 0 18px}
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
/* Phase 2 shared list components (Prospects, Campaigns, Inbox, Placement) */
.kpi{display:flex;gap:12px;align-items:flex-start}
.kpi{flex-wrap:wrap;min-width:0}
.kpi>.kpi-label,.kpi>.kpi-value,.kpi>.kpi-note{flex:1 1 100%;min-width:0;white-space:normal;overflow-wrap:break-word}
.kpi>span:last-child{flex:1 1 0;min-width:0}
.kpi-icon{width:38px;height:38px;border-radius:999px;background:#eef2ff;color:var(--pv-primary);display:flex;align-items:center;justify-content:center;font-weight:800;flex:0 0 auto}
.kpi-icon.green{background:#dcfce7;color:#166534}.kpi-icon.amber{background:#fef3c7;color:#92400e}.kpi-icon.rose{background:#ffe4e6;color:#9f1239}.kpi-icon.blue{background:#dbeafe;color:#1e40af}
.kpi-note{color:var(--pv-muted);font-size:13px;line-height:1.45;margin-top:2px}
button.kpi{text-align:left;cursor:pointer;font:inherit;width:100%;min-width:0;white-space:normal;overflow-wrap:break-word}
button.kpi:hover{border-color:var(--pv-primary)}
.toolbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 12px}
.toolbar .search-wrap{flex:1 1 240px;max-width:420px;position:relative}
.toolbar .search-wrap input{padding-left:34px;padding-right:34px}
.search-icon{position:absolute;left:11px;top:50%;transform:translateY(-50%);color:var(--pv-muted);pointer-events:none}
.search-clear{position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:transparent;color:var(--pv-muted);width:26px;height:26px;border-radius:999px}
.search-clear:hover{background:#eef2ff;color:var(--pv-primary)}
.toolbar select{width:auto;min-width:160px}
.filter-chips:empty{display:none}
.filter-chip button{border:0;background:transparent;color:inherit;font-weight:800;padding:0 2px;line-height:1}
.clear-all{border:0;background:transparent;color:var(--pv-primary);font-weight:700;padding:5px 6px}
.empty-state{background:#fff;border:1px solid var(--pv-border);border-radius:var(--pv-radius);padding:34px 22px;text-align:center;margin-bottom:18px}
.empty-state .kpi-icon{margin:0 auto 12px;width:48px;height:48px;font-size:20px}
.empty-state h2{margin-bottom:6px}.empty-state p{color:var(--pv-muted);margin:0 auto 16px;max-width:520px;line-height:1.55}
.bulk-bar{margin:0 0 14px}
.bulk-bar .btn-ghost{background:#fff}
.check-cell{width:38px}.check-cell input{width:auto}
.result-count{color:var(--pv-muted);font-size:13px;font-weight:650;white-space:nowrap}
.funnel{display:grid;gap:10px}
.funnel-row{display:grid;grid-template-columns:110px 1fr 110px;gap:12px;align-items:center;font-size:14px}
.funnel-track{height:14px;background:#eef2f7;border-radius:999px;overflow:hidden}
.funnel-fill{height:100%;background:linear-gradient(90deg,#818cf8,var(--pv-primary));border-radius:999px;min-width:2px}
.funnel-fill.green{background:linear-gradient(90deg,#4ade80,#16a34a)}
.funnel-fill.rose{background:linear-gradient(90deg,#fda4af,#e11d48)}
.seg-bar{display:flex;height:10px;border-radius:999px;overflow:hidden;background:#eef2f7;min-width:110px}
.seg-bar span{display:block;height:100%}
.seg-inbox{background:#22c55e}.seg-promotion{background:#f59e0b}.seg-spam{background:#ef4444}.seg-missing{background:#94a3b8}.seg-pending{background:#c7d2fe}
.unibox-layout{display:grid;grid-template-columns:205px minmax(300px,390px) 1fr;gap:14px;align-items:start;margin-bottom:18px}
.folder-rail{background:#fff;border:1px solid var(--pv-border);border-radius:var(--pv-radius);padding:12px;display:grid;gap:4px}
.folder-rail h3{margin:4px 6px 8px}
.folder-btn{display:flex;justify-content:space-between;gap:10px;align-items:center;border:0;background:transparent;border-radius:9px;padding:9px 10px;color:#334155;font-weight:600;text-align:left;white-space:normal}
.folder-btn:hover{background:#eef2ff;color:var(--pv-primary)}
.folder-btn.active{background:var(--pv-primary);color:#fff}
.folder-count{font-size:12px;font-weight:800;background:#eef2ff;color:#3730a3;border-radius:999px;padding:2px 8px;white-space:nowrap}
.folder-btn.active .folder-count{background:rgba(255,255,255,.22);color:#fff}
.thread-list{background:#fff;border:1px solid var(--pv-border);border-radius:var(--pv-radius);overflow:hidden;min-width:0}
.thread-list-head{padding:12px;border-bottom:1px solid #edf2f7;display:grid;gap:10px}
.thread-items{max-height:640px;overflow:auto}
.thread-item{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #edf2f7;background:#fff;padding:13px 14px;font:inherit;color:inherit;white-space:normal}
.thread-item:hover{background:#f8fafc}
.thread-item.active{background:#eef2ff;box-shadow:inset 3px 0 0 var(--pv-primary)}
.thread-item.unread .thread-name{font-weight:800}
.thread-top{display:flex;gap:8px;align-items:baseline;justify-content:space-between}
.thread-name{font-weight:650;min-width:0}
.thread-time{color:var(--pv-muted);font-size:12px;white-space:nowrap}
.thread-subject{font-weight:600;margin-top:3px;line-height:1.4}
.thread-snippet{color:var(--pv-muted);font-size:13px;line-height:1.45;margin-top:2px}
.unread-dot{width:9px;height:9px;border-radius:999px;background:var(--pv-primary);display:inline-block;flex:0 0 auto}
.thread-pane{background:#fff;border:1px solid var(--pv-border);border-radius:var(--pv-radius);padding:18px;min-width:0;min-height:320px}
.thread-pane .msg{border:1px solid #edf2f7;border-radius:12px;padding:14px;margin:12px 0;background:#fbfcfe}
.thread-check{float:left;margin:3px 10px 0 0;width:auto}
body.dark .folder-rail,body.dark .thread-list,body.dark .thread-pane,body.dark .empty-state{background:#162033;color:var(--pv-text)}
body.dark .thread-item{background:#162033;color:var(--pv-text)}
body.dark .folder-btn{color:var(--pv-text)}
@media(max-width:1180px){.unibox-layout{grid-template-columns:190px 1fr}.thread-pane{grid-column:1/-1}}
@media(max-width:760px){.unibox-layout{grid-template-columns:1fr}.folder-rail{display:flex;flex-wrap:wrap}.folder-rail h3{width:100%}.funnel-row{grid-template-columns:86px 1fr 86px}.toolbar select{flex:1}}
@media(max-width:820px){.layout{margin:0;border-radius:0;min-height:100vh}.sidebar{width:56px;flex-basis:56px;flex-direction:column;flex-wrap:nowrap}.sidebar.expanded{width:190px;flex-basis:190px}.main{padding:0 14px 44px}}

/* Email Accounts & Warm-up (PlusVibe parity Phase 1) */
.acct-head-actions{display:flex;gap:9px;flex-wrap:wrap;align-items:center}
.btn-gradient{border:2px solid transparent;background:linear-gradient(#fff,#fff) padding-box,linear-gradient(90deg,#4f46e5,#f43f5e) border-box;color:#3730a3;border-radius:9px;padding:8px 14px;font-weight:700;white-space:nowrap}
.btn-gradient:hover{color:#4f46e5}
.kpi-btn{text-align:left;cursor:pointer;font:inherit;width:100%;min-width:0;white-space:normal;overflow-wrap:break-word}
.kpi-btn:hover{border-color:#a5b4fc}
.kpi-btn .kpi-note{color:var(--pv-muted);font-size:12.5px;margin-top:3px;line-height:1.45}
.kpi-error .kpi-value{color:#dc2626}.kpi-alert .kpi-value{color:#d97706}.kpi-warmup .kpi-value{color:#16a34a}
.acct-toolbar{display:flex;gap:9px;flex-wrap:wrap;align-items:center;margin-bottom:10px}
.acct-search{flex:1 1 240px;max-width:420px}
.filter-wrap{position:relative}
.filter-panel{position:absolute;top:calc(100% + 6px);left:0;z-index:60;background:#fff;border:1px solid var(--pv-border);border-radius:12px;box-shadow:0 18px 44px rgba(23,35,59,.18);padding:10px;min-width:230px;max-height:320px;overflow:auto}
.filter-panel label{display:flex;gap:8px;align-items:center;margin:0;padding:7px 8px;border-radius:8px;font-weight:550;color:#334155;cursor:pointer}
.filter-panel label:hover{background:#f1f5f9}
.filter-panel input{width:auto;flex:0 0 auto}
.filter-count{color:var(--pv-muted);font-size:12px;margin-left:auto}
.acct-table-wrap{overflow-x:auto;border:1px solid var(--pv-border);border-radius:14px;background:#fff}
table.acct-table{min-width:1120px}
table.acct-table th{white-space:normal;line-height:1.35;vertical-align:bottom}
table.acct-table td{vertical-align:middle}
th.sortable{cursor:pointer}
th.sortable:hover{color:var(--pv-primary)}
.acct-email{font-weight:700;overflow-wrap:anywhere}
.acct-sub{color:var(--pv-muted);font-size:12.5px;margin-top:2px;line-height:1.45}
.provider-chip{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:9px;font-weight:800;font-size:13px;flex:0 0 auto}
.provider-google{background:#fee2e2;color:#b91c1c}.provider-microsoft{background:#dbeafe;color:#1d4ed8}
.provider-smtp{background:#fef3c7;color:#92400e}.provider-zoho{background:#dcfce7;color:#166534}
.provider-other{background:#e0e7ff;color:#3730a3}
.acct-identity{display:flex;gap:10px;align-items:flex-start;min-width:210px}
.switch{position:relative;display:inline-block;width:40px;height:22px;flex:0 0 auto;vertical-align:middle}
.switch input{opacity:0;width:0;height:0;position:absolute}
.switch-track{position:absolute;inset:0;background:#cbd5e1;border-radius:999px;transition:background .15s}
.switch-track:before{content:"";position:absolute;width:16px;height:16px;left:3px;top:3px;background:#fff;border-radius:999px;transition:transform .15s;box-shadow:0 1px 3px rgba(15,23,42,.3)}
.switch input:checked + .switch-track{background:#16a34a}
.switch input:checked + .switch-track:before{transform:translateX(18px)}
.switch input:focus-visible + .switch-track{outline:2px solid #a5b4fc;outline-offset:2px}
.status-label{font-weight:650;white-space:nowrap}
.counter{font-weight:700;white-space:nowrap}.counter-limit{color:var(--pv-muted);font-weight:550}
.metric{font-weight:700;white-space:nowrap}.metric-good{color:#15803d}.metric-warn{color:#b45309}.metric-bad{color:#b91c1c}
.metric-none{color:#94a3b8;font-weight:600}
.dns-pills{display:flex;gap:4px;flex-wrap:wrap;min-width:132px}
.dns-pill{border:1px solid transparent;border-radius:999px;padding:2px 8px;font-size:11px;font-weight:800;letter-spacing:.02em;white-space:nowrap}
.dns-ok{background:#dcfce7;color:#166534}.dns-warn{background:#fef3c7;color:#92400e}
.dns-bad{background:#fee2e2;color:#991b1b}.dns-unknown{background:#f1f5f9;color:#64748b}
button.dns-pill{cursor:pointer}button.dns-pill:hover{border-color:#a5b4fc}
.tag-pill{display:inline-block;background:#eef2ff;color:#3730a3;border-radius:999px;padding:2px 9px;font-size:12px;font-weight:650;margin:0 4px 4px 0;white-space:nowrap}
.row-actions{display:flex;gap:5px;align-items:center;white-space:nowrap}
.icon-action{width:34px;height:34px;border-radius:9px;border:1px solid var(--pv-border);background:#fff;color:#334155;display:inline-flex;align-items:center;justify-content:center;font-size:15px}
.icon-action:hover{border-color:var(--pv-primary);color:var(--pv-primary)}
.icon-action.on{background:#dcfce7;border-color:#86efac;color:#166534}
tr.acct-highlight td{background:#eef2ff}
.acct-pagination{display:flex;gap:9px;flex-wrap:wrap;align-items:center;padding:13px 2px 2px}
.acct-pagination .page-info{color:var(--pv-muted);font-size:13.5px}
.acct-pagination select{width:auto;padding:6px 8px}
.acct-pagination input{width:72px;padding:6px 8px}
.bulk-bar .btn-ghost{background:#24334d;border-color:#3b4f6e;color:#e5edf8}
.bulk-bar .btn-ghost:hover{border-color:#a5b4fc;color:#fff}
.bulk-bar .btn-danger{background:transparent;border-color:#7f1d1d;color:#fecaca}
.kebab-menu{position:fixed;z-index:95;background:#fff;border:1px solid var(--pv-border);border-radius:12px;box-shadow:0 18px 44px rgba(23,35,59,.22);padding:6px;min-width:220px}
.kebab-menu button{display:block;width:100%;text-align:left;background:none;border:0;border-radius:8px;padding:9px 11px;font:inherit;font-weight:600;color:#1e293b;white-space:nowrap}
.kebab-menu button:hover{background:#eef2ff;color:#3730a3}
.kebab-menu button.danger{color:#b91c1c}.kebab-menu button.danger:hover{background:#fef2f2}
.drawer-head{display:flex;gap:12px;align-items:flex-start;flex-wrap:wrap;margin-bottom:14px}
.drawer-nav{display:flex;gap:6px;margin-left:auto}
.segmented{display:flex;background:#eef2f7;border:1px solid var(--pv-border);border-radius:11px;padding:4px;gap:4px;margin-bottom:14px}
.segmented button{flex:1;border:0;background:transparent;border-radius:8px;padding:9px;font:inherit;font-weight:700;color:#475569;white-space:nowrap}
.segmented button.active{background:#fff;color:var(--pv-primary);box-shadow:0 2px 8px rgba(23,35,59,.12)}
.drawer-tabs{display:flex;gap:8px;margin-bottom:6px;flex-wrap:wrap}
.drawer-tabs button{border:1px solid var(--pv-border);background:#fff;border-radius:999px;padding:7px 16px;font:inherit;font-weight:700;color:#475569;white-space:nowrap}
.drawer-tabs button.active{background:var(--pv-primary);border-color:var(--pv-primary);color:#fff}
.drawer-foot{position:sticky;bottom:-22px;background:#fff;border-top:1px solid var(--pv-border);padding:14px 0 4px;margin-top:20px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(210px,100%),1fr));gap:0 16px}
.provider-row{display:flex;gap:14px;align-items:center;width:100%;min-width:0;white-space:normal;overflow-wrap:break-word;text-align:left;background:#fff;border:1px solid var(--pv-border);border-radius:13px;padding:15px 16px;margin-bottom:10px;font:inherit;cursor:pointer}
.provider-row:hover{border-color:#a5b4fc;background:#f8faff}
.provider-row .provider-chip{width:42px;height:42px;font-size:17px;border-radius:12px}
.provider-row .chev{margin-left:auto;color:#94a3b8;font-size:20px}
.modal-xl{max-width:980px}
.mini-chart{display:flex;align-items:flex-end;gap:4px;height:130px;padding-top:8px}
.mini-col{flex:1;display:flex;flex-direction:column;align-items:center;gap:5px;min-width:0;height:100%;justify-content:flex-end}
.mini-stack{width:100%;max-width:30px;display:flex;flex-direction:column;justify-content:flex-end;height:100%}
.mini-inbox{background:#22c55e;border-radius:4px 4px 0 0;min-height:0}
.mini-spam{background:#ef4444;min-height:0}
.mini-sent{background:linear-gradient(180deg,#818cf8,#4f46e5);border-radius:4px 4px 0 0;min-height:2px}
.mini-label{font-size:10px;color:#94a3b8;white-space:nowrap}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:13px;color:#475569;margin-top:8px}
.legend-dot{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px}
.rule-card{display:flex;gap:14px;flex-wrap:wrap;align-items:flex-start}
.empty-state{text-align:center;padding:38px 20px}
.empty-state h3{font-size:17px}
.skeleton-row{height:52px;margin-bottom:10px}
@media(max-width:1180px){.col-hide-lg{display:none}}
@media(max-width:900px){.col-hide-md{display:none}.drawer{padding:16px}.drawer-foot{bottom:-16px}}
body.dark .filter-panel,body.dark .kebab-menu,body.dark .provider-row,body.dark .drawer,body.dark .drawer-foot,body.dark .acct-table-wrap,body.dark .icon-action{background:#162033;color:var(--pv-text)}
body.dark .filter-panel label,body.dark .kebab-menu button{color:var(--pv-text)}
/* PlusVibe parity Phase 3: persistent settings sub-navigation */
.settings-layout{display:grid;grid-template-columns:248px minmax(0,1fr);gap:22px;align-items:start}
.settings-nav{position:sticky;top:16px;background:#fbfcfe;border:1px solid var(--pv-border);border-radius:var(--pv-radius);padding:14px;max-height:calc(100vh - 32px);overflow:auto}
.settings-nav input{margin-bottom:12px}
.settings-group{font-size:11.5px;font-weight:800;text-transform:uppercase;letter-spacing:.07em;color:var(--pv-muted);margin:16px 4px 7px;white-space:normal}
.settings-group:first-of-type{margin-top:2px}
.settings-item{display:block;padding:8px 10px;border-radius:9px;color:#334155;text-decoration:none;font-weight:600;font-size:14px;line-height:1.4;word-break:normal}
.settings-item:hover{background:#eef2ff;color:var(--pv-primary)}
.settings-item.active{background:var(--pv-primary);color:#fff}
.settings-body{min-width:0}
.integration-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr));gap:14px;margin-bottom:18px}
.integration-card{background:#fff;border:1px solid var(--pv-border);border-radius:var(--pv-radius);padding:17px;min-width:0;display:flex;flex-direction:column;gap:9px}
.integration-card h3{margin:0}
.integration-card .spacer{flex:1}
.logo-chip{width:40px;height:40px;border-radius:11px;background:#eef2ff;color:var(--pv-primary);display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:17px;flex:0 0 auto}
.event-picker{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(210px,100%),1fr));gap:6px 14px;max-height:300px;overflow:auto;border:1px solid var(--pv-border);border-radius:11px;padding:12px;margin-top:8px}
.event-picker label{display:flex;gap:8px;align-items:flex-start;margin:0;font-weight:550;color:var(--pv-text)}
.event-picker input{width:auto;margin-top:3px;flex:0 0 auto}
.color-dot{display:inline-block;width:13px;height:13px;border-radius:99px;border:1px solid rgba(15,23,42,.22);vertical-align:-2px;margin-right:8px;flex:0 0 auto}
.wizard-steps{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
.wizard-step{padding:7px 12px;border-radius:999px;border:1px solid var(--pv-border);font-size:13px;font-weight:700;color:var(--pv-muted);white-space:nowrap}
.wizard-step.active{background:var(--pv-primary);border-color:var(--pv-primary);color:#fff}
body.dark .settings-nav,body.dark .integration-card{background:#162033}
body.dark .settings-item{color:#dbe7f5}
@media(max-width:900px){.settings-layout{grid-template-columns:1fr}.settings-nav{position:static;max-height:none}}

/* PlusVibe parity Phase 4: extras re-skin, onboarding/help, a11y/responsive/dark.
   Shared-component hardening so every section (core + Warmbly extras such as
   CRM, Automations, Deliverability, Templates, Dialer, Visitors, Voice,
   Benchmarks, Lifecycle) inherits the same states and breakpoints. */
:root{color-scheme:light}
body.dark{color-scheme:dark}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.skip-link{position:absolute;left:12px;top:-60px;z-index:120;background:var(--pv-primary);color:#fff;padding:10px 16px;border-radius:9px;font-weight:700;text-decoration:none}
.skip-link:focus{top:12px;color:#fff}
a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,[tabindex]:focus-visible{outline:3px solid #a5b4fc;outline-offset:2px}
body.dark a:focus-visible,body.dark button:focus-visible,body.dark input:focus-visible,body.dark select:focus-visible,body.dark textarea:focus-visible{outline-color:#818cf8}
.btn,.btn-ghost,.btn-danger,.auth-tab,.subnav-item,.nav-item,.rail-toggle,.topbar .ws-switch,.chip{min-height:40px}
.btn,.btn-ghost,.btn-danger{display:inline-flex;align-items:center;justify-content:center;gap:7px;text-align:center}
.btn-sm{min-height:40px;padding:8px 12px}
.icon-btn{width:40px;height:40px;flex:0 0 auto}
input,select,textarea{min-height:44px}
input[type=checkbox],input[type=radio]{min-height:20px;width:20px;height:20px}
.inline-select{min-height:40px}
h1,h2,h3,p,td,th,label,.sub,.muted,.help,.stat-note,.presence-names{word-break:normal;overflow-wrap:break-word;hyphens:none}
.btn,.btn-ghost,.btn-danger,.usage-pill,.stat-label,.bar-label,th,.help-topic,.gs-step,.provider-row,.kpi-btn,button.kpi{white-space:normal}
.badge{white-space:nowrap;flex:0 0 auto}
.badge{line-height:1.35;text-align:center}
.stat-label{color:var(--pv-muted)}
.bar-label{font-size:12px;color:var(--pv-muted)}
.muted,.sub,.help,.stat-note{color:var(--pv-muted)}
.grid{grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr))}
.grid-2{grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))}
.kpi-row{grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr))}
.kanban{grid-template-columns:repeat(auto-fit,minmax(min(210px,100%),1fr))}
.table-wrap{max-width:100%;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch}
th:first-child,td:first-child{position:sticky;left:0;background:#fff;z-index:2}
th:first-child{background:#f8fafc;z-index:3}
.card,.kpi,.plan-card,.deal,.stage,.modal,.drawer{min-width:0;max-width:100%}
img,svg,canvas{max-width:100%}
@keyframes skeleton-pulse{0%{background-position:0% 50%}100%{background-position:200% 50%}}
.skeleton{background:linear-gradient(90deg,#e8eef6 25%,#f8fafc 50%,#e8eef6 75%);background-size:200% 100%;animation:skeleton-pulse 1.4s ease-in-out infinite}
.skeleton-card{background:var(--pv-sheet);border:1px solid var(--pv-border);border-radius:var(--pv-radius);padding:18px}
.skeleton-line{height:14px;margin:0 0 10px}
.skeleton-line.short{width:42%}
.skeleton-line.mid{width:68%}
.skeleton-title{height:20px;width:min(280px,80%);margin:0 0 16px}
.empty-state{background:var(--pv-sheet);border:1px dashed var(--pv-border);border-radius:var(--pv-radius);padding:28px 22px;text-align:center;margin-bottom:18px}
.empty-icon{width:46px;height:46px;margin:0 auto 12px;border-radius:999px;background:#ede9fe;color:var(--pv-primary);display:flex;align-items:center;justify-content:center;font-size:21px;font-weight:800}
.empty-state h3{margin:0 0 6px}
.empty-state p{color:var(--pv-muted);line-height:1.55;margin:0 auto 14px;max-width:520px}
.gs-card{border:1px solid #c7d2fe;background:linear-gradient(180deg,#eef2ff,#fff)}
.gs-head{display:flex;gap:14px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}
.gs-progress{height:9px;background:#e0e7ff;border-radius:999px;overflow:hidden;margin:14px 0 6px}
.gs-progress>div{height:100%;background:var(--pv-primary);border-radius:999px}
.gs-steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(205px,100%),1fr));gap:10px;margin-top:14px}
.gs-step{display:flex;gap:10px;align-items:flex-start;text-align:left;width:100%;min-width:0;white-space:normal;overflow-wrap:break-word;background:#fff;border:1px solid var(--pv-border);border-radius:12px;padding:13px;color:var(--pv-text)}
.gs-step:hover{border-color:var(--pv-primary)}
.gs-step.done{opacity:.78}
.gs-check{width:24px;height:24px;flex:0 0 auto;border-radius:999px;border:2px solid #c7d2fe;color:var(--pv-primary);display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:800;background:#fff}
.gs-step.done .gs-check{background:var(--pv-green);border-color:var(--pv-green);color:#fff}
.gs-step strong{display:block;line-height:1.35}
.gs-step span{display:block;color:var(--pv-muted);font-size:13px;line-height:1.45;margin-top:2px}
.help-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(215px,100%),1fr));gap:10px}
.help-topic{display:block;width:100%;min-width:0;white-space:normal;overflow-wrap:break-word;text-align:left;background:#fff;border:1px solid var(--pv-border);border-radius:12px;padding:14px;color:var(--pv-text)}
.help-topic:hover{border-color:var(--pv-primary)}
.help-topic strong{display:block;margin-bottom:3px}
.help-topic span{display:block;color:var(--pv-muted);font-size:13px;line-height:1.5;white-space:normal}
.gs-step>span,.provider-row>span,.gs-step>div,.provider-row>div,.kpi-btn>div,button.kpi>div{min-width:0}
.shortcut-list{display:grid;gap:8px;margin:0;padding:0;list-style:none}
.shortcut-list li{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;border-bottom:1px solid var(--pv-border);padding:8px 0}
.shortcut-list li:last-child{border-bottom:0}
kbd{font-family:inherit;font-size:12.5px;font-weight:700;background:#f1f5f9;border:1px solid var(--pv-border);border-bottom-width:2px;border-radius:6px;padding:3px 8px;white-space:nowrap;color:#334155}
.modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px}
.modal-close{flex:0 0 auto}
body.dark .table-wrap,body.dark .modal,body.dark .drawer,body.dark .deal,body.dark .plan-card,body.dark .login-card,body.dark .auth-tab,body.dark .empty-state,body.dark .skeleton-card,body.dark .help-topic,body.dark .gs-step{background:#162033;color:var(--pv-text);border-color:var(--pv-border)}
body.dark .stage{background:#111827;border-color:var(--pv-border)}
body.dark th{background:#1b2942;color:#c3d2e6}
body.dark th:first-child{background:#1b2942}
body.dark td:first-child{background:#162033}
body.dark td,body.dark th{border-bottom-color:#263449}
body.dark .gs-card{background:linear-gradient(180deg,#1b2450,#162033);border-color:#3b4470}
body.dark .gs-check{background:#162033}
body.dark .empty-icon{background:#2b2a5e;color:#c7d2fe}
body.dark kbd{background:#1b2942;color:#e5edf8}
body.dark .notice{background:#1b2942;border-color:#334155;color:#dbeafe}
body.dark .notice-green{background:#123324;border-color:#1f5c3d;color:#bbf7d0}
body.dark .notice-amber{background:#3a2c10;border-color:#715a1e;color:#fde68a}
body.dark .skeleton{background:linear-gradient(90deg,#1b2942 25%,#263449 50%,#1b2942 75%);background-size:200% 100%}
body.dark .filter-chip{background:#2b2a5e;color:#e0e7ff;border-color:#4338ca}
body.dark .bulk-bar{background:#e5edf8;color:#0f172a}
body.dark input::placeholder,body.dark textarea::placeholder{color:#8ea3ba}
body.dark .sidebar .nav-item{color:#c3d2e6}
body.dark .rail-toggle{background:#162033}
@media(max-width:1440px){.main{padding-left:24px;padding-right:24px}}
@media(max-width:1024px){.main{padding-left:20px;padding-right:20px}.sidebar{width:56px;flex-basis:56px}.sidebar.expanded{width:200px;flex-basis:200px}h1{font-size:24px}.topbar{gap:9px}}
@media(max-width:768px){.sidebar{top:0;height:100dvh}.layout{margin:0;border-radius:0;border-left:0;border-right:0;min-height:100dvh}.sidebar{width:52px;flex-basis:52px;padding:12px 6px}.sidebar.expanded{position:fixed;left:0;top:0;bottom:0;width:196px;flex-basis:196px;z-index:70;box-shadow:18px 0 44px rgba(15,23,42,.28);align-items:stretch}.main{padding:0 14px 44px}.page-head{flex-direction:column}.page-head .row{width:100%}.grid,.kpi-row{grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr))}.modal-bg{padding:16px 10px}.modal{padding:20px}.drawer{width:94vw;padding:18px}.subnav{flex-wrap:nowrap;overflow-x:auto;padding-bottom:4px;overscroll-behavior-x:contain}.subnav-item{flex:0 0 auto}#toast-root{left:12px;right:12px;max-width:none}.bulk-bar{bottom:12px}}
@media(max-width:480px){.sidebar{width:48px;flex-basis:48px}.main{padding:0 12px 40px}.topbar{gap:7px;padding:12px 0}.topbar .ws-switch{max-width:44vw;overflow:hidden;text-overflow:ellipsis}.usage-pill{font-size:12px;padding:6px 9px}.card,.kpi{padding:14px}.stat-value{font-size:24px}h1{font-size:22px}table{min-width:560px}.login-wrap{padding:14px}.login-card{padding:24px 18px}.gs-head .btn-ghost{width:100%}.shortcut-list li{align-items:flex-start;flex-direction:column;gap:5px}}
.icon{flex:0 0 auto;display:inline-block;vertical-align:-4px}
.nav-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px}
.nav-label{white-space:nowrap;overflow:visible}
.sidebar.expanded .brand{justify-content:flex-start}
.sidebar.expanded .nav-item{gap:11px}
.rail-toggle{display:inline-flex;align-items:center;justify-content:center;gap:7px;white-space:nowrap}
.topbar .ws-switch{display:inline-flex;align-items:center;gap:7px}
.search-icon{display:flex;align-items:center}
.search-clear{display:inline-flex;align-items:center;justify-content:center}
.filter-chip button{display:inline-flex;align-items:center}
.provider-chip .icon,.chev{display:inline-flex;align-items:center}
.gs-check .icon{vertical-align:0}
.kpi-icon .icon,.empty-icon .icon{vertical-align:0}
select.badge-select{width:auto;min-width:0;min-height:32px;padding:5px 30px 5px 12px;border:1px solid transparent;border-radius:999px;font-size:12.5px;font-weight:700;cursor:pointer;appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23334155' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 10px center}
select.badge-select.cls-interested{background-color:#dcfce7;color:#166534}
select.badge-select.cls-not_interested{background-color:#ffe4e6;color:#9f1239}
select.badge-select.cls-out_of_office{background-color:#fef3c7;color:#92400e}
select.badge-select.cls-bounce{background-color:#fee2e2;color:#991b1b}
select.badge-select.cls-unclassified{background-color:#f1f5f9;color:#475569}
button.badge-toggle{display:inline-flex;align-items:center;gap:6px;border:1px solid transparent;border-radius:999px;padding:5px 12px;font-size:12.5px;font-weight:700;cursor:pointer;white-space:nowrap}
button.badge-toggle.on{background:#dcfce7;color:#166534}
button.badge-toggle.off{background:#f1f5f9;color:#475569}
button.badge-toggle:hover{border-color:currentColor}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}.skeleton{animation:none}}
.progress-track{height:8px;border-radius:999px;background:var(--line,#e2e8f0);overflow:hidden;margin-top:6px}.progress-fill{height:100%;background:var(--accent,#6d28d9);border-radius:999px;transition:width .2s ease}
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
var myWorkspaces = [];
var wsMenuOpen = false;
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
function initialsOf(name, email) {
  var clean = String(name || "").trim();
  if (clean) {
    var parts = clean.split(/\\s+/).filter(Boolean);
    return (parts[0].slice(0, 1) + (parts.length > 1 ? parts[parts.length - 1].slice(0, 1) : "")).toUpperCase();
  }
  var local = String(email || "").split("@")[0].replace(/[^a-zA-Z0-9]+/g, " ").trim();
  return local ? initialsOf(local, "") : "W";
}
function avatarHtml(person, cls) {
  person = person || {};
  var initials = person.initials || initialsOf(person.name, person.email);
  var img = person.avatar_url
    ? '<img src="' + esc(person.avatar_url) + '" alt="" onerror="this.remove()">'
    : "";
  return '<span class="avatar' + (cls ? " " + cls : "") + '" aria-hidden="true"><span>' + esc(initials) + "</span>" + img + "</span>";
}
function apiUpload(path, formData) {
  var h = {};
  if (token) h.Authorization = "Bearer " + token;
  return fetch(path, { method: "POST", headers: h, body: formData }).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (!r.ok || !j.ok) throw new Error(j.error || ("Request failed (" + r.status + ")"));
      return j.data;
    });
  });
}
function applyWorkspaceSession(data, message) {
  if (data && data.token) {
    token = data.token;
    localStorage.setItem("warmbly_token", token);
  }
  if (data && data.user) me = data.user;
  if (data && Array.isArray(data.workspaces)) myWorkspaces = data.workspaces;
  wsMenuOpen = false;
  presenceUsers = [];
  hasLiveMailbox = null;
  stopRealtime();
  connectRealtime();
  refreshTransport();
  if (message) toast(message, "success");
  render();
}
function closeWorkspaceMenu() {
  wsMenuOpen = false;
  var menu = el("ws-menu");
  if (menu) menu.innerHTML = "";
  var btn = el("ws-switch-btn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}
function workspaceMenuHtml(payload) {
  var list = (payload && payload.workspaces) || [];
  var rows = list.map(function (w) {
    var meta = String(w.role || "member") + (w.kind && w.kind !== "workspace" ? " \u00B7 " + String(w.kind).replace(/_/g, " ") : "")
      + (w.status === "off" ? " \u00B7 turned off" : "");
    return '<div class="ws-item-row"><button class="ws-item' + (w.current ? " current" : "") + '"'
      + (w.current ? ' aria-current="true" disabled' : ' onclick="switchWorkspace(' + q(w.id) + ')"')
      + '><span class="ws-item-main"><span class="ws-item-name">' + esc(w.name) + '</span>'
      + '<span class="ws-item-meta" style="display:block">' + esc(meta) + "</span></span>"
      + (w.current ? '<span class="ws-check" aria-label="Current workspace">\u2713</span>' : "")
      + "</button>"
      + (w.can_rename
        ? '<button class="btn-ghost btn-sm ws-rename" onclick="renameWorkspace(' + q(w.id) + "," + q(w.name) + ')">Rename</button>'
        : "")
      + "</div>";
  }).join("");
  var foot = '<div class="ws-menu-foot">'
    + (payload && payload.can_create === false ? ""
      : '<button class="ws-menu-action" onclick="createWorkspacePrompt()">+ New workspace</button>')
    + '<button class="ws-menu-action" onclick="closeWorkspaceMenu();go(' + q("settings-workspaces") + ')">Manage workspaces</button></div>';
  return '<div class="ws-menu" role="menu" aria-label="Switch workspace"><div class="ws-menu-head">Switch workspace</div>'
    + (rows || '<p class="muted" style="padding:4px 10px">No workspaces yet.</p>') + foot + "</div>";
}
function toggleWorkspaceMenu() {
  if (wsMenuOpen) { closeWorkspaceMenu(); return; }
  wsMenuOpen = true;
  var btn = el("ws-switch-btn");
  if (btn) btn.setAttribute("aria-expanded", "true");
  var menu = el("ws-menu");
  if (menu) menu.innerHTML = '<div class="ws-menu" role="menu"><p class="muted" style="padding:8px 10px;margin:0">Loading workspaces\u2026</p></div>';
  api("/api/me/workspaces").then(function (payload) {
    myWorkspaces = (payload && payload.workspaces) || [];
    var node = el("ws-menu");
    if (node && wsMenuOpen) node.innerHTML = workspaceMenuHtml(payload);
  }).catch(function (e) {
    var node = el("ws-menu");
    if (node && wsMenuOpen) node.innerHTML = '<div class="ws-menu" role="menu"><div class="error" style="margin:4px">' + esc(e.message || e) + "</div></div>";
  });
}
document.addEventListener("click", function (e) {
  if (!wsMenuOpen) return;
  var wrap = e.target && e.target.closest ? e.target.closest(".ws-menu-wrap") : null;
  if (!wrap) closeWorkspaceMenu();
});
function switchWorkspace(id) {
  closeWorkspaceMenu();
  api("/api/me/workspaces/" + id + "/switch", { method: "POST", body: {} }).then(function (data) {
    var name = data && data.workspace ? data.workspace.name : "workspace";
    applyWorkspaceSession(data, "Switched to " + name + ".");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function createWorkspacePrompt() {
  closeWorkspaceMenu();
  openForm("New workspace", [
    { name: "name", label: "Workspace name", help: "You will be the owner. We will switch you into it right away; its data stays separate from your other workspaces." }
  ], function (d) {
    return api("/api/me/workspaces", { method: "POST", body: { name: d.name } }).then(function (data) {
      applyWorkspaceSession(data, "Workspace " + (data.workspace ? data.workspace.name : d.name) + " created.");
      return true;
    });
  }, "Create workspace");
}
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
  node.setAttribute("role", kind === "error" ? "alert" : "status");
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
function displayNameOf(person) {
  person = person || {};
  var name = String(person.name || "").trim();
  var email = String(person.email || "").trim();
  return name && name.toLowerCase() !== email.toLowerCase() ? name : email;
}
function presenceHtml() {
  var myEmail = me ? String(me.email || "").toLowerCase() : "";
  var others = presenceUsers.filter(function (u) {
    return String(u.email || "").toLowerCase() !== myEmail;
  });
  var names = others.map(function (u) { return displayNameOf(u) || "Teammate"; });
  var label = names.length ? (names.length + 1) + " online" : "Online";
  var title = names.length ? "Online now: " + names.join(", ") : "You are online";
  return '<div class="presence" title="' + esc(title) + '"><span class="presence-dot"></span><span>' + esc(label) + "</span></div>"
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
// One consistent inline SVG icon set for the whole app: 24px grid, stroke
// 1.8, round caps/joins, currentColor, rendered at 20px by default. Every
// destination/action uses icon(name) instead of emoji or font glyphs, so
// icons share weight, size and alignment and inherit the surrounding color
// (including the uniform active nav state).
var ICON_PATHS = {
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4Z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.35-4.35"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  "chevron-down": '<path d="m6 9 6 6 6-6"/>',
  "chevron-left": '<path d="m15 18-6-6 6-6"/>',
  "chevron-right": '<path d="m9 18 6-6-6-6"/>',
  "chevrons-left": '<path d="m11 17-5-5 5-5M18 17l-5-5 5-5"/>',
  "chevrons-right": '<path d="m6 17 5-5-5-5M13 17l5-5-5-5"/>',
  more: '<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
  flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5Z"/>',
  chart: '<path d="M3 3v18h18"/><path d="M8 17v-6M13 17V7M18 17v-3"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  "arrow-right": '<path d="M5 12h14M13 6l6 6-6 6"/>',
  "arrow-up": '<path d="M12 19V5M6 11l6-6 6 6"/>',
  "arrow-down": '<path d="M12 5v14M6 13l6 6 6-6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5M12 3v12"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/>',
  alert: '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4M12 17h.01"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="m5.5 5.5 13 13"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/>',
  building: '<rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M9 21v-4h6v4M9 7h.01M15 7h.01M9 11h.01M15 11h.01"/>',
  star: '<path d="m12 3 2.7 5.5 6 .9-4.3 4.2 1 6-5.4-2.9L6.6 19.6l1-6L3.3 9.4l6-.9Z"/>',
  tag: '<path d="M12.6 2.6 21.4 11.4a2 2 0 0 1 0 2.8l-7.2 7.2a2 2 0 0 1-2.8 0L2.6 12.6A2 2 0 0 1 2 11.2V4a2 2 0 0 1 2-2h7.2a2 2 0 0 1 1.4.6Z"/><path d="M7 7h.01"/>',
  shield: '<path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10Z"/>',
  repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>'
};
function icon(name, size) {
  var px = size || 20;
  return '<svg class="icon" width="' + px + '" height="' + px + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + (ICON_PATHS[name] || ICON_PATHS.grid) + "</svg>";
}
function kpiIconName(label) {
  var t = String(label || "").toLowerCase();
  if (/campaign|sent|send/.test(t)) return "send";
  if (/open/.test(t)) return "eye";
  if (/repl|message|thread|draft/.test(t)) return "message";
  if (/bounce|spam|alert|error|attention/.test(t)) return "alert";
  if (/contact|lead|people|member/.test(t)) return "users";
  if (/list/.test(t)) return "list";
  if (/compan/.test(t)) return "building";
  if (/suppress|block/.test(t)) return "ban";
  if (/unread|mailbox|inbox|seed|placement/.test(t)) return "inbox";
  if (/interested/.test(t)) return "star";
  if (/classif|label|promotion|tag/.test(t)) return "tag";
  if (/warm/.test(t)) return "flame";
  if (/recurring|repeat/.test(t)) return "repeat";
  if (/domain|deliverab|health|protect/.test(t)) return "shield";
  return "chart";
}
// Exactly six top-level tabs. Every section lives under one tab and stays
// reachable through that tab's sub-navigation; go(section) deep links keep
// working and activate the parent tab plus the section's sub-tab.
var TABS = [["dashboard", "Dashboard"], ["campaigns", "Campaigns"], ["leads", "Leads"], ["inbox", "Inbox"], ["mailboxes", "Mailboxes"], ["settings", "Settings"]];
var TAB_GROUPS = {
  dashboard: [["dashboard", "Dashboard"], ["analytics", "Analytics"], ["benchmarks", "Benchmarks"], ["credits", "Credits"], ["roadmap-global-analytics", "All workspaces analytics"]],
  campaigns: [["campaigns", "Campaigns"], ["campaign-tools", "Campaign Tools"], ["templates", "Templates"], ["automations", "Automations"], ["lifecycle", "Lifecycle"], ["dialer", "Dialer"], ["voice-chat", "Voice & Chat"], ["playbooks", "Playbooks"], ["personalisation-plus", "Personalisation"], ["linkedin-steps", "LinkedIn Steps"], ["roadmap-multichannel", "Multi-channel"], ["roadmap-conditional-rules", "Conditional follow-ups"], ["roadmap-freeze-windows", "Sending freezes"], ["checklist-plus", "Checklist Plus"]],
  leads: [["contacts", "Contacts"], ["lead-import", "Import Leads"], ["suppression-lists", "Suppression Lists"], ["prospects", "Prospects"], ["lead-finder", "Lead Finder"], ["tags-labels", "Tags & Labels"], ["visitors", "Visitors"], ["crm", "CRM"], ["icp", "ICP & Lead Suggestions"], ["sales-intel", "Sales Intel"], ["lead-timezones", "Lead Timezones"], ["global-lists", "Global Lists"]],
  inbox: [["inbox", "Inbox"], ["unibox", "Unibox"], ["copilot", "Copilot"], ["roadmap-reminders", "Reminders"]],
  mailboxes: [["mailboxes", "Mailboxes"], ["warmup", "Warmup"], ["mailbox-fleet", "Mailbox Fleet"], ["deliverability", "Deliverability"], ["deliverability-pro", "Deliverability Pro"], ["provisioning", "Provisioning"], ["roadmap-sending-identity", "Sending identity"]],
  settings: [["settings", "Settings"], ["settings-billing", "Plan & Billing"], ["settings-profile", "Profile Settings"], ["settings-workspaces", "Workspaces"], ["settings-account-keys", "Account API Keys"], ["agency", "Client Access"], ["settings-notifications", "Notifications"], ["settings-members", "Members"], ["settings-blocklist", "Block List"], ["settings-workspace-keys", "Workspace API Keys"], ["webhooks", "Webhooks"], ["settings-integrations", "Integrations"], ["settings-labels", "AI Reply Labels"], ["settings-tags", "Tag Manager"], ["settings-fields", "Additional Fields"], ["settings-deliverability", "Deliverability Settings"], ["settings-dfy", "DFY Subscriptions"], ["developer", "Developer"], ["developers", "Developers"], ["security", "Security"], ["enterprise-sso", "Enterprise SSO"], ["settings-system", "System & Providers"], ["salesforce", "Salesforce"], ["client-credits", "Client Credits"], ["chrome-extension", "Chrome Extension"]]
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
    return '<a href="?section=' + encodeURIComponent(s[0]) + '" class="subnav-item' + (section === s[0] ? " active" : "") + '"' + (section === s[0] ? ' aria-current="page"' : "") + ' onclick="go(' + q(s[0]) + ');return false">' + esc(s[1]) + "</a>";
  }).join("") + "</nav>";
}
var TAB_ICONS = { dashboard: "grid", campaigns: "send", leads: "users", inbox: "inbox", mailboxes: "mail", settings: "settings" };
function railExpanded() {
  // Labeled (expanded) by default on wide screens so icon + text always
  // identify the destination; an explicit toggle choice is remembered.
  // Narrow screens default to the icon rail (expanded overlays content).
  try {
    var saved = localStorage.getItem("warmbly_rail");
    if (saved === "1") return true;
    if (saved === "0") return false;
  } catch (e) {}
  return window.innerWidth > 768;
}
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
function isTypingTarget(e) {
  var t = e && e.target;
  if (!t) return false;
  var tag = String(t.tagName || "").toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || !!t.isContentEditable;
}
document.addEventListener("keydown", function (e) {
  if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "k") { e.preventDefault(); openPalette(); return; }
  if (e.key === "Escape") { closeForm(); return; }
  if (isTypingTarget(e) || !token) return;
  if (e.altKey && /^[1-6]$/.test(String(e.key))) {
    e.preventDefault();
    goTab(TABS[Number(e.key) - 1][0]);
    return;
  }
  if (e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); openHelp(); }
});
try { if (localStorage.getItem("warmbly_dark") === "1") document.body.classList.add("dark"); } catch (e) {}
function shell(content) {
  wsMenuOpen = false;
  var activeTab = tabForSection(section);
  var expanded = railExpanded();
  var nav = TABS.map(function (t) {
    return '<a href="#" class="nav-item' + (activeTab === t[0] ? " active" : "") + '" data-nav-icon="' + esc(TAB_ICONS[t[0]] || "grid") + '" title="' + esc(t[1]) + '" aria-label="' + esc(t[1]) + '"' + (activeTab === t[0] ? ' aria-current="page"' : "") + ' onclick="goTab(' + q(t[0]) + ');return false"><span class="nav-icon" aria-hidden="true">' + icon(TAB_ICONS[t[0]] || "grid", 20) + '</span><span class="nav-label">' + esc(t[1]) + "</span></a>";
  }).join("");
  var email = me ? (me.email || "") : "";
  var wsName = me ? (me.org_name || "My Workspace") : "My Workspace";
  var topbar = '<header class="topbar"><span class="ws-menu-wrap"><button class="ws-switch" id="ws-switch-btn" aria-haspopup="menu" aria-expanded="false" onclick="toggleWorkspaceMenu()" title="' + esc(wsName) + '">' + esc(wsName) + ' ' + icon("chevron-down", 16) + '</button><span id="ws-menu"></span></span>'
    + '<button class="btn-ghost btn-sm" onclick="openPalette()">' + icon("search", 16) + 'Search \u00B7 Ctrl K</button><span class="spacer"></span>'
    + '<span class="usage-pill" id="usage-pill">All features included</span>'
    + '<button class="btn-ghost btn-sm" onclick="openHelp()" aria-label="Help and keyboard shortcuts">' + icon("help", 16) + 'Help</button>'
    + '<button class="icon-btn" title="Notifications" aria-label="Notifications" onclick="go(' + q("settings") + ')">' + icon("bell", 20) + '</button>'
    + '<button class="icon-btn" title="Toggle dark mode" aria-label="Toggle dark mode" onclick="toggleDark()">' + icon("moon", 20) + '</button>'
    + '<button class="avatar-btn" title="' + esc(displayNameOf(me) || email) + '" aria-label="Your profile" onclick="go(' + q("settings-profile") + ')">' + avatarHtml(me) + "</button>"
    + '<button class="btn-ghost btn-sm" onclick="logout()">Sign out</button></header>';
  el("app").innerHTML = '<a class="skip-link" href="#main-content">Skip to main content</a><div class="layout"><aside class="sidebar' + (expanded ? " expanded" : "") + '"><div class="brand"><span class="flame" aria-hidden="true">' + icon("flame", 20) + '</span><span class="brand-name">Warmbly</span></div>' + nav
    + '<button class="rail-toggle" onclick="toggleRail()" aria-expanded="' + (expanded ? "true" : "false") + '" title="' + (expanded ? "Collapse navigation" : "Expand navigation") + '" aria-label="' + (expanded ? "Collapse navigation" : "Expand navigation") + '">' + icon(expanded ? "chevrons-left" : "chevrons-right", 18) + (expanded ? "<span>Collapse</span>" : "") + "</button>"
    + '<div class="side-foot"><div id="side-transport">' + transportSidebarHtml() + '</div><div id="side-presence">' + presenceHtml() + "</div>"
    + '<div style="margin-top:12px"><div class="strong">' + esc(displayNameOf(me) || email) + '</div>'
    + (me && me.name && String(me.name).toLowerCase() !== email.toLowerCase() ? '<div class="muted">' + esc(email) + "</div>" : "")
    + '<button class="btn-ghost btn-sm" style="margin-top:8px" onclick="logout()">Sign out</button></div></div></aside>'
    + '<main class="main" id="main-content" tabindex="-1">' + topbar
    + (activeTab === "settings"
      ? '<div class="settings-layout">' + settingsNavHtml() + '<div class="settings-body">' + content + "</div></div>"
      : subnavHtml() + content)
    + "</main></div>";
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
  myWorkspaces = [];
  wsMenuOpen = false;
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
function skeletonHtml() {
  var cards = "";
  for (var i = 0; i < 4; i++) {
    cards += '<div class="skeleton-card" aria-hidden="true"><div class="skeleton skeleton-line short"></div><div class="skeleton skeleton-line mid"></div><div class="skeleton skeleton-line"></div></div>';
  }
  return '<div role="status" aria-busy="true" aria-label="Loading"><span class="sr-only">Loading, please wait.</span>'
    + '<div class="skeleton skeleton-title" aria-hidden="true"></div><div class="grid">' + cards + "</div>"
    + '<div class="skeleton-card" aria-hidden="true"><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line mid"></div><div class="skeleton skeleton-line short"></div></div></div>';
}
function emptyState(title, desc, ctaLabel, ctaSection) {
  return '<div class="empty-state"><div class="empty-icon" aria-hidden="true">' + icon("inbox", 22) + '</div><h3>' + esc(title || "Nothing here yet") + "</h3>"
    + (desc ? "<p>" + esc(desc) + "</p>" : "")
    + (ctaLabel && ctaSection ? '<button class="btn" onclick="go(' + q(ctaSection) + ')">' + esc(ctaLabel) + "</button>" : "")
    + "</div>";
}
function loading(title) {
  suppressScrollRestore = true;
  shell(head(title, "Loading your workspace…") + skeletonHtml());
  suppressScrollRestore = false;
}
function failView(title, e) {
  shell(head(title, "Something needs attention") + '<div class="error" role="alert">' + esc(e.message || e) + '</div><div class="row"><button class="btn" onclick="render()">Try again</button><button class="btn-ghost" onclick="openHelp()">Open help</button></div>');
}
function table(headers, rows, empty) {
  if (!rows.length) {
    empty = empty || {};
    return emptyState(empty.title || "Nothing here yet", empty.desc || "When records are added, they will appear here.", empty.cta, empty.section);
  }
  return '<div class="table-wrap" tabindex="0" aria-label="Scrollable table"><table><thead><tr>' + headers.map(function (h) { return '<th scope="col">' + esc(h) + "</th>"; }).join("") + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
}
function statCard(label, value, note) {
  return '<div class="card" style="margin-bottom:0"><div class="stat-label">' + esc(label) + '</div><div class="stat-value">' + esc(value) + '</div><div class="stat-note">' + esc(note) + "</div></div>";
}
// ---------- Phase 2 shared list components ----------
// Used by Contacts, Campaigns and Inbox here, and by the Prospects, Unibox
// and Placement views registered from the p0 modules (their snippets load
// after this script, so these globals are available to them).
function pct(part, whole) {
  part = Number(part) || 0; whole = Number(whole) || 0;
  if (!whole) return "—";
  return (Math.round(part / whole * 1000) / 10) + "%";
}
function kpiCard(label, value, note, tone, onclick) {
  var inner = '<span class="kpi-icon ' + esc(tone || "") + '" aria-hidden="true">' + icon(kpiIconName(label), 20) + "</span>"
    + '<span><span class="kpi-label">' + esc(label) + '</span><div class="kpi-value">' + esc(value) + "</div>"
    + (note ? '<div class="kpi-note">' + esc(note) + "</div>" : "") + "</span>";
  if (onclick) return '<button type="button" class="kpi" onclick="' + onclick + '">' + inner + "</button>";
  return '<div class="kpi">' + inner + "</div>";
}
function kpiRow(cards) { return '<div class="kpi-row">' + cards.join("") + "</div>"; }
function searchBox(id, placeholder, value, oninput, clearFn) {
  return '<div class="search-wrap"><span class="search-icon" aria-hidden="true">' + icon("search", 18) + '</span>'
    + '<input id="' + esc(id) + '" type="search" placeholder="' + esc(placeholder) + '" value="' + esc(value || "") + '" oninput="' + oninput + '" aria-label="' + esc(placeholder) + '">'
    + '<button type="button" class="search-clear" title="Clear search" aria-label="Clear search" onclick="' + clearFn + '">' + icon("x", 14) + '</button>'
    + "</div>";
}
function filterChips(chips, clearAllFn) {
  if (!chips.length) return '<div class="filter-chips"></div>';
  return '<div class="filter-chips">' + chips.map(function (c) {
    return '<span class="filter-chip">' + esc(c.label)
      + '<button type="button" title="Remove filter" aria-label="Remove filter ' + esc(c.label) + '" onclick="' + c.clear + '">' + icon("x", 12) + '</button></span>';
  }).join("")
    + '<button type="button" class="clear-all" onclick="' + clearAllFn + '">Clear all</button></div>';
}
function emptyState(title, text, actionHtml) {
  return '<div class="empty-state"><span class="kpi-icon" aria-hidden="true">' + icon("inbox", 22) + "</span>"
    + "<h2>" + esc(title) + "</h2><p>" + esc(text) + "</p>" + (actionHtml || "") + "</div>";
}
function bulkBar(count, noun, actionsHtml, clearFn) {
  if (!count) return "";
  return '<div class="bulk-bar" role="region" aria-label="Bulk actions"><span class="strong">' + count + " " + esc(noun) + " selected</span>"
    + actionsHtml
    + '<span class="spacer"></span><button type="button" class="btn-ghost btn-sm" onclick="' + clearFn + '">Clear selection</button></div>';
}
function selectedIds(map) {
  return Object.keys(map || {}).filter(function (k) { return map[k]; });
}
function downloadCsv(filename, rows) {
  var csv = rows.map(function (row) {
    return row.map(function (cell) {
      var s = String(cell == null ? "" : cell);
      var needsQuote = s.indexOf(",") >= 0 || s.indexOf('"') >= 0 || s.indexOf(NL) >= 0;
      return needsQuote ? '"' + s.replace(/"/g, '""') + '"' : s;
    }).join(",");
  }).join(NL);
  var blob = new Blob([csv], { type: "text/csv" });
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function () { URL.revokeObjectURL(url); }, 500);
  toast("CSV downloaded.", "success");
}
function runBulk(ids, fn, doneMsg) {
  var ok = 0, failed = 0;
  var chain = Promise.resolve();
  ids.forEach(function (id) {
    chain = chain.then(function () {
      return Promise.resolve(fn(id)).then(function () { ok += 1; }).catch(function () { failed += 1; });
    });
  });
  return chain.then(function () {
    toast(doneMsg + " (" + ok + " done" + (failed ? ", " + failed + " failed" : "") + ").", failed ? "error" : "success");
    render();
  });
}
function closeForm() { el("modal-root").innerHTML = ""; }
function openModal(title, bodyHtml, wide) {
  el("modal-root").innerHTML = '<div class="modal-bg" onclick="if(event.target===this)closeForm()"><div class="modal' + (wide ? " modal-wide" : "") + '" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><div class="modal-head"><h2>' + esc(title) + '</h2><button class="icon-btn modal-close" onclick="closeForm()" aria-label="Close dialog">' + icon("x", 18) + '</button></div><div id="form-error"></div>' + bodyHtml + "</div></div>";
  setTimeout(function () {
    var first = document.querySelector(".modal input, .modal select, .modal textarea, .modal .modal-close");
    if (first) first.focus();
  }, 30);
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
  html += '<label for="f-' + esc(f.name) + '">' + esc(f.label) + "</label>";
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
  el("app").innerHTML = '<div class="login-wrap"><div class="login-card"><div class="brand"><span class="flame" aria-hidden="true">' + icon("flame", 20) + '</span>Warmbly</div>' + body + "</div></div>";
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


// ---------- Getting started + Help (PlusVibe parity Phase 4) ----------
// Five-step onboarding path (PRD section 9): connect account, warmup opt-in,
// import list, new campaign, launch. Completion is derived from the counts
// the dashboard already loads, so no extra request and no false zeros.
function gsDismissed() { try { return localStorage.getItem("warmbly_gs_dismissed") === "1"; } catch (e) { return false; } }
function dismissGettingStarted() {
  try { localStorage.setItem("warmbly_gs_dismissed", "1"); } catch (e) {}
  render();
}
function showGettingStarted() {
  try { localStorage.removeItem("warmbly_gs_dismissed"); } catch (e) {}
  closeForm();
  go("dashboard");
}
function gettingStartedSteps(counts, mailboxes, events) {
  counts = counts || {}; events = events || {};
  var boxes = Array.isArray(mailboxes) ? mailboxes : [];
  var warm = boxes.some(function (m) { return m && (m.warmup_enabled || m.pool_enrolled); })
    || Number(counts.warmup_tasks_today || 0) > 0;
  return [
    { done: boxes.length > 0 || Number(counts.mailboxes || 0) > 0, title: "Connect an email account", desc: "Add Gmail, Microsoft, or SMTP / IMAP and test the connection.", cta: "Connect account", section: "mailboxes" },
    { done: warm, title: "Turn on warmup", desc: "Enroll the mailbox in warmup so it builds a healthy sending history.", cta: "Open warmup", section: "warmup" },
    { done: Number(counts.contacts || 0) > 0 || Number(counts.lists || 0) > 0, title: "Import a prospect list", desc: "Bring in leads, then verify and enrich them before sending.", cta: "Import leads", section: "contacts" },
    { done: Number(counts.campaigns || 0) > 0, title: "Create a campaign", desc: "Write the sequence, add variants, and assign sender mailboxes.", cta: "New campaign", section: "campaigns" },
    { done: Number(counts.active_campaigns || 0) > 0 || Number(events.sent || 0) > 0, title: "Launch and watch replies", desc: "Start sending, then work replies in the inbox with labels and assignment.", cta: "Open inbox", section: "inbox" }
  ];
}
function gettingStartedHtml(counts, mailboxes, events) {
  if (gsDismissed()) return "";
  var steps = gettingStartedSteps(counts, mailboxes, events);
  var doneCount = steps.filter(function (s) { return s.done; }).length;
  var pct = Math.round(doneCount / steps.length * 100);
  var next = steps.filter(function (s) { return !s.done; })[0];
  var cards = steps.map(function (s, i) {
    return '<button class="gs-step' + (s.done ? " done" : "") + '" onclick="go(' + q(s.section) + ')" aria-label="Step ' + (i + 1) + ": " + esc(s.title) + (s.done ? " (done)" : "") + '">'
      + '<span class="gs-check" aria-hidden="true">' + (s.done ? icon("check", 14) : String(i + 1)) + '</span><span><strong>' + esc(s.title) + "</strong><span>" + esc(s.desc) + "</span>"
      + (s.done ? "" : '<span class="strong">' + esc(s.cta) + " " + icon("arrow-right", 14) + "</span>") + "</span></button>";
  }).join("");
  return '<section class="card gs-card" aria-label="Getting started checklist"><div class="gs-head"><div>'
    + '<h2>Getting started</h2><p class="sub">' + (next
      ? doneCount + " of " + steps.length + " steps done. Next: " + esc(next.title) + "."
      : "All " + steps.length + " steps are done. Your workspace is sending.") + "</p></div>"
    + '<button class="btn-ghost btn-sm" onclick="dismissGettingStarted()">Dismiss checklist</button></div>'
    + '<div class="gs-progress" role="progressbar" aria-label="Getting started progress" aria-valuemin="0" aria-valuemax="' + steps.length + '" aria-valuenow="' + doneCount + '"><div style="width:' + pct + '%"></div></div>'
    + '<div class="gs-steps">' + cards + "</div></section>";
}
var HELP_TOPICS = [
  ["Get started", "The five-step path from first mailbox to first replies.", "dashboard"],
  ["Connect accounts", "Gmail, Microsoft, SMTP / IMAP, provider settings, and connection tests.", "mailboxes"],
  ["Warmup", "Pools, the global warmup pool, ramp-up, and deliverability health.", "warmup"],
  ["Prospect lists and enrichment", "Import, verify, enrich, tag, and suppress leads.", "prospects"],
  ["Campaigns", "Sequences, variants, subsequences, schedules, and launch safety.", "campaigns"],
  ["Inbox", "Unified replies, AI labels, assignment, snooze, and the reply agent.", "unibox"],
  ["Deliverability", "Health scores, DNS, tracking domains, and placement tests.", "deliverability-pro"],
  ["API and integrations", "API keys, webhooks, connected apps, and integration setup.", "developer"]
];
function helpTopicsHtml() {
  return '<div class="help-grid">' + HELP_TOPICS.map(function (t) {
    return '<button class="help-topic" onclick="closeForm();go(' + q(t[2]) + ')"><strong>' + esc(t[0]) + "</strong><span>" + esc(t[1]) + "</span></button>";
  }).join("") + "</div>";
}
function shortcutsHtml() {
  var rows = [
    ["Ctrl K or Cmd K", "Search sections and jump anywhere"],
    ["Alt 1 to Alt 6", "Switch between Dashboard, Campaigns, Leads, Inbox, Mailboxes, and Settings"],
    ["?", "Open help and keyboard shortcuts"],
    ["Esc", "Close the open dialog or menu"],
    ["Tab and Shift Tab", "Move through controls; the focused control is outlined"]
  ];
  return '<ul class="shortcut-list">' + rows.map(function (r) {
    return "<li><span>" + esc(r[1]) + "</span><kbd>" + esc(r[0]) + "</kbd></li>";
  }).join("") + "</ul>";
}
function openHelp() {
  openModal("Help and keyboard shortcuts",
    '<p class="sub" style="margin-bottom:14px">Every section is open to your workspace. Pick a topic to jump straight to it.</p>'
    + helpTopicsHtml()
    + '<h3 style="margin:20px 0 8px">Keyboard shortcuts</h3>' + shortcutsHtml()
    + '<div class="row" style="margin-top:18px"><button class="btn" onclick="showGettingStarted()">Show getting-started checklist</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Close</button></div>', true);
}
function helpSectionHtml() {
  return '<section class="card" aria-label="Help and keyboard shortcuts"><div class="gs-head"><div><h2>Help and shortcuts</h2>'
    + '<p class="sub">Guides by topic, plus the keyboard shortcuts that work across Warmbly. Press ? anywhere to open this help.</p></div>'
    + '<button class="btn-ghost btn-sm" onclick="showGettingStarted()">Show checklist</button></div>'
    + '<div style="margin-top:14px">' + helpTopicsHtml() + "</div>"
    + '<h3 style="margin:20px 0 8px">Keyboard shortcuts</h3>' + shortcutsHtml() + "</section>";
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
      + gettingStartedHtml(counts, mailboxes, events)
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
      + '<div class="card"><h2>Sends, last 14 days</h2>' + ((events.sent || 0) > 0
        ? '<div class="chart" role="img" aria-label="Bar chart of sends over the last 14 days">' + chart + "</div>"
        : emptyState("No sends yet", "Once a campaign launches, daily send volume will chart here.", "Create a campaign", "campaigns")) + "</div>"
      + "<h2>Recent activity</h2>" + table(["Event", "Detail", "When"], activity,
        { title: "No activity yet", desc: "Mailbox connections, imports, launches, and replies will be recorded here.", cta: "Connect a mailbox", section: "mailboxes" })
      + helpSectionHtml());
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
window._campaignSearch = "";
window._campaignStatus = "";
window._campaignChecked = {};
window._campaignStats = {};
function campaignStatsFor(c) {
  return window._campaignStats[String(c.id)] || { sent: c.sent_count || 0, opens: 0, clicks: 0, replies: 0, bounces: 0 };
}
function filteredCampaigns() {
  var needle = window._campaignSearch.toLowerCase();
  return window._campaigns.filter(function (c) {
    if (window._campaignStatus && c.status !== window._campaignStatus) return false;
    if (!needle) return true;
    var hay = [c.name, c.status, c.timezone].join(" ").toLowerCase();
    return hay.indexOf(needle) >= 0;
  });
}
function campaignFunnel(stats, sentLabel) {
  var sent = Number(stats.sent) || 0;
  var rows = [
    ["Sent", sent, ""],
    ["Opened", Number(stats.opens) || 0, ""],
    ["Clicked", Number(stats.clicks) || 0, ""],
    ["Replied", Number(stats.replies) || 0, "green"],
    ["Bounced", Number(stats.bounces) || 0, "rose"]
  ];
  return '<div class="funnel">' + rows.map(function (r) {
    var width = sent ? Math.max(2, Math.round(r[1] / sent * 100)) : 0;
    return '<div class="funnel-row"><span class="strong">' + esc(r[0]) + '</span>'
      + '<span class="funnel-track"><span class="funnel-fill ' + r[2] + '" style="display:block;width:' + width + '%"></span></span>'
      + "<span>" + r[1] + ' <span class="muted">(' + (r[0] === "Sent" ? (sentLabel || "total") : pct(r[1], sent)) + ")</span></span></div>";
  }).join("") + "</div>";
}
function viewCampaigns() {
  loading("Campaigns");
  Promise.all([api("/api/campaigns"), api("/api/lists"), api("/api/mailboxes"), safe(api("/api/stats/campaigns"), [])]).then(function (r) {
    var campaigns = r[0] || [];
    window._campaigns = campaigns;
    window._lists = r[1] || [];
    window._mailboxes = r[2] || [];
    window._campaignStats = {};
    (r[3] || []).forEach(function (c) { if (c.stats) window._campaignStats[String(c.id)] = c.stats; });
    setLiveFromMailboxes(window._mailboxes);
    var totals = { sent: 0, opens: 0, clicks: 0, replies: 0, bounces: 0 };
    campaigns.forEach(function (c) {
      var s = campaignStatsFor(c);
      totals.sent += Number(s.sent) || 0;
      totals.opens += Number(s.opens) || 0;
      totals.clicks += Number(s.clicks) || 0;
      totals.replies += Number(s.replies) || 0;
      totals.bounces += Number(s.bounces) || 0;
    });
    var active = campaigns.filter(function (c) { return c.status === "active"; }).length;
    var scheduled = campaigns.reduce(function (n, c) { return n + (Number(c.scheduled_count) || 0); }, 0);
    var statuses = [];
    campaigns.forEach(function (c) { if (c.status && statuses.indexOf(c.status) < 0) statuses.push(c.status); });
    var statusOptions = '<option value="">All statuses</option>' + statuses.map(function (s) {
      return '<option value="' + esc(s) + '"' + (window._campaignStatus === s ? " selected" : "") + ">" + esc(s.replace(/_/g, " ")) + "</option>";
    }).join("");
    shell(head("Campaigns", "Multi-step sequences with per-mailbox caps, spacing, and sending windows.",
      '<button class="btn" onclick="newCampaign()">New campaign</button><button class="btn-ghost" onclick="aiSequencePicker()">Generate sequence with AI</button>')
      + kpiRow([
        kpiCard("Active campaigns", active, campaigns.length + " campaigns in total. Select to filter.", "", "setCampaignStatus('active')"),
        kpiCard("Emails sent", totals.sent, scheduled + " more scheduled", "blue"),
        kpiCard("Open rate", pct(totals.opens, totals.sent), totals.opens + " opens", "amber"),
        kpiCard("Reply rate", pct(totals.replies, totals.sent), totals.replies + " replies", "green"),
        kpiCard("Bounce rate", pct(totals.bounces, totals.sent), totals.bounces + " bounces", "rose")
      ])
      + '<div class="card"><h2>Campaign analytics summary</h2>'
      + '<p class="sub" style="margin-bottom:14px">Every campaign combined. Open a campaign analytics view for its own funnel.</p>'
      + (totals.sent ? campaignFunnel(totals) : '<p class="muted" style="margin:0">No sends yet. Launch a campaign and opens, clicks, replies and bounces will appear here.</p>')
      + "</div>"
      + '<div class="toolbar">' + searchBox("campaign-search", "Search campaigns", window._campaignSearch, "campaignSearchInput(this)", "clearCampaignSearch()")
      + '<select id="campaign-status" aria-label="Filter by status" onchange="setCampaignStatus(this.value)">' + statusOptions + "</select>"
      + '<span class="result-count" id="campaign-count"></span></div>'
      + '<div id="campaign-chips"></div><div id="campaign-bulk"></div><div id="campaign-results"></div>');
    paintCampaigns();
  }).catch(function (e) { failView("Campaigns", e); });
}
function campaignSearchInput(node) {
  window._campaignSearch = String(node.value || "").trim();
  paintCampaigns();
}
function clearCampaignSearch() {
  window._campaignSearch = "";
  var node = el("campaign-search");
  if (node) node.value = "";
  paintCampaigns();
}
function setCampaignStatus(value) {
  window._campaignStatus = value || "";
  var node = el("campaign-status");
  if (node) node.value = window._campaignStatus;
  paintCampaigns();
}
function clearCampaignFilters() {
  window._campaignSearch = "";
  window._campaignStatus = "";
  var search = el("campaign-search");
  if (search) search.value = "";
  var status = el("campaign-status");
  if (status) status.value = "";
  paintCampaigns();
}
function campaignToggle(id, box) {
  window._campaignChecked[id] = !!box.checked;
  paintCampaignBulk();
}
function campaignToggleAll(box) {
  filteredCampaigns().forEach(function (c) { window._campaignChecked[c.id] = !!box.checked; });
  paintCampaigns();
}
function clearCampaignSelection() {
  window._campaignChecked = {};
  paintCampaigns();
}
function paintCampaignBulk() {
  var node = el("campaign-bulk");
  if (!node) return;
  var ids = selectedIds(window._campaignChecked);
  node.innerHTML = bulkBar(ids.length, ids.length === 1 ? "campaign" : "campaigns",
    '<button class="btn-ghost btn-sm" onclick="bulkCampaignAction(' + q("pause") + ')">Pause</button>'
    + '<button class="btn-ghost btn-sm" onclick="bulkCampaignAction(' + q("resume") + ')">Resume</button>'
    + '<button class="btn-ghost btn-sm" onclick="exportCampaigns()">Export CSV</button>'
    + '<button class="btn-danger btn-sm" onclick="bulkDeleteCampaigns()">Delete</button>',
    "clearCampaignSelection()");
}
function paintCampaigns() {
  var results = el("campaign-results");
  if (!results) return;
  var campaigns = filteredCampaigns();
  var count = el("campaign-count");
  if (count) count.textContent = "Showing " + campaigns.length + " of " + window._campaigns.length + " campaigns";
  var chips = [];
  if (window._campaignSearch) chips.push({ label: "Search: " + window._campaignSearch, clear: "clearCampaignSearch()" });
  if (window._campaignStatus) chips.push({ label: "Status: " + window._campaignStatus.replace(/_/g, " "), clear: "setCampaignStatus('')" });
  el("campaign-chips").innerHTML = filterChips(chips, "clearCampaignFilters()");
  paintCampaignBulk();
  if (!window._campaigns.length) {
    results.innerHTML = emptyState("No campaigns yet", "Create your first campaign, add sequence steps, assign mailboxes, then launch when the sending window looks right.",
      '<button class="btn" onclick="newCampaign()">New campaign</button>');
    return;
  }
  if (!campaigns.length) {
    results.innerHTML = emptyState("No campaigns match", "No campaign matches the current search and filters. Clear them to see every campaign again.",
      '<button class="btn-ghost" onclick="clearCampaignFilters()">Clear filters</button>');
    return;
  }
  var allChecked = campaigns.every(function (c) { return window._campaignChecked[c.id]; });
  var rows = campaigns.map(function (c) {
    var s = campaignStatsFor(c);
    var windowText = (c.send_window_start || c.send_window_end)
      ? esc(c.send_window_start || "") + " to " + esc(c.send_window_end || "") + '<div class="muted">' + esc(c.timezone || "") + "</div>"
      : '<span class="muted">Any time</span>';
    var primary = "";
    if (c.status === "active") primary = '<button class="btn-ghost btn-sm" onclick="pauseCampaign(' + q(c.id) + ')">Pause</button>';
    else if (c.status === "paused") primary = '<button class="btn btn-sm" onclick="resumeCampaign(' + q(c.id) + ')">Resume</button>';
    else primary = '<button class="btn btn-sm" onclick="launchCampaign(' + q(c.id) + ')">Launch</button>';
    return '<tr><td class="check-cell"><input type="checkbox" aria-label="Select campaign ' + esc(c.name) + '"'
      + (window._campaignChecked[c.id] ? " checked" : "") + ' onchange="campaignToggle(' + q(c.id) + ',this)"></td>'
      + '<td><span class="strong">' + esc(c.name) + '</span><div class="muted">' + (c.step_count || 0) + " steps</div></td>"
      + "<td>" + statusBadge(c.status) + "</td>"
      + "<td>" + (s.sent || 0) + ' sent<div class="muted">' + (c.scheduled_count || 0) + " scheduled</div></td>"
      + "<td>" + pct(s.opens, s.sent) + '<div class="muted">' + (s.opens || 0) + " opens</div></td>"
      + "<td>" + pct(s.replies, s.sent) + '<div class="muted">' + (s.replies || 0) + " replies</div></td>"
      + "<td>" + pct(s.bounces, s.sent) + '<div class="muted">' + (s.bounces || 0) + " bounces</div></td>"
      + "<td>" + (c.daily_cap || 0) + '/day<div class="muted">' + (c.spacing_minutes || 0) + " min spacing</div></td>"
      + "<td>" + windowText + "</td>"
      + '<td><div class="row-tight">' + primary
      + '<button class="btn-ghost btn-sm" onclick="campaignAnalytics(' + q(c.id) + ')">Analytics</button>'
      + '<button class="btn-ghost btn-sm" onclick="addStep(' + q(c.id) + ')">Add step</button>'
      + '<button class="btn-ghost btn-sm" onclick="aiSequenceFor(' + q(c.id) + ')">Generate sequence with AI</button>'
      + '<button class="btn-ghost btn-sm" onclick="assignMailbox(' + q(c.id) + ')">Assign mailbox</button>'
      + '<button class="btn-ghost btn-sm" onclick="viewSteps(' + q(c.id) + ')">Steps</button>'
      + '<button class="btn-ghost btn-sm" onclick="viewSends(' + q(c.id) + ')">Sends</button>'
      + '<button class="btn-danger btn-sm" onclick="deleteCampaign(' + q(c.id) + ')">Delete</button>'
      + "</div></td></tr>";
  });
  results.innerHTML = '<div class="table-wrap"><table><thead><tr>'
    + '<th class="check-cell"><input type="checkbox" aria-label="Select all shown campaigns"' + (allChecked ? " checked" : "") + ' onchange="campaignToggleAll(this)"></th>'
    + "<th>Campaign</th><th>Status</th><th>Volume</th><th>Open rate</th><th>Reply rate</th><th>Bounce rate</th><th>Pacing</th><th>Sending window</th><th>Actions</th>"
    + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
}
function campaignAnalytics(id) {
  var c = window._campaigns.filter(function (x) { return String(x.id) === String(id); })[0];
  if (!c) return;
  var s = campaignStatsFor(c);
  Promise.all([safe(api("/api/campaigns/" + id + "/steps"), []), safe(api("/api/campaigns/" + id + "/sends"), [])]).then(function (r) {
    var steps = (r[0] || []).slice().sort(function (a, b) { return (a.step_order || 0) - (b.step_order || 0); });
    var sends = r[1] || [];
    var rows = steps.map(function (step, i) {
      var mine = sends.filter(function (x) { return String(x.step_id) === String(step.id); });
      var sent = mine.filter(function (x) { return String(x.status || "").indexOf("sent") >= 0; }).length;
      var queued = mine.filter(function (x) { return x.status === "queued" || x.status === "paused"; }).length;
      var stopped = mine.filter(function (x) { return x.status === "cancelled" || x.status === "bounced" || x.status === "failed"; }).length;
      return "<tr><td><span class=\\"strong\\">Step " + (i + 1) + '</span><div class="muted">' + esc(step.subject || "") + "</div></td>"
        + "<td>" + esc(stepWaitLabel(step, i)) + "</td><td>" + sent + "</td><td>" + queued + "</td><td>" + stopped + "</td></tr>";
    });
    showResult(c.name + " analytics",
      '<p class="sub" style="margin-bottom:14px">' + esc(String(c.status || "").replace(/_/g, " ")) + " \u00B7 " + steps.length + " steps \u00B7 "
      + (c.scheduled_count || 0) + " sends still scheduled</p>"
      + (s.sent ? campaignFunnel(s) : '<p class="muted">No sends recorded for this campaign yet.</p>')
      + '<h2 style="margin-top:20px">Step-level analytics</h2>'
      + (rows.length ? table(["Step", "Wait", "Sent", "Queued", "Stopped"], rows)
          : '<p class="muted">Add steps in the sequence builder to see per-step results here.</p>')
      + '<div class="row" style="margin-top:18px"><button class="btn-ghost" onclick="viewSends(' + q(c.id) + ')">View sends</button>'
      + '<button class="btn" onclick="viewSteps(' + q(c.id) + ')">Open sequence builder</button></div>');
  });
}

function bulkCampaignAction(action) {
  var ids = selectedIds(window._campaignChecked);
  var wanted = action === "pause" ? "active" : "paused";
  var targets = window._campaigns.filter(function (c) {
    return ids.indexOf(String(c.id)) >= 0 && c.status === wanted;
  }).map(function (c) { return c.id; });
  if (!targets.length) {
    toast(action === "pause" ? "None of the selected campaigns are active." : "None of the selected campaigns are paused.", "error");
    return;
  }
  window._campaignChecked = {};
  runBulk(targets, function (id) {
    return api("/api/campaigns/" + id + "/" + action, { method: "POST", body: {} });
  }, action === "pause" ? "Campaigns paused" : "Campaigns resumed");
}
function bulkDeleteCampaigns() {
  var ids = selectedIds(window._campaignChecked);
  if (!ids.length) return;
  confirmModal("Delete " + ids.length + (ids.length === 1 ? " campaign?" : " campaigns?"),
    "Their steps and scheduled sends will be removed. This cannot be undone.",
    "Delete " + ids.length + (ids.length === 1 ? " campaign" : " campaigns"), function () {
      window._campaignChecked = {};
      return runBulk(ids, function (id) {
        return api("/api/campaigns/" + id, { method: "DELETE" });
      }, "Campaigns deleted");
    });
}
function exportCampaigns() {
  var ids = selectedIds(window._campaignChecked);
  var rows = [["Campaign", "Status", "Steps", "Sent", "Scheduled", "Opens", "Clicks", "Replies", "Bounces", "Daily cap", "Spacing minutes", "Window start", "Window end", "Timezone"]];
  window._campaigns.filter(function (c) { return ids.indexOf(String(c.id)) >= 0; }).forEach(function (c) {
    var s = campaignStatsFor(c);
    rows.push([c.name, c.status, c.step_count || 0, s.sent || 0, c.scheduled_count || 0, s.opens || 0, s.clicks || 0,
      s.replies || 0, s.bounces || 0, c.daily_cap || 0, c.spacing_minutes || 0,
      c.send_window_start || "", c.send_window_end || "", c.timezone || ""]);
  });
  downloadCsv("campaigns.csv", rows);
}

function ncStepHtml(i) {
  return '<div class="card nc-step" style="margin-bottom:12px">' +
    '<div class="row"><span class="strong">Step ' + (i + 1) + (i === 0 ? " (first email)" : " (follow-up)") + '</span><span class="spacer"></span>' +
    (i === 0 ? "" : '<button class="btn-danger btn-sm" onclick="this.closest(\\'.nc-step\\').remove();ncRenumber()">Remove step</button>') + "</div>" +
    '<label>Subject</label><input class="nc-step-subject" type="text" placeholder="' + (i === 0 ? "Quick idea for {{company}}" : "Following up") + '">' +
    '<label>Body</label><textarea class="nc-step-body" rows="4" placeholder="Hi {{first_name}}, ..."></textarea>' +
    (i === 0 ? "" : '<label>Wait after previous step (days)</label><input class="nc-step-delay" type="number" min="0" value="3">') +
    "</div>";
}
function ncRenumber() {
  document.querySelectorAll(".nc-step").forEach(function (card, i) {
    var label = card.querySelector(".strong");
    if (label) label.textContent = "Step " + (i + 1) + (i === 0 ? " (first email)" : " (follow-up)");
  });
}
function ncAddStep() {
  var wrap = el("nc-steps");
  wrap.insertAdjacentHTML("beforeend", ncStepHtml(wrap.querySelectorAll(".nc-step").length));
}
function newCampaign() {
  var listOptions = window._lists.map(function (l) {
    return '<option value="' + esc(l.id) + '">' + esc(l.name + " (" + (l.contact_count || 0) + " contacts)") + "</option>";
  }).join("");
  var tzOptions = timezoneOptions().map(function (o) {
    return '<option value="' + esc(o[0]) + '"' + (o[0] === detectedTimezone() ? " selected" : "") + ">" + esc(o[1]) + "</option>";
  }).join("");
  openModal("New campaign",
    '<label>Campaign name</label><input id="nc-name" type="text" placeholder="Agency Growth Outreach">' +
    '<label>Contact list</label><select id="nc-list">' + listOptions + "</select>" +
    '<label>Daily cap per mailbox</label><input id="nc-cap" type="number" value="50">' +
    '<label>Spacing between sends (minutes)</label><input id="nc-spacing" type="number" value="10">' +
    '<label>Sending window starts</label><input id="nc-start" type="time" value="09:00">' +
    '<label>Sending window ends</label><input id="nc-end" type="time" value="17:00">' +
    '<label>Timezone</label><select id="nc-tz">' + tzOptions + "</select>" +
    '<h3 style="margin:18px 0 10px">Sequence steps</h3><div id="nc-steps">' + ncStepHtml(0) + ncStepHtml(1) + "</div>" +
    '<div class="row"><button class="btn-ghost" onclick="ncAddStep()">Add another step</button>' +
    '<span class="muted">Add as many steps as you want. There is no step limit.</span></div>' +
    '<div class="row" style="margin-top:18px"><button class="btn" onclick="ncSubmit()">Create campaign</button>' +
    '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function ncSubmit() {
  var steps = [];
  document.querySelectorAll(".nc-step").forEach(function (card, i) {
    var subject = card.querySelector(".nc-step-subject").value.trim();
    var body = card.querySelector(".nc-step-body").value.trim();
    var delayEl = card.querySelector(".nc-step-delay");
    if (subject && body) steps.push({ subject: subject, body: body,
      delay_days: i === 0 ? 0 : Math.max(0, Number(delayEl ? delayEl.value : 0) || 0), delay_minutes: 0 });
  });
  if (!val("nc-name")) { formError(new Error("Give the campaign a name.")); return; }
  if (!steps.length) { formError(new Error("Step 1 needs a subject and a body.")); return; }
  var payload = {
    name: val("nc-name"), list_id: val("nc-list"),
    daily_cap: Number(val("nc-cap")) || 50, spacing_minutes: Number(val("nc-spacing")) || 0,
    send_window_start: val("nc-start") || "09:00", send_window_end: val("nc-end") || "17:00",
    timezone: val("nc-tz"), mailbox_ids: window._mailboxes.slice(0, 2).map(function (m) { return m.id; })
  };
  api("/api/campaigns", { method: "POST", body: payload }).then(function (c) {
    var chain = Promise.resolve();
    steps.forEach(function (step) {
      chain = chain.then(function () {
        return api("/api/campaigns/" + c.id + "/steps", { method: "POST", body: step });
      });
    });
    return chain.then(function () { return c; });
  }).then(function () {
    toast("Campaign created with " + steps.length + (steps.length === 1 ? " step." : " steps.") +
      " Open Steps to edit the sequence or add more follow-ups.", "success");
    closeForm(); render();
  }).catch(formError);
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
  openModal("Add step " + ((window._builderSteps ? window._builderSteps.length : 0) + 1), body);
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
    .then(function () { toast("Step added.", "success"); viewSteps(id); })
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
// ---------- Sequence builder (multi-step follow-ups) ----------
// Steps persist through the campaign steps API: POST creates the next step,
// PATCH edits subject/body/delay/step_order, DELETE removes one. The send
// engine schedules each follow-up after the previous step sends, waiting
// that step's delay, and stops on reply, bounce, unsubscribe or suppression.
window._builderCampaignId = "";
window._builderSteps = [];
function stepWaitLabel(s, index) {
  if (index === 0) return "Sends at launch";
  var days = Number(s.delay_days) || 0;
  var minutes = Number(s.delay_minutes) || 0;
  if (minutes > 0 && days > 0) return "Waits " + days + (days === 1 ? " day" : " days") + " and " + minutes + " minutes after the previous step";
  if (minutes > 0) return "Waits " + minutes + (minutes === 1 ? " minute" : " minutes") + " after the previous step";
  if (days > 0) return "Waits " + days + (days === 1 ? " day" : " days") + " after the previous step";
  return "Sends right after the previous step";
}
function viewSteps(id) {
  window._builderCampaignId = id;
  Promise.all([
    api("/api/campaigns/" + id + "/steps"),
    safe(api("/api/campaigns/" + id + "/sends"), [])
  ]).then(function (r) {
    var steps = (r[0] || []).slice().sort(function (a, b) { return (a.step_order || 0) - (b.step_order || 0); });
    window._builderSteps = steps;
    var sends = r[1] || [];
    var campaign = window._campaigns.filter(function (c) { return String(c.id) === String(id); })[0];
    var cards = steps.map(function (s, i) {
      var mine = sends.filter(function (x) { return String(x.step_id) === String(s.id); });
      var sent = mine.filter(function (x) { return String(x.status || "").indexOf("sent") >= 0; }).length;
      var queued = mine.filter(function (x) { return x.status === "queued" || x.status === "paused"; }).length;
      var stopped = mine.filter(function (x) { return x.status === "cancelled" || x.status === "bounced" || x.status === "failed"; }).length;
      return '<div class="card"><div class="row"><span class="kpi-icon" aria-hidden="true">' + (i + 1) + "</span>"
        + '<span><span class="strong">Step ' + (i + 1) + (i === 0 ? " · first email" : " · follow-up") + "</span>"
        + '<div class="muted">' + esc(stepWaitLabel(s, i)) + "</div></span>"
        + '<span class="spacer"></span>'
        + '<button class="btn-ghost btn-sm" ' + (i === 0 ? "disabled" : "") + ' onclick="moveStep(' + q(id) + "," + i + ",-1)\\">Move up</button>"
        + '<button class="btn-ghost btn-sm" ' + (i === steps.length - 1 ? "disabled" : "") + ' onclick="moveStep(' + q(id) + "," + i + ",1)\\">Move down</button>"
        + '<button class="btn-danger btn-sm" onclick="deleteStep(' + q(id) + "," + q(s.id) + "," + (i + 1) + ')">Remove step</button></div>'
        + '<label>Subject</label><input id="builder-subject-' + i + '" type="text" value="' + esc(s.subject || "") + '">'
        + '<label>Body</label><textarea id="builder-body-' + i + '" rows="5">' + esc(s.body || "") + "</textarea>"
        + (i === 0
          ? '<p class="help">Step 1 sends when the campaign launches. Follow-up steps wait after the previous step and stop automatically when someone replies, bounces, unsubscribes, or is suppressed or blocked.</p>'
          : '<div class="row" style="align-items:flex-end"><span style="flex:1;min-width:150px"><label>Wait after previous step (days)</label>'
            + '<input id="builder-delay-days-' + i + '" type="number" min="0" value="' + esc(s.delay_days || 0) + '"></span>'
            + '<span style="flex:1;min-width:170px"><label>Extra wait (minutes, optional)</label>'
            + '<input id="builder-delay-minutes-' + i + '" type="number" min="0" value="' + esc(s.delay_minutes || 0) + '"></span></div>')
        + '<div class="row" style="margin-top:14px"><button class="btn btn-sm" onclick="saveStep(' + q(id) + "," + i + ')">Save step ' + (i + 1) + "</button>"
        + '<span class="muted">Step analytics: ' + sent + " sent · " + queued + " queued · " + stopped + " stopped</span></div></div>";
    }).join("");
    var analyticsRows = steps.map(function (s, i) {
      var mine = sends.filter(function (x) { return String(x.step_id) === String(s.id); });
      var sent = mine.filter(function (x) { return String(x.status || "").indexOf("sent") >= 0; }).length;
      var queued = mine.filter(function (x) { return x.status === "queued" || x.status === "paused"; }).length;
      var cancelled = mine.filter(function (x) { return x.status === "cancelled"; }).length;
      var bounced = mine.filter(function (x) { return x.status === "bounced" || x.status === "failed"; }).length;
      return "<tr><td><span class=\\"strong\\">Step " + (i + 1) + '</span><div class="muted">' + esc(s.subject || "") + "</div></td>"
        + "<td>" + esc(stepWaitLabel(s, i)) + "</td><td>" + sent + "</td><td>" + queued + "</td><td>" + cancelled + "</td><td>" + bounced + "</td></tr>";
    });
    openModal((campaign ? campaign.name + " · " : "") + "Sequence builder",
      '<p class="sub" style="margin-bottom:14px">Build a multi-step sequence: Step 1 sends at launch, then Step 2, Step 3 and beyond follow up after their wait. '
      + "Reorder, edit or remove steps here; changes save to the campaign immediately.</p>"
      + (cards || emptyState("No steps yet", "Add Step 1 to start the sequence, then add follow-up steps with a wait between each one.", ""))
      + '<div class="row" style="margin:16px 0"><button class="btn" onclick="addFollowUpStep(' + q(id) + ')">Add follow-up step</button>'
      + '<button class="btn-ghost" onclick="addStep(' + q(id) + ')">Add step with subject ideas</button>'
      + '<button class="btn-ghost" onclick="aiSequenceFor(' + q(id) + ')">Generate sequence with AI</button>'
      + '<button class="btn-ghost" onclick="ctSpintax(' + q(id) + ')">Spintax generator</button>'
      + '<button class="btn-ghost" onclick="ctSubsequences(' + q(id) + ')">Subsequences</button></div>'
      + "<h2>Step-level analytics</h2>"
      + (analyticsRows.length ? table(["Step", "Wait", "Sent", "Queued", "Cancelled", "Bounced or failed"], analyticsRows)
          : '<p class="muted">Analytics appear per step once the campaign starts sending.</p>')
      + '<div class="row" style="margin-top:18px"><button class="btn-ghost" onclick="closeForm();render()">Done</button></div>', true);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function saveStep(campaignId, index) {
  var step = window._builderSteps[index];
  if (!step) return;
  var subject = val("builder-subject-" + index);
  var body = val("builder-body-" + index);
  if (!subject || !body) { formError(new Error("Step " + (index + 1) + " needs a subject and a body.")); return; }
  var payload = { subject: subject, body: body };
  if (index > 0) {
    payload.delay_days = Math.max(0, Number(val("builder-delay-days-" + index) || 0));
    payload.delay_minutes = Math.max(0, Number(val("builder-delay-minutes-" + index) || 0));
  }
  api("/api/campaigns/" + campaignId + "/steps/" + step.id, { method: "PATCH", body: payload })
    .then(function () {
      toast("Step " + (index + 1) + " saved.", "success");
      viewSteps(campaignId);
    }).catch(formError);
}
function addFollowUpStep(campaignId) {
  var next = window._builderSteps.length + 1;
  api("/api/campaigns/" + campaignId + "/steps", {
    method: "POST",
    body: {
      subject: next === 1 ? "Quick idea for {{company}}" : "Following up",
      body: next === 1 ? "Hi {{first_name}}, quick idea for {{company}}." : "Hi {{first_name}}, floating this back to the top of your inbox.",
      delay_days: next === 1 ? 0 : 3,
      delay_minutes: 0
    }
  }).then(function () {
    toast("Step " + next + " added. Edit its subject, body and wait, then save.", "success");
    viewSteps(campaignId);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function moveStep(campaignId, index, direction) {
  var steps = window._builderSteps.slice();
  var target = index + direction;
  if (target < 0 || target >= steps.length) return;
  var moved = steps.splice(index, 1)[0];
  steps.splice(target, 0, moved);
  // Renumber every step so order stays 1..N even after past deletions.
  var chain = Promise.resolve();
  steps.forEach(function (s, i) {
    if ((s.step_order || 0) === i + 1) return;
    chain = chain.then(function () {
      return api("/api/campaigns/" + campaignId + "/steps/" + s.id, { method: "PATCH", body: { step_order: i + 1 } });
    });
  });
  chain.then(function () {
    toast("Step moved to position " + (target + 1) + ".", "success");
    viewSteps(campaignId);
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteStep(campaignId, stepId, stepNumber) {
  confirmModal("Remove step " + (stepNumber || "") + "?",
    "This step will be removed from the sequence. Later steps keep their waits and move up one position.",
    "Remove step", function () {
      return api("/api/campaigns/" + campaignId + "/steps/" + stepId, { method: "DELETE" }).then(function () {
        // Renumber the survivors so the sequence has no gaps.
        var rest = window._builderSteps.filter(function (s) { return String(s.id) !== String(stepId); });
        var chain = Promise.resolve();
        rest.forEach(function (s, i) {
          if ((s.step_order || 0) === i + 1) return;
          chain = chain.then(function () {
            return api("/api/campaigns/" + campaignId + "/steps/" + s.id, { method: "PATCH", body: { step_order: i + 1 } });
          });
        });
        return chain;
      }).then(function () {
        toast("Step removed.", "success");
        viewSteps(campaignId);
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
window._contacts = [];
window._suppressions = [];
window._contactSearch = "";
window._contactStatus = "";
window._contactChecked = {};
function contactName(c) {
  return ((c.first_name || "") + " " + (c.last_name || "")).trim() || c.email || "Contact";
}
function filteredContacts() {
  var needle = window._contactSearch.toLowerCase();
  return window._contacts.filter(function (c) {
    if (window._contactStatus && c.status !== window._contactStatus) return false;
    if (!needle) return true;
    var hay = [c.first_name, c.last_name, c.email, c.company, c.title, c.status].join(" ").toLowerCase();
    return hay.indexOf(needle) >= 0;
  });
}
function viewContacts() {
  loading("Contacts");
  Promise.all([api("/api/contacts?limit=300"), api("/api/lists"), api("/api/suppressions")]).then(function (r) {
    var contacts = r[0] || [];
    var lists = r[1] || [];
    var suppressions = r[2] || [];
    window._contacts = contacts;
    window._lists = lists;
    window._suppressions = suppressions;
    var active = contacts.filter(function (c) { return c.status === "active"; }).length;
    var companies = {};
    contacts.forEach(function (c) { if (c.company) companies[String(c.company).toLowerCase()] = true; });
    var inLists = lists.reduce(function (n, l) { return n + (Number(l.contact_count) || 0); }, 0);
    var statuses = [];
    contacts.forEach(function (c) { if (c.status && statuses.indexOf(c.status) < 0) statuses.push(c.status); });
    var statusOptions = '<option value="">All statuses</option>' + statuses.map(function (s) {
      return '<option value="' + esc(s) + '"' + (window._contactStatus === s ? " selected" : "") + ">" + esc(s.replace(/_/g, " ")) + "</option>";
    }).join("");
    var listRows = lists.map(function (l) {
      return '<tr><td><span class="strong">' + esc(l.name) + '</span><div class="muted">' + esc(l.description || "") + "</div></td>"
        + "<td>" + (l.contact_count || 0) + " contacts</td>"
        + '<td class="muted">' + fmtDate(l.created_at) + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="viewListContacts(' + q(l.id) + ')">View contacts</button>'
        + '<button class="btn-ghost btn-sm" onclick="renameList(' + q(l.id) + ')">Rename</button>'
        + '<button class="btn-ghost btn-sm" onclick="exportList(' + q(l.id) + ')">Export CSV</button>'
        + '<button class="btn-danger btn-sm" onclick="deleteList(' + q(l.id) + ')">Delete</button></div></td></tr>';
    });
    var supRows = suppressions.map(function (s) {
      return "<tr><td>" + esc(s.email) + "</td><td>" + badge(s.reason || "manual", "badge-gray") + '</td><td class="muted">' + fmtDate(s.created_at) + "</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="deleteSuppression(' + q(s.id) + ')">Remove</button></td></tr>';
    });
    shell(head("Contacts", "Everyone you reach out to, organized into lists.",
      '<button class="btn" onclick="go(' + q("lead-import") + ')">Import CSV / XLSX</button><button class="btn-ghost" onclick="importContacts()">Import contacts</button><button class="btn-ghost" onclick="newContact()">Add contact</button><button class="btn-ghost" onclick="newList()">New list</button><button class="btn-ghost" onclick="go(' + q("suppression-lists") + ')">Suppression Lists</button><button class="btn-ghost" onclick="newSuppression()">Suppress email</button>')
      + kpiRow([
        kpiCard("Total contacts", contacts.length, contacts.length >= 300 ? "Showing the first 300 contacts" : "Across every list", ""),
        kpiCard("Active contacts", active, pct(active, contacts.length) + " of contacts. Select to filter.", "green", "setContactStatus('active')"),
        kpiCard("Lists", lists.length, inLists + " list memberships", "blue"),
        kpiCard("Companies", Object.keys(companies).length, "Distinct companies represented", "amber"),
        kpiCard("Suppressed", suppressions.length, "Never enrolled in a campaign", "rose")
      ])
      + '<div class="toolbar">' + searchBox("contact-search", "Search name, email, company or title", window._contactSearch, "contactSearchInput(this)", "clearContactSearch()")
      + '<select id="contact-status" aria-label="Filter by status" onchange="setContactStatus(this.value)">' + statusOptions + "</select>"
      + '<span class="result-count" id="contact-count"></span></div>'
      + '<div id="contact-chips"></div><div id="contact-bulk"></div><div id="contact-results"></div>'
      + '<h2 class="section-title">Lists</h2>'
      + (listRows.length ? table(["List", "Size", "Created", "Actions"], listRows)
        : emptyState("No lists yet", "Group contacts into a list to target a campaign or push prospects into one place.",
            '<button class="btn" onclick="newList()">New list</button>'))
      + '<h2 class="section-title">Suppressions</h2><p class="sub" style="margin-bottom:12px">Suppressed addresses are never enrolled in a campaign.</p>'
      + (supRows.length ? table(["Email", "Reason", "Added", "Actions"], supRows)
        : emptyState("No suppressed addresses", "Unsubscribes, bounces and manual suppressions will be listed here so they are never contacted again.",
            '<button class="btn-ghost" onclick="newSuppression()">Suppress email</button>')));
    paintContacts();
  }).catch(function (e) { failView("Contacts", e); });
}
function contactSearchInput(node) {
  window._contactSearch = String(node.value || "").trim();
  paintContacts();
}
function clearContactSearch() {
  window._contactSearch = "";
  var node = el("contact-search");
  if (node) node.value = "";
  paintContacts();
}
function setContactStatus(value) {
  window._contactStatus = value || "";
  var node = el("contact-status");
  if (node) node.value = window._contactStatus;
  paintContacts();
}
function clearContactFilters() {
  window._contactSearch = "";
  window._contactStatus = "";
  var search = el("contact-search");
  if (search) search.value = "";
  var status = el("contact-status");
  if (status) status.value = "";
  paintContacts();
}
function contactToggle(id, box) {
  window._contactChecked[id] = !!box.checked;
  paintContactBulk();
}
function contactToggleAll(box) {
  filteredContacts().forEach(function (c) { window._contactChecked[c.id] = !!box.checked; });
  paintContacts();
}
function clearContactSelection() {
  window._contactChecked = {};
  paintContacts();
}
function paintContactBulk() {
  var node = el("contact-bulk");
  if (!node) return;
  var ids = selectedIds(window._contactChecked);
  node.innerHTML = bulkBar(ids.length, ids.length === 1 ? "contact" : "contacts",
    '<button class="btn-ghost btn-sm" onclick="bulkAddContactsToList()">Add to list</button>'
    + '<button class="btn-ghost btn-sm" onclick="exportContacts()">Export CSV</button>'
    + '<button class="btn-ghost btn-sm" onclick="bulkSuppressContacts()">Suppress</button>'
    + '<button class="btn-danger btn-sm" onclick="bulkDeleteContacts()">Delete</button>',
    "clearContactSelection()");
}
function paintContacts() {
  var results = el("contact-results");
  if (!results) return;
  var contacts = filteredContacts();
  var count = el("contact-count");
  if (count) count.textContent = "Showing " + contacts.length + " of " + window._contacts.length + " contacts";
  var chips = [];
  if (window._contactSearch) chips.push({ label: "Search: " + window._contactSearch, clear: "clearContactSearch()" });
  if (window._contactStatus) chips.push({ label: "Status: " + window._contactStatus.replace(/_/g, " "), clear: "setContactStatus('')" });
  el("contact-chips").innerHTML = filterChips(chips, "clearContactFilters()");
  paintContactBulk();
  if (!window._contacts.length) {
    results.innerHTML = emptyState("No contacts yet", "Import a CSV of prospects or add a contact by hand. Suppressed addresses are skipped automatically on import.",
      '<button class="btn" onclick="importContacts()">Import contacts</button> <button class="btn-ghost" onclick="newContact()">Add contact</button>');
    return;
  }
  if (!contacts.length) {
    results.innerHTML = emptyState("No contacts match", "No contact matches the current search and filters. Clear them to see everyone again.",
      '<button class="btn-ghost" onclick="clearContactFilters()">Clear filters</button>');
    return;
  }
  var allChecked = contacts.every(function (c) { return window._contactChecked[c.id]; });
  var rows = contacts.map(function (c) {
    return '<tr><td class="check-cell"><input type="checkbox" aria-label="Select contact ' + esc(c.email) + '"'
      + (window._contactChecked[c.id] ? " checked" : "") + ' onchange="contactToggle(' + q(c.id) + ',this)"></td>'
      + '<td><span class="strong">' + esc(contactName(c)) + "</span>"
      + (contactName(c) !== c.email ? '<div class="muted">' + esc(c.email) + "</div>" : "") + "</td>"
      + "<td>" + esc(c.company || "—") + '<div class="muted">' + esc(c.title || "") + "</div></td>"
      + "<td>" + statusBadge(c.status) + "</td>"
      + '<td class="muted">' + fmtDate(c.created_at) + "</td>"
      + '<td><button class="btn-danger btn-sm" onclick="deleteContact(' + q(c.id) + ')">Delete</button></td></tr>';
  });
  results.innerHTML = '<div class="table-wrap"><table><thead><tr>'
    + '<th class="check-cell"><input type="checkbox" aria-label="Select all shown contacts"' + (allChecked ? " checked" : "") + ' onchange="contactToggleAll(this)"></th>'
    + "<th>Contact</th><th>Company</th><th>Status</th><th>Added</th><th>Actions</th>"
    + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
}
function bulkAddContactsToList() {
  var ids = selectedIds(window._contactChecked);
  if (!ids.length) return;
  if (!window._lists.length) { toast("Create a list first, then add contacts to it.", "error"); return; }
  openForm("Add " + ids.length + (ids.length === 1 ? " contact" : " contacts") + " to a list", [
    { name: "list_id", label: "List", type: "select", options: window._lists.map(function (l) { return [l.id, l.name + " (" + (l.contact_count || 0) + " contacts)"]; }) }
  ], function (d) {
    return api("/api/lists/" + d.list_id + "/contacts", { method: "POST", body: { contact_ids: ids } }).then(function () {
      window._contactChecked = {};
      toast(ids.length + (ids.length === 1 ? " contact" : " contacts") + " added to the list.", "success");
    });
  }, "Add to list");
}
function bulkSuppressContacts() {
  var ids = selectedIds(window._contactChecked);
  var targets = window._contacts.filter(function (c) { return ids.indexOf(String(c.id)) >= 0; });
  if (!targets.length) return;
  confirmModal("Suppress " + targets.length + (targets.length === 1 ? " address?" : " addresses?"),
    "Suppressed addresses are never enrolled in a campaign. The contacts stay in your workspace.",
    "Suppress " + targets.length + (targets.length === 1 ? " address" : " addresses"), function () {
      window._contactChecked = {};
      return runBulk(targets.map(function (c) { return c.email; }), function (email) {
        return api("/api/suppressions", { method: "POST", body: { email: email, reason: "manual" } });
      }, "Addresses suppressed");
    });
}
function bulkDeleteContacts() {
  var ids = selectedIds(window._contactChecked);
  if (!ids.length) return;
  confirmModal("Delete " + ids.length + (ids.length === 1 ? " contact?" : " contacts?"),
    "They will be removed from your workspace and from every list. This cannot be undone.",
    "Delete " + ids.length + (ids.length === 1 ? " contact" : " contacts"), function () {
      window._contactChecked = {};
      return runBulk(ids, function (id) {
        return api("/api/contacts/" + id, { method: "DELETE" });
      }, "Contacts deleted");
    });
}
function exportContacts() {
  var ids = selectedIds(window._contactChecked);
  var rows = [["Email", "First name", "Last name", "Company", "Title", "Status"]];
  window._contacts.filter(function (c) { return ids.indexOf(String(c.id)) >= 0; }).forEach(function (c) {
    rows.push([c.email, c.first_name || "", c.last_name || "", c.company || "", c.title || "", c.status || ""]);
  });
  downloadCsv("contacts.csv", rows);
}
function renameList(id) {
  var list = window._lists.filter(function (l) { return String(l.id) === String(id); })[0];
  openForm("Rename list", [
    { name: "name", label: "List name", value: list ? list.name : "" },
    { name: "description", label: "Description", value: list ? (list.description || "") : "" }
  ], function (d) {
    return api("/api/lists/" + id, { method: "PATCH", body: d }).then(function () { toast("List updated.", "success"); });
  }, "Save list");
}
function exportList(id) {
  var list = window._lists.filter(function (l) { return String(l.id) === String(id); })[0];
  api("/api/lists/" + id + "/contacts").then(function (contacts) {
    var rows = [["Email", "First name", "Last name", "Company", "Title", "Status"]];
    (contacts || []).forEach(function (c) {
      rows.push([c.email, c.first_name || "", c.last_name || "", c.company || "", c.title || "", c.status || ""]);
    });
    downloadCsv(((list && list.name) || "list").replace(/[^a-z0-9]+/gi, "-").toLowerCase() + ".csv", rows);
  }).catch(function (e) { toast(e.message || e, "error"); });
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
      var contactName = ((c.first_name || "") + " " + (c.last_name || "")).trim();
      return '<tr><td><span class="strong">' + esc(contactName || c.email) + "</span>"
        + (contactName ? '<div class="muted">' + esc(c.email) + "</div>" : "") + "</td><td>" + esc(c.company || "—") + "</td></tr>";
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
function acctState() {
  if (!window._acct) {
    window._acct = { all: [], rules: [], triggers: [], campaigns: [], q: "",
      warmup: [], status: [], providers: [], tags: [], kpi: "", page: 1,
      pageSize: 50, sort: "default", sortDir: 1, selected: {}, mode: "accounts",
      highlight: "", loaded: false };
  }
  return window._acct;
}
function acctNormalize(m) {
  m = m || {};
  m.tags = Array.isArray(m.tags) ? m.tags : [];
  m.campaigns = Array.isArray(m.campaigns) ? m.campaigns : [];
  m.series = Array.isArray(m.series) ? m.series : [];
  m.esp_breakdown_7d = Array.isArray(m.esp_breakdown_7d) ? m.esp_breakdown_7d : [];
  m.settings = m.settings || {};
  m.dns = m.dns || { spf: null, dkim: null, dmarc: null, mx: null, status: "unknown", checked_at: null };
  m.domain = m.domain || String(m.email || "").split("@")[1] || "";
  m.state = m.state || "ok";
  m.error_reasons = m.error_reasons || [];
  m.alert_reasons = m.alert_reasons || [];
  return m;
}
function acctById(id) {
  var list = acctState().all;
  for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}
function providerKey(m) {
  var p = String((m && m.provider) || "").toLowerCase();
  var t = String((m && m.transport) || "").toLowerCase();
  if (p === "gmail" || p === "google" || t === "gmail_api") return "google";
  if (p === "microsoft" || p === "outlook" || t === "microsoft_graph") return "microsoft";
  if (p === "zoho") return "zoho";
  if (p === "smtp" || t === "smtp_imap") return "smtp";
  return "other";
}
function providerLabel(key) {
  return { google: "Google / Gmail", microsoft: "Microsoft / Outlook", zoho: "Zoho",
    smtp: "SMTP / IMAP", other: "Other provider" }[key] || key;
}
function providerChip(m) {
  var key = providerKey(m);
  var initial = { google: "G", microsoft: "M", zoho: "Z", smtp: icon("mail", 16), other: icon("mail", 16) }[key];
  return '<span class="provider-chip provider-' + key + '" title="' + esc(providerLabel(key)) + '">' + initial + "</span>";
}
function pctText(v) {
  if (v == null || isNaN(Number(v))) return '<span class="metric-none" title="No data yet for this window">—</span>';
  return esc(Number(v).toFixed(1).replace(/\.0$/, "")) + "%";
}
function metricHtml(v, goodAt, warnAt, invert) {
  if (v == null || isNaN(Number(v))) return pctText(v);
  var n = Number(v);
  var cls = invert
    ? (n <= goodAt ? "metric-good" : n <= warnAt ? "metric-warn" : "metric-bad")
    : (n >= goodAt ? "metric-good" : n >= warnAt ? "metric-warn" : "metric-bad");
  return '<span class="metric ' + cls + '">' + pctText(n) + "</span>";
}
function acctStatusLabel(m) {
  if (m.status === "connected") return "Active";
  if (m.status === "paused") return "Paused";
  if (m.status === "disconnected") return "Disconnected";
  if (m.status === "quarantined") return "Quarantined";
  return String(m.status || "Unknown").replace(/_/g, " ");
}
function acctDomains() {
  var seen = {}, out = [];
  acctState().all.forEach(function (m) {
    if (m.domain && !seen[m.domain]) { seen[m.domain] = 1; out.push(m.domain); }
  });
  return out.sort();
}
function acctFiltered() {
  var s = acctState();
  var q = s.q.trim().toLowerCase();
  var rows = s.all.filter(function (m) {
    if (s.kpi === "warmup" && !m.warmup_enabled) return false;
    if (s.kpi === "error" && m.state !== "error") return false;
    if (s.kpi === "alert" && m.state !== "alert") return false;
    if (s.warmup.length && s.warmup.indexOf(m.warmup_enabled ? "on" : "off") < 0) return false;
    if (s.status.length) {
      var keys = [m.status, m.state];
      if (m.status === "connected") keys.push("active");
      if (!s.status.some(function (v) { return keys.indexOf(v) >= 0; })) return false;
    }
    if (s.providers.length && s.providers.indexOf(providerKey(m)) < 0) return false;
    if (s.tags.length && !s.tags.some(function (t) { return m.tags.indexOf(t) >= 0; })) return false;
    if (q) {
      var hay = [m.email, m.display_name, m.domain, providerLabel(providerKey(m)), m.provider]
        .concat(m.tags).concat(m.campaigns.map(function (c) { return c.name; }))
        .join(" ").toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  });
  var rank = { error: 0, alert: 1, ok: 2 };
  rows.sort(function (a, b) {
    if (s.sort === "default") {
      var d = (rank[a.state] || 2) - (rank[b.state] || 2);
      if (d) return d;
      return String(a.email).localeCompare(String(b.email));
    }
    var va, vb;
    if (s.sort === "email") { va = a.email; vb = b.email; }
    else if (s.sort === "status") { va = acctStatusLabel(a); vb = acctStatusLabel(b); }
    else if (s.sort === "campaign_sent") { va = a.campaign_sent_today || 0; vb = b.campaign_sent_today || 0; }
    else if (s.sort === "warmup_sent") { va = a.warmup_sent_today || 0; vb = b.warmup_sent_today || 0; }
    else if (s.sort === "deliverability") { va = a.deliverability_7d; vb = b.deliverability_7d; }
    else if (s.sort === "reply") { va = a.reply_rate_7d; vb = b.reply_rate_7d; }
    else if (s.sort === "bounce") { va = a.bounce_rate_7d; vb = b.bounce_rate_7d; }
    else if (s.sort === "health") { va = a.health_score; vb = b.health_score; }
    else { va = a.email; vb = b.email; }
    if (va == null && vb == null) return String(a.email).localeCompare(String(b.email));
    if (va == null) return 1;
    if (vb == null) return -1;
    var cmp = typeof va === "string" ? String(va).localeCompare(String(vb)) : va - vb;
    return cmp * s.sortDir;
  });
  return rows;
}
function acctSelectedIds() {
  var s = acctState();
  return Object.keys(s.selected).filter(function (id) { return s.selected[id] && acctById(id); });
}
function viewMailboxes() {
  var s = acctState();
  s.mode = window._acctPendingMode || "accounts";
  window._acctPendingMode = "";
  shell(head("Email Accounts", "Sender inboxes, warmup health, DNS and limits in one place.",
    acctHeadActions())
    + '<div id="acct-notice"></div><div id="acct-kpis">'
    + '<div class="kpi-row"><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div></div></div>'
    + '<div id="acct-main"><div class="card"><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><div class="skeleton skeleton-row"></div><p class="muted">Loading your email accounts…</p></div></div>');
  refreshAccounts().catch(function (e) { failView("Email Accounts", e); });
}
function acctHeadActions() {
  return '<div class="acct-head-actions">'
    + '<button class="btn-ghost" onclick="openProvidersTags()">Sender Providers &amp; Tags ' + icon("chevron-down", 16) + '</button>'
    + '<button class="btn-gradient" onclick="acctShowAutomation()">Automation</button>'
    + '<button class="btn-ghost" onclick="go(' + q("provisioning") + ')">Buy DFY Inboxes</button>'
    + '<button class="btn" onclick="providerPicker()">' + icon("plus", 16) + 'Add New Account</button></div>';
}
function refreshAccounts() {
  return Promise.all([
    api("/api/mailboxes?view=accounts").catch(function () {
      return api("/api/mailboxes").then(function (list) { return { accounts: list || [] }; });
    }),
    safe(api("/api/campaigns"), [])
  ]).then(function (r) {
    var payload = r[0] || {};
    var accounts = Array.isArray(payload) ? payload : (payload.accounts || []);
    var s = acctState();
    s.all = accounts.map(acctNormalize);
    s.rules = payload.rules || s.rules || [];
    s.triggers = payload.triggers || [];
    s.campaigns = r[1] || [];
    s.loaded = true;
    window._mailboxes = s.all;
    setLiveFromMailboxes(s.all);
    renderAcctShell();
    return s;
  });
}
function renderAcctShell() {
  var s = acctState();
  var notice = el("acct-notice");
  if (notice) {
    notice.innerHTML = hasLiveMailbox
      ? '<div class="notice notice-green"><strong>Live transport is on.</strong> Connected mailboxes send for real and sync replies, bounces, and warmup mail back into Warmbly. Credentials are encrypted at rest and never shown again.</div>'
      : '<div class="notice notice-amber"><strong>Connect a mailbox to enable live sending.</strong> Add Google, Microsoft, Zoho, or SMTP / IMAP accounts. Credentials are encrypted at rest and never shown again.</div>';
  }
  renderAcctKpis();
  var main = el("acct-main");
  if (!main) return;
  if (s.mode === "automation") { main.innerHTML = automationHtml(); return; }
  main.innerHTML = acctToolbarHtml() + '<div id="acct-bulk-region"></div>';
  updateAcctRegions();
}
function renderAcctKpis() {
  var s = acctState();
  var box = el("acct-kpis");
  if (!box) return;
  var domains = acctDomains();
  var warmup = s.all.filter(function (m) { return m.warmup_enabled; }).length;
  var errors = s.all.filter(function (m) { return m.state === "error"; }).length;
  var alerts = s.all.filter(function (m) { return m.state === "alert"; }).length;
  box.innerHTML = '<div class="kpi-row">'
    + '<button class="kpi kpi-btn" onclick="acctKpiFilter(' + q("") + ')"><div class="kpi-label">Total Accounts</div><div class="kpi-value">' + s.all.length + '</div><div class="kpi-note">Sender inboxes in this workspace</div></button>'
    + '<div class="kpi"><div class="kpi-label">Total Domains <button class="icon-action" style="width:26px;height:26px;font-size:12px;vertical-align:middle" title="Copy all domains" aria-label="Copy all domains" onclick="copyAllDomains()">' + icon("copy", 14) + '</button></div><div class="kpi-value">' + domains.length + '</div><div class="kpi-note">' + esc(domains.slice(0, 3).join(", ") || "No domains yet") + (domains.length > 3 ? " and " + (domains.length - 3) + " more" : "") + "</div></div>"
    + '<button class="kpi kpi-btn kpi-warmup" onclick="acctKpiFilter(' + q("warmup") + ')"><div class="kpi-label">Warmup</div><div class="kpi-value">' + warmup + '</div><div class="kpi-note">Accounts with warmup switched on</div></button>'
    + '<button class="kpi kpi-btn kpi-error" onclick="acctKpiFilter(' + q("error") + ')"><div class="kpi-label">Error</div><div class="kpi-value">' + errors + '</div><div class="kpi-note">Disconnected, quarantined, or failing tests</div></button>'
    + '<button class="kpi kpi-btn kpi-alert" onclick="acctKpiFilter(' + q("alert") + ')"><div class="kpi-label">Alert</div><div class="kpi-value">' + alerts + '</div><div class="kpi-note">Health, DNS, bounce, or deliverability warnings</div></button>'
    + "</div>"
    + '<div class="row" style="justify-content:flex-end;margin:-6px 0 14px"><button class="btn-ghost btn-sm" onclick="openDetailedStats()">See Detailed Analytics</button></div>';
}
function copyAllDomains() {
  var domains = acctDomains();
  if (!domains.length) { toast("No domains to copy yet.", "error"); return; }
  copyText(domains.join(NL), domains.length + (domains.length === 1 ? " domain" : " domains") + " copied to clipboard.");
}
function acctKpiFilter(kind) {
  var s = acctState();
  s.kpi = s.kpi === kind ? "" : kind;
  s.page = 1;
  if (s.mode !== "accounts") { s.mode = "accounts"; renderAcctShell(); return; }
  updateAcctRegions();
}
function acctProviderCounts() {
  var counts = {};
  acctState().all.forEach(function (m) { var k = providerKey(m); counts[k] = (counts[k] || 0) + 1; });
  return counts;
}
function acctTagCounts() {
  var counts = {};
  acctState().all.forEach(function (m) { m.tags.forEach(function (t) { counts[t] = (counts[t] || 0) + 1; }); });
  return counts;
}
function filterDropdown(id, label, options, selected, handler) {
  var count = selected.length;
  return '<div class="filter-wrap"><button class="btn-ghost" id="filter-btn-' + id + '" onclick="toggleFilterPanel(' + q(id) + ')">'
    + esc(label) + (count ? " (" + count + ")" : "") + " " + icon("chevron-down", 16) + '</button>'
    + '<div class="filter-panel" id="filter-panel-' + id + '" style="display:none">'
    + (options.length ? options.map(function (o) {
        return '<label><input type="checkbox" value="' + esc(o[0]) + '"'
          + (selected.indexOf(o[0]) >= 0 ? " checked" : "")
          + ' onchange="' + handler + '(this)"> ' + esc(o[1])
          + (o[2] != null ? '<span class="filter-count">' + o[2] + "</span>" : "") + "</label>";
      }).join("") : '<p class="muted" style="margin:4px">Nothing to filter by yet.</p>')
    + "</div></div>";
}
function acctToolbarHtml() {
  var s = acctState();
  var pc = acctProviderCounts();
  var tc = acctTagCounts();
  var providerOptions = Object.keys(pc).sort().map(function (k) { return [k, providerLabel(k), pc[k]]; });
  var tagOptions = Object.keys(tc).sort().map(function (t) { return [t, t, tc[t]]; });
  var views = acctSavedViews();
  return '<div class="card" style="padding:16px 18px"><div class="acct-toolbar">'
    + '<input class="acct-search" id="acct-search" type="search" placeholder="Search email, sender name, domain, tag, or campaign" value="' + esc(s.q) + '" oninput="acctSearch(this.value)" aria-label="Search email accounts">'
    + filterDropdown("warmup", "Warmup Status", [["on", "Warmup on"], ["off", "Warmup off"]], s.warmup, "acctWarmupFilter")
    + filterDropdown("status", "Account Status", [["active", "Active"], ["paused", "Paused"], ["disconnected", "Disconnected"], ["quarantined", "Quarantined"], ["error", "Error"], ["alert", "Alert"]], s.status, "acctStatusFilter")
    + filterDropdown("providers", "Sender Providers", providerOptions, s.providers, "acctProviderFilter")
    + filterDropdown("tags", "Tags", tagOptions, s.tags, "acctTagFilter")
    + '<span class="spacer"></span>'
    + '<select class="inline-select" id="acct-saved-view" aria-label="Saved views" onchange="acctApplySavedView(this.value)">'
    + '<option value="">Saved views</option>'
    + views.map(function (v, i) { return '<option value="' + i + '">' + esc(v.name) + "</option>"; }).join("")
    + "</select>"
    + '<button class="btn-ghost btn-sm" onclick="acctSaveView()">Save view</button>'
    + "</div>"
    + '<div id="acct-chips-slot"></div>'
    + '<div id="acct-table-slot"></div>'
    + "</div>";
}
function toggleFilterPanel(id) {
  ["warmup", "status", "providers", "tags"].forEach(function (other) {
    var panel = el("filter-panel-" + other);
    if (!panel) return;
    panel.style.display = other === id && panel.style.display === "none" ? "" : "none";
  });
}
document.addEventListener("click", function (e) {
  if (!e.target.closest || !e.target.closest(".filter-wrap")) {
    ["warmup", "status", "providers", "tags"].forEach(function (id) {
      var panel = el("filter-panel-" + id);
      if (panel) panel.style.display = "none";
    });
  }
});
function acctSearch(value) {
  var s = acctState();
  s.q = value;
  s.page = 1;
  updateAcctRegions();
}
function acctFilterChange(key, input) {
  var s = acctState();
  var list = s[key];
  var idx = list.indexOf(input.value);
  if (input.checked && idx < 0) list.push(input.value);
  if (!input.checked && idx >= 0) list.splice(idx, 1);
  s.page = 1;
  updateAcctRegions();
  renderAcctShellToolbarLabels();
}
function acctWarmupFilter(input) { acctFilterChange("warmup", input); }
function acctStatusFilter(input) { acctFilterChange("status", input); }
function acctProviderFilter(input) { acctFilterChange("providers", input); }
function acctTagFilter(input) { acctFilterChange("tags", input); }
function renderAcctShellToolbarLabels() {
  var s = acctState();
  [["warmup", "Warmup Status", s.warmup], ["status", "Account Status", s.status],
   ["providers", "Sender Providers", s.providers], ["tags", "Tags", s.tags]].forEach(function (f) {
    var btn = el("filter-btn-" + f[0]);
    if (btn) btn.innerHTML = esc(f[1]) + (f[2].length ? " (" + f[2].length + ")" : "") + " " + icon("chevron-down", 16);
  });
}
function acctChipsHtml() {
  var s = acctState();
  var chips = [];
  if (s.q.trim()) chips.push(["Search: " + s.q.trim(), "q", ""]);
  if (s.kpi) chips.push([s.kpi === "warmup" ? "Warmup on" : s.kpi === "error" ? "Error accounts" : "Alert accounts", "kpi", ""]);
  s.warmup.forEach(function (v) { chips.push(["Warmup " + v, "warmup", v]); });
  s.status.forEach(function (v) { chips.push(["Status: " + v, "status", v]); });
  s.providers.forEach(function (v) { chips.push([providerLabel(v), "providers", v]); });
  s.tags.forEach(function (v) { chips.push(["Tag: " + v, "tags", v]); });
  if (!chips.length) return "";
  return '<div class="filter-chips">' + chips.map(function (c) {
    return '<span class="filter-chip">' + esc(c[0])
      + '<button class="icon-action" style="width:20px;height:20px;font-size:11px;border:0;background:transparent" aria-label="Remove filter" onclick="acctRemoveChip(' + q(c[1]) + "," + q(c[2]) + ')">' + icon("x", 12) + '</button></span>';
  }).join("")
    + '<button class="btn-ghost btn-sm" onclick="acctClearFilters()">Clear all</button></div>';
}
function acctRemoveChip(key, value) {
  var s = acctState();
  if (key === "q") { s.q = ""; var input = el("acct-search"); if (input) input.value = ""; }
  else if (key === "kpi") s.kpi = "";
  else s[key] = s[key].filter(function (v) { return v !== value; });
  s.page = 1;
  renderAcctShell();
}
function acctClearFilters() {
  var s = acctState();
  s.q = ""; s.warmup = []; s.status = []; s.providers = []; s.tags = []; s.kpi = ""; s.page = 1;
  renderAcctShell();
}
function acctSavedViews() {
  try { return JSON.parse(localStorage.getItem("warmbly_acct_views") || "[]"); } catch (e) { return []; }
}
function acctSaveView() {
  openForm("Save this view", [
    { name: "name", label: "View name", placeholder: "For example: Google accounts with alerts" }
  ], function (d) {
    if (!d.name) throw new Error("Give the view a name.");
    var s = acctState();
    var views = acctSavedViews();
    views.push({ name: d.name, q: s.q, warmup: s.warmup, status: s.status,
      providers: s.providers, tags: s.tags, kpi: s.kpi, sort: s.sort, pageSize: s.pageSize });
    try { localStorage.setItem("warmbly_acct_views", JSON.stringify(views)); } catch (e) {}
    toast("View saved.", "success");
  }, "Save view");
}
function acctApplySavedView(index) {
  if (index === "") return;
  var view = acctSavedViews()[Number(index)];
  if (!view) return;
  var s = acctState();
  s.q = view.q || ""; s.warmup = view.warmup || []; s.status = view.status || [];
  s.providers = view.providers || []; s.tags = view.tags || []; s.kpi = view.kpi || "";
  s.sort = view.sort || "default"; s.pageSize = view.pageSize || 50; s.page = 1;
  renderAcctShell();
}
function dnsPill(m, key, label) {
  var rec = m.dns ? m.dns[key] : null;
  var cls, title;
  if (!rec) {
    cls = "dns-unknown";
    title = label + " has not been checked yet for " + m.domain + ". Click to check now.";
  } else if (rec.present && rec.valid) {
    cls = "dns-ok";
    title = label + " is set up correctly for " + m.domain + ". Click to re-check.";
  } else if (rec.present) {
    cls = "dns-warn";
    title = label + " record found for " + m.domain + " but it needs attention. Click to re-check.";
  } else {
    cls = "dns-bad";
    title = "No " + label + " record found for " + m.domain + ". Click to re-check.";
  }
  if (m.dns && m.dns.checked_at) title += " Last checked " + fmtDate(m.dns.checked_at) + ".";
  return '<button class="dns-pill ' + cls + '" title="' + esc(title) + '" onclick="acctDnsRecheck(' + q(m.id) + ')">' + label + "</button>";
}
function dnsPillsHtml(m) {
  return '<div class="dns-pills">' + dnsPill(m, "spf", "SPF") + dnsPill(m, "dkim", "DKIM")
    + dnsPill(m, "dmarc", "DMARC") + dnsPill(m, "mx", "MX") + "</div>";
}
function acctSortHeader(label, key, cls) {
  var s = acctState();
  var arrow = s.sort === key ? " " + icon(s.sortDir === 1 ? "arrow-up" : "arrow-down", 13) : "";
  return '<th class="sortable ' + (cls || "") + '" title="Sort by ' + esc(label.toLowerCase()) + '" onclick="acctSort(' + q(key) + ')">' + esc(label) + arrow + "</th>";
}
function acctSort(key) {
  var s = acctState();
  if (s.sort === key) s.sortDir = s.sortDir === 1 ? -1 : 1;
  else { s.sort = key; s.sortDir = key === "email" || key === "status" ? 1 : -1; }
  updateAcctRegions();
}
function acctRowHtml(m) {
  var s = acctState();
  var active = m.status === "connected";
  var health = Math.max(0, Math.min(100, Number(m.health_score) || 0));
  var reasons = (m.error_reasons || []).concat(m.alert_reasons || []);
  var stateBadge = m.state === "error" ? badge("Error", "badge-red")
    : m.state === "alert" ? badge("Alert", "badge-amber") : "";
  var oauthBtn = "";
  if (providerKey(m) === "google") oauthBtn = '<button class="btn btn-sm" onclick="connectOAuth(' + q(m.id) + "," + q("gmail") + ')">Connect with Google</button>';
  else if (providerKey(m) === "microsoft") oauthBtn = '<button class="btn btn-sm" onclick="connectOAuth(' + q(m.id) + "," + q("microsoft") + ')">Connect with Microsoft</button>';
  return '<tr' + (s.highlight === m.id ? ' class="acct-highlight"' : "") + ">"
    + '<td><input type="checkbox" style="width:auto" aria-label="Select ' + esc(m.email) + '"'
    + (s.selected[m.id] ? " checked" : "") + ' onchange="acctSelect(' + q(m.id) + ', this.checked)"></td>'
    + '<td><div class="acct-identity">' + providerChip(m)
    + '<div><button class="acct-email" style="background:none;border:0;padding:0;font:inherit;text-align:left;cursor:pointer" title="Open account details" onclick="openAcctDrawer(' + q(m.id) + "," + q("analytics") + ')">' + esc(m.email) + "</button>"
    + '<div class="acct-sub">' + esc(m.display_name || "No sender name") + " · " + esc(providerLabel(providerKey(m))) + "</div>"
    + '<div style="margin-top:5px">' + transportBadge(m) + " " + stateBadge + "</div>"
    + (oauthBtn ? '<div style="margin-top:6px">' + oauthBtn + "</div>" : "")
    + "</div></div></td>"
    + '<td><label class="switch" title="' + (active ? "Account is active. Switch off to pause sending." : "Account is not active. Switch on to activate.") + '">'
    + '<input type="checkbox" aria-label="Active toggle for ' + esc(m.email) + '"' + (active ? " checked" : "")
    + ' onchange="acctToggleActive(' + q(m.id) + ', this.checked)"><span class="switch-track"></span></label> '
    + '<span class="status-label" title="' + esc(reasons.join(" ") || acctStatusLabel(m)) + '">' + esc(acctStatusLabel(m)) + "</span>"
    + "</td>"
    + '<td><span class="counter">' + (m.campaign_sent_today || 0) + '</span> <span class="counter-limit">/ ' + (m.campaign_limit_today != null ? m.campaign_limit_today : (m.daily_cap || 0)) + "</span>"
    + '<div class="acct-sub">limit today</div></td>'
    + '<td><span class="counter">' + (m.warmup_sent_today || 0) + '</span> <span class="counter-limit">/ ' + (m.warmup_limit_today != null ? m.warmup_limit_today : 0) + "</span>"
    + '<div class="acct-sub">' + (m.pool_enrolled ? "In global pool (" + esc(m.pool_tier || "regular") + " tier)" : "Not in global pool") + "</div></td>"
    + "<td>" + metricHtml(m.deliverability_7d, 90, 80)
    + '<div class="acct-sub">' + (m.warmup_inbox_7d || 0) + " inbox · " + (m.warmup_spam_7d || 0) + " spam</div></td>"
    + "<td>" + metricHtml(m.reply_rate_7d, 2, 0.5)
    + '<div class="acct-sub">' + (m.replies_7d || 0) + " replies" + (m.ooo_7d ? " · " + m.ooo_7d + " out of office" : "") + "</div></td>"
    + '<td class="col-hide-lg">' + metricHtml(m.bounce_rate_7d, 2, 5, true)
    + '<div class="acct-sub">' + (m.bounces_7d || 0) + " bounces</div></td>"
    + '<td><span class="metric ' + (health >= 80 ? "metric-good" : health >= 60 ? "metric-warn" : "metric-bad") + '">' + health + "</span>"
    + '<div class="health" style="margin-top:6px;min-width:64px"><div style="width:' + health + '%"></div></div></td>'
    + "<td>" + dnsPillsHtml(m) + "</td>"
    + '<td class="col-hide-md">' + (m.tags.length
        ? m.tags.map(function (t) { return '<span class="tag-pill">' + esc(t) + "</span>"; }).join("")
        : '<span class="metric-none" title="No tags on this account">—</span>') + "</td>"
    + '<td><div class="row-actions">'
    + '<button class="icon-action' + (m.warmup_enabled ? " on" : "") + '" title="' + (m.warmup_enabled ? "Warmup is on. Click to switch it off." : "Warmup is off. Click to switch it on.") + '" aria-label="Toggle warmup for ' + esc(m.email) + '" onclick="acctToggleWarmup(' + q(m.id) + ')">' + icon("flame", 18) + '</button>'
    + '<button class="icon-action" title="View analytics" aria-label="View analytics for ' + esc(m.email) + '" onclick="openAcctDrawer(' + q(m.id) + "," + q("analytics") + ')">' + icon("chart", 18) + '</button>'
    + '<button class="icon-action" title="More actions" aria-label="More actions for ' + esc(m.email) + '" onclick="acctKebab(event,' + q(m.id) + ')">' + icon("more", 18) + '</button>'
    + "</div>"
    + '<div class="acct-sub" style="margin-top:6px">Last test: ' + fmtDate(m.last_test_at) + (m.last_test_at ? (m.last_test_ok ? " (passed)" : " (failed)") : "")
    + "<br>Last sync: " + fmtDate(m.last_synced_at)
    + (m.last_error ? '<br><span style="color:#991b1b">Last error: ' + esc(m.last_error) + "</span>" : "")
    + "<br>Credentials: " + (m.has_credentials ? "stored securely" : "not stored yet") + "</div></td>"
    + "</tr>";
}
function updateAcctRegions() {
  var s = acctState();
  if (s.mode !== "accounts") return;
  var chips = el("acct-chips-slot");
  if (chips) chips.innerHTML = acctChipsHtml();
  var slot = el("acct-table-slot");
  if (!slot) return;
  var rows = acctFiltered();
  var pages = Math.max(1, Math.ceil(rows.length / s.pageSize));
  if (s.page > pages) s.page = pages;
  if (s.page < 1) s.page = 1;
  var start = (s.page - 1) * s.pageSize;
  var pageRows = rows.slice(start, start + s.pageSize);
  var html = "";
  if (!s.all.length) {
    html = '<div class="empty-state"><h3>No email accounts yet</h3>'
      + '<p class="sub">Connect your first sender inbox to start campaigns and warmup.</p>'
      + '<div class="row" style="justify-content:center;margin-top:16px"><button class="btn" onclick="providerPicker()">' + icon("plus", 16) + 'Add New Account</button>'
      + '<button class="btn-ghost" onclick="go(' + q("provisioning") + ')">Buy DFY Inboxes</button></div></div>';
  } else if (!rows.length) {
    html = '<div class="empty-state"><h3>No accounts match these filters</h3>'
      + '<p class="sub">Try a different search, or clear the filters to see every account.</p>'
      + '<div class="row" style="justify-content:center;margin-top:16px"><button class="btn" onclick="acctClearFilters()">Clear filters</button></div></div>';
  } else {
    var allPageSelected = pageRows.length && pageRows.every(function (m) { return s.selected[m.id]; });
    html = '<div class="acct-table-wrap"><table class="acct-table"><thead><tr>'
      + '<th><input type="checkbox" style="width:auto" aria-label="Select all accounts on this page"'
      + (allPageSelected ? " checked" : "") + ' onchange="acctSelectPage(this.checked)"></th>'
      + acctSortHeader("Account", "email")
      + acctSortHeader("Status", "status")
      + acctSortHeader("Campaign sent today", "campaign_sent")
      + acctSortHeader("Warmup sent today", "warmup_sent")
      + acctSortHeader("Warmup deliverability 7d", "deliverability")
      + acctSortHeader("Reply rate 7d", "reply")
      + acctSortHeader("Bounce rate 7d", "bounce", "col-hide-lg")
      + acctSortHeader("Health score", "health")
      + "<th>DNS</th>"
      + '<th class="col-hide-md">Tags</th>'
      + "<th>Actions</th>"
      + "</tr></thead><tbody>"
      + pageRows.map(acctRowHtml).join("")
      + "</tbody></table></div>"
      + acctPaginationHtml(rows.length, pages, start, pageRows.length);
  }
  slot.innerHTML = html;
  renderBulkBar();
  renderAcctKpis();
}
function acctPaginationHtml(total, pages, start, shown) {
  var s = acctState();
  var pageButtons = "";
  var from = Math.max(1, Math.min(s.page - 2, pages - 4));
  var to = Math.min(pages, from + 4);
  for (var p = from; p <= to; p++) {
    pageButtons += '<button class="' + (p === s.page ? "btn" : "btn-ghost") + ' btn-sm" onclick="acctGoPage(' + p + ')">' + p + "</button>";
  }
  return '<div class="acct-pagination"><span class="page-info">Showing '
    + (total ? start + 1 : 0) + "–" + (start + shown) + " of " + total + " accounts</span>"
    + '<label style="margin:0">Rows per page</label>'
    + '<select aria-label="Rows per page" onchange="acctPageSize(this.value)">'
    + [25, 50, 100, 200].map(function (n) {
        return '<option value="' + n + '"' + (s.pageSize === n ? " selected" : "") + ">" + n + "</option>";
      }).join("") + "</select>"
    + '<span class="spacer"></span>'
    + '<button class="btn-ghost btn-sm" onclick="acctGoPage(' + (s.page - 1) + ')"' + (s.page <= 1 ? " disabled" : "") + ">Previous</button>"
    + pageButtons
    + '<button class="btn-ghost btn-sm" onclick="acctGoPage(' + (s.page + 1) + ')"' + (s.page >= pages ? " disabled" : "") + ">Next</button>"
    + '<label style="margin:0">Go to page</label>'
    + '<input type="number" min="1" max="' + pages + '" value="' + s.page + '" aria-label="Go to page" onchange="acctGoPage(this.value)">'
    + "</div>";
}
function acctGoPage(page) {
  var s = acctState();
  var pages = Math.max(1, Math.ceil(acctFiltered().length / s.pageSize));
  s.page = Math.max(1, Math.min(pages, Number(page) || 1));
  updateAcctRegions();
}
function acctPageSize(value) {
  var s = acctState();
  s.pageSize = Number(value) || 50;
  s.page = 1;
  updateAcctRegions();
}
function acctSelect(id, checked) {
  acctState().selected[id] = !!checked;
  renderBulkBar();
}
function acctSelectPage(checked) {
  var s = acctState();
  var rows = acctFiltered();
  var start = (s.page - 1) * s.pageSize;
  rows.slice(start, start + s.pageSize).forEach(function (m) { s.selected[m.id] = !!checked; });
  updateAcctRegions();
}
function acctClearSelection() {
  acctState().selected = {};
  updateAcctRegions();
}
function renderBulkBar() {
  var region = el("acct-bulk-region");
  if (!region) return;
  var ids = acctSelectedIds();
  if (!ids.length) { region.innerHTML = ""; return; }
  region.innerHTML = '<div class="bulk-bar" role="region" aria-label="Bulk actions">'
    + "<strong>" + ids.length + (ids.length === 1 ? " account" : " accounts") + " selected</strong>"
    + '<button class="btn-ghost btn-sm" onclick="acctBulkWarmup(true)">Warmup on</button>'
    + '<button class="btn-ghost btn-sm" onclick="acctBulkWarmup(false)">Warmup off</button>'
    + '<button class="btn-ghost btn-sm" onclick="acctBulkStatus(' + q("connected") + ')">Activate</button>'
    + '<button class="btn-ghost btn-sm" onclick="acctBulkStatus(' + q("paused") + ')">Deactivate</button>'
    + '<button class="btn-ghost btn-sm" onclick="acctBulkEdit()">Edit settings</button>'
    + '<button class="btn-ghost btn-sm" onclick="acctBulkTags()">Manage tags</button>'
    + '<button class="btn-ghost btn-sm" onclick="acctBulkAssign()">Assign to campaign</button>'
    + '<button class="btn-ghost btn-sm" onclick="acctExportCsv()">Export CSV</button>'
    + '<button class="btn-danger btn-sm" onclick="acctBulkRemove()">Remove</button>'
    + '<span class="spacer"></span>'
    + '<button class="btn-ghost btn-sm" onclick="acctClearSelection()">Clear selection</button>'
    + "</div>";
}
function acctBulkCall(action, extra, label) {
  var ids = acctSelectedIds();
  if (!ids.length) { toast("Select at least one account first.", "error"); return Promise.resolve(); }
  var body = { action: action, ids: ids };
  Object.keys(extra || {}).forEach(function (k) { body[k] = extra[k]; });
  return api("/api/mailboxes/bulk", { method: "POST", body: body }).then(function (r) {
    var results = (r && r.results) || [];
    var failed = results.filter(function (x) { return !x.ok; });
    var done = results.length - failed.length;
    if (failed.length) {
      showResult(label, '<p class="sub">' + done + " of " + results.length + " accounts updated. These need attention:</p>"
        + failed.map(function (f) {
            var m = acctById(f.id);
            return '<div class="kv"><span>' + esc(m ? m.email : f.id) + '</span><span class="muted">' + esc(String(f.error || "failed").replace(/_/g, " ")) + "</span></div>";
          }).join(""));
    } else {
      toast(label + ": " + done + (done === 1 ? " account" : " accounts") + " updated.", "success");
    }
    return refreshAccounts();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function acctBulkWarmup(enabled) { acctBulkCall("warmup", { enabled: enabled }, enabled ? "Warmup switched on" : "Warmup switched off"); }
function acctBulkStatus(status) { acctBulkCall("status", { status: status }, status === "connected" ? "Accounts activated" : "Accounts deactivated"); }
function acctBulkEdit() {
  var ids = acctSelectedIds();
  openForm("Edit settings for " + ids.length + (ids.length === 1 ? " account" : " accounts"), [
    { name: "daily_cap", label: "Daily campaign limit (blank keeps current)", type: "number", placeholder: "For example 30" },
    { name: "warmup_daily_limit", label: "Daily warmup volume (blank keeps current)", type: "number", placeholder: "For example 40" },
    { name: "min_interval_minutes", label: "Minimum wait between sends, minutes (blank keeps current)", type: "number", placeholder: "For example 10" },
    { name: "randomized_daily_limit_pct", label: "Randomized daily limit reduction % (blank keeps current)", type: "number", placeholder: "0 to 50" },
    { name: "reply_rate", label: "Warmup reply rate target % (blank keeps current)", type: "number", placeholder: "For example 30" },
    { name: "signature", label: "Signature for all selected (blank keeps current)", type: "textarea", rows: 3 }
  ], function (d) {
    var patch = {};
    ["daily_cap", "warmup_daily_limit", "min_interval_minutes", "randomized_daily_limit_pct"].forEach(function (k) {
      if (d[k] !== "" && d[k] != null) patch[k] = Number(d[k]);
    });
    if (d.reply_rate !== "" && d.reply_rate != null) patch.warmup = { reply_rate: Number(d.reply_rate) };
    var jobs = [];
    if (Object.keys(patch).length) jobs.push(acctBulkCall("limits", { patch: patch }, "Settings updated"));
    if (d.signature) jobs.push(acctBulkCall("signatures", { signature: d.signature }, "Signatures updated"));
    if (!jobs.length) throw new Error("Fill in at least one field to change.");
    return Promise.all(jobs);
  }, "Apply to " + ids.length + (ids.length === 1 ? " account" : " accounts"));
}
function acctBulkTags() {
  var ids = acctSelectedIds();
  openModal("Manage tags", '<p class="sub">Add or remove one tag across ' + ids.length + (ids.length === 1 ? " selected account." : " selected accounts.") + "</p>"
    + '<label>Tag name</label><input id="bulk-tag-name" type="text" placeholder="For example: google, agency-a, warmed">'
    + '<div class="row" style="margin-top:18px"><button class="btn" onclick="acctBulkTagApply(false)">Add tag</button>'
    + '<button class="btn-ghost" onclick="acctBulkTagApply(true)">Remove tag</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>');
}
function acctBulkTagApply(remove) {
  var tag = val("bulk-tag-name");
  if (!tag) { formError(new Error("Enter a tag name first.")); return; }
  closeForm();
  acctBulkCall("tag", { tag: tag, remove: !!remove }, remove ? "Tag removed" : "Tag added");
}
function acctBulkAssign() {
  var s = acctState();
  var ids = acctSelectedIds();
  if (!s.campaigns.length) {
    showResult("Assign to campaign", '<p class="sub">Create a campaign first, then assign these accounts to it.</p>'
      + '<div class="row" style="margin-top:14px"><button class="btn" onclick="closeForm();go(' + q("campaigns") + ')">Go to Campaigns</button></div>');
    return;
  }
  openForm("Assign " + ids.length + (ids.length === 1 ? " account" : " accounts") + " to a campaign", [
    { name: "campaign_id", label: "Campaign", type: "select",
      options: s.campaigns.map(function (c) { return [c.id, c.name + " (" + (c.status || "draft") + ")"]; }) }
  ], function (d) {
    return acctBulkCall("assign", { campaign_id: d.campaign_id }, "Accounts assigned");
  }, "Assign accounts");
}
function acctCsvCell(v) {
  var text = String(v == null ? "" : v);
  return text.indexOf(",") >= 0 || text.indexOf('"') >= 0 || text.indexOf(NL) >= 0 ? '"' + text.replace(/"/g, '""') + '"' : text;
}
function acctDownloadCsv(filename, rows) {
  var csv = rows.map(function (r) { return r.map(acctCsvCell).join(","); }).join(NL);
  var blob = new Blob([csv], { type: "text/csv" });
  var a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 500);
}
function acctExportCsv() {
  var ids = acctSelectedIds();
  var rows = [["email", "sender_name", "provider", "status", "warmup_enabled", "campaign_sent_today",
    "campaign_limit_today", "warmup_sent_today", "warmup_limit_today", "deliverability_7d",
    "reply_rate_7d", "bounce_rate_7d", "health_score", "tags"]];
  ids.forEach(function (id) {
    var m = acctById(id);
    if (!m) return;
    rows.push([m.email, m.display_name || "", providerLabel(providerKey(m)), acctStatusLabel(m),
      m.warmup_enabled ? "yes" : "no", m.campaign_sent_today || 0, m.campaign_limit_today,
      m.warmup_sent_today || 0, m.warmup_limit_today, m.deliverability_7d, m.reply_rate_7d,
      m.bounce_rate_7d, m.health_score, m.tags.join("; ")]);
  });
  acctDownloadCsv("email-accounts.csv", rows);
  toast("Exported " + ids.length + (ids.length === 1 ? " account" : " accounts") + " to CSV.", "success");
}
function acctBulkRemove() {
  var ids = acctSelectedIds();
  var inCampaigns = ids.filter(function (id) {
    var m = acctById(id);
    return m && m.campaigns.length;
  }).length;
  confirmModal("Remove " + ids.length + (ids.length === 1 ? " account?" : " accounts?"),
    "These mailboxes and their stored credentials will be removed."
    + (inCampaigns ? " " + inCampaigns + (inCampaigns === 1 ? " account is" : " accounts are") + " assigned to campaigns and will stop sending for them." : ""),
    "Remove accounts", function () {
      return acctBulkCall("delete", {}, "Accounts removed").then(function () {
        acctState().selected = {};
        renderBulkBar();
      });
    });
}
function acctToggleActive(id, checked) {
  var m = acctById(id);
  api("/api/mailboxes/" + id, { method: "PATCH", body: { status: checked ? "connected" : "paused" } })
    .then(function () {
      toast((m ? m.email : "Account") + (checked ? " is now active." : " is now paused."), "success");
      return refreshAccounts();
    }).catch(function (e) { toast(e.message || e, "error"); refreshAccounts(); });
}
function acctToggleWarmup(id) {
  var m = acctById(id);
  if (!m) return;
  api("/api/mailboxes/" + id, { method: "PATCH", body: { warmup_enabled: !m.warmup_enabled } })
    .then(function () {
      toast("Warmup " + (m.warmup_enabled ? "switched off" : "switched on") + " for " + m.email + ".", "success");
      return refreshAccounts().then(function () { if (section === "warmup") render(); });
    }).catch(function (e) { toast(e.message || e, "error"); });
}
function acctDnsRecheck(id) {
  var m = acctById(id);
  toast("Checking SPF, DKIM, DMARC and MX for " + (m ? m.domain : "this domain") + "…");
  api("/api/mailboxes/" + id + "/dns-check", { method: "POST", body: {} }).then(function (r) {
    var dns = (r && r.dns) || {};
    var parts = [["SPF", dns.spf], ["DKIM", dns.dkim], ["DMARC", dns.dmarc], ["MX", dns.mx]].map(function (p) {
      return p[0] + ": " + (!p[1] ? "not checked" : p[1].present ? (p[1].valid ? "ok" : "needs attention") : "missing");
    });
    toast("DNS for " + (r.domain || "") + " — " + parts.join(" · "),
      dns.status === "healthy" ? "success" : "error");
    return refreshAccounts();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function acctDrawerState() {
  if (!window._drawer) window._drawer = { id: "", tab: "analytics", settingsTab: "account", dirty: false, range: 14, pending: null };
  return window._drawer;
}
function openAcctDrawer(id, tab) {
  var d = acctDrawerState();
  d.id = id;
  d.tab = tab || "analytics";
  d.dirty = false;
  d.pending = null;
  renderAcctDrawer();
}
function acctDrawerDirty() { acctDrawerState().dirty = true; }
function acctDrawerGuard(action) {
  var d = acctDrawerState();
  if (!d.dirty) { action(); return; }
  d.pending = action;
  var bar = el("drawer-confirm");
  if (bar) {
    bar.innerHTML = '<div class="notice notice-amber" style="margin:0 0 14px"><strong>Unsaved changes.</strong> '
      + "Save them first, or discard them and continue."
      + '<div class="row" style="margin-top:10px"><button class="btn btn-sm" onclick="acctDrawerSave()">Save changes</button>'
      + '<button class="btn-ghost btn-sm" onclick="acctDrawerDiscard()">Discard and continue</button>'
      + '<button class="btn-ghost btn-sm" onclick="acctDrawerKeepEditing()">Keep editing</button></div></div>';
    bar.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}
function acctDrawerDiscard() {
  var d = acctDrawerState();
  var action = d.pending;
  d.dirty = false;
  d.pending = null;
  if (action) action();
  else renderAcctDrawer();
}
function acctDrawerKeepEditing() {
  acctDrawerState().pending = null;
  var bar = el("drawer-confirm");
  if (bar) bar.innerHTML = "";
}
function acctDrawerClose() {
  acctDrawerGuard(function () {
    window._drawer = null;
    closeForm();
  });
}
document.addEventListener("keydown", function (e) {
  var d = window._drawer;
  if (!d || !el("acct-drawer")) return;
  var tag = e.target && e.target.tagName;
  var typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    acctDrawerClose();
  } else if (!typing && e.key === "ArrowLeft") {
    e.preventDefault();
    acctDrawerStep(-1);
  } else if (!typing && e.key === "ArrowRight") {
    e.preventDefault();
    acctDrawerStep(1);
  }
}, true);
function acctDrawerStep(delta) {
  var d = acctDrawerState();
  var rows = acctFiltered();
  if (!rows.length) return;
  var idx = -1;
  rows.forEach(function (m, i) { if (m.id === d.id) idx = i; });
  var next = rows[(idx + delta + rows.length) % rows.length];
  if (!next || next.id === d.id) return;
  acctDrawerGuard(function () {
    d.id = next.id;
    d.dirty = false;
    d.pending = null;
    renderAcctDrawer();
  });
}
function acctDrawerTab(tab) {
  var d = acctDrawerState();
  if (d.tab === tab) return;
  acctDrawerGuard(function () {
    d.tab = tab;
    d.dirty = false;
    d.pending = null;
    renderAcctDrawer();
  });
}
function acctDrawerSettingsTab(tab) {
  var d = acctDrawerState();
  if (d.settingsTab === tab) return;
  acctDrawerGuard(function () {
    d.settingsTab = tab;
    d.dirty = false;
    d.pending = null;
    renderAcctDrawer();
  });
}
function acctSeriesSlice(m, range) {
  var series = m.series || [];
  return series.slice(Math.max(0, series.length - range));
}
function acctChartHtml(rows, mode) {
  var max = 1;
  rows.forEach(function (d) {
    var v = mode === "warmup" ? (d.warmup_inbox + d.warmup_spam) : d.campaign_sent;
    if (v > max) max = v;
  });
  var bars = rows.map(function (d) {
    var label = String(d.date || "").slice(5);
    var inner;
    if (mode === "warmup") {
      var inboxH = Math.round((d.warmup_inbox / max) * 100);
      var spamH = Math.round((d.warmup_spam / max) * 100);
      inner = '<div class="mini-stack" title="' + esc(d.date) + ": " + d.warmup_inbox + " inbox, " + d.warmup_spam + ' spam">'
        + '<div class="mini-spam" style="height:' + spamH + '%"></div>'
        + '<div class="mini-inbox" style="height:' + inboxH + '%"></div></div>';
    } else {
      var h = Math.max(2, Math.round((d.campaign_sent / max) * 100));
      inner = '<div class="mini-stack" title="' + esc(d.date) + ": " + d.campaign_sent + ' campaign sends, ' + d.replies + ' replies">'
        + '<div class="mini-sent" style="height:' + h + '%"></div></div>';
    }
    return '<div class="mini-col">' + inner + '<div class="mini-label">' + esc(label) + "</div></div>";
  }).join("");
  return '<div class="mini-chart">' + bars + "</div>";
}
function acctAnalyticsHtml(m) {
  var d = acctDrawerState();
  var rows = acctSeriesSlice(m, d.range);
  var sum = function (key) { return rows.reduce(function (s, r) { return s + (r[key] || 0); }, 0); };
  var inbox = sum("warmup_inbox"), spam = sum("warmup_spam");
  var warmupSent = sum("warmup_sent"), campaignSent = sum("campaign_sent");
  var replies = sum("replies"), bounces = sum("bounces"), ooo = sum("ooo");
  var placement = inbox + spam > 0 ? Math.round((inbox / (inbox + spam)) * 1000) / 10 : null;
  var firings = acctState().triggers.filter(function (t) { return t.mailbox_id === m.id; });
  var html = '<div class="row" style="margin-bottom:14px"><label style="margin:0">Date range</label>'
    + '<select class="inline-select" onchange="acctDrawerRange(this.value)">'
    + '<option value="7"' + (d.range === 7 ? " selected" : "") + ">Last 7 days</option>"
    + '<option value="14"' + (d.range === 14 ? " selected" : "") + ">Last 14 days</option></select>"
    + '<span class="spacer"></span>' + dnsPillsHtml(m) + "</div>";
  if (!warmupSent && !campaignSent) {
    html += '<div class="empty-state card"><h3>No analytics yet</h3>'
      + '<p class="sub">Warmup and campaign data will appear here once this account starts sending. '
      + "Deliverability and reply rates need a few days of activity to be meaningful.</p></div>";
  }
  html += '<div class="kpi-row">'
    + '<div class="kpi"><div class="kpi-label">Inbox placement</div><div class="kpi-value">' + pctText(placement) + '</div><div class="kpi-note">' + inbox + " warmup emails landed in the inbox</div></div>"
    + '<div class="kpi kpi-error"><div class="kpi-label">Spam placement</div><div class="kpi-value">' + spam + '</div><div class="kpi-note">Warmup emails rescued from spam</div></div>'
    + '<div class="kpi"><div class="kpi-label">Warmup sent</div><div class="kpi-value">' + warmupSent + '</div><div class="kpi-note">In the last ' + d.range + " days</div></div>"
    + '<div class="kpi"><div class="kpi-label">Campaign sent</div><div class="kpi-value">' + campaignSent + '</div><div class="kpi-note">' + replies + " replies · " + bounces + " bounces" + (ooo ? " · " + ooo + " out of office" : "") + "</div></div>"
    + "</div>"
    + '<div class="card"><h3>Daily warmup placement</h3>' + acctChartHtml(rows, "warmup")
    + '<div class="legend"><span><span class="legend-dot" style="background:#22c55e"></span>Inbox</span>'
    + '<span><span class="legend-dot" style="background:#ef4444"></span>Spam (rescued)</span></div></div>'
    + '<div class="card"><h3>Daily campaign sends</h3>' + acctChartHtml(rows, "campaign") + "</div>";
  if (m.esp_breakdown_7d.length) {
    html += '<div class="card"><h3>Warmup by receiving provider (7 days)</h3>'
      + table(["Provider", "Sent", "Inbox", "Spam", "Deliverability"],
        m.esp_breakdown_7d.map(function (b) {
          return "<tr><td>" + esc(b.esp) + "</td><td>" + b.sent + "</td><td>" + b.inbox + "</td><td>" + b.spam + "</td><td>" + metricHtml(b.score, 90, 80) + "</td></tr>";
        }))
      + "</div>";
  }
  var reasons = (m.error_reasons || []).concat(m.alert_reasons || []);
  if (reasons.length) {
    html += '<div class="card"><h3>Needs attention</h3>' + reasons.map(function (r) {
      return '<div class="kv"><span>' + esc(r) + "</span></div>";
    }).join("") + "</div>";
  }
  html += '<div class="card"><h3>Campaigns using this account</h3>'
    + (m.campaigns.length
      ? m.campaigns.map(function (c) {
          return '<div class="kv"><span>' + esc(c.name) + "</span>" + statusBadge(c.status) + "</div>";
        }).join("")
      : '<p class="muted" style="margin:0">Not assigned to any campaign yet. Select it in the table and use Assign to campaign.</p>')
    + "</div>";
  if (firings.length) {
    html += '<div class="card"><h3>Automation history</h3>' + firings.map(function (t) {
      return '<div class="kv"><span>' + esc(t.rule_name || "Automation rule") + '<div class="muted">' + fmtDate(t.created_at) + "</div></span>"
        + '<span class="muted">' + esc(acctActionSummary(t.action || {})) + "</span></div>";
    }).join("") + "</div>";
  }
  return html;
}
function acctDrawerRange(value) {
  acctDrawerState().range = Number(value) || 14;
  renderAcctDrawer();
}
function acctField(label, control, help) {
  return "<div><label>" + esc(label) + "</label>" + control
    + (help ? '<p class="help">' + esc(help) + "</p>" : "") + "</div>";
}
function acctAccountSettingsHtml(m) {
  var s = m.settings || {};
  var index = acctState().all.indexOf(m);
  return '<div oninput="acctDrawerDirty()" onchange="acctDrawerDirty()">'
    + '<div class="form-grid">'
    + acctField("Sender name", '<input id="dr-display-name" type="text" value="' + esc(m.display_name || "") + '" placeholder="Your name">',
      "Shown as the From name on campaign and warmup email.")
    + acctField("Daily sending limit", '<input id="dr-daily-limit" type="number" min="0" value="' + esc(s.campaign_daily_limit != null ? s.campaign_daily_limit : (m.daily_cap || 50)) + '">',
      "Maximum campaign emails per day from this account. Ramp and rest settings can lower today's effective limit.")
    + acctField("Minimum wait between sends (minutes)", '<input id="dr-min-wait" type="number" min="2" value="' + esc(s.min_interval_minutes || m.spacing_minutes || 10) + '">',
      "Spacing between campaign sends. The floor is 2 minutes so sending stays natural.")
    + acctField("Reply-to address", '<input id="dr-reply-to" type="email" value="' + esc(m.reply_to || "") + '" placeholder="replies@company.com">',
      "Optional. Leave blank to receive replies at this mailbox.")
    + acctField("Custom tracking domain", '<input id="dr-tracking-domain" type="text" value="' + esc(s.custom_tracking_domain || "") + '" placeholder="track.company.com">',
      "Used for open and click tracking links once its DNS record points to Warmbly.")
    + acctField("Tags (comma separated)", '<input id="dr-tags" type="text" value="' + esc(m.tags.join(", ")) + '" placeholder="google, agency-a, warmed">',
      "Tags group accounts for filters, bulk actions, and automation scope.")
    + "</div>"
    + acctField("Signature", '<textarea id="dr-signature" rows="4" placeholder="Best regards,' + NL + 'Your name">' + esc(m.signature || "") + "</textarea>",
      "Appended to campaign email sent from this account.")
    + '<div class="card" style="margin-top:18px"><h3>Connection</h3>'
    + '<div class="kv"><span class="muted">Provider</span><span>' + esc(providerLabel(providerKey(m))) + "</span></div>"
    + '<div class="kv"><span class="muted">Transport</span><span>' + esc(transportLabel(m.transport)) + "</span></div>"
    + '<div class="kv"><span class="muted">Credentials</span><span>' + (m.has_credentials ? "Stored securely" : "Not stored yet") + "</span></div>"
    + '<div class="kv"><span class="muted">Last test</span><span>' + fmtDate(m.last_test_at) + (m.last_test_at ? (m.last_test_ok ? " (passed)" : " (failed)") : "") + "</span></div>"
    + '<div class="kv"><span class="muted">Last sync</span><span>' + fmtDate(m.last_synced_at) + "</span></div>"
    + (m.last_error ? '<div class="error">Last error: ' + esc(m.last_error) + "</div>" : "")
    + '<div class="row" style="margin-top:12px">'
    + (providerKey(m) === "google" ? '<button class="btn btn-sm" onclick="connectOAuth(' + q(m.id) + "," + q("gmail") + ')">Connect with Google</button>' : "")
    + (providerKey(m) === "microsoft" ? '<button class="btn btn-sm" onclick="connectOAuth(' + q(m.id) + "," + q("microsoft") + ')">Connect with Microsoft</button>' : "")
    + '<button class="btn-ghost btn-sm" onclick="acctDrawerConnection(' + index + ')">Connection settings</button>'
    + (m.pool_enrolled
      ? '<button class="btn-ghost btn-sm" onclick="acctDrawerPool(false)">Leave global pool</button>'
      : '<button class="btn-ghost btn-sm" onclick="acctDrawerPool(true)">Join global pool</button>')
    + "</div></div>"
    + '<div class="card" style="border-color:#fecaca"><h3>Danger zone</h3>'
    + '<p class="sub">Disconnecting stops sending and syncing until you reconnect. Removing deletes the mailbox and its stored credentials'
    + (m.campaigns.length ? ", and it will stop sending for " + m.campaigns.length + (m.campaigns.length === 1 ? " campaign" : " campaigns") : "") + ".</p>"
    + '<div class="row" style="margin-top:12px"><button class="btn-danger" onclick="acctDrawerDanger(' + q("disconnect") + ')">Disconnect account</button>'
    + '<button class="btn-danger" onclick="acctDrawerDanger(' + q("remove") + ')">Remove account</button></div>'
    + '<div id="drawer-danger-confirm"></div></div>'
    + "</div>";
}
function acctWarmupSettingsHtml(m) {
  var s = m.settings || {};
  var ramp = s.ramp || {};
  var warm = s.warmup || {};
  var rest = s.rest || {};
  return '<div oninput="acctDrawerDirty()" onchange="acctDrawerDirty()">'
    + '<div class="check-row"><input id="dr-warmup-enabled" type="checkbox"' + (m.warmup_enabled ? " checked" : "") + '>'
    + '<div><label for="dr-warmup-enabled">Warmup switched on</label>'
    + '<p class="help">Exchange steady, natural email with other mailboxes to build and protect sender reputation.</p></div></div>'
    + '<div class="form-grid">'
    + acctField("Daily warmup volume", '<input id="dr-warmup-volume" type="number" min="0" value="' + esc(s.warmup_daily_limit != null ? s.warmup_daily_limit : 40) + '">',
      "Warmup emails sent per day once ramp-up finishes.")
    + acctField("Ramp-up mode", '<select id="dr-ramp-mode">'
      + [["fixed", "Fixed increase per day"], ["adaptive", "Adaptive (grows with health)"], ["none", "No ramp-up"]]
        .map(function (o) { return '<option value="' + o[0] + '"' + (ramp.mode === o[0] ? " selected" : "") + ">" + o[1] + "</option>"; }).join("")
      + "</select>", "How campaign volume grows toward the daily limit for a new account.")
    + acctField("Ramp start (emails on day one)", '<input id="dr-ramp-start" type="number" min="0" value="' + esc(ramp.start != null ? ramp.start : 10) + '">',
      "Starting daily campaign volume when ramp-up begins.")
    + acctField("Ramp increase per day", '<input id="dr-ramp-increment" type="number" min="0" value="' + esc(ramp.increment != null ? ramp.increment : 2) + '">',
      "Emails added to the daily limit each day in fixed mode.")
    + acctField("Ramp ceiling", '<input id="dr-ramp-ceiling" type="number" min="0" value="' + esc(ramp.ceiling != null ? ramp.ceiling : (m.daily_cap || 50)) + '">',
      "Ramp-up stops growing at this daily volume.")
    + acctField("Reply rate target %", '<input id="dr-reply-rate" type="number" min="0" max="100" value="' + esc(warm.reply_rate != null ? warm.reply_rate : 30) + '">',
      "Share of warmup email that gets a reply, so threads look like real correspondence.")
    + acctField("Open rate target %", '<input id="dr-open-rate" type="number" min="0" max="100" value="' + esc(warm.open_rate != null ? warm.open_rate : 40) + '">',
      "Share of warmup email that is opened and read.")
    + acctField("Spam rescue rate %", '<input id="dr-spam-save" type="number" min="0" max="100" value="' + esc(warm.spam_save_rate != null ? warm.spam_save_rate : 90) + '">',
      "Warmup email found in spam is moved to the inbox and marked important at this rate.")
    + acctField("Warmup pool mix", '<select id="dr-pool-mix">'
      + [["balanced", "Balanced across providers"], ["google", "Mostly Google mailboxes"], ["microsoft", "Mostly Microsoft mailboxes"], ["own", "Only my own mailboxes"]]
        .map(function (o) { return '<option value="' + o[0] + '"' + ((warm.pool_mix || "balanced") === o[0] ? " selected" : "") + ">" + o[1] + "</option>"; }).join("")
      + "</select>", "Which receiving providers warmup email should favour, matching where your prospects read mail.")
    + acctField("AI warmup engine", '<select id="dr-ai-engine">'
      + [["builtin", "Warmbly built-in"], ["openai", "OpenAI (your key)"], ["claude", "Claude (your key)"], ["gemini", "Gemini (your key)"], ["deepseek", "DeepSeek (your key)"]]
        .map(function (o) { return '<option value="' + o[0] + '"' + ((warm.ai_engine || "builtin") === o[0] ? " selected" : "") + ">" + o[1] + "</option>"; }).join("")
      + "</select>", "Writes warmup conversations. Bring-your-own-key engines use the keys saved in Settings.")
    + acctField("AI model (optional)", '<input id="dr-ai-model" type="text" value="' + esc(warm.ai_model || "") + '" placeholder="Leave blank for the default model">',
      "Only used with a bring-your-own-key engine.")
    + acctField("Warmup filter tag", '<input id="dr-filter-tag" type="text" value="' + esc(warm.filter_tag || "") + '" placeholder="For example: warmup">',
      "Optional tag or label name so warmup mail can be filtered in the mailbox. Leave blank to skip filtering.")
    + acctField("Rest cycle days", '<input id="dr-rest-cycle" type="number" min="2" value="' + esc(rest.cycle_days || 7) + '">',
      "Campaign sending rests on a repeating cycle while warmup continues.")
    + acctField("Rest days per cycle", '<input id="dr-rest-days" type="number" min="0" value="' + esc(rest.enabled ? (rest.rest_days || 1) : 0) + '">',
      "Set to 0 to switch rest days off.")
    + "</div>"
    + '<div class="check-row"><input id="dr-weekday-only" type="checkbox"' + (warm.weekday_only ? " checked" : "") + '>'
    + '<div><label for="dr-weekday-only">Warmup on weekdays only</label>'
    + '<p class="help">Pause warmup at weekends if your sending is business-hours only.</p></div></div>'
    + "</div>";
}
function renderAcctDrawer() {
  var d = acctDrawerState();
  var m = acctById(d.id);
  if (!m) { closeForm(); return; }
  var rows = acctFiltered();
  var idx = -1;
  rows.forEach(function (r, i) { if (r.id === m.id) idx = i; });
  var health = Math.max(0, Math.min(100, Number(m.health_score) || 0));
  var body = "";
  if (d.tab === "analytics") body = acctAnalyticsHtml(m);
  else {
    body = '<div class="drawer-tabs">'
      + '<button class="' + (d.settingsTab === "account" ? "active" : "") + '" onclick="acctDrawerSettingsTab(' + q("account") + ')">Account</button>'
      + '<button class="' + (d.settingsTab === "warmup" ? "active" : "") + '" onclick="acctDrawerSettingsTab(' + q("warmup") + ')">Warmup</button>'
      + "</div>"
      + (d.settingsTab === "account" ? acctAccountSettingsHtml(m) : acctWarmupSettingsHtml(m))
      + '<div class="drawer-foot"><button class="btn" onclick="acctDrawerSave()">Save changes</button>'
      + '<button class="btn-ghost" onclick="acctDrawerCancel()">Cancel</button>'
      + '<span class="muted" id="drawer-dirty-note">' + (d.dirty ? "Unsaved changes" : "") + "</span></div>";
  }
  el("modal-root").innerHTML = '<div class="drawer-backdrop" onclick="acctDrawerClose()"></div>'
    + '<aside class="drawer" id="acct-drawer" role="dialog" aria-label="Account details for ' + esc(m.email) + '">'
    + '<div class="drawer-head">' + providerChip(m)
    + '<div style="min-width:0"><h2 style="margin:0;overflow-wrap:anywhere">' + esc(m.email) + "</h2>"
    + '<div class="acct-sub">' + esc(m.display_name || "No sender name") + " · " + esc(providerLabel(providerKey(m)))
    + " · Health " + health + "</div>"
    + '<div style="margin-top:6px">' + statusBadge(m.status)
    + " " + (m.warmup_enabled ? badge("Warmup on", "badge-green") : badge("Warmup off", "badge-gray"))
    + " " + (m.state === "error" ? badge("Error", "badge-red") : m.state === "alert" ? badge("Alert", "badge-amber") : badge("Healthy", "badge-green"))
    + "</div></div>"
    + '<div class="drawer-nav">'
    + '<button class="icon-action" title="Previous account" aria-label="Previous account" onclick="acctDrawerStep(-1)">' + icon("chevron-left", 18) + '</button>'
    + '<span class="muted" style="align-self:center">' + (idx >= 0 ? (idx + 1) + " of " + rows.length : "") + "</span>"
    + '<button class="icon-action" title="Next account" aria-label="Next account" onclick="acctDrawerStep(1)">' + icon("chevron-right", 18) + '</button>'
    + '<button class="icon-action" title="Close" aria-label="Close account details" onclick="acctDrawerClose()">' + icon("x", 18) + '</button>'
    + "</div></div>"
    + '<div id="drawer-confirm"></div>'
    + '<div class="segmented">'
    + '<button class="' + (d.tab === "analytics" ? "active" : "") + '" onclick="acctDrawerTab(' + q("analytics") + ')">Analytics</button>'
    + '<button class="' + (d.tab === "settings" ? "active" : "") + '" onclick="acctDrawerTab(' + q("settings") + ')">Settings</button>'
    + "</div>"
    + body
    + "</aside>";
}
function acctDrawerCancel() {
  acctDrawerGuard(function () {
    var d = acctDrawerState();
    d.dirty = false;
    d.pending = null;
    renderAcctDrawer();
  });
}
function acctDrawerSave() {
  var d = acctDrawerState();
  var m = acctById(d.id);
  if (!m) return Promise.resolve();
  var jobs = [];
  if (d.settingsTab === "account") {
    jobs.push(api("/api/mailboxes/" + m.id, { method: "PATCH",
      body: { display_name: val("dr-display-name") } }));
    jobs.push(api("/api/mailboxes/" + m.id + "/controls", { method: "PUT", body: {
      campaign_daily_limit: Number(val("dr-daily-limit") || 0),
      min_interval_minutes: Math.max(2, Number(val("dr-min-wait") || 10)),
      reply_to: val("dr-reply-to"),
      signature: el("dr-signature") ? el("dr-signature").value : "",
      custom_tracking_domain: val("dr-tracking-domain"),
      tags: val("dr-tags").split(",").map(function (t) { return t.trim(); }).filter(Boolean)
    } }));
  } else {
    var restDays = Number(val("dr-rest-days") || 0);
    jobs.push(api("/api/mailboxes/" + m.id, { method: "PATCH",
      body: { warmup_enabled: !!(el("dr-warmup-enabled") && el("dr-warmup-enabled").checked) } }));
    jobs.push(api("/api/mailboxes/" + m.id + "/controls", { method: "PUT", body: {
      warmup_daily_limit: Number(val("dr-warmup-volume") || 0),
      ramp: { mode: val("dr-ramp-mode"), start: Number(val("dr-ramp-start") || 0),
        increment: Number(val("dr-ramp-increment") || 0), ceiling: Number(val("dr-ramp-ceiling") || 0) },
      rest: { enabled: restDays > 0, cycle_days: Math.max(2, Number(val("dr-rest-cycle") || 7)),
        rest_days: Math.max(0, restDays) },
      warmup: { reply_rate: Number(val("dr-reply-rate") || 0), open_rate: Number(val("dr-open-rate") || 0),
        spam_save_rate: Number(val("dr-spam-save") || 0), pool_mix: val("dr-pool-mix"),
        ai_engine: val("dr-ai-engine"), ai_model: val("dr-ai-model"), filter_tag: val("dr-filter-tag"),
        weekday_only: !!(el("dr-weekday-only") && el("dr-weekday-only").checked) }
    } }));
  }
  return Promise.all(jobs).then(function () {
    var pending = d.pending;
    d.dirty = false;
    d.pending = null;
    toast("Settings saved for " + m.email + ".", "success");
    return refreshAccounts().then(function () {
      if (pending) pending();
      else if (window._drawer) renderAcctDrawer();
    });
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function acctDrawerConnection(index) {
  acctDrawerGuard(function () {
    window._drawer = null;
    editMailbox(index);
  });
}
function acctDrawerPool(join) {
  var d = acctDrawerState();
  var m = acctById(d.id);
  if (!m) return;
  var call = join
    ? api("/api/pool/enroll", { method: "POST", body: { mailbox_id: m.id, tier: m.pool_tier || "regular" } })
    : api("/api/pool/unenroll", { method: "POST", body: { mailbox_id: m.id } });
  call.then(function () {
    toast(join ? "Mailbox enrolled in the global warmup pool." : "Mailbox removed from the global warmup pool.", "success");
    return refreshAccounts();
  }).then(function () { if (window._drawer) renderAcctDrawer(); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function acctDrawerDanger(kind) {
  var d = acctDrawerState();
  var m = acctById(d.id);
  var box = el("drawer-danger-confirm");
  if (!m || !box) return;
  var text = kind === "disconnect"
    ? "Disconnect " + m.email + "? Warmbly will stop sending and syncing through it until you reconnect."
    : "Remove " + m.email + " permanently? Its stored credentials will be deleted"
      + (m.campaigns.length ? " and it will stop sending for " + m.campaigns.length + (m.campaigns.length === 1 ? " campaign." : " campaigns.") : ".");
  box.innerHTML = '<div class="error" style="margin-top:14px">' + esc(text)
    + '<div class="row" style="margin-top:10px"><button class="btn-danger btn-sm" onclick="acctDrawerDangerConfirm(' + q(kind) + ')">'
    + (kind === "disconnect" ? "Disconnect" : "Remove account") + "</button>"
    + '<button class="btn-ghost btn-sm" onclick="acctDrawerDangerCancel()">Keep account</button></div></div>';
}
function acctDrawerDangerCancel() {
  var box = el("drawer-danger-confirm");
  if (box) box.innerHTML = "";
}
function acctDrawerDangerConfirm(kind) {
  var d = acctDrawerState();
  var m = acctById(d.id);
  if (!m) return;
  var call = kind === "disconnect"
    ? api("/api/mailboxes/" + m.id + "/disconnect", { method: "POST", body: {} })
    : api("/api/mailboxes/" + m.id, { method: "DELETE" });
  call.then(function () {
    toast(kind === "disconnect" ? "Mailbox disconnected." : "Mailbox removed.", "success");
    window._drawer = null;
    closeForm();
    refreshTransport();
    return refreshAccounts();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function acctCloseKebab() {
  var menu = el("acct-kebab-menu");
  if (menu) menu.remove();
  var backdrop = el("acct-kebab-backdrop");
  if (backdrop) backdrop.remove();
}
function acctKebab(event, id) {
  event.stopPropagation();
  acctCloseKebab();
  var m = acctById(id);
  if (!m) return;
  var index = acctState().all.indexOf(m);
  var items = [
    ["Edit Settings", "openAcctDrawer(" + q(id) + "," + q("settings") + ")"],
    ["View Analytics", "openAcctDrawer(" + q(id) + "," + q("analytics") + ")"],
    ["Send Test Email", "acctSendTestModal(" + q(id) + ")"],
    ["Test connection", "testMailbox(" + q(id) + ")"],
    ["Sync now", "syncMailbox(" + q(id) + ")"],
    ["Reconnect", "acctReconnect(" + q(id) + ")"],
    ["Connection settings", "editMailbox(" + index + ")"],
    [m.pool_enrolled ? "Leave global pool" : "Join global pool",
      m.pool_enrolled ? "poolUnenroll(" + q(id) + ")" : "acctJoinPool(" + q(id) + ")"],
    ["Remove", "deleteMailbox(" + q(id) + ")", "danger"]
  ];
  var backdrop = document.createElement("div");
  backdrop.id = "acct-kebab-backdrop";
  backdrop.style.cssText = "position:fixed;inset:0;z-index:94";
  backdrop.onclick = acctCloseKebab;
  document.body.appendChild(backdrop);
  var menu = document.createElement("div");
  menu.id = "acct-kebab-menu";
  menu.className = "kebab-menu";
  menu.innerHTML = items.map(function (item) {
    return '<button class="' + (item[2] || "") + '" onclick="acctCloseKebab();' + item[1] + '">' + esc(item[0]) + "</button>";
  }).join("");
  document.body.appendChild(menu);
  var rect = event.currentTarget.getBoundingClientRect();
  var left = Math.max(8, Math.min(rect.right - 220, window.innerWidth - 228));
  var top = Math.min(rect.bottom + 6, window.innerHeight - menu.offsetHeight - 8);
  menu.style.left = left + "px";
  menu.style.top = Math.max(8, top) + "px";
}
function acctJoinPool(id) {
  api("/api/pool/enroll", { method: "POST", body: { mailbox_id: id, tier: "regular" } }).then(function () {
    toast("Mailbox enrolled in the global warmup pool.", "success");
    return refreshAccounts();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function acctReconnect(id) {
  var m = acctById(id);
  if (!m) return;
  if (providerKey(m) === "google") { connectOAuth(id, "gmail"); return; }
  if (providerKey(m) === "microsoft") { connectOAuth(id, "microsoft"); return; }
  api("/api/mailboxes/bulk", { method: "POST", body: { action: "reconnect", ids: [id] } }).then(function () {
    toast("Reconnect check finished for " + m.email + ". Run Test connection to confirm sending works.", "success");
    return refreshAccounts();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function acctSendTestModal(id) {
  var m = acctById(id);
  if (!m) return;
  openModal("Send test email", '<p class="sub">Send a test message from <strong>' + esc(m.email) + "</strong> to check delivery.</p>"
    + '<label>Send to</label><input id="test-to" type="email" value="' + esc(me && me.email ? me.email : "") + '" placeholder="you@company.com">'
    + '<label>Subject</label><input id="test-subject" type="text" value="' + esc("Warmbly test email from " + m.email) + '">'
    + '<label>Message</label><textarea id="test-body" rows="4">This is a test email from ' + esc(m.email) + ", sent from Warmbly Email Accounts. If it landed in your inbox, sending is working.</textarea>"
    + '<div id="test-result"></div>'
    + '<div class="row" style="margin-top:18px"><button class="btn" id="test-send-btn" onclick="acctSendTest(' + q(id) + ')">Send test email</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Close</button></div>');
}
function acctSendTest(id) {
  var to = val("test-to");
  var result = el("test-result");
  var btn = el("test-send-btn");
  if (!to) { if (result) result.innerHTML = '<div class="error">Enter an address to send the test to.</div>'; return; }
  if (btn) btn.disabled = true;
  if (result) result.innerHTML = '<p class="muted" style="margin-top:12px">Sending…</p>';
  api("/api/mailboxes/" + id + "/send-test", { method: "POST", body: {
    to: to, subject: val("test-subject"), body: el("test-body") ? el("test-body").value : ""
  } }).then(function (r) {
    if (btn) btn.disabled = false;
    if (result) {
      result.innerHTML = r && r.ok
        ? '<div class="success">' + (r.simulated
            ? "Recorded only: this mailbox has no live transport, so the test was recorded but not delivered. Connect Google, Microsoft, or SMTP / IMAP to send for real."
            : "Test email sent to " + esc(to) + ". Check the inbox (and spam folder) for it.") + "</div>"
        : '<div class="error">The test email could not be sent' + (r && r.error ? ": " + esc(r.error) : ".") + "</div>";
    }
    refreshAccounts();
  }).catch(function (e) {
    if (btn) btn.disabled = false;
    if (result) result.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>";
  });
}
function providerPicker() {
  var rows = [
    ["google", "G", "Google / Gmail", "Connect one Google Workspace or Gmail account with OAuth, or an app password."],
    ["bulk-google", icon("upload", 18), "Bulk Google (OAuth)", "Sheet of Google email addresses, no passwords. Sign in and approve one account at a time, progress saved."],
    ["microsoft", "M", "Microsoft / Outlook", "Connect one Microsoft 365 or Outlook account with OAuth, or an app password."],
    ["bulk-microsoft", icon("upload", 18), "Bulk Microsoft (OAuth)", "Sheet of Microsoft email addresses, no passwords. Sign in and approve one account at a time, progress saved."],
    ["smtp", "@", "SMTP / IMAP", "Connect one account from any provider with SMTP sending and IMAP sync, using an app password."],
    ["bulk", icon("upload", 18), "Bulk SMTP / IMAP (CSV/XLSX)", "Sheet with hosts, usernames, and app passwords. Accounts are added and connection tested one at a time."],
    ["zoho", "Z", "Zoho Mail", "Connect one Zoho account with its SMTP and IMAP servers pre-filled."],
    ["bulk-zoho", icon("upload", 18), "Bulk Zoho (CSV/XLSX)", "Sheet of Zoho accounts with app passwords. Zoho servers are pre-filled when hosts are blank."],
    ["dfy", icon("mail", 18), "Buy DFY inboxes", "Order done-for-you domains and inboxes, set up with DNS and warmup."]
  ];
  openModal("Choose your email provider", '<p class="sub" style="margin-bottom:16px">Pick where this inbox lives. Warmup can start as soon as it connects, and credentials are encrypted and never shown again.</p>'
    + rows.map(function (r) {
        return '<button class="provider-row" onclick="chooseProvider(' + q(r[0]) + ')">'
          + '<span class="provider-chip provider-' + (r[0] === "bulk" || r[0] === "dfy" ? "other" : r[0]) + '">' + r[1] + "</span>"
          + "<span><strong>" + esc(r[2]) + '</strong><div class="acct-sub">' + esc(r[3]) + "</div></span>"
          + '<span class="chev" aria-hidden="true">' + icon("chevron-right", 18) + '</span></button>';
      }).join("")
    + '<div class="row" style="margin-top:8px"><button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
}
function chooseProvider(kind) {
  if (kind === "dfy") { closeForm(); go("provisioning"); return; }
  if (kind === "bulk") { bulkImportModal(); return; }
  if (kind === "bulk-zoho") { bulkImportModal("zoho"); return; }
  if (kind === "bulk-microsoft") { oauthQueueModal("microsoft"); return; }
  if (kind === "bulk-google") { oauthQueueModal("google"); return; }
  newMailbox(kind);
}
function acctParseCsv(text) {
  var rows = [], row = [], field = "", quoted = false;
  var source = String(text || "");
  for (var i = 0; i < source.length; i++) {
    var ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === NL || ch === String.fromCharCode(13)) {
      if (ch === String.fromCharCode(13) && source[i + 1] === NL) i++;
      row.push(field); field = "";
      if (row.some(function (c) { return c.trim() !== ""; })) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some(function (c) { return c.trim() !== ""; })) rows.push(row);
  if (!rows.length) return [];
  var headers = rows[0].map(function (h) { return h.trim().toLowerCase().replace(/\s+/g, "_"); });
  return rows.slice(1).map(function (r) {
    var obj = {};
    headers.forEach(function (h, idx) { obj[h] = String(r[idx] == null ? "" : r[idx]).trim(); });
    return obj;
  });
}
function bulkProviderOf(r) {
  var named = String(r.provider || "").toLowerCase().replace(/[\s-]+/g, "_");
  var aliases = { microsoft: "microsoft", outlook: "microsoft", office365: "microsoft", office_365: "microsoft",
    m365: "microsoft", microsoft_365: "microsoft", exchange: "microsoft", hotmail: "microsoft",
    google: "google", gmail: "google", workspace: "google", google_workspace: "google",
    zoho: "zoho", smtp: "smtp", imap: "smtp", custom: "smtp", other: "smtp" };
  if (aliases[named]) return aliases[named];
  var hosts = String(r.smtp_host || "") + " " + String(r.imap_host || "");
  if (/office365|outlook/i.test(hosts)) return "microsoft";
  if (/gmail|google/i.test(hosts)) return "google";
  if (/zoho/i.test(hosts)) return "zoho";
  var domain = String(r.email || "").split("@")[1] || "";
  domain = domain.toLowerCase();
  if (domain === "gmail.com" || domain === "googlemail.com") return "google";
  if (["outlook.com", "hotmail.com", "live.com", "msn.com"].indexOf(domain) >= 0) return "microsoft";
  if (domain.indexOf("zoho.") === 0) return "zoho";
  return "smtp";
}
function bulkProviderLabel(key) {
  return { microsoft: "Microsoft / Outlook", google: "Google / Gmail", zoho: "Zoho", smtp: "SMTP / IMAP" }[key] || key;
}
function bulkPresetHost(r) {
  if (r.smtp_host) return r.smtp_host;
  return { microsoft: "smtp.office365.com", google: "smtp.gmail.com", zoho: "smtp.zoho.com" }[bulkProviderOf(r)] || "Recorded only";
}
function bulkImportModal(providerHint) {
  window._bulkFilePayload = null;
  window._bulkStop = false;
  openModal(providerHint === "zoho" ? "Bulk Zoho import" : "Bulk SMTP / IMAP import",
    '<p class="sub">Upload a CSV or XLSX file, or paste CSV, with a header row: <strong>email, provider, display_name, smtp_host, smtp_port, imap_host, imap_port, username, password, daily_cap</strong>. '
    + "Provider can be microsoft, google, zoho, or smtp. Leave hosts and ports blank for Microsoft, Google, and Zoho accounts and they are filled in for you, and the username defaults to the email address. "
    + (providerHint === "zoho" ? "For Zoho rows, set provider to zoho and use a Zoho app password. " : "")
    + "Accounts are added and connection tested one at a time, and warmup starts for the ones that pass.</p>"
    + '<p class="sub">For Microsoft and Google accounts, use an app password, not the main account password. Basic authentication may be disabled by the tenant or account settings, in which case the connection test will fail with the reason shown and you can connect that account with OAuth instead. '
    + "Bulk import uses app passwords over SMTP and IMAP because OAuth consent has to be given one account at a time.</p>"
    + '<p class="sub">Passwords are encrypted on import and never shown again.</p>'
    + '<div class="row" style="margin-bottom:12px"><button class="btn-ghost btn-sm" onclick="bulkImportTemplate()">Download CSV template</button></div>'
    + '<label>CSV or XLSX file</label><input id="bulk-file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onchange="bulkImportFile(this)">'
    + '<div id="bulk-file-status" class="muted" style="margin-top:6px"></div>'
    + '<label>Or paste CSV</label><textarea id="bulk-csv" rows="8" oninput="window._bulkFilePayload=null" placeholder="email,provider,display_name,smtp_host,smtp_port,imap_host,imap_port,username,password,daily_cap"></textarea>'
    + '<div id="bulk-preview"></div>'
    + '<div id="bulk-progress"></div>'
    + '<div class="row" style="margin-top:18px"><button class="btn-ghost" onclick="bulkImportPreview()">Preview</button>'
    + '<button class="btn" id="bulk-submit" onclick="bulkImportSubmit()">Import accounts</button>'
    + '<button class="btn-ghost" id="bulk-stop" style="display:none" onclick="window._bulkStop=true">Stop after this account</button>'
    + '<button class="btn-ghost" onclick="providerPicker()">Back</button></div>', true);
}
function bulkImportTemplate() {
  var lines = [
    "email,provider,display_name,smtp_host,smtp_port,imap_host,imap_port,username,password,daily_cap",
    "you@yourcompany.com,microsoft,Your Name,,,,,,your-app-password,30",
    "you@yourcompany.com,google,Your Name,,,,,,your-app-password,30",
    "you@yourcompany.com,smtp,Your Name,smtp.yourcompany.com,587,imap.yourcompany.com,993,you@yourcompany.com,your-app-password,30"
  ];
  var blob = new Blob([lines.join(NL) + NL], { type: "text/csv" });
  var a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "mailbox-import-template.csv";
  a.click();
  URL.revokeObjectURL(a.href);
}
function bulkImportFile(input) {
  var file = input.files && input.files[0];
  if (!file) return;
  var status = el("bulk-file-status");
  var isXlsx = String(file.name || "").toLowerCase().slice(-5) === ".xlsx";
  var reader = new FileReader();
  reader.onload = function () {
    if (isXlsx) {
      var bytes = new Uint8Array(reader.result);
      var bin = "";
      for (var i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      window._bulkFilePayload = { file_base64: btoa(bin), filename: file.name };
      if (el("bulk-csv")) el("bulk-csv").value = "";
    } else {
      window._bulkFilePayload = null;
      if (el("bulk-csv")) el("bulk-csv").value = String(reader.result || "");
    }
    if (status) status.textContent = "Selected file: " + file.name;
    bulkImportPreview();
  };
  reader.onerror = function () { toast("That file could not be read. Paste the CSV instead.", "error"); };
  if (isXlsx) reader.readAsArrayBuffer(file); else reader.readAsText(file);
}
function bulkPreviewTable(rows) {
  var seen = {};
  var preview = rows.slice(0, 20).map(function (r) {
    var email = String(r.email || "").toLowerCase();
    var problem = r.error ? String(r.error).replace(/_/g, " ") : "";
    if (!problem && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) problem = "Invalid email address";
    else if (!problem && seen[email]) problem = "Duplicate in this file";
    else if (!problem && acctState().all.some(function (m) { return m.email.toLowerCase() === email; })) problem = "Already connected";
    seen[email] = 1;
    var provider = r.provider && bulkProviderLabel(r.provider) ? r.provider : bulkProviderOf(r);
    return "<tr><td>" + esc(email || "(blank)") + "</td><td>" + esc(bulkProviderLabel(provider)) + "</td><td>"
      + esc(r.smtp_host || bulkPresetHost(r)) + "</td><td>"
      + (problem ? badge(problem, "badge-amber") : badge("Ready", "badge-green")) + "</td></tr>";
  });
  return '<p class="muted" style="margin-top:14px">' + rows.length + (rows.length === 1 ? " account" : " accounts")
    + " found" + (rows.length > 20 ? ", showing the first 20" : "") + ".</p>"
    + table(["Email", "Provider", "SMTP host", "Status"], preview);
}
function bulkImportPreview() {
  var box = el("bulk-preview");
  if (window._bulkFilePayload) {
    if (box) box.innerHTML = '<p class="muted" style="margin-top:14px">Reading the spreadsheet.</p>';
    return api("/api/mailboxes/import-csv", { method: "POST",
      body: { file_base64: window._bulkFilePayload.file_base64, filename: window._bulkFilePayload.filename, preview: true } })
      .then(function (r) {
        var rows = (r && r.preview) || [];
        window._bulkPreviewCount = rows.length;
        if (box) box.innerHTML = rows.length ? bulkPreviewTable(rows)
          : '<div class="error">Add a file with a header row and at least one account.</div>';
        return rows;
      }).catch(function (e) {
        if (box) box.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>";
        return [];
      });
  }
  var rows = acctParseCsv(el("bulk-csv") ? el("bulk-csv").value : "");
  if (!box) return rows;
  if (!rows.length) {
    box.innerHTML = '<div class="error">Add a CSV or XLSX file with a header row and at least one account.</div>';
    return rows;
  }
  box.innerHTML = bulkPreviewTable(rows);
  return rows;
}
function bulkProgress(done, total, label) {
  var box = el("bulk-progress");
  if (!box) return;
  var pct = total ? Math.round((done / total) * 100) : 0;
  box.innerHTML = '<p class="muted" style="margin-top:14px">' + esc(label) + " (" + done + " of " + total + ")</p>"
    + '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%"></div></div>';
}
function bulkResultRows(results) {
  return results.map(function (f) {
    var state = f.connection_ok === true ? badge("Connected, warmup on", "badge-green")
      : f.connection_ok === false ? badge("Connection failed", "badge-amber")
      : f.ok ? badge("Imported", "badge-green") : badge("Skipped", "badge-amber");
    var retry = f.connection_ok === false && f.id
      ? ' <button class="btn-ghost btn-sm" onclick="bulkRetryOne(' + q(f.id) + ', this)">Retry</button>' : "";
    return '<div class="kv"><span>' + esc(f.email || "(blank)") + ' <span class="muted">'
      + esc(bulkProviderLabel(f.provider || "smtp")) + "</span></span><span>" + state + retry
      + (f.error ? '<div class="muted">' + esc(String(f.error).replace(/_/g, " ")) + "</div>" : "")
      + "</span></div>";
  }).join("");
}
function bulkRetryOne(id, btn) {
  if (btn) { btn.disabled = true; btn.textContent = "Retrying"; }
  api("/api/mailboxes/import-retry", { method: "POST", body: { ids: [id] } }).then(function (r) {
    var row = ((r && r.results) || [])[0] || {};
    if (row.connection_ok) toast("Connected. Warmup is on for " + (row.email || "that account") + ".", "success");
    else toast("Still failing: " + String(row.error || "connection test failed").replace(/_/g, " "), "error");
    refreshAccounts();
  }).catch(formError).then(function () { if (btn) { btn.disabled = false; btn.textContent = "Retry"; } });
}
function bulkImportSubmit() {
  var submit = el("bulk-submit");
  var stop = el("bulk-stop");
  window._bulkStop = false;
  var finish = function (results, total) {
    if (submit) submit.disabled = false;
    if (stop) stop.style.display = "none";
    var connected = results.filter(function (r) { return r.connection_ok === true; }).length;
    var failed = results.filter(function (r) { return r.connection_ok === false; });
    var skipped = results.filter(function (r) { return !r.ok; }).length;
    bulkProgress(results.length, total, "Import finished");
    showResult("Bulk import finished",
      '<p class="sub">' + connected + " connected with warmup on, " + failed.length
      + " failed the connection test, " + skipped + " skipped, out of " + total + " accounts.</p>"
      + bulkResultRows(results)
      + (failed.length ? '<div class="row" style="margin-top:14px"><button class="btn-ghost" onclick="bulkRetryFailed()">Retry failed accounts</button></div>' : ""));
    window._bulkFailedIds = failed.map(function (r) { return r.id; }).filter(Boolean);
    refreshAccounts();
  };
  var run = function (total, makeBody) {
    if (!total) { toast("Add a CSV or XLSX file with a header row and at least one account.", "error"); return; }
    if (submit) submit.disabled = true;
    if (stop) stop.style.display = "";
    var results = [];
    var step = function (index) {
      if (index >= total || window._bulkStop) { finish(results, total); return; }
      bulkProgress(index, total, "Adding and testing account " + (index + 1));
      api("/api/mailboxes/import-csv", { method: "POST", body: makeBody(index) }).then(function (r) {
        ((r && r.results) || []).forEach(function (row) { results.push(row); });
        bulkProgress(index + 1, total, "Adding and testing accounts");
        step(index + 1);
      }).catch(function (e) {
        results.push({ email: "", ok: false, error: String(e.message || e) });
        step(index + 1);
      });
    };
    step(0);
  };
  if (window._bulkFilePayload) {
    var payload = window._bulkFilePayload;
    api("/api/mailboxes/import-csv", { method: "POST",
      body: { file_base64: payload.file_base64, filename: payload.filename, preview: true } })
      .then(function (r) {
        var total = (r && r.count) || 0;
        run(total, function (index) {
          return { file_base64: payload.file_base64, filename: payload.filename, offset: index, limit: 1 };
        });
      }).catch(formError);
    return;
  }
  var rows = acctParseCsv(el("bulk-csv") ? el("bulk-csv").value : "");
  run(rows.length, function (index) { return { rows: [rows[index]] }; });
}
function bulkRetryFailed() {
  var ids = window._bulkFailedIds || [];
  if (!ids.length) return;
  api("/api/mailboxes/import-retry", { method: "POST", body: { ids: ids } }).then(function (r) {
    var results = (r && r.results) || [];
    showResult("Retry finished",
      '<p class="sub">' + (r.connected || 0) + " connected with warmup on, " + (r.failed || 0) + " still failing.</p>"
      + bulkResultRows(results.map(function (row) {
          return { email: row.email, provider: row.provider, id: row.id, ok: row.ok,
            connection_ok: row.connection_ok, error: row.error };
        })));
    window._bulkFailedIds = results.filter(function (row) { return row.connection_ok === false; })
      .map(function (row) { return row.id; }).filter(Boolean);
    refreshAccounts();
  }).catch(formError);
}
function oauthQueueModal(provider) {
  window._oqProvider = provider === "google" ? "google" : "microsoft";
  window._oqFilePayload = null;
  var isMs = window._oqProvider === "microsoft";
  openModal("Bulk " + (isMs ? "Microsoft" : "Google") + " OAuth sign-in",
    '<p class="sub">Upload or paste a list of ' + (isMs ? "Microsoft 365 or Outlook" : "Google Workspace or Gmail")
    + " email addresses. No passwords go in the sheet. Accounts are connected one at a time: you sign in and approve consent for each account, "
    + "Warmbly tests the connection, turns warmup on, and moves to the next account. You can pause, skip, retry, and resume later, progress is saved.</p>"
    + '<label>Provider</label><select id="oq-provider" onchange="oauthQueueModal(this.value)">'
    + '<option value="microsoft"' + (isMs ? " selected" : "") + ">Microsoft 365 / Outlook</option>"
    + '<option value="google"' + (!isMs ? " selected" : "") + ">Google Workspace / Gmail</option></select>"
    + '<label>CSV or XLSX file with an email column</label><input id="oq-file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onchange="oauthQueueFile(this)">'
    + '<div id="oq-file-status" class="muted" style="margin-top:6px"></div>'
    + '<label>Or paste email addresses, one per line</label><textarea id="oq-emails" rows="6" oninput="window._oqFilePayload=null" placeholder="name@yourcompany.com"></textarea>'
    + '<div class="row" style="margin-top:14px"><button class="btn" onclick="oauthQueueCreate()">Add to queue</button>'
    + '<button class="btn-ghost" onclick="oauthQueueLoad()">Resume existing queue</button></div>'
    + '<div id="oq-list" style="margin-top:16px"></div>'
    + (isMs
      ? '<h3 style="margin-top:20px">Microsoft 365 admin consent</h3>'
        + '<p class="sub">If your tenant requires admin approval, a Microsoft 365 admin can grant consent once for the whole tenant. '
        + "Enter the tenant domain, open the consent link, and approve. Each mailbox still signs in through the queue above, "
        + "because consent alone does not create a sign-in token for every mailbox.</p>"
        + '<label>Tenant domain or ID</label><input id="oq-tenant" type="text" placeholder="yourcompany.com">'
        + '<div class="row" style="margin-top:10px"><button class="btn-ghost" onclick="oauthAdminConsent()">Open admin consent</button></div>'
        + '<p class="help">Azure setup: register an app in Microsoft Entra ID, add the redirect URI shown in Settings, System and Providers, '
        + "add delegated Microsoft Graph permissions Mail.Send, Mail.ReadWrite, User.Read, and offline_access, create a client secret, "
        + "then paste the client ID and secret in Settings, System and Providers. Secrets are stored encrypted.</p>"
      : '<h3 style="margin-top:20px">Google Workspace admin options</h3>'
        + '<p class="sub">Each account signs in through the queue above. Domain-wide delegation is the admin alternative: a Google Workspace '
        + "super admin authorizes a service account once in the Admin console, after which domain mailboxes can be added without individual sign-in. "
        + "That path needs a service account key, which is not configured yet, so use the queue above for now.</p>"
        + '<p class="help">Google setup: create an OAuth client in Google Cloud, add the redirect URI shown in Settings, System and Providers, '
        + "enable the Gmail API, request the gmail.send and gmail.modify scopes, then paste the client ID and secret in Settings, System and Providers. "
        + "Secrets are stored encrypted. For domain-wide delegation, authorize the service account client ID in Admin console, Security, API controls, "
        + "Domain-wide delegation, with the same Gmail scopes.</p>")
    + '<div class="row" style="margin-top:18px"><button class="btn-ghost" onclick="providerPicker()">Back</button></div>', true);
  oauthQueueLoad();
}
function oauthQueueFile(input) {
  var file = input.files && input.files[0];
  if (!file) return;
  var isXlsx = String(file.name || "").toLowerCase().slice(-5) === ".xlsx";
  var reader = new FileReader();
  reader.onload = function () {
    if (isXlsx) {
      var bytes = new Uint8Array(reader.result);
      var bin = "";
      for (var i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      window._oqFilePayload = { file_base64: btoa(bin), filename: file.name };
      if (el("oq-emails")) el("oq-emails").value = "";
    } else {
      window._oqFilePayload = null;
      if (el("oq-emails")) el("oq-emails").value = String(reader.result || "");
    }
    var status = el("oq-file-status");
    if (status) status.textContent = "Selected file: " + file.name;
  };
  reader.onerror = function () { toast("That file could not be read.", "error"); };
  if (isXlsx) reader.readAsArrayBuffer(file); else reader.readAsText(file);
}
function oauthQueueCreate() {
  var body = { provider: window._oqProvider };
  if (window._oqFilePayload) {
    body.file_base64 = window._oqFilePayload.file_base64;
    body.filename = window._oqFilePayload.filename;
  } else {
    body.text = el("oq-emails") ? el("oq-emails").value : "";
    if (!body.text.trim()) { toast("Add a file or paste email addresses first.", "error"); return; }
  }
  api("/api/mailboxes/oauth-queue", { method: "POST", body: body }).then(function (r) {
    toast((r.total || 0) + " accounts in the queue.", "success");
    oauthQueueLoad();
  }).catch(formError);
}
function oauthQueueLoad() {
  var box = el("oq-list");
  if (!box) return;
  api("/api/mailboxes/oauth-queue?provider=" + encodeURIComponent(window._oqProvider)).then(function (r) {
    var items = (r && r.items) || [];
    window._oqItems = items;
    if (!items.length) {
      box.innerHTML = '<p class="muted">No accounts queued yet. Add a list above to start.</p>';
      return;
    }
    var counts = r.counts || {};
    var done = counts.connected || 0;
    var pct = items.length ? Math.round((done / items.length) * 100) : 0;
    var next = items.filter(function (i) { return i.status === "pending" || i.status === "failed" || i.status === "in_progress"; })[0];
    var rows = items.map(function (i) {
      var state = i.status === "connected" ? badge("Connected, warmup on", "badge-green")
        : i.status === "in_progress" ? badge("Sign-in started", "badge-blue")
        : i.status === "failed" ? badge("Failed", "badge-amber")
        : i.status === "skipped" ? badge("Skipped", "badge-gray")
        : badge("Waiting", "badge-gray");
      var actions = "";
      if (i.status === "pending" || i.status === "failed" || i.status === "in_progress") {
        actions = '<button class="btn btn-sm" onclick="oauthQueueStart(' + q(i.id) + ')">'
          + (i.status === "pending" ? "Sign in" : "Retry sign-in") + "</button> "
          + '<button class="btn-ghost btn-sm" onclick="oauthQueueSkip(' + q(i.id) + ')">Skip</button>';
      } else if (i.status === "skipped") {
        actions = '<button class="btn-ghost btn-sm" onclick="oauthQueueStart(' + q(i.id) + ')">Sign in</button>';
      }
      return '<div class="kv"><span>' + esc(i.email)
        + (i.error ? '<div class="muted">' + esc(String(i.error).replace(/_/g, " ")) + "</div>" : "")
        + "</span><span>" + state + " " + actions + "</span></div>";
    }).join("");
    box.innerHTML = '<p class="muted">' + done + " of " + items.length + " connected.</p>"
      + '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%"></div></div>'
      + (next ? '<div class="row" style="margin:14px 0"><button class="btn" onclick="oauthQueueStart(' + q(next.id) + ')">Sign in next account: '
          + esc(next.email) + "</button></div>" : '<p class="muted" style="margin-top:14px">Queue complete.</p>')
      + rows;
  }).catch(function (e) {
    box.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>";
  });
}
function oauthQueueStart(id) {
  api("/api/mailboxes/oauth-queue/" + id + "/start", { method: "POST", body: {} }).then(function (r) {
    connectOAuth(r.mailbox_id, r.oauth_provider);
  }).catch(formError);
}
function oauthQueueSkip(id) {
  api("/api/mailboxes/oauth-queue/" + id + "/skip", { method: "POST", body: {} }).then(function () {
    oauthQueueLoad();
  }).catch(formError);
}
function oauthAdminConsent() {
  var tenant = el("oq-tenant") ? el("oq-tenant").value.trim() : "";
  if (!tenant) { toast("Enter the Microsoft tenant domain or ID first.", "error"); return; }
  api("/api/mailboxes/oauth-admin-consent-url?tenant=" + encodeURIComponent(tenant)).then(function (r) {
    if (r && r.url) location.href = r.url;
    else toast("The consent link could not be created.", "error");
  }).catch(formError);
}
function openProvidersTags() {
  var pc = acctProviderCounts();
  var tc = acctTagCounts();
  var providerRows = Object.keys(pc).sort().map(function (k) {
    return '<div class="kv"><span>' + esc(providerLabel(k)) + '</span><span><span class="muted">' + pc[k]
      + ' accounts</span> <button class="btn-ghost btn-sm" onclick="acctFilterByProvider(' + q(k) + ')">Show</button></span></div>';
  }).join("");
  var tagRows = Object.keys(tc).sort().map(function (t) {
    return '<div class="kv"><span><span class="tag-pill">' + esc(t) + '</span></span><span><span class="muted">' + tc[t]
      + ' accounts</span> <button class="btn-ghost btn-sm" onclick="acctFilterByTag(' + q(t) + ')">Show</button></span></div>';
  }).join("");
  openModal("Sender Providers & Tags",
    "<h3>Providers</h3>" + (providerRows || '<p class="muted">No accounts connected yet.</p>')
    + '<h3 style="margin-top:20px">Tags</h3>' + (tagRows || '<p class="muted">No tags yet. Select accounts in the table and use Manage tags, or add tags in an account drawer.</p>')
    + '<div class="row" style="margin-top:18px"><button class="btn-ghost" onclick="copyAllDomains()">Copy all domains</button>'
    + '<button class="btn" onclick="closeForm()">Done</button></div>', true);
}
function acctFilterByProvider(key) {
  var s = acctState();
  s.providers = [key];
  s.mode = "accounts";
  s.page = 1;
  closeForm();
  renderAcctShell();
}
function acctFilterByTag(tag) {
  var s = acctState();
  s.tags = [tag];
  s.mode = "accounts";
  s.page = 1;
  closeForm();
  renderAcctShell();
}
function openDetailedStats() {
  if (!window._dstats) window._dstats = { range: 14, provider: "", tag: "" };
  var pc = acctProviderCounts();
  var tc = acctTagCounts();
  var f = window._dstats;
  openModal("Detailed account stats",
    '<div class="acct-toolbar"><label style="margin:0">Date range</label>'
    + '<select class="inline-select" onchange="dstatsChange(' + q("range") + ', this.value)">'
    + '<option value="7"' + (f.range === 7 ? " selected" : "") + ">Last 7 days</option>"
    + '<option value="14"' + (f.range === 14 ? " selected" : "") + ">Last 14 days</option></select>"
    + '<label style="margin:0">Provider</label>'
    + '<select class="inline-select" onchange="dstatsChange(' + q("provider") + ', this.value)">'
    + '<option value="">All providers</option>'
    + Object.keys(pc).sort().map(function (k) {
        return '<option value="' + esc(k) + '"' + (f.provider === k ? " selected" : "") + ">" + esc(providerLabel(k)) + " (" + pc[k] + ")</option>";
      }).join("") + "</select>"
    + '<label style="margin:0">Tag</label>'
    + '<select class="inline-select" onchange="dstatsChange(' + q("tag") + ', this.value)">'
    + '<option value="">All tags</option>'
    + Object.keys(tc).sort().map(function (t) {
        return '<option value="' + esc(t) + '"' + (f.tag === t ? " selected" : "") + ">" + esc(t) + " (" + tc[t] + ")</option>";
      }).join("") + "</select>"
    + '<span class="spacer"></span><button class="btn-ghost btn-sm" onclick="dstatsExport()">Export CSV</button></div>'
    + '<div id="dstats-body"></div>'
    + '<div class="row" style="margin-top:16px"><button class="btn" onclick="closeForm()">Done</button></div>', true);
  var modal = document.querySelector(".modal");
  if (modal) modal.classList.add("modal-xl");
  renderDetailedStats();
}
function dstatsAccounts() {
  var f = window._dstats || { range: 14, provider: "", tag: "" };
  return acctState().all.filter(function (m) {
    if (f.provider && providerKey(m) !== f.provider) return false;
    if (f.tag && m.tags.indexOf(f.tag) < 0) return false;
    return true;
  });
}
function dstatsChange(key, value) {
  window._dstats[key] = key === "range" ? Number(value) : value;
  renderDetailedStats();
}
function renderDetailedStats() {
  var box = el("dstats-body");
  if (!box) return;
  var f = window._dstats;
  var accounts = dstatsAccounts();
  var byDate = {};
  var totals = { warmup_sent: 0, inbox: 0, spam: 0, campaign_sent: 0, replies: 0, bounces: 0 };
  accounts.forEach(function (m) {
    acctSeriesSlice(m, f.range).forEach(function (d) {
      if (!byDate[d.date]) byDate[d.date] = { date: d.date, warmup_sent: 0, warmup_inbox: 0, warmup_spam: 0, campaign_sent: 0, replies: 0, bounces: 0 };
      var row = byDate[d.date];
      row.warmup_sent += d.warmup_sent; row.warmup_inbox += d.warmup_inbox;
      row.warmup_spam += d.warmup_spam; row.campaign_sent += d.campaign_sent;
      row.replies += d.replies; row.bounces += d.bounces;
    });
  });
  var rows = Object.keys(byDate).sort().map(function (k) { return byDate[k]; });
  rows.forEach(function (d) {
    totals.warmup_sent += d.warmup_sent; totals.inbox += d.warmup_inbox;
    totals.spam += d.warmup_spam; totals.campaign_sent += d.campaign_sent;
    totals.replies += d.replies; totals.bounces += d.bounces;
  });
  var deliverability = totals.inbox + totals.spam > 0
    ? Math.round((totals.inbox / (totals.inbox + totals.spam)) * 1000) / 10 : null;
  var replyRate = totals.campaign_sent > 0
    ? Math.round((totals.replies / totals.campaign_sent) * 1000) / 10 : null;
  var errors = accounts.filter(function (m) { return m.state === "error"; }).length;
  var espTotals = {};
  accounts.forEach(function (m) {
    m.esp_breakdown_7d.forEach(function (b) {
      if (!espTotals[b.esp]) espTotals[b.esp] = { esp: b.esp, sent: 0, inbox: 0, spam: 0 };
      espTotals[b.esp].sent += b.sent;
      espTotals[b.esp].inbox += b.inbox;
      espTotals[b.esp].spam += b.spam;
    });
  });
  var espRows = Object.keys(espTotals).sort().map(function (k) {
    var b = espTotals[k];
    var score = b.inbox + b.spam > 0 ? Math.round((b.inbox / (b.inbox + b.spam)) * 1000) / 10 : null;
    return "<tr><td>" + esc(b.esp) + "</td><td>" + b.sent + "</td><td>" + b.inbox + "</td><td>" + b.spam + "</td><td>" + metricHtml(score, 90, 80) + "</td></tr>";
  });
  box.innerHTML = '<div class="kpi-row">'
    + '<div class="kpi"><div class="kpi-label">Accounts</div><div class="kpi-value">' + accounts.length + '</div><div class="kpi-note">Matching these filters</div></div>'
    + '<div class="kpi"><div class="kpi-label">Warmup sent</div><div class="kpi-value">' + totals.warmup_sent + '</div><div class="kpi-note">Last ' + f.range + " days</div></div>"
    + '<div class="kpi"><div class="kpi-label">Deliverability</div><div class="kpi-value">' + pctText(deliverability) + '</div><div class="kpi-note">' + totals.inbox + " inbox · " + totals.spam + " spam</div></div>"
    + '<div class="kpi"><div class="kpi-label">Reply rate</div><div class="kpi-value">' + pctText(replyRate) + '</div><div class="kpi-note">' + totals.replies + " replies from " + totals.campaign_sent + " campaign sends</div></div>"
    + '<div class="kpi kpi-error"><div class="kpi-label">Errors</div><div class="kpi-value">' + errors + '</div><div class="kpi-note">Accounts needing reconnection or review</div></div>'
    + "</div>"
    + '<div class="card"><h3>Warmup volume and placement</h3>'
    + (rows.length ? acctChartHtml(rows, "warmup") : '<p class="muted">No warmup activity in this range yet.</p>')
    + '<div class="legend"><span><span class="legend-dot" style="background:#22c55e"></span>Inbox</span>'
    + '<span><span class="legend-dot" style="background:#ef4444"></span>Spam (rescued)</span></div></div>'
    + '<div class="card"><h3>Receiving provider breakdown (7 days)</h3>'
    + (espRows.length ? table(["Provider", "Sent", "Inbox", "Spam", "Deliverability"], espRows)
      : '<p class="muted" style="margin:0">No warmup placement data yet.</p>')
    + "</div>";
}
function dstatsExport() {
  var f = window._dstats;
  var rows = [["email", "provider", "status", "warmup_sent", "campaign_sent", "replies", "bounces", "deliverability_7d", "health_score"]];
  dstatsAccounts().forEach(function (m) {
    var slice = acctSeriesSlice(m, f.range);
    var sum = function (key) { return slice.reduce(function (s, d) { return s + (d[key] || 0); }, 0); };
    rows.push([m.email, providerLabel(providerKey(m)), acctStatusLabel(m), sum("warmup_sent"),
      sum("campaign_sent"), sum("replies"), sum("bounces"), m.deliverability_7d, m.health_score]);
  });
  acctDownloadCsv("email-account-stats.csv", rows);
  toast("Detailed stats exported to CSV.", "success");
}
function acctMetricLabel(metric) {
  return {
    bounce_rate_3d: "Bounce rate (3 days)",
    warmup_health_7d: "Warmup deliverability (7 days)",
    warmup_health_google_7d: "Warmup deliverability at Google (7 days)",
    warmup_health_microsoft_7d: "Warmup deliverability at Microsoft (7 days)",
    reply_rate_7d: "Reply rate (7 days)",
    reply_rate_14d: "Reply rate (14 days)",
    reply_rate_30d: "Reply rate (30 days)",
    health_score: "Health score"
  }[metric] || String(metric || "").replace(/_/g, " ");
}
function acctTriggerSummary(rule) {
  var conditions = rule.conditions || [];
  if (!conditions.length) return "No trigger set";
  return conditions.map(function (c) {
    var guard = c.min_sent != null ? c.min_sent : c.min_contacted;
    return acctMetricLabel(c.metric) + " " + (c.op || ">") + " " + c.value + "%"
      + (guard != null ? " (at least " + guard + " sends)" : "");
  }).join(rule.condition_logic === "OR" ? " or " : " and ");
}
function acctActionSummary(action) {
  action = action || {};
  var parts = [];
  if (action.notify_only) parts.push("Notify only");
  if (action.pause) parts.push("Pause account");
  if (action.throttle_pct != null) parts.push("Throttle daily limit by " + action.throttle_pct + "%");
  if (action.daily_cap != null && action.throttle_pct == null) parts.push("Set daily limit to " + action.daily_cap);
  if (action.warmup_enabled === false) parts.push("Switch warmup off");
  if (action.warmup_enabled === true) parts.push("Switch warmup on");
  if (action.spacing_minutes != null) parts.push("Wait " + action.spacing_minutes + " minutes between sends");
  if (!parts.length) parts.push("Protective limits");
  if (action.duration_days) parts.push("for " + action.duration_days + (action.duration_days === 1 ? " day" : " days") + ", then restore");
  if (action.ramp_back_days) parts.push("ramp back over " + action.ramp_back_days + (action.ramp_back_days === 1 ? " day" : " days"));
  return parts.join(" · ");
}
function acctScopeSummary(rule) {
  var scope = rule.scope_value || {};
  if (rule.scope_type === "provider") return "Provider: " + ((scope.providers || [scope.provider]).filter(Boolean).join(", ") || "any");
  if (rule.scope_type === "tags") return "Tags: " + ((scope.tags || []).join(", ") || "any");
  if (rule.scope_type === "specific") return (scope.mailbox_ids || []).length + " chosen accounts";
  return "All accounts";
}
function acctShowAutomation() {
  var s = acctState();
  s.mode = "automation";
  if (!el("acct-main")) { viewMailboxes(); return; }
  renderAcctShell();
}
function acctGoAutomation() {
  window._acctPendingMode = "automation";
  go("mailboxes");
}
function acctShowAccounts() {
  acctState().mode = "accounts";
  renderAcctShell();
}
function automationHtml() {
  var s = acctState();
  var rows = s.rules.map(function (rule) {
    return '<tr><td><span class="strong">' + esc(rule.name) + '</span><div class="acct-sub">' + esc(acctScopeSummary(rule)) + "</div></td>"
      + "<td>" + esc(acctTriggerSummary(rule)) + "</td>"
      + "<td>" + esc(acctActionSummary(rule.action)) + "</td>"
      + '<td><label class="switch" title="Switch this rule on or off"><input type="checkbox" aria-label="Rule enabled"'
      + (rule.enabled ? " checked" : "") + ' onchange="acctRuleToggle(' + q(rule.id) + ', this.checked)"><span class="switch-track"></span></label> '
      + '<span class="status-label">' + (rule.enabled ? "On" : "Off") + "</span></td>"
      + "<td>" + (rule.last_triggered_at ? fmtDate(rule.last_triggered_at) : "Never")
      + '<div class="acct-sub">' + (rule.firings || 0) + " firings · " + (rule.affected_accounts || 0) + " accounts affected</div></td>"
      + '<td><div class="row-actions"><button class="btn-ghost btn-sm" onclick="acctRuleBuilder(' + q(rule.id) + ')">Edit</button>'
      + '<button class="btn-danger btn-sm" onclick="acctRuleDelete(' + q(rule.id) + ')">Delete</button></div></td></tr>';
  });
  var recent = s.triggers.slice(0, 10).map(function (t) {
    return '<div class="kv"><span>' + esc(t.rule_name || "Automation rule") + " " + icon("arrow-right", 14) + " " + esc(t.mailbox_email || "")
      + '<div class="muted">' + fmtDate(t.created_at) + "</div></span>"
      + '<span class="muted">' + esc(acctActionSummary(t.action || {})) + "</span></div>";
  }).join("");
  return '<div class="card"><div class="row"><div><h2 style="margin-bottom:4px">Automation rules</h2>'
    + '<p class="sub">Protect sender reputation automatically. When an account crosses a threshold, Warmbly pauses, throttles, or switches warmup off, then restores the account after the recovery period.</p></div>'
    + '<span class="spacer"></span>'
    + '<button class="btn-ghost" onclick="acctShowAccounts()">Back to accounts</button>'
    + '<button class="btn-ghost" onclick="acctRuleEvaluate()">Preview matches</button>'
    + '<button class="btn" onclick="acctRuleBuilder()">New Automation Rule</button></div>'
    + (rows.length
      ? '<div style="margin-top:16px">' + table(["Rule", "Trigger", "Action and recovery", "Status", "Last fired", "Actions"], rows) + "</div>"
      : '<div class="empty-state"><h3>No automation rules yet</h3>'
        + '<p class="sub">Create a rule such as: bounce rate above 5% over 3 days throttles the daily limit by half for 3 days, then restores it.</p>'
        + '<div class="row" style="justify-content:center;margin-top:16px"><button class="btn" onclick="acctRuleBuilder()">New Automation Rule</button></div></div>')
    + (recent ? '<h3 style="margin-top:20px">Recent firings</h3>' + recent : "")
    + "</div>";
}
function acctRuleById(id) {
  var rules = acctState().rules;
  for (var i = 0; i < rules.length; i++) if (rules[i].id === id) return rules[i];
  return null;
}
function acctRuleToggle(id, enabled) {
  api("/api/automations/" + id + "?kind=mailbox_rules", { method: "PATCH", body: { enabled: !!enabled } })
    .then(function () {
      toast("Automation rule switched " + (enabled ? "on" : "off") + ".", "success");
      return refreshAccounts();
    }).catch(function (e) { toast(e.message || e, "error"); refreshAccounts(); });
}
function acctRuleDelete(id) {
  var rule = acctRuleById(id);
  confirmModal("Delete this automation rule?",
    (rule ? rule.name + " will stop protecting your accounts." : "This rule will stop protecting your accounts."),
    "Delete rule", function () {
      return api("/api/automations/" + id + "?kind=mailbox_rules", { method: "DELETE" }).then(function () {
        toast("Automation rule deleted.", "success");
        return refreshAccounts();
      });
    });
}
function acctRuleEvaluate() {
  toast("Checking every account against your rules…");
  api("/api/automations?kind=mailbox_rules&action=evaluate", { method: "POST", body: { dry_run: true } })
    .then(function (r) {
      var outcomes = ((r && r.outcomes) || []).filter(function (o) { return o.matched; });
      showResult("Rule preview", outcomes.length
        ? '<p class="sub">These accounts match a rule right now. Nothing has been changed.</p>'
          + outcomes.map(function (o) {
              return '<div class="kv"><span>' + esc(o.email || o.mailbox_id) + '</span><span class="muted">' + esc(o.rule_name || "") + "</span></div>";
            }).join("")
        : '<p class="sub">No accounts match your automation rules right now. Nothing has been changed.</p>');
    }).catch(function (e) { toast(e.message || e, "error"); });
}
function acctRuleBuilder(id) {
  var rule = id ? acctRuleById(id) : null;
  var condition = rule && rule.conditions && rule.conditions[0] ? rule.conditions[0] : {};
  var action = rule ? (rule.action || {}) : {};
  var scope = rule ? (rule.scope_value || {}) : {};
  var actionType = action.notify_only ? "notify" : action.pause ? "pause"
    : action.warmup_enabled === false ? "disable_warmup" : "throttle";
  var scopeValue = rule && rule.scope_type === "provider" ? ((scope.providers || [scope.provider]).filter(Boolean).join(", "))
    : rule && rule.scope_type === "tags" ? (scope.tags || []).join(", ") : "";
  var metricOptions = ["bounce_rate_3d", "warmup_health_7d", "warmup_health_google_7d",
    "warmup_health_microsoft_7d", "reply_rate_7d", "reply_rate_14d", "reply_rate_30d", "health_score"];
  openModal(rule ? "Edit automation rule" : "New Automation Rule",
    '<div class="form-grid">'
    + acctField("Rule name", '<input id="rule-name" type="text" value="' + esc(rule ? rule.name : "") + '" placeholder="For example: Bounce guard">',
      "Shown in notifications and account history when the rule fires.")
    + acctField("Trigger metric", '<select id="rule-metric">'
      + metricOptions.map(function (metric) {
          return '<option value="' + metric + '"' + ((condition.metric || "bounce_rate_3d") === metric ? " selected" : "") + ">" + esc(acctMetricLabel(metric)) + "</option>";
        }).join("") + "</select>",
      "The lookback window is part of the metric, so a quiet account is never judged on a single day.")
    + acctField("Operator", '<select id="rule-op">'
      + [[">", "Above"], [">=", "At or above"], ["<", "Below"], ["<=", "At or below"]].map(function (o) {
          return '<option value="' + o[0] + '"' + ((condition.op || ">") === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
        }).join("") + "</select>", "Bounce rate usually triggers above a threshold; deliverability and reply rate trigger below one.")
    + acctField("Threshold %", '<input id="rule-threshold" type="number" step="0.1" value="' + esc(condition.value != null ? condition.value : 5) + '">',
      "For example, bounce rate above 5%, or warmup deliverability below 80%.")
    + acctField("Minimum volume guard (sends)", '<input id="rule-min-volume" type="number" min="0" value="' + esc(condition.min_sent != null ? condition.min_sent : (condition.min_contacted != null ? condition.min_contacted : 50)) + '">',
      "The rule only fires once the account has sent at least this much in the lookback period, so small samples cannot trigger it.")
    + acctField("Protective action", '<select id="rule-action">'
      + [["throttle", "Throttle daily limit"], ["pause", "Pause account"], ["disable_warmup", "Switch warmup off"], ["notify", "Notify only"]]
        .map(function (o) { return '<option value="' + o[0] + '"' + (actionType === o[0] ? " selected" : "") + ">" + o[1] + "</option>"; }).join("")
      + "</select>", "What happens as soon as the trigger is crossed.")
    + acctField("Throttle by %", '<input id="rule-throttle" type="number" min="1" max="95" value="' + esc(action.throttle_pct != null ? action.throttle_pct : 50) + '">',
      "Only used with the throttle action. 50 halves the daily limit.")
    + acctField("Recovery period (days)", '<input id="rule-duration" type="number" min="1" max="90" value="' + esc(action.duration_days || 3) + '">',
      "Limits are restored automatically after this many days, once the metric has had time to recover.")
    + acctField("Ramp back over (days)", '<input id="rule-ramp-back" type="number" min="0" max="30" value="' + esc(action.ramp_back_days || 0) + '">',
      "Recorded with the rule so volume returns gradually instead of all at once. 0 restores immediately after recovery.")
    + acctField("Applies to", '<select id="rule-scope">'
      + [["all", "All accounts"], ["provider", "One provider"], ["tags", "Accounts with a tag"]].map(function (o) {
          return '<option value="' + o[0] + '"' + (((rule && rule.scope_type) || "all") === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
        }).join("") + "</select>", "Scope the rule to every account, a provider, or tagged accounts.")
    + acctField("Provider or tag name", '<input id="rule-scope-value" type="text" value="' + esc(scopeValue) + '" placeholder="For example: gmail, or agency-a">',
      "Only needed for provider or tag scope. Separate several values with commas.")
    + "</div>"
    + '<div class="check-row"><input id="rule-enabled" type="checkbox"' + (!rule || rule.enabled ? " checked" : "") + '>'
    + '<div><label for="rule-enabled">Rule switched on</label>'
    + '<p class="help">Rules are checked on a schedule. Firings appear here, in notifications, and in the account drawer.</p></div></div>'
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="acctRuleSave(' + q(id || "") + ')">Save rule</button>'
    + '<button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
  var modal = document.querySelector(".modal");
  if (modal) modal.classList.add("modal-xl");
}
function acctRuleSave(id) {
  var name = val("rule-name");
  if (!name) { formError(new Error("Give the rule a name.")); return; }
  var threshold = Number(val("rule-threshold"));
  if (isNaN(threshold)) { formError(new Error("Enter a threshold percentage.")); return; }
  var scopeType = val("rule-scope") || "all";
  var scopeValues = val("rule-scope-value").split(",").map(function (v) { return v.trim().toLowerCase(); }).filter(Boolean);
  if (scopeType !== "all" && !scopeValues.length) {
    formError(new Error("Enter the provider or tag this rule applies to."));
    return;
  }
  var actionType = val("rule-action");
  var action = { duration_days: Math.max(1, Number(val("rule-duration") || 3)),
    ramp_back_days: Math.max(0, Number(val("rule-ramp-back") || 0)), revert: true };
  if (actionType === "pause") action.pause = true;
  else if (actionType === "disable_warmup") action.warmup_enabled = false;
  else if (actionType === "notify") action.notify_only = true;
  else action.throttle_pct = Math.min(95, Math.max(1, Number(val("rule-throttle") || 50)));
  var metric = val("rule-metric");
  var minVolume = Math.max(0, Number(val("rule-min-volume") || 0));
  var condition = { metric: metric, op: val("rule-op") || ">", value: threshold };
  if (metric.indexOf("reply_rate") === 0) condition.min_contacted = minVolume;
  else condition.min_sent = minVolume;
  var payload = {
    name: name,
    conditions: [condition],
    condition_logic: "AND",
    action: action,
    scope_type: scopeType,
    scope_value: scopeType === "provider" ? { providers: scopeValues }
      : scopeType === "tags" ? { tags: scopeValues } : {},
    enabled: !!(el("rule-enabled") && el("rule-enabled").checked)
  };
  var call = id
    ? api("/api/automations/" + id + "?kind=mailbox_rules", { method: "PATCH", body: payload })
    : api("/api/automations?kind=mailbox_rules", { method: "POST", body: payload });
  call.then(function () {
    closeForm();
    toast("Automation rule saved.", "success");
    acctState().mode = "automation";
    return refreshAccounts();
  }).catch(formError);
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
    else if (transport === "smtp_imap" && provider.value !== "zoho") provider.value = "smtp";
  }
}
function mailboxProviderChanged() {
  var provider = val("mb-provider");
  var transport = el("mb-transport");
  if (!transport) return;
  if (provider === "gmail") transport.value = "gmail_api";
  else if (provider === "microsoft") transport.value = "microsoft_graph";
  else if (provider === "smtp" || provider === "zoho") transport.value = "smtp_imap";
  toggleMailboxFields();
}
function newMailbox(preset) {
  var body = '<label>Email address</label><input id="mb-email" type="email" placeholder="you@company.com">'
    + '<label>Display name</label><input id="mb-display-name" type="text" placeholder="Your name">'
    + '<label>Provider</label><select id="mb-provider" onchange="mailboxProviderChanged()">'
    + '<option value="gmail">Gmail / Google Workspace</option><option value="microsoft">Microsoft 365 / Outlook</option><option value="smtp">SMTP / IMAP</option><option value="zoho">Zoho Mail</option></select>'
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
    + '<div class="check-row"><input id="mb-warmup-enabled" type="checkbox" checked><div><label for="mb-warmup-enabled">Start warmup for this account</label>'
    + '<p class="help">Warmup builds sender reputation gradually. You can tune volume and ramp-up in the account drawer.</p></div></div>'
    + '<div class="check-row"><input id="mb-pool-enroll" type="checkbox"><div><label for="mb-pool-enroll">Enroll in the global warmup pool</label>'
    + '<p class="help">Exchange warmup mail with mailboxes in other workspaces.</p></div></div>'
    + '<label>Pool tier</label><select id="mb-pool-tier">' + poolTierOptions("regular") + "</select>"
    + '<div class="row" style="margin-top:20px"><button class="btn" onclick="submitMailbox()">Connect mailbox</button><button class="btn-ghost" onclick="providerPicker()">Back</button><button class="btn-ghost" onclick="closeForm()">Cancel</button></div>';
  openModal("Connect mailbox", body);
  if (preset === "google") { el("mb-provider").value = "gmail"; el("mb-transport").value = "gmail_api"; }
  else if (preset === "microsoft") { el("mb-provider").value = "microsoft"; el("mb-transport").value = "microsoft_graph"; }
  else if (preset === "zoho") {
    el("mb-provider").value = "zoho";
    el("mb-transport").value = "smtp_imap";
    el("mb-smtp-host").value = "smtp.zoho.com";
    el("mb-imap-host").value = "imap.zoho.com";
  } else if (preset === "smtp") { el("mb-provider").value = "smtp"; el("mb-transport").value = "smtp_imap"; }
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
    warmup_enabled: !!(el("mb-warmup-enabled") && el("mb-warmup-enabled").checked)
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
      acctState().highlight = m && m.id ? m.id : "";
      refreshAccounts();
      if (transport === "gmail_api" || transport === "microsoft_graph") {
        var provider = transport === "gmail_api" ? "gmail" : "microsoft";
        var label = provider === "gmail" ? "Connect with Google" : "Connect with Microsoft";
        showResult("Mailbox saved", '<p class="sub">One more step: authorize Warmbly with your provider so it can send and sync this mailbox.</p>'
          + '<div class="row" style="margin-top:16px"><button class="btn" onclick="connectOAuth(' + q(m.id) + "," + q(provider) + ')">' + label + "</button>"
          + '<button class="btn-ghost" onclick="acctDnsRecheck(' + q(m.id) + ')">Check DNS</button>'
          + '<button class="btn-ghost" onclick="closeForm();render()">Do this later</button></div>');
      } else if (transport === "smtp_imap") {
        showResult("Mailbox saved", '<p class="sub">Test the SMTP and IMAP connection now to confirm your hosts and app password work.</p>'
          + '<div class="row" style="margin-top:16px"><button class="btn" onclick="testMailbox(' + q(m.id) + ')">Test connection</button>'
          + '<button class="btn-ghost" onclick="acctDnsRecheck(' + q(m.id) + ')">Check DNS</button>'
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
  var account = acctById(id);
  var warning = account && account.campaigns && account.campaigns.length
    ? " It is assigned to " + account.campaigns.length + (account.campaigns.length === 1 ? " campaign" : " campaigns")
      + " (" + account.campaigns.map(function (c) { return c.name; }).join(", ") + ") and will stop sending for them."
    : "";
  confirmModal("Remove this account?", "The mailbox and its stored credentials will be removed." + warning, "Remove account", function () {
    return api("/api/mailboxes/" + id, { method: "DELETE" }).then(function () {
      toast("Account removed.", "success");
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
    safe(api("/api/mailboxes?view=accounts"), null),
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
    var acctPayload = r[2] || {};
    var accounts = (Array.isArray(acctPayload) ? acctPayload : (acctPayload.accounts || [])).map(acctNormalize);
    var acct = acctState();
    acct.all = accounts;
    acct.rules = acctPayload.rules || acct.rules || [];
    acct.triggers = acctPayload.triggers || [];
    acct.loaded = true;
    window._mailboxes = accounts;
    setLiveFromMailboxes(window._mailboxes);
    var warming = accounts.filter(function (m) { return m.warmup_enabled; });
    var warmupToday = accounts.reduce(function (sum, m) { return sum + (m.warmup_sent_today || 0); }, 0);
    var inbox7 = accounts.reduce(function (sum, m) { return sum + (m.warmup_inbox_7d || 0); }, 0);
    var spam7 = accounts.reduce(function (sum, m) { return sum + (m.warmup_spam_7d || 0); }, 0);
    var deliverability7 = inbox7 + spam7 > 0 ? Math.round((inbox7 / (inbox7 + spam7)) * 1000) / 10 : null;
    var accountAlerts = accounts.filter(function (m) { return m.state !== "ok"; }).length;
    var warmupAccountRows = accounts.map(function (m) {
      return '<tr><td><div class="acct-identity">' + providerChip(m) + '<div><span class="strong">' + esc(m.email) + '</span>'
        + '<div class="acct-sub">' + esc(providerLabel(providerKey(m))) + " · " + esc(acctStatusLabel(m)) + "</div></div></div></td>"
        + '<td><button type="button" class="badge-toggle ' + (m.warmup_enabled ? "on" : "off") + '" title="' + (m.warmup_enabled ? "Warmup is on. Click to switch it off." : "Warmup is off. Click to switch it on.") + '" aria-label="Toggle warmup for ' + esc(m.email) + '" aria-pressed="' + (m.warmup_enabled ? "true" : "false") + '" onclick="acctToggleWarmup(' + q(m.id) + ')">' + icon("flame", 14) + (m.warmup_enabled ? "Warmup on" : "Warmup off") + "</button>"
        + '<div class="acct-sub">' + (m.pool_enrolled ? "In global pool" : "Not in global pool") + "</div></td>"
        + '<td><span class="counter">' + (m.warmup_sent_today || 0) + '</span> <span class="counter-limit">/ ' + (m.warmup_limit_today != null ? m.warmup_limit_today : 0) + "</span></td>"
        + "<td>" + metricHtml(m.deliverability_7d, 90, 80) + '<div class="acct-sub">' + (m.warmup_inbox_7d || 0) + " inbox · " + (m.warmup_spam_7d || 0) + " spam</div></td>"
        + "<td>" + metricHtml(m.reply_rate_7d, 2, 0.5) + "</td>"
        + "<td>" + dnsPillsHtml(m) + "</td>"
        + '<td><div class="row-actions">'
        + '<button class="btn-ghost btn-sm" onclick="openAcctDrawer(' + q(m.id) + "," + q("settings") + ')">Warmup settings</button>'
        + '<button class="btn-ghost btn-sm" onclick="openAcctDrawer(' + q(m.id) + "," + q("analytics") + ')">Analytics</button>'
        + "</div></td></tr>";
    });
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
      '<button class="btn" onclick="runWarmup()">Run today&#39;s warmup</button><button class="btn-gradient" onclick="acctGoAutomation()">Automation</button><button class="btn-ghost" onclick="openDetailedStats()">Detailed Analytics</button><button class="btn-ghost" onclick="newPool()">New pool</button><button class="btn-ghost" onclick="addParticipant()">Add mailbox to pool</button>')
      + '<div class="kpi-row">'
      + '<div class="kpi kpi-warmup"><div class="kpi-label">Accounts warming</div><div class="kpi-value">' + warming.length + '</div><div class="kpi-note">Of ' + accounts.length + ' email accounts</div></div>'
      + '<div class="kpi"><div class="kpi-label">Warmup sent today</div><div class="kpi-value">' + warmupToday + '</div><div class="kpi-note">Across all accounts</div></div>'
      + '<div class="kpi"><div class="kpi-label">Deliverability 7d</div><div class="kpi-value">' + pctText(deliverability7) + '</div><div class="kpi-note">' + inbox7 + ' inbox · ' + spam7 + ' spam</div></div>'
      + '<div class="kpi kpi-alert"><div class="kpi-label">Accounts needing attention</div><div class="kpi-value">' + accountAlerts + '</div><div class="kpi-note">Errors and health or DNS alerts</div></div>'
      + "</div>"
      + '<h2 class="section-title" style="margin-top:4px">Account warmup health</h2>'
      + (warmupAccountRows.length
        ? '<div class="acct-table-wrap" style="margin-bottom:18px"><table class="acct-table"><thead><tr><th>Account</th><th>Warmup status</th><th>Warmup sent today</th><th>Deliverability 7d</th><th>Reply rate 7d</th><th>DNS</th><th>Actions</th></tr></thead><tbody>' + warmupAccountRows.join("") + "</tbody></table></div>"
        : '<div class="card"><p class="muted" style="margin:0">Connect an email account to start warmup.</p><div class="row" style="margin-top:12px"><button class="btn" onclick="providerPicker()">' + icon("plus", 16) + 'Add New Account</button></div></div>')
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
window._inboxMsgs = [];
window._inboxSearch = "";
window._inboxUnreadOnly = false;
window._inboxChecked = {};
window._inboxSelectedId = "";
var INBOX_LABELS = [["", "All replies"], ["interested", "Interested"], ["not_interested", "Not interested"], ["out_of_office", "Out of office"], ["bounce", "Bounce"], ["unclassified", "Unclassified"]];
function inboxLabelName(value) {
  var hit = INBOX_LABELS.filter(function (f) { return f[0] === value; })[0];
  return hit ? hit[1] : String(value || "Unclassified").replace(/_/g, " ");
}
function filteredInbox() {
  var needle = window._inboxSearch.toLowerCase();
  return window._inboxMsgs.filter(function (m) {
    if (window._inboxFilter && m.classification !== window._inboxFilter) return false;
    if (window._inboxUnreadOnly && m.is_read) return false;
    if (!needle) return true;
    var hay = [m.from_name, m.from_email, m.subject, m.body, m.mailbox_email, m.classification].join(" ").toLowerCase();
    return hay.indexOf(needle) >= 0;
  });
}
function viewInbox() {
  loading("Inbox");
  api("/api/inbox").then(function (messages) {
    window._inboxMsgs = messages || [];
    if (!window._inboxMsgs.some(function (m) { return String(m.id) === String(window._inboxSelectedId); })) {
      var first = filteredInbox()[0];
      window._inboxSelectedId = first ? first.id : "";
    }
    var unread = window._inboxMsgs.filter(function (m) { return !m.is_read; }).length;
    var interested = window._inboxMsgs.filter(function (m) { return m.classification === "interested"; }).length;
    var unclassified = window._inboxMsgs.filter(function (m) { return !m.classification || m.classification === "unclassified"; }).length;
    shell(head("Inbox", "Every reply across your mailboxes, classified and ready to action.",
      '<button class="btn-ghost" onclick="go(' + q("unibox") + ')">Open Unibox</button>')
      + kpiRow([
        kpiCard("Replies", window._inboxMsgs.length, "Across all mailboxes", ""),
        kpiCard("Unread", unread, "Select to show unread only", "blue", "setInboxUnreadOnly(true)"),
        kpiCard("Interested", interested, "Select to filter", "green", "setInboxFilter('interested')"),
        kpiCard("Needs classification", unclassified, "Select to review", "amber", "setInboxFilter('unclassified')")
      ])
      + '<div id="inbox-chips"></div><div id="inbox-bulk"></div>'
      + '<div class="unibox-layout"><div id="inbox-rail"></div>'
      + '<div class="thread-list"><div class="thread-list-head">'
      + searchBox("inbox-search", "Search replies", window._inboxSearch, "inboxSearchInput(this)", "clearInboxSearch()")
      + '<span class="result-count" id="inbox-count"></span></div>'
      + '<div class="thread-items" id="inbox-threads"></div></div>'
      + '<div class="thread-pane" id="inbox-pane"></div></div>');
    paintInbox();
  }).catch(function (e) { failView("Inbox", e); });
}
function paintInbox() {
  var rail = el("inbox-rail");
  if (!rail) return;
  var counts = {};
  window._inboxMsgs.forEach(function (m) {
    var key = m.classification || "unclassified";
    counts[key] = (counts[key] || 0) + 1;
  });
  rail.innerHTML = '<div class="folder-rail"><h3>Labels</h3>' + INBOX_LABELS.map(function (f) {
    var n = f[0] ? (counts[f[0]] || 0) : window._inboxMsgs.length;
    return '<button type="button" class="folder-btn' + (window._inboxFilter === f[0] ? " active" : "") + '" onclick="setInboxFilter(' + q(f[0]) + ')">'
      + "<span>" + esc(f[1]) + '</span><span class="folder-count">' + n + "</span></button>";
  }).join("")
    + '<button type="button" class="folder-btn' + (window._inboxUnreadOnly ? " active" : "") + '" onclick="setInboxUnreadOnly(' + (window._inboxUnreadOnly ? "false" : "true") + ')">'
    + '<span>Unread only</span><span class="folder-count">' + window._inboxMsgs.filter(function (m) { return !m.is_read; }).length + "</span></button></div>";
  var chips = [];
  if (window._inboxFilter) chips.push({ label: "Label: " + inboxLabelName(window._inboxFilter), clear: "setInboxFilter('')" });
  if (window._inboxSearch) chips.push({ label: "Search: " + window._inboxSearch, clear: "clearInboxSearch()" });
  if (window._inboxUnreadOnly) chips.push({ label: "Unread only", clear: "setInboxUnreadOnly(false)" });
  el("inbox-chips").innerHTML = filterChips(chips, "clearInboxFilters()");
  paintInboxBulk();
  var messages = filteredInbox();
  var count = el("inbox-count");
  if (count) count.textContent = "Showing " + messages.length + " of " + window._inboxMsgs.length + " replies";
  var list = el("inbox-threads");
  if (!window._inboxMsgs.length) {
    list.innerHTML = '<div style="padding:18px">' + emptyState("No replies yet", "Replies to your campaigns will land here, classified by intent so interested leads surface first.", "") + "</div>";
  } else if (!messages.length) {
    list.innerHTML = '<div style="padding:18px">' + emptyState("No replies match", "No reply matches the current label, search and unread filters.",
      '<button class="btn-ghost" onclick="clearInboxFilters()">Clear filters</button>') + "</div>";
  } else {
    list.innerHTML = messages.map(function (m) {
      var active = String(m.id) === String(window._inboxSelectedId);
      return '<div class="thread-item' + (active ? " active" : "") + (m.is_read ? "" : " unread") + '">'
        + '<input type="checkbox" class="thread-check" aria-label="Select reply from ' + esc(m.from_email) + '"'
        + (window._inboxChecked[m.id] ? " checked" : "") + ' onchange="inboxToggle(' + q(m.id) + ',this)">'
        + '<button type="button" style="border:0;background:transparent;padding:0;text-align:left;font:inherit;color:inherit;width:calc(100% - 30px);white-space:normal" onclick="selectInboxMessage(' + q(m.id) + ')">'
        + '<span class="thread-top"><span class="thread-name">' + (m.is_read ? "" : '<span class="unread-dot" aria-label="Unread"></span> ')
        + esc(m.from_name || m.from_email) + '</span><span class="thread-time">' + fmtDate(m.received_at) + "</span></span>"
        + '<span class="thread-subject" style="display:block">' + esc(m.subject || "(no subject)") + "</span>"
        + '<span class="thread-snippet" style="display:block">' + esc(String(m.body || "").slice(0, 120)) + "</span>"
        + '<span style="display:block;margin-top:7px">' + statusBadge(m.classification || "unclassified")
        + (m.mailbox_email ? ' <span class="muted">via ' + esc(m.mailbox_email) + "</span>" : "") + "</span>"
        + "</button></div>";
    }).join("");
  }
  paintInboxPane();
}
function paintInboxPane() {
  var pane = el("inbox-pane");
  if (!pane) return;
  var m = window._inboxMsgs.filter(function (x) { return String(x.id) === String(window._inboxSelectedId); })[0];
  if (!m) {
    pane.innerHTML = emptyState("Select a reply", "Choose a thread on the left to read it here, reply, snooze it, change its label, or block the sender.", "");
    return;
  }
  var cls = ["interested", "not_interested", "out_of_office", "bounce", "unclassified"].map(function (c) {
    return '<option value="' + c + '"' + (m.classification === c ? " selected" : "") + ">" + c.replace(/_/g, " ") + "</option>";
  }).join("");
  pane.innerHTML = '<div class="row"><span class="strong" style="font-size:17px">' + esc(m.subject || "(no subject)") + "</span></div>"
    + '<p class="muted">From ' + esc(m.from_name || "") + " &lt;" + esc(m.from_email || "") + "&gt;"
    + (m.mailbox_email ? " · via " + esc(m.mailbox_email) : "") + " · " + fmtDate(m.received_at) + "</p>"
    + '<div class="msg"><div class="pre-wrap">' + esc(m.body || "") + "</div></div>"
    + '<div class="row" style="margin-top:14px"><label for="inbox-classification" style="margin:0">Classification</label>'
    + '<select id="inbox-classification" class="badge-select cls-' + esc(m.classification || "unclassified") + '" aria-label="Classification" onchange="classify(' + q(m.id) + ',this.value)">' + cls + "</select></div>"
    + '<div class="row" style="margin-top:16px">'
    + '<button class="btn btn-sm" onclick="replyTo(' + q(m.id) + ')">Reply</button>'
    + '<button class="btn-ghost btn-sm" onclick="openMessage(' + q(m.id) + ')">Open</button>'
    + '<button class="btn-ghost btn-sm" onclick="snoozeMessage(' + q(m.id) + ')">Snooze</button>'
    + '<button class="btn-ghost btn-sm" onclick="toggleRead(' + q(m.id) + "," + (m.is_read ? "false" : "true") + ')">' + (m.is_read ? "Mark unread" : "Mark read") + "</button>"
    + '<button class="btn-danger btn-sm" onclick="blockSenderFromInbox(' + q(m.from_email || "") + "," + q(m.id) + ')">Block</button>'
    + '<button class="btn-danger btn-sm" onclick="deleteMessage(' + q(m.id) + ')">Delete</button>'
    + "</div>"
    + '<p class="help">Blocking adds the sender to the Block List, suppresses future campaign sends to them, and offers to archive this thread. You can unblock from the Unibox or the Block List.</p>';
}
function blockSenderFromInbox(email, messageId) {
  if (typeof window.uniboxBlockEmail === "function") { window.uniboxBlockEmail(email, messageId, "inbox"); return; }
  toast("Blocking is available in the Unibox thread view.", "error");
}
function selectInboxMessage(id) {
  window._inboxSelectedId = id;
  var m = window._inboxMsgs.filter(function (x) { return String(x.id) === String(id); })[0];
  paintInbox();
  if (m && !m.is_read) {
    m.is_read = 1;
    api("/api/inbox/" + id, { method: "PATCH", body: { is_read: true } }).then(paintInbox).catch(function () {});
  }
}
function inboxSearchInput(node) {
  window._inboxSearch = String(node.value || "").trim();
  paintInbox();
}
function clearInboxSearch() {
  window._inboxSearch = "";
  var node = el("inbox-search");
  if (node) node.value = "";
  paintInbox();
}
function setInboxFilter(value) { window._inboxFilter = value || ""; paintInbox(); }
function setInboxUnreadOnly(value) { window._inboxUnreadOnly = !!value; paintInbox(); }
function clearInboxFilters() {
  window._inboxFilter = "";
  window._inboxSearch = "";
  window._inboxUnreadOnly = false;
  var node = el("inbox-search");
  if (node) node.value = "";
  paintInbox();
}
function inboxToggle(id, box) {
  window._inboxChecked[id] = !!box.checked;
  paintInboxBulk();
}
function clearInboxSelection() {
  window._inboxChecked = {};
  paintInbox();
}
function paintInboxBulk() {
  var node = el("inbox-bulk");
  if (!node) return;
  var ids = selectedIds(window._inboxChecked);
  node.innerHTML = bulkBar(ids.length, ids.length === 1 ? "reply" : "replies",
    '<button class="btn-ghost btn-sm" onclick="bulkInboxAction(' + q("read") + ')">Mark read</button>'
    + '<button class="btn-ghost btn-sm" onclick="bulkInboxAction(' + q("interested") + ')">Mark interested</button>'
    + '<button class="btn-ghost btn-sm" onclick="bulkInboxAction(' + q("snooze") + ')">Snooze</button>'
    + '<button class="btn-danger btn-sm" onclick="bulkInboxAction(' + q("delete") + ')">Delete</button>',
    "clearInboxSelection()");
}
function bulkInboxAction(action) {
  var ids = selectedIds(window._inboxChecked);
  if (!ids.length) return;
  var run = function () {
    window._inboxChecked = {};
    return runBulk(ids, function (id) {
      if (action === "delete") return api("/api/inbox/" + id, { method: "DELETE" });
      if (action === "read") return api("/api/inbox/" + id, { method: "PATCH", body: { is_read: true } });
      if (action === "interested") return api("/api/inbox/" + id, { method: "PATCH", body: { classification: "interested", is_read: true } });
      return api("/api/inbox/" + id, { method: "PATCH", body: { snoozed_until: new Date(Date.now() + 86400000).toISOString(), is_read: true } });
    }, action === "delete" ? "Replies deleted" : "Replies updated");
  };
  if (action === "delete") {
    confirmModal("Delete " + ids.length + (ids.length === 1 ? " reply?" : " replies?"),
      "They will be removed from your inbox. This cannot be undone.",
      "Delete " + ids.length + (ids.length === 1 ? " reply" : " replies"), run);
  } else run();
}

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
// ---------- Settings / agency / developer (PlusVibe parity Phase 3) ----------
// Persistent grouped settings sub-navigation with search. Every item is a
// real page: no plan locks or upsells. Credential-dependent features
// show an honest activation card until the user connects their own account.
var SETTINGS_GROUPS = [
  ["Account Settings", [
    ["settings", "Settings home"], ["settings-billing", "Plan & Billing"],
    ["settings-profile", "Profile Settings"], ["settings-workspaces", "Workspaces"],
    ["settings-account-keys", "Account API Keys"], ["agency", "Client Access"],
    ["settings-notifications", "Notifications"]
  ]],
  ["Workspace Settings", [
    ["settings-members", "Members"], ["settings-blocklist", "Block List"],
    ["settings-workspace-keys", "Workspace API Keys"], ["webhooks", "Webhooks"],
    ["settings-integrations", "Integrations"], ["settings-labels", "AI Reply Labels"],
    ["settings-tags", "Tag Manager"], ["settings-fields", "Additional Fields"],
    ["settings-deliverability", "Deliverability Settings"], ["settings-dfy", "DFY Subscriptions"]
  ]],
  ["Developer & More", [
    ["developer", "Developer"], ["developers", "Connected Apps & MCP"],
    ["security", "Security"], ["enterprise-sso", "Enterprise SSO"],
    ["provisioning", "Provisioning"], ["settings-system", "System & Providers"]
  ]]
];
function settingsNavHtml() {
  var html = '<nav class="settings-nav" aria-label="Settings">'
    + '<input id="settings-search" type="search" placeholder="Search settings" aria-label="Search settings" oninput="filterSettingsNav()">';
  SETTINGS_GROUPS.forEach(function (group) {
    html += '<div class="settings-group" data-settings-group="' + esc(group[0].toLowerCase()) + '">' + esc(group[0]) + "</div>";
    group[1].forEach(function (item) {
      html += '<a href="?section=' + encodeURIComponent(item[0]) + '" class="settings-item'
        + (section === item[0] ? " active" : "") + '" data-settings-item="' + esc((group[0] + " " + item[1]).toLowerCase())
        + '" onclick="go(' + q(item[0]) + ');return false">' + esc(item[1]) + "</a>";
    });
  });
  html += '<p class="help" id="settings-search-empty" style="display:none">No settings match that search.</p></nav>';
  return html;
}
function filterSettingsNav() {
  var needle = val("settings-search").toLowerCase();
  var visible = 0;
  document.querySelectorAll("[data-settings-item]").forEach(function (node) {
    var show = !needle || node.getAttribute("data-settings-item").indexOf(needle) >= 0;
    node.style.display = show ? "" : "none";
    if (show) visible++;
  });
  document.querySelectorAll("[data-settings-group]").forEach(function (node) {
    node.style.display = needle ? "none" : "";
  });
  var empty = el("settings-search-empty");
  if (empty) empty.style.display = visible ? "none" : "";
}
function listOf(r) {
  if (Array.isArray(r)) return r;
  if (!r || typeof r !== "object") return [];
  var keys = ["data", "connectors", "orders", "workspaces", "events", "clients", "members", "items", "results", "deliveries", "agents", "keys", "hooks", "webhooks"];
  for (var i = 0; i < keys.length; i++) if (Array.isArray(r[keys[i]])) return r[keys[i]];
  return [];
}
function emptyCard(text, actions) {
  return '<div class="card"><p class="muted" style="margin:0 0 12px">' + esc(text) + "</p>"
    + (actions ? '<div class="row">' + actions + "</div>" : "") + "</div>";
}
function activationCard(title, text, actions) {
  return '<div class="notice notice-amber"><strong>' + esc(title) + "</strong><br>" + esc(text)
    + (actions ? '<div class="row" style="margin-top:12px">' + actions + "</div>" : "") + "</div>";
}
function secretOnce(title, label, value, note) {
  showResult(title,
    '<p class="sub">' + esc(note || "Copy this now. It is shown once and will not be shown again.") + "</p>"
    + "<label>" + esc(label) + '</label><div class="copy-row"><input id="secret-once-value" type="text" readonly value="' + esc(value || "") + '">'
    + '<button class="btn" onclick="copyText(document.getElementById(' + q("secret-once-value") + ").value," + q(label + " copied.") + ')">Copy</button></div>');
}
function colorDot(color) {
  var c = /^#[0-9a-fA-F]{3,8}$/.test(String(color || "")) ? String(color) : "#64748b";
  return '<span class="color-dot" style="background:' + esc(c) + '"></span>';
}
function downloadText(filename, text, type) {
  var blob = new Blob([text], { type: type || "text/plain" });
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
}
function settingsCardLink(sectionName, title, text) {
  return '<div class="integration-card"><h3>' + esc(title) + '</h3><p class="muted" style="margin:0">' + esc(text)
    + '</p><span class="spacer"></span><div class="row"><button class="btn-ghost btn-sm" onclick="go(' + q(sectionName) + ')">Open '
    + esc(title) + "</button></div></div>";
}

function viewSettings() {
  loading("Settings");
  Promise.all([
    safe(api("/api/settings"), {}), safe(api("/api/members"), []),
    safe(api("/api/api-keys"), []), safe(api("/api/webhooks-v2/summary"), null),
    safe(api("/api/provisioning/orders"), { orders: [] })
  ]).then(function (r) {
    var members = listOf(r[1]);
    var keys = listOf(r[2]);
    var summary = r[3] || {};
    var orders = listOf(r[4]);
    shell(head("Settings", "Every setting is included and reachable from the menu on the left. Use the search box to jump straight to one.")
      + '<div class="grid">'
      + statCard("Workspace", me ? (me.org_name || "My Workspace") : "My Workspace", me ? (me.email || "") : "")
      + statCard("Members", members.length, "People with workspace access")
      + statCard("API keys", keys.length, "Account and workspace keys")
      + statCard("Webhooks", (summary.webhooks && summary.webhooks.total) || 0, "Signed event endpoints")
      + statCard("DFY orders", orders.length, "Domains and inboxes in progress")
      + "</div>"
      + '<div class="integration-grid">'
      + settingsCardLink("settings-members", "Members", "Invite teammates and manage roles. Invites are always available.")
      + settingsCardLink("settings-blocklist", "Block List", "Addresses and domains that must never be emailed again.")
      + settingsCardLink("settings-integrations", "Integrations", "Slack, CRMs, automation tools and your own AI keys.")
      + settingsCardLink("settings-labels", "AI Reply Labels", "How replies are classified and what happens next.")
      + settingsCardLink("settings-deliverability", "Deliverability Settings", "Tracking domains, provider matching and sending caps.")
      + settingsCardLink("settings-dfy", "DFY Subscriptions", "Done-for-you domains and inboxes, ordered in your own accounts.")
      + settingsCardLink("agency", "Client Access", "White-label client portal, branding and shared pages.")
      + settingsCardLink("developer", "Developer", "API keys, connected apps, MCP and documentation.")
      + "</div>");
  }).catch(function (e) { failView("Settings", e); });
}

function viewSettingsProfile() {
  loading("Profile Settings");
  safe(api("/api/profile"), me).then(function (profile) {
    if (profile && profile.id) me = profile;
    var p = profile || me || {};
    shell(head("Profile Settings", "Your account, profile picture, appearance and password.")
      + '<div class="card"><h2>Profile picture</h2>'
      + '<div class="profile-pic-row">' + avatarHtml(p, "avatar-lg")
      + '<div style="flex:1;min-width:230px"><div class="strong">' + esc(displayNameOf(p)) + "</div>"
      + '<div class="muted">' + (p.name && String(p.name).toLowerCase() !== String(p.email || "").toLowerCase()
          ? esc(p.email || "") + " \u00B7 " : "") + esc(p.role || "member")
      + (p.org_name ? " in " + esc(p.org_name) : "") + "</div>"
      + '<p class="help">Shown in the top bar and next to your name in member lists. '
      + "PNG, JPEG, GIF or WebP, up to 2 MB. Without a picture, your initials are shown.</p>"
      + '<label for="avatar-file">' + (p.has_avatar ? "Change picture" : "Upload a picture") + "</label>"
      + '<input id="avatar-file" type="file" accept="image/png,image/jpeg,image/gif,image/webp">'
      + '<div class="row" style="margin-top:12px"><button class="btn" onclick="uploadAvatar()">'
      + (p.has_avatar ? "Save new picture" : "Upload picture") + "</button>"
      + (p.has_avatar ? '<button class="btn-danger" onclick="removeAvatar()">Remove picture</button>' : "")
      + "</div></div></div></div>"
      + '<div class="card"><h2>Profile</h2>'
      + '<label for="profile-name">Name</label><input id="profile-name" type="text" value="' + esc(p.name || "") + '" autocomplete="name">'
      + '<div class="kv" style="margin-top:12px"><span>Email</span><span>' + esc(p.email || "") + "</span></div>"
      + '<div class="kv"><span>Workspace</span><span>' + esc(p.org_name || "") + "</span></div>"
      + '<div class="kv"><span>Role</span><span>' + esc(p.role || "member") + "</span></div>"
      + '<p class="help">Notification email is your sign-in email. Choose which events notify you under Notifications.</p>'
      + '<div class="row" style="margin-top:14px"><button class="btn" onclick="saveProfileName()">Save name</button>'
      + '<button class="btn-ghost" onclick="toggleDark()">Toggle dark mode</button>'
      + '<button class="btn-ghost" onclick="go(' + q("settings-notifications") + ')">Notification preferences</button>'
      + '<button class="btn-ghost" onclick="go(' + q("security") + ')">Two-factor and sessions</button></div></div>'
      + '<div class="card"><h2>Change password</h2>'
      + '<label>Current password</label><input id="pw-current" type="password" autocomplete="current-password">'
      + '<label>New password</label><input id="pw-new" type="password" autocomplete="new-password">'
      + '<label>Confirm new password</label><input id="pw-confirm" type="password" autocomplete="new-password">'
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="changePassword()">Change password</button></div></div>');
  }).catch(function (e) { failView("Profile Settings", e); });
}
function uploadAvatar() {
  var input = el("avatar-file");
  var file = input && input.files && input.files[0];
  if (!file) { toast("Choose an image first.", "error"); return; }
  var allowed = ["image/png", "image/jpeg", "image/gif", "image/webp"];
  if (allowed.indexOf(file.type) < 0) {
    toast("Profile pictures must be PNG, JPEG, GIF or WebP images.", "error");
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    toast("Profile pictures can be at most 2 MB. Resize the image and try again.", "error");
    return;
  }
  var form = new FormData();
  form.append("file", file);
  apiUpload("/api/profile/avatar", form).then(function (profile) {
    me = profile;
    toast("Profile picture updated.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function removeAvatar() {
  confirmModal("Remove profile picture?",
    "Your initials will be shown in the top bar and member lists instead.",
    "Remove picture", function () {
      return api("/api/profile/avatar", { method: "DELETE" }).then(function (profile) {
        me = profile;
        toast("Profile picture removed.", "success");
        render();
      });
    });
}
function saveProfileName() {
  api("/api/profile", { method: "PATCH", body: { name: val("profile-name") } }).then(function (profile) {
    me = profile;
    toast("Name saved.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}

function viewSettingsBilling() {
  loading("Plan & Billing");
  Promise.all([safe(api("/api/billing"), {}), safe(api("/api/settings"), {})]).then(function (r) {
    var billing = r[0] || {};
    var limits = billing.limits || {};
    var usage = billing.usage || {};
    shell(head("Plan & Billing", "Your plan, usage and payment details. Every feature stays available regardless of plan.")
      + '<div class="card"><h2>Current plan</h2>'
      + '<p class="sub">Plan: <span class="strong">' + esc(billing.plan || "Included") + "</span> · Status: " + esc(billing.status || "active")
      + (billing.current_period_end ? " · Current period ends " + fmtDate(billing.current_period_end) : "") + "</p>"
      + (billing.stripe_configured ? ""
        : activationCard("Stripe is not connected yet",
          "Add your Stripe secret key, webhook secret and price IDs under System & Providers, then checkout, invoices and the billing portal work here. Nothing in Warmbly is locked in the meantime.",
          '<button class="btn-ghost btn-sm" onclick="go(' + q("settings-system") + ')">Connect Stripe</button>'))
      + '<div style="margin-top:8px">'
      + usageBar("Mailboxes", usage.mailboxes, limits.mailboxes)
      + usageBar("Contacts", usage.contacts, limits.contacts)
      + usageBar("Sends this month", usage.sends_this_month, limits.sends_per_month)
      + "</div>"
      + '<div class="row"><button class="btn-ghost" onclick="billingPortal()">Manage billing</button>'
      + '<button class="btn-ghost" onclick="go(' + q("credits") + ')">Credits and top-ups</button>'
      + '<button class="btn-ghost" onclick="go(' + q("settings-dfy") + ')">DFY subscriptions</button></div>'
      + '<p class="help">Invoices and payment method live in the billing portal once Stripe is connected.</p></div>');
  }).catch(function (e) { failView("Plan & Billing", e); });
}

function viewSettingsMembers() {
  loading("Members");
  Promise.all([safe(api("/api/members"), []), safe(api("/api/members/invites"), [])]).then(function (r) {
    var members = listOf(r[0]);
    var invites = listOf(r[1]);
    var memberRows = members.map(function (m) {
      var roles = ["owner", "admin", "member"];
      if (roles.indexOf(m.role) < 0 && m.role) roles.push(m.role);
      var options = roles.map(function (role) {
        return '<option value="' + esc(role) + '"' + (m.role === role ? " selected" : "") + ">" + esc(role) + "</option>";
      }).join("");
      return '<tr><td><div class="member-cell">' + avatarHtml(m, "avatar-sm")
        + '<div><span class="strong">' + esc(displayNameOf(m)) + '</span>'
        + (m.is_current_user ? ' <span class="muted">(you)</span>' : "")
        + (m.name && String(m.name).toLowerCase() !== String(m.email || "").toLowerCase()
            ? '<div class="muted">' + esc(m.email) + "</div>" : "")
        + "</div></div></td>"
        + '<td><select class="inline-select" aria-label="Role for ' + esc(m.email) + '" onchange="changeMemberRole(' + q(m.id) + ',this.value)">' + options + "</select></td>"
        + '<td class="muted">' + fmtDate(m.created_at) + "</td>"
        + '<td><button class="btn-danger btn-sm" onclick="removeMember(' + q(m.id) + ')">Remove</button></td></tr>';
    });
    var inviteRows = invites.map(function (inv) {
      var state = inv.accepted_at ? badge("Accepted", "badge-green")
        : (inv.expires_at && new Date(inv.expires_at) < new Date() ? badge("Expired", "badge-red") : badge("Pending", "badge-amber"));
      return "<tr><td>" + esc(inv.email) + "</td><td>" + badge(inv.role || "member", "badge-blue") + "</td><td>" + state
        + '</td><td class="muted">' + fmtDate(inv.accepted_at || inv.expires_at) + "</td></tr>";
    });
    shell(head("Members", "Invite teammates with the role they need. Admins manage settings and members; members work in campaigns, leads and inbox.")
      + '<div class="card"><h2>Members and invites</h2>'
      + table(["Member", "Role", "Joined", ""], memberRows)
      + '<h3>Invite a teammate</h3>'
      + '<label>Email</label><input id="invite-member-email" type="email" placeholder="teammate@company.com">'
      + '<label>Role</label><select id="invite-member-role"><option value="admin">Admin</option><option value="member" selected>Member</option><option value="owner">Owner</option></select>'
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="inviteMember()">Create invite</button></div>'
      + '<p class="help">You will get a copyable accept link to share with your teammate. The link works once and expires in 7 days.</p>'
      + '<h3 style="margin-top:20px">Invites</h3>' + table(["Email", "Role", "Status", "When"], inviteRows)
      + "</div>");
  }).catch(function (e) { failView("Members", e); });
}

var NOTIFICATION_PREFS = [
  ["positive_reply", "Positive replies", "A lead replies with interest or books a meeting."],
  ["reply_received", "All replies", "Any reply lands in the unibox."],
  ["bounce", "Bounces and account health", "Mailbox bounces, quarantine and health warnings."],
  ["agent_reply_pending", "AI replies awaiting approval", "The reply agent drafted something for your review."],
  ["follow_up", "Follow-ups and tasks", "Scheduled follow-ups and due tasks."],
  ["system_alert", "System and billing alerts", "Placement, automation and billing notices."],
  ["email_enabled", "Email notifications", "Also send notifications to your sign-in email."],
  ["push_enabled", "Push notifications", "Browser push on devices where you enabled it."]
];
function viewSettingsNotifications() {
  loading("Notifications");
  Promise.all([
    safe(api("/api/notifications/preferences"), {}),
    safe(api("/api/settings"), {})
  ]).then(function (r) {
    var prefs = r[0] || {};
    var org = (r[1] && r[1].org) || {};
    var rows = NOTIFICATION_PREFS.map(function (p) {
      return '<div class="check-row"><input id="notif-' + esc(p[0]) + '" type="checkbox"' + (prefs[p[0]] === false ? "" : " checked")
        + '><div><label for="notif-' + esc(p[0]) + '">' + esc(p[1]) + '</label><p class="help">' + esc(p[2]) + "</p></div></div>";
    }).join("");
    shell(head("Notifications", "Choose what reaches you in the app, by email, by push and in Slack.")
      + '<div class="card"><h2>Notification preferences</h2>' + rows
      + '<div class="row" style="margin-top:18px"><button class="btn" onclick="saveNotificationPrefs()">Save preferences</button>'
      + '<button class="btn-ghost" onclick="testPushNotification()">Send test push</button></div>'
      + '<p class="help">Push needs permission in this browser. If the test does not arrive, enable notifications for this site in your browser settings.</p></div>'
      + '<div class="card"><h2>Slack notifications</h2>'
      + (org.slack_configured
        ? '<p class="sub">' + badge("Slack connected", "badge-green") + ' <span class="muted">Reply and deal events post to your Slack channel.</span></p>'
        : activationCard("Slack is not connected yet",
          "Add a Slack incoming webhook URL under Integrations and reply, deal and health events will post to your channel.",
          '<button class="btn-ghost btn-sm" onclick="go(' + q("settings-integrations") + ')">Connect Slack</button>'))
      + "</div>");
  }).catch(function (e) { failView("Notifications", e); });
}
function saveNotificationPrefs() {
  var body = {};
  NOTIFICATION_PREFS.forEach(function (p) {
    var node = el("notif-" + p[0]);
    body[p[0]] = !!(node && node.checked);
  });
  api("/api/notifications/preferences", { method: "PUT", body: body }).then(function () {
    toast("Notification preferences saved.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function testPushNotification() {
  api("/api/notifications/push/test", { method: "POST", body: {} }).then(function (r) {
    toast((r && r.detail) || "Test push sent to your registered devices.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}

function viewSettingsWorkspaces() {
  loading("Workspaces");
  Promise.all([
    safe(api("/api/me/workspaces"), { workspaces: [], can_create: true }),
    safe(api("/api/workspaces/usage"), { workspaces: [] })
  ]).then(function (r) {
    var payload = r[0] || {};
    var mine = payload.workspaces || [];
    myWorkspaces = mine;
    var usage = listOf(r[1]);
    var usageById = {};
    usage.forEach(function (w) { usageById[w.workspace_id || w.id] = w; });
    var rows = mine.map(function (w) {
      var id = w.workspace_id || w.id;
      var u = (usageById[id] && usageById[id].usage) || null;
      var actions = "";
      if (w.current) actions += badge("Current workspace", "badge-green") + " ";
      else if (w.can_switch) actions += '<button class="btn btn-sm" onclick="switchWorkspace(' + q(id) + ')">Switch</button> ';
      if (w.can_rename) actions += '<button class="btn-ghost btn-sm" onclick="renameWorkspace(' + q(id) + "," + q(w.name) + ')">Rename</button> ';
      if (w.can_rename) actions += '<button class="btn-ghost btn-sm" onclick="workspaceImpact(' + q(id) + ')">On / off</button> '
        + '<button class="btn-ghost btn-sm" onclick="connectLink(' + q(id) + ')">Mailbox connect link</button>';
      return '<tr><td><span class="strong">' + esc(w.name) + "</span>"
        + (w.status === "off" ? ' <span class="muted">(turned off)</span>' : "")
        + "</td><td>" + badge(String(w.role || "member"), w.role === "owner" ? "badge-blue" : "badge-gray")
        + (w.kind && w.kind !== "workspace" ? '<div class="muted">' + esc(String(w.kind).replace(/_/g, " ")) + " workspace</div>" : "")
        + "</td><td>" + (u ? esc(u.mailboxes || 0) + " mailboxes \u00B7 " + esc(u.contacts || 0) + " contacts \u00B7 "
            + esc(u.active_campaigns || 0) + " active campaigns \u00B7 " + esc(u.sends || 0) + " sends"
          : '<span class="muted">Switch in to see usage</span>')
        + '</td><td class="muted">' + fmtDate(w.created_at) + "</td>"
        + '<td><div class="row-tight">' + actions + "</div></td></tr>";
    });
    shell(head("Workspaces", "Every workspace your login can open, with your role in each. Switching re-scopes campaigns, contacts, mailboxes and settings to that workspace only.",
      (payload.can_create === false ? "" : '<button class="btn" onclick="createWorkspacePrompt()">New workspace</button> ')
      + '<button class="btn-ghost" onclick="provisionWorkspaceForm()">Provision client workspace</button> '
      + '<button class="btn-ghost" onclick="go(' + q("agency") + ')">Client access</button>')
      + table(["Workspace", "Your role", "Usage", "Created", "Actions"], rows,
        { title: "No workspaces yet", desc: "Create your first workspace to get started." })
      + '<div id="agency-workspaces"></div>');
    if (window.renderAgencyWorkspaces) window.renderAgencyWorkspaces(el("agency-workspaces"));
  }).catch(function (e) { failView("Workspaces", e); });
}
function provisionWorkspaceForm() {
  if (window.provisionWorkspace) { window.provisionWorkspace(); return; }
  openForm("New workspace", [
    { name: "name", label: "Workspace name" },
    { name: "users", label: "Teammate emails", help: "Comma separated. They receive invite links." },
    { name: "token", label: "Create an API key for this workspace", type: "checkbox" },
    { name: "brand_name", label: "Brand name" }
  ], function (d) {
    var items = { users: String(d.users || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean), token: !!d.token };
    if (d.brand_name) items.branding = { name: d.brand_name };
    return api("/api/workspaces/provision", { method: "POST", body: { name: d.name, items: items } }).then(function (r) {
      if (r && r.api_key) { secretOnce("Workspace created", "Workspace API key", r.api_key); return true; }
      toast("Workspace created.", "success");
    });
  }, "Create workspace");
}
function renameWorkspace(id, name) {
  closeWorkspaceMenu();
  openForm("Rename workspace", [{ name: "name", label: "Workspace name", value: name }], function (d) {
    return api("/api/me/workspaces/" + id, { method: "PATCH", body: { name: d.name } })
      .then(function (r) {
        if (me && me.org_id === id && r && r.name) me.org_name = r.name;
        toast("Workspace renamed to " + ((r && r.name) || d.name) + ".", "success");
      });
  }, "Save name");
}

function viewSettingsBlocklist() {
  loading("Block List");
  Promise.all([
    safe(api("/api/blocklist?limit=500"), []),
    safe(api("/api/suppressions"), []),
    safe(api("/api/blocklist/settings"), {})
  ]).then(function (r) {
    var entries = listOf(r[0]);
    var suppressions = listOf(r[1]);
    var settings = r[2] || {};
    window._blockEntries = entries;
    window._blockSuppressions = suppressions;
    var rows = entries.map(function (e) {
      return '<tr data-block-row="' + esc((e.kind + " " + e.value + " " + (e.reason || "") + " " + (e.source || "")).toLowerCase()) + '">'
        + '<td><span class="strong">' + esc(e.value) + "</span></td><td>" + badge(e.kind, e.kind === "domain" ? "badge-amber" : "badge-blue")
        + "</td><td>" + esc(e.reason || "—") + "</td><td>" + esc(String(e.source || "manual").replace(/_/g, " "))
        + '</td><td class="muted">' + fmtDate(e.created_at) + "</td>"
        + '<td><button class="btn-danger btn-sm" onclick="removeBlockEntry(' + q(e.id) + "," + q(e.value) + ')">Remove</button></td></tr>';
    });
    var supRows = suppressions.map(function (s) {
      var isDomain = String(s.email || "").indexOf("*@") === 0 || String(s.email || "").indexOf("@") === 0;
      return '<tr data-block-row="' + esc(("suppression " + s.email + " " + (s.reason || "")).toLowerCase()) + '">'
        + '<td><span class="strong">' + esc(s.email) + "</span></td><td>" + badge(isDomain ? "domain" : "email", "badge-gray")
        + "</td><td>" + esc(s.reason || "—") + "</td><td>" + esc(String(s.source || "suppression").replace(/_/g, " "))
        + '</td><td class="muted">' + fmtDate(s.created_at) + "</td>"
        + '<td><button class="btn-danger btn-sm" onclick="removeSuppressionEntry(' + q(s.id) + "," + q(s.email) + ')">Remove</button></td></tr>';
    });
    function toggle(key, label, help) {
      return '<div class="check-row"><input id="block-' + esc(key) + '" type="checkbox"' + (settings[key] ? " checked" : "")
        + '><div><label for="block-' + esc(key) + '">' + esc(label) + '</label><p class="help">' + esc(help) + "</p></div></div>";
    }
    shell(head("Block List", "Blocked emails and domains are skipped at campaign launch and cancelled at send time, so they are never emailed. Blocking also cancels already-queued sends.",
      '<button class="btn" onclick="addBlockEntry()">Block email or domain</button> '
      + '<button class="btn-ghost" onclick="importBlocklist()">Import</button> '
      + '<button class="btn-ghost" onclick="exportBlocklist()">Export CSV</button> '
      + '<button class="btn-ghost" onclick="go(' + q("suppression-lists") + ')">Suppression Lists</button>')
      + '<div class="card"><label>Search the block list</label>'
      + '<input id="block-search" type="search" placeholder="Search by email, domain, reason or source" oninput="filterBlockRows()">'
      + '<label>Check an address</label><div class="copy-row"><input id="block-check-email" type="email" placeholder="person@company.com">'
      + '<button class="btn-ghost" onclick="checkBlockEntry()">Check</button></div><div id="block-check-result" style="margin-top:10px"></div></div>'
      + table(["Blocked", "Kind", "Reason", "Source", "Added", ""], rows.concat(supRows))
      + '<div class="card"><h2>Automatic blocking</h2>'
      + toggle("auto_add_on_unsubscribe", "Block on unsubscribe", "Add people to the block list when they unsubscribe.")
      + toggle("auto_add_on_bounce", "Block on bounce", "Add addresses that hard-bounce.")
      + toggle("auto_add_on_label", "Block on label", "Add leads when a label with a block action is applied.")
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="saveBlocklistSettings()">Save automatic blocking</button></div></div>');
  }).catch(function (e) { failView("Block List", e); });
}
function filterBlockRows() {
  var needle = val("block-search").toLowerCase();
  document.querySelectorAll("[data-block-row]").forEach(function (node) {
    node.style.display = !needle || node.getAttribute("data-block-row").indexOf(needle) >= 0 ? "" : "none";
  });
}
function addBlockEntry() {
  openForm("Block email or domain", [
    { name: "kind", label: "Block", type: "select", options: [["email", "One email address"], ["domain", "A whole domain"]] },
    { name: "value", label: "Email address or domain", placeholder: "person@company.com or company.com" },
    { name: "reason", label: "Reason (optional)", placeholder: "Asked to stop, competitor, existing customer" }
  ], function (d) {
    var body = { kind: d.kind, value: d.value, reason: d.reason, source: "manual" };
    return api("/api/blocklist", { method: "POST", body: body }).then(function (r) {
      toast("Blocked " + (r.value || d.value) + ". Queued sends cancelled: " + (r.cancelled_sends || 0) + ".", "success");
    });
  }, "Block");
}
function removeBlockEntry(id, value) {
  confirmModal("Remove from the block list?", value + " will be allowed to receive email again. Unsubscribe and bounce records, if any, still apply.", "Remove", function () {
    return api("/api/blocklist/" + id, { method: "DELETE" }).then(function (r) {
      toast(r && r.remaining_suppression
        ? "Removed, but an unsubscribe or bounce record still suppresses this address."
        : "Removed from the block list.", r && r.remaining_suppression ? "error" : "success");
      render();
    });
  });
}
function removeSuppressionEntry(id, email) {
  confirmModal("Remove this suppression?", email + " could be enrolled in campaigns again.", "Remove suppression", function () {
    return api("/api/suppressions/" + id, { method: "DELETE" }).then(function () {
      toast("Suppression removed.", "success");
      render();
    });
  });
}
function checkBlockEntry() {
  var email = val("block-check-email");
  var out = el("block-check-result");
  if (!email) { toast("Enter an email address to check.", "error"); return; }
  api("/api/blocklist/check", { method: "POST", body: { email: email } }).then(function (r) {
    out.innerHTML = r && r.blocked
      ? '<div class="error" style="margin:0">' + esc(email) + " is blocked by " + esc(r.kind) + " match on " + esc(r.value)
        + " (source: " + esc(String(r.source || "manual").replace(/_/g, " ")) + "). It will not be emailed.</div>"
      : '<div class="success" style="margin:0">' + esc(email) + " is not blocked.</div>";
  }).catch(function (e) { out.innerHTML = '<div class="error" style="margin:0">' + esc(e.message || e) + "</div>"; });
}
function importBlocklist() {
  openForm("Import block list", [
    { name: "csv", label: "One email or domain per line, or CSV with kind,value,reason", type: "textarea", rows: 10,
      placeholder: "person@company.com" + NL + "competitor.com" + NL + "domain,never.example.com,Existing customer" }
  ], function (d) {
    return api("/api/blocklist/import", { method: "POST", body: { csv: d.csv } }).then(function (r) {
      toast("Import finished: " + (r.added || 0) + " added, " + (r.skipped || 0) + " already blocked.", "success");
    });
  }, "Import");
}
function exportBlocklist() {
  var lines = ["kind,value,reason,source,created_at"];
  (window._blockEntries || []).forEach(function (e) {
    lines.push([e.kind, e.value, e.reason || "", e.source || "", e.created_at || ""]
      .map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(","));
  });
  (window._blockSuppressions || []).forEach(function (s) {
    var isDomain = String(s.email || "").indexOf("*@") === 0;
    lines.push([isDomain ? "domain" : "email", isDomain ? String(s.email).slice(2) : s.email, s.reason || "", s.source || "suppression", s.created_at || ""]
      .map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(","));
  });
  downloadText("blocklist.csv", lines.join(NL) + NL, "text/csv");
  toast("Block list exported as CSV.", "success");
}
function saveBlocklistSettings() {
  var body = {};
  ["auto_add_on_unsubscribe", "auto_add_on_bounce", "auto_add_on_label"].forEach(function (key) {
    var node = el("block-" + key);
    body[key] = !!(node && node.checked);
  });
  api("/api/blocklist/settings", { method: "PUT", body: body }).then(function () {
    toast("Automatic blocking settings saved.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}

function viewSettingsTags() {
  loading("Tag Manager");
  safe(api("/api/tags"), { data: [] }).then(function (r) {
    var tags = listOf(r);
    window._settingsTags = tags;
    var rows = tags.map(function (t) {
      return "<tr><td>" + colorDot(t.color) + '<span class="strong">' + esc(t.name) + "</span>"
        + (t.is_system ? ' <span class="muted">(system)</span>' : "")
        + '<div class="muted">' + esc(t.description || "") + "</div></td>"
        + "<td>" + badge(String(t.kind || "custom").replace(/_/g, " "), "badge-gray") + "</td>"
        + "<td>" + esc(t.record_count == null ? 0 : t.record_count) + " records</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="editTag(' + q(t.id) + ')">Edit</button>'
        + (t.is_system ? "" : '<button class="btn-ghost btn-sm" onclick="mergeTag(' + q(t.id) + "," + q(t.name) + ')">Merge</button>'
          + '<button class="btn-danger btn-sm" onclick="deleteTag(' + q(t.id) + "," + q(t.name) + "," + (t.record_count || 0) + ')">Delete</button>')
        + "</div></td></tr>";
    });
    shell(head("Tag Manager", "Tags across mailboxes, leads, campaigns and lists, with usage counts. Renaming keeps every attachment; merging moves records onto the target tag.",
      '<button class="btn" onclick="newTag()">New tag</button>')
      + table(["Tag", "Kind", "Usage", "Actions"], rows));
  }).catch(function (e) { failView("Tag Manager", e); });
}
function tagFormFields(t) {
  t = t || {};
  return [
    { name: "name", label: "Tag name", value: t.name || "" },
    { name: "color", label: "Color", type: "color", value: /^#[0-9a-fA-F]{6}$/.test(String(t.color || "")) ? t.color : "#64748b" },
    { name: "description", label: "Description", value: t.description || "" }
  ];
}
function newTag() {
  openForm("New tag", tagFormFields(), function (d) {
    return api("/api/tags", { method: "POST", body: d }).then(function () { toast("Tag created.", "success"); });
  }, "Create tag");
}
function editTag(id) {
  var t = (window._settingsTags || []).filter(function (x) { return String(x.id) === String(id); })[0] || {};
  openForm("Edit tag", tagFormFields(t), function (d) {
    return api("/api/tags/" + id, { method: "PATCH", body: d }).then(function () { toast("Tag saved.", "success"); });
  }, "Save tag");
}
function mergeTag(id, name) {
  var others = (window._settingsTags || []).filter(function (x) { return String(x.id) !== String(id); });
  if (!others.length) { toast("Create another tag first, then merge into it.", "error"); return; }
  openForm("Merge tag", [
    { name: "target_id", label: "Merge " + name + " into", type: "select",
      options: others.map(function (t) { return [t.id, t.name + " (" + (t.record_count || 0) + " records)"]; }),
      help: "Every record tagged " + name + " moves to the target tag, then " + name + " is deleted. This cannot be undone." }
  ], function (d) {
    return api("/api/tags/" + id + "/merge", { method: "POST", body: { target_id: d.target_id } }).then(function (r) {
      toast("Merged. Target tag now has " + (r.target_record_count || 0) + " records.", "success");
    });
  }, "Merge tag");
}
function deleteTag(id, name, count) {
  confirmModal("Delete tag " + name + "?", "It will be removed from " + count + " record(s). The records themselves are not deleted.", "Delete tag", function () {
    return api("/api/tags/" + id, { method: "DELETE" }).then(function () { toast("Tag deleted.", "success"); render(); });
  });
}

function viewSettingsFields() {
  loading("Additional Fields");
  safe(api("/api/custom-variables"), { data: [], builtin: [] }).then(function (r) {
    var fields = listOf(r);
    var builtin = (r && r.builtin) || [];
    window._settingsFields = fields;
    var rows = fields.map(function (f, i) {
      return '<tr><td><span class="strong">' + esc(f.label || f.name) + '</span><div class="muted">Variable: ' + esc(f.name) + "</div></td>"
        + "<td>" + badge(f.field_type || "text", "badge-blue") + "</td>"
        + "<td>" + (f.required ? badge("Required", "badge-amber") : badge("Optional", "badge-gray")) + "</td>"
        + "<td>" + esc(f.default_value == null || f.default_value === "" ? "—" : f.default_value) + "</td>"
        + '<td><div class="row-tight">'
        + '<button class="btn-ghost btn-sm" onclick="moveField(' + q(f.id) + ',-1)"' + (i === 0 ? " disabled" : "") + ">Move up</button>"
        + '<button class="btn-ghost btn-sm" onclick="moveField(' + q(f.id) + ',1)"' + (i === fields.length - 1 ? " disabled" : "") + ">Move down</button>"
        + '<button class="btn-ghost btn-sm" onclick="editField(' + q(f.id) + ')">Edit</button>'
        + '<button class="btn-danger btn-sm" onclick="deleteField(' + q(f.id) + "," + q(f.name) + ')">Delete</button>'
        + "</div></td></tr>";
    });
    shell(head("Additional Fields", "Custom lead fields you can map on import and use as variables in campaign copy. Field names cannot be renamed after creation.",
      '<button class="btn" onclick="newField()">New field</button>')
      + table(["Field", "Type", "Required", "Default", "Actions"], rows)
      + '<div class="card"><h2>Built-in variables</h2><p class="muted" style="margin:0">'
      + esc(builtin.length ? builtin.map(function (b) { return typeof b === "string" ? b : (b.name || ""); }).filter(Boolean).join(", ") : "First name, last name, company, title and email are always available.")
      + "</p></div>");
  }).catch(function (e) { failView("Additional Fields", e); });
}
function fieldFormFields(f) {
  f = f || {};
  return [
    { name: "name", label: "Variable name (letters, numbers, underscores)", value: f.name || "", placeholder: "pain_point" },
    { name: "label", label: "Display label", value: f.label || "" },
    { name: "field_type", label: "Type", type: "select", value: f.field_type || "text",
      options: [["text", "Text"], ["number", "Number"], ["date", "Date"], ["boolean", "Yes / no"], ["url", "URL"], ["email", "Email"]] },
    { name: "default_value", label: "Default value", value: f.default_value || "" },
    { name: "description", label: "Description", value: f.description || "" },
    { name: "required", label: "Required on import", type: "checkbox", value: !!f.required }
  ];
}
function newField() {
  openForm("New additional field", fieldFormFields(), function (d) {
    d.sort_order = (window._settingsFields || []).length;
    return api("/api/custom-variables", { method: "POST", body: d }).then(function () { toast("Field created.", "success"); });
  }, "Create field");
}
function editField(id) {
  var f = (window._settingsFields || []).filter(function (x) { return String(x.id) === String(id); })[0] || {};
  openForm("Edit field", fieldFormFields(f), function (d) {
    return api("/api/custom-variables/" + id, { method: "PATCH", body: d }).then(function () { toast("Field saved.", "success"); });
  }, "Save field");
}
function moveField(id, direction) {
  var fields = (window._settingsFields || []).slice();
  var index = -1;
  fields.forEach(function (f, i) { if (String(f.id) === String(id)) index = i; });
  var swap = index + direction;
  if (index < 0 || swap < 0 || swap >= fields.length) return;
  var tmp = fields[index];
  fields[index] = fields[swap];
  fields[swap] = tmp;
  var chain = Promise.resolve();
  fields.forEach(function (f, i) {
    chain = chain.then(function () {
      return api("/api/custom-variables/" + f.id, { method: "PATCH", body: { sort_order: i } });
    });
  });
  chain.then(function () { toast("Field order saved.", "success"); render(); })
    .catch(function (e) { toast(e.message || e, "error"); });
}
function deleteField(id, name) {
  confirmModal("Delete field " + name + "?", "Stored values for this field on leads will be deleted too.", "Delete field", function () {
    return api("/api/custom-variables/" + id, { method: "DELETE" }).then(function () { toast("Field deleted.", "success"); render(); });
  });
}

function labelActionSummary(actions) {
  actions = actions || {};
  var parts = [];
  if (actions.notify) parts.push("Notify");
  if (actions.auto_assign) parts.push("Assign");
  if (actions.auto_blocklist) parts.push("Block sender");
  if (actions.crm_sync) parts.push("Sync to CRM");
  if (actions.stop_sequence || actions.stop) parts.push("Stop sequence");
  if (actions.subsequence_id || actions.subsequence) parts.push("Start subsequence");
  return parts.length ? parts.join(", ") : "No action";
}
function viewSettingsLabels() {
  loading("AI Reply Labels");
  safe(api("/api/labels"), { data: [] }).then(function (r) {
    var labels = listOf(r);
    window._settingsLabels = labels;
    var rows = labels.map(function (l) {
      return "<tr><td>" + colorDot(l.color) + '<span class="strong">' + esc(l.name) + "</span>"
        + (l.is_system ? ' <span class="muted">(system)</span>' : "")
        + '<div class="muted">' + esc(l.description || "") + "</div></td>"
        + "<td>" + badge(l.sentiment || "neutral", l.sentiment === "positive" ? "badge-green" : l.sentiment === "negative" ? "badge-red" : "badge-gray") + "</td>"
        + "<td>" + (l.ai_enabled ? badge("AI on", "badge-green") : badge("AI off", "badge-gray"))
        + '<div class="muted">Confidence ' + esc(Math.round(Number(l.confidence_threshold == null ? 0.6 : l.confidence_threshold) * 100)) + "% · " + esc(l.trigger_scope || "every") + " reply</div></td>"
        + "<td>" + esc(labelActionSummary(l.actions)) + "</td>"
        + "<td>" + esc(l.lead_count || 0) + " leads</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="editLabel(' + q(l.id) + ')">Edit</button>'
        + (l.is_system ? "" : '<button class="btn-danger btn-sm" onclick="deleteLabel(' + q(l.id) + "," + q(l.name) + ')">Delete</button>')
        + "</div></td></tr>";
    });
    shell(head("AI Reply Labels", "How incoming replies are classified, and what happens when each label is applied. Test the classifier before trusting it on live replies.",
      '<button class="btn" onclick="newLabel()">New label</button>')
      + table(["Label", "Sentiment", "AI detection", "Action", "Usage", ""], rows)
      + '<div class="card"><h2>Test the classifier</h2>'
      + '<label>Sample reply subject</label><input id="label-test-subject" type="text" placeholder="Re: Quick idea">'
      + '<label>Sample reply</label><textarea id="label-test-body" rows="4" placeholder="Paste a sample reply to see how it is classified"></textarea>'
      + '<div class="row" style="margin-top:14px"><button class="btn-ghost" onclick="testLabelClassifier()">Classify sample reply</button></div>'
      + '<div id="label-test-result" style="margin-top:12px"></div></div>'
      + '<div class="card"><h2>Categorization prompt</h2>'
      + '<p class="muted">Extra guidance for the AI classifier, applied to every reply in this workspace.</p>'
      + '<textarea id="label-prompt" rows="4" placeholder="For example: Treat pricing questions as Interested.">' + esc((r && r.label_prompt) || "") + "</textarea>"
      + '<div class="row" style="margin-top:14px"><button class="btn" onclick="saveLabelPrompt()">Save prompt</button></div></div>');
  }).catch(function (e) { failView("AI Reply Labels", e); });
}
function labelFormFields(l) {
  l = l || {};
  var a = l.actions || {};
  return [
    { name: "name", label: "Label name", value: l.name || "" },
    { name: "description", label: "Description / prompt guidance", value: l.description || "" },
    { name: "color", label: "Color", type: "color", value: /^#[0-9a-fA-F]{6}$/.test(String(l.color || "")) ? l.color : "#64748b" },
    { name: "sentiment", label: "Sentiment", type: "select", value: l.sentiment || "neutral",
      options: [["positive", "Positive"], ["neutral", "Neutral"], ["negative", "Negative"]] },
    { name: "trigger_scope", label: "Trigger on", type: "select", value: l.trigger_scope || "every",
      options: [["every", "Every reply"], ["first", "First reply only"]] },
    { name: "confidence_threshold", label: "Confidence threshold (0 to 1)", type: "number",
      value: l.confidence_threshold == null ? 0.6 : l.confidence_threshold },
    { name: "ai_enabled", label: "AI detection enabled", type: "checkbox", value: l.ai_enabled !== false },
    { name: "notify", label: "Action: notify the team", type: "checkbox", value: !!a.notify },
    { name: "auto_assign", label: "Action: assign the lead", type: "checkbox", value: !!a.auto_assign },
    { name: "auto_blocklist", label: "Action: block the sender", type: "checkbox", value: !!a.auto_blocklist },
    { name: "crm_sync", label: "Action: sync to CRM", type: "checkbox", value: !!a.crm_sync }
  ];
}
function labelPayload(d) {
  return {
    name: d.name, description: d.description, color: d.color, sentiment: d.sentiment,
    trigger_scope: d.trigger_scope,
    confidence_threshold: d.confidence_threshold === "" ? 0.6 : Number(d.confidence_threshold),
    ai_enabled: !!d.ai_enabled,
    actions: { notify: !!d.notify, auto_assign: !!d.auto_assign, auto_blocklist: !!d.auto_blocklist, crm_sync: !!d.crm_sync }
  };
}
function newLabel() {
  openForm("New AI reply label", labelFormFields(), function (d) {
    return api("/api/labels", { method: "POST", body: labelPayload(d) }).then(function () { toast("Label created.", "success"); });
  }, "Create label");
}
function editLabel(id) {
  var l = (window._settingsLabels || []).filter(function (x) { return String(x.id) === String(id); })[0] || {};
  openForm("Edit label", labelFormFields(l), function (d) {
    return api("/api/labels/" + id, { method: "PATCH", body: labelPayload(d) }).then(function () { toast("Label saved.", "success"); });
  }, "Save label");
}
function deleteLabel(id, name) {
  confirmModal("Delete label " + name + "?", "Leads with this label will be unlabelled. Label history is kept for audit.", "Delete label", function () {
    return api("/api/labels/" + id, { method: "DELETE" }).then(function () { toast("Label deleted.", "success"); render(); });
  });
}
function testLabelClassifier() {
  var out = el("label-test-result");
  out.innerHTML = '<p class="muted">Classifying…</p>';
  api("/api/ai/classify", { method: "POST", body: { subject: val("label-test-subject"), body: val("label-test-body") } })
    .then(function (d) {
      out.innerHTML = "<p>" + statusBadge(d.classification || "unclassified")
        + (d.confidence != null ? ' <span class="muted">Confidence ' + esc(Math.round(Number(d.confidence) * (Number(d.confidence) <= 1 ? 100 : 1))) + "%</span>" : "")
        + (d.provider ? ' <span class="muted">via ' + esc(d.provider) + "</span>" : "") + "</p>";
    })
    .catch(function (e) { out.innerHTML = '<div class="error">' + esc(e.message || e) + "</div>"; });
}
function saveLabelPrompt() {
  api("/api/labels/settings", { method: "PUT", body: { label_prompt: val("label-prompt") } }).then(function () {
    toast("Categorization prompt saved.", "success");
  }).catch(function (e) { toast(e.message || e, "error"); });
}

function viewSettingsDeliverability() {
  loading("Deliverability Settings");
  Promise.all([
    safe(api("/api/tracking-domains"), []),
    safe(api("/api/deliverability/esp-rules"), []),
    safe(api("/api/deliverability/domain-caps"), []),
    safe(api("/api/blocklist/settings"), {})
  ]).then(function (r) {
    var domains = listOf(r[0]);
    var rules = listOf(r[1]);
    var caps = listOf(r[2]);
    var trackingRows = domains.map(function (d) {
      return '<tr><td><span class="strong">' + esc(d.hostname) + "</span>"
        + (d.is_default ? ' <span class="muted">(workspace default)</span>' : "")
        + '<div class="muted">CNAME target: ' + esc(d.expected_cname || "shown after creation") + "</div></td>"
        + "<td>" + statusBadge(d.status) + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="verifyTrackingDomain(' + q(d.id) + ')">Verify DNS</button>'
        + '<button class="btn-ghost btn-sm" onclick="defaultTrackingDomain(' + q(d.id) + ')">Make default</button>'
        + '<button class="btn-danger btn-sm" onclick="retireTrackingDomain(' + q(d.id) + "," + q(d.hostname) + ')">Retire</button></div></td></tr>';
    });
    var ruleRows = rules.map(function (rule) {
      return "<tr><td>" + esc(String(rule.recipient_esp || "").replace(/_/g, " "))
        + (rule.recipient_seg ? '<div class="muted">Gateway: ' + esc(rule.recipient_seg) + "</div>" : "") + "</td>"
        + "<td>" + badge(String(rule.action || "ignore").replace(/_/g, " "), "badge-blue") + "</td>"
        + "<td>" + esc(rule.sender_provider || "Any sender") + (rule.sender_tag ? " · tag " + esc(rule.sender_tag) : "") + "</td>"
        + "<td>" + (rule.enabled ? badge("On", "badge-green") : badge("Off", "badge-gray")) + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="toggleEspRule(' + q(rule.id) + "," + (rule.enabled ? "false" : "true") + ')">'
        + (rule.enabled ? "Turn off" : "Turn on") + '</button><button class="btn-danger btn-sm" onclick="deleteEspRule(' + q(rule.id) + ')">Delete</button></div></td></tr>';
    });
    var capRows = caps.map(function (c) {
      return '<tr><td><span class="strong">' + esc(c.recipient_domain) + "</span></td>"
        + "<td>" + esc(c.daily_cap) + " per day</td><td>" + esc(c.used_today || 0) + " used today</td>"
        + '<td><button class="btn-danger btn-sm" onclick="deleteDomainCap(' + q(c.id) + "," + q(c.recipient_domain) + ')">Remove cap</button></td></tr>';
    });
    shell(head("Deliverability Settings", "Workspace defaults for tracking, provider matching and per-domain sending caps. A mailbox is quarantined automatically at 3 spam reports or a bounce rate above 5%.",
      '<button class="btn-ghost" onclick="go(' + q("deliverability-pro") + ')">Deliverability Pro</button>')
      + '<div class="row" style="margin-bottom:12px"><h2 style="margin:0">Tracking domains</h2><span class="spacer"></span>'
      + '<button class="btn" onclick="newTrackingDomain()">Add tracking domain</button></div>'
      + (trackingRows.length ? table(["Hostname", "Status", "Actions"], trackingRows)
        : emptyCard("No custom tracking domain yet. Add one, point its CNAME at the target shown, then verify. Until then, links use the default Warmbly tracking host.",
          '<button class="btn btn-sm" onclick="newTrackingDomain()">Add tracking domain</button>'))
      + '<div class="row" style="margin:26px 0 12px"><h2 style="margin:0">Provider matching (ESP and gateway rules)</h2><span class="spacer"></span>'
      + '<button class="btn-ghost" onclick="newEspRule()">New rule</button></div>'
      + (ruleRows.length ? table(["Recipient provider", "Action", "Sender", "State", ""], ruleRows)
        : emptyCard("No provider rules yet. Add one to match sender provider to recipient provider, or to skip strict gateways.",
          '<button class="btn btn-sm" onclick="newEspRule()">New rule</button>'))
      + '<div class="row" style="margin:26px 0 12px"><h2 style="margin:0">Per-domain daily caps</h2><span class="spacer"></span>'
      + '<button class="btn-ghost" onclick="newDomainCap()">New cap</button></div>'
      + (capRows.length ? table(["Recipient domain", "Cap", "Usage", ""], capRows)
        : emptyCard("No per-domain caps yet. Caps slow sending to one recipient domain so a single provider never sees a burst.",
          '<button class="btn btn-sm" onclick="newDomainCap()">New cap</button>')));
  }).catch(function (e) { failView("Deliverability Settings", e); });
}
function newTrackingDomain() {
  openForm("Add tracking domain", [
    { name: "hostname", label: "Hostname", placeholder: "track.yourcompany.com",
      help: "You will get a CNAME target to add in DNS, then verify here." }
  ], function (d) {
    return api("/api/tracking-domains", { method: "POST", body: d }).then(function (r) {
      showResult("Tracking domain added",
        '<p class="sub">' + esc(r.dns_instructions || "Add the CNAME record, then verify.") + "</p>"
        + '<label>CNAME target</label><div class="copy-row"><input id="tracking-target" type="text" readonly value="' + esc(r.expected_cname || "") + '">'
        + '<button class="btn" onclick="copyText(document.getElementById(' + q("tracking-target") + ").value," + q("CNAME target copied.") + ')">Copy target</button></div>');
      return true;
    });
  }, "Add domain");
}
function verifyTrackingDomain(id) {
  toast("Checking DNS…");
  api("/api/tracking-domains/" + id + "/verify", { method: "POST", body: {} }).then(function (r) {
    toast("Tracking domain status: " + (r.status || "checked") + ".", r.status === "verified" ? "success" : "error");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function defaultTrackingDomain(id) {
  api("/api/tracking-domains/" + id, { method: "PATCH", body: { is_default: true } }).then(function () {
    toast("Workspace default tracking domain updated.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function retireTrackingDomain(id, hostname) {
  confirmModal("Retire " + hostname + "?", "Links in already-sent mail keep resolving, but new mail will not use this hostname.", "Retire domain", function () {
    return api("/api/tracking-domains/" + id, { method: "DELETE" }).then(function () {
      toast("Tracking domain retired.", "success");
      render();
    });
  });
}
function newEspRule() {
  openForm("New provider rule", [
    { name: "recipient_esp", label: "Recipient provider", type: "select",
      options: [["google", "Google"], ["microsoft", "Microsoft"], ["yahoo", "Yahoo"], ["other", "Other"], ["*", "All providers"]] },
    { name: "recipient_seg", label: "Security gateway (optional)", placeholder: "Proofpoint, Mimecast, Barracuda" },
    { name: "action", label: "Action", type: "select",
      options: [["match", "Match sender provider"], ["mismatch", "Avoid same provider"], ["skip", "Skip these recipients"], ["ignore", "Ignore"]] },
    { name: "sender_provider", label: "Sender provider (for match rules)", type: "select",
      options: [["", "Any"], ["google", "Google"], ["microsoft", "Microsoft"]] },
    { name: "sender_tag", label: "Sender tag (optional)" }
  ], function (d) {
    if (!d.sender_provider) delete d.sender_provider;
    if (!d.recipient_seg) delete d.recipient_seg;
    if (!d.sender_tag) delete d.sender_tag;
    return api("/api/deliverability/esp-rules", { method: "POST", body: d }).then(function () { toast("Provider rule created.", "success"); });
  }, "Create rule");
}
function toggleEspRule(id, enabled) {
  api("/api/deliverability/esp-rules/" + id, { method: "PATCH", body: { enabled: enabled } }).then(function () {
    toast(enabled ? "Rule turned on." : "Rule turned off.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteEspRule(id) {
  confirmModal("Delete this provider rule?", "Sending will no longer apply this matching rule.", "Delete rule", function () {
    return api("/api/deliverability/esp-rules/" + id, { method: "DELETE" }).then(function () {
      toast("Rule deleted.", "success");
      render();
    });
  });
}
function newDomainCap() {
  openForm("New per-domain cap", [
    { name: "recipient_domain", label: "Recipient domain", placeholder: "company.com, or * for every domain" },
    { name: "daily_cap", label: "Maximum sends per day", type: "number", value: 50 }
  ], function (d) {
    return api("/api/deliverability/domain-caps", { method: "POST", body: d }).then(function () { toast("Domain cap saved.", "success"); });
  }, "Save cap");
}
function deleteDomainCap(id, domain) {
  confirmModal("Remove cap for " + domain + "?", "Sending to this domain will no longer be capped.", "Remove cap", function () {
    return api("/api/deliverability/domain-caps/" + id, { method: "DELETE" }).then(function () {
      toast("Domain cap removed.", "success");
      render();
    });
  });
}

function apiKeyRows(keys, scope) {
  return keys.filter(function (k) {
    var type = k.key_type || "workspace";
    return scope === "account" ? type === "account" : type !== "account";
  }).map(function (k) {
    var state = k.revoked_at ? badge("Revoked", "badge-red")
      : (k.expires_at && new Date(k.expires_at) < new Date() ? badge("Expired", "badge-red") : badge("Active", "badge-green"));
    return '<tr><td><span class="strong">' + esc(k.name) + '</span><div class="muted">' + esc(k.key_prefix || "") + "…</div></td>"
      + "<td>" + esc(String(k.key_type || "workspace").replace(/_/g, " ")) + '<div class="muted">' + esc(k.access_level || "full") + " access</div></td>"
      + "<td>" + esc((k.abilities && k.abilities.length) ? k.abilities.join(", ") : "All abilities") + "</td>"
      + "<td>" + state + '<div class="muted">Last used ' + fmtDate(k.last_used_at) + "</div></td>"
      + '<td class="muted">' + fmtDate(k.created_at) + "</td>"
      + '<td>' + (k.revoked_at ? "" : '<button class="btn-danger btn-sm" onclick="revokeApiKey(' + q(k.id) + ')">Revoke</button>') + "</td></tr>";
  });
}
function viewApiKeysPage(scope) {
  var isAccount = scope === "account";
  var title = isAccount ? "Account API Keys" : "Workspace API Keys";
  loading(title);
  Promise.all([
    safe(api("/api/api-keys"), []),
    safe(api("/api/developer/connected-agents"), []),
    safe(api("/api/developer/mcp-tools"), null)
  ]).then(function (r) {
    var keys = listOf(r[0]);
    var agents = listOf(r[1]);
    var tools = r[2] || {};
    var rows = apiKeyRows(keys, scope);
    var agentRows = agents.map(function (a) {
      return "<tr><td>" + esc(a.client_name || a.client_id || "Connected app") + "</td><td>" + badge(a.scope || "read", "badge-blue")
        + "</td><td>" + statusBadge(a.status) + '</td><td class="muted">' + fmtDate(a.last_used_at || a.created_at) + "</td>"
        + "<td>" + (a.status === "active" ? '<button class="btn-danger btn-sm" onclick="revokeConnectedAgent(' + q(a.id) + ')">Disconnect</button>' : "") + "</td></tr>";
    });
    var mcpUrl = location.origin + "/mcp";
    shell(head(title, isAccount
        ? "Account keys reach every workspace you own. Use them for agency tooling, and keep workspace keys for single-workspace integrations."
        : "Workspace keys only reach this workspace. That is the safer default for Zapier, Make and CRM syncs.",
      '<button class="btn" onclick="newScopedKey(' + q(scope) + ')">Create ' + (isAccount ? "account" : "workspace") + " API key</button>")
      + '<div class="notice">Secrets are shown once when a key is created and stored hashed. '
      + (isAccount ? "An account key can act across your workspaces, so treat it like a password."
        : "A workspace key cannot see other workspaces, even ones you own.") + "</div>"
      + (rows.length ? table(["Name", "Type", "Abilities", "Status", "Created", ""], rows)
        : emptyCard("No " + scope + " API keys yet. Create one to connect Zapier, Make, your CRM or your own scripts.",
          '<button class="btn btn-sm" onclick="newScopedKey(' + q(scope) + ')">Create API key</button>'))
      + '<div class="card"><h2>Connected apps and MCP</h2>'
      + '<p class="muted">Connect Claude, ChatGPT or any MCP client to this workspace. '
      + esc(tools.count || 0) + " tools are available, read-only by default, and every connected app can be disconnected here.</p>"
      + '<label>MCP endpoint</label><div class="copy-row"><input id="mcp-endpoint" type="text" readonly value="' + esc(mcpUrl) + '">'
      + '<button class="btn-ghost" onclick="copyText(document.getElementById(' + q("mcp-endpoint") + ").value," + q("MCP endpoint copied.") + ')">Copy endpoint</button></div>'
      + '<div class="row" style="margin-top:14px"><a class="btn-ghost" href="/api/openapi.json" target="_blank" rel="noopener">API documentation</a>'
      + '<a class="btn-ghost" href="/llms.txt" target="_blank" rel="noopener">Agent guide</a>'
      + '<button class="btn-ghost" onclick="go(' + q("developers") + ')">Connected apps</button></div>'
      + (agentRows.length ? '<h3 style="margin-top:20px">Connected apps</h3>' + table(["App", "Scope", "Status", "Last used", ""], agentRows)
        : '<p class="help">No apps connected yet. Add the MCP endpoint above in Claude or ChatGPT and approve access when prompted.</p>')
      + "</div>");
  }).catch(function (e) { failView(title, e); });
}
function viewSettingsAccountKeys() { viewApiKeysPage("account"); }
function viewSettingsWorkspaceKeys() { viewApiKeysPage("workspace"); }
function newScopedKey(scope) {
  openForm("Create " + scope + " API key", [
    { name: "name", label: "Key name", placeholder: scope === "account" ? "Agency reporting" : "Zapier production" },
    { name: "access_level", label: "Access level", type: "select", value: "full",
      options: [["full", "Full access"], ["read", "Read only"]] },
    { name: "abilities", label: "Abilities (optional, comma separated)", placeholder: "campaigns:read, leads:write",
      help: "Leave blank for all abilities, or list only what this integration needs." },
    { name: "expires_in_days", label: "Expires in days (optional)", type: "number" },
    { name: "member_management", label: "Allow member management", type: "checkbox" },
    { name: "provisioning", label: "Allow provisioning orders", type: "checkbox" }
  ], function (d) {
    var body = { name: d.name || "API key", key_type: scope, access_level: d.access_level,
      member_management: !!d.member_management, provisioning: !!d.provisioning };
    if (d.abilities) body.abilities = d.abilities.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (d.expires_in_days) body.expires_in_days = Number(d.expires_in_days);
    return api("/api/api-keys", { method: "POST", body: body }).then(function (k) {
      secretOnce("Your API key", "API key", k.key || "",
        "Copy this " + scope + " key now. It is shown once and will not be shown again.");
      return true;
    });
  }, "Create key");
}
function revokeApiKey(id) {
  confirmModal("Revoke this API key?", "Anything using it will stop working immediately.", "Revoke key", function () {
    return api("/api/api-keys/" + id + "/revoke", { method: "POST", body: {} }).then(function () {
      toast("API key revoked.", "success");
      render();
    });
  });
}
function revokeConnectedAgent(id) {
  confirmModal("Disconnect this app?", "It immediately loses access to this workspace.", "Disconnect", function () {
    return api("/api/developer/connected-agents/" + id, { method: "DELETE" }).then(function () {
      toast("App disconnected.", "success");
      render();
    });
  });
}

function viewDeveloper() {
  loading("Developer");
  Promise.all([
    safe(api("/api/api-keys"), []),
    safe(api("/api/jobs?limit=20"), { data: [] }),
    safe(api("/api/developer/endpoint-count"), null),
    safe(api("/api/developer/mcp-tools"), null),
    safe(api("/api/developer/connected-agents"), [])
  ]).then(function (r) {
    var keys = listOf(r[0]);
    var jobs = listOf(r[1]);
    var counts = r[2] || {};
    var tools = r[3] || {};
    var agents = listOf(r[4]);
    var jobRows = jobs.map(function (j) {
      return "<tr><td>" + esc(String(j.type || "").replace(/_/g, " ")) + "</td><td>" + statusBadge(j.status)
        + "</td><td>" + esc(j.progress || 0) + '%</td><td class="muted">' + fmtDate(j.created_at) + "</td></tr>";
    });
    shell(head("Developer", "API keys, connected apps, MCP, background jobs and documentation for this workspace.",
      '<button class="btn" onclick="newScopedKey(' + q("workspace") + ')">New API key</button> '
      + '<button class="btn-ghost" onclick="go(' + q("webhooks") + ')">Webhooks</button>')
      + '<div class="grid">'
      + statCard("API operations", counts.total_operations || "—", (counts.native_operations || 0) + " native operations")
      + statCard("MCP tools", tools.count || counts.mcp_tools || "—", "Streamable HTTP, read-only by default")
      + statCard("Connected apps", agents.filter(function (a) { return a.status === "active"; }).length, "Claude, ChatGPT and MCP clients")
      + statCard("API keys", keys.length, "Account and workspace keys")
      + "</div>"
      + '<div class="card"><h2>API documentation</h2>'
      + '<p class="muted">Authenticate with a Bearer token or an x-api-key header. The same API powers the CLI, SDK and n8n node.</p>'
      + '<div class="row"><a class="btn-ghost" href="/api/openapi.json" target="_blank" rel="noopener">OpenAPI specification</a>'
      + '<a class="btn-ghost" href="/llms.txt" target="_blank" rel="noopener">Agent guide</a>'
      + '<a class="btn-ghost" href="/mcp" target="_blank" rel="noopener">MCP server info</a>'
      + '<button class="btn-ghost" onclick="go(' + q("settings-account-keys") + ')">Account keys</button>'
      + '<button class="btn-ghost" onclick="go(' + q("settings-workspace-keys") + ')">Workspace keys</button>'
      + '<button class="btn-ghost" onclick="go(' + q("settings-integrations") + ')">Integrations</button></div></div>'
      + "<h2>API keys</h2>" + table(["Name", "Type", "Abilities", "Status", "Created", ""], apiKeyRows(keys, "account").concat(apiKeyRows(keys, "workspace")))
      + '<h2 class="section-title">Recent background jobs</h2>'
      + (jobRows.length ? table(["Job", "Status", "Progress", "Created"], jobRows)
        : emptyCard("No background jobs yet. Imports, syncs and send processing will appear here.")));
  }).catch(function (e) { failView("Developer", e); });
}
function viewDevelopers() {
  loading("Connected Apps & MCP");
  Promise.all([
    safe(api("/api/developer/connected-agents"), []),
    safe(api("/api/developer/mcp-tools"), null),
    safe(api("/api/integrations2"), { connectors: [] })
  ]).then(function (r) {
    var agents = listOf(r[0]);
    var tools = r[1] || {};
    var connectors = listOf(r[2]);
    var connected = connectors.filter(function (c) { return c.has_token || c.status === "connected" || c.status === "configured"; });
    var agentRows = agents.map(function (a) {
      return "<tr><td>" + esc(a.client_name || a.client_id || "Connected app") + "</td><td>" + badge(a.scope || "read", "badge-blue")
        + "</td><td>" + statusBadge(a.status) + '</td><td class="muted">' + fmtDate(a.last_used_at || a.created_at) + "</td>"
        + "<td>" + (a.status === "active" ? '<button class="btn-danger btn-sm" onclick="revokeConnectedAgent(' + q(a.id) + ')">Disconnect</button>' : "") + "</td></tr>";
    });
    var mcpUrl = location.origin + "/mcp";
    shell(head("Connected Apps & MCP", "Claude, ChatGPT and other MCP clients connected to this workspace, with the scope each one was granted.")
      + '<div class="card"><h2>Connect an app</h2>'
      + '<p class="muted">Add this MCP endpoint in Claude, ChatGPT or your MCP client, then approve access. '
      + esc(tools.count || 0) + " tools are exposed; write and send tools stay off unless the granted scope allows them.</p>"
      + '<label>MCP endpoint</label><div class="copy-row"><input id="mcp-endpoint" type="text" readonly value="' + esc(mcpUrl) + '">'
      + '<button class="btn" onclick="copyText(document.getElementById(' + q("mcp-endpoint") + ").value," + q("MCP endpoint copied.") + ')">Copy endpoint</button></div>'
      + '<div class="row" style="margin-top:14px"><a class="btn-ghost" href="/.well-known/oauth-authorization-server" target="_blank" rel="noopener">OAuth discovery</a>'
      + '<button class="btn-ghost" onclick="go(' + q("settings-integrations") + ')">All integrations (' + connected.length + " connected)</button></div></div>"
      + (agentRows.length ? table(["App", "Scope", "Status", "Last used", ""], agentRows)
        : emptyCard("No apps connected yet. Connect Claude or ChatGPT with the MCP endpoint above and it will appear here with its scope.")));
  }).catch(function (e) { failView("Connected Apps & MCP", e); });
}

var WEBHOOK_EVENT_FALLBACK = ["email.sent", "email.opened", "email.clicked", "email.replied", "lead.interested",
  "lead.meeting_booked", "lead.not_interested", "lead.out_of_office", "email.bounced", "lead.unsubscribed",
  "campaign.completed", "mailbox.disconnected", "tag.attached", "blocklist.email_added", "deal.stage_changed", "system.alert"];
function viewWebhooks() {
  loading("Webhooks");
  Promise.all([
    safe(api("/api/webhooks-v2"), []),
    safe(api("/api/webhooks-v2/summary"), null),
    safe(api("/api/webhooks-v2/deliveries?limit=20"), { data: [] })
  ]).then(function (r) {
    var hooks = listOf(r[0]);
    var summary = r[1] || {};
    var deliveries = listOf(r[2]);
    window._settingsHooks = hooks;
    var rows = hooks.map(function (h) {
      var state = h.disabled_at ? badge("Auto-disabled", "badge-red") : (h.enabled ? badge("Enabled", "badge-green") : badge("Disabled", "badge-gray"));
      return '<tr><td><span class="strong">' + esc(h.name) + '</span><div class="muted">' + esc(h.url) + "</div></td>"
        + "<td>" + esc((h.events || []).join(", ")) + '<div class="muted">' + esc(h.scope || "workspace") + " scope</div></td>"
        + "<td>" + state + (h.failure_count ? '<div class="muted">' + esc(h.failure_count) + " consecutive failures</div>" : "") + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="testSettingsHook(' + q(h.id) + ')">Send test</button>'
        + '<button class="btn-ghost btn-sm" onclick="editSettingsHook(' + q(h.id) + ')">Edit</button>'
        + '<button class="btn-ghost btn-sm" onclick="settingsHookDeliveries(' + q(h.id) + ')">Delivery log</button>'
        + '<button class="btn-ghost btn-sm" onclick="rotateSettingsHook(' + q(h.id) + ')">Rotate secret</button>'
        + '<button class="btn-ghost btn-sm" onclick="toggleSettingsHook(' + q(h.id) + "," + (h.enabled ? "false" : "true") + ')">' + (h.enabled ? "Disable" : "Enable") + "</button>"
        + '<button class="btn-danger btn-sm" onclick="deleteSettingsHook(' + q(h.id) + ')">Delete</button></div></td></tr>';
    });
    var logRows = deliveries.map(function (d) {
      return "<tr><td>" + esc(d.event_type || "") + "</td><td>" + statusBadge(d.status) + "</td><td>" + esc(d.status_code || "")
        + "</td><td>" + esc(d.attempt || 1) + '</td><td class="muted">' + fmtDate(d.created_at) + "</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="replayDelivery(' + q(d.id) + ')">Retry</button></td></tr>';
    });
    var delivered = (summary.deliveries && summary.deliveries.delivered) || 0;
    shell(head("Webhooks", "Signed event notifications to your systems, with an event picker, test delivery, delivery log and automatic retries.",
      '<button class="btn" onclick="newSettingsHook()">New webhook</button>')
      + '<div class="notice">Deliveries are signed with HMAC-SHA256 and retried five times over 24 hours. '
      + "Last 7 days: " + esc(delivered) + " delivered.</div>"
      + (rows.length ? table(["Webhook", "Events", "Status", "Actions"], rows)
        : emptyCard("No webhooks yet. Add an HTTPS endpoint and pick the events it should receive, for example replies for Zapier or Make.",
          '<button class="btn btn-sm" onclick="newSettingsHook()">New webhook</button>'))
      + '<h2 class="section-title">Recent deliveries</h2>'
      + (logRows.length ? table(["Event", "Status", "HTTP", "Attempt", "When", ""], logRows)
        : emptyCard("No deliveries yet. Send a test from any webhook and it will appear here.")));
  }).catch(function (e) { failView("Webhooks", e); });
}
function hookForm(hook) {
  hook = hook || null;
  safe(api("/api/webhooks-v2/events"), null).then(function (r) {
    var catalog = r && Array.isArray(r.events) ? r.events.map(function (e) { return e.event || e; }) : WEBHOOK_EVENT_FALLBACK;
    var selected = hook ? (hook.events || []) : ["email.replied"];
    var allEvents = selected.indexOf("*") >= 0;
    var picker = catalog.map(function (eventName) {
      return '<label><input type="checkbox" data-hook-event="' + esc(eventName) + '"'
        + (allEvents || selected.indexOf(eventName) >= 0 ? " checked" : "") + "><span>" + esc(eventName) + "</span></label>";
    }).join("");
    openModal(hook ? "Edit webhook" : "New webhook",
      '<label>Name</label><input id="hook-name" type="text" value="' + esc(hook ? hook.name : "") + '" placeholder="CRM sync">'
      + '<label>HTTPS endpoint URL</label><input id="hook-url" type="url" value="' + esc(hook ? hook.url : "") + '" placeholder="https://hooks.example.com/warmbly">'
      + '<label>Scope</label><select id="hook-scope">'
      + ["workspace", "account", "client", "campaign"].map(function (s) {
          return '<option value="' + s + '"' + (hook && hook.scope === s ? " selected" : "") + ">" + s + "</option>";
        }).join("") + "</select>"
      + '<div class="check-row"><input id="hook-ignore-ooo" type="checkbox"' + (hook && hook.ignore_ooo ? " checked" : "")
      + '><div><label for="hook-ignore-ooo">Ignore out-of-office replies</label></div></div>'
      + "<label>Events</label>"
      + '<div class="row-tight"><button class="btn-ghost btn-sm" onclick="setHookEvents(true)">Select all events</button>'
      + '<button class="btn-ghost btn-sm" onclick="setHookEvents(false)">Clear</button></div>'
      + '<div class="event-picker">' + picker + "</div>"
      + '<div class="row" style="margin-top:20px"><button class="btn" id="hook-submit">'
      + (hook ? "Save webhook" : "Create webhook") + '</button><button class="btn-ghost" onclick="closeForm()">Cancel</button></div>', true);
    el("hook-submit").onclick = function () {
      var events = [];
      document.querySelectorAll("[data-hook-event]").forEach(function (node) {
        if (node.checked) events.push(node.getAttribute("data-hook-event"));
      });
      if (!events.length) { formError(new Error("Pick at least one event.")); return; }
      if (events.length === catalog.length) events = ["*"];
      var body = { name: val("hook-name"), url: val("hook-url"), scope: val("hook-scope"),
        ignore_ooo: !!(el("hook-ignore-ooo") && el("hook-ignore-ooo").checked), events: events };
      var request = hook
        ? api("/api/webhooks-v2/" + hook.id, { method: "PATCH", body: body })
        : api("/api/webhooks-v2", { method: "POST", body: body });
      request.then(function (h) {
        if (!hook && h && h.signing_secret) {
          secretOnce("Webhook created", "Signing secret", h.signing_secret,
            "Store this signing secret now and verify the signature header on every delivery. It is shown once.");
        } else {
          closeForm();
          toast("Webhook saved.", "success");
          render();
        }
      }).catch(function (e) { formError(e); });
    };
  });
}
function setHookEvents(checked) {
  document.querySelectorAll("[data-hook-event]").forEach(function (node) { node.checked = !!checked; });
}
function newSettingsHook() { hookForm(null); }
function editSettingsHook(id) {
  var hook = (window._settingsHooks || []).filter(function (h) { return String(h.id) === String(id); })[0];
  hookForm(hook || { id: id });
}
function testSettingsHook(id) {
  toast("Sending test event…");
  api("/api/webhooks-v2/" + id + "/test", { method: "POST", body: {} }).then(function (r) {
    var d = (r && r.delivery) || {};
    toast(d.status === "delivered" ? "Test event delivered." : "Test delivery " + (d.status || "finished") + (d.error ? ": " + d.error : "") + ".",
      d.status === "delivered" ? "success" : "error");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function settingsHookDeliveries(id) {
  api("/api/webhooks-v2/" + id + "/deliveries?limit=30").then(function (page) {
    var rows = listOf(page).map(function (d) {
      return "<tr><td>" + esc(d.event_type || "") + "</td><td>" + statusBadge(d.status) + "</td><td>" + esc(d.status_code || "")
        + "</td><td>" + esc(d.attempt || 1) + '</td><td class="muted">' + fmtDate(d.created_at) + "</td>"
        + '<td><button class="btn-ghost btn-sm" onclick="replayDelivery(' + q(d.id) + ')">Retry</button></td></tr>';
    });
    showResult("Webhook delivery log", rows.length ? table(["Event", "Status", "HTTP", "Attempt", "When", ""], rows)
      : '<p class="muted">No deliveries yet for this webhook.</p>');
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function replayDelivery(deliveryId) {
  api("/api/webhooks-v2/deliveries/" + deliveryId + "/replay", { method: "POST", body: {} }).then(function (r) {
    var d = (r && r.delivery) || {};
    toast(d.status === "delivered" ? "Delivery retried successfully." : "Retry " + (d.status || "finished") + (d.error ? ": " + d.error : "") + ".",
      d.status === "delivered" ? "success" : "error");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function rotateSettingsHook(id) {
  confirmModal("Rotate signing secret?", "The current secret stops working immediately. Update your receiver with the new secret.", "Rotate secret", function () {
    return api("/api/webhooks-v2/" + id + "/rotate-secret", { method: "POST", body: {} }).then(function (r) {
      secretOnce("New signing secret", "Signing secret", (r && r.signing_secret) || "");
    });
  });
}
function toggleSettingsHook(id, enabled) {
  api("/api/webhooks-v2/" + id, { method: "PATCH", body: { enabled: enabled } }).then(function () {
    toast(enabled ? "Webhook enabled." : "Webhook disabled.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteSettingsHook(id) {
  confirmModal("Delete this webhook?", "Warmbly will stop sending events to it and its delivery log will be removed.", "Delete webhook", function () {
    return api("/api/webhooks-v2/" + id, { method: "DELETE" }).then(function () {
      toast("Webhook deleted.", "success");
      render();
    });
  });
}

function integrationCard(c) {
  var connected = c.has_token || c.status === "connected" || c.status === "configured";
  var state = c.status === "error" ? badge("Needs attention", "badge-red")
    : connected ? badge("Connected", "badge-green") : badge("Not connected", "badge-gray");
  return '<div class="integration-card"><div class="row"><span class="logo-chip">' + esc(String(c.name || "?").slice(0, 1)) + "</span>"
    + "<h3>" + esc(c.name) + '</h3><span class="spacer"></span>' + state + "</div>"
    + '<p class="muted" style="margin:0">' + esc(c.sync_description || c.gate || "") + "</p>"
    + (connected ? "" : '<p class="help">' + esc(c.gate || "Connect your own account to activate this integration.") + "</p>")
    + (c.last_error ? '<p class="help">Last error: ' + esc(c.last_error) + "</p>" : "")
    + (c.last_sync_at ? '<p class="help">Last sync ' + fmtDate(c.last_sync_at) + "</p>" : "")
    + '<span class="spacer"></span><div class="row-tight">'
    + '<button class="btn-ghost btn-sm" onclick="configureConnector(' + q(c.id) + ')">'
    + (connected ? "Configure" : "Connect") + "</button>"
    + '<button class="btn-ghost btn-sm" onclick="testConnector(' + q(c.id) + "," + q(c.name) + ')">Test connection</button>'
    + '<button class="btn-ghost btn-sm" onclick="syncConnector(' + q(c.id) + "," + q(c.name) + ')">Sync now</button>'
    + (connected ? '<button class="btn-danger btn-sm" onclick="disconnectConnector(' + q(c.id) + "," + q(c.name) + ')">Disconnect</button>' : "")
    + "</div></div>";
}
function viewSettingsIntegrations() {
  loading("Integrations");
  Promise.all([
    safe(api("/api/settings"), {}),
    safe(api("/api/integrations2"), { connectors: [] })
  ]).then(function (r) {
    var settings = r[0] || {};
    var org = settings.org || {};
    var ai = settings.ai || {};
    var connectors = listOf(r[1]);
    window._settingsConnectors = connectors;
    var aiConnectors = connectors.filter(function (c) { return c.category === "ai"; });
    var otherConnectors = connectors.filter(function (c) { return c.category !== "ai"; });
    function coreCard(name, configured, description, gate, actions) {
      return '<div class="integration-card"><div class="row"><span class="logo-chip">' + esc(name.slice(0, 1)) + "</span><h3>" + esc(name)
        + '</h3><span class="spacer"></span>' + configuredBadge(configured) + "</div>"
        + '<p class="muted" style="margin:0">' + esc(description) + "</p>"
        + (configured ? "" : '<p class="help">' + esc(gate) + "</p>")
        + '<span class="spacer"></span><div class="row-tight">' + actions + "</div></div>";
    }
    shell(head("Integrations", "Connect your own accounts. Credentials are encrypted, write-only and never shown again; every card says exactly what is needed to activate it.")
      + '<h2>AI providers (bring your own key)</h2>'
      + '<div class="notice">Workers AI is ' + (ai.workers_ai ? "available" : "not available")
      + " and powers AI features out of the box. Add your own OpenAI, Claude, Gemini or DeepSeek key to use your account and models instead. Testing a key only lists models, so it never spends generation credits.</div>"
      + '<div class="integration-grid">' + aiConnectors.map(integrationCard).join("") + "</div>"
      + '<div class="card"><h2>OpenAI key and AI tools</h2>'
      + '<label>OpenAI API key (optional) ' + configuredBadge(org.openai_configured) + '</label>'
      + '<input id="org-openai" type="password" autocomplete="new-password" placeholder="'
      + (org.openai_configured ? "Configured, leave blank to keep" : "Optional, Workers AI works without it") + '">'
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
      + '<div id="ai-classify-results" style="margin-top:12px"></div></div>'
      + '<h2 class="section-title">Team, CRM and automation</h2>'
      + '<div class="integration-grid">'
      + coreCard("Slack", org.slack_configured, "Reply, deal and health events posted to your Slack channel.",
          "Create a Slack incoming webhook and paste its URL below.",
          '<button class="btn-ghost btn-sm" onclick="testIntegration(' + q("slack") + ')">Test Slack</button>')
      + coreCard("HubSpot", org.hubspot_configured, "Sync contacts and deals with HubSpot.",
          "Create a HubSpot private app token and paste it below.",
          '<button class="btn-ghost btn-sm" onclick="testIntegration(' + q("hubspot") + ')">Test HubSpot</button>'
          + '<button class="btn-ghost btn-sm" onclick="syncIntegration(' + q("hubspot") + ')">Sync HubSpot now</button>')
      + coreCard("Pipedrive", org.pipedrive_configured, "Sync contacts and deals with Pipedrive.",
          "Paste your Pipedrive API token below.",
          '<button class="btn-ghost btn-sm" onclick="testIntegration(' + q("pipedrive") + ')">Test Pipedrive</button>'
          + '<button class="btn-ghost btn-sm" onclick="syncIntegration(' + q("pipedrive") + ')">Sync Pipedrive now</button>')
      + coreCard("Zapier", false, "Trigger Zaps from replies and deals, and create Warmbly records from other apps.",
          "Use a workspace API key for actions into Warmbly and a webhook for events out to your Zap.",
          '<button class="btn-ghost btn-sm" onclick="go(' + q("settings-workspace-keys") + ')">Get API key</button>'
          + '<button class="btn-ghost btn-sm" onclick="go(' + q("webhooks") + ')">Add webhook</button>')
      + coreCard("Make", false, "Build Make scenarios on Warmbly events and actions.",
          "Use a workspace API key for actions into Warmbly and a webhook for events out to your scenario.",
          '<button class="btn-ghost btn-sm" onclick="go(' + q("settings-workspace-keys") + ')">Get API key</button>'
          + '<button class="btn-ghost btn-sm" onclick="go(' + q("webhooks") + ')">Add webhook</button>')
      + "</div>"
      + '<div class="card"><h2>Slack, HubSpot and Pipedrive credentials</h2>'
      + '<label>Slack webhook URL ' + configuredBadge(org.slack_configured) + '</label><input id="org-slack" type="url" placeholder="'
      + (org.slack_configured ? "Configured, leave blank to keep" : "https://hooks.slack.com/services/...") + '">'
      + '<label>HubSpot token ' + configuredBadge(org.hubspot_configured) + '</label><input id="org-hubspot" type="password" autocomplete="new-password" placeholder="'
      + (org.hubspot_configured ? "Configured, leave blank to keep" : "HubSpot private app token") + '">'
      + '<label>Pipedrive token ' + configuredBadge(org.pipedrive_configured) + '</label><input id="org-pipedrive" type="password" autocomplete="new-password" placeholder="'
      + (org.pipedrive_configured ? "Configured, leave blank to keep" : "Pipedrive API token") + '">'
      + '<div class="row" style="margin-top:16px"><button class="btn" onclick="saveOrgSettings()">Save integrations</button></div>'
      + '<p class="help">Blank fields keep their current values. Saved credentials are never shown again.</p></div>'
      + '<h2 class="section-title">More integrations</h2>'
      + '<div class="integration-grid">' + otherConnectors.map(integrationCard).join("") + "</div>");
  }).catch(function (e) { failView("Integrations", e); });
}
function configureConnector(id) {
  var c = (window._settingsConnectors || []).filter(function (x) { return x.id === id; })[0] || { id: id, name: id, config_fields: [] };
  var fields = [{ name: "token", label: c.name + " token or API key (stored encrypted, never shown again)", type: "password" }];
  (c.config_fields || []).forEach(function (field) {
    fields.push({ name: "cfg_" + field, label: field.replace(/_/g, " "), value: (c.config && c.config[field]) || "" });
  });
  openForm("Connect " + c.name, fields, function (d) {
    var config = {};
    (c.config_fields || []).forEach(function (field) { if (d["cfg_" + field]) config[field] = d["cfg_" + field]; });
    return api("/api/integrations2/" + id, { method: "PUT", body: { token: d.token, config: config } })
      .then(function () { toast(c.name + " saved. Run Test connection to verify it.", "success"); });
  }, "Save connection");
}
function testConnector(id, name) {
  toast("Testing " + name + "…");
  api("/api/integrations2/" + id + "/test", { method: "POST", body: {} }).then(function () {
    toast(name + " connection works.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function syncConnector(id, name) {
  toast("Syncing " + name + "…");
  api("/api/integrations2/" + id + "/sync", { method: "POST", body: {} }).then(function () {
    toast(name + " sync finished.", "success");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function disconnectConnector(id, name) {
  confirmModal("Disconnect " + name + "?", "Its stored credential will be deleted and syncs will stop.", "Disconnect", function () {
    return api("/api/integrations2/" + id, { method: "DELETE" }).then(function () {
      toast(name + " disconnected.", "success");
      render();
    });
  });
}

function viewAgency() {
  loading("Client Access");
  Promise.all([
    safe(api("/api/clients"), []),
    safe(api("/api/branding"), {}),
    safe(api("/api/agency/switcher"), { workspaces: [] })
  ]).then(function (r) {
    var clients = listOf(r[0]);
    var branding = (r[1] && r[1].branding) || {};
    var dns = r[1] && r[1].dns;
    var workspaces = listOf(r[2]);
    window._settingsClients = clients;
    var rows = clients.map(function (c) {
      return '<tr><td><span class="strong">' + esc(c.name) + '</span><div class="muted">' + esc(c.email || "") + "</div></td>"
        + "<td>" + badge(String(c.permission_level || "partial").replace(/_/g, " "), "badge-blue") + "</td>"
        + '<td class="muted">' + esc((c.pages || []).join(", ") || "No pages shared yet") + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="inviteClientForm(' + q(c.id) + ')">Invite</button>'
        + '<button class="btn-ghost btn-sm" onclick="clientPermissionsForm(' + q(c.id) + ')">Permissions</button>'
        + '<button class="btn-ghost btn-sm" onclick="shareClientCampaigns(' + q(c.id) + ')">Share campaigns</button>'
        + '<button class="btn-ghost btn-sm" onclick="previewClient(' + q(c.id) + "," + q(c.name) + ')">Preview as client</button>'
        + '<button class="btn-danger btn-sm" onclick="deleteClient(' + q(c.id) + "," + q(c.name) + ')">Delete</button></div></td></tr>';
    });
    var switchRows = workspaces.map(function (w) {
      return '<tr><td><span class="strong">' + esc(w.name) + "</span></td><td>" + badge(String(w.kind || "workspace").replace(/_/g, " "), "badge-gray") + "</td></tr>";
    });
    shell(head("Client Access", "White-label client portal: clients see only the pages and campaigns you share, under your branding.",
      '<button class="btn" onclick="newClientForm()">New client</button> <button class="btn-ghost" onclick="editBrandingForm()">Edit branding</button>')
      + (rows.length ? table(["Client", "Access", "Shared pages", "Actions"], rows)
        : emptyCard("No clients yet. Create a client, choose the pages they can see, and send them an invite link.",
          '<button class="btn btn-sm" onclick="newClientForm()">New client</button>'))
      + '<div class="card"><h2>Your branding</h2>'
      + '<div class="kv"><span>Brand name</span><span>' + esc(branding.name || "Not set") + "</span></div>"
      + '<div class="kv"><span>Portal subdomain</span><span>' + esc(branding.subdomain || "Not set") + "</span></div>"
      + '<div class="kv"><span>Custom domain</span><span>' + esc(branding.domain || "Not set") + " (" + esc(String(branding.domain_status || "unverified").replace(/_/g, " ")) + ")</span></div>"
      + (dns ? '<p class="muted">To verify your domain, add a CNAME from ' + esc(dns.cname.host) + " to " + esc(dns.cname.target)
          + ", or a TXT record at " + esc(dns.txt.host) + ". Branded login stays off until verification passes.</p>"
          + '<button class="btn-ghost" onclick="verifyBranding()">Verify domain</button>' : "")
      + "</div>"
      + '<h2 class="section-title">Workspaces you can switch to</h2>'
      + table(["Workspace", "Kind"], switchRows)
      + '<div id="agency-workspaces"></div>');
    if (window.renderAgencyWorkspaces) window.renderAgencyWorkspaces(el("agency-workspaces"));
  }).catch(function (e) { failView("Client Access", e); });
}
function splitList(value) {
  return String(value || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
}
function newClientForm() {
  openForm("New client", [
    { name: "name", label: "Client name" },
    { name: "email", label: "Client email" },
    { name: "permission_level", label: "Access level", type: "select",
      options: [["partial", "Selected pages"], ["full", "All client pages"], ["unibox_only", "Unibox only"]] },
    { name: "pages", label: "Shared pages", help: "Comma separated: mailboxes, lists, campaigns, unibox, prospects, analytics" },
    { name: "notify_emails", label: "Positive reply notifications", help: "Email addresses separated by commas." },
    { name: "create_workspace", label: "Create a separate workspace for this client", type: "checkbox" }
  ], function (d) {
    d.pages = splitList(d.pages);
    d.notify_emails = splitList(d.notify_emails);
    return api("/api/clients", { method: "POST", body: d }).then(function () { toast("Client created.", "success"); });
  }, "Create client");
}
function inviteClientForm(id) {
  openForm("Invite client", [{ name: "email", label: "Client email" }], function (d) {
    return api("/api/clients/" + id + "/invite", { method: "POST", body: d }).then(function (r) {
      secretOnce("Client invite ready", "Invite link", location.origin + (r.invite_path || ""),
        "Share this link with your client. It signs them into their portal.");
      return true;
    });
  }, "Create invite link");
}
function clientPermissionsForm(id) {
  var c = (window._settingsClients || []).filter(function (x) { return String(x.id) === String(id); })[0] || {};
  openForm("Client permissions", [
    { name: "permission_level", label: "Access level", type: "select", value: c.permission_level || "partial",
      options: [["partial", "Selected pages"], ["full", "All client pages"], ["unibox_only", "Unibox only"]] },
    { name: "pages", label: "Shared pages", value: (c.pages || []).join(", "),
      help: "Comma separated: mailboxes, lists, campaigns, unibox, prospects, analytics" },
    { name: "hidden_labels", label: "Hidden labels", value: (c.hidden_labels || []).join(", "),
      help: "Label names separated by commas. Clients never see these." }
  ], function (d) {
    d.pages = splitList(d.pages);
    d.hidden_labels = splitList(d.hidden_labels);
    return api("/api/clients/" + id + "/permissions", { method: "PUT", body: d })
      .then(function () { toast("Client permissions saved.", "success"); });
  }, "Save permissions");
}
function shareClientCampaigns(id) {
  safe(api("/api/campaigns"), []).then(function (campaigns) {
    campaigns = listOf(campaigns);
    if (!campaigns.length) { toast("Create a campaign first, then share it with this client.", "error"); return; }
    openForm("Share campaigns", [
      { name: "campaign_ids", label: "Campaigns to share",
        help: "Paste campaign names separated by commas. Available: " + campaigns.map(function (c) { return c.name; }).join(", ") }
    ], function (d) {
      var names = splitList(d.campaign_ids).map(function (s) { return s.toLowerCase(); });
      var ids = campaigns.filter(function (c) { return names.indexOf(String(c.name).toLowerCase()) >= 0; })
        .map(function (c) { return c.id; });
      if (!ids.length) throw new Error("No matching campaign names were found.");
      return api("/api/clients/" + id + "/campaigns", { method: "PUT", body: { campaign_ids: ids } })
        .then(function () { toast("Shared " + ids.length + " campaign(s) with the client.", "success"); });
    }, "Save sharing");
  });
}
function previewClient(id, name) {
  Promise.all([
    safe(api("/api/clients/" + id + "/permissions"), {}),
    safe(api("/api/clients/" + id + "/campaigns"), []),
    safe(api("/api/branding"), {})
  ]).then(function (r) {
    var perms = r[0] || {};
    var campaigns = listOf(r[1]);
    var branding = (r[2] && r[2].branding) || {};
    showResult("Preview as " + name,
      '<p class="sub">This is what ' + esc(name) + " sees in the " + esc(branding.name || "Warmbly") + " portal.</p>"
      + '<div class="kv"><span>Access level</span><span>' + esc(String(perms.permission_level || "partial").replace(/_/g, " ")) + "</span></div>"
      + '<div class="kv"><span>Pages</span><span>' + esc((perms.pages || []).join(", ") || "No pages shared") + "</span></div>"
      + '<div class="kv"><span>Hidden labels</span><span>' + esc((perms.hidden_labels || []).join(", ") || "None") + "</span></div>"
      + '<div class="kv"><span>Shared campaigns</span><span>' + esc(campaigns.length ? campaigns.map(function (c) { return c.name || c.campaign_id || c.id; }).join(", ") : "None shared") + "</span></div>");
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function deleteClient(id, name) {
  confirmModal("Delete client " + name + "?", "Their portal access ends immediately. Campaigns and data stay in your workspace.", "Delete client", function () {
    return api("/api/clients/" + id, { method: "DELETE" }).then(function () {
      toast("Client deleted.", "success");
      render();
    });
  });
}
function editBrandingForm() {
  openForm("Branding", [
    { name: "name", label: "Brand name" },
    { name: "logo_url", label: "Logo address" },
    { name: "favicon_url", label: "Favicon address" },
    { name: "support_email", label: "Support email" },
    { name: "subdomain", label: "Portal subdomain", help: "Your client portal address label, available right away." },
    { name: "domain", label: "Custom portal domain", help: "Branded login turns on only after DNS verification passes." }
  ], function (d) {
    return api("/api/branding", { method: "PUT", body: d }).then(function () { toast("Branding saved.", "success"); });
  }, "Save branding");
}
function verifyBranding() {
  api("/api/branding/verify", { method: "POST", body: {} }).then(function (r) {
    toast(r.detail || r.error || "Verification finished.", r.ok ? "success" : "error");
    render();
  }).catch(function (e) { toast(e.message || e, "error"); });
}

function dfyRenewal(order) {
  var start = order.purchased_at || order.created_at;
  if (!start) return "—";
  var d = new Date(start);
  if (isNaN(d)) return "—";
  d.setFullYear(d.getFullYear() + Number(order.years || 1));
  return fmtDate(d.toISOString());
}
function viewSettingsDfy() {
  loading("DFY Subscriptions");
  Promise.all([
    safe(api("/api/provisioning/orders"), { orders: [] }),
    safe(api("/api/provisioning/status"), null)
  ]).then(function (r) {
    var orders = listOf(r[0]);
    var status = r[1] || (r[0] && r[0].status) || {};
    window._dfyOrders = orders;
    window._dfyStatus = status;
    var rows = orders.map(function (o) {
      return '<tr><td><span class="strong">' + esc(o.domain) + '</span><div class="muted">'
        + esc(o.mailbox_provider === "microsoft" ? "Microsoft 365" : "Google Workspace") + " · " + esc(o.registrar || "cloudflare") + "</div></td>"
        + "<td>" + esc(o.mailbox_count || 0) + " inboxes</td>"
        + "<td>" + statusBadge(o.status) + (o.error ? '<div class="muted">' + esc(o.error) + "</div>" : "") + "</td>"
        + '<td class="muted">' + dfyRenewal(o) + "</td>"
        + '<td><div class="row-tight"><button class="btn-ghost btn-sm" onclick="dfyDnsPlan(' + q(o.id) + ')">DNS plan</button>'
        + '<button class="btn-ghost btn-sm" onclick="dfyApplyDns(' + q(o.id) + ')">Apply DNS</button>'
        + '<button class="btn-ghost btn-sm" onclick="dfyCreateMailboxes(' + q(o.id) + "," + q(o.domain) + ')">Create inboxes</button>'
        + (o.status === "draft" || o.status === "quoted"
          ? '<button class="btn-ghost btn-sm" onclick="dfyPurchase(' + q(o.id) + "," + q(o.domain) + ')">Buy domain</button>'
            + '<button class="btn-danger btn-sm" onclick="dfyCancel(' + q(o.id) + "," + q(o.domain) + ')">Cancel</button>' : "")
        + "</div></td></tr>";
    });
    var gates = [];
    ["registrar", "cloudflare_dns", "google_admin", "microsoft_admin"].forEach(function (key) {
      var gate = status[key];
      if (gate && !gate.configured) gates.push(gate.gate || key);
    });
    shell(head("DFY Subscriptions", "Done-for-you domains and inboxes, created in your own registrar and Google or Microsoft accounts. Warmbly never resells domains or inboxes, so you keep ownership and pay provider prices.",
      '<button class="btn" onclick="dfyWizard()">Buy DFY inboxes</button> '
      + '<button class="btn-ghost" onclick="go(' + q("provisioning") + ')">Provisioning</button>')
      + (gates.length ? activationCard("Connect your accounts to fulfil orders",
          gates.join(" ") + " You can still plan orders and view DNS records before connecting anything.",
          '<button class="btn-ghost btn-sm" onclick="go(' + q("provisioning") + ')">Connect accounts</button>') : "")
      + (rows.length ? table(["Domain", "Inboxes", "Status", "Renewal", "Actions"], rows)
        : emptyCard("No DFY subscriptions yet. Start the wizard to choose a provider, domains and inbox count; nothing is charged until you confirm a purchase in your own registrar account.",
          '<button class="btn btn-sm" onclick="dfyWizard()">Buy DFY inboxes</button>')));
  }).catch(function (e) { failView("DFY Subscriptions", e); });
}
function dfyWizard() {
  window._dfy = { step: 1, provider: "google", domains: "", count: 3, years: 1, warmup: true };
  dfyWizardStep();
}
function dfyWizardStep() {
  var state = window._dfy || { step: 1 };
  var steps = ["Provider", "Domains", "Inboxes", "Review"].map(function (label, i) {
    return '<span class="wizard-step' + (state.step === i + 1 ? " active" : "") + '">' + (i + 1) + ". " + label + "</span>";
  }).join("");
  var body = '<div class="wizard-steps">' + steps + "</div>";
  if (state.step === 1) {
    body += '<label>Inbox provider</label><select id="dfy-provider">'
      + '<option value="google"' + (state.provider === "google" ? " selected" : "") + ">Google Workspace</option>"
      + '<option value="microsoft"' + (state.provider === "microsoft" ? " selected" : "") + ">Microsoft 365</option></select>"
      + '<p class="help">Inboxes are created in your own tenant, so you own the accounts and the sending reputation.</p>';
  } else if (state.step === 2) {
    body += '<label>Domains (one per line)</label><textarea id="dfy-domains" rows="4" placeholder="yourbrand.com">'
      + esc(state.domains || "") + "</textarea>"
      + '<div class="row" style="margin-top:12px"><button class="btn-ghost" onclick="dfySearchDomains()">Check availability</button></div>'
      + '<div id="dfy-search-results" style="margin-top:12px"></div>'
      + '<p class="help">Availability checks need your registrar account connected under Provisioning. You can still save the order as a draft.</p>';
  } else if (state.step === 3) {
    body += '<label>Inboxes per domain</label><input id="dfy-count" type="number" value="' + esc(state.count || 3) + '">'
      + '<label>Registration years</label><input id="dfy-years" type="number" value="' + esc(state.years || 1) + '">'
      + '<div class="check-row"><input id="dfy-warmup" type="checkbox"' + (state.warmup ? " checked" : "")
      + '><div><label for="dfy-warmup">Start warmup automatically</label><p class="help">New inboxes join warmup as soon as they are created.</p></div></div>';
  } else {
    var domains = splitList(String(state.domains || "").split(NL).join(","));
    body += '<div class="kv"><span>Provider</span><span>' + esc(state.provider === "microsoft" ? "Microsoft 365" : "Google Workspace") + "</span></div>"
      + '<div class="kv"><span>Domains</span><span>' + esc(domains.join(", ") || "None entered") + "</span></div>"
      + '<div class="kv"><span>Inboxes</span><span>' + esc((state.count || 0) * domains.length) + " total (" + esc(state.count || 0) + " per domain)</span></div>"
      + '<div class="kv"><span>Warmup</span><span>' + (state.warmup ? "Starts automatically" : "Manual") + "</span></div>"
      + '<p class="help">Creating the order charges nothing. Buying each domain is a separate confirmed step in your own registrar account.</p>';
  }
  body += '<div class="row" style="margin-top:20px">'
    + (state.step > 1 ? '<button class="btn-ghost" onclick="dfyWizardBack()">Back</button>' : "")
    + '<span class="spacer"></span><button class="btn-ghost" onclick="closeForm()">Cancel</button>'
    + (state.step < 4 ? '<button class="btn" onclick="dfyWizardNext()">Continue</button>'
      : '<button class="btn" onclick="dfyWizardCreate()">Create DFY order</button>')
    + "</div>";
  openModal("Buy DFY inboxes", body, true);
}
function dfyWizardCapture() {
  var state = window._dfy;
  if (state.step === 1 && el("dfy-provider")) state.provider = val("dfy-provider");
  if (state.step === 2 && el("dfy-domains")) state.domains = el("dfy-domains").value;
  if (state.step === 3) {
    if (el("dfy-count")) state.count = Number(val("dfy-count") || 3);
    if (el("dfy-years")) state.years = Number(val("dfy-years") || 1);
    if (el("dfy-warmup")) state.warmup = !!el("dfy-warmup").checked;
  }
}
function dfyWizardNext() {
  dfyWizardCapture();
  if (window._dfy.step === 2 && !splitList(String(window._dfy.domains || "").split(NL).join(",")).length) {
    formError(new Error("Enter at least one domain."));
    return;
  }
  window._dfy.step++;
  dfyWizardStep();
}
function dfyWizardBack() {
  dfyWizardCapture();
  window._dfy.step--;
  dfyWizardStep();
}
function dfySearchDomains() {
  dfyWizardCapture();
  var out = el("dfy-search-results");
  var domains = splitList(String(window._dfy.domains || "").split(NL).join(","));
  if (!domains.length) { formError(new Error("Enter a domain to check first.")); return; }
  out.innerHTML = '<p class="muted">Checking availability…</p>';
  api("/api/provisioning/domains/search", { method: "POST", body: { query: domains[0], domains: domains } })
    .then(function (r) {
      var results = listOf(r) || (r && r.results) || [];
      out.innerHTML = results.length ? table(["Domain", "Availability"], results.map(function (x) {
        return "<tr><td>" + esc(x.domain) + "</td><td>"
          + (x.available ? badge("Available to check at purchase", "badge-green") : badge("Taken or already yours", "badge-amber")) + "</td></tr>";
      })) : '<p class="muted">No results returned. You can still save the order and check at purchase.</p>';
    })
    .catch(function (e) {
      out.innerHTML = '<div class="notice notice-amber" style="margin:0">' + esc(e.message || e)
        + ' Connect your registrar under <a href="#" onclick="closeForm();go(' + q("provisioning") + ');return false">Provisioning</a>, or continue and save a draft order.</div>';
    });
}
function dfyWizardCreate() {
  var state = window._dfy;
  var domains = splitList(String(state.domains || "").split(NL).join(","));
  if (!domains.length) { formError(new Error("Enter at least one domain.")); return; }
  var chain = Promise.resolve();
  var created = 0;
  domains.forEach(function (domain) {
    chain = chain.then(function () {
      return api("/api/provisioning/orders", { method: "POST", body: {
        domain: domain, mailbox_provider: state.provider,
        mailbox_count: state.count, years: state.years,
        warmup_auto_enable: !!state.warmup
      } }).then(function () { created++; });
    });
  });
  chain.then(function () {
    closeForm();
    toast("DFY order created for " + created + " domain(s). Nothing has been charged yet.", "success");
    render();
  }).catch(function (e) { formError(e); });
}
function dfyPurchase(id, domain) {
  confirmModal("Buy " + domain + "?", "This charges your own registrar account for " + domain + ". Warmbly does not resell domains.", "Buy in my registrar account", function () {
    return api("/api/provisioning/orders/" + id + "/purchase", { method: "POST", body: { confirm: true, confirm_domain: domain } })
      .then(function () { toast("Domain purchase started.", "success"); render(); });
  });
}
function dfyDnsPlan(id) {
  api("/api/provisioning/orders/" + id + "/dns/plan").then(function (r) {
    var rows = (r.records || []).map(function (rec) {
      return "<tr><td>" + esc(rec.type) + "</td><td>" + esc(rec.name) + "</td><td>" + esc(rec.content)
        + "</td><td>" + esc(rec.purpose || "") + "</td></tr>";
    });
    showResult("DNS plan for " + (r.domain || "domain"),
      (r.gate ? '<p class="muted">' + esc(r.gate) + "</p>" : "") + table(["Type", "Name", "Value", "Purpose"], rows));
  }).catch(function (e) { toast(e.message || e, "error"); });
}
function dfyApplyDns(id) {
  confirmModal("Apply DNS records?", "These records will be written to your Cloudflare zone for this domain.", "Apply DNS", function () {
    return api("/api/provisioning/orders/" + id + "/dns/apply", { method: "POST", body: { confirm: true } })
      .then(function () { toast("DNS records applied.", "success"); render(); });
  });
}
function dfyCreateMailboxes(id, domain) {
  confirmModal("Create inboxes on " + domain + "?", "Inboxes are created in your own Google or Microsoft tenant and warmup starts if enabled on the order.", "Create inboxes", function () {
    return api("/api/provisioning/orders/" + id + "/mailboxes", { method: "POST", body: {} })
      .then(function (r) {
        toast("Created " + ((r.created || []).length) + " inbox(es).", "success");
        render();
      });
  });
}
function dfyCancel(id, domain) {
  confirmModal("Cancel the order for " + domain + "?", "The draft order is cancelled. Nothing has been charged.", "Cancel order", function () {
    return api("/api/provisioning/orders/" + id + "/cancel", { method: "POST", body: {} })
      .then(function () { toast("Order cancelled.", "success"); render(); });
  });
}

function viewSettingsSystem() {
  loading("System & Providers");
  Promise.all([
    safe(api("/api/system"), {}), safe(api("/api/settings"), {}), safe(api("/api/attachments"), [])
  ]).then(function (r) {
    var sys = r[0] || {};
    var settings = r[1] || {};
    var attachments = listOf(r[2]);
    var instance = settings.instance || {};
    var ai = settings.ai || {};
    var storage = settings.storage || {};
    var transport = settings.transport || {};
    var canManage = !!instance.can_manage_instance;
    var disabled = canManage ? "" : " disabled";
    var redirectUri = location.origin + "/oauth/callback";
    var bindings = sys.bindings || {};
    function bindingRow(label, ok) {
      return '<div class="kv"><span>' + esc(label) + "</span>" + (ok ? badge("Connected", "badge-green") : badge("Not connected", "badge-gray")) + "</div>";
    }
    var attachmentRows = attachments.map(function (a) {
      return '<tr><td><span class="strong">' + esc(a.filename) + '</span><div class="muted">' + esc(a.content_type || "") + "</div></td>"
        + "<td>" + esc(a.size == null ? "" : Math.round(Number(a.size) / 1024) + " KB") + '</td><td class="muted">' + fmtDate(a.created_at) + "</td></tr>";
    });
    shell(head("System & Providers", "Instance OAuth and billing credentials, attachments and platform status.")
      + '<div class="card"><h2>Mailbox providers</h2>'
      + (canManage
        ? '<p class="sub">OAuth credentials for Gmail and Microsoft mailbox connections, plus Stripe billing keys. Blank fields keep their current values.</p>'
        : activationCard("Instance provider settings are managed by the instance owner",
          "Ask them to configure Google, Microsoft and Stripe credentials here. You can still connect mailboxes with an app password or SMTP / IMAP."))
      + '<label>OAuth redirect URI</label><div class="copy-row"><input id="oauth-redirect" type="text" readonly value="' + esc(redirectUri) + '">'
      + '<button class="btn-ghost" onclick="copyText(document.getElementById(' + q("oauth-redirect") + ").value," + q("Redirect URI copied.") + ')">Copy</button></div>'
      + '<p class="help">Add this exact redirect URI to your Google and Microsoft OAuth apps.</p>'
      + '<div class="grid-2" style="margin-top:8px"><div><h3>Google ' + configuredBadge(instance.google_oauth_configured) + "</h3>"
      + '<label>Google client ID</label><input id="inst-google-id" type="text"' + disabled + ' placeholder="' + (instance.google_oauth_configured ? "Configured, leave blank to keep" : "Google OAuth client ID") + '">'
      + '<label>Google client secret</label><input id="inst-google-secret" type="password"' + disabled + ' autocomplete="new-password" placeholder="Leave blank to keep current"></div>'
      + '<div><h3>Microsoft ' + configuredBadge(instance.microsoft_oauth_configured) + "</h3>"
      + '<label>Microsoft client ID</label><input id="inst-microsoft-id" type="text"' + disabled + ' placeholder="' + (instance.microsoft_oauth_configured ? "Configured, leave blank to keep" : "Microsoft OAuth client ID") + '">'
      + '<label>Microsoft client secret</label><input id="inst-microsoft-secret" type="password"' + disabled + ' autocomplete="new-password" placeholder="Leave blank to keep current"></div></div>'
      + '<h3 style="margin-top:8px">Stripe billing ' + configuredBadge(instance.stripe_configured) + " "
      + (instance.stripe_webhook_configured ? badge("Webhook configured", "badge-green") : badge("Webhook not configured", "badge-gray")) + "</h3>"
      + '<label>Stripe secret key</label><input id="inst-stripe-secret" type="password"' + disabled + ' autocomplete="new-password" placeholder="Leave blank to keep current">'
      + '<label>Stripe webhook secret</label><input id="inst-stripe-webhook" type="password"' + disabled + ' autocomplete="new-password" placeholder="Leave blank to keep current">'
      + '<label>Stripe price ID, Starter</label><input id="inst-price-starter" type="text"' + disabled + ' placeholder="price_...">'
      + '<label>Stripe price ID, Growth</label><input id="inst-price-growth" type="text"' + disabled + ' placeholder="price_...">'
      + '<label>Stripe price ID, Scale</label><input id="inst-price-scale" type="text"' + disabled + ' placeholder="price_...">'
      + (canManage ? '<div class="row" style="margin-top:16px"><button class="btn" onclick="saveInstanceSettings()">Save provider settings</button></div>' : "")
      + "</div>"
      + '<div class="card"><h2>Attachments</h2>'
      + '<p class="sub">Files you can attach to campaign and reply mail.</p>'
      + '<label>Upload a file</label><input id="att-file" type="file">'
      + '<div class="row" style="margin-top:14px"><button class="btn-ghost" onclick="uploadAttachment()">Upload attachment</button></div>'
      + '<div style="margin-top:16px">' + table(["File", "Size", "Uploaded"], attachmentRows) + "</div></div>"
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
  }).catch(function (e) { failView("System & Providers", e); });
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
  var views = {};
  Object.assign(views, window.__extraViews || {});
  // Core views win over p0 snippets for the Phase 3 settings surfaces
  // (agency, developer, developers, webhooks); snippet helper functions
  // remain available globally and are reused where noted.
  Object.assign(views, {
    dashboard: viewDashboard, campaigns: viewCampaigns, contacts: viewContacts, mailboxes: viewMailboxes,
    warmup: viewWarmup, inbox: viewInbox, crm: viewCRM, automations: viewAutomations,
    deliverability: viewDeliverability, settings: viewSettings,
    "settings-billing": viewSettingsBilling, "settings-profile": viewSettingsProfile,
    "settings-workspaces": viewSettingsWorkspaces, "settings-account-keys": viewSettingsAccountKeys,
    "settings-notifications": viewSettingsNotifications, "settings-members": viewSettingsMembers,
    "settings-blocklist": viewSettingsBlocklist, "settings-workspace-keys": viewSettingsWorkspaceKeys,
    "settings-integrations": viewSettingsIntegrations, "settings-labels": viewSettingsLabels,
    "settings-tags": viewSettingsTags, "settings-fields": viewSettingsFields,
    "settings-deliverability": viewSettingsDeliverability, "settings-dfy": viewSettingsDfy,
    "settings-system": viewSettingsSystem,
    agency: viewAgency, developer: viewDeveloper, developers: viewDevelopers, webhooks: viewWebhooks
  });
  if (!views[section]) section = "dashboard";
  views[section]();
}
function boot() {
  var params = new URLSearchParams(location.search);
  inviteToken = params.get("invite") || "";
  pendingConnected = params.get("connected") || "";
  window._pendingOauthQueue = params.get("oauth_queue") || "";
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
        if (window._pendingOauthQueue) {
          var queueProvider = window._pendingOauthQueue;
          window._pendingOauthQueue = "";
          setTimeout(function () { oauthQueueModal(queueProvider); }, 300);
        }
      }
    }).catch(function () {
      token = "";
      localStorage.removeItem("warmbly_token");
      renderLogin();
    });
  } else {
    renderLogin();
  }
}
// Section snippets register after this script; boot after parsing so deep
// links to registered sections (for example ?section=lifecycle) resolve.
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
else boot();
</script>
</body>
</html>
`;
