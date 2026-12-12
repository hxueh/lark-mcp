// Runs lark-cli as a child process (never through a shell), one private directory per call.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { randomToken } from './store.js';

const workRoot = path.join(config.dataDir, 'work');
const downloadRoot = path.join(config.dataDir, 'downloads');
fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });
fs.mkdirSync(downloadRoot, { recursive: true, mode: 0o700 });

export function safeFileName(name) {
  const base = path.basename(String(name)).replace(/[^\w.\-()一-鿿 ]/g, '_');
  if (!base || base.startsWith('.')) throw new Error(`Invalid file name: ${name}`);
  return base;
}

/**
 * @param {string[]} args             lark-cli arguments
 * @param {object}   opts
 * @param {string}   opts.brand       'feishu' | 'lark'
 * @param {string}   [opts.userToken] the user's user_access_token
 * @param {boolean}  [opts.bot]       also give lark-cli the app secret (bot identity)
 * @param {{name:string,data:Buffer}[]} [opts.inputFiles] written into the working directory first
 * @param {boolean}  [opts.collectFiles] turn files lark-cli writes into download links
 */
export async function runLarkCli(args, { brand, userToken, bot = false, inputFiles = [], collectFiles = false } = {}) {
  const app = config.brands[brand];
  const callDir = fs.mkdtempSync(path.join(workRoot, 'call-'));
  const cwd = path.join(callDir, 'files'); // lark-cli may read/write files only here (and /tmp)
  const cfg = path.join(callDir, 'cfg');   // its config/cache, kept out of reach of file flags
  fs.mkdirSync(cwd, { mode: 0o700 });
  fs.mkdirSync(cfg, { mode: 0o700 });
  try {
    const inputs = new Set();
    for (const f of inputFiles) {
      const name = safeFileName(f.name);
      fs.writeFileSync(path.join(cwd, name), f.data);
      inputs.add(name);
    }

    const env = {
      PATH: process.env.PATH,
      HOME: cfg,
      LANG: process.env.LANG || 'C.UTF-8',
      LARKSUITE_CLI_CONFIG_DIR: cfg,
      LARKSUITE_CLI_DATA_DIR: path.join(cfg, 'data'),
      LARKSUITE_CLI_LOG_DIR: path.join(cfg, 'log'),
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      LARKSUITE_CLI_BRAND: brand,
      LARKSUITE_CLI_APP_ID: app.appId,
      LARKSUITE_CLI_DEFAULT_AS: userToken ? 'user' : 'bot',
    };
    if (userToken) env.LARKSUITE_CLI_USER_ACCESS_TOKEN = userToken;
    if (bot) env.LARKSUITE_CLI_APP_SECRET = app.appSecret;

    const result = await spawnCapture(config.larkCli, args, { cwd, env });

    if (collectFiles) {
      result.files = [];
      for (const name of listFiles(cwd)) {
        if (inputs.has(name)) continue;
        result.files.push(publishDownload(path.join(cwd, name), name));
      }
    }
    return result;
  } finally {
    fs.rmSync(callDir, { recursive: true, force: true });
  }
}

function spawnCapture(cmd, args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '', truncated: false, timedOut: false, exitCode: null };
    let bytes = 0;
    const collect = (key) => (chunk) => {
      if (bytes >= config.maxOutputBytes) { out.truncated = true; return; }
      const room = config.maxOutputBytes - bytes;
      if (chunk.length > room) { chunk = chunk.subarray(0, room); out.truncated = true; }
      bytes += chunk.length;
      out[key] += chunk.toString('utf8');
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    const timer = setTimeout(() => { out.timedOut = true; child.kill('SIGKILL'); }, config.commandTimeoutMs);
    child.on('error', (err) => { out.stderr += `\nFailed to start lark-cli: ${err.message}`; });
    child.on('close', (code) => { clearTimeout(timer); out.exitCode = code; resolve(out); });
  });
}

function listFiles(dir, prefix = '') {
  const found = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(prefix, e.name);
    if (e.isDirectory()) found.push(...listFiles(path.join(dir, e.name), rel));
    else if (e.isFile()) found.push(rel);
  }
  return found;
}

// Move a file into the downloads area under an unguessable link that expires.
function publishDownload(src, relName) {
  const token = randomToken(24);
  const name = safeFileName(relName.split(path.sep).join('_'));
  const dir = path.join(downloadRoot, token);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.renameSync(src, path.join(dir, name));
  const size = fs.statSync(path.join(dir, name)).size;
  return { name: relName, size, url: `${config.publicUrl}/files/${token}/${encodeURIComponent(name)}` };
}

export function resolveDownload(token, name) {
  if (!/^[\w-]{20,}$/.test(token)) return null;
  const dir = path.join(downloadRoot, token);
  let stat;
  try { stat = fs.statSync(dir); } catch { return null; }
  if (Date.now() - stat.mtimeMs > config.downloadTtlMs) return null;
  const file = path.join(dir, safeFileName(name));
  return fs.existsSync(file) ? file : null;
}

export function purgeDownloads() {
  for (const token of fs.readdirSync(downloadRoot)) {
    const dir = path.join(downloadRoot, token);
    if (Date.now() - fs.statSync(dir).mtimeMs > config.downloadTtlMs) fs.rmSync(dir, { recursive: true, force: true });
  }
  // Leftovers from a crash.
  for (const d of fs.readdirSync(workRoot)) {
    const dir = path.join(workRoot, d);
    if (Date.now() - fs.statSync(dir).mtimeMs > 3600_000) fs.rmSync(dir, { recursive: true, force: true });
  }
}
