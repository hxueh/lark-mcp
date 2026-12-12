// Reads the settings file, config.toml (see config.example.toml), into the setting names config.js uses.
//
// In the file, top-level keys are settings (public_url → PUBLIC_URL) and the [feishu] and [lark] tables
// hold each app's settings ([feishu] app_id → FEISHU_APP_ID). Lists become space-separated, booleans
// "true"/"false". An environment variable of the same name wins over the file, e.g. for testing.
//
// Where the file is looked for, first match wins:
//   1. $CREDENTIALS_DIRECTORY/config.toml: systemd's private copy (LoadCredential= in the unit), so the
//      service account itself never needs to read /etc/lark-mcp.
//   2. $LARK_MCP_CONFIG: a file named on purpose, which must exist.
//   3. /etc/lark-mcp/config.toml
//   4. config.toml in the source folder, for `npm start` (not in the single-file build).
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';

export const DEFAULT_FILE = '/etc/lark-mcp/config.toml';

const TOP = ['public_url', 'secret_key', 'port', 'host', 'data_dir', 'allowed_redirects', 'allowed_users', 'allow_bot',
  'command_timeout_seconds', 'max_output_kb', 'max_upload_mb', 'max_command_files_mb', 'max_downloads_mb',
  'max_concurrent', 'max_concurrent_per_user', 'download_ttl_minutes', 'lark_cli_path'];
// allowed_users may also be set per app; it then replaces the general list for that brand.
// accounts_url and open_url are only for testing against a mock server.
const APP = ['app_id', 'app_secret', 'scopes', 'allowed_users', 'accounts_url', 'open_url'];
const BRANDS = ['feishu', 'lark'];

// How a setting is written in the file, for messages: FEISHU_APP_ID → "app_id under [feishu]".
export function fileKey(name) {
  const [first, ...rest] = name.toLowerCase().split('_');
  return BRANDS.includes(first) ? `${rest.join('_')} under [${first}]` : name.toLowerCase();
}

function findFile(sourceRoot) {
  const { CREDENTIALS_DIRECTORY, LARK_MCP_CONFIG } = process.env;
  if (CREDENTIALS_DIRECTORY && fs.existsSync(path.join(CREDENTIALS_DIRECTORY, 'config.toml'))) {
    return path.join(CREDENTIALS_DIRECTORY, 'config.toml');
  }
  if (LARK_MCP_CONFIG) return LARK_MCP_CONFIG;
  if (fs.existsSync(DEFAULT_FILE)) return DEFAULT_FILE;
  if (sourceRoot && fs.existsSync(path.join(sourceRoot, 'config.toml'))) return path.join(sourceRoot, 'config.toml');
  return null;
}

function toText(value, where) {
  if (Array.isArray(value)) return value.map((v) => toText(v, where)).join(' ');
  if (['string', 'number', 'boolean', 'bigint'].includes(typeof value)) return String(value);
  throw new Error(`${where}: expected text, a number, true/false or a list`);
}

// Returns { file, settings }: the file used (or null) and the settings, environment first.
export function loadSettings(sourceRoot) {
  const file = findFile(sourceRoot);
  const fromFile = {};
  if (file) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      throw new Error(`Can't read the settings file ${file}: ${e.code === 'EACCES' ? 'permission denied (it is readable by root only)' : e.message}`);
    }
    let data;
    try {
      data = parse(text);
    } catch (e) {
      throw new Error(`The settings file ${file} isn't valid TOML: ${e.message}`);
    }
    for (const [key, value] of Object.entries(data)) {
      if (BRANDS.includes(key)) {
        if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file}: [${key}] must be a table`);
        for (const [k, v] of Object.entries(value)) {
          if (!APP.includes(k)) {
            const hint = TOP.includes(k) ? ` (${k} isn't an app setting: move it above the first [section])` : '';
            throw new Error(`${file}: unknown setting "${k}" under [${key}]${hint}`);
          }
          fromFile[`${key}_${k}`.toUpperCase()] = toText(v, `${file}: ${k} under [${key}]`);
        }
      } else if (TOP.includes(key)) {
        fromFile[key.toUpperCase()] = toText(value, `${file}: ${key}`);
      } else {
        throw new Error(`${file}: unknown setting "${key}"`);
      }
    }
  }
  const names = [...TOP.map((k) => k.toUpperCase()), ...BRANDS.flatMap((b) => APP.map((k) => `${b}_${k}`.toUpperCase()))];
  const settings = {};
  for (const name of names) {
    const value = process.env[name] ?? fromFile[name];
    if (value !== undefined) settings[name] = value;
  }
  return { file, settings };
}
