import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse as devalueParse, stringify as devalueStringify } from 'devalue'
import type {
  WindowBusEnvelope,
  WindowBusErrorCode,
  WindowBusTarget
} from '../../../shared/multi-window/window-bus-protocol'
import type {
  DetachedSurfaceKind,
  OrcaWindowId,
  WindowRole,
  WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import { createManagedWindowRegistry } from '../registry/managed-window-registry'
import {
  createTestManagedWindow,
  type TestManagedWindow
} from '../registry/testing/test-managed-window'
import { WINDOW_TOPOLOGY_CHANGED_TOPIC, createWindowBusHub } from './window-bus-hub'

type RpcRejection = {
  readonly code: WindowBusErrorCode
  readonly message: string
}

type DecodedPayload =
  | { kind: 'rpc-request'; callId: string; namespace: string; method: string; args: unknown[] }
  | { kind: 'rpc-response'; callId: string; ok: true; result: unknown }
  | {
      kind: 'rpc-response'
      callId: string
      ok: false
      errorCode: WindowBusErrorCode
      errorMessage: string
    }
  | { kind: 'event'; topic: string; payload: unknown }

function decodePayload(envelope: WindowBusEnvelope): DecodedPayload {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Test harness decodes envelopes created by WindowBusHub and test peers.
  return devalueParse(envelope.serializedPayload) as DecodedPayload
}

function createRealRegistryBusHarness() {
  const registry = createManagedWindowRegistry<TestManagedWindow>()
  const windowsById = new Map<OrcaWindowId, TestManagedWindow>()
  const deliveredByWindow = new Map<OrcaWindowId, WindowBusEnvelope[]>()
  const pendingByCallerAndCallId = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: RpcRejection) => void }
  >()
  let callCounter = 0
  let msgCounter = 0

  const pendingKey = (windowId: OrcaWindowId, callId: string): string => `${windowId}\0${callId}`

  const hub = createWindowBusHub({
    registry,
    createMessageId: () => `msg-${++msgCounter}`,
    deliverToWindow: (windowId, envelope) => {
      const inbox = deliveredByWindow.get(windowId) ?? []
      inbox.push(envelope)
      deliveredByWindow.set(windowId, inbox)

      const decoded = decodePayload(envelope)
      if (decoded.kind === 'rpc-response') {
        const key = pendingKey(windowId, decoded.callId)
        const entry = pendingByCallerAndCallId.get(key)
        if (entry) {
          pendingByCallerAndCallId.delete(key)
          if (decoded.ok) {
            entry.resolve(decoded.result)
          } else {
            entry.reject({ code: decoded.errorCode, message: decoded.errorMessage })
          }
        }
      }
    }
  })

  const addWindow = (init: {
    windowId: OrcaWindowId
    browserWindowId: number
    webContentsId: number
    role: WindowRole
    slotKey: WindowSlotKey
    surfaceKind: DetachedSurfaceKind | null
    frameToken: string
  }): TestManagedWindow => {
    const win = createTestManagedWindow({
      browserWindowId: init.browserWindowId,
      webContentsId: init.webContentsId,
      frameToken: init.frameToken
    })
    windowsById.set(init.windowId, win)
    deliveredByWindow.set(init.windowId, [])
    registry.registerWindow({
      windowId: init.windowId,
      role: init.role,
      slotKey: init.slotKey,
      surfaceKind: init.surfaceKind,
      window: win
    })
    return win
  }

  const closeWindow = (windowId: OrcaWindowId): void => {
    const win = windowsById.get(windowId)
    if (!win) {
      return
    }
    win.destroyed = true
    win.webContents.destroyed = true
    win.emitWindowEvent('closed')
  }

  const sendRpc = (
    senderWindowId: OrcaWindowId,
    target: WindowBusTarget,
    namespace: string,
    method: string,
    args: unknown[] = [],
    explicitCallId?: string
  ): { callId: string; promise: Promise<unknown> } => {
    const win = windowsById.get(senderWindowId)
    const record = registry.getRecordByWindowId(senderWindowId)
    if (!win || !record) {
      throw new Error(`Unknown test window ${senderWindowId}`)
    }
    const callId = explicitCallId ?? `call-${++callCounter}`
    const promise = new Promise<unknown>((resolve, reject) => {
      pendingByCallerAndCallId.set(pendingKey(senderWindowId, callId), { resolve, reject })
    })
    hub.handleIncomingEnvelope(win.webContents, {
      messageId: `req-${callId}`,
      senderWindowId,
      senderSlotKey: record.slotKey,
      target,
      serializedPayload: devalueStringify({
        kind: 'rpc-request',
        callId,
        namespace,
        method,
        args
      })
    })
    return { callId, promise }
  }

  const sendRawResponse = (
    senderWindowId: OrcaWindowId,
    wireCallId: string,
    result: unknown,
    frameTokenOverride?: string | null
  ): void => {
    const win = windowsById.get(senderWindowId)
    const record = registry.getRecordByWindowId(senderWindowId)
    if (!win || !record) {
      return
    }
    const sender =
      frameTokenOverride === undefined
        ? win.webContents
        : { id: win.webContents.id, mainFrame: { frameToken: frameTokenOverride } }
    hub.handleIncomingEnvelope(sender, {
      messageId: `res-${wireCallId}`,
      senderWindowId,
      senderSlotKey: record.slotKey,
      target: { kind: 'unicast', windowId: 'win_primary' },
      serializedPayload: devalueStringify({
        kind: 'rpc-response',
        callId: wireCallId,
        ok: true,
        result
      })
    })
  }

  return {
    hub,
    registry,
    addWindow,
    closeWindow,
    sendRpc,
    sendRawResponse,
    getDelivered: (windowId: OrcaWindowId) => deliveredByWindow.get(windowId) ?? [],
    clearDelivered: (windowId: OrcaWindowId) => {
      deliveredByWindow.set(windowId, [])
    }
  }
}

