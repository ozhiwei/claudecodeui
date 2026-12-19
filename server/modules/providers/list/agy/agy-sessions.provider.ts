import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { AnyRecord, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage, readOptionalString, sliceTailPage } from '@/shared/utils.js';

import { withAgyClient } from './agy-acp-client.js';

const PROVIDER = 'agy';
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Where agy keeps one conversation; its mtime tells whether a cached history is current. */
export function getAgyConversationPath(providerSessionId: string): string | null {
  if (!SESSION_ID_PATTERN.test(providerSessionId)) {
    return null;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations', `${providerSessionId}.db`);
}

/**
 * Maps an agy tool call onto the tool names the chat already knows how to draw.
 * Shell commands become `Bash`; every other tool keeps its agy name and raw input.
 */
export function mapAgyToolCall(update: AnyRecord): { toolName: string; toolInput: unknown } {
  const rawInput = (update.rawInput ?? update.args ?? {}) as AnyRecord;
  const name = readOptionalString(update.name);
  if (update.kind === 'execute' || name === 'run_command') {
    return {
      toolName: 'Bash',
      toolInput: {
        command: readOptionalString(rawInput.CommandLine) ?? readOptionalString(update.title) ?? '',
        description: readOptionalString(rawInput.toolSummary),
      },
    };
  }
  return { toolName: name ?? readOptionalString(update.title) ?? 'Tool', toolInput: rawInput };
}

function readToolOutput(update: AnyRecord): string {
  const rawOutput = update.rawOutput as AnyRecord | undefined;
  if (typeof rawOutput?.output === 'string') {
    return rawOutput.output;
  }
  if (Array.isArray(update.content)) {
    const texts = (update.content as AnyRecord[])
      .map((item) => (item?.content as AnyRecord | undefined)?.text)
      .filter((text): text is string => typeof text === 'string');
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  if (rawOutput !== undefined) {
    return JSON.stringify(rawOutput, null, 2);
  }
  // agy reports a denied or cancelled call as failed with no output.
  return update.status === 'failed' ? 'Not run: denied or cancelled.' : '';
}

function readContentText(update: AnyRecord): string {
  const content = update.content as AnyRecord | undefined;
  return content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
}

const USER_INPUT_STEP_TYPE = 14;
const SYSTEM_MESSAGE_STEP_TYPE = 101;
const STEP_MESSAGE_ID_PATTERN = /^step-(\d+)$/;

/**
 * Deterministic id for a persisted or live agy assistant/thinking block that
 * carries a step-keyed ACP `messageId` (e.g. `step-4`). Using the same id live
 * and on `session/load` lets the client deduplicate by id just like Claude and
 * OpenCode, without relying on text/turn heuristics.
 */
export function agyBlockMessageId(
  providerSessionId: string,
  role: 'assistant' | 'thinking',
  messageId: string,
  occurrence = 0,
): string {
  const base = `agy_${providerSessionId}_${messageId}_${role}`;
  return occurrence === 0 ? base : `${base}_${occurrence}`;
}

/** Deterministic id for a live or replayed agy tool call. */
export function agyToolMessageId(providerSessionId: string, toolCallId: string): string {
  return `agy_${providerSessionId}_tool_${toolCallId}`;
}

export type AgyTurnBuffer = {
  push: (update: AnyRecord) => NormalizedMessage[];
  flush: () => NormalizedMessage[];
};

/**
 * Coalesces live agy ACP chunks into complete `thinking` and `text` rows —
 * matching Claude's whole-block live delivery — and stamps them with the same
 * deterministic ids `buildAgyHistory` assigns on replay.
 */
export function createAgyTurnBuffer(providerSessionId: string): AgyTurnBuffer {
  let pending: { role: 'assistant' | 'thinking'; messageId: string | null; content: string } | null = null;
  const seenBlockCounts = new Map<string, number>();

  const nextBlockId = (role: 'assistant' | 'thinking', messageId: string | null): string | undefined => {
    if (!messageId) {
      return undefined;
    }
    const key = `${role}:${messageId}`;
    const occurrence = seenBlockCounts.get(key) ?? 0;
    seenBlockCounts.set(key, occurrence + 1);
    return agyBlockMessageId(providerSessionId, role, messageId, occurrence);
  };

  const flush = (): NormalizedMessage[] => {
    if (!pending) {
      return [];
    }
    const block = pending;
    pending = null;
    if (!block.content.trim()) {
      return [];
    }
    const id = nextBlockId(block.role, block.messageId);
    return [
      block.role === 'thinking'
        ? createNormalizedMessage({
          ...(id ? { id } : {}),
          sessionId: providerSessionId,
          provider: PROVIDER,
          kind: 'thinking',
          content: block.content,
        })
        : createNormalizedMessage({
          ...(id ? { id } : {}),
          sessionId: providerSessionId,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content: block.content,
        }),
    ];
  };

  const push = (update: AnyRecord): NormalizedMessage[] => {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const role = update.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'assistant';
        const text = readContentText(update);
        if (!text) {
          return [];
        }
        const messageId = readOptionalString(update.messageId) ?? null;
        if (pending && pending.role === role && pending.messageId === messageId) {
          pending.content += text;
          return [];
        }
        const emitted = flush();
        pending = { role, messageId, content: text };
        return emitted;
      }
      case 'tool_call': {
        const emitted = flush();
        const { toolName, toolInput } = mapAgyToolCall(update);
        const toolId = readOptionalString(update.toolCallId) ?? undefined;
        const id = toolId ? agyToolMessageId(providerSessionId, toolId) : undefined;
        emitted.push(createNormalizedMessage({
          ...(id ? { id } : {}),
          sessionId: providerSessionId,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName,
          toolInput,
          toolId,
        }));
        if (isFinished(update.status)) {
          emitted.push(createNormalizedMessage({
            ...(id ? { id: `${id}_result` } : {}),
            sessionId: providerSessionId,
            provider: PROVIDER,
            kind: 'tool_result',
            toolId,
            content: readToolOutput(update),
            isError: update.status === 'failed',
          }));
        }
        return emitted;
      }
      case 'tool_call_update': {
        if (!isFinished(update.status)) {
          return [];
        }
        const emitted = flush();
        const toolId = readOptionalString(update.toolCallId) ?? undefined;
        const id = toolId ? `${agyToolMessageId(providerSessionId, toolId)}_result` : undefined;
        emitted.push(createNormalizedMessage({
          ...(id ? { id } : {}),
          sessionId: providerSessionId,
          provider: PROVIDER,
          kind: 'tool_result',
          toolId,
          content: readToolOutput(update),
          isError: update.status === 'failed',
        }));
        return emitted;
      }
      default:
        return [];
    }
  };

  return { push, flush };
}

