/**
 * Live chat runtime for the Antigravity CLI (`agy acp`).
 *
 * Each app session gets one long-lived `agy acp` process that holds the
 * conversation, so follow-up turns skip the startup cost. A session started
 * earlier (in this app or in a terminal) is reopened with `session/load`; the
 * history it replays is ignored here because the chat already shows it.
 *
 * agy asks before running commands with `session/request_permission`. Those
 * become the chat's `permission_request` prompts and are answered through
 * `agyRuntime.permissions`. The `bypassPermissions` mode starts agy with
 * `--dangerously-skip-permissions` instead; `acceptEdits` and `plan` map onto
 * agy's own `accept-edits` and `plan` modes.
 */
import crypto from 'node:crypto';

import {
  createNotificationEvent,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import { appendFilesInputTag, appendImagesInputTag } from '@/shared/image-attachments.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, readOptionalString } from '@/shared/utils.js';

import { AgyAcpClient } from './agy-acp-client.js';
import {
  askAgyScratchFollowUp,
  askAgyScratchInitial,
  askAgySideQuestion,
} from './agy-side-question.provider.js';
import { refreshAgyPlanUsage } from './agy-plan-usage.js';
import { createAgyTurnBuffer, mapAgyToolCall } from './agy-sessions.provider.js';
import type { AgyTurnBuffer } from './agy-sessions.provider.js';

const PROVIDER = 'agy';
/** An idle agy process is stopped after this long; the next turn reloads the session. */
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const SETUP_TIMEOUT_MS = 120_000;

const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;
const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

type AgyTurn = {
  writer: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
  appSessionId: string;
  aborted: boolean;
  buffer: AgyTurnBuffer | null;
  sessionSummary: unknown;
};

type AgyConnection = {
  key: string;
  client: AgyAcpClient;
  skipPermissions: boolean;
  cwd: string;
  acpSessionId: string | null;
  model: string | null;
  mode: string | null;
  turn: AgyTurn | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

type PendingApproval = {
  connection: AgyConnection;
  rpcId: string | number;
  options: AnyRecord[];
  appSessionId: string;
  toolName: string;
  input: unknown;
  receivedAt: Date;
};

const connections = new Map<string, AgyConnection>();
const pendingApprovals = new Map<string, PendingApproval>();

function toAgyMode(permissionMode: string): string {
  if (permissionMode === 'acceptEdits') return 'accept-edits';
  if (permissionMode === 'plan') return 'plan';
  return 'default';
}

function pickOption(options: AnyRecord[], allow: boolean): string | null {
  const kinds = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of kinds) {
    const option = options.find((candidate) => candidate.kind === kind);
    if (option) return String(option.optionId);
  }
  return null;
}

function closeConnection(connection: AgyConnection): void {
  if (connection.idleTimer) clearTimeout(connection.idleTimer);
  if (connections.get(connection.key) === connection) {
    connections.delete(connection.key);
  }
  cancelApprovals(connection, 'cancelled');
  connection.client.close();
}

function scheduleIdleClose(connection: AgyConnection): void {
  if (connection.idleTimer) clearTimeout(connection.idleTimer);
  connection.idleTimer = setTimeout(() => {
    if (!connection.turn) closeConnection(connection);
  }, IDLE_TIMEOUT_MS);
  connection.idleTimer.unref?.();
}

/** Drops every prompt a connection is waiting on, answering agy with `cancelled`. */
function cancelApprovals(connection: AgyConnection, reason: string): void {
  for (const [requestId, approval] of pendingApprovals.entries()) {
    if (approval.connection !== connection) continue;
    pendingApprovals.delete(requestId);
    connection.client.respond(approval.rpcId, { outcome: { outcome: 'cancelled' } });
    connection.turn?.writer.send(createNormalizedMessage({
      kind: 'permission_cancelled', requestId, reason, sessionId: connection.acpSessionId, provider: PROVIDER,
    }));
  }
}

/** Flushes any buffered thinking/assistant text block as one complete row. */
function flushTurnBuffer(connection: AgyConnection): void {
  const turn = connection.turn;
  if (!turn?.buffer) {
    return;
  }
  for (const message of turn.buffer.flush()) {
    turn.writer.send(message);
  }
}

/**
 * Reads agy's `usage_update` (context tokens used / window size, plus the
 * turn's token split under `_meta.antigravity.turnUsage`) as the chat's token
 * budget. The `used: 0` update agy sends before a turn starts yields null.
 */
export function readAgyTokenBudget(update: AnyRecord): AnyRecord | null {
  const used = Number(update.used);
  if (update.sessionUpdate !== 'usage_update' || !(used > 0)) {
    return null;
  }
  const turnUsage = ((update._meta as AnyRecord | undefined)?.antigravity as AnyRecord | undefined)?.turnUsage as AnyRecord | undefined;
  const inputTokens = Number(turnUsage?.inputTokens) || 0;
  const outputTokens = Number(turnUsage?.outputTokens) || 0;
  return {
    used,
    total: Number(update.size) || undefined,
    inputTokens,
    outputTokens,
    breakdown: { input: inputTokens, output: outputTokens },
  };
}

function handleUpdate(connection: AgyConnection, params: AnyRecord): void {
  const turn = connection.turn;
  if (!turn || turn.aborted || params.sessionId !== connection.acpSessionId) {
    return;
  }
  const update = (params.update ?? {}) as AnyRecord;
  const tokenBudget = readAgyTokenBudget(update);
  if (tokenBudget) {
    // Not a chat row, so the open text block stays open.
    turn.writer.send(createNormalizedMessage({
      kind: 'status', text: 'token_budget', tokenBudget, sessionId: connection.acpSessionId, provider: PROVIDER,
    }));
    return;
  }
  if (!connection.acpSessionId) {
    return;
  }
  const buffer = turn.buffer ?? (turn.buffer = createAgyTurnBuffer(connection.acpSessionId));
  for (const message of buffer.push(update)) {
    turn.writer.send(message);
  }
}

function handlePermissionRequest(connection: AgyConnection, rpcId: string | number, params: AnyRecord): void {
  const turn = connection.turn;
  const options = Array.isArray(params.options) ? params.options as AnyRecord[] : [];
  if (!turn || turn.aborted) {
    connection.client.respond(rpcId, { outcome: { outcome: 'cancelled' } });
    return;
  }

  const toolCall = (params.toolCall ?? {}) as AnyRecord;
  const { toolName, toolInput } = mapAgyToolCall(toolCall);
  const requestId = crypto.randomUUID();
  pendingApprovals.set(requestId, {
    connection,
    rpcId,
    options,
    appSessionId: turn.appSessionId,
    toolName,
    input: toolInput,
    receivedAt: new Date(),
  });

  flushTurnBuffer(connection);
  turn.writer.send(createNormalizedMessage({
    kind: 'permission_request', requestId, toolName, input: toolInput, sessionId: connection.acpSessionId, provider: PROVIDER,
  }));
  notifyUserIfEnabled({
    userId: turn.writer.userId ?? null,
    event: notificationEvent({
      provider: PROVIDER,
      sessionId: turn.appSessionId,
      kind: 'action_required',
      code: 'permission.required',
      meta: { toolName, sessionName: turn.sessionSummary },
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `agy:permission:${turn.appSessionId}:${requestId}`,
    }),
  } as never);
}

function resolvePermission(requestId: string, decision: ProviderPermissionDecision): void {
  const approval = pendingApprovals.get(requestId);
  if (!approval) return;
  pendingApprovals.delete(requestId);

  const { connection } = approval;
  const optionId = pickOption(approval.options, Boolean(decision?.allow));
  connection.client.respond(
    approval.rpcId,
    optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } },
  );
  connection.turn?.writer.send(createNormalizedMessage({
    kind: 'permission_resolved', requestId, sessionId: connection.acpSessionId, provider: PROVIDER,
  }));
}

