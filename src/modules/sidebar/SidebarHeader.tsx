import { useEffect, useRef } from 'react';
import { ArrowLeft, CheckCheck, CheckSquare, FolderPlus, Plus, RefreshCw, Search, Settings, X, PanelLeftClose } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button, Input } from '@/shared/ui';
import { CLOUDCLI_WORDMARK_FONT_FAMILY } from '@/shared/constants';
import { cn, IS_PLATFORM } from '@/shared/utils';
import type { Project, SidebarSearchMode } from '@/shared/types';
import SidebarModeTabs from '@/modules/sidebar/SidebarModeTabs';

type SidebarHeaderProps = {
  isPWA: boolean;
  isMobile: boolean;
  isLoading: boolean;
  projectsCount: number;
  runningSessionsCount: number;
  archivedSessionsCount: number;
  isArchivedSessionsLoading: boolean;
  activeProject: Project | null;
  onExitProject: () => void;
  onNewSessionInActiveProject?: () => void;
  isSelectingSessions?: boolean;
  canStartSessionSelection?: boolean;
  allLoadedSessionsSelected?: boolean;
  hasMoreActiveProjectSessions?: boolean;
  onToggleOrSelectAllSessions?: () => void;
  onCancelSessionSelection?: () => void;
  isSearchOpen: boolean;
  onToggleSearch: () => void;
  onCloseSearch: () => void;
  searchFilter: string;
  onSearchFilterChange: (value: string) => void;
  onClearSearchFilter: () => void;
  searchMode: SidebarSearchMode;
  onSearchModeChange: (mode: SidebarSearchMode) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  onCreateProject: () => void;
  onShowSettings: () => void;
  onCollapseSidebar: () => void;
  t: TFunction;
};

/** Module-level, not a nested render function, so the wordmark is not remounted on every SidebarHeader render. */
function LogoBlock({ t }: { t: TFunction }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <div className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg bg-primary/90 shadow-sm">
        <svg className="h-3.5 w-3.5 text-primary-foreground" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </div>
      <h1
        className="truncate text-sm font-bold tracking-tight text-foreground"
        style={{ fontFamily: CLOUDCLI_WORDMARK_FONT_FAMILY }}
      >
        {t('app.title')}
      </h1>
    </div>
  );
}

