import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import {
  sendMessage, testConnection, syncMailbox, rescueFromSpam,
  refreshOAuthToken, buildOAuthUrl, exchangeOAuthCode,
} from '../src/transport/index.js';
import { buildMime, parseMessage } from '../src/transport/mime.js';
import { dotStuff } from '../src/transport/smtp.js';

// ---------- mock socket servers ----------

function trackServer(server) {
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  return {
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}

function makeSmtpServer({ authMechs = 'PLAIN LOGIN XOAUTH2', rcptCode = 250 } = {}) {
  const record = { commands: [], data: '', auth: [], connections: 0 };
  const server = net.createServer((socket) => {
    record.connections++;
    socket.setEncoding('utf8');
    socket.write('220 mock.example ESMTP ready\r\n');
    let buffer = '';
    let dataMode = false;
    let loginStep = 0;
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        if (dataMode) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          record.data = buffer.slice(0, end + 2);
          buffer = buffer.slice(end + 5);
          dataMode = false;
          socket.write('250 2.0.0 Ok: queued as MOCK123\r\n');
          continue;
        }
        const idx = buffer.indexOf('\r\n');
        if (idx === -1) return;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        record.commands.push(line);
        const upper = line.toUpperCase();
        if (loginStep === 1) { record.auth.push(`login-user:${line}`); loginStep = 2; socket.write('334 UGFzc3dvcmQ6\r\n'); }
        else if (loginStep === 2) { record.auth.push(`login-pass:${line}`); loginStep = 0; socket.write('235 2.7.0 Authentication successful\r\n'); }
        else if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write(`250-mock.example greets you\r\n250-STARTTLS\r\n250 AUTH ${authMechs}\r\n`);
        } else if (upper === 'STARTTLS') socket.write('220 2.0.0 Ready to start TLS\r\n');
        else if (upper.startsWith('AUTH PLAIN')) { record.auth.push(line); socket.write('235 2.7.0 Authentication successful\r\n'); }
        else if (upper.startsWith('AUTH XOAUTH2')) { record.auth.push(line); socket.write('235 2.7.0 Authentication successful\r\n'); }
        else if (upper === 'AUTH LOGIN') { loginStep = 1; socket.write('334 VXNlcm5hbWU6\r\n'); }
        else if (upper.startsWith('MAIL FROM')) socket.write('250 2.1.0 Ok\r\n');
        else if (upper.startsWith('RCPT TO')) {
          socket.write(rcptCode === 250 ? '250 2.1.5 Ok\r\n' : `${rcptCode} 5.1.1 User unknown\r\n`);
        } else if (upper === 'DATA') { dataMode = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (upper === 'RSET' || upper === 'NOOP') socket.write('250 2.0.0 Ok\r\n');
        else if (upper === 'QUIT') { socket.write('221 2.0.0 Bye\r\n'); socket.end(); }
        else socket.write('502 5.5.2 Command not recognized\r\n');
      }
    });
  });
  return { server, record, ...trackServer(server) };
}

