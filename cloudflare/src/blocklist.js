// Block List (suppression) enforcement — single source of truth for every
// send path. Three stores are honored, kept distinct so the UI/API can say
// which one stopped a send:
//   * `suppressions` — exact email rows (unsubscribe/bounce/manual), plus
//     "*@domain" domain rows written by label actions.
//   * `blocklist` — kind=email|domain rows managed in Settings > Block List
//     (and by the Unibox block action, source="unibox").
//   * `suppression_lists` + `suppression_list_entries` — named, reusable
//     suppression lists (Leads > Suppression Lists). A list is either
//     workspace-wide (default; applies to every send) or scoped to selected
//     campaigns via `suppression_list_campaigns`. Campaign scope follows
//     the subsequence parent chain, so a list applied to a parent campaign
//     also stops its subsequence sends.
// A recipient is blocked on an exact email match OR a domain match in any
// applicable store. Matching is case-insensitive and ignores "@" / "*@".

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

// Campaign ids a scoped suppression list may match: the campaign itself
// plus its subsequence ancestors (campaigns.parent_id), cycle-safe.
// Missing parent_id column (partial migrations) just yields [campaignId].
export async function campaignChainIds(one, env, orgId, campaignId) {
  if (!campaignId) return [];
  const chain = [campaignId];
  let current = campaignId;
  for (let guard = 0; guard < 10; guard++) {
    const row = await one(env,
      `SELECT parent_id FROM campaigns WHERE id=? AND org_id=?`, current, orgId).catch(() => null);
    if (!row || !row.parent_id || chain.includes(row.parent_id)) break;
    chain.push(row.parent_id);
    current = row.parent_id;
  }
  return chain;
}

function campaignScopeSql(chain) {
  if (!chain.length) return { sql: "l.workspace_wide=1", binds: [] };
  const marks = chain.map(() => "?").join(",");
  return {
    sql: `(l.workspace_wide=1 OR EXISTS (SELECT 1 FROM suppression_list_campaigns c
      WHERE c.list_id=l.id AND c.org_id=l.org_id AND c.campaign_id IN (${marks})))`,
    binds: chain,
  };
}

// DB check used at send time. `one` follows the v1 signature
// one(env, sql, ...binds) -> row|null. Missing tables (partial migrations in
// unit harnesses) are treated as "no entries", never as a send failure.
// opts: campaignId string, or { campaignId } — enables campaign-scoped
// suppression lists; without it only workspace-wide lists apply.
export async function findBlock(one, env, orgId, email, opts = {}) {
  const campaignId = typeof opts === "string" ? opts : (opts && opts.campaignId) || null;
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
  const chain = await campaignChainIds(one, env, orgId, campaignId);
  const scope = campaignScopeSql(chain);
  const listed = await one(
    env,
    `SELECT e.id, e.kind, e.value, e.reason, e.source,
            l.id AS list_id, l.name AS list_name, l.workspace_wide
       FROM suppression_list_entries e
       JOIN suppression_lists l ON l.id=e.list_id AND l.org_id=e.org_id
      WHERE e.org_id=?
        AND ((e.kind='email' AND lower(e.value)=?) OR (e.kind='domain' AND lower(e.value)=?))
        AND ${scope.sql}
      LIMIT 1`,
    orgId, to, domain, ...scope.binds,
  ).catch(() => null);
  if (listed) {
    return {
      blocked: true,
      kind: listed.kind,
      value: listed.kind === "domain" ? domain : to,
      reason: listed.reason || null,
      source: listed.source || "suppression_list",
      store: "suppression_list",
      id: listed.id,
      list_id: listed.list_id,
      list_name: listed.list_name,
      workspace_wide: !!listed.workspace_wide,
    };
  }
  const global = await one(
    env,
    `SELECT g.id, g.kind, g.value, g.reason, g.source, g.scope
       FROM global_blocklist g
      WHERE (g.org_id=? OR g.owner_org_id=? OR g.owner_org_id IN
              (SELECT agency_org_id FROM organizations WHERE id=? AND agency_org_id IS NOT NULL))
        AND ((g.kind='email' AND lower(g.value)=?) OR (g.kind='domain' AND lower(g.value)=?))
      LIMIT 1`,
    orgId, orgId, orgId, to, domain,
  ).catch(() => null);
  if (global) {
    return {
      blocked: true,
      kind: global.kind,
      value: global.kind === "domain" ? domain : to,
      reason: global.reason || null,
      source: global.source || "global_blocklist",
      store: "global_blocklist",
      scope: global.scope || "workspace",
      id: global.id,
    };
  }
  return null;
}

