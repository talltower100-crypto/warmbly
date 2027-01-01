// Gmail API transport + Google OAuth. All HTTP via opts.fetchFn || fetch.
import { buildMime, parseMessage, base64UrlEncode, base64ToBytes } from './mime.js';

const API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GMAIL_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.modify',
].join(' ');

function fetchOf(opts) {
  return opts?.fetchFn || fetch;
}

export function buildGmailOAuthUrl({ client_id, redirect_uri, state, login_hint } = {}) {
  const params = new URLSearchParams({
    client_id: client_id || '',
    redirect_uri: redirect_uri || '',
    response_type: 'code',
    scope: GMAIL_SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });
  if (state) params.set('state', state);
  if (login_hint) params.set('login_hint', login_hint);
  return `${AUTH_URL}?${params.toString()}`;
}

async function tokenRequest(body, opts) {
  const res = await fetchOf(opts)(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    return { ok: false, error: data.error_description || data.error || `Google token request failed (${res.status})` };
  }
  return {
    ok: true,
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    token_expiry: new Date(Date.now() + (Number(data.expires_in) || 3600) * 1000).toISOString(),
  };
}

export async function refreshGmailToken(creds, opts = {}) {
  if (!creds?.refresh_token || !creds?.client_id || !creds?.client_secret) {
    return { ok: false, error: 'Gmail refresh requires refresh_token and OAuth client credentials' };
  }
  return tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: creds.refresh_token,
    client_id: creds.client_id,
    client_secret: creds.client_secret,
  }, opts);
}

