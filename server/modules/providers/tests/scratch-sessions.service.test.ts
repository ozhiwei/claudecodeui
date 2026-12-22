import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  scratchSessionsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import {
  createScratchSessionsService,
  providerCapabilitiesService,
} from '@/modules/providers/index.js';
import type { ScratchSessionEvent, ScratchSessionRuntime, SideQuestionEvent } from '@/shared/types.js';
import {
  buildScratchFollowUpPrompt,
  createScratchInitialParser,
  deriveScratchTitle,
  normalizeScratchTitle,
} from '@/shared/utils.js';

test('scratch sessions capability is enabled only for claude and agy', () => {
  assert.equal(providerCapabilitiesService.getProviderCapabilities('claude').supportsScratchSessions, true);
  assert.equal(providerCapabilitiesService.getProviderCapabilities('agy').supportsScratchSessions, true);
  assert.equal(providerCapabilitiesService.getProviderCapabilities('codex').supportsScratchSessions, false);
  assert.equal(providerCapabilitiesService.getProviderCapabilities('opencode').supportsScratchSessions, false);
  assert.equal(providerCapabilitiesService.getProviderCapabilities('cursor').supportsScratchSessions, false);
});

test('createScratchInitialParser splits <context_brief> and <answer> across arbitrary chunk boundaries', () => {
  const briefs: string[] = [];
  const deltas: string[] = [];
  const parser = createScratchInitialParser({
    brief: (text) => briefs.push(text),
    delta: (text) => deltas.push(text),
  });

  const chunks = [
    '<con',
    'text_brief>\nOnly relevant ',
    'facts.\n</con',
    'text_brief>\n<ans',
    'wer>\nHello ',
    'world!</an',
    'swer>',
  ];
  for (const chunk of chunks) {
    parser.push(chunk);
  }
  const result = parser.finish();

  assert.deepEqual(briefs, ['Only relevant facts.']);
  assert.equal(deltas.join(''), 'Hello world!');
  assert.equal(result.contextBrief, 'Only relevant facts.');
  assert.equal(result.answer, 'Hello world!');
});

test('createScratchInitialParser reads a leading <title> split across chunks, and keeps it out of the answer', () => {
  const titles: string[] = [];
  const deltas: string[] = [];
  const parser = createScratchInitialParser({
    title: (text) => titles.push(text),
    brief: () => {},
    delta: (text) => deltas.push(text),
  });

  for (const chunk of ['<ti', 'tle>状态栏为何', '只在终端显示</ti', 'tle>\n<context_brief>B</context_brief>\n<answer>A</answer>']) {
    parser.push(chunk);
  }
  const result = parser.finish();

  assert.deepEqual(titles, ['状态栏为何只在终端显示']);
  assert.equal(result.answer, 'A');
  assert.equal(deltas.join(''), 'A');
});

test('the fallback title drops quoted lines; a model title is tidied', () => {
  assert.equal(deriveScratchTitle('> 3. 状态栏一直显示\n> 状态栏是自带功能\n他们是不支持临时会话，还是不支持侧问'), '他们是不支持临时会话，还是不支持侧问');
  assert.equal(deriveScratchTitle('> only a quote'), 'only a quote');
  assert.equal(deriveScratchTitle('x'.repeat(60)).length, 40);
  assert.equal(normalizeScratchTitle('「状态栏为何只在终端显示」。'), '状态栏为何只在终端显示');
  assert.equal(normalizeScratchTitle('  "Why the\nstatus line?" '), 'Why the status line');
});

test('createScratchInitialParser falls back to raw output when model omits tags', () => {
  const briefs: string[] = [];
  const deltas: string[] = [];
  const parser = createScratchInitialParser({
    brief: (text) => briefs.push(text),
    delta: (text) => deltas.push(text),
  });

  parser.push('Direct answer without tags.');
  const result = parser.finish();

  assert.deepEqual(briefs, []);
  assert.equal(result.contextBrief, '');
  assert.equal(result.answer, 'Direct answer without tags.');
  assert.equal(deltas.join(''), 'Direct answer without tags.');
});

test('buildScratchFollowUpPrompt includes context brief, history, and follow-up question', () => {
  const prompt = buildScratchFollowUpPrompt(
    'We are debugging auth middleware.',
    [
      { role: 'user', content: 'Where is JWT verified?' },
      { role: 'assistant', content: 'In auth.middleware.ts.' },
    ],
    'Does it check expiration?',
  );
  assert.match(prompt, /<context_brief>\nWe are debugging auth middleware\.\n<\/context_brief>/);
  assert.match(prompt, /User: Where is JWT verified\?/);
  assert.match(prompt, /Assistant: In auth\.middleware\.ts\./);
  assert.match(prompt, /Follow-up question: Does it check expiration\?/);
});

