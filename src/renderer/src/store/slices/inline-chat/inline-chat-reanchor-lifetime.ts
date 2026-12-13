import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { InlineChatReanchorResult } from '../../../../../shared/inline-chat/inline-chat-types'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { getRuntimeEnvironmentRegistration } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { areInlineChatRangesEqual } from './inline-chat-state-equality'
import type { InlineChatFileResolutionEntry, InlineChatSlice } from './inline-chat-store-types'

type AnchorUpdate = { from: string; path: string }
type PendingMove = {
  hostId: ExecutionHostId
  source: string
  update?: { survivor: string; path: string }
  intervening: Set<string> | null
  release: () => void
}

const MAX_UNANNOUNCED_TARGETS = 256

function mayTarget(move: PendingMove, anchorId: string): boolean {
  return move.source === anchorId || move.intervening?.has(anchorId) === false
}

function matchesTransition(move: PendingMove, result: InlineChatReanchorResult): boolean {
  const { anchor, mergedFromAnchorId } = result
  if ((mergedFromAnchorId ?? anchor.anchorId) !== move.source) {
    return false
  }
  return move.update
    ? move.update.survivor === anchor.anchorId && move.update.path === anchor.anchorFilePath
    : mayTarget(move, anchor.anchorId)
}

function pairing(hostId: ExecutionHostId) {
  const target = resolveInlineChatRpcTarget(hostId)
  return target?.kind === 'environment'
    ? getRuntimeEnvironmentRegistration(target.environmentId)
    : undefined
}

function draftOwners(state: InlineChatSlice, hostId: ExecutionHostId) {
  const windows = [state.inlineChatFloatingWindow, ...Object.values(state.inlineChatHiddenByFileId)]
  return windows.flatMap((win) => {
    const draft = win?.mode === 'draft' ? win : win?.parkedDraft
    return draft?.hostId === hostId && draft.existingAnchorId ? [draft] : []
  })
}

function resolvedSelectionChanged(
  before: InlineChatFileResolutionEntry | undefined,
  entry: InlineChatFileResolutionEntry | undefined,
  hostId: ExecutionHostId,
  { anchor }: InlineChatReanchorResult
) {
  if (
    !entry ||
    entry.request.hostId !== hostId ||
    entry.result === before?.result ||
    entry.generation === before?.generation ||
    !entry.result
  ) {
    return false
  }
  const match =
    entry.result.anchored.find((item) => item.anchorId === anchor.anchorId) ??
    entry.result.unanchored.find((item) => item.anchorId === anchor.anchorId)
  return (
    !match ||
    match.selectedRawText !== anchor.selectedRawText ||
    match.selectedVisibleText !== anchor.selectedVisibleText ||
    match.visibleTextOccurrence !== anchor.visibleTextOccurrence ||
    match.mdBlockStartLine !== anchor.mdBlockStartLine ||
    match.mdBlockEndLine !== anchor.mdBlockEndLine ||
    !areInlineChatRangesEqual(match.originalRange, anchor.originalRange) ||
    match.anchorFilePath !== anchor.anchorFilePath
  )
}

export class InlineChatReanchors {
  private readonly pending = new Set<PendingMove>()

  observe = (hostId: ExecutionHostId, anchorId: string, update?: AnchorUpdate): void => {
    for (const move of this.pending) {
      if (move.hostId !== hostId) {
        continue
      }
      const owner = move.update?.survivor ?? move.source
      if (owner === anchorId || owner === update?.from) {
        if (!move.update && update?.from === move.source && mayTarget(move, anchorId)) {
          move.update = { survivor: anchorId, path: update.path }
          move.intervening = null
        } else {
          move.release()
        }
      } else if (move.intervening) {
        move.intervening.add(anchorId)
        if (update) {
          move.intervening.add(update.from)
        }
        if (move.intervening.size > MAX_UNANNOUNCED_TARGETS) {
          move.intervening = null
        }
      }
    }
  }

  begin(
    state: InlineChatSlice,
    hostId: ExecutionHostId,
    source: string,
    key: string,
    signal?: AbortSignal
  ) {
    const registration = pairing(hostId)
    const before = state.inlineChatFileResolutions[key]
    const owners = new Map(
      draftOwners(state, hostId).map((draft) => [draft.draftId, draft.composerId])
    )
    const release = () => {
      this.pending.delete(move)
      move.intervening = null
      signal?.removeEventListener('abort', release)
    }
    const move: PendingMove = { hostId, source, intervening: new Set(), release }
    if (!signal?.aborted) {
      this.observe(hostId, source)
      this.pending.add(move)
      signal?.addEventListener('abort', release, { once: true })
    }
    return {
      release,
      accept: (current: InlineChatSlice, result: InlineChatReanchorResult) => {
        const survivor = result.anchor.anchorId
        if (
          !this.pending.has(move) ||
          signal?.aborted ||
          current.observeInlineChatAnchorChange !== this.observe ||
          pairing(hostId) !== registration ||
          !matchesTransition(move, result) ||
          draftOwners(current, hostId).some(
            (draft) =>
              (draft.existingAnchorId === source || draft.existingAnchorId === survivor) &&
              (!owners.has(draft.draftId) || owners.get(draft.draftId) !== draft.composerId)
          ) ||
          resolvedSelectionChanged(before, current.inlineChatFileResolutions[key], hostId, result)
        ) {
          return false
        }
        release()
        this.observe(hostId, survivor)
        return true
      }
    }
  }
}
