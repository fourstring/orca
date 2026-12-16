import type { editor as monacoEditor } from 'monaco-editor'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import { useAppStore } from '@/store/index'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/inline-chat-store-types'
import type { VerifiedInlineChatSelectionTarget } from '@/components/inline-chat/inline-chat-surface-registry'
import type { FloatingInlineChatOffer } from './editor-selection-agent-menu-state'
import type { CapturedInlineChatSelection } from './inline-chat-monaco-selection-reader'
import {
  resolveInlineChatSelectionEligibility,
  type InlineChatSelectionContext
} from './inline-chat-selection-eligibility'
import {
  buildInlineChatDirtyBufferSafely,
  digestInlineChatContent,
  doesInlineChatOwnerMatchSnapshot,
  doesInlineChatSelectionMatchBufferText,
  flushInlineChatDirtySourceIfRegistered,
  isCurrentSectionSelection,
  isInlineChatBufferCompatibleWithSource,
  readMonacoModelValue,
  readMonacoModelValueWithBom,
  serializeInlineChatSelectionViewTargetKey,
  type BuildInlineChatDirtyBufferResult,
  type InlineChatOfferOwnerSnapshot
} from './inline-chat-selection-verification'

export {
  buildInlineChatDirtyBufferSafely,
  doesInlineChatOwnerMatchSnapshot,
  doesInlineChatSelectionMatchBufferText,
  flushInlineChatDirtySourceIfRegistered,
  isInlineChatBufferCompatibleWithSource,
  readMonacoModelValue,
  readMonacoModelValueWithBom,
  type BuildInlineChatDirtyBufferResult,
  type InlineChatOfferOwnerSnapshot
}

function closeUnusableInlineChatDraft(draftId: string, fileId: string | null): void {
  const store = useAppStore.getState()
  const current = store.inlineChatFloatingWindow
  if (current?.mode === 'draft' && current.draftId === draftId) {
    store.closeInlineChatFloatingWindow()
    return
  }
  if (fileId) {
    const hidden = store.inlineChatHiddenByFileId[fileId]
    if (hidden?.mode === 'draft' && hidden.draftId === draftId) {
      store.clearInlineChatFileMemory(fileId)
    }
  }
}

export type MonacoInlineChatBindingEditor = Pick<
  monacoEditor.IStandaloneCodeEditor,
  | 'getModel'
  | 'getSelection'
  | 'getContainerDomNode'
  | 'getScrolledVisiblePosition'
  | 'addAction'
  | 'onDidFocusEditorText'
> &
  Partial<Pick<monacoEditor.IStandaloneCodeEditor, 'onDidFocusEditorWidget'>> & {
    createContextKey: <T extends monacoEditor.ContextKeyValue = boolean>(
      key: string,
      defaultValue: T
    ) => Pick<monacoEditor.IContextKey<T>, 'set'>
  }

export type OpenInlineChatFromSelectionArgs = {
  readonly selection: CapturedInlineChatSelection
  readonly viewStateId?: string | null
  readonly context?: InlineChatSelectionContext | null
  readonly defaultSurfaceKind?: InlineChatSurfaceKind
  /** Verified live buffer text for dirty sources (never disk text). */
  readonly getFallbackLiveText?: () => string | null | undefined
  /** Optional rendered text that a dirty live buffer must still match (e.g. Preview DOM). */
  readonly expectedDirtyContent?: string
  /** Optional exact mounted model text verified at selection capture time (for commit/index or Monaco). */
  readonly expectedBufferText?: string
  /** Optional BOM-preserving model text fallback for clean proof hashing when baselineText is absent. */
  readonly expectedBufferWithBomText?: string
  /** When true, baseline is stale so selection must be backed by a proven <= 1 MiB live draft matching the mounted model. */
  readonly requireProvenLiveDraft?: boolean
  /** Optional owner snapshot captured when a floating offer was created. */
  readonly expectedOwner?: InlineChatOfferOwnerSnapshot
}

/**
 * Validate Spec §1 & host guards, flush pending edits for writable dirty sources, verify
 * `expectedDirtyContent` & owner identity, and build optional dirtyBuffer safely (refusing to
 * anchor dirty sources to disk if live text is missing or stale). Shared by T3.3a draft open
 * and T3.4 whole-anchor re-anchor so both paths enforce identical invariants.
 */
