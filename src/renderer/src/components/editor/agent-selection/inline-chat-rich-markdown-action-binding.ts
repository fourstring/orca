import type { Editor as TipTapEditor } from '@tiptap/react'
import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import type { VerifiedInlineChatSelectionTarget } from '@/components/inline-chat/inline-chat-surface-registry'
import { flushPendingEditorBuffer } from '@/components/editor/save/flush/editor-pending-flush'
import { getRelativePathInsideRoot } from '@/lib/path'
import {
  NO_RESOURCE_EVIDENCE,
  type WorkspaceResource
} from '@/lib/workspace/ownership/workspace-copy-owner'
import { useAppStore } from '@/store/index'
import {
  EMPTY_EDITOR_BUFFER_VIEW_INDEX,
  type EditorBufferViewIndex
} from '@/store/slices/editor/buffers/editor-buffer-views'
import type { FloatingInlineChatOffer } from './editor-selection-agent-menu-state'
import {
  canOfferRichMarkdownInlineChatSelection,
  readRichMarkdownInlineChatSelection
} from './inline-chat-rich-markdown-selection-reader'
import {
  resolveInlineChatSelectionEligibility,
  resolveVerifiedInlineChatHostId,
  type InlineChatSelectionContext,
  type ResolvedInlineChatSelectionEligibility
} from './inline-chat-selection-eligibility'
import {
  buildInlineChatFloatingOffer,
  doesInlineChatOwnerMatchSnapshot,
  openVerifiedInlineChatSelection,
  resolveVerifiedInlineChatSelectionPayload,
  type InlineChatOfferOwnerSnapshot
} from './inline-chat-selection-opener'

type PointerPoint = { readonly x: number; readonly y: number } | null

export type RichMarkdownInlineChatActionArgs = {
  readonly editor: TipTapEditor
  readonly viewStateId?: string | null
  readonly root: HTMLElement
  readonly filePath: string
  readonly worktreeId: string
  readonly markdownAnnotationFilePath?: string
  readonly markdownSource?: string | null
  /** Synchronously flush pending debounced serialization; returns false if the edit was discarded. */
  readonly flushPendingEdit?: () => boolean
  readonly hasPendingEdit?: () => boolean
  readonly requireProvenLiveDraft?: boolean
  readonly inlineChat?: InlineChatSelectionContext
  readonly getFreshArgs?: () => RichMarkdownInlineChatActionArgs
}

function resolveRichMarkdownStrictRelativePath(
  args: RichMarkdownInlineChatActionArgs
): string | null {
  if (args.markdownAnnotationFilePath) {
    return args.markdownAnnotationFilePath
  }
  const state = useAppStore.getState()
  const resource: WorkspaceResource =
    args.inlineChat?.openFile ??
    (args.inlineChat?.runtimeEnvironmentId !== undefined
      ? { runtimeEnvironmentId: args.inlineChat.runtimeEnvironmentId }
      : NO_RESOURCE_EVIDENCE)
  const resolvedHostId = resolveVerifiedInlineChatHostId(state, args.worktreeId, resource)
  const worktreeRoot =
    (args.inlineChat?.worktreePath?.trim() || null) ??
    (resolvedHostId
      ? state.getKnownWorktreeById(args.worktreeId, resolvedHostId)?.path
      : undefined) ??
    null
  return getRelativePathInsideRoot(args.filePath, worktreeRoot)
}

function hasProvenRichMarkdownLiveDraft(
  args: RichMarkdownInlineChatActionArgs,
  liveText: string | undefined,
  flushedPendingEdit: boolean
): liveText is string {
  if (
    typeof liveText !== 'string' ||
    liveText.trim().length === 0 ||
    !isUtf8ByteLengthWithinLimit(liveText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES)
  ) {
    return false
  }
  if (flushedPendingEdit) {
    return true
  }
  return typeof args.markdownSource !== 'string' || args.markdownSource === liveText
}

