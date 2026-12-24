import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import {
  sanitizeTabViewStateSnapshots,
  type PendingViewStateQueryResult,
  type PendingViewStateQueryTab,
  type TabViewStateSettlement,
  type TabViewStateSnapshotV1
} from '../../../shared/window-ownership/tab-view-state-handoff'
import type { WorkspaceOwnerChange } from '../../../shared/window-ownership/window-owner-resolution'
import type { AuthoritativeRemoteLayoutSource } from './window-draft-handoff-uncertain'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import {
  buildViewStateHandoffEnvelopes,
  capturePreWriteWorkspaceTabScope,
  commitViewStateHandoffs,
  createBoundViewStateHandoff,
  pruneExpiredPendingViewStates,
  viewStateEntryKey,
  windowDocTokenFromPorts,
  type PendingViewStateEntry
} from './window-view-state-handoff-resolve'
import {
  commitStagedAndBouncedViewStates,
  type StagedViewStateRelease
} from './window-view-state-handoff-commit'
import {
  capturePreCommitRemoteMeta,
  clearEnvironmentViewStateEntries,
  hasUncertainViewStateForEnv,
  pruneExpiredUncertainViews,
  reconcileUncertainRemoteViews,
  retainUnconfirmedReleaseViews,
  type UncertainViewStateEntry
} from './window-view-state-handoff-uncertain'

export {
  capturePreWriteWorkspaceTabScope,
  commitViewStateHandoffs,
  createBoundViewStateHandoff,
  windowDocTokenFromPorts
}
export const PENDING_VIEW_STATE_TTL_MS = 60_000

/** Desktop-only transient view-state handoff coordinator bound to release/commit/doc-generation lifecycles. */
export class WindowViewStateHandoffCoordinator {
  private nextSeq = 1
  private readonly stagedReleases = new Map<string, StagedViewStateRelease>()
  private readonly pendingByTarget = new Map<string, Map<string, PendingViewStateEntry>>()
  private readonly uncertain = new Map<string, UncertainViewStateEntry>()
  private readonly latestCommittedSeqByKey = new Map<string, number>()

  beginRelease(params: {
    readonly transferId: string
    readonly sourceWindowKey: string
    readonly fromDoc: string
    readonly workspaces: readonly WorkspaceIdentity[]
    readonly preWriteTabIdsByWorkspace: ReadonlyMap<WorkspaceIdentity, ReadonlySet<string> | null>
    readonly ports?: WindowOwnershipPorts
  }): void {
    this.stagedReleases.set(params.transferId, {
      transferId: params.transferId,
      stagedSeq: this.nextSeq++,
      sourceWindowKey: params.sourceWindowKey,
      fromDoc: params.fromDoc,
      workspaces: new Set(params.workspaces),
      preWriteTabIdsByWorkspace: params.preWriteTabIdsByWorkspace,
      preCommitRemoteByEnv: capturePreCommitRemoteMeta(params.workspaces, params.ports),
      entries: new Map(),
      settled: false
    })
  }

  stageReleaseViews(
    transferId: string,
    sourceWindowKey: string,
    rawViews: readonly TabViewStateSnapshotV1[] | undefined,
    sourceDoc?: string
  ): void {
    if (!rawViews || rawViews.length === 0) {
      return
    }
    const release = this.stagedReleases.get(transferId)
    if (!release || release.settled || release.sourceWindowKey !== sourceWindowKey) {
      return
    }
    if (sourceDoc && release.fromDoc && sourceDoc !== release.fromDoc) {
      return
    }
    for (const snapshot of sanitizeTabViewStateSnapshots(rawViews)) {
      const ws = snapshot.ref.display
      if (!release.workspaces.has(ws)) {
        continue
      }
      const allowedTabs = release.preWriteTabIdsByWorkspace.get(ws)
      if (
        allowedTabs !== null &&
        allowedTabs !== undefined &&
        !allowedTabs.has(snapshot.ref.tabId)
      ) {
        continue
      }
      release.entries.set(viewStateEntryKey(ws, snapshot.ref.tabId), snapshot)
    }
  }

  settleRelease(transferId: string): void {
    const release = this.stagedReleases.get(transferId)
    if (release) {
      release.settled = true
      this.stagedReleases.delete(transferId)
    }
  }

  hasStagedRelease(sourceWindowKey: string, transferId: string): boolean {
    const release = this.stagedReleases.get(transferId)
    return Boolean(release && !release.settled && release.sourceWindowKey === sourceWindowKey)
  }

  hasUncertainForEnv(envId: string): boolean {
    return hasUncertainViewStateForEnv(this.uncertain, envId)
  }

  markReleaseUnconfirmed(
    transferId: string,
    ports: WindowOwnershipPorts,
    now = Date.now()
  ): Set<string> {
    const release = this.stagedReleases.get(transferId)
    if (!release || release.settled) {
      return new Set()
    }
    const retained = retainUnconfirmedReleaseViews({
      transferId: release.transferId,
      stagedSeq: release.stagedSeq,
      sourceWindowKey: release.sourceWindowKey,
      fromDoc: release.fromDoc,
      entries: release.entries,
      preCommitRemoteByEnv: release.preCommitRemoteByEnv,
      uncertain: this.uncertain,
      ports,
      now,
      ttlMs: PENDING_VIEW_STATE_TTL_MS
    })
    release.settled = true
    this.stagedReleases.delete(transferId)
    return retained
  }

