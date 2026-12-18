// OAuth for connectors (Claude, ChatGPT). This server is the authorization server the
// connector sees; the actual sign-in is handed off to Feishu or Lark.
import { createHash } from 'node:crypto';
import express from 'express';
import { InvalidClientMetadataError, InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { config } from './config.js';
import { db, deleteGrant, findGrant, issueGrant, now, randomToken, sha256 } from './store.js';
import { UpstreamError, authorizeUrl, exchangeCode, fetchUserInfo, getUser, getUserAccessToken, isAllowed, loginScopes, saveUser, userIds } from './upstream.js';
import { consentPage, messagePage } from './pages.js';

const CALLBACK_PATH = '/oauth/callback';
export const callbackUrl = () => `${config.publicUrl}${CALLBACK_PATH}`;

// An allowed URI with "*" in it is a glob: each "*" stands for any run of characters except
// / ? # @ and \, so it stays within one part of the URI and can't add a path, query or another host.
const globs = config.allowedRedirects.filter((a) => a !== '*' && a.includes('*')).map((a) => {
  const escape = (part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${a.split('*').map(escape).join('[^/?#@\\\\]*')}$`);
});

// A redirect URI is allowed if it exactly matches an allowed URI, starts with an allowed URI
// that ends in "/" (a path prefix, e.g. ChatGPT's per-app callbacks), matches an allowed glob,
// or its host is an allowed host (exact match, no subdomains; meant for localhost, where clients
// pick their own port).
function redirectUriAllowed(uri) {
  const allowed = config.allowedRedirects;
  if (allowed.includes('*')) return true;
  if (allowed.includes(uri)) return true;
  try {
    const url = new URL(uri);
    const { hostname, protocol } = url;
    const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
    if (protocol !== 'https:' && !local) return false;
    // Compare the normalized form too, so "../" can't step outside the prefix.
    if (allowed.some((a) => a.endsWith('/') && a.includes('://') && uri.startsWith(a) && url.href.startsWith(a))) return true;
    if (globs.some((re) => re.test(uri) && re.test(url.href))) return true;
    return allowed.some((h) => !h.includes('/') && hostname === h);
  } catch { return false; }
}

// Sign-in is tied to the browser that saw the consent page, by a cookie, so a sign-in link
// can't be sent to someone else to complete.
const secureCookie = config.publicUrl.startsWith('https://');
const cookieName = (pendingId) => `lm_signin_${pendingId.slice(0, 16)}`;
function cookieValue(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
function sameBrowser(req, row, params) {
  const value = cookieValue(req, cookieName(row.id));
  return Boolean(value && params.browserHash && sha256(value) === params.browserHash);
}

const clientsStore = {
  getClient(clientId) {
    const row = db.prepare('SELECT data FROM clients WHERE client_id = ?').get(clientId);
    return row ? JSON.parse(row.data) : undefined;
  },
  registerClient(client) {
    const bad = (client.redirect_uris || []).filter((u) => !redirectUriAllowed(String(u)));
    if (bad.length) {
      throw new InvalidClientMetadataError(`Redirect URI not allowed on this server: ${bad.join(', ')} (see ALLOWED_REDIRECTS)`);
    }
    const full = { ...client, client_id: randomToken(16), client_id_issued_at: now() };
    db.prepare('INSERT INTO clients (client_id, data, created_at) VALUES (?, ?, ?)').run(full.client_id, JSON.stringify(full), now());
    return full;
  },
};

function issueTokens(clientId, userId) {
  return {
    access_token: issueGrant('access', clientId, userId, config.accessTokenTtlSec),
    token_type: 'bearer',
    expires_in: config.accessTokenTtlSec,
    refresh_token: issueGrant('refresh', clientId, userId, config.refreshTokenTtlSec),
  };
}

export const provider = {
  clientsStore,

  // Step 1: the connector sends the user here. Show who is asking and let them pick Feishu or Lark.
  async authorize(client, params, res) {
    const id = randomToken();
    const browser = randomToken();
    db.prepare('INSERT INTO pending (id, client_id, params, created_at) VALUES (?, ?, ?, ?)')
      .run(id, client.client_id, JSON.stringify({ ...params, resource: params.resource?.href, browserHash: sha256(browser) }), now());
    res.cookie(cookieName(id), browser, { httpOnly: true, sameSite: 'lax', secure: secureCookie, path: '/oauth', maxAge: 900_000 });
    res.type('html').send(consentPage({ id, client, redirectUri: params.redirectUri }));
  },

  async challengeForAuthorizationCode(client, code) {
    const grant = findGrant('code', code);
    if (!grant || grant.client_id !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    return grant.data.codeChallenge;
  },

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    const grant = findGrant('code', code);
    if (!grant || grant.client_id !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    if (redirectUri && redirectUri !== grant.data.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    deleteGrant(code); // single use
    return issueTokens(client.client_id, grant.user_id);
  },

  async exchangeRefreshToken(client, refreshToken) {
    const grant = findGrant('refresh', refreshToken);
    if (!grant || grant.client_id !== client.client_id) throw new InvalidGrantError('Invalid refresh token');
    deleteGrant(refreshToken); // rotate: single use, removed before anything else can reuse it
    // Make sure the Feishu/Lark side is still alive, so the connector re-runs sign-in if not.
    try { await getUserAccessToken(grant.user_id); } catch (e) { throw new InvalidGrantError(e.message); }
    return issueTokens(client.client_id, grant.user_id);
  },

  async verifyAccessToken(token) {
    const grant = findGrant('access', token);
    if (!grant) throw new InvalidTokenError('Invalid or expired access token');
    // A 401 here makes Claude/ChatGPT refresh or sign in again when Feishu/Lark access has lapsed.
    try { await getUserAccessToken(grant.user_id); } catch (e) {
      if (e instanceof UpstreamError) throw new InvalidTokenError(e.message);
      throw e;
    }
    return { token, clientId: grant.client_id, scopes: [], expiresAt: grant.expires_at, extra: { userId: grant.user_id } };
  },

  async revokeToken(_client, { token }) {
    deleteGrant(token);
  },
};

// Routes for steps 2 and 3 of sign-in.
export function loginRoutes() {
  const r = express.Router();

  // Step 2: the user picked a brand; send them to Feishu/Lark.
  r.get('/oauth/start', async (req, res) => {
    const { id, brand } = req.query;
    const row = db.prepare('SELECT * FROM pending WHERE id = ?').get(String(id || ''));
    if (!row || row.created_at < now() - 900) return res.status(400).type('html').send(messagePage('This sign-in link has expired. Start again from your app.'));
    if (typeof brand !== 'string' || !Object.hasOwn(config.brands, brand)) return res.status(400).type('html').send(messagePage('Unknown option.'));
    if (!sameBrowser(req, row, JSON.parse(row.params))) {
      return res.status(403).type('html').send(messagePage('Finish signing in in the same browser where you started. Start again from your app.'));
    }
    try {
      const verifier = randomToken(48);
      db.prepare('UPDATE pending SET brand = ?, upstream_verifier = ? WHERE id = ?').run(brand, verifier, row.id);
      res.redirect(authorizeUrl(brand, {
        state: row.id,
        redirectUri: callbackUrl(),
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
        scopes: await loginScopes(brand),
      }));
    } catch (e) {
      console.error('[oauth/start]', e);
      res.status(500).type('html').send(messagePage(`Could not start sign-in: ${e.message}`));
    }
  });

  // Step 3: Feishu/Lark sends the user back. Store their tokens and finish the connector's sign-in.
  r.get(CALLBACK_PATH, async (req, res) => {
    const row = db.prepare('SELECT * FROM pending WHERE id = ?').get(String(req.query.state || ''));
    if (!row || !row.brand || row.created_at < now() - 900) {
      return res.status(400).type('html').send(messagePage('This sign-in has expired. Start again from your app.'));
    }
    const params = JSON.parse(row.params);
    if (!sameBrowser(req, row, params)) {
      return res.status(403).type('html').send(messagePage('Finish signing in in the same browser where you started. Start again from your app.'));
    }
    db.prepare('DELETE FROM pending WHERE id = ?').run(row.id);
    res.clearCookie(cookieName(row.id), { path: '/oauth' });
    const back = new URL(params.redirectUri);
    if (params.state) back.searchParams.set('state', params.state);

    if (!req.query.code) {
      back.searchParams.set('error', 'access_denied');
      return res.redirect(back.href);
    }
    try {
      const tokens = await exchangeCode(row.brand, String(req.query.code), callbackUrl(), row.upstream_verifier);
      const info = await fetchUserInfo(row.brand, tokens.access_token);
      if (!isAllowed(row.brand, userIds(info))) {
        console.warn(`[login] refused ${row.brand}:${info.open_id} (${info.name || ''}): not in allowed_users. Their ids: ${userIds(info).join(' ')}`);
        return res.status(403).type('html').send(messagePage(
          `This account isn't allowed to use this server. Ask the administrator to add your ID to allowed_users: ${info.email || info.enterprise_email || info.open_id}`));
      }
      const userId = saveUser(row.brand, info, tokens);
      if (!tokens.refresh_token) {
        console.warn(`[${row.brand}] No refresh token issued for ${userId}. Enable "Refresh user_access_token" in the app's security settings and publish a version; until then users must reconnect every ~2 hours.`);
      }
      const code = issueGrant('code', row.client_id, userId, 300, {
        codeChallenge: params.codeChallenge, redirectUri: params.redirectUri,
      });
      back.searchParams.set('code', code);
      console.log(`[login] ${userId} (${getUser(userId).name || ''}) connected client ${row.client_id}`);
      res.redirect(back.href);
    } catch (e) {
      console.error('[oauth/callback]', e);
      back.searchParams.set('error', 'server_error');
      back.searchParams.set('error_description', e.message.slice(0, 200));
      res.redirect(back.href);
    }
  });

  return r;
}
