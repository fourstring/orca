import { parseExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { TabViewStateSnapshotV1 } from '../../../shared/window-ownership/tab-view-state-handoff'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../shared/worktree/host-qualified-identity'
import type { AuthoritativeRemoteLayoutSource } from './window-draft-handoff-uncertain'
import { groupOfTab, ownerOfTab, shareOf } from './window-group-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import {
  isCompatibleLayoutTab,
  isTargetLive,
  windowDocTokenFromPorts,
  type PendingViewStateEntry
} from './window-view-state-handoff-resolve'
import {
  deliverPendingViewStateEntries,
  type RemoteSessionPreCommitMeta
} from './window-view-state-handoff-commit'

const MAX_UNCERTAIN_VIEW_STATES = 256

export type UncertainViewStateEntry = {
  readonly transferId: string
  readonly stagedSeq: number
  readonly sourceWindowKey: string
  readonly fromDoc: string
  readonly environmentId: string
  readonly worktreeId: string
  readonly workspaceIdentity: WorkspaceIdentity
  readonly snapshot: TabViewStateSnapshotV1
  readonly preCommitStatusIdentity: string | null
  readonly preCommitEpoch: string | undefined
  readonly preCommitSeq: number | undefined
  readonly expiresAt: number
}

export function runtimeEnvIdOfWorkspace(ws: WorkspaceIdentity): string | null {
  const parsed = parseExecutionHostId(getExecutionHostIdFromWorktreeHostIdentity(ws))
  return parsed?.kind === 'runtime' ? parsed.environmentId : null
}

export function capturePreCommitRemoteMeta(
  workspaces: readonly WorkspaceIdentity[],
  ports?: WindowOwnershipPorts
): Map<string, RemoteSessionPreCommitMeta> {
  const out = new Map<string, RemoteSessionPreCommitMeta>()
  for (const ws of workspaces) {
    const envId = runtimeEnvIdOfWorkspace(ws)
    if (!envId || out.has(envId)) {
      continue
    }
    const meta = ports?.layout.editorDrafts?.getRemoteSessionMeta?.(envId)
    out.set(envId, {
      statusIdentity: meta?.statusIdentity ?? null,
      epoch: meta?.epoch,
      seq: meta?.seq
    })
  }
  return out
}

export function pruneExpiredUncertainViews(
  uncertain: Map<string, UncertainViewStateEntry>,
  now: number
): void {
  for (const [key, entry] of uncertain) {
    if (entry.expiresAt <= now) {
      uncertain.delete(key)
    }
  }
}

export function retainUnconfirmedReleaseViews(params: {
  readonly transferId: string
  readonly stagedSeq: number
  readonly sourceWindowKey: string
  readonly fromDoc: string
  readonly entries: ReadonlyMap<string, TabViewStateSnapshotV1>
  readonly preCommitRemoteByEnv: ReadonlyMap<string, RemoteSessionPreCommitMeta>
  readonly uncertain: Map<string, UncertainViewStateEntry>
  readonly ports: WindowOwnershipPorts
  readonly now: number
  readonly ttlMs: number
}): Set<string> {
  const {
    transferId,
    stagedSeq,
    sourceWindowKey,
    fromDoc,
    entries,
    preCommitRemoteByEnv,
    uncertain,
    ports,
    now,
    ttlMs
  } = params
  pruneExpiredUncertainViews(uncertain, now)
  const retainedEnvs = new Set<string>()
  for (const [key, snapshot] of entries) {
    const envId = runtimeEnvIdOfWorkspace(snapshot.ref.display)
    if (!envId) {
      continue
    }
    const cached = preCommitRemoteByEnv.get(envId)
    const live = cached ? null : ports.layout.editorDrafts?.getRemoteSessionMeta?.(envId)
    const meta = cached ?? {
      statusIdentity: live?.statusIdentity ?? null,
      epoch: live?.epoch,
      seq: live?.seq
    }
    retainedEnvs.add(envId)
    uncertain.delete(key)
    uncertain.set(key, {
      transferId,
      stagedSeq,
      sourceWindowKey,
      fromDoc,
      environmentId: envId,
      worktreeId: getWorktreeIdFromHostIdentity(snapshot.ref.display),
      workspaceIdentity: snapshot.ref.display,
      snapshot,
      preCommitStatusIdentity: meta.statusIdentity,
      preCommitEpoch: meta.epoch,
      preCommitSeq: meta.seq,
      expiresAt: now + ttlMs
    })
    while (uncertain.size > MAX_UNCERTAIN_VIEW_STATES) {
      const oldest = uncertain.keys().next().value
      if (oldest === undefined) {
        break
      }
      uncertain.delete(oldest)
    }
  }
  return retainedEnvs
}

