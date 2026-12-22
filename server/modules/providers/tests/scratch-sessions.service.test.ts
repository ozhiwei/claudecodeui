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

    // Verify persistence in SQLite.
    const persisted = service.getById('sq-1');
    assert.ok(persisted);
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

test('scratchSessionsService lists side-question cards and hides one without deleting it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-scratch-test-'));
  const prevDbPath = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(tmpDir, 'test.db');
  closeConnection();

  try {
    await initializeDatabase();
    const formalSessionId = sessionsDb.createSession('prov-h', 'claude', '/tmp/proj');
    const events: Array<ScratchSessionEvent | SideQuestionEvent> = [];
    const notify = (ev: ScratchSessionEvent | SideQuestionEvent) => events.push(ev);

    let releaseSecond: () => void = () => {};
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const runtime: ScratchSessionRuntime = {
      async askScratchInitial(_provider, request, sink) {
        if (request.question === 'Second?') await secondGate;
        sink.delta(`Answer to ${request.question}`);
        return { status: 'done', contextBrief: '', answer: `Answer to ${request.question}` };
      },
      async askScratchFollowUp() {
        return { status: 'done', answer: '' };
      },
    };

    const service = createScratchSessionsService();
    const base = { sessionId: formalSessionId, provider: 'claude' as const, providerSessionId: 'prov-h', projectPath: '/tmp/proj', model: null };
    await service.start({ ...base, id: 'card-1', question: 'First?' }, runtime, notify).done;

    const [card] = service.listSideQuestionCards(formalSessionId);
    assert.equal(card?.id, 'card-1');
    assert.equal(card?.question, 'First?');
    assert.equal(card?.answer, 'Answer to First?');
    assert.equal(card?.status, 'done');
    assert.equal(card?.scratchSessionId, 'card-1');

    // Hiding drops the card everywhere but keeps the scratch session.
    assert.equal(service.hideInTranscript(formalSessionId, 'card-1', notify), true);
    assert.ok(events.some((e) => e.kind === 'side_question' && e.phase === 'dismissed' && e.sideQuestionId === 'card-1'));
    assert.deepEqual(service.listSideQuestionCards(formalSessionId), []);
    assert.equal(service.listForSession(formalSessionId).length, 1);
    assert.equal(service.hideInTranscript('another-session', 'card-1', notify), false);

    // A card hidden while it is answering is not put back by its `done`.
    const second = service.start({ ...base, id: 'card-2', question: 'Second?' }, runtime, notify);
    service.hideInTranscript(formalSessionId, 'card-2', notify);
    releaseSecond();
    await second.done;
    assert.ok(!events.some((e) => e.kind === 'side_question' && e.phase === 'done' && e.sideQuestionId === 'card-2'));
    assert.deepEqual(service.listSideQuestionCards(formalSessionId), []);
    assert.equal(service.getById('card-2')?.messages[1]?.content, 'Answer to Second?');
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
