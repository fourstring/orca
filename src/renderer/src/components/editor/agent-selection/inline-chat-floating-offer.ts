import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/store-types'
import { useAppStore } from '@/store/index'
import type { FloatingInlineChatOffer } from './editor-selection-agent-menu-state'
import {
  resolveInlineChatSelectionEligibility,
  type InlineChatSelectionContext
} from './inline-chat-selection-eligibility'
import {
  serializeInlineChatSelectionViewTargetKey,
  type InlineChatOfferOwnerSnapshot
} from './inline-chat-selection-verification'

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
