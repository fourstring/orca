import { randomUUID } from 'node:crypto'
import {
  MULTI_WINDOW_IPC_CHANNELS,
  type WindowBusEnvelope,
  type WindowBusErrorCode,
  type WindowBusTarget
} from '../../../shared/multi-window/window-bus-protocol'
import type { OrcaWindowId } from '../../../shared/multi-window/window-descriptor-types'
import { windowRegistry } from '../registry/managed-window-registry'
import * as wire from './window-bus-wire'

export { WINDOW_TOPOLOGY_CHANGED_TOPIC } from './window-bus-wire'
export type * from './window-bus-wire'

type PendingWindowRpc = {
  readonly callerCallId: string
  readonly callerId: OrcaWindowId
  readonly callerFrame: string | null
  readonly targetId: OrcaWindowId
  readonly targetFrame: string | null
}

export function createWindowBusHub(deps: wire.WindowBusHubDeps) {
  const { registry, deliverToWindow } = deps
  const nextId = deps.createMessageId ?? (() => randomUUID())
  const pendingCalls = new Map<string, PendingWindowRpc>()
  const mainHandlers = new Map<string, wire.MainWindowBusRpcHandler>()
  const mainEvents = new Map<string, Set<wire.MainWindowBusEventListener>>()
  const knownWindows = new Set<OrcaWindowId>()
  let wireCallCounter = 0

  const getTopologySnapshot = () => wire.buildWindowTopologySnapshot(registry)
  const sendMain = (windowId: OrcaWindowId, payload: wire.WindowBusWirePayload): void =>
    deliverToWindow(
      windowId,
      wire.createMainWindowBusEnvelope(nextId(), { kind: 'unicast', windowId }, payload)
    )
  const sendErr = (
    id: OrcaWindowId,
    callId: string,
    errorCode: WindowBusErrorCode,
    errorMessage: string
  ): void => sendMain(id, { kind: 'rpc-response', callId, ok: false, errorCode, errorMessage })

  const routeEvent = (
    env: WindowBusEnvelope,
    topic: string,
    payload: unknown,
    senderId: OrcaWindowId | null
  ): void => {
    switch (env.target.kind) {
      case 'unicast':
      case 'surface-owner': {
        const targetRecord = wire.resolveWindowBusTargetRecord(registry, env.target)
        if (targetRecord) {
          deliverToWindow(targetRecord.windowId, env)
        }
        return
      }
      case 'broadcast': {
        for (const record of wire.listWorkbenchHubRecords(registry)) {
          if (!env.target.excludeSelf || record.windowId !== senderId) {
            deliverToWindow(record.windowId, env)
          }
        }
        return
      }
      case 'main': {
        const meta = { senderWindowId: env.senderWindowId, senderSlotKey: env.senderSlotKey }
        for (const listener of Array.from(mainEvents.get(topic) ?? [])) {
          try {
            listener(payload, meta)
          } catch {
            // Isolate main event listener exceptions so sibling listeners still receive updates.
          }
        }
      }
    }
  }

  const emitFromMain = (target: WindowBusTarget, topic: string, payload: unknown): void =>
    routeEvent(
      wire.createMainWindowBusEnvelope(nextId(), target, { kind: 'event', topic, payload }),
      topic,
      payload,
      null
    )

  const broadcastTopologyChanged = (): void =>
    emitFromMain({ kind: 'broadcast' }, wire.WINDOW_TOPOLOGY_CHANGED_TOPIC, getTopologySnapshot())

  const rejectPending = (windowId: OrcaWindowId, code: WindowBusErrorCode, msg: string): void => {
    for (const [wireCallId, p] of Array.from(pendingCalls.entries())) {
      if (p.targetId === windowId) {
        pendingCalls.delete(wireCallId)
        if (registry.getRecordByWindowId(p.callerId)?.mainFrameToken === p.callerFrame) {
          sendErr(p.callerId, p.callerCallId, code, msg)
        }
      } else if (p.callerId === windowId) {
        pendingCalls.delete(wireCallId)
      }
    }
  }

  const runMainRpc = async (
    sender: wire.WindowBusHubRecord,
    callId: string,
    ns: string,
    method: string,
    args: unknown[]
  ): Promise<void> => {
    const handler = mainHandlers.get(`${ns}\0${method}`)
    if (!handler) {
      sendErr(sender.windowId, callId, 'HANDLER_ERROR', `No main handler for ${ns}.${method}`)
      return
    }
    const reply = (payload: wire.WindowBusWirePayload): void => {
      if (registry.getRecordByWindowId(sender.windowId)?.mainFrameToken === sender.mainFrameToken) {
        sendMain(sender.windowId, payload)
      }
    }
    try {
      reply({
        kind: 'rpc-response',
        callId,
        ok: true,
        result: await wire.invokeMainWindowBusHandler(handler, args)
      })
    } catch (error) {
      reply({
        kind: 'rpc-response',
        callId,
        ok: false,
        errorCode: wire.readWindowBusErrorCode(error),
        errorMessage: wire.readWindowBusErrorMessage(error)
      })
    }
  }

  const handleIncomingEnvelope = (sender: wire.WindowBusSender, raw: unknown): void => {
    const rec = registry.fromSender(sender)
    if (!rec || !wire.isWorkbenchRole(rec.role)) {
      return
    }
    const parsed = wire.parseIncomingWindowBusEnvelope(raw, nextId)
    if (!parsed) {
      return
    }
    const { messageId, serializedPayload, payload, target } = parsed
    if (!target) {
      if (payload.kind === 'rpc-request') {
        sendErr(rec.windowId, payload.callId, 'INVALID_ENVELOPE', 'Invalid window bus target')
      }
      return
    }
    if (!knownWindows.has(rec.windowId)) {
      knownWindows.add(rec.windowId)
      broadcastTopologyChanged()
    }
    const stamp = (destTarget: WindowBusTarget, body: string): WindowBusEnvelope => ({
      messageId,
      senderWindowId: rec.windowId,
      senderSlotKey: rec.slotKey,
      target: destTarget,
      serializedPayload: body
    })
    if (payload.kind === 'event') {
      routeEvent(stamp(target, serializedPayload), payload.topic, payload.payload, rec.windowId)
      return
    }
    if (payload.kind === 'rpc-response') {
      const p = pendingCalls.get(payload.callId)
      const frame = sender.mainFrame?.frameToken
      if (
        !p ||
        p.targetId !== rec.windowId ||
        p.targetFrame !== rec.mainFrameToken ||
        (frame !== undefined && frame !== p.targetFrame)
      ) {
        return
      }
      pendingCalls.delete(payload.callId)
      if (registry.getRecordByWindowId(p.callerId)?.mainFrameToken === p.callerFrame) {
        const body = wire.encodeWindowBusWirePayload({ ...payload, callId: p.callerCallId })
        deliverToWindow(p.callerId, stamp({ kind: 'unicast', windowId: p.callerId }, body))
      }
      return
    }
    switch (target.kind) {
      case 'main':
        void runMainRpc(rec, payload.callId, payload.namespace, payload.method, payload.args)
        return
      case 'broadcast':
        sendErr(
          rec.windowId,
          payload.callId,
          'INVALID_ENVELOPE',
          'RPC requests cannot target broadcast'
        )
        return
      case 'unicast':
      case 'surface-owner': {
        const targetRec = wire.resolveWindowBusTargetRecord(registry, target)
        if (!targetRec) {
          const code =
            target.kind === 'surface-owner' ? 'SURFACE_NOT_DETACHED' : 'TARGET_WINDOW_CLOSED'
          sendErr(rec.windowId, payload.callId, code, 'Window bus target unavailable')
          return
        }
        const wireCallId = `hub_call_${++wireCallCounter}_${nextId()}`
        pendingCalls.set(wireCallId, {
          callerCallId: payload.callId,
          callerId: rec.windowId,
          callerFrame: rec.mainFrameToken,
          targetId: targetRec.windowId,
          targetFrame: targetRec.mainFrameToken
        })
        const body = wire.encodeWindowBusWirePayload({ ...payload, callId: wireCallId })
        deliverToWindow(targetRec.windowId, stamp(target, body))
      }
    }
  }

  const registerMainHandler = (ns: string, handlers: wire.MainWindowBusRpcHandlerMap) =>
    wire.registerMainBusHandlersInMap(mainHandlers, ns, handlers)
  const subscribeMainEvent = (topic: string, listener: wire.MainWindowBusEventListener) =>
    wire.subscribeMainBusEventInMap(mainEvents, topic, listener)

  const unsubs = [
    registerMainHandler('windowTopology', { getSnapshot: getTopologySnapshot }),
    registry.onWindowGone((info) => {
      knownWindows.delete(info.windowId)
      rejectPending(info.windowId, 'TARGET_WINDOW_CLOSED', `Target window ${info.windowId} closed`)
      if (wire.isWorkbenchRole(info.role)) {
        broadcastTopologyChanged()
      }
    }),
    registry.onFrameTokenRotated((info) => {
      rejectPending(
        info.windowId,
        'TARGET_FRAME_ROTATED',
        `Target window ${info.windowId} rotated frame`
      )
      broadcastTopologyChanged()
    }),
    registry.onWindowRegistered?.((rec) => {
      if (wire.isWorkbenchRole(rec.role)) {
        knownWindows.add(rec.windowId)
        broadcastTopologyChanged()
      }
    })
  ]

  return {
    handleIncomingEnvelope,
    registerMainHandler,
    subscribeMainEvent,
    emitFromMain,
    getTopologySnapshot,
    broadcastTopologyChanged,
    dispose: () => {
      for (const unsub of unsubs) {
        unsub?.()
      }
      pendingCalls.clear()
      mainHandlers.clear()
      mainEvents.clear()
      knownWindows.clear()
    }
  }
}

