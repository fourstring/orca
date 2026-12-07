import {
  type WorkspaceKey,
  parseWorkspaceKey
} from '../../../shared/workspace/identity/workspace-scope'
import { WORKTREE_KEYED_UI_PREFERENCE_FIELDS } from '../../../shared/multi-window/persisted-ui-field-scope'
import { rebuildRepoBackedProjectState } from './profile-project-state-file'
import type { PersistedState } from '../../../shared/orca-profiles/persisted-state-types'
import {
  removeRepoFromHostWorkspaceSessions,
  removeRepoFromWorkspaceSession
} from './profile-project-session-state'
import { isRepoWorktreeId, ownerKeyBelongsToRepo } from './profile-project-worktree-identity'
import { applyWorktreeKeyedUIPatch } from '../../persistence/applying-settings/worktree-keyed-ui-patch'

function pruneRemovedRepoWorktreePreferences(
  ui: PersistedState['ui'],
  repoId: string
): PersistedState['ui'] {
  let nextUi = ui
  for (const field of WORKTREE_KEYED_UI_PREFERENCE_FIELDS) {
    const record = nextUi[field]
    if (!record) {
      continue
    }
    const removedWorktreeIds = Object.keys(record).filter((key) =>
      ownerKeyBelongsToRepo(key, repoId)
    )
    nextUi = applyWorktreeKeyedUIPatch(nextUi, { field, delete: removedWorktreeIds })
  }
  return nextUi
}

export function removeSourceRepo(state: PersistedState, repoId: string): PersistedState {
  const next: PersistedState = {
    ...state,
    repos: state.repos.filter((repo) => repo.id !== repoId),
    sparsePresetsByRepo: { ...state.sparsePresetsByRepo },
    retiredWorktreeNamesByRepo: { ...state.retiredWorktreeNamesByRepo },
    worktreeMeta: { ...state.worktreeMeta },
    worktreeLineageById: { ...state.worktreeLineageById },
    workspaceLineageByChildKey: { ...state.workspaceLineageByChildKey },
    workspaceSession: removeRepoFromWorkspaceSession(state.workspaceSession, repoId),
    workspaceSessionsByHostId: removeRepoFromHostWorkspaceSessions(
      state.workspaceSessionsByHostId,
      repoId
    ),
    ui: pruneRemovedRepoWorktreePreferences(
      {
        ...state.ui,
        lastActiveRepoId: state.ui.lastActiveRepoId === repoId ? null : state.ui.lastActiveRepoId,
        lastActiveWorktreeId:
          state.ui.lastActiveWorktreeId && isRepoWorktreeId(repoId, state.ui.lastActiveWorktreeId)
            ? null
            : state.ui.lastActiveWorktreeId,
        filterRepoIds: state.ui.filterRepoIds?.filter((id) => id !== repoId) ?? []
      },
      repoId
    )
  }
  delete next.sparsePresetsByRepo[repoId]
  delete next.retiredWorktreeNamesByRepo?.[repoId]
  removeRepoWorktreeMetadata(next, repoId)
  return rebuildRepoBackedProjectState(next)
}

function removeRepoWorktreeMetadata(state: PersistedState, repoId: string): void {
  for (const key of Object.keys(state.worktreeMeta)) {
    if (isRepoWorktreeId(repoId, key)) {
      delete state.worktreeMeta[key]
    }
  }
  for (const [key, lineage] of Object.entries(state.worktreeLineageById)) {
    if (isRepoWorktreeId(repoId, key) || isRepoWorktreeId(repoId, lineage.parentWorktreeId)) {
      delete state.worktreeLineageById[key]
    }
  }
  for (const [key, lineage] of Object.entries(state.workspaceLineageByChildKey)) {
    const child = parseWorkspaceKey(key)
    const parent = parseWorkspaceKey(lineage.parentWorkspaceKey)
    if (
      (child?.type === 'worktree' && isRepoWorktreeId(repoId, child.worktreeId)) ||
      (parent?.type === 'worktree' && isRepoWorktreeId(repoId, parent.worktreeId))
    ) {
      delete state.workspaceLineageByChildKey[key as WorkspaceKey]
    }
  }
}
