import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import type {
  IProviderAuth,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSessions,
  IProviderSkills,
} from '@/shared/interfaces.js';

import { AgyProviderAuth } from './agy-auth.provider.js';
import { AgyMcpProvider } from './agy-mcp.provider.js';
import { AgyProviderModels } from './agy-models.provider.js';
import { agyRuntime } from './agy-runtime.provider.js';
import { AgySessionSynchronizer } from './agy-session-synchronizer.provider.js';
import { AgySessionsProvider } from './agy-sessions.provider.js';
import { AgySkillsProvider } from './agy-skills.provider.js';

/** Google Antigravity CLI (`agy`), driven over ACP so chats run on the user's subscription. */
export class AgyProvider extends AbstractProvider {
  readonly runtime: IProviderRuntime = agyRuntime;
  readonly models: IProviderModels = new AgyProviderModels();
  readonly mcp = new AgyMcpProvider();
  readonly auth: IProviderAuth = new AgyProviderAuth();
  readonly skills: IProviderSkills = new AgySkillsProvider();
  readonly sessions: IProviderSessions = new AgySessionsProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new AgySessionSynchronizer();

  constructor() {
    super('agy');
  }
}
