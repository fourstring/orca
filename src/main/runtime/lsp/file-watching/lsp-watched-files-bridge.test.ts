import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import {
  createInMemoryLspHarness,
  TS_DESCRIPTOR,
  type FakeServerInstance
} from '../session-pool/lsp-session-test-harness'
import type {
  LspHostWatcherCallbacks,
  LspHostWatcherSource,
  LspRawHostWatchEvent
} from './lsp-host-watcher-source'
import { LspWatchedFilesBridge } from './lsp-watched-files-bridge'

const NOOP_PROBE_FS = { exists: async () => false, readDirNames: async () => [] }

function watchedNotifications(server: FakeServerInstance) {
  return server.receivedNotifications.filter((n) => n.method === 'workspace/didChangeWatchedFiles')
}

function registerWatchedFiles(
  server: FakeServerInstance,
  id: string,
  watchers: readonly Record<string, unknown>[]
) {
  return server.serverChannel.sendRequest('client/registerCapability', {
    registrations: [
      { id, method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers } }
    ]
  })
}

function createFakeHostWatcherSource(options?: {
  coveredRoots?: ReadonlySet<string>
  deferRoot?: string
}) {
  const activeCallbacks = new Map<string, LspHostWatcherCallbacks>()
  const acquiredRoots: string[] = []
  const releasedRoots: string[] = []
  const abortedSignals: string[] = []
  let passiveListener:
    | ((rootPath: string, events: readonly LspRawHostWatchEvent[]) => void)
    | null = null
  let passiveUnsubscribed = false
  let resolveDeferredWatch: (() => void) | null = null

  const source: LspHostWatcherSource = {
    observePassiveEvents(onEvents) {
      passiveListener = onEvents
      return () => {
        passiveListener = null
        passiveUnsubscribed = true
      }
    },
    isCoveredByExistingWatcher: (rootPath) => options?.coveredRoots?.has(rootPath) ?? false,
    async watchRoot(rootPath, callbacks, signal) {
      acquiredRoots.push(rootPath)
      signal?.addEventListener('abort', () => abortedSignals.push(rootPath), { once: true })
      if (options?.deferRoot === rootPath) {
        await new Promise<void>((resolve) => {
          resolveDeferredWatch = resolve
        })
      }
      activeCallbacks.set(rootPath, callbacks)
      return () => {
        activeCallbacks.delete(rootPath)
        releasedRoots.push(rootPath)
      }
    }
  }

  return {
    source,
    acquiredRoots,
    releasedRoots,
    abortedSignals,
    isPassiveUnsubscribed: () => passiveUnsubscribed,
    emitForRoot: (rootPath: string, events: readonly LspRawHostWatchEvent[]) =>
      activeCallbacks.get(rootPath)?.onEvents(events),
    emitPassive: (rootPath: string, events: readonly LspRawHostWatchEvent[]) =>
      passiveListener?.(rootPath, events),
    finishDeferredWatch: () => resolveDeferredWatch?.()
  }
}

