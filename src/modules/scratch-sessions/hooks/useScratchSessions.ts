import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type {
  ScratchSession,
  ScratchSessionEvent,
  ScratchSessionSummary,
  ServerEvent,
} from '@/shared/types';

function toSummary(session: ScratchSession): ScratchSessionSummary {
  return {
    id: session.id,
    sessionId: session.sessionId,
    provider: session.provider,
    model: session.model,
    title: session.title,
    status: session.status,
    error: session.error,
    messageCount: session.messages.length,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function sortByUpdatedDesc(items: ScratchSessionSummary[]): ScratchSessionSummary[] {
  return [...items].sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0));
}

function isScratchSessionEvent(event: ServerEvent): event is ScratchSessionEvent {
  return event.kind === 'scratch_session' && typeof event.scratchSessionId === 'string';
}

/**
 * Loads and live-updates the list of persisted scratch sessions belonging to
 * one formal session. Used by the quick panel's scratch sessions tab.
 */
export function useScratchSessionList(sessionId: string | null, enabled: boolean) {
  const { subscribe } = useWebSocket();
  // Holds the formal session's scratch summaries, updated live from websocket events.
  const [items, setItems] = useState<ScratchSessionSummary[]>([]);
  // Tracks the initial fetch state for the current formal session.
  const [isLoading, setIsLoading] = useState(false);
  // Holds a user-facing fetch failure message when the list request fails.
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!sessionId || !enabled) {
      setItems([]);
      setError(null);
      return;
    }

    setIsLoading(true);
    setError(null);
    try {
      const response = await api.providers.listScratchSessions(sessionId);
      const body = (await response.json()) as {
        success?: boolean;
        data?: { scratchSessions?: ScratchSessionSummary[] };
      };
      if (!response.ok || !body.success) {
        setError('loadError');
        return;
      }
      setItems(Array.isArray(body.data?.scratchSessions) ? body.data.scratchSessions : []);
    } catch {
      setError('loadError');
    } finally {
      setIsLoading(false);
    }
  }, [enabled, sessionId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!sessionId || !enabled) {
      return undefined;
    }

    return subscribe((rawEvent) => {
      if (!isScratchSessionEvent(rawEvent) || rawEvent.sessionId !== sessionId) {
        return;
      }

      if (rawEvent.phase === 'deleted') {
        setItems((prev) => prev.filter((item) => item.id !== rawEvent.scratchSessionId));
        return;
      }

      if (rawEvent.scratchSession) {
        const summary = toSummary(rawEvent.scratchSession);
        setItems((prev) => {
          const exists = prev.some((item) => item.id === summary.id);
          const next = exists
            ? prev.map((item) => (item.id === summary.id ? summary : item))
            : [summary, ...prev];
          return sortByUpdatedDesc(next);
        });
      }
    });
  }, [enabled, sessionId, subscribe]);

  const createScratchSession = useCallback(
    async (question: string, model?: string | null): Promise<ScratchSession | null> => {
      const trimmed = question.trim();
      if (!sessionId || !trimmed) {
        return null;
      }
      const response = await api.providers.createScratchSession(sessionId, {
        question: trimmed,
        model: model ?? null,
      });
      const body = (await response.json()) as {
        success?: boolean;
        data?: { scratchSession?: ScratchSession };
      };
      if (!response.ok || !body.success || !body.data?.scratchSession) {
        return null;
      }
      const created = body.data.scratchSession;
      setItems((prev) => {
        const exists = prev.some((item) => item.id === created.id);
        const summary = toSummary(created);
        return sortByUpdatedDesc(exists ? prev.map((item) => (item.id === summary.id ? summary : item)) : [summary, ...prev]);
      });
      return created;
    },
    [sessionId],
  );

  const deleteScratchSession = useCallback(
    async (scratchSessionId: string): Promise<boolean> => {
      if (!sessionId) {
        return false;
      }
      const response = await api.providers.deleteScratchSession(sessionId, scratchSessionId);
      if (response.ok || response.status === 404) {
        setItems((prev) => prev.filter((item) => item.id !== scratchSessionId));
        return true;
      }
      return false;
    },
    [sessionId],
  );

  return {
    items,
    isLoading,
    error,
    reload,
    createScratchSession,
    deleteScratchSession,
  };
}

