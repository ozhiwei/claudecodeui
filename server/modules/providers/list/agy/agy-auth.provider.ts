import spawn from 'cross-spawn';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { probeCliVersion } from '@/shared/utils.js';

import { resolveAgyCommand } from './agy-acp-client.js';

const USAGE_TIMEOUT_MS = 30_000;

export class AgyProviderAuth implements IProviderAuth {
  checkInstalled(): CliVersionProbe {
    return probeCliVersion(resolveAgyCommand());
  }

  /**
   * agy keeps its Google login under ~/.gemini. `agy usage` only succeeds with a
   * working login (it reads the subscription quota), so it doubles as the check.
   * Logging in happens in a terminal (`agy login`), not in this app.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    if (!installed) {
      return {
        installed,
        provider: 'agy',
        installedVersion,
        authenticated: false,
        email: null,
        method: null,
        error: 'Antigravity CLI (agy) is not installed',
      };
    }

    const usage = await this.readUsage();
    return {
      installed,
      provider: 'agy',
      installedVersion,
      authenticated: usage.ok,
      email: null,
      method: usage.ok ? 'google' : null,
      error: usage.ok ? undefined : usage.error || 'Not logged in. Run `agy login` in a terminal.',
    };
  }

  private readUsage(): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      const finish = (result: { ok: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const child = spawn(resolveAgyCommand(), ['usage'], { stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        child.kill();
        finish({ ok: false, error: 'agy usage timed out' });
      }, USAGE_TIMEOUT_MS);

      child.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });
      child.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });
      child.on('error', (error) => finish({ ok: false, error: error.message }));
      child.on('close', (code) => {
        if (code === 0 && /Limit Remaining/i.test(stdout)) {
          finish({ ok: true });
          return;
        }
        finish({ ok: false, error: (stderr || stdout).trim().split('\n').pop() || undefined });
      });
    });
  }
}
