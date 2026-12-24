import {
  MAIN_WINDOW_KEY,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { ownerOfGroup } from '../../../shared/window-ownership/window-group-claims'
import type {
  PendingViewStateQueryTab,
  TabViewStateHandoffEntryV1,
  TabViewStateHandoffV1,
  TabViewStateSettlement,
  TabViewStateSnapshotV1
} from '../../../shared/window-ownership/tab-view-state-handoff'
import type { WorkspaceOwnerChange } from '../../../shared/window-ownership/window-owner-resolution'
import type {
  LayoutTab,
  WorkspaceLayout
} from '../../../shared/workspace-layout/workspace-layout-model'
import type { AuthoritativeRemoteLayoutSource } from './window-draft-handoff-uncertain'
import { groupOfTab, ownerOfTab, ownershipLevelsOf, shareOf } from './window-group-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'

export type PendingViewStateEntry = {
  readonly transferId: string
  readonly seq: number
  readonly fromDoc: string
  readonly toDoc: string
  readonly snapshot: TabViewStateSnapshotV1
  readonly expiresAt: number
}

export type ResolvedViewStateDestination =
  | { readonly kind: 'stay' }
  | { readonly kind: 'drop' }
  | { readonly kind: 'move'; readonly targetWindowKey: string }

export const viewStateEntryKey = (display: WorkspaceIdentity, tabId: string): string =>
  `${display}\0${tabId}`

export function windowDocTokenFromPorts(ports: WindowOwnershipPorts, windowKey: string): string {
  return (
    ports.windows.getDocumentGeneration?.(windowKey) ??
    `${ports.windows.getRendererId?.(windowKey) ?? 0}:0`
  )
}

export function isTargetLive(
  state: WindowOwnershipState,
  ports: WindowOwnershipPorts,
  windowKey: string
): boolean {
  if (state.closingWindows.has(windowKey)) {
    return false
  }
  return windowKey === MAIN_WINDOW_KEY || ports.windows.isLive(windowKey)
}

export function isCompatibleLayoutTab(tab: LayoutTab, snapshot: TabViewStateSnapshotV1): boolean {
  const { kind } = snapshot.ref
  if (kind === 'diff' || kind === 'combined-diff') {
    return tab.kind === 'diff'
  }
  if (kind === 'markdown-preview') {
    return tab.kind === 'editor' || tab.kind === 'diff'
  }
  return tab.kind === 'editor'
}

export function resolvePostCommitViewDestination(params: {
  readonly snapshot: TabViewStateSnapshotV1
  readonly sourceWindowKey: string
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
  readonly applicableChanges: readonly WorkspaceOwnerChange[]
}): ResolvedViewStateDestination {
  const { snapshot, sourceWindowKey, state, ports, applicableChanges } = params
  const ws = snapshot.ref.display
  const layout = state.readWorkspace(ws)
  if (!layout) {
    const change = applicableChanges.find(
      (candidate) => candidate.workspace === ws && candidate.fromWindowKey === sourceWindowKey
    )
    if (!change) {
      return { kind: 'stay' }
    }
    if (change.toWindowKey === sourceWindowKey || !isTargetLive(state, ports, change.toWindowKey)) {
      return { kind: 'drop' }
    }
    return { kind: 'move', targetWindowKey: change.toWindowKey }
  }
  const tab = layout.tabs.find((candidate) => candidate.id === snapshot.ref.tabId)
  if (!tab || !isCompatibleLayoutTab(tab, snapshot)) {
    return { kind: 'drop' }
  }
  const groupId = groupOfTab(layout, tab.id)
  if (!groupId) {
    return { kind: 'drop' }
  }
  const targetWindowKey = ownerOfTab(state, () => layout, ws, tab.id)
  if (targetWindowKey === sourceWindowKey) {
    return { kind: 'stay' }
  }
  if (!isTargetLive(state, ports, targetWindowKey)) {
    return { kind: 'drop' }
  }
  const share = shareOf(state, () => layout, targetWindowKey, ws)
  const visible = share.kind === 'all' || (share.kind === 'groups' && share.groupIds.has(groupId))
  return visible ? { kind: 'move', targetWindowKey } : { kind: 'drop' }
}

/** Capture pre-write departing tabIds for a workspace transfer, excluding groups held by other windows. */
export function capturePreWriteWorkspaceTabScope(
  state: WindowOwnershipState,
  sourceWindowKey: string,
  workspaces: readonly WorkspaceIdentity[]
): Map<WorkspaceIdentity, ReadonlySet<string> | null> {
  const result = new Map<WorkspaceIdentity, ReadonlySet<string> | null>()
  const levels = ownershipLevelsOf(state)
  for (const ws of workspaces) {
    const layout: WorkspaceLayout | undefined = state.readWorkspace(ws)
    if (!layout) {
      result.set(ws, null)
      continue
    }
    const departing = new Set<string>()
    for (const group of layout.groups) {
      if (ownerOfGroup(levels, ws, group.id) === sourceWindowKey) {
        for (const tabId of group.tabOrder) {
          departing.add(tabId)
        }
      }
    }
    result.set(ws, departing)
  }
  return result
}

export function buildViewStateHandoffEnvelopes(
  entries: readonly PendingViewStateEntry[]
): TabViewStateHandoffV1[] {
  const byGroup = new Map<string, PendingViewStateEntry[]>()
  for (const entry of entries) {
    const groupKey = `${entry.transferId}\0${entry.fromDoc}\0${entry.toDoc}`
    let list = byGroup.get(groupKey)
    if (!list) {
      list = []
      byGroup.set(groupKey, list)
    }
    list.push(entry)
  }
  const out: TabViewStateHandoffV1[] = []
  for (const list of byGroup.values()) {
    list.sort((a, b) => a.seq - b.seq)
    const first = list[0]!
    const last = list.at(-1)!
    const workspaces: WorkspaceIdentity[] = []
    const handoffEntries: TabViewStateHandoffEntryV1[] = []
    for (const item of list) {
      if (!workspaces.includes(item.snapshot.ref.display)) {
        workspaces.push(item.snapshot.ref.display)
      }
      handoffEntries.push({ ...item.snapshot, handoffSeq: item.seq })
    }
    out.push({
      v: 1,
      transferId: first.transferId,
      seq: last.seq,
      fromDoc: first.fromDoc,
      toDoc: first.toDoc,
      workspaces,
      entries: handoffEntries
    })
  }
  out.sort((a, b) => a.seq - b.seq)
  return out
}

export const MAX_PENDING_PER_WINDOW = 128
export const MAX_PENDING_GLOBAL = 512

export function storePendingViewStateEntry(
  pendingByTarget: Map<string, Map<string, PendingViewStateEntry>>,
  targetWindowKey: string,
  entry: PendingViewStateEntry
): void {
  let entriesMap = pendingByTarget.get(targetWindowKey)
  if (!entriesMap) {
    entriesMap = new Map()
    pendingByTarget.set(targetWindowKey, entriesMap)
  }
  const key = viewStateEntryKey(entry.snapshot.ref.display, entry.snapshot.ref.tabId)
  const existing = entriesMap.get(key)
  if (existing && existing.seq >= entry.seq) {
    return
  }
  entriesMap.delete(key)
  entriesMap.set(key, entry)
  while (entriesMap.size > MAX_PENDING_PER_WINDOW) {
    const oldest = entriesMap.keys().next().value
    if (oldest === undefined) {
      break
    }
    entriesMap.delete(oldest)
  }
  let total = 0
  for (const map of pendingByTarget.values()) {
    total += map.size
  }
  while (total > MAX_PENDING_GLOBAL) {
    let oldestWindow: string | null = null
    let oldestKey: string | null = null
    let oldestSeq = Number.POSITIVE_INFINITY
    for (const [windowKey, map] of pendingByTarget) {
      for (const [candidateKey, candidate] of map) {
        if (candidate.seq < oldestSeq) {
          oldestSeq = candidate.seq
          oldestWindow = windowKey
          oldestKey = candidateKey
        }
      }
    }
    if (!oldestWindow || !oldestKey) {
      break
    }
    const map = pendingByTarget.get(oldestWindow)
    map?.delete(oldestKey)
    if (map?.size === 0) {
      pendingByTarget.delete(oldestWindow)
    }
    total -= 1
  }
}

export function pruneExpiredPendingViewStates(
  pendingByTarget: Map<string, Map<string, PendingViewStateEntry>>,
  now: number
): void {
  for (const [windowKey, map] of pendingByTarget) {
    for (const [key, entry] of map) {
      if (entry.expiresAt <= now) {
        map.delete(key)
      }
    }
    if (map.size === 0) {
      pendingByTarget.delete(windowKey)
    }
  }
}

export function createBoundViewStateHandoff(
  state: WindowOwnershipState,
  getPorts: () => WindowOwnershipPorts
) {
  return {
    queryPending: (
      windowKey: string,
      docGeneration: string,
      tabs: readonly PendingViewStateQueryTab[]
    ) => state.viewStateHandoff.queryPending(windowKey, docGeneration, tabs),
    settle: (windowKey: string, docGeneration: string, settlement: TabViewStateSettlement) =>
      state.viewStateHandoff.settle(windowKey, docGeneration, settlement),
    clearStaleDocument: (windowKey: string, currentDoc: string) =>
      state.viewStateHandoff.clearStaleDocument(windowKey, currentDoc),
    reconcileUncertainRemoteViews: (params: {
      readonly envId: string
      readonly statusIdentity: string | null
      readonly touchedWorkspaces: ReadonlySet<string> | 'all'
      readonly authoritativeForUnmoved: boolean
      readonly cache: AuthoritativeRemoteLayoutSource
    }) =>
      state.viewStateHandoff.reconcileUncertainRemoteViews({
        ...params,
        state,
        ports: getPorts()
      }),
    clearEnvironment: (envId: string, options?: { readonly dropUncertain?: boolean }) =>
      state.viewStateHandoff.clearEnvironment(envId, options)
  }
}

export function commitViewStateHandoffs(
  state: WindowOwnershipState,
  ports: WindowOwnershipPorts,
  transferMeta: {
    readonly draftTransferIds?: readonly string[]
    readonly forceHolderSync?: readonly WorkspaceIdentity[]
  },
  applicableChanges: readonly WorkspaceOwnerChange[],
  groupChanged: readonly WorkspaceIdentity[]
): void {
  const changedWorkspaces = new Set<WorkspaceIdentity>([
    ...applicableChanges.map((change) => change.workspace),
    ...groupChanged,
    ...(transferMeta.forceHolderSync ?? [])
  ])
  state.viewStateHandoff.commitTransfers({
    transferIds: transferMeta.draftTransferIds,
    state,
    ports,
    applicableChanges,
    changedWorkspaces
  })
}
