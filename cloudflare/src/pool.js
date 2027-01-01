// Warmbly v2 cross-organization warmup pool.
//
// Every pool-enrolled mailbox (mailboxes.pool_enrolled = 1) exchanges
// ordinary correspondence with mailboxes from other organizations, which is
// what makes the pool valuable: diverse sending/receiving domains instead
// of one workspace talking to itself. Rules carried over from v1: ramp
// 10/day +1/day with a 40/day ceiling, partners avoid self / same-domain /
// pairings from the last 7 days, one HMAC token per task, and quarantine at
// >= 3 spam reports or a bounce rate above 5%.
//
// Privacy: this module only ever reads mailbox email/org/tier/health and
// warmup task pairings. It never selects contact or campaign data, and a
// task row is owned by the sender's organization (org_id = sender org).
//
// Tier policy: premium senders prefer premium partners and fall back to any
// tier when no premium partner is available; regular senders match anyone
// with no tier preference. Cross-organization partners always rank ahead of
// same-organization ones, ahead of tier.

export const POOL_TIERS = ["regular", "premium"];

// Ordinary correspondence subjects. Warmup mail never describes itself:
// no mention of warmup, testing, or simulation, and no shared prefix.
export const POOL_SUBJECTS = [
  "Quick question on timing",
  "Following up on the notes",
  "Notes from this morning",
  "Checking in before the weekend",
  "Draft for your review",
  "Re: project timeline",
  "A couple of thoughts",
  "Confirming next steps",
  "Summary from our call",
  "Thoughts on the proposal",
  "Updated figures attached",
  "Planning for next week",
  "One more detail to confirm",
  "Thanks for sending that over",
  "Agenda for Thursday",
  "Re: invoice question",
];

const BLOCKED_STATUSES = new Set(["quarantined", "paused", "disabled"]);

const domainOf = (email) =>
  String(email || "").split("@")[1]?.toLowerCase() || "";

const tierOf = (mailbox) =>
  POOL_TIERS.includes(mailbox?.tier) ? mailbox.tier : "regular";

// Explicitly-off flags exclude; a missing flag (partial rows in tests or
// older callers) does not, so the pool never silently empties.
const flagOff = (value) => value === 0 || value === false || value === "0";

function isEligiblePartner(sender, candidate) {
  if (!candidate || !candidate.mailbox_id) return false;
  if (candidate.mailbox_id === sender.mailbox_id) return false;
  const senderDomain = domainOf(sender.email);
  if (!senderDomain || domainOf(candidate.email) === senderDomain) return false;
  if (BLOCKED_STATUSES.has(String(candidate.status || "").toLowerCase())) return false;
  if (flagOff(candidate.warmup_enabled) || flagOff(candidate.pool_enrolled)) return false;
  return true;
}

// Warmup ramp, same semantics as v1: ramp_start (10) + ramp_increment (1)
// per whole day since joined_at, capped at ramp_ceiling (40).
export function rampFor(participant, onDate = new Date()) {
  const p = participant || {};
  const start = p.ramp_start ?? 10;
  const increment = p.ramp_increment ?? 1;
  const ceiling = p.ramp_ceiling ?? 40;
  const on = onDate instanceof Date ? onDate : new Date(onDate);
  const onTime = Number.isNaN(on.getTime()) ? Date.now() : on.getTime();
  const joined = p.joined_at ? new Date(p.joined_at).getTime() : NaN;
  const days = Number.isNaN(joined)
    ? 0
    : Math.max(0, Math.floor((onTime - joined) / 86400000));
  return Math.max(0, Math.min(ceiling, start + days * increment));
}

