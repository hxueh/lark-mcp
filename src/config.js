// All settings come from environment variables (see .env.example).
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;

function required(name) {
  const v = env[name];
  if (!v) throw new Error(`Missing required setting ${name} (see .env.example)`);
  return v;
}

const list = (v) => (v || '').split(/[\s,]+/).filter(Boolean);
const bool = (v) => /^(1|true|yes|on)$/i.test(v || '');

// Endpoints for each brand. Feishu = China, Lark = international.
const BRAND_ENDPOINTS = {
  feishu: { label: 'Feishu 飞书', accounts: 'https://accounts.feishu.cn', open: 'https://open.feishu.cn' },
  lark: { label: 'Lark', accounts: 'https://accounts.larksuite.com', open: 'https://open.larksuite.com' },
};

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
    // Optional explicit scope list; otherwise every user scope enabled on the app is requested.
    scopes: list(env[`${prefix}_SCOPES`]),
  };
}
if (Object.keys(brands).length === 0) {
  throw new Error('Configure at least one app: FEISHU_APP_ID/FEISHU_APP_SECRET and/or LARK_APP_ID/LARK_APP_SECRET');
}

const publicUrl = new URL(required('PUBLIC_URL'));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(env.DATA_DIR || path.join(root, 'data'));

const secret = required('SECRET_KEY');
if (secret.length < 32) throw new Error('SECRET_KEY must be at least 32 characters (try: openssl rand -hex 32)');

export const config = {
  port: Number(env.PORT || 8787),
  host: env.HOST || '127.0.0.1',
  publicUrl: publicUrl.href.replace(/\/$/, ''),
  dataDir,
  // 32-byte key for encrypting stored Feishu/Lark tokens.
  encryptionKey: createHash('sha256').update(secret).digest(),
  brands,
  larkCli: env.LARK_CLI_PATH || path.join(root, 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli'),
  // Redirect hosts that connectors may register. Stops someone registering their own
  // client and phishing a user's Feishu/Lark login. "*" allows any host.
  allowedRedirectHosts: list(env.ALLOWED_REDIRECT_HOSTS || 'claude.ai claude.com chatgpt.com platform.openai.com localhost 127.0.0.1'),
  // Let users act as the app's bot (--as bot). Off by default: every connected user could use it.
  allowBot: bool(env.ALLOW_BOT),
  commandTimeoutMs: Number(env.COMMAND_TIMEOUT_SECONDS || 120) * 1000,
  maxOutputBytes: Number(env.MAX_OUTPUT_KB || 200) * 1024,
  maxUploadBytes: Number(env.MAX_UPLOAD_MB || 20) * 1024 * 1024,
  downloadTtlMs: Number(env.DOWNLOAD_TTL_MINUTES || 60) * 60 * 1000,
  accessTokenTtlSec: 3600,
  refreshTokenTtlSec: 90 * 24 * 3600,
};
