import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getClaudePlanUsage,
  recordClaudeRateLimitEvent,
  resetClaudePlanUsage,
} from '@/modules/providers/list/claude/claude-plan-usage.js';

/**
 * The plan usage shown in the composer comes from the CLI's `rate_limit_event`
 * messages: every window in `unifiedWindows`, else the single documented
 * window, kept across events until the window resets.
 */

const NOW = 1_800_000_000_000;
const inAnHour = NOW / 1000 + 3600;

test('reads every window from unifiedWindows', () => {
  resetClaudePlanUsage();
  assert.equal(recordClaudeRateLimitEvent({
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      unifiedWindows: {
        five_hour: { utilization: 0.23, resets_at: inAnHour },
        seven_day: { utilization: 0.41, resets_at: inAnHour + 86400 },
      },
    },
  }, NOW), true);
  assert.deepEqual(getClaudePlanUsage(NOW), {
    status: 'allowed',
    updatedAt: NOW,
    windows: {
      five_hour: { utilization: 0.23, resetsAt: inAnHour },
      seven_day: { utilization: 0.41, resetsAt: inAnHour + 86400 },
    },
  });
});

test('falls back to the single window and keeps earlier ones', () => {
  resetClaudePlanUsage();
  recordClaudeRateLimitEvent({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.5, resets_at: inAnHour } } },
  }, NOW);
  recordClaudeRateLimitEvent({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9, resetsAt: inAnHour },
  }, NOW);
  const usage = getClaudePlanUsage(NOW);
  assert.equal(usage?.status, 'allowed_warning');
  assert.deepEqual(Object.keys(usage!.windows).sort(), ['five_hour', 'seven_day']);
  assert.equal(usage!.windows.five_hour.utilization, 0.9);
});

test('drops windows that have reset and ignores other messages', () => {
  resetClaudePlanUsage();
  assert.equal(recordClaudeRateLimitEvent({ type: 'assistant' }), false);
  assert.equal(getClaudePlanUsage(NOW), null);
  recordClaudeRateLimitEvent({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.1, resets_at: inAnHour } } },
  }, NOW);
  assert.deepEqual(getClaudePlanUsage(NOW + 2 * 3600 * 1000)?.windows, {});
});