// Choose up to `count` partners for a sender from pool candidates.
// Ranking: cross-org before same-org, then (premium senders only) premium
// partners before regular ones; order within a rank is shuffled so load
// rotates across the pool instead of concentrating on a few mailboxes.
// Recent pairings (Set or array of "fromMailboxId>toMailboxId") are used
// only after every non-recent partner, and a partner repeats within one
// call only once the whole eligible pool is exhausted.
export function pickPartners(sender, candidates, recentPairs, count, rng = Math.random) {
  const wanted = Math.floor(Number(count));
  if (!sender || !Number.isFinite(wanted) || wanted <= 0) return [];
  const recent =
    recentPairs instanceof Set ? recentPairs : new Set(recentPairs || []);

  const seen = new Set();
  const eligible = [];
  for (const candidate of candidates || []) {
    if (!isEligiblePartner(sender, candidate)) continue;
    if (seen.has(candidate.mailbox_id)) continue;
    seen.add(candidate.mailbox_id);
    eligible.push(candidate);
  }
  if (!eligible.length) return [];

  // Shuffle first, then stable-sort by rank, so equal-rank partners rotate.
  for (let i = eligible.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [eligible[i], eligible[j]] = [eligible[j], eligible[i]];
  }
  const senderTier = tierOf(sender);
  const rank = (candidate) => {
    const crossOrg = candidate.org_id !== sender.org_id ? 0 : 1;
    const tierPenalty =
      senderTier === "premium" && tierOf(candidate) !== "premium" ? 1 : 0;
    return crossOrg * 2 + tierPenalty;
  };
  eligible.sort((a, b) => rank(a) - rank(b));

  const fresh = eligible.filter(
    (c) => !recent.has(sender.mailbox_id + ">" + c.mailbox_id),
  );
  const stale = eligible.filter((c) =>
    recent.has(sender.mailbox_id + ">" + c.mailbox_id),
  );
  const ordered = [...fresh, ...stale];

  const picked = [];
  while (picked.length < wanted) {
    for (const candidate of ordered) {
      if (picked.length >= wanted) break;
      picked.push(candidate);
    }
  }
  return picked;
}

// Quarantine rule from v1: 3+ spam reports, or bounces above 5% of sends.
export function quarantineDecision(mailbox) {
  const m = mailbox || {};
  const spamReports = Number(m.spam_reports) || 0;
  const bounces = Number(m.bounces) || 0;
  const sendsTotal = Number(m.sends_total) || 0;
  if (spamReports >= 3) return { quarantine: true, reason: "spam_reports" };
  if (sendsTotal > 0 && bounces / sendsTotal > 0.05) {
    return { quarantine: true, reason: "bounce_rate" };
  }
  return { quarantine: false };
}

const ENROLLED_SQL =
  "SELECT m.id AS mailbox_id, m.org_id, m.email, m.status, m.warmup_enabled, " +
  "m.health_score, m.pool_tier AS tier, m.pool_enrolled, p.ramp_start, " +
  "p.ramp_increment, p.ramp_ceiling, p.joined_at FROM mailboxes m " +
  "LEFT JOIN warmup_participants p ON p.mailbox_id=m.id WHERE m.pool_enrolled=1";

// All pool-enrolled mailboxes across organizations, one row per mailbox
// (the participants join can fan out if a mailbox sits in several pools;
// the row carrying ramp data wins).
async function enrolledMailboxes(env, deps) {
  const rows = (await deps.all(env, ENROLLED_SQL)) || [];
  const byMailbox = new Map();
  for (const row of rows) {
    if (!row || !row.mailbox_id) continue;
    const existing = byMailbox.get(row.mailbox_id);
    if (!existing || (!existing.joined_at && row.joined_at)) {
      byMailbox.set(row.mailbox_id, row);
    }
  }
  return [...byMailbox.values()];
}

const isActiveSender = (mailbox) =>
  !flagOff(mailbox.warmup_enabled) &&
  mailbox.warmup_enabled != null &&
  !BLOCKED_STATUSES.has(String(mailbox.status || "").toLowerCase());

