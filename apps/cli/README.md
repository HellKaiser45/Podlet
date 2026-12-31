# @podlet/cli (`podlet`)

CLI client for the Podlet gateway. The gateway is the single writer of state;
this package is an HTTP/SSE client plus a launcher for the gateway process.

## Commands

| Command | Purpose |
|---|---|
| `podlet serve [--ui] [--port N] [--no-core]` | Boot the gateway + Python agent core in the foreground. `--ui` also serves the built web app (`apps/web/dist`); plain `serve` is headless. `--no-core` skips the agent core (when it runs elsewhere). Writes `~/.podlet/gateway.json` (`{pid, port, url}`). |
| `podlet --start-ui` | Alias for `podlet serve --ui` — gateway + agent core + web UI in one process; opens the browser at the UI URL once listening (`--no-open` suppresses it). |
| `podlet run [prompt] [-p PROMPT]` | One-shot run to completion. |
| `podlet sessions list [--json]` | List sessions (id, state, created, preview). |
| `podlet sessions show <id>` | Human summary of a session and its history. |
| `podlet sessions export <id> [--out FILE]` | Full session export JSON (stdout, or written to FILE). |
| `podlet sessions prune --older-than DAYS` | Delete sessions older than DAYS (409 refused while a run is working/blocked). |
| `podlet runs list [--session ID] [--json]` | List runs. |
| `podlet runs show <id> [--json]` | Show one run (status + result). |
| `podlet runs attach <id>` | Live-tail a run's events, human-readable on stderr; prompts for approvals on a TTY. |
| `podlet agents list [--json]` | List configured agents. |
| `podlet skills list [--json]` | List installed skills from `~/.podlet/skills`. |
| `podlet skills add <source> [--skill NAME] [--list] [--force] [--json]` | Install skills from a local dir/file, `owner/repo`, or a GitHub URL. |
| `podlet mcps list [--json]` | List configured MCP servers: transport (stdio/http/sse), status (running/stopped/invalid), tool count, url or command. `--json` prints `{ name, config, running?, error? }` per server. |
| `podlet mcps show <name> [--json]` | One server: the stored config (placeholders never resolved), any config error, and — when running — kind, authed, tool names, surface counts and its resources/resource templates/prompts. |
| `podlet mcps add <name> --url URL [--transport sse\|http] [--header K=V]...` | Add a remote server (`--transport` defaults to `sse`). |
| `podlet mcps add <name> --command CMD [--arg VALUE]... [--env K=V]...` | Add a stdio server. Passing `--url` and `--command`, or neither, is a usage error. |
| `podlet mcps remove <name> [--yes] [--cascade]` | Remove a server; asks first (and refuses without `--yes` off a TTY). A 409 lists the referencing agents and points at `--cascade`. |
| `podlet mcps start\|stop <name>` | Connect / disconnect a server. A 401 from `start` prints `podlet mcps auth <name>` and exits 1. |
| `podlet mcps auth <name>` | Run the gateway's OAuth flow: reports `authorized: true`, or prints the authorization URL and opens the browser only on a loopback gateway. |
| `podlet mcps resources <name> [--json]` | Resources, resource templates and prompts of a running server. |
| `podlet --help`, `podlet help [cmd]`, `podlet <cmd> --help` | Usage. |

### `run` flags

- `--output-format text|json|stream-json` (default `text`)
- `--approval-mode ask|auto-all|deny-all` — overrides the gateway's Approvals setting
  for this run (no flag = use the configured mode; default `auto-all`).
  The run is created `interactive: true` only when the mode is `ask` **and** stdin + stdout/stderr are a TTY.
- `--agent ID` — agent id (default `default`).
- `--session ID` / `--resume ID` — continue a specific session (aliases).
- `--continue` — continue the latest session (`GET /v1/sessions`); cannot be combined with `--session`.
- `--timeout SECS` — interrupt the run and exit 4 after SECS.
- `--remote URL` — talk to a gateway at URL instead of discovery (works on all client commands).

## Output formats and stdout discipline

For `run` and `attach`, **stdout carries only results/JSONL**; all logs, progress
and interactive prompts go to **stderr**.

- `text`: prints only the final `result` string from the `CliResultRecord`.
- `json`: prints the full `CliResultRecord` JSON (with trailing newline).
- `stream-json`: prints each `CliEvent` as one JSONL line as it arrives (no final summary line).
- `attach`: human-readable event lines on stderr; nothing on stdout.

## Gateway discovery and auto-start

Client commands (`run`, `sessions`, `runs`, `agents`):

1. `--remote URL` if given (health-checked, no spawn).
2. Otherwise read `~/.podlet/gateway.json` and health-check the URL.
3. If absent or unhealthy, spawn a detached headless `podlet serve` (bun
   subprocess, logs to `~/.podlet/logs/gateway.log`) and wait, bounded
   (~20s), for it to answer.

## Event streaming and reconnect

`run`/`attach` consume `GET /v1/runs/:id/events?since=N` (SSE). The client
tracks the highest `seq` seen; on a dropped connection it reconnects with
`?since=lastSeq` (deduping replayed events) using bounded exponential retries.
Non-TTY approval requests (and `ask` off a TTY) are denied immediately — the
CLI never hangs unattended.

## Exit codes

Shared with the gateway contract (`apps/gateway/src/cli/exit-codes.ts`):

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | general error |
| 2 | usage error (unknown command/flag, bad arguments) |
| 3 | denied by policy |
| 4 | timeout |
| 5 | interrupted |
| 130 | SIGINT (CLI sends `POST /v1/runs/:id/interrupt` first) |

Exit code for `run` is derived from `exitCodeForResult(run_finished.result)`.

## Development

```bash
bun apps/cli/src/index.ts --help
bun test apps/cli
cd apps/cli && bunx tsc --noEmit --types bun
```