function resolveVerifiedRichMarkdownSourceText(
  args: RichMarkdownInlineChatActionArgs,
  eligible: ResolvedInlineChatSelectionEligibility,
  flushedPendingEdit: boolean
): string | null {
  if (args.requireProvenLiveDraft) {
    return hasProvenRichMarkdownLiveDraft(args, eligible.liveText, flushedPendingEdit)
      ? eligible.liveText
      : null
  }
  // Verified live draft ALWAYS precedes baseline or prop snapshots.
  if (typeof eligible.liveText === 'string' && eligible.liveText.trim().length > 0) {
    return eligible.liveText
  }
  // Never substitute baseline/disk text when the editable source is dirty without a live draft.
  if (eligible.isDirty) {
    return null
  }
  // If a pending edit flushed back to clean disk text (undo), baselineText is fresher than pre-render props.
  if (
    flushedPendingEdit &&
    typeof args.inlineChat?.baselineText === 'string' &&
    args.inlineChat.baselineText.trim().length > 0
  ) {
    return args.inlineChat.baselineText
  }
  if (typeof args.markdownSource === 'string' && args.markdownSource.trim().length > 0) {
    return args.markdownSource
  }
  if (
    typeof args.inlineChat?.baselineText === 'string' &&
    args.inlineChat.baselineText.trim().length > 0
  ) {
    return args.inlineChat.baselineText
  }
  return null
}

function hasOfferableRichMarkdownSource(
  args: RichMarkdownInlineChatActionArgs,
  eligible: ResolvedInlineChatSelectionEligibility
): boolean {
  if (args.requireProvenLiveDraft) {
    return hasProvenRichMarkdownLiveDraft(args, eligible.liveText, args.hasPendingEdit?.() === true)
  }
  if (args.hasPendingEdit?.() === true) {
    return true
  }
  if (typeof eligible.liveText === 'string' && eligible.liveText.trim().length > 0) {
    return true
  }
  if (eligible.isDirty) {
    return false
  }
  if (typeof args.markdownSource === 'string' && args.markdownSource.trim().length > 0) {
    return true
  }
  return (
    typeof args.inlineChat?.baselineText === 'string' &&
    args.inlineChat.baselineText.trim().length > 0
  )
}

export function hasLiveRichMarkdownInlineChatSelection(
  args: RichMarkdownInlineChatActionArgs
): boolean {
  const current = args.getFreshArgs ? args.getFreshArgs() : args
  const relativePath = resolveRichMarkdownStrictRelativePath(current)
  if (!relativePath) {
    return false
  }
  const eligible = resolveInlineChatSelectionEligibility({
    state: useAppStore.getState(),
    relativePath,
    worktreeId: current.worktreeId,
    defaultSurfaceKind: 'rich-markdown',
    context: current.inlineChat
  })
  if (!eligible || eligible.capabilities?.supported === false) {
    return false
  }
  return (
    hasOfferableRichMarkdownSource(current, eligible) &&
    canOfferRichMarkdownInlineChatSelection(current.editor)
  )
}