export type WindowBusHub = ReturnType<typeof createWindowBusHub>
let defaultHub: WindowBusHub | null = null
let uninstallDefaultBusPost: (() => void) | null = null

export function getDefaultWindowBusHub(): WindowBusHub {
  return (defaultHub ??= createWindowBusHub({
    registry: windowRegistry,
    deliverToWindow: (windowId, envelope) => {
      const rec = windowRegistry.getRecordByWindowId(windowId)
      if (rec && !rec.webContents.isDestroyed()) {
        rec.webContents.send(MULTI_WINDOW_IPC_CHANNELS.BUS_MESSAGE, envelope)
      }
    }
  }))
}

export function installDefaultWindowBusHub(
  bindBusPost: (
    busPost: (event: { readonly sender: wire.WindowBusSender }, envelope: WindowBusEnvelope) => void
  ) => () => void
): () => void {
  uninstallDefaultBusPost?.()
  const hub = getDefaultWindowBusHub()
  const uninstall = bindBusPost((ev, env) => hub.handleIncomingEnvelope(ev.sender, env))
  uninstallDefaultBusPost = uninstall
  return () => {
    if (uninstallDefaultBusPost === uninstall) {
      uninstallDefaultBusPost = null
    }
    uninstall()
  }
}

export const registerMainWindowBusHandler = (ns: string, h: wire.MainWindowBusRpcHandlerMap) =>
  getDefaultWindowBusHub().registerMainHandler(ns, h)
export const subscribeMainWindowBusEvent = (topic: string, fn: wire.MainWindowBusEventListener) =>
  getDefaultWindowBusHub().subscribeMainEvent(topic, fn)
export const emitMainWindowBusEvent = (target: WindowBusTarget, topic: string, payload: unknown) =>
  getDefaultWindowBusHub().emitFromMain(target, topic, payload)
export const broadcastWindowTopologyChanged = (): void =>
  getDefaultWindowBusHub().broadcastTopologyChanged()
