import { randomUUID } from 'node:crypto'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import type { WorkspaceOwnerChange } from '../../../shared/window-ownership/window-owner-resolution'
import { editorDraftKey } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { EditorDraft } from '../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { EditorTabFold } from '../../../shared/workspace-layout/workspace-layout-move-types'
import { pureClientDraftTabKey } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import type { WindowOwnershipPorts } from './window-ownership-ports'
import type { WindowOwnershipState } from './window-ownership-state'
import {
  resolveDraftTransferDestination,
  toPersistedOverlayDraftFile,
  type ActiveDraftHandoff,
  type PlannedDraftCommit,
  type PlannedTransferAction,
  type StagedDraftRelease
} from './window-draft-handoff-resolve'

export function planCommitDraftTransfers(params: {
  readonly releases: ReadonlyMap<string, StagedDraftRelease>
  readonly handoffs: ReadonlyMap<string, ReadonlyMap<string, ActiveDraftHandoff>>
  readonly invalidatedReleases?: ReadonlySet<string>
  readonly transferIds?: readonly string[]
  readonly state: WindowOwnershipState
  readonly ports: WindowOwnershipPorts
  readonly applicableChanges: readonly WorkspaceOwnerChange[]
  readonly changedWorkspaces: ReadonlySet<WorkspaceIdentity>
}): PlannedDraftCommit {
  const {
    releases,
    handoffs,
    invalidatedReleases,
    transferIds,
    state,
    ports,
    applicableChanges,
    changedWorkspaces
  } = params
  if (!transferIds?.length && handoffs.size === 0) {
    return { ok: true, actions: [] }
  }
  const actions: PlannedTransferAction[] = []
  const promotedBySourceAndKey = new Set<string>()
  const releaseBySource = new Map<string, StagedDraftRelease>()
  for (const transferId of new Set(transferIds ?? [])) {
    if (invalidatedReleases?.has(transferId)) {
      return {
        ok: false,
        reason: 'release_invalidated',
        workspaces: [...changedWorkspaces]
      }
    }
    const release = releases.get(transferId)
    if (!release || release.settled) {
      continue
    }
    releaseBySource.set(release.sourceWindowKey, release)
    for (const [resourceKey, entry] of release.staged) {
      const ws = entry.workspaceIdentity
      if (entry.kind === 'clean' && handoffs.get(resourceKey)?.has(release.sourceWindowKey)) {
        continue
      }
      const resolution = resolveDraftTransferDestination({
        entry,
        sourceWindowKey: release.sourceWindowKey,
        ws,
        layout: state.readWorkspace(ws),
        state,
        ports,
        applicableChanges,
        workspaceChanged: changedWorkspaces.has(ws)
      })
      if (resolution.kind === 'defer') {
        continue
      }
      if (resolution.kind === 'veto') {
        return { ok: false, reason: resolution.reason, workspaces: [ws] }
      }
      if (
        entry.kind === 'dirty' &&
        entry.authority === 'server' &&
        (!entry.environmentId ||
          !ports.layout.editorDrafts?.isPureClientEnvironment(entry.environmentId))
      ) {
        return { ok: false, reason: 'authority_mismatch', workspaces: [ws] }
      }
      if (entry.kind === 'dirty') {
        promotedBySourceAndKey.add(`${release.sourceWindowKey}\0${resourceKey}`)
        actions.push({
          kind: 'promote-dirty',
          release,
          resourceKey,
          entry,
          target: resolution.targets[0]!,
          movedTabIds: resolution.movedTabIds
        })
      } else {
        actions.push({
          kind: 'clear-clean',
          release,
          resourceKey,
          entry,
          targets: resolution.targets,
          movedTabIds: resolution.movedTabIds
        })
      }
    }
  }
  for (const [resourceKey, byTarget] of handoffs) {
    for (const [holdingWindowKey, active] of byTarget) {
      const ws = active.workspaceIdentity
      if (
        !changedWorkspaces.has(ws) ||
        promotedBySourceAndKey.has(`${holdingWindowKey}\0${resourceKey}`)
      ) {
        continue
      }
      const resolution = resolveDraftTransferDestination({
        entry: {
          kind: 'dirty',
          filePath: active.filePath,
          executionHostId: active.executionHostId,
          externalSshTargetId: active.externalSshTargetId,
          mode: active.mode,
          tabIds: active.tabIds
        },
        sourceWindowKey: holdingWindowKey,
        ws,
        layout: state.readWorkspace(ws),
        state,
        ports,
        applicableChanges,
        workspaceChanged: true
      })
      if (resolution.kind === 'defer') {
        continue
      }
      if (resolution.kind === 'veto') {
        if (!ports.windows.isLive(holdingWindowKey)) {
          continue
        }
        return { ok: false, reason: resolution.reason, workspaces: [ws] }
      }
      if (
        active.authority === 'server' &&
        (!active.environmentId ||
          !ports.layout.editorDrafts?.isPureClientEnvironment(active.environmentId))
      ) {
        return { ok: false, reason: 'authority_mismatch', workspaces: [ws] }
      }
      actions.push({
        kind: 'inherit-handoff',
        fromWindowKey: holdingWindowKey,
        resourceKey,
        handoff: active,
        target: resolution.targets[0]!,
        movedTabIds: resolution.movedTabIds,
        release: releaseBySource.get(holdingWindowKey)
      })
    }
  }
  return { ok: true, actions }
}

