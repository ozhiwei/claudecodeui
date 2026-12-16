import assert from 'node:assert/strict';
import test from 'node:test';

import { readAgyTokenBudget } from '@/modules/providers/list/agy/agy-runtime.provider.js';

test('agy usage_update becomes a context-window budget', () => {
  // Shape captured from `agy acp` 1.5.32 at the end of a turn.
  const budget = readAgyTokenBudget({
    sessionUpdate: 'usage_update',
    used: 15561,
    size: 1048576,
    _meta: {
      antigravity: {
        turnUsage: {
          inputTokens: 15357,
          outputTokens: 204,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 144,
          totalTokens: 15561,
        },
      },
    },
  });

  assert.deepEqual(budget, {
    used: 15561,
    total: 1048576,
    inputTokens: 15357,
    outputTokens: 204,
    breakdown: { input: 15357, output: 204 },
  });
});

test('the empty usage_update agy sends before a turn starts yields no budget', () => {
  assert.equal(readAgyTokenBudget({ sessionUpdate: 'usage_update', used: 0, size: 1048576 }), null);
});

test('other updates yield no budget', () => {
  assert.equal(readAgyTokenBudget({ sessionUpdate: 'agent_message_chunk', used: 10 }), null);
});
