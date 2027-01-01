// Warmbly transport dispatch: real SMTP/IMAP, Gmail API, Microsoft Graph,
// and simulated. Coordinator-facing contract; see slice spec for shapes.
import { smtpSend, smtpTest } from './smtp.js';
import { imapSync, imapRescue, imapTest } from './imap.js';
import {
  gmailSend, gmailTest, gmailSync, gmailRescue,
  buildGmailOAuthUrl, exchangeGmailCode, refreshGmailToken,
} from './gmail.js';
import {
  graphSend, graphTest, graphSync, graphRescue,
  buildGraphOAuthUrl, exchangeGraphCode, refreshGraphToken,
} from './graph.js';

export { buildMime, parseMessage } from './mime.js';

function transportOf(mailbox) {
  if (mailbox?.transport) return mailbox.transport;
  const provider = String(mailbox?.provider || '').toLowerCase();
  if (provider.includes('gmail') || provider.includes('google')) return 'gmail_api';
  if (provider.includes('microsoft') || provider.includes('outlook') || provider.includes('office365')) {
    return 'microsoft_graph';
  }
  if (mailbox?.smtp_host || mailbox?.imap_host) return 'smtp_imap';
  return 'simulated';
}

function oauthProviderOf(mailbox) {
  const provider = String(mailbox?.provider || '').toLowerCase();
  if (provider.includes('gmail') || provider.includes('google')) return 'gmail';
  if (provider.includes('microsoft') || provider.includes('outlook') || provider.includes('office365')) return 'microsoft';
  return null;
}

function normalizeProvider(provider) {
  const p = String(provider || '').toLowerCase();
  if (p === 'gmail' || p === 'google') return 'gmail';
  if (p === 'microsoft' || p === 'outlook' || p === 'office365' || p === 'graph') return 'microsoft';
  return null;
}

export async function refreshOAuthToken(provider, creds, opts = {}) {
  const normalized = normalizeProvider(provider);
  if (normalized === 'gmail') return refreshGmailToken(creds, opts);
  if (normalized === 'microsoft') return refreshGraphToken(creds, opts);
  return { ok: false, error: `unknown OAuth provider: ${provider}` };
}

export function buildOAuthUrl(provider, params = {}) {
  const normalized = normalizeProvider(provider);
  if (normalized === 'gmail') return buildGmailOAuthUrl(params);
  if (normalized === 'microsoft') return buildGraphOAuthUrl(params);
  throw new Error(`unknown OAuth provider: ${provider}`);
}

export async function exchangeOAuthCode(provider, params, opts = {}) {
  const normalized = normalizeProvider(provider);
  if (normalized === 'gmail') return exchangeGmailCode(params, opts);
  if (normalized === 'microsoft') return exchangeGraphCode(params, opts);
  return { ok: false, error: `unknown OAuth provider: ${provider}` };
}

function canRefresh(mailbox, creds) {
  return Boolean(oauthProviderOf(mailbox) && creds?.refresh_token && creds?.client_id && creds?.client_secret);
}

function tokenExpired(creds) {
  if (!creds?.access_token) return true;
  const expiry = creds.token_expiry ? Date.parse(creds.token_expiry) : NaN;
  return Number.isFinite(expiry) && expiry <= Date.now() + 30000;
}

// For SMTP/IMAP XOAUTH2 mailboxes: refresh proactively when expired, and
// retry once after an auth failure. Gmail/Graph modules handle their own.
async function withOAuthRetry(mailbox, creds, opts, operation) {
  let current = creds || {};
  let tokens;
  if (current.access_token && !current.password && canRefresh(mailbox, current) && tokenExpired(current)) {
    const refreshed = await refreshOAuthToken(oauthProviderOf(mailbox), current, opts);
    if (refreshed.ok) {
      current = { ...current, access_token: refreshed.access_token, token_expiry: refreshed.token_expiry };
      tokens = { access_token: refreshed.access_token, token_expiry: refreshed.token_expiry };
    }
  }
  let result = await operation(current);
  const authFailed = result && result.ok === false
    && /auth|535|login|credentials/i.test(result.error || '');
  if (authFailed && !tokens && current.access_token && !current.password && canRefresh(mailbox, current)) {
    const refreshed = await refreshOAuthToken(oauthProviderOf(mailbox), current, opts);
    if (refreshed.ok) {
      current = { ...current, access_token: refreshed.access_token, token_expiry: refreshed.token_expiry };
      tokens = { access_token: refreshed.access_token, token_expiry: refreshed.token_expiry };
      result = await operation(current);
    }
  }
  if (tokens && result && typeof result === 'object' && !result.tokens) result = { ...result, tokens };
  return result;
}

