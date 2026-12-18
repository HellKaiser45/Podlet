# Roadmap

State as of v1.0.0 release preparation (`dev` branch, 2026-12-18).

## Before v1.0.0 — release gate

- [ ] Windows smoke test: run `install.ps1` one-liner on a clean Windows machine, then a basic `podlet run` (this is the one path never executed during development)
- [ ] Merge `dev` → `main`
- [ ] Tag `v1.0.0` and publish the GitHub release using `CHANGELOG.md`
- [ ] Confirm the README install one-liners work from `main` after the merge

## v1.0.x — hardening

- [ ] Windows: normalize the `\\?\` prefix when comparing junction targets in `ensureSymlink` (`apps/gateway/src/system/sandbox.ts`) so skill links are reused instead of recreated each run
- [ ] Clearer warning when a skill link cannot be created (e.g. filesystems without junction support), and decide on a copy fallback for shell access to `skills/`
- [ ] End-to-end test of a real LLM CLI run (`podlet run`) including tool calls and approvals against a configured gateway
- [ ] End-to-end fresh-install test: uv/Python bootstrap → venv → pip → web build → `--open-ui`

## v1.x — next

- [ ] Docker: fix the known instability, or retire the compose path (currently marked experimental and not recommended in the README)
- [ ] Reintroduce an `auto-safe` approval tier backed by real tool-risk metadata (removed in 1.0.0; `deny-all` covers the read-only boundary today)
- [ ] Prebuilt binaries (`.exe` / `.dmg` / AppImage) via `bun build --compile` with bundled Python, so install needs no toolchain at all

## Not in scope

- Landlock / syscall-level jails were removed in favour of the OS-agnostic guarded-shell boundary + approvals.
