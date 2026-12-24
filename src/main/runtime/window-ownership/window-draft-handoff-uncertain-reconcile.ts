// Authoritative remote-frame reconciliation for retained uncertain draft transfers (WP3D r2 Group 1).

import { randomUUID } from 'node:crypto'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { EditorDraft } from '../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { LayoutTab } from '../../../shared/workspace-layout/workspace-layout-model'
import { pureClientDraftTabKey } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import { getExecutionHostIdFromWorktreeHostIdentity } from '../../../shared/worktree/host-qualified-identity'
import type { ReleaseEditorDraftEntry } from '../../../shared/window-ownership/window-ownership-contracts'
import { groupOfTab, ownerOfTab } from './window-group-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import {
  toPersistedOverlayDraftFile,
  type ActiveDraftHandoff,
  type StagedDraftRelease
} from './window-draft-handoff-resolve'
import { isWritableTabForSpec } from './window-draft-handoff-validate'
import type {
  AuthoritativeRemoteLayoutSource,
  UncertainDraftEntry
} from './window-draft-handoff-uncertain'

export function populateAcceptedReleasePreCommitFacts(
  release: StagedDraftRelease,
  staged: ReadonlyMap<string, ReleaseEditorDraftEntry>,
  state: WindowOwnershipState,
  ports: WindowOwnershipPorts
): void {
  release.staged.clear()
  release.preCommitTabGroups.clear()
  release.preCommitRemoteByEnv.clear()
  for (const [key, entry] of staged) {
    release.staged.set(key, entry)
    const layout = state.readWorkspace(entry.workspaceIdentity)
    if (layout) {
      for (const tabId of entry.tabIds) {
        const groupId = groupOfTab(layout, tabId)
        if (groupId !== undefined) {
          release.preCommitTabGroups.set(tabId, groupId)
        }
      }
    }
    if (entry.environmentId && !release.preCommitRemoteByEnv.has(entry.environmentId)) {
      const meta = ports.layout.editorDrafts?.getRemoteSessionMeta?.(entry.environmentId)
      release.preCommitRemoteByEnv.set(entry.environmentId, {
        statusIdentity: meta?.statusIdentity ?? null,
        epoch: meta?.epoch,
        seq: meta?.seq
      })
    }
  }
}

function holdForVerification(
  uncertain: Map<string, UncertainDraftEntry>,
  verificationDrafts: Map<string, UncertainDraftEntry>,
  resourceKey: string,
  entry: UncertainDraftEntry
): void {
  uncertain.delete(resourceKey)
  entry.heldForVerification = true
  const key = `${entry.transferId}\0${resourceKey}`
  verificationDrafts.delete(key)
  verificationDrafts.set(key, entry)
  if (verificationDrafts.size > 64) {
    const oldest = verificationDrafts.keys().next().value
    if (oldest !== undefined) {
      verificationDrafts.delete(oldest)
    }
  }
}

export function clearEnvironmentHandoffsAndUncertain(
  handoffs: Map<string, Map<string, ActiveDraftHandoff>>,
  uncertain: Map<string, UncertainDraftEntry>,
  verificationDrafts: Map<string, UncertainDraftEntry>,
  envId: string,
  dropUncertain: boolean
): void {
  for (const [resourceKey, byTarget] of handoffs) {
    for (const [targetKey, active] of byTarget) {
      if (active.environmentId === envId) {
        byTarget.delete(targetKey)
      }
    }
    if (byTarget.size === 0) {
      handoffs.delete(resourceKey)
    }
  }
  for (const [resourceKey, entry] of uncertain) {
    if (entry.environmentId === envId) {
      if (dropUncertain) {
        uncertain.delete(resourceKey)
      } else {
        holdForVerification(uncertain, verificationDrafts, resourceKey, entry)
      }
    }
  }
  if (dropUncertain) {
    for (const [key, entry] of verificationDrafts) {
      if (entry.environmentId === envId) {
        verificationDrafts.delete(key)
      }
    }
  }
}

function isTargetLive(ports: WindowOwnershipPorts, windowKey: string): boolean {
  return windowKey === MAIN_WINDOW_KEY || ports.windows.isLive(windowKey)
}

function promoteUncertainToTarget(
  entry: UncertainDraftEntry,
  target: string,
  movedTabIds: readonly string[],
  handoffs: Map<string, Map<string, ActiveDraftHandoff>>,
  ports: WindowOwnershipPorts
): void {
  const existingByTarget = handoffs.get(entry.resourceKey)
  if (existingByTarget) {
    existingByTarget.delete(entry.sourceWindowKey)
    if (existingByTarget.size === 0) {
      handoffs.delete(entry.resourceKey)
    }
  }
  const token = randomUUID()
  const draft: EditorDraft = {
    dirtyDraftContent: entry.dirtyDraftContent,
    ...(entry.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: entry.lastKnownDiskSignature }
      : {}),
    handoffToken: token,
    handoffHostId: entry.executionHostId
  }
  const byTarget = handoffs.get(entry.resourceKey) ?? new Map<string, ActiveDraftHandoff>()
  handoffs.set(entry.resourceKey, byTarget)
  byTarget.set(target, {
    token,
    authority: entry.authority,
    workspaceIdentity: entry.workspaceIdentity,
    environmentId: entry.environmentId,
    executionHostId: entry.executionHostId,
    ...(entry.externalSshTargetId !== undefined
      ? { externalSshTargetId: entry.externalSshTargetId }
      : {}),
    worktreeId: entry.worktreeId,
    filePath: entry.filePath,
    relativePath: entry.relativePath,
    language: entry.language,
    ...(entry.isPreview ? { isPreview: true } : {}),
    mode: entry.mode,
    tabIds: movedTabIds,
    draftKey: entry.draftKey,
    targetWindowKey: target,
    draft
  })
  if (entry.authority === 'server' && entry.environmentId) {
    ports.layout.editorDrafts?.transferPureClientDraft(
      entry.environmentId,
      entry.sourceWindowKey,
      target,
      pureClientDraftTabKey(entry.worktreeId, entry.filePath, entry.mode),
      toPersistedOverlayDraftFile(entry)
    )
  }
}

