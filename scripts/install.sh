#!/usr/bin/env bash
# One-command installer for Podlet (Linux/macOS — on Windows use install.ps1).
#
#   curl -fsSL https://raw.githubusercontent.com/HellKaiser45/Podlet/main/scripts/install.sh | bash
#
# What it does:
#   1. installs Bun if it is missing (https://bun.sh)
#   2. gets the Podlet source into ${PODLET_DIR:-$HOME/Podlet}:
#        - with git: clones the branch, or pulls an existing checkout
#        - without git: downloads the branch tarball from codeload.github.com
#   3. runs `bun run setup --open-ui` — also installs `uv`/`uvx` (from astral.sh)
#      and Node.js `npm`/`npx` (user-local, no root) so the CLI tools MCP
#      servers spawn are on PATH; then JS deps, Python agent core venv (Python
#      is fetched automatically via uv when missing), ~/.podlet seed, `podlet`
#      on PATH, web UI build — then opens the UI in your browser
#
# Source handling without git (tarball):
#   - if $PODLET_DIR does not exist, the extracted tree is moved there
#   - if $PODLET_DIR exists and is NOT a git checkout, the tarball is extracted
#     OVER it, overwriting files (this is how a previous tarball install is
#     updated — local edits in $PODLET_DIR are overwritten)
#   - if $PODLET_DIR is a git checkout but git is missing, the script stops with
#     an error (install git to update it)
#
# Environment:
#   PODLET_DIR     where to install (default: $HOME/Podlet)
#   PODLET_BRANCH  branch to install (default: main)
#   PODLET_REPO    git URL          (default: https://github.com/HellKaiser45/Podlet.git)
#
# Extra arguments after `--` are passed to `bun run setup`, e.g.:
#   ... | bash -s -- --reset --no-build
set -euo pipefail

REPO_URL="${PODLET_REPO:-https://github.com/HellKaiser45/Podlet.git}"
BRANCH="${PODLET_BRANCH:-main}"
PODLET_DIR="${PODLET_DIR:-$HOME/Podlet}"
TARBALL_URL="https://codeload.github.com/HellKaiser45/Podlet/tar.gz/refs/heads/$BRANCH"

if [ -t 1 ]; then
  C_BOLD=$'\033[1m'; C_CYAN=$'\033[36m'; C_RED=$'\033[31m'; C_OFF=$'\033[0m'
else
  C_BOLD=''; C_CYAN=''; C_RED=''; C_OFF=''
fi

say()  { printf '%s[podlet]%s %s\n' "$C_CYAN" "$C_OFF" "$*"; }
die()  { printf '%serror:%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }

# ── Bun ──────────────────────────────────────────────────────────────
if ! command -v bun >/dev/null 2>&1; then
  say "Bun not found — installing it from https://bun.sh ..."
  command -v curl >/dev/null 2>&1 || die "curl is required to install Bun."
  curl -fsSL https://bun.sh/install | bash
  export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
  export PATH="$BUN_INSTALL/bin:$PATH"
  command -v bun >/dev/null 2>&1 || die "Bun install finished but 'bun' is still not on PATH."
fi

# ── Source: git if available, otherwise the branch tarball ───────────
if command -v git >/dev/null 2>&1; then
  if [ -d "$PODLET_DIR/.git" ]; then
    say "Updating existing checkout at $PODLET_DIR ..."
    git -C "$PODLET_DIR" pull --ff-only
  elif [ -e "$PODLET_DIR" ]; then
    die "$PODLET_DIR exists and is not a git checkout. Set PODLET_DIR to another path."
  else
    say "Cloning Podlet ($BRANCH) into $PODLET_DIR ..."
    git clone --branch "$BRANCH" "$REPO_URL" "$PODLET_DIR"
  fi
else
  say "git not found — downloading the source tarball ($BRANCH) instead ..."
  command -v curl >/dev/null 2>&1 || die "neither git nor curl is available; install one of them and re-run."
  command -v tar >/dev/null 2>&1 || die "neither git nor tar is available; install one of them and re-run."
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/podlet-install.XXXXXX")"
  trap 'rm -rf "$TMP_DIR"' EXIT
  curl -fsSL "$TARBALL_URL" -o "$TMP_DIR/podlet.tar.gz"
  tar -xzf "$TMP_DIR/podlet.tar.gz" -C "$TMP_DIR"
  SRC_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [ -n "$SRC_DIR" ] || die "could not find the extracted source directory in the tarball."
  if [ -e "$PODLET_DIR" ]; then
    if [ -d "$PODLET_DIR/.git" ]; then
      die "$PODLET_DIR is a git checkout but git is not installed. Install git to update it."
    fi
    say "$PODLET_DIR exists without .git — extracting over it (existing files overwritten) ..."
    mkdir -p "$PODLET_DIR"
    cp -R "$SRC_DIR/." "$PODLET_DIR/"
  else
    mkdir -p "$(dirname "$PODLET_DIR")"
    mv "$SRC_DIR" "$PODLET_DIR"
  fi
fi

cd "$PODLET_DIR"

# ── Setup (+ open the UI when done) ──────────────────────────────────
say "Running setup ..."
exec bun run setup --open-ui "$@"
