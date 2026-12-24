import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import type { TabViewStateSnapshotV1 } from '../../../shared/window-ownership/tab-view-state-handoff'
import type { WorkspaceOwnerChange } from '../../../shared/window-ownership/window-owner-resolution'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import {
  buildViewStateHandoffEnvelopes,
  isTargetLive,
  resolvePostCommitViewDestination,
  storePendingViewStateEntry,
  viewStateEntryKey,
  windowDocTokenFromPorts,
  type PendingViewStateEntry
} from './window-view-state-handoff-resolve'

export type RemoteSessionPreCommitMeta = {
  readonly statusIdentity: string | null
  readonly epoch: string | undefined
  readonly seq: number | undefined
}

export type StagedViewStateRelease = {
  readonly transferId: string
  readonly stagedSeq: number
  readonly sourceWindowKey: string
  readonly fromDoc: string
  readonly workspaces: ReadonlySet<WorkspaceIdentity>
  readonly preWriteTabIdsByWorkspace: ReadonlyMap<WorkspaceIdentity, ReadonlySet<string> | null>
  readonly preCommitRemoteByEnv: ReadonlyMap<string, RemoteSessionPreCommitMeta>
  readonly entries: Map<string, TabViewStateSnapshotV1>
  settled: boolean
}

export function recordCommittedViewSeq(
  latestCommittedSeqByKey: Map<string, number>,
  display: WorkspaceIdentity,
  tabId: string,
  seq: number
): void {
  const key = viewStateEntryKey(display, tabId)
  latestCommittedSeqByKey.delete(key)
  latestCommittedSeqByKey.set(key, seq)
  if (latestCommittedSeqByKey.size > 512) {
    const oldest = latestCommittedSeqByKey.keys().next().value
    if (oldest !== undefined) {
      latestCommittedSeqByKey.delete(oldest)
    }
  }
}

export function deliverPendingViewStateEntries(params: {
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
  readonly pendingByTarget: Map<string, Map<string, PendingViewStateEntry>>
  readonly targetWindowKey: string
  readonly entries: readonly PendingViewStateEntry[]
}): void {
  const { state, ports, pendingByTarget, targetWindowKey, entries } = params
  if (entries.length === 0 || !isTargetLive(state, ports, targetWindowKey)) {
    return
  }
  const liveDoc = windowDocTokenFromPorts(ports, targetWindowKey)
  const fresh = entries.filter((entry) => entry.toDoc === liveDoc)
  if (fresh.length === 0) {
    return
  }
  for (const entry of fresh) {
    storePendingViewStateEntry(pendingByTarget, targetWindowKey, entry)
  }
  for (const handoff of buildViewStateHandoffEnvelopes(fresh)) {
    if (windowDocTokenFromPorts(ports, targetWindowKey) !== handoff.toDoc) {
      continue
    }
    try {
      ports.windows.sendViewStateHandoff?.(targetWindowKey, handoff)
    } catch {
      // Optional view-state push must never disrupt committed ownership transfers or fanout.
    }
  }
}

export function commitStagedAndBouncedViewStates(params: {
  readonly transferIds?: readonly string[]
  readonly stagedReleases: Map<string, StagedViewStateRelease>
  readonly pendingByTarget: Map<string, Map<string, PendingViewStateEntry>>
  readonly uncertain: Map<string, unknown>
  readonly latestCommittedSeqByKey: Map<string, number>
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
  readonly applicableChanges: readonly WorkspaceOwnerChange[]
  readonly changedWorkspaces: ReadonlySet<WorkspaceIdentity>
  readonly nextSeq: () => number
  readonly now: number
  readonly ttlMs: number
}): void {
  const {
    transferIds,
    stagedReleases,
    pendingByTarget,
    uncertain,
    latestCommittedSeqByKey,
    state,
    ports,
    applicableChanges,
    changedWorkspaces,
    nextSeq,
    now,
    ttlMs
  } = params
  const deliveriesByTarget = new Map<string, PendingViewStateEntry[]>()
  const freshlyDeliveredFrom = new Set<string>()
  const enqueueDelivery = (targetWindowKey: string, entry: PendingViewStateEntry): void => {
    const list = deliveriesByTarget.get(targetWindowKey) ?? []
    list.push(entry)
    deliveriesByTarget.set(targetWindowKey, list)
  }
  const releaseTransferBySource = new Map<string, string>()
  for (const transferId of new Set(transferIds ?? [])) {
    const release = stagedReleases.get(transferId)
    if (!release || release.settled) {
      continue
    }
    releaseTransferBySource.set(release.sourceWindowKey, transferId)
    for (const [key, snapshot] of release.entries) {
      if (!changedWorkspaces.has(snapshot.ref.display)) {
        continue
      }
      const dest = resolvePostCommitViewDestination({
        snapshot,
        sourceWindowKey: release.sourceWindowKey,
        state,
        ports,
        applicableChanges
      })
      if (dest.kind === 'stay') {
        continue
      }
      release.entries.delete(key)
      if (dest.kind === 'drop') {
        continue
      }
      freshlyDeliveredFrom.add(`${release.sourceWindowKey}\0${key}`)
      const seq = nextSeq()
      uncertain.delete(key)
      recordCommittedViewSeq(latestCommittedSeqByKey, snapshot.ref.display, snapshot.ref.tabId, seq)
      enqueueDelivery(dest.targetWindowKey, {
        transferId,
        seq,
        fromDoc: release.fromDoc,
        toDoc: windowDocTokenFromPorts(ports, dest.targetWindowKey),
        snapshot,
        expiresAt: now + ttlMs
      })
    }
  }
  // Rapid A->B->A bounce before target B mounted: inherit unconsumed pending entries.
  for (const [holdingWindowKey, entriesMap] of pendingByTarget) {
    for (const [key, pending] of entriesMap) {
      if (!changedWorkspaces.has(pending.snapshot.ref.display)) {
        continue
      }
      if (freshlyDeliveredFrom.has(`${holdingWindowKey}\0${key}`)) {
        entriesMap.delete(key)
        continue
      }
      const dest = resolvePostCommitViewDestination({
        snapshot: pending.snapshot,
        sourceWindowKey: holdingWindowKey,
        state,
        ports,
        applicableChanges
      })
      if (dest.kind === 'stay') {
        continue
      }
      entriesMap.delete(key)
      if (dest.kind === 'drop') {
        continue
      }
      const seq = nextSeq()
      uncertain.delete(key)
      recordCommittedViewSeq(
        latestCommittedSeqByKey,
        pending.snapshot.ref.display,
        pending.snapshot.ref.tabId,
        seq
      )
      enqueueDelivery(dest.targetWindowKey, {
        transferId: releaseTransferBySource.get(holdingWindowKey) ?? pending.transferId,
        seq,
        fromDoc: pending.toDoc,
        toDoc: windowDocTokenFromPorts(ports, dest.targetWindowKey),
        snapshot: pending.snapshot,
        expiresAt: now + ttlMs
      })
    }
    if (entriesMap.size === 0) {
      pendingByTarget.delete(holdingWindowKey)
    }
  }
  for (const [targetWindowKey, entries] of deliveriesByTarget) {
    deliverPendingViewStateEntries({ state, ports, pendingByTarget, targetWindowKey, entries })
  }
}
