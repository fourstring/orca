import { visibleLayoutGroups } from '../client-views/workspace-layout-client-visibility'
import { EDITOR_KINDS } from '../editor-tabs/workspace-layout-workspace-move'
import type { CommandOf, LayoutContext } from '../workspace-layout-command-types'
import type { WorkspaceLayoutModel } from '../workspace-layout-model'
import { refuse, type Applied } from './workspace-layout-command-steps'
import { withNewGroup } from './workspace-layout-empty-group-commands'
import { closeTabs } from './workspace-layout-tab-commands'

/** Validate every pair against the original layout. The caller publishes only after all moves succeed. */
export function prepareEditorFolds(
  model: WorkspaceLayoutModel,
  command: CommandOf<'moveTabs'>,
  context: LayoutContext
): Applied {
  const { workspace, editorFolds, moves, split, toGroupId } = command
  if (!editorFolds?.length || (split && (!moves.length || split.direction !== 'right'))) {
    return refuse('invalid_params')
  }
  const current = model.workspaces[workspace]!
  const visible = context.visibility
  const groups = visible ? visibleLayoutGroups(current, visible) : current.groups
  if (!groups.some((group) => group.id === (split?.besideGroupId ?? toGroupId))) {
    return refuse('group_not_found')
  }
  const groupOf = new Map<string, string>()
  for (const group of groups) {
    for (const id of group.tabOrder) {
      groupOf.set(id, group.id)
    }
  }
  const tabs = new Map(current.tabs.map((tab) => [tab.id, tab]))
  const moving = new Set(moves.map((move) => move.tabId))
  const closing = new Set(editorFolds.map((fold) => fold.tabId))
  if (moving.size !== moves.length || closing.size !== editorFolds.length) {
    return refuse('invalid_params')
  }
  for (const id of moving) {
    const tab = tabs.get(id)
    if (!tab || !groupOf.has(id) || (visible && !visible.tab(tab))) {
      return refuse('tab_not_found')
    }
    if (closing.has(id) || groupOf.get(id) === toGroupId) {
      return refuse('group_set_changed')
    }
  }
  for (const { tabId, fromGroupId, survivorTabId, survivorGroupId } of editorFolds) {
    const tab = tabs.get(tabId)
    const survivor = tabs.get(survivorTabId)
    if (!tab || !survivor || (visible && (!visible.tab(tab) || !visible.tab(survivor)))) {
      return refuse('tab_not_found')
    }
    if (
      groupOf.get(tabId) !== fromGroupId ||
      groupOf.get(survivorTabId) !== survivorGroupId ||
      fromGroupId === toGroupId ||
      fromGroupId === survivorGroupId ||
      closing.has(survivorTabId) ||
      (survivorGroupId !== toGroupId && !moving.has(survivorTabId)) ||
      !EDITOR_KINDS.has(tab.kind) ||
      tab.kind !== survivor.kind ||
      tab.entityId !== survivor.entityId
    ) {
      return refuse('group_set_changed')
    }
  }
  let candidate = model
  if (split) {
    const placed = withNewGroup(model, workspace, toGroupId, split)
    if (!placed.ok) {
      return placed
    }
    candidate = placed.model
  }
  const tabIds = [...closing]
  const closed = closeTabs(candidate, { type: 'closeTabs', workspace, tabIds }, context)
  if (!closed.ok) {
    return closed
  }
  if (closed.result.refused?.length || closed.result.closed?.length !== closing.size) {
    return refuse('group_set_changed')
  }
  return closed
}
