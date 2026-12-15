<p align="center">
  <img src="podlet-logo.png" width="180" alt="Podlet logo" />
</p>

# Podlet

*Modular AI Agent Orchestration System — a self-hosted app for orchestrating specialized agents.*

![License](https://img.shields.io/badge/license-MIT-blue.svg)

---

## Quick Start

*Two ways to run Podlet — pick one.*

### Docker (recommended)

**Prerequisites:** Docker and Docker Compose.

```bash
git clone https://github.com/HellKaiser45/Podlet.git
cd Podlet
docker compose up -d
```

Add at least one provider key to `~/.podlet/.env` (created on first run — see [Configuration](#env)):

```
ANTHROPIC_API_KEY=sk-ant-...
```

Open **<http://localhost:3000>**. *(Docker serves the prebuilt frontend through the gateway/Elysia server — one process, one port.)*

### ⚡ From source

**Prerequisites:** [Bun](https://bun.sh) and Python 3.12.

```bash
git clone https://github.com/HellKaiser45/Podlet.git
cd Podlet
bun install
bun run init      # one-time setup (seeds ~/.podlet)
bun run start     # starts all three services
```

Add at least one provider key to `~/.podlet/.env` (see [Configuration](#env)):

```
ANTHROPIC_API_KEY=sk-ant-...
```

Open **<http://localhost:3002>**. *(Source mode runs a separate Vite dev server for the frontend, hence the different port from the gateway's 3000.)*

---

## Configuration

**How configuration gets there:** the repo ships a `.podlet/` seed folder — default `config.json`, `models.json`, `mcp.json`, agents, skills, and an empty `.env` template. On the first `bun run init` (source) or the first `docker compose up -d` (Docker), that seed folder is copied to `~/.podlet/`, which becomes the live config directory the running app reads from thereafter.

You can customize either before or after that first copy:

- **Before:** edit the repo's `.podlet/` seed prior to your first init/build — your changes carry over in the copy.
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

---

## Skills

Skills are instruction sets in `~/.podlet/skills/`, seeded on first run from the bundled `.podlet/skills/` set. A file watcher reloads them automatically — no restart needed.

For more information on skills, visit [the Claude docs](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices).

---

## Human-in-the-Loop

With `features.safemode: true`, destructive tool calls (file deletion, shell commands) pause and request approval in the UI before executing. Approve or reject each request; nothing runs without you.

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

Shell commands the agent runs are confined by **Landlock**, a Linux security module applied by a short-lived helper process that then `execvp`s the real command. Confinement covers **reads and writes**: the only writable locations are the run's `workspace/` and `artifacts/` roots. Readable are the run roots, the scratch dirs, `/usr`, `/usr/local`, `/lib`, `/lib64`, `/bin`, `/sbin`, `/opt`, `/snap`, `/etc`, `/tmp`, every directory on the gateway's `PATH` (except credential directories such as `~/.config` and `~/.ssh`), `/dev/null`, `/dev/urandom`, plus the single files `~/.gitconfig` and `~/.ssh/known_hosts`. Private keys in `~/.ssh` are **not** readable: SSH works through the user's SSH agent, so `SSH_AUTH_SOCK` must be set where the gateway runs. `/root`, the rest of `~/.ssh` and `/proc/*/environ` are not reachable from inside a jail.

On a kernel too old to express read confinement, the jail falls back to a **write-only** ruleset and logs a loud `[landlock] WARNING:` — reads are then unconfined. Outside Linux (or in an unprivileged environment) Landlock is unavailable and the command runs unconfined.

A separate pre-spawn command filter (`shell_guard`) rejects obvious credential reads, but it is a UX guard, not the security boundary — it is bypassable by design and must not be relied on.

Provider API keys live in `~/.podlet/.env` and are never loaded into the gateway process environment; they are injected into LLM calls only.

### Extra readable paths

When a tool lives somewhere the jail does not grant, add it to `sandbox.readablePaths`:

```json
{
  "sandbox": {
    "readablePaths": ["/home/me/.config/gh", "/opt/custom-tool"]
  }
}
```

- Absolute paths only; relative entries are dropped.
- A path may be a file or a directory.
- A path that does not exist on the host is ignored with a warning.
- Entries are **never** writable — this only widens reads.
- Empty by default: nothing is granted unless you list it.

Allowing a directory that holds secrets (for example all of `~/.ssh`) makes those secrets readable to the agent — list the narrowest path that works.

**Verifying the jail:** Landlock cannot run on macOS, so verification happens inside the container. Build the image, then:

```bash
docker compose run --rm gateway bun run scripts/verify-jail.ts /app/workspace
```

The script applies the production ruleset to itself and probes reads and writes on both sides of the allowlist, printing a PASS/FAIL table and exiting non-zero on any deviation. The Docker image build is **not yet verified** — this command is how to verify it; nothing in this repo has confirmed a successful jail run inside a built image.

---

## Tech Stack

| Layer | Stack |
|---|---|
| Gateway | Bun, Elysia, Drizzle ORM + SQLite, MCP TypeScript SDK, Zod |
| Agent Core | Python 3.12, FastAPI, litellm, uvicorn, python-dotenv |
| Frontend | SolidJS, Vite |
| Web → Gateway | Eden Treaty (`@elysiajs/eden`) over the typed `App` export — no hand-written clients |
| Runtime | Bun end to end: `bun --bun vite` for the web, `oven/bun` base images, `bunx` for MCP servers |

---

## Contributing

Follow the commit style: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`. See [AGENTS.md](AGENTS.md) for architecture notes.

---

## License

MIT — see [LICENSE](LICENSE).
