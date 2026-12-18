#!/usr/bin/env bash
# One-command installer for Podlet (native, Linux/macOS — on Windows use WSL or Git Bash).
#
#   curl -fsSL https://raw.githubusercontent.com/HellKaiser45/Podlet/dev/scripts/install.sh | bash
#
# What it does:
#   1. installs Bun if it is missing (https://bun.sh)
#   2. clones Podlet into ${PODLET_DIR:-$HOME/Podlet} (or updates an existing checkout)
#   3. runs `bun run setup` — JS deps, Python agent core venv, ~/.podlet seed,
#      `podlet` on PATH, web UI build
#
# Environment:
#   PODLET_DIR     where to clone (default: $HOME/Podlet)
#   PODLET_BRANCH  branch to clone   (default: dev)
#   PODLET_REPO    git URL           (default: https://github.com/HellKaiser45/Podlet.git)
#
# Extra arguments after `--` are passed to `bun run setup`, e.g.:
#   ... | bash -s -- --reset --no-build
set -euo pipefail

REPO_URL="${PODLET_REPO:-https://github.com/HellKaiser45/Podlet.git}"
BRANCH="${PODLET_BRANCH:-dev}"
PODLET_DIR="${PODLET_DIR:-$HOME/Podlet}"

if [ -t 1 ]; then
  C_BOLD=$'\033[1m'; C_CYAN=$'\033[36m'; C_RED=$'\033[31m'; C_OFF=$'\033[0m'
else
  C_BOLD=''; C_CYAN=''; C_RED=''; C_OFF=''
fi

say()  { printf '%s[podlet]%s %s\n' "$C_CYAN" "$C_OFF" "$*"; }
die()  { printf '%serror:%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }

# ── git ──────────────────────────────────────────────────────────────
command -v git >/dev/null 2>&1 || die "git is required. Install it and re-run."

# ── Bun ──────────────────────────────────────────────────────────────
if ! command -v bun >/dev/null 2>&1; then
  say "Bun not found — installing it from https://bun.sh ..."
  command -v curl >/dev/null 2>&1 || die "curl is required to install Bun."
  curl -fsSL https://bun.sh/install | bash
  export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
  export PATH="$BUN_INSTALL/bin:$PATH"
  command -v bun >/dev/null 2>&1 || die "Bun install finished but 'bun' is still not on PATH."
fi

# ── Clone or update ──────────────────────────────────────────────────
if [ -d "$PODLET_DIR/.git" ]; then
  say "Updating existing checkout at $PODLET_DIR ..."
  git -C "$PODLET_DIR" pull --ff-only
elif [ -e "$PODLET_DIR" ]; then
  die "$PODLET_DIR exists and is not a git checkout. Set PODLET_DIR to another path."
else
  say "Cloning Podlet ($BRANCH) into $PODLET_DIR ..."
  git clone --branch "$BRANCH" "$REPO_URL" "$PODLET_DIR"
fi

cd "$PODLET_DIR"

# ── Setup ────────────────────────────────────────────────────────────
say "Running setup ..."
exec bun run setup "$@"
