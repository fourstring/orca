import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import {
  disposeRuntimeLspSupervisor,
  getRuntimeLspSupervisor,
  peekRuntimeLspDiagnosticBackpressure
} from '../runtime-lsp-supervisor-registry'
import {
  createFakeTrustRuntimeOwner,
  makeTestRepo,
  NOOP_PROBE_FS
} from '../security/lsp-workspace-trust-test-fixtures'
import { createInMemoryLspHarness, TS_DESCRIPTOR } from '../session-pool/lsp-session-test-harness'

const RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }

describe('LspDiagnosticBackpressure reconnect snapshot & session lifecycle flush', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('flushes deferred diagnostics when stopping pooled sessions and discards stale crashed-generation queues (m2)', async () => {
    vi.useFakeTimers()
    let fakeNow = 1_000
    const { runtime } = createFakeTrustRuntimeOwner({
      getRepos: () => [makeTestRepo('r-m2', '/m2', 'pre-trust')]
    })
    const harness = createInMemoryLspHarness()
    const supervisor = getRuntimeLspSupervisor(runtime, {
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      idleShutdownMs: 80,
      restartBaseDelayMs: 500,
      now: () => fakeNow
    })
    const pushed: LspServerPushEvent[] = []
    supervisor.subscribeEvents((ev) => pushed.push(ev))
    await supervisor.ensureSession({
      worktree: '/m2',
      filePath: '/m2/a.ts',
      languageId: 'typescript'
    })
    harness.instances[0].serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: 'file:///m2/idle-flush.ts',
      diagnostics: [{ range: RANGE, message: 'flushed-on-idle-stop' }]
    })
    fakeNow += 80
    await vi.advanceTimersByTimeAsync(80)
    await vi.waitFor(() =>
      expect(
        pushed.some((e) => e.type === 'diagnostics' && e.documentUri === 'file:///m2/idle-flush.ts')
      ).toBe(true)
    )

    await supervisor.ensureSession({
      worktree: '/m2',
      filePath: '/m2/a.ts',
      languageId: 'typescript'
    })
    harness.instances[1].serverChannel.sendNotification('textDocument/publishDiagnostics', {
      uri: 'file:///m2/crashed.ts',
      diagnostics: [{ range: RANGE, message: 'discarded-on-crash' }]
    })
    harness.instances[1].crash(1)
    fakeNow += 200
    await vi.advanceTimersByTimeAsync(200)
    expect(
      pushed.some((e) => e.type === 'diagnostics' && e.documentUri === 'file:///m2/crashed.ts')
    ).toBe(false)
    await disposeRuntimeLspSupervisor(runtime)
  })

  it('replays session snapshots and retained open-doc diagnostics on reconnect without bypassing trust or backpressure', async () => {
    vi.useFakeTimers()
    let fakeNow = 5_000
    const { runtime: fakeRuntime } = createFakeTrustRuntimeOwner({
      getRepos: () => [makeTestRepo('r-rem', '/rem', 'agent-asks')]
    })
    const harness = createInMemoryLspHarness({
      onInitialize: () => ({ capabilities: { hoverProvider: true } })
    })
    const supervisor = getRuntimeLspSupervisor(fakeRuntime, {
      registry: new LspDescriptorRegistry([TS_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: NOOP_PROBE_FS,
      now: () => fakeNow
    })

    for (const name of ['open-a.ts', 'open-b.ts']) {
      await supervisor.syncDocument({
        executionHostId: 'local',
        worktree: '/rem',
        filePath: `/rem/${name}`,
        documentUri: `file:///rem/${name}`,
        languageId: 'typescript',
        syncKind: 'open',
        version: 1,
        text: 'const x = 1;'
      })
    }

    const server = harness.instances[0]
    await server.serverChannel.sendRequest('window/workDoneProgress/create', { token: 'idx' })
    server.serverChannel.sendNotification('$/progress', {
      token: 'idx',
      value: { kind: 'begin', title: 'Indexing', percentage: 60, cancellable: false }
    })
    await server.serverChannel.sendRequest('client/registerCapability', {
      registrations: [{ id: 'inlay', method: 'textDocument/inlayHint', registerOptions: true }]
    })

    const publish = (uri: string, version: number, msg?: string) =>
      server.serverChannel.sendNotification('textDocument/publishDiagnostics', {
        uri,
        version,
        diagnostics: msg ? [{ range: RANGE, severity: 1, message: msg }] : []
      })

    publish('file:///rem/open-a.ts', 1, 'Err v1')
    publish('file:///rem/open-b.ts', 1, 'Old err')
    publish('file:///rem/open-b.ts', 2)
    publish('file:///rem/unopened.ts', 1, 'Bg warn')
    fakeNow += 5
    publish('file:///rem/open-a.ts', 2, 'Coalesced v2')

    const snap0 = supervisor.getReconnectSnapshotEvents()[0]
    const sk = snap0?.type === 'sessionStatus' ? snap0.session.sessionKey : ''
    expect(
      peekRuntimeLspDiagnosticBackpressure(fakeRuntime)?.hasPendingDiagnostic(
        sk,
        'file:///rem/open-a.ts'
      )
    ).toBe(true)

    const reconnected: LspServerPushEvent[] = []
    supervisor.subscribeEvents((ev) => reconnected.push(ev), { executionHostId: 'local' })
    reconnected.push(...supervisor.getReconnectSnapshotEvents({ executionHostId: 'local' }))
    expect(reconnected).toEqual([
      expect.objectContaining({
        type: 'sessionStatus',
        session: expect.objectContaining({
          state: 'indexing',
          trustedWorkspace: false,
          capabilities: { hoverProvider: true },
          dynamicCapabilities: { 'textDocument/inlayHint': [true] },
          progress: {
            token: 'idx',
            kind: 'begin',
            title: 'Indexing',
            percentage: 60,
            cancellable: false
          }
        })
      }),
      expect.objectContaining({
        type: 'diagnostics',
        documentUri: 'file:///rem/open-b.ts',
        version: 2,
        diagnostics: []
      })
    ])

    fakeNow += 120
    await vi.advanceTimersByTimeAsync(120)
    expect(
      reconnected.some(
        (ev) =>
          ev.type === 'diagnostics' &&
          ev.documentUri === 'file:///rem/open-a.ts' &&
          ev.version === 2
      )
    ).toBe(true)
    await disposeRuntimeLspSupervisor(fakeRuntime)
  })
})
