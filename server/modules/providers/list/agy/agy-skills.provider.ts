import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';

/** agy's skills are not listed in this app yet; agy still finds its own. */
export class AgySkillsProvider extends SkillsProvider {
  constructor() {
    super('agy');
  }

  protected async getSkillSources(): Promise<ProviderSkillSource[]> {
    return [];
  }
}