export async function exchangeGmailCode({ client_id, client_secret, code, redirect_uri }, opts = {}) {
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    client_id,
    client_secret,
    redirect_uri,
  }, opts);
  if (!tokens.ok) return tokens;
  let email;
  let name;
  try {
    const res = await fetchOf(opts)('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    if (res.ok) {
      const profile = await res.json();
      email = profile.email;
      name = profile.name;
    }
  } catch { /* profile is best-effort; tokens are the critical part */ }
  if (!email) {
    try {
      const res = await fetchOf(opts)(`${API_BASE}/profile`, {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      if (res.ok) email = (await res.json()).emailAddress;
    } catch { /* ignore */ }
  }
  return { ...tokens, email, name };
}

// Returns { creds, tokens? } refreshing proactively when the token is expired.
async function ensureFresh(creds, opts) {
  const expiry = creds?.token_expiry ? Date.parse(creds.token_expiry) : NaN;
  const expired = !creds?.access_token || (Number.isFinite(expiry) && expiry <= Date.now() + 30000);
  if (expired && creds?.refresh_token && creds?.client_id && creds?.client_secret) {
    const refreshed = await refreshGmailToken(creds, opts);
    if (refreshed.ok) {
      return {
        creds: { ...creds, access_token: refreshed.access_token, token_expiry: refreshed.token_expiry },
        tokens: { access_token: refreshed.access_token, token_expiry: refreshed.token_expiry },
      };
    }
    return { creds, refreshError: refreshed.error };
  }
  return { creds };
}

// Authenticated Gmail API call with one refresh-and-retry on 401.
async function gmailFetch(creds, opts, path, init = {}) {
  const state = await ensureFresh(creds, opts);
  let current = state.creds;
  let tokens = state.tokens;
  const doFetch = () => fetchOf(opts)(`${API_BASE}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${current.access_token || ''}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  let res = await doFetch();
  if (res.status === 401 && current.refresh_token && current.client_id && current.client_secret) {
    const refreshed = await refreshGmailToken(current, opts);
    if (refreshed.ok) {
      current = { ...current, access_token: refreshed.access_token, token_expiry: refreshed.token_expiry };
      tokens = { access_token: refreshed.access_token, token_expiry: refreshed.token_expiry };
      res = await doFetch();
    }
  }
  return { res, tokens };
}

async function errorText(res) {
  const data = await res.json().catch(() => ({}));
  return data?.error?.message || data?.error_description || `Gmail API error (${res.status})`;
}

export async function gmailSend(_env, _mailbox, creds, message, opts = {}) {
  try {
    const raw = base64UrlEncode(buildMime(message));
    const { res, tokens } = await gmailFetch(creds, opts, '/messages/send', {
      method: 'POST',
      body: JSON.stringify({ raw }),
    });
    if (!res.ok) {
      const error = await errorText(res);
      const bounce = res.status === 400 && /invalid|recipient|address|not found/i.test(error);
      return { ok: false, error, bounce, ...(tokens ? { tokens } : {}) };
    }
    const data = await res.json().catch(() => ({}));
    return { ok: true, provider_message_id: data.id || message.message_id, ...(tokens ? { tokens } : {}) };
  } catch (err) {
    return { ok: false, error: err.message || String(err), bounce: false };
  }
}

export async function gmailTest(_env, mailbox, creds, opts = {}) {
  try {
    const { res, tokens } = await gmailFetch(creds, opts, '/profile');
    if (!res.ok) {
      const error = await errorText(res);
      return {
        ok: false,
        checks: [{ name: 'gmail_profile', ok: false, detail: error }],
        error,
        ...(tokens ? { tokens } : {}),
      };
    }
    const profile = await res.json();
    return {
      ok: true,
      checks: [{ name: 'gmail_profile', ok: true, detail: `profile ${profile.emailAddress || mailbox.email}` }],
      profile: { email: profile.emailAddress || mailbox.email, name: mailbox.display_name || '' },
      ...(tokens ? { tokens } : {}),
    };
  } catch (err) {
    return { ok: false, checks: [{ name: 'gmail_profile', ok: false, detail: err.message || String(err) }], error: err.message || String(err) };
  }
}

function mapGmailMessage(data, folderHint) {
  let parsed = { headers: {}, subject: '', from: { email: '', name: '' }, text: '', html: undefined };
  if (data.raw) {
    parsed = parseMessage(new TextDecoder('utf-8').decode(base64ToBytes(data.raw)));
  } else if (data.payload) {
    const headers = {};
    for (const h of data.payload.headers || []) headers[h.name.toLowerCase()] = h.value;
    parsed = { ...parsed, headers, subject: headers.subject || '' };
    const fromMatch = String(headers.from || '').match(/^(.*?)<([^<>]+)>$/);
    parsed.from = fromMatch
      ? { name: fromMatch[1].trim().replace(/^"|"$/g, ''), email: fromMatch[2].trim() }
      : { name: '', email: headers.from || '' };
    parsed.message_id = headers['message-id']?.replace(/^<|>$/g, '');
    parsed.in_reply_to = headers['in-reply-to']?.replace(/^<|>$/g, '');
    parsed.text = data.snippet || '';
  }
  const labels = data.labelIds || [];
  const isSpam = labels.includes('SPAM') || folderHint === 'SPAM';
  const folder = isSpam
    ? 'SPAM'
    : (labels.includes('INBOX') || folderHint === 'INBOX' || !labels.length ? 'INBOX' : 'OTHER');
  return {
    provider_id: data.id,
    folder,
    from_email: parsed.from.email,
    from_name: parsed.from.name,
    subject: parsed.subject,
    text: parsed.text,
    html: parsed.html,
    message_id: parsed.message_id,
    in_reply_to: parsed.in_reply_to,
    headers: parsed.headers,
    received_at: data.internalDate
      ? new Date(Number(data.internalDate)).toISOString()
      : (parsed.date || new Date().toISOString()),
    is_spam: isSpam,
  };
}

async function getMessage(creds, opts, id, folderHint) {
  const { res, tokens } = await gmailFetch(creds, opts, `/messages/${encodeURIComponent(id)}?format=raw`);
  if (!res.ok) return { message: null, tokens };
  return { message: mapGmailMessage(await res.json(), folderHint), tokens };
}

export async function gmailSync(_env, _mailbox, creds, cursor, opts = {}) {
  const cap = Math.min(Number(opts.limit) || 50, 50);
  let tokens;
  try {
    // Capture historyId first so anything arriving mid-sync is caught next time.
    let nextCursor = cursor || '';
    const profile = await gmailFetch(creds, opts, '/profile');
    tokens = profile.tokens || tokens;
    if (profile.res.ok) {
      const data = await profile.res.json();
      if (data.historyId) nextCursor = String(data.historyId);
    }

    const ids = []; // { id, folderHint }
    const seen = new Set();
    const pushId = (id, folderHint) => {
      if (id && !seen.has(id)) { seen.add(id); ids.push({ id, folderHint }); }
    };

    let usedHistory = false;
    if (cursor && /^\d+$/.test(String(cursor).trim())) {
      let pageToken = '';
      for (let page = 0; page < 5 && ids.length < cap; page++) {
        const { res, tokens: t } = await gmailFetch(
          creds, opts,
          `/history?startHistoryId=${encodeURIComponent(cursor)}&historyTypes=messageAdded&maxResults=${cap}`
            + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''),
        );
        tokens = t || tokens;
        if (!res.ok) break; // 404 = history expired; fall through to recent listing.
        usedHistory = true;
        const data = await res.json();
        for (const record of data.history || []) {
          for (const added of record.messagesAdded || []) pushId(added.message?.id);
        }
        pageToken = data.nextPageToken || '';
        if (!pageToken) break;
      }
    }

    if (!usedHistory) {
      const perFolder = Math.max(1, Math.floor(cap / 2));
      for (const label of ['INBOX', 'SPAM']) {
        const { res, tokens: t } = await gmailFetch(
          creds, opts,
          `/messages?maxResults=${perFolder}&labelIds=${label}`,
        );
        tokens = t || tokens;
        if (!res.ok) {
          if (label === 'INBOX') return { ok: false, messages: [], cursor: cursor || '', error: await errorText(res), ...(tokens ? { tokens } : {}) };
          continue;
        }
        const data = await res.json();
        for (const m of data.messages || []) pushId(m.id, label);
      }
    }

    const messages = [];
    for (const { id, folderHint } of ids.slice(0, cap)) {
      const { message, tokens: t } = await getMessage(creds, opts, id, folderHint);
      tokens = t || tokens;
      if (!message) continue;
      // History feed includes sent/other labels; keep inbox + spam only.
      if (usedHistory && !folderHint && message.folder !== 'INBOX' && message.folder !== 'SPAM') continue;
      messages.push(message);
    }
    messages.sort((a, b) => String(a.received_at).localeCompare(String(b.received_at)));
    return { ok: true, messages, cursor: nextCursor, ...(tokens ? { tokens } : {}) };
  } catch (err) {
    return { ok: false, messages: [], cursor: cursor || '', error: err.message || String(err), ...(tokens ? { tokens } : {}) };
  }
}

export async function gmailRescue(_env, _mailbox, creds, msgRef, opts = {}) {
  try {
    const id = msgRef?.provider_id || msgRef?.id;
    if (!id) return { ok: false, error: 'message reference has no Gmail id' };
    const { res, tokens } = await gmailFetch(creds, opts, `/messages/${encodeURIComponent(id)}/modify`, {
      method: 'POST',
      body: JSON.stringify({ removeLabelIds: ['SPAM'], addLabelIds: ['INBOX'] }),
    });
    if (!res.ok) return { ok: false, error: await errorText(res), ...(tokens ? { tokens } : {}) };
    return { ok: true, ...(tokens ? { tokens } : {}) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}