function rawEmail({ from, subject, body, messageId, date = 'Thu, 01 Jan 2026 10:00:00 +0000' }) {
  return [
    `From: ${from}`,
    'To: owner@example.com',
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: <${messageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    body,
    '',
  ].join('\r\n');
}

function makeImapServer({ capabilities = 'IMAP4rev1 MOVE UIDPLUS' } = {}) {
  const record = { commands: [], moves: [], copies: [], stores: [], expunges: 0, auth: [] };
  const folders = {
    INBOX: new Map([
      [5, rawEmail({ from: 'Alice <alice@example.com>', subject: 'Hello there', body: 'Inbox body one', messageId: 'inbox1@example.com' })],
      [6, rawEmail({ from: 'Bob <bob@example.com>', subject: 'Second', body: 'Inbox body two', messageId: 'inbox2@example.com' })],
    ]),
    '[Gmail]/Spam': new Map([
      [9, rawEmail({ from: 'Carol <carol@example.com>', subject: 'Warm hello', body: 'Spam folder body', messageId: 'spam1@example.com' })],
    ]),
  };
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('* OK IMAP ready\r\n');
    let buffer = '';
    let selected = 'INBOX';
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const idx = buffer.indexOf('\r\n');
        if (idx === -1) return;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        record.commands.push(line);
        const m = line.match(/^(\S+)\s+(.*)$/);
        if (!m) continue;
        const [, tag, rest] = m;
        const upper = rest.toUpperCase();
        const ok = (text = 'completed') => socket.write(`${tag} OK ${text}\r\n`);
        if (upper.startsWith('LOGIN')) { record.auth.push(rest); ok('LOGIN completed'); }
        else if (upper.startsWith('AUTHENTICATE XOAUTH2')) { record.auth.push(rest); ok('authenticated'); }
        else if (upper === 'CAPABILITY') { socket.write(`* CAPABILITY ${capabilities}\r\n`); ok(); }
        else if (upper.startsWith('LIST')) {
          socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
          socket.write('* LIST (\\HasNoChildren \\Junk) "/" "[Gmail]/Spam"\r\n');
          ok();
        } else if (upper.startsWith('SELECT')) {
          selected = rest.match(/"([^"]+)"/)?.[1] || 'INBOX';
          const msgs = folders[selected] || new Map();
          const uidNext = msgs.size ? Math.max(...msgs.keys()) + 1 : 1;
          socket.write('* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n');
          socket.write(`* ${msgs.size} EXISTS\r\n`);
          socket.write(`* OK [UIDVALIDITY 12345] UIDs valid\r\n`);
          socket.write(`* OK [UIDNEXT ${uidNext}] Predicted next UID\r\n`);
          socket.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
        } else if (upper.startsWith('UID SEARCH')) {
          const msgs = folders[selected] || new Map();
          let uids = [...msgs.keys()].sort((a, b) => a - b);
          const range = rest.match(/UID (\d+):\*/i);
          if (range) uids = uids.filter((u) => u >= Number(range[1]));
          socket.write(`* SEARCH${uids.length ? ` ${uids.join(' ')}` : ''}\r\n`);
          ok('SEARCH completed');
        } else if (upper.startsWith('UID FETCH')) {
          const uid = Number(rest.match(/UID FETCH (\d+)/i)[1]);
          const raw = (folders[selected] || new Map()).get(uid) || '';
          socket.write(`* 1 FETCH (UID ${uid} INTERNALDATE "01-Jan-2026 10:00:00 +0000" BODY[] {${Buffer.byteLength(raw)}}\r\n${raw})\r\n`);
          ok('FETCH completed');
        } else if (upper.startsWith('UID MOVE')) {
          const uid = Number(rest.match(/UID MOVE (\d+)/i)[1]);
          record.moves.push({ uid, from: selected, to: 'INBOX' });
          folders[selected]?.delete(uid);
          ok('MOVE completed');
        } else if (upper.startsWith('UID COPY')) {
          const uid = Number(rest.match(/UID COPY (\d+)/i)[1]);
          record.copies.push({ uid, from: selected, to: 'INBOX' });
          ok('COPY completed');
        } else if (upper.startsWith('UID STORE')) { record.stores.push(rest); ok('STORE completed'); }
        else if (upper.includes('EXPUNGE')) { record.expunges++; ok('EXPUNGE completed'); }
        else if (upper === 'LOGOUT') { socket.write('* BYE logging out\r\n'); ok('LOGOUT completed'); socket.end(); }
        else socket.write(`${tag} BAD unknown command\r\n`);
      }
    });
  });
  return { server, record, folders, ...trackServer(server) };
}

// Injectable connectFn: routes by requested port, plain TCP to the mock,
// fake startTls that keeps the same streams.
function makeConnectFn({ smtpPort, imapPort, calls = [] }) {
  return async (host, port, { secure } = {}) => {
    calls.push({ host, port, secure });
    const target = port === 993 || port === 143 ? (imapPort || smtpPort) : (smtpPort || imapPort);
    const socket = net.connect(target, '127.0.0.1');
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    let controller;
    const readable = new ReadableStream({
      start(c) {
        controller = c;
        socket.on('data', (d) => { try { c.enqueue(new Uint8Array(d)); } catch { /* closed */ } });
        socket.on('end', () => { try { c.close(); } catch { /* closed */ } });
        socket.on('error', (e) => { try { c.error(e); } catch { /* closed */ } });
      },
    });
    const writable = new WritableStream({
      write(chunk) {
        return new Promise((resolve, reject) => socket.write(chunk, (e) => (e ? reject(e) : resolve())));
      },
      close() { socket.end(); },
    });
    const conn = {
      readable,
      writable,
      tlsUpgrades: 0,
      async startTls() { conn.tlsUpgrades++; calls.push({ startTls: true }); return conn; },
      close() { socket.destroy(); },
    };
    return conn;
  };
}

const smtpMailbox = {
  id: 'mb1', org_id: 'org1', email: 'owner@example.com', display_name: 'Owner',
  provider: 'smtp', transport: 'smtp_imap',
  smtp_host: 'smtp.example.com', smtp_port: 587,
  imap_host: 'imap.example.com', imap_port: 993, username: 'owner@example.com',
};

