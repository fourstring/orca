import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '../../../../../../shared/execution-host/execution-host'
import { normalizeRuntimePathForComparison } from '../../../../../../shared/file-access/cross-platform-path'
import type {
  Project,
  ProjectMember,
  ProjectUpdateArgs
} from '../../../../../../shared/project/project-types'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import { isFolderRepo } from '../../../../../../shared/repository/repo-kind'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import {
  getRemoteMemberBrowseEnvironmentId,
  getRemoteMemberBrowserInitialPath,
  probeProjectMemberPathOnHost,
  scanProjectFolderReposOnHost
} from '@/lib/projects/project-member-host-client'
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import { SearchableSetting } from '../../section-layout/SearchableSetting'
import { SETTINGS_GROUP_SCROLL_ROW_LIMIT } from '../../section-layout/SettingsGroup'
import { searchKeywords } from '../../search/settings-search-keywords'
import { ProjectMemberCard } from './ProjectMemberCard'
import { ProjectMembersAddMenu } from './ProjectMembersAddMenu'
import { RemoteProjectMemberPickerDialog } from './RemoteProjectMemberPickerDialog'

type ProjectMembersSectionProps = {
  repo: Repo
  project?: Project | null
  updateProject?: (
    projectId: string,
    updates: ProjectUpdateArgs['updates']
  ) => Promise<unknown> | void
  forceVisible?: boolean
}

function defaultMemberForRepo(repo: Repo): ProjectMember {
  return {
    id: `member_${repo.id}`,
    displayName: repo.displayName,
    kind: isFolderRepo(repo) ? 'folder' : 'git',
    repoId: repo.id,
    sourcePath: repo.path,
    sourceHostId: getRepoExecutionHostId(repo),
    ...(repo.gitRemoteIdentity ? { gitRemoteIdentity: repo.gitRemoteIdentity } : {})
  }
}

