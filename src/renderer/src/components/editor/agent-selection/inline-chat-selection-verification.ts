import type {
  InlineChatDirtyBufferPayload,
  InlineChatLineRange,
  InlineChatViewTarget
} from '../../../../../shared/inline-chat/inline-chat-types'
import { flushPendingEditorBuffer } from '@/components/editor/save/flush/editor-pending-flush'
import { buildInlineChatDirtyBufferPayload } from '@/components/inline-chat/inline-chat-buffer-projection'
import { useAppStore } from '@/store/index'
import {
  findInlineChatSource,
  inlineChatSourceKey,
  isCurrentInlineChatSection
} from '@/store/slices/inline-chat/inline-chat-draft-source'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { publishedIndexOid } from '../loading/editor-panel-content-types'
import { sameSectionOwner } from '@/store/slices/inline-chat/inline-chat-store-keys'
import {
  EMPTY_EDITOR_BUFFER_VIEW_INDEX,
  type EditorBufferViewIndex
} from '@/store/slices/editor/buffers/editor-buffer-views'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/inline-chat-store-types'
import type { ResolvedInlineChatSelectionEligibility } from './inline-chat-selection-eligibility'

export type BuildInlineChatDirtyBufferResult =
  | { readonly ok: true; readonly dirtyBuffer: InlineChatDirtyBufferPayload | undefined }
  | { readonly ok: false }

export function isCurrentSectionSelection(eligible: ResolvedInlineChatSelectionEligibility) {
  const { section, viewTarget, hostId, openFile, liveText } = eligible
  if (!section || viewTarget.kind === 'commit') {
    return true
  }
  const state = useAppStore.getState()
  if (!openFile || !isCurrentInlineChatSection(state, eligible)) {
    return false
  }
  const target = resolveInlineChatRpcTarget(hostId)
  const revision =
    target?.kind === 'environment' ? getRuntimeEnvironmentRevision(target.environmentId) : undefined
  const source = findInlineChatSource(
    inlineChatSourceKey(eligible),
    openFile.filePath,
    section.viewStateId,
    revision,
    section
  )
  return (
    !!source?.baselineKey &&
    (viewTarget.kind === 'index'
      ? !!section.indexOid &&
        section.indexOid === publishedIndexOid(state, openFile, eligible.filePath)
      : liveText === source.liveText)
  )
}

export type InlineChatOfferOwnerSnapshot = {
  readonly section?: ResolvedInlineChatSelectionEligibility['section']
  readonly hostId: ResolvedInlineChatSelectionEligibility['hostId']
  readonly worktree: string
  readonly fileId: string | null
  readonly filePath: string
  readonly surfaceKind: InlineChatSurfaceKind
  readonly viewTargetKey: string
}

export function serializeInlineChatSelectionViewTargetKey(
  viewTarget: InlineChatViewTarget
): string {
  switch (viewTarget.kind) {
    case 'folder':
      return 'folder'
    case 'commit':
      return `commit:${viewTarget.commitSha}`
    case 'index':
      return `index:${viewTarget.headSha ?? ''}`
    case 'working-tree':
      return `working-tree:${viewTarget.headSha ?? ''}`
  }
}

export function doesInlineChatOwnerMatchSnapshot(
  eligible: ResolvedInlineChatSelectionEligibility,
  snapshot: InlineChatOfferOwnerSnapshot
): boolean {
  return (
    eligible.hostId === snapshot.hostId &&
    sameSectionOwner(eligible.section, snapshot.section) &&
    eligible.worktree === snapshot.worktree &&
    eligible.fileId === snapshot.fileId &&
    eligible.filePath === snapshot.filePath &&
    eligible.surfaceKind === snapshot.surfaceKind &&
    serializeInlineChatSelectionViewTargetKey(eligible.viewTarget) === snapshot.viewTargetKey
  )
}

export function buildInlineChatDirtyBufferSafely(input: {
  readonly viewTarget: InlineChatViewTarget
  readonly isDiffOriginalSide: boolean
  readonly isDirty?: boolean
  readonly baselineText: string | null | undefined
  readonly liveText: string | null | undefined
  readonly range: InlineChatLineRange
}): BuildInlineChatDirtyBufferResult {
  if (
    input.isDiffOriginalSide ||
    (input.viewTarget.kind !== 'working-tree' && input.viewTarget.kind !== 'folder')
  ) {
    return { ok: true, dirtyBuffer: undefined }
  }
  if (input.liveText === null || input.liveText === undefined) {
    return input.isDirty === true ? { ok: false } : { ok: true, dirtyBuffer: undefined }
  }
  try {
    return {
      ok: true,
      dirtyBuffer: buildInlineChatDirtyBufferPayload({
        baselineText: input.baselineText,
        liveText: input.liveText,
        range: input.range
      })
    }
  } catch {
    return { ok: false }
  }
}

export function flushInlineChatDirtySourceIfRegistered(fileId: string | null): void {
  if (!fileId) {
    return
  }
  const state = useAppStore.getState()
  const viewIndex: EditorBufferViewIndex =
    state.editorBufferIdOf && state.editorBufferViews
      ? { editorBufferIdOf: state.editorBufferIdOf, editorBufferViews: state.editorBufferViews }
      : EMPTY_EDITOR_BUFFER_VIEW_INDEX
  flushPendingEditorBuffer(viewIndex, fileId)
}

export { doesInlineChatSelectionMatchBufferText } from '../../../../../shared/inline-chat/inline-chat-path-validation'
