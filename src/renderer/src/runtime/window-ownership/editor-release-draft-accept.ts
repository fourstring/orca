import type { AppState } from '@/store/types'
import { parseExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { getDiskBaselineSignature } from '../../../../shared/file-write/disk-baseline-signature'
import type { ReleaseEditorDraftEntry } from '../../../../shared/window-ownership/window-ownership-contracts'
import {
  editorFileKey,
  editorTabFile
} from '../../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import { sameEditorResource } from '../../../../shared/workspace-layout/editor-tabs/editor-resource-identity'
import { pureClientDraftTabKey } from '../../../../shared/workspace-session/pure-client-desktop-overlay'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { isEditorTabContentType } from '@/store/slices/editor/tabs/editor-tab-content-type'
import { editorPlacementIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import { hasUnsavedEditorView } from '@/store/slices/editor/tabs/editor-preview-protection'
import { canAutoSaveOpenFile } from '@/components/editor/autosave/editor-autosave'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { resolveLayoutAuthority } from '../workspace-layout/commands/editor-layout-authority'
import { layoutFrameWorkspace } from '../workspace-layout/frames/layout-frame-workspaces'
import { isTabClosePending } from '../workspace-layout/intents/layout-owner-pending-tabs'
import {
  flushPureClientDesktopOverlays,
  forgetPureClientDepartedDrafts
} from '../workspace-layout/server/pure-client-desktop-overlay-registry'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { effectiveFrameEditorHost } from '@/store/workspace-layout/frames/frame-editor-record-identity'
import {
  draftResourceKey,
  isCleanBaselineMatch,
  type BuildReleaseEditorDraftsResult
} from './editor-release-draft-handoff'

type AcceptedReleaseDrafts = {
  readonly byResource: ReadonlyMap<string, ReleaseEditorDraftEntry>
  readonly byTabAddress: ReadonlyMap<string, ReleaseEditorDraftEntry>
}

const acceptedReleases = new Map<string, AcceptedReleaseDrafts>()

export function markReleaseDraftsAccepted(
  transferId: string,
  entries: readonly ReleaseEditorDraftEntry[]
): void {
  const byResource = new Map<string, ReleaseEditorDraftEntry>()
  const byTabAddress = new Map<string, ReleaseEditorDraftEntry>()
  for (const entry of entries) {
    byResource.set(
      draftResourceKey(
        entry.environmentId,
        entry.executionHostId,
        entry.worktreeId,
        entry.filePath,
        entry.mode
      ),
      entry
    )
    for (const tabId of entry.tabIds) {
      byTabAddress.set(`${entry.worktreeId}\0${tabId}`, entry)
    }
  }
  acceptedReleases.set(transferId, { byResource, byTabAddress })
}

export function hasAcceptedReleaseDraft(
  state: AppState,
  tab: Tab,
  file: OpenFile,
  transferId: string
): boolean | null {
  const accepted = acceptedReleases.get(transferId)
  if (!accepted) {
    return null
  }
  const text = state.editorDrafts?.[file.id]
  const mode: 'edit' | 'diff' = file.mode === 'diff' ? 'diff' : 'edit'
  const hostId = effectiveFrameEditorHost(file, tab.executionHostId)
  const entry = accepted.byResource.get(
    draftResourceKey(
      file.runtimeEnvironmentId ?? null,
      hostId,
      file.worktreeId,
      file.filePath,
      mode
    )
  )
  return Boolean(
    entry &&
    entry.kind === 'dirty' &&
    entry.tabIds.includes(tab.id) &&
    file.worktreeId === tab.worktreeId &&
    text !== undefined &&
    entry.dirtyDraftContent === text &&
    entry.lastKnownDiskSignature === file.lastKnownDiskSignature
  )
}

function desktopHasDraft(state: AppState, tab: Tab, file: OpenFile): boolean {
  const text = state.editorDrafts[file.id]
  if (
    !file.isDirty &&
    text !== undefined &&
    file.lastKnownDiskSignature === getDiskBaselineSignature(text)
  ) {
    return true
  }
  if (
    file.mode !== 'edit' ||
    file.worktreeId !== tab.worktreeId ||
    !file.isDirty ||
    file.pendingOwnerMigration ||
    file.mirroredFromRuntimeSession ||
    file.runtimeEnvironmentId ||
    state.editorBufferDetached[file.id] ||
    resolveLayoutAuthority(state, tab.worktreeId, file).kind !== 'local'
  ) {
    return false
  }
  const layout = layoutFrameWorkspace(tab.worktreeId)
  const shown = layout?.tabs.find(
    (entry) => entry.id === tab.id && entry.entityId === file.id && entry.kind === 'editor'
  )
  const record = layout && editorTabFile(layout, file.id)
  if (
    !shown ||
    parseExecutionHostId(shown.executionHostId)?.kind === 'runtime' ||
    !record ||
    record.readOnly ||
    (file.operationProvenance && getOpenFileExecutionHostId(file) !== shown.executionHostId) ||
    !sameEditorResource(record, file, shown.executionHostId)
  ) {
    return false
  }
  const accepted = layout?.editorDrafts?.[editorFileKey(record)]
  return (
    accepted?.dirtyDraftContent !== undefined &&
    accepted.dirtyDraftContent === text &&
    accepted.lastKnownDiskSignature === file.lastKnownDiskSignature
  )
}

export function hasAcceptedDraftOrLocalFrame(
  state: AppState,
  tab: Tab,
  file: OpenFile,
  transferId: string
): boolean {
  if (isCleanBaselineMatch(file, state.editorDrafts?.[file.id])) {
    return true
  }
  const accepted = hasAcceptedReleaseDraft(state, tab, file, transferId)
  return accepted !== null ? accepted : desktopHasDraft(state, tab, file)
}

export function forgetAcceptedDepartureTab(transferId: string, tabAddress: string): void {
  const accepted = acceptedReleases.get(transferId)?.byTabAddress.get(tabAddress)
  if (accepted && accepted.authority === 'server' && accepted.environmentId) {
    forgetPureClientDepartedDrafts(accepted.environmentId, [
      pureClientDraftTabKey(accepted.worktreeId, accepted.filePath, accepted.mode)
    ])
  }
}

export function clearAcceptedReleaseDrafts(transferId?: string): void {
  if (transferId) {
    acceptedReleases.delete(transferId)
  } else {
    acceptedReleases.clear()
  }
}

export function hasUnconfirmedDirtyEditorInWindow(
  state: AppState,
  isConfirmedDeparture: (tab: Tab) => boolean
): boolean {
  const placements = editorPlacementIndex(state.unifiedTabsByWorktree ?? {})
  for (const file of state.openFiles ?? []) {
    if (!canAutoSaveOpenFile(file)) {
      continue
    }
    const text = state.editorDrafts?.[file.id]
    if (!hasUnsavedEditorView(state, file) || isCleanBaselineMatch(file, text)) {
      continue
    }
    const workspaces = placements.workspacesByEntityId.get(file.id)
    if (!workspaces?.size) {
      return true
    }
    for (const key of workspaces) {
      for (const tab of state.unifiedTabsByWorktree[key] ?? []) {
        if (
          tab.entityId === file.id &&
          isEditorTabContentType(tab.contentType) &&
          !isTabClosePending(tab.id) &&
          !isConfirmedDeparture(tab)
        ) {
          return true
        }
      }
    }
  }
  return false
}

export async function submitReleaseDraftsForAcceptance(params: {
  readonly readState: () => AppState
  readonly build: (state: AppState) => BuildReleaseEditorDraftsResult
  readonly transferId: string
  readonly stillCurrent: (state: AppState) => boolean
  readonly hasFailed: () => boolean
  readonly markFailed: () => void
  readonly track: (label: string, work: Promise<unknown>) => Promise<void>
}): Promise<void> {
  const currentState = params.readState()
  const built = params.build(currentState)
  if (!built.ok) {
    params.markFailed()
    return
  }
  if (built.pureClientEnvIds.length > 0) {
    await params.track(
      'overlay-flush',
      flushPureClientDesktopOverlays(built.pureClientEnvIds, currentState)
    )
  }
  if (params.hasFailed() || !params.stillCurrent(params.readState())) {
    return
  }
  const accept = window.api?.ownership?.acceptReleaseDrafts
  if (!accept || built.entries.length === 0) {
    return
  }
  let accepted = false
  await params.track(
    'desktop-draft-accept',
    accept({ transferId: params.transferId, entries: built.entries }).then((res) => {
      accepted = Boolean(res?.ok)
      return accepted
    })
  )
  if (accepted && !params.hasFailed() && params.stillCurrent(params.readState())) {
    markReleaseDraftsAccepted(params.transferId, built.entries)
  } else if (accepted) {
    params.markFailed()
  }
}
