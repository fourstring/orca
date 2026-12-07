import { randomUUID } from 'node:crypto'
import {
  MULTI_WINDOW_IPC_CHANNELS,
  type WindowBusEnvelope,
  type WindowBusErrorCode,
  type WindowBusTarget
} from '../../../shared/multi-window/window-bus-protocol'
import type { OrcaWindowId } from '../../../shared/multi-window/window-descriptor-types'
import { windowRegistry } from '../registry/managed-window-registry'
import { installDefaultMainBusServices } from './main-agent-directory-registry'
import * as wire from './window-bus-wire'

export { WINDOW_TOPOLOGY_CHANGED_TOPIC } from './window-bus-wire'
export type * from './window-bus-wire'

export function createWindowBusHub(deps: wire.WindowBusHubDeps) {
  const { registry, deliverToWindow } = deps
  const nextId = deps.createMessageId ?? (() => randomUUID())
  const pendingCalls = new Map<string, wire.PendingWindowRpc>()
  const mainHandlers = new Map<string, wire.RegisteredMainWindowBusRpcHandler>()
  const mainEvents = new Map<string, Set<wire.MainWindowBusEventListener>>()
  const knownWindows = new Set<OrcaWindowId>()
  let wireCallCounter = 0

  const getTopologySnapshot = () => wire.buildWindowTopologySnapshot(registry)
  const sendMain = (id: OrcaWindowId, p: wire.WindowBusWirePayload): void =>
    deliverToWindow(
      id,
      wire.createMainWindowBusEnvelope(nextId(), { kind: 'unicast', windowId: id }, p)
    )
  const sendErr = (id: OrcaWindowId, callId: string, errorCode: WindowBusErrorCode, msg: string) =>
    sendMain(id, { kind: 'rpc-response', callId, ok: false, errorCode, errorMessage: msg })

  const routeEvent = (
    env: WindowBusEnvelope,
    topic: string,
    payload: unknown,
    senderId: OrcaWindowId | null,
    senderFrameToken: string | null
  ): void => {
    if (env.target.kind === 'unicast' || env.target.kind === 'surface-owner') {
      const targetRecord = wire.resolveWindowBusTargetRecord(registry, env.target)
      if (targetRecord) {
        deliverToWindow(targetRecord.windowId, env)
      }
      return
    }
    if (env.target.kind === 'broadcast') {
      for (const rec of wire.listWorkbenchHubRecords(registry)) {
        if (!env.target.excludeSelf || rec.windowId !== senderId) {
          deliverToWindow(rec.windowId, env)
        }
      }
      return
    }
    wire.dispatchMainBusEvent(mainEvents, topic, payload, {
      senderWindowId: env.senderWindowId,
      senderSlotKey: env.senderSlotKey,
      senderFrameToken
    })
  }

  const emitFromMain = (target: WindowBusTarget, topic: string, payload: unknown): void =>
    routeEvent(
      wire.createMainWindowBusEnvelope(nextId(), target, { kind: 'event', topic, payload }),
      topic,
      payload,
      null,
      null
    )

  const broadcastTopologyChanged = (): void =>
    emitFromMain({ kind: 'broadcast' }, wire.WINDOW_TOPOLOGY_CHANGED_TOPIC, getTopologySnapshot())

  const isCallerLive = (id: OrcaWindowId, frame: string | null): boolean =>
    registry.getRecordByWindowId(id)?.mainFrameToken === frame

  const rejectPending = (windowId: OrcaWindowId, code: WindowBusErrorCode, msg: string): void => {
    for (const [wireCallId, p] of Array.from(pendingCalls.entries())) {
      if (p.targetId === windowId) {
        pendingCalls.delete(wireCallId)
        if (isCallerLive(p.callerId, p.callerFrame)) {
          sendErr(p.callerId, p.callerCallId, code, msg)
        }
      } else if (p.callerId === windowId) {
        pendingCalls.delete(wireCallId)
      }
    }
  }

  const runMainRpc = async (
    s: wire.WindowBusHubRecord,
    callId: string,
    ns: string,
    method: string,
    args: unknown[]
  ): Promise<void> => {
    const handler = mainHandlers.get(`${ns}\0${method}`)
    if (!handler) {
      sendErr(s.windowId, callId, 'HANDLER_ERROR', `No main handler for ${ns}.${method}`)
      return
    }
    const ctx = {
      senderWindowId: s.windowId,
      senderSlotKey: s.slotKey,
      senderFrameToken: s.mainFrameToken
    }
    const response: wire.WindowBusWirePayload = await Promise.resolve()
      .then(() => wire.invokeMainWindowBusHandler(handler, args, ctx))
      .then(
        (result): wire.WindowBusWirePayload => ({ kind: 'rpc-response', callId, ok: true, result }),
        (error): wire.WindowBusWirePayload => ({
          kind: 'rpc-response',
          callId,
          ok: false,
          errorCode: wire.readWindowBusErrorCode(error),
          errorMessage: wire.readWindowBusErrorMessage(error)
        })
      )
    if (isCallerLive(s.windowId, s.mainFrameToken)) {
      sendMain(s.windowId, response)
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
    const liveFrame = sender.mainFrame?.frameToken
    if (payload.kind === 'event') {
      if (target.kind === 'main' && liveFrame !== undefined && liveFrame !== rec.mainFrameToken) {
        return
      }
      routeEvent(
        stamp(target, serializedPayload),
        payload.topic,
        payload.payload,
        rec.windowId,
        rec.mainFrameToken
      )
      return
    }
    if (payload.kind === 'rpc-response') {
      const p = pendingCalls.get(payload.callId)
      if (
        !p ||
        p.targetId !== rec.windowId ||
        p.targetFrame !== rec.mainFrameToken ||
        (liveFrame !== undefined && liveFrame !== p.targetFrame)
      ) {
        return
      }
      pendingCalls.delete(payload.callId)
      if (isCallerLive(p.callerId, p.callerFrame)) {
        deliverToWindow(
          p.callerId,
          stamp(
            { kind: 'unicast', windowId: p.callerId },
            wire.encodeWindowBusWirePayload({ ...payload, callId: p.callerCallId })
          )
        )
      }
      return
    }
    if (target.kind === 'main') {
      if (liveFrame !== undefined && liveFrame !== rec.mainFrameToken) {
        sendErr(rec.windowId, payload.callId, 'TARGET_FRAME_ROTATED', 'Caller frame rotated')
        return
      }
      void runMainRpc(rec, payload.callId, payload.namespace, payload.method, payload.args)
      return
    }
    if (target.kind === 'broadcast') {
      sendErr(
        rec.windowId,
        payload.callId,
        'INVALID_ENVELOPE',
        'RPC requests cannot target broadcast'
      )
      return
    }
    const targetRec = wire.resolveWindowBusTargetRecord(registry, target)
    if (!targetRec) {
      const code = target.kind === 'surface-owner' ? 'SURFACE_NOT_DETACHED' : 'TARGET_WINDOW_CLOSED'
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
    deliverToWindow(
      targetRec.windowId,
      stamp(target, wire.encodeWindowBusWirePayload({ ...payload, callId: wireCallId }))
    )
  }

  const registerMainHandler = (ns: string, h: wire.MainWindowBusRpcHandlerMap) =>
    wire.registerMainBusHandlersInMap(mainHandlers, ns, h)
  const registerAuthenticatedMainHandler = (
    ns: string,
    h: wire.MainWindowBusAuthenticatedRpcHandlerMap
  ) => wire.registerAuthenticatedMainBusHandlersInMap(mainHandlers, ns, h)
  const subscribeMainEvent = (topic: string, fn: wire.MainWindowBusEventListener) =>
    wire.subscribeMainBusEventInMap(mainEvents, topic, fn)
  const unsubs = [
    registerMainHandler('windowTopology', { getSnapshot: getTopologySnapshot }),
    registry.onWindowGone((i) => {
      knownWindows.delete(i.windowId)
      rejectPending(i.windowId, 'TARGET_WINDOW_CLOSED', `Target window ${i.windowId} closed`)
      if (wire.isWorkbenchRole(i.role)) {
        broadcastTopologyChanged()
      }
    }),
    registry.onFrameTokenRotated((i) => {
      rejectPending(i.windowId, 'TARGET_FRAME_ROTATED', `Target window ${i.windowId} rotated frame`)
      broadcastTopologyChanged()
    }),
    registry.onWindowRegistered?.((rec) => {
      if (wire.isWorkbenchRole(rec.role)) {
        knownWindows.add(rec.windowId)
        broadcastTopologyChanged()
      }
    })
  ]
  const dispose = (): void => {
    unsubs.forEach((u) => u?.())
    pendingCalls.clear()
    mainHandlers.clear()
    mainEvents.clear()
    knownWindows.clear()
  }
  return {
    handleIncomingEnvelope,
    registerMainHandler,
    registerAuthenticatedMainHandler,
    subscribeMainEvent,
    emitFromMain,
    getTopologySnapshot,
    broadcastTopologyChanged,
    dispose
  }
}

export type WindowBusHub = ReturnType<typeof createWindowBusHub>
let defaultHub: WindowBusHub | null = null
let uninstallDefaultBusPost: (() => void) | null = null

export const getDefaultWindowBusHub = (): WindowBusHub =>
  (defaultHub ??= createWindowBusHub({
    registry: windowRegistry,
    deliverToWindow: (windowId, envelope) => {
      const rec = windowRegistry.getRecordByWindowId(windowId)
      if (rec && !rec.webContents.isDestroyed()) {
        rec.webContents.send(MULTI_WINDOW_IPC_CHANNELS.BUS_MESSAGE, envelope)
      }
    }
  }))

export function installDefaultWindowBusHub(
  bindBusPost: (
    busPost: (event: { readonly sender: wire.WindowBusSender }, envelope: WindowBusEnvelope) => void
  ) => () => void
): () => void {
  uninstallDefaultBusPost?.()
  const hub = getDefaultWindowBusHub()
  const stopBus = bindBusPost((ev, env) => hub.handleIncomingEnvelope(ev.sender, env))
  const uninstall = installDefaultMainBusServices(hub, stopBus)
  uninstallDefaultBusPost = uninstall
  return () => {
    uninstallDefaultBusPost = uninstallDefaultBusPost === uninstall ? null : uninstallDefaultBusPost
    uninstall()
  }
}

export const registerMainWindowBusHandler = (ns: string, h: wire.MainWindowBusRpcHandlerMap) =>
  getDefaultWindowBusHub().registerMainHandler(ns, h)
export const registerMainWindowBusAuthenticatedHandler = (
  ns: string,
  h: wire.MainWindowBusAuthenticatedRpcHandlerMap
) => getDefaultWindowBusHub().registerAuthenticatedMainHandler(ns, h)
export const subscribeMainWindowBusEvent = (topic: string, fn: wire.MainWindowBusEventListener) =>
  getDefaultWindowBusHub().subscribeMainEvent(topic, fn)
export const emitMainWindowBusEvent = (target: WindowBusTarget, topic: string, payload: unknown) =>
  getDefaultWindowBusHub().emitFromMain(target, topic, payload)
export const broadcastWindowTopologyChanged = (): void =>
  getDefaultWindowBusHub().broadcastTopologyChanged()
