import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import type { editor } from 'monaco-editor'
import { ScrollType } from 'monaco-editor/esm/vs/editor/common/standalone/standaloneEnums.js'
import { cancelDiffReveal, settleDiffReveal } from '@/components/inline-chat/diff-limit-registry'
import type {
  InlineChatRevealAnchorRequest,
  InlineChatRevealAnchorOutcome
} from '@/components/inline-chat/reveal-contract'
import { COMBINED_DIFF_VIEWPORT_SELECTOR } from '../../combined-diff/scroll-viewport/combined-diff-viewport'
import type { InlineChatEligibilityStoreState } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import type { FileContent } from '@/components/editor/loading/editor-panel-content-types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { hasBareCarriageReturn } from '../../../../../../shared/inline-chat/inline-chat-path-validation'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import type { LargeDiffRenderLimit } from '../../../../../../shared/source-control/diff/large-diff-render-limit'
import { isUtf8ByteLengthWithinLimit } from '../../../../../../shared/text/utf8-byte-limits'
import type { EditorSaveCallOptions } from '../../save/queue/editor-save-receipt'

export type DiffContentTargetFreshness = {
  readonly loadFailed: boolean
  readonly originalStale: boolean
  readonly modifiedStale: boolean
  readonly originalDisabled: boolean
  readonly modifiedDisabled: boolean
  readonly modifiedBaselineTrusted: boolean
  readonly modifiedRequiresProvenLiveDraft: boolean
  readonly chosenModifiedBaselineText: string | null
}

export type FileContentTargetFreshness = {
  readonly loadFailed: boolean
  readonly stale: boolean
  readonly disabled: boolean
  readonly baselineTrusted: boolean
  readonly requiresProvenLiveDraft: boolean
}

export type StaleDraftByteLimitCache = {
  text?: string
  withinLimit?: boolean
}

