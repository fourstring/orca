import type { Project, ProjectUpdateArgs } from '../../../../../shared/project/project-types'
import type { Repo } from '../../../../../shared/repository/repo-types'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { getRepoKindLabel } from '../../../../../shared/repository/repo-kind'
import { Label } from '../../ui/label'
import { useShallow } from 'zustand/react/shallow'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import type { SettingsSearchEntry } from '../search/settings-search'
import { useAppStore } from '@/store/index'
import { getRepositoryIconSectionId } from './repository-settings-targets'
import { RepositoryIconPicker } from './identity/RepositoryIconPicker'
import { RepositoryHostSetupsSection } from './hosts/RepositoryHostSetupsSection'
import { RepoSettingsDraftInput } from './RepositorySettingsDraftInput'
import { RepositoryForkSyncSection } from './source-control/RepositoryForkSyncSection'
import { RepositoryAgentTrustSection } from './RepositoryAgentTrustSection'
import { RepositoryBrowserProfileSection } from './RepositoryBrowserProfileSection'
import type { RepositoryPaneRepoUpdate } from './repository-pane-repo-update'
import { RepositoryGitHubAccountSection } from './source-control/RepositoryGitHubAccountSection'
import { useTranslate } from '@/i18n/use-translate'
import { RepositoryWindowsRuntimeSection } from './runtime/RepositoryWindowsRuntimeSection'
import { RepositoryWorktreeDefaultsSection } from './worktrees/RepositoryWorktreeDefaultsSection'
import { RepositoryJiraProjectSection } from './RepositoryJiraProjectSection'
import { getProjectRuntimeSessionSummary } from './runtime/repository-runtime-session-summary'
import { getRepoOwnerWorktreeVisibilityDefaults } from '../../../store/slices/worktrees/listing/worktree-visibility-defaults-by-host'

type RepositoryIdentityGroupProps = {
  repo: Repo
  isFolder: boolean
  selectedHostId: ExecutionHostId
  updateSelectedRepo: (repoId: string, updates: RepositoryPaneRepoUpdate) => void | Promise<boolean>
  forceVisible: boolean
  searchQuery: string
  project: Project | null
  selectedProjectSetupId?: string
  settingsSelectionKey?: string
  settingsEntryRepoIds?: ReadonlySet<string>
  isLocalWindowsProject: boolean
  wslAvailable: boolean
  wslDistros: string[]
  wslCapabilitiesLoading: boolean
  updateProject?: (
    projectId: string,
    updates: ProjectUpdateArgs['updates']
  ) => void | Promise<unknown>
  hostSetupEntries: SettingsSearchEntry[]
  projectRuntimeEntries: SettingsSearchEntry[]
}

