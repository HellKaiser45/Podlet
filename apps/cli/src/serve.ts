import { prodConfig } from '@podlet/config';
import { mkdir } from 'node:fs/promises';
import { writeDiscovery, removeDiscovery } from './discovery.ts';

export interface ServeOptions {
  ui: boolean;
  port?: number;
}

/**
 * Boot the gateway in this process. `--ui` opts into serving the monorepo web
 * build (apps/web/dist); plain serve is the headless gateway. A discovery file
 * is written once the server is listening so client commands can find it.
 */
export async function serveCommand(options: ServeOptions): Promise<never> {
  const config = options.port !== undefined ? { ...prodConfig, port: options.port } : prodConfig;

  const [{ default: AppContainer }, { createServer, cleanup }] = await Promise.all([
    import('../../gateway/src/runtime.ts'),
    import('../../gateway/src/server.ts'),
  ]);

  // The container opens its SQLite file before any other init step, so the
  // data directory has to exist first.
  await mkdir(config.podletDir, { recursive: true });
  const container = new AppContainer(config);
  await container.init();
  await createServer(container, { serveUi: options.ui });

  const advertisedHost =
    config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const url = `http://${advertisedHost}:${config.port}`;
  await writeDiscovery({ pid: process.pid, port: config.port, url });
  process.stderr.write(
    `[podlet] gateway listening at ${url}${options.ui ? ' (ui enabled)' : ''}\n`,
  );

  const shutdown = async () => {
    await removeDiscovery();
    await cleanup(container);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  // The listening server keeps the event loop alive; never resolve.
  await new Promise<never>(() => {});
  throw new Error('serve exited unexpectedly');
}
