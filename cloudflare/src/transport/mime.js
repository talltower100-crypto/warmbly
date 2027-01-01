// MIME build/parse helpers. No network, no logging of message content.

const CRLF = '\r\n';

export function stripHeaderInjection(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  return bytesToBase64(bytes);
}

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  const clean = String(b64 ?? '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function base64ToUtf8(b64) {
  return new TextDecoder('utf-8').decode(base64ToBytes(b64));
}

export function base64UrlEncode(str) {
  return utf8ToBase64(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function wrapBase64(b64, width = 76) {
  const clean = String(b64 ?? '').replace(/\s+/g, '');
  const lines = [];
  for (let i = 0; i < clean.length; i += width) lines.push(clean.slice(i, i + width));
  return lines.join(CRLF);
}

function isAscii(str) {
  return /^[\x00-\x7F]*$/.test(str);
}

// RFC 2047 encoded-word(s), chunked so each word stays within 75 chars.
export function encodeHeaderValue(value) {
  const str = stripHeaderInjection(value);
  if (!str) return '';
  if (isAscii(str)) return str;
  const words = [];
  let current = '';
  for (const ch of str) {
    // ~30 UTF-8 bytes per word keeps base64 payload safely short.
    if (current && new TextEncoder().encode(current + ch).length > 30) {
      words.push(current);
      current = ch;
    } else {
      current += ch;
    }
  }
  if (current) words.push(current);
  return words.map((w) => `=?UTF-8?B?${utf8ToBase64(w)}?=`).join(`${CRLF} `);
}

export function decodeQuotedPrintable(str, { header = false } = {}) {
  const input = String(str ?? '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(input.slice(i + 1, i + 3))) {
      bytes.push(parseInt(input.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (header && ch === '_') {
      bytes.push(0x20);
    } else {
      const encoded = new TextEncoder().encode(ch);
      for (const b of encoded) bytes.push(b);
    }
  }
  return new Uint8Array(bytes);
}

function decodeBytes(bytes, charset) {
  const label = String(charset || 'utf-8').toLowerCase().replace(/^"|"$/g, '');
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export function decodeEncodedWords(value) {
  if (!value) return '';
  // Whitespace between adjacent encoded-words is not significant.
  const joined = String(value).replace(/(\?=)[ \t\r\n]+(=\?)/g, '$1$2');
  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset, encoding, text) => {
    try {
      const bytes = encoding.toUpperCase() === 'B'
        ? base64ToBytes(text)
        : decodeQuotedPrintable(text, { header: true });
      return decodeBytes(bytes, charset);
    } catch {
      return text;
    }
  });
}

export function parseAddress(value) {
  const raw = decodeEncodedWords(stripHeaderInjection(value));
  if (!raw) return { email: '', name: '' };
  const angle = raw.match(/^(.*?)<([^<>]+)>\s*$/);
  if (angle) {
    let name = angle[1].trim().replace(/^"|"$/g, '').replace(/\\"/g, '"').trim();
    return { email: angle[2].trim(), name };
  }
  const bare = raw.match(/[^\s<>]+@[^\s<>]+/);
  if (bare) return { email: bare[0].trim(), name: raw.replace(bare[0], '').replace(/[()"]/g, '').trim() };
  return { email: raw.trim(), name: '' };
}

export function formatAddress(addr) {
  if (!addr) return '';
  if (typeof addr === 'string') {
    const parsed = parseAddress(addr);
    return parsed.name ? formatAddress(parsed) : stripHeaderInjection(addr);
  }
  const email = stripHeaderInjection(addr.email);
  const name = stripHeaderInjection(addr.name || '');
  if (!name) return email;
  if (isAscii(name) && !/["(),:;<>@[\\\]]/.test(name)) return `${name} <${email}>`;
  if (isAscii(name)) return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" <${email}>`;
  return `${encodeHeaderValue(name)} <${email}>`;
}

function normalizeMessageId(id, fromEmail) {
  let value = stripHeaderInjection(id || '');
  if (!value) {
    const domain = (String(fromEmail || '').split('@')[1] || 'warmbly.local').replace(/[^A-Za-z0-9.-]/g, '');
    const unique = globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}.${Math.random().toString(16).slice(2)}`;
    value = `${unique}@${domain || 'warmbly.local'}`;
  }
  value = value.replace(/^<|>$/g, '');
  return `<${value}>`;
}

function boundary() {
  const rand = globalThis.crypto?.randomUUID
    ? crypto.randomUUID().replace(/-/g, '')
    : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  return `----=_Warmbly_${rand}`;
}

function filenameParams(filename) {
  const name = stripHeaderInjection(filename || 'attachment');
  if (isAscii(name)) return `filename="${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return `filename*=UTF-8''${encodeURIComponent(name)}`;
}

function textPart(contentType, content) {
  return [
    `Content-Type: ${contentType}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(utf8ToBase64(content ?? '')),
  ].join(CRLF);
}

// Body entity (headers + blank + body) for text/html, without outer headers.
function bodyEntity(message) {
  const text = message.text ?? '';
  const html = message.html;
  if (html && text) {
    const b = boundary();
    return [
      `Content-Type: multipart/alternative; boundary="${b}"`,
      '',
      `--${b}`,
      textPart('text/plain', text),
      `--${b}`,
      textPart('text/html', html),
      `--${b}--`,
      '',
    ].join(CRLF);
  }
  if (html) return textPart('text/html', html);
  return textPart('text/plain', text);
}

const RESERVED_HEADERS = new Set([
  'from', 'to', 'subject', 'date', 'message-id', 'mime-version', 'content-type',
  'content-transfer-encoding', 'in-reply-to', 'references', 'list-unsubscribe',
  'list-unsubscribe-post',
]);

export function buildMime(message) {
  const from = typeof message.from === 'string' ? parseAddress(message.from) : (message.from || {});
  const toList = Array.isArray(message.to) ? message.to : [message.to];
  const date = message.date ? new Date(message.date) : new Date();
  const dateStr = (Number.isNaN(date.getTime()) ? new Date() : date).toUTCString().replace(/GMT$/, '+0000');

  const headers = [
    `From: ${formatAddress(from)}`,
    `To: ${toList.map((t) => formatAddress(t)).join(', ')}`,
    `Subject: ${encodeHeaderValue(message.subject || '')}`,
    `Date: ${dateStr}`,
    `Message-ID: ${normalizeMessageId(message.message_id, from.email)}`,
    'MIME-Version: 1.0',
  ];
  if (message.in_reply_to) headers.push(`In-Reply-To: ${normalizeMessageId(message.in_reply_to, from.email)}`);
  const refs = Array.isArray(message.references)
    ? message.references
    : (message.references ? String(message.references).split(/\s+/) : []);
  const refIds = refs.filter(Boolean).map((r) => normalizeMessageId(r, from.email));
  if (message.in_reply_to && !refIds.includes(normalizeMessageId(message.in_reply_to, from.email))) {
    refIds.push(normalizeMessageId(message.in_reply_to, from.email));
  }
  if (refIds.length) headers.push(`References: ${refIds.join(' ')}`);
  if (message.unsubscribe_url) {
    headers.push(`List-Unsubscribe: <${stripHeaderInjection(message.unsubscribe_url)}>`);
    headers.push('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  }
  for (const [name, value] of Object.entries(message.headers || {})) {
    const cleanName = stripHeaderInjection(name).replace(/[^A-Za-z0-9-]/g, '');
    if (!cleanName || RESERVED_HEADERS.has(cleanName.toLowerCase()) || value == null) continue;
    headers.push(`${cleanName}: ${encodeHeaderValue(value)}`);
  }

  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  let entity;
  if (attachments.length) {
    const b = boundary();
    const parts = [`--${b}`, bodyEntity(message)];
    for (const att of attachments) {
      const contentType = stripHeaderInjection(att.content_type || 'application/octet-stream');
      parts.push(
        `--${b}`,
        [
          `Content-Type: ${contentType}; name="${stripHeaderInjection(att.filename || 'attachment').replace(/"/g, '')}"`,
          'Content-Transfer-Encoding: base64',
          `Content-Disposition: attachment; ${filenameParams(att.filename)}`,
          '',
          wrapBase64(att.content_base64 || ''),
        ].join(CRLF),
      );
    }
    parts.push(`--${b}--`, '');
    entity = [`Content-Type: multipart/mixed; boundary="${b}"`, '', ...parts].join(CRLF);
  } else {
    entity = bodyEntity(message);
  }

  return `${headers.join(CRLF)}${CRLF}${entity}${entity.endsWith(CRLF) ? '' : CRLF}`;
}

// ---------- Parsing ----------

function splitHeadersBody(raw) {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n');
  const idx = normalized.indexOf('\n\n');
  if (idx === -1) return { headerBlock: normalized, body: '' };
  return { headerBlock: normalized.slice(0, idx), body: normalized.slice(idx + 2) };
}

export function parseHeaders(headerBlock) {
  const headers = {};
  let current = null;
  for (const line of String(headerBlock ?? '').split('\n')) {
    if (/^[ \t]/.test(line) && current) {
      headers[current] += ` ${line.trim()}`;
      continue;
    }
    const match = line.match(/^([^:\s]+):\s?(.*)$/);
    if (!match) { current = null; continue; }
    current = match[1].toLowerCase();
    const value = match[2].trim();
    headers[current] = headers[current] ? `${headers[current]}, ${value}` : value;
  }
  return headers;
}

function parseContentType(value) {
  const parts = String(value || 'text/plain').split(';');
  const type = parts[0].trim().toLowerCase() || 'text/plain';
  const params = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let val = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
    // RFC 2231 single-segment encoding: charset'lang'value
    const rfc2231 = val.match(/^([^']*)'[^']*'(.*)$/);
    if (key.endsWith('*') && rfc2231) {
      try { val = decodeURIComponent(rfc2231[2]); } catch { val = rfc2231[2]; }
      params[key.slice(0, -1)] = val;
    } else {
      params[key] = val;
    }
  }
  return { type, params };
}

function decodeBodyBytes(body, encoding) {
  const enc = String(encoding || '7bit').toLowerCase().trim();
  if (enc === 'base64') {
    try { return base64ToBytes(body); } catch { return new TextEncoder().encode(body); }
  }
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
  return new TextEncoder().encode(body);
}

function splitMultipart(body, boundaryValue) {
  const delimiter = `--${boundaryValue}`;
  const parts = [];
  let current = null;
  for (const line of String(body).split('\n')) {
    const trimmed = line.replace(/\r$/, '');
    if (trimmed === delimiter || trimmed === `${delimiter}--`) {
      if (current !== null) parts.push(current.join('\n'));
      current = trimmed === delimiter ? [] : null;
      if (trimmed === `${delimiter}--`) break;
    } else if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null && current.length) parts.push(current.join('\n'));
  return parts;
}

function collectParts(headers, body, out) {
  const { type, params } = parseContentType(headers['content-type']);
  const disposition = String(headers['content-disposition'] || '').toLowerCase();
  if (type.startsWith('multipart/') && params.boundary) {
    for (const part of splitMultipart(body, params.boundary)) {
      const { headerBlock, body: partBody } = splitHeadersBody(part);
      collectParts(parseHeaders(headerBlock), partBody, out);
    }
    return;
  }
  if (type === 'message/rfc822') {
    const inner = parseMessage(body);
    if (inner.text && !out.text) out.text = inner.text;
    if (inner.html && !out.html) out.html = inner.html;
    return;
  }
  const bytes = decodeBodyBytes(body.replace(/\n$/, ''), headers['content-transfer-encoding']);
  const isAttachment = disposition.startsWith('attachment') ||
    (disposition.startsWith('inline') && params.name && !type.startsWith('text/'));
  if (isAttachment || (!type.startsWith('text/') && type !== 'application/octet-stream' ? false : isAttachment)) {
    const dispParams = parseContentType(headers['content-disposition']?.replace(/^[^;]+/, 'x') || '').params;
    out.attachments.push({
      filename: dispParams.filename || params.name || 'attachment',
      content_type: type,
      content_base64: bytesToBase64(bytes),
    });
    return;
  }
  if (type === 'text/html') {
    if (!out.html) out.html = decodeBytes(bytes, params.charset);
  } else if (type === 'text/plain' || type.startsWith('text/')) {
    if (!out.text) out.text = decodeBytes(bytes, params.charset);
  } else if (params.name || disposition) {
    out.attachments.push({
      filename: params.name || 'attachment',
      content_type: type,
      content_base64: bytesToBase64(bytes),
    });
  }
}

function stripMessageId(value) {
  if (!value) return undefined;
  const match = String(value).match(/<([^<>]+)>/);
  return (match ? match[1] : String(value)).trim() || undefined;
}

export function parseMessage(raw) {
  const { headerBlock, body } = splitHeadersBody(raw);
  const headers = parseHeaders(headerBlock);
  const out = { text: '', html: undefined, attachments: [] };
  collectParts(headers, body, out);
  const date = headers.date ? new Date(headers.date) : null;
  return {
    headers,
    subject: decodeEncodedWords(headers.subject || ''),
    from: parseAddress(headers.from || ''),
    to: headers.to ? parseAddress(headers.to) : { email: '', name: '' },
    text: out.text || '',
    html: out.html,
    attachments: out.attachments,
    message_id: stripMessageId(headers['message-id']),
    in_reply_to: stripMessageId(headers['in-reply-to']),
    references: headers.references
      ? [...String(headers.references).matchAll(/<([^<>]+)>/g)].map((m) => m[1])
      : [],
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined,
  };
}
