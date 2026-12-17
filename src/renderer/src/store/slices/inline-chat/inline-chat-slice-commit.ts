import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import {
  requireInlineChatCanonicalHostId,
  resolveInlineChatRpcTarget,
  resolveInlineChatCanonicalHostId
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { AppState } from '../../types'
import type { InlineChatReanchorResult } from '../../../../../shared/inline-chat/inline-chat-types'
import { getRuntimeEnvironmentRegistration } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { areInlineChatRangesEqual } from './inline-chat-state-equality'
import type {
  InlineChatSlice,
  InlineChatFileResolutionEntry,
  InlineChatFloatingWindowState,
  InlineChatMutationOptions,
  InlineChatRememberedFileWindow
} from './inline-chat-store-types'
import { pruneHiddenByFile } from './inline-chat-window-sync'

const MAX_INLINE_CHAT_RESOLUTION_ENTRIES = 256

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

/**
 * Resolve host for an RPC mutation: explicit `null` targets `'local'`, while any non-null
 * unroutable host (e.g. `ssh:*` or `runtime:unresolved-owner`) throws instead of collapsing.
 */
export function resolveInlineChatMutationHost(hostId: ExecutionHostId | null): ExecutionHostId {
  return hostId === null ? LOCAL_EXECUTION_HOST_ID : requireInlineChatCanonicalHostId(hostId)
}

/**
 * Resolve host for non-throwing store operations: omitted (`undefined | null`) defaults to
 * `'local'`, while an explicit non-null unroutable host returns `null` so callers fail closed.
 */
export function resolveInlineChatStoreHostId(
  hostId?: ExecutionHostId | null
): ExecutionHostId | null {
  if (hostId === undefined || hostId === null) {
    return LOCAL_EXECUTION_HOST_ID
  }
  return resolveInlineChatCanonicalHostId(hostId)
}

export function inlineChatSignalCallOptions(options?: InlineChatMutationOptions) {
  return options?.signal ? { signal: options.signal } : undefined
}

/** Return the original state reference when no slice field changed to avoid identity churn. */
export function commitInlineChatSlicePatch(
  state: AppState,
  nextResolutions: AppState['inlineChatFileResolutions'],
  nextWindow: AppState['inlineChatFloatingWindow'],
  nextHidden: AppState['inlineChatHiddenByFileId'] = state.inlineChatHiddenByFileId
): AppState | Partial<AppState> {
  if (
    nextResolutions === state.inlineChatFileResolutions &&
    nextWindow === state.inlineChatFloatingWindow &&
    nextHidden === state.inlineChatHiddenByFileId
  ) {
    return state
  }
  return {
    ...(nextResolutions !== state.inlineChatFileResolutions
      ? { inlineChatFileResolutions: nextResolutions }
      : {}),
    ...(nextWindow !== state.inlineChatFloatingWindow
      ? { inlineChatFloatingWindow: nextWindow }
      : {}),
    ...(nextHidden !== state.inlineChatHiddenByFileId
      ? { inlineChatHiddenByFileId: nextHidden }
      : {})
  }
}

/** Trim oldest non-protected entries if the resolution cache exceeds `MAX_INLINE_CHAT_RESOLUTION_ENTRIES`. */
export function trimInlineChatResolutionCache(
  resolutions: Record<string, InlineChatFileResolutionEntry>,
  protectedKeys: ReadonlySet<string>,
  onEvicted: (key: string) => void
): Record<string, InlineChatFileResolutionEntry> {
  const keys = Object.keys(resolutions)
  if (keys.length <= MAX_INLINE_CHAT_RESOLUTION_ENTRIES) {
    return resolutions
  }
  const excess = keys.length - MAX_INLINE_CHAT_RESOLUTION_ENTRIES
  const evictable = keys
    .filter((key) => !protectedKeys.has(key))
    .sort((left, right) => resolutions[left].updatedAt - resolutions[right].updatedAt)
  if (evictable.length === 0) {
    return resolutions
  }
  const next = { ...resolutions }
  const count = Math.min(excess, evictable.length)
  for (let index = 0; index < count; index += 1) {
    const key = evictable[index]
    delete next[key]
    onEvicted(key)
  }
  return next
}

export function rememberInlineChatWindow(
  win: InlineChatFloatingWindowState
): InlineChatRememberedFileWindow {
  const { fileId: _fileId, ...remembered } = win
  return remembered
}

type WindowTransition = (
  win: InlineChatFloatingWindowState,
  visible: boolean
) => InlineChatFloatingWindowState | null

export function transitionRememberedWindows(
  hidden: AppState['inlineChatHiddenByFileId'],
  transition: WindowTransition
) {
  return pruneHiddenByFile(hidden, (entry, fileId) => {
    const current = { ...entry, fileId }
    const next = transition(current, false)
    return current === next ? entry : next && rememberInlineChatWindow(next)
  })
}

export function transitionInlineChatWindows(
  state: AppState,
  resolutions: AppState['inlineChatFileResolutions'],
  transition: WindowTransition
): AppState | Partial<AppState> {
  const active = state.inlineChatFloatingWindow
  const hidden = transitionRememberedWindows(state.inlineChatHiddenByFileId, transition)
  return commitInlineChatSlicePatch(state, resolutions, active && transition(active, true), hidden)
}
