import {
  beginPendingTab,
  afterPendingTab,
  groupHasPendingOpen,
  isEntityOpenPending,
  isPendingTab
} from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import { createNonSecureContextUuid as createBrowserUuid } from '../../../../../../shared/identifiers/non-secure-context-uuid'
import {
  recordDraft,
  replaceRecordEntries
} from '../../../record-transitions/keyed-record-transitions'
import type { AppState } from '../../../types'
import { editorContentIsReferenced } from './workspace-editor-files'
import type { EditorSet } from '../types/editor-set-get'
import { hasUnsavedEditorView } from './editor-preview-protection'

const temporaryGroups = new WeakMap<object, string | null>()

export function createEditorSplitGroup(
  get: () => AppState,
  workspaceId: string,
  source: string
): string | undefined {
  const groupId = get().createEmptySplitGroup(workspaceId, source, 'right')
  const group = get().groupsByWorktree[workspaceId]?.find((entry) => entry.id === groupId)
  if (group) {
    temporaryGroups.set(group, source)
  }
  return groupId ?? undefined
}

export function trackTemporaryEditorGroup(
  get: () => AppState,
  workspaceId: string,
  groupId: string,
  root: boolean
) {
  const group = get().groupsByWorktree[workspaceId]?.find((entry) => entry.id === groupId)
  const previous = group && temporaryGroups.get(group)
  return (outcome: string | null) => {
    if (outcome || (!root && previous === undefined) || groupHasPendingOpen(workspaceId, groupId)) {
      return
    }
    const current = get()
    const active = current.activeGroupIdByWorktree[workspaceId]
    if (
      current.groupsByWorktree[workspaceId]?.some(
        (item) => item.id === groupId && !item.tabOrder.length
      ) &&
      current.closeEmptyGroup(workspaceId, groupId) &&
      active === groupId &&
      previous &&
      get().groupsByWorktree[workspaceId]?.some((item) => item.id === previous)
    ) {
      get().focusGroup(workspaceId, previous)
    }
  }
}

type PriorSelection = Pick<AppState, 'activeFileId' | 'activeTabType'> & {
  workspaceFileId: string | null
  workspaceTabType: AppState['activeTabType']
}
const tentative = new WeakMap<() => AppState, Map<string, PriorSelection>>()

function priorSelection(state: AppState, workspaceId: string): PriorSelection {
  return {
    activeFileId: state.activeFileId,
    activeTabType: state.activeTabType,
    workspaceFileId: state.activeFileIdByWorktree[workspaceId] ?? null,
    workspaceTabType: state.activeTabTypeByWorktree[workspaceId] ?? 'terminal'
  }
}

// Only unwind the optimistic editor projection. The layout owner never accepted this placement.
function rejectedPlacementPatch(
  state: AppState,
  workspaceId: string,
  entityId: string,
  before: PriorSelection,
  createdHere: boolean
): Partial<AppState> {
  if (state.getActiveTab?.(workspaceId)?.entityId === entityId) {
    return state
  }
  const file = createdHere && state.openFiles.find((entry) => entry.id === entityId)
  const discard =
    file && !editorContentIsReferenced(state, entityId) && !hasUnsavedEditorView(state, file)
  const restoreGlobal = state.activeFileId === entityId
  const restoreWorkspace = state.activeFileIdByWorktree[workspaceId] === entityId
  if (!discard && !restoreGlobal && !restoreWorkspace) {
    return state
  }
  const order = state.tabBarOrderByWorktree?.[workspaceId]
  const openFiles = discard ? state.openFiles.filter((entry) => entry !== file) : state.openFiles
  const tabBarOrderByWorktree =
    discard && order?.includes(entityId)
      ? replaceRecordEntries(state.tabBarOrderByWorktree, [
          [workspaceId, order.filter((id) => id !== entityId)]
        ])
      : state.tabBarOrderByWorktree
  const fileIds = recordDraft(state.activeFileIdByWorktree)
  const tabTypes = recordDraft(state.activeTabTypeByWorktree)
  if (restoreWorkspace) {
    fileIds.set(workspaceId, before.workspaceFileId)
    tabTypes.set(workspaceId, before.workspaceTabType)
  }
  const activeFileIdByWorktree = fileIds.finish()
  const activeTabTypeByWorktree = tabTypes.finish()
  return {
    ...(discard ? { openFiles, tabBarOrderByWorktree } : {}),
    ...(restoreGlobal
      ? { activeFileId: before.activeFileId, activeTabType: before.activeTabType }
      : {}),
    ...(restoreWorkspace ? { activeFileIdByWorktree, activeTabTypeByWorktree } : {})
  }
}

/** Protect the content before a reducer publishes it, until the synchronous or main-owned tab settles. */
export function editorPlacementIntent(get: () => AppState, workspaceId: string, set: EditorSet) {
  const initial = get()
  const created = tentative.get(get) ?? new Map<string, PriorSelection>()
  tentative.set(get, created)
  let settle: ((outcome: string | null) => void) | undefined
  let entityId = ''
  const requestId = createBrowserUuid()
  const onSettled = (outcome: string | null) => {
    if (outcome !== null) {
      created.delete(entityId)
      return
    }
    if (isEntityOpenPending(workspaceId, entityId)) {
      return
    }
    const provisional = created.get(entityId)
    const before = provisional ?? priorSelection(initial, workspaceId)
    created.delete(entityId)
    set((state) => rejectedPlacementPatch(state, workspaceId, entityId, before, !!provisional))
  }
  return {
    register(id: string) {
      entityId = id
      if (!settle) {
        if (!initial.openFiles.some((file) => file.id === id)) {
          created.set(id, priorSelection(initial, workspaceId))
        }
        settle = beginPendingTab(requestId, workspaceId, id, { kind: 'open' })
        afterPendingTab(requestId, onSettled)
      }
    },
    finish(open: (() => string) | null) {
      if (!isPendingTab(requestId)) {
        return
      }
      let tabId: string | null
      for (const group of get().groupsByWorktree[workspaceId] ?? []) {
        if (
          !group.tabOrder.length &&
          !initial.groupsByWorktree[workspaceId]?.some((entry) => entry.id === group.id)
        ) {
          temporaryGroups.set(group, initial.activeGroupIdByWorktree[workspaceId] ?? null)
        }
      }
      try {
        tabId = open?.() ?? null
      } catch (error) {
        settle?.(null)
        throw error
      }
      if (tabId === null) {
        settle?.(null)
      } else {
        afterPendingTab(tabId, (outcome) => settle?.(outcome))
      }
      return tabId
    }
  }
}