export function RepositoryIdentityGroup({
  repo,
  isFolder,
  selectedHostId,
  updateSelectedRepo,
  forceVisible,
  searchQuery,
  project,
  selectedProjectSetupId,
  settingsSelectionKey,
  settingsEntryRepoIds,
  isLocalWindowsProject,
  wslAvailable,
  wslDistros,
  wslCapabilitiesLoading,
  updateProject,
  hostSetupEntries,
  projectRuntimeEntries
}: RepositoryIdentityGroupProps): React.JSX.Element {
  const t = useTranslate()
  const settings = useAppStore((state) => state.settings)
  const worktreeVisibilityDefaultsByHost = useAppStore(
    (state) => state.worktreeVisibilityDefaultsByHost
  )
  const repoOwnerSettings = settings
    ? {
        ...settings,
        worktreeVisibilityDefaults: getRepoOwnerWorktreeVisibilityDefaults(
          repo,
          settings,
          worktreeVisibilityDefaultsByHost
        )
      }
    : null
  const fetchWorktrees = useAppStore((state) => state.fetchWorktrees)
  const runtimeSessionSummary = useAppStore(
    useShallow((state) => getProjectRuntimeSessionSummary(state, repo.id))
  )

  return (
    <SettingsGroup
      title={t('auto.components.settings.RepositoryPane.499a437335', 'Identity')}
      description={
        <>
          {t(
            'auto.components.settings.RepositoryPane.b0a0c14a1c',
            'Project-specific display details for the sidebar and tabs.'
          )}
          <span className="block">
            {t('auto.components.settings.RepositoryPane.323debba71', 'Type:')}{' '}
            <span className="text-foreground">{getRepoKindLabel(repo)}</span>
          </span>
          {isFolder ? (
            <span className="block">
              {t(
                'auto.components.settings.RepositoryPane.ee5a290616',
                'Opened as folder. Git features are unavailable for this workspace.'
              )}
            </span>
          ) : null}
        </>
      }
    >
      <SearchableSetting
        title={t('auto.components.settings.RepositoryPane.07deadaa00', 'Display name')}
        description={t(
          'auto.components.settings.RepositoryPane.b0a0c14a1c',
          'Project-specific display details for the sidebar and tabs.'
        )}
        keywords={[repo.displayName, repo.path, 'project name', 'repository name']}
        className="space-y-2 py-3"
        forceVisible={forceVisible}
      >
        <Label htmlFor={`repo-display-name-${repo.id}`} className="text-sm font-semibold">
          {t('auto.components.settings.RepositoryPane.07deadaa00', 'Display name')}
        </Label>
        <RepoSettingsDraftInput
          id={`repo-display-name-${repo.id}`}
          repoId={repo.id}
          storeValue={repo.displayName}
          onTextChange={(text) => updateSelectedRepo(repo.id, { displayName: text })}
          className="h-9 text-sm"
        />
      </SearchableSetting>

      <SearchableSetting
        title={t('auto.components.settings.RepositoryPane.e856e61455', 'Project icon')}
        description={t(
          'auto.components.settings.RepositoryPane.e641c359de',
          'Project icon and color used in the sidebar and tabs.'
        )}
        keywords={[
          repo.displayName,
          repo.path,
          'project icon',
          'repository icon',
          'color',
          'badge',
          'emoji',
          'favicon'
        ]}
        className="space-y-2 py-3"
        id={getRepositoryIconSectionId(repo.id)}
        forceVisible={forceVisible}
      >
        <RepositoryIconPicker repo={repo} updateRepo={updateSelectedRepo} />
      </SearchableSetting>

      <RepositoryJiraProjectSection
        key={`${selectedHostId}:${repo.id}`}
        repo={repo}
        updateRepo={updateSelectedRepo}
        forceVisible={forceVisible}
      />

      <RepositoryAgentTrustSection
        repo={repo}
        updateRepo={updateSelectedRepo}
        forceVisible={forceVisible}
      />

      <RepositoryBrowserProfileSection
        repo={repo}
        updateRepo={updateSelectedRepo}
        forceVisible={forceVisible}
      />

      {!isFolder ? (
        <>
          <RepositoryHostSetupsSection
            repo={repo}
            selectedProjectSetupId={selectedProjectSetupId}
            settingsSelectionKey={settingsSelectionKey}
            settingsEntryRepoIds={settingsEntryRepoIds}
            forceVisible={forceVisible}
            searchQuery={searchQuery}
            searchEntries={hostSetupEntries}
          />

          <RepositoryWindowsRuntimeSection
            repo={repo}
            repoDisplayName={repo.displayName}
            project={project}
            settings={settings}
            isLocalWindowsProject={isLocalWindowsProject}
            wslAvailable={wslAvailable}
            wslDistros={wslDistros}
            wslCapabilitiesLoading={wslCapabilitiesLoading}
            runtimeSessionSummary={runtimeSessionSummary}
            updateProject={updateProject}
            forceVisible={forceVisible}
            searchQuery={searchQuery}
            searchEntries={projectRuntimeEntries}
          />

          <RepositoryForkSyncSection
            repo={repo}
            updateRepo={updateSelectedRepo}
            forceVisible={forceVisible}
          />

          <RepositoryGitHubAccountSection
            repo={repo}
            updateRepo={updateSelectedRepo}
            forceVisible={forceVisible}
          />

          <RepositoryWorktreeDefaultsSection
            repo={repo}
            settings={repoOwnerSettings}
            updateRepo={updateSelectedRepo}
            refreshRepo={(repoId) =>
              fetchWorktrees(repoId, {
                executionHostId: selectedHostId,
                requireAuthoritative: true
              })
            }
            forceVisible={forceVisible}
          />
        </>
      ) : null}
    </SettingsGroup>
  )
}
