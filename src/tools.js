// The MCP server and its tools. A fresh server is built per request for the signed-in user.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config } from './config.js';
import { COMMANDS, commandList } from './commands.js';
import { checkSharedPaths, runLarkCli } from './larkcli.js';
import { getUser, getUserAccessToken } from './upstream.js';

const namesFor = (access) => [...COMMANDS].filter(([, c]) => !access || c.access === access).map(([name]) => name);
const READ = namesFor('read');
const WRITE = namesFor('write');
const DELETE = namesFor('delete');
const ALL = [...READ, ...WRITE, ...DELETE];

function flagValue(flags, name) {
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === name) return flags[i + 1];
    if (flags[i].startsWith(`${name}=`)) return flags[i].slice(name.length + 1);
  }
  return undefined;
}

// Turn a tool call into lark-cli arguments, refusing anything not on the list.
function buildArgs(command, flags, allowed) {
  if (!allowed.includes(command)) throw new Error(`"${command}" isn't available here.`);
  // Only flags may follow the command; a bare word could otherwise reach a different command.
  if (flags.length && !flags[0].startsWith('-')) {
    throw new Error(`Flags must start with "-" (got "${flags[0]}"). Use lark_help to see this command's flags.`);
  }
  checkSharedPaths(flags);
  const as = flagValue(flags, '--as');
  if (as && as !== 'user' && !config.allowBot) throw new Error('This server only allows acting as the signed-in user (--as user).');
  return { args: [...command.split(' '), ...flags], bot: as === 'bot' };
}

// lark-cli refuses high-risk commands without --yes. lark_delete is that confirmation (the client asks
// the user to approve the call), so it replaces any --yes the model passed with a plain one.
function withYes(flags) {
  return [...flags.filter((f) => f !== '--yes' && !f.startsWith('--yes=')), '--yes'];
}

// Commands currently running per user (across all their requests).
const inFlight = new Map();

const fileInput = z.array(z.object({
  name: z.string().describe('File name, e.g. "report.md". Refer to it in flags by this name (relative path).'),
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

const error = (text) => ({ content: [{ type: 'text', text }], isError: true });

const FLAGS_DESC = 'The command\'s flags, one item per argument, e.g. ["--chat-id", "oc_xxx", "--text", "Hello there"]. ' +
  'No shell: do not quote or escape. Use lark_help to see a command\'s flags.';

export function buildServer(userId) {
  const user = getUser(userId);
  const brandLabel = config.brands[user.brand]?.label || user.brand;

  const server = new McpServer(
    {
      name: 'lark',
      title: `${brandLabel}`,
      version: '1.0.0',
      // Shown by clients that support MCP server icons.
      icons: [
        { src: `${config.publicUrl}/icon.png`, mimeType: 'image/png', sizes: ['256x256'] },
        { src: `${config.publicUrl}/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
      ],
    },
    {
      instructions: `Access to ${brandLabel}, signed in as ${user.name || user.open_id}.
Use lark_read to look things up, lark_run to create, change or send,${DELETE.length ? ' lark_delete to delete,' : ''} and lark_help to see a command's flags.
Before sending a message or email, or changing someone else's data, confirm with the user.${DELETE.length ? `
Before deleting, look the item up, tell the user exactly what will be deleted, and wait for them to say yes.` : ''}
Use --jq to keep output small.
Files that commands write come back as download links.`,
    },
  );

  async function run(command, flags, files, allowed) {
    if ((inFlight.get(userId) || 0) >= config.maxPerUser) {
      return error(`You already have ${config.maxPerUser} commands running. Wait for them to finish.`);
    }
    inFlight.set(userId, (inFlight.get(userId) || 0) + 1);
    try {
      const { args, bot } = buildArgs(command, flags, allowed);
      const userToken = await getUserAccessToken(userId);
      const r = await runLarkCli(args, {
        brand: user.brand, userToken, bot, inputFiles: decodeFiles(files), collectFiles: true,
      });
      console.log(`[run] ${userId} ${command} -> ${r.exitCode}`);
      return formatResult(r);
    } catch (e) {
      return error(e.message);
    } finally {
      const n = inFlight.get(userId) - 1;
      if (n > 0) inFlight.set(userId, n); else inFlight.delete(userId);
    }
  }

  server.registerTool('lark_read', {
    title: `Look things up in ${brandLabel}`,
    description: `Read from ${brandLabel} as the signed-in user. Changes nothing. Commands:\n${commandList('read')}`,
    inputSchema: {
      command: z.enum(READ).describe('Which command to run.'),
      flags: z.array(z.string()).default([]).describe(FLAGS_DESC),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ command, flags }) => run(command, flags, [], READ));

  server.registerTool('lark_run', {
    title: `Create, change or send in ${brandLabel}`,
    description: `Create, change or send things in ${brandLabel} as the signed-in user. ` +
      `Confirm with the user before sending messages or emails, or changing shared data. Commands:\n${commandList('write')}`,
    inputSchema: {
      command: z.enum(WRITE).describe('Which command to run.'),
      flags: z.array(z.string()).default([]).describe(FLAGS_DESC),
      files: fileInput,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, ({ command, flags, files }) => run(command, flags, files, WRITE));

  // Offered only if commands.js has delete commands (remove them to turn deleting off).
  if (DELETE.length) server.registerTool('lark_delete', {
    title: `Delete in ${brandLabel}`,
    description: `Delete things in ${brandLabel} as the signed-in user. Some deletions can't be undone. ` +
      'Only call this after the user has confirmed exactly what to delete: look it up first and name it to them. ' +
      `Don't pass --yes; this tool confirms to lark-cli for you. Commands:\n${commandList('delete')}`,
    inputSchema: {
      command: z.enum(DELETE).describe('Which command to run.'),
      flags: z.array(z.string()).default([]).describe(FLAGS_DESC),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, ({ command, flags }) => run(command, withYes(flags), [], DELETE));

  server.registerTool('lark_help', {
    title: 'Show a command\'s flags',
    description: 'Show how to use one of the commands available in lark_read, lark_run or lark_delete: its flags and examples.',
    inputSchema: { command: z.enum(ALL).describe('The command to explain.') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ command }) => run(command, ['--help'], [], ALL));

  return server;
}
