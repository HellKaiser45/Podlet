# Podlet — Architecture Guide

> **Audience:** developers and AI coding agents working in this repository.
> **Purpose:** explain how the pieces fit, and encode the Bun and Eden Treaty conventions so new code matches the existing code instead of drifting back to Node idioms.

---

## 1. What Podlet is

A self-hosted AI agent workspace. The user chats with a model; the model runs tools (read/write files, run shell commands, spawn sub-agents, call MCP servers) against a **virtual filesystem** scoped to a single conversation. Generated files show up in a side drawer where the user can browse, edit, download, or delete them.

Three processes, one data directory.

```
┌──────────────┐   Eden Treaty    ┌─────────────────────┐   HTTP    ┌──────────────────┐
│  Browser     │ ───────────────► │  Gateway            │ ────────► │  agent_core_py   │
│  SolidJS     │   (typed, /api)  │  Bun + Elysia       │           │  FastAPI/uvicorn │
│  :3002       │ ◄─────────────── │  :3000              │ ◄──────── │  :8000           │
└──────────────┘   SSE stream     └────────┬────────────┘           └──────────────────┘
                                           │
                                    ┌──────┴──────┐
                                    │  ~/.podlet  │
                                    │  config, db │
                                    │  agents,    │
                                    │  runs/      │
                                    └─────────────┘
```

- **Gateway** (`apps/gateway`) — Bun + Elysia. Owns all state: SQLite, agents, prompts, skills, models, MCP servers, the virtual filesystem, the agent loop, and the Landlock jail. This is where the real work happens.
- **Web** (`apps/web`) — SolidJS + Vite. Thin UI. Talks to the gateway **only** through the Eden Treaty client.
- **agent_core_py** (`agent_core_py`) — FastAPI. Thin wrapper that forwards LLM completions and transcription to provider SDKs (LiteLLM, faster-whisper). Stateless; holds no Podlet data.

Three runtimes. When in doubt, the gateway is the source of truth and the web app is a view.

---

## 2. Repository map

```
apps/
  gateway/                     Bun + Elysia — the whole backend
    src/
      start_prod_server.ts     ENTRYPOINT. config → container → createServer → listen
      server.ts                createServer(): mounts /api/*, static frontend, SPA fallback
      index.ts                 type-only entrypoint; exports `App` for Eden, no side effects
      runtime.ts               AppContainer: wires every manager, watches config files
      orchestrator.ts          run lifecycle, sub-agent registration
      agent-loop/
        chat-loop.ts           the agent turn: model → tool calls → repeat
        generation-runner.ts   non-chat generation (images, audio, transcription)
      api-routes/              one file per resource; Elysia plugins
        agents-routes.ts  models-routes.ts  prompts-routes.ts
        skills-routes.ts  mcps-routes.ts    secrets-routes.ts
        files-routes.ts   transcribe-routes.ts  resources-routes.ts
      system/                  everything stateful
        sandbox.ts             VirtualFileSystem — virtual paths, tree, uploads, archives
        tree-policy.ts         gitignore parser + NOISE/HEAVY classification
        landlock.ts            Landlock WRITE confinement via bun:ffi (reads are not confined)
        jail_launcher.ts       short-lived process: confine self, then execvp the command
        shell_guard.ts         pre-spawn command filter (UX + defense in depth only)
        agents.ts  prompts.ts  skills.ts  models.ts  mcp/  secrets.ts
        vision.ts  vision-hydrate.ts  vision-cache.ts  artifact-hydrate.ts
        capabilities.ts  file-limits.ts  files.ts  usage.ts
      db/                      drizzle schema + client (bun:sqlite)
      tools/
        core/core_tools.ts     the tool surface exposed to the model
        mcp/client.ts          MCP server process management
        agents-as-tools.ts     sub-agents callable as tools
      types.ts                 gateway-local types

  web/                         SolidJS + Vite
    src/
      index.tsx                mount
      App.tsx                  router
      routes/                  Models, Mcps, Prompts, Skills, AgentBuilder, playground
      components/
        chat/                  conversation, bubbles, chatBox, ActivityPanel, ApprovalPanel
        editor/                EditorPanel, ResourcePage, EmptyDetail, per-resource dialogs
        agent-builder/         agent CRUD surface
        fileDrawer/            virtual filesystem tree + drawer
        models/  skills/  ui/  shared primitives
      hooks/                   shared UI hooks (e.g. useResourceSelection)
      stores/                  solid-js/store — one per concern
      utils/api/               the ONLY place HTTP happens
        share.api.ts           builds the Eden client ← single source of truth
        file.api.ts  agent.api.ts
        http.ts                non-request HTTP helpers (error shaping etc.)
      types/                   web-local types

packages/
  types/                       shared with BOTH gateway and web. No runtime deps.
  config/                      ~/.podlet/config.json loader → prodConfig
  api-client/                  Eden client factory (treaty<App>) — the standard for all web→gateway calls

agent_core_py/                 FastAPI LLM/STT service
.podlet/                       seed data, copied to ~/.podlet on first run
scripts/
  setup.ts                     one-command native setup (deps, venv, seed ~/.podlet, link CLI, build web)
  install.sh                   curl-able installer: installs Bun, clones, runs `bun run setup`
  start.ts                     dev supervisor (python + gateway + web)
  verify-jail.ts               self-jails and probes that writes outside the root are denied (Linux/container only)
```

