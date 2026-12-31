import { describe, expect, test, afterAll } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VirtualFileSystem } from './sandbox';
import SkillsManager from './skills';
import { getCoreToolDefinitions } from '../tools/core/core_tools';
import {
  AgentClient,
  HISTORY_FORMAT_SECTION,
  RECENCY_NOTE_HEADER,
  currentTurnSection,
  withRecencyReminder,
} from '../agent_client';
import type { LiteLLMMessage } from '../types';
import type AppContainer from '../runtime';

const tempDirs: string[] = [];
async function makePodletDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'podlet-prompt-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe('filesystem context', () => {
  test('does not repeat what the tool descriptions already say', async () => {
    const dir = await makePodletDir();
    const vfs = new VirtualFileSystem(dir, 'run-1');
    await vfs.ensureRunRoot();
    const context = await vfs.getContextTree();

    // Removed as duplicates of the core tool descriptions.
    expect(context).not.toContain('## Tool usage');
    expect(context).not.toContain('cat, head, tail, grep, shell');
    expect(context).not.toContain('## Path format');
    expect(context).not.toContain('**Shell dialect:**');
    // The one-line pointer that replaced the shell-dialect bullet.
    expect(context).toContain('Bun Shell, not bash');
  });
});

describe('skill protocol', () => {
  test('no skills_status block and no hardcoded example skill names', async () => {
    const dir = await makePodletDir();
    const skillsRoot = join(dir, 'skills', 'my-skill');
    await mkdir(skillsRoot, { recursive: true });
    await writeFile(
      join(skillsRoot, 'SKILL.md'),
      '---\nname: my-skill\ndescription: "Does a thing. Use when a thing is needed."\n---\n\nBody.\n',
    );

    const manager = new SkillsManager(dir);
    await manager.LoadSkillsDefs();

    const vfs = new VirtualFileSystem(dir, 'run-1', { skillManager: manager, skills: ['my-skill'] });
    const prompt = await manager.injectSkills(['my-skill', 'not-installed'], 'AGENT PROMPT', vfs);

    expect(prompt).toContain('<available_skills>');
    expect(prompt).toContain('<name>my-skill</name>');
    // Deleted: drift between agent config and disk is reported by the console
    // warning, not by a system-prompt block.
    expect(prompt).not.toContain('skills_status');
    // Deleted: examples must not name skills that may not be installed.
    expect(prompt).not.toContain('pptx-generator');
    expect(prompt).not.toContain('code-reviewer');
  });
});

describe('execute_shell description', () => {
  test('carries the Bun Shell facts the removed system-prompt bullet used to', () => {
    const shell = getCoreToolDefinitions().find(t => (t as any).function?.name === 'execute_shell') as any;
    expect(shell).toBeDefined();
    const description = shell.function.description ?? '';

    expect(description).toContain('BUN SHELL, NOT BASH');
    expect(description).toContain('cd ls rm echo pwd bun cat touch mkdir');
    expect(description).toContain('2>&1');
    expect(description).toContain('[[ ... ]]');
    expect(description).toContain('$(( ... ))');
    expect(description).toContain('heredocs <<');
    expect(description).toContain('cd and shell variables do NOT persist between calls');
  });
});

describe('history format guard', () => {
  test('is appended to every system prompt, after the filesystem context', async () => {
    const container = {
      agentManager: {
        agents: { a1: { model: 'm1', skills: [], mcps: [], subAgents: [] } },
        getAgentprompt: async () => 'AGENT PROMPT BODY',
      },
      modelManager: {
        models: {
          m1: { provider: 'openai', model: 'm', api_key_name: 'k' },
        },
        load: () => undefined,
      },
      mcpManager: { getTools: () => [], getInstructions: () => [] },
      agentToolsManager: { getAgentAsToolDefinition: async () => [] },
      skillManager: { injectSkills: async (_names: string[], prompt: string) => prompt },
      initConfig: { podletDir: '/tmp/podlet-unused' },
    } as unknown as AppContainer;

    const vfs = { getContextTree: async () => 'FS TREE' } as unknown as VirtualFileSystem;
    const client = new AgentClient(container);
    const request = await (client as unknown as {
      buildRequest(id: string, history: unknown[], vfs: VirtualFileSystem): Promise<{ system_prompt: string }>;
    }).buildRequest('a1', [], vfs);

    expect(request.system_prompt).toContain(HISTORY_FORMAT_SECTION);
    expect(request.system_prompt).toContain('STOP CHECK before any message that contains no tool call:');
    // The history rules come after the filesystem context and are the last
    // block of the system prompt. The live turn state is carried by the recency
    // reminder on the user message, so the system prompt must not repeat it.
    expect(request.system_prompt.indexOf(HISTORY_FORMAT_SECTION))
      .toBeGreaterThan(request.system_prompt.indexOf('FS TREE'));
    expect(request.system_prompt.endsWith(HISTORY_FORMAT_SECTION)).toBe(true);
    expect(request.system_prompt).not.toContain('## Current turn (live)');
  });

  test('binds claims to a tool result of this turn', () => {
    expect(HISTORY_FORMAT_SECTION).toContain('4. Any commit hash, test count, file path');
    expect(HISTORY_FORMAT_SECTION).toContain('must come from a tool result in THIS turn');
    expect(HISTORY_FORMAT_SECTION).toContain('Never reconstruct a result from memory.');
  });
});

