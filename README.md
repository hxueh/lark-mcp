# lark-mcp

A remote MCP server that gives Claude and ChatGPT custom connectors full access to **Feishu (飞书)** and **Lark** through the official [lark-cli](https://github.com/larksuite/cli).

- **Everything lark-cli can do**: messages, docs, calendar, mail, tasks, drive, wiki, sheets, base, OKR, meetings, approval, plus any of the 2,500+ Open Platform APIs.
- **Each person signs in with their own account.** The connector uses standard MCP OAuth, and the server passes sign-in through to Feishu or Lark. Every command runs as that person, with their permissions.
- **Feishu and Lark both work from one connector URL.** Users pick which one to sign in with.
- **Simple to run**: a Node app with a SQLite file. No Docker and no external database.

## How it works

```
Claude / ChatGPT ──MCP + OAuth──▶ Caddy (HTTPS) ──▶ lark-mcp (Node) ──runs──▶ lark-cli ──▶ Feishu / Lark APIs
```

When someone adds the connector, they see a page showing which app is asking. They choose **Feishu** or **Lark** and sign in there. The server stores their Feishu/Lark tokens encrypted and refreshes them automatically.

Each tool call runs `lark-cli` as a separate process. The process gets that user's token and its own empty working directory, and lark-cli can't read files outside that directory.

The model gets two tools:

| Tool | What it does |
|---|---|
| `lark_read` | Runs read-only commands, including `--help`, `schema` and `skills read` for discovery. It refuses any command that lark-cli marks as `write`. Clients can safely auto-approve it. |
| `lark_run` | Runs any command, including sending, editing and deleting. Commands lark-cli marks `high-risk-write` also need `--yes`, which the model is told to add only after the user confirms. |

Both tools take lark-cli arguments as a list, e.g. `["calendar", "+agenda"]`. They can also take `files` to upload; the model refers to them by name, e.g. `--file report.pdf`. Files a command writes, such as exports and downloads, come back as download links that expire.

The server blocks commands that manage lark-cli's own setup: `auth`, `config`, `profile`, `update`, `doctor` and `completion`.

---

## Setup

You need:
- A Linux server with a public IP.
- A domain or subdomain pointing at it, e.g. `mcp.example.com`.
- Node.js **22.13 or newer**.
- A self-built app on Feishu, on Lark, or on both.

### 1. Create the app(s)

Do this in the [Feishu developer console](https://open.feishu.cn/app) and/or the [Lark developer console](https://open.larksuite.com/app):

1. **Create a custom app** (企业自建应用 / Custom App). Copy its **App ID** and **App Secret**.
2. **Security Settings** (安全设置):
   - Add the redirect URL `https://mcp.example.com/oauth/callback`.
   - Make sure **Refresh user_access_token** (刷新 user_access_token) is on.
3. **Permissions & Scopes** (权限管理): enable the user-identity scopes you want to allow, e.g. calendar, IM, docs, drive, mail, task. Also enable **`offline_access`**, so users stay signed in.
4. **Publish a version** of the app (版本管理与发布) and get it approved in your organization. Permission and security changes only take effect after you publish.

At sign-in, the server requests every user scope the app has enabled. If it can't read the app's scope list, the error message says so. In that case, list the scopes yourself in `FEISHU_SCOPES` / `LARK_SCOPES`.

> **Who can sign in:** a custom app only accepts users from the organization that created it. To let people from other organizations connect, you need a marketplace app (商店应用 / store app), which Feishu/Lark must review.

### 2. Install the server

```bash
sudo useradd --system --home /var/lib/lark-mcp --shell /usr/sbin/nologin lark-mcp
sudo git clone <this repo> /opt/lark-mcp      # or copy the folder there
cd /opt/lark-mcp
sudo npm ci --omit=dev                        # also downloads the lark-cli binary
sudo cp .env.example .env
sudo nano .env                                # fill in PUBLIC_URL, SECRET_KEY, app IDs and secrets
sudo chown root:lark-mcp .env && sudo chmod 640 .env
```

Generate `SECRET_KEY` with `openssl rand -hex 32`.

### 3. Run it with systemd

```bash
sudo cp deploy/lark-mcp.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now lark-mcp
journalctl -u lark-mcp -f                     # logs
```

`node` must be at a system path such as `/usr/bin/node` (e.g. installed from NodeSource), not inside a home directory (nvm), because the service can't see home directories.

### 4. HTTPS with Caddy

Install [Caddy](https://caddyserver.com/docs/install), then:

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile   # edit the domain first
sudo systemctl reload caddy
```

If you already use nginx, proxy your domain to `http://127.0.0.1:8787` and set `client_max_body_size 32m;`. The nginx default of 1 MB would block file uploads.

Check that it works: `https://mcp.example.com/` should say the server is running.

### 5. Add the connector

- **Claude**: Settings → Connectors → *Add custom connector* → URL `https://mcp.example.com/mcp`.
- **ChatGPT**: Settings → Apps & Connectors → Advanced → turn on developer mode → *Create* → URL `https://mcp.example.com/mcp`, authentication *OAuth*.

Then connect, choose Feishu or Lark, and sign in.

---

## Settings

All settings go in `.env`; see `.env.example`.

| Setting | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | (required) | This server's public HTTPS address |
| `SECRET_KEY` | (required) | Encrypts stored tokens. Changing it signs everyone out. |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | | Enables Feishu |
| `LARK_APP_ID` / `LARK_APP_SECRET` | | Enables Lark |
| `FEISHU_SCOPES` / `LARK_SCOPES` | all enabled user scopes | Scopes requested at sign-in |
| `ALLOWED_REDIRECT_HOSTS` | Claude, ChatGPT, localhost | Which apps may register as connectors. This stops others using your server to phish sign-ins. `*` allows any. |
| `ALLOW_BOT` | `false` | Lets users run commands as the app's bot (`--as bot`). Any connected user could then act as the bot. |
| `COMMAND_TIMEOUT_SECONDS` | `120` | Per-command time limit |
| `MAX_OUTPUT_KB` | `200` | Output beyond this is cut off; the model is told to filter with `--jq` |
| `MAX_UPLOAD_MB` | `20` | Total size of files per call |
| `DOWNLOAD_TTL_MINUTES` | `60` | How long download links work |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Where the server listens. Keep it on localhost behind Caddy. |
| `DATA_DIR` | `./data` | Database and temporary files |

## Updating lark-cli

```bash
cd /opt/lark-mcp && sudo npm update @larksuite/cli && sudo systemctl restart lark-mcp
```

## Security notes

- Feishu/Lark tokens are encrypted at rest (AES-256-GCM). Tokens the server issues to connectors are stored only as hashes.
- lark-cli runs without a shell. Each call gets a fresh private working directory, which is deleted afterwards, and lark-cli refuses file paths outside it. The systemd unit gives the service its own `/tmp`.
- The sign-in page always shows which app is asking and where the user will be sent back to. Only allowed redirect hosts can register.
- Users are signed out of Feishu/Lark when their refresh token expires, or when they revoke the app. The connector then asks them to sign in again.