**Boundary rule:** `packages/types` may be imported by gateway and web. The web app must never import from `apps/gateway/src/**` except the `App` **type**.

---

## 3. Data layout — `~/.podlet`

Docker bind-mounts this to `/root/.podlet`; `HOME=/root` is pinned in the image so `homedir()` resolves consistently.

```
~/.podlet/
  config.json            ports, host, db name, safemode, vision settings
  .env                   provider API keys (never loaded into gateway process env)
  podlet.db              SQLite: chats, messages, HIL frames
  models.json            model definitions
  mcp.json               MCP server definitions
  agents/*.json          agent definitions
  prompts/*.md           system prompts, referenced by agents
  skills/<name>/SKILL.md agent skills
  runs/<runId>/
    workspace/           files the user uploaded — agent reads, cannot write
    artifacts/           files the agent produced — agent writes freely
```

### Virtual filesystem roots

`VirtualFileSystem` (`system/sandbox.ts`) exposes exactly three virtual roots:

| Root | Backing path | Agent write? | Human write? |
|---|---|---|---|
| `workspace` | `runs/<runId>/workspace` | **no** (read-only via tool layer) | yes, directly on disk |
| `artifacts` | `runs/<runId>/artifacts` | yes | yes |
| `skills` | `~/.podlet/skills` | no | yes |

Every tool path must start with `workspace/`, `artifacts/`, or `skills/` — anything else is rejected. Of these three roots, only `artifacts/` is writable inside the Landlock jail (§6).

**Never** build a real filesystem path from user/model input without routing it through `resolveVirtual()`. That function is the path-traversal boundary: it rejects `..`, absolute paths, and symlink escapes.

---

## 4. Eden Treaty — how typing flows

Elysia infers route types from handler signatures. Eden (`@elysiajs/eden`) turns those into a typed client, so the web app gets compile-time checking on every route, param, query, and body — with no codegen and no hand-written interfaces.

**Eden is the standard.** All web→gateway calls go through the treaty client — well over 30 call sites across the stores and routes have been converted, and the raw-`fetch()` debt is gone except for the documented exceptions below.

### The chain

```
apps/gateway/src/server.ts:createServer()
        │  returns Elysia<...> with every .use() route merged in
        ▼
apps/gateway/src/index.ts
        export type App = Awaited<ReturnType<typeof createServer>>
        │   (the gateway package's "types" field points at this file)
        ▼
packages/api-client/src/index.ts
        import type { App } from '@podlet/gateway'
        export const appbase = (baseUrl: string) => treaty<App>(baseUrl)
        │
        ▼
apps/web/src/utils/api/share.api.ts
        export const api = appbase(BASE_URL).api
        │
        ▼
anywhere in the web app
        await api.files.limits.get()
        await api.agents({ id }).put(body)     ← body is type-checked
```

The api-client imports `App` with `import type`, so pulling the type across the package boundary **never executes the gateway**: no DB is opened, no config is read, no port is bound. Type-only import plus a side-effect-free `index.ts` is what makes this safe.

### The one rule you must not break

`apps/gateway/src/index.ts` must export `App` as the **awaited** result of `createServer`, and must **not call** `createServer` at module scope.

`createServer` is `async` and has side effects (opens the DB, reads config, calls `.listen()`). Getting this wrong makes `App` a `Promise<Elysia>`, which silently poisons the whole chain: `treaty<App>` stops constraining, every `api.*` call loses its types, and the failure surfaces in the browser stores rather than at the source. If you see `as unknown as Parameters<typeof api.x.post>[0]` anywhere, this bug has returned.