describe('createWindowBusHub', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('rejects in-flight RPC with TARGET_FRAME_ROTATED and drops late old-frame responses', async () => {
    const env = createRealRegistryBusHarness()
    env.addWindow({
      windowId: 'win_primary',
      browserWindowId: 1,
      webContentsId: 101,
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      frameToken: 'frame-primary-1'
    })
    const auxWin = env.addWindow({
      windowId: 'win_aux_1',
      browserWindowId: 2,
      webContentsId: 202,
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      frameToken: 'frame-aux-1'
    })
    env.clearDelivered('win_primary')
    env.clearDelivered('win_aux_1')

    const { promise } = env.sendRpc(
      'win_primary',
      { kind: 'unicast', windowId: 'win_aux_1' },
      'rightSidebar',
      'applyIntent',
      [{ kind: 'open' }]
    )
    const deliveredReq = env
      .getDelivered('win_aux_1')
      .map(decodePayload)
      .find((msg) => msg.kind === 'rpc-request')
    expect(deliveredReq?.kind).toBe('rpc-request')
    const wireCallId = deliveredReq?.kind === 'rpc-request' ? deliveredReq.callId : ''

    auxWin.webContents.rotateMainFrame('frame-aux-2')

    await expect(promise).rejects.toMatchObject({ code: 'TARGET_FRAME_ROTATED' })

    const beforeLateReplyCount = env.getDelivered('win_primary').length
    env.sendRawResponse('win_aux_1', wireCallId, { ok: true }, 'frame-aux-1')
    await vi.advanceTimersByTimeAsync(1_000)

    expect(env.getDelivered('win_primary')).toHaveLength(beforeLateReplyCount)
    env.hub.dispose()
  })

  it('rejects in-flight RPC with TARGET_WINDOW_CLOSED and broadcasts topology via real ManagedWindowRegistry', async () => {
    const env = createRealRegistryBusHarness()
    env.addWindow({
      windowId: 'win_primary',
      browserWindowId: 1,
      webContentsId: 101,
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      frameToken: 'frame-primary-1'
    })
    env.addWindow({
      windowId: 'win_aux_1',
      browserWindowId: 2,
      webContentsId: 202,
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      frameToken: 'frame-aux-1'
    })
    env.clearDelivered('win_primary')

    const { promise } = env.sendRpc(
      'win_primary',
      { kind: 'unicast', windowId: 'win_aux_1' },
      'editor',
      'collectDirtyFiles',
      []
    )

    env.closeWindow('win_aux_1')

    await expect(promise).rejects.toMatchObject({ code: 'TARGET_WINDOW_CLOSED' })

    const topologyEvents = env
      .getDelivered('win_primary')
      .map(decodePayload)
      .filter((msg) => msg.kind === 'event' && msg.topic === WINDOW_TOPOLOGY_CHANGED_TOPIC)
    expect(topologyEvents.at(-1)).toEqual({
      kind: 'event',
      topic: 'windowTopology.changed',
      payload: {
        windows: [
          {
            windowId: 'win_primary',
            role: 'primary',
            slotKey: 'primary',
            surfaceKind: null
          }
        ]
      }
    })
    env.hub.dispose()
  })

  it('rejects surface-owner RPC with SURFACE_NOT_DETACHED when no auxiliary surface is registered', async () => {
    const env = createRealRegistryBusHarness()
    env.addWindow({
      windowId: 'win_primary',
      browserWindowId: 1,
      webContentsId: 101,
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      frameToken: 'frame-primary-1'
    })

    const { promise } = env.sendRpc(
      'win_primary',
      { kind: 'surface-owner', surfaceKind: 'right-sidebar' },
      'rightSidebar',
      'applyIntent',
      [{ kind: 'focus-search' }]
    )

    await expect(promise).rejects.toMatchObject({ code: 'SURFACE_NOT_DETACHED' })
    env.hub.dispose()
  })

  it('validates IPC envelopes strictly, strips extra properties, and isolates main event listener errors', async () => {
    const env = createRealRegistryBusHarness()
    const primaryWin = env.addWindow({
      windowId: 'win_primary',
      browserWindowId: 1,
      webContentsId: 101,
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      frameToken: 'frame-primary-1'
    })
    const auxWin = env.addWindow({
      windowId: 'win_aux_1',
      browserWindowId: 2,
      webContentsId: 202,
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      frameToken: 'frame-aux-1'
    })
    env.clearDelivered('win_primary')
    env.clearDelivered('win_aux_1')

    // Nullish and malformed envelopes must be silently dropped without throwing.
    expect(() => env.hub.handleIncomingEnvelope(primaryWin.webContents, null)).not.toThrow()
    expect(() => env.hub.handleIncomingEnvelope(primaryWin.webContents, undefined)).not.toThrow()
    expect(() =>
      env.hub.handleIncomingEnvelope(primaryWin.webContents, {
        messageId: 'bad-event',
        target: { kind: 'bogus-kind' },
        serializedPayload: devalueStringify({ kind: 'event', topic: 'x', payload: 1 })
      })
    ).not.toThrow()
    expect(env.getDelivered('win_aux_1')).toEqual([])

    // Invalid target on an RPC request must immediately reply with INVALID_ENVELOPE.
    env.clearDelivered('win_primary')
    env.hub.handleIncomingEnvelope(primaryWin.webContents, {
      messageId: 'bad-rpc',
      target: { kind: 'unicast', windowId: 'not-an-orca-id' },
      serializedPayload: devalueStringify({
        kind: 'rpc-request',
        callId: 'bad-target-call',
        namespace: 'rightSidebar',
        method: 'ping',
        args: []
      })
    })
    const invalidReply = env
      .getDelivered('win_primary')
      .map(decodePayload)
      .find((msg) => msg.kind === 'rpc-response' && msg.callId === 'bad-target-call')
    expect(invalidReply).toEqual({
      kind: 'rpc-response',
      callId: 'bad-target-call',
      ok: false,
      errorCode: 'INVALID_ENVELOPE',
      errorMessage: 'Invalid window bus target'
    })

    // Forged sender fields and extra untrusted properties must never leak to recipients.
    env.clearDelivered('win_primary')
    env.clearDelivered('win_aux_1')
    env.hub.handleIncomingEnvelope(auxWin.webContents, {
      messageId: 'forged-1',
      senderWindowId: 'win_primary',
      senderSlotKey: 'primary',
      target: { kind: 'broadcast', excludeSelf: true },
      extraUntrustedField: 'should-be-stripped',
      serializedPayload: devalueStringify({
        kind: 'event',
        topic: 'workspace.ping',
        payload: { from: 'aux' }
      })
    })
    expect(
      env
        .getDelivered('win_aux_1')
        .map(decodePayload)
        .filter((msg) => msg.kind === 'event' && msg.topic === 'workspace.ping')
    ).toEqual([])
    const deliveredBroadcast = env
      .getDelivered('win_primary')
      .find((e) => e.messageId === 'forged-1')
    expect(deliveredBroadcast).toBeDefined()
    expect(Object.keys(deliveredBroadcast ?? {}).sort()).toEqual([
      'messageId',
      'senderSlotKey',
      'senderWindowId',
      'serializedPayload',
      'target'
    ])
    expect(deliveredBroadcast).toMatchObject({
      senderWindowId: 'win_aux_1',
      senderSlotKey: 'right-sidebar'
    })

    // Throwing main event listeners must be isolated so sibling listeners still receive the event.
    const received: string[] = []
    env.hub.subscribeMainEvent('audit.topic', () => {
      throw new Error('listener boom')
    })
    env.hub.subscribeMainEvent('audit.topic', (payload, meta) => {
      received.push(`${meta.senderWindowId}:${String(payload)}`)
    })
    expect(() =>
      env.hub.handleIncomingEnvelope(auxWin.webContents, {
        messageId: 'main-evt-1',
        senderWindowId: 'win_primary',
        senderSlotKey: 'primary',
        target: { kind: 'main' },
        serializedPayload: devalueStringify({
          kind: 'event',
          topic: 'audit.topic',
          payload: 'hello'
        })
      })
    ).not.toThrow()
    expect(received).toEqual(['win_aux_1:hello'])
    env.hub.dispose()
  })

  it('remaps wire callIds so colliding callIds across windows cannot overwrite each other', async () => {
    const env = createRealRegistryBusHarness()
    env.addWindow({
      windowId: 'win_primary',
      browserWindowId: 1,
      webContentsId: 101,
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      frameToken: 'frame-primary-1'
    })
    const aux1 = env.addWindow({
      windowId: 'win_aux_1',
      browserWindowId: 2,
      webContentsId: 202,
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      frameToken: 'frame-aux-1'
    })
    env.addWindow({
      windowId: 'win_aux_2',
      browserWindowId: 3,
      webContentsId: 303,
      role: 'auxiliary-workbench',
      slotKey: 'tab-group:g1',
      surfaceKind: 'tab-group',
      frameToken: 'frame-aux-2-1'
    })
    env.clearDelivered('win_aux_1')

    // Two different windows both send the exact same caller callId to win_aux_1.
    const primaryCall = env.sendRpc(
      'win_primary',
      { kind: 'surface-owner', surfaceKind: 'right-sidebar' },
      'rightSidebar',
      'echo',
      ['from-primary'],
      'shared-call-1'
    )
    const aux2Call = env.sendRpc(
      'win_aux_2',
      { kind: 'unicast', windowId: 'win_aux_1' },
      'rightSidebar',
      'echo',
      ['from-aux2'],
      'shared-call-1'
    )

    const deliveredRequests = env
      .getDelivered('win_aux_1')
      .map(decodePayload)
      .filter((msg) => msg.kind === 'rpc-request')
    expect(deliveredRequests).toHaveLength(2)
    const wireIdPrimary =
      deliveredRequests[0].kind === 'rpc-request' ? deliveredRequests[0].callId : ''
    const wireIdAux2 =
      deliveredRequests[1].kind === 'rpc-request' ? deliveredRequests[1].callId : ''
    expect(wireIdPrimary).not.toBe(wireIdAux2)

    env.sendRawResponse('win_aux_1', wireIdAux2, new Map([['who', 'aux2']]))
    env.sendRawResponse('win_aux_1', wireIdPrimary, new Map([['who', 'primary']]))

    await expect(primaryCall.promise).resolves.toEqual(new Map([['who', 'primary']]))
    await expect(aux2Call.promise).resolves.toEqual(new Map([['who', 'aux2']]))

    // Colliding in-flight calls must BOTH receive TARGET_FRAME_ROTATED when target rotates.
    const rotPrimary = env.sendRpc(
      'win_primary',
      { kind: 'unicast', windowId: 'win_aux_1' },
      'rightSidebar',
      'slow',
      [],
      'shared-call-2'
    )
    const rotAux2 = env.sendRpc(
      'win_aux_2',
      { kind: 'unicast', windowId: 'win_aux_1' },
      'rightSidebar',
      'slow',
      [],
      'shared-call-2'
    )

    aux1.webContents.rotateMainFrame('frame-aux-1-v2')

    await expect(rotPrimary.promise).rejects.toMatchObject({ code: 'TARGET_FRAME_ROTATED' })
    await expect(rotAux2.promise).rejects.toMatchObject({ code: 'TARGET_FRAME_ROTATED' })
    env.hub.dispose()
  })

  it('drops pending responses when the caller frame rotates before the target replies', () => {
    const env = createRealRegistryBusHarness()
    const primaryWin = env.addWindow({
      windowId: 'win_primary',
      browserWindowId: 1,
      webContentsId: 101,
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null,
      frameToken: 'frame-primary-1'
    })
    env.addWindow({
      windowId: 'win_aux_1',
      browserWindowId: 2,
      webContentsId: 202,
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar',
      frameToken: 'frame-aux-1'
    })
    env.clearDelivered('win_aux_1')

    env.sendRpc('win_primary', { kind: 'unicast', windowId: 'win_aux_1' }, 'rightSidebar', 'ping')
    const req = env
      .getDelivered('win_aux_1')
      .map(decodePayload)
      .find((msg) => msg.kind === 'rpc-request')
    const wireCallId = req?.kind === 'rpc-request' ? req.callId : ''

    primaryWin.webContents.rotateMainFrame('frame-primary-2')
    env.clearDelivered('win_primary')

    env.sendRawResponse('win_aux_1', wireCallId, { pong: true })
    const lateResponses = env
      .getDelivered('win_primary')
      .map(decodePayload)
      .filter((msg) => msg.kind === 'rpc-response')
    expect(lateResponses).toEqual([])
    env.hub.dispose()
  })
})
