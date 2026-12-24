import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { RemoteRuntimeSharedControlConnection } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-connection'
import {
  createEnvironmentFromPairingOffer,
  getPreferredPairedRuntimeConnection
} from '../../../../shared/remote-runtime/host-catalog/runtime-environments'
import { PAIRING_OFFER_VERSION } from '../../../../shared/remote-runtime/pairing/mobile-relay-pairing-offer'
import type {
  RuntimeRpcFailure,
  RuntimeRpcResponse,
  RuntimeRpcSuccess
} from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import {
  LspReleaseClientLeasesParamsSchema,
  LspSyncDocumentParamsSchema,
  type LspSyncDocumentParams
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LspDescriptorRegistry } from '../../../runtime/lsp/descriptor-registry/lsp-descriptor-registry'
import { LspSessionSupervisor } from '../../../runtime/lsp/session-pool/lsp-session-supervisor'
import {
  createInMemoryLspHarness,
  TS_DESCRIPTOR
} from '../../../runtime/lsp/session-pool/lsp-session-test-harness'
import {
  applyRuntimeEnvironmentCapabilityVerdict,
  captureRuntimeEnvironmentCapabilityEvidence,
  resetRuntimeEnvironmentCapabilityEvidence,
  runtimeEnvironmentConnectionPairingKey
} from '../connections/runtime-environment-capability-evidence'
import { sharedControlConnections } from '../connections/runtime-environment-connection-caches'
import {
  executeSupportRoutedCall,
  shouldRouteSubscriptionBySupport
} from '../requests/runtime-environment-support-routing'

const { callRuntimeEnvironmentMock, isFullTrustSenderMock } = vi.hoisted(() => ({
  callRuntimeEnvironmentMock:
    vi.fn<
      (
        userDataPath: string,
        environmentId: string,
        method: string,
        params?: unknown
      ) => Promise<RuntimeRpcResponse<unknown>>
    >(),
  isFullTrustSenderMock: vi.fn<(sender: WebContents) => boolean>(() => true)
}))

vi.mock('../requests/runtime-environment-transport-routing', () => ({
  callRuntimeEnvironment: callRuntimeEnvironmentMock
}))

vi.mock('../../renderer-requests/main-renderer-sender-trust', () => ({
  isFullTrustRendererSender: isFullTrustSenderMock
}))

import {
  captureRemoteLspSenderLease,
  guardInboundRendererLspRpcCall,
  prepareRemoteLspOutboundDispatch
} from './runtime-environment-lsp-sender-leases'

let nextSenderId = 900

function createFakeWebContents(): {
  sender: WebContents
  mainFrame: object
  subFrame: object
  emitNavigate: () => void
  emitProcessGone: () => void
  emitDestroyed: () => void
} {
  const emitter = new EventEmitter()
  const id = ++nextSenderId
  const mainFrame = { routingId: 1 }
  const subFrame = { routingId: 2 }
  let destroyed = false
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The lease uses only sender identity, frame, destruction state and EventEmitter lifecycle hooks.
  const sender = Object.assign(emitter, {
    id,
    mainFrame,
    isDestroyed: () => destroyed,
    getType: () => 'window'
  }) as unknown as WebContents
  return {
    sender,
    mainFrame,
    subFrame,
    emitNavigate: () => {
      emitter.emit('did-navigate')
    },
    emitProcessGone: () => {
      emitter.emit('render-process-gone')
    },
    emitDestroyed: () => {
      destroyed = true
      emitter.emit('destroyed')
    }
  }
}

function makeReleaseOk(id = 'release-1'): RuntimeRpcSuccess<{ released: true }> {
  return {
    id,
    ok: true,
    result: { released: true },
    _meta: { runtimeId: 'rt-remote-1' }
  }
}

function makeOfflineFailure(id = 'rel-offline'): RuntimeRpcFailure {
  return {
    id,
    ok: false,
    error: { code: 'remote_runtime_unavailable', message: 'offline' },
    _meta: { runtimeId: null }
  }
}

