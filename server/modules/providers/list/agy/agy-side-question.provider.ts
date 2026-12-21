/**
 * Side questions for agy: one question answered on a throwaway copy of the
 * session, made with ACP `session/fork` in a short-lived `agy acp` process.
 *
 * agy writes the copy to disk like any conversation (measured on 1.5.32:
 * `conversations/<id>.db*` plus `brain/<id>/`, and `session/list` names it),
 * so the copy is deleted once the answer is in, and the session synchronizer
 * skips it while it exists (`isAgySideQuestionFork`). Each copy's id is also
 * kept in `~/.cloudcli/agy-side-question-forks.json` until it is deleted, so a
 * copy left behind by a server that stopped mid-question is deleted on the
 * next scan (`removeLeftoverAgySideQuestionForks`).
 *
 * agy has no read-only switch, so the copy only gets read and search tools
 * through permission prompts; every other prompt is refused. A command agy
 * runs without asking is out of reach of that.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  AnyRecord,
  ScratchSessionFollowUpRequest,
  ScratchSessionInitialOutcome,
  ScratchSessionInitialRequest,
  ScratchSessionInitialSink,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';
import {
  buildScratchFollowUpPrompt,
  buildScratchInitialPrompt,
  createScratchInitialParser,
  errorMessage,
  readOptionalString,
  SIDE_QUESTION_ANSWER_SEPARATOR,
} from '@/shared/utils.js';

import { AgyAcpClient } from './agy-acp-client.js';

const SETUP_TIMEOUT_MS = 120_000;
const EXIT_WAIT_MS = 5_000;
const AGY_HOME = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const FORK_RECORD_PATH = path.join(os.homedir(), '.cloudcli', 'agy-side-question-forks.json');

/** ACP tool kinds the copy may run when agy asks: look, never touch. */
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search']);

const SIDE_QUESTION_PREAMBLE =
  'This is a side question asked apart from the ongoing conversation, on a read-only copy of it. '
  + 'Do not change any file or run any command that changes anything. Answer briefly, in the language '
  + 'the question was asked in. Answer from the conversation when you can; if you must look something up, '
  + 'only read and search.\n\nQuestion: ';

const activeForks = new Set<string>();

