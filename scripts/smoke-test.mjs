// Starts a built executable in an empty folder and checks that it serves requests and runs lark-cli.
//
//   node scripts/smoke-test.mjs dist/lark-mcp-linux-x64
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const binary = path.resolve(process.argv[2] || '');
if (!fs.existsSync(binary)) throw new Error(`Usage: node scripts/smoke-test.mjs <executable> (not found: ${binary})`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-mcp-smoke-'));
const port = 8700 + Math.floor(Math.random() * 200);
const base = `http://127.0.0.1:${port}`;
const exe = path.join(dir, 'lark-mcp');
fs.copyFileSync(binary, exe);
fs.chmodSync(exe, 0o755);
// Settings come from a config.toml, given to the server the way systemd does (LoadCredential=).
const credentials = path.join(dir, 'credentials');
fs.mkdirSync(credentials);
fs.writeFileSync(path.join(credentials, 'config.toml'), [
  `public_url = "${base}"`, `port = ${port}`, `secret_key = "${randomBytes(32).toString('hex')}"`,
  '[feishu]', 'app_id = "cli_smoke_test"', 'app_secret = "smoke-test"', '',
].join('\n'));

let log = '';
const child = spawn(exe, [], { cwd: dir, env: { PATH: process.env.PATH, CREDENTIALS_DIRECTORY: credentials } });
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += d; });

function check(ok, what) {
  if (!ok) throw new Error(`${what}\n--- server output ---\n${log}`);
  console.log(`ok - ${what}`);
}

try {
  let home;
  for (let i = 0; i < 100 && !home; i++) {
    try { home = await fetch(`${base}/`); } catch { await new Promise((r) => setTimeout(r, 300)); }
  }
  check(home?.ok && (await home.text()).includes('is running'), 'serves the status page');
  const png = await fetch(`${base}/icon.png`);
  check(png.ok && png.headers.get('content-type') === 'image/png' && (await png.arrayBuffer()).byteLength > 1000, 'serves the built-in icon');
  check((await fetch(`${base}/mcp`, { method: 'POST' })).status === 401, '/mcp asks for sign-in');
  check(!/ExperimentalWarning/.test(log), 'prints no experimental warnings');
  const binDir = path.join(dir, 'data', 'bin');
  const cli = fs.readdirSync(binDir).find((f) => f.startsWith('lark-cli-'));
  check(cli, 'unpacks lark-cli');
  const version = execFileSync(path.join(binDir, cli), ['--version']).toString().trim();
  check(/^lark-cli version /.test(version), `runs ${version}`);
} finally {
  child.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}
