import { WORKTREE_KEYED_UI_PREFERENCE_FIELDS } from '../../../../shared/multi-window/persisted-ui-field-scope'
import type { PersistedState } from '../../../../shared/orca-profiles/persisted-state-types'
import { getRepoIdFromWorktreeId } from '../../../../shared/worktree/id'
import { applyWorktreeKeyedUIPatch } from '../../applying-settings/worktree-keyed-ui-patch'

export function pruneDeregisteredRepoUiResidue(
  ui: PersistedState['ui'],
  orphanRepoIds: ReadonlySet<string>
): void {
  const isOrphanWorktree = (worktreeId: string): boolean =>
    orphanRepoIds.has(getRepoIdFromWorktreeId(worktreeId))
  if (ui.lastActiveRepoId && orphanRepoIds.has(ui.lastActiveRepoId)) {
    ui.lastActiveRepoId = null
  }
  if (ui.lastActiveWorktreeId && isOrphanWorktree(ui.lastActiveWorktreeId)) {
    ui.lastActiveWorktreeId = null
  }
  ui.filterRepoIds = ui.filterRepoIds?.filter((repoId) => !orphanRepoIds.has(repoId)) ?? []
  let nextUi = ui
  for (const field of WORKTREE_KEYED_UI_PREFERENCE_FIELDS) {
    const record = nextUi[field]
    if (!record) {
      continue
    }
    const removedWorktreeIds = Object.keys(record).filter(isOrphanWorktree)
    if (removedWorktreeIds.length === 0) {
      continue
    }
    nextUi = applyWorktreeKeyedUIPatch(nextUi, { field, delete: removedWorktreeIds })
  }
  if (nextUi !== ui) {
    ui.explorerDisplayRootByWorktree = nextUi.explorerDisplayRootByWorktree
    ui.showDotfilesByWorktree = nextUi.showDotfilesByWorktree
    ui.gitGraphFiltersByWorktree = nextUi.gitGraphFiltersByWorktree
    ui.notificationsMutedByWorktree = nextUi.notificationsMutedByWorktree
  }
}
