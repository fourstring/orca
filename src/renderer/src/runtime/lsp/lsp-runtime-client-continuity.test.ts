import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatLspDocumentStamp } from '../../../../shared/lsp/lsp-document-stamp'
import { LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY } from '../../../../shared/lsp/lsp-runtime-capabilities'
import { REMOTE_RUNTIME_SHARED_CONTROL_CAPABILITY } from '../../../../shared/remote-runtime/protocol/host-runtime-capabilities'
import type { LspSyncDocumentResult } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  advanceRuntimeEnvironmentConnectionGeneration,
  clearRuntimeEnvironmentConnectionGenerations
} from '../../store/slices/runtime-status/runtime-status-connection-generation'
import { runtimeCompatibilityChecks } from '../rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '../rpc/environment-revisions/runtime-environment-revision'
import { createCompatibleRuntimeStatusResponse } from '../rpc/testing/runtime-compatibility-test-fixture'
import {
  createLspRuntimeClient,
  type LspDocumentSyncChangeReason,
  type LspRuntimeClient
} from './lsp-runtime-client'
import {
  makeDoc,
  makePySession,
  makeReceipt,
  makeSyncEnvelope,
  makeTsSession,
  okEnvelope,
  RELAYED_WSL_ROUTE,
  REMOTE_ROUTE,
  stubContinuityBridge
} from './lsp-runtime-client-continuity.test-fixture'

const createResolverSlot = (): { current: (() => void) | null } => ({ current: null })

function callCapturedResolver(slot: { current: (() => void) | null }, message: string): void {
  const fn = slot.current
  if (!fn) {
    throw new Error(message)
  }
  fn()
}

