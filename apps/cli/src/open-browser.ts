/** Command used to open a URL in the platform browser. Pure so it is testable. */
export function browserCommand(url: string, platform: string = process.platform): string[] {
  if (platform === 'darwin') return ['open', url];
  if (platform === 'win32') return ['cmd', '/c', 'start', '""', url];
  return ['xdg-open', url];
}

export interface OpenBrowserOptions {
  platform?: string;
  spawnImpl?: typeof Bun.spawn;
}

/**
 * Best-effort browser launch: detached, stdio ignored, never throws and never
 * blocks. Errors (missing xdg-open, no display, ...) are swallowed — opening
 * the browser must never fail or delay the command.
 */
export function openBrowser(url: string, options: OpenBrowserOptions = {}): void {
  const platform = options.platform ?? process.platform;
  const cmd = browserCommand(url, platform);
  try {
    const spawnImpl = options.spawnImpl ?? Bun.spawn;
    const child = spawnImpl(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    (child as { unref?: () => void }).unref?.();
  } catch {
    // Ignore: browser launch is never fatal.
  }
}
