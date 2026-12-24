import type { AppState } from '@/store/types'
import type { WorkspaceLayoutCache } from '@/store/workspace-layout/workspace-layout-cache'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { editorTabContent } from '@/store/slices/editor/tabs/editor-tab-open-through-layout-owner'
import { isEditorTabContentType } from '@/store/slices/editor/tabs/editor-tab-content-type'
import {
  hasUnsavedEditorView,
  previewProtected,
  reconcilePreview,
  releasePreviewProtection,
  trackEditorOpen,
  warnEditorIntentUnconfirmed
} from '@/store/slices/editor/tabs/editor-preview-protection'
import { sendLayoutApply } from '../commands/layout-apply-send'
import { resolveLayoutAuthority } from '../commands/editor-layout-authority'
import { isTabClosePending } from '../intents/layout-owner-pending-tabs'
import { editorDeparture, finishEditorDeparture } from '../../window-ownership/editor-release-scope'
import { previewReplaced, type EditorFrameEvidence } from './editor-frame-evidence'
import type { FrameSyncStore } from './layout-frame-stream'
import { editorContentIsReferenced } from '@/store/slices/editor/tabs/workspace-editor-files'
import { omitFileKeys } from '@/store/slices/editor/buffers/editor-draft-state'
import { editorBufferIdOfView } from '@/store/slices/editor/buffers/editor-buffer-views'
import { isolateEditorDraft } from './editor-draft-quarantine'
import {
  confirmAdoptedFrameDrafts,
  createFrameEditorDraftAdopter,
  type FrameEditorDraftAdopter
} from './frame-editor-draft-adoption'
import { noteFramedEditorTabsAdded } from '@/components/editor/view-state-handoff/tab-view-state-handoff-store'

type Verification = { recordId: string; paused: boolean; finish: () => void }
const verifying = new WeakMap<FrameSyncStore, Map<string, Verification>>()
const confirmedAdoptions = new WeakMap<FrameSyncStore, FrameEditorDraftAdopter>()

export function createEditorFrameRecoverySession(store: FrameSyncStore) {
  const adopter = createFrameEditorDraftAdopter(() => store.getState())
  return {
    reconcile: (
      before: AppState,
      keys: readonly string[],
      evidence: EditorFrameEvidence,
      drawn: (key: string) => boolean,
      cache?: WorkspaceLayoutCache
    ) => reconcileEditorFrame(before, store, keys, evidence, drawn, cache, adopter),
    release: () => adopter.reset(),
    close: () => {
      adopter.clear()
      disposeEditorFrameRecovery(store)
    }
  }
}

export function disposeEditorFrameRecovery(store: FrameSyncStore): void {
  const pending = verifying.get(store)
  if (pending) {
    for (const id of pending.keys()) {
      finishVerification(store, id)
    }
    verifying.delete(store)
  }
  const adopter = confirmedAdoptions.get(store)
  if (adopter) {
    adopter.clear()
    confirmedAdoptions.delete(store)
  }
}

function finishVerification(store: FrameSyncStore, id: string): void {
  const entry = verifying.get(store)?.get(id)
  if (entry) {
    verifying.get(store)?.delete(id)
    entry.finish()
    const state = store.getState()
    const remaining = state.editorBufferViews[entry.recordId]?.[0]
    if (entry.paused && remaining) {
      state.setRestoredEditorOwnerMigrationPending(remaining, false)
    }
  }
}

function isolateUnshown(store: FrameSyncStore, tab: Tab): void {
  const state = store.getState()
  if (editorContentIsReferenced(state, tab.entityId)) {
    return
  }
  isolateEditorDraft(state, tab, state)
  const removed = new Set([tab.entityId])
  store.setState({
    openFiles: state.openFiles.filter((file) => file.id !== tab.entityId),
    editorDrafts: omitFileKeys(state.editorDrafts, removed),
    frameEditorDraftsByFileId: omitFileKeys(state.frameEditorDraftsByFileId, removed)
  })
}

