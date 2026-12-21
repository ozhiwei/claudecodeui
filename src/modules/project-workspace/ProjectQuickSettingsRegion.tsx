import { memo, useCallback } from 'react';

import { usePaletteOps } from '@/modules/command-palette';
import { QuickSettingsPanel } from '@/modules/quick-settings-panel';
import { useProjectCommandState, useProjectMainState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useScratchSessionProviders } from '@/shared/hooks/useProviderCapabilities';
import type { SlashCommand } from '@/shared/types';

type ProjectQuickSettingsRegionProps = {
  activeScratchSessionId: string | null;
  onOpenScratchSession: (scratchSessionId: string) => void;
  onCloseScratchSession: (scratchSessionId?: string) => void;
};

/** Rendered by ProjectWorkspaceShell to bind this module's project state and the chat composer to the quick-settings-panel module. */
function ProjectQuickSettingsRegion({
  activeScratchSessionId,
  onOpenScratchSession,
  onCloseScratchSession,
}: ProjectQuickSettingsRegionProps) {
  const { selectedProject, setActiveTab } = useProjectCommandState();
  const { selectedSession } = useProjectMainState();
  const paletteOps = usePaletteOps();
  const scratchSessionProviders = useScratchSessionProviders();

  const sessionProvider = selectedSession?.__provider ?? selectedSession?.provider;
  const showScratchTab = Boolean(
    selectedSession?.id
    && sessionProvider
    && scratchSessionProviders.has(sessionProvider),
  );

  // A picked command belongs in the chat composer, which only accepts focus
  // while the Chat tab is showing.
  const handleInsertCommand = useCallback((command: SlashCommand) => {
    setActiveTab('chat');
    paletteOps.insertComposerText(`${command.name} `);
  }, [paletteOps, setActiveTab]);

  const handleOpenScratchSession = useCallback((scratchSessionId: string) => {
    setActiveTab('chat');
    onOpenScratchSession(scratchSessionId);
  }, [onOpenScratchSession, setActiveTab]);

  return (
    <QuickSettingsPanel
      selectedProject={selectedProject}
      selectedSession={selectedSession}
      showScratchTab={showScratchTab}
      activeScratchSessionId={activeScratchSessionId}
      onOpenScratchSession={handleOpenScratchSession}
      onCloseScratchSession={onCloseScratchSession}
      onInsertCommand={handleInsertCommand}
    />
  );
}

export default memo(ProjectQuickSettingsRegion);
