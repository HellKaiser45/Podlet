# Changelog

All notable changes to Podlet are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-18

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
  - Gateway discovery and auto-spawn: client commands read `~/.podlet/gateway.json`,
    health-check the gateway, and start a bounded headless gateway when none is
    reachable.
  - Documented exit codes: `0` ok, `1` general error, `2` usage, `3` denied by
    policy, `4` timeout, `5` interrupted, `130` SIGINT.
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
- **Installers and distribution**
  - `install.sh` (POSIX) and `install.ps1` (Windows) one-command installers.
  - Installers auto-install Bun and Python (via `uv`), build the web UI, and open
    the UI when ready.
- **Documentation**
  - Updated README, documentation under `docs/`, screenshots, and demo GIFs.

### Changed

- Removed the Landlock jail in favour of an OS-agnostic shell sandbox that uses
  `bash`/`sh` on POSIX and `cmd` on Windows, with the command guard as the
  boundary.
- Skills are now provisioned via symlinks on POSIX and directory junctions on
  Windows.
- `podlet --version` now reads its version from `apps/cli/package.json`.
- Dropped the `auto-safe` approval mode (it was never meaningfully implemented).
- Default approval mode is `auto-all`.
- Installers, README one-liners, and repository scripts now target the `main`
  branch by default (overridable via `PODLET_BRANCH` / `-Branch`).

### Fixed

- `--version` no longer reports a hardcoded version string.
- Fixed the fresh-install crash where `bun run setup` (and the one-command
  installers) died with `Cannot find module '@podlet/config'` on a clean clone
  before `bun install` had created the workspace symlinks. The root
  `tsconfig.json` now maps every `@podlet/*` workspace package to its source
  through `paths`, and a regression test guards those mappings.

### Security

- Every shell command an agent runs passes through a cross-platform command
  guard (`shell_guard.ts`) that denies out-of-root paths, home references,
  parent-directory traversal, writes outside `artifacts/`, environment dumps and
  privilege escalation.

### Known limitations

- The command guard is a deterministic deny-list boundary, not a kernel sandbox;
  a sufficiently obfuscated command can bypass a string-level check. Use the
  `ask` approval mode for additional confirmation.
- The Windows installer (`install.ps1`) is not covered by automated tests.