/** Rendered by SidebarContent at the top of the panel for actions, mode tabs / project back bar, and the collapsible search box. */
export default function SidebarHeader({
  isPWA,
  isMobile,
  isLoading,
  projectsCount,
  runningSessionsCount,
  archivedSessionsCount,
  isArchivedSessionsLoading,
  activeProject,
  onExitProject,
  onNewSessionInActiveProject,
  isSelectingSessions = false,
  canStartSessionSelection = false,
  allLoadedSessionsSelected = false,
  hasMoreActiveProjectSessions = false,
  onToggleOrSelectAllSessions,
  onCancelSessionSelection,
  isSearchOpen,
  onToggleSearch,
  onCloseSearch,
  searchFilter,
  onSearchFilterChange,
  onClearSearchFilter,
  searchMode,
  onSearchModeChange,
  onRefresh,
  isRefreshing,
  onCreateProject,
  onShowSettings,
  onCollapseSidebar,
  t,
}: SidebarHeaderProps) {
  const desktopSearchInputRef = useRef<HTMLInputElement>(null);
  const mobileSearchInputRef = useRef<HTMLInputElement>(null);
  const showSearchTools = (projectsCount > 0 || runningSessionsCount > 0 || archivedSessionsCount > 0 || isArchivedSessionsLoading) && !isLoading;
  const searchPlaceholder = activeProject
    ? t('search.projectSessionsPlaceholder', 'Search sessions in this project...')
    : searchMode === 'conversations'
      ? t('search.conversationsPlaceholder')
      : searchMode === 'archived'
        ? t('search.archivedPlaceholder', 'Search archived sessions...')
        : searchMode === 'running'
          ? t('search.runningPlaceholder', 'Search running sessions...')
          : t('projects.searchPlaceholder');

  useEffect(() => {
    if (!isSearchOpen) {
      return;
    }
    const targetInput = isMobile ? mobileSearchInputRef.current : desktopSearchInputRef.current;
    targetInput?.focus();
  }, [isMobile, isSearchOpen, activeProject?.projectId, searchMode]);

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onCloseSearch();
    }
  };

  const handleSearchCloseOrClear = () => {
    if (searchFilter) {
      onClearSearchFilter();
      const targetInput = isMobile ? mobileSearchInputRef.current : desktopSearchInputRef.current;
      targetInput?.focus();
    } else {
      onCloseSearch();
    }
  };

  const backLabel = t('navigation.backToProjects', 'Back to projects');
  const searchToggleLabel = t('tooltips.search', 'Search');
  const selectAllLabel = allLoadedSessionsSelected
    ? t('sessions.clearSelection')
    : hasMoreActiveProjectSessions
      ? t('sessions.selectAllLoaded')
      : t('sessions.selectAll');
  const selectionButtonLabel = isSelectingSessions ? selectAllLabel : t('sessions.select');

  return (
    <div className="flex-shrink-0">
      {/* Desktop header */}
      <div
        className="hidden px-3 pb-2 pt-3 md:block"
        style={{}}
      >
        <div className="flex items-center justify-between gap-2">
          {IS_PLATFORM ? (
            <a
              href="https://cloudcli.ai/dashboard"
              className="flex min-w-0 items-center gap-2.5 transition-opacity hover:opacity-80"
              title={t('tooltips.viewEnvironments')}
            >
              <LogoBlock t={t} />
            </a>
          ) : (
            <LogoBlock t={t} />
          )}

          <div className="flex flex-shrink-0 items-center gap-0.5">
            {showSearchTools && (
              <Button
                variant="ghost"
                size="sm"
                className={cn(
                  'h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground',
                  isSearchOpen && 'bg-accent text-foreground',
                )}
                onClick={onToggleSearch}
                aria-expanded={isSearchOpen}
                aria-label={searchToggleLabel}
                title={searchToggleLabel}
              >
                <Search className="h-3.5 w-3.5" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
              onClick={onRefresh}
              disabled={isRefreshing}
              title={t('tooltips.refresh')}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  isRefreshing ? 'animate-spin' : ''
                }`}
              />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
              onClick={onCreateProject}
              title={t('tooltips.createProject')}
            >
              <Plus className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
              onClick={onShowSettings}
              aria-label={t('actions.settings')}
              title={t('actions.settings')}
            >
              <Settings className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
              onClick={onCollapseSidebar}
              title={t('tooltips.hideSidebar')}
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        {(activeProject || showSearchTools) && (
          <div className="mt-2.5 space-y-2">
            {activeProject ? (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 w-7 flex-shrink-0 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
                  onClick={onExitProject}
                  aria-label={backLabel}
                  title={backLabel}
                >
                  <ArrowLeft className="h-4 w-4" />
                </Button>
                <span
                  className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                  title={activeProject.displayName}
                >
                  {activeProject.displayName}
                </span>
                <div className="flex flex-shrink-0 items-center gap-0.5">
                  {(isSelectingSessions || canStartSessionSelection) && onToggleOrSelectAllSessions && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className={cn(
                        'h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground',
                        isSelectingSessions && allLoadedSessionsSelected && 'bg-accent text-foreground',
                      )}
                      onClick={onToggleOrSelectAllSessions}
                      disabled={isSelectingSessions && !canStartSessionSelection}
                      aria-label={selectionButtonLabel}
                      title={selectionButtonLabel}
                    >
                      {isSelectingSessions ? (
                        <CheckCheck className="h-3.5 w-3.5" />
                      ) : (
                        <CheckSquare className="h-3.5 w-3.5" />
                      )}
                    </Button>
                  )}
                  {isSelectingSessions ? (
                    onCancelSessionSelection && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
                        onClick={onCancelSessionSelection}
                        aria-label={t('actions.cancel')}
                        title={t('actions.cancel')}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    )
                  ) : (
                    onNewSessionInActiveProject && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 rounded-lg p-0 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
                        onClick={onNewSessionInActiveProject}
                        aria-label={t('sessions.newSession')}
                        title={t('sessions.newSession')}
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </Button>
                    )
                  )}
                </div>
              </div>
            ) : (
              showSearchTools && (
                <SidebarModeTabs
                  searchMode={searchMode}
                  onSearchModeChange={onSearchModeChange}
                  runningSessionsCount={runningSessionsCount}
                  t={t}
                />
              )
            )}

            {isSearchOpen && showSearchTools && (
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/50" />
                <Input
                  ref={desktopSearchInputRef}
                  type="text"
                  placeholder={searchPlaceholder}
                  value={searchFilter}
                  onChange={(event) => onSearchFilterChange(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  className="nav-search-input h-9 rounded-xl border-0 pl-9 pr-8 text-sm transition-all duration-200 placeholder:text-muted-foreground/40 focus-visible:ring-0 focus-visible:ring-offset-0"
                />
                <button
                  type="button"
                  onClick={handleSearchCloseOrClear}
                  aria-label={searchFilter ? t('tooltips.clearSearch') : t('actions.cancel')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-0.5 hover:bg-accent"
                >
                  <X className="h-3 w-3 text-muted-foreground" />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Desktop divider */}
      <div className="nav-divider hidden md:block" />

      {/* Mobile header */}
      <div
        className="p-3 pb-2 md:hidden"
        style={isPWA && isMobile ? { paddingTop: '16px' } : {}}
      >
        <div className="flex items-center justify-between">
          {IS_PLATFORM ? (
            <a
              href="https://cloudcli.ai/dashboard"
              className="flex min-w-0 items-center gap-2.5 transition-opacity active:opacity-70"
              title={t('tooltips.viewEnvironments')}
            >
              <LogoBlock t={t} />
            </a>
          ) : (
            <LogoBlock t={t} />
          )}

          <div className="flex flex-shrink-0 gap-1.5">
            {showSearchTools && (
              <button
                type="button"
                className={cn(
                  'flex h-8 w-8 items-center justify-center rounded-lg bg-muted/50 transition-all active:scale-95',
                  isSearchOpen && 'bg-accent text-foreground',
                )}
                onClick={onToggleSearch}
                aria-expanded={isSearchOpen}
                aria-label={searchToggleLabel}
                title={searchToggleLabel}
              >
                <Search className="h-4 w-4 text-muted-foreground" />
              </button>
            )}
            <button
              type="button"
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted/50 transition-all active:scale-95"
              onClick={onRefresh}
              disabled={isRefreshing}
              aria-label={t('actions.refresh')}
            >
              <RefreshCw className={`h-4 w-4 text-muted-foreground ${isRefreshing ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/90 text-primary-foreground transition-all active:scale-95"
              onClick={onCreateProject}
              aria-label={t('projects.newProject')}
            >
              <FolderPlus className="h-4 w-4" />
            </button>
            <button
              type="button"
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted/50 transition-all active:scale-95"
              onClick={onShowSettings}
              aria-label={t('actions.settings')}
              title={t('actions.settings')}
            >
              <Settings className="h-4 w-4 text-muted-foreground" />
            </button>
          </div>
        </div>

        {(activeProject || showSearchTools) && (
          <div className="mt-2.5 space-y-2">
            {activeProject ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-muted/50 text-muted-foreground transition-all active:scale-95"
                  onClick={onExitProject}
                  aria-label={backLabel}
                  title={backLabel}
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <span
                  className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
                  title={activeProject.displayName}
                >
                  {activeProject.displayName}
                </span>
                <div className="flex flex-shrink-0 items-center gap-1.5">
                  {(isSelectingSessions || canStartSessionSelection) && onToggleOrSelectAllSessions && (
                    <button
                      type="button"
                      className={cn(
                        'flex h-8 w-8 items-center justify-center rounded-lg bg-muted/50 text-muted-foreground transition-all active:scale-95',
                        isSelectingSessions && allLoadedSessionsSelected && 'bg-accent text-foreground',
                      )}
                      onClick={onToggleOrSelectAllSessions}
                      disabled={isSelectingSessions && !canStartSessionSelection}
                      aria-label={selectionButtonLabel}
                      title={selectionButtonLabel}
                    >
                      {isSelectingSessions ? (
                        <CheckCheck className="h-4 w-4" />
                      ) : (
                        <CheckSquare className="h-4 w-4" />
                      )}
                    </button>
                  )}
                  {isSelectingSessions ? (
                    onCancelSessionSelection && (
                      <button
                        type="button"
                        className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted/50 text-muted-foreground transition-all active:scale-95"
                        onClick={onCancelSessionSelection}
                        aria-label={t('actions.cancel')}
                        title={t('actions.cancel')}
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )
                  ) : (
                    onNewSessionInActiveProject && (
                      <button
                        type="button"
                        className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/90 text-primary-foreground transition-all active:scale-95"
                        onClick={onNewSessionInActiveProject}
                        aria-label={t('sessions.newSession')}
                        title={t('sessions.newSession')}
                      >
                        <Plus className="h-4 w-4" />
                      </button>
                    )
                  )}
                </div>
              </div>
            ) : (
              showSearchTools && (
                <SidebarModeTabs
                  searchMode={searchMode}
                  onSearchModeChange={onSearchModeChange}
                  runningSessionsCount={runningSessionsCount}
                  t={t}
                />
              )
            )}

            {isSearchOpen && showSearchTools && (
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/50" />
                <Input
                  ref={mobileSearchInputRef}
                  type="text"
                  placeholder={searchPlaceholder}
                  value={searchFilter}
                  onChange={(event) => onSearchFilterChange(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  className="nav-search-input h-10 rounded-xl border-0 pl-10 pr-9 text-sm transition-all duration-200 placeholder:text-muted-foreground/40 focus-visible:ring-0 focus-visible:ring-offset-0"
                />
                <button
                  type="button"
                  onClick={handleSearchCloseOrClear}
                  aria-label={searchFilter ? t('tooltips.clearSearch') : t('actions.cancel')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 hover:bg-accent"
                >
                  <X className="h-3.5 w-3.5 text-muted-foreground" />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Mobile divider */}
      <div className="nav-divider md:hidden" />
    </div>
  );
}
