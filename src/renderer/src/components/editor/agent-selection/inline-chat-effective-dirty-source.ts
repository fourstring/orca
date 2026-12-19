import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { InlineChatViewTarget } from '../../../../../shared/inline-chat/inline-chat-types'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import {
  EMPTY_EDITOR_BUFFER_VIEW_INDEX,
  editorBufferSiblingViewIds,
  type EditorBufferViewIndex
} from '@/store/slices/editor/buffers/editor-buffer-views'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { resolveVerifiedInlineChatHostId } from './inline-chat-selection-host-verification'

export type EffectiveDirtySourceState = WorktreeOperationRouteState &
  Pick<AppState, 'openFiles'> &
  Partial<Pick<AppState, 'editorDrafts' | 'editorBufferIdOf' | 'editorBufferViews'>>

export type EffectiveDirtySourceContext = {
  readonly sourceFileId?: string | null
  readonly liveText?: string | null
  readonly isDirty?: boolean
}

export type ResolvedEffectiveDirtySource = {
  readonly isDirty: boolean
  readonly dirtySourceFileId: string | null
  readonly liveText: string | undefined
}

function getEditorBufferViewIndex(state: EffectiveDirtySourceState): EditorBufferViewIndex {
  return state.editorBufferIdOf && state.editorBufferViews
    ? { editorBufferIdOf: state.editorBufferIdOf, editorBufferViews: state.editorBufferViews }
    : EMPTY_EDITOR_BUFFER_VIEW_INDEX
}

function addSiblingAndSelfIds(
  viewIndex: EditorBufferViewIndex,
  candidateIds: Set<string>,
  fileId: string
): void {
  for (const siblingId of editorBufferSiblingViewIds(viewIndex, fileId)) {
    candidateIds.add(siblingId)
  }
  candidateIds.add(fileId)
}

/**
 * Resolve effective dirtiness, canonical dirty source file ID, and live draft text across
 * linked markdown-preview sources and shared editor buffer views. Treats `liveText: null` as absent.
 */
export function resolveEffectiveDirtySource(args: {
  readonly state: EffectiveDirtySourceState
  readonly openFile: OpenFile | null
  readonly context: EffectiveDirtySourceContext | null | undefined
  readonly viewTarget: InlineChatViewTarget
  readonly isDiffOriginalSide: boolean
  readonly hostId: ExecutionHostId
}): ResolvedEffectiveDirtySource {
  const { state, openFile, context, viewTarget, isDiffOriginalSide, hostId } = args
  if (isDiffOriginalSide || (viewTarget.kind !== 'working-tree' && viewTarget.kind !== 'folder')) {
    return { isDirty: false, dirtySourceFileId: null, liveText: undefined }
  }

  const explicitLiveText = typeof context?.liveText === 'string' ? context.liveText : undefined
  const drafts = state.editorDrafts
  const viewIndex = getEditorBufferViewIndex(state)
  const candidateIds = new Set<string>()
  let primarySourceFileId: string | null = openFile?.id ?? null

  if (!openFile) {
    const linkedSourceId = context?.sourceFileId?.trim() || null
    if (linkedSourceId) {
      const linkedFile = state.openFiles.find((candidate) => candidate.id === linkedSourceId)
      const linkedMatchesHost =
        !linkedFile ||
        resolveVerifiedInlineChatHostId(state, linkedFile.worktreeId, linkedFile) === hostId
      if (linkedMatchesHost) {
        primarySourceFileId = linkedFile?.id ?? linkedSourceId
        addSiblingAndSelfIds(viewIndex, candidateIds, primarySourceFileId)
      }
    }
    if (candidateIds.size === 0) {
      return {
        isDirty: context?.isDirty === true || explicitLiveText !== undefined,
        dirtySourceFileId: null,
        liveText: explicitLiveText
      }
    }
  } else if (openFile.mode === 'markdown-preview') {
    const linkedSourceId =
      openFile.markdownPreviewSourceFileId?.trim() || context?.sourceFileId?.trim() || null
    if (linkedSourceId) {
      const anyLinkedSourceFile = state.openFiles.find(
        (candidate) => candidate.id === linkedSourceId
      )
      const linkedSourceMatchesOwner =
        !anyLinkedSourceFile ||
        (anyLinkedSourceFile.worktreeId === openFile.worktreeId &&
          resolveVerifiedInlineChatHostId(
            state,
            anyLinkedSourceFile.worktreeId,
            anyLinkedSourceFile
          ) === hostId)
      if (linkedSourceMatchesOwner) {
        primarySourceFileId = anyLinkedSourceFile?.id ?? linkedSourceId
        addSiblingAndSelfIds(viewIndex, candidateIds, primarySourceFileId)
      }
    } else {
      const pathMatchedSources = state.openFiles.filter(
        (candidate) =>
          candidate.mode === 'edit' &&
          candidate.worktreeId === openFile.worktreeId &&
          candidate.relativePath === openFile.relativePath &&
          resolveVerifiedInlineChatHostId(state, candidate.worktreeId, candidate) === hostId
      )
      if (pathMatchedSources.length > 0) {
        primarySourceFileId = pathMatchedSources[0].id
        for (const source of pathMatchedSources) {
          addSiblingAndSelfIds(viewIndex, candidateIds, source.id)
        }
      }
    }
    candidateIds.add(openFile.id)
  } else {
    addSiblingAndSelfIds(viewIndex, candidateIds, openFile.id)
  }

  let draftText: string | undefined
  if (drafts) {
    for (const id of candidateIds) {
      if (Object.hasOwn(drafts, id)) {
        draftText = drafts[id]
        break
      }
    }
  }

  const anyLinkedFileDirty = state.openFiles.some(
    (candidate) => candidateIds.has(candidate.id) && candidate.isDirty === true
  )
  const liveText = explicitLiveText ?? draftText
  const isDirty =
    context?.isDirty === true ||
    openFile?.isDirty === true ||
    anyLinkedFileDirty ||
    draftText !== undefined

  return {
    isDirty,
    dirtySourceFileId: primarySourceFileId,
    liveText
  }
}
