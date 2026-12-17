import assert from 'node:assert/strict';
import test from 'node:test';

import {
  answerAgySideQuestionPermission,
  createAgyAnswerCollector,
} from '@/modules/providers/list/agy/agy-side-question.provider.js';

// Options as `agy acp` 1.5.32 offers them in `session/request_permission`.
const OPTIONS = [
  { optionId: 'allow', kind: 'allow_once' },
  { optionId: 'always', kind: 'allow_always' },
  { optionId: 'reject', kind: 'reject_once' },
];

test('a side-question copy may read and search, nothing else', () => {
  for (const kind of ['read', 'search']) {
    assert.deepEqual(
      answerAgySideQuestionPermission({ toolCall: { kind }, options: OPTIONS }),
      { outcome: { outcome: 'selected', optionId: 'allow' } },
    );
  }
  for (const kind of ['edit', 'delete', 'execute', 'fetch', 'other', '']) {
    assert.deepEqual(
      answerAgySideQuestionPermission({ toolCall: { kind }, options: OPTIONS }),
      { outcome: { outcome: 'selected', optionId: 'reject' } },
    );
  }
  assert.deepEqual(
    answerAgySideQuestionPermission({ toolCall: { kind: 'execute' }, options: OPTIONS.slice(0, 2) }),
    { outcome: { outcome: 'cancelled' } },
  );
});

test('the answer is the message chunks, a tool call between them starting a paragraph', () => {
  const deltas: string[] = [];
  const collector = createAgyAnswerCollector({ delta: (text) => deltas.push(text) });
  collector.update({ sessionUpdate: 'tool_call', kind: 'read' });
  collector.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
  collector.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reading ' } });
  collector.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'it.' } });
  collector.update({ sessionUpdate: 'tool_call', kind: 'read' });
  collector.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
  assert.deepEqual(deltas, ['Reading ', 'it.', '\n\nDone.']);
  assert.equal(collector.answer, 'Reading it.\n\nDone.');
});
