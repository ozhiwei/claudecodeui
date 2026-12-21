import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import type { Project, SidebarProjectListProps } from '@/shared/types';
import SidebarContent from '@/modules/sidebar/SidebarContent';
import SidebarCollapsed from '@/modules/sidebar/SidebarCollapsed';
import SidebarFooter from '@/modules/sidebar/SidebarFooter';
import { getAllSessions } from '@/modules/sidebar/utils/sidebarProjectFormatting';

const t = ((key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key)) as unknown as SidebarProjectListProps['t'];
const noop = () => {};
const NO_IDS: ReadonlySet<string> = new Set<string>();
const NOW = new Date('2026-12-21T10:00:00.000Z');

const makeProject = (projectId: string, displayName: string, summaries: string[]): Project => ({
  projectId,
  name: projectId,
  displayName,
  fullPath: `/workspace/${projectId}`,
  sessions: summaries.map((summary, idx) => ({
    id: `${projectId}-s${idx + 1}`,
    summary,
    lastActivity: '2026-12-21T09:00:00.000Z',
  })),
  sessionMeta: { total: summaries.length, hasMore: false },
}) as unknown as Project;

const PROJECT_ALPHA = makeProject('alpha', 'Alpha Project', ['Fix login bug', 'Add dark mode']);
const PROJECT_BETA = makeProject('beta', 'Beta Project', ['Deploy pipeline']);

function makeContentProps(overrides: Partial<React.ComponentProps<typeof SidebarContent>> = {}) {
  const projectListProps: SidebarProjectListProps = {
    projects: [PROJECT_ALPHA, PROJECT_BETA],
    filteredProjects: [PROJECT_ALPHA, PROJECT_BETA],
    selectedProject: null,
    selectedSession: null,
    isLoading: false,
    loadingProgress: null,
    isProjectExpanded: () => false,
    activeRename: null,
    initialSessionsLoaded: new Set(['alpha', 'beta']),
    currentTime: NOW,
    deletingProjects: new Set(),
    tasksEnabled: false,
    mcpServerStatus: null,
    getProjectSessions: getAllSessions,
    onLoadMoreSessions: noop,
    loadingMoreProjects: new Set(),
    activeSessions: NO_IDS,
    backgroundSessionIds: NO_IDS,
    attentionSessionIds: NO_IDS,
    isProjectStarred: () => false,
    onRenameDraftChange: noop,
    onToggleProject: noop,
    onProjectSelect: noop,
    onToggleStarProject: noop,
    onStartEditingProject: noop,
    onCancelEditingProject: noop,
    onSaveProjectName: noop,
    onDeleteProject: noop,
    onSessionSelect: noop,
    onArchiveSession: noop,
    onDeleteSession: noop,
    onNewSession: noop,
    onStartEditingSession: noop,
    onCancelEditingSession: noop,
    onSaveEditingSession: noop,
    sessionSelection: null,
    onSetSessionSelection: noop,
    onToggleSessionSelected: noop,
    onCancelSessionSelection: noop,
    onDeleteSelectedSessions: noop,
    t,
  };

  return {
    isPWA: false,
    isMobile: false,
    isLoading: false,
    projects: [PROJECT_ALPHA, PROJECT_BETA],
    activeProject: null,
    onExitProject: noop,
    isSearchOpen: false,
    onToggleSearch: noop,
    onCloseSearch: noop,
    runningSessionsCount: 0,
    archivedProjects: [],
    archivedSessions: [],
    archivedSessionsCount: 0,
    isArchivedSessionsLoading: false,
    recentConversations: [],
    recentConversationsTotal: 0,
    recentConversationsHasMore: false,
    isRecentConversationsLoading: false,
    isLoadingMoreRecentConversations: false,
    recentConversationsError: false,
    searchFilter: '',
    onSearchFilterChange: noop,
    onClearSearchFilter: noop,
    searchMode: 'projects' as const,
    onSearchModeChange: noop,
    conversationResults: null,
    isSearching: false,
    searchProgress: null,
    onRestoreArchivedProject: noop,
    onLoadMoreRecentConversations: noop,
    onRetryRecentConversations: noop,
    onArchivedSessionClick: noop,
    onRestoreArchivedSession: noop,
    onDeleteArchivedSession: noop,
    onConversationResultClick: noop,
    onRefresh: noop,
    isRefreshing: false,
    onCreateProject: noop,
    onCollapseSidebar: noop,
    updateAvailable: false,
    restartRequired: false,
    releaseInfo: null,
    latestVersion: null,
    onShowVersionModal: noop,
    onShowSettings: noop,
    projectListProps,
    t,
    ...overrides,
  };
}

test('SidebarFooter renders nothing when there is no update or restart notice', () => {
  const { container } = render(
    React.createElement(SidebarFooter, {
      updateAvailable: false,
      restartRequired: false,
      releaseInfo: null,
      latestVersion: null,
      onShowVersionModal: noop,
      t,
    }),
  );

  assert.equal(container.innerHTML, '');
});

test('SidebarCollapsed omits Report Issue and Join Community links while keeping Settings', () => {
  render(
    React.createElement(SidebarCollapsed, {
      onExpand: noop,
      onShowSettings: noop,
      updateAvailable: false,
      restartRequired: false,
      onShowVersionModal: noop,
      t,
    }),
  );

  assert.ok(screen.getByLabelText('actions.settings'));
  assert.equal(screen.queryByLabelText('actions.reportIssue'), null);
  assert.equal(screen.queryByLabelText('actions.joinCommunity'), null);
});

test('search input is hidden by default and expands when search button is active', () => {
  const onToggleSearch = vi.fn();
  const onCloseSearch = vi.fn();
  const { rerender } = render(
    React.createElement(SidebarContent, makeContentProps({ isSearchOpen: false, onToggleSearch, onCloseSearch })),
  );

  assert.equal(screen.queryByPlaceholderText('projects.searchPlaceholder'), null);

  const searchButtons = screen.getAllByLabelText('Search');
  fireEvent.click(searchButtons[0]);
  assert.equal(onToggleSearch.mock.calls.length, 1);

  rerender(
    React.createElement(SidebarContent, makeContentProps({ isSearchOpen: true, onToggleSearch, onCloseSearch })),
  );
  const inputs = screen.getAllByPlaceholderText('projects.searchPlaceholder');
  assert.ok(inputs.length >= 1);

  fireEvent.keyDown(inputs[0], { key: 'Escape' });
  assert.equal(onCloseSearch.mock.calls.length, 1);
});

test('drilled-in project view shows only that project sessions, a back button, and filters sessions locally', () => {
  const onExitProject = vi.fn();
  const { rerender } = render(
    React.createElement(
      SidebarContent,
      makeContentProps({
        activeProject: PROJECT_ALPHA,
        onExitProject,
      }),
    ),
  );

  assert.ok(screen.getByText('Fix login bug'));
  assert.ok(screen.getByText('Add dark mode'));
  assert.equal(screen.queryByText('Beta Project'), null);
  assert.equal(screen.queryByText('Deploy pipeline'), null);

  const backButtons = screen.getAllByLabelText('Back to projects');
  fireEvent.click(backButtons[0]);
  assert.equal(onExitProject.mock.calls.length, 1);

  rerender(
    React.createElement(
      SidebarContent,
      makeContentProps({
        activeProject: PROJECT_ALPHA,
        isSearchOpen: true,
        searchFilter: 'dark',
        onExitProject,
      }),
    ),
  );

  assert.ok(screen.getByText('Add dark mode'));
  assert.equal(screen.queryByText('Fix login bug'), null);
});
