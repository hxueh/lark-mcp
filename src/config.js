// All settings, from the settings file (see src/settings.js and config.example.toml).
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractLarkCli, isSea } from './runtime.js';
import { DEFAULT_FILE, fileKey, loadSettings } from './settings.js';

// The single-file build lives on its own: data defaults to the folder it is in.
const root = isSea ? path.dirname(process.execPath) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { file, settings: env } = loadSettings(isSea ? null : root);
const where = file || DEFAULT_FILE;

function required(name) {
  const v = env[name];
  if (!v) throw new Error(`Missing required setting ${fileKey(name)} in ${where} (see config.example.toml)`);
  return v;
}

const list = (v) => (v || '').split(/[\s,]+/).filter(Boolean);
const bool = (v) => /^(1|true|yes|on)$/i.test(v || '');

// allowed_redirects entries: "/pattern/" is a regular expression, which may itself contain commas
// (e.g. \d{1,5}), so only other entries are split on commas. Patterns must match the whole URI.
const isPattern = (e) => e.length > 2 && e.startsWith('/') && e.endsWith('/');
function redirectList(v) {
  const entries = (v || '').split(/\s+/).flatMap((e) => (isPattern(e) ? [e] : e.split(','))).filter(Boolean);
  const patterns = [];
  for (const e of entries.filter(isPattern)) {
    try {
      patterns.push(new RegExp(`^(?:${e.slice(1, -1)})$`, 'u'));
    } catch (err) {
      throw new Error(`Invalid regular expression in allowed_redirects in ${where}: ${e} (${err.message})`);
    }
  }
  return { allowedRedirects: entries.filter((e) => !isPattern(e)), allowedRedirectPatterns: patterns };
}

// Endpoints for each brand. Feishu = China, Lark = international.
const BRAND_ENDPOINTS = {
  feishu: { label: 'Feishu 飞书', accounts: 'https://accounts.feishu.cn', open: 'https://open.feishu.cn' },
  lark: { label: 'Lark', accounts: 'https://accounts.larksuite.com', open: 'https://open.larksuite.com' },
};

// Who may sign in: open_id, union_id, user_id or email of each person. Empty: anyone who can sign
// in to the app. Compared without regard to case.
const users = (v) => list(v).map((u) => u.toLowerCase());
const allowedUsers = users(env.ALLOWED_USERS);

const brands = {};
for (const [brand, ep] of Object.entries(BRAND_ENDPOINTS)) {
  const prefix = brand.toUpperCase();
  const appId = env[`${prefix}_APP_ID`];
  if (!appId) continue;
  brands[brand] = {
    brand,
    ...ep,
    // Only for testing against a mock server; lark-cli itself always uses the official domains.
    accounts: env[`${prefix}_ACCOUNTS_URL`] || ep.accounts,
    open: env[`${prefix}_OPEN_URL`] || ep.open,
    appId,
    appSecret: required(`${prefix}_APP_SECRET`),
    // Optional explicit scope list; otherwise the needed scopes that are enabled on the app are requested.
    scopes: list(env[`${prefix}_SCOPES`]),
    // allowed_users under the brand's section replaces the general list for this brand, since an
    // open_id only means something to one app. An empty list counts as not set, so it can't open a
    // brand to everyone while the general list restricts it.
    allowedUsers: users(env[`${prefix}_ALLOWED_USERS`]).length ? users(env[`${prefix}_ALLOWED_USERS`]) : allowedUsers,
  };
}
if (Object.keys(brands).length === 0) {
  throw new Error(`Configure at least one app in ${where}: app_id and app_secret under [feishu] and/or [lark]`);
}

const publicUrl = new URL(required('PUBLIC_URL'));
const dataDir = path.resolve(env.DATA_DIR || path.join(root, 'data'));

const secret = required('SECRET_KEY');
if (secret.length < 32) throw new Error('secret_key must be at least 32 characters (try: openssl rand -hex 32)');

export const config = {
  port: Number(env.PORT || 8787),
  host: env.HOST || '127.0.0.1',
  publicUrl: publicUrl.href.replace(/\/$/, ''),
  dataDir,
  // 32-byte key for encrypting stored Feishu/Lark tokens.
  encryptionKey: createHash('sha256').update(secret).digest(),
  brands,
  larkCli: env.LARK_CLI_PATH ||
    (isSea ? extractLarkCli(dataDir) : path.join(root, 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli')),
  // Redirect URIs that connectors may register: full URIs (exact match), URIs ending in "/"
  // (path prefix), hosts (exact match, any path/port; meant for localhost) or "/regex/" (must match
  // the whole URI). Stops someone registering their own client to phish a user's Feishu/Lark
  // sign-in. "*" allows anything. Sets allowedRedirects (plain entries) and allowedRedirectPatterns.
  ...redirectList(env.ALLOWED_REDIRECTS || [
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://chatgpt.com/connector/oauth/', // ChatGPT's per-app callbacks: .../connector/oauth/{callback_id}
    'https://platform.openai.com/apps-manage/oauth',
    'localhost', '127.0.0.1', '[::1]',
  ].join(' ')),
  // The general allowed_users list, for brands without their own (see brands[...].allowedUsers).
  allowedUsers,
  // Let users act as the app's bot (--as bot). Off by default: every connected user could use it.
  allowBot: bool(env.ALLOW_BOT),
  maxConcurrent: Number(env.MAX_CONCURRENT || 8),      // lark-cli processes at once, server-wide
  maxPerUser: Number(env.MAX_CONCURRENT_PER_USER || 3),  // commands at once for one person
  commandTimeoutMs: Number(env.COMMAND_TIMEOUT_SECONDS || 120) * 1000,
  maxOutputBytes: Number(env.MAX_OUTPUT_KB || 200) * 1024,
  maxUploadBytes: Number(env.MAX_UPLOAD_MB || 10) * 1024 * 1024,
  // Disk limits: files one command may write, and all download links held at once.
  maxCallBytes: Number(env.MAX_COMMAND_FILES_MB || 500) * 1024 * 1024,
  downloadsMaxBytes: Number(env.MAX_DOWNLOADS_MB || 2000) * 1024 * 1024,
  downloadTtlMs: Number(env.DOWNLOAD_TTL_MINUTES || 60) * 60 * 1000,
  accessTokenTtlSec: 3600,
  refreshTokenTtlSec: 90 * 24 * 3600,
};
