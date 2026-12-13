import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import type { InlineChatEligibilityStoreState } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import type { FileContent } from '@/components/editor/loading/editor-panel-content-types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import type { LargeDiffRenderLimit } from '../../../../../../shared/source-control/diff/large-diff-render-limit'
import { isUtf8ByteLengthWithinLimit } from '../../../../../../shared/text/utf8-byte-limits'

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
  if (typeof liveDraft !== 'string' || liveDraft.length > MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES) {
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
  if (!fileContent) {
    return {
      loadFailed: false,
      stale: false,
      disabled: true,
      baselineTrusted: false,
      requiresProvenLiveDraft: false
    }
  }
  if (typeof fileContent.loadError === 'string' && fileContent.loadError.length > 0) {
    return {
      loadFailed: true,
      stale: false,
      disabled: true,
      baselineTrusted: false,
      requiresProvenLiveDraft: false
    }
  }
  if (fileContent.isStale !== true) {
    return {
      loadFailed: false,
      stale: false,
      disabled: false,
      baselineTrusted: true,
      requiresProvenLiveDraft: false
    }
  }
  const liveDraft = staleLiveDraft ?? readEffectiveDraftTextForOpenFile(state, openFile)
  const hasProvenLiveDraft =
    openFile.readOnly !== true && isStaleLiveDraftWithinByteLimit(liveDraft, draftLimitCache)
  return {
    loadFailed: false,
    stale: !hasProvenLiveDraft,
    disabled: !hasProvenLiveDraft,
    baselineTrusted: false,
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
  if (Object.hasOwn(drafts, openFile.id)) {
    return drafts[openFile.id]
  }
  if (
    openFile.mode === 'markdown-preview' &&
    openFile.markdownPreviewSourceFileId &&
    Object.hasOwn(drafts, openFile.markdownPreviewSourceFileId)
  ) {
    return drafts[openFile.markdownPreviewSourceFileId]
  }
  const bufferId = state.editorBufferIdOf?.[openFile.id]
  const siblings = bufferId ? state.editorBufferViews?.[bufferId] : undefined
  if (siblings) {
    for (const siblingId of siblings) {
      if (Object.hasOwn(drafts, siblingId)) {
        return drafts[siblingId]
      }
    }
  }
  return undefined
}

export function buildDiffViewerInlineChatSelectionMeta(args: {
  readonly relativePath: string
  readonly originalRelativePath?: string
  readonly language?: string | null
  readonly worktreeId?: string | null
  readonly viewStateId?: string | null
  readonly modelOwnerKey?: string
  readonly runtimeEnvironmentId?: string | null
  readonly effectiveSideBySide: boolean
  readonly baseDisabled: boolean
  readonly originalDisabled: boolean
  readonly modifiedDisabled: boolean
  readonly modifiedRequireProvenLiveDraft?: boolean
  readonly baselineText?: string | null
}) {
  const shared = {
    ...(args.modelOwnerKey ? { fileId: args.modelOwnerKey } : {}),
    ...(args.runtimeEnvironmentId !== undefined
      ? { runtimeEnvironmentId: args.runtimeEnvironmentId }
      : {})
  }
  return {
    relativePath: args.relativePath,
    originalRelativePath: args.originalRelativePath,
    language: args.language,
    worktreeId: args.worktreeId,
    viewStateId: args.viewStateId,
    effectiveDiffLayout: args.effectiveSideBySide ? ('side-by-side' as const) : ('inline' as const),
    modifiedRequireProvenLiveDraft: args.modifiedRequireProvenLiveDraft === true,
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

export type DiffViewerProps = {
  modelKey: string
  /** Open-file ID that owns the models, so closing the file releases every view scope. */
  modelOwnerKey?: string
  originalModelKey?: string
  modifiedModelKey?: string
  originalContent: string
  modifiedContent: string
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
  onSave?: (content: string) => Promise<boolean> | void
  largeDiffRenderLimit?: LargeDiffRenderLimit
  // Render-limited IPC bodies are blank placeholders, never saveable drafts.
  largeDiffSaveContentAvailable?: boolean
  inlineChatBaselineText?: string | null
  inlineChatDisabled?: boolean
  inlineChatOriginalDisabled?: boolean
  inlineChatModifiedDisabled?: boolean
  inlineChatModifiedRequireLiveDraft?: boolean
  inlineChatViewStateId?: string | null
}
