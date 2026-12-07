import { createNonSecureContextUuid } from '../../../shared/identifiers/non-secure-context-uuid'
import type {
  WindowBusEnvelope,
  WindowBusErrorCode,
  WindowBusTarget
} from '../../../shared/multi-window/window-bus-protocol'
import type { OrcaWindowId } from '../../../shared/multi-window/window-descriptor-types'
import * as wire from './window-bus-wire'

type LoopbackPeerEntry<TClient> = {
  spec: Required<wire.LoopbackPeerSpec>
  client: TClient
  listeners: Set<(envelope: WindowBusEnvelope) => void>
}

type PendingLoopbackCall = {
  readonly callerCallId: string
  readonly callerId: OrcaWindowId
  readonly callerFrame: string
  readonly targetId: OrcaWindowId
  readonly targetFrame: string
}

export function createLoopbackClusterWithFactory<TClient extends { dispose: () => void }>(
  createClient: (transport: wire.WindowBusTransport) => TClient
) {
  const peers = new Map<OrcaWindowId, LoopbackPeerEntry<TClient>>()
  const mainHandlers = new Map<string, wire.WindowBusRpcHandler>()
  const pending = new Map<string, PendingLoopbackCall>()
  let wireCallCounter = 0

  const deliver = (windowId: OrcaWindowId, envelope: WindowBusEnvelope): void => {
    for (const listener of Array.from(peers.get(windowId)?.listeners ?? [])) {
      listener(envelope)
    }
  }

  const makeMainEnv = (
    target: WindowBusTarget,
    payload: wire.WindowBusWirePayload
  ): WindowBusEnvelope => ({
    messageId: createNonSecureContextUuid(),
    senderWindowId: wire.MAIN_LOOPBACK_WINDOW_ID,
    senderSlotKey: wire.MAIN_LOOPBACK_SLOT_KEY,
    target,
    serializedPayload: wire.encodeWindowBusWirePayload(payload)
  })

  const sendMain = (windowId: OrcaWindowId, payload: wire.WindowBusWirePayload): void =>
    deliver(windowId, makeMainEnv({ kind: 'unicast', windowId }, payload))

  const sendErr = (
    id: OrcaWindowId,
    callId: string,
    errorCode: WindowBusErrorCode,
    errorMessage: string
  ): void => sendMain(id, { kind: 'rpc-response', callId, ok: false, errorCode, errorMessage })

  const resolvePeer = (
    target: Extract<WindowBusTarget, { kind: 'unicast' | 'surface-owner' }>
  ): LoopbackPeerEntry<TClient> | null =>
    target.kind === 'unicast'
      ? (peers.get(target.windowId) ?? null)
      : (Array.from(peers.values()).find(
          (p) => p.spec.role === 'auxiliary-workbench' && p.spec.surfaceKind === target.surfaceKind
        ) ?? null)

  const deliverEvent = (envelope: WindowBusEnvelope, senderId: OrcaWindowId | null): void => {
    switch (envelope.target.kind) {
      case 'unicast':
      case 'surface-owner': {
        const peer = resolvePeer(envelope.target)
        if (peer) {
          deliver(peer.spec.windowId, envelope)
        }
        break
      }
      case 'broadcast': {
        for (const peerId of peers.keys()) {
          if (!envelope.target.excludeSelf || peerId !== senderId) {
            deliver(peerId, envelope)
          }
        }
        break
      }
      case 'main':
        break
    }
  }

  const emitFromMain = (target: WindowBusTarget, topic: string, payload: unknown): void =>
    deliverEvent(makeMainEnv(target, { kind: 'event', topic, payload }), null)

  const getTopologySnapshot = () => ({
    windows: Array.from(peers.values()).map(
      ({ spec: { windowId, role, slotKey, surfaceKind } }) => ({
        windowId,
        role,
        slotKey,
        surfaceKind
      })
    )
  })

  const broadcastTopology = (): void =>
    emitFromMain({ kind: 'broadcast' }, 'windowTopology.changed', getTopologySnapshot())

  const rejectForPeer = (windowId: OrcaWindowId, code: WindowBusErrorCode, msg: string): void => {
    for (const [wireCallId, entry] of Array.from(pending.entries())) {
      if (entry.targetId === windowId) {
        pending.delete(wireCallId)
        if (peers.get(entry.callerId)?.spec.frameToken === entry.callerFrame) {
          sendErr(entry.callerId, entry.callerCallId, code, msg)
        }
      } else if (entry.callerId === windowId) {
        pending.delete(wireCallId)
      }
    }
  }

  const runMainRpc = async (
    sender: LoopbackPeerEntry<TClient>,
    callId: string,
    ns: string,
    method: string,
    args: unknown[]
  ): Promise<void> => {
    const handler = mainHandlers.get(`${ns}\0${method}`)
    if (!handler) {
      sendErr(sender.spec.windowId, callId, 'HANDLER_ERROR', `No main handler for ${ns}.${method}`)
      return
    }
    const frame = sender.spec.frameToken
    try {
      const result = await wire.invokeWindowBusRpcHandler(handler, args)
      if (peers.get(sender.spec.windowId)?.spec.frameToken === frame) {
        sendMain(sender.spec.windowId, { kind: 'rpc-response', callId, ok: true, result })
      }
    } catch (error) {
      if (peers.get(sender.spec.windowId)?.spec.frameToken === frame) {
        sendErr(
          sender.spec.windowId,
          callId,
          wire.readWindowBusErrorCode(error),
          wire.readWindowBusErrorMessage(error)
        )
      }
    }
  }

  const routeFromPeer = (sender: LoopbackPeerEntry<TClient>, raw: unknown): void => {
    if (
      !wire.isRecord(raw) ||
      typeof raw.serializedPayload !== 'string' ||
      typeof raw.messageId !== 'string'
    ) {
      return
    }
    const payload = wire.parseWindowBusWirePayload(raw.serializedPayload)
    if (!payload) {
      return
    }
    const target = wire.parseWindowBusTarget(raw.target)
    if (!target) {
      if (payload.kind === 'rpc-request') {
        sendErr(
          sender.spec.windowId,
          payload.callId,
          'INVALID_ENVELOPE',
          'Invalid window bus target'
        )
      }
      return
    }
    const messageId = raw.messageId || createNonSecureContextUuid()
    const stamp = (destTarget: WindowBusTarget, body: string): WindowBusEnvelope => ({
      messageId,
      senderWindowId: sender.spec.windowId,
      senderSlotKey: sender.spec.slotKey,
      target: destTarget,
      serializedPayload: body
    })
    if (payload.kind === 'event') {
      deliverEvent(stamp(target, raw.serializedPayload), sender.spec.windowId)
      return
    }
    if (payload.kind === 'rpc-response') {
      const entry = pending.get(payload.callId)
      if (
        !entry ||
        entry.targetId !== sender.spec.windowId ||
        entry.targetFrame !== sender.spec.frameToken
      ) {
        return
      }
      pending.delete(payload.callId)
      if (peers.get(entry.callerId)?.spec.frameToken === entry.callerFrame) {
        const body = wire.encodeWindowBusWirePayload({ ...payload, callId: entry.callerCallId })
        deliver(entry.callerId, stamp({ kind: 'unicast', windowId: entry.callerId }, body))
      }
      return
    }
    switch (target.kind) {
      case 'main':
        void runMainRpc(sender, payload.callId, payload.namespace, payload.method, payload.args)
        return
      case 'broadcast':
        sendErr(
          sender.spec.windowId,
          payload.callId,
          'INVALID_ENVELOPE',
          'RPC requests cannot target broadcast'
        )
        return
      case 'unicast':
      case 'surface-owner': {
        const targetPeer = resolvePeer(target)
        if (!targetPeer) {
          const code =
            target.kind === 'surface-owner' ? 'SURFACE_NOT_DETACHED' : 'TARGET_WINDOW_CLOSED'
          sendErr(sender.spec.windowId, payload.callId, code, 'Window bus target unavailable')
          return
        }
        const wireCallId = `loopback_call_${++wireCallCounter}_${createNonSecureContextUuid()}`
        pending.set(wireCallId, {
          callerCallId: payload.callId,
          callerId: sender.spec.windowId,
          callerFrame: sender.spec.frameToken,
          targetId: targetPeer.spec.windowId,
          targetFrame: targetPeer.spec.frameToken
        })
        const body = wire.encodeWindowBusWirePayload({ ...payload, callId: wireCallId })
        deliver(targetPeer.spec.windowId, stamp(target, body))
      }
    }
  }

  const registerMainHandler = (ns: string, handlers: wire.WindowBusRpcHandlerMap) =>
    wire.registerWindowBusHandlersInMap(mainHandlers, ns, handlers)
  registerMainHandler('windowTopology', { getSnapshot: getTopologySnapshot })

  return {
    addPeer: (spec: wire.LoopbackPeerSpec): TClient => {
      const full: Required<wire.LoopbackPeerSpec> = {
        windowId: spec.windowId,
        role: spec.role,
        slotKey: spec.slotKey,
        surfaceKind: spec.surfaceKind ?? null,
        frameToken: spec.frameToken ?? `frame-${spec.windowId}-1`
      }
      const listeners = new Set<(envelope: WindowBusEnvelope) => void>()
      const peer: LoopbackPeerEntry<TClient> = {
        spec: full,
        listeners,
        client: createClient({
          windowId: full.windowId,
          slotKey: full.slotKey,
          busPost: (envelope) => routeFromPeer(peer, envelope),
          onBusMessage: (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          }
        })
      }
      peers.set(full.windowId, peer)
      broadcastTopology()
      return peer.client
    },
    removePeer: (windowId: OrcaWindowId): void => {
      const peer = peers.get(windowId)
      if (!peer) {
        return
      }
      peers.delete(windowId)
      peer.client.dispose()
      rejectForPeer(windowId, 'TARGET_WINDOW_CLOSED', `Target window ${windowId} closed`)
      broadcastTopology()
    },
    rotatePeerFrameToken: (windowId: OrcaWindowId, nextFrameToken: string): void => {
      const peer = peers.get(windowId)
      if (!peer || peer.spec.frameToken === nextFrameToken) {
        return
      }
      peer.spec = { ...peer.spec, frameToken: nextFrameToken }
      rejectForPeer(windowId, 'TARGET_FRAME_ROTATED', `Target window ${windowId} rotated frame`)
      broadcastTopology()
    },
    getPeer: (windowId: OrcaWindowId): TClient | null => peers.get(windowId)?.client ?? null,
    registerMainHandler,
    emitFromMain,
    dispose: (): void => {
      for (const peer of peers.values()) {
        peer.client.dispose()
      }
      peers.clear()
      pending.clear()
      mainHandlers.clear()
    }
  }
}
