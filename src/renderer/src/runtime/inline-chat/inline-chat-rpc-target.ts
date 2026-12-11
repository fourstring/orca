import {
  LOCAL_EXECUTION_HOST_ID,
  canonicalExecutionHostId,
  isUnresolvedOwnerHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import {
  parseHostAuthorityKey,
  type HostAuthorityKey
} from '../../../../shared/execution-host/host-authority'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { getRuntimeTargetHostId } from '../rpc/targets/runtime-client-target'
import { toRuntimeWorktreeSelector } from '../rpc/targets/runtime-worktree-selector'

export type InlineChatRpcHostTarget = HostAuthorityKey | RuntimeClientTarget | null | undefined

export type InlineChatRpcCallOptions = {
  timeoutMs?: number
  signal?: AbortSignal
  background?: boolean
  wake?: boolean
}

const LOCAL_TARGET: RuntimeClientTarget = { kind: 'local' }

/** Canonical execution host key for cache/subscription indexing; returns null for unroutable/unresolved targets. */
export function resolveInlineChatCanonicalHostId(
  hostTarget?: InlineChatRpcHostTarget
): ExecutionHostId | null {
  if (hostTarget === undefined || hostTarget === null) {
    return LOCAL_EXECUTION_HOST_ID
  }
  if (typeof hostTarget === 'object') {
    const hostId = getRuntimeTargetHostId(hostTarget)
    return isUnresolvedOwnerHostId(hostId) ? null : hostId
  }
  if (isUnresolvedOwnerHostId(hostTarget)) {
    return null
  }
  const authority = parseHostAuthorityKey(hostTarget)
  if (!authority || authority.at !== LOCAL_EXECUTION_HOST_ID) {
    return null
  }
  if (authority.endpoint.kind === 'self') {
    return LOCAL_EXECUTION_HOST_ID
  }
  return canonicalExecutionHostId(`runtime:${encodeURIComponent(authority.endpoint.environmentId)}`)
}

/** Resolve an RPC transport target for local desktop, managed WSL (`runtime:wsl:*`), or paired remote `orcad`. */
export function resolveInlineChatRpcTarget(
  hostTarget?: InlineChatRpcHostTarget
): RuntimeClientTarget | null {
  if (hostTarget === undefined || hostTarget === null) {
    return LOCAL_TARGET
  }
  if (typeof hostTarget === 'object') {
    if (hostTarget.kind === 'local') {
      return LOCAL_TARGET
    }
    const envId = hostTarget.environmentId.trim()
    if (!envId || isUnresolvedOwnerHostId(getRuntimeTargetHostId(hostTarget))) {
      return null
    }
    return { kind: 'environment', environmentId: envId }
  }
  if (isUnresolvedOwnerHostId(hostTarget)) {
    return null
  }
  const authority = parseHostAuthorityKey(hostTarget)
  if (!authority || authority.at !== LOCAL_EXECUTION_HOST_ID) {
    return null
  }
  return authority.endpoint.kind === 'self'
    ? LOCAL_TARGET
    : { kind: 'environment', environmentId: authority.endpoint.environmentId }
}

/** Resolve a required RPC transport target or throw a clear error when the host cannot serve inline chat RPCs. */
export function requireInlineChatRpcTarget(
  hostTarget?: InlineChatRpcHostTarget
): RuntimeClientTarget {
  const target = resolveInlineChatRpcTarget(hostTarget)
  if (!target) {
    const label =
      typeof hostTarget === 'string' ? hostTarget : JSON.stringify(hostTarget ?? 'unknown')
    throw new Error(`Inline chat RPC is unavailable for host target: ${label}`)
  }
  return target
}

/** Normalize a raw worktree id or existing `id:` selector to the runtime's canonical worktree selector. */
export function normalizeInlineChatWorktreeSelector(worktree: string): string {
  return toRuntimeWorktreeSelector(worktree)
}
