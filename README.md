# lark-mcp

A self-hosted **remote MCP server** that lets **Claude** and **ChatGPT** custom connectors work with **Feishu (飞书)** and **Lark**. It does this by running the official [lark-cli](https://github.com/larksuite/cli).

- **The everyday features:** messages, calendar, docs, drive, whiteboards, wiki, sheets, base (bitable), tasks, people, and meeting minutes and notes, including deleting and sharing things. That's 357 hand-picked lark-cli commands; everything else is switched off.
- **Each person uses their own account.** Connectors sign in with standard MCP OAuth, and the server hands the actual sign-in to Feishu or Lark. Every command runs as that person, with exactly their permissions.
- **Feishu and Lark from one URL.** Users choose which one to sign in with. You can enable one or both.
- **Simple to run.** One executable file, downloaded from this repository's releases, and one SQLite file, with no Docker and no external database. The executable includes Node.js and lark-cli, so there's nothing to install or compile. Run it with systemd behind Caddy (or nginx).

---

## Contents

- [How it works](#how-it-works)
- [What the model can do](#what-the-model-can-do)
- [Requirements](#requirements)
- [Setup](#setup)
  - [Deployment at a glance](#deployment-at-a-glance)
  - [1. Create the Feishu / Lark app](#1-create-the-feishu--lark-app)
  - [2. Prepare the server](#2-prepare-the-server)
  - [3. Get the server](#3-get-the-server)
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

The server offers a fixed list of 357 commands. Nearly all are lark-cli's high-level (`+`) commands: every one of them in the areas below, except the few that only work as the app's bot. Two are API commands, for deleting a task and recalling a message, because those have no high-level command. Anything not on the list is refused. That includes other raw API calls, mail, OKR, approval, slides, apps, attendance and mind notes.

Whiteboards: `whiteboard +export` and `+update` work on an existing whiteboard. To add a new whiteboard to a document, the model uses `docs +create` or `docs +update` with a `<whiteboard type="mermaid">…</whiteboard>` block (Mermaid, PlantUML or SVG).

| Area (tools) | Look up (`<area>_read`) | Create, change, send or delete (`<area>_write`) |
|---|---|---|
| Calendar | `+agenda` `+search-event` `+get` `+freebusy` `+suggestion` `+room-find` `+list-attendees` `+meeting` | `+create` `+update` `+rsvp` `+join-event` `+transfer`; deleting: `+delete` |
| Messages | chats, chat members, messages, threads, search, read receipts, chat list groups and shortcuts, bookmarks, message files | `+messages-send` `+messages-reply` `+chat-create` `+chat-update`, shortcuts, bookmarks; deleting: `messages delete` |
| Docs | `+search` `+fetch` `+media-download` `+media-preview` `+history-list` `+resource-download` `+script` | `+create` `+update` `+media-insert` `+media-upload` `+history-revert` `+whiteboard-update`, cover image |
| Drive | `+inspect` `+search` `+download` `+export` `+preview` `+pull` `+status`, comments and replies, collaborators, sharing settings, versions, security labels, task status | `+upload` `+import` `+create-folder` `+copy` `+move` `+update-title` `+create-shortcut` `+push` `+sync`, comments and replies, `+version-revert`, security labels, sharing (`+member-add` `+member-remove`), `+apply-permission`; deleting: `+delete` `+delete-reply` `+version-delete` |
| Whiteboards | `+export` | `+update` |
| Wiki | `+space-list` `+node-list` `+node-get` `+member-list` | `+node-create` `+node-copy` `+move` `+move-to-drive` `+space-create` `+member-add` `+member-remove`; deleting: `+node-delete` `+delete-space` |
| Sheets | cells, CSV, typed tables, search, charts, pivots, filters, filter views, conditional formats, dropdowns, images, sparklines, formulas, history, export | cells, CSV, typed tables, styles, merges, inserting/moving/hiding rows and columns, sheets (tabs), charts, pivots, filters, conditional formats, dropdowns, images, sparklines, import, `+batch-update`, `+history-revert`; deleting: `+cells-clear` `+cells-batch-clear` `+sheet-delete` `+dim-delete`, charts, pivots, filters, filter views, conditional formats, dropdowns, images and sparklines |
| Base (bitable) | bases, tables, fields, records, views, dashboards, forms, workflows, roles, BaseApps, workspaces, templates, `+data-query`, record history and attachments | creating and changing bases, tables, fields, views, dashboards, forms, workflows, roles, BaseApps and workspaces; `+record-upsert`, attachments, `+form-submit`, dashboard and form sharing, advanced permissions, field extensions, workflows on/off; deleting: `+record-delete` `+field-delete` `+table-delete` `+record-remove-attachment`, views, dashboards and their blocks, forms and questions, roles, BaseApp pages and blocks |
| Tasks | `+get-my-tasks` `+search` `+get-related-tasks` `+tasklist-search` | `+create` `+update` `+complete` `+reopen` `+comment` `+assign` `+followers` `+reminder` `+set-ancestor` `+upload-attachment`, tasklists; deleting: `tasks delete` |
| People | `+search-user` `+get-user` `+search-bot` | — |
| Minutes | `+search` `+detail` `+download` | `+update` `+summary` `+todo` `+speaker-replace` `+word-replace` `+upload` `+apply-permission` |
| Meetings | `+search` `+detail` `+recording` `+meeting-events` `+meeting-list-active` | `+meeting-message-send` `+meeting-countdown` |
| Meeting notes | `+detail` `+transcript` | — |

The full list, with a one-line description of each command, is in [`src/commands.js`](src/commands.js). To add or remove a command, see [changing the commands](#changing-the-commands).

### The tools

The tools follow lark-cli's own layout: one pair per lark-cli domain (`calendar`, `im`, `docs`, `drive`, `whiteboard`, `wiki`, `sheets`, `base`, `task`, `contact`, `minutes`, `vc`, `note`), split by lark-cli's risk level. That makes 25 tools, so you can allow or block each area separately in Claude or ChatGPT: for example, let `calendar_write` through but still be asked before every `drive_write`. Each tool's description lists its commands, and its `command` field only accepts those, written without the domain (`+agenda`, not `calendar +agenda`).

| Tool | What it does |
|---|---|
| `<area>_read`, e.g. `calendar_read`, `drive_read` | Looks things up in that area: the read commands above. It can't change anything, so you can set it to *always allow*. |
| `<area>_write`, e.g. `calendar_write`, `drive_write` | Creates, changes, sends or deletes in that area: the write commands above. It is marked as making changes, so Claude and ChatGPT ask before each use by default. lark-cli refuses its high-risk-write commands without `--yes`: deleting, and a few other changes such as sharing a file or changing a role. This tool adds it for those, marks them `[confirm first]` in its description, so the client's approval prompt is the confirmation. Don't set it to *always allow* unless you want the model to change, share and delete things in that area without asking. |
| `lark_help` | Shows any listed command's flags and examples. It runs nothing against Feishu/Lark. |

`contact` and `note` only have read commands, so they only have a `_read` tool.

**Each user only sees the commands they can run.** A command is shown only if the user's sign-in was granted every scope it requires. A scope can be missing because the app doesn't have it enabled, or because the user didn't approve it. A tool left with no commands isn't shown at all. The server reads the granted scopes from the user's Feishu/Lark token; they're saved at sign-in and again each time the token is refreshed. The model is told how many commands are hidden, so it can tell the user to reconnect once the permission is enabled on the app. If a token's scopes aren't known, every command is shown.

Before deleting, it is told to look the item up and name it to the user, and wait for a yes.

What "delete" means differs by area. Drive files and folders go to the trash, where they can be restored. Deleting a wiki page also deletes its child pages unless the model passes `--include-children=false`. Sheet tabs, base tables, fields and records, cleared cells, calendar events and tasks can't be brought back. Recalling a message removes it for everyone, within the time limit your organization allows.

Some `write` commands also take things away or are hard to undo: sharing and unsharing (`drive +member-add`/`+member-remove`, wiki members), restoring an earlier version (`docs +history-revert`, `sheets +history-revert`, `drive +version-revert`), changing a base field's type or a role, `base +form-submit`, `calendar +transfer`, `docs +resource-delete` (a cover image) and `minutes +todo` (it can delete to-dos). `drive +push` only uploads, unless the model adds `--delete-remote --yes`: then it also deletes the folder's Drive files that weren't uploaded. These all go through the same `_write` approval prompt.

Commands that work with a local folder (`drive +pull`, `+push`, `+sync`, `+status`) use the call's own working directory, which starts empty except for the `files` sent with the call and is deleted afterwards. So `+pull` downloads a folder as links, `+push` uploads the files sent with the call, and `+sync` keeps no record of earlier runs.

### Input

For example, `im_write` with:

```json
{
  "command": "+messages-send",
  "flags": ["--chat-id", "oc_xxx", "--text", "Hello team"],
  "files": [{ "name": "report.md", "text": "# Weekly report\n…" }]
}
```

- **`command`**: one of the tool's commands, without the domain.
- **`flags`**: the command's flags, one item per argument. They go straight to lark-cli with no shell, so no quoting or escaping is needed.
- **`files`** (`<area>_write` tools only, optional): files placed in the working directory before the command runs. Use `text` for text and `base64` for binary. Flags refer to them by name, e.g. `--file report.md` or `--content @msg.json`.
- **Files the command writes** come back as download links on your domain, e.g. from `drive +download`, `drive +export` or `note +transcript`. The links expire after 60 minutes by default.

### Examples

| The user asks | The model calls |
|---|---|
| "What's on my calendar today?" | `calendar_read` `+agenda` |
| "Find the Q3 planning doc" | `docs_read` `+search` `["--query", "Q3 planning"]` |
| "Summarize this doc: https://…/docx/…" | `docs_read` `+fetch` `["--url", "https://…"]` |
| "What did we decide in yesterday's design review?" | `vc_read` `+search`, then `minutes_read` `+detail` |
| "Send 'Deploy done' to the release group" | `im_read` `+chat-search` to find the chat, then `im_write` `+messages-send` `["--chat-id", "oc_…", "--text", "Deploy done"]` |
| "Add a Status column to the bugs table" | `base_read` `+table-list`, then `base_write` `+field-create` `["--base-token", "…", "--table-id", "Bugs", "--json", "{\"name\":\"Status\",\"type\":\"select\"}"]` |
| "Show me the architecture diagram in this doc" | `docs_read` `+fetch` to find the whiteboard token, then `whiteboard_read` `+export` `["--whiteboard-token", "…", "--output-type", "preview", "--output", "board.png"]` |
| "Cancel tomorrow's 1:1 with Bob" | `calendar_read` `+agenda` to find it; the model names the event, the user says yes; then `calendar_write` `+delete` `["--event-id", "…"]` |

### What else is refused

- **Bare words after the command.** Only flags may follow it.
- **File paths outside the working directory** that point at places shared between users: `/tmp`, `/var/tmp`, `/dev/shm` and `~/…`. Plain file names work, e.g. `--file report.pdf`.
- **Acting as the app's bot** (`--as bot`), unless you set `allow_bot = true`.

### Changing the commands

The list lives in [`src/commands.js`](src/commands.js). Each line looks like this:

```js
['calendar +agenda', 'read', "your agenda (today by default)", ["calendar:calendar.event:read"]],
```

The parts are the command, its access level, a short description for the model, the scopes it requires, and optionally the scopes it needs only for some flags. Users without all the required scopes don't see the command; the optional ones are asked for at sign-in but never hide it. The access level is `'read'` (only reads) or `'write'` (creates, changes, sends, shares or deletes things; these go in the area's `_write` tool). If lark-cli rates the command `high-risk-write`, also add it to `NEEDS_YES` in the same file: the `_write` tool then adds `--yes` for it. The first word of the command picks the area, and so the tool; a new area gets its own tools (give it a name in `DOMAIN_LABELS`). lark-cli defines the access level and scopes for each command: see the `Risk`, `Scopes` (or `UserScopes`) and `ConditionalScopes` fields in its [`shortcuts/`](https://github.com/larksuite/cli/tree/main/shortcuts) folder, or run `lark-cli schema task.tasks.delete` (for example) for an API command, and copy them from there. `lark-cli <command> --help` also prints the risk. Commands run as the signed-in user, so leave out commands that only work as the app's bot (lark-cli's `AuthTypes` without `user`). Don't add `apps` or `event` commands. `apps` runs git and npm on the server, and `event` starts background processes. After changing the list, restart the service, enable any new scopes on the app, and have users reconnect.

---

## Requirements

- **A Linux server** with a public IP address. Ports 80 and 443 must be reachable, because Caddy needs them to get a certificate. 1 CPU and 1 GB of RAM is plenty.
- **A domain or subdomain** whose DNS points at the server, e.g. `mcp.example.com`.
- **x86-64 or ARM64 (aarch64)**, for the ready-made executable. To [build from source](#from-source) instead, you need **Node.js 22.13 or newer**, installed system-wide.
- **A Feishu and/or Lark developer account**, with permission to create apps in your organization.

---

## Setup

The steps use `mcp.example.com` as the domain; replace it with yours everywhere.

### Deployment at a glance

You don't compile anything on the server. GitHub Actions builds one executable per release, and the server downloads it. This is the whole deployment on a Debian/Ubuntu server, as root (`sudo -i`). Each step is explained in detail below.

**Before you start:** a Feishu and/or Lark app ([step 1](#1-create-the-feishu--lark-app)), a domain pointing at the server, a GitHub token that can read this repository ([step 3](#3-get-the-server)), and at least one [release](https://github.com/hxueh/lark-mcp/releases) with its files. If there is none yet, publish one first: see [releasing](#releasing-a-new-version).

```bash
# 1. Tools, and a user for the service
apt-get install -y gh
useradd --system --home /var/lib/lark-mcp --shell /usr/sbin/nologin lark-mcp
gh auth login --with-token          # paste the GitHub token, then press Ctrl-D

# 2. Download the server
mkdir -p /opt/lark-mcp && cd /opt/lark-mcp
gh release download --repo hxueh/lark-mcp --pattern update.sh --pattern lark-mcp.service --pattern Caddyfile --pattern config.example.toml
sh update.sh

# 3. Settings, in /etc/lark-mcp/config.toml: public_url, secret_key (from: openssl rand -hex 32), and your app's ID and secret
install -d -m 700 /etc/lark-mcp
install -m 600 config.example.toml /etc/lark-mcp/config.toml
nano /etc/lark-mcp/config.toml

# 4. Start it
cp lark-mcp.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now lark-mcp
journalctl -u lark-mcp -n 5         # should say "Listening on 127.0.0.1:8787"

# 5. HTTPS with Caddy (install it first: https://caddyserver.com/docs/install)
sed -i 's/mcp.example.com/YOUR.DOMAIN/' Caddyfile
cp Caddyfile /etc/caddy/Caddyfile && systemctl reload caddy
```

Then add `https://YOUR.DOMAIN/mcp` as a custom connector in Claude or ChatGPT ([step 7](#7-add-the-connector-in-claude-or-chatgpt)).

**To update later:** `sudo sh /opt/lark-mcp/update.sh`. It downloads the newest release, checks it and restarts the service. See [updating](#updating).

**To publish a new version** (for whoever maintains this repository): create a release with a new version tag, such as `v1.1.0`, on GitHub's website or with `git push`. CI builds it and attaches the files. See [releasing](#releasing-a-new-version).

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
   - Enable these **user-identity** (用户身份) scopes. They are exactly what the commands need. You can leave out a whole area you don't want; its commands then just won't work.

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
5. **Set who can use it**
   - Feishu: 版本管理与发布 → 可用范围. Lark: *Version Management & Release → Availability*.
   - Choose which people or departments can use the app. Anyone outside this range can't sign in.
6. **Publish**
   - Create a version and submit it for release. Your organization's admin may need to approve it.
   - Permission and security changes only take effect after a new version is published.

**Which scopes are requested at sign-in.** The server reads your app's settings and requests the scopes that are both **enabled on the app** and **needed by the commands**, plus `offline_access`. Other scopes enabled on the app aren't requested. Scopes the commands need but the app lacks are listed in the log at the first sign-in. Change the app's scopes and the next sign-in picks up the change; the server checks again every 10 minutes. If reading the app's settings fails, the sign-in page shows an error. In that case, list the scopes yourself with `scopes` under `[feishu]` / `[lark]` in the [settings file](#configuration-reference).

> **Who can sign in:** a custom app (自建应用) only accepts users from the organization that created it. To let people from *other* organizations connect, you need a marketplace app (商店应用 / store app), which goes through Feishu/Lark's review. That is outside the scope of this README.

### 2. Prepare the server

The commands below are for Debian/Ubuntu. Adapt the package commands for other distributions.

**Install the GitHub CLI** (`gh`), which downloads the releases:

```bash
sudo apt-get install -y gh
```

On older systems without a `gh` package, follow <https://github.com/cli/cli/blob/trunk/docs/install_linux.md>.

**Create a dedicated user** for the service. It has no login shell, and its home is the data directory:

```bash
sudo useradd --system --home /var/lib/lark-mcp --shell /usr/sbin/nologin lark-mcp
```

### 3. Get the server

Each [release](https://github.com/hxueh/lark-mcp/releases) has a ready-made executable for x86-64 and ARM64 servers. It contains Node.js, the server and lark-cli, so there's nothing else to install. GitHub Actions builds it, checks that it starts, and publishes it (see [releasing](#releasing-a-new-version)).

The repository is private, so the server needs a token to download releases:

1. On GitHub, go to *Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token*.
2. Under **Repository access**, choose **Only select repositories** and pick `hxueh/lark-mcp`.
3. Under **Permissions → Repository permissions**, set **Contents** to **Read-only**. Leave everything else at *No access*.
4. Generate it, then give it to `gh` on the server (paste the token when asked):

   ```bash
   sudo gh auth login --with-token
   ```

Then download the setup files and the executable into `/opt/lark-mcp`:

```bash
sudo mkdir -p /opt/lark-mcp && cd /opt/lark-mcp
sudo gh release download --repo hxueh/lark-mcp --pattern update.sh --pattern lark-mcp.service --pattern Caddyfile --pattern config.example.toml
sudo sh update.sh
```

`update.sh` picks the build for your server's processor, checks its SHA-256 checksum and installs it as `/opt/lark-mcp/lark-mcp`. The first time it runs, the executable unpacks lark-cli into the data directory.

#### From source

To run from the source code instead, you need Node.js. Install Node.js 22 from NodeSource, so it lives at `/usr/bin/node`. Don't use nvm: Node would then live in a home directory, which the service is not allowed to see.

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git
node --version    # must be v22.13 or newer
```

Give the server a read-only **deploy key**:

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

`npm ci` installs the dependencies, and that also downloads the **lark-cli binary** for your platform. In the steps below, the setup files are in `deploy/`, `config.example.toml` is in the top folder, and in the service file you swap the `ExecStart=` line for the one in its comment.

### 4. Configure

The settings live in **`/etc/lark-mcp/config.toml`**, in a folder of their own that only root can open. The file holds the app secrets. systemd reads it as root when it starts the service and hands the service a private copy, so the service account itself never needs to read `/etc/lark-mcp`, and can't.

```bash
cd /opt/lark-mcp
sudo install -d -m 700 /etc/lark-mcp
sudo install -m 600 config.example.toml /etc/lark-mcp/config.toml
openssl rand -hex 32          # copy the output into secret_key
sudo nano /etc/lark-mcp/config.toml
```

Fill in at least the following. To turn a brand off, delete its section or leave its `app_id` empty.

```toml
public_url = "https://mcp.example.com"
secret_key = "<64 hex characters from openssl>"

[feishu]
app_id = "cli_xxxxxxxxxxxx"
app_secret = "xxxxxxxxxxxxxxxx"

[lark]
app_id = "cli_yyyyyyyyyyyy"
app_secret = "yyyyyyyyyyyyyyyy"
```

`install -m 600` has already made the file readable by root only. If you created it another way, run `sudo chown root:root /etc/lark-mcp/config.toml && sudo chmod 600 /etc/lark-mcp/config.toml`.

See the [configuration reference](#configuration-reference) for all settings.

### 5. Run it as a service

```bash
sudo cp /opt/lark-mcp/lark-mcp.service /etc/systemd/system/     # from source: deploy/lark-mcp.service, and change ExecStart=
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
sudo nano /opt/lark-mcp/Caddyfile      # change mcp.example.com to your domain (from source: deploy/Caddyfile)
sudo cp /opt/lark-mcp/Caddyfile /etc/caddy/Caddyfile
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
        proxy_read_timeout 180s;       # longer than command_timeout_seconds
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
4. Optionally, in the connector's tool settings, set the `_read` tools to *Always allow*, and choose for each area's `_write` tool whether to be asked. Areas with delete commands (calendar, im, drive, wiki, sheets, base, task) use their `_write` approval prompt as the only confirmation a delete gets.

**ChatGPT**
1. Go to *Settings → Apps & Connectors → Advanced settings* and turn on **Developer mode**.
2. Back in *Apps & Connectors*, choose **Create**. Enter a name and the connector URL, and select **OAuth** as the authentication.
3. Connect, then choose Feishu or Lark and sign in.

Each person who uses the connector signs in with their own account.

**Try it:** ask *"What's on my Feishu calendar this week?"* or *"List my recent Lark chats."*

---

## Configuration reference

All settings are in **`/etc/lark-mcp/config.toml`**, a [TOML](https://toml.io) file. [`config.example.toml`](config.example.toml) lists every setting with its default. Edit it with `sudo nano /etc/lark-mcp/config.toml`, then restart the service: `sudo systemctl restart lark-mcp`.

General settings come first. Each app's settings go in its own section, `[feishu]` or `[lark]`. A general setting written below a section belongs to that section, so the server refuses it; keep general settings above the first `[section]`. Unknown settings are refused too, so a typo doesn't go unnoticed.

Where the server looks for the file:
1. Under systemd: the private copy the unit hands it (`LoadCredential=`, from `/etc/lark-mcp/config.toml`).
2. The file named by the environment variable `LARK_MCP_CONFIG`, if set.
3. `/etc/lark-mcp/config.toml`.
4. With `npm start` only: `config.toml` in the source folder.

An environment variable named after a setting overrides it: `PORT` for `port`, `FEISHU_APP_ID` for `app_id` under `[feishu]`. The systemd unit uses this to set `DATA_DIR` to `/var/lib/lark-mcp`; otherwise, put settings in the file.

### Required

| Setting | Example | Meaning |
|---|---|---|
| `public_url` | `"https://mcp.example.com"` | The public HTTPS address, with no trailing slash. Must be `https` unless it's `localhost`. |
| `secret_key` | 64 hex characters | Encrypts stored Feishu/Lark tokens. Changing it signs everyone out. |

You also need at least one app (one brand), in its section:

| Setting | Meaning |
|---|---|
| `[feishu]` `app_id`, `app_secret` | Enables **Feishu**, using open.feishu.cn |
| `[lark]` `app_id`, `app_secret` | Enables **Lark**, using open.larksuite.com |

### Optional

| Setting | Default | Meaning |
|---|---|---|
| `scopes` under `[feishu]` / `[lark]` | the needed scopes the app has enabled | A list of scopes to request at sign-in, e.g. `["offline_access", "im:chat:read"]`, instead of reading them from the app. `offline_access` is always added. |
| `allowed_redirects` | Claude's and ChatGPT's callback URLs, plus `localhost 127.0.0.1 [::1]` | Which apps may register as connectors. A list, e.g. `["https://claude.ai/api/mcp/auth_callback", "localhost"]`. Full URLs must match exactly; a bare host (meant for localhost, where clients choose their own port) allows any path and port on exactly that host. `*` allows anything. See [security](#security-model). |
| `allowed_users` | `[]` (anyone) | Who may use the server. A list of each person's `open_id`, `union_id`, `user_id` or email, e.g. `["alice@example.com", "ou_1234…"]`, compared without regard to case. Anyone else gets a refusal page when they sign in, which shows the ID to add, and the server log lists all their IDs. Emails only match if the app has `contact:user.email:readonly` enabled, and `user_id` needs `contact:user.employee_id:readonly`; when `allowed_users` is set, these are asked for at sign-in if enabled (add them yourself if you set `scopes`). `open_id` always works, but differs per app. The list is checked on every request, so removing someone takes effect after a restart. Empty lets in anyone who can sign in to your apps. |
| `allow_bot` | `false` | Lets users run commands as the app's **bot** (`--as bot`). Every connected user would then be able to act as the bot. |
| `command_timeout_seconds` | `120` | A command is stopped after this long. |
| `max_output_kb` | `200` | Output beyond this is cut off, and the model is told to narrow it, e.g. with `--jq` or paging. |
| `max_upload_mb` | `10` | Total size of the `files` in one call. |
| `max_command_files_mb` | `500` | Files one command may write. The command is stopped if it goes over. |
| `max_downloads_mb` | `2000` | Total size of all download links held at once. When full, new files aren't kept until old links expire. |
| `max_concurrent` | `8` | lark-cli commands running at once, server-wide. Others wait their turn. |
| `max_concurrent_per_user` | `3` | Commands one person can run at once. |
| `download_ttl_minutes` | `60` | How long download links work. |
| `port`, `host` | `8787`, `"127.0.0.1"` | Where the server listens. Keep `HOST` on localhost behind a proxy. |
| `data_dir` | `data` next to the executable, or in the source folder (the service sets `/var/lib/lark-mcp`) | Database, temporary working directories and downloads. The executable also unpacks lark-cli here, into `bin/`. |
| `lark_cli_path` | the one built into the executable, or installed by npm | Use a different lark-cli binary. |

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

To update to the newest release:

```bash
sudo sh /opt/lark-mcp/update.sh
```

It downloads the executable, checks it, replaces the old one and restarts the service. To install a particular release, or go back to an earlier one, name it: `sudo sh /opt/lark-mcp/update.sh v1.0.0`. Read the release notes first: if `lark-mcp.service` changed, download it again and copy it to `/etc/systemd/system/` as in [step 5](#5-run-it-as-a-service), then run `sudo systemctl daemon-reload`.

Each release includes the lark-cli version from `package-lock.json`. To update lark-cli, update it in the repository (`npm update @larksuite/cli`) and make a new release.

**From source:**

```bash
cd /opt/lark-mcp
sudo GIT_SSH_COMMAND="ssh -i /root/.ssh/lark-mcp" git pull
sudo npm ci --omit=dev
sudo systemctl restart lark-mcp
```

### Releasing a new version

Servers install from GitHub releases, so a change reaches them only once it is merged into `main` **and** released. The workflow in [`.github/workflows/build.yml`](.github/workflows/build.yml) does the building; you only choose a version number and start it.

**1. Pick the version.** Use `vMAJOR.MINOR.PATCH`, one higher than the [latest release](https://github.com/hxueh/lark-mcp/releases): the first release is `v1.0.0`. Raise the last number for fixes, the middle one for new features, and the first one when servers must change something by hand to upgrade (say so in the release notes, e.g. "copy the new `lark-mcp.service`").

**2. Start the release**, in either of these ways:

- **On GitHub's website:** open *Releases → Draft a new release*. Under *Choose a tag*, type the new version (e.g. `v1.0.0`) and choose *Create new tag on publish*. Leave the target as `main`, click *Generate release notes*, and then *Publish release*.
- **From a clone of the repository** with push access:

  ```bash
  git checkout main && git pull
  git tag v1.0.0
  git push origin v1.0.0
  ```

**3. Wait for the build** (a few minutes). Follow it under the repository's *Actions* tab, in the *Build* run for that tag. It builds both executables, starts each one to check that it works (the ARM64 one under emulation), and only then adds the files to the release. If you created the release on the website, the files appear in it at the end; otherwise the workflow creates the release.

**4. Check the release.** It should have these files:

| File | What it is |
|---|---|
| `lark-mcp-linux-x64`, `lark-mcp-linux-arm64` | The executables, for x86-64 and ARM64 servers |
| `lark-mcp-linux-x64.sha256`, `lark-mcp-linux-arm64.sha256` | Their checksums, which `update.sh` checks |
| `update.sh`, `lark-mcp.service`, `Caddyfile`, `config.example.toml` | The setup files used in [deployment](#deployment-at-a-glance) |

If the build fails, the release has no executables and servers can't install it. Fix the problem on `main`, delete the release and its tag on GitHub, and release again.

**5. Update the servers:** on each one, `sudo sh /opt/lark-mcp/update.sh` (see [updating](#updating)).

The same workflow also runs for every pull request and push to `main`, without releasing anything, so a broken build shows up before it is merged. Those builds can be downloaded from the run's page for 14 days, for testing.

To build an executable yourself, on Linux: `npm ci`, then `npm run build` (or `npm run build -- --arch arm64`). It is written to `dist/`. `npm run smoke-test dist/lark-mcp-linux-x64` checks that it starts.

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

Back up `/var/lib/lark-mcp/lark-mcp.db` and `/etc/lark-mcp/config.toml` together. The stored tokens can't be decrypted without `secret_key`. Losing the database only means everyone signs in again.

### Changing the domain

1. Update `public_url`.
2. Update the redirect URL in each app's security settings, and publish a new version.
3. Update the Caddy or nginx config.
4. Restart the service.
5. Remove the connector in Claude/ChatGPT and add it again with the new URL.

---

## Security model

**Secrets at rest**
- Feishu/Lark user tokens are encrypted with AES-256-GCM, using a key derived from `secret_key`.
- Codes and tokens this server issues to connectors are stored only as SHA-256 hashes.
- App secrets stay in `/etc/lark-mcp/config.toml`, in a folder only root can open. When the service starts, systemd hands it a private copy that no other account can read.

**Isolation between users and from the server**
- Each command is a separate `lark-cli` process. It receives only the calling user's token, through environment variables, and it has a fresh working directory that is deleted afterwards. Its own temporary files go into that call's private folder.
- The process is started directly, with no shell, so arguments can't inject commands.
- Only the listed commands can run, and lark-cli gets an empty `PATH`, so it can't start other programs such as `git`, `npm` or `npx`.
- lark-cli only lets commands use local files in its working directory, `/tmp` and `~/files`. The last two would be shared between users, so:
  - the systemd unit gives the service an empty, read-only `/tmp`;
  - the server makes sure `~/files` can't exist in the service account's home;
  - the server refuses arguments that point at those places.
  
  As a result, one user can't read another user's files, the database or the settings file.
- The systemd unit blocks connections to private networks and cloud metadata services. Commands that fetch a URL therefore can't reach anything only the server can see. lark-cli also has its own check for this.
- The systemd unit also makes the system read-only except for the data directory, hides home directories, blocks privilege escalation, and caps memory and the number of processes.

**Who can act as whom**
- Commands always run as the signed-in user, limited by that user's own Feishu/Lark permissions and the scopes they approved.
- Deleting is possible, but only through the `<area>_write` tools, which clients ask about before each call unless the user turns that off. To take deleting away entirely, remove the delete commands (most are in `NEEDS_YES`) from `src/commands.js` and restart.
- With `allowed_users` set, only the people on it can sign in or keep using the server.
- Bot identity is off unless `allow_bot = true`. Without the app secret, lark-cli itself refuses bot commands.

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
| Service won't start: `Missing required setting …` or `Configure at least one app` | A required value in `/etc/lark-mcp/config.toml` is empty or missing. |
| Service won't start: `unknown setting …` | A typo, or a general setting written below `[feishu]` or `[lark]`: move it above the first section. |
| Service won't start: `isn't valid TOML` | Check the line the message names. Text values need quotes: `public_url = "https://…"`. |
| Service won't start: `Failed to set up credentials` / `status=243/CREDENTIALS` | `/etc/lark-mcp/config.toml` is missing. Create it as in [step 4](#4-configure). On systemd older than 247, `LoadCredential=` isn't supported; use a newer distribution. |
| Service won't start: `Issuer URL must be HTTPS` | `public_url` must start with `https://` (only `localhost` may use `http`). |
| `env: 'node': No such file or directory` in `journalctl` | From source only: Node isn't at a system path. Install it from NodeSource (see [from source](#from-source)), not nvm. |
| `update.sh`: `HTTP 404` or `release not found` | `gh` isn't signed in with a token that can read this repository, or there is no release yet. Check `sudo gh auth status` (see [step 3](#3-get-the-server)) and the [releases page](https://github.com/hxueh/lark-mcp/releases) (see [releasing](#releasing-a-new-version)). |
| `update.sh`: `no assets match the file pattern` | The newest release has no executables: its build is still running, or failed. Check the *Actions* tab; see [releasing](#releasing-a-new-version). |
| `Exec format error` | The executable is for a different processor. Run `update.sh` again, which picks the right one. |
| Claude/ChatGPT says it can't connect | Open `https://mcp.example.com/` in a browser. If it doesn't load, check DNS, the firewall (ports 80/443), Caddy (`journalctl -u caddy`) and the service. |
| Registration fails: `Redirect URI not allowed: <url>` | That client's callback URL isn't in `allowed_redirects`. This can happen if Claude or ChatGPT change their callback URL. Add the exact URL from the message to `allowed_redirects`, keeping the defaults, and restart. |
| `Finish signing in in the same browser where you started` | The sign-in was continued in a different browser, or with cookies blocked. Start again from Claude/ChatGPT and finish in the browser that opens. |
| DNS or connection errors in the log right after installing | The unit blocks private networks. If your server's DNS resolver has a private address, use systemd-resolved (Ubuntu's default), or remove that range from `IPAddressDeny` in the unit. |
| `Too many requests at once` / `commands running` | One person has more than the allowed number of requests or commands open. Wait, or raise `max_concurrent_per_user`. |
| `[files not kept]` / `[stopped: the command wrote more than …]` | A command wrote more files than `max_command_files_mb`, or the server is holding `max_downloads_mb` of download links. Narrow the command, wait for links to expire, or raise the limit. |
| Sign-in page: `Could not read the scopes enabled on the … app` | Either the App ID or Secret is wrong, or the app can't read its own settings. Check the credentials, or set `scopes` under `[feishu]` / `[lark]`. |
| Feishu/Lark shows error **20029** | The redirect URL isn't registered. Add `https://mcp.example.com/oauth/callback` to the app's security settings exactly, and publish. |
| Feishu/Lark shows error **20027** | A requested scope isn't enabled on the app. Enable it, or remove it from `scopes` in the settings file, and publish. |
| Error **20010** / **20009**, or "no permission to use the app" | The user is outside the app's availability range (可用范围), or the app isn't published or installed in their organization. |
| Users must reconnect every ~2 hours, and the log says `No refresh token issued` | Enable `offline_access` and **Refresh user_access_token** on the app, then publish a new version. Users then reconnect once. |
| A command fails with **99991679** / `permission_violations` | The user's sign-in lacks the scope this API needs. Enable the scope on the app, publish, and have the user disconnect and reconnect so they approve it. |
| The log says `Scopes not enabled on the app` | The commands that need those scopes won't work. Enable them on the app (see [step 1](#1-create-the-feishu--lark-app)), publish, and have users reconnect. |
| `"…" isn't available here` | That command isn't on the list. See [changing the commands](#changing-the-commands). |
| `[output truncated …]` | The command returned more than `max_output_kb`. Ask for less, e.g. with `--jq`, paging or filters, or raise the limit. |
| `[stopped after 120s]` | The command took too long. Narrow it or raise `command_timeout_seconds`, and the proxy timeout too. |
| File upload fails through nginx with `413` | Raise `client_max_body_size`. |
| Everyone was signed out after a change | `secret_key` was changed, or the database was deleted. Users just sign in again. |

---

## Limitations

- **Custom apps work only within their own organization.** See the note in [step 1](#1-create-the-feishu--lark-app).
- **One app per brand.** The server supports one Feishu app and one Lark app at a time.
- **A chosen set of commands.** Only the commands in `src/commands.js` are available. There are no raw API calls beyond the two delete commands, and no commands that only work as the app's bot.
- **No long-running commands.** Commands are stopped at the timeout.
- **Linux only.** The ready-made executables are for Linux on x86-64 and ARM64. Elsewhere, run from source.
- **Single process.** Sign-in state and the command queue live in one Node process and one SQLite file. Run one instance; it comfortably serves a team.

---

## Running locally

To try it on your own machine, put `http://localhost:8787/oauth/callback` in the app's redirect URLs and publish. Then:

```bash
git clone git@github.com:hxueh/lark-mcp.git && cd lark-mcp
npm install
cp config.example.toml config.toml     # set public_url = "http://localhost:8787", a secret_key, and your app credentials
npm start
```

Running this way leaves out the protections that come from the systemd unit (see [step 5](#5-run-it-as-a-service)). It's fine for trying the server yourself, but don't share it with other people this way.

Connect an MCP client that supports OAuth, e.g. [MCP Inspector](https://github.com/modelcontextprotocol/inspector), to `http://localhost:8787/mcp`. Claude and ChatGPT connectors need a public HTTPS URL. For a quick test you can use a tunnel such as `cloudflared tunnel --url http://localhost:8787`. In that case, set `public_url` and the app's redirect URL to the tunnel address.

---

## Project layout

```
src/
  index.js      HTTP server: OAuth endpoints, /mcp, /files downloads, cleanup timer
  config.js     The settings, checked, with their defaults
  settings.js   Finds and reads config.toml
  oauth.js      Authorization server for connectors; hands sign-in to Feishu/Lark
  upstream.js   Feishu/Lark OAuth: code exchange, token refresh, user info, scope discovery
  commands.js   The commands on offer, whether each reads, writes or deletes, and the scopes they need
  tools.js      The MCP tools (<area>_read, <area>_write, lark_help) and argument checks
  larkcli.js    Runs lark-cli in a private working directory; download links
  store.js      SQLite database, encryption, token helpers
  pages.js      The sign-in pages
  runtime.js    The single-file build: its built-in files, and unpacking lark-cli
scripts/
  build.mjs          Builds the single-file executable
  smoke-test.mjs     Checks that a built executable starts and works
deploy/
  lark-mcp.service   systemd unit
  Caddyfile          HTTPS reverse proxy
  update.sh          Installs or updates the executable from a release
.github/workflows/
  build.yml          Builds and tests the executables; publishes releases for version tags
config.example.toml  All settings, with comments
```

**Dependencies:** [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk) (MCP and OAuth server), `express`, `zod`, [`smol-toml`](https://github.com/squirrelchat/smol-toml) (reads the settings file), and [`@larksuite/cli`](https://github.com/larksuite/cli). SQLite comes built into Node.js. Building the executable also uses `esbuild` and `postject`.

## License

MIT
