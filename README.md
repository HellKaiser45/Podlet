<p align="center">
  <img src="podlet-logo.png" width="180" alt="Podlet logo" />
</p>

# Podlet

*Scriptable, headless-capable AI agent orchestration — a self-hosted orchestrator for specialized agents, with a CLI first and a web UI when you want one.*

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Bun](https://img.shields.io/badge/runtime-Bun-black.svg)
![CLI](https://img.shields.io/badge/CLI-podlet-informational.svg)

---

Podlet runs specialized agents — each with its own model, prompt, skills and MCP
servers — against a sandboxed workspace. Drive it from a terminal with the
`podlet` CLI, from scripts and CI, or open the web UI when you want to watch a
run and approve tool calls by hand. The web UI is **optional**: everything the
UI does goes through the same gateway, and the same `/v1` HTTP API the CLI uses.

---

## See it in action

<p align="center">
  <img src="docs/demo/podlet-ui.gif" width="820" alt="Podlet web UI — open a chat, type a prompt, watch the reply stream in live" />
</p>

<p align="center"><em>Web UI (<code>podlet --start-ui</code>) — a real session recorded from the app: type a prompt, send it, and watch the reply stream in with the agent's activity panel underneath.</em></p>

<table align="center">
  <tr>
    <td><img src="docs/screenshots/ui-roster.png" alt="Podlet web UI — the agent roster" /></td>
    <td><img src="docs/screenshots/ui-chat.png" alt="Podlet web UI — a finished exchange with the reply and the Agent Activity panel" /></td>
  </tr>
  <tr>
    <td align="center"><em>Agent roster — each agent with its model, skills and MCP servers.</em></td>
    <td align="center"><em>A finished exchange — the reply, the agent's activity, and the same composer for the next turn.</em></td>
  </tr>
</table>

<p align="center">
  <img src="docs/demo/podlet-cli.gif" width="820" alt="podlet CLI — serve --ui, run a prompt, then sessions list, runs list and runs show --json" />
</p>

<p align="center"><em><code>podlet</code> CLI — a captured session: <code>run</code>, <code>sessions list</code>, <code>runs list</code>, <code>runs show --json</code>.</em></p>

---

## Quick Start

### One command

**Never used a terminal?** It is just a window where you type (or paste) a
command. Pick your system:

**Windows**

1. Press the Windows key on your keyboard and type `PowerShell`.
2. Open **Windows PowerShell** (not *Windows PowerShell ISE*).
3. Click inside the window, copy the command below, right-click to paste it, then press Enter.
4. If a blue "Administrator" banner appears, close it — a normal window works fine.

**macOS**

1. Open Launchpad, then the **Other** folder (or Applications → Utilities).
2. Open **Terminal**.
3. Copy the command below, paste it, press Enter.

**Linux**

1. Open **Terminal** (often Ctrl+Alt+T).
2. Copy the command below, paste it, press Enter.

It runs for a few minutes and prints `[podlet] ...` lines while it works. When
it has worked, a browser window opens on Podlet, and the terminal shows a QR
code and a link for your phone.

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/HellKaiser45/Podlet/main/scripts/install.ps1 | iex
```

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/HellKaiser45/Podlet/main/scripts/install.sh | bash
```

- **Already installed Podlet before?** Run the same command again — it updates
  Podlet in place.
- The installer also sets up the small helper tools MCP servers need (uv/uvx
  and Node/npx) automatically when they are missing — there is no manual step.

That's the whole install. The installer downloads everything it needs — Bun,
Python, and Podlet itself — sets up `~/.podlet`, builds the web UI, and opens
Podlet in your browser when it is ready. There is nothing to install first.

When the browser opens, add your first model: **Models → New**, pick a
provider, paste an API key. The key is saved for you — no file editing.

<p align="center">
  <img src="docs/screenshots/ui-models.png" width="820" alt="Podlet web UI — the Models panel with a provider, model id and API key field" />
</p>

<p align="center"><em>The Models panel — pick a provider, choose the model, paste your key.</em></p>

After that:

```bash
podlet --start-ui                  # gateway + agent core + web UI on http://localhost:3000 (opens your browser)
podlet run "summarise README.md"   # headless one-shot run (starts the stack if needed)
```

`podlet --start-ui` (alias of `podlet serve --ui`) starts the gateway, the
Python agent core and serves the built web app — all on one port — and opens
the browser (`--no-open` suppresses that). `podlet run` and the other client
commands auto-start a headless stack if none is running.

Already have the repo? `bun run setup` does the same preparation from source
(`--reset` re-seeds `~/.podlet`, `--no-build` skips the web build, `--no-link`
skips putting `podlet` on your `PATH`, `--open-ui` opens the UI when done).

**Already cloned?** Run `bun run setup` once, then `podlet --start-ui` — `--ui` is a flag of `podlet serve` (`podlet serve --ui`); the top-level alias is `--start-ui`.

> [!NOTE]
> `podlet --start-ui` serves the *built* frontend bundle (`apps/web/dist`, built
> by the installer); rebuild it with `bun run build` after changing web code.

---

## From your phone

The gateway binds your LAN (`0.0.0.0`) by default. Loopback —
`http://localhost:3000` — needs nothing.

- **Opening it on your phone:** the web UI shows a **Use on your phone** panel
  whose big QR is the HTTPS pairing URL — scan it. The panel also has a
  "Without HTTPS (chat only — no microphone)" link for the plain listener. On
  a headless box the terminal prints the pairing URL and a QR for both http
  and https at startup instead. Any device that has that URL is paired. The
  panel itself is loopback-only, since the endpoint hands out the token.
- **Running it in the background:** `podlet service install` sets Podlet up as
  a per-user service — a systemd user unit + linger on Linux, a LaunchAgent on
  macOS, a Startup `.cmd` on Windows — so it survives logout and reboot. No
  `sudo`.
- **Phone microphone needs HTTPS — and it is on by default:** the gateway
  serves the plain listener on `port` and a TLS listener with a self-signed
  certificate on `port + 1`, so the phone microphone works with no extra flag.
  The phone warns once on that certificate — accept it (Advanced → Proceed).
  Chrome forgets that acceptance after about 7 days, so you re-accept roughly
  weekly. Set `"https": false` in `config.json` to turn the TLS listener off;
  `podlet serve --https` (or `PODLET_HTTPS=1`) forces it on. A certificate
  signed by a local CA (`mkcert`) removes the warning entirely if you want
  that.
- **Networks you do not control** (cafe, airport, hotel): some routers block
  device-to-device traffic, so the phone may not reach the machine at all.
  Use a tunnel (Tailscale, WireGuard) there.
- **Firewall:** the first LAN start may trigger the OS firewall prompt; on
  Linux, `sudo ufw allow 3000/tcp`.

---

## CLI

`podlet` is the scriptable front door to the gateway: an HTTP + SSE client, plus
a launcher for the gateway process itself.

<p align="center">
  <img src="docs/assets/cli-terminal.svg" width="820" alt="Terminal session showing podlet run, podlet sessions list and podlet runs attach output" />
</p>

### Command reference

| Command | Purpose |
|---|---|
| `podlet serve [--ui] [--port N] [--no-core] [--no-open]` | Boot the gateway + Python agent core in the foreground. `--ui` also serves the built web app (`apps/web/dist`) and opens the browser (`--no-open` suppresses it); plain `serve` is headless. `--no-core` skips the agent core (when it runs elsewhere). Writes `~/.podlet/gateway.json`. |
| `podlet --start-ui [--no-open]` | Alias for `podlet serve --ui` — gateway + agent core + web UI in one process. |
| `podlet run [prompt] [-p PROMPT]` | One-shot run to completion. |
| `podlet sessions list [--json]` | List sessions (id, state, created, preview). |
| `podlet sessions show <id>` | Human summary of a session and its history. |
| `podlet sessions export <id> [--out FILE]` | Full session export JSON (stdout, or written to `FILE`). |
| `podlet sessions prune --older-than DAYS` | Delete sessions older than `DAYS` (409 refused while a run is working/blocked). |
| `podlet runs list [--session ID] [--json]` | List runs. |
| `podlet runs show <id> [--json]` | Show one run (status + result). |
| `podlet runs attach <id>` | Live-tail a run's events, human-readable on stderr; prompts for approvals on a TTY. |
| `podlet agents list [--json]` | List configured agents. |
| `podlet skills list [--json]` | List installed skills. |
| `podlet skills add <source> [--skill NAME] [--list] [--force] [--json]` | Install a skill in one line from a repo, a folder or a `SKILL.md` file. |
| `podlet mcps list [--json]` | List configured MCP servers: transport, status (running/stopped/invalid), tool count. |
| `podlet mcps show <name> [--json]` | One server: the stored config (placeholders never resolved), its status, tools and surfaces. |
| `podlet mcps add <name> ...` | Add a server: `--url URL [--transport sse\|http] [--header K=V]...` (remote) or `--command CMD [--arg VALUE]... [--env K=V]...` (stdio). |
| `podlet mcps remove <name> [--yes] [--cascade]` | Remove a server (a 409 names the agents that use it; `--cascade` detaches them). |
| `podlet mcps start\|stop <name>`, `podlet mcps auth <name>` | Connect, disconnect, or authorize (OAuth) a server. |
| `podlet mcps resources <name> [--json]` | Resources, resource templates and prompts of a running server. |
| `podlet --help`, `podlet help [cmd]`, `podlet <cmd> --help` | Usage. |

### `run` flags

| Flag | Meaning |
|---|---|
| `--output-format text\|json\|stream-json` | stdout format. Default `text`. |
| `--approval-mode ask\|auto-all\|deny-all` | Overrides the gateway's [Approvals](#approvals) setting for this run. Default: the setting in the Settings page / `config.json` (out of the box: accept everything). |
| `--agent ID` | Agent id (default `default`). |
| `--session ID` / `--resume ID` | Continue a specific session (aliases). |
| `--continue` | Continue the latest session. Cannot be combined with `--session`. |
| `--timeout SECS` | Interrupt the run and exit `4` after `SECS`. |
| `--remote URL` | Talk to a gateway at `URL` instead of discovery. Works on all client commands. |

### Output formats and stdout discipline

For `run` and `attach`, **stdout carries only results/JSONL**; all logs,
progress and interactive prompts go to **stderr**. That makes `podlet` safe to
drop into a pipeline.

- `text` — prints only the final `result` string from the `CliResultRecord`.
- `json` — prints the full `CliResultRecord` JSON (with trailing newline):
  `subtype`, `isError`, `result`, `stopReason`, `numTurns`, `usage`.
- `stream-json` — prints each `CliEvent` as one JSONL line as it arrives (no
  final summary line). Events include `run_started`, `message_delta`,
  `tool_started`, `tool_finished`, `approval_requested`, `approval_resolved`,
  `run_finished` and `error`, each stamped with a monotonic per-run `seq`.
- `attach` — human-readable event lines on stderr; nothing on stdout.

### Sessions: list, show, export, prune

```bash
podlet sessions list                      # id, state, created, preview
podlet sessions show 0198f0c4-1f5a-7b3e-9d2c-0a1b2c3d4e5f
podlet sessions export <id> --out session.json
podlet sessions prune --older-than 30     # days; 409 if a run is working/blocked
```

Continue a session in a follow-up invocation:

```bash
podlet run "now add tests" --continue           # latest session
podlet run "now add tests" --resume <sessionId>  # a specific session
```

`--resume` is an alias of `--session`; `--continue` picks the latest session
and cannot be combined with `--session`.

### Live attach

```bash
podlet runs list                       # recent runs
podlet runs list --session <sessionId>
podlet runs show <runId>               # status + result
podlet runs show <runId> --json
podlet runs attach <runId>             # tail events live; prompts for approvals on a TTY
```

`run` and `attach` consume `GET /v1/runs/:id/events?since=N` (SSE). The client
tracks the highest `seq` it has seen and, on a dropped connection, reconnects
with `?since=lastSeq` using bounded exponential retries, deduping replayed
events.

### MCP servers

`mcp.json` is edited from the terminal with `podlet mcps` — the same gateway API
the MCP panel uses. A `${VAR}` placeholder in a header is shown as stored, never
resolved.

```bash
podlet mcps list                              # name, transport, status, tool count, url/command
podlet mcps list --json                       # { name, config, running?, error? } per server
podlet mcps show linear                       # stored config, status, tools and surfaces
podlet mcps add linear --url https://mcp.linear.app/mcp --transport http
podlet mcps add internal --url https://mcp.internal.example/sse \
  --header "Authorization=Bearer ${INTERNAL_MCP_TOKEN}" --header X-Tenant=acme
podlet mcps add context7 --command bunx --arg @upstash/context7-mcp --env LOG_LEVEL=warn
podlet mcps start linear                      # a 401 prints: podlet mcps auth linear
podlet mcps auth linear                       # OAuth; opens the browser on a loopback gateway
podlet mcps resources linear [--json]         # resources, resource templates, prompts
podlet mcps stop linear
podlet mcps remove linear --yes               # a 409 names the agents; --cascade detaches them
```

`--transport` defaults to `sse` (a bare `url` means HTTP+SSE); `http` is
Streamable HTTP and has to be asked for, exactly as in `mcp.json`.

`podlet mcps auth` prints the authorization URL and opens a browser only when the
gateway is loopback: the OAuth callback is a route on the gateway, so with
`--remote URL` the browser has to be able to reach that host.

### Gateway discovery and auto-start

Client commands (`run`, `sessions`, `runs`, `agents`, `skills`, `mcps`) resolve a
gateway in this order:

1. `--remote URL`, if given (health-checked, never spawns anything).
2. Otherwise read `~/.podlet/gateway.json` and health-check the URL.
3. If it is absent or unhealthy, spawn a detached headless `podlet serve` (a bun
   subprocess logging to `~/.podlet/logs/gateway.log`) and wait, bounded (~20s),
   for it to answer.

### Exit codes

Shared with the gateway contract (`apps/gateway/src/cli/exit-codes.ts`):

| Code | Meaning |
|---|---|
| `0` | ok |
| `1` | general error |
| `2` | usage error (unknown command/flag, bad arguments) |
| `3` | denied by policy |
| `4` | timeout (`--timeout SECS`) |
| `5` | interrupted |
| `130` | SIGINT (the CLI sends `POST /v1/runs/:id/interrupt` first) |

### In a pipeline

Because stdout is results-only and the exit code is derived from the run's
result record, `podlet` composes like any other Unix tool:

```bash
podlet run "summarise CHANGELOG.md" \
  --approval-mode deny-all \
  --output-format json \
  | jq -r '.result'

# fail the job on an error run or a non-zero exit
podlet run "run the test suite" --approval-mode auto-all --output-format json \
  | jq -e '.isError == false' > /dev/null
```

Read one event per line as the run streams:

```bash
podlet run "refactor the parser" --output-format stream-json \
  | jq -c 'select(.type == "tool_started") | .toolName'
```

> [!NOTE]
> Package-level docs — every flag, the event contract and the client
> implementation notes — live in [`apps/cli/README.md`](apps/cli/README.md).

---

## Architecture

<p align="center">
  <img src="docs/assets/architecture.svg" width="820" alt="Podlet architecture: CLI, web UI and scripts talk to the Elysia gateway over /v1 REST and SSE; the gateway drives the Python agent core, which runs tools in a sandboxed workspace" />
</p>

Podlet is two processes and one state owner:

- **Clients** — the web UI (SolidJS), the `podlet` CLI, and your own scripts all
  speak the same `/v1` REST + SSE surface. Nothing client-side holds state.
- **Gateway** (Bun + Elysia) is the **single writer** of state. It exposes
  `/v1` runs, decisions, interrupts, sessions and agents; streams run events
  over SSE with `?since=N` cursors; honours an `Idempotency-Key` on run
  creation; and owns the approval policy. Runs and their `run_events` live in
  SQLite, so a run can be replayed, resumed or attached to after a reconnect.
- **Agent core** (Python, LiteLLM) executes the agent loop: prompts, models,
  skills, MCP servers and sub-agent delegation.
- **Sandboxed runs** — every run gets a per-run `workspace/` and `artifacts/`
  directory, and shell commands pass through a cross-platform command guard
  (see [Sandboxing & Security](#sandboxing--security)).

Because the UI and the CLI go through the same gateway, the two are
interchangeable mid-run. The web topbar has a **Copy CLI** button that copies

```bash
podlet run --resume <sessionId>
```

so a conversation you started in the browser can be continued in a terminal —
or the other way around.

---

## Configuration

**How configuration gets there:** the repo ships a `.podlet/` seed folder — default `config.json`, `models.json`, `mcp.json`, agents, skills, and an empty `.env` template. On the first `bun run setup` (or first run of the installer), that seed folder is copied to `~/.podlet/`, which becomes the live config directory the running app reads from thereafter.

You normally never touch these files — the web UI edits them for you (Models,
MCPs, Skills, Agents, Settings). You can still edit them by hand:

- **Before first setup:** edit the repo's `.podlet/` seed — your changes carry over in the copy.
- **After:** edit `~/.podlet/` directly at any time — this is what the running app reads.

**Where is my data?** Everything lives in `~/.podlet` on your machine:
configuration, agents, skills, chat history and generated files.
On Windows: `C:\Users\<user>\.podlet`. On Linux: `/home/<user>/.podlet`. On
macOS: `/Users/<user>/.podlet`. The folder is hidden — show hidden files in
your file explorer to see it.

### `config.json`

<details>
<summary>Full default config (click to expand)</summary>

```json
{
  "server": {
    "port": 3000,
    "host": "0.0.0.0",
    "pythonPort": 8000,
    "webPort": 3002,
    "https": true
  },
  "database": {
    "path": "podlet.db"
  },
  "features": {
    "approvals": "auto-all"
  }
}
```

</details>

| Field | Type | Default | Effect |
|---|---|---|---|
| `server.port` | number | `3000` | Gateway API port. |
| `server.host` | string | `"0.0.0.0"` | Bind address. The default binds your LAN; `127.0.0.1` restricts it to this machine. Requests from other devices need the pairing token. |
| `server.pythonPort` | number | `8000` | Python backend port. |
| `server.webPort` | number | `3002` | Web UI dev port (Vite dev server only; the served app does not use it). |
| `server.https` | boolean | `true` | Also serve HTTPS on port+1 with a self-signed cert, so the phone microphone works. `"https": false` disables the TLS listener; `podlet serve --https` / `PODLET_HTTPS=1` forces it on. |
| `server.publicUrl` | string | (none) | Advertised URL the phone should open, e.g. `http://podlet.local:3000`. Overrides the detected LAN address in the pairing URL/QR and the cert SAN. Use it on a homeserver with DHCP. |
| `database.path` | string | `"podlet.db"` | SQLite file name inside `~/.podlet`. |
| `features.approvals` | string | `"auto-all"` | What happens before an agent changes a file or runs a command. See [Approvals](#approvals). Editable in the **Settings** page. |

### `.env`

API keys live in `~/.podlet/.env`, one per provider (`OPENAI_API_KEY=...`, `ANTHROPIC_API_KEY=...`, ...). The variable name is derived from the provider — `openrouter` → `OPENROUTER_API_KEY` — so the model editor writes the value you paste there for you. You can also edit the file by hand; the Python core reads it on every request, so edits apply without restarting.

### `models.json`

Maps the model ids used by agents to actual provider models. The Models panel
in the UI is the friendlier way to do this; this is the file it edits:

```json
{
  "fast": { "provider": "openrouter", "model": "zai/glm-4.6" },
  "smart": { "provider": "anthropic", "model": "claude-sonnet-4-20250514" }
}
```

For a provider litellm knows, `provider` + `model` is all that is needed: litellm resolves the key itself from `<PROVIDER>_API_KEY`. `base_url` and `api_key_name` are for custom endpoints only — a provider not officially supported by [litellm](https://docs.litellm.ai/docs/providers), or a provider whose variable name differs (`fireworks_ai` → `FIREWORKS_AI_API_KEY`, `cohere` → `CO_API_KEY`).

**`request_body`** — optional, per model. A plain JSON object merged shallowly into the LiteLLM call on every request: a key you set replaces the one Podlet sends, and nested objects (`extra_body`, `extra_headers`, …) are passed through untouched. It is the escape hatch for provider switches litellm has no parameter for:

```json
{
  "fast": {
    "provider": "openai",
    "model": "gpt-5",
    "request_body": { "extra_body": { "enable_search": true } }
  }
}
```

Keys Podlet owns — `model`, `messages`, `stream`, `tools`, `functions`, `input`, `api_key`, `api_base` — are rejected with a 422 so a model entry cannot break the request, and so is anything over 8 KB once serialized.

Agent files reference these entries by key (`"model": "smart"`) — see [Agent Configuration](#agent-configuration) below.

### `mcp.json`

Declares MCP servers; the default set ships `context7` (documentation lookups) and `ddg-search` (web search). The **MCPs** panel in the UI edits the same file:

<p align="center">
  <img src="docs/screenshots/ui-mcps.png" width="820" alt="Podlet web UI — the MCPs panel showing the ddg-search server config" />
</p>

<p align="center"><em>The MCPs panel — add a server with a name, command and arguments; `Start` runs it.</em></p>

An entry is one of two families — a local **stdio** server started as a child
process, or a **remote** server reached over HTTP:

```jsonc
{
  "mcpServers": {
    // stdio — a child process on this machine
    "context7": {
      "command": "bunx",
      "args": ["@upstash/context7-mcp"]
    },

    // remote — Streamable HTTP; `type: "http"` has to be written out
    "linear": {
      "type": "http",
      "url": "https://mcp.linear.app/mcp",
      "auth": { "method": "oauth" }
    },

    // remote — no `type`: a bare `url` means the legacy HTTP+SSE transport
    "internal": {
      "url": "https://mcp.internal.example/sse",
      "headers": { "Authorization": "Bearer ${INTERNAL_MCP_TOKEN}", "X-Tenant": "acme" }
    }
  }
}
```

| `type` | Transport | How it is written |
|---|---|---|
| omitted, with `command` | stdio | `command` alone implies it. |
| omitted, with `url` | `sse` (legacy HTTP+SSE) | The default for a bare `url`. |
| `"sse"` | legacy HTTP+SSE | Same as omitting it. |
| `"http"` | Streamable HTTP | Must be written explicitly; `streamable-http`, `streamableHttp` and `streamable_http` are accepted as aliases. |

Every field is validated when the file is loaded: an entry carrying both a
`command` and a `url`, a `type` that contradicts the entry, or an unknown key is
rejected with the server name and the offending key — never a header or `env`
value.

**A stdio server needs `uv`/`uvx` or Node/`npx` on this machine** — the command is
looked up on `PATH` (plus the user-local tool dirs the installer uses). A remote
server needs none of that: it is only ever a `url`.

A server that advertises `tools.listChanged` and then announces
`notifications/tools/list_changed` has its tool list re-fetched and swapped in
without a restart. The resources, resource templates and prompts a server
advertises are discovered at connect, alongside its tools, and listed read-only
in the MCP panel — a server that advertises none of them costs no extra request,
and a failure there never fails the start.

A connect is abandoned after 30 s. A failure names the server and what it was
reaching — the host for a remote server, the command for a stdio one — and
never echoes a header value.

#### Remote servers

A remote entry is `{ url, type?, headers?, auth? }`. Its credentials never live
in `mcp.json`:

- **`headers`** — sent on every request. A value is a literal or a `${SECRET_NAME}`
  placeholder, and the placeholder is resolved out of `<podletDir>/.env` at
  connect time (see [`.env`](#env)); secret names are uppercase letters, digits
  and underscores, starting with a letter. The placeholder is therefore what
  `mcp.json` and the API carry, never the token itself, and a placeholder whose
  secret is not set fails the connect naming that secret.
- **`auth`** — either `{ "method": "oauth" }` or
  `{ "method": "client_credentials", "clientId": "...", "clientSecret": "..." }`.

`{ "method": "oauth" }` runs the browser flow: the gateway discovers the
authorization server, registers itself dynamically and uses PKCE, and keeps the
registration and its tokens in `~/.podlet/mcp-auth/`, one file per server.
When a server refuses a start with a 401, the MCP panel offers an **Authorize**
button that opens the authorization page. Machine-to-machine servers use
`client_credentials` instead, where both values may be `${...}` placeholders too:

```json
{
  "mcpServers": {
    "billing": {
      "type": "http",
      "url": "https://mcp.billing.example/mcp",
      "auth": {
        "method": "client_credentials",
        "clientId": "${BILLING_CLIENT_ID}",
        "clientSecret": "${BILLING_CLIENT_SECRET}"
      }
    }
  }
}
```

Remote servers connect over Streamable HTTP or SSE. If the configured transport
is the wrong one for the endpoint — a 400, 404 or 405 answer — the gateway
retries once with the other, so a bare `url` also works against a Streamable
HTTP endpoint; the transport that actually connected is shown beside the
server's status in the MCP panel.

---

## Agent Configuration

Agents are JSON files in `~/.podlet/agents/`, loaded at gateway start. The
**Agents** page in the web UI is the editor for them:

<p align="center">
  <img src="docs/screenshots/ui-agent-config.png" width="820" alt="Podlet web UI — the agent configuration panel for the coder agent" />
</p>

<p align="center"><em>An agent's configuration — model, thinking level, system prompt, skills and MCP servers, all in one panel.</em></p>

<details>
<summary>Example agent file (click to expand)</summary>

```json
{
  "agentId": "backend-architect",
  "agentDescription": "Designs API contracts, data models, and service boundaries.",
  "model": "smart",
  "system_prompt": "backend_architect.md",
  "mcps": ["context7"],
  "skills": ["api-and-interface-design"],
  "subAgents": ["frontend-architect", "database-designer"]
}
```

</details>

> [!IMPORTANT]
> **Agent ids are identifiers, not labels.** Allowed: letters (any case), digits, `-` and `_`, 1–58 characters. The id becomes the delegation tool name (`agent_<id>`), so spaces break tool calls — and invalid ids are rejected at load with a warning in the gateway logs.

- **`model`** — a key from `models.json` (e.g. `"smart"`, `"fast"`), not a raw provider model id.
- **`system_prompt`** — the filename of a Markdown file (one prompt per file) in `~/.podlet/prompts/`. `"backend_architect.md"` resolves to `~/.podlet/prompts/backend_architect.md`.
- **`mcps`** — follows the same convention as Claude Code: a list of server names declared in `mcp.json` that this agent should have access to. Leave empty for no MCP access.
- **`subAgents`** — a list of `agentId`s this agent may delegate to. Each id becomes an `agent_<id>` tool callable from within that agent's context, subject to the same naming rule as top-level agents.

Select an agent from the CLI with `podlet run "…" --agent <agentId>`, or list what's configured with `podlet agents list`.

---

## Skills

Skills are instruction sets in `~/.podlet/skills/`, seeded on first run from the bundled `.podlet/skills/` set. A file watcher reloads them automatically — no restart needed.

The **Skills** panel in the UI shows and edits them:

<p align="center">
  <img src="docs/screenshots/ui-skills.png" width="820" alt="Podlet web UI — the Skills panel showing the code-simplification skill" />
</p>

Install one in a single line from the CLI — a GitHub repo/skill, a folder, or a `SKILL.md` file:

```bash
podlet skills add anthropics/skills                 # a repo (owner/repo) or a github URL
podlet skills add https://github.com/org/repo/tree/main/skills/pdf
podlet skills add ./my-skill/                        # or a local folder / SKILL.md file
podlet skills add anthropics/skills --skill pdf --list   # see the candidates, then pick one
podlet skills list                                   # what is installed
```

Installed skills land in `~/.podlet/skills/<name>/` and appear in the Skills panel immediately.

For more information on skills, visit [the Claude docs](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices).

---

## Approvals

One simple setting decides what happens when an agent wants to change a file or
run a command:

<p align="center">
  <img src="docs/screenshots/ui-settings.png" width="820" alt="Podlet web UI — the Settings page with the Approvals selector" />
</p>

<p align="center"><em>Settings → Approvals — pick one of three options; it applies immediately, no restart.</em></p>

| Option | What happens |
|---|---|
| **Accept everything** (`auto-all`) — **default** | Agents work without asking. Best for normal use. |
| **Ask me in the UI** (`ask`) | Risky actions pause the chat and show an approval card. |
| **Never allow risky actions** (`deny-all`) | Every mutating tool (file writes, shell commands, …) is denied; read-only tools still run. |

Where it lives: the **Settings** page in the web UI, or `features.approvals` in
`~/.podlet/config.json`. Both edit the same value.

For scripts: `podlet run --approval-mode <mode>` overrides the setting for that
one run. When a run is started with `ask` but nothing can answer (cron, CI, a
pipe with no UI attached), a request is denied immediately rather than left
waiting — a non-interactive run never hangs on a human that isn't there.

---

## Virtual File System

Every chat run gets two sandboxed directories under `~/.podlet/runs/<runId>/`:

| Directory | Purpose | Access |
|---|---|---|
| `runs/<runId>/workspace/` | Your uploaded files | Read-only for agents |
| `runs/<runId>/artifacts/` | Agent-generated output | Writable, per-agent subdirectories |

Agents cannot touch anything outside these roots or the `~/.podlet/skills/` folder.

---

## Sandboxing & Security

Sandboxing works the same on **Windows, macOS and Linux**. There is no
OS-specific jail: every shell command an agent runs goes through a
cross-platform command guard (`shell_guard.ts`) *before* it executes.

**What the guard blocks:**

1. **Out-of-root paths** — absolute POSIX paths (`/etc/passwd`, `/usr/bin/…`),
   Windows drive paths (`C:\…`), UNC paths (`\\server\share`), and drive
   changes (`cd D:`).
2. **Home references** — `~/…`, `$HOME`, `${HOME}`, `%USERPROFILE%`.
3. **Parent traversal** — `cd ..`, `../..`, `foo/../../bar` escaping the run.
4. **Writes outside `artifacts/`** — redirections (`>`, `>>`, `2>`), `tee`,
   `cp`/`mv`/`ln`/`dd of=`/`rm`/`mkdir`/`chmod` targets that resolve outside
   the run's `artifacts/` folder (`workspace/` and `skills/` are read-only).
5. **Environment dumps and privilege escalation** (`env`, `printenv`, `sudo`,
   `su`, …).

Commands that stay inside the run folder (`cat workspace/foo`, `ls artifacts`,
`git status`, `echo hi > artifacts/out.txt`) are allowed.

**Be honest about what this is:** the guard is a deterministic deny-list, not a
kernel sandbox. A cleverly obfuscated command can get past a string-level
check. It is the first layer; the [Approvals](#approvals) setting is the second —
switch it to **Ask me in the UI** if you want to confirm every risky action.

**Temporary files and tool caches** (bun, npm, uv, pip, cargo, go) are
redirected under `artifacts/`. Provider API keys live in `~/.podlet/.env` and
are never loaded into the gateway process environment; they are injected into
LLM calls only.

---

## Tech Stack

| Layer | Stack |
|---|---|
| CLI | Bun; plain HTTP + SSE client against `/v1` |
| Gateway | Bun, Elysia, Drizzle ORM + SQLite, MCP TypeScript SDK, Zod |
| Agent Core | Python 3.12, FastAPI, litellm, uvicorn, python-dotenv |
| Frontend | SolidJS, Vite |
| Web → Gateway | Eden Treaty (`@elysiajs/eden`) over the typed `App` export — no hand-written clients |
| Runtime | Bun end to end: `bun --bun vite` for the web, `bunx` for MCP servers |

---

## Contributing

Any contribution is welcome — issues, ideas, fixes. Feedback will be
considered.

---

## License

MIT — see [LICENSE](LICENSE).
