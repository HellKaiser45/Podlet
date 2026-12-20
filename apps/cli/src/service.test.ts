import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SERVICE_LABEL,
  isHeadless,
  logPath,
  serviceFileContent,
  serviceFilePath,
  servicePathEnv,
  type ServiceSpec,
} from './service.ts';

const SERVE_COMMAND = ['/usr/local/bin/bun', '/repo/apps/cli/src/index.ts', 'serve', '--ui', '--no-open'];
const SECRET = 'a'.repeat(48);

function spec(platform: string, home: string): ServiceSpec {
  return {
    platform,
    home,
    cwd: '/repo',
    command: SERVE_COMMAND,
    env: { PODLET_CORE_SECRET: SECRET },
    logPath: logPath(home),
  };
}

function httpsSpec(platform: string, home: string): ServiceSpec {
  const s = spec(platform, home);
  s.env = { ...s.env, PODLET_HTTPS: '1' };
  s.https = true;
  return s;
}

describe('service unit content', () => {
  test('linux systemd user unit: serve command + core secret env', () => {
    const content = serviceFileContent(spec('linux', '/home/u'));
    expect(content).toContain('ExecStart=/usr/local/bin/bun /repo/apps/cli/src/index.ts serve --ui --no-open');
    expect(content).toContain(`Environment="PODLET_CORE_SECRET=${SECRET}"`);
    expect(content).toContain('WorkingDirectory=/repo');
    expect(content).toContain('StandardOutput=append:/home/u/.podlet/logs/gateway.log');
    expect(content).toContain('WantedBy=default.target');
  });

  test('linux systemd unit lives in ~/.config/systemd/user', () => {
    expect(serviceFilePath(spec('linux', '/home/u'))).toBe('/home/u/.config/systemd/user/podlet.service');
  });

  test('linux systemd unit quotes args with spaces', () => {
    const s = spec('linux', '/home/u');
    s.command = ['/usr/local/bin/bun', '/my repo/cli/src/index.ts', 'serve'];
    const content = serviceFileContent(s);
    expect(content).toContain('ExecStart=/usr/local/bin/bun "/my repo/cli/src/index.ts" serve');
  });

  test('macOS LaunchAgent plist: serve command + core secret env, RunAtLoad', () => {
    const content = serviceFileContent(spec('darwin', '/Users/u'));
    expect(content).toContain(`<string>${SERVICE_LABEL}</string>`);
    expect(content).toContain('<string>serve</string>');
    expect(content).toContain('<string>--ui</string>');
    expect(content).toContain('<key>PODLET_CORE_SECRET</key>');
    expect(content).toContain(`<string>${SECRET}</string>`);
    expect(content).toContain('<key>RunAtLoad</key>');
    expect(content).toContain('/Users/u/.podlet/logs/gateway.log');
  });

  test('macOS plist lives under ~/Library/LaunchAgents', () => {
    expect(serviceFilePath(spec('darwin', '/Users/u'))).toBe(
      `/Users/u/Library/LaunchAgents/${SERVICE_LABEL}.plist`,
    );
  });

  test('windows Startup .cmd: serves command + env, no admin', () => {
    const content = serviceFileContent(spec('win32', 'C:/Users/u'));
    expect(content).toContain(`set "PODLET_CORE_SECRET=${SECRET}"`);
    expect(content).toContain('"serve" "--ui" "--no-open"');
    expect(content).toContain('cd /d "/repo"');
    expect(content).toContain('gateway.log');
  });

  test('windows Startup entry lives in the user Startup folder', () => {
    const path = serviceFilePath(spec('win32', 'C:/Users/u'));
    expect(path).toContain('Microsoft');
    expect(path).toContain('Startup');
    expect(path.endsWith('.cmd')).toBe(true);
  });

  test('log path is ~/.podlet/logs/gateway.log', () => {
    expect(logPath('/home/u')).toBe('/home/u/.podlet/logs/gateway.log');
  });
});

