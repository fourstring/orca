import { EDITOR_KINDS } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-workspace-move'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import { moveSteps, type GroupLayoutCommand } from './window-group-commit'

type GroupMove = Extract<GroupLayoutCommand, { type: 'moveTabs' }>

/** Keep the target's own view first, then the first incoming view of each file and kind. */
export function planGroupMove(
  layout: WorkspaceLayout,
  toGroupId: string,
  tabIds: readonly string[],
  besideGroupId?: string
): GroupMove | null {
  const target = layout.groups.find((group) => group.id === toGroupId)
  if (!target && !besideGroupId) {
    return null
  }
  const groups = new Map<string, string>()
  for (const group of layout.groups) {
    for (const id of group.tabOrder) {
      groups.set(id, group.id)
    }
  }
  const tabs = new Map(layout.tabs.map((tab) => [tab.id, tab]))
  const survivors = new Map<string, { survivorTabId: string; survivorGroupId: string }>()
  const moving: string[] = []
  const editorFolds: NonNullable<GroupMove['editorFolds']> = []
  for (const tabId of new Set([...(target?.tabOrder ?? []), ...tabIds])) {
    const tab = tabs.get(tabId)
    const fromGroupId = groups.get(tabId)
    if (!tab || !fromGroupId) {
      return null
    }
    if (EDITOR_KINDS.has(tab.kind)) {
      const key = `${tab.kind}\0${tab.entityId}`
      const survivor = survivors.get(key)
      if (survivor && fromGroupId !== toGroupId) {
        editorFolds.push({ tabId, fromGroupId, ...survivor })
        continue
      }
      survivors.set(key, { survivorTabId: tabId, survivorGroupId: fromGroupId })
    }
    if (fromGroupId !== toGroupId) {
      moving.push(tabId)
    }
  }
  return {
    type: 'moveTabs',
    workspace: layout.worktreeId,
    toGroupId,
    moves: moveSteps(moving),
    ...(editorFolds.length ? { editorFolds } : {}),
    ...(editorFolds.length && besideGroupId ? { split: { besideGroupId, direction: 'right' } } : {})
  }
}
