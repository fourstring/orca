import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type {
  InlineChatThreadLiveState,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread
} from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'

const LIVE_STATE_PRIORITY: Record<InlineChatThreadLiveState, number> = {
  idle: 0,
  working: 1,
  'waiting-approval': 2
}

/**
 * Pick the active thread (when `activeThreadId` belongs to `anchor`), otherwise the highest-priority
 * live state (`waiting-approval` > `working` > `idle`), then most recently updated/created.
 */
export function pickPreferredInlineChatThreadByActiveId(
  anchor: ResolvedInlineAnchor,
  activeThreadId: string | null
): ResolvedInlineChatThread | null {
  if (anchor.threads.length === 0) {
    return null
  }
  if (activeThreadId !== null) {
    const active = anchor.threads.find((thread) => thread.threadId === activeThreadId)
    if (active) {
      return active
    }
  }
  let best = anchor.threads[0]
  for (let index = 1; index < anchor.threads.length; index += 1) {
    const candidate = anchor.threads[index]
    const candidatePriority = LIVE_STATE_PRIORITY[candidate.liveState]
    const bestPriority = LIVE_STATE_PRIORITY[best.liveState]
    if (candidatePriority !== bestPriority) {
      if (candidatePriority > bestPriority) {
        best = candidate
      }
      continue
    }
    if (candidate.updatedAt !== best.updatedAt) {
      if (candidate.updatedAt > best.updatedAt) {
        best = candidate
      }
      continue
    }
    if (candidate.createdAt !== best.createdAt) {
      if (candidate.createdAt > best.createdAt) {
        best = candidate
      }
      continue
    }
    if (candidate.threadId < best.threadId) {
      best = candidate
    }
  }
  return best
}

/**
 * Choose which thread to open/select when clicking an anchor in the drawer:
 * preserve the already-active thread for that anchor, otherwise pick highest live-state priority
 * (`waiting-approval` > `working` > `idle`) then most recently updated.
 */
export function pickPreferredInlineChatThreadForAnchor(
  anchor: ResolvedInlineAnchor,
  hostId: ExecutionHostId,
  floatingWindow: InlineChatFloatingWindowState | null
): ResolvedInlineChatThread | null {
  const activeThreadId =
    floatingWindow?.mode === 'thread' &&
    floatingWindow.hostId === hostId &&
    floatingWindow.anchorId === anchor.anchorId
      ? floatingWindow.threadId
      : null
  return pickPreferredInlineChatThreadByActiveId(anchor, activeThreadId)
}

/**
 * Resolve the card preview title strictly from the preferred thread that Open will select.
 * Never borrows a sibling thread's title when the preferred thread is intentionally untitled.
 */
export function pickPreferredInlineChatThreadTitle(
  anchor: ResolvedInlineAnchor,
  activeThreadId: string | null,
  untitledFallback?: string
): string | null {
  const preferred = pickPreferredInlineChatThreadByActiveId(anchor, activeThreadId)
  if (!preferred) {
    return null
  }
  const preferredTitle = typeof preferred.title === 'string' ? preferred.title.trim() : ''
  if (preferredTitle.length > 0) {
    return preferredTitle
  }
  return untitledFallback ?? null
}