  reconcileUncertainRemoteViews(params: {
    readonly envId: string
    readonly statusIdentity: string | null
    readonly touchedWorkspaces: ReadonlySet<string> | 'all'
    readonly authoritativeForUnmoved: boolean
    readonly cache: AuthoritativeRemoteLayoutSource
    readonly state: WindowOwnershipState
    readonly ports: WindowOwnershipPorts
    readonly now?: number
  }): void {
    const now = params.now ?? Date.now()
    pruneExpiredPendingViewStates(this.pendingByTarget, now)
    reconcileUncertainRemoteViews({
      ...params,
      uncertain: this.uncertain,
      pendingByTarget: this.pendingByTarget,
      latestCommittedSeqByKey: this.latestCommittedSeqByKey,
      nextSeq: () => this.nextSeq++,
      now,
      ttlMs: PENDING_VIEW_STATE_TTL_MS
    })
  }

  clearEnvironment(envId: string, options?: { readonly dropUncertain?: boolean }): void {
    clearEnvironmentViewStateEntries(
      this.pendingByTarget,
      this.uncertain,
      envId,
      options?.dropUncertain ?? false
    )
  }

  commitTransfers(params: {
    readonly transferIds?: readonly string[]
    readonly state: WindowOwnershipState
    readonly ports: WindowOwnershipPorts
    readonly applicableChanges: readonly WorkspaceOwnerChange[]
    readonly changedWorkspaces: ReadonlySet<WorkspaceIdentity>
    readonly now?: number
  }): void {
    const { transferIds, state, ports, applicableChanges, changedWorkspaces } = params
    const now = params.now ?? Date.now()
    pruneExpiredPendingViewStates(this.pendingByTarget, now)
    pruneExpiredUncertainViews(this.uncertain, now)
    if ((!transferIds || transferIds.length === 0) && this.pendingByTarget.size === 0) {
      return
    }
    commitStagedAndBouncedViewStates({
      transferIds,
      stagedReleases: this.stagedReleases,
      pendingByTarget: this.pendingByTarget,
      uncertain: this.uncertain,
      latestCommittedSeqByKey: this.latestCommittedSeqByKey,
      state,
      ports,
      applicableChanges,
      changedWorkspaces,
      nextSeq: () => this.nextSeq++,
      now,
      ttlMs: PENDING_VIEW_STATE_TTL_MS
    })
  }

  queryPending(
    windowKey: string,
    docGeneration: string,
    tabs: readonly PendingViewStateQueryTab[],
    now = Date.now()
  ): PendingViewStateQueryResult {
    pruneExpiredPendingViewStates(this.pendingByTarget, now)
    const entriesMap = this.pendingByTarget.get(windowKey)
    if (!entriesMap || entriesMap.size === 0) {
      return { status: 'none' }
    }
    const filter =
      tabs.length > 0 ? new Set(tabs.map((t) => viewStateEntryKey(t.display, t.tabId))) : null
    const matched: PendingViewStateEntry[] = []
    for (const [key, entry] of entriesMap) {
      if (entry.toDoc === docGeneration && (!filter || filter.has(key))) {
        matched.push(entry)
      }
    }
    return matched.length === 0
      ? { status: 'none' }
      : { status: 'entries', handoffs: buildViewStateHandoffEnvelopes(matched) }
  }

  settle(
    windowKey: string,
    docGeneration: string,
    settlement: TabViewStateSettlement,
    now = Date.now()
  ): boolean {
    pruneExpiredPendingViewStates(this.pendingByTarget, now)
    const entriesMap = this.pendingByTarget.get(windowKey)
    const key = viewStateEntryKey(settlement.display, settlement.tabId)
    const entry = entriesMap?.get(key)
    if (
      !entriesMap ||
      !entry ||
      entry.toDoc !== docGeneration ||
      entry.transferId !== settlement.transferId ||
      entry.seq !== settlement.seq
    ) {
      return false
    }
    entriesMap.delete(key)
    if (entriesMap.size === 0) {
      this.pendingByTarget.delete(windowKey)
    }
    return true
  }

  clearWindow(windowKey: string): void {
    for (const [transferId, release] of this.stagedReleases) {
      if (release.sourceWindowKey === windowKey) {
        release.settled = true
        this.stagedReleases.delete(transferId)
      }
    }
    this.pendingByTarget.delete(windowKey)
  }

  clearStaleDocument(windowKey: string, currentDoc: string): void {
    for (const [transferId, release] of this.stagedReleases) {
      if (release.sourceWindowKey === windowKey && release.fromDoc !== currentDoc) {
        release.settled = true
        this.stagedReleases.delete(transferId)
      }
    }
    const entriesMap = this.pendingByTarget.get(windowKey)
    if (!entriesMap) {
      return
    }
    for (const [key, entry] of entriesMap) {
      if (entry.toDoc !== currentDoc) {
        entriesMap.delete(key)
      }
    }
    if (entriesMap.size === 0) {
      this.pendingByTarget.delete(windowKey)
    }
  }
}
