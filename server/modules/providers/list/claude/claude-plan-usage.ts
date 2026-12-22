/**
 * The claude.ai plan's usage windows (5-hour, 7-day, ...) as the latest
 * Claude run reported them.
 *
 * The CLI reads them from the rate-limit headers of every model response and
 * emits a `rate_limit_event` when they change, so this works with any
 * subscription login, including the inference-only `CLAUDE_CODE_OAUTH_TOKEN`
 * that cannot call the claude.ai usage endpoint. The plan is per account, not
 * per session, so one in-memory reading serves every session; it is empty
 * until the first Claude reply after the server starts.
 */

export type ClaudePlanUsageWindow = {
  /** Share of the window used, 0-1. */
  utilization: number;
  /** When the window resets, epoch seconds; null when not reported. */
  resetsAt: number | null;
};

export type ClaudePlanUsage = {
  status: string | null;
  windows: Record<string, ClaudePlanUsageWindow>;
  /** Epoch milliseconds of the event this reading came from. */
  updatedAt: number;
};

let latest: ClaudePlanUsage | null = null;

const readNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Records the plan usage carried by an SDK message; returns whether it was a
 * rate-limit event that carried any.
 */
export function recordClaudeRateLimitEvent(message: Record<string, unknown>, now = Date.now()): boolean {
  if (message?.type !== 'rate_limit_event') {
    return false;
  }
  const info = message.rate_limit_info as Record<string, unknown> | undefined;
  if (!info || typeof info !== 'object') {
    return false;
  }

  const windows: Record<string, ClaudePlanUsageWindow> = { ...(latest?.windows ?? {}) };
  // `unifiedWindows` (every window the response reported) is not in the SDK's
  // typings; the documented single-window fields are the fallback.
  const unified = info.unifiedWindows as Record<string, Record<string, unknown>> | undefined;
  if (unified && typeof unified === 'object') {
    for (const [name, reading] of Object.entries(unified)) {
      const utilization = readNumber(reading?.utilization);
      if (utilization !== null) {
        windows[name] = { utilization, resetsAt: readNumber(reading?.resets_at) };
      }
    }
  }
  const type = typeof info.rateLimitType === 'string' ? info.rateLimitType : null;
  const utilization = readNumber(info.utilization);
  if (type && utilization !== null && !(unified && type in unified)) {
    windows[type] = { utilization, resetsAt: readNumber(info.resetsAt) };
  }

  latest = {
    status: typeof info.status === 'string' ? info.status : null,
    windows,
    updatedAt: now,
  };
  return true;
}

/** The latest reading, without windows that have already reset. */
export function getClaudePlanUsage(now = Date.now()): ClaudePlanUsage | null {
  if (!latest) {
    return null;
  }
  const windows = Object.fromEntries(
    Object.entries(latest.windows).filter(([, w]) => w.resetsAt === null || w.resetsAt * 1000 > now),
  );
  return { ...latest, windows };
}

/** Test hook. */
export function resetClaudePlanUsage(): void {
  latest = null;
}