test('scratchSessionsService persists initial turn, follow-up, restart recovery, and cascade delete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-scratch-test-'));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');
  closeConnection();

  try {
    await initializeDatabase();

    const formalSessionId = sessionsDb.createSession('prov-1', 'claude', '/tmp/proj', 'Formal Session');

    const events: Array<ScratchSessionEvent | SideQuestionEvent> = [];
    let capturedFollowUpHistory: Array<{ role: string; content: string }> = [];
    let capturedFollowUpBrief = '';

    const runtime: ScratchSessionRuntime = {
      async askScratchInitial(_provider, _request, sink) {
        sink.title?.('「Topic A」');
        sink.brief('Focused brief about topic A.');
        sink.delta('Initial ');
        sink.delta('answer.');
        return {
          status: 'done',
          contextBrief: 'Focused brief about topic A.',
          answer: 'Initial answer.',
        };
      },
      async askScratchFollowUp(_provider, request, sink) {
        capturedFollowUpBrief = request.contextBrief;
        capturedFollowUpHistory = request.history;
        sink.delta('Follow-up reply.');
        return { status: 'done', answer: 'Follow-up reply.' };
      },
    };

    const service = createScratchSessionsService();
    const { scratchSession, done } = service.start(
      {
        id: 'sq-1',
        sessionId: formalSessionId,
        provider: 'claude',
        providerSessionId: 'prov-1',
        projectPath: '/tmp/proj',
        question: 'What is topic A?',
        model: 'claude-sonnet-4-5',
      },
      runtime,
      (ev) => events.push(ev),
    );

    assert.equal(scratchSession.id, 'sq-1');
    await done;

    // Verify mirrored side_question events carry scratchSessionId.
    const sqDone = events.find((e) => e.kind === 'side_question' && e.phase === 'done') as SideQuestionEvent | undefined;
    assert.ok(sqDone);
    assert.equal(sqDone.sideQuestion?.scratchSessionId, 'sq-1');
    assert.equal(sqDone.sideQuestion?.answer, 'Initial answer.');

    // The model's name replaces the fallback title, and the list hears it.
    const titled = events.find((e) => e.kind === 'scratch_session' && e.phase === 'title') as ScratchSessionEvent | undefined;
    assert.equal(titled?.scratchSession?.title, 'Topic A');

    // Verify persistence in SQLite.
    const persisted = service.getById('sq-1');
    assert.ok(persisted);
    assert.equal(persisted.title, 'Topic A');
    assert.equal(persisted.contextBrief, 'Focused brief about topic A.');
    assert.equal(persisted.messages.length, 2);
    assert.equal(persisted.messages[1].content, 'Initial answer.');

    // Verify follow-up uses only brief + scratch history.
    const followUp = service.followUp(
      {
        sessionId: formalSessionId,
        scratchSessionId: 'sq-1',
        projectPath: '/tmp/proj',
        question: 'Tell me more.',
      },
      runtime,
      (ev) => events.push(ev),
    );
    assert.ok(followUp);
    await followUp.done;

    assert.equal(capturedFollowUpBrief, 'Focused brief about topic A.');
    assert.deepEqual(capturedFollowUpHistory, [
      { role: 'user', content: 'What is topic A?' },
      { role: 'assistant', content: 'Initial answer.' },
    ]);

    const afterFollowUp = service.getById('sq-1');
    assert.equal(afterFollowUp?.messages.length, 4);
    assert.equal(afterFollowUp?.messages[3].content, 'Follow-up reply.');

    // Archiving the formal session preserves scratch sessions.
    sessionsDb.updateSessionIsArchived(formalSessionId, true);
    assert.equal(service.listForSession(formalSessionId).length, 1);

    // Deleting the formal session cascade-deletes scratch sessions.
    sessionsDb.deleteSessionById(formalSessionId);
    assert.equal(service.listForSession(formalSessionId).length, 0);
    assert.equal(service.getById('sq-1'), null);

    // Interrupted running session recovery on restart.
    const formal2Id = sessionsDb.createSession('prov-2', 'agy', '/tmp/proj');
    scratchSessionsDb.create({
      id: 'sq-interrupted',
      sessionId: formal2Id,
      provider: 'agy',
      model: null,
      question: 'Interrupted?',
    });
    const recovered = scratchSessionsDb.markInterruptedRunningAsError();
    assert.equal(recovered, 1);
    const afterRecover = scratchSessionsDb.getById('sq-interrupted');
    assert.equal(afterRecover?.status, 'error');
    assert.equal(afterRecover?.messages[1].status, 'error');
  } finally {
    closeConnection();
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
