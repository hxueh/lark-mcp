// Whether this is the single-file build (a Node.js single executable application, see scripts/build.mjs),
// and access to the files built into it: lark-cli and the icons.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sea from 'node:sea';

export const isSea = sea.isSea();

// A file built into the executable, as a Buffer.
export const asset = (name) => Buffer.from(sea.getAsset(name));

// The single-file build carries lark-cli inside it. Write it out once into <dataDir>/bin (keyed by its
// hash, so a new build brings its own copy) and return its path. Older copies are removed.
export function extractLarkCli(dataDir) {
  const data = asset('lark-cli');
  const name = `lark-cli-${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
  const dir = path.join(dataDir, 'bin');
  const file = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o500 });
    fs.renameSync(tmp, file);
  }
  for (const old of fs.readdirSync(dir)) {
    if (old !== name && old.startsWith('lark-cli-')) fs.rmSync(path.join(dir, old), { force: true });
  }
  return file;
}
