// The two small HTML pages shown during sign-in.
import { config } from './config.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const layout = (body) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Lark / Feishu connector</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="icon" href="/icon.png" type="image/png">
<style>
  body{font:16px/1.5 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6f7;color:#1f2329;margin:0;display:grid;place-items:center;min-height:100vh}
  main{background:#fff;border-radius:12px;box-shadow:0 2px 12px #0001;padding:32px;max-width:420px;width:calc(100% - 64px)}
  h1{font-size:20px;margin:0 0 12px} p{margin:0 0 16px;color:#4e5969} code{background:#f2f3f5;padding:1px 5px;border-radius:4px}
  a.btn{display:block;text-align:center;padding:12px;border-radius:8px;background:#3370ff;color:#fff;text-decoration:none;font-weight:600;margin-top:10px}
  a.btn:hover{background:#245bdb}
</style></head><body><main>${body}</main></body></html>`;

export function consentPage({ id, client, redirectUri }) {
  const name = client.client_name || 'An app';
  let host = '';
  try { host = new URL(redirectUri).host; } catch { /* shown blank */ }
  const buttons = Object.values(config.brands)
    .map((b) => `<a class="btn" href="/oauth/start?id=${encodeURIComponent(id)}&brand=${b.brand}">Continue with ${esc(b.label)}</a>`)
    .join('');
  return layout(`<h1>Connect ${esc(name)}</h1>
<p><strong>${esc(name)}</strong> wants to use your account to read and act on your messages, docs, calendar and other data.</p>
<p>After you sign in you'll be sent back to <code>${esc(host)}</code>. Only continue if you started this from that app.</p>
${buttons}`);
}

export const messagePage = (text) => layout(`<h1>Lark / Feishu connector</h1><p>${esc(text)}</p>`);