```ts
// apps/gateway/src/index.ts — correct
import type { createServer } from './server';

// The App type is derived from createServer's signature alone. Importing this
// module must have no side effects: calling createServer binds a port and needs
// a live AppContainer, so the type is read from the factory, never from a call.
export type App = Awaited<ReturnType<typeof createServer>>
```

### Adding an endpoint

1. Define the route in `apps/gateway/src/api-routes/<resource>-routes.ts` **with an explicit schema** — `params`, `query`, and `body` via `t.Object`. Routes without schemas give Eden nothing to infer.
2. Register the router in `server.ts` via `.use(...)` inside the `new Elysia({ prefix: '/api' })` chain.
3. Call it from the web app as `api.<prefix>.<path>({ params }).<method>(body)`.
4. **Never** add a `fetch()` call to a store. If Eden can't express it, stop and justify it in a comment (see below).

### The only raw `fetch` exceptions left — `apps/web/src/utils/api/file.api.ts`

All five are in that one file, and each carries a `// Raw URL by design` or `// EDEN-TODO` comment saying why:

| Function | Why it is still raw |
|---|---|
| `downloadFile` | Browser `<a href>` navigation. The browser streams the response straight to disk with `Content-Disposition` and Range support; Eden would buffer it into page memory. |
| `downloadFolder` | Same anchor navigation — the gateway streams the ZIP. |
| `artifactFileUrl` | Same anchor URL form, used for media elements and links on artifact cards. |
| `deleteFile` | **EDEN-TODO** — param encoding. Eden appends dynamic path params verbatim (no percent-encoding), so a virtual path containing slashes (`artifacts/sub/a.py`) would become several URL segments instead of one encoded `:fileid` segment and miss the route. |
| `updateFileContent` | **EDEN-TODO** — same verbatim-param issue as `deleteFile`. |

Rule of thumb: if you convert one of these, prove Eden's param serialisation is byte-identical to the hand-built URL *and* that the browser navigation semantics survive. Until then, keep the `fetch`/anchor and keep the comment.

SSE streams are **not** an exception: the chat stream uses `api.chat.post` with `{ fetch: { signal } }`, which is Eden's escape hatch for streaming.

---

## 5. Bun conventions

This project targets **Bun** (1.3+) end to end. Node APIs work, but each one you use is a place where a Bun-native equivalent was skipped. Match the table.

### Use these

| Need | Bun API | Instead of |
|---|---|---|
| Read a file | `Bun.file(p).text()` / `.json()` / `.arrayBuffer()` | `fs.readFile` |
| Read a file's bytes as a stream | `Bun.file(p).stream()` | `fs.createReadStream` |
| Check existence | `await Bun.file(p).exists()` | `fs.existsSync` |
| File size / mtime | `await Bun.file(p).stat()` | `fs.stat` |
| Write a file | `Bun.write(p, data)` or `Bun.file(p).write(s)` | `fs.writeFile` |
| Delete a file | `await Bun.file(p).unlink()` | `fs.unlink` |
| Spawn a process | `Bun.spawn([...], { stdio: [...] })` | `child_process.spawn` |
| Shell one-liner | `await Bun.$`echo ${v}`` | `execSync` |
| SQLite | `import { Database } from 'bun:sqlite'` | `better-sqlite3` |
| Password / token hash | `Bun.password.hash/verify` | `bcrypt` |
| SHA / HMAC | `new Bun.CryptoHasher('sha256')` | `crypto.createHash` |
| UUID | `crypto.randomUUID()` (v4) or `randomUUIDv7()` from `'bun'` | `uuid` package, `Math.random()` |
| Glob | `new Bun.Glob(pattern).scan()` | `fast-glob` |
| Sleep | `Bun.sleep(ms)` | `setTimeout` promise wrapper |
| Server | `Bun.serve()` (Elysia wraps this) | `http.createServer`, express |
| Env file | Bun auto-loads `.env` | `dotenv` |
| Watch mode | `bun --watch` | nodemon |
| Directory of this file | `import.meta.dir` | `__dirname` |
| Run a script | `bun run script.ts` | ts-node / tsx |

### Keep these — no Bun equivalent exists

