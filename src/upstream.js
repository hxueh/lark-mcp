// Talking to Feishu / Lark: OAuth login, token refresh, user info, and scope discovery.
import { config } from './config.js';
import { db, decrypt, encrypt, now } from './store.js';
import { NEEDED_SCOPES } from './commands.js';

export class UpstreamError extends Error {}

export function authorizeUrl(brand, { state, redirectUri, codeChallenge, scopes }) {
  const app = config.brands[brand];
  const url = new URL('/open-apis/authen/v1/authorize', app.accounts);
  url.search = new URLSearchParams({
    client_id: app.appId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: scopes.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

async function tokenRequest(brand, body) {
  const app = config.brands[brand];
  const res = await fetch(new URL('/open-apis/authen/v2/oauth/token', app.open), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ client_id: app.appId, client_secret: app.appSecret, ...body }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.code !== 0 || !json.access_token) {
    throw new UpstreamError(`${app.label} token request failed: ${json.code ?? res.status} ${json.error_description || json.error || ''}`.trim());
  }
  return json;
}

export const exchangeCode = (brand, code, redirectUri, codeVerifier) =>
  tokenRequest(brand, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier });

export async function fetchUserInfo(brand, accessToken) {
  const res = await fetch(new URL('/open-apis/authen/v1/user_info', config.brands[brand].open), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const json = await res.json().catch(() => ({}));
  if (json.code !== 0 || !json.data?.open_id) throw new UpstreamError(`Could not read user info: ${json.code} ${json.msg || ''}`);
  return json.data;
}

// The ids and emails Feishu/Lark gave for a user. Emails and user_id only come with the
// contact scopes that allow reading them.
export const userIds = (info) =>
  [info.open_id, info.union_id, info.user_id, info.email, info.enterprise_email].filter(Boolean);

// The allowed_users list that applies to a brand: its own, or else the general one. A brand no
// longer configured falls back to the general list.
const allowedUsersFor = (brand) => config.brands[brand]?.allowedUsers ?? config.allowedUsers;

// Whether allowed_users lets this person of this brand in (an empty list lets everyone in).
export function isAllowed(brand, ids) {
  const allowed = allowedUsersFor(brand);
  if (allowed.length === 0) return true;
  return ids.some((id) => allowed.includes(String(id).toLowerCase()));
}

// Save (or update) a signed-in user with fresh tokens. Returns the user id.
export function saveUser(brand, info, tokens) {
  const id = `${brand}:${info.open_id}`;
  db.prepare(`
    INSERT INTO users (id, brand, open_id, name, tenant_key, ids, access_token, access_expires_at, refresh_token, refresh_expires_at, scope, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, tenant_key=excluded.tenant_key, ids=excluded.ids,
      access_token=excluded.access_token, access_expires_at=excluded.access_expires_at,
      refresh_token=excluded.refresh_token, refresh_expires_at=excluded.refresh_expires_at,
      scope=excluded.scope, updated_at=excluded.updated_at`)
    .run(id, brand, info.open_id, info.name || null, info.tenant_key || null, JSON.stringify(userIds(info)), ...tokenColumns(tokens), now());
  return id;
}

function tokenColumns(t) {
  return [
    encrypt(t.access_token), now() + (t.expires_in || 7200),
    // No stated lifetime: treat as unknown and let Feishu/Lark decide when the refresh is tried.
    encrypt(t.refresh_token || null), t.refresh_token && t.refresh_token_expires_in ? now() + t.refresh_token_expires_in : null,
    t.scope || null,
  ];
}

export function getUser(userId) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
}

// Refresh tokens are single-use, so never run two refreshes for the same user at once.
const refreshing = new Map();

// Returns a valid Feishu/Lark user_access_token, refreshing it if needed.
// Throws UpstreamError when the user has to sign in again.
export async function getUserAccessToken(userId) {
  const user = getUser(userId);
  if (!user) throw new UpstreamError('Unknown user; sign in again');
  // Checked on every use, so taking someone off allowed_users cuts them off after a restart.
  if (!isAllowed(user.brand, user.ids ? JSON.parse(user.ids) : [user.open_id])) throw new UpstreamError('This account is not allowed on this server');
  if (user.access_expires_at > now() + 300) return decrypt(user.access_token);
  if (!user.refresh_token || (user.refresh_expires_at && user.refresh_expires_at < now() + 60)) {
    throw new UpstreamError('Feishu/Lark session expired; sign in again');
  }
  if (!refreshing.has(userId)) {
    const p = (async () => {
      const t = await tokenRequest(user.brand, { grant_type: 'refresh_token', refresh_token: decrypt(user.refresh_token) });
      db.prepare(`UPDATE users SET access_token=?, access_expires_at=?, refresh_token=?, refresh_expires_at=?, scope=?, updated_at=? WHERE id=?`)
        .run(...tokenColumns(t), now(), userId);
      return t.access_token;
    })().finally(() => refreshing.delete(userId));
    refreshing.set(userId, p);
  }
  return refreshing.get(userId);
}

// Scopes enabled on the app that apply to user tokens (same API and rules lark-cli uses).
async function fetchAppUserScopes(brand) {
  const app = config.brands[brand];
  const fail = (detail) => new UpstreamError(
    `Could not read the scopes enabled on the ${app.label} app (${detail}). Set scopes under [${brand}] in the settings file to list them yourself.`);
  const t = await fetch(new URL('/open-apis/auth/v3/tenant_access_token/internal', app.open), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: app.appId, app_secret: app.appSecret }),
  }).then((r) => r.json()).catch(() => ({}));
  if (t.code !== 0 || !t.tenant_access_token) throw fail(`app credentials rejected: ${t.code} ${t.msg || ''}`);
  const info = await fetch(new URL(`/open-apis/application/v6/applications/${encodeURIComponent(app.appId)}?lang=zh_cn`, app.open), {
    headers: { Authorization: `Bearer ${t.tenant_access_token}` },
  }).then((r) => r.json()).catch(() => ({}));
  if (info.code !== 0) throw fail(`${info.code} ${info.msg || ''}`);
  const list = info.data?.app?.scopes || [];
  const classified = list.some((s) => s.token_types?.length);
  return list.filter((s) => s.scope && (!classified || s.token_types?.includes('user'))).map((s) => s.scope);
}

