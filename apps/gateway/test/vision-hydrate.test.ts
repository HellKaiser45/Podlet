import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import type { SeeImageReceipt } from '@podlet/types';
import { VirtualFileSystem } from '../src/system/sandbox';
import { prepareImage } from '../src/system/vision';
import { visionCache } from '../src/system/vision-cache';
import { hydrateVisionHistory } from '../src/system/vision-hydrate';
import type { LiteLLMMessage } from '../src/types';

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

let podletDir: string;
let vfs: VirtualFileSystem;
const runId = 'hydrate-run';

function makePng(width: number, height: number, color = '#204a87'): Uint8Array {
  const canvas = createCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
    return new Uint8Array(canvas.toBuffer('image/png'));
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function writeArtifact(rel: string, bytes: Uint8Array): Promise<void> {
  await writeFile(vfs.resolveVirtual(rel), Buffer.from(bytes));
}

/** Build a receipt the same way SeeImageTool would, from a file on disk. */
async function makeReceipt(vpath: string): Promise<SeeImageReceipt> {
  const real = vfs.resolveVirtual(vpath);
  const bytes = new Uint8Array(await Bun.file(real).arrayBuffer());
  const stat = await Bun.file(real).stat();
  const prepared = await prepareImage(bytes, 'image/png');
  if (!prepared.ok) throw new Error(`fixture prepareImage failed: ${prepared.reason}`);

  return {
    vpath,
    id: vpath,
    sha: prepared.sha,
    source: {
      mime: 'image/png',
      width: prepared.sourceWidth,
      height: prepared.sourceHeight,
      bytes: stat.size,
      mtime_ms: stat.mtime.getTime(),
    },
    rendered: {
      mime: prepared.mime,
      width: prepared.width,
      height: prepared.height,
      bytes: prepared.bytes.byteLength,
      format: 'png',
    },
    tokens_est: prepared.tokensEst,
    dropped_from_context: false,
  };
}

function visionToolMessage(toolCallId: string, receipts: SeeImageReceipt[]): LiteLLMMessage {
  return {
    role: 'tool',
    tool_call_id: toolCallId,
    content: JSON.stringify({ ok: true, images: receipts, errors: [] }),
  } as unknown as LiteLLMMessage;
}

function plainToolMessage(toolCallId: string, content = 'plain result'): LiteLLMMessage {
  return { role: 'tool', tool_call_id: toolCallId, content } as unknown as LiteLLMMessage;
}

/** A user message shaped exactly like the ones hydration emits. */
function hydrationUserMessage(toolCallId: string, text = 'stale'): LiteLLMMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text: `Images from see_image call ${toolCallId}: ${text}` }],
  } as unknown as LiteLLMMessage;
}

function assistantWithToolCalls(ids: string[]): LiteLLMMessage {
  return {
    role: 'assistant',
    content: null,
    tool_calls: ids.map((id) => ({
      id,
      type: 'function',
      function: { name: 'see_image', arguments: '{}' },
    })),
  } as unknown as LiteLLMMessage;
}

function contentParts(message: LiteLLMMessage): Array<{ type?: string; text?: string }> {
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? (content as Array<{ type?: string; text?: string }>) : [];
}

beforeAll(async () => {
  podletDir = await mkdtemp(join(tmpdir(), 'podlet-hydrate-'));
  vfs = new VirtualFileSystem(podletDir, runId, { skills: [] });
  await vfs.ensureRunRoot();
  await chmod(join(podletDir, 'runs', runId, 'artifacts'), 0o755).catch(() => {});
});

afterAll(async () => {
  await rm(podletDir, { recursive: true, force: true });
});

beforeEach(() => {
  visionCache.clear();
});

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

describe('hydrateVisionHistory assembly', () => {
  test('hydration message is placed after the whole tool run', async () => {
    await writeArtifact('artifacts/run.png', makePng(120, 90));
    const receipt = await makeReceipt('artifacts/run.png');

    const history = [
      assistantWithToolCalls(['call-1', 'call-2']),
      visionToolMessage('call-1', [receipt]),
      plainToolMessage('call-2'),
    ];

    const out = await hydrateVisionHistory(history, vfs);

    // assistant, tool-1, tool-2, user(hydration)
    expect(out.length).toBe(4);
    expect(out[0]!.role).toBe('assistant');
    expect((out[1] as { tool_call_id?: string }).tool_call_id).toBe('call-1');
    expect((out[2] as { tool_call_id?: string }).tool_call_id).toBe('call-2');
    expect(out[3]!.role).toBe('user');
    expect(contentParts(out[3]!).some((p) => p.type === 'image_url')).toBe(true);
  });

  test('hydrating the output again produces an identical array', async () => {
    await writeArtifact('artifacts/idempotent.png', makePng(80, 60));
    const receipt = await makeReceipt('artifacts/idempotent.png');

    const history = [
      assistantWithToolCalls(['call-1', 'call-2']),
      visionToolMessage('call-1', [receipt]),
      plainToolMessage('call-2'),
    ];

    const first = await hydrateVisionHistory(history, vfs);
    const second = await hydrateVisionHistory(first, vfs);

    expect(second.length).toBe(first.length);
    expect(second.filter((m) => m.role === 'user').length).toBe(1);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  test('a stray hydration message between tool results is moved after the run', async () => {
    await writeArtifact('artifacts/stray.png', makePng(70, 70));
    const receipt = await makeReceipt('artifacts/stray.png');

    const history = [
      assistantWithToolCalls(['call-1', 'call-2']),
      visionToolMessage('call-1', [receipt]),
      hydrationUserMessage('call-1'),
      plainToolMessage('call-2'),
    ];

    const out = await hydrateVisionHistory(history, vfs);

    expect(out.length).toBe(4);
    expect(out[0]!.role).toBe('assistant');
    expect((out[1] as { tool_call_id?: string }).tool_call_id).toBe('call-1');
    expect((out[2] as { tool_call_id?: string }).tool_call_id).toBe('call-2');
    expect(out[3]!.role).toBe('user');
    // The moved message is the original one, not a duplicate.
    expect(contentParts(out[3]!)[0]?.text).toContain('call-1');
    expect(contentParts(out[3]!)[0]?.text).toContain('stale');
  });

  test('the guidance line appears when at least one image part exists', async () => {
    await writeArtifact('artifacts/guide.png', makePng(50, 50));
    const receipt = await makeReceipt('artifacts/guide.png');

    const out = await hydrateVisionHistory([visionToolMessage('call-1', [receipt])], vfs);
    const userMessage = out.find((m) => m.role === 'user')!;

    expect(contentParts(userMessage)[0]?.text).toContain('Read these images directly');
  });
});