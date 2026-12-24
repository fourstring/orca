import { hasRuntimeRpcErrorCode } from '../../../../shared/remote-runtime/rpc/runtime-rpc-error-code'
import { pairingEnvironmentId } from '../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import { subscribeRelayedWslHosts } from '../../../../shared/remote-runtime/relay/relayed-wsl-hosts'
import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import {
  onRuntimeEnvironmentRevisionsChanged,
  onRuntimeEnvironmentsRetired
} from '../rpc/environment-revisions/runtime-environment-revision'
import {
  subscribeRuntimeRpc,
  type RuntimeRpcSubscriptionHandlers
} from '../rpc/subscriptions/runtime-rpc-subscribe'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { hostRouteKey } from './lsp-open-document-registry'

const REFUSAL_CODES = ['method_not_found', 'forbidden'] as const
const DEFAULT_RECONNECT_INITIAL_MS = 500
const DEFAULT_RECONNECT_MAX_MS = 15_000

export type LspStreamSubscriber = (
  target: RuntimeClientTarget,
  method: string,
  params: unknown,
  handlers: RuntimeRpcSubscriptionHandlers
) => Promise<{ unsubscribe: () => void }>

export type LspHostEventStreamManagerConfig = {
  subscribe?: LspStreamSubscriber
  initialReconnectDelayMs?: number
  maxReconnectDelayMs?: number
  onPushEvent: (route: HostRoute, hostKey: string, event: LspServerPushEvent) => void
  onStreamReconnecting?: (hostKey: string) => void
  onReconnected: (route: HostRoute, hostKey: string, fence: HostIdentityFence) => Promise<void>
  onHostFenceInvalidated: (hostKey: string) => void
}

type HostStreamSlot = {
  hostKey: string
  route: HostRoute
  baselineFence: HostIdentityFence
  activeFence: HostIdentityFence
  generation: number
  handle: { unsubscribe: () => void } | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  reconnectDelayMs: number
  hasConnectedBefore: boolean
  notifiedReconnecting: boolean
  openPromise: Promise<void> | null
  closed: boolean
}

function isLspServerPushEvent(value: unknown): value is LspServerPushEvent {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  )
}

export class LspHostEventStreamManager {
  private readonly slots = new Map<string, HostStreamSlot>()
  private readonly subscribeRpc: LspStreamSubscriber
  private readonly initialDelayMs: number
  private readonly maxDelayMs: number
  private readonly config: LspHostEventStreamManagerConfig
  private readonly stopRetirementListener: () => void
  private readonly stopRevisionListener: () => void
  private readonly stopRelayedHostsListener: () => void
  private disposed = false

  constructor(config: LspHostEventStreamManagerConfig) {
    this.config = config
    this.subscribeRpc = config.subscribe ?? subscribeRuntimeRpc
    this.initialDelayMs = config.initialReconnectDelayMs ?? DEFAULT_RECONNECT_INITIAL_MS
    this.maxDelayMs = config.maxReconnectDelayMs ?? DEFAULT_RECONNECT_MAX_MS
    this.stopRetirementListener = onRuntimeEnvironmentsRetired((ids) =>
      this.invalidateEnvironments(ids, false)
    )
    this.stopRevisionListener = onRuntimeEnvironmentRevisionsChanged((ids) =>
      this.invalidateEnvironments(ids, true)
    )
    this.stopRelayedHostsListener = subscribeRelayedWslHosts(() => {
      for (const slot of Array.from(this.slots.values())) {
        if (!isHostIdentityContinued(slot.baselineFence)) {
          this.closeSlot(slot, true)
        }
      }
    })
  }

  ensureStream(route: HostRoute): Promise<void> {
    if (this.disposed) {
      return Promise.resolve()
    }
    const hostKey = hostRouteKey(route)
    const existing = this.slots.get(hostKey)
    if (existing && !existing.closed) {
      if (isHostIdentityFenceCurrent(existing.activeFence)) {
        if (existing.handle || existing.openPromise) {
          return existing.openPromise ?? Promise.resolve()
        }
        return this.openSlot(existing, existing.hasConnectedBefore)
      }
      if (isHostIdentityContinued(existing.baselineFence)) {
        if (existing.handle !== null) {
          this.notifyReconnectingOnce(existing)
        }
        this.releaseHandle(existing)
        return this.openSlot(existing, existing.hasConnectedBefore)
      }
      this.closeSlot(existing, true)
    }
    const fence = captureHostIdentityFence(route)
    const slot: HostStreamSlot = {
      hostKey,
      route,
      baselineFence: fence,
      activeFence: fence,
      generation: 0,
      handle: null,
      reconnectTimer: null,
      reconnectDelayMs: this.initialDelayMs,
      hasConnectedBefore: false,
      notifiedReconnecting: false,
      openPromise: null,
      closed: false
    }
    this.slots.set(hostKey, slot)
    return this.openSlot(slot, false)
  }

  disconnectStream(route: HostRoute): void {
    const slot = this.slots.get(hostRouteKey(route))
    if (slot) {
      this.closeSlot(slot, false)
    }
  }

  dispose(): void {
    if (!this.disposed) {
      this.disposed = true
      this.stopRetirementListener()
      this.stopRevisionListener()
      this.stopRelayedHostsListener()
      for (const slot of Array.from(this.slots.values())) {
        this.closeSlot(slot, false)
      }
      this.slots.clear()
    }
  }

