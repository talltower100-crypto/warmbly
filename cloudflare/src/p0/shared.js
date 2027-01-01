// Shared P0 contracts: error shape, cursor pagination, role guards.
// Every P0 module imports from here; coordinator owns this file.
export function failCode(message, status = 400, code = "bad_request", extra = {}) {
  return new Response(JSON.stringify({ ok: false, error: message, code, ...extra }), {
    status, headers: { "content-type": "application/json" },
  });
}
export function ok(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}
// Cursor pagination: opaque cursor = base64url(JSON {id, created_at}).
export function encodeCursor(row) {
  if (!row) return null;
  const s = JSON.stringify({ id: row.id, c: row.created_at || "" });
  return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function decodeCursor(cursor) {
  try {
    const s = atob(String(cursor).replace(/-/g, "+").replace(/_/g, "/"));
    return JSON.parse(decodeURIComponent(escape(s)));
  } catch { return null; }
}
// Build WHERE fragment for keyset paging ordered by created_at DESC, id DESC.
export function cursorWhere(url, alias = "") {
  const cur = decodeCursor(url.searchParams.get("starting_after") || url.searchParams.get("cursor") || "");
  if (!cur || !cur.id) return { sql: "", binds: [] };
  const p = alias ? alias + "." : "";
  return { sql: ` AND (${p}created_at < ? OR (${p}created_at = ? AND ${p}id < ?))`, binds: [cur.c || "", cur.c || "", cur.id] };
}
export function pageLimit(url, def = 50, max = 500) {
  const n = parseInt(url.searchParams.get("limit") || String(def), 10);
  return Math.min(max, Math.max(1, Number.isFinite(n) ? n : def));
}
export function pageResult(rows, limit) {
  const has_more = rows.length > limit;
  const data = has_more ? rows.slice(0, limit) : rows;
  return { data, has_more, next_starting_after: has_more ? encodeCursor(data[data.length - 1]) : null };
}
export function requireRole(auth, roles) {
  if (!auth || !roles.includes(auth.role)) return failCode("You do not have permission for this action.", 403, "forbidden");
  return null;
}
export function requireWrite(auth) {
  if (auth && auth.access_level === "read") return failCode("This API key is read-only.", 403, "read_only_key");
  if (auth && auth.role === "client") return failCode("Client access is read-only here.", 403, "client_read_only");
  return null;
}
export function hasAbility(auth, ability) {
  if (!auth || auth.via !== "api_key") return true; // session users: role governs
  const list = auth.abilities || [];
  return list.includes("*") || list.includes(ability) || list.includes(ability.split(":")[0] + ":*");
}
export function requireAbility(auth, ability) {
  return hasAbility(auth, ability) ? null : failCode(`This API key lacks the ${ability} ability.`, 403, "missing_ability");
}
export const WEBHOOK_EVENTS = [
  "email.sent", "email.first_sent", "email.manual_sent", "email.unibox_sent", "email.opened", "email.clicked",
  "email.replied", "email.first_reply", "email.subsequence_reply", "email.positive_reply", "email.auto_reply",
  "email.untracked_reply", "lead.interested", "lead.not_interested", "lead.neutral", "lead.meeting_booked",
  "lead.meeting_completed", "lead.closed", "lead.out_of_office", "lead.wrong_person", "lead.category_updated",
  "email.bounced", "email.send_failed", "lead.unsubscribed", "campaign.status_changed", "campaign.completed",
  "campaign.manual_step_reached", "mailbox.added", "mailbox.removed", "mailbox.disconnected", "mailbox.reconnected",
  "warmup.kicked", "warmup.disabled", "tag.attached", "tag.removed", "blocklist.email_added", "blocklist.email_removed",
  "blocklist.domain_added", "blocklist.domain_removed", "system.alert", "lead.created", "lead.updated",
  "deal.created", "deal.stage_changed", "task.created", "task.completed",
];
