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

test('drilled-in header places multi-select and new-session buttons beside back, and multi-select becomes select-all', () => {
  const onProjectSelect = vi.fn();
  const onNewSession = vi.fn();
  const onSetSessionSelection = vi.fn();
  const onCancelSessionSelection = vi.fn();

  const baseProps = makeContentProps({ activeProject: PROJECT_ALPHA });
  baseProps.projectListProps = {
    ...baseProps.projectListProps,
    onProjectSelect,
    onNewSession,
    onSetSessionSelection,
    onCancelSessionSelection,
  };

  const { rerender } = render(React.createElement(SidebarContent, baseProps));

  // New session button is in the header bar (not duplicated as a list button).
  const newSessionButtons = screen.getAllByLabelText('sessions.newSession');
  fireEvent.click(newSessionButtons[0]);
  assert.equal(onProjectSelect.mock.calls.length, 1);
  assert.equal(onNewSession.mock.calls.length, 1);

  // Clicking Select enters multi-select mode.
  const selectButtons = screen.getAllByLabelText('sessions.select');
  fireEvent.click(selectButtons[0]);
  assert.equal(onSetSessionSelection.mock.calls.length, 1);
  assert.deepEqual([...onSetSessionSelection.mock.calls[0][0].sessionIds], []);

  // In multi-select mode, the Select button becomes Select All and Cancel is shown.
  rerender(
    React.createElement(SidebarContent, {
      ...baseProps,
      projectListProps: {
        ...baseProps.projectListProps,
        sessionSelection: { projectId: 'alpha', sessionIds: new Set<string>() },
      },
    }),
  );

  assert.equal(screen.queryByLabelText('sessions.select'), null);
  const selectAllButtons = screen.getAllByLabelText('sessions.selectAll');
  fireEvent.click(selectAllButtons[0]);
  assert.deepEqual([...onSetSessionSelection.mock.calls[1][0].sessionIds], ['alpha-s1', 'alpha-s2']);

  const cancelButtons = screen.getAllByLabelText('actions.cancel');
  fireEvent.click(cancelButtons[0]);
  assert.equal(onCancelSessionSelection.mock.calls.length, 1);
});

test('mode tabs stay above the project row inside a project', () => {
  const onSearchModeChange = vi.fn();
  render(React.createElement(SidebarContent, makeContentProps({ activeProject: PROJECT_ALPHA, onSearchModeChange })));

  // Desktop and mobile headers each get a strip and a project row.
  const backButtons = screen.getAllByLabelText('Back to projects');
  const projectTabs = screen.getAllByRole('button', { name: 'search.modeProjects' });
  assert.equal(backButtons.length, 2);
  assert.ok(projectTabs[0].compareDocumentPosition(backButtons[0]) & Node.DOCUMENT_POSITION_FOLLOWING);

  fireEvent.click(projectTabs[0]);
  assert.deepEqual(onSearchModeChange.mock.calls[0], ['projects']);
});