export function ProjectMembersSection({
  repo,
  project,
  updateProject,
  forceVisible = false
}: ProjectMembersSectionProps): React.JSX.Element | null {
  const t = useTranslate()
  const repos = useAppStoreKey('repos')
  const [saving, setSaving] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [remotePickerOpen, setRemotePickerOpen] = useState(false)

  const repoHostId = getRepoExecutionHostId(repo)
  const isLocalHost = repoHostId === LOCAL_EXECUTION_HOST_ID
  const remoteRuntimeEnvironmentId = getRemoteMemberBrowseEnvironmentId(repo)
  const canBrowseHost = isLocalHost || remoteRuntimeEnvironmentId !== null

  const members = useMemo<ProjectMember[]>(() => {
    if (project?.members && project.members.length > 0) {
      return project.members
    }
    return [defaultMemberForRepo(repo)]
  }, [project?.members, repo])

  const repoById = useMemo(() => {
    const map = new Map<string, Repo>()
    for (const entry of repos) {
      if (getRepoExecutionHostId(entry) === repoHostId || !map.has(entry.id)) {
        map.set(entry.id, entry)
      }
    }
    return map
  }, [repos, repoHostId])

  const linkedRepoIds = useMemo(
    () => new Set(members.map((m) => m.repoId).filter((id): id is string => Boolean(id))),
    [members]
  )

  const linkedNormalizedPaths = useMemo(
    () =>
      new Set(
        members
          .map((m) => m.sourcePath ?? (m.repoId ? repoById.get(m.repoId)?.path : undefined))
          .filter((p): p is string => Boolean(p))
          .map((p) => normalizeRuntimePathForComparison(p))
      ),
    [members, repoById]
  )

  const availableRepos = useMemo(
    () =>
      repos.filter(
        (candidate) =>
          getRepoExecutionHostId(candidate) === repoHostId &&
          !linkedRepoIds.has(candidate.id) &&
          !linkedNormalizedPaths.has(normalizeRuntimePathForComparison(candidate.path))
      ),
    [repos, repoHostId, linkedRepoIds, linkedNormalizedPaths]
  )

  if (!project || !updateProject) {
    return null
  }

  const persistMembers = (nextMembers: ProjectMember[]): Promise<boolean> => {
    setSaving(true)
    setErrorText(null)
    return Promise.resolve(updateProject(project.id, { members: nextMembers })).then(
      (result) => {
        setSaving(false)
        if (result === false) {
          setErrorText(
            t('settings.project.members.saveFailed', 'Could not save project members. Try again.')
          )
          return false
        }
        return true
      },
      (error) => {
        setErrorText(error instanceof Error ? error.message : String(error))
        setSaving(false)
        return false
      }
    )
  }

  const addPickedMemberPath = async (pickedPath: string): Promise<void> => {
    if (!pickedPath || linkedNormalizedPaths.has(normalizeRuntimePathForComparison(pickedPath))) {
      return
    }
    setSaving(true)
    setErrorText(null)
    try {
      const probed = await probeProjectMemberPathOnHost(repoHostId, pickedPath)
      const normalizedProbedPath = normalizeRuntimePathForComparison(probed.path)
      if (linkedNormalizedPaths.has(normalizedProbedPath)) {
        setSaving(false)
        return
      }
      const matchingRepo = repos.find(
        (r) =>
          getRepoExecutionHostId(r) === repoHostId &&
          normalizeRuntimePathForComparison(r.path) === normalizedProbedPath
      )
      const resolvedRemote = matchingRepo?.gitRemoteIdentity ?? probed.gitRemoteIdentity
      const nextMember: ProjectMember = {
        id: `member_${Date.now()}`,
        displayName: matchingRepo?.displayName ?? probed.displayName,
        kind: probed.kind,
        ...(matchingRepo
          ? { repoId: matchingRepo.id }
          : { sourcePath: probed.path, sourceHostId: repoHostId }),
        ...(resolvedRemote ? { gitRemoteIdentity: resolvedRemote } : {})
      }
      const saved = await persistMembers([...members, nextMember])
      if (saved && probed.kind === 'git') {
        toast.info(
          t(
            'settings.project.members.upgradedToGit',
            'Detected a Git repository and added {{name}} as Git',
            { name: nextMember.displayName }
          )
        )
      }
    } catch (error: unknown) {
      setErrorText(
        readIpcErrorDetail(error) ?? (error instanceof Error ? error.message : String(error))
      )
      setSaving(false)
    }
  }

  const handleBrowseFromDisk = (): void => {
    setErrorText(null)
    if (remoteRuntimeEnvironmentId) {
      setRemotePickerOpen(true)
      return
    }
    void window.api.repos
      .pickFolder()
      .then((pickedPath) => (pickedPath ? addPickedMemberPath(pickedPath) : undefined))
      .catch((error: unknown) => {
        setErrorText(
          readIpcErrorDetail(error) ?? (error instanceof Error ? error.message : String(error))
        )
      })
  }

  const handleRefreshFolderRepositories = (): void => {
    setErrorText(null)
    setSaving(true)
    void scanProjectFolderReposOnHost(repoHostId, repo.path)
      .then(async (scan) => {
        const discovered = scan.repos.filter(
          (entry) => !linkedNormalizedPaths.has(normalizeRuntimePathForComparison(entry.path))
        )
        if (discovered.length === 0) {
          toast.info(
            t('settings.project.members.refreshNoneFound', 'No new repositories found in folder')
          )
          setSaving(false)
          return
        }
        const addedMembers: ProjectMember[] = []
        for (const entry of discovered) {
          const normalizedEntryPath = normalizeRuntimePathForComparison(entry.path)
          const matchingRepo = repos.find(
            (r) =>
              getRepoExecutionHostId(r) === repoHostId &&
              normalizeRuntimePathForComparison(r.path) === normalizedEntryPath
          )
          const probed = matchingRepo
            ? null
            : await probeProjectMemberPathOnHost(repoHostId, entry.path).catch(() => null)
          const resolvedRemote = matchingRepo?.gitRemoteIdentity ?? probed?.gitRemoteIdentity
          addedMembers.push({
            id: `member_${Date.now()}_${addedMembers.length}`,
            displayName: matchingRepo?.displayName ?? probed?.displayName ?? entry.displayName,
            kind: 'git',
            ...(matchingRepo
              ? { repoId: matchingRepo.id }
              : { sourcePath: probed?.path ?? entry.path, sourceHostId: repoHostId }),
            ...(resolvedRemote ? { gitRemoteIdentity: resolvedRemote } : {})
          })
        }
        const saved = await persistMembers([...members, ...addedMembers])
        if (saved) {
          toast.success(
            t('settings.project.members.refreshAdded', 'Added {{count}} repositories from folder', {
              count: addedMembers.length,
              defaultValue_one: 'Added {{count}} repository from folder'
            })
          )
        }
      })
      .catch((error: unknown) => {
        setErrorText(
          readIpcErrorDetail(error) ?? (error instanceof Error ? error.message : String(error))
        )
        setSaving(false)
      })
  }

  const handleLinkExistingRepo = (candidate: Repo): void => {
    const nextMember: ProjectMember = {
      id: `member_${candidate.id}`,
      displayName: candidate.displayName,
      kind: isFolderRepo(candidate) ? 'folder' : 'git',
      repoId: candidate.id,
      ...(candidate.gitRemoteIdentity ? { gitRemoteIdentity: candidate.gitRemoteIdentity } : {})
    }
    void persistMembers([...members, nextMember])
  }

  const handleRemoveMember = (memberId: string): void => {
    if (members.length <= 1) {
      return
    }
    void persistMembers(members.filter((member) => member.id !== memberId))
  }

  const sectionTitle = t('settings.project.members.title', 'Repositories & folders')
  const sectionDescription = t(
    'settings.project.members.description',
    'New workspaces include these members. Changes in linked folders are shared.'
  )

  return (
    <SearchableSetting
      title={sectionTitle}
      description={sectionDescription}
      keywords={searchKeywords(
        [
          { key: 'auto.components.settings.repository.search.6469de5368', fallback: 'project' },
          { key: 'settings.project.search.multiRepo', fallback: 'multi-repo' },
          { key: 'settings.project.search.members', fallback: 'members' },
          { key: 'settings.project.search.repositories', fallback: 'repositories' },
          { key: 'settings.project.search.folders', fallback: 'folders' }
        ],
        t
      )}
      forceVisible={forceVisible}
    >
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">{sectionTitle}</h3>
            <p className="text-xs text-muted-foreground">{sectionDescription}</p>
          </div>
          <ProjectMembersAddMenu
            repo={repo}
            canBrowseHost={canBrowseHost}
            isRemoteBrowse={remoteRuntimeEnvironmentId !== null}
            availableRepos={availableRepos}
            saving={saving}
            onBrowseFromDisk={handleBrowseFromDisk}
            onRefreshFolderRepositories={handleRefreshFolderRepositories}
            onLinkExistingRepo={handleLinkExistingRepo}
          />
        </div>

        <div
          className={cn(
            'space-y-2.5',
            // Past five members the cards scroll under the header; the cap shows about five and a half.
            members.length > SETTINGS_GROUP_SCROLL_ROW_LIMIT &&
              'max-h-[34rem] scrollbar-sleek scrollbar-sleek-persistent overflow-y-auto overscroll-contain'
          )}
        >
          {members.map((member) => {
            const linkedRepo = member.repoId ? repoById.get(member.repoId) : undefined
            const displayPath = member.sourcePath ?? linkedRepo?.path
            const remoteCanonicalKey =
              member.gitRemoteIdentity?.canonicalKey ??
              linkedRepo?.gitRemoteIdentity?.canonicalKey ??
              undefined
            const isAnchor = member.repoId === repo.id

            return (
              <ProjectMemberCard
                key={member.id}
                member={member}
                displayPath={displayPath}
                remoteCanonicalKey={remoteCanonicalKey}
                isAnchor={isAnchor}
                cannotRemove={isAnchor || members.length <= 1}
                saving={saving}
                onRemove={() => handleRemoveMember(member.id)}
                onUpdateDefaults={(updates) => {
                  const nextMembers = members.map((entry) =>
                    entry.id === member.id
                      ? {
                          ...entry,
                          ...(updates.defaultRemote
                            ? { defaultRemote: updates.defaultRemote }
                            : { defaultRemote: undefined }),
                          ...(updates.defaultBaseBranch
                            ? { defaultBaseBranch: updates.defaultBaseBranch }
                            : { defaultBaseBranch: undefined })
                        }
                      : entry
                  )
                  void persistMembers(nextMembers)
                }}
              />
            )
          })}
        </div>

        {errorText ? <p className="text-xs text-destructive">{errorText}</p> : null}
      </div>

      {remoteRuntimeEnvironmentId ? (
        <RemoteProjectMemberPickerDialog
          open={remotePickerOpen}
          runtimeEnvironmentId={remoteRuntimeEnvironmentId}
          initialPath={getRemoteMemberBrowserInitialPath(repo)}
          onOpenChange={setRemotePickerOpen}
          onSelect={(pickedPath) => {
            setRemotePickerOpen(false)
            void addPickedMemberPath(pickedPath)
          }}
        />
      ) : null}
    </SearchableSetting>
  )
}
