import { useCallback, useRef, useState } from 'react'
import type {
  OrcaHooks,
  RepoHookSettings
} from '../../../../../shared/workspace-setup/orca-yaml-hook-types'
import type {
  Project,
  ProjectHostSetup,
  ProjectUpdateArgs
} from '../../../../../shared/project/project-types'
import type { Repo } from '../../../../../shared/repository/repo-types'
import type { SourceControlAiSettingsPatch } from '../../../../../shared/source-control/ai/settings/source-control-ai-settings-types'
import { isFolderRepo } from '../../../../../shared/repository/repo-kind'
import { useFolderSetupSupport } from '@/lib/workspace/creation/setup/folder-setup-support'
// oxfmt-ignore
import { getRepoExecutionHostId, type ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { RepositoryHooksSection } from './hooks/RepositoryHooksSection'
import { RepositoryMcpSection } from './mcp/RepositoryMcpSection'
import { WorktreeSymlinksSection } from './worktrees/WorktreeSymlinksSection'
import { SparsePresetSettingsSection } from './worktrees/SparsePresetSettingsSection'
import { RepositorySourceControlAiSection } from './source-control/RepositorySourceControlAiSection'
import { RepositorySidebarVisibilitySection } from './RepositorySidebarVisibilitySection'
import { RepositoryRemoveProjectSection } from './RepositoryRemoveProjectSection'
import type { SettingsProjectRemovalScope } from '../navigation/settings-project-list'
import { matchesSettingsSearch } from '../search/settings-search'
import { useAppStore } from '@/store/index'
import { getRepositoryPaneSearchMetadata } from './repository-search'
import type { RepositoryPaneRepoUpdate } from './repository-pane-repo-update'
import { useTranslate } from '@/i18n/use-translate'
import { matchesRepositoryIdentitySearch } from './identity/repository-identity-search'
import { RepositoryWorkspaceCleanupSection } from './workspace-cleanup/RepositoryWorkspaceCleanupSection'
import { RepositoryIdentityGroup } from './RepositoryIdentityGroup'
import {
  RepositoryFormatterSection,
  getRepositoryFormatterSearchEntry
} from './RepositoryFormatterSection'
import {
  CustomLspServersSettings,
  getCustomLspServersSearchEntry
} from '../editor/CustomLspServersSettings'

const EMPTY_WSL_DISTROS: string[] = []
const EMPTY_REMOVAL_SETUPS: ProjectHostSetup[] = []

type RepositoryPaneProps = {
  repo: Repo
  yamlHooks: OrcaHooks | null
  hasHooksFile: boolean
  hooksInspectionReady: boolean
  mayNeedUpdate: boolean
  updateRepo: (
    repoId: string,
    updates: RepositoryPaneRepoUpdate,
    options?: { hostId?: ExecutionHostId }
  ) => void | Promise<boolean>
  removeProject: () => void
  project?: Project | null
  selectedProjectSetupId?: string
  settingsSelectionKey?: string
  settingsEntryRepoIds?: ReadonlySet<string>
  removalScope?: SettingsProjectRemovalScope
  /** Every checkout the remove action takes out of Orca. */
  removalSetups?: readonly ProjectHostSetup[]
  isLocalWindowsProject?: boolean
  wslAvailable?: boolean
  wslDistros?: string[]
  wslCapabilitiesLoading?: boolean
  updateProject?: (
    projectId: string,
    updates: ProjectUpdateArgs['updates']
  ) => void | Promise<unknown>
  /** Lets the repository's text pickers save model lists its host reports. */
  writeSourceControlAiSettings?: (patch: SourceControlAiSettingsPatch) => Promise<void>
}

export function RepositoryPane({
  repo,
  yamlHooks,
  hasHooksFile,
  hooksInspectionReady,
  mayNeedUpdate,
  updateRepo,
  removeProject,
  project = null,
  selectedProjectSetupId,
  settingsSelectionKey,
  settingsEntryRepoIds,
  removalScope = 'project',
  removalSetups = EMPTY_REMOVAL_SETUPS,
  isLocalWindowsProject = false,
  wslAvailable = false,
  wslDistros = EMPTY_WSL_DISTROS,
  wslCapabilitiesLoading = false,
  updateProject,
  writeSourceControlAiSettings
}: RepositoryPaneProps): React.JSX.Element {
  const t = useTranslate()
  const isFolder = isFolderRepo(repo)
  const hooksSupported = useFolderSetupSupport(repo) === 'supported'
  // Bind writes to the switcher-selected owner; same-ID/self-paired repos must not use focused-host fallback.
  const selectedHostId = getRepoExecutionHostId(repo)
  const updateSelectedRepo = useCallback(
    (repoId: string, updates: RepositoryPaneRepoUpdate) =>
      updateRepo(repoId, updates, { hostId: selectedHostId }),
    [updateRepo, selectedHostId]
  )
  const searchQuery = useAppStore((state) => state.settingsSearchQuery)
  const [copiedTemplate, setCopiedTemplate] = useState(false)
  const copiedTemplateResetTimerRef = useRef<number | null>(null)
  // Clipboard IPC may outlive navigation; do not start timers after pane detach.
  const isMountedRef = useRef(false)
  // Project-name search navigates to the project; it must not hide child controls that omit the name.
  const forceFullPaneForRepoMatch = matchesRepositoryIdentitySearch(searchQuery, repo)

  const clearCopiedTemplateResetTimer = useCallback((): void => {
    if (copiedTemplateResetTimerRef.current !== null) {
      window.clearTimeout(copiedTemplateResetTimerRef.current)
      copiedTemplateResetTimerRef.current = null
    }
  }, [])

  const setRepositoryPaneRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      isMountedRef.current = node !== null
      if (node === null) {
        clearCopiedTemplateResetTimer()
      }
    },
    [clearCopiedTemplateResetTimer]
  )

  const updateSelectedRepoHookSettings = (nextSettings: RepoHookSettings) => {
    updateSelectedRepo(repo.id, {
      hookSettings: nextSettings
    })
  }

  const handleCopyTemplate = async () => {
    // Make missing-orca.yaml migration a one-click copy of the expected shared-template shape.
    await window.api.ui.writeClipboardText(`scripts:
  setup: |
    pnpm worktree:setup
  archive: |
    echo "Cleaning up before archive"`)
    if (!isMountedRef.current) {
      return
    }
    clearCopiedTemplateResetTimer()
    setCopiedTemplate(true)
    copiedTemplateResetTimerRef.current = window.setTimeout(() => {
      copiedTemplateResetTimerRef.current = null
      setCopiedTemplate(false)
    }, 1500)
  }

  const {
    identity: identityEntries,
    sparsePresets: sparsePresetEntries,
    hooks: hooksEntries,
    mcp: mcpEntries,
    sharedPaths: symlinkEntries,
    sourceControlAi: sourceControlAiEntries,
    hostSetups: hostSetupEntries,
    projectRuntime: projectRuntimeEntries,
    removeProject: removeProjectEntry,
    sidebarVisibility: sidebarVisibilityEntry
  } = getRepositoryPaneSearchMetadata(repo, { isLocalWindowsProject }, t)

  const hooksSection =
    hooksSupported &&
    (forceFullPaneForRepoMatch || matchesSettingsSearch(searchQuery, hooksEntries)) ? (
      <RepositoryHooksSection
        key="hooks"
        repo={repo}
        gitRepo={repo}
        yamlHooks={yamlHooks}
        hasHooksFile={hasHooksFile}
        hooksInspectionReady={hooksInspectionReady}
        mayNeedUpdate={mayNeedUpdate}
        copiedTemplate={copiedTemplate}
        forceVisible={forceFullPaneForRepoMatch}
        onCopyTemplate={() => void handleCopyTemplate()}
        onUpdateHookSettings={updateSelectedRepoHookSettings}
      />
    ) : null

  // Lead with identity, then frequently edited setup commands, before secondary repository controls.
  const visibleSections = [
    forceFullPaneForRepoMatch || matchesSettingsSearch(searchQuery, identityEntries) ? (
      <RepositoryIdentityGroup
        key="identity"
        repo={repo}
        isFolder={isFolder}
        selectedHostId={selectedHostId}
        updateSelectedRepo={updateSelectedRepo}
        forceVisible={forceFullPaneForRepoMatch}
        searchQuery={searchQuery}
        project={project}
        selectedProjectSetupId={selectedProjectSetupId}
        settingsSelectionKey={settingsSelectionKey}
        settingsEntryRepoIds={settingsEntryRepoIds}
        isLocalWindowsProject={isLocalWindowsProject}
        wslAvailable={wslAvailable}
        wslDistros={wslDistros}
        wslCapabilitiesLoading={wslCapabilitiesLoading}
        updateProject={updateProject}
        hostSetupEntries={hostSetupEntries}
        projectRuntimeEntries={projectRuntimeEntries}
      />
    ) : null,
    <RepositoryWorkspaceCleanupSection
      key={`workspace-cleanup:${selectedHostId}:${repo.id}`}
      repo={repo}
      updateRepo={updateSelectedRepo}
      forceVisible={forceFullPaneForRepoMatch}
    />,
    hooksSection,
    forceFullPaneForRepoMatch ||
    matchesSettingsSearch(searchQuery, [getRepositoryFormatterSearchEntry(t)]) ? (
      <RepositoryFormatterSection
        key={`formatter-${repo.id}-${selectedHostId}`}
        repo={repo}
        updateRepo={updateSelectedRepo}
        forceVisible={forceFullPaneForRepoMatch}
      />
    ) : null,
    forceFullPaneForRepoMatch ||
    matchesSettingsSearch(searchQuery, [getCustomLspServersSearchEntry(t)]) ? (
      <CustomLspServersSettings
        key={`custom-lsp-${repo.id}-${selectedHostId}`}
        servers={repo.customLspServers}
        onChange={(customLspServers) => updateSelectedRepo(repo.id, { customLspServers })}
        forceVisible={forceFullPaneForRepoMatch}
      />
    ) : null,
    !isFolder &&
    (forceFullPaneForRepoMatch || matchesSettingsSearch(searchQuery, sourceControlAiEntries)) ? (
      <RepositorySourceControlAiSection
        key="source-control-ai"
        repo={repo}
        updateRepo={updateSelectedRepo}
        writeSourceControlAiSettings={writeSourceControlAiSettings}
      />
    ) : null,
    !isFolder &&
    !repo.connectionId &&
    (forceFullPaneForRepoMatch || matchesSettingsSearch(searchQuery, symlinkEntries)) ? (
      <WorktreeSymlinksSection key="symlinks" repo={repo} updateRepo={updateSelectedRepo} />
    ) : null,
    !isFolder &&
    (forceFullPaneForRepoMatch || matchesSettingsSearch(searchQuery, sparsePresetEntries)) ? (
      <SparsePresetSettingsSection key={`sparse-presets:${repo.id}`} repoId={repo.id} />
    ) : null,
    forceFullPaneForRepoMatch || matchesSettingsSearch(searchQuery, mcpEntries) ? (
      <RepositoryMcpSection key={`mcp-configs:${selectedHostId}:${repo.id}`} repo={repo} />
    ) : null,
    forceFullPaneForRepoMatch || matchesSettingsSearch(searchQuery, [sidebarVisibilityEntry]) ? (
      <RepositorySidebarVisibilitySection
        key="sidebar-visibility"
        repo={repo}
        searchEntry={sidebarVisibilityEntry}
        forceVisible={forceFullPaneForRepoMatch}
      />
    ) : null,
    // Last on the page: removal is rare and should not sit above everyday settings.
    forceFullPaneForRepoMatch || matchesSettingsSearch(searchQuery, [removeProjectEntry]) ? (
      <RepositoryRemoveProjectSection
        key="remove-project"
        repo={repo}
        setups={removalSetups}
        removalScope={removalScope}
        searchEntry={removeProjectEntry}
        forceVisible={forceFullPaneForRepoMatch}
        removeProject={removeProject}
      />
    ) : null
  ].filter(Boolean)

  return (
    <div ref={setRepositoryPaneRootRef} className="space-y-8">
      {visibleSections}
    </div>
  )
}
