import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteRuntimeSharedConnectionDiagnostics } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-types'
import { setRelayedWslHosts } from '../../../../shared/remote-runtime/relay/relayed-wsl-hosts'
import type {
  LspSessionStatusSnapshot,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { clearRuntimeEnvironmentConnectionGenerations } from '../../store/slices/runtime-status/runtime-status-connection-generation'
import { runtimeCompatibilityChecks } from '../rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '../rpc/environment-revisions/runtime-environment-revision'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { createCompatibleRuntimeStatusResponse } from '../rpc/testing/runtime-compatibility-test-fixture'
import {
  createLspRuntimeClient,
  type LspDocumentSyncChangeReason,
  type LspRuntimeClient
} from './lsp-runtime-client'

type SubCallbacks = {
  onResponse: (response: unknown) => void
  onError?: (error: { code: string; message: string }) => void
  onClose?: () => void
}

type SharedControlDiagnosticsEvent = {
  environmentId: string
  transportGeneration: number
  diagnostics: RemoteRuntimeSharedConnectionDiagnostics
}

const REMOTE_ROUTE: HostRoute = {
  target: { kind: 'environment', environmentId: 'env-1' },
  at: 'local'
}

const RELAYED_WSL_ROUTE: HostRoute = {
  target: { kind: 'environment', environmentId: 'relayed-wsl:env-1:wsl-ubuntu' },
  at: 'local'
}

const okEnvelope = <T>(result: T, runtimeId = 'rt-1') => ({
  id: 'rpc-1',
  ok: true as const,
  result,
  _meta: { runtimeId }
})

function makePySession(
  serverId: 'basedpyright' | 'ruff',
  state: LspSessionStatusSnapshot['state'],
  serviceGeneration = 1,
  restartCount = 0
): LspSessionStatusSnapshot {
  return {
    sessionKey: `local|/repo|${serverId}`,
    serverId,
    displayName: serverId,
    languageIds: ['python'],
    state,
    projectRoot: '/repo',
    executionHostId: 'local',
    capabilities: { hoverProvider: true },
    serviceGeneration,
    restartCount,
    trustedWorkspace: true
  }
}

function makeDiagnostics(
  state: RemoteRuntimeSharedConnectionDiagnostics['state'],
  lastConnectedAt: number | null
): RemoteRuntimeSharedConnectionDiagnostics {
  return {
    state,
    pendingRequestCount: 0,
    subscriptionCount: 1,
    reconnectAttempt: state === 'ready' ? 0 : 1,
    lastConnectedAt,
    lastClose: null,
    lastError: null
  }
}

function stubBridge(opts: {
  onCall: (args: {
    selector?: string
    method: string
    params?: Record<string, unknown>
    signal?: AbortSignal
  }) => unknown
}) {
  const diagListeners = new Set<(event: SharedControlDiagnosticsEvent) => void>()
  const relayedStaleListeners = new Set<(pairedEnvironmentId: string) => void>()
  vi.stubGlobal('window', {
    api: {
      runtime: { call: vi.fn(), subscribe: vi.fn() },
      runtimeEnvironments: {
        call: vi.fn(
          async (args: { selector?: string; method: string; params?: Record<string, unknown> }) =>
            args.method === 'status.get'
              ? createCompatibleRuntimeStatusResponse('rt-1')
              : opts.onCall(args)
        ),
        subscribe: vi.fn(
          async (
            args: { selector?: string; method: string; params?: Record<string, unknown> },
            cb: SubCallbacks
          ) => {
            if (args.method === 'lsp.events') {
              return { unsubscribe: vi.fn(), sendBinary: vi.fn() }
            }
            const abort = new AbortController()
            void Promise.resolve(opts.onCall({ ...args, signal: abort.signal })).then(
              (response) => {
                if (!abort.signal.aborted) {
                  cb.onResponse(response)
                }
              },
              (err: unknown) => {
                if (!abort.signal.aborted) {
                  cb.onError?.({
                    code: 'aborted',
                    message: err instanceof Error ? err.message : String(err)
                  })
                }
              }
            )
            return { unsubscribe: vi.fn(() => abort.abort()), sendBinary: vi.fn() }
          }
        ),
        cancelSubscription: vi.fn(async () => undefined),
        onSharedControlDiagnostics: (cb: (event: SharedControlDiagnosticsEvent) => void) => {
          diagListeners.add(cb)
          return () => void diagListeners.delete(cb)
        },
        onRelayedWslHostListStale: (cb: (pairedEnvironmentId: string) => void) => {
          relayedStaleListeners.add(cb)
          return () => void relayedStaleListeners.delete(cb)
        }
      }
    }
  })
  return {
    emitControlDiagnostics(event: SharedControlDiagnosticsEvent) {
      for (const listener of Array.from(diagListeners)) {
        listener(event)
      }
    },
    emitRelayedWslStale(pairedEnvironmentId: string) {
      for (const listener of Array.from(relayedStaleListeners)) {
        listener(pairedEnvironmentId)
      }
    }
  }
}

describe('LspRuntimeClient single-doc resync, stamp invalidation, bounded await, and relayed-WSL sub-host retirement', () => {
  let client: LspRuntimeClient | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'))
    runtimeCompatibilityChecks.clear()
    clearRuntimeEnvironmentConnectionGenerations()
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 10 }])
  })

  afterEach(() => {
    client?.dispose()
    client = null
    vi.useRealTimers()
    vi.unstubAllGlobals()
    runtimeCompatibilityChecks.clear()
    clearRuntimeEnvironmentConnectionGenerations()
    replaceRuntimeEnvironmentRevisions([])
    setRelayedWslHosts([], [])
  })

  it('coalesces resyncTrackedDocument while preserving dirty/committedVersion, prevents edit-during-recovery from skipping full replay, and isolates pre-await sentVersion', async () => {
    const tsSession: LspSessionStatusSnapshot = {
      sessionKey: 'local|/repo|vtsls',
      serverId: 'vtsls',
      displayName: 'TypeScript',
      languageIds: ['typescript'],
      state: 'ready',
      projectRoot: '/repo',
      executionHostId: 'local',
      capabilities: { hoverProvider: true },
      serviceGeneration: 1,
      trustedWorkspace: true
    }
    const doc1 = {
      worktree: '/repo',
      filePath: '/repo/doc1.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/doc1.ts'
    }
    const doc2 = {
      worktree: '/repo',
      filePath: '/repo/doc2.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/doc2.ts'
    }
    const wireCalls: { uri: string; syncKind: string; version?: number }[] = []
    let missFirstDoc1Change = true
    let holdDoc1ReplayOpen = false
    let releaseDoc1ReplayOpen: (() => void) | null = null
    let returnEmptyForDoc2LiveChange = false
    let holdV3Change = false
    let releaseV3Change: (() => void) | null = null

    const bridge = stubBridge({
      onCall: async ({ method, params }) => {
        if (method === 'lsp.statusList' || method === 'lsp.ensureSession') {
          return okEnvelope({ sessions: [tsSession] })
        }
        if (method === 'lsp.syncDocument' && params) {
          const uri = String(params.documentUri ?? '')
          const syncKind = String(params.syncKind ?? '')
          const version = typeof params.version === 'number' ? params.version : undefined
          if (syncKind !== 'await') {
            wireCalls.push({ uri, syncKind, version })
          }
          if (missFirstDoc1Change && uri === doc1.documentUri && syncKind === 'change') {
            missFirstDoc1Change = false
            return okEnvelope<LspSyncDocumentResult>({ syncedSessions: [], sessionReceipts: [] })
          }
          if (holdDoc1ReplayOpen && uri === doc1.documentUri && syncKind === 'open') {
            holdDoc1ReplayOpen = false
            await new Promise<void>((resolve) => {
              releaseDoc1ReplayOpen = resolve
            })
          }
          if (returnEmptyForDoc2LiveChange && uri === doc2.documentUri && syncKind === 'change') {
            returnEmptyForDoc2LiveChange = false
            return okEnvelope<LspSyncDocumentResult>({
              syncedSessions: [],
              sessionReceipts: [
                {
                  sessionKey: tsSession.sessionKey,
                  serverId: 'vtsls',
                  serviceGeneration: 1,
                  state: 'ready',
                  synced: false,
                  session: tsSession
                }
              ]
            })
          }
          if (holdV3Change && uri === doc1.documentUri && syncKind === 'change' && version === 3) {
            holdV3Change = false
            await new Promise<void>((resolve) => {
              releaseV3Change = resolve
            })
          }
          return okEnvelope<LspSyncDocumentResult>({
            syncedSessions: [tsSession.sessionKey],
            sessionReceipts: [
              {
                sessionKey: tsSession.sessionKey,
                serverId: 'vtsls',
                serviceGeneration: 1,
                state: 'ready',
                synced: true,
                confirmedClientVersion: version ?? Number(params.expectedVersion ?? 1),
                documentStamp: `g1:${version ?? 1}`,
                session: tsSession
              }
            ]
          })
        }
        return okEnvelope({})
      }
    })

    client = createLspRuntimeClient()
    await client.ensureEventStream(REMOTE_ROUTE)
    const gen1 = client.mintDocumentLeaseGeneration()
    const gen2 = client.mintDocumentLeaseGeneration()
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...doc1, syncKind: 'open', version: 1, text: 'const a = 1;' },
      { leaseGeneration: gen1 }
    )
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...doc1, syncKind: 'change', version: 2, contentChanges: [{ text: 'const a = 2;' }] },
      { leaseGeneration: gen1 }
    )
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...doc1, syncKind: 'save', version: 1, savedVersion: 1, text: 'const a = 1;' },
      { leaseGeneration: gen1, isStaleSave: true }
    )
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...doc2, syncKind: 'open', version: 1, text: 'const b = 1;' },
      { leaseGeneration: gen2 }
    )

    expect(client.getDocumentSyncSnapshot(REMOTE_ROUTE, doc1.documentUri)).toMatchObject({
      targetVersion: 2,
      dirty: true,
      servers: []
    })
    wireCalls.length = 0
    holdDoc1ReplayOpen = true
    const cancelFirst = new AbortController()
    const resyncA = client.resyncTrackedDocument(REMOTE_ROUTE, doc1.documentUri, {
      leaseGeneration: gen1,
      expectedVersion: 2,
      signal: cancelFirst.signal
    })
    const resyncB = client.resyncTrackedDocument(REMOTE_ROUTE, doc1.documentUri, {
      leaseGeneration: gen1,
      expectedVersion: 2
    })
    await vi.waitFor(() => expect(releaseDoc1ReplayOpen).not.toBeNull())
    cancelFirst.abort()
    await expect(resyncA).rejects.toMatchObject({ name: 'AbortError' })
    releaseDoc1ReplayOpen!()
    releaseDoc1ReplayOpen = null
    await resyncB
    expect(wireCalls).toEqual([
      { uri: doc1.documentUri, syncKind: 'open', version: 1 },
      { uri: doc1.documentUri, syncKind: 'change', version: 2 }
    ])
    const trackedDoc1 = client
      .getTrackedOpenDocuments(REMOTE_ROUTE)
      .find((d) => d.documentUri === doc1.documentUri)
    expect(trackedDoc1).toMatchObject({ version: 2, committedVersion: 1, dirty: true })
    expect(client.getDocumentSyncSnapshot(REMOTE_ROUTE, doc1.documentUri)).toMatchObject({
      servers: [
        { serverId: 'vtsls', precision: 'exact-content', synced: true, confirmedVersion: 2 }
      ]
    })

    wireCalls.length = 0
    holdDoc1ReplayOpen = true
    returnEmptyForDoc2LiveChange = true
    bridge.emitControlDiagnostics({
      environmentId: 'env-1',
      transportGeneration: 2,
      diagnostics: makeDiagnostics('reconnecting', null)
    })
    bridge.emitControlDiagnostics({
      environmentId: 'env-1',
      transportGeneration: 3,
      diagnostics: makeDiagnostics('ready', Date.now())
    })
    await vi.waitFor(() => expect(releaseDoc1ReplayOpen).not.toBeNull())
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...doc2, syncKind: 'change', version: 2, contentChanges: [{ text: 'const b = 2;' }] },
      { leaseGeneration: gen2 }
    )
    releaseDoc1ReplayOpen!()
    releaseDoc1ReplayOpen = null
    await vi.waitFor(() =>
      expect(wireCalls.filter((c) => c.uri === doc2.documentUri)).toEqual([
        { uri: doc2.documentUri, syncKind: 'change', version: 2 },
        { uri: doc2.documentUri, syncKind: 'open', version: 1 },
        { uri: doc2.documentUri, syncKind: 'change', version: 2 }
      ])
    )

    holdV3Change = true
    const pV3 = client.syncDocument(
      REMOTE_ROUTE,
      { ...doc1, syncKind: 'change', version: 3, contentChanges: [{ text: 'const a = 3;' }] },
      { leaseGeneration: gen1 }
    )
    await vi.waitFor(() => expect(releaseV3Change).not.toBeNull())
    client.trackOpenDocument(
      REMOTE_ROUTE,
      { ...doc1, version: 4, dirty: true, text: 'const a = 4;' },
      { leaseGeneration: gen1 }
    )
    releaseV3Change!()
    await pV3
    const snapAtV4 = client.getDocumentSyncSnapshot(REMOTE_ROUTE, doc1.documentUri)
    expect(snapAtV4?.targetVersion).toBe(4)
    expect(snapAtV4?.servers.every((s) => !s.synced)).toBe(true)
  })

  it('preserves healthy sibling responses on partial targeted RPC failure, invalidates on document_stamp_mismatch, avoids background-await spin, and revokes vanished relayed-WSL sub-hosts', async () => {
    const pyDoc = {
      worktree: '/repo',
      filePath: '/repo/multi.py',
      languageId: 'python',
      documentUri: 'file:///repo/multi.py'
    }
    let awaitCalls = 0
    let awaitUnsubCount = 0
    let holdAwait = false
    let failRuffRequest = true
    let returnStampMismatchForPyright = false

    const bridge = stubBridge({
      onCall: ({ method, params, signal }) => {
        if (method === 'lsp.request') {
          if (params?.serverId === 'ruff' && failRuffRequest) {
            throw new Error('ruff transport timeout')
          }
          if (params?.serverId === 'basedpyright' && returnStampMismatchForPyright) {
            return okEnvelope({
              responses: [
                {
                  serverId: 'basedpyright',
                  sessionKey: 'local|/repo|basedpyright',
                  error: {
                    code: -32_802,
                    message: 'Document content superseded on language server',
                    data: { reason: 'document_stamp_mismatch' }
                  }
                }
              ]
            })
          }
          return okEnvelope({
            responses: [
              {
                serverId: String(params?.serverId ?? 'basedpyright'),
                sessionKey: `local|/repo|${String(params?.serverId ?? 'basedpyright')}`,
                result: { hover: 'ok', stamps: params?.expectedServerStamps }
              }
            ]
          })
        }
        if (method === 'lsp.syncDocument' && params?.syncKind === 'await') {
          awaitCalls += 1
          if (holdAwait) {
            return new Promise<never>((_resolve, reject) => {
              signal?.addEventListener(
                'abort',
                () => {
                  awaitUnsubCount += 1
                  reject(new Error('aborted'))
                },
                { once: true }
              )
            })
          }
          const pyIndexing = makePySession('basedpyright', 'indexing', 1, 0)
          return okEnvelope<LspSyncDocumentResult>({
            syncedSessions: [pyIndexing.sessionKey],
            sessionReceipts: [
              {
                sessionKey: pyIndexing.sessionKey,
                serverId: 'basedpyright',
                serviceGeneration: 1,
                state: 'indexing',
                synced: true,
                confirmedClientVersion: 1,
                documentStamp: 'g1:1',
                session: pyIndexing
              }
            ],
            awaitStatus: 'settled'
          })
        }
        if (method === 'lsp.syncDocument') {
          const pyReady = makePySession('basedpyright', 'indexing', 1, 0)
          const ruffReady = makePySession('ruff', 'ready', 1, 0)
          return okEnvelope<LspSyncDocumentResult>({
            syncedSessions: [],
            sessionReceipts: [
              {
                sessionKey: pyReady.sessionKey,
                serverId: 'basedpyright',
                serviceGeneration: 1,
                state: 'starting',
                synced: false,
                session: pyReady
              },
              {
                sessionKey: ruffReady.sessionKey,
                serverId: 'ruff',
                serviceGeneration: 1,
                state: 'ready',
                synced: true,
                confirmedClientVersion: 1,
                documentStamp: 'g1:1',
                session: ruffReady
              }
            ]
          })
        }
        return okEnvelope({ sessions: [] })
      }
    })

    client = createLspRuntimeClient()
    await client.ensureEventStream(REMOTE_ROUTE)
    const gen = client.mintDocumentLeaseGeneration()
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...pyDoc, syncKind: 'open', version: 1, text: 'x = 1' },
      { leaseGeneration: gen }
    )

    const shortReadyWaitPromise = client.awaitDocumentReady({
      route: REMOTE_ROUTE,
      ...pyDoc,
      expectedVersion: 1,
      expectedLeaseGeneration: gen,
      serverId: 'basedpyright',
      requireReadyState: true,
      timeoutMs: 80
    })
    await vi.advanceTimersByTimeAsync(100)
    const shortReadyWait = await shortReadyWaitPromise
    expect(shortReadyWait).toEqual({ status: 'unavailable', reason: 'timeout' })
    expect(awaitCalls).toBe(1)

    const partialOk = await client.request(
      REMOTE_ROUTE,
      { ...pyDoc, method: 'textDocument/hover', lspParams: {} },
      { targetServerIds: ['basedpyright', 'ruff'] }
    )
    expect(partialOk.responses).toHaveLength(1)
    expect(partialOk.responses[0]).toMatchObject({
      serverId: 'basedpyright',
      result: {
        hover: 'ok',
        stamps: [
          expect.objectContaining({
            serverId: 'basedpyright',
            serviceGeneration: 1,
            documentStamp: 'g1:1'
          })
        ]
      }
    })

    failRuffRequest = false
    returnStampMismatchForPyright = true
    holdAwait = true
    const syncReasons: LspDocumentSyncChangeReason[] = []
    client.onDocumentSyncChange((ev) => syncReasons.push(ev.reason), { route: REMOTE_ROUTE })
    await client.request(
      REMOTE_ROUTE,
      { ...pyDoc, method: 'textDocument/hover', lspParams: {} },
      { targetServerIds: ['basedpyright'] }
    )
    expect(syncReasons).toContain('server-invalidated')
    expect(
      client
        .getDocumentSyncSnapshot(REMOTE_ROUTE, pyDoc.documentUri)
        ?.servers.find((s) => s.serverId === 'basedpyright')?.synced
    ).toBe(false)

    const c1 = new AbortController()
    const c2 = new AbortController()
    const w1 = client.awaitDocumentReady({
      route: REMOTE_ROUTE,
      ...pyDoc,
      serverId: 'basedpyright',
      signal: c1.signal
    })
    const w2 = client.awaitDocumentReady({
      route: REMOTE_ROUTE,
      ...pyDoc,
      serverId: 'basedpyright',
      signal: c2.signal
    })
    await vi.waitFor(() => expect(awaitCalls).toBe(2))
    c1.abort()
    expect(await w1).toEqual({ status: 'cancelled', reason: 'signal_aborted' })
    expect(awaitUnsubCount).toBe(0)
    c2.abort()
    expect(await w2).toEqual({ status: 'cancelled', reason: 'signal_aborted' })
    await vi.waitFor(() => expect(awaitUnsubCount).toBe(1))

    setRelayedWslHosts(
      [
        {
          environmentId: 'relayed-wsl:env-1:wsl-ubuntu',
          pairedEnvironmentId: 'env-1',
          pairedName: 'DevBox',
          label: 'Ubuntu',
          distro: 'Ubuntu',
          relay: 'ready'
        }
      ],
      ['env-1']
    )
    await client.ensureEventStream(RELAYED_WSL_ROUTE)
    await client.syncDocument(RELAYED_WSL_ROUTE, {
      ...pyDoc,
      syncKind: 'open',
      version: 1,
      text: 'wsl = 1'
    })
    const wslReasons: LspDocumentSyncChangeReason[] = []
    client.onDocumentSyncChange((ev) => wslReasons.push(ev.reason), { route: RELAYED_WSL_ROUTE })
    setRelayedWslHosts([], ['env-1'])
    bridge.emitRelayedWslStale('env-1')
    expect(wslReasons).toContain('host-invalidated')
    expect(client.getTrackedOpenDocuments(RELAYED_WSL_ROUTE)).toEqual([])
  })
})
