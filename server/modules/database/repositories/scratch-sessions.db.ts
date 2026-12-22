import { getConnection } from '@/modules/database/connection.js';
import type {
  LLMProvider,
  ScratchSession,
  ScratchSessionMessage,
  ScratchSessionMessageRole,
  ScratchSessionStatus,
  ScratchSessionSummary,
  SideQuestion,
} from '@/shared/types.js';

type ScratchSessionRow = {
  id: string;
  session_id: string;
  provider: string;
  model: string | null;
  title: string;
  context_brief: string;
  status: string;
  error: string | null;
  created_at: string;
  updated_at: string;
};

type ScratchSessionSummaryRow = ScratchSessionRow & {
  message_count: number;
};

type SideQuestionCardRow = {
  id: string;
  session_id: string;
  model: string | null;
  created_at: string;
  updated_at: string;
  question: string | null;
  answer: string | null;
  answer_status: string | null;
  answer_error: string | null;
};

type ScratchSessionMessageRow = {
  id: number;
  scratch_session_id: string;
  role: string;
  content: string;
  status: string;
  error: string | null;
  created_at: string;
};

function toMessage(row: ScratchSessionMessageRow): ScratchSessionMessage {
  return {
    id: row.id,
    scratchSessionId: row.scratch_session_id,
    role: row.role as ScratchSessionMessageRole,
    content: row.content,
    status: row.status as ScratchSessionStatus,
    error: row.error,
    createdAt: row.created_at,
  };
}

