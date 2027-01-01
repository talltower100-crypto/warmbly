// Microsoft Graph transport + Microsoft OAuth. All HTTP via opts.fetchFn || fetch.

const API_BASE = 'https://graph.microsoft.com/v1.0';
const TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const AUTH_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
export const GRAPH_SCOPES = 'openid profile email offline_access Mail.Send Mail.ReadWrite User.Read';

function fetchOf(opts) {
  return opts?.fetchFn || fetch;
}

export function buildGraphOAuthUrl({ client_id, redirect_uri, state, login_hint } = {}) {
  const params = new URLSearchParams({
    client_id: client_id || '',
    redirect_uri: redirect_uri || '',
    response_type: 'code',
    response_mode: 'query',
    scope: GRAPH_SCOPES,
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
    return { ok: false, error: data.error_description || data.error || `Microsoft token request failed (${res.status})` };
  }
  return {
    ok: true,
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    token_expiry: new Date(Date.now() + (Number(data.expires_in) || 3600) * 1000).toISOString(),
  };
}

export async function refreshGraphToken(creds, opts = {}) {
  if (!creds?.refresh_token || !creds?.client_id || !creds?.client_secret) {
    return { ok: false, error: 'Microsoft refresh requires refresh_token and OAuth client credentials' };
  }
  return tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: creds.refresh_token,
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    scope: GRAPH_SCOPES,
  }, opts);
}

export async function exchangeGraphCode({ client_id, client_secret, code, redirect_uri }, opts = {}) {
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    client_id,
    client_secret,
    redirect_uri,
    scope: GRAPH_SCOPES,
  }, opts);
  if (!tokens.ok) return tokens;
  let email;
  let name;
  try {
    const res = await fetchOf(opts)(`${API_BASE}/me`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    if (res.ok) {
      const profile = await res.json();
      email = profile.mail || profile.userPrincipalName;
      name = profile.displayName;
    }
  } catch { /* profile is best-effort */ }
  return { ...tokens, email, name };
}

