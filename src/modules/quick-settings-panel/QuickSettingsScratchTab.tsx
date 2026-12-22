import { useCallback } from 'react';
import { AlertCircle, Loader2, MessageSquareDashed, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useScratchSessionList } from '@/modules/scratch-sessions';

type QuickSettingsScratchTabProps = {
  sessionId: string | null;
  enabled: boolean;
  activeScratchSessionId: string | null;
  onOpenScratchSession: (scratchSessionId: string) => void;
  onCloseScratchSession: (scratchSessionId: string) => void;
};

/**
 * Rendered inside QuickSettingsPanelView's Scratch tab to list, open, and
 * delete persisted scratch sessions for the active formal session.
 */
export default function QuickSettingsScratchTab({
  sessionId,
  enabled,
  activeScratchSessionId,
  onOpenScratchSession,
  onCloseScratchSession,
}: QuickSettingsScratchTabProps) {
  const { t } = useTranslation('settings');
  const {
    items,
    isLoading,
    error,
    deleteScratchSession,
  } = useScratchSessionList(sessionId, enabled);

  const handleDelete = useCallback(
    async (scratchSessionId: string) => {
      const deleted = await deleteScratchSession(scratchSessionId);
      if (deleted && activeScratchSessionId === scratchSessionId) {
        onCloseScratchSession(scratchSessionId);
      }
    },
    [activeScratchSessionId, deleteScratchSession, onCloseScratchSession],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {/* List */}
      <div className="flex-1 overflow-y-auto p-2">
        {isLoading && items.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t('quickSettings.scratch.loading')}
          </div>
        ) : error ? (
          <div className="px-2 py-6 text-center text-xs text-destructive">
            {t('quickSettings.scratch.loadError')}
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-xs text-muted-foreground">
            <MessageSquareDashed className="h-5 w-5 opacity-60" />
            <span>{t('quickSettings.scratch.empty')}</span>
          </div>
        ) : (
          <ul className="space-y-1">
            {items.map((item) => {
              const isActive = item.id === activeScratchSessionId;
              return (
                <li
                  key={item.id}
                  className={`group flex items-start gap-1.5 rounded-md border px-2.5 py-2 transition-colors ${
                    isActive
                      ? 'border-purple-500/50 bg-purple-500/10'
                      : 'border-transparent hover:bg-accent/60'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onOpenScratchSession(item.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="line-clamp-2 text-xs font-medium text-foreground">
                      {item.title}
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                      {item.status === 'running' && (
                        <span className="inline-flex items-center gap-1 text-purple-600 dark:text-purple-400">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {t('quickSettings.scratch.running')}
                        </span>
                      )}
                      {item.status === 'error' && (
                        <span className="inline-flex items-center gap-1 text-destructive">
                          <AlertCircle className="h-3 w-3" />
                          {t('quickSettings.scratch.error')}
                        </span>
                      )}
                      <span>{t('quickSettings.scratch.turnsCount', { count: item.messageCount })}</span>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(item.id)}
                    aria-label={t('quickSettings.scratch.delete')}
                    title={t('quickSettings.scratch.delete')}
                    className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus:opacity-100 group-hover:opacity-100"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
