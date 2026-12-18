# lark-mcp

A self-hosted **remote MCP server** that lets **Claude** and **ChatGPT** custom connectors work with **Feishu (飞书)** and **Lark**, by running the official [lark-cli](https://github.com/larksuite/cli).

- **Everyday features:** messages, calendar, docs, drive, whiteboards, wiki, sheets, base, tasks, people, minutes and meeting notes: 357 hand-picked lark-cli commands, everything else switched off.
- **Each person uses their own account.** Connectors sign in with MCP OAuth; the server hands the sign-in to Feishu or Lark, and every command runs as that person.
- **Feishu and Lark from one URL.** Enable one or both; users pick at sign-in.
- **Simple to run.** One executable (Node.js and lark-cli built in) and one SQLite file, run with systemd behind Caddy or nginx.

```
Claude / ChatGPT ──MCP + OAuth──▶ Caddy (HTTPS) ──▶ lark-mcp ──runs──▶ lark-cli ──▶ Feishu / Lark APIs
```

The server is the OAuth authorization server the connector sees, and it stores each user's Feishu/Lark tokens encrypted, refreshing them as needed. Each tool call runs `lark-cli` as a separate process, with that user's token and an empty working directory that is deleted afterwards.

## What the model can do

**Tools.** One pair per area (`calendar`, `im`, `docs`, `drive`, `whiteboard`, `wiki`, `sheets`, `base`, `task`, `contact`, `minutes`, `vc`, `note`), plus `lark_help`:

- **`<area>_read`** looks things up and can't change anything, so it's safe to *always allow*.
- **`<area>_write`** creates, changes, sends, shares or deletes. Clients ask before each use by default, and that prompt is the only confirmation a delete gets. For lark-cli's high-risk commands (deleting, sharing, …) the tool adds `--yes` and marks them `[confirm first]`.
- **`lark_help`** shows a command's flags.

Input is `{ "command": "+messages-send", "flags": ["--chat-id", "oc_xxx", "--text", "Hi"], "files": [{ "name": "a.md", "text": "…" }] }`. Flags go to lark-cli with no shell. `files` (write tools only) are placed in the working directory; files a command writes come back as expiring download links.

A user only sees the commands whose scopes their sign-in was granted. Refused: commands not on the list, bare positional words, paths into shared places (`/tmp`, `~/…`), and `--as bot` unless `allow_bot = true`.

The full list is in [`src/commands.js`](src/commands.js). To change it, edit a line like
`['calendar +agenda', 'read', "your agenda", ["calendar:calendar.event:read"]]` (command, `read`/`write`, description, required scopes, optional scopes), taking the risk and scopes from lark-cli's [`shortcuts/`](https://github.com/larksuite/cli/tree/main/shortcuts). Add `high-risk-write` commands to `NEEDS_YES`. Don't add `apps` or `event` commands. Then restart and have users reconnect.

## Setup

You need a Linux server (x86-64 or ARM64) with ports 80/443 open, a domain pointing at it (here `mcp.example.com`), and a Feishu and/or Lark app.

### 1. Create the Feishu / Lark app

In the [Feishu console](https://open.feishu.cn/app) or [Lark console](https://open.larksuite.com/app) (separate apps for each):

1. Create a **custom app** (企业自建应用) and note its **App ID** and **App Secret**.
2. In **Security Settings** (安全设置), add the redirect URL `https://mcp.example.com/oauth/callback` and turn on **Refresh user_access_token**.
3. In **Permissions & Scopes** (权限管理), enable these **user-identity** scopes (leave out any area you don't want):

   ```
   offline_access
   base:app:copy base:app:create base:app:read base:app:update base:appmode:create base:appmode:read base:appmode_block:create base:appmode_block:read base:appmode_block:update base:appmode_page:create base:appmode_page:delete base:appmode_page:read base:appmode_page:update base:block:create base:block:delete base:block:read base:block:update base:dashboard:create base:dashboard:delete base:dashboard:read base:dashboard:update base:field:create base:field:delete base:field:read base:field:update base:form:create base:form:delete base:form:read base:form:update base:history:read base:record:create base:record:delete base:record:read base:record:update base:role:create base:role:delete base:role:read base:role:update base:table:create base:table:delete base:table:read base:table:update base:template:read base:view:read base:view:write_only base:workflow:create base:workflow:read base:workflow:update base:workspace:create base:workspace:read base:workspace:update
   board:whiteboard:node:create board:whiteboard:node:read
   calendar:calendar.event:create calendar:calendar.event:delete calendar:calendar.event:join calendar:calendar.event:read calendar:calendar.event:reply calendar:calendar.event:transfer calendar:calendar.event:update calendar:calendar.free_busy:read
   contact:user.basic_profile:readonly contact:user:search
   docs:document.comment:create docs:document.comment:read docs:document.comment:write_only docs:document.content:read docs:document.media:download docs:document.media:upload docs:document:copy docs:document:export docs:document:import docs:permission.member:apply docs:permission.member:auth docs:permission.member:create docs:permission.member:delete docs:permission.member:retrieve docs:permission.setting:read docs:secure_label:readonly docs:secure_label:write_only
   docx:document:create docx:document:readonly docx:document:write_only
   drive:drive.metadata:readonly drive:file:download drive:file:upload
   im:chat.members:read im:chat:create_by_user im:chat:read im:chat:update im:feed.flag:read im:feed.flag:write im:feed.shortcut:read im:feed.shortcut:write im:feed_group_v1:read im:message im:message.group_msg:get_as_user im:message.p2p_msg:get_as_user im:message.reactions:read im:message.send_as_user im:message:readonly im:message:recall
   minutes:minutes.artifacts:read minutes:minutes.basic:read minutes:minutes.media:export minutes:minutes.search:read minutes:minutes.upload:write minutes:minutes:readonly minutes:minutes:update minutes:permission:apply
   search:bot search:docs:read search:message
   sheets:spreadsheet:create sheets:spreadsheet:read sheets:spreadsheet:write_only
   space:document:delete space:document:move space:document:shortcut space:folder:create
   task:attachment:write task:comment:write task:task:delete task:task:read task:task:write task:tasklist:read task:tasklist:write
   vc:meeting.interaction:write vc:meeting.meetingevent:read vc:meeting.message:write vc:meeting.search:read vc:note:read vc:record:readonly
   wiki:member:create wiki:member:retrieve wiki:member:update wiki:node:copy wiki:node:create wiki:node:move wiki:node:read wiki:node:retrieve wiki:space:read wiki:space:retrieve wiki:space:write_only
   ```

   To whitelist users by email or user_id (see `allowed_users`), also enable `contact:user.email:readonly` and `contact:user.employee_id:readonly`.
4. Set **Availability** (可用范围) to the people who may use it, then create a version and **publish** it. Permission changes only take effect after publishing.

At sign-in the server requests the scopes that are both enabled on the app and needed by the commands; missing ones are logged. A custom app only accepts users from its own organization.

### 2. Install

As root on Debian/Ubuntu. The repository is private, so `gh` needs a fine-grained token with **Contents: Read-only** on `hxueh/lark-mcp`.

```bash
apt-get install -y gh
useradd --system --home /var/lib/lark-mcp --shell /usr/sbin/nologin lark-mcp
gh auth login --with-token          # paste the token, then Ctrl-D

mkdir -p /opt/lark-mcp && cd /opt/lark-mcp
gh release download --repo hxueh/lark-mcp --pattern update.sh --pattern lark-mcp.service --pattern Caddyfile --pattern config.example.toml
sh update.sh                        # downloads the right executable and checks its checksum
```

### 3. Configure

```bash
install -d -m 700 /etc/lark-mcp
install -m 600 config.example.toml /etc/lark-mcp/config.toml
openssl rand -hex 32                # use as secret_key
nano /etc/lark-mcp/config.toml
```

```toml
public_url = "https://mcp.example.com"
secret_key = "<64 hex characters>"

[feishu]                            # and/or [lark]
app_id = "cli_xxxxxxxxxxxx"
app_secret = "xxxxxxxxxxxxxxxx"
```

### 4. Run

```bash
cp lark-mcp.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now lark-mcp
journalctl -u lark-mcp -n 5         # "Listening on 127.0.0.1:8787"

# HTTPS with Caddy (https://caddyserver.com/docs/install)
sed -i 's/mcp.example.com/YOUR.DOMAIN/' Caddyfile
cp Caddyfile /etc/caddy/Caddyfile && systemctl reload caddy
```

Use the provided unit file: much of the isolation (empty read-only `/tmp`, no private-network access, read-only system, resource limits) comes from it. With nginx instead of Caddy, proxy to `127.0.0.1:8787`, set `client_max_body_size 32m` and `proxy_read_timeout 180s`.

Check that `https://mcp.example.com/` says *"Lark / Feishu MCP server is running"*.

### 5. Add the connector

Add **`https://mcp.example.com/mcp`** as a custom connector, leaving the OAuth fields empty:

- **Claude:** *Settings → Connectors → Add custom connector*.
- **ChatGPT:** turn on *Developer mode* under *Settings → Apps & Connectors → Advanced*, then *Create* with **OAuth**.

Connect, choose Feishu or Lark, and sign in. Each person signs in with their own account.

## Configuration

Settings live in `/etc/lark-mcp/config.toml` (see [`config.example.toml`](config.example.toml)); restart after changing them. General settings go above the first `[section]`; unknown settings are refused. An environment variable of the same name in upper case (`PORT`, `FEISHU_APP_ID`) overrides the file.

| Setting | Default | Meaning |
|---|---|---|
| `public_url` | required | Public HTTPS address, no trailing slash. |
| `secret_key` | required | Encrypts stored tokens. Changing it signs everyone out. |
| `app_id`, `app_secret` under `[feishu]` / `[lark]` | — | Enables that brand. At least one is required. |
| `scopes` under `[feishu]` / `[lark]` | needed scopes enabled on the app | Scopes to request at sign-in instead. |
| `allowed_users` under `[feishu]` / `[lark]` | the general `allowed_users` | Who may sign in with that app, in place of the general list. Useful because an `open_id` belongs to one app. An empty list counts as not set. |
| `allowed_users` | `[]` (anyone) | Who may use the server: `open_id`, `union_id`, `user_id` or email, case-insensitive. Others are refused at sign-in (the page shows the ID to add; the log lists all their IDs), and checked on every request. Email and `user_id` need the contact scopes from [step 1](#1-create-the-feishu--lark-app); `open_id` always works but differs per app. Applies to each brand without its own list. |
| `allowed_redirects` | Claude's and ChatGPT's callbacks, localhost | Connector redirect URIs allowed to register. One ending in `/` allows any path under it; a `*` inside one stands for any characters except `/ ? # @ \`, so `https://*.example.com/cb` or `https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-*` match within one part of the URI; a bare host allows any port/path on it; `*` on its own allows anything. Setting it replaces the defaults, so list those you still want. |
| `allow_bot` | `false` | Let users run commands as the app's bot. |
| `command_timeout_seconds` | `120` | Per-command time limit. |
| `max_output_kb` | `200` | Output beyond this is cut off. |
| `max_upload_mb` | `10` | Total size of `files` in one call. |
| `max_command_files_mb` / `max_downloads_mb` | `500` / `2000` | Files one command may write / all download links held. |
| `max_concurrent` / `max_concurrent_per_user` | `8` / `3` | Commands at once, server-wide / per person. |
| `download_ttl_minutes` | `60` | How long download links work. |
| `port`, `host` | `8787`, `127.0.0.1` | Where it listens. |
| `data_dir` | `data` (service: `/var/lib/lark-mcp`) | Database, working directories, downloads, unpacked lark-cli. |
| `lark_cli_path` | built in | Use another lark-cli binary. |

## Operating

- **Logs:** `journalctl -u lark-mcp -f`. One line per sign-in and per command (command and exit code only; no flag values or output).
- **Update:** `sudo sh /opt/lark-mcp/update.sh [vX.Y.Z]`. If a release changes `lark-mcp.service`, copy it again and `daemon-reload`.
- **Release:** tag `main` with a new `vX.Y.Z` (on GitHub's *Releases* page or `git push origin vX.Y.Z`). CI builds and tests both executables and attaches them with checksums and the setup files. The same build runs on every PR.
- **Sign someone out:** `sqlite3 /var/lib/lark-mcp/lark-mcp.db "DELETE FROM grants WHERE user_id='feishu:ou_…'; DELETE FROM users WHERE id='feishu:ou_…';"`. To sign everyone out, stop the service and delete `lark-mcp.db*`.
- **Backups:** keep the database and `config.toml` together; tokens can't be decrypted without `secret_key`.
- **Changing the domain:** update `public_url`, the apps' redirect URL (and publish), the proxy config; restart; re-add the connector.

## Security

- Feishu/Lark tokens are encrypted (AES-256-GCM); tokens issued to connectors are stored only as hashes; the settings file is root-only and handed to the service by systemd.
- Each command is its own `lark-cli` process with no shell, an empty `PATH`, only the caller's token and a private working directory. Paths into shared places are refused, so users can't see each other's files.
- Commands run as the signed-in user, within their own permissions. Bot identity is off by default. With `allowed_users` set, only listed people get in.
- Only allowed redirect URIs can register, so no one can register a fake connector to phish sign-ins. The sign-in is tied to the browser that started it, uses PKCE on both legs, and expires after 15 minutes.
- Limits on time, output, uploads, disk, concurrency and OAuth request rate. Download links are random and expire, but anyone with a link can use it.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Won't start: `Missing required setting`, `unknown setting`, `isn't valid TOML` | Fix `config.toml` as the message says; general settings go above `[feishu]`/`[lark]`. |
| Won't start: `status=243/CREDENTIALS` | `/etc/lark-mcp/config.toml` is missing, or systemd is older than 247. |
| `update.sh`: `404` / `no assets match` | `gh` can't read the repo, or the release's build hasn't finished. |
| `Redirect URI not allowed` | Add the URL from the message to `allowed_redirects`. |
| `This account isn't allowed` | Add the ID shown to `allowed_users` and restart. |
| Feishu/Lark error **20029** / **20027** | Redirect URL not registered / a requested scope isn't enabled. Fix and publish. |
| Users reconnect every ~2 hours | Enable `offline_access` and **Refresh user_access_token**, then publish. |
| Command fails with **99991679** | Enable the scope, publish, have the user reconnect. |
| `[output truncated]` / `[stopped after 120s]` | Narrow the command or raise the limit. |
| DNS errors right after install | The unit blocks private networks; use systemd-resolved or adjust `IPAddressDeny`. |

## Running locally

```bash
npm install
cp config.example.toml config.toml     # public_url = "http://localhost:8787", secret_key, app credentials
npm start
```

Add `http://localhost:8787/oauth/callback` to the app's redirect URLs, and connect an OAuth-capable MCP client (e.g. MCP Inspector) to `http://localhost:8787/mcp`. This skips the systemd protections, so don't share it. To build the executable: `npm run build`, then `npm run smoke-test dist/lark-mcp-linux-x64`.

## License

MIT
