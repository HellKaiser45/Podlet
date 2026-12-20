import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveMcpCommand } from './client';

function resolutionError(mcpId: string, command: string): string {
  try {
    resolveMcpCommand(mcpId, command);
    return '';
  } catch (e: any) {
    return e.message as string;
  }
}

describe('resolveMcpCommand', () => {
  test('throws a user-facing message naming the missing command', () => {
    const message = resolutionError('ddg-search', 'definitely-not-a-real-tool-xyz');
    expect(message).toContain('MCP server "ddg-search"');
    expect(message).toContain('"definitely-not-a-real-tool-xyz"');
    expect(message).toContain('not installed');
    expect(message).not.toContain('spawn');
    expect(message).not.toContain('/');
  });

  test('tells the user to install uv when uvx is missing', () => {
    const message = resolutionError('ddg-search', '/no/such/dir/uvx');
    expect(message).toContain('"uvx"');
    expect(message).toContain('Install uv from https://astral.sh/uv and restart Podlet.');
  });

  test('returns the resolved path for a command that is on PATH', () => {
    const resolved = resolveMcpCommand('sh-server', 'sh');
    expect(resolved.endsWith('/sh')).toBe(true);
  });

  test('accepts an absolute path that exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podlet-mcp-test-'));
    try {
      const bin = join(dir, 'fake-tool');
      writeFileSync(bin, '#!/bin/sh\nexit 0\n');
      expect(resolveMcpCommand('fake', bin)).toBe(bin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects an absolute path that does not exist, without leaking the path', () => {
    const message = resolutionError('fake', '/nonexistent/dir/definitely-missing-tool-xyz');
    expect(message).toContain('"definitely-missing-tool-xyz"');
    expect(message).toContain('not installed');
    expect(message).not.toContain('spawn');
    expect(message).not.toContain('/nonexistent/dir');
  });
});
