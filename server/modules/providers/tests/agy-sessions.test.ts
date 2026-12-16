import assert from 'node:assert/strict';
import test from 'node:test';

import { AgySessionsProvider, mapAgyToolCall } from '@/modules/providers/list/agy/agy-sessions.provider.js';

const shellCall = {
  sessionUpdate: 'tool_call',
  toolCallId: 'call_1',
  name: 'run_command',
  kind: 'execute',
  title: 'ls',
  status: 'in_progress',
  rawInput: { CommandLine: 'ls', toolSummary: 'List files' },
};

test('agy shell tool calls are drawn as Bash commands', () => {
  assert.deepEqual(mapAgyToolCall(shellCall), {
    toolName: 'Bash',
    toolInput: { command: 'ls', description: 'List files' },
  });
  assert.deepEqual(mapAgyToolCall({ name: 'view_file', rawInput: { path: 'a.txt' } }), {
    toolName: 'view_file',
    toolInput: { path: 'a.txt' },
  });
});

test('agy live updates normalize into stream deltas, tool uses and tool results', () => {
  const sessions = new AgySessionsProvider();

  const [delta] = sessions.normalizeMessage(
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
    's1',
  );
  assert.equal(delta?.kind, 'stream_delta');
  assert.equal(delta?.content, 'hi');

  const [toolUse] = sessions.normalizeMessage(shellCall, 's1');
  assert.equal(toolUse?.kind, 'tool_use');
  assert.equal(toolUse?.toolId, 'call_1');

  assert.deepEqual(sessions.normalizeMessage({ ...shellCall, sessionUpdate: 'tool_call_update', status: 'pending' }, 's1'), []);

  const [done] = sessions.normalizeMessage(
    { ...shellCall, sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: { output: 'a.txt' } },
    's1',
  );
  assert.equal(done?.kind, 'tool_result');
  assert.equal(done?.content, 'a.txt');
  assert.equal(done?.isError, false);

  const [denied] = sessions.normalizeMessage({ ...shellCall, sessionUpdate: 'tool_call_update', status: 'failed' }, 's1');
  assert.equal(denied?.isError, true);
  assert.equal(denied?.content, 'Not run: denied or cancelled.');

  assert.deepEqual(sessions.normalizeMessage({ sessionUpdate: 'usage_update', used: 1 }, 's1'), []);
});
