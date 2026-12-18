# AGENTS.md

Operational contract for AI coding agents and new contributors working in this repo.
**Read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) before making changes** — it explains the topology, the Eden Treaty type chain, and the security model.

---

## Non-negotiables

1. **Everything runs on Bun.** Use `Bun.file`, `Bun.write`, `Bun.spawn`, `Bun.$`, `bun:sqlite`, `Bun.CryptoHasher`, `crypto.randomUUID()`. Keep `node:path` and structural `node:fs/promises` calls — Bun has no equivalent. Web scripts are `bun --bun vite`; base images are `oven/bun`; `npx` is replaced by `bunx`. The full replacement table is in the architecture doc §5.
2. **New gateway calls use the Eden treaty client.** All web→gateway HTTP goes through `packages/api-client` (`treaty<App>`), surfaced as `api` from `apps/web/src/utils/api/share.api.ts`. HTTP lives in `apps/web/src/utils/api/`; do not add `fetch()` to a store — add a typed route instead. **Raw `fetch` is allowed only with a justification comment** stating why Eden cannot express the call. The complete list of current exceptions is the five functions in `apps/web/src/utils/api/file.api.ts`: three browser `<a href>` navigations (`downloadFile`, `downloadFolder`, `artifactFileUrl`) and two marked `EDEN-TODO` for param encoding (`deleteFile`, `updateFileContent` — a virtual path with slashes must travel as one percent-encoded `:fileid` segment, and Eden appends dynamic params verbatim). See §4.
3. **Never break the `App` type.** `apps/gateway/src/index.ts` must export `Awaited<ReturnType<typeof createServer>>` and must not call `createServer` at module scope. `packages/api-client` imports it with `import type`, so the type crosses the package boundary without executing the server. If you find `as unknown as Parameters<typeof api.x.post>[0]`, this regression is back.
4. **All filesystem paths go through `VirtualFileSystem.resolveVirtual()`.** It is the path-traversal boundary. Valid prefixes are exactly `workspace/`, `artifacts/`, `skills/`.
5. **The shell guard is the boundary today; it is best-effort, not a kernel-enforced sandbox.** `system/shell_guard.ts` is a deterministic deny-list that blocks out-of-root paths, absolute paths, home references, Windows paths, parent traversal and destructive writes outside `artifacts/` before a command is spawned. Shell commands run natively on every OS (`bash -c` on POSIX, `cmd.exe /c` on Windows). It works everywhere but is bypassable by obfuscated commands — never rely on a single rule where a bypass would be catastrophic, and keep it deterministic (no filesystem lookups).
6. **Only `artifacts/` is writable; `workspace/` and `skills/` are read-only.** The shell guard enforces this lexically: redirections, `tee`, `cp`/`mv`/`dd`/`rm`/`mkdir`/`chmod` targets outside `artifacts/` are blocked before execution. Temp files and tool caches are redirected under `artifacts/`.
7. **Agents cannot write to `workspace/`.** Generated output goes to `artifacts/`.
8. **Secrets stay in `~/.podlet/.env`.** Never load that file into the gateway's process env.
9. **One lockfile: `bun.lock`.** Never add `package-lock.json`, `yarn.lock`, or `pnpm-lock.yaml`.
10. **Typecheck before you finish.** `bun run typecheck` (root; runs `tsc --noEmit` in `apps/gateway` then `apps/web`) must be clean.

## Before you write a new abstraction

Check whether it already exists. This repo has known duplication that should be *reduced*, not extended:

- CRUD surface → reuse `components/editor/ResourcePage.tsx`, don't write a fifth copy of `Models`/`Mcps`/`Prompts`/`Skills`.
- Resource selection/empty state → `hooks/useResourceSelection.ts` + `components/editor/EmptyDetail.tsx`.
- HTTP helper → `utils/api/`, and let Eden do the typing. No new `readBody(): Promise<any>`, no new `fetch()`.
- Filesystem read/write → `Bun.file` / `Bun.write`, not `fs`. Structural ops → `node:fs/promises`.
- Path building → `resolveVirtual()`.
- Config → `prodConfig` from `@podlet/config`, never re-read `config.json`.

## Where things live

| I need to… | Go to |
|---|---|
| Add an HTTP endpoint | `apps/gateway/src/api-routes/`, register in `server.ts` |
| Call it from the web app | `api.*` from `utils/api/share.api.ts` (Eden) |
| Touch agent behaviour / tool loop | `apps/gateway/src/agent-loop/`, `tools/core/core_tools.ts` |
| Add a model-facing tool | `apps/gateway/src/tools/core/core_tools.ts` |
| Change file/artifact handling | `apps/gateway/src/system/sandbox.ts` |
| Change what the agent can see of a repo | `apps/gateway/src/system/tree-policy.ts` |
| Change the shell guard | `system/shell_guard.ts` — the boundary today (§6) |
| Add UI state | `apps/web/src/stores/` |
| Add a screen | `apps/web/src/routes/` |
| Share a type | `packages/types/src/index.ts` |

## Commands

```bash
bun run setup         # one-command native setup → ~/.podlet (deps, venv, link CLI, build web)
bun run start         # python + gateway + web (dev supervisor)
bun run dev:gateway
bun run dev:web
bun run typecheck     # tsc --noEmit in apps/gateway and apps/web
bun run build         # bun --bun vite build (apps/web)
docker compose up --build
```

## Notes for this branch

Tests have been removed from the repository. There is no test runner and no `test` script. Verification is typecheck (`bun run typecheck`), build (`bun run build`), and manual exercise; do not assume a green suite covers your change, and do not reintroduce a test framework without an explicit decision from the maintainer.

Root `tsconfig.json` declares `"types": ["bun"]` — that is the entry `@types/bun` installs under. Do not set it back to `bun-types`, which is not installed and makes a bare `tsc` at the repo root fail with TS2688.
