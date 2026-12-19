import { resolveVerifiedInlineChatHostId } from '@/components/editor/agent-selection/inline-chat-selection-host-verification'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import {
  EMPTY_EDITOR_BUFFER_VIEW_INDEX,
  editorBufferSiblingViewIds,
  type EditorBufferViewIndex
} from '../editor/buffers/editor-buffer-views'
import type { OpenFile } from '../editor/types/open-file'
import type { AppState } from '../../types'

export type ScopedEditorDraftsStoreState = WorktreeOperationRouteState &
  Pick<AppState, 'openFiles' | 'editorDrafts'> &
  Partial<Pick<AppState, 'editorBufferIdOf' | 'editorBufferViews'>>

const EMPTY_SCOPED_EDITOR_DRAFTS: Record<string, string> = Object.freeze({})

function addBufferSelfAndSiblings(
  viewIndex: EditorBufferViewIndex,
  candidateIds: Set<string>,
  fileId: string
): void {
  candidateIds.add(fileId)
  for (const siblingId of editorBufferSiblingViewIds(viewIndex, fileId)) {
    candidateIds.add(siblingId)
  }
}

/**
 * Selects only the `editorDrafts` entries relevant to `activeFile` (itself, verified linked or
 * path-matched Markdown edit sources, and all corresponding split-buffer siblings).
 */
export function selectScopedEditorDraftsForOpenFile(
  state: ScopedEditorDraftsStoreState,
  activeFile: Pick<
    OpenFile,
    | 'id'
    | 'mode'
    | 'worktreeId'
    | 'relativePath'
    | 'markdownPreviewSourceFileId'
    | 'runtimeEnvironmentId'
  >
): Record<string, string> {
  const drafts = state.editorDrafts
  const viewIndex: EditorBufferViewIndex =
    state.editorBufferIdOf && state.editorBufferViews
      ? { editorBufferIdOf: state.editorBufferIdOf, editorBufferViews: state.editorBufferViews }
      : EMPTY_EDITOR_BUFFER_VIEW_INDEX
  const candidateIds = new Set<string>()
  addBufferSelfAndSiblings(viewIndex, candidateIds, activeFile.id)

  if (activeFile.mode === 'markdown-preview') {
    const ownerHostId = resolveVerifiedInlineChatHostId(state, activeFile.worktreeId, activeFile)
    const linkedSourceId = activeFile.markdownPreviewSourceFileId?.trim() || null
    if (linkedSourceId) {
      const linkedFile = state.openFiles.find((candidate) => candidate.id === linkedSourceId)
      const linkedMatchesOwner =
        !linkedFile ||
        (linkedFile.worktreeId === activeFile.worktreeId &&
          (ownerHostId === null ||
            resolveVerifiedInlineChatHostId(state, linkedFile.worktreeId, linkedFile) ===
              ownerHostId))
      if (linkedMatchesOwner) {
        addBufferSelfAndSiblings(viewIndex, candidateIds, linkedFile?.id ?? linkedSourceId)
      }
    } else {
      for (const candidate of state.openFiles) {
        if (
          candidate.mode === 'edit' &&
          candidate.worktreeId === activeFile.worktreeId &&
          candidate.relativePath === activeFile.relativePath &&
          (ownerHostId === null ||
            resolveVerifiedInlineChatHostId(state, candidate.worktreeId, candidate) === ownerHostId)
        ) {
          addBufferSelfAndSiblings(viewIndex, candidateIds, candidate.id)
        }
      }
    }
  }

  let scoped: Record<string, string> | null = null
  for (const id of candidateIds) {
    if (Object.hasOwn(drafts, id)) {
      scoped ??= {}
      scoped[id] = drafts[id]
    }
  }
  return scoped ?? EMPTY_SCOPED_EDITOR_DRAFTS
}