describe('remote LSP trusted sender document-generation leases', () => {
  beforeEach(() => {
    callRuntimeEnvironmentMock.mockReset()
    isFullTrustSenderMock.mockReset()
    isFullTrustSenderMock.mockReturnValue(true)
    callRuntimeEnvironmentMock.mockResolvedValue(makeReleaseOk())
    resetRuntimeEnvironmentCapabilityEvidence()
    sharedControlConnections.clear()
  })

  it('fences pre-await captured generations across navigation on paired and relayed WSL targets', async () => {
    const win = createFakeWebContents()
    const getUserDataPath = () => '/tmp/orca-user-data'
    const pairedEnv = 'env-paired-1'
    const relayedEnv = 'relayed-wsl:env-paired-1:wsl-ubuntu'

    const internalDispatch = prepareRemoteLspOutboundDispatch(
      '/tmp/orca-user-data',
      pairedEnv,
      'lsp.syncDocument',
      { syncKind: 'open', documentUri: 'file:///repo/internal.ts', clientInstanceId: 'internal-1' },
      undefined
    )
    expect(internalDispatch).toMatchObject({
      ok: true,
      params: {
        syncKind: 'open',
        documentUri: 'file:///repo/internal.ts',
        clientInstanceId: 'internal-1'
      }
    })
    const untrustedNullDispatch = prepareRemoteLspOutboundDispatch(
      '/tmp/orca-user-data',
      pairedEnv,
      'lsp.syncDocument',
      { syncKind: 'open', documentUri: 'file:///repo/anon.ts', clientInstanceId: 'spoofed' },
      null
    )
    expect(untrustedNullDispatch).toMatchObject({
      ok: true,
      params: { syncKind: 'open', documentUri: 'file:///repo/anon.ts' }
    })

    const gen1OpenPaired = captureRemoteLspSenderLease(
      { sender: win.sender, senderFrame: win.mainFrame },
      'lsp.syncDocument',
      getUserDataPath
    )
    expect(gen1OpenPaired).not.toBeNull()
    const stampedPaired = prepareRemoteLspOutboundDispatch(
      '/tmp/orca-user-data',
      pairedEnv,
      'lsp.syncDocument',
      {
        syncKind: 'open',
        documentUri: 'file:///repo/a.ts',
        clientInstanceId: 'spoofed-by-renderer'
      },
      gen1OpenPaired
    )
    expect(stampedPaired.ok).toBe(true)
    if (!stampedPaired.ok) {
      throw new Error('expected stamped dispatch')
    }
    expect(stampedPaired.params).toEqual({
      syncKind: 'open',
      documentUri: 'file:///repo/a.ts',
      clientInstanceId: gen1OpenPaired!.clientInstanceId
    })

    const stampedRelayed = prepareRemoteLspOutboundDispatch(
      '/tmp/orca-user-data',
      relayedEnv,
      'lsp.syncDocument',
      { syncKind: 'open', documentUri: 'file:///wsl/b.ts' },
      gen1OpenPaired
    )
    expect(stampedRelayed.ok).toBe(true)

    // Stale close is captured synchronously on Gen 1 BEFORE an async hop, then navigation retires Gen 1.
    const staleGen1Close = captureRemoteLspSenderLease(
      { sender: win.sender, senderFrame: win.mainFrame },
      'lsp.syncDocument',
      getUserDataPath
    )
    win.emitNavigate()
    await Promise.resolve()

    // Navigation symmetrically releases Gen 1 across BOTH normal paired and relayed WSL targets.
    expect(
      callRuntimeEnvironmentMock.mock.calls.map(([, envId, method, params]) => ({
        envId,
        method,
        params
      }))
    ).toEqual([
      {
        envId: pairedEnv,
        method: 'lsp.releaseClientLeases',
        params: { clientInstanceId: gen1OpenPaired!.clientInstanceId }
      },
      {
        envId: relayedEnv,
        method: 'lsp.releaseClientLeases',
        params: { clientInstanceId: gen1OpenPaired!.clientInstanceId }
      }
    ])

    // New page (Gen 2) mints a distinct clientInstanceId, while late Gen 1 close is rejected at dispatch.
    const gen2Open = captureRemoteLspSenderLease(
      { sender: win.sender, senderFrame: win.mainFrame },
      'lsp.syncDocument',
      getUserDataPath
    )
    expect(gen2Open!.clientInstanceId).not.toBe(gen1OpenPaired!.clientInstanceId)

    const staleDecision = prepareRemoteLspOutboundDispatch(
      '/tmp/orca-user-data',
      pairedEnv,
      'lsp.syncDocument',
      { syncKind: 'close', documentUri: 'file:///repo/a.ts' },
      staleGen1Close
    )
    expect(staleDecision).toMatchObject({
      ok: false,
      response: {
        ok: false,
        error: { code: 'client_lease_retired' }
      }
    })
  })

  it('flushes mid-flight retired leases after offline release failure and enforces top-level sender boundaries', async () => {
    const win = createFakeWebContents()
    const survivorWin = createFakeWebContents()
    const getUserDataPath = () => '/tmp/orca-user-data'
    const envId = 'env-midflight-retry'
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    const docScope = {
      executionHostId: 'local' as const,
      worktree: '/repo',
      filePath: '/repo/inflight.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/inflight.ts'
    }
    let remoteOnline = true
    callRuntimeEnvironmentMock.mockImplementation(
      async (_userData, _targetEnv, method, rawParams) => {
        if (!remoteOnline) {
          return makeOfflineFailure()
        }
        if (method === 'lsp.syncDocument') {
          const p = LspSyncDocumentParamsSchema.parse(rawParams)
          const res = await supervisor.syncDocument({
            ...p,
            executionHostId: 'local',
            clientId: `conn-shared\0${p.clientInstanceId ?? 'anon'}`
          })
          return { id: 'sync-ok', ok: true, result: res, _meta: { runtimeId: 'rt-remote-1' } }
        }
        if (method === 'lsp.releaseClientLeases') {
          const p = LspReleaseClientLeasesParamsSchema.parse(rawParams)
          await supervisor.releaseClientLeases(`conn-shared\0${p.clientInstanceId}`)
          return makeReleaseOk()
        }
        return { id: 'status-ok', ok: true, result: {}, _meta: { runtimeId: 'rt-remote-1' } }
      }
    )

    expect(
      guardInboundRendererLspRpcCall({ sender: win.sender }, 'lsp.releaseClientLeases')
    ).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(
      guardInboundRendererLspRpcCall(
        { sender: win.sender, senderFrame: win.subFrame },
        'lsp.syncDocument'
      )
    ).toMatchObject({ ok: false, error: { code: 'forbidden' } })

    // Survivor window opens clean v1; crashing window opens and mutates dirty text on the shared remote connection.
    const survivorLease = captureRemoteLspSenderLease(
      { sender: survivorWin.sender, senderFrame: survivorWin.mainFrame },
      'lsp.syncDocument',
      getUserDataPath
    )!
    const survivorStamped = prepareRemoteLspOutboundDispatch(
      '/tmp/orca-user-data',
      envId,
      'lsp.syncDocument',
      { ...docScope, syncKind: 'open', version: 1, text: 'export const clean = 1;' },
      survivorLease
    )
    if (!survivorStamped.ok) {
      throw new Error('expected survivor dispatch')
    }
    await callRuntimeEnvironmentMock(
      '/tmp/orca-user-data',
      envId,
      'lsp.syncDocument',
      survivorStamped.params
    )
    survivorStamped.releaseIfRetiredMidFlight()

    const captured = captureRemoteLspSenderLease(
      { sender: win.sender, senderFrame: win.mainFrame },
      'lsp.syncDocument',
      getUserDataPath
    )!
    const stamped = prepareRemoteLspOutboundDispatch(
      '/tmp/orca-user-data',
      envId,
      'lsp.syncDocument',
      { ...docScope, syncKind: 'open', version: 1, text: 'export const clean = 1;' },
      captured
    )
    expect(stamped.ok).toBe(true)
    if (!stamped.ok) {
      throw new Error('expected stamped dispatch')
    }
    await callRuntimeEnvironmentMock(
      '/tmp/orca-user-data',
      envId,
      'lsp.syncDocument',
      stamped.params
    )
    const dirtyChange = prepareRemoteLspOutboundDispatch(
      '/tmp/orca-user-data',
      envId,
      'lsp.syncDocument',
      {
        ...docScope,
        syncKind: 'change',
        version: 2,
        contentChanges: [{ text: 'export const dirty = 999;' }]
      },
      captured
    )
    if (!dirtyChange.ok) {
      throw new Error('expected dirty change dispatch')
    }
    await callRuntimeEnvironmentMock(
      '/tmp/orca-user-data',
      envId,
      'lsp.syncDocument',
      dirtyChange.params
    )

    // Crashing window dies while remote environment is offline: survivor remains unconfirmed until release flushes.
    remoteOnline = false
    win.emitProcessGone()
    await Promise.resolve()
    stamped.releaseIfRetiredMidFlight()
    dirtyChange.releaseIfRetiredMidFlight()
    await Promise.resolve()
    const whileOffline = await supervisor.syncDocument({
      ...docScope,
      syncKind: 'await',
      expectedVersion: 1,
      timeoutMs: 20,
      clientId: `conn-shared\0${survivorLease.clientInstanceId}`
    })
    expect(whileOffline.sessionReceipts?.[0]?.synced).toBe(false)

    // Once online, next outbound dispatch flushes the retired lease into supervisor and restores survivor's clean text.
    remoteOnline = true
    prepareRemoteLspOutboundDispatch('/tmp/orca-user-data', envId, 'status.get', undefined, null)
    const survivorRestored = await supervisor.syncDocument({
      ...docScope,
      syncKind: 'await',
      expectedVersion: 1,
      timeoutMs: 500,
      clientId: `conn-shared\0${survivorLease.clientInstanceId}`
    })
    expect(survivorRestored.awaitStatus).toBe('settled')
    expect(survivorRestored.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 1
    })

    await supervisor.dispose()
  })

  it('serializes same-page document sync mutations in arrival order across inverted async pre-send resolution and routes syncDocument subscriptions on shared control', async () => {
    expect(shouldRouteSubscriptionBySupport('lsp.syncDocument')).toBe(true)

    const win = createFakeWebContents()
    const getUserDataPath = () => '/tmp/orca-user-data'
    const envId = 'env-order-fence'
    const environment = createEnvironmentFromPairingOffer({
      id: envId,
      name: 'FIFO Host',
      now: 1,
      runtimeId: 'rt-fifo-1',
      offer: {
        v: PAIRING_OFFER_VERSION,
        endpoint: 'ws://127.0.0.1:45555/rpc',
        deviceToken: 'tok-fifo',
        publicKeyB64: Buffer.alloc(32, 7).toString('base64')
      }
    })
    const connection = getPreferredPairedRuntimeConnection(environment)
    const evidence = captureRuntimeEnvironmentCapabilityEvidence(envId, connection)
    applyRuntimeEnvironmentCapabilityVerdict({
      evidence,
      verdict: 'capable',
      runtimeId: 'rt-fifo-1'
    })

    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    const docScope = {
      executionHostId: 'local' as const,
      worktree: '/repo',
      filePath: '/repo/remount.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/remount.ts'
    }

    const wireDispatchedKinds: string[] = []
    let holdNextOpenWireWrite = false
    let releaseOpenWireWrite: (() => void) | null = null
    let holdNextOpenReply = false
    let releaseOpenReply: (() => void) | null = null

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The cache requires a concrete connection, but this ready route uses only request, diagnostics and close.
    const fakeSharedConnection = {
      request: async (
        method: string,
        rawParams: unknown,
        _timeoutMs: number,
        _envelope?: unknown,
        _signal?: AbortSignal,
        reqOpts?: { onDispatched?: () => void }
      ) => {
        const p = LspSyncDocumentParamsSchema.parse(rawParams)
        if (holdNextOpenWireWrite && p.syncKind === 'open') {
          holdNextOpenWireWrite = false
          await new Promise<void>((resolve) => {
            releaseOpenWireWrite = resolve
          })
        }
        wireDispatchedKinds.push(p.syncKind)
        const syncedPromise = supervisor.syncDocument({
          ...p,
          executionHostId: 'local',
          clientId: `conn-1\0${p.clientInstanceId!}`
        })
        reqOpts?.onDispatched?.()
        const result = await syncedPromise
        if (holdNextOpenReply && p.syncKind === 'open') {
          holdNextOpenReply = false
          await new Promise<void>((resolve) => {
            releaseOpenReply = resolve
          })
        }
        return { id: method, ok: true as const, result, _meta: { runtimeId: 'rt-fifo-1' } }
      },
      close: () => undefined,
      isReady: () => true,
      getDiagnostics: () => ({
        state: 'ready' as const,
        pendingRequestCount: 0,
        subscriptionCount: 0,
        reconnectAttempt: 0,
        lastConnectedAt: 1,
        lastClose: null,
        lastError: null
      })
    } as unknown as RemoteRuntimeSharedControlConnection
    sharedControlConnections.set(envId, {
      pairingKey: runtimeEnvironmentConnectionPairingKey(connection),
      answeredAt: () => 1,
      connection: fakeSharedConnection
    })

    const runThroughRealNonPinnedRoute = async (
      syncParams: LspSyncDocumentParams,
      preResolveGate?: Promise<void>
    ) => {
      const lease = captureRemoteLspSenderLease(
        { sender: win.sender, senderFrame: win.mainFrame },
        'lsp.syncDocument',
        getUserDataPath,
        { selector: envId, params: syncParams }
      )
      try {
        await lease?.waitTurn()
        await preResolveGate
        const stamped = prepareRemoteLspOutboundDispatch(
          '/tmp/orca-user-data',
          envId,
          'lsp.syncDocument',
          syncParams,
          lease
        )
        if (!stamped.ok) {
          throw new Error('expected stamped dispatch')
        }
        try {
          const response = await executeSupportRoutedCall({
            userDataPath: '/tmp/orca-user-data',
            environment,
            method: 'lsp.syncDocument',
            params: stamped.params,
            timeoutMs: 5_000,
            recordUsage: false,
            onDispatched: () => lease?.releaseTurn()
          })
          if (!response.ok) {
            throw new Error(response.error.message)
          }
          return z
            .object({
              sessionReceipts: z.array(
                z.object({
                  sessionKey: z.string(),
                  synced: z.boolean(),
                  confirmedClientVersion: z.number().optional()
                })
              )
            })
            .parse(response.result)
        } finally {
          stamped.releaseIfRetiredMidFlight()
        }
      } finally {
        lease?.releaseTurn()
      }
    }

    // 1. Open holds before wire send (change MUST wait), then releases turn immediately on wire onDispatched BEFORE open's RPC reply resolves!
    holdNextOpenWireWrite = true
    holdNextOpenReply = true
    const slowOpenTask = runThroughRealNonPinnedRoute({
      ...docScope,
      syncKind: 'open',
      version: 1,
      text: 'const mount = 1;'
    })
    const fastChangeTask = runThroughRealNonPinnedRoute({
      ...docScope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const mount = 10;' }]
    })
    await vi.waitFor(() => expect(releaseOpenWireWrite).not.toBeNull())
    expect(wireDispatchedKinds).toEqual([])

    releaseOpenWireWrite!()
    await vi.waitFor(() => expect(releaseOpenReply).not.toBeNull())
    const fastChangeRes = await fastChangeTask
    expect(wireDispatchedKinds).toEqual(['open', 'change'])
    expect(fastChangeRes.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 2
    })
    releaseOpenReply!()
    await slowOpenTask

    // Close arrives synchronously BEFORE remount open, but close's async environment resolution finishes AFTER open's.
    let releaseSlowCloseResolve!: () => void
    const slowCloseGate = new Promise<void>((resolve) => {
      releaseSlowCloseResolve = resolve
    })
    const closeTask = runThroughRealNonPinnedRoute(
      { ...docScope, syncKind: 'close', version: 2 },
      slowCloseGate
    )
    const reopenTask = runThroughRealNonPinnedRoute({
      ...docScope,
      syncKind: 'open',
      version: 1,
      text: 'const mount = 2;'
    })
    await Promise.resolve()
    expect(wireDispatchedKinds).toEqual(['open', 'change'])
    releaseSlowCloseResolve()
    const [, reopenRes] = await Promise.all([closeTask, reopenTask])
    expect(wireDispatchedKinds).toEqual(['open', 'change', 'close', 'open'])

    // Remount open MUST execute after close and remain open & confirmed with the new text.
    expect(reopenRes.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 1
    })
    expect(
      supervisor.hasOpenRealDocument(
        reopenRes.sessionReceipts![0]!.sessionKey,
        docScope.documentUri
      )
    ).toBe(true)

    await supervisor.dispose()
  })
})
