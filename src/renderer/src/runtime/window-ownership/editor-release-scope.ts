import type { AppState } from '@/store/types'
import type { WorkspaceIdentity } from '../../../../shared/window-ownership/window-claims'
import type { OwnershipReleaseSettledNotice } from '../../../../shared/window-ownership/window-ownership-contracts'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { isEditorTabContentType } from '@/store/slices/editor/tabs/editor-tab-content-type'
import { editorPlacementIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import {
  hasUnsavedEditorView,
  inEditorRelease,
  relatedEditorViews,
  warnEditorIntentUnconfirmed,
  type EditorReleaseScope
} from '@/store/slices/editor/tabs/editor-preview-protection'
import { hasPendingEditorBufferChange } from '@/components/editor/save/flush/editor-pending-flush'
import { canAutoSaveOpenFile } from '@/components/editor/autosave/editor-autosave'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import {
  editorTransferHeld,
  hasEditorTransferHold,
  holdEditorTransfers,
  releaseEditorTransferFiles,
  releaseEditorTransfers,
  watchEditorTransferSettlement
} from './editor-transfer-hold'
import {
  buildReleaseEditorDraftsFromTabs,
  type BuildReleaseEditorDraftsResult
} from './editor-release-draft-handoff'
import {
  clearAcceptedReleaseDrafts,
  forgetAcceptedDepartureTab,
  hasAcceptedDraftOrLocalFrame,
  hasUnconfirmedDirtyEditorInWindow as hasUnconfirmedDirtyInState,
  markReleaseDraftsAccepted
} from './editor-release-draft-accept'

export { markReleaseDraftsAccepted, type BuildReleaseEditorDraftsResult }

type Departure = { transferId: string; matches: (current: AppState) => boolean; entityId: string }
const departures = new Map<string, Departure>()
const address = (tab: Tab) => `${tab.worktreeId}\0${tab.id}`

export function departingEditors(state: AppState, scope: EditorReleaseScope): Tab[] {
  return [...scope.keys].flatMap((key) =>
    (state.unifiedTabsByWorktree[key] ?? []).filter(
      (tab) => isEditorTabContentType(tab.contentType) && inEditorRelease(scope, tab)
    )
  )
}

export function editorReleaseFileIds(state: AppState, scope: EditorReleaseScope): string[] {
  const ids = new Set(departingEditors(state, scope).map((tab) => tab.entityId))
  if (!scope.tabIds?.length && !scope.groupIds?.length) {
    for (const file of state.openFiles) {
      if (scope.keys.has(file.worktreeId)) {
        ids.add(file.id)
      }
    }
  }
  return [...ids]
}

export function captureDepartureVersion(
  state: AppState,
  ids: readonly string[]
): (current: AppState) => boolean {
  const versions = ids.map((id) => {
    const file = state.openFiles.find((entry) => entry.id === id)
    return {
      id,
      record: state.editorBufferIdOf?.[id],
      text: state.editorDrafts?.[id],
      file
    }
  })
  return (current) =>
    versions.every(({ id, record, text, file }) => {
      const latest = current.openFiles.find((entry) => entry.id === id)
      return (
        !!file &&
        !!latest &&
        current.editorBufferIdOf?.[id] === record &&
        current.editorDrafts?.[id] === text &&
        latest.worktreeId === file.worktreeId &&
        latest.filePath === file.filePath &&
        latest.runtimeEnvironmentId === file.runtimeEnvironmentId &&
        getOpenFileExecutionHostId(latest) === getOpenFileExecutionHostId(file) &&
        latest.lastKnownDiskSignature === file.lastKnownDiskSignature &&
        latest.isDirty === file.isDirty &&
        !hasPendingEditorBufferChange(current, id)
      )
    })
}

function writableDeparture(state: AppState, scope: EditorReleaseScope): Set<string> | null {
  const tabs = departingEditors(state, scope)
  const moving = new Set(tabs.map(address))
  const writable = new Set<string>()
  for (const tab of tabs) {
    const file = state.openFiles.find((entry) => entry.id === tab.entityId)
    if (!file || !canAutoSaveOpenFile(file)) {
      continue
    }
    for (const view of relatedEditorViews(state, file)) {
      if (canAutoSaveOpenFile(view)) {
        writable.add(view.id)
      }
    }
  }
  const placements = editorPlacementIndex(state.unifiedTabsByWorktree)
  for (const id of writable) {
    for (const key of placements.workspacesByEntityId.get(id) ?? []) {
      const tabs = state.unifiedTabsByWorktree[key] ?? []
      if (
        tabs.some(
          (tab) =>
            tab.entityId === id &&
            isEditorTabContentType(tab.contentType) &&
            !moving.has(address(tab))
        )
      ) {
        return null
      }
    }
  }
  return writable
}

export function beginEditorDeparture(
  state: AppState,
  scope: EditorReleaseScope,
  transferId: string
): boolean {
  const files = writableDeparture(state, scope)
  return !!files && holdEditorTransfers(transferId, files)
}

export function buildReleaseEditorDrafts(
  state: AppState,
  scope: EditorReleaseScope,
  workspaces: readonly WorkspaceIdentity[]
): BuildReleaseEditorDraftsResult {
  return buildReleaseEditorDraftsFromTabs({
    state,
    scope,
    workspaces,
    tabs: departingEditors(state, scope),
    writableOk: writableDeparture(state, scope) !== null
  })
}

export function hasUnconfirmedDirtyEditorInWindow(state: AppState): boolean {
  return hasUnconfirmedDirtyInState(state, (tab) => Boolean(editorDeparture(tab)?.matches(state)))
}

export function recordEditorDeparture(
  state: AppState,
  scope: EditorReleaseScope,
  transferId: string
): boolean {
  const tabs = departingEditors(state, scope)
  const writable = writableDeparture(state, scope)
  if (!writable || [...writable].some((id) => !editorTransferHeld(id, transferId))) {
    return false
  }
  for (const tab of tabs) {
    const file = state.openFiles.find((entry) => entry.id === tab.entityId)
    if (
      !file ||
      (canAutoSaveOpenFile(file) &&
        hasUnsavedEditorView(state, file) &&
        !hasAcceptedDraftOrLocalFrame(state, tab, file, transferId))
    ) {
      return false
    }
  }
  watchEditorTransferSettlement(transferId, (result) => {
    if (result.status === 'committed') {
      settleEditorDeparture({
        transferId,
        outcome: 'committed',
        ...(result.movedTabIds ? { movedTabIds: result.movedTabIds } : {}),
        ...(result.unmovedTabIds ? { unmovedTabIds: result.unmovedTabIds } : {})
      })
    } else if (result.status === 'aborted') {
      settleEditorDeparture({ transferId, outcome: 'aborted' })
    } else if (result.status === 'unconfirmed') {
      settleEditorDeparture({ transferId, outcome: 'unconfirmed' })
    }
  })
  for (const tab of tabs) {
    const current = captureDepartureVersion(state, [tab.entityId])
    departures.set(address(tab), {
      transferId,
      matches: (latest) =>
        current(latest) &&
        (!writable.has(tab.entityId) || editorTransferHeld(tab.entityId, transferId)),
      entityId: tab.entityId
    })
  }
  return true
}

export function editorDeparture(tab: Tab): Departure | undefined {
  const entry = departures.get(address(tab))
  return entry?.entityId === tab.entityId ? entry : undefined
}

export function finishEditorDeparture(tab: Tab): void {
  const entry = editorDeparture(tab)
  departures.delete(address(tab))
  if (entry) {
    forgetAcceptedDepartureTab(entry.transferId, address(tab))
  }
  if (entry && ![...departures.values()].some((other) => other.transferId === entry.transferId)) {
    clearAcceptedReleaseDrafts(entry.transferId)
    releaseEditorTransfers(entry.transferId)
  }
}

export function cancelEditorDeparture(transferId?: string): void {
  releaseEditorTransfers(transferId)
  clearAcceptedReleaseDrafts(transferId)
  for (const [key, entry] of departures) {
    if (!transferId || entry.transferId === transferId) {
      departures.delete(key)
    }
  }
}

function hasActiveDepartureForTransfer(transferId: string): boolean {
  if (hasEditorTransferHold(transferId)) {
    return true
  }
  for (const entry of departures.values()) {
    if (entry.transferId === transferId) {
      return true
    }
  }
  return false
}

/** Settle a release freeze against desktop's committed, aborted, or unconfirmed outcome. */
export function settleEditorDeparture(
  notice: OwnershipReleaseSettledNotice,
  currentState?: AppState
): void {
  const { transferId, outcome } = notice
  if (outcome === 'aborted') {
    cancelEditorDeparture(transferId)
    return
  }
  if (outcome === 'unconfirmed') {
    const hadActive = hasActiveDepartureForTransfer(transferId)
    cancelEditorDeparture(transferId)
    if (hadActive) {
      warnEditorIntentUnconfirmed()
    }
    return
  }
  const unmovedSet = new Set(notice.unmovedTabIds ?? [])
  const movedSet = notice.movedTabIds?.length ? new Set(notice.movedTabIds) : null
  const releasedEntityIds = new Set<string>()
  const remainingEntityIds = new Set<string>()
  for (const [addr, entry] of departures.entries()) {
    if (entry.transferId !== transferId) {
      continue
    }
    const sep = addr.indexOf('\0')
    const wsKey = sep === -1 ? '' : addr.slice(0, sep)
    const tabId = sep === -1 ? addr : addr.slice(sep + 1)
    const explicitUnmoved =
      unmovedSet.has(tabId) || (movedSet !== null && unmovedSet.size > 0 && !movedSet.has(tabId))
    const alreadyVanished =
      currentState !== undefined &&
      !(currentState.unifiedTabsByWorktree?.[wsKey] ?? []).some((tab) => tab.id === tabId)
    if (explicitUnmoved || alreadyVanished) {
      departures.delete(addr)
      if (alreadyVanished && !explicitUnmoved) {
        forgetAcceptedDepartureTab(transferId, addr)
      }
      releasedEntityIds.add(entry.entityId)
    } else {
      remainingEntityIds.add(entry.entityId)
    }
  }
  if (remainingEntityIds.size === 0) {
    clearAcceptedReleaseDrafts(transferId)
    releaseEditorTransfers(transferId)
    return
  }
  const filesToRelease = new Set<string>()
  for (const entityId of releasedEntityIds) {
    if (!remainingEntityIds.has(entityId)) {
      filesToRelease.add(entityId)
    }
  }
  if (filesToRelease.size > 0) {
    releaseEditorTransferFiles(transferId, filesToRelease)
  }
}
