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

### One command (native)

**Prerequisites:** Python 3.10+ (the installer installs [Bun](https://bun.sh) if it is missing).

```bash
curl -fsSL https://raw.githubusercontent.com/HellKaiser45/Podlet/dev/scripts/install.sh | bash
```

One command installs and prepares everything:

1. installs [Bun](https://bun.sh) if it is missing,
2. clones Podlet into `~/Podlet` (override with `PODLET_DIR=...`),
3. runs `bun run setup` — workspace dependencies, the Python agent-core venv,
   seeding `~/.podlet`, `podlet` on your `PATH`, and the web UI build.

Then put one provider key in `~/.podlet/.env`:

```
ANTHROPIC_API_KEY=sk-ant-...
```

and go:

```bash
podlet --start-ui                  # gateway + agent core + web UI on http://localhost:3000
podlet run "summarise README.md"   # headless one-shot run (starts the stack if needed)
```

`podlet --start-ui` (alias of `podlet serve --ui`) starts the gateway, the
Python agent core and serves the built web app — all on one port. `podlet run`
and the other client commands auto-start a headless stack if none is running.

Already have the repo?
`git clone https://github.com/HellKaiser45/Podlet.git && cd Podlet && bun run setup`
does the same thing. `bun run setup` is idempotent — re-run it any time
(`--reset` re-seeds `~/.podlet`, `--no-build` skips the web build, `--no-link`
skips putting `podlet` on your `PATH`).

> [!NOTE]
> Windows: run the one-liner from WSL or Git Bash; the clone + `bun run setup`
> form works from PowerShell too.
> `podlet --start-ui` serves the *built* frontend bundle (`apps/web/dist`, built
> by `bun run setup`); rebuild it with `bun run build` after changing web code.

### Docker

**Prerequisites:** Docker and Docker Compose.

```bash
git clone https://github.com/HellKaiser45/Podlet.git
cd Podlet
docker compose up -d
```

Add at least one provider key to `~/.podlet/.env` (created on first run — see
[Configuration](#configuration)):

```
ANTHROPIC_API_KEY=sk-ant-...
```

Open **<http://localhost:3000>**. *(Docker serves the prebuilt frontend through
the gateway/Elysia server — one process, one port.)*

The same port exposes the `/v1` API, so a CLI running elsewhere can drive a
containerised gateway with `--remote`:

```bash
podlet run "summarise README.md" --remote http://localhost:3000
```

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
| `podlet serve [--ui] [--port N] [--no-core]` | Boot the gateway + Python agent core in the foreground. `--ui` also serves the built web app (`apps/web/dist`); plain `serve` is headless. `--no-core` skips the agent core (when it runs elsewhere). Writes `~/.podlet/gateway.json`. |
| `podlet --start-ui` | Alias for `podlet serve --ui` — gateway + agent core + web UI in one process. |
| `podlet run [prompt] [-p PROMPT]` | One-shot run to completion. |
| `podlet sessions list [--json]` | List sessions (id, state, created, preview). |
| `podlet sessions show <id>` | Human summary of a session and its history. |
| `podlet sessions export <id> [--out FILE]` | Full session export JSON (stdout, or written to `FILE`). |
| `podlet sessions prune --older-than DAYS` | Delete sessions older than `DAYS` (409 refused while a run is working/blocked). |
| `podlet runs list [--session ID] [--json]` | List runs. |
| `podlet runs show <id> [--json]` | Show one run (status + result). |
| `podlet runs attach <id>` | Live-tail a run's events, human-readable on stderr; prompts for approvals on a TTY. |
| `podlet agents list [--json]` | List configured agents. |
| `podlet --help`, `podlet help [cmd]`, `podlet <cmd> --help` | Usage. |

### `run` flags

| Flag | Meaning |
|---|---|
| `--output-format text\|json\|stream-json` | stdout format. Default `text`. |
| `--approval-mode ask\|auto-safe\|auto-all\|deny-all` | Default `ask` on a TTY, `deny-all` off a TTY. The run is created `interactive: true` only when the mode is `ask` **and** stdin + stdout/stderr are a TTY. |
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

### Approvals: unattended safety

Approvals never hang a run:

- The default approval mode is `ask` on a TTY and `deny-all` off a TTY, so a
  cron job or CI step never waits on a human that isn't there.
- `ask` mode is only interactive when stdin and stdout/stderr are a TTY and
  the run was created `interactive: true`; otherwise the request is denied
  immediately rather than blocking.
- `auto-safe` allows read-only/low-risk tools and denies the rest; `auto-all`
  allows everything — use it only where you accept the risk; `deny-all` refuses
  every approval request.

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

### Gateway discovery and auto-start

Client commands (`run`, `sessions`, `runs`, `agents`) resolve a gateway in this
order:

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
podlet run "run the test suite" --approval-mode auto-safe --output-format json \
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
  directory, and shell commands are confined by Landlock (see
  [Sandboxing & Security](#sandboxing--security)).

Because the UI and the CLI go through the same gateway, the two are
interchangeable mid-run. The web topbar has a **Copy CLI** button that copies

```bash
podlet run --resume <sessionId>
```

so a conversation you started in the browser can be continued in a terminal —
or the other way around.

---

## Configuration

**How configuration gets there:** the repo ships a `.podlet/` seed folder — default `config.json`, `models.json`, `mcp.json`, agents, skills, and an empty `.env` template. On the first `bun run setup` (source) or the first `docker compose up -d` (Docker), that seed folder is copied to `~/.podlet/`, which becomes the live config directory the running app reads from thereafter.

You can customize either before or after that first copy:

- **Before:** edit the repo's `.podlet/` seed prior to your first setup/build — your changes carry over in the copy.
- **After:** edit `~/.podlet/` directly at any time — this is what the running app reads.

**Where is my data?** Podlet's data lives in `~/.podlet` on the host, bind-mounted into the container at `/root/.podlet`. Nothing is stored inside the containers — config, agents, chat history, and generated files all survive rebuilds and resets.

> [!NOTE]
> **Windows users:** the mount uses `$HOME/.podlet`. In a plain Windows `cmd` shell, `HOME` is often unset — export it (`set HOME=%USERPROFILE%`) before running `docker compose up`. In PowerShell, use `$env:HOME = $env:USERPROFILE` instead.

> [!CAUTION]
> The `.podlet` folder's location depends on your OS. Linux: `/home/<user>/.podlet`. macOS: `/Users/<user>/.podlet`. Windows: `C:\Users\<user>\.podlet`.
> The folder is hidden and needs to be shown in your file explorer.
> For the Docker port, don't change the ports in `config.json` — change the exposed port directly in `compose.yml` instead.

### `config.json`

<details>
<summary>Full default config (click to expand)</summary>

```json
{
  "server": {
    "port": 3000,
    "host": "127.0.0.1",
    "pythonPort": 8000,
    "webPort": 3002
  },
  "database": {
    "path": "podlet.db"
  },
  "features": {
    "safemode": false,
    "vision": { "enabled": true, "max_edge": 1568, "max_images_per_call": 4 }
  }
}
```

</details>

| Field | Type | Default | Effect |
|---|---|---|---|
| `server.port` | number | `3000` | Gateway API port. |
| `server.host` | string | `"127.0.0.1"` | Bind address. Docker forces `0.0.0.0`. |
| `server.pythonPort` | number | `8000` | Python backend port (native). |
| `server.webPort` | number | `3002` | Web UI port (native only). Also derives the CORS origin. |
| `database.path` | string | `"podlet.db"` | SQLite file name inside `~/.podlet`. |
| `features.safemode` | boolean | `false` | Human-in-the-Loop approval for destructive tool calls. |
| `features.vision.enabled` | boolean | `true` | Global kill switch for the image-viewing tool. |
| `features.vision.max_edge` | number | `1568` | Longest edge used when shrinking an image before sending. |
| `features.vision.max_images_per_call` | number | `4` | How many images one `see_image` call may request. |

**Port rules per mode:**

| Setting | Native | Docker |
|---|---|---|
| `server.port` | 🟢 adjustable | 🔴 keep at `3000` — the compose mapping targets it |
| `server.pythonPort` | 🟢 adjustable | 🔴 keep at `8000` — agent-core listens there |
| `server.webPort` | 🟢 adjustable | ⚪ no effect — the gateway serves the prebuilt bundle |
| `server.host` | 🟢 adjustable | 🔵 forced to `0.0.0.0` (handled automatically, not user-configurable) |

### Changing the exposed port

The compose file maps the gateway as `3000:3000`. To expose Podlet on a different port on the host, edit that line in `compose.yml` (for example `8080:3000`) and run `docker compose up -d` again.

> [!WARNING]
> Under Docker, changing `server.port` or `server.pythonPort` in `config.json` breaks the app silently — the compose mapping and the agent-core image depend on the fixed values. Use the compose port line to change the exposed port instead.

---

### `.env`

API keys live in `~/.podlet/.env`, one per provider (`OPENAI_API_KEY=...`, `ANTHROPIC_API_KEY=...`, ...). The variable name is derived from the provider — `openrouter` → `OPENROUTER_API_KEY` — so the model editor writes the value you paste there for you. The Python core reads this file on every request — edits apply without restarting.

### `models.json`

Maps the model ids used by agents to actual provider models:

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

Declares MCP servers; the default set ships `context7` (documentation lookups) and `ddg-search` (web search).

---

## Agent Configuration

Agents are JSON files in `~/.podlet/agents/`, loaded at gateway start.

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
- **`web_search`** — `true` sends `web_search_options: {}` on this agent's LiteLLM call, which turns on provider-side search (OpenAI's `web_search`, for example). Leave it out (or `false`) and the parameter is not sent at all.

Select an agent from the CLI with `podlet run "…" --agent <agentId>`, or list what's configured with `podlet agents list`.

---

## Skills

Skills are instruction sets in `~/.podlet/skills/`, seeded on first run from the bundled `.podlet/skills/` set. A file watcher reloads them automatically — no restart needed.

For more information on skills, visit [the Claude docs](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices).

---

## Human-in-the-Loop

With `features.safemode: true`, destructive tool calls (file deletion, shell commands) pause and request approval before executing. In the web UI they surface as an approval card; in the CLI they surface as a prompt on stderr, or as an `approval_requested` event on the run stream (answer from the UI with **Copy CLI**, or from another terminal with `podlet runs attach`).

The CLI's `--approval-mode` decides what happens when nothing answers:

| Mode | Behavior |
|---|---|
| `ask` | Prompt for approval. Only interactive when stdin and stdout/stderr are a TTY (default on a TTY). |
| `auto-safe` | Allow read-only/low-risk tools; deny the rest. |
| `auto-all` | Allow every tool call without asking. |
| `deny-all` | Deny every approval request (default off a TTY). |

> [!IMPORTANT]
> **Unattended = deny.** With no answer-capable client, a request is denied
> rather than left pending, so a run started from cron, CI or a pipe never
> hangs waiting for a human. Set the mode explicitly if you want a different
> outcome.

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

Shell commands the agent runs are confined by **Landlock**, a Linux security module applied by a short-lived helper process that then `execvp`s the real command. The jail is **write-only**:

1. **Writes:** the shell can write only inside the run's `artifacts/` directory. The kernel (Landlock) blocks every other write, including `workspace/`, `skills/` and the rest of the run directory.
2. **Reads:** not confined by the kernel. The command guard (`shell_guard.ts`) rejects the obvious attempts before a command runs: `cd ..`, absolute or `~` paths to files outside the run directory used as command arguments, environment dumps, privilege escalation.
3. **No Landlock, no shell:** if write confinement cannot be applied the command is refused and never runs unconfined.
4. **Temporary files and tool caches** (bun, npm, uv, pip, cargo, go) are redirected under `artifacts/`, the only writable place.
5. **There is no sandbox configuration.**

Provider API keys live in `~/.podlet/.env` and are never loaded into the gateway process environment; they are injected into LLM calls only.

**Verifying the jail:** Landlock cannot run on macOS, so verification happens inside the container. Build the image, then:

```bash
docker compose run --rm gateway bun run scripts/verify-jail.ts /app/workspace
```

The script applies the production ruleset to itself and probes writes inside `artifacts/` and outside it, printing a PASS/FAIL table and exiting non-zero on any deviation. The Docker image build is **not yet verified** — this command is how to verify it; nothing in this repo has confirmed a successful jail run inside a built image.

---

## Tech Stack

| Layer | Stack |
|---|---|
| CLI | Bun; plain HTTP + SSE client against `/v1` |
| Gateway | Bun, Elysia, Drizzle ORM + SQLite, MCP TypeScript SDK, Zod |
| Agent Core | Python 3.12, FastAPI, litellm, uvicorn, python-dotenv |
| Frontend | SolidJS, Vite |
| Web → Gateway | Eden Treaty (`@elysiajs/eden`) over the typed `App` export — no hand-written clients |
| Runtime | Bun end to end: `bun --bun vite` for the web, `oven/bun` base images, `bunx` for MCP servers |

---

## Contributing

Dev mode (hot reload): `bun run start` runs the dev supervisor — Python agent
core, gateway and the Vite dev server on <http://localhost:3002>.
`bun run dev:gateway` / `bun run dev:web` run one service at a time.

Follow the commit style: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`. See [AGENTS.md](AGENTS.md) for architecture notes.

---

## License

MIT — see [LICENSE](LICENSE).