/**
 * Loads one persisted scratch session (context brief + full messages) and
 * folds live `scratch_session` websocket deltas into it.
 */
export function useScratchSessionDetail(
  sessionId: string | null,
  scratchSessionId: string | null,
  onDeleted?: () => void,
) {
  const { subscribe } = useWebSocket();
  // Holds the active scratch session's full state, including streaming deltas.
  const [scratchSession, setScratchSession] = useState<ScratchSession | null>(null);
  // Tracks the detail fetch state when opening or switching scratch sessions.
  const [isLoading, setIsLoading] = useState(false);
  // Holds a user-facing error key/message when loading or sending fails.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId || !scratchSessionId) {
      setScratchSession(null);
      setError(null);
      return undefined;
    }

    let cancelled = false;
    setIsLoading(true);
    setError(null);

    void api.providers
      .getScratchSession(sessionId, scratchSessionId)
      .then(async (response) => {
        const body = (await response.json()) as {
          success?: boolean;
          data?: { scratchSession?: ScratchSession };
        };
        if (cancelled) return;
        if (!response.ok || !body.success || !body.data?.scratchSession) {
          setError('loadError');
          setScratchSession(null);
          return;
        }
        setScratchSession(body.data.scratchSession);
      })
      .catch(() => {
        if (!cancelled) {
          setError('loadError');
          setScratchSession(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [scratchSessionId, sessionId]);

  useEffect(() => {
    if (!sessionId || !scratchSessionId) {
      return undefined;
    }

    return subscribe((rawEvent) => {
      if (
        !isScratchSessionEvent(rawEvent)
        || rawEvent.sessionId !== sessionId
        || rawEvent.scratchSessionId !== scratchSessionId
      ) {
        return;
      }

      if (rawEvent.phase === 'deleted') {
        setScratchSession(null);
        onDeleted?.();
        return;
      }

      if (rawEvent.phase === 'brief' && typeof rawEvent.contextBrief === 'string') {
        const brief = rawEvent.contextBrief;
        setScratchSession((prev) => (prev ? { ...prev, contextBrief: brief } : prev));
        return;
      }

      if (rawEvent.phase === 'delta' && typeof rawEvent.text === 'string') {
        const chunk = rawEvent.text;
        const targetMessageId = rawEvent.messageId;
        setScratchSession((prev) => {
          if (!prev) return prev;
          const nextMessages = prev.messages.map((msg, idx) => {
            const isTarget = typeof targetMessageId === 'number'
              ? msg.id === targetMessageId
              : idx === prev.messages.length - 1 && msg.role === 'assistant';
            if (!isTarget) return msg;
            return { ...msg, content: msg.content + chunk };
          });
          return { ...prev, messages: nextMessages };
        });
        return;
      }

      if (rawEvent.scratchSession) {
        setScratchSession(rawEvent.scratchSession);
      }
    });
  }, [onDeleted, scratchSessionId, sessionId, subscribe]);

  const sendFollowUp = useCallback(
    async (question: string): Promise<boolean> => {
      const trimmed = question.trim();
      if (!sessionId || !scratchSessionId || !trimmed) {
        return false;
      }
      const response = await api.providers.sendScratchSessionMessage(sessionId, scratchSessionId, trimmed);
      const body = (await response.json()) as {
        success?: boolean;
        data?: { scratchSession?: ScratchSession };
      };
      if (!response.ok || !body.success || !body.data?.scratchSession) {
        return false;
      }
      setScratchSession(body.data.scratchSession);
      return true;
    },
    [scratchSessionId, sessionId],
  );

  const deleteScratchSession = useCallback(async (): Promise<boolean> => {
    if (!sessionId || !scratchSessionId) {
      return false;
    }
    const response = await api.providers.deleteScratchSession(sessionId, scratchSessionId);
    if (response.ok || response.status === 404) {
      setScratchSession(null);
      onDeleted?.();
      return true;
    }
    return false;
  }, [onDeleted, scratchSessionId, sessionId]);

  return {
    scratchSession,
    isLoading,
    error,
    sendFollowUp,
    deleteScratchSession,
  };
}