// Bulk loader for launch/enrollment/import filtering. `emails`/`domains`
// remain the union of every applicable store (back-compat); the split sets
// let importers report blocked vs suppressed vs unsubscribed separately.
// opts: campaignId string, or { campaignId }.
export async function loadBlockSet(all, env, orgId, opts = {}) {
  const campaignId = typeof opts === "string" ? opts : (opts && opts.campaignId) || null;
  const emails = new Set();
  const domains = new Set();
  const blockEmails = new Set(), blockDomains = new Set();
  const suppressionEmails = new Set(), suppressionDomains = new Set();
  const unsubscribeEmails = new Set(), unsubscribeDomains = new Set();
  const add = (emailSet, domainSet, kind, value) => {
    if (kind === "domain") {
      const d = normalizeDomain(value);
      if (d) { domainSet.add(d); domains.add(d); }
    } else {
      const v = normalizeEmail(value);
      if (v) { emailSet.add(v); emails.add(v); }
    }
  };
  const suppressions = await all(env, `SELECT email, reason FROM suppressions WHERE org_id=?`, orgId).catch(() => []);
  for (const row of suppressions || []) {
    const v = normalizeEmail(row.email);
    const isDomain = v.startsWith("*@") || v.startsWith("@");
    const unsub = ["unsubscribe", "unsubscribed"].includes(String(row.reason || "").toLowerCase());
    add(unsub ? unsubscribeEmails : suppressionEmails,
      unsub ? unsubscribeDomains : suppressionDomains,
      isDomain ? "domain" : "email", v);
  }
  const entries = await all(env, `SELECT kind, value FROM blocklist WHERE org_id=?`, orgId).catch(() => []);
  for (const row of entries || []) add(blockEmails, blockDomains, row.kind, row.value);
  const globalEntries = await all(env,
    `SELECT kind, value FROM global_blocklist
      WHERE org_id=? OR owner_org_id=? OR owner_org_id IN
        (SELECT agency_org_id FROM organizations WHERE id=? AND agency_org_id IS NOT NULL)`,
    orgId, orgId, orgId).catch(() => []);
  for (const row of globalEntries || []) add(blockEmails, blockDomains, row.kind, row.value);

  // Applicable suppression lists: workspace-wide always; campaign-scoped
  // only for the given campaign and its subsequence ancestors.
  let chain = [];
  if (campaignId) {
    chain = [campaignId];
    let current = campaignId;
    for (let guard = 0; guard < 10; guard++) {
      const rows = await all(env,
        `SELECT parent_id FROM campaigns WHERE id=? AND org_id=?`, current, orgId).catch(() => []);
      const parent = rows && rows[0] && rows[0].parent_id;
      if (!parent || chain.includes(parent)) break;
      chain.push(parent);
      current = parent;
    }
  }
  const scope = campaignScopeSql(chain);
  const listed = await all(env,
    `SELECT e.kind, e.value FROM suppression_list_entries e
       JOIN suppression_lists l ON l.id=e.list_id AND l.org_id=e.org_id
      WHERE e.org_id=? AND ${scope.sql}`,
    orgId, ...scope.binds).catch(() => []);
  for (const row of listed || []) add(suppressionEmails, suppressionDomains, row.kind, row.value);

  const inSet = (emailSet, domainSet, email) => {
    const to = normalizeEmail(email);
    return emailSet.has(to) || domainSet.has(emailDomain(to));
  };
  return {
    emails,
    domains,
    blockEmails, blockDomains,
    suppressionEmails, suppressionDomains,
    unsubscribeEmails, unsubscribeDomains,
    isBlocked(email) {
      const to = normalizeEmail(email);
      return emails.has(to) || domains.has(emailDomain(to));
    },
    // One label per address for import reporting. Precedence:
    // unsubscribed (compliance) > blocked (Block List) > suppressed.
    classify(email) {
      if (inSet(unsubscribeEmails, unsubscribeDomains, email)) return "unsubscribed";
      if (inSet(blockEmails, blockDomains, email)) return "blocked";
      if (inSet(suppressionEmails, suppressionDomains, email)) return "suppressed";
      return null;
    },
  };
}
