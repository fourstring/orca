import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import {
  requireInlineChatCanonicalHostId,
  resolveInlineChatCanonicalHostId
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { AppState } from '../../types'
import type {
  InlineChatFileResolutionEntry,
  InlineChatMutationOptions
} from './inline-chat-store-types'

const MAX_INLINE_CHAT_RESOLUTION_ENTRIES = 256

/**
 * Resolve host for an RPC mutation: an explicit non-null unroutable host (e.g. `ssh:*` or
 * `runtime:unresolved-owner`) throws instead of collapsing to `'local'`.
 */
export function resolveInlineChatMutationHost(
  state: AppState,
  explicitHostId?: ExecutionHostId | null
): ExecutionHostId {
  if (explicitHostId !== undefined && explicitHostId !== null) {
    return requireInlineChatCanonicalHostId(explicitHostId)
  }
  const activeHostId = state.inlineChatFloatingWindow?.hostId
  return activeHostId ? requireInlineChatCanonicalHostId(activeHostId) : LOCAL_EXECUTION_HOST_ID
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
