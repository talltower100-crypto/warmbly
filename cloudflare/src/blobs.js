// Warmbly v2 — blob storage abstraction (email bodies, attachments, step bodies).
//
// Backend selection: env.BODIES_R2 (R2 bucket binding) wins when present,
// otherwise env.BODIES (KV namespace). R2 is not enabled on the account yet,
// so v2 ships on KV; adding the R2 binding later switches storage with no
// code change and an identical API. Nothing here attempts to enable R2.
//
// D1 helpers take `deps = { all, run }` with the v1 signatures:
//   all(env, sql, ...binds) -> rows[]
//   run(env, sql, ...binds) -> D1 result

export const MAX_BLOB_BYTES = 25 * 1024 * 1024; // 25 MiB (KV value limit)

const enc = new TextEncoder();
const dec = new TextDecoder();

export function blobBackend(env) {
  if (env && env.BODIES_R2) return "r2";
  if (env && env.BODIES) return "kv";
  return null;
}

// Sanitize one key segment: keep [A-Za-z0-9._-], everything else becomes "_".
// Pure-dot segments ("..", ".") collapse to "_" so keys can never traverse.
function segment(value) {
  const s = String(value ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
  if (!s || /^\.+$/.test(s)) return "_";
  return s.replace(/^\.+/, "_");
}

// kind: 'body' | 'attachment' | 'step'  ->  `${kind}/${orgId}/${id}`
export function blobKey(kind, orgId, id) {
  return `${segment(kind)}/${segment(orgId)}/${segment(id)}`;
}

function toBytes(data) {
  if (typeof data === "string") return enc.encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError("Blob data must be a string, Uint8Array, or ArrayBuffer");
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function putBlob(env, key, data, { contentType = "application/octet-stream" } = {}) {
  const backend = blobBackend(env);
  if (!backend) throw new Error("No blob storage bound (env.BODIES / env.BODIES_R2)");
  const bytes = toBytes(data);
  const size = bytes.byteLength;
  if (size > MAX_BLOB_BYTES) throw new Error("Blob exceeds 25 MiB limit");
  const hash = await sha256Hex(bytes);
  if (backend === "r2") {
    await env.BODIES_R2.put(key, bytes, {
      httpMetadata: { contentType },
      customMetadata: { hash },
    });
  } else {
    await env.BODIES.put(key, bytes, { metadata: { contentType, size, hash } });
  }
  return { key, size, hash, backend };
}

// -> null | { bytes:Uint8Array, text:string, contentType, size, hash }
// Returns null (rather than throwing) when no backend is bound, so callers
// can fall back to any legacy D1 body column.
export async function getBlob(env, key) {
  const backend = blobBackend(env);
  if (!backend || !key) return null;
  let bytes = null;
  let contentType = null;
  let hash = null;
  if (backend === "r2") {
    const obj = await env.BODIES_R2.get(key);
    if (!obj) return null;
    bytes = new Uint8Array(await obj.arrayBuffer());
    contentType = obj.httpMetadata?.contentType || null;
    hash = obj.customMetadata?.hash || null;
  } else if (typeof env.BODIES.getWithMetadata === "function") {
    const { value, metadata } = await env.BODIES.getWithMetadata(key, { type: "arrayBuffer" });
    if (value == null) return null;
    bytes = new Uint8Array(value);
    contentType = metadata?.contentType || null;
    hash = metadata?.hash || null;
  } else {
    const value = await env.BODIES.get(key, { type: "arrayBuffer" });
    if (value == null) return null;
    bytes = new Uint8Array(value);
  }
  if (!hash) hash = await sha256Hex(bytes); // legacy/foreign object: derive it
  return {
    bytes,
    text: dec.decode(bytes),
    contentType: contentType || "application/octet-stream",
    size: bytes.byteLength,
    hash,
  };
}

// -> true if an object existed and was deleted, false if absent / no backend.
export async function deleteBlob(env, key) {
  const backend = blobBackend(env);
  if (!backend || !key) return false;
  let exists;
  if (backend === "r2") {
    exists = typeof env.BODIES_R2.head === "function"
      ? (await env.BODIES_R2.head(key)) != null
      : (await env.BODIES_R2.get(key)) != null;
    if (!exists) return false;
    await env.BODIES_R2.delete(key);
    return true;
  }
  // KV has no head(); list() with an exact-name check avoids downloading
  // a (potentially 25 MiB) value just to learn whether it exists.
  if (typeof env.BODIES.list === "function") {
    const { keys } = await env.BODIES.list({ prefix: key, limit: 1 });
    exists = !!keys?.some((k) => k.name === key);
  } else {
    exists = (await env.BODIES.get(key, { type: "arrayBuffer" })) != null;
  }
  if (!exists) return false;
  await env.BODIES.delete(key);
  return true;
}

export async function putBody(env, orgId, ownerId, text) {
  return putBlob(env, blobKey("body", orgId, ownerId), String(text ?? ""), {
    contentType: "text/plain; charset=utf-8",
  });
}

export async function getBody(env, key) {
  const blob = await getBlob(env, key);
  return blob ? blob.text : null;
}

// Move legacy D1 email bodies into blob storage and clear the D1 column.
// Coordinator guarantees body/body_key/body_hash/body_size columns exist on
// inbox_messages and campaign_steps. Idempotent and resumable: rows already
// migrated (body_key set, body NULL) are never reselected, so callers can
// loop until `migrated` is 0. `limit` caps total rows processed per call
// across both tables, bounding Worker time per invocation.
// -> { migrated, bytes, errors: [{ table, id, error }] }
export async function migrateBodies(env, deps, { limit = 200 } = {}) {
  const result = { migrated: 0, bytes: 0, errors: [] };
  if (!blobBackend(env)) {
    result.errors.push({ table: null, id: null, error: "No blob storage bound (env.BODIES / env.BODIES_R2)" });
    return result;
  }
  let remaining = Math.max(0, Math.floor(limit) || 0);
  for (const table of ["inbox_messages", "campaign_steps"]) {
    if (remaining <= 0) break;
    const rows = await deps.all(
      env,
      `SELECT id, org_id, body FROM ${table} WHERE body IS NOT NULL AND body != '' AND (body_key IS NULL OR body_key = '') LIMIT ?`,
      remaining,
    );
    for (const row of rows) {
      if (remaining <= 0) break;
      remaining--;
      try {
        const stored = await putBody(env, row.org_id, row.id, row.body);
        await deps.run(
          env,
          `UPDATE ${table} SET body_key = ?, body_hash = ?, body_size = ?, body = NULL WHERE id = ?`,
          stored.key, stored.hash, stored.size, row.id,
        );
        result.migrated++;
        result.bytes += stored.size;
      } catch (err) {
        // Per-row isolation: one bad row never blocks the rest, and its D1
        // body stays intact so a later run retries it.
        result.errors.push({ table, id: row.id, error: String(err?.message || err) });
      }
    }
  }
  return result;
}
