import type { WorkspaceIdentity } from '../../../../../shared/window-ownership/window-claim-types'
import type { TabViewStateHandoffEntryV1 } from '../../../../../shared/window-ownership/tab-view-state-handoff'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { changedRecordKeys } from '@/store/keyed-subscriptions/keyed-entity-store'
import { openFileIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import {
  buildDiffViewStyleRefForFile,
  readDiffViewStyle,
  setDiffViewStyle
} from '../diff/view-preferences/diff-view-style'
import {
  buildTabViewModeRefForFile,
  readTabViewModeOverride,
  setTabViewModeOverride
} from './tab-view-mode-overrides'
import {
  buildTabViewContentKey,
  isNonTargetHandoffFile,
  resolveDiffStyleKindForHandoff,
  resolveTabDisplayForFile
} from './tab-view-state-content-key'

export type HandoffMetaSlot = {
  readonly entry: TabViewStateHandoffEntryV1
  styleApplied: boolean
  modeApplied: boolean
}

export function applyViewStateMetadataToTargetTab(params: {
  readonly slot: HandoffMetaSlot
  readonly display: WorkspaceIdentity
  readonly tabId: string
  readonly file: OpenFile
  readonly tab: Pick<Tab, 'worktreeId' | 'executionHostId'> | null
  readonly onMismatch: () => void
}): boolean {
  const { slot, display, tabId, file, tab, onMismatch } = params
  const expectedContentKey = buildTabViewContentKey(file)
  if (!expectedContentKey || expectedContentKey !== slot.entry.ref.contentKey) {
    onMismatch()
    return false
  }
  if (!slot.modeApplied && slot.entry.mode) {
    slot.modeApplied = true
    const modeRef = buildTabViewModeRefForFile(file, tabId, display)
    if (modeRef && !readTabViewModeOverride(modeRef)) {
      const mode = slot.entry.mode
      if (file.mode === 'edit' && mode === 'edit') {
        setTabViewModeOverride(modeRef, { editorViewMode: 'edit' })
      } else if (file.mode === 'edit' && mode === 'changes') {
        setTabViewModeOverride(modeRef, { editorViewMode: 'changes' })
      } else if (file.mode === 'edit' && mode === 'markdown-rich') {
        setTabViewModeOverride(modeRef, { editorViewMode: 'edit', markdownViewMode: 'rich' })
      } else if (file.mode === 'edit' && mode === 'markdown-source') {
        setTabViewModeOverride(modeRef, { editorViewMode: 'edit', markdownViewMode: 'source' })
      } else if (file.mode === 'edit' && mode === 'markdown-preview') {
        setTabViewModeOverride(modeRef, { editorViewMode: 'edit', markdownViewMode: 'preview' })
      } else if (file.mode === 'diff' && mode === 'markdown-preview') {
        setTabViewModeOverride(modeRef, { markdownViewMode: 'preview' })
      }
    }
  }
  if (!slot.styleApplied && slot.entry.diffStyle) {
    slot.styleApplied = true
    const styleKind = resolveDiffStyleKindForHandoff(file, slot.entry.mode)
    if (styleKind) {
      const styleRef = buildDiffViewStyleRefForFile(file, tabId, { tab, display, kind: styleKind })
      if (styleRef && readDiffViewStyle(styleRef) === undefined) {
        setDiffViewStyle(styleRef, slot.entry.diffStyle)
      }
    }
  }
  return true
}

export function findOpenTargetTabAndFile(
  state: Pick<AppState, 'openFiles' | 'unifiedTabsByWorktree'>,
  display: WorkspaceIdentity,
  tabId: string
): { readonly tab: Tab; readonly file: OpenFile } | null {
  const filesById = openFileIndex(state.openFiles)
  for (const tabs of Object.values(state.unifiedTabsByWorktree)) {
    for (const tab of tabs) {
      if (tab.id !== tabId) {
        continue
      }
      const file = filesById.get(tab.entityId)
      if (file && resolveTabDisplayForFile(state, file, tab.id, tab) === display) {
        return { tab, file }
      }
    }
  }
  return null
}

export function settleRemoteViewStateHandoff(
  transferId: string,
  seq: number,
  display: WorkspaceIdentity,
  tabId: string,
  outcome: 'consumed' | 'discarded'
): void {
  if (typeof window === 'undefined') {
    return
  }
  try {
    void window.api?.ownership
      ?.settleViewStateHandoff?.({ transferId, seq, display, tabId, outcome })
      ?.catch(() => {})
  } catch {
    // Ignore settlement errors when window is closing or ownership API unavailable.
  }
}

export function collectClosedTabIds(
  beforeTabs: AppState['unifiedTabsByWorktree'],
  afterTabs: AppState['unifiedTabsByWorktree']
): Set<string> {
  const closed = new Set<string>()
  if (beforeTabs === afterTabs) {
    return closed
  }
  const stillPresent = new Set<string>()
  for (const tabs of Object.values(afterTabs)) {
    for (const tab of tabs) {
      stillPresent.add(tab.id)
    }
  }
  for (const wsKey of changedRecordKeys(beforeTabs, afterTabs)) {
    for (const tab of beforeTabs[wsKey] ?? []) {
      if (!stillPresent.has(tab.id)) {
        closed.add(tab.id)
      }
    }
  }
  return closed
}

export type SettleableHandoffSlot = {
  readonly transferId: string
  readonly seq: number
  readonly entry: TabViewStateHandoffEntryV1
  readonly receivedAt: number
  remoteSettled: boolean
}

export function settleSlotRemoteOnce(
  slot: SettleableHandoffSlot,
  outcome: 'consumed' | 'discarded'
): void {
  if (slot.remoteSettled) {
    return
  }
  slot.remoteSettled = true
  settleRemoteViewStateHandoff(
    slot.transferId,
    slot.seq,
    slot.entry.ref.display,
    slot.entry.ref.tabId,
    outcome
  )
}

export function pruneExpiredPendingSlots<T extends { readonly status: string }>(
  pendingByKey: Map<string, T>,
  isReady: (slot: T) => slot is T & SettleableHandoffSlot,
  now: number,
  ttlMs: number
): void {
  for (const [key, slot] of pendingByKey) {
    if (isReady(slot) && now - slot.receivedAt > ttlMs) {
      pendingByKey.delete(key)
      settleSlotRemoteOnce(slot, 'discarded')
    }
  }
}

export function discardClosedHandoffSlots<
  TMatched extends SettleableHandoffSlot,
  TPending extends { readonly status: string }
>(params: {
  readonly beforeTabs: AppState['unifiedTabsByWorktree']
  readonly afterTabs: AppState['unifiedTabsByWorktree']
  readonly arrivals: Map<string, { readonly tabId: string }>
  readonly matchedByKey: Map<string, TMatched>
  readonly pendingByKey: Map<string, TPending>
  readonly isReady: (slot: TPending) => slot is TPending & SettleableHandoffSlot
  readonly clearPending: (key: string) => void
}): void {
  const { beforeTabs, afterTabs, matchedByKey, pendingByKey, isReady, clearPending } = params
  if (
    beforeTabs === afterTabs ||
    (pendingByKey.size === 0 && matchedByKey.size === 0 && params.arrivals.size === 0)
  ) {
    return
  }
  const closed = collectClosedTabIds(beforeTabs, afterTabs)
  if (closed.size === 0) {
    return
  }
  for (const [key, arrival] of params.arrivals) {
    if (closed.has(arrival.tabId)) {
      params.arrivals.delete(key)
      clearPending(key)
    }
  }
  for (const [key, slot] of matchedByKey) {
    if (closed.has(slot.entry.ref.tabId)) {
      matchedByKey.delete(key)
    }
  }
  for (const [key, slot] of pendingByKey) {
    if (isReady(slot) && closed.has(slot.entry.ref.tabId)) {
      clearPending(key)
      settleSlotRemoteOnce(slot, 'discarded')
    }
  }
}

export type AddedFramedTabCandidate = {
  readonly display: WorkspaceIdentity
  readonly tab: Tab
  readonly file: OpenFile
}

export function collectAddedFramedEditorTabs(
  beforeState: Pick<AppState, 'unifiedTabsByWorktree'>,
  afterState: Pick<AppState, 'openFiles' | 'unifiedTabsByWorktree'>,
  builtKeys: readonly string[]
): AddedFramedTabCandidate[] {
  const filesById = openFileIndex(afterState.openFiles)
  const added: AddedFramedTabCandidate[] = []
  for (const wsKey of builtKeys) {
    const beforeIds = new Set((beforeState.unifiedTabsByWorktree[wsKey] ?? []).map((t) => t.id))
    for (const tab of afterState.unifiedTabsByWorktree[wsKey] ?? []) {
      if (beforeIds.has(tab.id) || (tab.contentType !== 'editor' && tab.contentType !== 'diff')) {
        continue
      }
      const file = filesById.get(tab.entityId)
      if (!file || isNonTargetHandoffFile(file)) {
        continue
      }
      added.push({ display: resolveTabDisplayForFile(afterState, file, tab.id, tab), tab, file })
    }
  }
  return added
}

export function promoteMatchedHandoffSlot<
  TSlot extends SettleableHandoffSlot & HandoffMetaSlot & { matched: boolean }
>(params: {
  readonly key: string
  readonly slot: TSlot
  readonly display: WorkspaceIdentity
  readonly tabId: string
  readonly file: OpenFile
  readonly tab: Pick<Tab, 'worktreeId' | 'executionHostId'> | null
  readonly matchedByKey: Map<string, TSlot>
  readonly clearPending: (key: string) => void
  readonly onMismatch: () => void
}): void {
  const { key, slot, display, tabId, file, tab, matchedByKey, clearPending, onMismatch } = params
  if (!applyViewStateMetadataToTargetTab({ slot, display, tabId, file, tab, onMismatch })) {
    return
  }
  clearPending(key)
  slot.matched = true
  matchedByKey.set(key, slot)
  settleSlotRemoteOnce(slot, 'consumed')
}
