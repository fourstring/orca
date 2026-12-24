// Retention and authoritative-frame reconciliation for unconfirmed remote draft transfers (WP3D r2 Group 1).

import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import type {
  OwnershipReleaseSettledNotice,
  ReleaseEditorDraftEntry,
  ReleaseHoldQueryResult
} from '../../../shared/window-ownership/window-ownership-contracts'
import { editorDraftKey } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { EditorDraft } from '../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import { pureClientDraftTabKey } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import { groupOfTab } from './window-group-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import type { ActiveDraftHandoff, StagedDraftRelease } from './window-draft-handoff-resolve'
export {
  clearEnvironmentHandoffsAndUncertain,
  populateAcceptedReleasePreCommitFacts,
  reconcileUncertainRemoteDrafts
} from './window-draft-handoff-uncertain-reconcile'

export type UncertainDraftEntry = {
  readonly transferId: string
  readonly resourceKey: string
  readonly sourceWindowKey: string
  readonly workspaceIdentity: WorkspaceIdentity
  readonly environmentId: string | null
  readonly executionHostId: ExecutionHostId
  readonly externalSshTargetId?: string | null
  readonly worktreeId: string
  readonly filePath: string
  readonly relativePath: string
  readonly language: string
  readonly isPreview?: boolean
  readonly mode: 'edit' | 'diff'
  readonly tabIds: readonly string[]
  readonly draftKey: string
  readonly authority: ReleaseEditorDraftEntry['authority']
  readonly dirtyDraftContent: string
  readonly lastKnownDiskSignature?: string
  readonly preCommitTabGroups: ReadonlyMap<string, string>
  readonly preCommitStatusIdentity: string | null
  readonly preCommitEpoch: string | undefined
  readonly preCommitSeq: number | undefined
  heldForVerification: boolean
}

export type AuthoritativeRemoteLayoutSource = {
  readonly hadLiveSnapshot: boolean
  readonly status: string
  readonly epoch: string | undefined
  readonly seq: number | undefined
  desktopLayout(key: string): { readonly layout: WorkspaceLayout } | undefined
}

function captureTabGroups(
  layout: WorkspaceLayout | undefined,
  tabIds: readonly string[],
  prior?: ReadonlyMap<string, string>
): Map<string, string> {
  const groups = new Map<string, string>()
  for (const tabId of tabIds) {
    const groupId = prior?.get(tabId) ?? (layout ? groupOfTab(layout, tabId) : undefined)
    if (groupId !== undefined) {
      groups.set(tabId, groupId)
    }
  }
  return groups
}

/** Preserve staged dirty drafts (and in-scope active source handoffs) when a release ends unconfirmed or stuck. */
export function retainUncertainRelease(params: {
  readonly release: StagedDraftRelease
  readonly handoffs: ReadonlyMap<string, ReadonlyMap<string, ActiveDraftHandoff>>
  readonly uncertain: Map<string, UncertainDraftEntry>
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
}): Set<string> {
  const { release, handoffs, uncertain, state, ports } = params
  const draftPort = ports.layout.editorDrafts
  const retainedEnvs = new Set<string>()
  const remoteMeta = (envId: string | null) => {
    if (!envId) {
      return { statusIdentity: null, epoch: undefined, seq: undefined }
    }
    const cached = release.preCommitRemoteByEnv.get(envId)
    if (cached) {
      return cached
    }
    const live = draftPort?.getRemoteSessionMeta?.(envId)
    return { statusIdentity: live?.statusIdentity ?? null, epoch: live?.epoch, seq: live?.seq }
  }

  for (const [resourceKey, entry] of release.staged) {
    if (entry.kind !== 'dirty' || entry.authority !== 'server' || !entry.environmentId) {
      continue
    }
    const meta = remoteMeta(entry.environmentId)
    retainedEnvs.add(entry.environmentId)
    uncertain.set(resourceKey, {
      transferId: release.transferId,
      resourceKey,
      sourceWindowKey: release.sourceWindowKey,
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
      tabIds: [...entry.tabIds],
      draftKey: editorDraftKey(
        { filePath: entry.filePath, runtimeEnvironmentId: entry.environmentId ?? undefined },
        entry.mode
      ),
      authority: entry.authority,
      dirtyDraftContent: entry.dirtyDraftContent,
      ...(entry.lastKnownDiskSignature !== undefined
        ? { lastKnownDiskSignature: entry.lastKnownDiskSignature }
        : {}),
      preCommitTabGroups: captureTabGroups(
        state.readWorkspace(entry.workspaceIdentity),
        entry.tabIds,
        release.preCommitTabGroups
      ),
      preCommitStatusIdentity: meta.statusIdentity,
      preCommitEpoch: meta.epoch,
      preCommitSeq: meta.seq,
      heldForVerification: false
    })
  }

  for (const [resourceKey, byTarget] of handoffs) {
    if (uncertain.has(resourceKey)) {
      continue
    }
    const active = byTarget.get(release.sourceWindowKey)
    if (
      !active ||
      active.authority !== 'server' ||
      !active.environmentId ||
      !release.workspaces.has(active.workspaceIdentity) ||
      active.draft.dirtyDraftContent === undefined ||
      (release.tabIds &&
        active.tabIds.length > 0 &&
        !active.tabIds.some((id) => release.tabIds!.has(id)))
    ) {
      continue
    }
    const meta = remoteMeta(active.environmentId)
    retainedEnvs.add(active.environmentId)
    uncertain.set(resourceKey, {
      transferId: release.transferId,
      resourceKey,
      sourceWindowKey: release.sourceWindowKey,
      workspaceIdentity: active.workspaceIdentity,
      environmentId: active.environmentId,
      executionHostId: active.executionHostId,
      ...(active.externalSshTargetId !== undefined
        ? { externalSshTargetId: active.externalSshTargetId }
        : {}),
      worktreeId: active.worktreeId,
      filePath: active.filePath,
      relativePath: active.relativePath,
      language: active.language,
      ...(active.isPreview ? { isPreview: true } : {}),
      mode: active.mode,
      tabIds: [...active.tabIds],
      draftKey: active.draftKey,
      authority: active.authority,
      dirtyDraftContent: active.draft.dirtyDraftContent,
      ...(active.draft.lastKnownDiskSignature !== undefined
        ? { lastKnownDiskSignature: active.draft.lastKnownDiskSignature }
        : {}),
      preCommitTabGroups: captureTabGroups(
        state.readWorkspace(active.workspaceIdentity),
        active.tabIds
      ),
      preCommitStatusIdentity: meta.statusIdentity,
      preCommitEpoch: meta.epoch,
      preCommitSeq: meta.seq,
      heldForVerification: false
    })
  }
  return retainedEnvs
}