export type DraftFolds = {
  readonly workspace: WorkspaceIdentity
  readonly folds: readonly EditorTabFold[]
}

// Folded views leave the source with their draft but never become target tabs.
export function recordCommittedDraftFolds(
  actions: readonly PlannedTransferAction[],
  { workspace, folds }: DraftFolds
): void {
  for (const action of actions) {
    if (action.kind !== 'promote-dirty' || action.entry.workspaceIdentity !== workspace) {
      continue
    }
    for (const { tabId, survivorTabId } of folds) {
      if (action.movedTabIds.includes(survivorTabId) && action.entry.tabIds.includes(tabId)) {
        action.release.movedTabIds.add(tabId)
      }
    }
  }
}

export function applyPlannedDraftTransfersToMap(
  handoffs: Map<string, Map<string, ActiveDraftHandoff>>,
  actions: readonly PlannedTransferAction[],
  ports: WindowOwnershipPorts
): void {
  const draftPort = ports.layout.editorDrafts
  for (const action of actions) {
    if (action.release) {
      action.release.staged.delete(action.resourceKey)
      for (const tabId of action.movedTabIds) {
        action.release.movedTabIds.add(tabId)
      }
    }
    const { resourceKey } = action
    const sourceWindowKey =
      action.kind === 'inherit-handoff' ? action.fromWindowKey : action.release.sourceWindowKey
    const existingByTarget = handoffs.get(resourceKey)
    if (existingByTarget) {
      existingByTarget.delete(sourceWindowKey)
      if (existingByTarget.size === 0) {
        handoffs.delete(resourceKey)
      }
    }
    if (action.kind === 'clear-clean') {
      if (existingByTarget) {
        for (const target of action.targets) {
          existingByTarget.delete(target)
        }
        if (existingByTarget.size === 0) {
          handoffs.delete(resourceKey)
        }
      }
      if (action.entry.authority === 'server' && action.entry.environmentId) {
        draftPort?.clearPureClientDraft(
          action.entry.environmentId,
          sourceWindowKey,
          pureClientDraftTabKey(action.entry.worktreeId, action.entry.filePath, action.entry.mode)
        )
      }
      continue
    }
    const token = randomUUID()
    const targetWindowKey = action.target
    let byTarget = handoffs.get(resourceKey)
    if (!byTarget) {
      byTarget = new Map()
      handoffs.set(resourceKey, byTarget)
    }
    const src = action.kind === 'inherit-handoff' ? action.handoff : action.entry
    const dirtyContent =
      action.kind === 'inherit-handoff'
        ? action.handoff.draft.dirtyDraftContent
        : action.entry.dirtyDraftContent
    const diskSig =
      action.kind === 'inherit-handoff'
        ? action.handoff.draft.lastKnownDiskSignature
        : action.entry.lastKnownDiskSignature
    const draft: EditorDraft = {
      dirtyDraftContent: dirtyContent,
      ...(diskSig !== undefined ? { lastKnownDiskSignature: diskSig } : {}),
      handoffToken: token,
      handoffHostId: src.executionHostId
    }
    if (src.authority === 'server' && src.environmentId && dirtyContent !== undefined) {
      draftPort?.transferPureClientDraft(
        src.environmentId,
        sourceWindowKey,
        targetWindowKey,
        pureClientDraftTabKey(src.worktreeId, src.filePath, src.mode),
        toPersistedOverlayDraftFile({
          filePath: src.filePath,
          relativePath: src.relativePath,
          worktreeId: src.worktreeId,
          language: src.language,
          isPreview: src.isPreview,
          environmentId: src.environmentId,
          externalSshTargetId: src.externalSshTargetId,
          dirtyDraftContent: dirtyContent,
          lastKnownDiskSignature: diskSig
        })
      )
    }
    const draftKey =
      action.kind === 'inherit-handoff'
        ? action.handoff.draftKey
        : editorDraftKey(
            { filePath: src.filePath, runtimeEnvironmentId: src.environmentId ?? undefined },
            src.mode
          )
    byTarget.set(targetWindowKey, {
      token,
      authority: src.authority,
      workspaceIdentity: src.workspaceIdentity,
      environmentId: src.environmentId,
      executionHostId: src.executionHostId,
      ...(src.externalSshTargetId !== undefined
        ? { externalSshTargetId: src.externalSshTargetId }
        : {}),
      worktreeId: src.worktreeId,
      filePath: src.filePath,
      relativePath: src.relativePath,
      language: src.language,
      ...(src.isPreview ? { isPreview: true } : {}),
      mode: src.mode,
      tabIds: action.movedTabIds.length > 0 ? action.movedTabIds : src.tabIds,
      draftKey,
      targetWindowKey,
      draft
    })
  }
}