/** Reconcile retained uncertain remote drafts against an authoritative layout before frame fanout. */
export function reconcileUncertainRemoteDrafts(params: {
  readonly envId: string
  readonly statusIdentity: string | null
  readonly touchedWorkspaces: ReadonlySet<string> | 'all'
  readonly authoritativeForUnmoved: boolean
  readonly cache: AuthoritativeRemoteLayoutSource
  readonly uncertain: Map<string, UncertainDraftEntry>
  readonly verificationDrafts: Map<string, UncertainDraftEntry>
  readonly handoffs: Map<string, Map<string, ActiveDraftHandoff>>
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
}): WorkspaceIdentity[] {
  const {
    envId,
    statusIdentity,
    touchedWorkspaces,
    authoritativeForUnmoved,
    cache,
    uncertain,
    verificationDrafts,
    handoffs,
    state,
    ports
  } = params
  if (uncertain.size === 0 || !cache.hadLiveSnapshot || cache.status !== 'live') {
    return []
  }
  const reconciledWorkspaces: WorkspaceIdentity[] = []
  for (const [resourceKey, entry] of uncertain) {
    if (
      entry.heldForVerification ||
      entry.environmentId !== envId ||
      (touchedWorkspaces !== 'all' && !touchedWorkspaces.has(entry.worktreeId))
    ) {
      continue
    }
    if (
      !entry.preCommitStatusIdentity ||
      !statusIdentity ||
      statusIdentity !== entry.preCommitStatusIdentity
    ) {
      holdForVerification(uncertain, verificationDrafts, resourceKey, entry)
      continue
    }
    const layout = cache.desktopLayout(entry.worktreeId)?.layout
    if (!layout) {
      holdForVerification(uncertain, verificationDrafts, resourceKey, entry)
      continue
    }
    const wsHostId =
      getExecutionHostIdFromWorktreeHostIdentity(entry.workspaceIdentity) ?? LOCAL_EXECUTION_HOST_ID
    const entryTabSet = new Set(entry.tabIds)
    const matchedById: LayoutTab[] = []
    const otherMatching: LayoutTab[] = []
    const allWritableForFile: LayoutTab[] = []
    for (const tab of layout.tabs) {
      if (
        isWritableTabForSpec(
          layout,
          tab,
          {
            filePath: entry.filePath,
            executionHostId: entry.executionHostId,
            externalSshTargetId: entry.externalSshTargetId
          },
          wsHostId
        )
      ) {
        allWritableForFile.push(tab)
      }
      if (isWritableTabForSpec(layout, tab, entry, wsHostId)) {
        ;(entryTabSet.has(tab.id) ? matchedById : otherMatching).push(tab)
      }
    }
    const ownerOf = (tabId: string) =>
      ownerOfTab(state, () => layout, entry.workspaceIdentity, tabId)
    const candidates = matchedById.length > 0 ? matchedById : otherMatching
    const movedOwners = [
      ...new Set(
        candidates.map((tab) => ownerOf(tab.id)).filter((o) => o !== entry.sourceWindowKey)
      )
    ]
    if (movedOwners.length === 1) {
      const target = movedOwners[0]!
      if (!isTargetLive(ports, target) || state.closingWindows.has(target)) {
        continue
      }
      if (!allWritableForFile.every((t) => ownerOf(t.id) === target)) {
        holdForVerification(uncertain, verificationDrafts, resourceKey, entry)
        continue
      }
      uncertain.delete(resourceKey)
      promoteUncertainToTarget(
        entry,
        target,
        candidates.map((tab) => tab.id),
        handoffs,
        ports
      )
      reconciledWorkspaces.push(entry.workspaceIdentity)
      continue
    }
    if (movedOwners.length > 1) {
      holdForVerification(uncertain, verificationDrafts, resourceKey, entry)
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
    if (
      authoritativeForUnmoved &&
      matchedById.length > 0 &&
      allWritableForFile.every((tab) => ownerOf(tab.id) === entry.sourceWindowKey)
    ) {
      uncertain.delete(resourceKey)
      if (entry.authority === 'server' && entry.environmentId) {
        ports.layout.editorDrafts?.restorePureClientDraftIfAbsent?.(
          entry.environmentId,
          entry.sourceWindowKey,
          pureClientDraftTabKey(entry.worktreeId, entry.filePath, entry.mode),
          toPersistedOverlayDraftFile(entry)
        )
      }
      reconciledWorkspaces.push(entry.workspaceIdentity)
    } else if (authoritativeForUnmoved) {
      holdForVerification(uncertain, verificationDrafts, resourceKey, entry)
    }
  }
  return reconciledWorkspaces
}
