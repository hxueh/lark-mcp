// Builds lark-mcp as one self-contained Linux executable: Node.js, the server and lark-cli in a single file.
//
//   node scripts/build.mjs [--arch x64|arm64]     (default: this machine's)
//
// Writes dist/lark-mcp-linux-<arch> and a .sha256 file beside it. Needs network access to
// github.com (lark-cli) and, when building for another architecture, nodejs.org (its Node.js).
// Uses Node.js's single executable applications: https://nodejs.org/api/single-executable-applications.html
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { arch: { type: 'string', default: process.arch } } });
const arch = values.arch;
if (!['x64', 'arm64'].includes(arch)) throw new Error(`Unsupported --arch ${arch} (use x64 or arm64)`);
if (process.platform !== 'linux') throw new Error('Build on Linux: the executable is for Linux servers.');

const dist = path.join(root, 'dist');
const work = path.join(dist, `build-${arch}`);
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
const out = path.join(dist, `lark-mcp-linux-${arch}`);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// Download a release archive, check it against a published SHA-256, and unpack one file from it.
async function fetchVerified(url, expected, member, dest) {
  const archive = path.join(work, path.basename(url));
  const data = await download(url);
  if (sha256(data) !== expected) throw new Error(`Checksum mismatch for ${url}`);
  fs.writeFileSync(archive, data);
  const unpacked = path.join(work, 'unpack');
  fs.mkdirSync(unpacked, { recursive: true });
  run('tar', ['-xf', archive, '-C', unpacked, member]);
  fs.renameSync(path.join(unpacked, member), dest);
  fs.rmSync(unpacked, { recursive: true });
  fs.rmSync(archive);
}

// 1. The server as one CommonJS file (single executable applications run a single script).
console.log('Bundling the server…');
await build({
  entryPoints: [path.join(root, 'src/index.js')],
  outfile: path.join(work, 'app.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // Only used when not running as the single-file build (see src/runtime.js).
  define: { 'import.meta.url': 'undefined' },
  logLevel: 'warning',
});

// 2. lark-cli for the target, the same version as in package-lock.json, checked against its checksums.
const cliPkg = path.join(root, 'node_modules/@larksuite/cli');
const cliVersion = JSON.parse(fs.readFileSync(path.join(cliPkg, 'package.json'), 'utf8')).version;
const cliArchive = `lark-cli-${cliVersion}-linux-${arch === 'x64' ? 'amd64' : 'arm64'}.tar.gz`;
const cliSum = fs.readFileSync(path.join(cliPkg, 'checksums.txt'), 'utf8')
  .split('\n').map((l) => l.trim().split(/\s+/)).find(([, name]) => name === cliArchive)?.[0];
if (!cliSum) throw new Error(`No checksum for ${cliArchive} in @larksuite/cli`);
console.log(`Fetching ${cliArchive}…`);
await fetchVerified(`https://github.com/larksuite/cli/releases/download/v${cliVersion}/${cliArchive}`,
  cliSum, 'lark-cli', path.join(work, 'lark-cli'));

// 3. The Node.js binary to build on: this one, or the same version for the other architecture.
const node = path.join(work, 'node');
if (arch === process.arch) {
  fs.copyFileSync(process.execPath, node);
} else {
  const v = process.version;
  const name = `node-${v}-linux-${arch}.tar.xz`;
  console.log(`Fetching ${name}…`);
  const sums = (await download(`https://nodejs.org/dist/${v}/SHASUMS256.txt`)).toString();
  const sum = sums.split('\n').map((l) => l.trim().split(/\s+/)).find(([, n]) => n === name)?.[0];
  if (!sum) throw new Error(`No checksum for ${name}`);
  await fetchVerified(`https://nodejs.org/dist/${v}/${name}`, sum, `node-${v}-linux-${arch}/bin/node`, node);
}
fs.chmodSync(node, 0o755);

// 4. Package the script and assets, then inject them into the Node.js binary.
console.log('Building the executable…');
const seaConfig = path.join(work, 'sea-config.json');
fs.writeFileSync(seaConfig, JSON.stringify({
  main: path.join(work, 'app.cjs'),
  output: path.join(work, 'app.blob'),
  disableExperimentalSEAWarning: true,
  // Code cache and snapshots are tied to the building machine's architecture; leave them off.
  useCodeCache: false,
  useSnapshot: false,
  // Same as npm start: hide the notice that node:sqlite is experimental.
  execArgv: ['--disable-warning=ExperimentalWarning'],
  assets: {
    'lark-cli': path.join(work, 'lark-cli'),
    'icon.png': path.join(root, 'src/static/icon.png'),
    'icon.svg': path.join(root, 'src/static/icon.svg'),
  },
}, null, 2));
run(process.execPath, ['--experimental-sea-config', seaConfig]);
run(process.execPath, [path.join(root, 'node_modules/postject/dist/cli.js'), node, 'NODE_SEA_BLOB',
  path.join(work, 'app.blob'), '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2']);

fs.renameSync(node, out);
fs.rmSync(work, { recursive: true, force: true });
const sum = sha256(fs.readFileSync(out));
fs.writeFileSync(`${out}.sha256`, `${sum}  ${path.basename(out)}\n`);
console.log(`Built ${path.relative(root, out)} (${Math.round(fs.statSync(out).size / 1048576)} MB, sha256 ${sum})`);
