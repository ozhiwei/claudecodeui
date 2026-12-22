import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgyUsage } from '@/modules/providers/list/agy/agy-plan-usage.js';

/** `agy usage --json` as agy 1.5 prints it, trimmed to what the parser reads. */
const OUTPUT = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.25, reset_time: '2026-12-23T03:10:50Z', description: 'Refreshes in 20 hours.' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-22T08:00:00Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-23T07:51:30Z' },
            { id: '3p-5h', window: '5h', disabled: true, remaining_fraction: 0.0355 },
          ],
        },
      ],
    },
  },
});

test('turns what remains into what is used, per group and window', () => {
  const usage = parseAgyUsage(OUTPUT, 1000);
  assert.ok(usage);
  assert.equal(usage.updatedAt, 1000);
  assert.deepEqual(usage.groups.map((g) => [g.key, g.name]), [['gemini', 'Gemini Models'], ['3p', 'Claude and GPT models']]);

  const gemini = usage.groups[0].windows;
  assert.equal(gemini.seven_day.utilization, 0.75);
  assert.equal(gemini.seven_day.resetsAt, Date.parse('2026-12-23T03:10:50Z') / 1000);
  assert.equal(gemini.seven_day.description, 'Refreshes in 20 hours.');
  assert.ok(Math.abs(gemini.five_hour.utilization - 0.1) < 1e-9);
  assert.equal(gemini.five_hour.disabled, false);

  const thirdParty = usage.groups[1].windows;
  assert.equal(thirdParty.seven_day.utilization, 1);
  assert.equal(thirdParty.five_hour.disabled, true);
  assert.equal(thirdParty.five_hour.resetsAt, null);
});

test('is null for output that carries no quota', () => {
  assert.equal(parseAgyUsage('not json'), null);
  assert.equal(parseAgyUsage(JSON.stringify({ status: 'ERROR' })), null);
  assert.equal(parseAgyUsage(JSON.stringify({ command: { data: { groups: [] } } })), null);
});