describe('recency reminder', () => {
  test('appends the live turn state to the last user message as a text part', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: 'answered' },
      { role: 'user', content: 'do the work' },
    ];

    const out = withRecencyReminder(history);

    // Only the last user message changed, and it was copied.
    expect(out).toHaveLength(history.length);
    expect(out[0]).toBe(history[0]);
    expect(out[2]).not.toBe(history[2]);
    const content = out[2].content as string;
    expect(content.startsWith('do the work')).toBe(true);
    expect(content).toContain(RECENCY_NOTE_HEADER);
    expect(content).toContain(currentTurnSection(history));
    expect(content).toContain('No tool has been used yet this turn.');
    // The input is untouched.
    expect(history[2].content).toBe('do the work');
  });

  test('appends a text part instead of rewriting an array content', () => {
    const part = { type: 'text' as const, text: 'look at this' };
    const history: LiteLLMMessage[] = [
      { role: 'user', content: [part] },
    ] as unknown as LiteLLMMessage[];

    const out = withRecencyReminder(history);

    const content = out[0].content as unknown[];
    expect(Array.isArray(content)).toBe(true);
    expect(content[0]).toEqual(part);
    expect((content[1] as { type: string }).type).toBe('text');
    expect((content[1] as { text: string }).text).toContain(RECENCY_NOTE_HEADER);
    // Original array not pushed into.
    expect(history[0].content).toEqual([part]);
  });

  test('is a no-op copy when the history has no user message', () => {
    const history: LiteLLMMessage[] = [{ role: 'assistant', content: 'orphan' }];
    const out = withRecencyReminder(history);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(history[0]);
    expect(out).not.toBe(history);
  });

  test('buildRequest carries the reminder on the request history only', async () => {
    const container = {
      agentManager: {
        agents: { a1: { model: 'm1', skills: [], mcps: [], subAgents: [] } },
        getAgentprompt: async () => 'AGENT PROMPT BODY',
      },
      modelManager: {
        models: { m1: { provider: 'openai', model: 'm', api_key_name: 'k' } },
        load: () => undefined,
      },
      mcpManager: { getTools: () => [], getInstructions: () => [] },
      agentToolsManager: { getAgentAsToolDefinition: async () => [] },
      skillManager: { injectSkills: async (_names: string[], prompt: string) => prompt },
      initConfig: { podletDir: '/tmp/podlet-unused' },
    } as unknown as AppContainer;

    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'first request' },
      { role: 'assistant', content: 'answered' },
      { role: 'user', content: 'now do the work' },
    ];
    const snapshot = JSON.stringify(history);

    const vfs = { getContextTree: async () => 'FS TREE' } as unknown as VirtualFileSystem;
    const client = new AgentClient(container);
    const request = await (client as unknown as {
      buildRequest(id: string, hist: unknown[], vfs: VirtualFileSystem): Promise<{ history: LiteLLMMessage[] }>;
    }).buildRequest('a1', history, vfs);

    const last = request.history[request.history.length - 1];
    expect(typeof last.content).toBe('string');
    expect(last.content as string).toContain(RECENCY_NOTE_HEADER);
    expect(last.content as string).toContain('## Current turn (live)');
    // The frame's own history is never mutated by the request assembly.
    expect(JSON.stringify(history)).toBe(snapshot);
  });
});

describe('current turn live section', () => {
  test('a fresh turn reports zero calls and zero results, with the MUST line', () => {
    const history: LiteLLMMessage[] = [{ role: 'user', content: 'read the config' }];
    const section = currentTurnSection(history);

    expect(section).toContain('## Current turn (live)');
    expect(section).toContain('Tool calls so far this turn: 0');
    expect(section).toContain('Tool results received so far this turn: 0');
    expect(section).toContain(
      'No tool has been used yet this turn. If the request needs any reading, writing, running or looking up, your next message MUST contain a tool call.',
    );
    expect(section).not.toContain('Tools used this turn:');
  });

  test('counts the calls and results of the turn in flight and names the tools', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'read two files then write one' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'c3', type: 'function', function: { name: 'write_file', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ];
    const section = currentTurnSection(history);

    expect(section).toContain('Tool calls so far this turn: 3');
    expect(section).toContain('Tool results received so far this turn: 1');
    expect(section).toContain('Tools used this turn: read_file, read_file, write_file');
    expect(section).toContain(
      'Continue with tool calls until the work is verified, then answer. A message with no tool call ends the turn immediately.',
    );
    // The turn is live: the first-turn MUST line must not be there any more.
    expect(section).not.toContain('No tool has been used yet this turn.');
  });

  test('a newer user message resets the count to the messages after it', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'first question' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      { role: 'assistant', content: 'Here is what I found.' },
      { role: 'user', content: 'second question' },
    ];
    const section = currentTurnSection(history);

    expect(section).toContain('Tool calls so far this turn: 0');
    expect(section).toContain('Tool results received so far this turn: 0');
    expect(section).not.toContain('Tools used this turn:');
    expect(section).toContain('No tool has been used yet this turn.');
  });

  test('does not mutate the history it inspects', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ];
    const snapshot = JSON.stringify(history);
    currentTurnSection(history);
    expect(JSON.stringify(history)).toBe(snapshot);
  });
});
