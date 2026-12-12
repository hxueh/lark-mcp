// The MCP server and its tools. A fresh server is built per request for the signed-in user.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config } from './config.js';
import { checkSharedPaths, runLarkCli } from './larkcli.js';
import { getUser, getUserAccessToken } from './upstream.js';

// lark-cli commands that can't run on this server:
const BLOCKED = new Map([
  // they manage the CLI's own setup, which the server does
  ...['auth', 'config', 'profile', 'update', 'completion', 'doctor'].map((c) => [c, 'is managed by this server. You are already signed in.']),
  // it clones git repositories and runs npm/npx on the server: a user could run their own code here
  ['apps', 'is disabled on this server because it runs git and npm on the server.'],
  // it starts a background process that keeps running after the command ends
  ['event', 'is disabled on this server because it starts long-running background processes.'],
]);

const commandPath = (args) => {
  const p = [];
  for (const a of args) { if (a.startsWith('-')) break; p.push(a); }
  return p;
};

function flagValue(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

function checkArgs(args) {
  if (args[0] === 'lark-cli') args = args.slice(1);
  if (args.length === 0) throw new Error('Give the lark-cli arguments, e.g. ["calendar", "+agenda"]');
  // The command must come first, so flags placed before it can't hide it from the check below.
  if (args[0].startsWith('-') && !(args.length === 1 && ['--help', '-h', '--version'].includes(args[0]))) {
    throw new Error('Put the command first and its flags after it, e.g. ["calendar", "+agenda", "--dry-run"].');
  }
  if (BLOCKED.has(args[0])) throw new Error(`"${args[0]}" ${BLOCKED.get(args[0])}`);
  checkSharedPaths(args);
  const as = flagValue(args, '--as');
  if (as && as !== 'user' && !config.allowBot) throw new Error('This server only allows acting as the signed-in user (--as user).');
  return { args, bot: as === 'bot' };
}

// Commands currently running per user (across all their requests).
const inFlight = new Map();

// Risk level ("read" | "write" | "high-risk-write") of a command, from its --help. Cached.
const riskCache = new Map();
async function commandRisk(args, brand, userToken) {
  // Plain help ("<command...> --help") is always safe. Don't trust --help/--dry-run elsewhere in
  // the list: they could be the value of another flag (e.g. --text --dry-run) and not take effect.
  const path = commandPath(args);
  if (args.length === path.length + 1 && ['--help', '-h'].includes(args.at(-1))) return 'read';
  if (args[0] === 'api') return String(args[1]).toUpperCase() === 'GET' ? 'read' : 'write';
  const key = `${brand}:${path.join(' ')}`;
  if (!riskCache.has(key)) {
    const r = await runLarkCli([...path, '--help'], { brand, userToken });
    const m = /^Risk:\s*(\S+)/m.exec(r.stdout);
    if (riskCache.size > 5000) riskCache.clear(); // keys include free-form arguments; keep it bounded
    if (r.exitCode === 0) riskCache.set(key, m ? m[1] : 'unknown');
    else return 'unknown';
  }
  return riskCache.get(key);
}

const fileInput = z.array(z.object({
  name: z.string().describe('File name, e.g. "report.md". Refer to it in args by this name (relative path).'),
  text: z.string().optional().describe('File content as text.'),
  base64: z.string().optional().describe('File content as base64, for binary files.'),
})).optional().describe('Files to place in the working directory before running, for flags that take a local file path.');

function decodeFiles(files = []) {
  let total = 0;
  return files.map((f) => {
    const data = f.base64 != null ? Buffer.from(f.base64, 'base64') : Buffer.from(f.text ?? '', 'utf8');
    total += data.length;
    if (total > config.maxUploadBytes) throw new Error(`Files exceed ${config.maxUploadBytes / 1048576} MB`);
    return { name: f.name, data };
  });
}

function formatResult(r) {
  const parts = [];
  if (r.stdout.trim()) parts.push(r.stdout.trim());
  if (r.stderr.trim()) parts.push(`[stderr]\n${r.stderr.trim()}`);
  if (r.files?.length) {
    parts.push(`[files written — download links expire in ${Math.round(config.downloadTtlMs / 60000)} min]\n` +
      r.files.map((f) => `${f.name} (${f.size} bytes): ${f.url}`).join('\n'));
  }
  if (r.filesRefused) parts.push(`[files not kept] ${r.filesRefused}`);
  if (r.tooLarge) parts.push(`[stopped: the command wrote more than ${config.maxCallBytes / 1048576} MB of files]`);
  if (r.truncated) parts.push(`[output truncated at ${config.maxOutputBytes / 1024} KB — narrow the query, e.g. with --jq or paging flags]`);
  if (r.timedOut) parts.push(`[stopped after ${config.commandTimeoutMs / 1000}s]`);
  return {
    content: [{ type: 'text', text: parts.join('\n\n') || `(no output, exit code ${r.exitCode})` }],
    isError: r.exitCode !== 0,
  };
}

const ARGS_DESC = 'lark-cli arguments as a list, one item per argument, without "lark-cli". No shell: do not quote or escape. ' +
  'Example: ["im", "+messages-send", "--chat-id", "oc_xxx", "--text", "Hello there"].';

export function buildServer(userId) {
  const user = getUser(userId);
  const brandLabel = config.brands[user.brand]?.label || user.brand;

  const server = new McpServer(
    { name: 'lark-cli', version: '1.0.0' },
    {
      instructions: `Access to ${brandLabel} through lark-cli, signed in as ${user.name || user.open_id}.
Explore before acting: ["--help"] lists domains; ["<domain>", "--help"] lists commands (prefer +shortcuts);
["schema", "<service.resource.method>"] shows API parameters; ["skills", "list"] and ["skills", "read", "<name>"] give usage guides.
Use lark_read for read-only commands and lark_run for anything that changes data. Commands marked high-risk-write need --yes; add it only after the user has confirmed.
Use --jq to keep output small. Files that commands write come back as download links.`,
    },
  );

  async function run(rawArgs, files, { readOnly }) {
    if ((inFlight.get(userId) || 0) >= config.maxPerUser) {
      return { content: [{ type: 'text', text: `You already have ${config.maxPerUser} commands running. Wait for them to finish.` }], isError: true };
    }
    inFlight.set(userId, (inFlight.get(userId) || 0) + 1);
    try {
      const { args, bot } = checkArgs(rawArgs);
      const userToken = await getUserAccessToken(userId);
      if (readOnly) {
        const risk = await commandRisk(args, user.brand, userToken);
        if (risk !== 'read') {
          return { content: [{ type: 'text', text: `This command is "${risk}", not read-only. Use lark_run for it.` }], isError: true };
        }
      }
      const r = await runLarkCli(args, {
        brand: user.brand, userToken, bot, inputFiles: decodeFiles(files), collectFiles: true,
      });
      console.log(`[run] ${userId} ${commandPath(args).join(' ')} -> ${r.exitCode}`);
      return formatResult(r);
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    } finally {
      const n = inFlight.get(userId) - 1;
      if (n > 0) inFlight.set(userId, n); else inFlight.delete(userId);
    }
  }

  server.registerTool('lark_read', {
    title: `Read from ${brandLabel}`,
    description: `Run a read-only lark-cli command (messages, docs, calendar, mail, tasks, drive, wiki, sheets, base, OKR, meetings…) as the signed-in user. ` +
      `Also used for discovery: --help, schema, skills. Refuses commands that change data; use lark_run for those. ${ARGS_DESC}`,
    inputSchema: { args: z.array(z.string()).describe(ARGS_DESC), files: fileInput },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ args, files }) => run(args, files, { readOnly: true }));

  server.registerTool('lark_run', {
    title: `Change data in ${brandLabel}`,
    description: `Run any lark-cli command as the signed-in user, including ones that send messages, create, edit or delete. ` +
      `Confirm with the user before sending or deleting. high-risk-write commands also need --yes, only after the user confirms. ${ARGS_DESC}`,
    inputSchema: { args: z.array(z.string()).describe(ARGS_DESC), files: fileInput },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, ({ args, files }) => run(args, files, { readOnly: false }));

  return server;
}
