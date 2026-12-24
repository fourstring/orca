import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  canonicalLspLeaseConnectionId,
  ensureLspClientLeaseCleanupRegistered,
  isLspConnectionStampRetired
} from '../../rpc/methods/lsp/lsp-connection-lease-cleanup'
import { LspDiagnosticBackpressureController } from '../backpressure/lsp-diagnostic-backpressure'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import {
  disposeRuntimeLspSupervisor,
  setRuntimeLspSupervisor,
  type RuntimeLspSupervisorOwner
} from '../runtime-lsp-supervisor-registry'
import { LspSessionSupervisor } from './lsp-session-supervisor'
import {
  createInMemoryLspHarness,
  PY_COMPANION_DESCRIPTOR,
  PY_PRIMARY_DESCRIPTOR,
  TS_DESCRIPTOR
} from './lsp-session-test-harness'

describe('per-server LSP document sync confirmation, non-blocking RPC admission, and §11a leases', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('confirms and queries fast primary server without head-of-line blocking on hung companion initialize', async () => {
    let releaseRuffInit!: () => void
    const ruffInitGate = new Promise<void>((resolve) => {
      releaseRuffInit = resolve
    })
    const harness = createInMemoryLspHarness({
      onInitialize: async (instance) => {
        if (instance.request.descriptor.id === 'ruff') {
          await ruffInitGate
        }
        return {
          capabilities: {
            textDocumentSync: 2,
            hoverProvider: instance.request.descriptor.id === 'basedpyright'
          }
        }
      }
    })
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([PY_PRIMARY_DESCRIPTOR, PY_COMPANION_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    const pyScope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/py',
      filePath: '/workspace/py/main.py',
      documentUri: 'file:///workspace/py/main.py',
      languageId: 'python'
    }

    // Non-blocking open returns immediately without waiting for ruff's hung initialize.
    const initialOpen = await supervisor.syncDocument({
      ...pyScope,
      syncKind: 'open',
      version: 1,
      text: 'x = 1\n',
      nonBlocking: true,
      clientId: 'conn-a\0win-a:1'
    })
    expect(initialOpen.sessionReceipts?.map((r) => r.serverId)).toEqual(['basedpyright', 'ruff'])

    // syncKind: 'await' wakes as soon as basedpyright delivers didOpen while ruff is still starting.
    const firstProgress = await supervisor.syncDocument({
      ...pyScope,
      syncKind: 'await',
      expectedVersion: 1,
      clientId: 'conn-a\0win-a:1'
    })
    expect(firstProgress.awaitStatus).toBe('progressed')
    const pyrightReceipt = firstProgress.sessionReceipts?.find((r) => r.serverId === 'basedpyright')
    const ruffPending = firstProgress.sessionReceipts?.find((r) => r.serverId === 'ruff')
    expect(pyrightReceipt).toMatchObject({
      serverId: 'basedpyright',
      synced: true,
      confirmedClientVersion: 1,
      state: 'ready'
    })
    expect(ruffPending).toMatchObject({
      serverId: 'ruff',
      synced: false,
      state: 'starting'
    })

    // Primary hover request AND subsequent change(v2) complete immediately while ruff is still hung.
    const hover = await supervisor.request({
      ...pyScope,
      serverId: 'basedpyright',
      method: 'textDocument/hover',
      lspParams: {}
    })
    expect(hover.responses.map((r) => r.serverId)).toEqual(['basedpyright'])

    const admittedV2 = await supervisor.admitDocumentSync({
      ...pyScope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'x = 2\n' }],
      nonBlocking: true,
      clientId: 'conn-a\0win-a:1'
    })
    const changeV2 = await admittedV2.complete()
    expect(changeV2.sessionReceipts?.find((r) => r.serverId === 'basedpyright')).toMatchObject({
      synced: true,
      confirmedClientVersion: 2
    })

    // Aborting a pending await rejects cleanly without leaking waiters.
    const abort = new AbortController()
    const pendingAwait = supervisor.syncDocument({
      ...pyScope,
      syncKind: 'await',
      expectedVersion: 2,
      knownConfirmed: [
        {
          sessionKey: pyrightReceipt!.sessionKey,
          serviceGeneration: pyrightReceipt!.serviceGeneration,
          confirmedClientVersion: 2
        }
      ],
      clientId: 'conn-a\0win-a:1',
      signal: abort.signal
    })
    abort.abort(new Error('cancelled by caller'))
    await expect(pendingAwait).rejects.toThrow()

    // Once ruff finishes initialize, it replays the latest v2 text and wakes a follow-up await as settled.
    const settledPromise = supervisor.syncDocument({
      ...pyScope,
      syncKind: 'await',
      expectedVersion: 2,
      knownConfirmed: [
        {
          sessionKey: pyrightReceipt!.sessionKey,
          serviceGeneration: pyrightReceipt!.serviceGeneration,
          confirmedClientVersion: 2
        }
      ],
      clientId: 'conn-a\0win-a:1'
    })
    releaseRuffInit()
    const settled = await settledPromise
    expect(settled.awaitStatus).toBe('settled')
    expect(
      settled.sessionReceipts?.map((r) => ({
        serverId: r.serverId,
        synced: r.synced,
        confirmedClientVersion: r.confirmedClientVersion
      }))
    ).toEqual([
      { serverId: 'basedpyright', synced: true, confirmedClientVersion: 2 },
      { serverId: 'ruff', synced: true, confirmedClientVersion: 2 }
    ])

    await supervisor.dispose()
  })

  it('enforces §11a content-based lease confirmation across same-text handoff, dirty divergence, and cross-window save', async () => {
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    const scope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/ts',
      filePath: '/workspace/ts/shared.ts',
      documentUri: 'file:///workspace/ts/shared.ts',
      languageId: 'typescript'
    }

    // 1. Window A advances to v5 ("const n = 1;"), Window B opens same text at v1 -> B confirmed at v1 before & after A closes.
    await supervisor.syncDocument({
      ...scope,
      syncKind: 'open',
      version: 5,
      text: 'const n = 1;',
      clientId: 'conn-a\0gen-a1'
    })
    const bSameOpen = await supervisor.syncDocument({
      ...scope,
      syncKind: 'open',
      version: 1,
      text: 'const n = 1;',
      clientId: 'conn-b\0gen-b1'
    })
    expect(bSameOpen.syncedSessions).toHaveLength(1)
    expect(bSameOpen.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 1
    })
    const notifCountBeforeAClose = harness.instances[0]!.receivedNotifications.length
    await supervisor.syncDocument({
      ...scope,
      syncKind: 'close',
      version: 5,
      clientId: 'conn-a\0gen-a1'
    })
    // Retained close emits zero new notifications, yet B remains confirmed at its own v1.
    expect(harness.instances[0]!.receivedNotifications).toHaveLength(notifCountBeforeAClose)
    const bAfterAClose = await supervisor.syncDocument({
      ...scope,
      syncKind: 'await',
      expectedVersion: 1,
      clientId: 'conn-b\0gen-b1'
    })
    expect(bAfterAClose.awaitStatus).toBe('settled')
    expect(bAfterAClose.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 1
    })

    // 2. Window B edits dirty text ("const n = 99;"), Window C opens clean ("const n = 1;") -> C MUST NOT confirm until B disconnects.
    await supervisor.syncDocument({
      ...scope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const n = 99;' }],
      clientId: 'conn-b\0gen-b1'
    })
    const cDifferentOpen = await supervisor.syncDocument({
      ...scope,
      syncKind: 'open',
      version: 1,
      text: 'const n = 1;',
      clientId: 'conn-c\0gen-c1'
    })
    expect(cDifferentOpen.syncedSessions).toEqual([])
    expect(cDifferentOpen.sessionReceipts?.[0]).toMatchObject({ synced: false })

    const cAwaitHandoff = supervisor.syncDocument({
      ...scope,
      syncKind: 'await',
      expectedVersion: 1,
      clientId: 'conn-c\0gen-c1'
    })
    await supervisor.releaseClientLeases('conn-b')
    const cConfirmedOnSurvivor = await cAwaitHandoff
    expect(cConfirmedOnSurvivor.awaitStatus).toBe('settled')
    expect(cConfirmedOnSurvivor.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 1
    })

    // 3. Window D opens clean v1 ("const n = 1;") alongside C; C edits & saves "const n = 2;" -> D's un-reloaded v1 MUST NOT stay confirmed.
    await supervisor.syncDocument({
      ...scope,
      syncKind: 'open',
      version: 1,
      text: 'const n = 1;',
      clientId: 'conn-d\0gen-d1'
    })
    await supervisor.syncDocument({
      ...scope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const n = 2;' }],
      clientId: 'conn-c\0gen-c1'
    })
    await supervisor.syncDocument({
      ...scope,
      syncKind: 'save',
      version: 2,
      savedVersion: 2,
      text: 'const n = 2;',
      clientId: 'conn-c\0gen-c1'
    })
    const dProbeAfterOtherSave = await supervisor.syncDocument({
      ...scope,
      syncKind: 'await',
      expectedVersion: 1,
      timeoutMs: 25,
      clientId: 'conn-d\0gen-d1'
    })
    expect(dProbeAfterOtherSave.awaitStatus).toBe('timeout')
    expect(dProbeAfterOtherSave.syncedSessions).toEqual([])
    expect(dProbeAfterOtherSave.sessionReceipts?.[0]).toMatchObject({ synced: false })

    await supervisor.dispose()
  })

  it('monotonically increments serviceGeneration across crash and manual restart and replays didOpen before ready status', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] },
      restartBaseDelayMs: 40
    })
    const scope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/gen',
      filePath: '/workspace/gen/a.ts',
      documentUri: 'file:///workspace/gen/a.ts',
      languageId: 'typescript'
    }

    const readyNotificationsSeenAtStatus: number[] = []
    const readyGenerations: { restartCount?: number; serviceGeneration?: number }[] = []
    supervisor.subscribeEvents((event: LspServerPushEvent) => {
      if (event.type === 'sessionStatus' && event.session.state === 'ready') {
        const latestServer = harness.instances.at(-1)
        const didOpenCount =
          latestServer?.receivedNotifications.filter((n) => n.method === 'textDocument/didOpen')
            .length ?? 0
        readyNotificationsSeenAtStatus.push(didOpenCount)
        readyGenerations.push({
          restartCount: event.session.restartCount,
          serviceGeneration: event.session.serviceGeneration
        })
      }
    })

    const firstOpen = await supervisor.syncDocument({
      ...scope,
      syncKind: 'open',
      version: 1,
      text: 'export const v = 1;',
      clientId: 'conn-1'
    })
    const gen1 = firstOpen.sessionReceipts?.[0]?.serviceGeneration ?? 0
    expect(gen1).toBeGreaterThan(0)

    // Crash increments both restartCount (0 -> 1) and serviceGeneration (gen1 -> gen1 + 1), replaying didOpen BEFORE ready status.
    harness.instances[0]!.crash(1, 'segfault')
    await vi.advanceTimersByTimeAsync(40)

    // Manual restart resets restartCount back to 0, yet serviceGeneration advances strictly to gen1 + 2.
    const restarted = await supervisor.restartSession({
      executionHostId: 'local',
      worktree: '/workspace/gen',
      serverId: 'vtsls'
    })
    expect(restarted.restartedSessions[0]).toMatchObject({
      restartCount: 0,
      serviceGeneration: gen1 + 2
    })
    expect(readyGenerations).toEqual([
      { restartCount: 0, serviceGeneration: gen1 },
      { restartCount: 1, serviceGeneration: gen1 + 1 },
      { restartCount: 0, serviceGeneration: gen1 + 2 }
    ])
    // After initial open, both the crash restart and manual restart already received didOpen BEFORE ready sessionStatus fired.
    expect(readyNotificationsSeenAtStatus.slice(1)).toEqual([1, 1])

    await supervisor.dispose()
  })

  it('canonicalizes binary-channel connection IDs, keeps same-text save confirmed, and drops late save from closed leases', async () => {
    expect(canonicalLspLeaseConnectionId('ws-ctrl-1#42')).toBe('ws-ctrl-1')
    expect(canonicalLspLeaseConnectionId('ws-ctrl-1')).toBe('ws-ctrl-1')

    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    const disconnectedHooks = new Map<string, () => void>()
    const fakeRuntime: RuntimeLspSupervisorOwner & {
      registerOwnedSubscriptionCleanup: (id: string, cb: () => void, ownerId: string) => void
    } = {
      resolveRuntimeFileTarget: () => Promise.reject(new Error('unused in lease cleanup test')),
      registerOwnedSubscriptionCleanup: (_id, cb, ownerId) => {
        disconnectedHooks.set(ownerId, cb)
      }
    }
    setRuntimeLspSupervisor(fakeRuntime, supervisor)
    const makeCtx = (connectionId: string) => ({ runtime: fakeRuntime, connectionId })
    const stampRoot = ensureLspClientLeaseCleanupRegistered(makeCtx('ws-ctrl-1'))
    const stampBinary = ensureLspClientLeaseCleanupRegistered(makeCtx('ws-ctrl-1#7'))
    const stampOther = ensureLspClientLeaseCleanupRegistered(makeCtx('ws-ctrl-2#1'))
    expect(stampBinary).toBe(stampRoot)
    expect(stampOther).not.toBe(stampRoot)
    expect([...disconnectedHooks.keys()]).toEqual(['ws-ctrl-1', 'ws-ctrl-2'])

    const scope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/save',
      filePath: '/workspace/save/app.ts',
      documentUri: 'file:///workspace/save/app.ts',
      languageId: 'typescript'
    }
    const clientA = `${canonicalLspLeaseConnectionId('ws-ctrl-1')}\0win-a:1`
    const awaitClientAFromBinaryChannel = `${canonicalLspLeaseConnectionId('ws-ctrl-1#9')}\0win-a:1`

    await supervisor.syncDocument({
      ...scope,
      syncKind: 'open',
      version: 1,
      text: 'const v = 1;',
      clientId: clientA
    })
    const changeRes = await supervisor.syncDocument({
      ...scope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const v = 2;' }],
      clientId: clientA
    })
    const stampAtV2 = changeRes.sessionReceipts?.[0]?.documentStamp
    expect(typeof stampAtV2).toBe('string')

    // Same-text save (no new didChange emitted) MUST keep lease confirmed at v2 with same documentStamp.
    const saveRes = await supervisor.syncDocument({
      ...scope,
      syncKind: 'save',
      version: 2,
      savedVersion: 2,
      text: 'const v = 2;',
      clientId: clientA
    })
    expect(saveRes.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 2,
      documentStamp: stampAtV2
    })
    const awaitOverBinaryChannel = await supervisor.syncDocument({
      ...scope,
      syncKind: 'await',
      expectedVersion: 2,
      clientId: awaitClientAFromBinaryChannel
    })
    expect(awaitOverBinaryChannel.awaitStatus).toBe('settled')
    expect(awaitOverBinaryChannel.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 2,
      documentStamp: stampAtV2
    })

    // Late save from a closed/untracked lease MUST NOT emit didSave or overwrite survivor clientA's clean text.
    const didSaveCountBefore = harness.instances[0]!.receivedNotifications.filter(
      (n) => n.method === 'textDocument/didSave'
    ).length
    const lateClosedSave = await supervisor.syncDocument({
      ...scope,
      syncKind: 'save',
      version: 1,
      savedVersion: 1,
      text: 'const stale = 0;',
      clientId: 'ws-ctrl-closed\0win-old:1'
    })
    expect(lateClosedSave.sessionReceipts?.[0]?.synced).toBe(false)
    const didSaveCountAfter = harness.instances[0]!.receivedNotifications.filter(
      (n) => n.method === 'textDocument/didSave'
    ).length
    expect(didSaveCountAfter).toBe(didSaveCountBefore)
    const survivorStillConfirmed = await supervisor.syncDocument({
      ...scope,
      syncKind: 'await',
      expectedVersion: 2,
      clientId: clientA
    })
    expect(survivorStillConfirmed.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 2,
      documentStamp: stampAtV2
    })

    // Disconnecting root ws-ctrl-1 retires its connection stamp and releases ws-ctrl-1\0win-a:1 without touching ws-ctrl-2.
    disconnectedHooks.get('ws-ctrl-1')?.()
    expect(isLspConnectionStampRetired(fakeRuntime, stampRoot)).toBe(true)
    expect(isLspConnectionStampRetired(fakeRuntime, stampOther)).toBe(false)
    await vi.waitFor(async () => {
      const afterDisconnect = await supervisor.syncDocument({
        ...scope,
        syncKind: 'await',
        expectedVersion: 2,
        timeoutMs: 20,
        clientId: clientA
      })
      expect(afterDisconnect.sessionReceipts?.[0]?.synced).toBe(false)
    })

    await disposeRuntimeLspSupervisor(fakeRuntime)
  })

  it('fences cross-window requests pre/post execution by documentStamp, binds diagnostics stamps before backpressure/retention, and guards post-ensureReady close races', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let releaseInit!: () => void
    let gateNextInit = false
    let releaseHoverInFlight: (() => void) | null = null
    let holdNextHover = false
    const harness = createInMemoryLspHarness({
      onInitialize: async () => {
        if (gateNextInit) {
          gateNextInit = false
          await new Promise<void>((resolve) => {
            releaseInit = resolve
          })
        }
        return {
          capabilities: {
            textDocumentSync: 2,
            hoverProvider: true,
            documentFormattingProvider: true
          }
        }
      }
    })
    harness.setRequestHandler(async (_instance, method) => {
      if (method === 'textDocument/hover' && holdNextHover) {
        holdNextHover = false
        await new Promise<void>((resolve) => {
          releaseHoverInFlight = resolve
        })
      }
      return { contents: { kind: 'plaintext', value: 'hover-ok' } }
    })
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] }
    })
    const backpressure = new LspDiagnosticBackpressureController({
      isDocumentOpen: (sk, uri) => supervisor.hasOpenRealDocument(sk, uri),
      emitDeferredEvent: (sk, ev) => supervisor.emitDeferredSessionEvent(sk, ev),
      activeOpenThrottleMs: 5_000
    })
    supervisor.setDiagnosticBackpressureController(backpressure)
    const scope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/stamps',
      filePath: '/workspace/stamps/index.ts',
      documentUri: 'file:///workspace/stamps/index.ts',
      languageId: 'typescript'
    }

    const pushedDiagnostics: Extract<LspServerPushEvent, { type: 'diagnostics' }>[] = []
    supervisor.subscribeEvents((ev) => {
      if (ev.type === 'diagnostics') {
        pushedDiagnostics.push(ev)
      }
    })

    // Bare unregistered change on unopened file must send zero didChange and report synced: false.
    const bareChange = await supervisor.syncDocument({
      ...scope,
      syncKind: 'change',
      version: 1,
      contentChanges: [{ text: 'unopened' }],
      clientId: 'conn-a\0gen-a'
    })
    expect(bareChange.syncedSessions).toEqual([])
    expect(bareChange.sessionReceipts?.[0]?.synced).toBe(false)
    expect(
      harness.instances[0]!.receivedNotifications.filter(
        (n) => n.method === 'textDocument/didChange'
      )
    ).toHaveLength(0)

    // Window A and Window B open same text -> receive identical opaque documentStamp (no content/path/clientId leakage).
    const openA = await supervisor.syncDocument({
      ...scope,
      syncKind: 'open',
      version: 1,
      text: 'const shared = 1;',
      clientId: 'conn-a\0gen-a'
    })
    const openB = await supervisor.syncDocument({
      ...scope,
      syncKind: 'open',
      version: 1,
      text: 'const shared = 1;',
      clientId: 'conn-b\0gen-b'
    })
    const receiptA1 = openA.sessionReceipts![0]!
    expect(receiptA1.documentStamp).toBeDefined()
    expect(openB.sessionReceipts![0]!.documentStamp).toBe(receiptA1.documentStamp)
    expect(receiptA1.documentStamp).not.toContain('shared')
    expect(receiptA1.documentStamp).not.toContain('conn-')

    // Emit diagnostics for stamp1 into backpressure buffer, then B mutates text to stamp2 BEFORE backpressure flushes!
    const diagRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
    harness.instances[0]!.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: scope.documentUri,
      version: 1,
      diagnostics: [{ range: diagRange, severity: 2, message: 'diag-prime-throttle' }]
    })
    await vi.waitFor(() => expect(pushedDiagnostics).toHaveLength(1))
    harness.instances[0]!.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: scope.documentUri,
      version: 1,
      diagnostics: [{ range: diagRange, severity: 1, message: 'diag-deferred-at-stamp1' }]
    })
    await vi.waitFor(() =>
      expect(backpressure.hasPendingDiagnostic(receiptA1.sessionKey, scope.documentUri)).toBe(true)
    )
    const editB = await supervisor.syncDocument({
      ...scope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const shared = 2;' }],
      clientId: 'conn-b\0gen-b'
    })
    const stamp2 = editB.sessionReceipts![0]!.documentStamp!
    expect(stamp2).not.toBe(receiptA1.documentStamp)

    // Flush backpressure: delayed v1 diagnostics MUST still carry stamp1 (bound before backpressure, NOT overwritten with stamp2!).
    await vi.advanceTimersByTimeAsync(5_100)
    expect(pushedDiagnostics).toHaveLength(2)
    expect(pushedDiagnostics[1]).toMatchObject({
      serviceGeneration: receiptA1.serviceGeneration,
      documentStamp: receiptA1.documentStamp
    })
    const retainedSnapshot = supervisor.getReconnectSnapshotEvents({ executionHostId: 'local' })
    const retainedDiag = retainedSnapshot.find((e) => e.type === 'diagnostics')
    expect(retainedDiag).toMatchObject({
      serviceGeneration: receiptA1.serviceGeneration,
      documentStamp: receiptA1.documentStamp
    })

    // Unversioned diagnostics after cross-client text divergence omit documentStamp rather than guessing attribution.
    harness.instances[0]!.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: scope.documentUri,
      diagnostics: []
    })
    await vi.waitFor(() => expect(pushedDiagnostics).toHaveLength(3))
    expect(pushedDiagnostics.at(-1)?.serviceGeneration).toBe(receiptA1.serviceGeneration)
    expect(pushedDiagnostics.at(-1)?.documentStamp).toBeUndefined()

    // Pre-request fence: Window A formatting with stale stamp1 is rejected (-32802) BEFORE hitting language server.
    const formatReqsBefore = harness.instances[0]!.receivedRequests.filter(
      (r) => r.method === 'textDocument/formatting'
    ).length
    const staleFormat = await supervisor.request({
      ...scope,
      method: 'textDocument/formatting',
      lspParams: {},
      expectedServerStamps: [
        {
          sessionKey: receiptA1.sessionKey,
          serverId: receiptA1.serverId,
          serviceGeneration: receiptA1.serviceGeneration,
          documentStamp: receiptA1.documentStamp!
        }
      ]
    })
    expect(staleFormat.responses[0]?.error).toMatchObject({
      code: -32_802,
      data: { reason: 'document_stamp_mismatch' }
    })
    expect(
      harness.instances[0]!.receivedRequests.filter((r) => r.method === 'textDocument/formatting')
    ).toHaveLength(formatReqsBefore)

    // Post-request fence: Window B starts hover at stamp2, Window A edits mid-flight -> hover response rejected on completion.
    holdNextHover = true
    const inFlightHover = supervisor.request({
      ...scope,
      method: 'textDocument/hover',
      lspParams: {},
      expectedServerStamps: [
        {
          sessionKey: receiptA1.sessionKey,
          serverId: receiptA1.serverId,
          serviceGeneration: receiptA1.serviceGeneration,
          documentStamp: stamp2
        }
      ]
    })
    await vi.waitFor(() => expect(releaseHoverInFlight).not.toBeNull())
    await supervisor.syncDocument({
      ...scope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const shared = 3;' }],
      clientId: 'conn-a\0gen-a'
    })
    releaseHoverInFlight!()
    const hoverOutcome = await inFlightHover
    expect(hoverOutcome.responses[0]?.error).toMatchObject({
      code: -32_802,
      data: { reason: 'document_stamp_mismatch' }
    })

    // Post-ensureReady race: slow session receives open + close while initialize is pending -> sends zero didOpen for closed doc.
    gateNextInit = true
    const slowScope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/slow-close',
      filePath: '/workspace/slow-close/race.ts',
      documentUri: 'file:///workspace/slow-close/race.ts',
      languageId: 'typescript'
    }
    await supervisor.syncDocument({
      ...slowScope,
      syncKind: 'open',
      version: 1,
      text: 'const transient = 1;',
      nonBlocking: true,
      clientId: 'conn-a\0gen-race'
    })
    await supervisor.syncDocument({
      ...slowScope,
      syncKind: 'close',
      version: 1,
      nonBlocking: true,
      clientId: 'conn-a\0gen-race'
    })
    releaseInit()
    await vi.advanceTimersByTimeAsync(20)
    const slowInstance = harness.instances.at(-1)!
    expect(
      slowInstance.receivedNotifications.filter((n) => n.method === 'textDocument/didOpen')
    ).toHaveLength(0)

    backpressure.dispose()
    await supervisor.dispose()
  })
})
