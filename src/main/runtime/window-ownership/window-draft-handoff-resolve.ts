import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { WorkspaceOwnerChange } from '../../../shared/window-ownership/window-owner-resolution'
import type { ReleaseEditorDraftEntry } from '../../../shared/window-ownership/window-ownership-contracts'
import { getExecutionHostIdFromWorktreeHostIdentity } from '../../../shared/worktree/host-qualified-identity'
import type { EditorDraft } from '../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type {
  LayoutTab,
  WorkspaceLayout
} from '../../../shared/workspace-layout/workspace-layout-model'
import type { PersistedOpenFile } from '../../../shared/workspace-session/workspace-session-state-types'
import { ownerOfTab } from './window-group-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import {
  draftResourceKeyOf,
  isWritableTabForSpec,
  validateReleaseDraftEntries
} from './window-draft-handoff-validate'

export { draftResourceKeyOf, validateReleaseDraftEntries }

export type ActiveDraftHandoff = {
  readonly token: string
  readonly authority: ReleaseEditorDraftEntry['authority']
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
  readonly targetWindowKey: string
  readonly draft: EditorDraft
}

export type StagedDraftRelease = {
  readonly transferId: string
  readonly sourceWindowKey: string
  readonly workspaces: ReadonlySet<WorkspaceIdentity>
  readonly tabIds: ReadonlySet<string> | null
  readonly staged: Map<string, ReleaseEditorDraftEntry>
  readonly movedTabIds: Set<string>
  readonly preCommitTabGroups: Map<string, string>
  readonly preCommitRemoteByEnv: Map<
    string,
    {
      readonly statusIdentity: string | null
      readonly epoch: string | undefined
      readonly seq: number | undefined
    }
  >
  settled: boolean
}

export type PlannedTransferAction =
  | {
      readonly kind: 'promote-dirty'
      readonly release: StagedDraftRelease
      readonly resourceKey: string
      readonly entry: Extract<ReleaseEditorDraftEntry, { kind: 'dirty' }>
      readonly target: string
      readonly movedTabIds: readonly string[]
    }
  | {
      readonly kind: 'clear-clean'
      readonly release: StagedDraftRelease
      readonly resourceKey: string
      readonly entry: Extract<ReleaseEditorDraftEntry, { kind: 'clean' }>
      readonly targets: readonly string[]
      readonly movedTabIds: readonly string[]
    }
  | {
      readonly kind: 'inherit-handoff'
      readonly fromWindowKey: string
      readonly resourceKey: string
      readonly handoff: ActiveDraftHandoff
      readonly target: string
      readonly movedTabIds: readonly string[]
      readonly release?: StagedDraftRelease
    }

export type PlannedDraftCommit =
  | { readonly ok: true; readonly actions: readonly PlannedTransferAction[] }
  | {
      readonly ok: false
      readonly reason: string
      readonly workspaces: readonly WorkspaceIdentity[]
    }

export function toPersistedOverlayDraftFile(
  entry: Pick<
    Extract<ReleaseEditorDraftEntry, { kind: 'dirty' }>,
    | 'filePath'
    | 'relativePath'
    | 'worktreeId'
    | 'language'
    | 'isPreview'
    | 'environmentId'
    | 'externalSshTargetId'
    | 'dirtyDraftContent'
    | 'lastKnownDiskSignature'
  >
): PersistedOpenFile {
  return {
    filePath: entry.filePath,
    relativePath: entry.relativePath,
    worktreeId: entry.worktreeId,
    language: entry.language,
    ...(entry.isPreview ? { isPreview: true } : {}),
    ...(entry.environmentId ? { runtimeEnvironmentId: entry.environmentId } : {}),
    ...(entry.externalSshTargetId ? { externalSshTargetId: entry.externalSshTargetId } : {}),
    dirtyDraftContent: entry.dirtyDraftContent,
    ...(entry.lastKnownDiskSignature !== undefined
      ? { lastKnownDiskSignature: entry.lastKnownDiskSignature }
      : {})
  }
}

function isTargetLive(ports: WindowOwnershipPorts, windowKey: string): boolean {
  return windowKey === MAIN_WINDOW_KEY || ports.windows.isLive(windowKey)
}

export type DraftDestinationEntry = Pick<
  ReleaseEditorDraftEntry,
  'kind' | 'filePath' | 'executionHostId' | 'externalSshTargetId' | 'mode' | 'tabIds'