describe('service unit https env', () => {
  test('linux unit carries PODLET_HTTPS=1 when installed with https on', () => {
    const content = serviceFileContent(httpsSpec('linux', '/home/u'));
    expect(content).toContain('Environment="PODLET_HTTPS=1"');
  });

  test('linux unit has no PODLET_HTTPS when https is off', () => {
    const content = serviceFileContent(spec('linux', '/home/u'));
    expect(content).not.toContain('PODLET_HTTPS');
  });

  test('macOS plist carries PODLET_HTTPS when https is on, absent otherwise', () => {
    expect(serviceFileContent(httpsSpec('darwin', '/Users/u'))).toContain('<key>PODLET_HTTPS</key>');
    expect(serviceFileContent(spec('darwin', '/Users/u'))).not.toContain('PODLET_HTTPS');
  });

  test('windows Startup .cmd carries PODLET_HTTPS when https is on, absent otherwise', () => {
    expect(serviceFileContent(httpsSpec('win32', 'C:/Users/u'))).toContain('set "PODLET_HTTPS=1"');
    expect(serviceFileContent(spec('win32', 'C:/Users/u'))).not.toContain('PODLET_HTTPS');
  });
});

describe('service unit PATH env', () => {
  test('linux systemd unit carries a PATH with the user-local tool dirs', () => {
    const s = spec('linux', '/home/u');
    s.env = { ...s.env, PATH: servicePathEnv('linux', '/home/u', '/usr/bin:/bin') };
    const content = serviceFileContent(s);
    expect(content).toContain('Environment="PATH=');
    expect(content).toContain('/home/u/.local/bin');
    expect(content).toContain('/home/u/.bun/bin');
    expect(content).toContain('/home/u/.local/node/bin');
    expect(content).toContain('Environment="PATH=/home/u/.local/bin:/home/u/.bun/bin:/home/u/.local/node/bin:/usr/bin:/bin"');
  });

  test('servicePathEnv prepends only the dirs that are not already present', () => {
    const path = servicePathEnv('linux', '/home/u', '/home/u/.local/bin:/usr/bin');
    expect(path).toBe('/home/u/.bun/bin:/home/u/.local/node/bin:/home/u/.local/bin:/usr/bin');
    expect(servicePathEnv('linux', '/home/u', '/home/u/.local/bin:/home/u/.bun/bin:/home/u/.local/node/bin:/usr/bin')).toBe(
      '/home/u/.local/bin:/home/u/.bun/bin:/home/u/.local/node/bin:/usr/bin',
    );
  });

  test('macOS plist carries a PATH containing the user-local tool dirs', () => {
    const s = spec('darwin', '/Users/u');
    s.env = { ...s.env, PATH: servicePathEnv('darwin', '/Users/u', '/usr/bin:/bin') };
    const content = serviceFileContent(s);
    expect(content).toContain('<key>PATH</key>');
    expect(content).toContain('/Users/u/.local/bin');
    expect(content).toContain('/Users/u/.bun/bin');
  });

  test('windows .cmd carries a PATH containing the node and bun dirs', () => {
    const s = spec('win32', 'C:/Users/u');
    s.env = { ...s.env, PATH: 'C:/Users/u/AppData/Local/node;C:/Users/u/.bun/bin;C:/Windows' };
    const content = serviceFileContent(s);
    expect(content).toContain('set "PATH=');
    expect(content).toContain('AppData/Local/node');
    expect(content).toContain('.bun/bin');
  });
});

describe('isHeadless', () => {
  test('linux without DISPLAY or WAYLAND_DISPLAY is headless', () => {
    expect(isHeadless({}, 'linux')).toBe(true);
    expect(isHeadless({ PATH: '/usr/bin' }, 'linux')).toBe(true);
  });

  test('linux with DISPLAY or WAYLAND_DISPLAY is not headless', () => {
    expect(isHeadless({ DISPLAY: ':0' }, 'linux')).toBe(false);
    expect(isHeadless({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toBe(false);
  });

  test('BSD behaves like linux', () => {
    expect(isHeadless({}, 'freebsd')).toBe(true);
    expect(isHeadless({ DISPLAY: ':0' }, 'freebsd')).toBe(false);
  });

  test('macOS and Windows are never headless', () => {
    expect(isHeadless({}, 'darwin')).toBe(false);
    expect(isHeadless({}, 'win32')).toBe(false);
  });
});

describe('service install paths stay inside a temp dir', () => {
  test('all three unit paths resolve under the given home', () => {
    const home = mkdtempSync(join(tmpdir(), 'podlet-service-test-'));
    try {
      for (const platform of ['linux', 'darwin', 'win32']) {
        const path = serviceFilePath(spec(platform, home));
        expect(path.startsWith(home)).toBe(true);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
