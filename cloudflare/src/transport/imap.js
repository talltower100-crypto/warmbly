// IMAP client over Workers TCP sockets, injectable connectFn for tests.
import { parseMessage, utf8ToBase64 } from './mime.js';
import { connectSocket } from './smtp.js';

export function resolveImapConfig(mailbox) {
  const provider = String(mailbox?.provider || '').toLowerCase();
  let host = mailbox?.imap_host || '';
  let port = Number(mailbox?.imap_port) || 0;
  if (!host && (provider.includes('gmail') || provider.includes('google'))) host = 'imap.gmail.com';
  if (!host && (provider.includes('microsoft') || provider.includes('outlook') || provider.includes('office365'))) {
    host = 'outlook.office365.com';
  }
  if (!port) port = 993;
  return { host, port };
}

function quote(value) {
  return `"${String(value ?? '').replace(/[\r\n]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const SPAM_NAMES = ['[gmail]/spam', 'junk email', 'junk', 'spam', 'inbox.junk', 'inbox.spam', '[gmail]/junk'];

export function findSpamFolder(folders) {
  // folders: [{ name, flags }]
  const flagged = folders.find((f) => /\\Junk/i.test(f.flags || ''));
  if (flagged) return flagged.name;
  for (const wanted of SPAM_NAMES) {
    const hit = folders.find((f) => f.name.toLowerCase() === wanted);
    if (hit) return hit.name;
  }
  const partial = folders.find((f) => /(^|[./])(spam|junk)( email)?$/i.test(f.name));
  return partial?.name || null;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

export function parseInternalDate(value) {
  const m = String(value || '').match(/(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+([+-]\d{4})/);
  if (!m) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  const [, day, mon, year, hh, mm, ss, tz] = m;
  const sign = tz[0] === '-' ? -1 : 1;
  const offsetMin = sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5)));
  const utc = Date.UTC(Number(year), MONTHS[mon.toLowerCase()] ?? 0, Number(day), Number(hh), Number(mm), Number(ss))
    - offsetMin * 60000;
  return new Date(utc).toISOString();
}

class ImapSession {
  constructor(conn, mailbox, creds, opts) {
    this.conn = conn;
    this.mailbox = mailbox;
    this.creds = creds || {};
    this.opts = opts || {};
    this.tagSeq = 0;
    this.capabilities = new Set();
    this.checks = [];
  }

  // Reads one logical response line, expanding {n} literals into placeholders.
  async readResponse() {
    let text = await this.conn.readLine();
    const literals = [];
    for (;;) {
      const m = text.match(/\{(\d+)\+?\}$/);
      if (!m) break;
      const bytes = await this.conn.readBytes(Number(m[1]));
      literals.push(new TextDecoder('utf-8').decode(bytes));
      text = `${text.slice(0, m.index)}\x00LIT${literals.length - 1}\x00`;
      const continuation = await this.conn.readLine();
      text += continuation;
    }
    return { text, literals };
  }

  async command(command, { allowContinuation } = {}) {
    const tag = `a${String(++this.tagSeq).padStart(3, '0')}`;
    await this.conn.write(`${tag} ${command}\r\n`);
    const untagged = [];
    for (;;) {
      const resp = await this.readResponse();
      if (resp.text.startsWith(`${tag} `)) {
        const status = resp.text.slice(tag.length + 1).split(/\s+/)[0].toUpperCase();
        return { tag, status, text: resp.text, untagged, ok: status === 'OK' };
      }
      if (resp.text.startsWith('+')) {
        if (allowContinuation) {
          const next = await allowContinuation(resp.text);
          await this.conn.write(`${next}\r\n`);
          continue;
        }
        throw new Error('unexpected IMAP continuation request');
      }
      untagged.push(resp);
    }
  }

  async open() {
    const { host, port } = resolveImapConfig(this.mailbox);
    if (!host) throw new Error('IMAP host not configured');
    const greeting = await this.readResponse();
    if (!/^\* (OK|PREAUTH)/i.test(greeting.text)) {
      throw new Error(`IMAP greeting rejected: ${greeting.text.slice(0, 80)}`);
    }
    this.checks.push({ name: 'imap_connect', ok: true, detail: `connected to ${host}:${port}` });
    const capText = greeting.text.match(/\[CAPABILITY ([^\]]+)\]/i)?.[1];
    if (capText) this.capabilities = new Set(capText.toUpperCase().split(/\s+/));
    if (port !== 993 && !/PREAUTH/i.test(greeting.text)) {
      // Plain port (143): upgrade via STARTTLS before sending credentials.
      if (!this.capabilities.size) await this.refreshCapabilities();
      if (this.capabilities.has('STARTTLS')) {
        const reply = await this.command('STARTTLS');
        if (!reply.ok) throw new Error(`IMAP STARTTLS failed: ${reply.text.slice(0, 120)}`);
        await this.conn.upgradeTls();
        this.capabilities = new Set();
        this.checks.push({ name: 'imap_starttls', ok: true, detail: 'STARTTLS upgrade complete' });
      } else if (port === 143) {
        throw new Error('IMAP server does not advertise STARTTLS on port 143');
      }
    }
    if (!/PREAUTH/i.test(greeting.text)) await this.authenticate();
    if (!this.capabilities.size) await this.refreshCapabilities();
  }

  async refreshCapabilities() {
    const cap = await this.command('CAPABILITY');
    const line = cap.untagged.find((u) => /^\* CAPABILITY/i.test(u.text));
    if (line) this.capabilities = new Set(line.text.replace(/^\* CAPABILITY\s*/i, '').toUpperCase().split(/\s+/));
  }

  async authenticate() {
    const username = this.mailbox.username || this.mailbox.email;
    const { password, access_token: accessToken } = this.creds;
    if (accessToken && !password) {
      const token = utf8ToBase64(`user=${username}\x01auth=Bearer ${accessToken}\x01\x01`);
      const reply = await this.command(`AUTHENTICATE XOAUTH2 ${token}`, {
        allowContinuation: async () => '',
      });
      if (!reply.ok) throw new Error(`IMAP XOAUTH2 auth failed: ${reply.text.slice(0, 120)}`);
      this.checks.push({ name: 'imap_login', ok: true, detail: 'authenticated with XOAUTH2' });
      return;
    }
    if (!password) throw new Error('IMAP credentials missing (password or access token required)');
    const reply = await this.command(`LOGIN ${quote(username)} ${quote(password)}`);
    if (!reply.ok) throw new Error(`IMAP LOGIN failed: ${reply.text.slice(0, 120)}`);
    this.checks.push({ name: 'imap_login', ok: true, detail: 'LOGIN accepted' });
  }

  async listFolders() {
    const reply = await this.command('LIST "" "*"');
    if (!reply.ok) return [{ name: 'INBOX', flags: '' }];
    const folders = [];
    for (const u of reply.untagged) {
      const m = u.text.match(/^\* LIST \(([^)]*)\)\s+(?:"(?:[^"\\]|\\.)*"|NIL)\s+(.+)$/i);
      if (!m) continue;
      let name = m[2].trim();
      if (name.startsWith('"')) {
        try { name = JSON.parse(name); } catch { name = name.replace(/^"|"$/g, ''); }
      }
      folders.push({ name, flags: m[1] });
    }
    return folders.length ? folders : [{ name: 'INBOX', flags: '' }];
  }

  async select(folder) {
    const reply = await this.command(`SELECT ${quote(folder)}`);
    if (!reply.ok) throw new Error(`IMAP SELECT ${folder} failed: ${reply.text.slice(0, 120)}`);
    const info = { folder, exists: 0, uidValidity: null, uidNext: null };
    for (const u of reply.untagged) {
      const exists = u.text.match(/^\* (\d+) EXISTS/i);
      if (exists) info.exists = Number(exists[1]);
      const validity = u.text.match(/UIDVALIDITY (\d+)/i);
      if (validity) info.uidValidity = Number(validity[1]);
      const next = u.text.match(/UIDNEXT (\d+)/i);
      if (next) info.uidNext = Number(next[1]);
    }
    return info;
  }

  async searchUids(sinceUid) {
    const criteria = sinceUid > 0 ? `UID ${sinceUid + 1}:*` : 'ALL';
    const reply = await this.command(`UID SEARCH ${criteria}`);
    if (!reply.ok) throw new Error(`IMAP UID SEARCH failed: ${reply.text.slice(0, 120)}`);
    const line = reply.untagged.find((u) => /^\* SEARCH/i.test(u.text));
    if (!line) return [];
    return line.text.replace(/^\* SEARCH\s*/i, '').split(/\s+/).filter(Boolean)
      .map(Number).filter((n) => Number.isFinite(n) && n > sinceUid)
      .sort((a, b) => a - b);
  }

  async fetchMessage(uid, folder) {
    const reply = await this.command(`UID FETCH ${uid} (UID INTERNALDATE BODY.PEEK[])`);
    if (!reply.ok) throw new Error(`IMAP UID FETCH ${uid} failed: ${reply.text.slice(0, 120)}`);
    const item = reply.untagged.find((u) => /FETCH/i.test(u.text) && u.literals.length);
    if (!item) return null;
    const raw = item.literals[item.literals.length - 1];
    const parsed = parseMessage(raw);
    const internalDate = item.text.match(/INTERNALDATE "([^"]+)"/i)?.[1];
    const isSpam = folder.toUpperCase() !== 'INBOX';
    return {
      provider_id: `imap:${folder}:${uid}`,
      uid,
      folder,
      from_email: parsed.from.email,
      from_name: parsed.from.name,
      subject: parsed.subject,
      text: parsed.text,
      html: parsed.html,
      message_id: parsed.message_id,
      in_reply_to: parsed.in_reply_to,
      headers: parsed.headers,
      received_at: parseInternalDate(internalDate) || parsed.date || new Date().toISOString(),
      is_spam: isSpam,
    };
  }

  async logout() {
    try { await this.command('LOGOUT'); } catch { /* closing anyway */ }
    this.conn.close();
  }
}

async function openSession(mailbox, creds, opts) {
  const { host, port } = resolveImapConfig(mailbox);
  if (!host) throw new Error('IMAP host not configured');
  const conn = await connectSocket(host, port, {
    secure: port === 993,
    connectFn: opts?.connectFn,
    timeoutMs: opts?.timeoutMs,
  });
  const session = new ImapSession(conn, mailbox, creds, opts);
  try {
    await session.open();
  } catch (err) {
    err.checks = session.checks;
    conn.close();
    throw err;
  }
  return session;
}

function parseCursor(cursor) {
  if (!cursor) return { inbox: 0, spam: 0 };
  if (/^\d+$/.test(String(cursor).trim())) return { inbox: Number(cursor), spam: 0 };
  try {
    const parsed = JSON.parse(cursor);
    return { inbox: Number(parsed.inbox) || 0, spam: Number(parsed.spam) || 0, spamFolder: parsed.spamFolder };
  } catch {
    return { inbox: 0, spam: 0 };
  }
}

export async function imapSync(_env, mailbox, creds, cursor, opts = {}) {
  const cap = Math.min(Number(opts.limit) || 50, 50);
  const state = parseCursor(cursor);
  let session;
  try {
    session = await openSession(mailbox, creds, opts);
    const folders = await session.listFolders();
    const spamFolder = findSpamFolder(folders);

    // Search both folders first so the 50-message cap can be shared.
    const plans = [];
    const inboxInfo = await session.select('INBOX');
    plans.push({ key: 'inbox', folder: 'INBOX', info: inboxInfo, since: state.inbox, uids: await session.searchUids(state.inbox) });
    if (spamFolder && spamFolder.toUpperCase() !== 'INBOX') {
      const spamSince = state.spamFolder && state.spamFolder !== spamFolder ? 0 : state.spam;
      const spamInfo = await session.select(spamFolder);
      plans.push({ key: 'spam', folder: spamFolder, info: spamInfo, since: spamSince, uids: await session.searchUids(spamSince) });
    }

    const spamPlan = plans.find((p) => p.key === 'spam');
    const inboxPlan = plans.find((p) => p.key === 'inbox');
    let spamTake = spamPlan ? Math.min(spamPlan.uids.length, Math.ceil(cap / 2)) : 0;
    const inboxTake = Math.min(inboxPlan.uids.length, cap - spamTake);
    if (spamPlan) spamTake = Math.min(spamPlan.uids.length, cap - inboxTake);
    inboxPlan.take = inboxTake;
    if (spamPlan) spamPlan.take = spamTake;

    const messages = [];
    const nextState = { inbox: state.inbox, spam: state.spam, spamFolder: spamFolder || state.spamFolder };
    for (const plan of plans) {
      if (!plan.uids.length) {
        if (plan.info.uidNext) nextState[plan.key] = Math.max(nextState[plan.key], plan.info.uidNext - 1);
        continue;
      }
      if (!plan.take) continue;
      // Initial sync: newest messages. Incremental: oldest unseen first so
      // nothing is skipped when the cap bites.
      const chosen = plan.since > 0 ? plan.uids.slice(0, plan.take) : plan.uids.slice(-plan.take);
      await session.select(plan.folder);
      for (const uid of chosen) {
        const msg = await session.fetchMessage(uid, plan.folder);
        if (msg) messages.push(msg);
        nextState[plan.key] = Math.max(nextState[plan.key], uid);
      }
    }
    messages.sort((a, b) => String(a.received_at).localeCompare(String(b.received_at)));
    return { ok: true, messages, cursor: JSON.stringify(nextState) };
  } catch (err) {
    return { ok: false, messages: [], cursor: cursor || '', error: err.message || String(err) };
  } finally {
    if (session) await session.logout();
  }
}

export async function imapRescue(_env, mailbox, creds, msgRef, opts = {}) {
  let session;
  try {
    session = await openSession(mailbox, creds, opts);
    let folder = msgRef?.folder;
    let uid = Number(msgRef?.uid);
    if (!uid && msgRef?.provider_id) {
      const m = String(msgRef.provider_id).match(/^imap:(.+):(\d+)$/);
      if (m) { folder = folder || m[1]; uid = Number(m[2]); }
    }
    if (!uid) return { ok: false, error: 'message reference has no IMAP UID' };
    if (!folder || folder.toUpperCase() === 'INBOX') {
      const folders = await session.listFolders();
      folder = findSpamFolder(folders);
      if (!folder) return { ok: false, error: 'spam folder not found' };
    }
    await session.select(folder);
    if (session.capabilities.has('MOVE')) {
      const reply = await session.command(`UID MOVE ${uid} ${quote('INBOX')}`);
      if (!reply.ok) return { ok: false, error: `IMAP MOVE failed: ${reply.text.slice(0, 120)}` };
    } else {
      let reply = await session.command(`UID COPY ${uid} ${quote('INBOX')}`);
      if (!reply.ok) return { ok: false, error: `IMAP COPY failed: ${reply.text.slice(0, 120)}` };
      reply = await session.command(`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`);
      if (!reply.ok) return { ok: false, error: `IMAP STORE failed: ${reply.text.slice(0, 120)}` };
      reply = await session.command(session.capabilities.has('UIDPLUS') ? `UID EXPUNGE ${uid}` : 'EXPUNGE');
      if (!reply.ok) return { ok: false, error: `IMAP EXPUNGE failed: ${reply.text.slice(0, 120)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  } finally {
    if (session) await session.logout();
  }
}

export async function imapTest(_env, mailbox, creds, opts = {}) {
  let session;
  try {
    session = await openSession(mailbox, creds, opts);
    const info = await session.select('INBOX');
    session.checks.push({
      name: 'imap_select_inbox',
      ok: true,
      detail: `INBOX selected (${info.exists} messages)`,
    });
    return { ok: true, checks: session.checks };
  } catch (err) {
    const checks = err.checks || (session ? session.checks : []);
    checks.push({ name: 'imap', ok: false, detail: err.message || String(err) });
    return { ok: false, checks, error: err.message || String(err) };
  } finally {
    if (session) await session.logout();
  }
}