function toSummary(row: ScratchSessionSummaryRow): ScratchSessionSummary {
  return {
    id: row.id,
    sessionId: row.session_id,
    provider: row.provider as LLMProvider,
    model: row.model,
    title: row.title,
    status: row.status as ScratchSessionStatus,
    error: row.error,
    messageCount: row.message_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toScratchSession(row: ScratchSessionRow, messages: ScratchSessionMessage[]): ScratchSession {
  return {
    id: row.id,
    sessionId: row.session_id,
    provider: row.provider as LLMProvider,
    model: row.model,
    title: row.title,
    contextBrief: row.context_brief,
    status: row.status as ScratchSessionStatus,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages,
  };
}

/** Builds a concise list title from the opening question. */
function deriveScratchTitle(question: string): string {
  const singleLine = question.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= 80) {
    return singleLine || 'Scratch session';
  }
  return `${singleLine.slice(0, 77)}...`;
}

/**
 * Persistence repository for scratch sessions and their messages.
 *
 * Used by `scratch-sessions.service.ts` (via `@/modules/database/index.js`) and
 * `sessions.db.ts` (to cascade-delete scratch sessions when a formal session is
 * removed even when SQLite foreign keys are not enforced on the connection).
 */
export const scratchSessionsDb = {
  /**
   * Creates a new scratch session together with its opening user question and
   * an empty running assistant placeholder message.
   */
  create(input: {
    id: string;
    sessionId: string;
    provider: LLMProvider;
    model: string | null;
    question: string;
    title?: string;
  }): { scratchSession: ScratchSession; assistantMessageId: number } {
    const db = getConnection();
    const now = new Date().toISOString();
    const title = input.title?.trim() || deriveScratchTitle(input.question);

    const run = db.transaction(() => {
      db.prepare(
        `INSERT INTO scratch_sessions (id, session_id, provider, model, title, context_brief, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', 'running', NULL, ?, ?)`,
      ).run(input.id, input.sessionId, input.provider, input.model, title, now, now);

      const userInsert = db.prepare(
        `INSERT INTO scratch_session_messages (scratch_session_id, role, content, status, error, created_at)
         VALUES (?, 'user', ?, 'done', NULL, ?)`,
      ).run(input.id, input.question, now);

      const assistantInsert = db.prepare(
        `INSERT INTO scratch_session_messages (scratch_session_id, role, content, status, error, created_at)
         VALUES (?, 'assistant', '', 'running', NULL, ?)`,
      ).run(input.id, now);

      const userMessage: ScratchSessionMessage = {
        id: Number(userInsert.lastInsertRowid),
        scratchSessionId: input.id,
        role: 'user',
        content: input.question,
        status: 'done',
        error: null,
        createdAt: now,
      };
      const assistantMessage: ScratchSessionMessage = {
        id: Number(assistantInsert.lastInsertRowid),
        scratchSessionId: input.id,
        role: 'assistant',
        content: '',
        status: 'running',
        error: null,
        createdAt: now,
      };

      const scratchSession: ScratchSession = {
        id: input.id,
        sessionId: input.sessionId,
        provider: input.provider,
        model: input.model,
        title,
        contextBrief: '',
        status: 'running',
        error: null,
        createdAt: now,
        updatedAt: now,
        messages: [userMessage, assistantMessage],
      };

      return { scratchSession, assistantMessageId: assistantMessage.id };
    });

    return run();
  },

  /** Returns a full scratch session with all messages in chronological order, or null. */
  getById(id: string): ScratchSession | null {
    const db = getConnection();
    const row = db
      .prepare('SELECT * FROM scratch_sessions WHERE id = ?')
      .get(id) as ScratchSessionRow | undefined;
    if (!row) {
      return null;
    }

    const messageRows = db
      .prepare('SELECT * FROM scratch_session_messages WHERE scratch_session_id = ? ORDER BY id ASC')
      .all(id) as ScratchSessionMessageRow[];

    return toScratchSession(row, messageRows.map(toMessage));
  },

  /** Lists scratch sessions belonging to a formal session, most recently updated first. */
  listForSession(sessionId: string): ScratchSessionSummary[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT
           s.*,
           (SELECT COUNT(*) FROM scratch_session_messages m WHERE m.scratch_session_id = s.id) AS message_count
         FROM scratch_sessions s
         WHERE s.session_id = ?
         ORDER BY s.updated_at DESC, s.created_at DESC`,
      )
      .all(sessionId) as ScratchSessionSummaryRow[];

    return rows.map(toSummary);
  },

  /**
   * The side-question cards a formal session's transcript shows: one per
   * scratch session not hidden there, built from its opening question and
   * answer, oldest first.
   */
  listSideQuestionCards(sessionId: string): SideQuestion[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT
           s.id, s.session_id, s.model, s.created_at, s.updated_at,
           (SELECT content FROM scratch_session_messages m
              WHERE m.scratch_session_id = s.id AND m.role = 'user' ORDER BY m.id ASC LIMIT 1) AS question,
           a.content AS answer, a.status AS answer_status, a.error AS answer_error
         FROM scratch_sessions s
         LEFT JOIN scratch_session_messages a ON a.id = (
           SELECT id FROM scratch_session_messages m
             WHERE m.scratch_session_id = s.id AND m.role = 'assistant' ORDER BY m.id ASC LIMIT 1)
         WHERE s.session_id = ? AND s.hidden_in_transcript = 0
         ORDER BY s.created_at ASC`,
      )
      .all(sessionId) as SideQuestionCardRow[];

    return rows.map((row) => {
      const status = (row.answer_status ?? 'error') as ScratchSessionStatus;
      return {
        id: row.id,
        sessionId: row.session_id,
        question: row.question ?? '',
        answer: row.answer ?? '',
        status,
        error: row.answer_error,
        model: row.model,
        createdAt: row.created_at,
        finishedAt: status === 'running' ? null : row.updated_at,
        scratchSessionId: row.id,
      };
    });
  },

  /** Hides a scratch session's card from its formal session's transcript; the scratch session itself stays. */
  hideInTranscript(sessionId: string, id: string): boolean {
    const db = getConnection();
    return db
      .prepare('UPDATE scratch_sessions SET hidden_in_transcript = 1 WHERE id = ? AND session_id = ?')
      .run(id, sessionId).changes > 0;
  },

  /** Whether a scratch session's card is hidden from its formal session's transcript. */
  isHiddenInTranscript(id: string): boolean {
    const db = getConnection();
    const row = db
      .prepare('SELECT hidden_in_transcript FROM scratch_sessions WHERE id = ?')
      .get(id) as { hidden_in_transcript: number } | undefined;
    return row?.hidden_in_transcript === 1;
  },

  /** Stores the question-scoped context brief generated for a scratch session. */
  setContextBrief(id: string, contextBrief: string): void {
    const db = getConnection();
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE scratch_sessions
       SET context_brief = ?, updated_at = ?
       WHERE id = ?`,
    ).run(contextBrief, now, id);
  },

  /** Appends streamed text to a running assistant message. */
  appendMessageContent(messageId: number, text: string): void {
    const db = getConnection();
    db.prepare(
      `UPDATE scratch_session_messages
       SET content = content || ?
       WHERE id = ?`,
    ).run(text, messageId);
  },

  /** Appends a follow-up user question and a new running assistant message. */
  appendFollowUp(
    scratchSessionId: string,
    question: string,
  ): { scratchSession: ScratchSession; assistantMessageId: number } | null {
    const db = getConnection();
    const now = new Date().toISOString();

    const run = db.transaction(() => {
      const existing = db
        .prepare('SELECT id FROM scratch_sessions WHERE id = ?')
        .get(scratchSessionId) as { id: string } | undefined;
      if (!existing) {
        return null;
      }

      db.prepare(
        `UPDATE scratch_sessions
         SET status = 'running', error = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(now, scratchSessionId);

      db.prepare(
        `INSERT INTO scratch_session_messages (scratch_session_id, role, content, status, error, created_at)
         VALUES (?, 'user', ?, 'done', NULL, ?)`,
      ).run(scratchSessionId, question, now);

      const assistantInsert = db.prepare(
        `INSERT INTO scratch_session_messages (scratch_session_id, role, content, status, error, created_at)
         VALUES (?, 'assistant', '', 'running', NULL, ?)`,
      ).run(scratchSessionId, now);

      const scratchSession = scratchSessionsDb.getById(scratchSessionId);
      if (!scratchSession) {
        return null;
      }

      return {
        scratchSession,
        assistantMessageId: Number(assistantInsert.lastInsertRowid),
      };
    });

    return run();
  },

  /** Finalizes a running assistant message and updates the parent scratch session status. */
  finishTurn(
    scratchSessionId: string,
    messageId: number,
    outcome: { status: 'done'; answer: string; contextBrief?: string } | { status: 'error'; error: string; answer: string; contextBrief?: string },
  ): ScratchSession | null {
    const db = getConnection();
    const now = new Date().toISOString();

    const run = db.transaction(() => {
      const existing = db
        .prepare('SELECT id FROM scratch_sessions WHERE id = ?')
        .get(scratchSessionId) as { id: string } | undefined;
      if (!existing) {
        return null;
      }

      const errorText = outcome.status === 'error' ? outcome.error : null;
      db.prepare(
        `UPDATE scratch_session_messages
         SET content = ?, status = ?, error = ?
         WHERE id = ? AND scratch_session_id = ?`,
      ).run(outcome.answer, outcome.status, errorText, messageId, scratchSessionId);

      if (typeof outcome.contextBrief === 'string') {
        db.prepare(
          `UPDATE scratch_sessions
           SET context_brief = ?, status = ?, error = ?, updated_at = ?
           WHERE id = ?`,
        ).run(outcome.contextBrief, outcome.status, errorText, now, scratchSessionId);
      } else {
        db.prepare(
          `UPDATE scratch_sessions
           SET status = ?, error = ?, updated_at = ?
           WHERE id = ?`,
        ).run(outcome.status, errorText, now, scratchSessionId);
      }

      return scratchSessionsDb.getById(scratchSessionId);
    });

    return run();
  },

  /** Deletes one scratch session scoped to its parent formal session. */
  delete(sessionId: string, id: string): boolean {
    const db = getConnection();
    const run = db.transaction(() => {
      const row = db
        .prepare('SELECT id FROM scratch_sessions WHERE id = ? AND session_id = ?')
        .get(id, sessionId) as { id: string } | undefined;
      if (!row) {
        return false;
      }
      db.prepare('DELETE FROM scratch_session_messages WHERE scratch_session_id = ?').run(id);
      db.prepare('DELETE FROM scratch_sessions WHERE id = ? AND session_id = ?').run(id, sessionId);
      return true;
    });
    return run();
  },

  /** Deletes all scratch sessions belonging to a formal session. */
  deleteForSession(sessionId: string): number {
    const db = getConnection();
    const run = db.transaction(() => {
      db.prepare(
        `DELETE FROM scratch_session_messages
         WHERE scratch_session_id IN (SELECT id FROM scratch_sessions WHERE session_id = ?)`,
      ).run(sessionId);
      return db.prepare('DELETE FROM scratch_sessions WHERE session_id = ?').run(sessionId).changes;
    });
    return run();
  },

  /**
   * Marks any scratch sessions left in `running` state after a server restart
   * as `error` so the UI never shows a permanently spinning reply.
   */
  markInterruptedRunningAsError(): number {
    const db = getConnection();
    const now = new Date().toISOString();
    const message = 'Server restarted while answering.';
    const run = db.transaction(() => {
      db.prepare(
        `UPDATE scratch_session_messages
         SET status = 'error', error = ?
         WHERE status = 'running'`,
      ).run(message);
      return db.prepare(
        `UPDATE scratch_sessions
         SET status = 'error', error = ?, updated_at = ?
         WHERE status = 'running'`,
      ).run(message, now).changes;
    });
    return run();
  },
};
