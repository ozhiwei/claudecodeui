import { scratchSessionsDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type {
  LLMProvider,
  ScratchSession,
  ScratchSessionEvent,
  ScratchSessionRuntime,
  ScratchSessionSummary,
  SideQuestion,
  SideQuestionEvent,
} from '@/shared/types.js';

type ScratchSessionStartInput = {
  id: string;
  sessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  projectPath: string | null;
  question: string;
  model: string | null;
};

type ScratchSessionFollowUpInput = {
  sessionId: string;
  scratchSessionId: string;
  projectPath: string | null;
  question: string;
};

type ScratchSessionsStore = Pick<
  typeof scratchSessionsDb,
  | 'create'
  | 'getById'
  | 'listForSession'
  | 'setContextBrief'
  | 'appendMessageContent'
  | 'appendFollowUp'
  | 'finishTurn'
  | 'delete'
  | 'listSideQuestionCards'
  | 'hideInTranscript'
  | 'isHiddenInTranscript'
>;

type ScratchSessionsServiceDependencies = {
  store?: ScratchSessionsStore;
};

function broadcastEvent(event: ScratchSessionEvent | SideQuestionEvent): void {
  broadcastToConnectedClients(JSON.stringify(event));
}

/**
 * Builds the scratch-sessions service: manages persisted, follow-up-capable
 * scratch sessions backed by SQLite and streamed over the shared chat socket.
 *
 * Exported through `@/modules/providers/index.js` for `provider.routes.ts`,
 * `chat-websocket.service.ts`, and unit tests.
 */
export function createScratchSessionsService(deps: ScratchSessionsServiceDependencies = {}) {
  const store = deps.store ?? scratchSessionsDb;
  const controllers = new Map<string, { sessionId: string; controller: AbortController }>();

  function countRunning(sessionId: string): number {
    let running = 0;
    for (const entry of controllers.values()) {
      if (entry.sessionId === sessionId) {
        running += 1;
      }
    }
    return running;
  }

  function isRunning(scratchSessionId: string): boolean {
    return controllers.has(scratchSessionId);
  }

  function listForSession(sessionId: string): ScratchSessionSummary[] {
    return store.listForSession(sessionId);
  }

  function getById(id: string): ScratchSession | null {
    return store.getById(id);
  }

  /** The side-question cards the formal session's transcript shows (hidden ones left out). */
  function listSideQuestionCards(sessionId: string): SideQuestion[] {
    return store.listSideQuestionCards(sessionId);
  }

  /**
   * Hides a scratch session's card from the formal session's transcript and
   * tells every tab to drop it; the scratch session itself is kept.
   */
  function hideInTranscript(
    sessionId: string,
    id: string,
    notify: (event: ScratchSessionEvent | SideQuestionEvent) => void = broadcastEvent,
  ): boolean {
    if (!store.hideInTranscript(sessionId, id)) {
      return false;
    }
    notify({
      kind: 'side_question',
      sessionId,
      sideQuestionId: id,
      phase: 'dismissed',
      timestamp: new Date().toISOString(),
    });
    return true;
  }

  function remove(
    sessionId: string,
    id: string,
    notify: (event: ScratchSessionEvent | SideQuestionEvent) => void = broadcastEvent,
  ): boolean {
    const running = controllers.get(id);
    if (running && running.sessionId === sessionId) {
      running.controller.abort();
      controllers.delete(id);
    }

    const deleted = store.delete(sessionId, id);
    if (!deleted) {
      return false;
    }

    notify({
      kind: 'scratch_session',
      sessionId,
      scratchSessionId: id,
      phase: 'deleted',
      timestamp: new Date().toISOString(),
    });
    return true;
  }

  /**
   * Starts a new scratch session from a side question. Synchronously creates
   * the SQLite row and returns it, then streams the context brief and opening
   * answer in the background, mirrored as `side_question` events for the
   * inline card in the formal session's transcript.
   */
  function start(
    input: ScratchSessionStartInput,
    runtime: ScratchSessionRuntime,
    notify: (event: ScratchSessionEvent | SideQuestionEvent) => void = broadcastEvent,
  ): { scratchSession: ScratchSession; done: Promise<void> } {
    const { scratchSession, assistantMessageId } = store.create({
      id: input.id,
      sessionId: input.sessionId,
      provider: input.provider,
      model: input.model,
      question: input.question,
    });

    const now = new Date().toISOString();
    notify({
      kind: 'scratch_session',
      sessionId: input.sessionId,
      scratchSessionId: scratchSession.id,
      phase: 'started',
      messageId: assistantMessageId,
      scratchSession,
      timestamp: now,
    });

    const sideQuestionMirror: SideQuestion = {
      id: scratchSession.id,
      sessionId: input.sessionId,
      question: input.question,
      answer: '',
      status: 'running',
      error: null,
      model: input.model,
      createdAt: scratchSession.createdAt,
      finishedAt: null,
      scratchSessionId: scratchSession.id,
    };

    notify({
      kind: 'side_question',
      sessionId: input.sessionId,
      sideQuestionId: scratchSession.id,
      phase: 'started',
      sideQuestion: sideQuestionMirror,
      timestamp: now,
    });

    const controller = new AbortController();
    controllers.set(scratchSession.id, { sessionId: input.sessionId, controller });

    const done = (async () => {
      try {
        const outcome = await new Promise<
          import('@/shared/types.js').ScratchSessionInitialOutcome
        >((resolve, reject) => {
          const abortListener = () => {
            cleanup();
            resolve({ status: 'error', error: 'aborted', contextBrief: '', answer: '' });
          };
          const cleanup = () => {
            controller.signal.removeEventListener('abort', abortListener);
          };
          if (controller.signal.aborted) {
            cleanup();
            resolve({ status: 'error', error: 'aborted', contextBrief: '', answer: '' });
            return;
          }
          controller.signal.addEventListener('abort', abortListener, { once: true });
          runtime
            .askScratchInitial(
              input.provider,
              {
                appSessionId: input.sessionId,
                providerSessionId: input.providerSessionId,
                projectPath: input.projectPath,
                question: input.question,
                model: input.model,
                signal: controller.signal,
              },
              {
                brief: (contextBrief: string) => {
                  if (!store.getById(scratchSession.id)) return;
                  store.setContextBrief(scratchSession.id, contextBrief);
                  notify({
                    kind: 'scratch_session',
                    sessionId: input.sessionId,
                    scratchSessionId: scratchSession.id,
                    phase: 'brief',
                    contextBrief,
                    timestamp: new Date().toISOString(),
                  });
                },
                delta: (text: string) => {
                  if (!store.getById(scratchSession.id)) return;
                  store.appendMessageContent(assistantMessageId, text);
                  const ts = new Date().toISOString();
                  notify({
                    kind: 'scratch_session',
                    sessionId: input.sessionId,
                    scratchSessionId: scratchSession.id,
                    phase: 'delta',
                    messageId: assistantMessageId,
                    text,
                    timestamp: ts,
                  });
                  sideQuestionMirror.answer += text;
                  notify({
                    kind: 'side_question',
                    sessionId: input.sessionId,
                    sideQuestionId: scratchSession.id,
                    phase: 'delta',
                    text,
                    timestamp: ts,
                  });
                },
              },
            )
            .then((result) => {
              cleanup();
              resolve(result);
            })
            .catch((error: unknown) => {
              cleanup();
              reject(error);
            });
        });

        const finished = store.finishTurn(scratchSession.id, assistantMessageId, outcome);
        if (!finished) {
          return;
        }

        const ts = new Date().toISOString();
        notify({
          kind: 'scratch_session',
          sessionId: input.sessionId,
          scratchSessionId: scratchSession.id,
          phase: outcome.status === 'done' ? 'done' : 'error',
          messageId: assistantMessageId,
          error: outcome.status === 'error' ? outcome.error : undefined,
          scratchSession: finished,
          timestamp: ts,
        });

        // A card hidden while it was answering stays hidden: a `done` would
        // put it back into every tab's transcript.
        if (!store.isHiddenInTranscript(scratchSession.id)) {
          sideQuestionMirror.status = outcome.status;
          sideQuestionMirror.answer = outcome.answer;
          sideQuestionMirror.error = outcome.status === 'error' ? outcome.error : null;
          sideQuestionMirror.finishedAt = ts;
          notify({
            kind: 'side_question',
            sessionId: input.sessionId,
            sideQuestionId: scratchSession.id,
            phase: outcome.status === 'done' ? 'done' : 'error',
            error: outcome.status === 'error' ? outcome.error : undefined,
            sideQuestion: sideQuestionMirror,
            timestamp: ts,
          });
        }
      } finally {
        controllers.delete(scratchSession.id);
      }
    })();

    return { scratchSession, done };
  }

  /**
   * Appends a follow-up question to an existing scratch session and streams
   * the read-only reply using only its context brief and prior turns.
   */
  function followUp(
    input: ScratchSessionFollowUpInput,
    runtime: ScratchSessionRuntime,
    notify: (event: ScratchSessionEvent | SideQuestionEvent) => void = broadcastEvent,
  ): { scratchSession: ScratchSession; done: Promise<void> } | null {
    const current = store.getById(input.scratchSessionId);
    if (!current || current.sessionId !== input.sessionId) {
      return null;
    }

    const history = current.messages
      .filter((message) => message.status === 'done' && message.content.trim().length > 0)
      .map((message) => ({ role: message.role, content: message.content }));

    const appended = store.appendFollowUp(input.scratchSessionId, input.question);
    if (!appended) {
      return null;
    }

    const { scratchSession, assistantMessageId } = appended;
    notify({
      kind: 'scratch_session',
      sessionId: input.sessionId,
      scratchSessionId: scratchSession.id,
      phase: 'started',
      messageId: assistantMessageId,
      scratchSession,
      timestamp: new Date().toISOString(),
    });

    const controller = new AbortController();
    controllers.set(scratchSession.id, { sessionId: input.sessionId, controller });

    const done = (async () => {
      try {
        const outcome = await new Promise<import('@/shared/types.js').SideQuestionOutcome>(
          (resolve, reject) => {
            const abortListener = () => {
              cleanup();
              resolve({ status: 'error', error: 'aborted', answer: '' });
            };
            const cleanup = () => {
              controller.signal.removeEventListener('abort', abortListener);
            };
            if (controller.signal.aborted) {
              cleanup();
              resolve({ status: 'error', error: 'aborted', answer: '' });
              return;
            }
            controller.signal.addEventListener('abort', abortListener, { once: true });
            runtime
              .askScratchFollowUp(
                current.provider,
                {
                  scratchSessionId: scratchSession.id,
                  appSessionId: input.sessionId,
                  projectPath: input.projectPath,
                  model: current.model,
                  contextBrief: current.contextBrief,
                  history,
                  question: input.question,
                  signal: controller.signal,
                },
                {
                  delta: (text: string) => {
                    if (!store.getById(scratchSession.id)) return;
                    store.appendMessageContent(assistantMessageId, text);
                    notify({
                      kind: 'scratch_session',
                      sessionId: input.sessionId,
                      scratchSessionId: scratchSession.id,
                      phase: 'delta',
                      messageId: assistantMessageId,
                      text,
                      timestamp: new Date().toISOString(),
                    });
                  },
                },
              )
              .then((result) => {
                cleanup();
                resolve(result);
              })
              .catch((error: unknown) => {
                cleanup();
                reject(error);
              });
          },
        );

        const finished = store.finishTurn(scratchSession.id, assistantMessageId, outcome);
        if (!finished) {
          return;
        }

        notify({
          kind: 'scratch_session',
          sessionId: input.sessionId,
          scratchSessionId: scratchSession.id,
          phase: outcome.status === 'done' ? 'done' : 'error',
          messageId: assistantMessageId,
          error: outcome.status === 'error' ? outcome.error : undefined,
          scratchSession: finished,
          timestamp: new Date().toISOString(),
        });
      } finally {
        controllers.delete(scratchSession.id);
      }
    })();

    return { scratchSession, done };
  }

  return {
    start,
    followUp,
    listForSession,
    listSideQuestionCards,
    hideInTranscript,
    getById,
    delete: remove,
    countRunning,
    isRunning,
  };
}

/** Default instance, consumed through `@/modules/providers/index.js`. */
export const scratchSessionsService = createScratchSessionsService();
