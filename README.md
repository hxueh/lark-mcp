# lark-mcp

A self-hosted **remote MCP server** that lets **Claude** and **ChatGPT** custom connectors work with **Feishu (飞书)** and **Lark**. It does this by running the official [lark-cli](https://github.com/larksuite/cli).

- **Everything lark-cli can do:** messages and group chats, docs, calendar, mail, tasks, drive, wiki, sheets, base (bitable), slides, whiteboards, OKR, meetings and minutes, approval, attendance. Any of the 2,500+ Open Platform APIs can also be called directly.
- **Each person uses their own account.** Connectors sign in with standard MCP OAuth, and the server hands the actual sign-in to Feishu or Lark. Every command runs as that person, with exactly their permissions.
- **Feishu and Lark from one URL.** Users choose which one to sign in with. You can enable one or both.
- **Simple to run.** One Node.js process and one SQLite file, with no Docker and no external database. Run it with systemd behind Caddy (or nginx).

---

## Contents

- [How it works](#how-it-works)
- [What the model can do](#what-the-model-can-do)
- [Requirements](#requirements)
- [Setup](#setup)
  - [1. Create the Feishu / Lark app](#1-create-the-feishu--lark-app)
  - [2. Prepare the server](#2-prepare-the-server)
  - [3. Get the code](#3-get-the-code)
  - [4. Configure](#4-configure)
  - [5. Run it as a service](#5-run-it-as-a-service)
  - [6. Set up HTTPS](#6-set-up-https)
  - [7. Add the connector in Claude or ChatGPT](#7-add-the-connector-in-claude-or-chatgpt)
- [Configuration reference](#configuration-reference)
- [Operating the server](#operating-the-server)
- [Security model](#security-model)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Running locally](#running-locally)
- [Project layout](#project-layout)

---

## How it works

```
┌──────────────────┐  MCP over HTTPS   ┌───────┐        ┌─────────────────────┐  runs   ┌──────────┐        ┌──────────────┐
│ Claude / ChatGPT │ ────────────────▶ │ Caddy │ ─────▶ │ lark-mcp (Node.js)  │ ──────▶ │ lark-cli │ ─────▶ │ Feishu / Lark│
│ custom connector │  + OAuth 2.1      │ HTTPS │        │ OAuth · tools · DB  │         │ (binary) │        │   Open APIs  │
└──────────────────┘                   └───────┘        └─────────────────────┘         └──────────┘        └──────────────┘
```

The server has two jobs:

1. **Authorization server for connectors.** Claude and ChatGPT use the standard MCP authorization flow, which includes discovery and dynamic client registration. The server doesn't keep passwords: when a user signs in, it sends them to Feishu or Lark. It stores the Feishu/Lark tokens it gets back, encrypted. It then issues its own tokens to the connector.
2. **MCP server.** When the model calls a tool, the server looks up who the request belongs to and gets a valid Feishu/Lark token for them, refreshing it if needed. It then runs `lark-cli` with that token. Each command runs as a separate process with its own empty working directory, which is deleted afterwards.

### Sign-in flow

```mermaid
sequenceDiagram
    participant U as User
    participant C as Claude / ChatGPT
    participant S as lark-mcp
    participant F as Feishu / Lark
    C->>S: POST /mcp (no token)
    S-->>C: 401 + where to authorize
    C->>S: register client, then /authorize
    S-->>U: Consent page, choose Feishu or Lark
    U->>S: picks Feishu
    S-->>U: redirect to Feishu sign-in
    U->>F: signs in, approves scopes
    F-->>S: /oauth/callback?code=…
    S->>F: exchange code → user tokens
    S-->>C: redirect back with this server's code
    C->>S: /token → access + refresh token
    C->>S: POST /mcp (Bearer token) → tools work
```

### Staying signed in

| Token | Lifetime | What happens when it expires |
|---|---|---|
| Server → connector access token | 1 hour | The connector refreshes it on its own |
| Server → connector refresh token | 90 days, rotated on every use | The user is asked to sign in again |
| Feishu/Lark user token | Set by Feishu/Lark (about 2 hours) | The server refreshes it on its own, just before it is used |
| Feishu/Lark refresh token | Set by Feishu/Lark, single-use | When it lapses, the server returns 401 and the connector asks the user to sign in again |

Feishu/Lark only issue refresh tokens if the app has **`offline_access`** and **"Refresh user_access_token"** enabled (see [setup](#1-create-the-feishu--lark-app)). Without them, users have to reconnect every couple of hours.

---

## What the model can do

The server provides two tools, and the connector shows the signed-in user's name to the model.

### `lark_read`: read-only

`lark_read` runs commands that lark-cli marks as **read**: listing, searching and fetching. It also runs discovery commands such as `--help`, `schema` and `skills`. It **refuses** anything lark-cli marks as `write` or `high-risk-write`, and tells the model to use `lark_run` instead.

Because it can't change anything, you can set it to *always allow* in Claude or ChatGPT.

### `lark_run`: anything, including changes

`lark_run` runs any command, including ones that send messages, create, edit or delete. It is marked as destructive, so clients ask for confirmation by default. Commands that lark-cli marks **`high-risk-write`** also need `--yes`. The model is told to add `--yes` only after the user has confirmed.

### Arguments

Both tools take the same input:

```json
{
  "args": ["im", "+messages-send", "--chat-id", "oc_xxx", "--text", "Hello team"],
  "files": [{ "name": "report.md", "text": "# Weekly report\n…" }]
}
```

- **`args`**: lark-cli arguments as a list, without the leading `lark-cli`. They are passed straight to the program with no shell, so no quoting or escaping is needed.
- **`files`** (optional): files placed in the working directory before the command runs. Use `text` for text and `base64` for binary. Commands refer to them by name, e.g. `--file report.md` or `--content @msg.json`.
- **Files the command writes** come back as download links on your domain, e.g. from `drive +download`, `drive +export` or `docs +fetch` with an output path. The links expire after 60 minutes by default.

### Examples

| The user asks | The model calls |
|---|---|
| "What's on my calendar today?" | `lark_read ["calendar", "+agenda"]` |
| "Find the Q3 planning doc" | `lark_read ["drive", "+search", "--query", "Q3 planning"]` |
| "Summarize this doc: https://…/docx/…" | `lark_read ["docs", "+fetch", "--url", "https://…"]` |
| "Send 'Deploy done' to the release group" | `lark_run ["im", "+messages-send", "--chat-id", "oc_…", "--text", "Deploy done"]` |
| "What parameters does this API take?" | `lark_read ["schema", "calendar.events.list"]` |
| Anything without a ready-made command | `lark_read ["api", "GET", "/open-apis/…"]` or `lark_run ["api", "POST", "/open-apis/…", "--data", "{…}"]` |

The exact flags come from lark-cli. The model looks them up with `--help` and reads lark-cli's built-in guides with `["skills", "read", "lark-im"]`.

### Commands that are blocked

The server refuses these commands:

- **`auth`, `config`, `profile`, `update`, `doctor`, `completion`**: these manage lark-cli's own setup, which the server handles.
- **`apps`**: it clones git repositories and runs `npm`/`npx` on the server, so a user could use it to run their own code there.
- **`event`**: it starts background processes that keep running after the command ends.

The server also refuses:

- **Flags placed before the command**, e.g. `["--profile", "x", "update"]`. The command must come first, so the check above can't be sidestepped.
- **File paths outside the working directory** that point at places shared between users: `/tmp`, `/var/tmp`, `/dev/shm` and `~/…`. Plain file names work, e.g. `--file report.pdf`.
- **Acting as the app's bot** (`--as bot`), unless you set `ALLOW_BOT=true`.

---

## Requirements

- **A Linux server** with a public IP address. Ports 80 and 443 must be reachable, because Caddy needs them to get a certificate. 1 CPU and 1 GB of RAM is plenty.
- **A domain or subdomain** whose DNS points at the server, e.g. `mcp.example.com`.
- **Node.js 22.13 or newer**, installed system-wide (see below).
- **A Feishu and/or Lark developer account**, with permission to create apps in your organization.

---

## Setup

The steps use `mcp.example.com` as the domain; replace it with yours everywhere.

### 1. Create the Feishu / Lark app

Do this in the **Feishu** console at <https://open.feishu.cn/app>, the **Lark** console at <https://open.larksuite.com/app>, or both. The two consoles are separate, and each needs its own app.

1. **Create a custom app**
   - Feishu: 创建企业自建应用. Lark: *Create Custom App*.
   - Give it a name and icon. Users see these when they sign in.
2. **Copy the credentials**
   - Feishu: 凭证与基础信息. Lark: *Credentials & Basic Info*.
   - Note the **App ID** (starts with `cli_`) and the **App Secret**.
3. **Add the redirect URL**
   - Feishu: 安全设置 → 重定向 URL. Lark: *Security Settings → Redirect URLs*.
   - Add exactly this: `https://mcp.example.com/oauth/callback`.
   - On the same page, make sure **Refresh user_access_token** (刷新 user_access_token) is **on**.
4. **Enable permissions**
   - Feishu: 权限管理. Lark: *Permissions & Scopes*.
   - Enable **`offline_access`**, plus every **user-identity** (用户身份) scope you want people to be able to use, e.g. calendar, messages, docs, drive, mail, tasks, wiki, sheets, base.
   - Only enable what you need. Users are asked to approve these scopes when they sign in.
5. **Set who can use it**
   - Feishu: 版本管理与发布 → 可用范围. Lark: *Version Management & Release → Availability*.
   - Choose which people or departments can use the app. Anyone outside this range can't sign in.
6. **Publish**
   - Create a version and submit it for release. Your organization's admin may need to approve it.
   - Permission and security changes only take effect after a new version is published.

**Which scopes are requested at sign-in.** By default the server reads your app's settings and requests **every user scope the app has enabled**, plus `offline_access`. Change the app's scopes and the next sign-in picks up the change. The server checks again every 10 minutes. If reading the app's settings fails, the sign-in page shows an error. In that case, list the scopes yourself in `FEISHU_SCOPES` / `LARK_SCOPES` (space-separated). Feishu/Lark allow at most 200 scopes per sign-in.

> **Who can sign in:** a custom app (自建应用) only accepts users from the organization that created it. To let people from *other* organizations connect, you need a marketplace app (商店应用 / store app), which goes through Feishu/Lark's review. That is outside the scope of this README.

### 2. Prepare the server

The commands below are for Debian/Ubuntu. Adapt the package commands for other distributions.

**Install Node.js 22** from NodeSource, so it lives at `/usr/bin/node`:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git
node --version    # must be v22.13 or newer
```

Don't use nvm for the service. Node would then live in a home directory, which the service is not allowed to see.

**Create a dedicated user** for the service. It has no login shell, and its home is the data directory:

```bash
sudo useradd --system --home /var/lib/lark-mcp --shell /usr/sbin/nologin lark-mcp
```

### 3. Get the code

The repository is private, so give the server a read-only **deploy key**:

```bash
sudo ssh-keygen -t ed25519 -f /root/.ssh/lark-mcp -N ""
sudo cat /root/.ssh/lark-mcp.pub
```

On GitHub, go to the repository's **Settings → Deploy keys → Add deploy key**. Paste the public key and leave **Allow write access** unchecked. Then:

```bash
sudo GIT_SSH_COMMAND="ssh -i /root/.ssh/lark-mcp" git clone git@github.com:hxueh/lark-mcp.git /opt/lark-mcp
cd /opt/lark-mcp
sudo npm ci --omit=dev
```

`npm ci` installs the dependencies, and that also downloads the **lark-cli binary** for your platform.

### 4. Configure

```bash
sudo cp .env.example .env
openssl rand -hex 32          # copy the output into SECRET_KEY
sudo nano .env
```

Fill in at least the following. Leave a brand's lines empty to turn it off.

```ini
PUBLIC_URL=https://mcp.example.com
SECRET_KEY=<64 hex characters from openssl>

FEISHU_APP_ID=cli_xxxxxxxxxxxx
FEISHU_APP_SECRET=xxxxxxxxxxxxxxxx

LARK_APP_ID=cli_yyyyyyyyyyyy
LARK_APP_SECRET=yyyyyyyyyyyyyyyy
```

Then lock the file down. It contains the app secrets. systemd reads it as root when it starts the service, so the service account itself doesn't need to read it, and can't.

```bash
sudo chown root:root .env
sudo chmod 600 .env
```

See the [configuration reference](#configuration-reference) for all settings.

### 5. Run it as a service

```bash
sudo cp deploy/lark-mcp.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now lark-mcp
sudo systemctl status lark-mcp
```

The log should end with:

```
Listening on 127.0.0.1:8787
Connector URL:      https://mcp.example.com/mcp
OAuth redirect URL: https://mcp.example.com/oauth/callback  (add this in each app's Security Settings)
```

The service listens only on `127.0.0.1`, so it is reachable only through the HTTPS proxy. Its data lives in `/var/lib/lark-mcp`. systemd creates that folder and makes it private to the service user.

> **Use the provided unit file.** Several of the protections described under [security model](#security-model) come from it, not from the code: an empty read-only `/tmp`, no access to private networks or cloud metadata, a read-only system, and memory and process limits. Without it, users of the same server are less isolated from each other.

### 6. Set up HTTPS

**With Caddy (recommended).** Caddy gets and renews certificates automatically. Install it by following <https://caddyserver.com/docs/install>, then:

```bash
sudo nano /opt/lark-mcp/deploy/Caddyfile      # change mcp.example.com to your domain
sudo cp /opt/lark-mcp/deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

If Caddy already serves other sites, add the block to your existing Caddyfile instead of replacing it:

```
mcp.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

**With nginx.** If you already run nginx with a certificate (e.g. from certbot), add a server block:

```nginx
server {
    listen 443 ssl;
    server_name mcp.example.com;
    # ssl_certificate / ssl_certificate_key lines as for your other sites

    client_max_body_size 32m;          # default is 1 MB, too small for file uploads

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 180s;       # longer than COMMAND_TIMEOUT_SECONDS
    }
}
```

**Check it:** open `https://mcp.example.com/` in a browser. It should say *"Lark / Feishu MCP server is running"* and list the enabled brands.

### 7. Add the connector in Claude or ChatGPT

The connector URL is **`https://mcp.example.com/mcp`**. The exact menu names change from time to time.

**Claude** (claude.ai, desktop and mobile apps)
1. Go to *Settings → Connectors → Add custom connector*. On Team/Enterprise plans an owner may need to add it first, in the organization's settings.
2. Enter a name and the connector URL. Leave the advanced OAuth fields empty; they are configured automatically.
3. Click **Connect**. You'll see this server's page: choose **Feishu** or **Lark**, sign in, and approve.
4. Optionally, in the connector's tool settings, set `lark_read` to *Always allow*.

**ChatGPT**
1. Go to *Settings → Apps & Connectors → Advanced settings* and turn on **Developer mode**.
2. Back in *Apps & Connectors*, choose **Create**. Enter a name and the connector URL, and select **OAuth** as the authentication.
3. Connect, then choose Feishu or Lark and sign in.

Each person who uses the connector signs in with their own account.

**Try it:** ask *"What's on my Feishu calendar this week?"* or *"List my recent Lark chats."*

---

## Configuration reference

All settings are environment variables, read from `/opt/lark-mcp/.env`. Restart the service after changing any of them: `sudo systemctl restart lark-mcp`.

### Required

| Setting | Example | Meaning |
|---|---|---|
| `PUBLIC_URL` | `https://mcp.example.com` | The public HTTPS address, with no trailing slash. Must be `https` unless it's `localhost`. |
| `SECRET_KEY` | 64 hex chars | Encrypts stored Feishu/Lark tokens. Changing it signs everyone out. |

You also need at least one app (one brand):

| Setting | Meaning |
|---|---|
| `FEISHU_APP_ID`, `FEISHU_APP_SECRET` | Enables **Feishu**, using open.feishu.cn |
| `LARK_APP_ID`, `LARK_APP_SECRET` | Enables **Lark**, using open.larksuite.com |

### Optional

| Setting | Default | Meaning |
|---|---|---|
| `FEISHU_SCOPES`, `LARK_SCOPES` | every enabled user scope | Space-separated scopes to request at sign-in. `offline_access` is always added. |
| `ALLOWED_REDIRECTS` | Claude's and ChatGPT's callback URLs, plus `localhost 127.0.0.1 [::1]` | Which apps may register as connectors. Space-separated. Full URLs must match exactly; a bare host (meant for localhost, where clients choose their own port) allows any path and port on exactly that host. `*` allows anything. See [security](#security-model). The old name `ALLOWED_REDIRECT_HOSTS` still works. |
| `ALLOW_BOT` | `false` | Lets users run commands as the app's **bot** (`--as bot`). Every connected user would then be able to act as the bot. |
| `COMMAND_TIMEOUT_SECONDS` | `120` | A command is stopped after this long. |
| `MAX_OUTPUT_KB` | `200` | Output beyond this is cut off, and the model is told to narrow it, e.g. with `--jq` or paging. |
| `MAX_UPLOAD_MB` | `10` | Total size of the `files` in one call. |
| `MAX_COMMAND_FILES_MB` | `500` | Files one command may write. The command is stopped if it goes over. |
| `MAX_DOWNLOADS_MB` | `2000` | Total size of all download links held at once. When full, new files aren't kept until old links expire. |
| `MAX_CONCURRENT` | `8` | lark-cli commands running at once, server-wide. Others wait their turn. |
| `MAX_CONCURRENT_PER_USER` | `3` | Commands one person can run at once. |
| `DOWNLOAD_TTL_MINUTES` | `60` | How long download links work. |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | Where the server listens. Keep `HOST` on localhost behind a proxy. |
| `DATA_DIR` | `./data` (the service sets `/var/lib/lark-mcp`) | Database, temporary working directories and downloads. |
| `LARK_CLI_PATH` | the binary installed by npm | Use a different lark-cli binary. |

---

## Operating the server

### Logs

```bash
journalctl -u lark-mcp -f
```

The log has one line per sign-in and per command. For a command it records the command and any positional arguments (e.g. an API path), with the exit code. Flag values, file contents and output are not logged.

```
[login] feishu:ou_1a2b3c (Alice Wang) connected client rvD_dZt9Bh2KaFVOEFB6Gw
[run] feishu:ou_1a2b3c calendar +agenda -> 0
[run] lark:ou_9z8y7x im +messages-send -> 0
```

### Updating

To update this server:

```bash
cd /opt/lark-mcp
sudo GIT_SSH_COMMAND="ssh -i /root/.ssh/lark-mcp" git pull
sudo npm ci --omit=dev
sudo systemctl restart lark-mcp
```

To update only lark-cli to its newest release:

```bash
cd /opt/lark-mcp
sudo npm update @larksuite/cli
sudo systemctl restart lark-mcp
```

### Signing people out

Everything is in `/var/lib/lark-mcp/lark-mcp.db`. Install the `sqlite3` tool (`sudo apt-get install -y sqlite3`) to inspect it.

List the people who have signed in:

```bash
sudo sqlite3 /var/lib/lark-mcp/lark-mcp.db "SELECT id, name, datetime(updated_at,'unixepoch') FROM users;"
```

Sign one person out of all their connectors:

```bash
sudo sqlite3 /var/lib/lark-mcp/lark-mcp.db "DELETE FROM grants WHERE user_id='feishu:ou_1a2b3c'; DELETE FROM users WHERE id='feishu:ou_1a2b3c';"
```

Sign **everyone** out:

```bash
sudo systemctl stop lark-mcp
sudo rm /var/lib/lark-mcp/lark-mcp.db*
sudo systemctl start lark-mcp
```

Users can also revoke the app themselves from their Feishu/Lark account settings. The connector then asks them to sign in again.

### Backups

Back up `/var/lib/lark-mcp/lark-mcp.db` and `.env` together. The stored tokens can't be decrypted without `SECRET_KEY`. Losing the database only means everyone signs in again.

### Changing the domain

1. Update `PUBLIC_URL`.
2. Update the redirect URL in each app's security settings, and publish a new version.
3. Update the Caddy or nginx config.
4. Restart the service.
5. Remove the connector in Claude/ChatGPT and add it again with the new URL.

---

## Security model

**Secrets at rest**
- Feishu/Lark user tokens are encrypted with AES-256-GCM, using a key derived from `SECRET_KEY`.
- Codes and tokens this server issues to connectors are stored only as SHA-256 hashes.
- App secrets stay in `.env`, which only root can read. systemd passes the settings to the service when it starts.

**Isolation between users and from the server**
- Each command is a separate `lark-cli` process. It receives only the calling user's token, through environment variables, and it has a fresh working directory that is deleted afterwards. Its own temporary files go into that call's private folder.
- The process is started directly, with no shell, so arguments can't inject commands.
- lark-cli gets an empty `PATH`, so it can't start other programs such as `git`, `npm` or `npx`. The commands that would do so (`apps`, and `event`'s background process) are blocked as well.
- lark-cli only lets commands use local files in its working directory, `/tmp` and `~/files`. The last two would be shared between users, so:
  - the systemd unit gives the service an empty, read-only `/tmp`;
  - the server makes sure `~/files` can't exist in the service account's home;
  - the server refuses arguments that point at those places.
  
  As a result, one user can't read another user's files, the database or `.env`.
- The systemd unit blocks connections to private networks and cloud metadata services. Commands that fetch a URL therefore can't reach anything only the server can see. lark-cli also has its own check for this.
- The systemd unit also makes the system read-only except for the data directory, hides home directories, blocks privilege escalation, and caps memory and the number of processes.

**Who can act as whom**
- Commands always run as the signed-in user, limited by that user's own Feishu/Lark permissions and the scopes they approved.
- Bot identity is off unless `ALLOW_BOT=true`. Without the app secret, lark-cli itself refuses bot commands.

**Protecting sign-ins**
- Connectors can register only with exactly the allowed redirect URLs: Claude's, ChatGPT's and localhost by default. This stops someone registering their own "connector" and tricking a user into sending them a sign-in.
- The sign-in page always shows which app is asking and where the user will be sent back to.
- A sign-in is tied to the browser that opened the consent page, through a private cookie. A sign-in link sent to someone else can't be completed in their browser.
- PKCE is used both between connector and server and between server and Feishu/Lark.
- Unfinished sign-ins expire after 15 minutes. Codes expire after 5 minutes and work once.

**Limits**
- command timeout, output size and upload size;
- how much disk one command and all downloads may use;
- how many commands run at once, server-wide and per person;
- how many requests one person can have open;
- the MCP SDK's built-in rate limits on the OAuth endpoints.

**Pages and files** are sent with headers that stop them being shown inside other sites or treated as a different file type.

**Download links** are unguessable (192-bit random) and expire. Anyone who has a link can download the file until then, so treat links like the file itself.

---

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Service won't start: `Missing required setting …` | A required value in `.env` is empty. |
| Service won't start: `Issuer URL must be HTTPS` | `PUBLIC_URL` must start with `https://` (only `localhost` may use `http`). |
| `env: 'node': No such file or directory` in `journalctl` | Node isn't at a system path. Install it from NodeSource (see [step 2](#2-prepare-the-server)), not nvm. |
| Claude/ChatGPT says it can't connect | Open `https://mcp.example.com/` in a browser. If it doesn't load, check DNS, the firewall (ports 80/443), Caddy (`journalctl -u caddy`) and the service. |
| Registration fails: `Redirect URI not allowed: <url>` | That client's callback URL isn't in `ALLOWED_REDIRECTS`. This can happen if Claude or ChatGPT change their callback URL. Add the exact URL from the message to `ALLOWED_REDIRECTS`, keeping the defaults, and restart. |
| `Finish signing in in the same browser where you started` | The sign-in was continued in a different browser, or with cookies blocked. Start again from Claude/ChatGPT and finish in the browser that opens. |
| DNS or connection errors in the log right after installing | The unit blocks private networks. If your server's DNS resolver has a private address, use systemd-resolved (Ubuntu's default), or remove that range from `IPAddressDeny` in the unit. |
| `Too many requests at once` / `commands running` | One person has more than the allowed number of requests or commands open. Wait, or raise `MAX_CONCURRENT_PER_USER`. |
| `[files not kept]` / `[stopped: the command wrote more than …]` | A command wrote more files than `MAX_COMMAND_FILES_MB`, or the server is holding `MAX_DOWNLOADS_MB` of download links. Narrow the command, wait for links to expire, or raise the limit. |
| `"apps" is disabled` / `"event" is disabled` | Working as intended; see [blocked commands](#commands-that-are-blocked). |
| Sign-in page: `Could not read the scopes enabled on the … app` | Either the App ID or Secret is wrong, or the app can't read its own settings. Check the credentials, or set `FEISHU_SCOPES` / `LARK_SCOPES`. |
| Feishu/Lark shows error **20029** | The redirect URL isn't registered. Add `https://mcp.example.com/oauth/callback` to the app's security settings exactly, and publish. |
| Feishu/Lark shows error **20027** | A requested scope isn't enabled on the app. Enable it, or remove it from `*_SCOPES`, and publish. |
| Error **20010** / **20009**, or "no permission to use the app" | The user is outside the app's availability range (可用范围), or the app isn't published or installed in their organization. |
| Users must reconnect every ~2 hours, and the log says `No refresh token issued` | Enable `offline_access` and **Refresh user_access_token** on the app, then publish a new version. Users then reconnect once. |
| A command fails with **99991679** / `permission_violations` | The user's sign-in lacks the scope this API needs. Enable the scope on the app, publish, and have the user disconnect and reconnect so they approve it. |
| `lark_read` says a command is not read-only | Working as intended: that command changes data. The model should use `lark_run`. |
| `[output truncated …]` | The command returned more than `MAX_OUTPUT_KB`. Ask for less, e.g. with `--jq`, paging or filters, or raise the limit. |
| `[stopped after 120s]` | The command took too long. Narrow it or raise `COMMAND_TIMEOUT_SECONDS`, and the proxy timeout too. |
| File upload fails through nginx with `413` | Raise `client_max_body_size`. |
| Everyone was signed out after a change | `SECRET_KEY` was changed, or the database was deleted. Users just sign in again. |

---

## Limitations

- **Custom apps work only within their own organization.** See the note in [step 1](#1-create-the-feishu--lark-app).
- **One app per brand.** The server supports one Feishu app and one Lark app at a time.
- **No long-running commands.** Commands are stopped at the timeout. `event` (live event subscriptions) is blocked.
- **No `apps` commands.** Developing and deploying Miaoda apps runs git and npm, which this server doesn't allow. Use lark-cli on your own computer for that.
- **Single process.** Sign-in state and the lark-cli risk cache live in one Node process and one SQLite file. Run one instance; it comfortably serves a team.

---

## Running locally

To try it on your own machine, put `http://localhost:8787/oauth/callback` in the app's redirect URLs and publish. Then:

```bash
git clone git@github.com:hxueh/lark-mcp.git && cd lark-mcp
npm install
cp .env.example .env     # set PUBLIC_URL=http://localhost:8787, a SECRET_KEY, and your app credentials
npm start
```

Running this way leaves out the protections that come from the systemd unit (see [step 5](#5-run-it-as-a-service)). It's fine for trying the server yourself, but don't share it with other people this way.

Connect an MCP client that supports OAuth, e.g. [MCP Inspector](https://github.com/modelcontextprotocol/inspector), to `http://localhost:8787/mcp`. Claude and ChatGPT connectors need a public HTTPS URL. For a quick test you can use a tunnel such as `cloudflared tunnel --url http://localhost:8787`. In that case, set `PUBLIC_URL` and the app's redirect URL to the tunnel address.

---

## Project layout

```
src/
  index.js      HTTP server: OAuth endpoints, /mcp, /files downloads, cleanup timer
  config.js     Reads settings from the environment
  oauth.js      Authorization server for connectors; hands sign-in to Feishu/Lark
  upstream.js   Feishu/Lark OAuth: code exchange, token refresh, user info, scope discovery
  tools.js      The MCP tools (lark_read, lark_run), argument checks, risk lookup
  larkcli.js    Runs lark-cli in a private working directory; download links
  store.js      SQLite database, encryption, token helpers
  pages.js      The sign-in pages
deploy/
  lark-mcp.service   systemd unit
  Caddyfile          HTTPS reverse proxy
.env.example         All settings, with comments
```

**Dependencies:** [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk) (MCP and OAuth server), `express`, `zod`, and [`@larksuite/cli`](https://github.com/larksuite/cli). SQLite comes built into Node.js.

## License

MIT
