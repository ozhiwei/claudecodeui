import spawn from 'cross-spawn';

import { resolveAgyCommand } from './agy-acp-client.js';

/**
 * The Antigravity subscription quota, as `agy usage --json` reports it.
 *
 * agy splits its models into groups (Gemini; Claude and GPT), each with a
 * weekly and a 5-hour window. The command asks Google every time and takes
 * several seconds, so the server keeps the last reading: it is read again when
 * older than CACHE_MS and after every agy turn. The plan is per account, so one
 * reading serves every session.
 */

export type AgyPlanUsageWindow = {
  /** Share of the window used, 0-1 (agy reports what remains). */
  utilization: number;
  /** When the window resets, epoch seconds; null when not reported. */
  resetsAt: number | null;
  /** The window does not apply right now (the 5-hour one, once the weekly one is spent). */
  disabled: boolean;
  /** agy's own sentence about the window, e.g. when it refreshes. */
  description: string | null;
};

export type AgyPlanUsageGroup = {
  /** Prefix of agy's bucket ids: `gemini`, or `3p` for Claude and GPT. */
  key: string;
  name: string;
  windows: Record<string, AgyPlanUsageWindow>;
};

export type AgyPlanUsage = {
  groups: AgyPlanUsageGroup[];
  /** Epoch milliseconds of the reading. */
  updatedAt: number;
};

const CACHE_MS = 5 * 60_000;
const USAGE_TIMEOUT_MS = 30_000;
/** agy's window names, mapped onto the ones the Claude plan usage uses. */
const WINDOW_NAMES: Record<string, string> = { '5h': 'five_hour', weekly: 'seven_day' };

type AnyRecord = Record<string, unknown>;

const asRecord = (value: unknown): AnyRecord | null =>
  value && typeof value === 'object' ? value as AnyRecord : null;

/** Reads `agy usage --json` output; null when it carries no quota groups. */
export function parseAgyUsage(stdout: string, now = Date.now()): AgyPlanUsage | null {
  let parsed: AnyRecord | null;
  try {
    parsed = asRecord(JSON.parse(stdout));
  } catch {
    return null;
  }
  const data = asRecord(asRecord(parsed?.command)?.data);
  if (!Array.isArray(data?.groups)) {
    return null;
  }

  const groups: AgyPlanUsageGroup[] = [];
  for (const rawGroup of data.groups) {
    const group = asRecord(rawGroup);
    if (!group || !Array.isArray(group.buckets)) continue;
    let key = '';
    const windows: Record<string, AgyPlanUsageWindow> = {};
    for (const rawBucket of group.buckets) {
      const bucket = asRecord(rawBucket);
      const remaining = bucket?.remaining_fraction;
      if (!bucket || typeof remaining !== 'number' || !Number.isFinite(remaining)) continue;
      const window = String(bucket.window ?? '');
      key ||= String(bucket.id ?? '').split('-')[0];
      const resetMs = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      windows[WINDOW_NAMES[window] ?? window] = {
        utilization: Math.min(1, Math.max(0, 1 - remaining)),
        resetsAt: Number.isFinite(resetMs) ? Math.floor(resetMs / 1000) : null,
        disabled: bucket.disabled === true,
        description: typeof bucket.description === 'string' ? bucket.description : null,
      };
    }
    if (Object.keys(windows).length > 0) {
      groups.push({ key, name: String(group.name ?? key), windows });
    }
  }
  return groups.length > 0 ? { groups, updatedAt: now } : null;
}

/** Runs `agy usage --json`: the reading, or why there is none (e.g. not logged in). */
export function runAgyUsage(): Promise<{ usage: AgyPlanUsage | null; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (result: { usage: AgyPlanUsage | null; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result.usage) latest = result.usage;
      resolve(result);
    };

    const child = spawn(resolveAgyCommand(), ['usage', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill();
      finish({ usage: null, error: 'agy usage timed out' });
    }, USAGE_TIMEOUT_MS);

    child.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('error', (error) => finish({ usage: null, error: error.message }));
    child.on('close', (code) => {
      const usage = code === 0 ? parseAgyUsage(stdout) : null;
      finish(usage ? { usage } : { usage: null, error: (stderr || stdout).trim().split('\n').pop() || undefined });
    });
  });
}

let latest: AgyPlanUsage | null = null;
let inFlight: Promise<unknown> | null = null;

/** Starts a read unless one is running; resolves when it ends. */
export function refreshAgyPlanUsage(): Promise<unknown> {
  inFlight ??= runAgyUsage().finally(() => { inFlight = null; });
  return inFlight;
}

/** The last reading, read again first when there is none or it is stale; a failed read keeps the old one. */
export async function getAgyPlanUsage(now = Date.now()): Promise<AgyPlanUsage | null> {
  if (!latest || now - latest.updatedAt > CACHE_MS) {
    await refreshAgyPlanUsage();
  }
  return latest;
}

/** Test hook. */
export function resetAgyPlanUsage(): void {
  latest = null;
  inFlight = null;
}
