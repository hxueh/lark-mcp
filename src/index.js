// Entry point: HTTP server with OAuth endpoints, the /mcp endpoint, and file downloads.
import express from 'express';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config } from './config.js';
import { cleanupExpired } from './store.js';
import { provider, loginRoutes, callbackUrl } from './oauth.js';
import { buildServer } from './tools.js';
import { purgeDownloads, resolveDownload } from './larkcli.js';
import { asset, isSea } from './runtime.js';

const mcpUrl = new URL(`${config.publicUrl}/mcp`);
const app = express();
app.set('trust proxy', 1); // behind Caddy/nginx
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
  });
  next();
});

app.use(mcpAuthRouter({
  provider,
  issuerUrl: new URL(config.publicUrl),
  resourceServerUrl: mcpUrl,
  resourceName: 'Lark / Feishu (lark-cli)',
  // Registered connectors keep working as long as their sign-in does.
  clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
}));
app.use(loginRoutes());

const auth = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

// Limit how many requests one person can have open at once, before their body is read, so
// large requests can't pile up in memory.
const openRequests = new Map();
function perUserLimit(req, res, next) {
  const user = req.auth.extra.userId;
  const n = openRequests.get(user) || 0;
  if (n >= config.maxPerUser + 2) {
    return res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests at once' }, id: null });
  }
  openRequests.set(user, n + 1);
  res.on('close', () => {
    const left = openRequests.get(user) - 1;
    if (left > 0) openRequests.set(user, left); else openRequests.delete(user);
  });
  next();
}

// Stateless MCP: every request gets its own server bound to the signed-in user.
app.post('/mcp', auth, perUserLimit, express.json({ limit: `${Math.ceil(config.maxUploadBytes * 1.4 / 1048576) + 1}mb` }), async (req, res) => {
  const server = buildServer(req.auth.extra.userId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[mcp]', e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});
const notAllowed = (_req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
app.get('/mcp', notAllowed);
app.delete('/mcp', notAllowed);

// Files written by lark-cli (exports, downloads). Links are unguessable and expire.
app.get('/files/:token/:name', (req, res) => {
  const file = resolveDownload(req.params.token, req.params.name);
  if (!file) return res.status(404).send('Not found or expired');
  res.download(file);
});

// Connector icon: Claude and browsers pick it up from serverInfo.icons or the favicon.
// In the single-file build the icons are built into the executable.
const icon = (name, type) => {
  if (isSea) {
    const data = asset(name);
    return (_req, res) => res.type(type).set('Cache-Control', 'public, max-age=604800').send(data);
  }
  const root = new URL('./static/', import.meta.url).pathname;
  return (_req, res) => res.type(type).sendFile(name, { root, maxAge: '7d' });
};
app.get('/icon.svg', icon('icon.svg', 'svg'));
app.get(['/icon.png', '/favicon.ico', '/apple-touch-icon.png'], icon('icon.png', 'png'));

app.get('/', (_req, res) => {
  res.type('text').send(`Lark / Feishu MCP server is running.\nConnector URL: ${mcpUrl.href}\nBrands: ${Object.keys(config.brands).join(', ')}\n`);
});

setInterval(() => { try { cleanupExpired(); purgeDownloads(); } catch (e) { console.error('[cleanup]', e); } }, 10 * 60 * 1000).unref();

app.listen(config.port, config.host, () => {
  console.log(`Listening on ${config.host}:${config.port}`);
  console.log(`Connector URL:      ${mcpUrl.href}`);
  console.log(`OAuth redirect URL: ${callbackUrl()}  (add this in each app's Security Settings)`);
});
