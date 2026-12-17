import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { AnyRecord } from '@/shared/types.js';
import { normalizeProviderTimestamp, normalizeSessionName, readOptionalString } from '@/shared/utils.js';

import { withAgyClient } from './agy-acp-client.js';
import { isAgySideQuestionFork, removeLeftoverAgySideQuestionForks } from './agy-side-question.provider.js';

const PROVIDER = 'agy' as const;
const FALLBACK_TITLE = 'Untitled agy Session';
const CONVERSATIONS_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations');

/**
 * Indexes agy conversations into the sessions table.
 *
 * agy stores each conversation as a binary `<id>.db`, so titles and working
 * directories come from ACP `session/list`. Starting agy takes seconds, so the
 * list is only asked for when a conversation file changed since the last scan.
 */
export class AgySessionSynchronizer implements IProviderSessionSynchronizer {
  private lastScanMs = 0;

  async synchronize(since?: Date): Promise<number> {
    await removeLeftoverAgySideQuestionForks();
    const threshold = Math.max(since?.getTime() ?? 0, this.lastScanMs);
    const changedIds = await this.findChangedConversationIds(threshold);
    if (changedIds.size === 0) {
      return 0;
    }

    const scanStartedMs = Date.now();
    const sessions = await withAgyClient(async (client) => {
      const collected: AnyRecord[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.request('session/list', cursor ? { cursor } : {}, 60_000);
        if (Array.isArray(page.sessions)) {
          collected.push(...(page.sessions as AnyRecord[]));
        }
        cursor = readOptionalString(page.nextCursor) ?? undefined;
      } while (cursor);
      return collected;
    });

    let processed = 0;
    for (const session of sessions) {
      const sessionId = readOptionalString(session.sessionId);
      if (sessionId && changedIds.has(sessionId) && this.upsertSession(session)) {
        processed += 1;
      }
    }
    this.lastScanMs = scanStartedMs;
    return processed;
  }

  async synchronizeFile(): Promise<string | null> {
    // agy conversation files are not watched; `synchronize` picks changes up.
    return null;
  }

  private async findChangedConversationIds(thresholdMs: number): Promise<Set<string>> {
    const changed = new Set<string>();
    let entries: string[];
    try {
      entries = await readdir(CONVERSATIONS_DIR);
    } catch {
      return changed;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.db') || isAgySideQuestionFork(entry.slice(0, -3))) continue;
      try {
        const { mtimeMs } = await stat(path.join(CONVERSATIONS_DIR, entry));
        if (mtimeMs > thresholdMs) {
          changed.add(entry.slice(0, -3));
        }
      } catch {
        // Removed between readdir and stat.
      }
    }
    return changed;
  }

  private upsertSession(session: AnyRecord): string | null {
    const sessionId = readOptionalString(session.sessionId);
    const projectPath = readOptionalString(session.cwd);
    // A conversation whose folder is gone (a deleted scratch directory) has no project to sit under.
    if (!sessionId || !projectPath || !existsSync(projectPath)) {
      return null;
    }

    // A chat started in this app already has a row keyed by an app id; bind
    // the provider id to it so the sidebar does not show the session twice.
    const pendingAppSession = sessionsDb.getSessionByProviderSessionId(sessionId)
      ?? sessionsDb.getSessionById(sessionId)
      ?? sessionsDb.findLatestPendingAppSession(PROVIDER, projectPath);
    if (pendingAppSession && !pendingAppSession.provider_session_id) {
      sessionsDb.assignProviderSessionId(pendingAppSession.session_id, sessionId);
    }

    const updatedAt = normalizeProviderTimestamp(session.updatedAt);
    return sessionsDb.createSession(
      sessionId,
      PROVIDER,
      projectPath,
      normalizeSessionName(readOptionalString(session.title) ?? undefined, FALLBACK_TITLE),
      updatedAt,
      updatedAt,
      null,
    );
  }
}
