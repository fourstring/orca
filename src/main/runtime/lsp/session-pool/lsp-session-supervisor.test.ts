import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { LspSessionSupervisor } from './lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from './lsp-session-test-harness'

const NOOP_PROBE_FS = { exists: async () => false, readDirNames: async () => [] }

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
})