describe('LspWatchedFilesBridge', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('filters by WatchKind bitmask, { baseUri, pattern }, static globs, and ignores shadow/.git internal paths', async () => {
    vi.useFakeTimers()
    const descriptor: LspServerDescriptor = {
      ...TS_DESCRIPTOR,
      watchedFileGlobs: ['**/tsconfig.json']
    }
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([descriptor]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    const fakeWatcher = createFakeHostWatcherSource()
    const bridge = new LspWatchedFilesBridge(supervisor, {
      watcherSource: fakeWatcher.source,
      coalesceWindowMs: 50
    })

    await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/proj',
      filePath: '/workspace/proj/src/index.ts',
      languageId: 'typescript'
    })
    expect(fakeWatcher.acquiredRoots).toEqual(['/workspace/proj'])

    const server = harness.instances[0]
    await registerWatchedFiles(server, 'watch-dyn', [
      { globPattern: '**/*.ts', kind: 5 },
      { globPattern: { baseUri: 'file:///workspace/shared-pkg', pattern: '*.json' }, kind: 2 }
    ])
    expect(fakeWatcher.acquiredRoots).toEqual(['/workspace/proj', '/workspace/shared-pkg'])

    fakeWatcher.emitForRoot('/workspace/proj', [
      { kind: 'create', absolutePath: '/workspace/proj/src/new.ts' },
      { kind: 'update', absolutePath: '/workspace/proj/src/edited.ts' },
      { kind: 'delete', absolutePath: '/workspace/proj/src/gone.ts' },
      { kind: 'update', absolutePath: '/workspace/proj/tsconfig.json' },
      { kind: 'create', absolutePath: '/workspace/proj/src/.__orca_lsp_rev_deadbeef__.ts' },
      { kind: 'create', absolutePath: '/workspace/proj/.git/objects/ab/cdef1234' },
      { kind: 'create', absolutePath: '/workspace/proj/.git/index.lock' },
      { kind: 'overflow', absolutePath: '/workspace/proj' }
    ])
    fakeWatcher.emitForRoot('/workspace/shared-pkg', [
      { kind: 'update', absolutePath: '/workspace/shared-pkg/package.json' },
      { kind: 'create', absolutePath: '/workspace/shared-pkg/created.json' },
      { kind: 'update', absolutePath: '/workspace/shared-pkg/nested/deep.json' }
    ])

    await vi.advanceTimersByTimeAsync(50)
    const delivered = watchedNotifications(server)
    expect(delivered).toHaveLength(1)
    expect(delivered[0].params).toEqual({
      changes: [
        { uri: 'file:///workspace/proj/src/new.ts', type: 1 },
        { uri: 'file:///workspace/proj/src/gone.ts', type: 3 },
        { uri: 'file:///workspace/proj/tsconfig.json', type: 2 },
        { uri: 'file:///workspace/shared-pkg/package.json', type: 2 }
      ]
    })

    await supervisor.dispose()
    expect(bridge.activeWatchedRoots).toEqual([])
  })

  it('coalesces burst events within a single-shot 50ms window (Created+Changed->Created, Created+Deleted->dropped)', async () => {
    vi.useFakeTimers()
    const descriptor: LspServerDescriptor = { ...TS_DESCRIPTOR, watchedFileGlobs: ['**/*.ts'] }
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([descriptor]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS
    })
    const fakeWatcher = createFakeHostWatcherSource()
    new LspWatchedFilesBridge(supervisor, {
      watcherSource: fakeWatcher.source,
      coalesceWindowMs: 50
    })

    await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: '/workspace/burst',
      filePath: '/workspace/burst/index.ts',
      languageId: 'typescript'
    })
    const server = harness.instances[0]

    fakeWatcher.emitForRoot('/workspace/burst', [
      { kind: 'create', absolutePath: '/workspace/burst/a.ts' },
      { kind: 'update', absolutePath: '/workspace/burst/a.ts' },
      { kind: 'create', absolutePath: '/workspace/burst/ephemeral.ts' },
      { kind: 'delete', absolutePath: '/workspace/burst/ephemeral.ts' },
      { kind: 'delete', absolutePath: '/workspace/burst/replaced.ts' },
      { kind: 'create', absolutePath: '/workspace/burst/replaced.ts' },
      { kind: 'update', absolutePath: '/workspace/burst/dup.ts' },
      { kind: 'update', absolutePath: '/workspace/burst/dup.ts' },
      {
        kind: 'rename',
        oldAbsolutePath: '/workspace/burst/old.ts',
        absolutePath: '/workspace/burst/new.ts'
      }
    ])

    await vi.advanceTimersByTimeAsync(49)
    expect(watchedNotifications(server)).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    const burstDelivered = watchedNotifications(server)
    expect(burstDelivered).toHaveLength(1)
    expect(burstDelivered[0].params).toEqual({
      changes: [
        { uri: 'file:///workspace/burst/a.ts', type: 1 },
        { uri: 'file:///workspace/burst/replaced.ts', type: 2 },
        { uri: 'file:///workspace/burst/dup.ts', type: 2 },
        { uri: 'file:///workspace/burst/old.ts', type: 3 },
        { uri: 'file:///workspace/burst/new.ts', type: 1 }
      ]
    })

    fakeWatcher.emitForRoot('/workspace/burst', [
      { kind: 'create', absolutePath: '/workspace/burst/tmp.ts' },
      { kind: 'delete', absolutePath: '/workspace/burst/tmp.ts' }
    ])
    await vi.advanceTimersByTimeAsync(50)
    expect(watchedNotifications(server)).toHaveLength(1)

    await supervisor.dispose()
  })

  it('tracks dynamic register/unregister, reuses covered UI watchers, and tears down leases and timers on stop/dispose', async () => {
    vi.useFakeTimers()
    const harness = createInMemoryLspHarness()
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      idleShutdownMs: 2_000
    })
    const fakeWatcher = createFakeHostWatcherSource({
      coveredRoots: new Set(['/workspace/ui-watched']),
      deferRoot: '/workspace/pending-watch'
    })
    const bridge = new LspWatchedFilesBridge(supervisor, {
      watcherSource: fakeWatcher.source,
      coalesceWindowMs: 50
    })

    const ensureTs = (sup: LspSessionSupervisor, root: string, file: string) =>
      sup.ensureSession({
        executionHostId: 'local',
        worktree: root,
        filePath: `${root}/${file}`,
        languageId: 'typescript'
      })

    await ensureTs(supervisor, '/workspace/ui-watched', 'app.ts')
    const uiServer = harness.instances[0]
    await registerWatchedFiles(uiServer, 'watch-ui', [{ globPattern: '**/*.ts' }])
    expect(fakeWatcher.acquiredRoots).toEqual([])

    fakeWatcher.emitPassive('/workspace/ui-watched', [
      { kind: 'update', absolutePath: '/workspace/ui-watched/app.ts' }
    ])
    await vi.advanceTimersByTimeAsync(50)
    expect(watchedNotifications(uiServer)).toHaveLength(1)

    await uiServer.serverChannel.sendRequest('client/unregisterCapability', {
      unregisterations: [{ id: 'watch-ui', method: 'workspace/didChangeWatchedFiles' }]
    })
    fakeWatcher.emitPassive('/workspace/ui-watched', [
      { kind: 'update', absolutePath: '/workspace/ui-watched/app.ts' }
    ])
    await vi.advanceTimersByTimeAsync(50)
    expect(watchedNotifications(uiServer)).toHaveLength(1)

    // Session idle-shutdown releases its acquired lease immediately.
    await ensureTs(supervisor, '/workspace/idle-proj', 'a.ts')
    await registerWatchedFiles(harness.instances[1], 'watch-idle', [{ globPattern: '**/*.ts' }])
    expect(bridge.activeWatchedRoots).toEqual(['/workspace/idle-proj'])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(fakeWatcher.releasedRoots).toEqual(['/workspace/idle-proj'])
    expect(bridge.activeWatchedRoots).toEqual([])

    // Pending watch setup + queued coalesced event are aborted and released cleanly on supervisor.dispose().
    await ensureTs(supervisor, '/workspace/pending-watch', 'main.ts')
    const pendingServer = harness.instances[2]
    await registerWatchedFiles(pendingServer, 'watch-pending', [{ globPattern: '**/*.ts' }])
    bridge.ingestHostWatchEvents([
      { kind: 'update', absolutePath: '/workspace/pending-watch/main.ts' }
    ])

    const disposePromise = supervisor.dispose()
    expect(fakeWatcher.abortedSignals).toEqual(['/workspace/idle-proj', '/workspace/pending-watch'])
    fakeWatcher.finishDeferredWatch()
    await disposePromise

    await vi.advanceTimersByTimeAsync(100)
    expect(fakeWatcher.releasedRoots).toEqual(['/workspace/idle-proj', '/workspace/pending-watch'])
    expect(fakeWatcher.isPassiveUnsubscribed()).toBe(true)
    expect(bridge.activeSessionCount).toBe(0)
    expect(watchedNotifications(pendingServer)).toHaveLength(0)
  })
})
