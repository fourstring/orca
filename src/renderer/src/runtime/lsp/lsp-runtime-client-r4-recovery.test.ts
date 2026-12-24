import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatLspDocumentStamp } from '../../../../shared/lsp/lsp-document-stamp'
import { LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY } from '../../../../shared/lsp/lsp-runtime-capabilities'
import type { RemoteRuntimeSharedConnectionDiagnostics } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-types'
import type {
  LspServerDocumentSyncReceipt,
  LspSessionStatusSnapshot,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { clearRuntimeEnvironmentConnectionGenerations } from '../../store/slices/runtime-status/runtime-status-connection-generation'
import { runtimeCompatibilityChecks } from '../rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '../rpc/environment-revisions/runtime-environment-revision'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { createCompatibleRuntimeStatusResponse } from '../rpc/testing/runtime-compatibility-test-fixture'
import { createLspRuntimeClient, type LspRuntimeClient } from './lsp-runtime-client'

type SubCallbacks = {
  onResponse: (response: unknown) => void
  onError?: (error: { code: string; message: string }) => void
  onClose?: () => void
}

const REMOTE_ROUTE: HostRoute = {
  target: { kind: 'environment', environmentId: 'env-1' },
  at: 'local'
}

const okEnvelope = <T>(result: T, runtimeId = 'rt-1') => ({
  id: 'rpc-1',
  ok: true as const,
  result,
  _meta: { runtimeId }
})

const makeDoc = (name: string, languageId = 'typescript') => ({
  worktree: '/repo',
  filePath: `/repo/${name}`,
  languageId,
  documentUri: `file:///repo/${name}`
})

const makeSession = (
  serverId: string,
  languageId: string,
  state: LspSessionStatusSnapshot['state'] = 'ready',
  serviceGeneration = 1
): LspSessionStatusSnapshot => ({
  sessionKey: `local|/repo|${serverId}`,
  serverId,
  displayName: serverId,
  languageIds: [languageId],
  state,
  projectRoot: '/repo',
  executionHostId: 'local',
  capabilities: { hoverProvider: true },
  serviceGeneration,
  trustedWorkspace: true
})

const makeReceipt = (
  session: LspSessionStatusSnapshot,
  synced: boolean,
  confirmedClientVersion?: number,
  documentStamp?: string
): LspServerDocumentSyncReceipt => ({
  sessionKey: session.sessionKey,
  serverId: session.serverId,
  serviceGeneration: session.serviceGeneration ?? 1,
  state: session.state,
  synced,
  ...(synced && confirmedClientVersion !== undefined ? { confirmedClientVersion } : {}),
  ...(synced && documentStamp !== undefined ? { documentStamp } : {}),
  session
})

function setupBridge(handlers: {
  onStatusGet?: () => Promise<unknown>
  onEventsSubscribe?: () => Promise<void>
  onCall: (args: { method: string; params?: Record<string, unknown> }) => Promise<unknown>
}) {
  const streamCallbacks: SubCallbacks[] = []
  const diagListeners = new Set<
    (ev: {
      environmentId: string
      transportGeneration: number
      diagnostics: RemoteRuntimeSharedConnectionDiagnostics
    }) => void
  >()
  vi.stubGlobal('window', {
    api: {
      runtime: { call: vi.fn(), subscribe: vi.fn() },
      runtimeEnvironments: {
        call: vi.fn(async (args: { method: string; params?: Record<string, unknown> }) => {
          if (args.method === 'status.get') {
            return handlers.onStatusGet
              ? handlers.onStatusGet()
              : createCompatibleRuntimeStatusResponse('rt-1')
          }
          return handlers.onCall(args)
        }),
        subscribe: vi.fn(
          async (args: { method: string; params?: Record<string, unknown> }, cb: SubCallbacks) => {
            if (args.method === 'lsp.events') {
              if (handlers.onEventsSubscribe) {
                await handlers.onEventsSubscribe()
              }
              streamCallbacks.push(cb)
              return { unsubscribe: vi.fn(), sendBinary: vi.fn() }
            }
            void handlers.onCall(args).then(
              (res) => cb.onResponse(res),
              (err: unknown) =>
                cb.onError?.({
                  code: 'aborted',
                  message: err instanceof Error ? err.message : String(err)
                })
            )
            return { unsubscribe: vi.fn(), sendBinary: vi.fn() }
          }
        ),
        cancelSubscription: vi.fn(async () => undefined),
        onSharedControlDiagnostics: (cb: typeof diagListeners extends Set<infer T> ? T : never) => {
          diagListeners.add(cb)
          return () => void diagListeners.delete(cb)
        }
      }
    }
  })
  return {
    streamCallbacks,
    emitControl(
      transportGeneration: number,
      state: RemoteRuntimeSharedConnectionDiagnostics['state'],
      lastConnectedAt: number | null
    ) {
      const ev = {
        environmentId: 'env-1',
        transportGeneration,
        diagnostics: {
          state,
          pendingRequestCount: 0,
          subscriptionCount: 1,
          reconnectAttempt: state === 'ready' ? 0 : 1,
          lastConnectedAt,
          lastClose: null,
          lastError: null
        }
      }
      Array.from(diagListeners).forEach((fn) => fn(ev))
    }
  }
}

const createResolverSlot = (): { current: (() => void) | null } => ({ current: null })

function callCapturedResolver(slot: { current: (() => void) | null }, message: string): void {
  const fn = slot.current
  if (!fn) {
    throw new Error(message)
  }
  fn()
}

describe('WP8b r4 recovery coverage, shared per-URI wire queue, and exact stamp preservation', () => {
  let client: LspRuntimeClient | null = null

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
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
  })

  it('retains uncovered state on single-doc replay failure, preserves succeeded siblings, catches up on event ready without futile awaits, and settles permanent failures', async () => {
    const ts = makeSession('vtsls', 'typescript', 'ready', 1)
    const docOk = makeDoc('ok.ts')
    const docFail = makeDoc('fail.ts')
    const wireCalls: { uri: string; syncKind: string }[] = []
    let failSendCountRemaining = 0
    let holdNextEventsSubscribe = false
    const eventsSubscribeSlot = createResolverSlot()
    const resyncErrors: string[] = []

    const bridge = setupBridge({
      onEventsSubscribe: async () => {
        if (holdNextEventsSubscribe) {
          holdNextEventsSubscribe = false
          await new Promise<void>((resolve) => {
            eventsSubscribeSlot.current = resolve
          })
        }
      },
      onCall: async ({ method, params }) => {
        if (method === 'lsp.statusList') {
          return okEnvelope({ sessions: [ts] })
        }
        if (method === 'lsp.syncDocument') {
          const uri = String(params?.documentUri ?? '')
          const syncKind = String(params?.syncKind ?? '')
          wireCalls.push({ uri, syncKind })
          if (uri === docFail.documentUri && syncKind === 'open' && failSendCountRemaining > 0) {
            failSendCountRemaining -= 1
            throw new Error('transient replay open failure')
          }
          const ver = Number(params?.expectedVersion ?? params?.version ?? 1)
          const receipt = makeReceipt(ts, true, ver, formatLspDocumentStamp('ts', 1, ver))
          return okEnvelope<LspSyncDocumentResult>({
            syncedSessions: [ts.sessionKey],
            sessionReceipts: [receipt],
            ...(syncKind === 'await' ? { awaitStatus: 'settled' } : {})
          })
        }
        return okEnvelope({})
      }
    })

    const activeClient = createLspRuntimeClient({
      onResyncError: (_r, uri) => resyncErrors.push(uri)
    })
    client = activeClient
    await activeClient.ensureEventStream(REMOTE_ROUTE)
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docOk,
      syncKind: 'open',
      version: 1,
      text: 'const ok = 1;'
    })
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docFail,
      syncKind: 'open',
      version: 1,
      text: 'const fail = 1;'
    })

    // Drop stream + control; hold event-stream reconnect so Pass 1 runs on control reconnect alone.
    wireCalls.length = 0
    failSendCountRemaining = 1
    holdNextEventsSubscribe = true
    const firstStream = bridge.streamCallbacks[0]
    if (!firstStream) {
      throw new Error('Expected initial stream callback')
    }
    firstStream.onClose?.()
    bridge.emitControl(2, 'reconnecting', null)
    bridge.emitControl(3, 'ready', Date.now() + 20)

    await vi.waitFor(() =>
      expect(activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, docFail.documentUri)).toMatchObject(
        { hostRecovering: false }
      )
    )
    expect(resyncErrors).toEqual([docFail.documentUri])
    expect(activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, docOk.documentUri)).toMatchObject({
      hostRecovering: false,
      servers: [expect.objectContaining({ synced: true, confirmedVersion: 1 })]
    })
    await expect(
      activeClient.awaitDocumentReady({
        route: REMOTE_ROUTE,
        filePath: docFail.filePath,
        languageId: docFail.languageId,
        documentUri: docFail.documentUri,
        timeoutMs: 200
      })
    ).resolves.toEqual({ status: 'unavailable', reason: 'sync_unconfirmed' })
    expect(
      wireCalls.filter((c) => c.uri === docFail.documentUri && c.syncKind === 'await')
    ).toEqual([])

    // Real lsp.events ready wakeup must NOT be swallowed: catches up ONLY docFail without re-opening docOk.
    wireCalls.length = 0
    callCapturedResolver(eventsSubscribeSlot, 'Expected held events subscribe resolver')
    await vi.waitFor(() =>
      expect(activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, docFail.documentUri)).toMatchObject(
        {
          hostRecovering: false,
          servers: [expect.objectContaining({ synced: true, confirmedVersion: 1 })]
        }
      )
    )
    expect(wireCalls.filter((c) => c.uri === docOk.documentUri)).toEqual([])
    expect(
      wireCalls.filter((c) => c.uri === docFail.documentUri && c.syncKind === 'open')
    ).toHaveLength(1)

    // Permanent replay failure across both control + event ready ends observably without polling or futile await.
    wireCalls.length = 0
    failSendCountRemaining = 10
    const secondStream = bridge.streamCallbacks.at(-1)
    if (!secondStream) {
      throw new Error('Expected second stream callback')
    }
    secondStream.onClose?.()
    bridge.emitControl(4, 'reconnecting', null)
    bridge.emitControl(5, 'ready', Date.now() + 40)
    await vi.waitFor(() =>
      expect(activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, docFail.documentUri)).toMatchObject(
        { hostRecovering: false }
      )
    )
    await expect(
      activeClient.awaitDocumentReady({
        route: REMOTE_ROUTE,
        filePath: docFail.filePath,
        languageId: docFail.languageId,
        documentUri: docFail.documentUri,
        timeoutMs: 200
      })
    ).resolves.toEqual({ status: 'unavailable', reason: 'sync_unconfirmed' })
    expect(
      wireCalls.filter((c) => c.uri === docFail.documentUri && c.syncKind === 'await')
    ).toEqual([])
  })

  it('prevents post-close ghost leases during cold replay negotiation, converges mid-replay dirty edits, and preserves exact primary stamps across companion probe_failed', async () => {
    const ts = makeSession('vtsls', 'typescript', 'ready', 1)
    const pyright = makeSession('basedpyright', 'python', 'ready', 1)
    const ruff = makeSession('ruff', 'python', 'starting', 1)
    const docGhost = makeDoc('ghost.ts')
    const docDirty = makeDoc('dirty.ts')
    const docPy = makeDoc('app.py', 'python')
    const wireSyncs: { uri: string; kind: string; version?: number; text?: string }[] = []
    const wireRequests: Record<string, unknown>[] = []
    let holdStatusGet = false
    const statusGetSlot = createResolverSlot()
    let failNextStatusGet = false
    let omitPerServerCap = false

    const bridge = setupBridge({
      onStatusGet: async () => {
        if (holdStatusGet) {
          await new Promise<void>((resolve) => {
            statusGetSlot.current = resolve
          })
        }
        if (failNextStatusGet) {
          failNextStatusGet = false
          throw new Error('transient status.get failure')
        }
        const base = createCompatibleRuntimeStatusResponse('rt-1')
        if (!omitPerServerCap) {
          return base
        }
        const caps = base.result.capabilities ?? []
        return {
          ...base,
          result: {
            ...base.result,
            capabilities: caps.filter((c) => c !== LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY)
          }
        }
      },
      onCall: async ({ method, params }) => {
        if (method === 'lsp.statusList') {
          return okEnvelope({ sessions: [ts, pyright, ruff] })
        }
        if (method === 'lsp.request') {
          wireRequests.push(params ?? {})
          return okEnvelope({
            responses: [
              {
                sessionKey: pyright.sessionKey,
                serverId: 'basedpyright',
                result: { contents: 'ok-hover' }
              }
            ]
          })
        }
        if (method === 'lsp.syncDocument') {
          const uri = String(params?.documentUri ?? '')
          const kind = String(params?.syncKind ?? '')
          const changes = Array.isArray(params?.contentChanges) ? params.contentChanges : []
          const firstChange: unknown = changes[0]
          const changeText =
            typeof firstChange === 'object' &&
            firstChange !== null &&
            'text' in firstChange &&
            typeof firstChange.text === 'string'
              ? firstChange.text
              : undefined
          const text = typeof params?.text === 'string' ? params.text : changeText
          if (kind !== 'await') {
            wireSyncs.push({
              uri,
              kind,
              version: typeof params?.version === 'number' ? params.version : undefined,
              text
            })
          }
          const ver = Number(params?.expectedVersion ?? params?.version ?? 1)
          if (uri === docPy.documentUri) {
            return okEnvelope<LspSyncDocumentResult>({
              syncedSessions: [pyright.sessionKey],
              sessionReceipts: [
                makeReceipt(pyright, true, ver, formatLspDocumentStamp('py', 1, ver)),
                makeReceipt(ruff, false)
              ],
              ...(kind === 'await' ? { awaitStatus: 'settled' } : {})
            })
          }
          return okEnvelope<LspSyncDocumentResult>({
            syncedSessions: [ts.sessionKey],
            sessionReceipts: [makeReceipt(ts, true, ver, formatLspDocumentStamp('ts', 1, ver))],
            ...(kind === 'await' ? { awaitStatus: 'settled' } : {})
          })
        }
        return okEnvelope({})
      }
    })

    const activeClient = createLspRuntimeClient()
    client = activeClient
    await activeClient.ensureEventStream(REMOTE_ROUTE)

    // 1. Open ghost(gen1) and dirty(genDirty: committed v1, dirty v2).
    const gen1 = activeClient.mintDocumentLeaseGeneration()
    const genDirty = activeClient.mintDocumentLeaseGeneration()
    await activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...docGhost, syncKind: 'open', version: 1, text: 'old-gen1' },
      { leaseGeneration: gen1 }
    )
    await activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...docDirty, syncKind: 'open', version: 1, text: 'dirty-v1' },
      { leaseGeneration: genDirty }
    )
    await activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...docDirty, syncKind: 'save', version: 1, savedVersion: 1, text: 'dirty-v1' },
      { leaseGeneration: genDirty }
    )
    await activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...docDirty, syncKind: 'change', version: 2, contentChanges: [{ text: 'dirty-v2' }] },
      { leaseGeneration: genDirty }
    )

    // Expire capability cache and hold status.get during host recovery replay!
    wireSyncs.length = 0
    runtimeCompatibilityChecks.clear()
    holdStatusGet = true
    bridge.emitControl(2, 'reconnecting', null)
    bridge.emitControl(3, 'ready', Date.now() + 20)
    await vi.waitFor(() => expect(statusGetSlot.current).not.toBeNull())

    // While replay open(gen1) is paused before wire send, close(gen1) + reopen(gen2) AND edit dirty -> v3!
    const closeGen1 = activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...docGhost, syncKind: 'close' },
      { leaseGeneration: gen1 }
    )
    const gen2 = activeClient.mintDocumentLeaseGeneration()
    const openGen2 = activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...docGhost, syncKind: 'open', version: 1, text: 'fresh-gen2' },
      { leaseGeneration: gen2 }
    )
    const changeDirtyV3 = activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...docDirty, syncKind: 'change', version: 3, contentChanges: [{ text: 'dirty-v3' }] },
      { leaseGeneration: genDirty }
    )

    holdStatusGet = false
    callCapturedResolver(statusGetSlot, 'Expected status.get resolver')
    await Promise.all([closeGen1, openGen2, changeDirtyV3])
    await vi.waitFor(() =>
      expect(
        activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, docDirty.documentUri)
      ).toMatchObject({
        hostRecovering: false,
        targetVersion: 3,
        dirty: true,
        servers: [expect.objectContaining({ synced: true, confirmedVersion: 3 })]
      })
    )
    const ghostCalls = wireSyncs.filter((c) => c.uri === docGhost.documentUri)
    expect(ghostCalls.some((c) => c.text === 'old-gen1')).toBe(false)
    expect(ghostCalls.map((c) => `${c.kind}:${c.text ?? ''}`)).toEqual([
      'close:',
      'open:fresh-gen2'
    ])
    const trackedDirty = activeClient
      .getTrackedOpenDocuments(REMOTE_ROUTE)
      .find((d) => d.documentUri === docDirty.documentUri)
    expect(trackedDirty).toMatchObject({ version: 3, committedVersion: 1, dirty: true })

    // 2. Open Python doc: primary basedpyright exact-confirmed, companion ruff starting; expire cache + fail probe.
    const stampPy1 = formatLspDocumentStamp('py', 1, 1)
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docPy,
      syncKind: 'open',
      version: 1,
      text: 'x = 1\n'
    })
    runtimeCompatibilityChecks.clear()
    failNextStatusGet = true
    const activeStream = bridge.streamCallbacks.at(-1)
    if (!activeStream) {
      throw new Error('Expected active stream callback')
    }
    activeStream.onResponse(
      okEnvelope({
        type: 'sessionStatus',
        session: makeSession('ruff', 'python', 'starting', 2)
      })
    )
    const partialHover = await activeClient.request(
      REMOTE_ROUTE,
      { ...docPy, method: 'textDocument/hover', lspParams: {} },
      { targetServerIds: ['basedpyright', 'ruff'] }
    )
    expect(failNextStatusGet).toBe(false)
    expect(activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, docPy.documentUri)).toMatchObject({
      targetVersion: 1,
      servers: expect.arrayContaining([
        expect.objectContaining({
          serverId: 'basedpyright',
          precision: 'exact-content',
          synced: true,
          confirmedVersion: 1,
          documentStamp: stampPy1
        }),
        expect.objectContaining({
          serverId: 'ruff',
          serviceGeneration: 2,
          state: 'starting',
          synced: false
        })
      ])
    })
    expect(partialHover.responses).toEqual([
      expect.objectContaining({ serverId: 'basedpyright', result: { contents: 'ok-hover' } }),
      expect.objectContaining({
        serverId: 'ruff',
        error: expect.objectContaining({ code: -32802 })
      })
    ])
    expect(wireRequests).toHaveLength(1)
    expect(wireRequests[0]).toMatchObject({
      serverId: 'basedpyright',
      expectedServerStamps: [
        expect.objectContaining({ serverId: 'basedpyright', documentStamp: stampPy1 })
      ]
    })

    // If re-probe later reports unsupported while exact evidence exists, request refuses unstamped downgrade.
    omitPerServerCap = true
    runtimeCompatibilityChecks.clear()
    wireRequests.length = 0
    await expect(
      activeClient.request(
        REMOTE_ROUTE,
        { ...docPy, method: 'textDocument/hover', lspParams: {} },
        { targetServerIds: ['basedpyright'] }
      )
    ).rejects.toThrow(/Unable to verify per-server LSP document sync capability/)
    expect(wireRequests).toHaveLength(0)
  })
})