>

export function resolveDraftTransferDestination(params: {
  readonly entry: DraftDestinationEntry
  readonly sourceWindowKey: string
  readonly ws: WorkspaceIdentity
  readonly layout: WorkspaceLayout | undefined
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
  readonly applicableChanges: readonly WorkspaceOwnerChange[]
  readonly workspaceChanged: boolean
}):
  | { readonly kind: 'defer' }
  | { readonly kind: 'veto'; readonly reason: string }
  | {
      readonly kind: 'move'
      readonly targets: readonly string[]
      readonly movedTabIds: readonly string[]
    } {
  const { entry, sourceWindowKey, ws, layout, state, ports, applicableChanges, workspaceChanged } =
    params
  if (!layout) {
    const change = applicableChanges.find(
      (candidate) => candidate.workspace === ws && candidate.fromWindowKey === sourceWindowKey
    )
    if (!change) {
      return { kind: 'defer' }
    }
    if (!isTargetLive(ports, change.toWindowKey)) {
      return entry.kind === 'dirty'
        ? { kind: 'veto', reason: 'draft_target_unavailable' }
        : { kind: 'defer' }
    }
    return { kind: 'move', targets: [change.toWindowKey], movedTabIds: [...entry.tabIds] }
  }

  const wsHostId = getExecutionHostIdFromWorktreeHostIdentity(ws) ?? LOCAL_EXECUTION_HOST_ID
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
    if (!isWritableTabForSpec(layout, tab, entry, wsHostId)) {
      continue
    }
    if (entryTabSet.has(tab.id)) {
      matchedById.push(tab)
    } else {
      otherMatching.push(tab)
    }
  }
  const verifySingleWritableOwner = (target: string): boolean => {
    if (entry.kind !== 'dirty') {
      return true
    }
    for (const tab of allWritableForFile) {
      if (ownerOfTab(state, () => layout, ws, tab.id) !== target) {
        return false
      }
    }
    return true
  }
  if (matchedById.length > 0) {
    const movedOwners = [
      ...new Set(
        matchedById
          .map((tab) => ownerOfTab(state, () => layout, ws, tab.id))
          .filter((owner) => owner !== sourceWindowKey)
      )
    ]
    if (movedOwners.length === 0) {
      return { kind: 'defer' }
    }
    const liveMoved = movedOwners.filter((owner) => isTargetLive(ports, owner))
    if (liveMoved.length === 0) {
      return entry.kind === 'dirty'
        ? { kind: 'veto', reason: 'draft_target_unavailable' }
        : { kind: 'move', targets: [], movedTabIds: matchedById.map((t) => t.id) }
    }
    if (
      entry.kind === 'dirty' &&
      (liveMoved.length > 1 || !verifySingleWritableOwner(liveMoved[0]!))
    ) {
      return { kind: 'veto', reason: 'split_writable_owners' }
    }
    return {
      kind: 'move',
      targets: liveMoved,
      movedTabIds: matchedById
        .filter((tab) => ownerOfTab(state, () => layout, ws, tab.id) !== sourceWindowKey)
        .map((tab) => tab.id)
    }
  }

  const otherOwners = [
    ...new Set(otherMatching.map((tab) => ownerOfTab(state, () => layout, ws, tab.id)))
  ]
  const liveOtherMoved = otherOwners.filter(
    (owner) => owner !== sourceWindowKey && isTargetLive(ports, owner)
  )
  if (liveOtherMoved.length > 0) {
    if (!workspaceChanged) {
      return { kind: 'defer' }
    }
    if (
      entry.kind === 'dirty' &&
      (liveOtherMoved.length > 1 || !verifySingleWritableOwner(liveOtherMoved[0]!))
    ) {
      return { kind: 'veto', reason: 'split_writable_owners' }
    }
    return { kind: 'move', targets: liveOtherMoved, movedTabIds: [...entry.tabIds] }
  }
  if (otherOwners.includes(sourceWindowKey) || !workspaceChanged) {
    return { kind: 'defer' }
  }
  return entry.kind === 'dirty'
    ? { kind: 'veto', reason: 'draft_target_unavailable' }
    : { kind: 'move', targets: [], movedTabIds: [...entry.tabIds] }
}
