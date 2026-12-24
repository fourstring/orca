import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { InvalidArgumentError } from '../../rpc/core'
import { executeLspSyncDocumentRpc } from '../../rpc/methods/lsp/lsp-methods'
import {
  disposeRuntimeLspSupervisor,
  setRuntimeLspSupervisor,
  type RuntimeLspSupervisorOwner
} from '../runtime-lsp-supervisor-registry'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { LspSessionSupervisor } from './lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from './lsp-session-test-harness'

const NOOP_PROBE_FS = { exists: async () => false, readDirNames: async () => [] }

function createDeferredGate() {
  const state: { resolve: (() => void) | null } = { resolve: null }
  return {
    get isPending(): boolean {
      return state.resolve !== null
    },
    wait(): Promise<void> {
      return new Promise<void>((done) => {
        state.resolve = done
      })
    },
    release(label: string): void {
      const done = state.resolve
      if (!done) {
        throw new Error(`Expected ${label}`)
      }
      done()
    }
  }
}

describe('LspSessionSupervisor lifecycle & pooling', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('pools sessions by canonical (executionHostId, projectRoot, serverId), isolates hosts, and evicts idle heavyweight sessions at cap', async () => {
    let fakeNow = 1_000
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      maxConcurrentHeavyweightSessions: 2,
      now: () => fakeNow
    })

    // Case-divergent Windows paths (`C:\Repo` vs `c:\repo`) share a single canonical session key.
    const [first, duplicate] = await Promise.all([
      supervisor.ensureSession({
        executionHostId: 'local',
        worktree: 'C:\\Repo\\ProjA',
        filePath: 'C:\\Repo\\ProjA\\src\\index.ts',
        languageId: 'typescript'
      }),
      supervisor.ensureSession({
        executionHostId: 'local',
        worktree: 'c:\\repo\\proja',
        filePath: 'c:\\repo\\proja\\src\\other.ts',
        languageId: 'typescript'
      })
    ])

    expect(harness.instances).toHaveLength(1)
    expect(first.sessions[0].sessionKey).toBe(duplicate.sessions[0].sessionKey)
    expect(first.sessions[0].state).toBe('ready')

    // Keep ProjA attached with an open document so it is protected from LRU heavyweight eviction.
    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: 'C:\\Repo\\ProjA',
      filePath: 'C:\\Repo\\ProjA\\src\\index.ts',
      documentUri: 'file:///C:/Repo/ProjA/src/index.ts',
      languageId: 'typescript',
      syncKind: 'open',
      version: 1,
      text: 'export const x = 1;\n'
    })

    // WSL authority variants (`\\wsl$\Ubuntu\...` vs `\\wsl.localhost\Ubuntu\...`) also map to one session (#2).
    fakeNow = 2_000
    const wslA = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '\\\\wsl$\\Ubuntu\\home\\dev\\app',
      filePath: '\\\\wsl$\\Ubuntu\\home\\dev\\app\\index.ts',
      languageId: 'typescript'
    })
    const wslB = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app',
      filePath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app\\other.ts',
      languageId: 'typescript'
    })
    expect(harness.instances).toHaveLength(2)
    expect(wslA.sessions[0].sessionKey).toBe(wslB.sessions[0].sessionKey)

    // Starting a 3rd heavyweight session on another host with cap=2 evicts idle session #2 while keeping open session #1.
    fakeNow = 3_000
    await supervisor.ensureSession({
      executionHostId: 'ssh:box-1',
      folderPath: '/workspace/folder-b',
      filePath: '/workspace/folder-b/app.ts',
      languageId: 'typescript'
    })
    expect(harness.instances).toHaveLength(3)
    expect(harness.instances[1].receivedRequests.some((req) => req.method === 'shutdown')).toBe(
      true
    )
    expect(harness.instances[0].receivedRequests.some((req) => req.method === 'shutdown')).toBe(
      false
    )

    await supervisor.dispose()
  })

  it('arms a single-shot idle shutdown timer on last document close and cancels it on reopen', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      idleShutdownMs: 5_000
    })

    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/proj',
      filePath: '/workspace/proj/a.ts',
      documentUri: 'file:///workspace/proj/a.ts',
      languageId: 'typescript',
      syncKind: 'open',
      version: 1,
      text: 'const a = 1;'
    })
    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/proj',
      filePath: '/workspace/proj/a.ts',
      documentUri: 'file:///workspace/proj/a.ts',
      languageId: 'typescript',
      syncKind: 'close'
    })

    await vi.advanceTimersByTimeAsync(3_000)
    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/proj',
      filePath: '/workspace/proj/a.ts',
      documentUri: 'file:///workspace/proj/a.ts',
      languageId: 'typescript',
      syncKind: 'open',
      version: 2,
      text: 'const a = 2;'
    })

    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.instances[0].receivedRequests.some((req) => req.method === 'shutdown')).toBe(
      false
    )

    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/proj',
      filePath: '/workspace/proj/a.ts',
      documentUri: 'file:///workspace/proj/a.ts',
      languageId: 'typescript',
      syncKind: 'close'
    })
    await vi.advanceTimersByTimeAsync(5_000)

    expect(harness.instances[0].receivedRequests.some((req) => req.method === 'shutdown')).toBe(
      true
    )
    expect((await supervisor.statusList({ executionHostId: 'local' })).sessions).toHaveLength(0)

    await supervisor.dispose()
  })

  it('recovers from crashes with exponential backoff up to cap -> error, and manual restartSession replays incremental buffers', async () => {
    vi.useFakeTimers()
    let fakeNow = 10_000
    const harness = createInMemoryLspHarness()
    const events: LspServerPushEvent[] = []
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      maxCrashRestarts: 4,
      crashWindowMs: 120_000,
      restartBaseDelayMs: 100,
      idleShutdownMs: 180_000,
      now: () => fakeNow
    })
    supervisor.subscribeEvents((event) => events.push(event))

    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/crash-proj',
      filePath: '/workspace/crash-proj/main.ts',
      documentUri: 'file:///workspace/crash-proj/main.ts',
      languageId: 'typescript',
      syncKind: 'open',
      version: 1,
      text: 'const value = 1;'
    })
    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: '/workspace/crash-proj',
      filePath: '/workspace/crash-proj/main.ts',
      documentUri: 'file:///workspace/crash-proj/main.ts',
      languageId: 'typescript',
      syncKind: 'change',
      version: 2,
      contentChanges: [
        {
          range: { start: { line: 0, character: 14 }, end: { line: 0, character: 15 } },
          text: '42'
        }
      ]
    })

    const expectedDelays = [100, 200, 400, 800]
    for (let attempt = 0; attempt < expectedDelays.length; attempt += 1) {
      fakeNow += 1_000
      harness.instances[attempt].crash(139, `segfault #${attempt + 1}`)
      await vi.advanceTimersByTimeAsync(expectedDelays[attempt] - 1)
      expect(harness.instances).toHaveLength(attempt + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(harness.instances).toHaveLength(attempt + 2)
    }

    const replayedOpen = harness.instances[4].receivedNotifications.find(
      (n) => n.method === 'textDocument/didOpen'
    )
    expect(replayedOpen?.params).toEqual({
      textDocument: {
        uri: 'file:///workspace/crash-proj/main.ts',
        languageId: 'typescript',
        version: 2,
        text: 'const value = 42;'
      }
    })

    fakeNow += 1_000
    harness.instances[4].crash(139, 'fatal crash #5')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.instances).toHaveLength(5)

    const errored = (await supervisor.statusList({ executionHostId: 'local' })).sessions[0]
    expect(errored.state).toBe('error')
    expect(errored.restartCount).toBe(4)

    const restarted = await supervisor.restartSession({
      executionHostId: 'local',
      worktree: '/workspace/crash-proj'
    })
    expect(harness.instances).toHaveLength(6)
    expect(restarted.restartedSessions[0].state).toBe('ready')
    expect(restarted.restartedSessions[0].restartCount).toBe(0)

    await supervisor.dispose()
  })

  it('enforces graceful shutdown -> exit -> 3s kill fallback when server hangs on exit', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      shutdownTimeoutMs: 3_000,
      killFallbackMs: 3_000
    })

    await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/hung-proj',
      filePath: '/workspace/hung-proj/index.ts',
      languageId: 'typescript'
    })
    const server = harness.instances[0]
    server.ignoreExitNotification = true

    let disposed = false
    const disposePromise = supervisor.dispose().then(() => {
      disposed = true
    })

    await vi.advanceTimersByTimeAsync(2_999)
    expect(server.killCalled).toBe(false)
    expect(disposed).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await disposePromise
    expect(server.killCalled).toBe(true)
    expect(disposed).toBe(true)
  })

  it('omits stamps on single-doc A->B unversioned pushes, prevents v1->v34 LRU version-reset collisions without resetting live same-text leases, and orders syncKind:await slots before resolveSessions (r3)', async () => {
    vi.useFakeTimers()
    let gateNextExists = false
    const blockedExists = createDeferredGate()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: {
        exists: async () => {
          if (gateNextExists) {
            gateNextExists = false
            await blockedExists.wait()
          }
          return false
        },
        readDirNames: async () => []
      }
    })
    const diags: Extract<LspServerPushEvent, { type: 'diagnostics' }>[] = []
    supervisor.subscribeEvents((ev) => {
      if (ev.type === 'diagnostics') {
        diags.push(ev)
      }
    })

    const docScope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/r3',
      filePath: '/workspace/r3/doc.ts',
      documentUri: 'file:///workspace/r3/doc.ts',
      languageId: 'typescript',
      clientId: 'conn-r3\0win-1'
    }
    const open1 = await supervisor.syncDocument({
      ...docScope,
      syncKind: 'open',
      version: 1,
      text: 'export const v = 1;'
    })
    const stamp1 = open1.sessionReceipts![0]!.documentStamp!
    const server = harness.instances[0]!
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }

    const reopenSame = await supervisor.syncDocument({
      ...docScope,
      syncKind: 'open',
      version: 1,
      text: 'export const v = 1;'
    })
    expect(reopenSame.sessionReceipts?.[0]?.documentStamp).toBe(stamp1)
    expect(
      server.receivedNotifications.filter((n) => n.method === 'textDocument/didClose')
    ).toHaveLength(0)

    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: docScope.documentUri,
      diagnostics: [{ range, severity: 2, message: 'pure-push-same-text' }]
    })
    await vi.waitFor(() => expect(diags).toHaveLength(1))
    expect(diags[0]?.documentStamp).toBe(stamp1)

    const change2 = await supervisor.syncDocument({
      ...docScope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'export const v = 2;' }]
    })
    const stamp2 = change2.sessionReceipts![0]!.documentStamp!
    expect(stamp2).not.toBe(stamp1)

    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: docScope.documentUri,
      diagnostics: [{ range, severity: 1, message: 'late-unversioned-from-A' }]
    })
    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: docScope.documentUri,
      version: 2,
      diagnostics: [{ range, severity: 1, message: 'versioned-from-B' }]
    })
    await vi.waitFor(() => expect(diags).toHaveLength(3))
    expect(diags[1]?.documentStamp).toBeUndefined()
    expect(diags[2]?.documentStamp).toBe(stamp2)

    for (let ver = 3; ver <= 34; ver += 1) {
      await supervisor.syncDocument({
        ...docScope,
        syncKind: 'change',
        version: ver,
        contentChanges: [{ text: `export const v = ${ver};` }]
      })
    }
    const resetOpen = await supervisor.syncDocument({
      ...docScope,
      syncKind: 'open',
      version: 1,
      text: 'export const resetAfterEviction = true;'
    })
    const stampReset = resetOpen.sessionReceipts![0]!.documentStamp!
    const didOpens = server.receivedNotifications.filter((n) => n.method === 'textDocument/didOpen')
    expect(didOpens.at(-1)?.params).toMatchObject({
      textDocument: {
        uri: docScope.documentUri,
        version: 35,
        text: 'export const resetAfterEviction = true;'
      }
    })
    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: docScope.documentUri,
      version: 1,
      diagnostics: [{ range, severity: 1, message: 'stale-v1-after-lru-eviction' }]
    })
    server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: docScope.documentUri,
      version: 35,
      diagnostics: [{ range, severity: 1, message: 'fresh-reset-v35' }]
    })
    await vi.waitFor(() => expect(diags).toHaveLength(5))
    expect(diags[3]?.documentStamp).toBeUndefined()
    expect(diags[4]?.documentStamp).toBe(stampReset)

    const orderScope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/r3-order',
      filePath: '/workspace/r3-order/race.ts',
      documentUri: 'file:///workspace/r3-order/race.ts',
      languageId: 'typescript',
      clientId: 'conn-r3\0win-race'
    }
    gateNextExists = true
    const slowWaitV1 = supervisor.syncDocument({
      ...orderScope,
      syncKind: 'await',
      expectedVersion: 1,
      timeoutMs: 10_000
    })
    await vi.waitFor(() => expect(blockedExists.isPending).toBe(true))

    let waitV2Settled = false
    const fastWaitV2 = supervisor
      .syncDocument({
        ...orderScope,
        syncKind: 'await',
        expectedVersion: 2,
        timeoutMs: 10_000
      })
      .then((res) => {
        waitV2Settled = true
        return res
      })
    await Promise.resolve()
    await Promise.resolve()

    blockedExists.release('blocked exists resolver')
    await expect(slowWaitV1).resolves.toMatchObject({ awaitStatus: 'settled' })
    expect(waitV2Settled).toBe(false)

    await supervisor.syncDocument({
      ...orderScope,
      syncKind: 'open',
      version: 1,
      text: 'const race = 1;'
    })
    expect(waitV2Settled).toBe(false)
    await supervisor.syncDocument({
      ...orderScope,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const race = 2;' }]
    })
    await expect(fastWaitV2).resolves.toMatchObject({
      awaitStatus: 'settled',
      sessionReceipts: [expect.objectContaining({ synced: true, confirmedClientVersion: 2 })]
    })

    await supervisor.dispose()
  })

  it('anchors RPC lsp.syncDocument await ordering before workspace resolution while keeping unauthorized, aborted, and disconnected calls from evicting valid waiters', async () => {
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    const disconnectCallbacks = new Map<string, () => void>()
    const runtime: RuntimeLspSupervisorOwner & {
      registerOwnedSubscriptionCleanup: (
        id: string,
        cleanup: () => void,
        ownerConnectionId: string
      ) => void
    } = {
      resolveRuntimeFileTarget: () => Promise.reject(new Error('unused in custom resolveScope')),
      registerOwnedSubscriptionCleanup: (_id, cleanup, ownerConnectionId) => {
        disconnectCallbacks.set(ownerConnectionId, cleanup)
      }
    }
    setRuntimeLspSupervisor(runtime, supervisor)

    const slowV1Scope = createDeferredGate()
    const midAbortScope = createDeferredGate()
    const resolveScope = async (p: { worktree?: string; expectedVersion?: number }) => {
      if (p.worktree === '/unauthorized') {
        throw new InvalidArgumentError('Unauthorized workspace')
      }
      if (p.expectedVersion === 1 && !slowV1Scope.isPending) {
        await slowV1Scope.wait()
      }
      if (p.expectedVersion === 99) {
        await midAbortScope.wait()
      }
      return { executionHostId: 'local' as const, workspaceRoot: p.worktree ?? '/workspace/rpc' }
    }

    const docParams = {
      worktree: '/workspace/rpc',
      filePath: '/workspace/rpc/index.ts',
      documentUri: 'file:///workspace/rpc/index.ts',
      languageId: 'typescript',
      clientInstanceId: 'win-rpc'
    }
    const ctx = { connectionId: 'ws-conn-1#3', runtime }

    await executeLspSyncDocumentRpc(
      { ...docParams, syncKind: 'open', version: 1, text: 'export const v = 1;' },
      ctx,
      resolveScope
    )

    // 1. Slow older await(v1) enters RPC BEFORE fast newer await(v2), but finishes workspace resolution AFTER v2.
    const slowRpcAwaitV1 = executeLspSyncDocumentRpc(
      { ...docParams, syncKind: 'await', expectedVersion: 1, timeoutMs: 10_000 },
      ctx,
      resolveScope
    )
    await vi.waitFor(() => expect(slowV1Scope.isPending).toBe(true))

    let v2Settled = false
    const fastRpcAwaitV2 = executeLspSyncDocumentRpc(
      { ...docParams, syncKind: 'await', expectedVersion: 2, timeoutMs: 10_000 },
      ctx,
      resolveScope
    ).then((res) => {
      v2Settled = true
      return res
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(v2Settled).toBe(false)

    // 2. Pre-aborted, mid-resolution aborted, and unauthorized awaits MUST NOT evict fastRpcAwaitV2.
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      executeLspSyncDocumentRpc(
        { ...docParams, syncKind: 'await', expectedVersion: 3, timeoutMs: 10_000 },
        { ...ctx, signal: preAborted.signal },
        resolveScope
      )
    ).rejects.toThrow()

    const midAbort = new AbortController()
    const midAbortCall = executeLspSyncDocumentRpc(
      { ...docParams, syncKind: 'await', expectedVersion: 99, timeoutMs: 10_000 },
      { ...ctx, signal: midAbort.signal },
      resolveScope
    )
    await vi.waitFor(() => expect(midAbortScope.isPending).toBe(true))
    midAbort.abort()
    midAbortScope.release('mid-abort scope resolver')
    await expect(midAbortCall).rejects.toThrow()

    await expect(
      executeLspSyncDocumentRpc(
        {
          ...docParams,
          worktree: '/unauthorized',
          syncKind: 'await',
          expectedVersion: 4,
          timeoutMs: 10_000
        },
        ctx,
        resolveScope
      )
    ).rejects.toThrow('Unauthorized workspace')
    expect(v2Settled).toBe(false)

    // 3. Releasing slowRpcAwaitV1's workspace resolution now sees arrivalSeq(v1) < slotFloorSeq(v2) -> settled without evicting v2!
    slowV1Scope.release('slow v1 scope resolver')
    await expect(slowRpcAwaitV1).resolves.toMatchObject({ awaitStatus: 'settled' })
    expect(v2Settled).toBe(false)

    // 4. Delivering real change(v2) confirms fastRpcAwaitV2 with confirmedClientVersion: 2.
    await executeLspSyncDocumentRpc(
      {
        ...docParams,
        syncKind: 'change',
        version: 2,
        contentChanges: [{ text: 'export const v = 2;' }]
      },
      { connectionId: 'ws-conn-1', runtime },
      resolveScope
    )
    await expect(fastRpcAwaitV2).resolves.toMatchObject({
      awaitStatus: 'settled',
      sessionReceipts: [expect.objectContaining({ synced: true, confirmedClientVersion: 2 })]
    })

    // 5. Connection disconnect during workspace resolution aborts cleanly instead of claiming a waiter slot.
    const disconnectScope = createDeferredGate()
    const disconnectCall = executeLspSyncDocumentRpc(
      { ...docParams, syncKind: 'await', expectedVersion: 5, timeoutMs: 10_000 },
      ctx,
      async () => {
        await disconnectScope.wait()
        return { executionHostId: 'local' as const, workspaceRoot: '/workspace/rpc' }
      }
    )
    await vi.waitFor(() => expect(disconnectScope.isPending).toBe(true))
    const onDisconnect = disconnectCallbacks.get('ws-conn-1')
    if (!onDisconnect || !disconnectScope.isPending) {
      throw new Error('Expected registered disconnect cleanup and scope resolver')
    }
    onDisconnect()
    disconnectScope.release('registered disconnect cleanup and scope resolver')
    await expect(disconnectCall).rejects.toThrow()

    await disposeRuntimeLspSupervisor(runtime)
  })

  it('refuses range-only changes without own lease (ab vs xy), restores survivor on close, and commits waiter replacement only after non-empty pool resolution (r5)', async () => {
    let gateNextExists = false
    const blockedExists = createDeferredGate()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: {
        exists: async () => {
          if (gateNextExists) {
            gateNextExists = false
            await blockedExists.wait()
          }
          return false
        },
        readDirNames: async () => []
      }
    })

    // 1. Item 1 (ab vs xy): Window B holds "xy"; Window A (lost lease for "ab") sends range delta '!' at 0:2..0:2.
    const sharedScope = {
      executionHostId: 'local' as const,
      worktree: '/workspace/r5-shared',
      filePath: '/workspace/r5-shared/pair.ts',
      documentUri: 'file:///workspace/r5-shared/pair.ts',
      languageId: 'typescript'
    }
    const openB = await supervisor.syncDocument({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-B',
      syncKind: 'open',
      version: 1,
      text: 'xy'
    })
    expect(openB.sessionReceipts?.[0]).toMatchObject({ synced: true, confirmedClientVersion: 1 })
    const server = harness.instances[0]
    if (!server) {
      throw new Error('Expected spawned TypeScript server')
    }
    const notifCountBeforeOrphanRange = server.receivedNotifications.length

    const orphanRangeA = await supervisor.syncDocument({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-A',
      syncKind: 'change',
      version: 2,
      contentChanges: [
        { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 2 } }, text: '!' }
      ]
    })
    expect(orphanRangeA.syncedSessions).toEqual([])
    expect(orphanRangeA.sessionReceipts?.[0]).toMatchObject({ synced: false })
    expect(orphanRangeA.sessionReceipts?.[0]?.confirmedClientVersion).toBeUndefined()
    expect(server.receivedNotifications).toHaveLength(notifCountBeforeOrphanRange)

    // Window B's "xy" lease remains confirmed and unpolluted.
    const checkB = await supervisor.awaitDocumentSync({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-B',
      syncKind: 'await',
      expectedVersion: 1,
      timeoutMs: 200
    })
    expect(checkB.sessionReceipts?.[0]).toMatchObject({ synced: true, confirmedClientVersion: 1 })

    // Window A rebuilds its lease with full text ("ab!"), edits incrementally ("ab!?"), then closes -> restores B's "xy".
    await supervisor.syncDocument({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-A',
      syncKind: 'open',
      version: 1,
      text: 'ab!'
    })
    const rebuiltA = await supervisor.syncDocument({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-A',
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'ab!' }]
    })
    expect(rebuiltA.sessionReceipts?.[0]).toMatchObject({ synced: true, confirmedClientVersion: 2 })
    expect(server.receivedNotifications.some((n) => n.method === 'textDocument/didClose')).toBe(
      false
    )

    const normalDeltaA = await supervisor.syncDocument({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-A',
      syncKind: 'change',
      version: 3,
      contentChanges: [
        { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, text: '?' }
      ]
    })
    expect(normalDeltaA.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 3
    })
    expect(server.receivedNotifications.at(-1)).toMatchObject({
      method: 'textDocument/didChange',
      params: {
        contentChanges: [
          { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } }, text: '?' }
        ]
      }
    })

    await supervisor.syncDocument({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-A',
      syncKind: 'close'
    })
    expect(server.receivedNotifications.at(-1)).toMatchObject({
      method: 'textDocument/didChange',
      params: { contentChanges: [{ text: 'xy' }] }
    })
    const restoredB = await supervisor.awaitDocumentSync({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-B',
      syncKind: 'await',
      expectedVersion: 1,
      timeoutMs: 200
    })
    expect(restoredB.sessionReceipts?.[0]).toMatchObject({
      synced: true,
      confirmedClientVersion: 1
    })

    // 2. Item 3: Later same-slot await cancelled or resolving to empty sessions MUST NOT evict active valid v2 waiter.
    let validV2Settled = false
    const validAwaitV2 = supervisor
      .awaitDocumentSync({
        ...sharedScope,
        clientId: 'ws-conn-1\0win-B',
        syncKind: 'await',
        expectedVersion: 2,
        timeoutMs: 10_000
      })
      .then((res) => {
        validV2Settled = true
        return res
      })
    await Promise.resolve()
    await Promise.resolve()
    expect(validV2Settled).toBe(false)

    // 2a. Cancelled during pool.resolveSessions (via probeFs on an uncached sub-worktree sharing same clientId+URI slot).
    gateNextExists = true
    const cancelMidResolve = new AbortController()
    const cancelledAwait = supervisor.awaitDocumentSync({
      executionHostId: 'local',
      worktree: '/workspace/r5-uncached',
      filePath: '/workspace/r5-uncached/pair.ts',
      documentUri: sharedScope.documentUri,
      languageId: 'typescript',
      clientId: 'ws-conn-1\0win-B',
      syncKind: 'await',
      expectedVersion: 3,
      timeoutMs: 10_000,
      signal: cancelMidResolve.signal
    })
    await vi.waitFor(() => expect(blockedExists.isPending).toBe(true))
    cancelMidResolve.abort()
    blockedExists.release('blocked exists resolver')
    await expect(cancelledAwait).rejects.toThrow()
    expect(validV2Settled).toBe(false)

    // 2b. Empty session resolution (no_sessions) on the exact same (clientId, documentUri, serverId=*) slot.
    const emptySessionsAwait = await supervisor.awaitDocumentSync({
      ...sharedScope,
      languageId: 'markdown',
      clientId: 'ws-conn-1\0win-B',
      syncKind: 'await',
      expectedVersion: 4,
      timeoutMs: 10_000
    })
    expect(emptySessionsAwait.awaitStatus).toBe('no_sessions')
    expect(validV2Settled).toBe(false)

    // Delivering real v2 edit for win-B confirms validAwaitV2 with confirmedClientVersion: 2!
    await supervisor.syncDocument({
      ...sharedScope,
      clientId: 'ws-conn-1\0win-B',
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'xyz' }]
    })
    await expect(validAwaitV2).resolves.toMatchObject({
      awaitStatus: 'settled',
      sessionReceipts: [expect.objectContaining({ synced: true, confirmedClientVersion: 2 })]
    })

    await supervisor.dispose()
  })
})