function readForkRecord(): string[] {
  try {
    const ids = JSON.parse(readFileSync(FORK_RECORD_PATH, 'utf8')) as unknown;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeForkRecord(ids: Iterable<string>): void {
  try {
    writeFileSync(FORK_RECORD_PATH, JSON.stringify([...ids]));
  } catch (error) {
    console.warn('[agy] Could not record side-question copies:', error);
  }
}

/** Deletes the copies a stopped server left behind; the ones still answering stay. */
export async function removeLeftoverAgySideQuestionForks(): Promise<void> {
  const leftovers = readForkRecord().filter((id) => !activeForks.has(id));
  if (leftovers.length === 0) return;
  await Promise.all(leftovers.map(deleteFork));
  writeForkRecord(new Set([...readForkRecord()].filter((id) => !leftovers.includes(id))));
}

/** Whether a conversation id is a side-question copy that has not been deleted yet. */
export function isAgySideQuestionFork(sessionId: string): boolean {
  return activeForks.has(sessionId);
}

/** The `session/request_permission` answer for a side-question copy. */
export function answerAgySideQuestionPermission(params: AnyRecord): AnyRecord {
  const kind = String((params.toolCall as AnyRecord | undefined)?.kind ?? '');
  const options = Array.isArray(params.options) ? params.options as AnyRecord[] : [];
  const wanted = READ_ONLY_TOOL_KINDS.has(kind) ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const optionKind of wanted) {
    const option = options.find((candidate) => candidate.kind === optionKind);
    if (option) return { outcome: { outcome: 'selected', optionId: String(option.optionId) } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

/**
 * Turns the copy's `session/update`s into answer text: message chunks are the
 * answer, and a tool call after some text starts a new paragraph.
 */
export function createAgyAnswerCollector(sink: SideQuestionSink) {
  let answer = '';
  let pendingSeam = false;
  return {
    update(update: AnyRecord): void {
      if (update.sessionUpdate === 'tool_call') {
        pendingSeam = answer.length > 0;
        return;
      }
      if (update.sessionUpdate !== 'agent_message_chunk') return;
      const text = String((update.content as AnyRecord | undefined)?.text ?? '');
      if (!text) return;
      const piece = pendingSeam ? SIDE_QUESTION_ANSWER_SEPARATOR + text : text;
      pendingSeam = false;
      answer += piece;
      sink.delta(piece);
    },
    get answer(): string {
      return answer;
    },
  };
}

async function deleteFork(forkId: string): Promise<void> {
  const conversation = path.join(AGY_HOME, 'conversations', `${forkId}.db`);
  await Promise.all([
    ...['', '-wal', '-shm'].map((suffix) => rm(conversation + suffix, { force: true })),
    rm(path.join(AGY_HOME, 'brain', forkId), { recursive: true, force: true }),
  ]).catch((error: unknown) => console.warn(`[agy] Could not delete side-question copy ${forkId}:`, error));
}

/** Answers one side question on a copy of `request.providerSessionId`. Never throws. */
export async function askAgySideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId) {
    return { status: 'error', error: 'This agy session has no conversation to ask a side question on yet.', answer: '' };
  }

  const collector = createAgyAnswerCollector(sink);
  let forkId: string | null = null;
  let client: AgyAcpClient | null = null;
  let exited: Promise<void> = Promise.resolve();
  const onAbort = () => {
    if (forkId) client?.notify('session/cancel', { sessionId: forkId });
    client?.close();
  };

  try {
    let markExited: () => void = () => {};
    exited = new Promise<void>((resolve) => { markExited = resolve; });
    const cwd = request.projectPath || process.cwd();
    client = await AgyAcpClient.start({
      cwd,
      onNotification: (method, params) => {
        if (method === 'session/update' && forkId && params.sessionId === forkId) {
          collector.update((params.update ?? {}) as AnyRecord);
        }
      },
      onRequest: (id, method, params) => {
        if (method === 'session/request_permission') {
          client?.respond(id, answerAgySideQuestionPermission(params));
        } else {
          client?.respondError(id, `Unsupported request: ${method}`);
        }
      },
      onExit: () => markExited(),
    });
    if (request.signal.aborted) {
      return { status: 'error', error: 'aborted', answer: '' };
    }
    request.signal.addEventListener('abort', onAbort, { once: true });

    const forked = await client.request(
      'session/fork',
      { sessionId: request.providerSessionId, cwd, mcpServers: [] },
      SETUP_TIMEOUT_MS,
    );
    forkId = readOptionalString(forked.sessionId) ?? null;
    if (!forkId) {
      return { status: 'error', error: 'agy did not return a copy of the session.', answer: '' };
    }
    activeForks.add(forkId);
    writeForkRecord(new Set([...readForkRecord(), forkId]));

    const currentModel = readOptionalString((forked.models as AnyRecord | undefined)?.currentModelId);
    if (request.model && request.model !== currentModel) {
      await client.request('session/set_model', { sessionId: forkId, modelId: request.model }, SETUP_TIMEOUT_MS);
    }

    const result = await client.request('session/prompt', {
      sessionId: forkId,
      prompt: [{ type: 'text', text: SIDE_QUESTION_PREAMBLE + request.question }],
    });
    const stopReason = readOptionalString(result.stopReason) ?? 'end_turn';
    if (collector.answer) {
      return { status: 'done', answer: collector.answer };
    }
    return { status: 'error', error: `agy returned no answer (${stopReason}).`, answer: '' };
  } catch (error) {
    return { status: 'error', error: errorMessage(error), answer: collector.answer };
  } finally {
    request.signal.removeEventListener('abort', onAbort);
    if (client?.alive) {
      client.close();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, EXIT_WAIT_MS))]);
    }
    if (forkId) {
      await deleteFork(forkId);
      activeForks.delete(forkId);
      const deletedId = forkId;
      writeForkRecord(readForkRecord().filter((id) => id !== deletedId));
    }
  }
}

/**
 * Starts an agy scratch session on a read-only fork of `request.providerSessionId`,
 * extracting a question-scoped context brief and streaming the opening answer.
 */