async function ensureFresh(creds, opts) {
  const expiry = creds?.token_expiry ? Date.parse(creds.token_expiry) : NaN;
  const expired = !creds?.access_token || (Number.isFinite(expiry) && expiry <= Date.now() + 30000);
  if (expired && creds?.refresh_token && creds?.client_id && creds?.client_secret) {
    const refreshed = await refreshGraphToken(creds, opts);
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

// Authenticated Graph call with one refresh-and-retry on 401.
// `url` may be a path under API_BASE or an absolute delta/next link.
async function graphFetch(creds, opts, url, init = {}) {
  const state = await ensureFresh(creds, opts);
  let current = state.creds;
  let tokens = state.tokens;
  const fullUrl = url.startsWith('http') ? url : `${API_BASE}${url}`;
  const doFetch = () => fetchOf(opts)(fullUrl, {
    ...init,
    headers: {
      authorization: `Bearer ${current.access_token || ''}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  let res = await doFetch();
  if (res.status === 401 && current.refresh_token && current.client_id && current.client_secret) {
    const refreshed = await refreshGraphToken(current, opts);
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
  return data?.error?.message || data?.error_description || `Microsoft Graph error (${res.status})`;
}

export async function graphSend(_env, mailbox, creds, message, opts = {}) {
  try {
    const recipients = (Array.isArray(message.to) ? message.to : [message.to])
      .flatMap((t) => String(t).split(',').map((s) => s.trim()).filter(Boolean))
      .map((t) => t.match(/<([^<>]+)>/)?.[1] || t);
    // Graph only allows x-* internetMessageHeaders; other custom headers are
    // dropped by the API, so only forward those (incl. X-Warmbly-*).
    const internetMessageHeaders = Object.entries(message.headers || {})
      .filter(([name]) => /^x-/i.test(name))
      .map(([name, value]) => ({ name, value: String(value) }));
    const from = typeof message.from === 'string' ? { email: message.from } : (message.from || {});
    const payload = {
      message: {
        subject: message.subject || '',
        body: message.html
          ? { contentType: 'HTML', content: message.html }
          : { contentType: 'Text', content: message.text || '' },
        toRecipients: recipients.map((address) => ({ emailAddress: { address } })),
        ...(from.email
          ? { from: { emailAddress: { address: from.email, ...(from.name ? { name: from.name } : {}) } } }
          : {}),
        ...(internetMessageHeaders.length ? { internetMessageHeaders } : {}),
        ...((message.attachments || []).length
          ? {
              attachments: message.attachments.map((att) => ({
                '@odata.type': '#microsoft.graph.fileAttachment',
                name: att.filename || 'attachment',
                contentType: att.content_type || 'application/octet-stream',
                contentBytes: String(att.content_base64 || '').replace(/\s+/g, ''),
              })),
            }
          : {}),
      },
      saveToSentItems: true,
    };
    const { res, tokens } = await graphFetch(creds, opts, '/me/sendMail', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const error = await errorText(res);
      const bounce = res.status === 400 && /invalid|recipient|address/i.test(error);
      return { ok: false, error, bounce, ...(tokens ? { tokens } : {}) };
    }
    // sendMail returns 202 with no id; our Message-ID is the stable reference.
    return { ok: true, provider_message_id: message.message_id || mailbox.email, ...(tokens ? { tokens } : {}) };
  } catch (err) {
    return { ok: false, error: err.message || String(err), bounce: false };
  }
}

export async function graphTest(_env, mailbox, creds, opts = {}) {
  try {
    const { res, tokens } = await graphFetch(creds, opts, '/me');
    if (!res.ok) {
      const error = await errorText(res);
      return { ok: false, checks: [{ name: 'graph_me', ok: false, detail: error }], error, ...(tokens ? { tokens } : {}) };
    }
    const profile = await res.json();
    const email = profile.mail || profile.userPrincipalName || mailbox.email;
    return {
      ok: true,
      checks: [{ name: 'graph_me', ok: true, detail: `profile ${email}` }],
      profile: { email, name: profile.displayName || mailbox.display_name || '' },
      ...(tokens ? { tokens } : {}),
    };
  } catch (err) {
    return { ok: false, checks: [{ name: 'graph_me', ok: false, detail: err.message || String(err) }], error: err.message || String(err) };
  }
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function mapGraphMessage(data, folder) {
  const headers = {};
  for (const h of data.internetMessageHeaders || []) headers[h.name.toLowerCase()] = h.value;
  const isHtml = String(data.body?.contentType || '').toLowerCase() === 'html';
  const html = isHtml ? data.body.content : undefined;
  const stripId = (v) => (v ? String(v).replace(/^<|>$/g, '') : undefined);
  return {
    provider_id: data.id,
    folder,
    from_email: data.from?.emailAddress?.address || data.sender?.emailAddress?.address || '',
    from_name: data.from?.emailAddress?.name || data.sender?.emailAddress?.name || '',
    subject: data.subject || '',
    text: isHtml ? stripHtml(html) : (data.body?.content || data.bodyPreview || ''),
    html,
    message_id: stripId(data.internetMessageId || headers['message-id']),
    in_reply_to: stripId(headers['in-reply-to']),
    headers,
    received_at: data.receivedDateTime || new Date().toISOString(),
    is_spam: folder === 'junkemail',
  };
}

const SELECT_FIELDS = 'id,subject,from,sender,receivedDateTime,body,bodyPreview,internetMessageId,internetMessageHeaders,isDraft';

function parseCursor(cursor) {
  if (!cursor) return {};
  if (String(cursor).startsWith('http')) return { inboxDelta: String(cursor) };
  try { return JSON.parse(cursor); } catch { return {}; }
}

export async function graphSync(_env, _mailbox, creds, cursor, opts = {}) {
  const cap = Math.min(Number(opts.limit) || 50, 50);
  const state = parseCursor(cursor);
  let tokens;
  try {
    const messages = [];
    const nextState = { ...state };
    const folders = [
      { folder: 'inbox', deltaKey: 'inboxDelta' },
      { folder: 'junkemail', deltaKey: 'junkDelta' },
    ];
    const perFolder = Math.max(1, Math.floor(cap / 2));

    for (const { folder, deltaKey } of folders) {
      let collected = 0;
      if (state[deltaKey]) {
        // Follow the delta link, paging via @odata.nextLink until deltaLink.
        let url = state[deltaKey];
        let guard = 0;
        while (url && collected < perFolder && guard++ < 10) {
          const { res, tokens: t } = await graphFetch(creds, opts, url);
          tokens = t || tokens;
          if (!res.ok) break;
          const data = await res.json();
          for (const item of data.value || []) {
            if (item.isDraft || item['@removed']) continue;
            if (collected >= perFolder) break;
            messages.push(mapGraphMessage(item, folder));
            collected++;
          }
          if (data['@odata.deltaLink']) {
            nextState[deltaKey] = data['@odata.deltaLink'];
            url = null;
          } else {
            url = data['@odata.nextLink'] || null;
            // Keep the original delta link if we stopped early due to cap,
            // so unfetched changes are not skipped.
            if (collected >= perFolder) url = null;
          }
        }
        continue;
      }

      // Recent listing, optionally bounded by the stored `since` watermark.
      let path = `/me/mailFolders/${folder}/messages?$top=${perFolder}`
        + `&$orderby=receivedDateTime desc&$select=${SELECT_FIELDS}`;
      if (state.since) {
        path += `&$filter=${encodeURIComponent(`receivedDateTime gt ${state.since}`)}`;
      }
      const { res, tokens: t } = await graphFetch(creds, opts, path);
      tokens = t || tokens;
      if (!res.ok) {
        if (folder === 'inbox') {
          return { ok: false, messages: [], cursor: cursor || '', error: await errorText(res), ...(tokens ? { tokens } : {}) };
        }
        continue;
      }
      const data = await res.json();
      for (const item of data.value || []) {
        if (item.isDraft) continue;
        messages.push(mapGraphMessage(item, folder));
      }
      // Establish a delta cursor for next time ($deltatoken=latest).
      const delta = await graphFetch(
        creds, opts,
        `/me/mailFolders/${folder}/messages/delta?$deltatoken=latest&$select=${SELECT_FIELDS}`,
      );
      tokens = delta.tokens || tokens;
      if (delta.res.ok) {
        const deltaData = await delta.res.json().catch(() => ({}));
        if (deltaData['@odata.deltaLink']) nextState[deltaKey] = deltaData['@odata.deltaLink'];
      }
    }

    const capped = messages.slice(0, cap);
    capped.sort((a, b) => String(a.received_at).localeCompare(String(b.received_at)));
    const latest = capped.reduce((max, m) => (m.received_at > max ? m.received_at : max), state.since || '');
    if (latest) nextState.since = latest;
    return { ok: true, messages: capped, cursor: JSON.stringify(nextState), ...(tokens ? { tokens } : {}) };
  } catch (err) {
    return { ok: false, messages: [], cursor: cursor || '', error: err.message || String(err), ...(tokens ? { tokens } : {}) };
  }
}

export async function graphRescue(_env, _mailbox, creds, msgRef, opts = {}) {
  try {
    const id = msgRef?.provider_id || msgRef?.id;
    if (!id) return { ok: false, error: 'message reference has no Graph id' };
    const { res, tokens } = await graphFetch(creds, opts, `/me/messages/${encodeURIComponent(id)}/move`, {
      method: 'POST',
      body: JSON.stringify({ destinationId: 'inbox' }),
    });
    if (!res.ok) return { ok: false, error: await errorText(res), ...(tokens ? { tokens } : {}) };
    return { ok: true, ...(tokens ? { tokens } : {}) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}
