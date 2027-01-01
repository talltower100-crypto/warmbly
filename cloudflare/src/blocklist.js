// Block List (suppression) enforcement — single source of truth for every
// send path. Two stores exist historically and both are honored:
//   * `suppressions` — exact email rows, plus "*@domain" domain rows written
//     by label actions.
//   * `blocklist` — kind=email|domain rows managed in Settings > Block List
//     (and by the Unibox block action, source="unibox").
// A recipient is blocked on an exact email match OR a domain match in either
// store. Matching is case-insensitive and ignores a leading "@" / "*@".

export function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

export function normalizeDomain(value) {
  let d = String(value || "").trim().toLowerCase();
  if (d.startsWith("*@")) d = d.slice(2);
  else if (d.startsWith("@")) d = d.slice(1);
  if (d.includes("@")) d = d.split("@").pop();
  return d.replace(/\.$/, "");
}

export function emailDomain(email) {
  const e = normalizeEmail(email);
  const at = e.lastIndexOf("@");
  return at > 0 ? e.slice(at + 1).replace(/\.$/, "") : "";
}

// Pure matcher over entry lists, exported for unit tests.
// entries: [{ kind: "email"|"domain", value }] — suppressions rows can be
// passed as { email } and are interpreted (exact or "*@domain").
export function blocklistMatch(entries, email) {
  const to = normalizeEmail(email);
  const domain = emailDomain(to);
  if (!to || !domain) return null;
  for (const entry of entries || []) {
    if (!entry) continue;
    if (entry.kind === "domain") {
      if (normalizeDomain(entry.value) === domain) return { kind: "domain", value: domain, entry };
    } else if (entry.kind === "email") {
      if (normalizeEmail(entry.value) === to) return { kind: "email", value: to, entry };
    } else if (entry.email != null) {
      const v = normalizeEmail(entry.email);
      if (v === to) return { kind: "email", value: to, entry };
      if ((v.startsWith("*@") || v.startsWith("@")) && normalizeDomain(v) === domain) {
        return { kind: "domain", value: domain, entry };
      }
    }
  }
  return null;
}

// DB check used at send time. `one` follows the v1 signature
// one(env, sql, ...binds) -> row|null. Missing tables (partial migrations in
// unit harnesses) are treated as "no entries", never as a send failure.
export async function findBlock(one, env, orgId, email) {
  const to = normalizeEmail(email);
  const domain = emailDomain(to);
  if (!orgId || !to || !domain) return null;
  const suppression = await one(
    env,
    `SELECT id, email, reason, source FROM suppressions
      WHERE org_id=? AND (lower(email)=? OR lower(email)=? OR lower(email)=?) LIMIT 1`,
    orgId, to, "*@" + domain, "@" + domain,
  ).catch(() => null);
  if (suppression) {
    return {
      blocked: true,
      kind: normalizeEmail(suppression.email) === to ? "email" : "domain",
      value: normalizeEmail(suppression.email) === to ? to : domain,
      reason: suppression.reason || null,
      source: suppression.source || "suppression",
      store: "suppressions",
      id: suppression.id,
    };
  }
  const entry = await one(
    env,
    `SELECT id, kind, value, reason, source FROM blocklist
      WHERE org_id=? AND ((kind='email' AND lower(value)=?) OR (kind='domain' AND lower(value)=?)) LIMIT 1`,
    orgId, to, domain,
  ).catch(() => null);
  if (entry) {
    return {
      blocked: true,
      kind: entry.kind,
      value: entry.kind === "domain" ? domain : to,
      reason: entry.reason || null,
      source: entry.source || "manual",
      store: "blocklist",
      id: entry.id,
    };
  }
  return null;
}

// Bulk loader for launch/enrollment filtering.
export async function loadBlockSet(all, env, orgId) {
  const emails = new Set();
  const domains = new Set();
  const suppressions = await all(env, `SELECT email FROM suppressions WHERE org_id=?`, orgId).catch(() => []);
  for (const row of suppressions || []) {
    const v = normalizeEmail(row.email);
    if (v.startsWith("*@") || v.startsWith("@")) domains.add(normalizeDomain(v));
    else if (v) emails.add(v);
  }
  const entries = await all(env, `SELECT kind, value FROM blocklist WHERE org_id=?`, orgId).catch(() => []);
  for (const row of entries || []) {
    if (row.kind === "domain") domains.add(normalizeDomain(row.value));
    else if (row.value) emails.add(normalizeEmail(row.value));
  }
  return {
    emails,
    domains,
    isBlocked(email) {
      const to = normalizeEmail(email);
      return emails.has(to) || domains.has(emailDomain(to));
    },
  };
}