export async function askAgyScratchInitial(
  request: ScratchSessionInitialRequest,
  sink: ScratchSessionInitialSink,
): Promise<ScratchSessionInitialOutcome> {
  if (!request.providerSessionId) {
    return {
      status: 'error',
      error: 'This agy session has no conversation to ask a side question on yet.',
      contextBrief: '',
      answer: '',
    };
  }

  const parser = createScratchInitialParser(sink);
  const collector = createAgyAnswerCollector({ delta: (text) => parser.push(text) });
  let forkId: string | null = null;
  let client: AgyAcpClient | null = null;
  let exited: Promise<void> = Promise.resolve();
  const onAbort = () => {
    if (forkId) client?.notify('session/cancel', { sessionId: forkId });
    client?.close();
  };

  try {
    let markExited: () => void = () => {};
    exited = new Promise<void>((resolve) => { markExited = resolve; });
    const cwd = request.projectPath || process.cwd();
    client = await AgyAcpClient.start({
      cwd,
      onNotification: (method, params) => {
        if (method === 'session/update' && forkId && params.sessionId === forkId) {
          collector.update((params.update ?? {}) as AnyRecord);
        }
      },
      onRequest: (id, method, params) => {
        if (method === 'session/request_permission') {
          client?.respond(id, answerAgySideQuestionPermission(params));
        } else {
          client?.respondError(id, `Unsupported request: ${method}`);
        }
      },
      onExit: () => markExited(),
    });
    if (request.signal.aborted) {
      return { status: 'error', error: 'aborted', contextBrief: '', answer: '' };
    }
    request.signal.addEventListener('abort', onAbort, { once: true });

    const forked = await client.request(
      'session/fork',
      { sessionId: request.providerSessionId, cwd, mcpServers: [] },
      SETUP_TIMEOUT_MS,
    );
    forkId = readOptionalString(forked.sessionId) ?? null;
    if (!forkId) {
      return { status: 'error', error: 'agy did not return a copy of the session.', contextBrief: '', answer: '' };
    }
    activeForks.add(forkId);
    writeForkRecord(new Set([...readForkRecord(), forkId]));

    const currentModel = readOptionalString((forked.models as AnyRecord | undefined)?.currentModelId);
    if (request.model && request.model !== currentModel) {
      await client.request('session/set_model', { sessionId: forkId, modelId: request.model }, SETUP_TIMEOUT_MS);
    }

    const result = await client.request('session/prompt', {
      sessionId: forkId,
      prompt: [{ type: 'text', text: buildScratchInitialPrompt(request.question) }],
    });
    const stopReason = readOptionalString(result.stopReason) ?? 'end_turn';
    const parsed = parser.finish();
    if (parsed.answer) {
      return { status: 'done', contextBrief: parsed.contextBrief, answer: parsed.answer };
    }
    return { status: 'error', error: `agy returned no answer (${stopReason}).`, contextBrief: parsed.contextBrief, answer: '' };
  } catch (error) {
    const parsed = parser.finish();
    return { status: 'error', error: errorMessage(error), contextBrief: parsed.contextBrief, answer: parsed.answer };
  } finally {
    request.signal.removeEventListener('abort', onAbort);
    if (client?.alive) {
      client.close();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, EXIT_WAIT_MS))]);
    }
    if (forkId) {
      await deleteFork(forkId);
      activeForks.delete(forkId);
      const deletedId = forkId;
      writeForkRecord(readForkRecord().filter((id) => id !== deletedId));
    }
  }
}

/**
 * Answers a follow-up question inside an agy scratch session on a throwaway
 * fresh ACP session seeded only with the context brief and prior turns.
 */
export async function askAgyScratchFollowUp(
  request: ScratchSessionFollowUpRequest,
  sink: SideQuestionSink,
): Promise<SideQuestionOutcome> {
  const collector = createAgyAnswerCollector(sink);
  let tempSessionId: string | null = null;
  let client: AgyAcpClient | null = null;
  let exited: Promise<void> = Promise.resolve();
  const onAbort = () => {
    if (tempSessionId) client?.notify('session/cancel', { sessionId: tempSessionId });
    client?.close();
  };

  try {
    let markExited: () => void = () => {};
    exited = new Promise<void>((resolve) => { markExited = resolve; });
    const cwd = request.projectPath || process.cwd();
    client = await AgyAcpClient.start({
      cwd,
      onNotification: (method, params) => {
        if (method === 'session/update' && tempSessionId && params.sessionId === tempSessionId) {
          collector.update((params.update ?? {}) as AnyRecord);
        }
      },
      onRequest: (id, method, params) => {
        if (method === 'session/request_permission') {
          client?.respond(id, answerAgySideQuestionPermission(params));
        } else {
          client?.respondError(id, `Unsupported request: ${method}`);
        }
      },
      onExit: () => markExited(),
    });
    if (request.signal.aborted) {
      return { status: 'error', error: 'aborted', answer: '' };
    }
    request.signal.addEventListener('abort', onAbort, { once: true });

    const created = await client.request(
      'session/new',
      { cwd, mcpServers: [] },
      SETUP_TIMEOUT_MS,
    );
    tempSessionId = readOptionalString(created.sessionId) ?? null;
    if (!tempSessionId) {
      return { status: 'error', error: 'agy did not create a scratch session.', answer: '' };
    }
    activeForks.add(tempSessionId);
    writeForkRecord(new Set([...readForkRecord(), tempSessionId]));

    const currentModel = readOptionalString((created.models as AnyRecord | undefined)?.currentModelId);
    if (request.model && request.model !== currentModel) {
      await client.request('session/set_model', { sessionId: tempSessionId, modelId: request.model }, SETUP_TIMEOUT_MS);
    }

    const result = await client.request('session/prompt', {
      sessionId: tempSessionId,
      prompt: [{ type: 'text', text: buildScratchFollowUpPrompt(request.contextBrief, request.history, request.question) }],
    });
    const stopReason = readOptionalString(result.stopReason) ?? 'end_turn';
    if (collector.answer) {
      return { status: 'done', answer: collector.answer };
    }
    return { status: 'error', error: `agy returned no answer (${stopReason}).`, answer: '' };
  } catch (error) {
    return { status: 'error', error: errorMessage(error), answer: collector.answer };
  } finally {
    request.signal.removeEventListener('abort', onAbort);
    if (client?.alive) {
      client.close();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, EXIT_WAIT_MS))]);
    }
    if (tempSessionId) {
      await deleteFork(tempSessionId);
      activeForks.delete(tempSessionId);
      const deletedId = tempSessionId;
      writeForkRecord(readForkRecord().filter((id) => id !== deletedId));
    }
  }
}
