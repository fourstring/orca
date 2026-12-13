import { MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES } from '../../../../../shared/rpc-contract/inline-chat/inline-chat-rpc-params'
import { isUtf8ByteLengthWithinLimit } from '../../../../../shared/text/utf8-byte-limits'
import type { VerifiedInlineChatSelectionTarget } from '@/components/inline-chat/inline-chat-surface-registry'
import { useAppStore } from '@/store/index'
import type { FloatingInlineChatOffer } from './editor-selection-agent-menu-state'
import {
  canOfferDomMarkdownPreviewInlineChatSelection,
  readDomMarkdownPreviewInlineChatSelection
} from './inline-chat-markdown-preview-selection-reader'
import {
  resolveInlineChatSelectionEligibility,
  type InlineChatSelectionContext
} from './inline-chat-selection-eligibility'
import {
  buildInlineChatFloatingOffer,
  doesInlineChatOwnerMatchSnapshot,
  flushInlineChatDirtySourceIfRegistered,
  openVerifiedInlineChatSelection,
  resolveVerifiedInlineChatSelectionPayload,
  type InlineChatOfferOwnerSnapshot
} from './inline-chat-selection-opener'

export {
  buildRichMarkdownInlineChatOffer,
  captureVerifiedRichMarkdownInlineChatSelection,
  hasLiveRichMarkdownInlineChatSelection,
  openRichMarkdownInlineChat,
  type RichMarkdownInlineChatActionArgs
} from './inline-chat-rich-markdown-action-binding'

type PointerPoint = { readonly x: number; readonly y: number } | null

export type MarkdownPreviewInlineChatActionArgs = {
  readonly root: HTMLElement
  readonly viewStateId?: string | null
  readonly content: string
  readonly relativePath: string | null
  readonly worktreeId: string | null
  readonly requireProvenLiveDraft?: boolean
  readonly inlineChat?: InlineChatSelectionContext
  readonly getFreshArgs?: () => MarkdownPreviewInlineChatActionArgs
}

function hasQualifiedPreviewDraft(
  args: MarkdownPreviewInlineChatActionArgs,
  liveText: string | undefined
): boolean {
  if (!args.requireProvenLiveDraft) {
    return true
  }
  return (
    typeof liveText === 'string' &&
    isUtf8ByteLengthWithinLimit(liveText, MAX_INLINE_CHAT_DIRTY_BUFFER_BYTES) &&
    args.content === liveText
  )
}

export function hasLiveMarkdownPreviewInlineChatSelection(
  args: MarkdownPreviewInlineChatActionArgs
): boolean {
  const current = args.getFreshArgs ? args.getFreshArgs() : args
  if (!current.relativePath) {
    return false
  }
  const eligible = resolveInlineChatSelectionEligibility({
    state: useAppStore.getState(),
    relativePath: current.relativePath,
    worktreeId: current.worktreeId,
    defaultSurfaceKind: 'markdown-preview',
    context: current.inlineChat
  })
  if (
    !eligible ||
    eligible.capabilities?.supported === false ||
    !hasQualifiedPreviewDraft(current, eligible.liveText)
  ) {
    return false
  }
  return canOfferDomMarkdownPreviewInlineChatSelection({
    root: current.root,
    content: current.content
  })
}

