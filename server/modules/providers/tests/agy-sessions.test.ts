import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  AgySessionsProvider,
  applyAgyTurnTimes,
  buildAgyHistory,
  createAgyTurnBuffer,
  mapAgyToolCall,
  readAgyStepTimes,
  readAgyTurnTimes,
} from '@/modules/providers/list/agy/agy-sessions.provider.js';
import type { NormalizedMessage } from '@/shared/types.js';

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

test('agy standalone updates normalize into complete text, tool uses and tool results with stable ids', () => {
  const sessions = new AgySessionsProvider();

  const [reply] = sessions.normalizeMessage(
    { sessionUpdate: 'agent_message_chunk', messageId: 'step-2', content: { type: 'text', text: 'hi' } },
    's1',
  );
  assert.equal(reply?.kind, 'text');
  assert.equal(reply?.role, 'assistant');
  assert.equal(reply?.id, 'agy_s1_step-2_assistant');
  assert.equal(reply?.content, 'hi');

  const [toolUse] = sessions.normalizeMessage(shellCall, 's1');
  assert.equal(toolUse?.kind, 'tool_use');
  assert.equal(toolUse?.toolId, 'call_1');
  assert.equal(toolUse?.id, 'agy_s1_tool_call_1');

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

function varint(value: number): number[] {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value % 128) | 0x80);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return bytes;
}

/** A step's metadata as agy writes it: field 1 is a Timestamp (seconds, nanos). */
function stepMetadata(ms: number): Buffer {
  const timestamp = [0x08, ...varint(Math.floor(ms / 1000)), 0x10, ...varint((ms % 1000) * 1_000_000)];
  return Buffer.from([0x0a, timestamp.length, ...timestamp, 0x18, 0x04]);
}

function writeConversation(steps: Array<[number, Buffer | null]>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-conv-'));
  const file = path.join(dir, 'c.db');
  const db = new Database(file);
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, metadata blob)');
  const insert = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
  steps.forEach(([type, metadata], idx) => insert.run(idx, type, metadata));
  db.close();
  return file;
}

const T1 = Date.parse('2026-12-16T08:48:16.250Z');
const T2 = Date.parse('2026-12-16T10:16:45.000Z');

test('agy turn times are read from the user-input steps of the conversation store', () => {
  const file = writeConversation([[14, stepMetadata(T1)], [15, stepMetadata(T1 + 5000)], [14, stepMetadata(T2)], [15, stepMetadata(T2 + 1000)]]);
  assert.deepEqual(readAgyTurnTimes(file), [T1, T2]);
  assert.equal(readAgyTurnTimes(writeConversation([[14, Buffer.from([0x12, 0x00])]])), null);
  assert.equal(readAgyTurnTimes(path.join(os.tmpdir(), 'no-such-agy.db')), null);
});

test('agy history rows carry the time of their turn, so a long turn does not sort above older ones', () => {
  const row = (role: 'user' | 'assistant', content: string) => ({
    id: content, kind: 'text', role, provider: 'agy', sessionId: 's', content, timestamp: 'read-time',
  } as NormalizedMessage);
  const messages = [row('user', 'q1'), row('assistant', 'a1'), row('user', 'q2'), row('assistant', 'a2')];

  applyAgyTurnTimes(messages, [T1, T2]);
  assert.deepEqual(messages.map((message) => message.timestamp), [
    new Date(T1).toISOString(), new Date(T1 + 1).toISOString(), new Date(T2).toISOString(), new Date(T2 + 1).toISOString(),
  ]);

  const unchanged = [row('user', 'q1'), row('assistant', 'a1')];
  applyAgyTurnTimes(unchanged, [T1, T2]);
  assert.deepEqual(unchanged.map((message) => message.timestamp), ['read-time', 'read-time']);
});

test('agy step times preserve real per-step timestamps while staying monotonic within each turn', () => {
  const file = writeConversation([
    [14, stepMetadata(T1)],
    [15, stepMetadata(T1 + 5_000)],
    [132, stepMetadata(T1 + 12_000)],
    [15, stepMetadata(T1 + 90_000)],
    [14, stepMetadata(T2)],
    [15, stepMetadata(T2 + 3_000)],
  ]);

  const stepTimes = readAgyStepTimes(file);
  assert.ok(stepTimes);
  assert.deepEqual(stepTimes.turnTimes, [T1, T2]);
  assert.equal(stepTimes.stepTimesByIdx.get(1), T1 + 5_000);
  assert.equal(stepTimes.stepTimesByIdx.get(3), T1 + 90_000);
  assert.equal(stepTimes.stepTimesByIdx.get(5), T2 + 3_000);

  const msg = (fields: Partial<NormalizedMessage>) => ({
    id: 'm', provider: 'agy', sessionId: 's', timestamp: 'read-time', ...fields,
  } as NormalizedMessage);
  const q1 = msg({ kind: 'text', role: 'user', content: 'q1' });
  const think1 = msg({ kind: 'thinking', content: 'plan' });
  const tool1 = msg({ kind: 'tool_use', toolName: 'Bash', toolId: 'c1' });
  const answer1 = msg({ kind: 'text', role: 'assistant', content: 'a1' });
  const q2 = msg({ kind: 'text', role: 'user', content: 'q2' });
  const answer2 = msg({ kind: 'text', role: 'assistant', content: 'a2' });

  const stepTimesByMessage = new Map<NormalizedMessage, number>([
    [think1, T1 + 5_000],
    [answer1, T1 + 90_000],
    [answer2, T2 + 3_000],
  ]);

  applyAgyTurnTimes([q1, think1, tool1, answer1, q2, answer2], [T1, T2], stepTimesByMessage);
  assert.deepEqual([q1, think1, tool1, answer1, q2, answer2].map((message) => message.timestamp), [
    new Date(T1).toISOString(),
    new Date(T1 + 5_000).toISOString(),
    new Date(T1 + 5_001).toISOString(),
    new Date(T1 + 90_000).toISOString(),
    new Date(T2).toISOString(),
    new Date(T2 + 3_000).toISOString(),
  ]);
});