function readVarint(bytes: Uint8Array, start: number): { value: number; next: number } | null {
  let value = 0;
  let scale = 1;
  for (let index = start; index < bytes.length && index < start + 10; index++) {
    const byte = bytes[index];
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) {
      return { value, next: index + 1 };
    }
    scale *= 128;
  }
  return null;
}

function readStepTimestamp(metadata: Uint8Array | null): number | null {
  // field 1 (length-delimited) holding field 1 (varint seconds) and optionally field 2 (varint nanos)
  if (!metadata || metadata[0] !== 0x0a || metadata[2] !== 0x08) {
    return null;
  }
  const seconds = readVarint(metadata, 3);
  if (!seconds) {
    return null;
  }
  const nanos = metadata[seconds.next] === 0x10 ? readVarint(metadata, seconds.next + 1)?.value ?? 0 : 0;
  return seconds.value * 1000 + Math.floor(nanos / 1_000_000);
}

/**
 * Reads user turn times and per-step timestamps from agy's own store.
 * The ACP replay carries no times; agy keeps them in each step's metadata,
 * whose first field is a protobuf Timestamp. The format is agy's internal one,
 * so anything unexpected on a user turn returns null and the caller keeps its fallback.
 */
export function readAgyStepTimes(
  conversationPath: string,
): { turnTimes: number[]; stepTimesByIdx: Map<number, number> } | null {
  let db: Database.Database | null = null;
  try {
    db = new Database(conversationPath, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare('SELECT idx, step_type, metadata FROM steps ORDER BY idx')
      .all() as Array<{ idx: number; step_type: number; metadata: Uint8Array | null }>;
    const turnTimes: number[] = [];
    const stepTimesByIdx = new Map<number, number>();
    let inUserInputRun = false;
    for (const { idx, step_type: stepType, metadata } of rows) {
      const timestamp = readStepTimestamp(metadata);
      if (stepType === USER_INPUT_STEP_TYPE) {
        if (timestamp === null) {
          return null;
        }
        // Consecutive user-input steps with no model/tool steps between them
        // are merged into one user bubble by `buildAgyHistory`, so collapse
        // them onto one turn timestamp (the latest prompt in the run).
        if (inUserInputRun && turnTimes.length > 0) {
          turnTimes[turnTimes.length - 1] = timestamp;
        } else {
          turnTimes.push(timestamp);
          inUserInputRun = true;
        }
      } else if (stepType !== SYSTEM_MESSAGE_STEP_TYPE) {
        inUserInputRun = false;
      }
      if (timestamp !== null) {
        stepTimesByIdx.set(idx, timestamp);
      }
    }
    return { turnTimes, stepTimesByIdx };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Reads when each user turn was sent, oldest first, from agy's own store. */
export function readAgyTurnTimes(conversationPath: string): number[] | null {
  return readAgyStepTimes(conversationPath)?.turnTimes ?? null;
}

/**
 * Gives history rows their turn/step timestamps in strictly increasing order.
 * Without turn times every row carries the time history was read, which breaks
 * optimistic-echo matching on long turns; without per-step times a long turn's
 * reply is stamped at turn start, earlier than live rows from the same turn.
 * Leaves the rows alone unless there is exactly one time per user turn.
 */
export function applyAgyTurnTimes(
  messages: NormalizedMessage[],
  turnTimes: number[] | null,
  stepTimesByMessage?: ReadonlyMap<NormalizedMessage, number>,
): void {
  const userTurns = messages.filter((message) => message.kind === 'text' && message.role === 'user').length;
  if (!turnTimes || turnTimes.length !== userTurns) {
    // Even if user turn counts diverge unexpectedly, keep real per-step
    // timestamps on messages that have them instead of falling back to
    // fetch-now for the entire transcript.
    if (!stepTimesByMessage || stepTimesByMessage.size === 0) {
      return;
    }
    let lastTime: number | null = null;
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      const ownTime = stepTimesByMessage.get(message);
      if (ownTime !== undefined) {
        lastTime = lastTime !== null && ownTime <= lastTime ? lastTime + 1 : ownTime;
        message.timestamp = new Date(lastTime).toISOString();
        continue;
      }
      if (lastTime !== null) {
        lastTime += 1;
        message.timestamp = new Date(lastTime).toISOString();
        continue;
      }
      // Before the first stamped step: anchor just before it.
      let nextStamped: number | undefined;
      for (let lookahead = index + 1; lookahead < messages.length; lookahead++) {
        nextStamped = stepTimesByMessage.get(messages[lookahead]);
        if (nextStamped !== undefined) break;
      }
      if (nextStamped !== undefined) {
        lastTime = nextStamped - (messages.length - index);
        message.timestamp = new Date(lastTime).toISOString();
      }
    }
    return;
  }
  let turn = -1;
  let lastTime = -1;
  for (const message of messages) {
    if (message.kind === 'text' && message.role === 'user') {
      turn++;
      lastTime = turnTimes[turn];
      message.timestamp = new Date(lastTime).toISOString();
      continue;
    }
    if (turn >= 0) {
      const stepTime = stepTimesByMessage?.get(message);
      const nextTurnTime = turn + 1 < turnTimes.length ? turnTimes[turn + 1] : Number.POSITIVE_INFINITY;
      if (stepTime !== undefined && stepTime > lastTime && stepTime < nextTurnTime) {
        lastTime = stepTime;
      } else {
        lastTime += 1;
      }
      message.timestamp = new Date(lastTime).toISOString();
    }
  }
}

function isFinished(status: unknown): boolean {
  return status === 'completed' || status === 'failed';
}

/** Turns ACP `session/update` payloads into chat messages, live and in history. */
export class AgySessionsProvider implements IProviderSessions {
  private readonly historyCache = new Map<string, { mtimeMs: number; messages: NormalizedMessage[] }>();

  /**
   * Normalizes one standalone ACP update into a complete chat row with the
   * same deterministic ids used by history replay when a step/tool id exists.
   * Live turns coalesce multi-chunk blocks through `createAgyTurnBuffer`.
   */
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const update = (raw ?? {}) as AnyRecord;
    const base = { sessionId, provider: PROVIDER } as const;

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const content = readContentText(update);
        if (!content) return [];
        const messageId = readOptionalString(update.messageId);
        const id = sessionId && messageId ? agyBlockMessageId(sessionId, 'assistant', messageId) : undefined;
        return [createNormalizedMessage({ ...(id ? { id } : {}), ...base, kind: 'text', role: 'assistant', content })];
      }
      case 'agent_thought_chunk': {
        const content = readContentText(update);
        if (!content) return [];
        const messageId = readOptionalString(update.messageId);
        const id = sessionId && messageId ? agyBlockMessageId(sessionId, 'thinking', messageId) : undefined;
        return [createNormalizedMessage({ ...(id ? { id } : {}), ...base, kind: 'thinking', content })];
      }
      case 'tool_call': {
        const { toolName, toolInput } = mapAgyToolCall(update);
        const toolId = readOptionalString(update.toolCallId) ?? undefined;
        const id = sessionId && toolId ? agyToolMessageId(sessionId, toolId) : undefined;
        const messages = [createNormalizedMessage({ ...(id ? { id } : {}), ...base, kind: 'tool_use', toolName, toolInput, toolId })];
        if (isFinished(update.status)) {
          messages.push(createNormalizedMessage({
            ...(id ? { id: `${id}_result` } : {}),
            ...base, kind: 'tool_result', toolId, content: readToolOutput(update), isError: update.status === 'failed',
          }));
        }
        return messages;
      }
      case 'tool_call_update': {
        if (!isFinished(update.status)) {
          return [];
        }
        const toolId = readOptionalString(update.toolCallId) ?? undefined;
        const id = sessionId && toolId ? `${agyToolMessageId(sessionId, toolId)}_result` : undefined;
        return [createNormalizedMessage({
          ...(id ? { id } : {}),
          ...base,
          kind: 'tool_result',
          toolId,
          content: readToolOutput(update),
          isError: update.status === 'failed',
        })];
      }
      default:
        return [];
    }
  }

  /**
   * Reads history by asking agy to replay the conversation (`session/load`).
   * agy's own store is binary, so the replay is the only supported reader.
   */
  async fetchHistory(sessionId: string, options: FetchHistoryOptions = {}): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    try {
      const messages = await this.loadHistory(providerSessionId, sessionId, options.projectPath);
      const { page, hasMore } = sliceTailPage(messages, limit, offset);
      return { messages: page, total: messages.length, hasMore, offset, limit };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[AgyProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }
  }

  private async loadHistory(
    providerSessionId: string,
    appSessionId: string,
    projectPath: string | undefined,
  ): Promise<NormalizedMessage[]> {
    const conversationPath = getAgyConversationPath(providerSessionId);
    if (!conversationPath) {
      return [];
    }
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(conversationPath)).mtimeMs;
    } catch {
      return [];
    }

    const cacheKey = `${appSessionId}:${providerSessionId}`;
    const cached = this.historyCache.get(cacheKey);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.messages;
    }

    const updates = await withAgyClient(async (client, collected) => {
      let cwd = projectPath;
      if (!cwd) {
        const listed = await client.request('session/list', {}, 60_000);
        const sessions = Array.isArray(listed.sessions) ? listed.sessions as AnyRecord[] : [];
        cwd = readOptionalString(sessions.find((entry) => entry.sessionId === providerSessionId)?.cwd) ?? os.homedir();
      }
      await client.request('session/load', { sessionId: providerSessionId, cwd, mcpServers: [] }, 120_000);
      return collected
        .filter((params) => params.sessionId === providerSessionId)
        .map((params) => (params.update ?? {}) as AnyRecord);
    });

    const { messages, stepIndexByMessage } = buildAgyHistory(updates, appSessionId, providerSessionId);
    const stepTimes = readAgyStepTimes(conversationPath);
    let stepTimesByMessage: Map<NormalizedMessage, number> | undefined;
    if (stepTimes) {
      stepTimesByMessage = new Map();
      for (const [message, stepIdx] of stepIndexByMessage.entries()) {
        const timestamp = stepTimes.stepTimesByIdx.get(stepIdx);
        if (timestamp !== undefined) {
          stepTimesByMessage.set(message, timestamp);
        }
      }
    }
    applyAgyTurnTimes(messages, stepTimes?.turnTimes ?? null, stepTimesByMessage);
    this.historyCache.set(cacheKey, { mtimeMs, messages });
    return messages;
  }
}

