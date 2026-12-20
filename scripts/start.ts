import { serveCommand } from '../apps/cli/src/serve.ts';

// `bun run start` is the dev-server-style entry point. It delegates to the real
// product path (`podlet serve --ui`), which starts the agent core on loopback
// with the core secret, mounts the web build, prints the pairing QR and runs
// the LAN self-probe. Keeps the process in the foreground.
await serveCommand({ ui: true });
