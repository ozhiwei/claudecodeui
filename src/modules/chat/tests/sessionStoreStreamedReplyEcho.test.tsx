import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

/**
 * A provider whose live rows carry different ids from its history (agy: the
 * history is a `session/load` replay with index ids) is reconciled by text,
 * per turn. The optimistic copy of the prompt the user just sent must not count
 * as a turn of its own, or the streamed reply and its thinking are never
 * matched to the persisted turn and the reply shows twice.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const SID = 'session-1';
const PROMPT = 'Describe the Great Wall in three sentences.';
const REPLY = 'The Great Wall is a series of fortifications.';
const THOUGHT = 'The user wants a short description.';

const row = (fields: Partial<NormalizedMessage>): NormalizedMessage => ({
  sessionId: SID,
  provider: 'agy',
  ...fields,
} as NormalizedMessage);

// As agy's history replays the turn: stamped with the time it was sent.
const HISTORY = [
  row({ id: 'agy_p_0', kind: 'text', role: 'user', content: PROMPT, timestamp: '2026-01-01T00:00:01.000Z' }),
  row({ id: 'agy_p_1', kind: 'thinking', content: THOUGHT, timestamp: '2026-01-01T00:00:01.001Z' }),
  row({ id: 'agy_p_2', kind: 'text', role: 'assistant', content: REPLY, timestamp: '2026-01-01T00:00:01.002Z' }),
];

const page = (messages: NormalizedMessage[]) => ({
  ok: true,
  json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

async function runOneStreamedTurn(thoughtChunks: string[]) {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { result } = renderHook(() => useSessionStore());

  sessionMessages.mockResolvedValue(page([]));
  await act(async () => {
    await result.current.fetchFromServer(SID, { limit: 50, offset: 0 });
  });

  vi.setSystemTime(new Date('2026-01-01T00:00:00.500Z'));
  act(() => {
    result.current.appendRealtime(SID, row({
      id: 'local_1', kind: 'text', role: 'user', content: PROMPT, timestamp: '2026-01-01T00:00:00.500Z',
    }));
  });

  vi.setSystemTime(new Date('2026-01-01T00:00:05.000Z'));
  act(() => {
    thoughtChunks.forEach((content, index) => {
      result.current.appendRealtime(SID, row({
        id: `thinking_${index}`, kind: 'thinking', content, timestamp: '2026-01-01T00:00:05.000Z',
      }));
    });
  });

  vi.setSystemTime(new Date('2026-01-01T00:00:06.000Z'));
  act(() => {
    result.current.updateStreaming(SID, REPLY, 'agy');
    result.current.finalizeStreaming(SID);
  });

  sessionMessages.mockResolvedValue(page(HISTORY));
  await act(async () => {
    await result.current.refreshLatestFromServer(SID, { limit: 50 });
  });

  return result.current.getMessages(SID);
}

describe('streamed reply reconciled against history with different ids', () => {
  it('shows the reply and its thinking once after the post-turn refresh', async () => {
    const shown = await runOneStreamedTurn([THOUGHT]);

    assert.deepEqual(shown.map((message) => message.id), ['agy_p_0', 'agy_p_1', 'agy_p_2']);
  });

  it('drops thinking that streamed in several chunks', async () => {
    const shown = await runOneStreamedTurn(['The user wants ', 'a short description.']);

    assert.deepEqual(shown.map((message) => message.id), ['agy_p_0', 'agy_p_1', 'agy_p_2']);
  });

  it('merges consecutive live thinking chunks into one row while streaming', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());

    act(() => {
      result.current.appendRealtime(SID, row({
        id: 't_1', kind: 'thinking', content: 'First ', timestamp: '2026-01-01T00:00:01.000Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 't_2', kind: 'thinking', content: 'second ', timestamp: '2026-01-01T00:00:01.100Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 't_3', kind: 'thinking', content: 'third.', timestamp: '2026-01-01T00:00:01.200Z',
      }));
    });

    const live = result.current.getMessages(SID);
    assert.equal(live.length, 1);
    assert.equal(live[0].kind, 'thinking');
    assert.equal(live[0].content, 'First second third.');
  });

  it('bridges a new session first turn longer than one page so nothing spills after the reply', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());

    const turnStartMs = Date.parse('2026-01-01T00:00:01.000Z');
    const history: NormalizedMessage[] = [
      row({ id: 'agy_p_0', kind: 'text', role: 'user', content: PROMPT, timestamp: new Date(turnStartMs).toISOString() }),
      row({ id: 'agy_p_1', kind: 'thinking', content: THOUGHT, timestamp: new Date(turnStartMs + 1).toISOString() }),
    ];
    for (let i = 0; i < 25; i++) {
      history.push(row({
        id: `agy_p_${2 + i}`,
        kind: 'tool_use',
        toolName: 'Bash',
        toolId: `call_${i}`,
        toolInput: { command: `echo ${i}` },
        toolResult: { content: `${i}`, isError: false },
        timestamp: new Date(turnStartMs + 2 + i).toISOString(),
      }));
    }
    history.push(row({
      id: 'agy_p_27',
      kind: 'text',
      role: 'assistant',
      content: REPLY,
      timestamp: new Date(turnStartMs + 27).toISOString(),
    }));

    sessionMessages.mockResolvedValueOnce(page([]));
    await act(async () => {
      await result.current.fetchFromServer(SID, { limit: 20, offset: 0 });
    });

    // Stream the whole turn with realistic wall-clock timestamps spanning 2 minutes.
    vi.setSystemTime(new Date('2026-01-01T00:00:00.500Z'));
    act(() => {
      result.current.appendRealtime(SID, row({
        id: 'local_1', kind: 'text', role: 'user', content: PROMPT, timestamp: '2026-01-01T00:00:00.500Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 'live_think_1', kind: 'thinking', content: 'The user wants ', timestamp: '2026-01-01T00:00:05.000Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 'live_think_2', kind: 'thinking', content: 'a short description.', timestamp: '2026-01-01T00:00:06.000Z',
      }));
      for (let i = 0; i < 25; i++) {
        const ts = new Date(turnStartMs + 10_000 + i * 2_000).toISOString();
        result.current.appendRealtime(SID, row({
          id: `live_tool_${i}`, kind: 'tool_use', toolName: 'Bash', toolId: `call_${i}`, timestamp: ts,
        }));
        result.current.appendRealtime(SID, row({
          id: `live_result_${i}`, kind: 'tool_result', toolId: `call_${i}`, content: `${i}`, timestamp: ts,
        }));
      }
    });

    vi.setSystemTime(new Date('2026-01-01T00:02:00.000Z'));
    act(() => {
      result.current.updateStreaming(SID, REPLY, 'agy');
      result.current.finalizeStreaming(SID);
    });

    // Server serves tail pages of 20 rows (offset 0 -> [8..27], offset 20 -> [0..7]).
    sessionMessages.mockImplementation(async (_sid: string, opts?: { limit?: number; offset?: number }) => {
      const limit = opts?.limit ?? 20;
      const offset = opts?.offset ?? 0;
      const end = Math.max(0, history.length - offset);
      const start = Math.max(0, end - limit);
      return {
        ok: true,
        json: async () => ({
          data: {
            messages: history.slice(start, end),
            total: history.length,
            hasMore: start > 0,
          },
        }),
      };
    });

    await act(async () => {
      await result.current.refreshLatestFromServer(SID, { limit: 20 });
    });

    const shown = result.current.getMessages(SID);
    assert.deepEqual(shown.map((message) => message.id), history.map((message) => message.id));
    assert.equal(result.current.getSessionSlot(SID)?.realtimeMessages.length, 0);
  });

  it('retires live thinking and reply against a mid-turn paginated tail without retiring a newer turn', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());

    // Paginated tail of turn 1 (no user row in this window).
    const tailPage = [
      row({ id: 'agy_p_31', kind: 'thinking', content: THOUGHT, timestamp: '2026-01-01T00:01:00.000Z' }),
      row({ id: 'agy_p_32', kind: 'text', role: 'assistant', content: REPLY, timestamp: '2026-01-01T00:01:05.000Z' }),
    ];

    vi.setSystemTime(new Date('2026-01-01T00:01:06.000Z'));
    act(() => {
      result.current.appendRealtime(SID, row({
        id: 'live_t1_think', kind: 'thinking', content: THOUGHT, timestamp: '2026-01-01T00:01:00.500Z',
      }));
      result.current.updateStreaming(SID, REPLY, 'agy');
      result.current.finalizeStreaming(SID);
    });

    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: tailPage, total: 33, hasMore: true } }),
    });
    await act(async () => {
      await result.current.fetchFromServer(SID, { limit: 20, offset: 0 });
    });

    assert.deepEqual(result.current.getMessages(SID).map((message) => message.id), ['agy_p_31', 'agy_p_32']);

    // Now turn 2 arrives with the same assistant text before hitting disk: must NOT be pruned by turn 1's tail.
    vi.setSystemTime(new Date('2026-01-01T00:02:00.000Z'));
    act(() => {
      result.current.appendRealtime(SID, row({
        id: 'local_2', kind: 'text', role: 'user', content: 'Say it again', timestamp: '2026-01-01T00:02:00.000Z',
      }));
    });
    vi.setSystemTime(new Date('2026-01-01T00:02:05.000Z'));
    act(() => {
      result.current.updateStreaming(SID, REPLY, 'agy');
      result.current.finalizeStreaming(SID);
    });

    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: tailPage, total: 33, hasMore: true } }),
    });
    await act(async () => {
      await result.current.refreshLatestFromServer(SID, { limit: 20 });
    });

    const shown = result.current.getMessages(SID);
    assert.equal(shown.length, 4);
    assert.equal(shown[2].role, 'user');
    assert.equal(shown[3].role, 'assistant');
    assert.equal(shown[3].content, REPLY);
  });

  it('prunes remaining realtime rows when fetchMore loads the older page covering them', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());

    const olderPage = [
      row({ id: 'agy_p_0', kind: 'text', role: 'user', content: PROMPT, timestamp: '2026-01-01T00:00:01.000Z' }),
      row({
        id: 'agy_p_1',
        kind: 'tool_use',
        toolName: 'Bash',
        toolId: 'call_old',
        toolResult: { content: 'ok', isError: false },
        timestamp: '2026-01-01T00:00:02.000Z',
      }),
    ];
    const tailPage = [
      row({ id: 'agy_p_2', kind: 'text', role: 'assistant', content: REPLY, timestamp: '2026-01-01T00:00:05.000Z' }),
    ];

    act(() => {
      result.current.appendRealtime(SID, row({
        id: 'live_old_tool', kind: 'tool_use', toolName: 'Bash', toolId: 'call_old', timestamp: '2026-01-01T00:00:02.000Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 'live_old_result', kind: 'tool_result', toolId: 'call_old', content: 'ok', timestamp: '2026-01-01T00:00:02.100Z',
      }));
    });

    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: tailPage, total: 3, hasMore: true } }),
    });
    await act(async () => {
      await result.current.fetchFromServer(SID, { limit: 1, offset: 0 });
    });

    sessionMessages.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ data: { messages: olderPage, total: 3, hasMore: false } }),
    });
    await act(async () => {
      await result.current.fetchMore(SID, { limit: 2 });
    });

    assert.deepEqual(
      result.current.getMessages(SID).map((message) => message.id),
      ['agy_p_0', 'agy_p_1', 'agy_p_2'],
    );
    assert.equal(result.current.getSessionSlot(SID)?.realtimeMessages.length, 0);
  });

  it('reconciles a multi-turn reply once even when server timestamps fall back to fetch-now', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());

    sessionMessages.mockResolvedValueOnce(page([
      row({ id: 'agy_0', kind: 'text', role: 'user', content: 'Q1', timestamp: '2026-01-01T00:00:01.000Z' }),
      row({ id: 'agy_1', kind: 'text', role: 'assistant', content: 'A1', timestamp: '2026-01-01T00:00:02.000Z' }),
    ]));
    await act(async () => {
      await result.current.fetchFromServer(SID, { limit: 20, offset: 0 });
    });

    vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'));
    act(() => {
      result.current.appendRealtime(SID, row({
        id: 'local_2', kind: 'text', role: 'user', content: 'Q2', timestamp: '2026-01-01T00:01:00.000Z',
      }));
    });
    vi.setSystemTime(new Date('2026-01-01T00:01:05.000Z'));
    act(() => {
      result.current.updateStreaming(SID, 'A2', 'agy');
      result.current.finalizeStreaming(SID);
    });

    // Server timestamps all collapsed to fetch-now (later than live reply).
    sessionMessages.mockResolvedValueOnce(page([
      row({ id: 'agy_0', kind: 'text', role: 'user', content: 'Q1', timestamp: '2026-01-01T00:01:06.000Z' }),
      row({ id: 'agy_1', kind: 'text', role: 'assistant', content: 'A1', timestamp: '2026-01-01T00:01:06.000Z' }),
      row({ id: 'agy_2', kind: 'text', role: 'user', content: 'Q2', timestamp: '2026-01-01T00:01:06.000Z' }),
      row({ id: 'agy_3', kind: 'text', role: 'assistant', content: 'A2', timestamp: '2026-01-01T00:01:06.000Z' }),
    ]));
    await act(async () => {
      await result.current.refreshLatestFromServer(SID, { limit: 20 });
    });

    const a2 = result.current.getMessages(SID).filter((m) => m.kind === 'text' && m.role === 'assistant' && m.content === 'A2');
    assert.equal(a2.length, 1);
  });

  it('reconciles a fast multi-turn reply when the browser clock trails the server by a few seconds', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());

    sessionMessages.mockResolvedValueOnce(page([
      row({ id: 'agy_0', kind: 'text', role: 'user', content: 'Q1', timestamp: '2026-01-01T00:00:05.000Z' }),
      row({ id: 'agy_1', kind: 'text', role: 'assistant', content: 'A1', timestamp: '2026-01-01T00:00:07.000Z' }),
    ]));
    await act(async () => {
      await result.current.fetchFromServer(SID, { limit: 20, offset: 0 });
    });

    vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'));
    act(() => {
      result.current.appendRealtime(SID, row({
        id: 'local_2', kind: 'text', role: 'user', content: 'Q2', timestamp: '2026-01-01T00:01:00.000Z',
      }));
    });
    vi.setSystemTime(new Date('2026-01-01T00:01:02.000Z'));
    act(() => {
      result.current.updateStreaming(SID, 'A2', 'agy');
      result.current.finalizeStreaming(SID);
    });

    sessionMessages.mockResolvedValueOnce(page([
      row({ id: 'agy_0', kind: 'text', role: 'user', content: 'Q1', timestamp: '2026-01-01T00:00:05.000Z' }),
      row({ id: 'agy_1', kind: 'text', role: 'assistant', content: 'A1', timestamp: '2026-01-01T00:00:07.000Z' }),
      row({ id: 'agy_2', kind: 'text', role: 'user', content: 'Q2', timestamp: '2026-01-01T00:01:05.000Z' }),
      row({ id: 'agy_3', kind: 'text', role: 'assistant', content: 'A2', timestamp: '2026-01-01T00:01:07.000Z' }),
    ]));
    await act(async () => {
      await result.current.refreshLatestFromServer(SID, { limit: 20 });
    });

    const a2 = result.current.getMessages(SID).filter((m) => m.kind === 'text' && m.role === 'assistant' && m.content === 'A2');
    assert.equal(a2.length, 1);
  });

  it('retires live whole blocks by stable id on post-turn refresh (Claude/agy style)', async () => {
    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const { result } = renderHook(() => useSessionStore());

    vi.setSystemTime(new Date('2026-01-01T00:00:00.500Z'));
    act(() => {
      result.current.appendRealtime(SID, row({
        id: 'local_1', kind: 'text', role: 'user', content: PROMPT, timestamp: '2026-01-01T00:00:00.500Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 'agy_p_step-2_thinking', kind: 'thinking', content: THOUGHT, timestamp: '2026-01-01T00:00:02.000Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 'agy_p_tool_call_1', kind: 'tool_use', toolName: 'Bash', toolId: 'call_1', timestamp: '2026-01-01T00:00:03.000Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 'agy_p_tool_call_1_result', kind: 'tool_result', toolId: 'call_1', content: 'ok', timestamp: '2026-01-01T00:00:03.500Z',
      }));
      result.current.appendRealtime(SID, row({
        id: 'agy_p_step-4_assistant', kind: 'text', role: 'assistant', content: REPLY, timestamp: '2026-01-01T00:00:05.000Z',
      }));
    });

    sessionMessages.mockResolvedValueOnce(page([
      row({ id: 'agy_p_0', kind: 'text', role: 'user', content: PROMPT, timestamp: '2026-01-01T00:00:01.000Z' }),
      row({ id: 'agy_p_step-2_thinking', kind: 'thinking', content: THOUGHT, timestamp: '2026-01-01T00:00:02.000Z' }),
      row({
        id: 'agy_p_tool_call_1',
        kind: 'tool_use',
        toolName: 'Bash',
        toolId: 'call_1',
        toolResult: { content: 'ok', isError: false },
        timestamp: '2026-01-01T00:00:03.000Z',
      }),
      row({ id: 'agy_p_step-4_assistant', kind: 'text', role: 'assistant', content: REPLY, timestamp: '2026-01-01T00:00:05.000Z' }),
    ]));
    await act(async () => {
      await result.current.refreshLatestFromServer(SID, { limit: 20 });
    });

    assert.deepEqual(
      result.current.getMessages(SID).map((m) => m.id),
      ['agy_p_0', 'agy_p_step-2_thinking', 'agy_p_tool_call_1', 'agy_p_step-4_assistant'],
    );
    assert.equal(result.current.getSessionSlot(SID)?.realtimeMessages.length, 0);
  });
});