function listPendingPermissions(sessionId: string): unknown[] {
  const pending: AnyRecord[] = [];
  for (const [requestId, approval] of pendingApprovals.entries()) {
    if (approval.appSessionId === sessionId) {
      pending.push({
        requestId,
        toolName: approval.toolName,
        input: approval.input,
        sessionId,
        receivedAt: approval.receivedAt,
      });
    }
  }
  return pending;
}

async function openConnection(key: string, cwd: string, skipPermissions: boolean): Promise<AgyConnection> {
  let connection: AgyConnection | null = null;
  const client = await AgyAcpClient.start({
    cwd,
    args: skipPermissions ? ['--dangerously-skip-permissions'] : [],
    onNotification: (method, params) => {
      if (connection && method === 'session/update') handleUpdate(connection, params);
    },
    onRequest: (id, method, params) => {
      if (connection && method === 'session/request_permission') {
        handlePermissionRequest(connection, id, params);
      } else {
        client.respondError(id, `Unsupported request: ${method}`);
      }
    },
    onExit: () => {
      if (connection) closeConnection(connection);
    },
  });
  connection = {
    key, client, skipPermissions, cwd, acpSessionId: null, model: null, mode: null, turn: null, idleTimer: null,
  };
  connections.set(key, connection);
  return connection;
}

