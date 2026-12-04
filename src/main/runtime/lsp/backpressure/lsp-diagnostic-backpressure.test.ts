import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import type {
  LspHostWatcherCallbacks,
  LspHostWatcherSource,
  LspRawHostWatchEvent
} from '../file-watching/lsp-host-watcher-source'
import {
  LspWatchedFileCoalescer,
  type CoalescedWatchedFileChange
} from '../file-watching/lsp-watched-file-coalescer'
import { LSP_FILE_CHANGE_TYPE } from '../file-watching/lsp-watched-file-matcher'
import { LspWatchedFilesBridge } from '../file-watching/lsp-watched-files-bridge'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { NOOP_PROBE_FS } from '../security/lsp-workspace-trust-test-fixtures'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from '../session-pool/lsp-session-test-harness'
import {
  LspDiagnosticBackpressureController,
  LspWorkspaceBurstDetector,
  type LspDiagnosticsPushEvent
} from './lsp-diagnostic-backpressure'

const RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }

const makeDiag = (uri: string, msg: string, version?: number) => ({
  type: 'diagnostics' as const,
  sessionKey: 's1',
  serverId: 'vtsls',
  filePath: uri.replace('file://', ''),
  documentUri: uri,
  ...(version !== undefined ? { version } : {}),
  diagnostics: msg ? [{ range: RANGE, message: msg }] : []
})

describe('LspDiagnosticBackpressureController & watched-file burst throttling', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('widens watched-file window under agent bursts, chunks batches, and drains >2,048 paths with zero drops (B6)', async () => {
    vi.useFakeTimers()
    let fakeNow = 10_000
    const descriptor: LspServerDescriptor = { ...TS_DESCRIPTOR, watchedFileGlobs: ['**/*.ts'] }
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([descriptor]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      now: () => fakeNow
    })
    let emitWatch!: (events: readonly LspRawHostWatchEvent[]) => void
    const watcherSource: LspHostWatcherSource = {
      async watchRoot(_root, cb: LspHostWatcherCallbacks) {
        emitWatch = cb.onEvents
        return () => {}
      }
    }
    const burstDetector = new LspWorkspaceBurstDetector({
      burstThresholdEvents: 10,
      heavyBurstThresholdEvents: 30,
      baseWindowMs: 50,
      moderateBurstWindowMs: 350,
      maxBurstWindowMs: 500,
      burstCooldownMs: 1_500,
      now: () => fakeNow
    })
    const bridge = new LspWatchedFilesBridge(supervisor, {
      watcherSource,
      coalesceWindowMs: 50,
      maxBatchSize: 15,
      burstDetector,
      now: () => fakeNow
    })

    await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/repo',
      filePath: '/repo/a.ts',
      languageId: 'typescript'
    })
    const server = harness.instances[0]
    const watched = () =>
      server.receivedNotifications.filter((n) => n.method === 'workspace/didChangeWatchedFiles')

    emitWatch([{ kind: 'update', absolutePath: '/repo/edit.ts' }])
    fakeNow += 50
    await vi.advanceTimersByTimeAsync(50)
    expect(watched()).toHaveLength(1)

    const storm: LspRawHostWatchEvent[] = [
      { kind: 'create', absolutePath: '/repo/tmp.ts' },
      { kind: 'delete', absolutePath: '/repo/tmp.ts' }
    ]
    for (let i = 0; i < 32; i += 1) {
      storm.push({ kind: 'update', absolutePath: `/repo/f_${i}.ts` })
      storm.push({ kind: 'update', absolutePath: `/repo/f_${i}.ts` })
    }
    emitWatch(storm)
    fakeNow += 200
    await vi.advanceTimersByTimeAsync(200)
    expect(watched()).toHaveLength(1)

    fakeNow += 300
    await vi.advanceTimersByTimeAsync(300)
    await vi.waitFor(() => expect(watched()).toHaveLength(2))
    const firstParams = watched()[1].params
    expect(isPlainObjectRecord(firstParams) ? firstParams.changes : []).toHaveLength(15)

    fakeNow += 1_000
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(watched()).toHaveLength(4))

    fakeNow += 3_000
    emitWatch([{ kind: 'update', absolutePath: '/repo/post-cooldown.ts' }])
    fakeNow += 50
    await vi.advanceTimersByTimeAsync(50)
    await vi.waitFor(() => expect(watched()).toHaveLength(5))

    await bridge.dispose()
    await supervisor.dispose()

    let burstClock = 20_000
    const deliveredPaths = new Set<string>()
    const coalescer = new LspWatchedFileCoalescer({
      windowMs: 50,
      maxBatchSize: 128,
      maxPendingPaths: 2_048,
      now: () => burstClock,
      onFlush: (chunk: readonly CoalescedWatchedFileChange[]) => {
        for (const item of chunk) {
          deliveredPaths.add(item.filePath)
        }
      }
    })
    coalescer.enqueue(
      Array.from({ length: 2_500 }, (_, i) => ({
        filePath: `/repo/src/gen_${i}.ts`,
        type: LSP_FILE_CHANGE_TYPE.Changed
      }))
    )
    expect(deliveredPaths.size).toBeGreaterThan(0)
    burstClock += 750
    await vi.advanceTimersByTimeAsync(750)
    expect(deliveredPaths.size).toBe(2_500)
    coalescer.dispose()
  })

  it('keeps active open buffers responsive and flushes 300 distinct background URIs with zero drops (B5)', async () => {
    vi.useFakeTimers()
    let fakeNow = 1_000
    const openUris = new Set(['file:///repo/open.ts'])
    const deferred: LspDiagnosticsPushEvent[] = []
    const controller = new LspDiagnosticBackpressureController({
      isDocumentOpen: (_sk, uri) => openUris.has(uri),
      emitDeferredEvent: (_sk, ev) => deferred.push(ev),
      activeOpenThrottleMs: 40,
      backgroundWindowMs: 120,
      maxQueuedPerSession: 4,
      now: () => fakeNow
    })

    expect(controller.transform(makeDiag('file:///repo/open.ts', 'v1', 1))).not.toBeNull()
    fakeNow += 10
    expect(controller.transform(makeDiag('file:///repo/open.ts', 'v2-old', 2))).toBeNull()
    expect(controller.transform(makeDiag('file:///repo/open.ts', 'v3-latest', 3))).toBeNull()
    expect(controller.transform(makeDiag('file:///repo/open.ts', 'stale', 2))).toBeNull()

    fakeNow += 30
    await vi.advanceTimersByTimeAsync(30)
    expect(deferred).toEqual([
      expect.objectContaining({
        documentUri: 'file:///repo/open.ts',
        version: 3,
        diagnostics: [{ range: RANGE, message: 'v3-latest' }]
      })
    ])

    deferred.length = 0
    for (let i = 0; i < 300; i += 1) {
      expect(controller.transform(makeDiag(`file:///repo/bg_${i}.ts`, `bg-${i}`, 1))).toBeNull()
    }
    expect(controller.transform(makeDiag('file:///repo/bg_299.ts', '', 2))).toMatchObject({
      documentUri: 'file:///repo/bg_299.ts',
      diagnostics: []
    })
    controller.flushDocument('s1', 'file:///repo/bg_298.ts')
    controller.dispose()
    expect(new Set(deferred.map((e) => e.documentUri)).size).toBe(299)
    expect(controller.stats.pendingSessions).toBe(0)
  })
})