export async function sendMessage(env, mailbox, creds, message, opts = {}) {
  const transport = transportOf(mailbox);
  try {
    switch (transport) {
      case 'simulated':
        return { ok: true, simulated: true, provider_message_id: message?.message_id };
      case 'gmail_api':
        return await gmailSend(env, mailbox, creds, message, opts);
      case 'microsoft_graph':
        return await graphSend(env, mailbox, creds, message, opts);
      case 'smtp_imap':
        return await withOAuthRetry(mailbox, creds, opts, (c) => smtpSend(env, mailbox, c, message, opts));
      default:
        return { ok: false, error: `unknown transport: ${transport}`, bounce: false };
    }
  } catch (err) {
    return { ok: false, error: err.message || String(err), bounce: false };
  }
}

export async function testConnection(env, mailbox, creds, opts = {}) {
  const transport = transportOf(mailbox);
  try {
    switch (transport) {
      case 'simulated':
        return {
          ok: true,
          transport,
          checks: [{ name: 'simulated', ok: true, detail: 'simulated transport; no network connection made' }],
          profile: { email: mailbox.email, name: mailbox.display_name || '' },
        };
      case 'gmail_api': {
        const result = await gmailTest(env, mailbox, creds, opts);
        return { transport, ...result };
      }
      case 'microsoft_graph': {
        const result = await graphTest(env, mailbox, creds, opts);
        return { transport, ...result };
      }
      case 'smtp_imap': {
        return await withOAuthRetry(mailbox, creds, opts, async (c) => {
          const smtp = await smtpTest(env, mailbox, c, opts);
          const imap = await imapTest(env, mailbox, c, opts);
          return {
            ok: smtp.ok && imap.ok,
            transport,
            checks: [...smtp.checks, ...imap.checks],
            profile: { email: mailbox.email, name: mailbox.display_name || '' },
            ...(smtp.error || imap.error ? { error: smtp.error || imap.error } : {}),
          };
        });
      }
      default:
        return {
          ok: false,
          transport,
          checks: [{ name: 'transport', ok: false, detail: `unknown transport: ${transport}` }],
          error: `unknown transport: ${transport}`,
        };
    }
  } catch (err) {
    return {
      ok: false,
      transport,
      checks: [{ name: 'transport', ok: false, detail: err.message || String(err) }],
      error: err.message || String(err),
    };
  }
}

export async function syncMailbox(env, mailbox, creds, cursor, opts = {}) {
  const transport = transportOf(mailbox);
  try {
    switch (transport) {
      case 'simulated':
        return { ok: true, messages: [], cursor: cursor || '' };
      case 'gmail_api':
        return await gmailSync(env, mailbox, creds, cursor, opts);
      case 'microsoft_graph':
        return await graphSync(env, mailbox, creds, cursor, opts);
      case 'smtp_imap':
        return await withOAuthRetry(mailbox, creds, opts, (c) => imapSync(env, mailbox, c, cursor, opts));
      default:
        return { ok: false, messages: [], cursor: cursor || '', error: `unknown transport: ${transport}` };
    }
  } catch (err) {
    return { ok: false, messages: [], cursor: cursor || '', error: err.message || String(err) };
  }
}

export async function rescueFromSpam(env, mailbox, creds, msgRef, opts = {}) {
  const transport = transportOf(mailbox);
  try {
    switch (transport) {
      case 'simulated':
        return { ok: true, simulated: true };
      case 'gmail_api':
        return await gmailRescue(env, mailbox, creds, msgRef, opts);
      case 'microsoft_graph':
        return await graphRescue(env, mailbox, creds, msgRef, opts);
      case 'smtp_imap':
        return await withOAuthRetry(mailbox, creds, opts, (c) => imapRescue(env, mailbox, c, msgRef, opts));
      default:
        return { ok: false, error: `unknown transport: ${transport}` };
    }
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}
