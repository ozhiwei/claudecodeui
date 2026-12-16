import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  AgySessionsProvider,
  applyAgyTurnTimes,
  mapAgyToolCall,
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