async function runAgy(
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const appSessionId = readOptionalString(options.sessionId) ?? null;
  const providerSessionId = context.resolveProviderSessionId(appSessionId);
  const model = await context.resolveResumeModel(appSessionId ?? undefined, options.model);
  const cwd = readOptionalString(options.cwd) ?? readOptionalString(options.projectPath) ?? process.cwd();
  const permissionMode = readOptionalString(options.permissionMode) ?? 'default';
  const toolsSettings = (options.toolsSettings ?? {}) as AnyRecord;
  const skipPermissions = permissionMode === 'bypassPermissions'
    || Boolean(options.skipPermissions)
    || Boolean(toolsSettings.skipPermissions);
  const key = appSessionId ?? `pending-${crypto.randomUUID()}`;
  const userId = writer.userId ?? null;
  const sessionName = options.sessionSummary;

  let connection = connections.get(key) ?? null;
  if (connection && (connection.skipPermissions !== skipPermissions || connection.cwd !== cwd || !connection.client.alive)) {
    closeConnection(connection);
    connection = null;
  }
  if (connection?.turn) {
    writer.send(createNormalizedMessage({ kind: 'error', content: 'agy is still answering the previous message.', sessionId: providerSessionId, provider: PROVIDER }));
    writer.send(createCompleteMessage({ provider: PROVIDER, sessionId: providerSessionId, exitCode: 1 }));
    return;
  }

  const turn: AgyTurn = {
    writer, context, appSessionId: appSessionId ?? key, aborted: false, buffer: null, sessionSummary: sessionName,
  };

  try {
    if (!connection) {
      connection = await openConnection(key, cwd, skipPermissions);
    }
    if (connection.idleTimer) clearTimeout(connection.idleTimer);
    connection.turn = turn;

    if (!connection.acpSessionId) {
      if (providerSessionId) {
        // Replayed history arrives while acpSessionId is still unset, so handleUpdate drops it.
        await connection.client.request('session/load', { sessionId: providerSessionId, cwd, mcpServers: [] }, SETUP_TIMEOUT_MS);
        connection.acpSessionId = providerSessionId;
      } else {
        const created = await connection.client.request('session/new', { cwd, mcpServers: [] }, SETUP_TIMEOUT_MS);
        const newSessionId = readOptionalString(created.sessionId);
        if (!newSessionId) throw new Error('agy did not return a session id');
        connection.acpSessionId = newSessionId;
        connection.model = readOptionalString((created.models as AnyRecord | undefined)?.currentModelId) ?? null;
        writer.setSessionId?.(newSessionId);
        writer.send(createNormalizedMessage({ kind: 'session_created', newSessionId, sessionId: newSessionId, provider: PROVIDER }));
      }
    }
    const acpSessionId = connection.acpSessionId;

    if (model && model !== connection.model) {
      await connection.client.request('session/set_model', { sessionId: acpSessionId, modelId: model }, SETUP_TIMEOUT_MS);
      connection.model = model;
    }
    const mode = toAgyMode(permissionMode);
    if (mode !== connection.mode) {
      await connection.client.request('session/set_mode', { sessionId: acpSessionId, modeId: mode }, SETUP_TIMEOUT_MS);
      connection.mode = mode;
    }

    const prompt = appendFilesInputTag(appendImagesInputTag(command || '', options.images), options.files);
    const result = await connection.client.request('session/prompt', {
      sessionId: acpSessionId,
      prompt: [{ type: 'text', text: prompt }],
    });

    if (turn.aborted) {
      reportRunStopped({ userId, provider: PROVIDER, sessionId: turn.appSessionId, sessionName, stopReason: 'aborted' });
      return;
    }
    flushTurnBuffer(connection);
    const stopReason = readOptionalString(result.stopReason) ?? 'end_turn';
    if (stopReason === 'refusal' || stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
      writer.send(createNormalizedMessage({ kind: 'error', content: `agy stopped: ${stopReason}`, sessionId: acpSessionId, provider: PROVIDER }));
    }
    writer.send(createCompleteMessage({ provider: PROVIDER, sessionId: acpSessionId, exitCode: 0 }));
    reportRunStopped({ userId, provider: PROVIDER, sessionId: turn.appSessionId, sessionName, stopReason: 'completed' });
  } catch (error) {
    if (turn.aborted) {
      return;
    }
    let message = error instanceof Error ? error.message : String(error);
    if (!(await context.isProviderInstalled())) {
      message = 'Antigravity CLI (agy) is not installed. Install it from https://antigravity.google/cli';
    }
    if (connection) flushTurnBuffer(connection);
    const sessionId = connection?.acpSessionId ?? providerSessionId;
    writer.send(createNormalizedMessage({ kind: 'error', content: message, sessionId, provider: PROVIDER }));
    writer.send(createCompleteMessage({ provider: PROVIDER, sessionId, exitCode: 1 }));
    reportRunFailed({ userId, provider: PROVIDER, sessionId: turn.appSessionId, sessionName, error: message });
    // A connection whose setup failed holds no usable session; start clean next time.
    if (connection && !connection.acpSessionId) closeConnection(connection);
  } finally {
    // A turn spends quota; read it again for the composer.
    void refreshAgyPlanUsage();
    if (connection && connection.turn === turn) {
      connection.turn = null;
      if (connection.client.alive) scheduleIdleClose(connection);
    }
  }
}

function abortAgy(sessionId: string): boolean {
  const connection = connections.get(sessionId);
  if (!connection?.turn) {
    return false;
  }
  connection.turn.aborted = true;
  cancelApprovals(connection, 'cancelled');
  if (connection.acpSessionId) {
    connection.client.notify('session/cancel', { sessionId: connection.acpSessionId });
  } else {
    closeConnection(connection);
  }
  return true;
}

export const agyRuntime: IProviderRuntime = {
  run: runAgy,
  abort: abortAgy,
  askSideQuestion: askAgySideQuestion,
  askScratchInitial: askAgyScratchInitial,
  askScratchFollowUp: askAgyScratchFollowUp,
  permissions: {
    resolve: resolvePermission,
    listPending: listPendingPermissions,
  },
};
