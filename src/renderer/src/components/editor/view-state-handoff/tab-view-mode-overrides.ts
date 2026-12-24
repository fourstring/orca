import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../shared/window-ownership/window-claim-types'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../../../shared/worktree/host-qualified-identity'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { changedRecordKeys } from '@/store/keyed-subscriptions/keyed-entity-store'
import {
  editorPlacementIndex,
  openFileIndex
} from '@/store/slices/editor/tabs/workspace-editor-files'
import type { MarkdownViewMode, OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { useAppStoreEntry, useAppStoreKeyWhen } from '@/store/use-app-store-keys'
import { buildTabViewContentKey, resolveTabDisplayForFile } from './tab-view-state-content-key'

export type TabViewModeOverride = {
  readonly editorViewMode?: 'edit' | 'changes'
  readonly markdownViewMode?: MarkdownViewMode
}

export type TabViewModeRef = {
  readonly display: WorkspaceIdentity
  readonly tabId: string
  readonly entityId: string
  readonly contentKey: string
}

type OverrideRecord = {
  readonly ref: TabViewModeRef
  readonly override: TabViewModeOverride
}

const records = new Map<string, OverrideRecord>()
const listenersByKey = new Map<string, Set<() => void>>()
const noopUnsub = (): void => {}
const serverSnapshot = (): TabViewModeOverride | undefined => undefined

const storageKey = (ref: Pick<TabViewModeRef, 'display' | 'tabId'>): string =>
  JSON.stringify([ref.display, ref.tabId])

const matchesRef = (a: TabViewModeRef, b: TabViewModeRef): boolean =>
  a.display === b.display &&
  a.tabId === b.tabId &&
  a.entityId === b.entityId &&
  a.contentKey === b.contentKey

function notifyKey(key: string): void {
  const listeners = listenersByKey.get(key)
  if (listeners) {
    Array.from(listeners).forEach((listener) => listener())
  }
}

function subscribeKey(key: string, listener: () => void): () => void {
  const listeners = listenersByKey.get(key) ?? new Set<() => void>()
  listenersByKey.set(key, listeners)
  listeners.add(listener)
  return () => {
    const current = listenersByKey.get(key)
    current?.delete(listener)
    if (current?.size === 0) {
      listenersByKey.delete(key)
    }
  }
}

export function buildTabViewModeRefForFile(
  file: OpenFile,
  viewStateScopeId: string | null | undefined,
  display?: WorkspaceIdentity
): TabViewModeRef | null {
  const contentKey = buildTabViewContentKey(file)
  const tabId = viewStateScopeId ?? file.id
  if (!contentKey || !tabId) {
    return null
  }
  return {
    display: display ?? workspaceIdentityOf(getOpenFileExecutionHostId(file), file.worktreeId),
    tabId,
    entityId: file.id,
    contentKey
  }
}

export function readTabViewModeOverride(ref: TabViewModeRef): TabViewModeOverride | undefined {
  const record = records.get(storageKey(ref))
  return record && matchesRef(record.ref, ref) ? record.override : undefined
}

export function setTabViewModeOverride(ref: TabViewModeRef, patch: TabViewModeOverride): void {
  const key = storageKey(ref)
  const previous = records.get(key)
  const merged: TabViewModeOverride = {
    ...(previous && matchesRef(previous.ref, ref) ? previous.override : {}),
    ...patch
  }
  if (merged.editorViewMode === undefined && merged.markdownViewMode === undefined) {
    if (previous && matchesRef(previous.ref, ref)) {
      records.delete(key)
      notifyKey(key)
    }
    return
  }
  if (
    previous &&
    matchesRef(previous.ref, ref) &&
    previous.override.editorViewMode === merged.editorViewMode &&
    previous.override.markdownViewMode === merged.markdownViewMode
  ) {
    return
  }
  records.set(key, { ref: { ...ref }, override: merged })
  notifyKey(key)
}

export function clearTabViewModeOverride(ref: TabViewModeRef): void {
  const key = storageKey(ref)
  const existing = records.get(key)
  if (!existing || !matchesRef(existing.ref, ref)) {
    return
  }
  records.delete(key)
  notifyKey(key)
}

export function clearTabViewModeOverrideForFile(
  state: Pick<AppState, 'unifiedTabsByWorktree'>,
  file: OpenFile,
  viewStateScopeId: string | null | undefined
): void {
  const display = resolveTabDisplayForFile(state, file, viewStateScopeId)
  const ref = buildTabViewModeRefForFile(file, viewStateScopeId, display)
  if (ref) {
    clearTabViewModeOverride(ref)
  }
}

export function resetTabViewModeOverrides(): void {
  const keys = Array.from(records.keys())
  records.clear()
  keys.forEach(notifyKey)
}

function findDisplayInBucket(
  tabs: readonly Tab[] | undefined,
  worktreeId: string | null,
  tabId: string | null,
  fileId: string | null,
  expectedHost: ExecutionHostId | null
): WorkspaceIdentity | null {
  if (!tabs || !worktreeId || !tabId || !fileId || !expectedHost) {
    return null
  }
  const tab =
    tabs.find(
      (entry) =>
        entry.id === tabId &&
        entry.entityId === fileId &&
        (entry.executionHostId === undefined || entry.executionHostId === expectedHost)
    ) ?? tabs.find((entry) => entry.id === tabId && entry.entityId === fileId)
  return tab ? workspaceIdentityOf(tab.executionHostId ?? expectedHost, worktreeId) : null
}

/** Subscribes narrowly to per-tab mode overrides restored via handoff without mutating sibling split views. */
export function useTabViewModeOverride(
  file: OpenFile | null,
  viewStateScopeId: string | null | undefined
): TabViewModeOverride | undefined {
  const active = Boolean(file && (file.mode === 'edit' || file.mode === 'diff'))
  const fileId = active && file ? file.id : null
  const fileWorktreeId = active && file ? file.worktreeId : null
  const tabId = active ? (viewStateScopeId ?? fileId) : null
  const expectedHost = active && file ? getOpenFileExecutionHostId(file) : null
  const ownBucketDisplay = useAppStoreEntry('unifiedTabsByWorktree', fileWorktreeId, (tabs) =>
    findDisplayInBucket(tabs, fileWorktreeId, tabId, fileId, expectedHost)
  )
  const crossWorkspaceDisplay = useAppStoreKeyWhen(
    active && ownBucketDisplay === null,
    'unifiedTabsByWorktree',
    (unifiedTabsByWorktree) => {
      if (!tabId || !fileId || !expectedHost) {
        return null
      }
      const tab = editorPlacementIndex(unifiedTabsByWorktree).tabById.get(tabId)
      if (!tab || tab.entityId !== fileId) {
        return null
      }
      return workspaceIdentityOf(tab.executionHostId ?? expectedHost, tab.worktreeId)
    },
    null
  )
  const ref = useMemo(() => {
    if (!file || !active || !expectedHost) {
      return null
    }
    return buildTabViewModeRefForFile(
      file,
      viewStateScopeId,
      ownBucketDisplay ??
        crossWorkspaceDisplay ??
        workspaceIdentityOf(expectedHost, file.worktreeId)
    )
  }, [active, crossWorkspaceDisplay, expectedHost, file, ownBucketDisplay, viewStateScopeId])

  const key = ref ? storageKey(ref) : null
  const subscribe = useCallback(
    (onStoreChange: () => void) => (key === null ? noopUnsub : subscribeKey(key, onStoreChange)),
    [key]
  )
  const getSnapshot = useCallback(() => (ref ? readTabViewModeOverride(ref) : undefined), [ref])
  return useSyncExternalStore(subscribe, getSnapshot, serverSnapshot)
}

export function reconcileTabViewModeOverrides(
  beforeTabs: AppState['unifiedTabsByWorktree'],
  afterTabs: AppState['unifiedTabsByWorktree'],
  beforeOpenFiles: readonly OpenFile[] | undefined,
  afterOpenFiles: readonly OpenFile[]
): void {
  const tabsChanged = beforeTabs !== afterTabs
  const filesChanged = beforeOpenFiles !== undefined && beforeOpenFiles !== afterOpenFiles
  if (records.size === 0 || (!tabsChanged && !filesChanged)) {
    return
  }
  const changedWorktrees = tabsChanged ? new Set(changedRecordKeys(beforeTabs, afterTabs)) : null
  const afterById = openFileIndex(afterOpenFiles)
  const toDelete: string[] = []
  const toRekey: [string, string, OverrideRecord][] = []

  for (const [key, record] of records) {
    const { ref } = record
    const liveFile = afterById.get(ref.entityId)
    if (!liveFile || buildTabViewContentKey(liveFile) !== ref.contentKey) {
      toDelete.push(key)
      continue
    }
    const displayWt = getWorktreeIdFromHostIdentity(ref.display)
    const displayHost = getExecutionHostIdFromWorktreeHostIdentity(ref.display)
    const matchesTab = (tab: Tab): boolean =>
      tab.id === ref.tabId &&
      tab.entityId === ref.entityId &&
      (tab.executionHostId === undefined || tab.executionHostId === displayHost)
    if (tabsChanged && changedWorktrees?.has(displayWt)) {
      const hadBefore = beforeTabs[displayWt]?.some(matchesTab) ?? false
      const hasAfter = afterTabs[displayWt]?.some(matchesTab) ?? false
      if (!hadBefore || hasAfter) {
        continue
      }
      let movedTab: Tab | undefined
      for (const wt of changedWorktrees) {
        if (wt !== displayWt && !movedTab) {
          movedTab = afterTabs[wt]?.find(matchesTab)
        }
      }
      if (movedTab && displayHost !== undefined) {
        const nextRef: TabViewModeRef = {
          ...ref,
          display: workspaceIdentityOf(movedTab.executionHostId ?? displayHost, movedTab.worktreeId)
        }
        toRekey.push([key, storageKey(nextRef), { ref: nextRef, override: record.override }])
      } else {
        toDelete.push(key)
      }
    }
  }

  const changedKeys = new Set<string>(toDelete)
  for (const key of toDelete) {
    records.delete(key)
  }
  for (const [oldKey] of toRekey) {
    records.delete(oldKey)
    changedKeys.add(oldKey)
  }
  for (const [, nextKey, record] of toRekey) {
    records.set(nextKey, record)
    changedKeys.add(nextKey)
  }
  Array.from(changedKeys).forEach(notifyKey)
}