function recoverEditor(store: FrameSyncStore, tab: Tab, entry: Verification): void {
  const { worktreeId: workspace, entityId: fileId, contentType } = tab
  const state = store.getState()
  const current = () => verifying.get(store)?.get(fileId) === entry
  if (!current()) {
    return
  }
  const file = state.openFiles.find((candidate) => candidate.id === fileId)
  const abandon = () => {
    if (!current()) {
      return
    }
    const latest = store.getState()
    if (entry.recordId === editorBufferIdOfView(latest, fileId) && !isTabClosePending(tab.id)) {
      isolateUnshown(store, tab)
    }
    finishVerification(store, fileId)
    warnEditorIntentUnconfirmed()
  }
  if (
    !file ||
    !isEditorTabContentType(contentType) ||
    editorDeparture(tab) ||
    isTabClosePending(tab.id) ||
    entry.recordId !== editorBufferIdOfView(state, fileId) ||
    state.editorBufferDetached?.[fileId]?.retired
  ) {
    abandon()
    return
  }
  const authority = resolveLayoutAuthority(state, workspace, file)
  const environment = authority.kind === 'server' ? authority.route.environmentId : null
  if (
    authority.kind === 'unavailable' ||
    authority.kind === 'legacyMirror' ||
    (file.worktreeId === workspace && (file.runtimeEnvironmentId ?? null) !== environment)
  ) {
    abandon()
    return
  }
  const groups = state.groupsByWorktree[workspace]
  const groupId =
    groups?.find((group) => group.id === tab.groupId)?.id ?? groups?.[0]?.id ?? tab.groupId
  const sent = sendLayoutApply(
    state,
    workspace,
    {
      type: 'openEditorTab',
      tabId: tab.id,
      fileId,
      contentType,
      groupId,
      ...editorTabContent(file, workspace)
    },
    {
      recoverEditor: true,
      asToday: abandon,
      refused: abandon,
      apply: (result) => {
        if (!current()) {
          return
        }
        const latest = store.getState()
        const restored = latest.unifiedTabsByWorktree[workspace]?.find(
          (candidate) =>
            candidate.id === result.tabId &&
            candidate.entityId === fileId &&
            candidate.contentType === contentType
        )
        if (result.editorDisposition || !restored) {
          abandon()
          return
        }
        finishVerification(store, fileId)
        if (restored.isPreview) {
          latest.makePreviewFilePermanent(fileId, restored.id)
        }
      }
    }
  )
  if (!sent) {
    abandon()
  }
}

function verifyReplacement(store: FrameSyncStore, tab: Tab): void {
  const state = store.getState()
  const fileId = tab.entityId
  const pending = verifying.get(store) ?? new Map<string, Verification>()
  if (pending.has(fileId) || editorContentIsReferenced(state, fileId)) {
    return
  }
  const entry = {
    recordId: editorBufferIdOfView(state, fileId),
    paused: state.setRestoredEditorOwnerMigrationPending(fileId, true),
    finish: trackEditorOpen(tab.worktreeId, tab.id, tab.groupId)
  }
  pending.set(fileId, entry)
  verifying.set(store, pending)
  queueMicrotask(() => recoverEditor(store, tab, entry))
}

export function reconcileEditorFrame(
  before: AppState,
  store: FrameSyncStore,
  keys: readonly string[],
  evidence: EditorFrameEvidence,
  drawn: (key: string) => boolean,
  cache?: WorkspaceLayoutCache,
  streamAdopter?: FrameEditorDraftAdopter
): void {
  const after = store.getState()
  noteFramedEditorTabsAdded(before, after, keys)
  if (evidence.snapshot) {
    for (const [workspace, tabs] of Object.entries(after.unifiedTabsByWorktree)) {
      if (drawn(workspace)) {
        tabs.forEach((tab) => reconcilePreview(tab, true))
      }
    }
  }
  for (const key of keys) {
    const current = after.unifiedTabsByWorktree[key] ?? []
    const ids = new Map(current.map((tab) => [tab.id, tab.entityId]))
    const previous = before.unifiedTabsByWorktree[key] ?? []
    for (const tab of current) {
      reconcilePreview(tab, false)
      if (isEditorTabContentType(tab.contentType)) {
        finishVerification(store, tab.entityId)
      }
    }
    for (const tab of previous) {
      if (ids.get(tab.id) === tab.entityId || !isEditorTabContentType(tab.contentType)) {
        continue
      }
      const departure = editorDeparture(tab)
      const protectedView = previewProtected(tab)
      const replaced = !departure && previewReplaced(tab, previous, current)
      const transferred = departure?.matches(before)
      finishEditorDeparture(tab)
      releasePreviewProtection(tab)
      if (
        isTabClosePending(tab.id) ||
        transferred ||
        editorContentIsReferenced(after, tab.entityId)
      ) {
        continue
      }
      const file = after.openFiles.find((entry) => entry.id === tab.entityId)
      if (replaced && file && (protectedView || hasUnsavedEditorView(after, file))) {
        verifyReplacement(store, tab)
        continue
      }
      const baseline = before.frameEditorDraftsByFileId?.[tab.entityId]
      const source = before.openFiles.find((candidate) => candidate.id === tab.entityId)
      const unchanged =
        !baseline?.locallyEdited &&
        baseline?.draft?.dirtyDraftContent === before.editorDrafts[tab.entityId]
      if (
        !departure &&
        !replaced &&
        unchanged &&
        (evidence.removedTab(tab) || (source && evidence.draftCleared(source)))
      ) {
        continue
      }
      if (!file) {
        isolateEditorDraft(before, tab, after)
      } else if (protectedView || hasUnsavedEditorView(after, file)) {
        isolateUnshown(store, tab)
      }
    }
  }
  if (cache) {
    let adopter = streamAdopter ?? confirmedAdoptions.get(store)
    if (!adopter) {
      adopter = createFrameEditorDraftAdopter(() => store.getState())
      confirmedAdoptions.set(store, adopter)
    }
    if (evidence.snapshot) {
      adopter.onSnapshot()
    }
    confirmAdoptedFrameDrafts(store.getState(), cache, keys, adopter)
  }
}
