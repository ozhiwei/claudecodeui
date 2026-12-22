import { memo, useEffect, useState } from 'react';
import { GaugeIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { authenticatedFetch } from '@/shared/api';

type PlanUsageWindow = {
  utilization: number;
  resetsAt: number | null;
  /** agy only: the window does not apply right now. */
  disabled?: boolean;
  /** agy only: its own sentence about the window. */
  description?: string | null;
};
type Windows = Record<string, PlanUsageWindow>;
/** GET /api/providers/claude/plan-usage */
type ClaudePlanUsage = { status: string | null; windows: Windows; updatedAt: number };
/** GET /api/providers/agy/plan-usage */
type AgyPlanUsage = { groups: { key: string; name: string; windows: Windows }[]; updatedAt: number };

export type PlanUsageProvider = 'claude' | 'agy';

const REFRESH_MS = 30_000;
const SHORT_NAMES: Record<string, string> = { five_hour: '5h', seven_day: '7d' };
const ORDER = ['five_hour', 'seven_day'];

const percentOf = (w: PlanUsageWindow) => Math.round(w.utilization * 100);
const formatTime = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** agy's default model is a Gemini one; every other model shares the Claude-and-GPT group. */
const agyGroupKey = (model: string | undefined) => ((model || 'gemini').startsWith('gemini') ? 'gemini' : '3p');

type Props = {
  provider: PlanUsageProvider;
  /** agy: picks the model group whose quota the chip shows. */
  model?: string;
};

/**
 * Rendered by chat's ChatComposer for Claude and agy sessions: the
 * subscription's 5-hour and 7-day (weekly) usage. Claude's comes from the
 * latest Claude reply on this server; agy's from `agy usage`, for the group of
 * the selected model, with the other groups in the tooltip. Hidden until there
 * is a reading.
 */
function PlanUsageSummary({ provider, model }: Props) {
  const { t } = useTranslation();
  const [usage, setUsage] = useState<ClaudePlanUsage | AgyPlanUsage | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await authenticatedFetch(`/api/providers/${provider}/plan-usage`);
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
  }, [provider]);

  if (!usage) {
    return null;
  }

  const groups = 'groups' in usage ? usage.groups : null;
  const group = groups ? groups.find((g) => g.key === agyGroupKey(model)) ?? groups[0] : null;
  const windows = group ? group.windows : (usage as ClaudePlanUsage).windows;
  const rejected = !groups && (usage as ClaudePlanUsage).status === 'rejected';

  const shown = ORDER.filter((name) => windows?.[name]);
  if (shown.length === 0) {
    return null;
  }

  const live = shown.filter((name) => !windows[name].disabled);
  const peak = Math.max(0, ...live.map((name) => windows[name].utilization));
  const tone = rejected || peak >= 0.95
    ? 'text-red-500'
    : peak >= 0.8
      ? 'text-amber-500'
      : 'text-foreground';

  const windowLines = (entries: Windows, withDescription: boolean) =>
    Object.entries(entries).flatMap(([name, w]) => {
      const label = t(`chat:misc.planUsageWindowNames.${name}`, { defaultValue: name });
      const line = w.disabled
        ? t('chat:misc.planUsageWindowDisabled', { window: label })
        : t('chat:misc.planUsageWindow', {
          window: label,
          percent: percentOf(w),
          reset: w.resetsAt ? formatTime(w.resetsAt * 1000) : '-',
        });
      return withDescription && w.description ? [line, `  ${w.description}`] : [line];
    });

  const title = [
    t(groups ? 'chat:misc.agyPlanUsageTitle' : 'chat:misc.planUsageTitle', { time: formatTime(usage.updatedAt) }),
    ...(rejected ? [t('chat:misc.planUsageRejected')] : []),
    ...(groups
      ? groups.flatMap((g) => ['', g.name, ...windowLines(g.windows, g === group)])
      : windowLines(windows, false)),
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
          <span className={`font-medium ${tone}`}>
            {windows[name].disabled ? '–' : `${percentOf(windows[name])}%`}
          </span>
        </span>
      ))}
    </span>
  );
}

/** Memoized: the composer re-renders on every keystroke. */
export default memo(PlanUsageSummary);
