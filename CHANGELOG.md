# Changelog

All notable changes to Podlet are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Remote MCP servers**
  - A `mcp.json` entry can now be remote — `{ url, type?, headers?, auth? }` —
    next to the existing stdio `{ command, args?, env? }` shape. `type` is
    optional: `command` implies stdio, a bare `url` means `sse`, and
    `type: "http"` (Streamable HTTP; `streamable-http`, `streamableHttp` and
    `streamable_http` are accepted as aliases) has to be written out. An entry
    carrying both a `command` and a `url` is rejected, and validation errors
    name the server and the offending key, never a header or `env` value.
  - Remote servers connect over Streamable HTTP or HTTP+SSE, with a one-shot
    transport fallback: a 400, 404 or 405 from the configured transport retries
    once on the other one, so a bare `url` also works against a Streamable HTTP
    endpoint. The connected transport is shown in the MCP panel.
  - `${VAR}` placeholders in `headers` values, resolved from `<podletDir>/.env`
    at connect time. `mcp.json` and the API keep the placeholder; the token
    itself never leaves `.env`.
  - `auth`: `{ "method": "oauth" }` runs the OAuth 2.1 browser flow (discovery,
    dynamic client registration, PKCE) and stores the registration and tokens in
    `~/.podlet/mcp-auth/`, one file per server — a start refused with a 401
    makes the MCP panel offer an **Authorize** button. `{ "method": "client_credentials",
    "clientId", "clientSecret" }` covers machine-to-machine servers, and both
    values may be `${VAR}` placeholders too.
  - Connects are bounded by a 30 s timeout, and a tool call whose remote session
    died mid-run reconnects once and retries. Failures name the server and what
    it was reaching, and never echo a header value.
  - A server's tool list is refreshed when it announces
    `notifications/tools/list_changed`.
  - Resources, resource templates and prompts a server advertises are discovered
    at connect and listed read-only in the MCP panel — gated on the capabilities
    it advertises, so a tools-only server costs no extra request — and a failure
    there never fails the start.
- **CLI: `podlet mcps`**
  - `podlet mcps list [--json]` — one row per configured server: transport
    (stdio/http/sse, normalized like the gateway does), status
    (running/stopped/invalid), tool count when running, and its url or command.
    `--json` prints `{ name, config, running?, error? }` per server.
  - `podlet mcps show <name> [--json]` — the stored config (placeholders are
    never resolved), any config error, and, when the server is running: kind,
    auth state, tool names, surface counts and the resources, resource templates
    and prompts it advertises.
  - `podlet mcps add <name>` — remote (`--url`, optional `--transport sse|http`,
    default `sse`, repeatable `--header K=V`) or stdio (`--command`, repeatable
    `--arg` / `--env K=V`). Passing both families, or neither, is a usage error.
  - `podlet mcps remove <name> [--yes] [--cascade]` — asks first (and refuses
    without `--yes` when nothing can answer); a 409 lists the agents that
    reference the server and points at `--cascade`, which detaches them.
  - `podlet mcps start|stop <name>` — a 401 from start says the server needs
    authorization and prints the exact `podlet mcps auth <name>` command.
  - `podlet mcps auth <name>` — runs the gateway's OAuth flow: it reports a
    finished authorization, or prints the authorization URL, opening the browser
    only when the gateway is loopback, and printing a note that the callback is
    served by the gateway so a `--remote` browser must be able to reach that
    host.
  - `podlet mcps resources <name> [--json]` — the resources, resource templates
    and prompts of a running server.
  - `--header` / `--arg` / `--env` are the first repeatable CLI flags: the
    argument parser now keeps every occurrence of a flag declared repeatable.

## [1.0.0] - 2026-12-20

First stable release.

### Added

- **CLI (`podlet`)**
  - `podlet serve [--ui] [--port N] [--no-core] [--no-open]` to boot the gateway
    and Python agent core in the foreground and write `~/.podlet/gateway.json`.
  - `podlet --start-ui [--no-open]` as an alias for `serve --ui` that serves the
    built web app and opens the browser.
  - `podlet run [prompt] [-p PROMPT]` with `--output-format text|json|stream-json`,
    `--session ID`, `--resume ID` (alias of `--session`), `--continue`,
    `--agent ID`, `--approval-mode ask|auto-all|deny-all`,
    `--timeout SECS` and `--remote URL`.
  - Session commands: `podlet sessions list|show|export|prune`.
  - Run commands: `podlet runs list|show|attach` (live event tail over SSE,
    with approval prompts on a TTY).
  - Agent and skill commands: `podlet agents list`, `podlet skills list|add`
    (from a repo, folder or `SKILL.md`, with `--skill`, `--list`, `--force`,
    `--json`).
  - Per-user background service: `podlet service install|status|uninstall`
    installs a systemd user unit with `enable-linger` (no root required), a
    macOS LaunchAgent, or a Windows Startup `.cmd` entry.
  - Gateway discovery and auto-spawn: client commands read `~/.podlet/gateway.json`,
    health-check the gateway, and start a bounded headless gateway when none is
    reachable.
  - Documented exit codes: `0` ok, `1` general error, `2` usage, `3` denied by
    policy, `4` timeout, `5` interrupted, `130` SIGINT.