const sampleMessage = {
  from: { email: 'owner@example.com', name: 'Owner' },
  to: 'friend@example.net',
  subject: 'Quick hello',
  text: 'Hi there,\n.hidden line\nBye',
  message_id: 'msg-1@example.com',
  unsubscribe_url: 'https://example.com/unsubscribe/abc',
  headers: { 'X-Warmbly-Campaign': 'camp-42' },
};

// ---------- MIME ----------

test('mime build/parse round-trip with attachment, html, encoded subject', () => {
  const mime = buildMime({
    from: { email: 'owner@example.com', name: 'Öwner Üser' },
    to: 'friend@example.net',
    subject: 'Réunion — très important ☕',
    text: 'Plain body',
    html: '<p>HTML body</p>',
    message_id: 'roundtrip@example.com',
    in_reply_to: 'parent@example.com',
    unsubscribe_url: 'https://example.com/u/1',
    headers: { 'X-Warmbly-Thread': 'thread-9' },
    attachments: [{
      filename: 'notes.txt', content_type: 'text/plain',
      content_base64: Buffer.from('attachment bytes').toString('base64'),
    }],
  });
  assert.match(mime, /List-Unsubscribe: <https:\/\/example\.com\/u\/1>/);
  assert.match(mime, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.match(mime, /X-Warmbly-Thread: thread-9/);
  assert.match(mime, /In-Reply-To: <parent@example\.com>/);
  assert.match(mime, /References: <parent@example\.com>/);
  assert.match(mime, /Subject: =\?UTF-8\?B\?/);
  for (const line of mime.split('\r\n')) assert.ok(line.length <= 998, `line too long: ${line.length}`);

  const parsed = parseMessage(mime);
  assert.equal(parsed.subject, 'Réunion — très important ☕');
  assert.equal(parsed.from.email, 'owner@example.com');
  assert.equal(parsed.from.name, 'Öwner Üser');
  assert.equal(parsed.text.trim(), 'Plain body');
  assert.equal(parsed.html.trim(), '<p>HTML body</p>');
  assert.equal(parsed.message_id, 'roundtrip@example.com');
  assert.equal(parsed.in_reply_to, 'parent@example.com');
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, 'notes.txt');
  assert.equal(Buffer.from(parsed.attachments[0].content_base64, 'base64').toString(), 'attachment bytes');
});

test('mime parse: quoted-printable, encoded-word, multipart alternative', () => {
  const raw = [
    'From: =?UTF-8?Q?J=C3=BCrgen?= <j@example.com>',
    'Subject: =?UTF-8?B?SGVsbG8g4piV?= world',
    'Message-ID: <qp@example.com>',
    'Content-Type: multipart/alternative; boundary="BB"',
    '',
    '--BB',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Caf=C3=A9 time=',
    ' continues here',
    '--BB',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('<b>Café</b>').toString('base64'),
    '--BB--',
    '',
  ].join('\r\n');
  const parsed = parseMessage(raw);
  assert.equal(parsed.subject, 'Hello ☕ world');
  assert.equal(parsed.from.name, 'Jürgen');
  assert.match(parsed.text, /Café time continues here/);
  assert.equal(parsed.html, '<b>Café</b>');
});

// ---------- SMTP ----------

