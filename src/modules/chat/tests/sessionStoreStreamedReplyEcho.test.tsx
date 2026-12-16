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
});
