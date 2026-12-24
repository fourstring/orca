import {
  beginPendingTab,
  afterPendingTab,
  groupHasPendingOpen,
  isEntityOpenPending,
  isPendingTab
} from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import { createNonSecureContextUuid as createBrowserUuid } from '../../../../../../shared/identifiers/non-secure-context-uuid'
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
    const before = provisional ?? {
      activeFileId: initial.activeFileId,
      activeTabType: initial.activeTabType,
      workspaceFileId: initial.activeFileIdByWorktree[workspaceId] ?? null,
      workspaceTabType: initial.activeTabTypeByWorktree[workspaceId] ?? 'terminal'
    }
    created.delete(entityId)
    set((state) => {
      const file = state.openFiles.find((entry) => entry.id === entityId)
      if (state.getActiveTab?.(workspaceId)?.entityId === entityId) {
        return state
      }
      const discard =
        provisional &&
        file &&
        !editorContentIsReferenced(state, entityId) &&
        !hasUnsavedEditorView(state, file)
      const order = state.tabBarOrderByWorktree?.[workspaceId]
      return {
        ...(discard ? { openFiles: state.openFiles.filter((entry) => entry !== file) } : {}),
        ...(discard && order?.includes(entityId)
          ? {
              tabBarOrderByWorktree: {
                ...state.tabBarOrderByWorktree,
                [workspaceId]: order.filter((id) => id !== entityId)
              }
            }
          : {}),
        ...(state.activeFileId === entityId
          ? { activeFileId: before.activeFileId, activeTabType: before.activeTabType }
          : {}),
        ...(state.activeFileIdByWorktree[workspaceId] === entityId
          ? {
              activeFileIdByWorktree: {
                ...state.activeFileIdByWorktree,
                [workspaceId]: before.workspaceFileId
              },
              activeTabTypeByWorktree: {
                ...state.activeTabTypeByWorktree,
                [workspaceId]: before.workspaceTabType
              }
            }
          : {})
      }
    })
  }
  return {
    register(id: string) {
      entityId = id
      if (!settle) {
        if (!initial.openFiles.some((file) => file.id === id)) {
          created.set(id, {
            activeFileId: initial.activeFileId,
            activeTabType: initial.activeTabType,
            workspaceFileId: initial.activeFileIdByWorktree[workspaceId] ?? null,
            workspaceTabType: initial.activeTabTypeByWorktree[workspaceId] ?? 'terminal'
          })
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