  private openSlot(slot: HostStreamSlot, isReconnect: boolean): Promise<void> {
    this.clearReconnectTimer(slot)
    const gen = ++slot.generation
    const fence = captureHostIdentityFence(slot.route)
    slot.activeFence = fence
    const promise = this.subscribeRpc(
      slot.route.target,
      'lsp.events',
      {},
      {
        onEvent: (result) => this.handleEvent(slot, gen, fence, result),
        onError: (error) => this.handleDrop(slot, gen, error),
        onClose: () => this.handleDrop(slot, gen)
      }
    ).then(
      (opened) => {
        if (slot.closed || this.disposed || gen !== slot.generation) {
          opened.unsubscribe()
          return
        }
        if (!isHostIdentityFenceCurrent(fence)) {
          opened.unsubscribe()
          this.handleFenceMismatch(slot)
          return
        }
        slot.handle = opened
        slot.reconnectDelayMs = this.initialDelayMs
        const shouldResync = isReconnect || slot.hasConnectedBefore
        slot.hasConnectedBefore = true
        slot.notifiedReconnecting = false
        if (shouldResync) {
          void this.config.onReconnected(slot.route, slot.hostKey, fence).catch(() => undefined)
        }
      },
      (error: unknown) => {
        if (slot.openPromise === promise) {
          slot.openPromise = null
        }
        this.handleDrop(slot, gen, error)
        throw error
      }
    )
    slot.openPromise = promise
    return promise
  }

  private handleEvent(
    slot: HostStreamSlot,
    gen: number,
    fence: HostIdentityFence,
    rawResult: unknown
  ): void {
    if (slot.closed || this.disposed || gen !== slot.generation) {
      return
    }
    if (!isHostIdentityFenceCurrent(fence)) {
      this.handleFenceMismatch(slot)
      return
    }
    if (!isLspServerPushEvent(rawResult)) {
      return
    }
    this.config.onPushEvent(slot.route, slot.hostKey, rawResult)
  }

  private handleFenceMismatch(slot: HostStreamSlot): void {
    this.releaseHandle(slot)
    if (!isHostIdentityContinued(slot.baselineFence)) {
      this.closeSlot(slot, true)
      return
    }
    this.notifyReconnectingOnce(slot)
    this.scheduleReconnect(slot)
  }

  private handleDrop(slot: HostStreamSlot, gen: number, error?: unknown): void {
    if (slot.closed || this.disposed || gen !== slot.generation) {
      return
    }
    this.releaseHandle(slot)
    if (REFUSAL_CODES.some((code) => hasRuntimeRpcErrorCode(error, code))) {
      this.closeSlot(slot, false)
      return
    }
    if (!isHostIdentityContinued(slot.baselineFence)) {
      this.closeSlot(slot, true)
      return
    }
    this.notifyReconnectingOnce(slot)
    this.scheduleReconnect(slot)
  }

  private notifyReconnectingOnce(slot: HostStreamSlot): void {
    if (slot.hasConnectedBefore && !slot.notifiedReconnecting) {
      slot.notifiedReconnecting = true
      this.config.onStreamReconnecting?.(slot.hostKey)
    }
  }

  private scheduleReconnect(slot: HostStreamSlot): void {
    if (slot.closed || this.disposed || slot.reconnectTimer !== null) {
      return
    }
    const delayMs = slot.reconnectDelayMs
    slot.reconnectDelayMs = Math.min(delayMs * 2, this.maxDelayMs)
    // Single-shot exponential backoff (never setInterval) to recover from transient orcad drops.
    slot.reconnectTimer = setTimeout(() => {
      slot.reconnectTimer = null
      if (slot.closed || this.disposed) {
        return
      }
      if (!isHostIdentityContinued(slot.baselineFence)) {
        this.closeSlot(slot, true)
        return
      }
      void this.openSlot(slot, true).catch(() => undefined)
    }, delayMs)
  }

  private invalidateEnvironments(
    environmentIds: readonly string[],
    onlyIfDiscontinued: boolean
  ): void {
    const affected = new Set(environmentIds)
    for (const slot of Array.from(this.slots.values())) {
      if (
        slot.route.target.kind === 'environment' &&
        (affected.has(slot.route.target.environmentId) ||
          affected.has(pairingEnvironmentId(slot.route.target.environmentId))) &&
        (!onlyIfDiscontinued || !isHostIdentityContinued(slot.baselineFence))
      ) {
        this.closeSlot(slot, true)
      }
    }
  }

  private releaseHandle(slot: HostStreamSlot): void {
    slot.generation += 1
    slot.handle?.unsubscribe()
    slot.handle = null
    slot.openPromise = null
  }

  private clearReconnectTimer(slot: HostStreamSlot): void {
    if (slot.reconnectTimer !== null) {
      clearTimeout(slot.reconnectTimer)
      slot.reconnectTimer = null
    }
  }

  private closeSlot(slot: HostStreamSlot, fenceInvalidated: boolean): void {
    if (!slot.closed) {
      slot.closed = true
      this.clearReconnectTimer(slot)
      this.releaseHandle(slot)
      this.slots.delete(slot.hostKey)
      if (fenceInvalidated) {
        this.config.onHostFenceInvalidated(slot.hostKey)
      }
    }
  }
}
