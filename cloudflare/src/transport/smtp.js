// SMTP client over Workers TCP sockets (cloudflare:sockets), with an
// injectable connectFn for tests. Also hosts the shared socket wrapper IMAP uses.
import { buildMime, utf8ToBase64 } from './mime.js';

export const DEFAULT_TIMEOUT_MS = 15000;

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// Wraps { readable, writable, startTls?, close? } with line/byte reads + timeouts.
export class SocketConn {
  constructor(socket, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.buffer = new Uint8Array(0);
    this.done = false;
    this.acquire();
  }

  acquire() {
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
  }

  release() {
    try { this.reader.releaseLock(); } catch { /* already released */ }
    try { this.writer.releaseLock(); } catch { /* already released */ }
  }

  async fill() {
    if (this.done) return false;
    let timer;
    try {
      const result = await Promise.race([
        this.reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('socket read timeout')), this.timeoutMs);
        }),
      ]);
      if (result.done) { this.done = true; return false; }
      if (result.value?.length) this.buffer = concatBytes(this.buffer, result.value);
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  async readLine() {
    for (;;) {
      const idx = this.buffer.indexOf(0x0a);
      if (idx !== -1) {
        const line = new TextDecoder().decode(this.buffer.subarray(0, idx)).replace(/\r$/, '');
        this.buffer = this.buffer.subarray(idx + 1);
        return line;
      }
      if (!(await this.fill())) {
        if (this.buffer.length) {
          const line = new TextDecoder().decode(this.buffer);
          this.buffer = new Uint8Array(0);
          return line.replace(/\r$/, '');
        }
        throw new Error('connection closed by server');
      }
    }
  }

  async readBytes(count) {
    while (this.buffer.length < count) {
      if (!(await this.fill())) break;
    }
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(out.length);
    return out;
  }

  async write(data) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    await this.writer.write(bytes);
  }

  async upgradeTls() {
    if (typeof this.socket.startTls !== 'function') {
      throw new Error('STARTTLS required but socket does not support upgrade');
    }
    this.release();
    const upgraded = await this.socket.startTls();
    if (upgraded && upgraded.readable && upgraded.writable) this.socket = upgraded;
    this.buffer = new Uint8Array(0);
    this.done = false;
    this.acquire();
  }

  close() {
    this.release();
    try { this.socket.close?.(); } catch { /* ignore */ }
  }
}

export async function connectSocket(host, port, { secure = false, connectFn, timeoutMs } = {}) {
  let socket;
  if (connectFn) {
    socket = await connectFn(host, port, { secure });
  } else {
    const { connect } = await import('cloudflare:sockets');
    socket = connect(
      { hostname: host, port },
      // 'starttls' lets us upgrade in-protocol; plain continues if not advertised.
      { secureTransport: secure ? 'on' : 'starttls', allowHalfOpen: false },
    );
  }
  return new SocketConn(socket, { timeoutMs });
}

export function resolveSmtpConfig(mailbox) {
  const provider = String(mailbox?.provider || '').toLowerCase();
  let host = mailbox?.smtp_host || '';
  let port = Number(mailbox?.smtp_port) || 0;
  if (!host && (provider.includes('gmail') || provider.includes('google'))) host = 'smtp.gmail.com';
  if (!host && (provider.includes('microsoft') || provider.includes('outlook') || provider.includes('office365'))) {
    host = 'smtp.office365.com';
  }
  if (!port) port = 587;
  return { host, port };
}

function xoauth2Token(username, accessToken) {
  return utf8ToBase64(`user=${username}\x01auth=Bearer ${accessToken}\x01\x01`);
}

class SmtpSession {
  constructor(conn, mailbox, creds, opts) {
    this.conn = conn;
    this.mailbox = mailbox;
    this.creds = creds || {};
    this.opts = opts || {};
    this.extensions = new Map();
    this.checks = [];
  }

  async readReply() {
    const lines = [];
    for (;;) {
      const line = await this.conn.readLine();
      const match = line.match(/^(\d{3})([ -]?)(.*)$/);
      if (!match) throw new Error(`unexpected SMTP reply: ${line.slice(0, 80)}`);
      lines.push(match[3]);
      if (match[2] !== '-') return { code: Number(match[1]), lines, text: lines.join(' ') };
    }
  }