- `node:path` — `join`, `resolve`, `dirname`, `basename`, `relative`, `sep`
- `node:fs/promises` — `mkdir`, `readdir`, `rm`, `stat`, `rename`, `chmod`, `copyFile`, `open`, `lstat`, `readlink`, `symlink`
- `node:fs` — `realpathSync`, and the sync reader used in `tree-policy.ts` (synchronous by design in a hot path)
- `node:os` — `homedir`, `tmpdir`

`Bun.file` covers read / write / exists / stat / unlink only. Anything structural (mkdir, rename, chmod, readdir) stays on `node:fs/promises`.

### Where Bun-nativeness already holds — do not regress it

| Area | What it uses |
|---|---|
| `scripts/start.ts` | `Bun.spawn` for the python/gateway/web supervisor; `Bun.$` for shell steps |
| `scripts/setup.ts`, `scripts/verify-jail.ts` | `Bun.# Podlet — Architecture Guide

> **Audience:** developers and AI coding agents working in this repository.
> **Purpose:** explain how the pieces fit, and encode the Bun and Eden Treaty conventions so new code matches the existing code instead of drifting back to Node idioms.

---

## 1. What Podlet is

A self-hosted AI agent workspace. The user chats with a model; the model runs tools (read/write files, run shell commands, spawn sub-agents, call MCP servers) against a **virtual filesystem** scoped to a single conversation. Generated files show up in a side drawer where the user can browse, edit, download, or delete them.

Three processes, one data directory.

```
┌──────────────┐   Eden Treaty    ┌─────────────────────┐   HTTP    ┌──────────────────┐
│  Browser     │ ───────────────► │  Gateway            │ ────────► │  agent_core_py   │
│  SolidJS     │   (typed, /api)  │  Bun + Elysia       │           │  FastAPI/uvicorn │
│  :3002       │ ◄─────────────── │  :3000              │ ◄──────── │  :8000           │
└──────────────┘   SSE stream     └────────┬────────────┘           └──────────────────┘
                                           │
                                    ┌──────┴──────┐
                                    │  ~/.podlet  │
                                    │  config, db │
                                    │  agents,    │
                                    │  runs/      │
                                    └─────────────┘