/** Folds replayed ACP chunks into whole rows with ids that match live turns. */
export function buildAgyHistory(
  updates: AnyRecord[],
  sessionId: string,
  providerSessionId: string,
): { messages: NormalizedMessage[]; stepIndexByMessage: Map<NormalizedMessage, number> } {
  const messages: NormalizedMessage[] = [];
  const stepIndexByMessage = new Map<NormalizedMessage, number>();
  const toolUses = new Map<string, NormalizedMessage>();
  const seenBlockCounts = new Map<string, number>();
  let current: { role: 'user' | 'assistant' | 'thinking'; key: string; message: NormalizedMessage } | null = null;
  let index = 0;
  const nextId = () => `agy_${providerSessionId}_${index++}`;

  const appendText = (
    role: 'user' | 'assistant' | 'thinking',
    messageId: string | null,
    text: string,
  ) => {
    const key = messageId ?? role;
    if (current && current.role === role && current.key === key) {
      current.message.content = `${current.message.content ?? ''}${text}`;
      return;
    }
    let id: string;
    if (role !== 'user' && messageId) {
      const countKey = `${role}:${messageId}`;
      const occurrence = seenBlockCounts.get(countKey) ?? 0;
      seenBlockCounts.set(countKey, occurrence + 1);
      id = agyBlockMessageId(providerSessionId, role, messageId, occurrence);
    } else {
      id = nextId();
    }
    const message = role === 'thinking'
      ? createNormalizedMessage({ id, sessionId, provider: PROVIDER, kind: 'thinking', content: text })
      : createNormalizedMessage({ id, sessionId, provider: PROVIDER, kind: 'text', role, content: text });
    const stepMatch = messageId ? STEP_MESSAGE_ID_PATTERN.exec(messageId) : null;
    if (stepMatch) {
      stepIndexByMessage.set(message, Number(stepMatch[1]));
    }
    messages.push(message);
    current = { role, key, message };
  };

  for (const update of updates) {
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
        appendText('user', null, readContentText(update));
        break;
      case 'agent_message_chunk':
        appendText('assistant', readOptionalString(update.messageId) ?? null, readContentText(update));
        break;
      case 'agent_thought_chunk':
        appendText('thinking', readOptionalString(update.messageId) ?? null, readContentText(update));
        break;
      case 'tool_call':
      case 'tool_call_update': {
        current = null;
        const rawToolId = readOptionalString(update.toolCallId);
        const toolId = rawToolId ?? nextId();
        let toolUse = toolUses.get(toolId);
        if (!toolUse) {
          const { toolName, toolInput } = mapAgyToolCall(update);
          const id = rawToolId ? agyToolMessageId(providerSessionId, rawToolId) : nextId();
          toolUse = createNormalizedMessage({
            id, sessionId, provider: PROVIDER, kind: 'tool_use', toolName, toolInput, toolId,
          });
          toolUses.set(toolId, toolUse);
          messages.push(toolUse);
        }
        if (isFinished(update.status)) {
          toolUse.toolResult = { content: readToolOutput(update), isError: update.status === 'failed' };
        }
        break;
      }
      default:
        break;
    }
  }

  for (const message of messages) {
    if (message.kind === 'text' && message.role === 'user' && typeof message.content === 'string') {
      const parsedImages = parseImagesInputTag(message.content);
      const parsedFiles = parseFilesInputTag(parsedImages.text);
      message.content = parsedFiles.text;
      if (parsedImages.attachments.length > 0) message.images = parsedImages.attachments;
      if (parsedFiles.attachments.length > 0) message.files = parsedFiles.attachments;
    }
  }

  return {
    messages: messages.filter((message) => message.kind !== 'text' || (message.content ?? '').trim() || message.images || message.files),
    stepIndexByMessage,
  };
}