  async command(line) {
    await this.conn.write(`${line}\r\n`);
    return this.readReply();
  }

  ehloName() {
    const domain = String(this.mailbox?.email || '').split('@')[1];
    return this.opts.ehloDomain || domain || 'warmbly.local';
  }

  async ehlo() {
    let reply = await this.command(`EHLO ${this.ehloName()}`);
    if (reply.code >= 500) reply = await this.command(`HELO ${this.ehloName()}`);
    if (reply.code !== 250) throw new Error(`EHLO rejected (${reply.code})`);
    this.extensions = new Map();
    for (const line of reply.lines.slice(1)) {
      const [name, ...rest] = line.trim().split(/\s+/);
      if (name) this.extensions.set(name.toUpperCase(), rest.join(' ').toUpperCase());
    }
    // Some servers put AUTH on the first line after the greeting host.
    const firstAuth = reply.lines[0]?.match(/\bAUTH[ =]([A-Z0-9 -]+)/i);
    if (firstAuth && !this.extensions.has('AUTH')) this.extensions.set('AUTH', firstAuth[1].toUpperCase());
    return reply;
  }

  async open() {
    const { host, port } = resolveSmtpConfig(this.mailbox);
    if (!host) throw new Error('SMTP host not configured');
    const greeting = await this.readReply();
    if (greeting.code !== 220) throw new Error(`SMTP greeting rejected (${greeting.code})`);
    this.checks.push({ name: 'smtp_connect', ok: true, detail: `connected to ${host}:${port}` });

    await this.ehlo();
    const implicitTls = port === 465;
    const advertised = this.extensions.has('STARTTLS');
    if (!implicitTls && (advertised || port === 587)) {
      if (!advertised) throw new Error('SMTP server does not advertise STARTTLS on port 587');
      const reply = await this.command('STARTTLS');
      if (reply.code !== 220) throw new Error(`STARTTLS rejected (${reply.code})`);
      await this.conn.upgradeTls();
      await this.ehlo();
      this.checks.push({ name: 'smtp_starttls', ok: true, detail: 'STARTTLS upgrade complete' });
    } else {
      this.checks.push({
        name: 'smtp_starttls',
        ok: true,
        detail: implicitTls ? 'implicit TLS (port 465)' : 'plain connection (STARTTLS not advertised)',
      });
    }
    this.checks.push({ name: 'smtp_ehlo', ok: true, detail: `EHLO accepted by ${host}` });
  }

  async authenticate() {
    const username = this.mailbox.username || this.mailbox.email;
    const { password, access_token: accessToken } = this.creds;
    const mechanisms = (this.extensions.get('AUTH') || '').split(/\s+/).filter(Boolean);

    if (accessToken && !password) {
      let reply = await this.command(`AUTH XOAUTH2 ${xoauth2Token(username, accessToken)}`);
      if (reply.code === 334) reply = await this.command('');
      if (reply.code !== 235) throw new Error(`SMTP XOAUTH2 auth failed (${reply.code})`);
      this.checks.push({ name: 'smtp_auth', ok: true, detail: 'authenticated with XOAUTH2' });
      return;
    }
    if (!password) throw new Error('SMTP credentials missing (password or access token required)');

    if (!mechanisms.length || mechanisms.includes('PLAIN')) {
      const token = utf8ToBase64(`\0${username}\0${password}`);
      let reply = await this.command(`AUTH PLAIN ${token}`);
      if (reply.code === 334) reply = await this.command(token);
      if (reply.code !== 235) throw new Error(`SMTP auth failed (${reply.code})`);
      this.checks.push({ name: 'smtp_auth', ok: true, detail: 'authenticated with AUTH PLAIN' });
      return;
    }
    if (mechanisms.includes('LOGIN')) {
      let reply = await this.command('AUTH LOGIN');
      if (reply.code === 334) reply = await this.command(utf8ToBase64(username));
      if (reply.code === 334) reply = await this.command(utf8ToBase64(password));
      if (reply.code !== 235) throw new Error(`SMTP auth failed (${reply.code})`);
      this.checks.push({ name: 'smtp_auth', ok: true, detail: 'authenticated with AUTH LOGIN' });
      return;
    }
    if (mechanisms.includes('XOAUTH2') && accessToken) {
      let reply = await this.command(`AUTH XOAUTH2 ${xoauth2Token(username, accessToken)}`);
      if (reply.code === 334) reply = await this.command('');
      if (reply.code !== 235) throw new Error(`SMTP XOAUTH2 auth failed (${reply.code})`);
      this.checks.push({ name: 'smtp_auth', ok: true, detail: 'authenticated with XOAUTH2' });
      return;
    }
    throw new Error(`no supported SMTP auth mechanism (server offers: ${mechanisms.join(', ') || 'none'})`);
  }