test('consecutive user-input steps without an assistant turn collapse to one turn time so history timestamps stay intact', () => {
  const T3 = T2 + 60_000;
  const file = writeConversation([
    [14, stepMetadata(T1)],
    [15, stepMetadata(T1 + 5_000)],
    // Two consecutive user inputs (e.g. an aborted prompt followed by another prompt)
    [14, stepMetadata(T2)],
    [14, stepMetadata(T3)],
    [15, stepMetadata(T3 + 5_000)],
  ]);

  const stepTimes = readAgyStepTimes(file);
  assert.ok(stepTimes);
  assert.deepEqual(stepTimes.turnTimes, [T1, T3]);

  const msg = (fields: Partial<NormalizedMessage>) => ({
    id: 'm', provider: 'agy', sessionId: 's', timestamp: 'read-time', ...fields,
  } as NormalizedMessage);
  const q1 = msg({ kind: 'text', role: 'user', content: 'q1' });
  const a1 = msg({ kind: 'text', role: 'assistant', content: 'a1' });
  const q2Merged = msg({ kind: 'text', role: 'user', content: 'q2q3' });
  const a2 = msg({ kind: 'text', role: 'assistant', content: 'a2' });
  const stepTimesByMessage = new Map<NormalizedMessage, number>([
    [a1, T1 + 5_000],
    [a2, T3 + 5_000],
  ]);

  applyAgyTurnTimes([q1, a1, q2Merged, a2], stepTimes.turnTimes, stepTimesByMessage);
  assert.deepEqual([q1, a1, q2Merged, a2].map((m) => m.timestamp), [
    new Date(T1).toISOString(),
    new Date(T1 + 5_000).toISOString(),
    new Date(T3).toISOString(),
    new Date(T3 + 5_000).toISOString(),
  ]);
});

test('live agy turn buffer emits whole thinking/text blocks with the exact same stable ids as history replay', () => {
  const providerSessionId = 'prov-1';
  const appSessionId = 'app-1';
  const liveUpdates = [
    { sessionUpdate: 'agent_thought_chunk', messageId: 'step-2', content: { type: 'text', text: 'Let me ' } },
    { sessionUpdate: 'agent_thought_chunk', messageId: 'step-2', content: { type: 'text', text: 'check.' } },
    { ...shellCall, status: 'in_progress' },
    { ...shellCall, sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: { output: 'a.txt' } },
    { sessionUpdate: 'agent_message_chunk', messageId: 'step-4', content: { type: 'text', text: 'Found ' } },
    { sessionUpdate: 'agent_message_chunk', messageId: 'step-4', content: { type: 'text', text: 'a.txt.' } },
  ];

  const buffer = createAgyTurnBuffer(providerSessionId);
  const liveMessages: NormalizedMessage[] = [];
  for (const update of liveUpdates) {
    liveMessages.push(...buffer.push(update));
  }
  liveMessages.push(...buffer.flush());

  // Claude-style whole blocks: never emit stream_delta or stream_end.
  assert.equal(liveMessages.some((m) => m.kind === 'stream_delta' || m.kind === 'stream_end'), false);
  assert.deepEqual(
    liveMessages.map((m) => ({ kind: m.kind, role: m.role, content: m.content, toolId: m.toolId })),
    [
      { kind: 'thinking', role: undefined, content: 'Let me check.', toolId: undefined },
      { kind: 'tool_use', role: undefined, content: undefined, toolId: 'call_1' },
      { kind: 'tool_result', role: undefined, content: 'a.txt', toolId: 'call_1' },
      { kind: 'text', role: 'assistant', content: 'Found a.txt.', toolId: undefined },
    ],
  );

  const replayUpdates = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'list files' } },
    ...liveUpdates,
  ];
  const { messages: historyMessages } = buildAgyHistory(replayUpdates, appSessionId, providerSessionId);

  // Every persisted thinking, tool_use, and assistant text row carries the exact id emitted live.
  const liveByKind = new Map(
    liveMessages
      .filter((m) => m.kind !== 'tool_result')
      .map((m) => [m.kind, m.id]),
  );
  const historyByKind = new Map(
    historyMessages
      .filter((m) => !(m.kind === 'text' && m.role === 'user'))
      .map((m) => [m.kind, m.id]),
  );

  assert.equal(liveByKind.get('thinking'), historyByKind.get('thinking'));
  assert.equal(liveByKind.get('tool_use'), historyByKind.get('tool_use'));
  assert.equal(liveByKind.get('text'), historyByKind.get('text'));
});
