import { memo, useEffect, useState } from 'react';
import { GaugeIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { authenticatedFetch } from '@/shared/api';

type PlanUsageWindow = { utilization: number; resetsAt: number | null };
type PlanUsage = {
  status: string | null;
  windows: Record<string, PlanUsageWindow>;
  updatedAt: number;
};

const REFRESH_MS = 30_000;
const SHORT_NAMES: Record<string, string> = { five_hour: '5h', seven_day: '7d' };
const ORDER = ['five_hour', 'seven_day'];

const percentOf = (w: PlanUsageWindow) => Math.round(w.utilization * 100);
const formatTime = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/**
 * Rendered by chat's ChatComposer for Claude sessions: the claude.ai plan's
 * 5-hour and 7-day usage, as the latest Claude reply on this server reported
 * it. Hidden until there is a reading.
 */
function PlanUsageSummary() {
  const { t } = useTranslation();
  const [usage, setUsage] = useState<PlanUsage | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await authenticatedFetch('/api/providers/claude/plan-usage');
        const body = await res.json();
        if (!cancelled && res.ok) {
          setUsage(body?.data ?? null);
        }
      } catch {
        // A missed refresh keeps the last reading; the next one retries.
      }
    };
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const shown = ORDER.filter((name) => usage?.windows[name]);
  if (!usage || shown.length === 0) {
    return null;
  }

  const rejected = usage.status === 'rejected';
  const peak = Math.max(...shown.map((name) => usage.windows[name].utilization));
  const tone = rejected || peak >= 0.95
    ? 'text-red-500'
    : peak >= 0.8
      ? 'text-amber-500'
      : 'text-foreground';

  const title = [
    t('chat:misc.planUsageTitle', { time: formatTime(usage.updatedAt) }),
    ...(rejected ? [t('chat:misc.planUsageRejected')] : []),
    ...Object.entries(usage.windows).map(([name, w]) =>
      t('chat:misc.planUsageWindow', {
        window: t(`chat:misc.planUsageWindowNames.${name}`, { defaultValue: name }),
        percent: percentOf(w),
        reset: w.resetsAt ? formatTime(w.resetsAt * 1000) : '-',
      }),
    ),
  ].join('\n');

  return (
    <span
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2 text-xs text-muted-foreground shadow-sm sm:px-2.5"
      title={title}
      aria-label={title}
    >
      <GaugeIcon className={`hidden h-3.5 w-3.5 sm:block ${tone}`} />
      {shown.map((name) => (
        <span key={name}>
          <span className="text-muted-foreground/70">{SHORT_NAMES[name]} </span>
          <span className={`font-medium ${tone}`}>{percentOf(usage.windows[name])}%</span>
        </span>
      ))}
    </span>
  );
}

/** Memoized: the composer re-renders on every keystroke. */
export default memo(PlanUsageSummary);
