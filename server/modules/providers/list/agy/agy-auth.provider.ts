import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { probeCliVersion } from '@/shared/utils.js';

import { resolveAgyCommand } from './agy-acp-client.js';
import { runAgyUsage } from './agy-plan-usage.js';

export class AgyProviderAuth implements IProviderAuth {
  checkInstalled(): CliVersionProbe {
    return probeCliVersion(resolveAgyCommand());
  }

  /**
   * agy keeps its Google login under ~/.gemini. `agy usage` only succeeds with a
   * working login (it reads the subscription quota), so it doubles as the check.
   * The reading also refreshes the plan usage shown in the composer.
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

    const { usage, error } = await runAgyUsage();
    return {
      installed,
      provider: 'agy',
      installedVersion,
      authenticated: Boolean(usage),
      email: null,
      method: usage ? 'google' : null,
      error: usage ? undefined : error || 'Not logged in. Run `agy login` in a terminal.',
    };
  }
}