export function isStaleLiveDraftWithinByteLimit(
  liveDraft: string | undefined,
  cache?: StaleDraftByteLimitCache
): boolean {
  if (
    typeof liveDraft !== 'string' ||
    liveDraft.length > MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES ||
    hasBareCarriageReturn(liveDraft)
  ) {
    return false
  }
  if (cache && cache.text === liveDraft && cache.withinLimit !== undefined) {
    return cache.withinLimit
  }
  const withinLimit = isUtf8ByteLengthWithinLimit(liveDraft, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  if (cache) {
    cache.text = liveDraft
    cache.withinLimit = withinLimit
  }
  return withinLimit
}

const INVALID_FILE_FRESHNESS: FileContentTargetFreshness = {
  loadFailed: false,
  stale: false,
  disabled: true,
  baselineTrusted: false,
  requiresProvenLiveDraft: false
}

export function resolveFileContentTargetFreshness(args: {
  readonly state: Pick<
    InlineChatEligibilityStoreState,
    'editorDrafts' | 'editorBufferIdOf' | 'editorBufferViews'
  >
  readonly openFile: OpenFile
  readonly fileContent: FileContent | undefined
  readonly staleLiveDraft?: string | undefined
  readonly draftLimitCache?: StaleDraftByteLimitCache
}): FileContentTargetFreshness {
  const { state, openFile, fileContent, staleLiveDraft, draftLimitCache } = args
  if (!fileContent || fileContent.loadError) {
    return { ...INVALID_FILE_FRESHNESS, loadFailed: Boolean(fileContent?.loadError) }
  }
  if (fileContent.isStale !== true && !hasBareCarriageReturn(fileContent.content)) {
    return { ...INVALID_FILE_FRESHNESS, disabled: false, baselineTrusted: true }
  }
  const liveDraft = staleLiveDraft ?? readEffectiveDraftTextForOpenFile(state, openFile)
  const hasProvenLiveDraft =
    openFile.readOnly !== true && isStaleLiveDraftWithinByteLimit(liveDraft, draftLimitCache)
  return {
    ...INVALID_FILE_FRESHNESS,
    stale: !hasProvenLiveDraft,
    disabled: !hasProvenLiveDraft,
    requiresProvenLiveDraft: hasProvenLiveDraft
  }
}

export function readEffectiveDraftTextForOpenFile(
  state: Pick<
    InlineChatEligibilityStoreState,
    'editorDrafts' | 'editorBufferIdOf' | 'editorBufferViews'
  >,
  openFile: Pick<OpenFile, 'id' | 'mode' | 'markdownPreviewSourceFileId'>
): string | undefined {
  const drafts = state.editorDrafts
  if (!drafts) {
    return undefined
  }
  const preview = openFile.mode === 'markdown-preview' && openFile.markdownPreviewSourceFileId
  const bufferId = state.editorBufferIdOf?.[openFile.id]
  const siblings = bufferId ? state.editorBufferViews?.[bufferId] : null
  const ids = [openFile.id, ...(preview ? [preview] : []), ...(siblings ?? [])]
  const id = ids.find((candidate) => Object.hasOwn(drafts, candidate))
  return id === undefined ? undefined : drafts[id]
}

export function buildDiffViewerInlineChatSelectionMeta(args: {
  readonly fileRepoHeadSha?: string
  readonly relativePath: string
  readonly originalRelativePath?: string
  readonly language?: string | null
  readonly worktreeId?: string | null
  readonly viewStateId?: string | null
  readonly modelOwnerKey?: string
  readonly runtimeEnvironmentId?: string | null
  readonly effectiveSideBySide: boolean | null
  readonly baseDisabled: boolean
  readonly originalDisabled: boolean
  readonly modifiedDisabled: boolean
  readonly modifiedRequireProvenLiveDraft?: boolean
  readonly baselineText?: string | null
  readonly readModifiedModelFileText?: (model: editor.ITextModel) => string
}) {
  const shared = {
    fileId: args.modelOwnerKey,
    runtimeEnvironmentId: args.runtimeEnvironmentId,
    fileRepoHeadSha: args.fileRepoHeadSha
  }
  return {
    relativePath: args.relativePath,
    originalRelativePath: args.originalRelativePath,
    language: args.language,
    worktreeId: args.worktreeId,
    viewStateId: args.viewStateId,
    effectiveDiffLayout: args.effectiveSideBySide ? ('side-by-side' as const) : ('inline' as const),
    modifiedRequireProvenLiveDraft: args.modifiedRequireProvenLiveDraft === true,
    readModifiedModelFileText: args.readModifiedModelFileText,
    originalInlineChat: {
      ...shared,
      ...(args.baseDisabled || args.originalDisabled || !args.effectiveSideBySide
        ? { disabled: true }
        : {})
    },
    modifiedInlineChat: {
      ...shared,
      ...(args.baseDisabled || args.modifiedDisabled ? { disabled: true } : {}),
      ...(args.baselineText !== undefined ? { baselineText: args.baselineText } : {})
    }
  }
}

export type DiffRevealEditor = Pick<
  editor.ICodeEditor,
  | 'setSelection'
  | 'revealLineInCenter'
  | 'focus'
  | 'getTopForLineNumber'
  | 'getContainerDomNode'
  | 'getScrollTop'
> & {
  getModel(): Pick<editor.ITextModel, 'getLineCount'> | null
  getContentHeight?(): number
  getVisibleRanges(): readonly { startLineNumber: number; endLineNumber: number }[]
}

export async function revealDiffInlineChatAnchor(
  diff: {
    getOriginalEditor(): DiffRevealEditor
    getModifiedEditor(): DiffRevealEditor
    getLineChanges?(): unknown
  } | null,
  request: InlineChatRevealAnchorRequest,
  sideBySide: boolean | null,
  signal?: AbortSignal
): Promise<InlineChatRevealAnchorOutcome> {
  cancelDiffReveal(diff)
  if (request.isUnifiedOriginalOnly || (request.side === 'original' && sideBySide === false)) {
    return { handled: false, reason: 'requires-side-by-side' }
  }
  if (!diff || sideBySide === null || signal?.aborted) {
    return { handled: false, reason: 'unavailable' }
  }
  if (request.anchor.resolution.kind !== 'anchored') {
    return { handled: false, reason: 'unanchored' }
  }
  const modified = diff.getModifiedEditor()
  const target = request.side === 'original' ? diff.getOriginalEditor() : modified
  const model = target.getModel()
  const peer = request.side === 'original' ? modified : diff.getOriginalEditor()
  const peerModel = peer.getModel()
  const { startLine, startCol, endLine, endCol } = request.range
  if (!model || startLine < 1 || endLine > model.getLineCount()) {
    return { handled: false, reason: 'unavailable' }
  }
  const node = target.getContainerDomNode()
  const viewport = request.sectionKey ? node.closest(COMBINED_DIFF_VIEWPORT_SELECTOR) : null
  let selected = false
  let expanded = false
  return settleDiffReveal(diff, signal, () => {
    if (!node.isConnected || target.getModel() !== model || peer.getModel() !== peerModel) {
      return false
    }
    if (diff.getLineChanges?.() === null) {
      return null
    }
    if (!selected) {
      selected = true
      target.setSelection({
        startLineNumber: startLine,
        startColumn: startCol,
        endLineNumber: endLine,
        endColumn: endCol
      })
    }
    if (
      !expanded &&
      request.expandHiddenRegions &&
      'showAllUnchangedRegions' in diff &&
      typeof diff.showAllUnchangedRegions === 'function' &&
      startLine > 1 &&
      target.getTopForLineNumber(startLine) === target.getTopForLineNumber(startLine - 1)
    ) {
      expanded = true
      diff.showAllUnchangedRegions()
    }
    if (
      viewport &&
      modified.getContainerDomNode().clientHeight + 1 < (modified.getContentHeight?.() ?? 0)
    ) {
      return null
    }
    target.revealLineInCenter(startLine, ScrollType.Immediate)
    if (
      !target
        .getVisibleRanges()
        .some((range) => range.startLineNumber <= startLine && startLine <= range.endLineNumber)
    ) {
      return null
    }
    if (viewport) {
      const offset = () =>
        node.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top +
        target.getTopForLineNumber(startLine) -
        target.getScrollTop()
      viewport.scrollTop += offset() - viewport.clientHeight / 2
      if (offset() < 0 || offset() >= viewport.clientHeight) {
        return null
      }
    }
    target.focus()
    return true
  })
}

export type DiffViewerProps = {
  modelKey: string
  /** Open-file ID that owns the models, so closing the file releases every view scope. */
  modelOwnerKey?: string
  /** Pane scope ID for pendingEditorFocusRequest matching; distinct from composite modelKey. */
  viewStateId?: string
  originalModelKey?: string
  modifiedModelKey?: string
  originalContent: string
  modifiedContent: string
  modifiedContentIsDraft?: boolean
  savedContent?: string
  language: string
  filePath: string
  originalFilePath?: string
  relativePath: string
  originalRelativePath?: string
  sideBySide: boolean
  editable?: boolean
  // Hosted review dialogs may have no workspace for local comments.
  worktreeId?: string
  workspaceRootPath?: string
  /** The diff's tab; its review notes belong to the copy it names. */
  noteSource?: WorkspaceResource
  /** Optional LSP-only workspace scope for compare modals that must not enable review-comment actions. */
  lspScope?: { worktreeId?: string; noteSource?: WorkspaceResource }
  onAddLineComment?: (args: {
    lineNumber: number
    startLine?: number
    body: string
  }) => Promise<boolean>
  commentableLineNumbers?: readonly number[]
  addLineCommentLabel?: string
  addLineCommentPlaceholder?: string
  onContentChange?: (content: string) => void
  onSave?: (content: string, options?: EditorSaveCallOptions) => Promise<boolean> | boolean | void
  largeDiffRenderLimit?: LargeDiffRenderLimit
  // Render-limited IPC bodies are blank placeholders, never saveable drafts.
  largeDiffSaveContentAvailable?: boolean
  /** Dispose the synthetic Monaco model pair on unmount for transient dialogs not owned by openFiles. */
  disposeModelsOnUnmount?: boolean
  inlineChatBaselineText?: string | null
  fileRepoHeadSha?: string
  inlineChatDisabled?: boolean
  inlineChatOriginalDisabled?: boolean
  inlineChatModifiedDisabled?: boolean
  inlineChatModifiedRequireLiveDraft?: boolean
  inlineChatViewStateId?: string | null
}