test('smtp send: STARTTLS, AUTH PLAIN, dot-stuffing, unsubscribe header', async () => {
  const smtp = makeSmtpServer();
  const port = await smtp.listen();
  const calls = [];
  try {
    const result = await sendMessage({}, smtpMailbox, { password: 's3cret' }, sampleMessage, {
      connectFn: makeConnectFn({ smtpPort: port, calls }),
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.provider_message_id, 'MOCK123');
    assert.deepEqual(calls[0], { host: 'smtp.example.com', port: 587, secure: false });
    assert.ok(calls.some((c) => c.startTls), 'STARTTLS upgrade happened');
    assert.ok(smtp.record.commands.some((c) => c === 'STARTTLS'));
    const authLine = smtp.record.auth.find((a) => a.startsWith('AUTH PLAIN'));
    assert.ok(authLine);
    assert.equal(Buffer.from(authLine.split(' ')[2], 'base64').toString(), '\0owner@example.com\0s3cret');
    assert.match(smtp.record.data, /List-Unsubscribe: <https:\/\/example\.com\/unsubscribe\/abc>/);
    assert.match(smtp.record.data, /X-Warmbly-Campaign: camp-42/);
    // Bodies are base64, so no DATA line can start with a bare dot; the
    // stuffer itself is asserted directly below.
    assert.doesNotMatch(smtp.record.data, /\r\n\.(?!\.)/);
    assert.equal(dotStuff('line\r\n.hidden\r\n..already\r\n.\r\nend'),
      'line\r\n..hidden\r\n...already\r\n..\r\nend');
    const parsed = parseMessage(smtp.record.data);
    assert.equal(parsed.subject, 'Quick hello');
    assert.match(parsed.text, /\.hidden line/);
  } finally { await smtp.close(); }
});

test('smtp send: XOAUTH2 when access_token and no password', async () => {
  const smtp = makeSmtpServer();
  const port = await smtp.listen();
  try {
    const result = await sendMessage({}, smtpMailbox, { access_token: 'tok-123' }, sampleMessage, {
      connectFn: makeConnectFn({ smtpPort: port }),
    });
    assert.equal(result.ok, true, result.error);
    const authLine = smtp.record.auth.find((a) => a.startsWith('AUTH XOAUTH2'));
    assert.ok(authLine);
    assert.equal(
      Buffer.from(authLine.split(' ')[2], 'base64').toString(),
      'user=owner@example.com\x01auth=Bearer tok-123\x01\x01',
    );
  } finally { await smtp.close(); }
});

test('smtp send: AUTH LOGIN fallback when PLAIN not offered', async () => {
  const smtp = makeSmtpServer({ authMechs: 'LOGIN' });
  const port = await smtp.listen();
  try {
    const result = await sendMessage({}, smtpMailbox, { password: 'pw' }, sampleMessage, {
      connectFn: makeConnectFn({ smtpPort: port }),
    });
    assert.equal(result.ok, true, result.error);
    assert.ok(smtp.record.auth.some((a) => a === `login-user:${Buffer.from('owner@example.com').toString('base64')}`));
    assert.ok(smtp.record.auth.some((a) => a === `login-pass:${Buffer.from('pw').toString('base64')}`));
  } finally { await smtp.close(); }
});

test('smtp send: 550 on RCPT is a permanent bounce', async () => {
  const smtp = makeSmtpServer({ rcptCode: 550 });
  const port = await smtp.listen();
  try {
    const result = await sendMessage({}, smtpMailbox, { password: 'pw' }, sampleMessage, {
      connectFn: makeConnectFn({ smtpPort: port }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.bounce, true);
    assert.match(result.error, /550/);
  } finally { await smtp.close(); }
});

test('smtp port 465 uses implicit TLS, no STARTTLS command', async () => {
  const smtp = makeSmtpServer();
  const port = await smtp.listen();
  const calls = [];
  try {
    const mailbox = { ...smtpMailbox, smtp_port: 465 };
    const result = await sendMessage({}, mailbox, { password: 'pw' }, sampleMessage, {
      connectFn: makeConnectFn({ smtpPort: port, calls }),
    });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(calls[0], { host: 'smtp.example.com', port: 465, secure: true });
    assert.ok(!smtp.record.commands.some((c) => c === 'STARTTLS'));
  } finally { await smtp.close(); }
});

// ---------- IMAP ----------

test('imap sync: inbox + spam folder, parse, cursor advances', async () => {
  const imap = makeImapServer();
  const port = await imap.listen();
  const connectFn = makeConnectFn({ imapPort: port });
  try {
    const first = await syncMailbox({}, smtpMailbox, { password: 'pw' }, '', { connectFn });
    assert.equal(first.ok, true, first.error);
    assert.equal(first.messages.length, 3);
    const spam = first.messages.find((m) => m.is_spam);
    assert.ok(spam);
    assert.equal(spam.folder, '[Gmail]/Spam');
    assert.equal(spam.from_email, 'carol@example.com');
    assert.equal(spam.subject, 'Warm hello');
    assert.match(spam.text, /Spam folder body/);
    assert.equal(spam.message_id, 'spam1@example.com');
    assert.equal(spam.received_at, '2026-01-01T10:00:00.000Z');
    assert.ok(imap.record.commands.some((c) => c.includes('LOGIN')));
    assert.ok(imap.record.commands.some((c) => c.includes('BODY.PEEK[]')));

    const second = await syncMailbox({}, smtpMailbox, { password: 'pw' }, first.cursor, { connectFn });
    assert.equal(second.ok, true, second.error);
    assert.equal(second.messages.length, 0);
  } finally { await imap.close(); }
});

test('imap rescue: UID MOVE from spam to INBOX', async () => {
  const imap = makeImapServer();
  const port = await imap.listen();
  try {
    const result = await rescueFromSpam({}, smtpMailbox, { password: 'pw' },
      { provider_id: 'imap:[Gmail]/Spam:9', uid: 9, folder: '[Gmail]/Spam' },
      { connectFn: makeConnectFn({ imapPort: port }) });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(imap.record.moves, [{ uid: 9, from: '[Gmail]/Spam', to: 'INBOX' }]);
  } finally { await imap.close(); }
});

test('imap rescue: COPY + STORE + EXPUNGE when MOVE unsupported', async () => {
  const imap = makeImapServer({ capabilities: 'IMAP4rev1 UIDPLUS' });
  const port = await imap.listen();
  try {
    const result = await rescueFromSpam({}, smtpMailbox, { password: 'pw' },
      { uid: 9, folder: '[Gmail]/Spam' },
      { connectFn: makeConnectFn({ imapPort: port }) });
    assert.equal(result.ok, true, result.error);
    assert.equal(imap.record.copies.length, 1);
    assert.ok(imap.record.stores.some((s) => s.includes('\\Deleted')));
    assert.equal(imap.record.expunges, 1);
  } finally { await imap.close(); }
});

test('imap XOAUTH2 auth', async () => {
  const imap = makeImapServer();
  const port = await imap.listen();
  try {
    const result = await syncMailbox({}, smtpMailbox, { access_token: 'tok-xyz' }, '', {
      connectFn: makeConnectFn({ imapPort: port }),
    });
    assert.equal(result.ok, true, result.error);
    const auth = imap.record.auth.find((a) => a.startsWith('AUTHENTICATE XOAUTH2'));
    assert.ok(auth);
    assert.equal(
      Buffer.from(auth.split(' ')[2], 'base64').toString(),
      'user=owner@example.com\x01auth=Bearer tok-xyz\x01\x01',
    );
  } finally { await imap.close(); }
});

test('testConnection smtp_imap: real SMTP + IMAP handshake checks', async () => {
  const smtp = makeSmtpServer();
  const imap = makeImapServer();
  const smtpPort = await smtp.listen();
  const imapPort = await imap.listen();
  try {
    const result = await testConnection({}, smtpMailbox, { password: 'pw' }, {
      connectFn: makeConnectFn({ smtpPort, imapPort }),
    });
    assert.equal(result.ok, true, JSON.stringify(result.checks));
    assert.equal(result.transport, 'smtp_imap');
    const names = result.checks.map((c) => c.name);
    for (const expected of ['smtp_connect', 'smtp_starttls', 'smtp_auth', 'imap_connect', 'imap_login', 'imap_select_inbox']) {
      assert.ok(names.includes(expected), `missing check ${expected}`);
    }
    assert.equal(result.profile.email, 'owner@example.com');
  } finally { await smtp.close(); await imap.close(); }
});

// ---------- fetch mock helpers ----------

function mockFetch(handler) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body };
    calls.push(call);
    const out = await handler(call);
    if (out instanceof Response) return out;
    const { status = 200, json = {} } = out || {};
    return new Response(status === 202 || status === 204 ? null : JSON.stringify(json), {
      status, headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchFn, calls };
}

const gmailMailbox = { ...smtpMailbox, provider: 'gmail', transport: 'gmail_api' };
const graphMailbox = { ...smtpMailbox, provider: 'microsoft', transport: 'microsoft_graph' };
const oauthCreds = {
  access_token: 'access-1', refresh_token: 'refresh-1',
  token_expiry: new Date(Date.now() + 3600e3).toISOString(),
  client_id: 'client-id', client_secret: 'client-secret',
};

function gmailRaw(subject, from = 'Sender <sender@example.com>') {
  return Buffer.from(rawEmail({ from, subject, body: `Body of ${subject}`, messageId: `${subject}@example.com` }))
    .toString('base64url');
}

// ---------- Gmail ----------

test('gmail send posts base64url raw mime', async () => {
  const { fetchFn, calls } = mockFetch(() => ({ json: { id: 'gmail-id-1', threadId: 't1' } }));
  const result = await sendMessage({}, gmailMailbox, oauthCreds, sampleMessage, { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.provider_message_id, 'gmail-id-1');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /gmail\/v1\/users\/me\/messages\/send$/);
  assert.equal(calls[0].headers.authorization, 'Bearer access-1');
  const raw = Buffer.from(JSON.parse(calls[0].body).raw, 'base64url').toString();
  assert.match(raw, /Subject: Quick hello/);
  assert.match(raw, /List-Unsubscribe:/);
});

test('gmail sync recent: inbox + SPAM label, historyId cursor', async () => {
  const { fetchFn } = mockFetch(({ url }) => {
    if (url.endsWith('/profile')) return { json: { emailAddress: 'owner@example.com', historyId: '9999' } };
    if (url.includes('/messages?') && url.includes('labelIds=INBOX')) return { json: { messages: [{ id: 'g1' }] } };
    if (url.includes('/messages?') && url.includes('labelIds=SPAM')) return { json: { messages: [{ id: 'g2' }] } };
    if (url.includes('/messages/g1')) return { json: { id: 'g1', labelIds: ['INBOX'], internalDate: '1767261600000', raw: gmailRaw('Inbox one') } };
    if (url.includes('/messages/g2')) return { json: { id: 'g2', labelIds: ['SPAM'], internalDate: '1767265200000', raw: gmailRaw('Spam one') } };
    return { status: 404, json: { error: { message: 'not found' } } };
  });
  const result = await syncMailbox({}, gmailMailbox, oauthCreds, '', { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.cursor, '9999');
  assert.equal(result.messages.length, 2);
  const spam = result.messages.find((m) => m.is_spam);
  assert.equal(spam.provider_id, 'g2');
  assert.equal(spam.subject, 'Spam one');
  assert.equal(spam.from_email, 'sender@example.com');
});

test('gmail sync with historyId cursor uses history API', async () => {
  const { fetchFn, calls } = mockFetch(({ url }) => {
    if (url.endsWith('/profile')) return { json: { emailAddress: 'owner@example.com', historyId: '10050' } };
    if (url.includes('/history?')) {
      return { json: { history: [{ messagesAdded: [{ message: { id: 'g3' } }, { message: { id: 'g4' } }] }], historyId: '10050' } };
    }
    if (url.includes('/messages/g3')) return { json: { id: 'g3', labelIds: ['SPAM'], internalDate: '1767268800000', raw: gmailRaw('History spam') } };
    if (url.includes('/messages/g4')) return { json: { id: 'g4', labelIds: ['SENT'], internalDate: '1767268800000', raw: gmailRaw('Sent one') } };
    return { status: 404, json: {} };
  });
  const result = await syncMailbox({}, gmailMailbox, oauthCreds, '10000', { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.ok(calls.some((c) => c.url.includes('startHistoryId=10000')));
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].is_spam, true);
  assert.equal(result.cursor, '10050');
});

test('gmail rescue modifies labels', async () => {
  const { fetchFn, calls } = mockFetch(() => ({ json: { id: 'g2', labelIds: ['INBOX'] } }));
  const result = await rescueFromSpam({}, gmailMailbox, oauthCreds, { provider_id: 'g2', folder: 'SPAM' }, { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.match(calls[0].url, /\/messages\/g2\/modify$/);
  assert.deepEqual(JSON.parse(calls[0].body), { removeLabelIds: ['SPAM'], addLabelIds: ['INBOX'] });
});

test('gmail send refreshes once on 401 and returns tokens', async () => {
  let sends = 0;
  const { fetchFn, calls } = mockFetch(({ url }) => {
    if (url.includes('oauth2.googleapis.com/token')) return { json: { access_token: 'access-2', expires_in: 3600 } };
    sends++;
    if (sends === 1) return { status: 401, json: { error: { message: 'unauthorized' } } };
    return { json: { id: 'gmail-id-2' } };
  });
  const result = await sendMessage({}, gmailMailbox, oauthCreds, sampleMessage, { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.tokens.access_token, 'access-2');
  assert.ok(result.tokens.token_expiry);
  assert.equal(calls.filter((c) => c.url.includes('/messages/send')).length, 2);
  const tokenCall = calls.find((c) => c.url.includes('oauth2.googleapis.com'));
  assert.match(tokenCall.body, /grant_type=refresh_token/);
});

test('gmail expired token refreshes before send', async () => {
  const { fetchFn, calls } = mockFetch(({ url }) => {
    if (url.includes('oauth2.googleapis.com/token')) return { json: { access_token: 'fresh', expires_in: 3600 } };
    return { json: { id: 'gmail-id-3' } };
  });
  const creds = { ...oauthCreds, token_expiry: new Date(Date.now() - 1000).toISOString() };
  const result = await sendMessage({}, gmailMailbox, creds, sampleMessage, { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.tokens.access_token, 'fresh');
  assert.match(calls[0].url, /oauth2\.googleapis\.com/);
});

// ---------- Graph ----------

test('graph send: sendMail payload, x- headers only, attachment', async () => {
  const { fetchFn, calls } = mockFetch(() => ({ status: 202 }));
  const result = await sendMessage({}, graphMailbox, oauthCreds, {
    ...sampleMessage,
    html: '<p>Hi</p>',
    headers: { 'X-Warmbly-Campaign': 'camp-42', 'List-Unsubscribe': '<https://example.com/u>' },
    attachments: [{ filename: 'a.txt', content_type: 'text/plain', content_base64: 'aGVsbG8=' }],
  }, { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.match(calls[0].url, /graph\.microsoft\.com\/v1\.0\/me\/sendMail$/);
  const payload = JSON.parse(calls[0].body);
  assert.equal(payload.saveToSentItems, true);
  assert.equal(payload.message.subject, 'Quick hello');
  assert.deepEqual(payload.message.body, { contentType: 'HTML', content: '<p>Hi</p>' });
  assert.deepEqual(payload.message.toRecipients, [{ emailAddress: { address: 'friend@example.net' } }]);
  assert.deepEqual(payload.message.internetMessageHeaders, [{ name: 'X-Warmbly-Campaign', value: 'camp-42' }]);
  assert.equal(payload.message.attachments[0].contentBytes, 'aGVsbG8=');
});

function graphMessage(id, subject, folder) {
  return {
    id, subject, isDraft: false,
    from: { emailAddress: { address: 'sender@example.com', name: 'Sender' } },
    receivedDateTime: '2026-01-01T10:00:00Z',
    body: { contentType: 'html', content: `<p>Body of ${subject}</p>` },
    bodyPreview: `Body of ${subject}`,
    internetMessageId: `<${id}@example.com>`,
    internetMessageHeaders: [{ name: 'In-Reply-To', value: '<parent@example.com>' }],
    parentFolderId: folder,
  };
}

test('graph sync recent: inbox + junkemail, delta cursor established', async () => {
  const { fetchFn } = mockFetch(({ url }) => {
    if (url.includes('/mailFolders/inbox/messages/delta')) return { json: { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-next' } };
    if (url.includes('/mailFolders/junkemail/messages/delta')) return { json: { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-next' } };
    if (url.includes('/mailFolders/inbox/messages')) return { json: { value: [graphMessage('m1', 'Inbox one', 'inbox')] } };
    if (url.includes('/mailFolders/junkemail/messages')) return { json: { value: [graphMessage('m2', 'Junk one', 'junkemail')] } };
    return { status: 404, json: {} };
  });
  const result = await syncMailbox({}, graphMailbox, oauthCreds, '', { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.messages.length, 2);
  const junk = result.messages.find((m) => m.is_spam);
  assert.equal(junk.folder, 'junkemail');
  assert.equal(junk.subject, 'Junk one');
  assert.equal(junk.text, 'Body of Junk one');
  assert.equal(junk.in_reply_to, 'parent@example.com');
  const cursor = JSON.parse(result.cursor);
  assert.match(cursor.inboxDelta, /deltatoken=inbox-next/);
  assert.match(cursor.junkDelta, /deltatoken=junk-next/);
});

test('graph sync follows stored delta links', async () => {
  const cursor = JSON.stringify({
    inboxDelta: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-next',
    junkDelta: 'https://graph.microsoft.com/v1.0/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-next',
  });
  const { fetchFn, calls } = mockFetch(({ url }) => {
    if (url.includes('deltatoken=inbox-next')) {
      return { json: { value: [graphMessage('m3', 'Delta inbox', 'inbox')], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-next2' } };
    }
    if (url.includes('deltatoken=junk-next')) {
      return { json: { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/junkemail/messages/delta?$deltatoken=junk-next2' } };
    }
    return { status: 404, json: {} };
  });
  const result = await syncMailbox({}, graphMailbox, oauthCreds, cursor, { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].subject, 'Delta inbox');
  assert.match(JSON.parse(result.cursor).inboxDelta, /inbox-next2/);
  assert.equal(calls.length, 2);
});

test('graph rescue moves message to inbox', async () => {
  const { fetchFn, calls } = mockFetch(() => ({ json: { id: 'm2-new' } }));
  const result = await rescueFromSpam({}, graphMailbox, oauthCreds, { provider_id: 'm2', folder: 'junkemail' }, { fetchFn });
  assert.equal(result.ok, true, result.error);
  assert.match(calls[0].url, /\/me\/messages\/m2\/move$/);
  assert.deepEqual(JSON.parse(calls[0].body), { destinationId: 'inbox' });
});

test('testConnection gmail profile and graph /me', async () => {
  const gmail = mockFetch(() => ({ json: { emailAddress: 'owner@example.com', historyId: '1' } }));
  const g = await testConnection({}, gmailMailbox, oauthCreds, { fetchFn: gmail.fetchFn });
  assert.equal(g.ok, true);
  assert.equal(g.transport, 'gmail_api');
  assert.equal(g.profile.email, 'owner@example.com');

  const graph = mockFetch(() => ({ json: { mail: 'owner@example.com', displayName: 'Owner Name' } }));
  const m = await testConnection({}, graphMailbox, oauthCreds, { fetchFn: graph.fetchFn });
  assert.equal(m.ok, true);
  assert.equal(m.transport, 'microsoft_graph');
  assert.equal(m.profile.name, 'Owner Name');
});

// ---------- OAuth ----------

test('oauth urls carry required scopes and params', () => {
  const gmail = new URL(buildOAuthUrl('gmail', {
    client_id: 'cid', redirect_uri: 'https://app.example.com/cb', state: 'st1', login_hint: 'owner@example.com',
  }));
  assert.equal(gmail.origin + gmail.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(gmail.searchParams.get('access_type'), 'offline');
  assert.equal(gmail.searchParams.get('prompt'), 'consent');
  assert.equal(gmail.searchParams.get('state'), 'st1');
  assert.equal(gmail.searchParams.get('login_hint'), 'owner@example.com');
  const gScopes = gmail.searchParams.get('scope');
  for (const s of ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.modify']) {
    assert.ok(gScopes.split(' ').includes(s), `gmail scope ${s}`);
  }

  const ms = new URL(buildOAuthUrl('microsoft', {
    client_id: 'cid', redirect_uri: 'https://app.example.com/cb', state: 'st2',
  }));
  assert.equal(ms.origin + ms.pathname, 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
  const mScopes = ms.searchParams.get('scope');
  for (const s of ['openid', 'profile', 'email', 'offline_access', 'Mail.Send', 'Mail.ReadWrite', 'User.Read']) {
    assert.ok(mScopes.split(' ').includes(s), `microsoft scope ${s}`);
  }
});

test('exchangeOAuthCode gmail + microsoft fetch profile email', async () => {
  const gmail = mockFetch(({ url }) => {
    if (url.includes('oauth2.googleapis.com/token')) return { json: { access_token: 'ga', refresh_token: 'gr', expires_in: 3600 } };
    if (url.includes('userinfo')) return { json: { email: 'owner@example.com', name: 'Owner' } };
    return { status: 404, json: {} };
  });
  const g = await exchangeOAuthCode('gmail', {
    client_id: 'cid', client_secret: 'sec', code: 'code1', redirect_uri: 'https://app.example.com/cb',
  }, { fetchFn: gmail.fetchFn });
  assert.equal(g.ok, true, g.error);
  assert.equal(g.access_token, 'ga');
  assert.equal(g.refresh_token, 'gr');
  assert.equal(g.email, 'owner@example.com');
  assert.ok(g.token_expiry);
  assert.match(gmail.calls[0].body, /grant_type=authorization_code/);

  const ms = mockFetch(({ url }) => {
    if (url.includes('login.microsoftonline.com')) return { json: { access_token: 'ma', refresh_token: 'mr', expires_in: 3600 } };
    if (url.endsWith('/me')) return { json: { mail: 'owner@example.com', displayName: 'Owner' } };
    return { status: 404, json: {} };
  });
  const m = await exchangeOAuthCode('microsoft', {
    client_id: 'cid', client_secret: 'sec', code: 'code2', redirect_uri: 'https://app.example.com/cb',
  }, { fetchFn: ms.fetchFn });
  assert.equal(m.ok, true, m.error);
  assert.equal(m.email, 'owner@example.com');
  assert.equal(m.name, 'Owner');
});

test('refreshOAuthToken both providers', async () => {
  const gmail = mockFetch(() => ({ json: { access_token: 'ga2', expires_in: 1800 } }));
  const g = await refreshOAuthToken('gmail', oauthCreds, { fetchFn: gmail.fetchFn });
  assert.equal(g.ok, true);
  assert.equal(g.access_token, 'ga2');

  const ms = mockFetch(() => ({ json: { access_token: 'ma2', expires_in: 1800 } }));
  const m = await refreshOAuthToken('microsoft', oauthCreds, { fetchFn: ms.fetchFn });
  assert.equal(m.ok, true);
  assert.equal(m.access_token, 'ma2');
  assert.match(ms.calls[0].body, /offline_access/);
});

// ---------- simulated / dispatch ----------

test('simulated transport never touches network', async () => {
  const mailbox = { ...smtpMailbox, transport: 'simulated' };
  const opts = {
    fetchFn: async () => { throw new Error('network must not be used'); },
    connectFn: async () => { throw new Error('network must not be used'); },
  };
  const sent = await sendMessage({}, mailbox, {}, sampleMessage, opts);
  assert.deepEqual(sent, { ok: true, simulated: true, provider_message_id: 'msg-1@example.com' });
  const tested = await testConnection({}, mailbox, {}, opts);
  assert.equal(tested.ok, true);
  assert.match(tested.checks[0].detail, /simulated/);
  const synced = await syncMailbox({}, mailbox, {}, 'cursor-1', opts);
  assert.deepEqual(synced, { ok: true, messages: [], cursor: 'cursor-1' });
  const rescued = await rescueFromSpam({}, mailbox, {}, { provider_id: 'x' }, opts);
  assert.equal(rescued.ok, true);
});

test('unknown transport fails cleanly', async () => {
  const mailbox = { ...smtpMailbox, transport: 'carrier_pigeon' };
  const sent = await sendMessage({}, mailbox, {}, sampleMessage, {});
  assert.equal(sent.ok, false);
  assert.match(sent.error, /unknown transport/);
});