describe('LspRuntimeClient per-server readiness, leaseGeneration fencing, and control/event continuity', () => {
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
  })

  it('fences stale leaseGenerations, unblocks ready primary server ahead of starting companion, and invalidates on serviceGeneration bump', async () => {
    const requestCalls: { serverId?: unknown; method?: unknown }[] = []
    let pyrightGen = 1
    const pyDoc = makeDoc('app.py', 'python')

    const bridge = stubContinuityBridge({
      onCall: ({ method, params, signal }) => {
        if (method === 'lsp.request') {
          requestCalls.push({ serverId: params?.serverId, method: params?.method })
          return okEnvelope({
            responses: [
              {
                serverId: String(params?.serverId ?? 'basedpyright'),
                sessionKey: `local|/repo|${String(params?.serverId ?? 'basedpyright')}`,
                result: { contents: 'int' }
              }
            ]
          })
        }
        if (method === 'lsp.syncDocument' && params?.syncKind === 'await') {
          const known = Array.isArray(params.knownConfirmed) ? params.knownConfirmed : []
          const pyrightAlreadyKnown = known.some(
            (item: { sessionKey?: string; serviceGeneration?: number }) =>
              item.sessionKey === 'local|/repo|basedpyright' &&
              item.serviceGeneration === pyrightGen
          )
          if (pyrightAlreadyKnown) {
            return new Promise<never>((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            })
          }
          const pyrightSession = makePySession('basedpyright', 'indexing', pyrightGen, 0)
          const ruffSession = makePySession('ruff', 'starting', 1, 0)
          return makeSyncEnvelope(
            [
              makeReceipt(pyrightSession, true, Number(params.expectedVersion ?? 1)),
              makeReceipt(ruffSession, false)
            ],
            'rt-1',
            'progressed'
          )
        }
        if (method === 'lsp.syncDocument') {
          return makeSyncEnvelope([
            makeReceipt(makePySession('basedpyright', 'starting', pyrightGen, 0), false),
            makeReceipt(makePySession('ruff', 'starting', 1, 0), false)
          ])
        }
        return okEnvelope({ sessions: [] })
      }
    })

    client = createLspRuntimeClient()
    await client.ensureEventStream(REMOTE_ROUTE)
    const syncReasons: LspDocumentSyncChangeReason[] = []
    client.onDocumentSyncChange((ev) => syncReasons.push(ev.reason), { route: REMOTE_ROUTE })

    // Gen 1 opens, then Gen 2 remounts; stale Gen 1 change/save/close must be dropped without harming Gen 2.
    const gen1 = client.mintDocumentLeaseGeneration()
    const gen2 = client.mintDocumentLeaseGeneration()
    const syncPy = (p: Parameters<LspRuntimeClient['syncDocument']>[1], leaseGeneration: number) =>
      client!.syncDocument(REMOTE_ROUTE, p, { leaseGeneration })
    await syncPy({ ...pyDoc, syncKind: 'open', version: 1, text: 'a = 1' }, gen1)
    await syncPy({ ...pyDoc, syncKind: 'open', version: 1, text: 'a = 2' }, gen2)
    await syncPy({ ...pyDoc, syncKind: 'close', version: 1 }, gen1)
    expect(client.getOpenDocumentGeneration(REMOTE_ROUTE, pyDoc.documentUri)).toBe(gen2)

    // awaitDocumentReady resolves immediately once basedpyright confirms (even in indexing), while ruff is still starting.
    const ready = await client.awaitDocumentReady({
      route: REMOTE_ROUTE,
      ...pyDoc,
      expectedVersion: 1,
      expectedLeaseGeneration: gen2,
      method: 'textDocument/hover'
    })
    expect(ready).toMatchObject({
      status: 'ready',
      leaseGeneration: gen2,
      version: 1,
      pendingServerIds: ['ruff']
    })
    if (ready.status !== 'ready') {
      throw new Error('expected ready outcome')
    }
    expect(ready.readySessions.map((s) => s.serverId)).toEqual(['basedpyright'])

    // Targeted request fans out strictly to ready serverIds and never broadcasts to unready companion.
    await client.request(
      REMOTE_ROUTE,
      { ...pyDoc, method: 'textDocument/hover', lspParams: {} },
      { targetServerIds: ready.readySessions.map((s) => s.serverId) }
    )
    expect(requestCalls).toEqual([{ serverId: 'basedpyright', method: 'textDocument/hover' }])

    // indexing -> ready emits session-ready; manual restart (restartCount=0, serviceGeneration=2) emits server-invalidated.
    const emitPyReady = (gen: number) =>
      bridge.streamCallbacks[0]!.onResponse(
        okEnvelope({
          type: 'sessionStatus',
          session: makePySession('basedpyright', 'ready', gen, 0)
        })
      )
    emitPyReady(1)
    expect(syncReasons).toContain('session-ready')

    pyrightGen = 2
    emitPyReady(2)
    expect(syncReasons).toContain('server-invalidated')
  })

  it('coalesces control-only and event+control drops into bounded replay without provider wipe, and revokes on discontinued runtimeId', async () => {
    let currentRuntimeId = 'rt-1'
    const syncWireCalls: { selector?: string; syncKind?: unknown; version?: unknown }[] = []
    const tsSession = makeTsSession(1)
    const docScope = makeDoc('index.ts')

    const bridge = stubContinuityBridge({
      runtimeId: () => currentRuntimeId,
      onCall: ({ selector, method, params }) => {
        if (method === 'lsp.ensureSession' || method === 'lsp.statusList') {
          return okEnvelope({ sessions: [tsSession] }, currentRuntimeId)
        }
        if (method === 'lsp.syncDocument') {
          syncWireCalls.push({ selector, syncKind: params?.syncKind, version: params?.version })
          return makeSyncEnvelope(
            [makeReceipt(tsSession, true, Number(params?.version ?? 2))],
            currentRuntimeId
          )
        }
        return okEnvelope({}, currentRuntimeId)
      }
    })

    client = createLspRuntimeClient()
    await client.ensureEventStream(REMOTE_ROUTE)
    await client.ensureSession(REMOTE_ROUTE, {
      worktree: '/repo',
      filePath: '/repo/index.ts',
      languageId: 'typescript'
    })
    const gen = client.mintDocumentLeaseGeneration()
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...docScope, syncKind: 'open', version: 1, text: 'const x = 1;' },
      { leaseGeneration: gen }
    )
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...docScope, syncKind: 'change', version: 2, contentChanges: [{ text: 'const x = 2;' }] },
      { leaseGeneration: gen }
    )
    // Stale save at savedVersion=1 leaves document dirty at v2 with committedVersion=1.
    await client.syncDocument(
      REMOTE_ROUTE,
      { ...docScope, syncKind: 'save', version: 1, savedVersion: 1, text: 'const x = 1;' },
      { leaseGeneration: gen, isStaleSave: true }
    )
    syncWireCalls.length = 0

    // Control-only drop (runtimeId & connectionGeneration unchanged) + simultaneous event stream close:
    // sessions stay retained in sessionStore (no provider wipe!) and replay runs once as open(v1)+change(v2).
    bridge.emitControlState(2, 'reconnecting', null)
    expect(
      client.getSessionsForScope({
        route: REMOTE_ROUTE,
        filePath: '/repo/index.ts',
        languageId: 'typescript'
      })
    ).toHaveLength(1)

    bridge.streamCallbacks[0]!.onClose?.()
    vi.advanceTimersByTime(500)
    bridge.emitControlState(3, 'ready', Date.now())
    await vi.waitFor(() =>
      expect(syncWireCalls.filter((c) => c.syncKind !== 'await')).toEqual([
        { selector: 'env-1', syncKind: 'open', version: 1 },
        { selector: 'env-1', syncKind: 'change', version: 2 }
      ])
    )

    // Relayed WSL route replays on onRelayedWslHostListStale when paired machine's relay socket reconnects.
    await client.syncDocument(RELAYED_WSL_ROUTE, {
      ...docScope,
      syncKind: 'open',
      version: 1,
      text: 'const wsl = 1;'
    })
    syncWireCalls.length = 0
    bridge.emitRelayedWslStale('env-1')
    await vi.waitFor(() =>
      expect(
        syncWireCalls.some(
          (c) => c.selector === 'relayed-wsl:env-1:wsl-ubuntu' && c.syncKind === 'open'
        )
      ).toBe(true)
    )

    // Discontinued HostIdentityFence (re-paired to a different machine without continuity) revokes state and NEVER replays.
    syncWireCalls.length = 0
    const invalidatedReasons: LspDocumentSyncChangeReason[] = []
    client.onDocumentSyncChange((ev) => invalidatedReasons.push(ev.reason), { route: REMOTE_ROUTE })
    currentRuntimeId = 'rt-restarted-99'
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 2, pairingRevision: 20 }])
    bridge.emitControlState(4, 'ready', Date.now() + 1_000)
    expect(syncWireCalls).toEqual([])
    expect(client.getTrackedOpenDocuments(REMOTE_ROUTE)).toEqual([])
    expect(client.getSessionsForScope({ route: REMOTE_ROUTE })).toEqual([])
    expect(invalidatedReasons).toContain('host-invalidated')
  })

  it('never fakes confirmation on legacy empty syncedSessions or one-shot connections without shared control', async () => {
    const docScope = makeDoc('legacy.ts')

    // 1. Legacy server without lsp.perServerDocumentSync.v1 returning empty syncedSessions: [].
    stubContinuityBridge({
      omitCapabilities: [LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY],
      onCall: ({ method }) => {
        if (method === 'lsp.syncDocument') {
          return okEnvelope<LspSyncDocumentResult>({ syncedSessions: [] })
        }
        return okEnvelope({ sessions: [] })
      }
    })
    client = createLspRuntimeClient()
    await client.statusList(REMOTE_ROUTE)
    expect(client.supportsPerServerDocumentSync?.(REMOTE_ROUTE)).toBe(false)
    await client.syncDocument(REMOTE_ROUTE, {
      ...docScope,
      syncKind: 'open',
      version: 1,
      text: 'legacy'
    })
    expect(
      await client.awaitDocumentReady({
        route: REMOTE_ROUTE,
        ...docScope,
        method: 'textDocument/hover'
      })
    ).toEqual({ status: 'unavailable', reason: 'sync_unconfirmed' })
    client.dispose()

    // 2. Old one-shot server lacking remote-runtime.shared-control.v1 reports supportsPersistentControlLeases === false.
    runtimeCompatibilityChecks.clear()
    stubContinuityBridge({
      omitCapabilities: [
        REMOTE_RUNTIME_SHARED_CONTROL_CAPABILITY,
        LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY
      ],
      onCall: ({ method }) => {
        if (method === 'lsp.syncDocument') {
          return okEnvelope<LspSyncDocumentResult>({ syncedSessions: ['local|/repo|vtsls'] })
        }
        return okEnvelope({ sessions: [] })
      }
    })
    client = createLspRuntimeClient()
    await client.statusList(REMOTE_ROUTE)
    expect(client.supportsPersistentControlLeases?.(REMOTE_ROUTE)).toBe(false)
    await client.syncDocument(REMOTE_ROUTE, {
      ...docScope,
      syncKind: 'open',
      version: 1,
      text: 'oneshot'
    })
    expect(
      await client.awaitDocumentReady({
        route: REMOTE_ROUTE,
        ...docScope,
        method: 'textDocument/hover'
      })
    ).toEqual({ status: 'unavailable', reason: 'sync_unconfirmed' })
  })

  it('negotiates cold non-blocking sync, cross-validates production stamps across expired capability cache and late mismatches, confirms save-interrupted dirty replay, and converges 3-drop recovery bursts', async () => {
    const tsSession = makeTsSession(1)
    const doc = makeDoc('r2.ts')
    const stamp1 = formatLspDocumentStamp('issuerA', 1, 1)
    const stamp2 = formatLspDocumentStamp('issuerA', 1, 2)
    const stamp3 = formatLspDocumentStamp('issuerA', 1, 3)
    const foreignStamp = formatLspDocumentStamp('foreignB', 1, 99)

    const syncWireCalls: { syncKind?: unknown; version?: unknown; nonBlocking?: unknown }[] = []
    const requestStampsSeen: unknown[] = []
    let holdNextRequest = false
    let releaseHeldRequest: ((mismatch: boolean) => void) | null = null
    let holdReplayOpens = false
    const pendingReplayOpenResolvers: (() => void)[] = []
    let failSaveConfirmation = false

    const bridge = stubContinuityBridge({
      onCall: async ({ method, params }) => {
        if (method === 'lsp.request') {
          requestStampsSeen.push(params?.expectedServerStamps)
          if (holdNextRequest) {
            holdNextRequest = false
            const mismatch = await new Promise<boolean>((resolve) => {
              releaseHeldRequest = resolve
            })
            if (mismatch) {
              const err = {
                code: -32_802,
                message: 'superseded',
                data: { reason: 'document_stamp_mismatch' }
              }
              return okEnvelope({
                responses: [{ serverId: 'vtsls', sessionKey: tsSession.sessionKey, error: err }]
              })
            }
          }
          return okEnvelope({
            responses: [
              { serverId: 'vtsls', sessionKey: tsSession.sessionKey, result: { ok: true } }
            ]
          })
        }
        if (method === 'lsp.syncDocument') {
          if (params?.syncKind === 'await') {
            const expectedV = Number(params.expectedVersion ?? 1)
            return makeSyncEnvelope(
              [makeReceipt(tsSession, true, expectedV, expectedV >= 2 ? stamp3 : stamp2)],
              'rt-1',
              'settled'
            )
          }
          syncWireCalls.push({
            syncKind: params?.syncKind,
            version: params?.version,
            nonBlocking: params?.nonBlocking
          })
          if (holdReplayOpens && params?.syncKind === 'open') {
            await new Promise<void>((resolve) => {
              pendingReplayOpenResolvers.push(resolve)
            })
          }
          const ver = Number(params?.version ?? 1)
          const synced = !(failSaveConfirmation && params?.syncKind === 'save')
          return makeSyncEnvelope([makeReceipt(tsSession, synced, ver, ver >= 2 ? stamp3 : stamp1)])
        }
        return okEnvelope({ sessions: [tsSession] })
      }
    })

    const activeClient = createLspRuntimeClient()
    client = activeClient
    await activeClient.ensureEventStream(REMOTE_ROUTE)
    const gen = activeClient.mintDocumentLeaseGeneration()

    // 1. Cold capability cache: first leased syncDocument negotiates capability and sends nonBlocking: true.
    runtimeCompatibilityChecks.clear()
    await activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...doc, syncKind: 'open', version: 1, text: 'const v = 1;' },
      { leaseGeneration: gen }
    )
    expect(syncWireCalls[0]).toEqual({ syncKind: 'open', version: 1, nonBlocking: true })

    // 2. Production stamp comparison: foreign issuer is ignored; same-issuer newer seq invalidates v1.
    const emitDiagStamp = (documentStamp: string) =>
      bridge.streamCallbacks[0]!.onResponse(
        okEnvelope({
          type: 'diagnostics',
          sessionKey: tsSession.sessionKey,
          serverId: 'vtsls',
          ...doc,
          serviceGeneration: 1,
          documentStamp,
          diagnostics: []
        })
      )
    emitDiagStamp(foreignStamp)
    expect(
      activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, doc.documentUri)?.servers[0]?.synced
    ).toBe(true)
    emitDiagStamp(stamp2)
    await vi.waitFor(() =>
      expect(
        activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, doc.documentUri)?.servers[0]
          ?.documentStamp
      ).toBe(stamp2)
    )

    // 3. Expired capability cache re-verifies capability and attaches expectedServerStamps; late v1 mismatch never wipes v2.
    runtimeCompatibilityChecks.clear()
    holdNextRequest = true
    const inFlightV1Req = activeClient.request(
      REMOTE_ROUTE,
      { ...doc, method: 'textDocument/hover', lspParams: {} },
      { targetServerIds: ['vtsls'] }
    )
    await vi.waitFor(() => expect(releaseHeldRequest).not.toBeNull())
    expect(requestStampsSeen[0]).toEqual([
      expect.objectContaining({ serverId: 'vtsls', serviceGeneration: 1, documentStamp: stamp2 })
    ])
    await activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...doc, syncKind: 'change', version: 2, contentChanges: [{ text: 'const v = 2;' }] },
      { leaseGeneration: gen }
    )
    expect(
      activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, doc.documentUri)?.servers[0]?.documentStamp
    ).toBe(stamp3)
    releaseHeldRequest!(true)
    await inFlightV1Req
    expect(
      activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, doc.documentUri)?.servers[0]
    ).toMatchObject({
      synced: true,
      confirmedVersion: 2,
      documentStamp: stamp3
    })

    // 4. Dirty v2 interrupted mid-replay by no-lease save(v2) catches up to v2 without regressing dirty/committedVersion,
    // and 3 consecutive disconnect/reconnect cycles within one burst converge cleanly to hostRecovering: false.
    syncWireCalls.length = 0
    holdReplayOpens = true
    failSaveConfirmation = true
    for (let drop = 1; drop <= 3; drop += 1) {
      bridge.emitControlState(10 + drop * 2, 'reconnecting', null)
      bridge.emitControlState(11 + drop * 2, 'ready', Date.now() + drop * 100)
    }
    await vi.waitFor(() => expect(pendingReplayOpenResolvers.length).toBeGreaterThan(0))
    await activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...doc, syncKind: 'save', version: 2, savedVersion: 2, text: 'const v = 2;' },
      { leaseGeneration: gen }
    )
    holdReplayOpens = false
    while (pendingReplayOpenResolvers.length > 0) {
      pendingReplayOpenResolvers.shift()!()
    }
    await vi.waitFor(() =>
      expect(activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, doc.documentUri)).toMatchObject({
        hostRecovering: false,
        targetVersion: 2,
        dirty: false,
        servers: [expect.objectContaining({ synced: true, confirmedVersion: 2 })]
      })
    )
    expect(activeClient.getTrackedOpenDocuments(REMOTE_ROUTE)[0]).toMatchObject({
      version: 2,
      committedVersion: 2,
      dirty: false
    })
  })

  it('recovers across event-first drop + serve-restart connectionGeneration 0->1 advance and persists exact-content downgrade refusal across cached false (r3)', async () => {
    let currentRuntimeId = 'rt-gen0'
    let omitPerServerCap = false
    let holdGen0ReplayOpen = false
    const gen0ReplayOpen = createResolverSlot()
    let currentServerGen = 1
    const wireSyncs: { uri: string; syncKind: string; version?: number; runtimeId: string }[] = []
    const wireRequests: unknown[] = []

    const bridge = stubContinuityBridge({
      runtimeId: () => currentRuntimeId,
      get omitCapabilities() {
        return omitPerServerCap ? [LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY] : []
      },
      onCall: async ({ method, params }) => {
        if (method === 'lsp.request') {
          wireRequests.push(params)
          return okEnvelope({ responses: [] }, currentRuntimeId)
        }
        if (method === 'lsp.statusList') {
          return okEnvelope({ sessions: [makeTsSession(currentServerGen)] }, currentRuntimeId)
        }
        if (method === 'lsp.syncDocument') {
          const uri = String(params?.documentUri ?? '')
          const syncKind = String(params?.syncKind ?? '')
          if (syncKind !== 'await') {
            wireSyncs.push({
              uri,
              syncKind,
              version: typeof params?.version === 'number' ? params.version : undefined,
              runtimeId: currentRuntimeId
            })
          }
          if (holdGen0ReplayOpen && syncKind === 'open' && currentRuntimeId === 'rt-gen0') {
            holdGen0ReplayOpen = false
            await new Promise<void>((resolve) => {
              gen0ReplayOpen.current = resolve
            })
          }
          const ver = Number(params?.expectedVersion ?? params?.version ?? 1)
          const sess = makeTsSession(currentServerGen, 'ready')
          return makeSyncEnvelope(
            [makeReceipt(sess, true, ver, formatLspDocumentStamp('srv', currentServerGen, ver))],
            currentRuntimeId,
            syncKind === 'await' ? 'settled' : undefined
          )
        }
        return okEnvelope({}, currentRuntimeId)
      }
    })

    const activeClient = createLspRuntimeClient({
      initialReconnectDelayMs: 500,
      maxReconnectDelayMs: 1_000
    })
    client = activeClient
    await activeClient.ensureEventStream(REMOTE_ROUTE)

    const docMain = makeDoc('main.ts')
    const mainGen = activeClient.mintDocumentLeaseGeneration()
    const syncMain = (p: Parameters<LspRuntimeClient['syncDocument']>[1]) =>
      activeClient.syncDocument(REMOTE_ROUTE, p, { leaseGeneration: mainGen })
    await syncMain({ ...docMain, syncKind: 'open', version: 1, text: 'const m = 1;' })
    await syncMain({
      ...docMain,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const m = 2;' }]
    })

    // 1. Event stream drops first (into 500ms backoff), then serve restarts: control drops & recovers ready while
    //    connectionGeneration is still 0, then statusChanged advances connectionGeneration 0 -> 1 with new runtimeId.
    wireSyncs.length = 0
    holdGen0ReplayOpen = true
    bridge.streamCallbacks[0]!.onClose?.()
    bridge.emitControlState(2, 'reconnecting', null)
    bridge.emitControlState(3, 'ready', Date.now() + 50)
    await vi.waitFor(() => expect(gen0ReplayOpen.current).not.toBeNull())

    currentRuntimeId = 'rt-gen1'
    currentServerGen = 2
    advanceRuntimeEnvironmentConnectionGeneration('env-1')
    bridge.emitStatusChanged({
      environmentId: 'env-1',
      pairingRevision: 10,
      sequence: 2,
      checkedAt: Date.now() + 60,
      status: createCompatibleRuntimeStatusResponse(currentRuntimeId).result,
      verification: 'verified',
      transport: 'ready'
    })
    callCapturedResolver(gen0ReplayOpen, 'Expected gen0 replay open resolver')

    await vi.waitFor(() =>
      expect(activeClient.getDocumentSyncSnapshot(REMOTE_ROUTE, docMain.documentUri)).toMatchObject(
        {
          hostRecovering: false,
          targetVersion: 2,
          servers: [
            expect.objectContaining({ synced: true, confirmedVersion: 2, serviceGeneration: 2 })
          ]
        }
      )
    )
    expect(bridge.streamCallbacks.length).toBeGreaterThanOrEqual(2)
    expect(wireSyncs.some((c) => c.runtimeId === 'rt-gen1' && c.uri === docMain.documentUri)).toBe(
      true
    )
    expect(activeClient.getSessionsForScope({ route: REMOTE_ROUTE })[0]?.serviceGeneration).toBe(2)

    // 2. Confirmed exact-content request refuses unstamped downgrade on BOTH first re-probe and subsequent cached false.
    runtimeCompatibilityChecks.clear()
    omitPerServerCap = true
    const hoverReq = () =>
      activeClient.request(
        REMOTE_ROUTE,
        { ...docMain, method: 'textDocument/hover', lspParams: {} },
        { targetServerIds: ['vtsls'] }
      )
    await expect(hoverReq()).rejects.toThrow(
      /Unable to verify per-server LSP document sync capability/
    )
    await expect(hoverReq()).rejects.toThrow(
      /Unable to verify per-server LSP document sync capability/
    )
    expect(wireRequests).toHaveLength(0)

    // 3. r5: Empty receipts do not mark epoch covered; in-loop recovering continuation skips dirty sibling A without reopen;
    //    post-failure range delta rebuilds own full lease preserving committedVersion & dirty, then resumes normal range deltas.
    activeClient.dispose()
    vi.useRealTimers()
    const ts = makeTsSession(1, 'ready')
    const docA = makeDoc('sibling-a.ts')
    const docB = makeDoc('gap-b.ts')
    let holdEvents = false
    const heldEvents = createResolverSlot()
    let holdGapPass1 = false
    const heldGapPass1 = createResolverSlot()
    const gapOpenQueue: ('empty' | 'throw')[] = []
    const r5Wire: { uri: string; kind: string; ver?: number; isRange: boolean; text?: string }[] =
      []

    const r5Bridge = stubContinuityBridge({
      onEventsSubscribe: async () => {
        if (holdEvents) {
          holdEvents = false
          await new Promise<void>((resolve) => {
            heldEvents.current = resolve
          })
        }
      },
      onCall: async ({ method, params }) => {
        if (method === 'lsp.statusList') {
          return okEnvelope({ sessions: [ts] })
        }
        if (method === 'lsp.syncDocument') {
          const uri = String(params?.documentUri ?? '')
          const kind = String(params?.syncKind ?? '')
          const changes = Array.isArray(params?.contentChanges) ? params.contentChanges : []
          const first: unknown = changes[0]
          const isRange =
            typeof first === 'object' && first !== null && 'range' in first && Boolean(first.range)
          const changeText =
            typeof first === 'object' &&
            first !== null &&
            'text' in first &&
            typeof first.text === 'string'
              ? first.text
              : undefined
          const text = typeof params?.text === 'string' ? params.text : changeText
          if (kind !== 'await') {
            r5Wire.push({
              uri,
              kind,
              ver: typeof params?.version === 'number' ? params.version : undefined,
              isRange,
              text
            })
          }
          if (uri === docB.documentUri && kind === 'open') {
            const mode = gapOpenQueue.shift() ?? 'ok'
            if (holdGapPass1) {
              holdGapPass1 = false
              await new Promise<void>((resolve) => {
                heldGapPass1.current = resolve
              })
            }
            if (mode === 'empty') {
              return okEnvelope<LspSyncDocumentResult>({ syncedSessions: [], sessionReceipts: [] })
            }
            if (mode === 'throw') {
              throw new Error('gap replay open failed')
            }
          }
          const ver = Number(params?.expectedVersion ?? params?.version ?? 1)
          return makeSyncEnvelope(
            [makeReceipt(ts, true, ver, formatLspDocumentStamp('r5', 1, ver))],
            'rt-1',
            kind === 'await' ? 'settled' : undefined
          )
        }
        return okEnvelope({})
      }
    })

    const r5Client = createLspRuntimeClient()
    client = r5Client
    await r5Client.ensureEventStream(REMOTE_ROUTE)
    const genA = r5Client.mintDocumentLeaseGeneration()
    const genB = r5Client.mintDocumentLeaseGeneration()
    await r5Client.syncDocument(
      REMOTE_ROUTE,
      { ...docA, syncKind: 'open', version: 1, text: 'const a = 1;' },
      { leaseGeneration: genA }
    )
    await r5Client.syncDocument(
      REMOTE_ROUTE,
      { ...docA, syncKind: 'save', version: 1, savedVersion: 1, text: 'const a = 1;' },
      { leaseGeneration: genA }
    )
    await r5Client.syncDocument(
      REMOTE_ROUTE,
      { ...docA, syncKind: 'change', version: 2, contentChanges: [{ text: 'const a = 2;' }] },
      { leaseGeneration: genA }
    )
    await r5Client.syncDocument(
      REMOTE_ROUTE,
      { ...docB, syncKind: 'open', version: 1, text: 'ab' },
      { leaseGeneration: genB }
    )
    await r5Client.syncDocument(
      REMOTE_ROUTE,
      { ...docB, syncKind: 'save', version: 1, savedVersion: 1, text: 'ab' },
      { leaseGeneration: genB }
    )

    // Drop stream + control: docA replays dirty v2 and succeeds; while docB open is paused, lsp.events connects (new readySignalSeq while still hostRecovering!), then docB returns empty receipts!
    r5Wire.length = 0
    holdEvents = true
    holdGapPass1 = true
    gapOpenQueue.push('empty', 'throw')
    r5Bridge.streamCallbacks[0]?.onClose?.()
    r5Bridge.emitControlState(20, 'reconnecting', null)
    r5Bridge.emitControlState(21, 'ready', Date.now() + 100)
    await vi.waitFor(() => expect(heldGapPass1.current).not.toBeNull())
    expect(r5Client.getDocumentSyncSnapshot(REMOTE_ROUTE, docA.documentUri)?.hostRecovering).toBe(
      true
    )
    if (!heldEvents.current || !heldGapPass1.current) {
      throw new Error('Expected held events and gap pass1 resolvers')
    }
    callCapturedResolver(heldEvents, 'Expected held events resolver')
    await Promise.resolve()
    await Promise.resolve()
    r5Wire.length = 0
    callCapturedResolver(heldGapPass1, 'Expected held gap pass1 resolver')

    await vi.waitFor(() =>
      expect(r5Client.getDocumentSyncSnapshot(REMOTE_ROUTE, docB.documentUri)).toMatchObject({
        hostRecovering: false
      })
    )
    // In-loop Pass 2 replayed ONLY uncovered docB (which threw), NEVER re-opening already-covered dirty docA!
    expect(r5Wire.filter((c) => c.uri === docA.documentUri)).toEqual([])
    expect(r5Wire.filter((c) => c.uri === docB.documentUri && c.kind === 'open')).toHaveLength(1)

    // Range-only edit on uncovered docB ('ab' -> 'ab!') rebuilds full lease preserving committedVersion: 1 & dirty: true, then v3 resumes normal range deltas!
    r5Wire.length = 0
    await r5Client.syncDocument(
      REMOTE_ROUTE,
      {
        ...docB,
        syncKind: 'change',
        version: 2,
        contentChanges: [
          { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 2 } }, text: '!' }
        ]
      },
      { leaseGeneration: genB }
    )
    expect(r5Wire).toEqual([
      { uri: docB.documentUri, kind: 'open', ver: 1, isRange: false, text: 'ab!' },
      { uri: docB.documentUri, kind: 'change', ver: 2, isRange: false, text: 'ab!' }
    ])
    expect(
      r5Client.getTrackedOpenDocuments(REMOTE_ROUTE).find((d) => d.documentUri === docB.documentUri)
    ).toMatchObject({ version: 2, committedVersion: 1, dirty: true, text: 'ab!' })

    r5Wire.length = 0
    await r5Client.syncDocument(
      REMOTE_ROUTE,
      {
        ...docB,
        syncKind: 'change',
        version: 3,
        contentChanges: [
          { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, text: '?' }
        ]
      },
      { leaseGeneration: genB }
    )
    expect(r5Wire).toEqual([
      { uri: docB.documentUri, kind: 'change', ver: 3, isRange: true, text: '?' }
    ])
    expect(
      r5Client.getDocumentSyncSnapshot(REMOTE_ROUTE, docB.documentUri)?.servers[0]
    ).toMatchObject({ synced: true, confirmedVersion: 3 })

    // Back-to-back edits during another gap skip superseded v4 rebuild and rebuild once at latest v5!
    gapOpenQueue.push('empty')
    r5Bridge.emitControlState(22, 'reconnecting', null)
    r5Bridge.emitControlState(23, 'ready', Date.now() + 200)
    await vi.waitFor(() =>
      expect(r5Client.getDocumentSyncSnapshot(REMOTE_ROUTE, docB.documentUri)).toMatchObject({
        hostRecovering: false
      })
    )
    r5Wire.length = 0
    const pV4 = r5Client.syncDocument(
      REMOTE_ROUTE,
      {
        ...docB,
        syncKind: 'change',
        version: 4,
        contentChanges: [
          { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 4 } }, text: '!' }
        ]
      },
      { leaseGeneration: genB }
    )
    const pV5 = r5Client.syncDocument(
      REMOTE_ROUTE,
      {
        ...docB,
        syncKind: 'change',
        version: 5,
        contentChanges: [
          { range: { start: { line: 0, character: 5 }, end: { line: 0, character: 5 } }, text: '~' }
        ]
      },
      { leaseGeneration: genB }
    )
    await Promise.all([pV4, pV5])
    expect(r5Wire).toEqual([
      { uri: docB.documentUri, kind: 'open', ver: 1, isRange: false, text: 'ab!?!~' },
      { uri: docB.documentUri, kind: 'change', ver: 5, isRange: false, text: 'ab!?!~' }
    ])
  })
})