// Top up today's warmup tasks for every eligible enrolled sender to its
// ramp target, partnering across organizations. Idempotent within a day:
// a repeat run counts existing tasks and creates only the shortfall.
// deps are the coordinator's D1 helpers: all/one/run(env, sql, ...binds),
// uid(), nowISO(), today(), and signToken(taskId) -> token.
// Returns { created, senders, participants, organizations } where senders
// is the number of eligible senders processed and participants /
// organizations describe the whole enrolled pool.
export async function generatePoolTasks(env, deps) {
  const participants = await enrolledMailboxes(env, deps);
  const organizations = new Set(participants.map((p) => p.org_id)).size;
  const senders = participants.filter(isActiveSender);
  const date = deps.today();
  const now = new Date(deps.nowISO());
  const onDate = Number.isNaN(now.getTime()) ? new Date() : now;
  const since = new Date(onDate.getTime() - 7 * 86400000).toISOString();

  const recentRows =
    (await deps.all(
      env,
      "SELECT from_mailbox_id, to_mailbox_id FROM warmup_tasks WHERE created_at>=?",
      since,
    )) || [];
  const recentPairs = new Set(
    recentRows.map((r) => r.from_mailbox_id + ">" + r.to_mailbox_id),
  );

  let created = 0;
  for (const sender of senders) {
    const already = await deps.one(
      env,
      "SELECT COUNT(*) AS n FROM warmup_tasks WHERE from_mailbox_id=? AND task_date=?",
      sender.mailbox_id,
      date,
    );
    const toCreate = Math.max(
      0,
      rampFor(sender, onDate) - (Number(already?.n) || 0),
    );
    if (!toCreate) continue;
    const partners = pickPartners(sender, participants, recentPairs, toCreate);
    for (const partner of partners) {
      const id = deps.uid();
      const token = await deps.signToken(id);
      const subject =
        POOL_SUBJECTS[Math.floor(Math.random() * POOL_SUBJECTS.length)];
      await deps.run(
        env,
        "INSERT INTO warmup_tasks (id, org_id, pool_id, from_mailbox_id, to_mailbox_id, task_date, status, token, subject, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        id,
        sender.org_id,
        null,
        sender.mailbox_id,
        partner.mailbox_id,
        date,
        "queued",
        token,
        subject,
        deps.nowISO(),
      );
      recentPairs.add(sender.mailbox_id + ">" + partner.mailbox_id);
      created += 1;
    }
  }
  return { created, senders: senders.length, participants: participants.length, organizations };
}

// Pool-wide counters for today. verified_today counts tasks that reached
// verified/replied/rescued; sent_today counts everything that actually
// left (sent/simulated_sent plus the verified family, which necessarily
// sent first), so it never drops as verification catches up.
export async function poolStats(env, deps) {
  const enrolled =
    (await deps.all(
      env,
      "SELECT m.org_id, m.pool_tier AS tier FROM mailboxes m WHERE m.pool_enrolled=1",
    )) || [];
  const byTier = { regular: 0, premium: 0 };
  const orgs = new Set();
  for (const row of enrolled) {
    byTier[tierOf(row)] += 1;
    if (row.org_id) orgs.add(row.org_id);
  }

  const statusRows =
    (await deps.all(
      env,
      "SELECT status, COUNT(*) AS n FROM warmup_tasks WHERE task_date=? GROUP BY status",
      deps.today(),
    )) || [];
  const byStatus = {};
  for (const row of statusRows) byStatus[row.status] = Number(row.n) || 0;
  const sum = (...statuses) =>
    statuses.reduce((total, s) => total + (byStatus[s] || 0), 0);

  return {
    participants: enrolled.length,
    organizations: orgs.size,
    tasks_today: Object.values(byStatus).reduce((a, b) => a + b, 0),
    verified_today: sum("verified", "replied", "rescued"),
    sent_today: sum("sent", "simulated_sent", "verified", "replied", "rescued"),
    by_tier: byTier,
  };
}