  async quit() {
    try { await this.command('QUIT'); } catch { /* closing anyway */ }
    this.conn.close();
  }
}

async function openSession(mailbox, creds, opts) {
  const { host, port } = resolveSmtpConfig(mailbox);
  if (!host) throw new Error('SMTP host not configured');
  const conn = await connectSocket(host, port, {
    secure: port === 465,
    connectFn: opts?.connectFn,
    timeoutMs: opts?.timeoutMs,
  });
  const session = new SmtpSession(conn, mailbox, creds, opts);
  try {
    await session.open();
    await session.authenticate();
  } catch (err) {
    err.checks = session.checks;
    conn.close();
    throw err;
  }
  return session;
}

// SMTP transparency: any line starting with '.' gets an extra dot.
export function dotStuff(data) {
  return String(data).replace(/^\./gm, '..');
}

export async function smtpSend(_env, mailbox, creds, message, opts = {}) {
  let session;
  try {
    session = await openSession(mailbox, creds, opts);
    const fromEmail = typeof message.from === 'string' ? message.from : message.from?.email;
    let reply = await session.command(`MAIL FROM:<${fromEmail || mailbox.email}>`);
    if (reply.code !== 250) {
      return { ok: false, error: `MAIL FROM rejected (${reply.code}): ${reply.text}`, bounce: reply.code >= 500 };
    }
    const recipients = (Array.isArray(message.to) ? message.to : [message.to])
      .flatMap((t) => String(t).split(',').map((s) => s.trim()).filter(Boolean));
    for (const rcpt of recipients) {
      const address = rcpt.match(/<([^<>]+)>/)?.[1] || rcpt;
      reply = await session.command(`RCPT TO:<${address}>`);
      if (reply.code !== 250 && reply.code !== 251) {
        try { await session.command('RSET'); } catch { /* ignore */ }
        return {
          ok: false,
          error: `RCPT TO rejected (${reply.code}): ${reply.text}`,
          bounce: reply.code >= 500 && reply.code < 600,
        };
      }
    }
    reply = await session.command('DATA');
    if (reply.code !== 354) {
      return { ok: false, error: `DATA rejected (${reply.code}): ${reply.text}`, bounce: reply.code >= 500 };
    }
    const mime = buildMime(message).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    const dotStuffed = dotStuff(mime);
    await session.conn.write(`${dotStuffed}${dotStuffed.endsWith('\r\n') ? '' : '\r\n'}.\r\n`);
    reply = await session.readReply();
    if (reply.code !== 250) {
      return { ok: false, error: `message rejected (${reply.code}): ${reply.text}`, bounce: reply.code >= 500 };
    }
    const queued = reply.text.match(/queued as ([A-Za-z0-9._-]+)/i)?.[1]
      || reply.text.match(/\bid[= ]([A-Za-z0-9._-]+)/i)?.[1];
    return { ok: true, provider_message_id: queued || message.message_id };
  } catch (err) {
    return { ok: false, error: err.message || String(err), bounce: false };
  } finally {
    if (session) await session.quit();
  }
}

export async function smtpTest(_env, mailbox, creds, opts = {}) {
  let session;
  try {
    session = await openSession(mailbox, creds, opts);
    const reply = await session.command('RSET');
    session.checks.push({ name: 'smtp_rset', ok: reply.code === 250, detail: `RSET ${reply.code}` });
    return { ok: reply.code === 250, checks: session.checks };
  } catch (err) {
    const checks = err.checks || [];
    checks.push({ name: 'smtp', ok: false, detail: err.message || String(err) });
    return { ok: false, checks, error: err.message || String(err) };
  } finally {
    if (session) await session.quit();
  }
}
