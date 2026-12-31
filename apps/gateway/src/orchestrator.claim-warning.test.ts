import { describe, expect, test, spyOn } from 'bun:test';
import { AgentOrchestrator } from './orchestrator';
import type { AgentStackFrame, LiteLLMMessage, RunAgentInput } from './types';
import type AppContainer from './runtime';

function makeOrchestrator() {
  const container = {
    eventManager: {
      'run-1': { push: () => {}, signal: new AbortController().signal },
    },
    historyManager: { update: async () => {} },
  } as unknown as AppContainer;
  return new AgentOrchestrator(container);
}

function input(): RunAgentInput {
  return { runId: 'run-1', threadId: 't-1', agentId: 'a1' } as unknown as RunAgentInput;
}

function frame(history: LiteLLMMessage[]): AgentStackFrame {
  return {
    frame_id: 'f-1',
    agent_id: 'a1',
    history,
    pending_approvals: [],
    status: 'completed',
  };
}

describe('EndingEventHandler unverified-claim warning', () => {
  test('warns when a completed turn claims work with zero tool calls', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await makeOrchestrator().EndingEventHandler(
        input(),
        frame([
          { role: 'user', content: 'push the fix' },
          { role: 'assistant', content: 'Pushed to main, all tests pass.' },
        ]),
      );

      const lines = warn.mock.calls.map((call) => String(call[0]));
      const hit = lines.find((line) => line.includes('zero tool calls this turn'));
      expect(hit).toBeDefined();
      expect(hit).toContain('Pushed to main');
    } finally {
      warn.mockRestore();
    }
  });

  test('stays quiet when the turn used a tool before claiming', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await makeOrchestrator().EndingEventHandler(
        input(),
        frame([
          { role: 'user', content: 'push the fix' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'ok' },
          { role: 'assistant', content: 'Pushed to main.' },
        ]),
      );

      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes('zero tool calls this turn'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test('stays quiet on a plain answer with no claim verb', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await makeOrchestrator().EndingEventHandler(
        input(),
        frame([
          { role: 'user', content: 'what is this?' },
          { role: 'assistant', content: 'It is a parser for the config file.' },
        ]),
      );

      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes('zero tool calls this turn'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});
