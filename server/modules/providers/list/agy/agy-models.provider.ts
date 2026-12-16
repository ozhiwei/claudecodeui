import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderCurrentActiveModel, ProviderModelsDefinition } from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

/**
 * The models agy 1.5.31 offers on a Google AI Pro subscription, as `session/new`
 * lists them. The effort level is part of the model id.
 */
export const AGY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
    { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    { value: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
    { value: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
    { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
    { value: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
    { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
    { value: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
    { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { value: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
    { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
    { value: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
    { value: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
    { value: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  ],
  DEFAULT: 'gemini-4-neon-high',
};

export class AgyProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return AGY_PREDEFINED_MODELS;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(AGY_PREDEFINED_MODELS);
  }
}