export function captureVerifiedMarkdownPreviewInlineChatSelection(
  args: MarkdownPreviewInlineChatActionArgs,
  pointerPoint: PointerPoint = null,
  expectedOwner?: InlineChatOfferOwnerSnapshot
): VerifiedInlineChatSelectionTarget | null {
  const current = args.getFreshArgs ? args.getFreshArgs() : args
  if (!current.relativePath) {
    return null
  }
  // Gate fresh eligibility & owner before any DOM/Markdown parsing, then flush pending dirty edits first.
  const initialEligible = resolveInlineChatSelectionEligibility({
    state: useAppStore.getState(),
    relativePath: current.relativePath,
    worktreeId: current.worktreeId,
    defaultSurfaceKind: 'markdown-preview',
    context: current.inlineChat
  })
  if (
    !initialEligible ||
    (expectedOwner && !doesInlineChatOwnerMatchSnapshot(initialEligible, expectedOwner))
  ) {
    return null
  }
  const isWritable =
    !initialEligible.isDiffOriginalSide &&
    (initialEligible.viewTarget.kind === 'working-tree' ||
      initialEligible.viewTarget.kind === 'folder')
  if (isWritable && initialEligible.dirtySourceFileId) {
    flushInlineChatDirtySourceIfRegistered(initialEligible.dirtySourceFileId)
  }
  const fresh = args.getFreshArgs ? args.getFreshArgs() : current
  if (!fresh.relativePath) {
    return null
  }
  const eligible = resolveInlineChatSelectionEligibility({
    state: useAppStore.getState(),
    relativePath: fresh.relativePath,
    worktreeId: fresh.worktreeId,
    defaultSurfaceKind: 'markdown-preview',
    context: fresh.inlineChat
  })
  if (!eligible || (expectedOwner && !doesInlineChatOwnerMatchSnapshot(eligible, expectedOwner))) {
    return null
  }
  const selection = readDomMarkdownPreviewInlineChatSelection({
    root: fresh.root,
    content: fresh.content,
    relativePath: fresh.relativePath,
    worktreeId: fresh.worktreeId,
    pointerPoint
  })
  if (!selection) {
    return null
  }
  return resolveVerifiedInlineChatSelectionPayload({
    selection,
    context: fresh.inlineChat,
    defaultSurfaceKind: 'markdown-preview',
    expectedDirtyContent: fresh.content,
    expectedBufferText: fresh.content,
    requireProvenLiveDraft: fresh.requireProvenLiveDraft,
    expectedOwner
  })
}

function openPreviewWithFreshSelection(
  args: MarkdownPreviewInlineChatActionArgs,
  pointerPoint: PointerPoint,
  expectedOwner?: InlineChatOfferOwnerSnapshot
): boolean {
  const verified = captureVerifiedMarkdownPreviewInlineChatSelection(
    args,
    pointerPoint,
    expectedOwner
  )
  return verified && (!args.getFreshArgs || args.getFreshArgs().viewStateId === args.viewStateId)
    ? openVerifiedInlineChatSelection(verified, args.viewStateId)
    : false
}

export function buildMarkdownPreviewInlineChatOffer(
  args: MarkdownPreviewInlineChatActionArgs,
  pointerPoint: PointerPoint
): FloatingInlineChatOffer | null {
  if (!args.relativePath) {
    return null
  }
  // Gate eligibility first; defer remark AST parsing until intentional click.
  return buildInlineChatFloatingOffer({
    relativePath: args.relativePath,
    worktreeId: args.worktreeId,
    context: args.inlineChat,
    defaultSurfaceKind: 'markdown-preview',
    canOfferSelection: () => {
      if (args.requireProvenLiveDraft) {
        const eligible = resolveInlineChatSelectionEligibility({
          state: useAppStore.getState(),
          relativePath: args.relativePath!,
          worktreeId: args.worktreeId,
          defaultSurfaceKind: 'markdown-preview',
          context: args.inlineChat
        })
        if (!eligible || !hasQualifiedPreviewDraft(args, eligible.liveText)) {
          return false
        }
      }
      return canOfferDomMarkdownPreviewInlineChatSelection({
        root: args.root,
        content: args.content
      })
    },
    openFresh: (expectedOwner) => openPreviewWithFreshSelection(args, pointerPoint, expectedOwner)
  })
}

export function openMarkdownPreviewInlineChat(args: MarkdownPreviewInlineChatActionArgs): boolean {
  return openPreviewWithFreshSelection(args, null)
}
