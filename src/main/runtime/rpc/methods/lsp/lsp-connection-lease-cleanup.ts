import {
  getRuntimeLspSupervisor,
  type RuntimeLspSupervisorOwner
} from '../../../lsp/runtime-lsp-supervisor-registry'

export type LspLeaseCleanupContext = {
  connectionId?: string
  runtime: RuntimeLspSupervisorOwner & {
    registerOwnedSubscriptionCleanup?: (
      id: string,
      cleanup: () => void,
      ownerConnectionId: string
    ) => void
    registerSubscriptionCleanup?: (
      id: string,
      cleanup: () => void,
      ownerConnectionId: string
    ) => void
  }
}

const registeredClientLeaseCleanups = new WeakMap<object, Map<string, number>>()
const MAX_RETIRED_CONNECTIONS = 256
const retiredConnectionsByRuntime = new WeakMap<object, Set<string>>()
let nextConnectionCleanupStamp = 1

/** Maps a multiplexed binary channel (`<socketId>#<channel>`) back to its owning authenticated socket. */
export function canonicalLspLeaseConnectionId(connectionId: string | undefined): string {
  const trimmed = connectionId?.trim()
  return trimmed && trimmed.length > 0 ? trimmed.replace(/#\d+$/, '') : 'inproc'
}

function recordRetiredConnection(runtime: object, stampKey: string): void {
  let retired = retiredConnectionsByRuntime.get(runtime)
  if (!retired) {
    retired = new Set<string>()
    retiredConnectionsByRuntime.set(runtime, retired)
  }
  if (retired.size >= MAX_RETIRED_CONNECTIONS) {
    const oldest = retired.values().next().value
    if (oldest !== undefined) {
      retired.delete(oldest)
    }
  }
  retired.add(stampKey)
}

export function isLspConnectionStampRetired(runtime: object, stampKey: string | null): boolean {
  return stampKey !== null && Boolean(retiredConnectionsByRuntime.get(runtime)?.has(stampKey))
}

export function ensureLspClientLeaseCleanupRegistered(ctx: LspLeaseCleanupContext): string | null {
  const raw = ctx.connectionId?.trim()
  if (!raw) {
    return null
  }
  const connectionId = canonicalLspLeaseConnectionId(raw)
  let tracked = registeredClientLeaseCleanups.get(ctx.runtime)
  if (!tracked) {
    tracked = new Map<string, number>()
    registeredClientLeaseCleanups.set(ctx.runtime, tracked)
  }
  const existingStamp = tracked.get(connectionId)
  if (existingStamp !== undefined) {
    return `${connectionId}:${existingStamp}`
  }
  const stamp = nextConnectionCleanupStamp++
  const stampKey = `${connectionId}:${stamp}`
  tracked.set(connectionId, stamp)
  const cleanupId = `lsp.client-leases:${connectionId}`
  const onDisconnect = (): void => {
    if (tracked?.get(connectionId) === stamp) {
      tracked.delete(connectionId)
    }
    recordRetiredConnection(ctx.runtime, stampKey)
    void getRuntimeLspSupervisor(ctx.runtime).releaseClientLeases(connectionId)
  }
  if (typeof ctx.runtime.registerOwnedSubscriptionCleanup === 'function') {
    ctx.runtime.registerOwnedSubscriptionCleanup(cleanupId, onDisconnect, connectionId)
  } else if (typeof ctx.runtime.registerSubscriptionCleanup === 'function') {
    ctx.runtime.registerSubscriptionCleanup(cleanupId, onDisconnect, connectionId)
  }
  return stampKey
}
