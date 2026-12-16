import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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

function isFinished(status: unknown): boolean {
  return status === 'completed' || status === 'failed';
}

/** Turns ACP `session/update` payloads into chat messages, live and in history. */
export class AgySessionsProvider implements IProviderSessions {
  private readonly historyCache = new Map<string, { mtimeMs: number; messages: NormalizedMessage[] }>();

  /**
   * Normalizes one live ACP update. Text arrives as `stream_delta`; the runtime
   * closes each streamed block with `stream_end`. A tool call becomes a
   * `tool_use` when it starts and a `tool_result` when it finishes.
   */
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const update = (raw ?? {}) as AnyRecord;
    const base = { sessionId, provider: PROVIDER } as const;

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const content = readContentText(update);
        return content ? [createNormalizedMessage({ ...base, kind: 'stream_delta', content })] : [];
      }
      case 'agent_thought_chunk': {
        const content = readContentText(update);
        return content ? [createNormalizedMessage({ ...base, kind: 'thinking', content })] : [];
      }
      case 'tool_call': {
        const { toolName, toolInput } = mapAgyToolCall(update);
        const toolId = readOptionalString(update.toolCallId) ?? undefined;
        const messages = [createNormalizedMessage({ ...base, kind: 'tool_use', toolName, toolInput, toolId })];
        if (isFinished(update.status)) {
          messages.push(createNormalizedMessage({
            ...base, kind: 'tool_result', toolId, content: readToolOutput(update), isError: update.status === 'failed',
          }));
        }
        return messages;
      }
      case 'tool_call_update': {
        if (!isFinished(update.status)) {
          return [];
        }
        return [createNormalizedMessage({
          ...base,
          kind: 'tool_result',
          toolId: readOptionalString(update.toolCallId) ?? undefined,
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

    const messages = this.buildHistory(updates, appSessionId, providerSessionId);
    this.historyCache.set(cacheKey, { mtimeMs, messages });
    return messages;
  }

  /** Folds the replayed chunks into whole rows with ids that stay stable across reloads. */
  private buildHistory(updates: AnyRecord[], sessionId: string, providerSessionId: string): NormalizedMessage[] {
    const messages: NormalizedMessage[] = [];
    const toolUses = new Map<string, NormalizedMessage>();
    let current: { role: 'user' | 'assistant' | 'thinking'; key: string; message: NormalizedMessage } | null = null;
    let index = 0;
    const nextId = () => `agy_${providerSessionId}_${index++}`;

    const appendText = (role: 'user' | 'assistant' | 'thinking', key: string, text: string) => {
      if (current && current.role === role && current.key === key) {
        current.message.content = `${current.message.content ?? ''}${text}`;
        return;
      }
      const message = role === 'thinking'
        ? createNormalizedMessage({ id: nextId(), sessionId, provider: PROVIDER, kind: 'thinking', content: text })
        : createNormalizedMessage({ id: nextId(), sessionId, provider: PROVIDER, kind: 'text', role, content: text });
      messages.push(message);
      current = { role, key, message };
    };

    for (const update of updates) {
      switch (update.sessionUpdate) {
        case 'user_message_chunk':
          appendText('user', 'user', readContentText(update));
          break;
        case 'agent_message_chunk':
          appendText('assistant', readOptionalString(update.messageId) ?? 'assistant', readContentText(update));
          break;
        case 'agent_thought_chunk':
          appendText('thinking', readOptionalString(update.messageId) ?? 'thinking', readContentText(update));
          break;
        case 'tool_call':
        case 'tool_call_update': {
          current = null;
          const toolId = readOptionalString(update.toolCallId) ?? nextId();
          let toolUse = toolUses.get(toolId);
          if (!toolUse) {
            const { toolName, toolInput } = mapAgyToolCall(update);
            toolUse = createNormalizedMessage({
              id: nextId(), sessionId, provider: PROVIDER, kind: 'tool_use', toolName, toolInput, toolId,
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

    return messages.filter((message) => message.kind !== 'text' || (message.content ?? '').trim() || message.images || message.files);
  }
}