/** True only while an entry is still awaiting authoritative confirmation (never for verification-only copies). */
export function hasUncertainDraftForKey(
  uncertain: ReadonlyMap<string, UncertainDraftEntry>,
  envId: string,
  worktreeId: string,
  filePath: string,
  mode: 'edit' | 'diff' = 'edit'
): boolean {
  for (const entry of uncertain.values()) {
    if (
      !entry.heldForVerification &&
      entry.environmentId === envId &&
      entry.worktreeId === worktreeId &&
      entry.filePath === filePath &&
      entry.mode === mode
    ) {
      return true
    }
  }
  return false
}

export function settleCommittedRelease(
  releases: Map<string, StagedDraftRelease>,
  transferId: string,
  movedTabIds?: readonly string[]
): { readonly notice: OwnershipReleaseSettledNotice; readonly query: ReleaseHoldQueryResult } {
  const release = releases.get(transferId)
  const moved = new Set<string>(movedTabIds ?? [])
  const unmoved: string[] = []
  if (release) {
    for (const id of release.movedTabIds) {
      moved.add(id)
    }
    for (const id of release.tabIds ?? []) {
      if (!moved.has(id)) {
        unmoved.push(id)
      }
    }
    release.settled = true
    releases.delete(transferId)
  }
  const movedList = [...moved]
  const tabs = {
    ...(movedList.length > 0 ? { movedTabIds: movedList } : {}),
    ...(unmoved.length > 0 ? { unmovedTabIds: unmoved } : {})
  }
  return {
    notice: { transferId, outcome: 'committed', ...tabs },
    query: { status: 'committed', ...tabs }
  }
}
export function readActiveRemoteHandoffs(
  handoffs: ReadonlyMap<string, ReadonlyMap<string, ActiveDraftHandoff>>,
  envId: string,
  windowKey: string,
  worktreeId: string
): ReadonlyMap<string, EditorDraft> | undefined {
  let out: Map<string, EditorDraft> | undefined
  for (const byTarget of handoffs.values()) {
    const active = byTarget.get(windowKey)
    if (
      active?.authority === 'server' &&
      active.environmentId === envId &&
      active.worktreeId === worktreeId
    ) {
      ;(out ??= new Map()).set(
        pureClientDraftTabKey(active.worktreeId, active.filePath, active.mode),
        active.draft
      )
    }
  }
  return out
}

export function readActiveLocalHandoffs(
  handoffs: ReadonlyMap<string, ReadonlyMap<string, ActiveDraftHandoff>>,
  windowKey: string,
  worktreeId: string
): Record<string, EditorDraft> | undefined {
  let out: Record<string, EditorDraft> | undefined
  for (const byTarget of handoffs.values()) {
    const active = byTarget.get(windowKey)
    if (active && active.authority !== 'server' && active.worktreeId === worktreeId) {
      ;(out ??= {})[active.draftKey] = active.draft
    }
  }
  return out
}

export function hasPendingHandoffInMap(
  handoffs: ReadonlyMap<string, ReadonlyMap<string, ActiveDraftHandoff>>,
  envId: string,
  windowKey: string,
  worktreeId: string,
  filePath: string,
  mode: 'edit' | 'diff',
  forOtherWindow: boolean
): boolean {
  for (const byTarget of handoffs.values()) {
    const matches = (active: ActiveDraftHandoff | undefined): boolean =>
      Boolean(
        active &&
        active.environmentId === envId &&
        active.worktreeId === worktreeId &&
        active.filePath === filePath &&
        active.mode === mode
      )
    if (
      !forOtherWindow
        ? matches(byTarget.get(windowKey))
        : [...byTarget].some(([k, a]) => k !== windowKey && matches(a))
    ) {
      return true
    }
  }
  return false
}