```

- **Gateway** (`apps/gateway`) — Bun + Elysia. Owns all state: SQLite, agents, prompts, skills, models, MCP servers, the virtual filesystem, the agent loop, and the Landlock jail. This is where the real work happens.
- **Web** (`apps/web`) — SolidJS + Vite. Thin UI. Talks to the gateway **only** through the Eden Treaty client.
- **agent_core_py** (`agent_core_py`) — FastAPI. Thin wrapper that forwards LLM completions and transcription to provider SDKs (LiteLLM, faster-whisper). Stateless; holds no Podlet data.

Three runtimes. When in doubt, the gateway is the source of truth and the web app is a view.

---

## 2. Repository map

```
apps/
  gateway/                     Bun + Elysia — the whole backend
    src/
      start_prod_server.ts     ENTRYPOINT. config → container → createServer → listen
      server.ts                createServer(): mounts /api/*, static frontend, SPA fallback
      index.ts                 type-only entrypoint; exports `App` for Eden, no side effects
      runtime.ts               AppContainer: wires every manager, watches config files
      orchestrator.ts          run lifecycle, sub-agent registration
      agent-loop/
        chat-loop.ts           the agent turn: model → tool calls → repeat
        generation-runner.ts   non-chat generation (images, audio, transcription)
      api-routes/              one file per resource; Elysia plugins
        agents-routes.ts  models-routes.ts  prompts-routes.ts
        skills-routes.ts  mcps-routes.ts    secrets-routes.ts
        files-routes.ts   transcribe-routes.ts  resources-routes.ts
      system/                  everything stateful
        sandbox.ts             VirtualFileSystem — virtual paths, tree, uploads, archives
        tree-policy.ts         gitignore parser + NOISE/HEAVY classification
        landlock.ts            Landlock WRITE confinement via bun:ffi (reads are not confined)
        jail_launcher.ts       short-lived process: confine self, then execvp the command
        shell_guard.ts         pre-spawn command filter (UX + defense in depth only)
        agents.ts  prompts.ts  skills.ts  models.ts  mcp/  secrets.ts
        vision.ts  vision-hydrate.ts  vision-cache.ts  artifact-hydrate.ts
        capabilities.ts  file-limits.ts  files.ts  usage.ts
      db/                      drizzle schema + client (bun:sqlite)
      tools/
        core/core_tools.ts     the tool surface exposed to the model
        mcp/client.ts          MCP server process management
        agents-as-tools.ts     sub-agents callable as tools
      types.ts                 gateway-local types

  web/                         SolidJS + Vite
    src/
      index.tsx                mount
      App.tsx                  router
      routes/                  Models, Mcps, Prompts, Skills, AgentBuilder, playground
      components/
        chat/                  conversation, bubbles, chatBox, ActivityPanel, ApprovalPanel
        editor/                EditorPanel, ResourcePage, EmptyDetail, per-resource dialogs
        agent-builder/         agent CRUD surface
        fileDrawer/            virtual filesystem tree + drawer
        models/  skills/  ui/  shared primitives
      hooks/                   shared UI hooks (e.g. useResourceSelection)
      stores/                  solid-js/store — one per concern
      utils/api/               the ONLY place HTTP happens
        share.api.ts           builds the Eden client ← single source of truth
        file.api.ts  agent.api.ts
        http.ts                non-request HTTP helpers (error shaping etc.)
      types/                   web-local types

packages/
  types/                       shared with BOTH gateway and web. No runtime deps.
  config/                      ~/.podlet/config.json loader → prodConfig
  api-client/                  Eden client factory (treaty<App>) — the standard for all web→gateway calls

agent_core_py/                 FastAPI LLM/STT service
.podlet/                       seed data, copied to ~/.podlet on first run
scripts/
  setup.ts                     one-command native setup (deps, venv, seed ~/.podlet, link CLI, build web)
  install.sh                   curl-able installer: installs Bun, clones, runs `bun run setup`
  start.ts                     dev supervisor (python + gateway + web)
  verify-jail.ts               self-jails and probes that writes outside the root are denied (Linux/container only)
```

**Boundary rule:** `packages/types` may be imported by gateway and web. The web app must never import from `apps/gateway/src/**` except the `App` **type**.

---

## 3. Data layout — `~/.podlet`

Docker bind-mounts this to `/root/.podlet`; `HOME=/root` is pinned in the image so `homedir()` resolves consistently.

```
~/.podlet/
  config.json            ports, host, db name, safemode, vision settings
  .env                   provider API keys (never loaded into gateway process env)
  podlet.db              SQLite: chats, messages, HIL frames
  models.json            model definitions
  mcp.json               MCP server definitions
  agents/*.json          agent definitions
  prompts/*.md           system prompts, referenced by agents
  skills/<name>/SKILL.md agent skills
  runs/<runId>/
    workspace/           files the user uploaded — agent reads, cannot write
    artifacts/           files the agent produced — agent writes freely
```

### Virtual filesystem roots

`VirtualFileSystem` (`system/sandbox.ts`) exposes exactly three virtual roots:

| Root | Backing path | Agent write? | Human write? |
|---|---|---|---|
| `workspace` | `runs/<runId>/workspace` | **no** (read-only via tool layer) | yes, directly on disk |
| `artifacts` | `runs/<runId>/artifacts` | yes | yes |
| `skills` | `~/.podlet/skills` | no | yes |

Every tool path must start with `workspace/`, `artifacts/`, or `skills/` — anything else is rejected. Of these three roots, only `artifacts/` is writable inside the Landlock jail (§6).

**Never** build a real filesystem path from user/model input without routing it through `resolveVirtual()`. That function is the path-traversal boundary: it rejects `..`, absolute paths, and symlink escapes.

---

## 4. Eden Treaty — how typing flows

Elysia infers route types from handler signatures. Eden (`@elysiajs/eden`) turns those into a typed client, so the web app gets compile-time checking on every route, param, query, and body — with no codegen and no hand-written interfaces.

**Eden is the standard.** All web→gateway calls go through the treaty client — well over 30 call sites across the stores and routes have been converted, and the raw-`fetch()` debt is gone except for the documented exceptions below.

### The chain

```
apps/gateway/src/server.ts:createServer()
        │  returns Elysia<...> with every .use() route merged in
        ▼
apps/gateway/src/index.ts
        export type App = Awaited<ReturnType<typeof createServer>>
        │   (the gateway package's "types" field points at this file)
        ▼
packages/api-client/src/index.ts
        import type { App } from '@podlet/gateway'
        export const appbase = (baseUrl: string) => treaty<App>(baseUrl)
        │
        ▼
apps/web/src/utils/api/share.api.ts
        export const api = appbase(BASE_URL).api
        │
        ▼
anywhere in the web app
        await api.files.limits.get()
        await api.agents({ id }).put(body)     ← body is type-checked
```

The api-client imports `App` with `import type`, so pulling the type across the package boundary **never executes the gateway**: no DB is opened, no config is read, no port is bound. Type-only import plus a side-effect-free `index.ts` is what makes this safe.

### The one rule you must not break

`apps/gateway/src/index.ts` must export `App` as the **awaited** result of `createServer`, and must **not call** `createServer` at module scope.

`createServer` is `async` and has side effects (opens the DB, reads config, calls `.listen()`). Getting this wrong makes `App` a `Promise<Elysia>`, which silently poisons the whole chain: `treaty<App>` stops constraining, every `api.*` call loses its types, and the failure surfaces in the browser stores rather than at the source. If you see `as unknown as Parameters<typeof api.x.post>[0]` anywhere, this bug has returned.

```ts
// apps/gateway/src/index.ts — correct
import type { createServer } from './server';

// The App type is derived from createServer's signature alone. Importing this
// module must have no side effects: calling createServer binds a port and needs
// a live AppContainer, so the type is read from the factory, never from a call.
export type App = Awaited<ReturnType<typeof createServer>>
```

### Adding an endpoint

1. Define the route in `apps/gateway/src/api-routes/<resource>-routes.ts` **with an explicit schema** — `params`, `query`, and `body` via `t.Object`. Routes without schemas give Eden nothing to infer.
2. Register the router in `server.ts` via `.use(...)` inside the `new Elysia({ prefix: '/api' })` chain.
3. Call it from the web app as `api.<prefix>.<path>({ params }).<method>(body)`.
4. **Never** add a `fetch()` call to a store. If Eden can't express it, stop and justify it in a comment (see below).

### The only raw `fetch` exceptions left — `apps/web/src/utils/api/file.api.ts`

All five are in that one file, and each carries a `// Raw URL by design` or `// EDEN-TODO` comment saying why:

| Function | Why it is still raw |
|---|---|
| `downloadFile` | Browser `<a href>` navigation. The browser streams the response straight to disk with `Content-Disposition` and Range support; Eden would buffer it into page memory. |
| `downloadFolder` | Same anchor navigation — the gateway streams the ZIP. |
| `artifactFileUrl` | Same anchor URL form, used for media elements and links on artifact cards. |
| `deleteFile` | **EDEN-TODO** — param encoding. Eden appends dynamic path params verbatim (no percent-encoding), so a virtual path containing slashes (`artifacts/sub/a.py`) would become several URL segments instead of one encoded `:fileid` segment and miss the route. |
| `updateFileContent` | **EDEN-TODO** — same verbatim-param issue as `deleteFile`. |

Rule of thumb: if you convert one of these, prove Eden's param serialisation is byte-identical to the hand-built URL *and* that the browser navigation semantics survive. Until then, keep the `fetch`/anchor and keep the comment.

SSE streams are **not** an exception: the chat stream uses `api.chat.post` with `{ fetch: { signal } }`, which is Eden's escape hatch for streaming.

---

## 5. Bun conventions

This project targets **Bun** (1.3+) end to end. Node APIs work, but each one you use is a place where a Bun-native equivalent was skipped. Match the table.

### Use these

| Need | Bun API | Instead of |
|---|---|---|
| Read a file | `Bun.file(p).text()` / `.json()` / `.arrayBuffer()` | `fs.readFile` |
| Read a file's bytes as a stream | `Bun.file(p).stream()` | `fs.createReadStream` |
| Check existence | `await Bun.file(p).exists()` | `fs.existsSync` |
| File size / mtime | `await Bun.file(p).stat()` | `fs.stat` |
| Write a file | `Bun.write(p, data)` or `Bun.file(p).write(s)` | `fs.writeFile` |
| Delete a file | `await Bun.file(p).unlink()` | `fs.unlink` |
| Spawn a process | `Bun.spawn([...], { stdio: [...] })` | `child_process.spawn` |
| Shell one-liner | `await Bun.$`echo ${v}`` | `execSync` |
| SQLite | `import { Database } from 'bun:sqlite'` | `better-sqlite3` |
| Password / token hash | `Bun.password.hash/verify` | `bcrypt` |
| SHA / HMAC | `new Bun.CryptoHasher('sha256')` | `crypto.createHash` |
| UUID | `crypto.randomUUID()` (v4) or `randomUUIDv7()` from `'bun'` | `uuid` package, `Math.random()` |
| Glob | `new Bun.Glob(pattern).scan()` | `fast-glob` |
| Sleep | `Bun.sleep(ms)` | `setTimeout` promise wrapper |
| Server | `Bun.serve()` (Elysia wraps this) | `http.createServer`, express |
| Env file | Bun auto-loads `.env` | `dotenv` |
| Watch mode | `bun --watch` | nodemon |
| Directory of this file | `import.meta.dir` | `__dirname` |
| Run a script | `bun run script.ts` | ts-node / tsx |

### Keep these — no Bun equivalent exists

- `node:path` — `join`, `resolve`, `dirname`, `basename`, `relative`, `sep`
- `node:fs/promises` — `mkdir`, `readdir`, `rm`, `stat`, `rename`, `chmod`, `copyFile`, `open`, `lstat`, `readlink`, `symlink`
- `node:fs` — `realpathSync`, and the sync reader used in `tree-policy.ts` (synchronous by design in a hot path)
- `node:os` — `homedir`, `tmpdir`

`Bun.file` covers read / write / exists / stat / unlink only. Anything structural (mkdir, rename, chmod, readdir) stays on `node:fs/promises`.

### Where Bun-nativeness already holds — do not regress it

| Area | What it uses |
|---|---|
| `scripts/start.ts` | `Bun.spawn` for the python/gateway/web supervisor; `Bun.$` for shell steps |
 / `Bun.spawn`, run as `bun run <file>` |
| `system/vision.ts` | `new Bun.CryptoHasher("sha256")` for image cache keys |
| Run and message ids | `crypto.randomUUID()` / `randomUUIDv7()` from `'bun'` — no `uuid` package |
| Web scripts | every script is `bun --bun vite` / `bun --bun vite build` / `bun --bun vite preview` — Vite on Bun's runtime, not Node's |
| Gateway dev script | `bun run --watch src/start_prod_server.ts` |
| Base images | `oven/bun:1` (frontend build) and `oven/bun:1-debian` (gateway). No Node base image anywhere, and `npx` does not appear in the image — `.podlet/mcp.json` launches MCP servers with `bunx` |
| SQLite | `bun:sqlite` via drizzle |

### Scripts and tooling rules

- Every `package.json` script runs through Bun. A bare `vite` / `tsc` / `node` invocation is a bug — prefix with `bun --bun` when the tool must run on Bun's runtime.
- Base images are `oven/bun`. Do not introduce a Node base image, and do not reintroduce `npx`.
- One lockfile: `bun.lock`. Never commit `package-lock.json`, `yarn.lock`, or `pnpm-lock.yaml`.
- `oven/bun:1-debian` is used (not alpine) because the gateway needs Chromium, Python, and shared libraries for MCP servers.
- **There is no test suite.** The repo has no test runner and no `test` script; the suites were deleted by an explicit maintainer decision. Do not reintroduce a test framework without that decision, and do not treat "it compiles" as coverage.

---

## 6. The security model

Two layers. Exactly one of them is the boundary.

### Landlock (the real boundary) — `system/landlock.ts`

A Linux LSM applied by a short-lived helper process, which then `execvp`s the real command (`jail_launcher.ts`). Confinement is inherited by every child and is **irreversible** — which is why it can never be applied inside the gateway process itself.

- Raw syscalls via `bun:ffi`; there are no glibc wrappers.
- **Writes only are confined.** Reads are not confined by the kernel; they are guarded by `shell_guard.ts` before a command runs.
- Deny-by-default ruleset, allowlisted:

  | Kind | Paths |
  |---|---|
  | Writable dirs | the run's `artifacts/` — and nothing else |
  | Writable files | `/dev/null`, `/dev/tty`, `/dev/stdout`, `/dev/stderr` |
  | Reads | not confined by the kernel (guarded by `shell_guard.ts`) |

  Everything outside `artifacts/` — including `workspace/`, `skills/` and the rest of the run directory — fails with EACCES on write. There is no read allowlist and no sandbox configuration.
- Temporary files and tool caches (bun, npm, uv, pip, cargo, go) are redirected under `artifacts/`, the only writable place.
- **Fail closed.** If write confinement cannot be applied, the command is refused and never runs unconfined: `applyLandlock` reporting `applied: false` is an error, not a quiet downgrade. Because macOS cannot run Landlock, **this code can only be verified inside the container.**

#### How to verify the jail

`scripts/verify-jail.ts` is the verification harness: it applies the **production** `applyLandlock` (imported from `system/landlock.ts`, same ruleset shell tools get), then checks that writes outside the writable directory are denied while reads still work, and exits non-zero on any deviation. It **must run as a non-root user** (the script refuses root). Run it through the container:

```bash
docker compose run --rm gateway bun run scripts/verify-jail.ts /app/workspace
```

Expected: `landlock ABI <n>` and every probe PASS — writes to `/tmp`, to the home directory and a `mkdir` next to the run root denied; writes and reads inside the run root allowed; reading the home directory, `/etc/passwd` and `/dev/urandom` allowed, because reads are not confined. The script creates its probe files before jailing itself, since nothing outside the run root can be written afterwards.

**Status: the Docker build itself is unverified.** No build of the image has been run and confirmed from this repo state, so do not describe the jail as "verified in Docker" — the honest claim is that the harness exists and is the way to verify. Any change to `landlock.ts`, `jail_launcher.ts`, or the Dockerfile is unverified until that command passes inside a built image.

### `shell_guard` (defense in depth + UX) — `system/shell_guard.ts`

A pre-spawn string filter that rejects obvious credential reads and returns a readable message. It is **best-effort and bypassable** — interpreter one-liners, `xargs`, `find -exec`, env-var indirection, and `${IFS}` all get through. It exists to fail fast with a good error, not to stop a determined attacker.

**Do not treat `shell_guard` as the security boundary, and do not add rules to it expecting them to hold.** If a rule needs to actually hold, it belongs in Landlock. Reads outside the run directory are guarded by nothing but `shell_guard`: the kernel jail confines writes only, so a command that gets past the guard can read any file the gateway user can read.

### Other invariants

- Provider API keys live in `~/.podlet/.env`, which the gateway **never** loads into its own process env. They are injected into LLM calls only.
- All agent and user paths go through `VirtualFileSystem.resolveVirtual()`. It rejects `..`, absolute paths, and symlink escapes (`realpathSync` check).
- `workspace/` is read-only for the agent. If a tool needs to write, it writes to `artifacts/`.

---

## 7. Working in this repo

### Commands

```bash
bun run setup                    # one-command setup: deps, venv, ~/.podlet seed, link CLI, build web
bun run start                    # dev supervisor: python + gateway + web
bun run dev:gateway              # gateway only (--watch)
bun run dev:web                  # web only
bun run typecheck                # tsc --noEmit in apps/gateway then apps/web
bun run build                    # bun --bun vite build for apps/web
docker compose up --build        # full stack (build UNVERIFIED — see §6)
docker compose run --rm gateway bun run scripts/verify-jail.ts /app/workspace
```

Prerequisites: Bun ≥ 1.3, Docker (optional), Python 3.12 (only for local `agent_core_py`).

There is no test command. `bun run typecheck` and `bun run build` are the checks that exist.

### Adding a feature, end to end

1. **Type first** — shared shape in `packages/types/src/index.ts` if both sides need it.
2. **Gateway route** — `api-routes/<resource>-routes.ts` with an explicit `t.Object` schema for params/query/body.
3. **Register** — `.use()` in `server.ts`.
4. **Manager** — if it touches state, put it in `system/` behind a class, and wire it in `runtime.ts`.
5. **Web store** — add an action that calls `api.*` through the Eden client. No `fetch`.
6. **Web UI** — reuse `components/ui/` primitives and `routes/ResourcePage.tsx` rather than writing a new CRUD shell.
7. **Typecheck** — `bun run typecheck` (root) must be clean.

### Style that already exists here — follow it

- Elysia plugins are functions taking `container: AppContainer` and returning `new Elysia({ prefix: '/x' })`.
- Managers are classes constructed with `podletDir`, exposing async methods; `runtime.ts` watches their files with `fs.watch` for hot reload.
- Web stores use `createStore` + `produce` from `solid-js/store`; export accessors, not mutations.
- Comments explain **why**, not what. The existing code does this well; keep the standard.

### Known debt (do not add to it)

- The four resource routes (`Models`, `Mcps`, `Prompts`, `Skills`) duplicate their selection/empty-state logic; `hooks/useResourceSelection.ts` is the new shared home and the migration is partial.
- `system/sandbox.ts` and `system/shell_guard.ts` would benefit from splitting.
- `usageOf()` in `resources.store.ts` duplicates the gateway's `referencedBy()`.
- `deleteFile` / `updateFileContent` in `file.api.ts` are the last Eden conversions blocked on param encoding (see §4).
