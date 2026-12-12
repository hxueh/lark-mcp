// Runs lark-cli as a child process (never through a shell), one private directory per call.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { randomToken } from './store.js';

const workRoot = path.join(config.dataDir, 'work');
const downloadRoot = path.join(config.dataDir, 'downloads');
fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });
fs.mkdirSync(downloadRoot, { recursive: true, mode: 0o700 });

// Besides its working directory, lark-cli lets commands read and write files in /tmp and in
// ~/files of the account it runs as. Those places are shared by every call, so a file one
// user leaves there could be read by another. Keep this server's own temp files out of
// /tmp, refuse arguments that point there (checkSharedPaths), and stop ~/files from existing.
const tmpDir = path.join(config.dataDir, 'tmp');
fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
process.env.TMPDIR = tmpDir;

const homeFiles = path.join(os.userInfo().homedir, 'files');
try {
  if (fs.statSync(homeFiles).isDirectory()) {
    console.warn(`WARNING: ${homeFiles} exists. lark-cli lets commands use it, so every connected user could read and write files there. Remove it, or run the service as its own user (see README).`);
  }
} catch {
  // Not there: when the home is this server's own data folder, put an empty read-only file
  // in its place so nothing can create the folder later.
  if (isInside(config.dataDir, os.userInfo().homedir)) {
    fs.writeFileSync(homeFiles, '', { mode: 0o400 });
  }
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const SHARED_DIRS = ['/tmp', '/var/tmp', '/private/tmp', '/dev/shm', homeFiles];
/**
 * Throws if an argument points at a location shared between calls (see above).
 * This is a second line of defence: the systemd unit's empty read-only /tmp is the main one.
 */
export function checkSharedPaths(args) {
  for (const arg of args) {
    // A path can be the whole argument, or come after "=" (--flag=value, key=value), after "@"
    // (read a file's contents), after a short flag (-o/path), or be a file:// URL.
    const candidates = [arg, ...arg.split('=').slice(1)];
    if (/^-[A-Za-z]./.test(arg)) candidates.push(arg.slice(2));
    for (let value of candidates) {
      value = value.trim().replace(/^@/, '').replace(/^file:\/\//i, '');
      const home = value === '~' || value.startsWith('~/');
      const shared = value.startsWith('/') && SHARED_DIRS.some((d) => isInside(d, path.posix.normalize(value)));
      if (home || shared) {
        throw new Error(`"${arg}" points outside the working directory. Use a plain file name instead (e.g. report.pdf); uploaded files and output files live in the working directory.`);
      }
    }
  }
}

// lark-cli gets a PATH with nothing in it, so it can't start other programs (git, npm, …).
const emptyBin = path.join(config.dataDir, 'empty-bin');
fs.mkdirSync(emptyBin, { recursive: true, mode: 0o700 });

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
export async function runLarkCli(args, opts = {}) {
  // At most MAX_CONCURRENT lark-cli processes at once; the rest wait their turn.
  if (running < config.maxConcurrent) running++;
  else await new Promise((resolve) => waiting.push(resolve)); // the finishing call hands over its slot
  try {
    return await runOnce(args, opts);
  } finally {
    const next = waiting.shift();
    if (next) next(); else running--;
  }
}
let running = 0;
const waiting = [];

async function runOnce(args, { brand, userToken, bot = false, inputFiles = [], collectFiles = false }) {
  const app = config.brands[brand];
  const callDir = fs.mkdtempSync(path.join(workRoot, 'call-'));
  const cwd = path.join(callDir, 'files'); // lark-cli may read/write files only here (and /tmp)
  const cfg = path.join(callDir, 'cfg');   // its config/cache, kept out of reach of file flags
  fs.mkdirSync(cwd, { mode: 0o700 });
  fs.mkdirSync(path.join(cfg, 'tmp'), { recursive: true, mode: 0o700 });
  try {
    const inputs = new Set();
    for (const f of inputFiles) {
      const name = safeFileName(f.name);
      fs.writeFileSync(path.join(cwd, name), f.data);
      inputs.add(name);
    }

    const env = {
      PATH: emptyBin,
      HOME: cfg,
      LANG: process.env.LANG || 'C.UTF-8',
      LARKSUITE_CLI_CONFIG_DIR: cfg,
      LARKSUITE_CLI_DATA_DIR: path.join(cfg, 'data'),
      LARKSUITE_CLI_LOG_DIR: path.join(cfg, 'log'),
      TMPDIR: path.join(cfg, 'tmp'), // its own temp files stay private to this call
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
      const outputs = listFiles(cwd).filter((name) => !inputs.has(name));
      const total = outputs.reduce((n, name) => n + fs.statSync(path.join(cwd, name)).size, 0);
      if (total > config.maxCallBytes) {
        result.filesRefused = `The command wrote ${Math.round(total / 1048576)} MB of files; the limit is ${config.maxCallBytes / 1048576} MB.`;
      } else if (total > 0 && downloadsSize() + total > config.downloadsMaxBytes) {
        result.filesRefused = 'The server is holding too many downloaded files right now. Try again later.';
      } else {
        for (const name of outputs) result.files.push(publishDownload(path.join(cwd, name), name));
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
    // Stop the command if the files it writes grow past the per-call limit (protects the disk).
    const sizeCheck = setInterval(() => {
      try {
        if (dirSize(cwd) > config.maxCallBytes) { out.tooLarge = true; child.kill('SIGKILL'); }
      } catch { /* directory busy or gone */ }
    }, 1000);
    child.on('error', (err) => { out.stderr += `\nFailed to start lark-cli: ${err.message}`; });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearInterval(sizeCheck);
      out.exitCode = code ?? -1;
      resolve(out);
    });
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

function dirSize(dir) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(p);
    else if (e.isFile()) total += fs.statSync(p).size;
  }
  return total;
}

let downloadsCache = { at: 0, size: 0 };
function downloadsSize() {
  if (Date.now() - downloadsCache.at > 5000) downloadsCache = { at: Date.now(), size: dirSize(downloadRoot) };
  return downloadsCache.size;
}

// Move a file into the downloads area under an unguessable link that expires.
function publishDownload(src, relName) {
  const token = randomToken(24);
  const name = safeFileName(relName.split(path.sep).join('_'));
  const dir = path.join(downloadRoot, token);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.renameSync(src, path.join(dir, name));
  const size = fs.statSync(path.join(dir, name)).size;
  downloadsCache.size += size;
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
