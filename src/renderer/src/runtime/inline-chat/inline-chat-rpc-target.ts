import {
  LOCAL_EXECUTION_HOST_ID,
  canonicalExecutionHostId,
  isUnresolvedOwnerHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import {
  parseHostAuthorityKey,
  type HostAuthorityKey
} from '../../../../shared/execution-host/host-authority'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { toRuntimeWorktreeSelector } from '../rpc/targets/runtime-worktree-selector'

export type InlineChatRpcHostTarget = HostAuthorityKey | RuntimeClientTarget | null | undefined

export type InlineChatRpcCallOptions = {
  timeoutMs?: number
  signal?: AbortSignal
  background?: boolean
  wake?: boolean
}

const LOCAL_TARGET: RuntimeClientTarget = { kind: 'local' }

function canonicalEnvironmentId(rawEnvironmentId: string): {
  environmentId: string
  hostId: ExecutionHostId
} | null {
  const environmentId = rawEnvironmentId.trim()
  if (!environmentId) {
    return null
  }
  const hostId = canonicalExecutionHostId(toRuntimeExecutionHostId(environmentId))
  if (!hostId || isUnresolvedOwnerHostId(hostId)) {
    return null
  }
  return { environmentId, hostId }
}

/** Canonical execution host key for cache/subscription indexing; returns null for unroutable/unresolved targets. */
export function resolveInlineChatCanonicalHostId(
  hostTarget?: InlineChatRpcHostTarget
): ExecutionHostId | null {
  if (hostTarget === undefined || hostTarget === null) {
    return LOCAL_EXECUTION_HOST_ID
  }
  if (typeof hostTarget === 'object') {
    if (hostTarget.kind === 'local') {
      return LOCAL_EXECUTION_HOST_ID
    }
    return canonicalEnvironmentId(hostTarget.environmentId)?.hostId ?? null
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
  return canonicalEnvironmentId(authority.endpoint.environmentId)?.hostId ?? null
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
    const resolved = canonicalEnvironmentId(hostTarget.environmentId)
    return resolved ? { kind: 'environment', environmentId: resolved.environmentId } : null
  }
  if (isUnresolvedOwnerHostId(hostTarget)) {
    return null
  }
  const authority = parseHostAuthorityKey(hostTarget)
  if (!authority || authority.at !== LOCAL_EXECUTION_HOST_ID) {
    return null
  }
  if (authority.endpoint.kind === 'self') {
    return LOCAL_TARGET
  }
  const resolved = canonicalEnvironmentId(authority.endpoint.environmentId)
  return resolved ? { kind: 'environment', environmentId: resolved.environmentId } : null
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

/** Resolve a required canonical execution host id or throw when an explicit non-null host is unroutable. */
export function requireInlineChatCanonicalHostId(
  hostTarget?: InlineChatRpcHostTarget
): ExecutionHostId {
  requireInlineChatRpcTarget(hostTarget)
  const hostId = resolveInlineChatCanonicalHostId(hostTarget)
  if (!hostId) {
    const label =
      typeof hostTarget === 'string' ? hostTarget : JSON.stringify(hostTarget ?? 'unknown')
    throw new Error(`Inline chat RPC is unavailable for host target: ${label}`)
  }
  return hostId
}

/** Normalize a raw worktree id or existing `id:` selector to the runtime's canonical worktree selector. */
export function normalizeInlineChatWorktreeSelector(worktree: string): string {
  return toRuntimeWorktreeSelector(worktree)
}
