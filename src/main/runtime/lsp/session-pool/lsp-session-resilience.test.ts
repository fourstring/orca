import { afterEach, describe, expect, it, vi } from 'vitest'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import {
  disposeRuntimeLspSupervisor,
  getRuntimeLspSupervisor,
  setRuntimeLspSupervisor,
  type RuntimeLspSupervisorOwner
} from '../runtime-lsp-supervisor-registry'
import { LspSessionSupervisor } from './lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from './lsp-session-test-harness'

const NOOP_PROBE_FS = { exists: async () => false, readDirNames: async () => [] }

describe('LspSessionSupervisor resilience & shutdown races', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('emits zero unhandledRejection events when spawn or initialize fails', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const failSpawnHarness = createInMemoryLspHarness({
        beforeSpawn: () => {
          throw new Error('binary vtsls not found on PATH')
        }
      })
      const supervisor = new LspSessionSupervisor({
        registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
        spawner: failSpawnHarness.spawner,
        probeFs: NOOP_PROBE_FS
      })
      await expect(
        supervisor.ensureSession({
          executionHostId: 'local',
          worktree: '/workspace/missing-bin',
          filePath: '/workspace/missing-bin/index.ts',
          languageId: 'typescript'
        })
      ).rejects.toThrow('binary vtsls not found on PATH')
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(unhandled).toEqual([])
      await supervisor.dispose()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('routes crashes during initialize through bounded exponential backoff instead of landing straight in error', async () => {
    vi.useFakeTimers()
    let fakeNow = 1_000
    let attemptCount = 0
    const harness = createInMemoryLspHarness({
      onInitialize: (instance) => {
        attemptCount += 1
        if (attemptCount <= 2) {
          instance.crash(1, `init panic #${attemptCount}`)
          return new Promise<never>(() => {})
        }
        return { capabilities: { hoverProvider: true } }
      }
    })

    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      maxCrashRestarts: 3,
      crashWindowMs: 120_000,
      restartBaseDelayMs: 100,
      now: () => fakeNow
    })

    const ensurePromise = supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/init-crash',
      filePath: '/workspace/init-crash/index.ts',
      languageId: 'typescript'
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(harness.instances).toHaveLength(1)
    expect((await supervisor.statusList({ executionHostId: 'local' })).sessions[0].state).toBe(
      'degraded'
    )

    // Attempt #1 backoff = 100ms -> spawns #2 (also crashes during initialize) -> backoff = 200ms -> spawns #3 (succeeds).
    fakeNow += 100
    await vi.advanceTimersByTimeAsync(100)
    expect(harness.instances).toHaveLength(2)

    fakeNow += 200
    await vi.advanceTimersByTimeAsync(200)
    const ensured = await ensurePromise
    expect(harness.instances).toHaveLength(3)
    expect(ensured.sessions[0].state).toBe('ready')
    expect(ensured.sessions[0].restartCount).toBe(2)

    await supervisor.dispose()
  })

  it('settles callers waiting in degraded backoff on dispose/stop, honors AbortSignal, and enforces defaultRequestTimeoutMs', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    harness.setRequestHandler((_instance, method) => {
      if (method === 'textDocument/hover') {
        return new Promise<never>(() => {})
      }
      return { ok: true }
    })

    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      restartBaseDelayMs: 5_000,
      defaultRequestTimeoutMs: 400
    })

    await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/backoff-stop',
      filePath: '/workspace/backoff-stop/a.ts',
      languageId: 'typescript'
    })

    // Default server request timeout cancels hung hover after 400ms.
    const hungHover = supervisor.request({
      executionHostId: 'local',
      worktree: '/workspace/backoff-stop',
      filePath: '/workspace/backoff-stop/a.ts',
      languageId: 'typescript',
      method: 'textDocument/hover',
      lspParams: {}
    })
    await vi.advanceTimersByTimeAsync(400)
    const hoverRes = await hungHover
    expect(hoverRes.responses[0].error?.message).toContain('timed out after 400ms')

    // Crash -> session enters 5_000ms degraded backoff window.
    harness.instances[0].crash(1, 'boom')
    await vi.advanceTimersByTimeAsync(0)
    expect((await supervisor.statusList({ executionHostId: 'local' })).sessions[0].state).toBe(
      'degraded'
    )

    // 1) Caller aborts via AbortSignal during backoff -> rejects immediately with AbortError.
    const abortCtrl = new AbortController()
    const abortedCall = supervisor.request({
      executionHostId: 'local',
      worktree: '/workspace/backoff-stop',
      filePath: '/workspace/backoff-stop/a.ts',
      languageId: 'typescript',
      method: 'textDocument/definition',
      lspParams: {},
      signal: abortCtrl.signal
    })
    abortCtrl.abort('caller cancelled')
    await expect(abortedCall).rejects.toMatchObject({ name: 'AbortError' })

    // 2) Caller awaits degraded session when supervisor.dispose() runs -> settles immediately with error instead of hanging!
    const strandedCall = supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/backoff-stop',
      filePath: '/workspace/backoff-stop/a.ts',
      languageId: 'typescript'
    })
    await supervisor.dispose()
    await expect(strandedCall).rejects.toThrow(/LSP session (stopped|pool is disposed)/)
  })

  it('spawns nothing when disposed mid-creation and tombstones runtime supervisor registry after dispose', async () => {
    let releaseTrust!: () => void
    const trustGate = new Promise<void>((resolve) => {
      releaseTrust = resolve
    })
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    supervisor.setWorkspaceTrustEvaluator(async () => {
      await trustGate
      return { trusted: true }
    })

    const creationPromise = supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/mid-dispose',
      filePath: '/workspace/mid-dispose/index.ts',
      languageId: 'typescript'
    })
    // Trigger dispose while creation is paused in async trustEvaluator, then unblock trustGate.
    const disposePromise = supervisor.dispose()
    releaseTrust()

    await expect(creationPromise).rejects.toThrow('disposed')
    await disposePromise
    expect(harness.instances).toHaveLength(0)
    expect((await supervisor.statusList({ executionHostId: 'local' })).sessions).toHaveLength(0)

    // Runtime registry tombstone refuses late get/set after disposeRuntimeLspSupervisor begins.
    const fakeRuntime: RuntimeLspSupervisorOwner = {
      resolveRuntimeFileTarget: () => Promise.reject(new Error('unused'))
    }
    const runtimeSupervisor = getRuntimeLspSupervisor(fakeRuntime, {
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    await disposeRuntimeLspSupervisor(fakeRuntime)
    expect(() => getRuntimeLspSupervisor(fakeRuntime)).toThrow('disposed')
    expect(() => setRuntimeLspSupervisor(fakeRuntime, runtimeSupervisor)).toThrow('disposed')
  })
})