export function captureVerifiedRichMarkdownInlineChatSelection(
  args: RichMarkdownInlineChatActionArgs,
  pointerPoint: PointerPoint = null,
  expectedOwner?: InlineChatOfferOwnerSnapshot
): VerifiedInlineChatSelectionTarget | null {
  const initial = args.getFreshArgs ? args.getFreshArgs() : args
  const initialRelativePath = resolveRichMarkdownStrictRelativePath(initial)
  if (!initialRelativePath) {
    return null
  }
  const initialEligible = resolveInlineChatSelectionEligibility({
    state: useAppStore.getState(),
    relativePath: initialRelativePath,
    worktreeId: initial.worktreeId,
    defaultSurfaceKind: 'rich-markdown',
    context: initial.inlineChat
  })
  if (
    !initialEligible ||
    (expectedOwner && !doesInlineChatOwnerMatchSnapshot(initialEligible, expectedOwner))
  ) {
    return null
  }
  const hadPendingEdit = initial.hasPendingEdit?.() === true
  if (initial.flushPendingEdit) {
    if (!initial.flushPendingEdit()) {
      return null
    }
  } else {
    const flushFileId = initial.inlineChat?.fileId ?? initial.inlineChat?.openFile?.id ?? null
    if (flushFileId) {
      const storeState = useAppStore.getState()
      const viewIndex: EditorBufferViewIndex =
        storeState.editorBufferIdOf && storeState.editorBufferViews
          ? {
              editorBufferIdOf: storeState.editorBufferIdOf,
              editorBufferViews: storeState.editorBufferViews
            }
          : EMPTY_EDITOR_BUFFER_VIEW_INDEX
      flushPendingEditorBuffer(viewIndex, flushFileId)
    }
  }
  const current = args.getFreshArgs ? args.getFreshArgs() : initial
  const relativePath = resolveRichMarkdownStrictRelativePath(current)
  if (!relativePath) {
    return null
  }
  const eligible = resolveInlineChatSelectionEligibility({
    state: useAppStore.getState(),
    relativePath,
    worktreeId: current.worktreeId,
    defaultSurfaceKind: 'rich-markdown',
    context: current.inlineChat
  })
  if (!eligible) {
    return null
  }
  if (expectedOwner && !doesInlineChatOwnerMatchSnapshot(eligible, expectedOwner)) {
    return null
  }
  const sourceText = resolveVerifiedRichMarkdownSourceText(current, eligible, hadPendingEdit)
  if (sourceText === null) {
    return null
  }
  const selection = readRichMarkdownInlineChatSelection({
    editor: current.editor,
    root: current.root,
    relativePath,
    worktreeId: current.worktreeId,
    markdownSource: sourceText,
    pointerPoint
  })
  if (!selection) {
    return null
  }
  return resolveVerifiedInlineChatSelectionPayload({
    selection,
    context: current.inlineChat,
    defaultSurfaceKind: 'rich-markdown',
    expectedBufferText: sourceText,
    requireProvenLiveDraft: current.requireProvenLiveDraft,
    expectedOwner
  })
}

function openRichWithFreshSelection(
  args: RichMarkdownInlineChatActionArgs,
  pointerPoint: PointerPoint,
  expectedOwner?: InlineChatOfferOwnerSnapshot
): boolean {
  const verified = captureVerifiedRichMarkdownInlineChatSelection(args, pointerPoint, expectedOwner)
  return verified && (!args.getFreshArgs || args.getFreshArgs().viewStateId === args.viewStateId)
    ? openVerifiedInlineChatSelection(verified, args.viewStateId)
    : false
}

export function buildRichMarkdownInlineChatOffer(
  args: RichMarkdownInlineChatActionArgs,
  pointerPoint: PointerPoint
): FloatingInlineChatOffer | null {
  const initial = args.getFreshArgs ? args.getFreshArgs() : args
  const relativePath = resolveRichMarkdownStrictRelativePath(initial)
  if (!relativePath) {
    return null
  }
  return buildInlineChatFloatingOffer({
    relativePath,
    worktreeId: initial.worktreeId,
    context: initial.inlineChat,
    defaultSurfaceKind: 'rich-markdown',
    canOfferSelection: () => {
      const fresh = args.getFreshArgs ? args.getFreshArgs() : initial
      const freshRelativePath = resolveRichMarkdownStrictRelativePath(fresh)
      if (!freshRelativePath) {
        return false
      }
      const eligible = resolveInlineChatSelectionEligibility({
        state: useAppStore.getState(),
        relativePath: freshRelativePath,
        worktreeId: fresh.worktreeId,
        defaultSurfaceKind: 'rich-markdown',
        context: fresh.inlineChat
      })
      return (
        eligible !== null &&
        hasOfferableRichMarkdownSource(fresh, eligible) &&
        canOfferRichMarkdownInlineChatSelection(fresh.editor)
      )
    },
    openFresh: (expectedOwner) => openRichWithFreshSelection(args, pointerPoint, expectedOwner)
  })
}

export function openRichMarkdownInlineChat(args: RichMarkdownInlineChatActionArgs): boolean {
  return openRichWithFreshSelection(args, null)
}
