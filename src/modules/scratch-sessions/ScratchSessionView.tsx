import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, FileText, Loader2, Send, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Markdown } from '@/modules/chat';
import { Shimmer } from '@/shared/ui';
import { useScratchSessionDetail } from '@/modules/scratch-sessions/hooks/useScratchSessions';

type ScratchSessionViewProps = {
  sessionId: string;
  sessionTitle: string;
  scratchSessionId: string;
  sendByCtrlEnter?: boolean;
  onBackToMain: () => void;
};

/**
 * Main-area conversation view for a persisted scratch session.
 * Shows the parent-session return bar, a collapsed-by-default read-only context
 * brief, the chronological scratch Q&A messages, and a follow-up composer.
 */
export default function ScratchSessionView({
  sessionId,
  sessionTitle,
  scratchSessionId,
  sendByCtrlEnter = false,
  onBackToMain,
}: ScratchSessionViewProps) {
  const { t } = useTranslation('settings');
  const {
    scratchSession,
    isLoading,
    error,
    sendFollowUp,
    deleteScratchSession,
  } = useScratchSessionDetail(sessionId, scratchSessionId, onBackToMain);

  // Controls whether the read-only context brief panel is expanded; collapsed by default.
  const [briefExpanded, setBriefExpanded] = useState(false);
  // Holds the user's current follow-up draft in the bottom composer.
  const [draft, setDraft] = useState('');
  // Prevents duplicate submissions while the follow-up POST request is in flight.
  const [isSubmitting, setIsSubmitting] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  // Collapse the context brief whenever the user switches to a different scratch session.
  useEffect(() => {
    setBriefExpanded(false);
    setDraft('');
  }, [scratchSessionId]);

  const messagesCount = scratchSession?.messages.length ?? 0;
  const lastContentLength = scratchSession?.messages[messagesCount - 1]?.content.length ?? 0;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messagesCount, lastContentLength]);

  const isRunning = scratchSession?.status === 'running';
  const canSend = Boolean(draft.trim()) && !isRunning && !isSubmitting;

  const handleSubmit = useCallback(async () => {
    if (!canSend) return;
    const text = draft.trim();
    setIsSubmitting(true);
    setDraft('');
    try {
      const ok = await sendFollowUp(text);
      if (!ok) {
        setDraft(text);
      }
    } finally {
      setIsSubmitting(false);
    }
  }, [canSend, draft, sendFollowUp]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key !== 'Enter') return;
      if (sendByCtrlEnter) {
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault();
          void handleSubmit();
        }
      } else if (!event.shiftKey) {
        event.preventDefault();
        void handleSubmit();
      }
    },
    [handleSubmit, sendByCtrlEnter],
  );

  const handleDelete = useCallback(() => {
    void deleteScratchSession();
  }, [deleteScratchSession]);

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Top return bar */}
      <div className="flex items-center gap-2 border-b border-border bg-purple-500/5 px-4 py-2.5 dark:bg-purple-400/10">
        <button
          type="button"
          onClick={onBackToMain}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {t('quickSettings.scratch.backToMain')}
        </button>

        <span className="rounded bg-purple-500/15 px-1.5 py-0.5 text-xs font-medium text-purple-700 dark:text-purple-300">
          {t('quickSettings.scratch.badge')}
        </span>

        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {t('quickSettings.scratch.fromSession', { session: sessionTitle })}
        </span>

        <button
          type="button"
          onClick={handleDelete}
          aria-label={t('quickSettings.scratch.delete')}
          title={t('quickSettings.scratch.delete')}
          className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto max-w-3xl space-y-4">
          {isLoading && !scratchSession && (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('quickSettings.scratch.loading')}
            </div>
          )}

          {error && !scratchSession && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">
              {t('quickSettings.scratch.loadError')}
            </div>
          )}

          {scratchSession && (
            <>
              {/* Collapsible read-only context brief */}
              <div className="rounded-lg border border-border bg-muted/40">
                <button
                  type="button"
                  onClick={() => setBriefExpanded((prev) => !prev)}
                  aria-expanded={briefExpanded}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {briefExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 flex-shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 flex-shrink-0" />
                  )}
                  <FileText className="h-3.5 w-3.5 flex-shrink-0" />
                  <span className="flex-1">{t('quickSettings.scratch.contextBrief')}</span>
                  {!scratchSession.contextBrief && isRunning && (
                    <span className="text-[11px] font-normal italic">
                      {t('quickSettings.scratch.contextBriefGenerating')}
                    </span>
                  )}
                </button>

                {briefExpanded && (
                  <div className="border-t border-border px-3 py-2.5 text-xs text-muted-foreground">
                    {scratchSession.contextBrief ? (
                      <Markdown className="prose prose-xs prose-gray max-w-none dark:prose-invert">
                        {scratchSession.contextBrief}
                      </Markdown>
                    ) : (
                      <span className="italic">
                        {isRunning
                          ? t('quickSettings.scratch.contextBriefGenerating')
                          : t('quickSettings.scratch.contextBriefEmpty')}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* Conversation turns */}
              <div className="space-y-4">
                {scratchSession.messages.map((message) => {
                  const isUser = message.role === 'user';
                  const isPending = !isUser && message.status === 'running' && !message.content.trim();

                  if (isUser) {
                    return (
                      <div key={message.id} className="flex justify-end">
                        <div
                          dir="auto"
                          className="max-w-[85%] break-words rounded-2xl rounded-br-md border border-border bg-muted px-3.5 py-2 font-chat text-sm text-foreground shadow-sm dark:bg-gray-800"
                        >
                          <Markdown breaks className="prose prose-sm max-w-none font-chat dark:prose-invert">
                            {message.content}
                          </Markdown>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={message.id}
                      className="rounded-lg border-l-2 border-l-purple-500 bg-purple-500/5 px-3.5 py-2.5 dark:border-l-purple-400 dark:bg-purple-400/10"
                    >
                      <div dir="auto" className="text-sm">
                        {isPending ? (
                          <Shimmer>{t('quickSettings.scratch.answering')}</Shimmer>
                        ) : (
                          <Markdown className="prose prose-sm prose-gray max-w-none font-chat dark:prose-invert">
                            {message.content}
                          </Markdown>
                        )}
                      </div>
                      {message.status === 'error' && message.error && (
                        <div className="mt-2 text-xs text-destructive">{message.error}</div>
                      )}
                      <div className="mt-1.5 text-[11px] text-muted-foreground">
                        {new Date(message.createdAt).toLocaleTimeString()}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div ref={bottomRef} />
            </>
          )}
        </div>
      </div>

      {/* Follow-up composer */}
      <div className="border-t border-border bg-background px-4 py-3">
        <div className="mx-auto max-w-3xl">
          <div className="flex items-end gap-2 rounded-lg border border-border bg-card p-2">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
              disabled={isRunning || isSubmitting || !scratchSession}
              rows={2}
              placeholder={t('quickSettings.scratch.followUpPlaceholder')}
              className="max-h-40 min-h-[40px] flex-1 resize-none bg-transparent px-1 py-1 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
            />
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={!canSend}
              aria-label={t('quickSettings.scratch.send')}
              className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {isRunning || isSubmitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
            </button>
          </div>
          <p className="mt-1.5 text-[11px] text-muted-foreground">
            {t('quickSettings.scratch.readOnlyHint')}
          </p>
        </div>
      </div>
    </div>
  );
}