const IDENTITY_SCOPES = ['contact:user.email:readonly', 'contact:user.employee_id:readonly'];

// The user scopes to ask for at login: the configured list, or everything enabled on the app.
const scopeCache = new Map();
export async function loginScopes(brand) {
  const app = config.brands[brand];
  let scopes = app.scopes;
  if (scopes.length === 0) {
    const cached = scopeCache.get(brand);
    if (cached && cached.at > Date.now() - 10 * 60 * 1000) {
      scopes = cached.scopes;
    } else {
      // Only the enabled scopes that this server's commands actually use.
      const enabled = await fetchAppUserScopes(brand);
      // With allowed_users set for this brand, also the scopes that let user info carry email and user_id, if enabled.
      const wanted = app.allowedUsers.length ? new Set([...NEEDED_SCOPES, ...IDENTITY_SCOPES]) : NEEDED_SCOPES;
      scopes = enabled.filter((sc) => wanted.has(sc));
      const missing = [...NEEDED_SCOPES].filter((sc) => !enabled.includes(sc));
      if (missing.length) console.warn(`[${brand}] Scopes not enabled on the app (the commands that need them won't work): ${missing.join(' ')}`);
      scopeCache.set(brand, { at: Date.now(), scopes });
    }
  }
  scopes = [...new Set(['offline_access', ...scopes])];
  if (scopes.length > 200) {
    console.warn(`[${brand}] ${scopes.length} scopes enabled but Feishu/Lark allows 200 per login; set scopes under [${brand}] in the settings file to choose.`);
    scopes = scopes.slice(0, 200);
  }
  return scopes;
}