export function reconcileUncertainRemoteViews(params: {
  readonly envId: string
  readonly statusIdentity: string | null
  readonly touchedWorkspaces: ReadonlySet<string> | 'all'
  readonly authoritativeForUnmoved: boolean
  readonly cache: AuthoritativeRemoteLayoutSource
  readonly uncertain: Map<string, UncertainViewStateEntry>
  readonly pendingByTarget: Map<string, Map<string, PendingViewStateEntry>>
  readonly latestCommittedSeqByKey: Map<string, number>
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
  readonly nextSeq: () => number
  readonly now: number
  readonly ttlMs: number
}): void {
  const {
    envId,
    statusIdentity,
    touchedWorkspaces,
    authoritativeForUnmoved,
    cache,
    uncertain,
    pendingByTarget,
    latestCommittedSeqByKey,
    state,
    ports,
    nextSeq,
    now,
    ttlMs
  } = params
  if (uncertain.size === 0 || !cache.hadLiveSnapshot || cache.status !== 'live') {
    return
  }
  pruneExpiredUncertainViews(uncertain, now)
  const deliveriesByTarget = new Map<string, PendingViewStateEntry[]>()
  for (const [key, entry] of uncertain) {
    if (
      entry.environmentId !== envId ||
      (touchedWorkspaces !== 'all' && !touchedWorkspaces.has(entry.worktreeId))
    ) {
      continue
    }
    if (
      !entry.preCommitStatusIdentity ||
      !statusIdentity ||
      statusIdentity !== entry.preCommitStatusIdentity ||
      (latestCommittedSeqByKey.get(key) ?? 0) > entry.stagedSeq
    ) {
      uncertain.delete(key)
      continue
    }
    const layout = cache.desktopLayout(entry.worktreeId)?.layout
    if (!layout) {
      if (authoritativeForUnmoved) {
        uncertain.delete(key)
      }
      continue
    }
    const tab = layout.tabs.find((candidate) => candidate.id === entry.snapshot.ref.tabId)
    if (!tab || !isCompatibleLayoutTab(tab, entry.snapshot)) {
      uncertain.delete(key)
      continue
    }
    const groupId = groupOfTab(layout, tab.id)
    if (!groupId) {
      uncertain.delete(key)
      continue
    }
    const targetWindowKey = ownerOfTab(state, () => layout, entry.workspaceIdentity, tab.id)
    if (targetWindowKey !== entry.sourceWindowKey) {
      if (!isTargetLive(state, ports, targetWindowKey)) {
        continue
      }
      uncertain.delete(key)
      const share = shareOf(state, () => layout, targetWindowKey, entry.workspaceIdentity)
      const visible =
        share.kind === 'all' || (share.kind === 'groups' && share.groupIds.has(groupId))
      if (!visible) {
        continue
      }
      const seq = nextSeq()
      latestCommittedSeqByKey.set(key, seq)
      const list = deliveriesByTarget.get(targetWindowKey) ?? []
      list.push({
        transferId: entry.transferId,
        seq,
        fromDoc: entry.fromDoc,
        toDoc: windowDocTokenFromPorts(ports, targetWindowKey),
        snapshot: entry.snapshot,
        expiresAt: now + ttlMs
      })
      deliveriesByTarget.set(targetWindowKey, list)
      continue
    }
    const sameEpochOlderSeq =
      entry.preCommitEpoch !== undefined &&
      cache.epoch === entry.preCommitEpoch &&
      entry.preCommitSeq !== undefined &&
      cache.seq !== undefined &&
      cache.seq <= entry.preCommitSeq
    if (!authoritativeForUnmoved && sameEpochOlderSeq) {
      continue
    }
    if (authoritativeForUnmoved) {
      uncertain.delete(key)
    }
  }
  for (const [targetWindowKey, entries] of deliveriesByTarget) {
    deliverPendingViewStateEntries({
      state,
      ports,
      pendingByTarget,
      targetWindowKey,
      entries
    })
  }
}

export function clearEnvironmentViewStateEntries(
  pendingByTarget: Map<string, Map<string, PendingViewStateEntry>>,
  uncertain: Map<string, UncertainViewStateEntry>,
  envId: string,
  dropUncertain: boolean
): void {
  if (!dropUncertain) {
    return
  }
  for (const [key, entry] of uncertain) {
    if (entry.environmentId === envId) {
      uncertain.delete(key)
    }
  }
  for (const [windowKey, map] of pendingByTarget) {
    for (const [key, entry] of map) {
      if (runtimeEnvIdOfWorkspace(entry.snapshot.ref.display) === envId) {
        map.delete(key)
      }
    }
    if (map.size === 0) {
      pendingByTarget.delete(windowKey)
    }
  }
}

export function hasUncertainViewStateForEnv(
  uncertain: ReadonlyMap<string, UncertainViewStateEntry>,
  envId: string
): boolean {
  for (const entry of uncertain.values()) {
    if (entry.environmentId === envId) {
      return true
    }
  }
  return false
}