export function resolveVerifiedInlineChatSelectionPayload(
  args: OpenInlineChatFromSelectionArgs
): VerifiedInlineChatSelectionTarget | null {
  if (
    args.selection.selectedRawText.trim().length === 0 ||
    !isUtf8ByteLengthWithinLimit(args.selection.selectedRawText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  ) {
    return null
  }
  let state = useAppStore.getState()
  let eligible = resolveInlineChatSelectionEligibility({
    state,
    relativePath: args.selection.relativePath,
    worktreeId: args.selection.worktreeId,
    side: args.selection.side,
    defaultSurfaceKind: args.defaultSurfaceKind,
    context: args.context
  })
  if (!eligible) {
    return null
  }
  if (args.expectedOwner && !doesInlineChatOwnerMatchSnapshot(eligible, args.expectedOwner)) {
    return null
  }

  const isWritable = (e: NonNullable<typeof eligible>) =>
    !e.isDiffOriginalSide &&
    (e.viewTarget.kind === 'working-tree' || e.viewTarget.kind === 'folder')
  let isWritableTarget = isWritable(eligible)
  if (isWritableTarget && eligible.dirtySourceFileId) {
    flushInlineChatDirtySourceIfRegistered(eligible.dirtySourceFileId)
    state = useAppStore.getState()
    eligible = resolveInlineChatSelectionEligibility({
      state,
      relativePath: args.selection.relativePath,
      worktreeId: args.selection.worktreeId,
      side: args.selection.side,
      defaultSurfaceKind: args.defaultSurfaceKind,
      context: args.context
    })
    if (
      !eligible ||
      (args.expectedOwner && !doesInlineChatOwnerMatchSnapshot(eligible, args.expectedOwner))
    ) {
      return null
    }
    isWritableTarget = isWritable(eligible)
  }

  if (!isCurrentSectionSelection(eligible)) {
    return null
  }
  const fallbackLiveText =
    !args.requireProvenLiveDraft &&
    isWritableTarget &&
    eligible.isDirty &&
    eligible.liveText === undefined
      ? (args.getFallbackLiveText?.() ?? undefined)
      : undefined
  const liveText = eligible.liveText ?? fallbackLiveText

  if (args.requireProvenLiveDraft) {
    if (
      !isWritableTarget ||
      typeof liveText !== 'string' ||
      !isUtf8ByteLengthWithinLimit(liveText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES) ||
      args.expectedBufferText !== liveText
    ) {
      return null
    }
  }

  if (
    isWritableTarget &&
    args.expectedDirtyContent !== undefined &&
    (eligible.isDirty
      ? liveText !== args.expectedDirtyContent
      : typeof eligible.baselineText === 'string' &&
        args.expectedDirtyContent !== eligible.baselineText)
  ) {
    return null
  }

  // Always verify selectedRawText against the verified buffer text post-flush so a pending flush
  // or stale model can never emit mismatched coordinates/rawText/fingerprint.
  const isDirtySelection = args.requireProvenLiveDraft === true || eligible.isDirty
  const cleanBufferText = args.expectedBufferWithBomText ?? args.expectedBufferText
  const verifiedBufferText = isWritableTarget
    ? isDirtySelection
      ? liveText
      : (liveText ?? eligible.baselineText ?? cleanBufferText)
    : (eligible.baselineText ?? cleanBufferText)
  const isMarkdownSurface =
    eligible.surfaceKind === 'markdown-preview' || eligible.surfaceKind === 'rich-markdown'
  const stripBom = !(isWritableTarget && isDirtySelection && !isMarkdownSurface)
  const { range, selectedRawText } = args.selection
  if (
    !isInlineChatBufferCompatibleWithSource(
      args.expectedBufferText,
      eligible,
      args.requireProvenLiveDraft === true,
      liveText
    ) ||
    (typeof verifiedBufferText === 'string' &&
      !doesInlineChatSelectionMatchBufferText(verifiedBufferText, range, selectedRawText, stripBom))
  ) {
    return null
  }

  const dirtyResult = buildInlineChatDirtyBufferSafely({
    viewTarget: eligible.viewTarget,
    isDiffOriginalSide: eligible.isDiffOriginalSide,
    isDirty: args.requireProvenLiveDraft ? true : eligible.isDirty,
    baselineText: args.requireProvenLiveDraft ? null : eligible.baselineText,
    liveText,
    range: args.selection.range
  })
  if (!dirtyResult.ok) {
    return null
  }
  const proofText =
    typeof eligible.baselineText === 'string'
      ? eligible.baselineText
      : (cleanBufferText ?? verifiedBufferText)
  return {
    eligible,
    selection: args.selection,
    contentDigest:
      !dirtyResult.dirtyBuffer && proofText !== undefined
        ? digestInlineChatContent(proofText).catch(() => null)
        : undefined,
    dirtyBuffer: dirtyResult.dirtyBuffer
  }
}

export function openVerifiedInlineChatSelection(
  verified: VerifiedInlineChatSelectionTarget,
  viewStateId?: string | null
): boolean {
  const { eligible, selection, dirtyBuffer } = verified
  if (!isCurrentSectionSelection(eligible)) {
    return false
  }
  const state = useAppStore.getState()
  const draftId = createNonSecureContextUuid()
  const draft = {
    draftId,
    proof: { contentDigest: verified.contentDigest, viewStateId: viewStateId ?? eligible.fileId },
    hostId: eligible.hostId,
    worktree: eligible.worktree,
    worktreeId: eligible.worktreeId,
    fileId: eligible.fileId,
    filePath: eligible.filePath,
    section: eligible.section,
    viewTarget: eligible.viewTarget,
    resolutionKey: eligible.resolutionKey,
    surfaceKind: eligible.surfaceKind,
    anchorRect: selection.anchorRect,
    range: selection.range,
    selectedRawText: selection.selectedRawText,
    selectedVisibleText: selection.selectedVisibleText,
    visibleTextOccurrence: selection.visibleTextOccurrence,
    mdBlockStartLine: selection.mdBlockStartLine,
    mdBlockEndLine: selection.mdBlockEndLine,
    languageId: selection.languageId,
    isDiffOriginalSide: eligible.isDiffOriginalSide,
    ...(dirtyBuffer ? { dirtyBuffer } : {})
  }
  state.openInlineChatDraft(draft, viewStateId ?? null)
  const opened = useAppStore.getState().inlineChatFloatingWindow
  if (opened?.mode !== 'draft' || opened.draftId !== draftId) {
    return false
  }
  if (eligible.capabilities === undefined) {
    const close = () => closeUnusableInlineChatDraft(draftId, eligible.fileId)
    void state.loadInlineChatCapabilities(eligible.hostId).then((capabilities) => {
      if (!capabilities.supported) {
        close()
      }
    }, close)
  }
  return true
}

/**
 * Validate Spec §1 & host guards, flush pending edits for writable dirty sources, build
 * optional dirtyBuffer safely (refusing to anchor dirty sources to disk if live text is missing
 * or stale), open an Inline Chat draft with a fresh explicit `draftId`, and auto-close if lazy
 * capability probe returns unsupported.
 */
export function openInlineChatFromSelection(args: OpenInlineChatFromSelectionArgs): boolean {
  const verified = resolveVerifiedInlineChatSelectionPayload(args)
  return verified ? openVerifiedInlineChatSelection(verified, args.viewStateId) : false
}

export type BuildInlineChatFloatingOfferArgs = {
  readonly relativePath: string
  readonly worktreeId: string | null | undefined
  readonly side?: 'original' | 'modified'
  readonly context?: InlineChatSelectionContext | null
  readonly defaultSurfaceKind?: InlineChatSurfaceKind
  /** Lightweight offer-time preflight (must avoid full AST parse or full-buffer copy). */
  readonly canOfferSelection?: () => boolean
  /** Re-reads the live selection & fresh context atomically at click time. */
  readonly openFresh: (expectedOwner: InlineChatOfferOwnerSnapshot) => boolean
}

export function buildInlineChatFloatingOffer(
  args: BuildInlineChatFloatingOfferArgs
): FloatingInlineChatOffer | null {
  const eligible = resolveInlineChatSelectionEligibility({
    state: useAppStore.getState(),
    relativePath: args.relativePath,
    worktreeId: args.worktreeId,
    side: args.side,
    defaultSurfaceKind: args.defaultSurfaceKind,
    context: args.context
  })
  if (!eligible) {
    return null
  }
  if (args.canOfferSelection && !args.canOfferSelection()) {
    return null
  }
  const expectedOwner: InlineChatOfferOwnerSnapshot = {
    hostId: eligible.hostId,
    worktree: eligible.worktree,
    fileId: eligible.fileId,
    filePath: eligible.filePath,
    section: eligible.section,
    surfaceKind: eligible.surfaceKind,
    viewTargetKey: serializeInlineChatSelectionViewTargetKey(eligible.viewTarget)
  }
  return {
    hostId: eligible.hostId,
    open: () => {
      args.openFresh(expectedOwner)
    }
  }
}
