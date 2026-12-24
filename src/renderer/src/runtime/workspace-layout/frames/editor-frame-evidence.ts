import type { WorkspaceLayoutChangeFrame } from '../../../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { canReplacePreviewContentType } from '../../../../../shared/workspace-layout/tab-groups/tab-order'
import { editorFileKey } from '../../../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import type { WorkspaceLayoutCache } from '@/store/workspace-layout/workspace-layout-cache'
import { flushClosingEditorBuffers } from '@/components/editor/save/flush/editor-pending-flush'
import { isEditorTabContentType } from '@/store/slices/editor/tabs/editor-tab-content-type'
import { editorDeparture } from '../../window-ownership/editor-release-scope'
import { isTabClosePending } from '../intents/layout-owner-pending-tabs'
import {
  previewProtected,
  replacedByProposal
} from '@/store/slices/editor/tabs/editor-preview-protection'

export class EditorFrameEvidence {
  private readonly cleared = new Map<string, Set<string>>()
  private readonly removed = new Map<string, Set<string>>()
  snapshot = false

  observe(frame: WorkspaceLayoutChangeFrame): void {
    if (frame.type === 'snapshot') {
      this.cleared.clear()
      this.removed.clear()
      this.snapshot = true
    } else if (frame.type === 'records') {
      for (const change of frame.workspaces) {
        if (change.change !== 'records') {
          this.cleared.delete(change.key)
          this.removed.delete(change.key)
          continue
        }
        for (const [map, edits] of [
          [this.cleared, change.editorDrafts],
          [this.removed, change.tabs]
        ] as const) {
          if (edits?.removed?.length) {
            const ids = map.get(change.key) ?? new Set<string>()
            map.set(change.key, ids)
            edits.removed.forEach((id) => ids.add(id))
          }
        }
        for (const draft of change.editorDrafts?.set ?? []) {
          this.cleared.get(change.key)?.delete(draft.key)
        }
        for (const tab of change.tabs?.set ?? []) {
          this.removed.get(change.key)?.delete(tab.id)
        }
      }
    } else {
      this.cleared.delete(frame.key)
      this.removed.delete(frame.key)
    }
  }

  draftCleared(file: OpenFile): boolean {
    const key = editorFileKey({
      filePath: file.filePath,
      runtimeEnvironmentId: file.runtimeEnvironmentId ?? undefined
    })
    return this.cleared.get(file.worktreeId)?.has(key) === true
  }

  removedTab(tab: Tab): boolean {
    return this.removed.get(tab.worktreeId)?.has(tab.id) === true
  }
}

export function flushRemovedEditorBuffers(
  state: AppState,
  cache: WorkspaceLayoutCache,
  keys: readonly string[]
): void {
  const removed = new Set<string>()
  for (const key of keys) {
    const previous = state.unifiedTabsByWorktree[key]
    if (!previous?.length) {
      continue
    }
    const shown = new Map(cache[key]?.tabs.map((tab) => [tab.id, tab.entityId]))
    for (const tab of previous) {
      if (
        isEditorTabContentType(tab.contentType) &&
        shown.get(tab.id) !== tab.entityId &&
        !isTabClosePending(tab.id)
      ) {
        removed.add(tab.entityId)
      }
    }
  }
  if (removed.size) {
    flushClosingEditorBuffers(state, removed)
  }
}

export function previewRemovalAtRisk(
  tab: Tab,
  previous: readonly Tab[],
  current: readonly Tab[],
  evidence?: EditorFrameEvidence
): boolean {
  if (isTabClosePending(tab.id) || editorDeparture(tab)) {
    return false
  }
  return (
    previewReplaced(tab, previous, current) || (!evidence?.removedTab(tab) && previewProtected(tab))
  )
}

export function previewReplaced(
  tab: Tab,
  previous: readonly Tab[],
  current: readonly Tab[]
): boolean {
  if (
    tab.isPreview &&
    current.some(
      (entry) =>
        entry.groupId === tab.groupId &&
        entry.isPreview &&
        canReplacePreviewContentType(entry.contentType, tab.contentType) &&
        !previous.some((old) => old.id === entry.id)
    )
  ) {
    return true
  }
  return replacedByProposal(tab, current)
}