- **LAN access and pairing**
  - The gateway binds on the LAN, not only loopback. Loopback callers are
    exempt from authentication.
  - A pairing token is minted once and persisted hashed in
    `~/.podlet/gateway.json` (mode `0600`); off-loopback requests must present
    it. `?pair=<token>` sets an HttpOnly cookie, and the tokenless loopback path
    validates `Host` and `Origin`.
  - Pairing URL and QR code printed in the terminal and rendered in the web UI
    "Use on your phone" panel.
  - Second HTTPS listener on `port + 1` with an in-process self-signed
    certificate (SAN covers `localhost`, the hostname and every LAN IP;
    regenerated when the IP set changes), used for the phone microphone. On by
    default; `server.https: false` turns it off, and `podlet serve --https`
    (`PODLET_HTTPS=1`) forces it on.
- **Gateway `/v1` API**
  - Runs, decisions, interrupts, sessions and agents endpoints.
  - Run creation honours an `Idempotency-Key` header, replaying the original
    response or returning `409` when the key is reused with a different payload.
  - `POST /v1/runs/:id/decision` to answer approval requests and
    `POST /v1/runs/:id/interrupt` to stop a run.
  - Session list and export endpoints.
  - SSE run events at `GET /v1/runs/:id/events?since=N` with `since` cursors.
  - Durable runs and `run_events` tables persisted in SQLite (migrations 0005
    and 0006), with run states `working`, `blocked`, `done`, `failed`, `stopped`.
- **Approvals**
  - `features.approvals` setting with three modes: `auto-all` (default), `ask`
    and `deny-all`.
  - `GET` / `PATCH /api/config` to read and update configuration.
  - Settings page in the web UI for changing the approval mode.
- **Web UI**
  - Settings page with the Approvals selector.
  - **Copy CLI** button in the top bar to continue a conversation from a terminal.
  - "Use on your phone" panel showing the pairing URL and QR code.
  - Voice input explains the secure-context requirement in plain language
    instead of failing opaquely when the page is not served over HTTPS.
- **Agent core**
  - The Python agent core binds loopback only and authenticates to the gateway
    with a shared secret.
- **Installers and distribution**
  - `install.sh` (POSIX) and `install.ps1` (Windows) one-command installers.
  - Installers auto-install Bun and Python (via `uv`), build the web UI, and open
    the UI when ready.
  - The installer always installs the MCP helper tools: `uv`/`uvx` from
    astral.sh and a user-local Node/`npx` download from nodejs.org. The generated
    service unit carries a `PATH` that includes those directories, so
    user-local tools are visible to the gateway that spawns MCP servers.
- **Documentation**
  - Updated README and READMEFR, including beginner "never used a terminal?"
    steps for each OS, screenshots and demo GIFs under `docs/`.
- **MCP servers**
  - A missing MCP server command now fails loudly, naming the missing tool and
    its install URL instead of an opaque spawn failure.

### Changed

- Removed the Landlock jail in favour of an OS-agnostic shell sandbox that uses
  `bash`/`sh` on POSIX and `cmd` on Windows, with the command guard as the
  boundary.
- Skills are now provisioned via symlinks on POSIX and directory junctions on
  Windows.
- `podlet --version` now reads its version from `apps/cli/package.json`.
- Dropped the `auto-safe` approval mode (it was never meaningfully implemented).
- Default approval mode is `auto-all`.
- `bun run start` now delegates to `podlet serve --ui`; the previous
  dev-supervisor script served no UI and exposed the Vite dev server on the LAN.
- The CORS middleware was removed from the Python agent core, which now binds
  loopback only.
- Installers, README one-liners, and repository scripts now target the `main`
  branch by default (overridable via `PODLET_BRANCH` / `-Branch`).

### Fixed

- `--version` no longer reports a hardcoded version string.
- Fixed the fresh-install crash where `bun run setup` (and the one-command
  installers) died with `Cannot find module '@podlet/config'` on a clean clone
  before `bun install` had created the workspace symlinks. The root
  `tsconfig.json` now maps every `@podlet/*` workspace package to its source
  through `paths`, and a regression test guards those mappings.
- `uuidv4` no longer throws on an insecure origin (a phone loading the UI over
  `http://LAN_IP`); it falls back to `crypto.getRandomValues`. This is what made
  "New chat" and "Start conversation" do nothing on a phone.
- The phone panel rendered a stuck skeleton when `/api/network` was unavailable
  (it is loopback-only by design); it now shows a plain-language message.
- The config seeder wrote `https: false`, silently disabling the TLS listener;
  it now writes `true`.

### Security

- Every shell command an agent runs passes through a cross-platform command
  guard (`shell_guard.ts`) that denies out-of-root paths, home references,
  parent-directory traversal, writes outside `artifacts/`, environment dumps and
  privilege escalation.
- Possessing the pairing token or pairing URL grants tool execution: anyone who
  has the pairing URL can drive the agent, which includes writing files and
  running guarded shell commands. Treat the pairing URL as a credential.
- The default approval mode is `auto-all`, so shell commands run without an
  approval card. `ask` mode gates editing tools and shell commands.

### Known limitations

- The command guard is a deterministic deny-list boundary, not a kernel sandbox;
  a sufficiently obfuscated command can bypass a string-level check. Use the
  `ask` approval mode for additional confirmation.
- The Windows installer (`install.ps1`) is not covered by automated tests.
