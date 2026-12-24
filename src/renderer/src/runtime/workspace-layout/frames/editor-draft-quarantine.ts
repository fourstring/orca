import { discardEditorGenerations } from '@/components/editor/save/flush/editor-discard-epoch'
import { resolveEditorModelOwner } from '@/components/editor/model-lifetime/identity/editor-model-owner'
import {
  editorBufferIdOfView,
  editorBufferSiblingViewIds
} from '@/store/slices/editor/buffers/editor-buffer-views'
import type { AppState } from '@/store/types'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'

export type IsolatedDraft = Readonly<{
  recordId: string
  workspace: string
  owner: string
  host: string
  environment: string | null
  path: string
  signature?: string
  text: string
}>

let drafts: readonly IsolatedDraft[] = []
let reviewOpen = false
const listeners = new Set<() => void>()

export function isolatedDrafts(): readonly IsolatedDraft[] {
  return drafts
}

export function subscribeIsolatedDrafts(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function isolatedDraftReviewOpen(): boolean {
  return reviewOpen
}

export function setIsolatedDraftReviewOpen(open: boolean): void {
  const next = open && drafts.length > 0
  if (reviewOpen !== next) {
    reviewOpen = next
    listeners.forEach((listener) => listener())
  }
}

export function canCloseWithIsolatedDrafts(): boolean {
  if (!drafts.length) {
    return true
  }
  setIsolatedDraftReviewOpen(true)
  return false
}

export function discardIsolatedDraft(draft: IsolatedDraft): void {
  if (drafts.includes(draft)) {
    drafts = drafts.filter((entry) => entry !== draft)
    if (!drafts.length) {
      reviewOpen = false
    }
    listeners.forEach((listener) => listener())
  }
}

export function isolateEditorDraft(state: AppState, tab: Tab, remaining: AppState): void {
  const file = state.openFiles.find((entry) => entry.id === tab.entityId)
  const text = state.editorDrafts[tab.entityId]
  if (!file || text === undefined) {
    return
  }
  const recordId = editorBufferIdOfView(state, file.id)
  const siblings = editorBufferSiblingViewIds(state, file.id)
  if (
    siblings.some(
      (id) =>
        id !== file.id &&
        remaining.editorBufferIdOf[id] === recordId &&
        remaining.editorDrafts[id] === text &&
        remaining.openFiles.some((view) => view.id === id)
    )
  ) {
    return
  }
  discardEditorGenerations(recordId, siblings)
  const owner = resolveEditorModelOwner(file, state)
  const draft: IsolatedDraft = {
    recordId,
    workspace: tab.worktreeId,
    owner: file.worktreeId,
    host: owner.hostId ?? tab.executionHostId ?? 'unknown',
    environment: owner.environmentId,
    path: file.filePath,
    signature: file.lastKnownDiskSignature,
    text
  }
  if (
    drafts.some(
      (entry) =>
        entry.recordId === recordId &&
        entry.workspace === draft.workspace &&
        entry.host === draft.host &&
        entry.environment === draft.environment &&
        entry.owner === draft.owner &&
        entry.path === draft.path &&
        entry.signature === draft.signature &&
        entry.text === text
    )
  ) {
    return
  }
  drafts = [...drafts, draft]
  listeners.forEach((listener) => listener())
}
