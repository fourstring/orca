import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY } from '../../../../shared/lsp/lsp-runtime-capabilities'
import { RUNTIME_CAPABILITIES } from '../../../../shared/remote-runtime/protocol/protocol-version'
import type {
  LspDiagnostic,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LspDocumentSyncArbiter } from '../../lib/editor/lsp/document-sync/lsp-document-sync-arbiter'
import {
  createFakeMonacoHarness,
  createFakeMonacoModel
} from '../../lib/editor/lsp/monaco-bridge/monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from '../../lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import { runtimeCompatibilityChecks } from '../rpc/compatibility/runtime-compatibility-cache'
import { createCompatibleRuntimeStatusResponseIfNeeded } from '../rpc/testing/runtime-compatibility-test-fixture'
import { replaceRuntimeEnvironmentRevisions } from '../rpc/environment-revisions/runtime-environment-revision'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  buildLspTargetFromPrimitives,
  buildRestartSessionScope,
  filterLspSessionsForTarget,
  selectActiveLspEditorTarget
} from '../../components/editor/lsp-status/lsp-active-editor-target'
import { buildLanguageCapabilityProfile } from '../../lib/editor/lsp/monaco-bridge/lsp-capability-matcher'
import {
  advanceRuntimeEnvironmentConnectionGeneration,
  clearRuntimeEnvironmentConnectionGenerations
} from '../../store/slices/runtime-status/runtime-status-connection-generation'
import {
  createLspRuntimeClient,
  HostRouteUnverifiableError,
  LOCAL_LSP_HOST_ROUTE,
  type LspCancellationToken,
  type LspRuntimeClient
} from './lsp-runtime-client'

type SubCallbacks = {
  onResponse: (response: unknown) => void
  onError?: (error: { code: string; message: string }) => void
  onClose?: () => void
}

const REMOTE_ROUTE: HostRoute = {
  target: { kind: 'environment', environmentId: 'env-1' },
  at: 'local'
}

function createTokenSource() {
  let cancelled = false
  const listeners = new Set<() => void>()
  return {
    token: {
      get isCancellationRequested() {
        return cancelled
      },
      onCancellationRequested: (cb: () => void) => (
        listeners.add(cb),
        { dispose: () => void listeners.delete(cb) }
      )
    } satisfies LspCancellationToken,
    cancel: () => ((cancelled = true), Array.from(listeners).forEach((cb) => cb())),
    listenerCount: () => listeners.size
  }
}

const okEnvelope = <T>(result: T) => ({
  id: 'rpc-1',
  ok: true as const,
  result,
  _meta: { runtimeId: 'rt-1' }
})

const makeSession = (sessionKey = 'local|/repo|vtsls'): LspSessionStatusSnapshot => ({
  sessionKey,
  serverId: 'vtsls',
  displayName: 'TypeScript',
  languageIds: ['typescript'],
  state: 'ready',
  projectRoot: '/repo',
  executionHostId: 'local',
  trustedWorkspace: true
})

const makeDocScope = (filePath: string, documentUri = `file://${filePath}`) => ({
  worktree: '/repo',
  filePath,
  languageId: 'typescript',
  documentUri
})

const makeDiagEvent = (diagnostics: LspDiagnostic[]) => ({
  type: 'diagnostics' as const,
  sessionKey: 'local|/repo|vtsls',
  serverId: 'vtsls',
  filePath: '/repo/a.ts',
  documentUri: 'file:///repo/a.ts',
  diagnostics
})

function stubRuntimeBridge(
  opts: {
    onCall?: (args: { method: string; params?: Record<string, unknown> }) => unknown
    onLocalSubscribe?: (cb: (resp: unknown) => void) => ReturnType<typeof vi.fn>
  } = {}
) {
  const streamCallbacks: SubCallbacks[] = []
  const streamUnsubs: ReturnType<typeof vi.fn>[] = []
  const remoteSubscribe = vi.fn(async (_args: unknown, cb: SubCallbacks) => {
    const unsub = vi.fn()
    streamCallbacks.push(cb)
    streamUnsubs.push(unsub)
    return { unsubscribe: unsub, sendBinary: vi.fn() }
  })
  const localSubscribe = vi.fn(async (_args: unknown, cb: (resp: unknown) => void) => ({
    unsubscribe: opts.onLocalSubscribe ? opts.onLocalSubscribe(cb) : vi.fn(),
    sendBinary: vi.fn()
  }))
  vi.stubGlobal('window', {
    api: {
      runtime: { call: vi.fn(), subscribe: localSubscribe },
      runtimeEnvironments: {
        call: vi.fn(
          async (args: { method: string; params?: Record<string, unknown> }) =>
            createCompatibleRuntimeStatusResponseIfNeeded(args, 'rt-1') ??
            (opts.onCall ? await opts.onCall(args) : okEnvelope({}))
        ),
        subscribe: remoteSubscribe,
        cancelSubscription: vi.fn(async () => undefined)
      }
    }
  })
  return { streamCallbacks, streamUnsubs, remoteSubscribe }
}

describe('LspRuntimeClient', () => {
  let activeClient: LspRuntimeClient | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    runtimeCompatibilityChecks.clear()
    clearRuntimeEnvironmentConnectionGenerations()
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 10 }])
  })

  afterEach(() => {
    activeClient?.dispose()
    activeClient = null
    vi.useRealTimers()
    vi.unstubAllGlobals()
    runtimeCompatibilityChecks.clear()
    clearRuntimeEnvironmentConnectionGenerations()
    replaceRuntimeEnvironmentRevisions([])
  })

  it('aborts in-flight lsp.request when CancellationToken cancels and disposes token listeners', async () => {
    const localUnsub = vi.fn()
    let resolveLocalSecond: ((resp: unknown) => void) | null = null
    let localSubCount = 0
    const { streamUnsubs, remoteSubscribe } = stubRuntimeBridge({
      onLocalSubscribe: (cb) => {
        if (++localSubCount === 2) {
          resolveLocalSecond = cb
        }
        return localUnsub
      }
    })

    activeClient = createLspRuntimeClient()
    const req = { ...makeDocScope('/repo/a.ts'), method: 'textDocument/hover', lspParams: {} }

    const preCancelled = createTokenSource()
    preCancelled.cancel()
    await expect(
      activeClient.request(REMOTE_ROUTE, req, { token: preCancelled.token })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(preCancelled.listenerCount()).toBe(0)
    expect(remoteSubscribe).toHaveBeenCalledTimes(0)

    const remoteToken = createTokenSource()
    const remotePromise = activeClient.request(REMOTE_ROUTE, req, { token: remoteToken.token })
    await vi.waitFor(() => expect(remoteSubscribe).toHaveBeenCalledTimes(1))
    expect(remoteToken.listenerCount()).toBe(1)
    remoteToken.cancel()
    await expect(remotePromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(remoteToken.listenerCount()).toBe(0)
    expect(streamUnsubs[0]).toHaveBeenCalledTimes(1)

    const localCancelToken = createTokenSource()
    const localCancel = activeClient.request(LOCAL_LSP_HOST_ROUTE, req, {
      token: localCancelToken.token
    })
    await vi.waitFor(() => expect(localSubCount).toBe(1))
    localCancelToken.cancel()
    await expect(localCancel).rejects.toMatchObject({ name: 'AbortError' })
    expect(localCancelToken.listenerCount()).toBe(0)
    expect(localUnsub).toHaveBeenCalledTimes(1)

    const resolvedToken = createTokenSource()
    const resolved = activeClient.request(LOCAL_LSP_HOST_ROUTE, req, { token: resolvedToken.token })
    await vi.waitFor(() => expect(resolveLocalSecond).not.toBeNull())
    resolveLocalSecond!(okEnvelope({ responses: [] }))
    await expect(resolved).resolves.toEqual({ responses: [] })
    expect(resolvedToken.listenerCount()).toBe(0)
  })

  it('fences out stale stream events and in-flight responses when HostIdentityFence moves', async () => {
    let resolveStatus: ((resp: unknown) => void) | null = null
    const { streamCallbacks, streamUnsubs } = stubRuntimeBridge({
      onCall: (args) =>
        args.method === 'lsp.statusList'
          ? new Promise((resolve) => {
              resolveStatus = resolve
            })
          : okEnvelope({})
    })

    activeClient = createLspRuntimeClient()
    const receivedDiagnostics: LspDiagnostic[][] = []
    activeClient.onDiagnostics((ev) => receivedDiagnostics.push(ev.diagnostics))
    await activeClient.ensureEventStream(REMOTE_ROUTE)

    const initialSession = makeSession()
    streamCallbacks[0].onResponse(okEnvelope({ type: 'sessionStatus', session: initialSession }))
    const snap1 = activeClient.getSessionsForScope({ route: REMOTE_ROUTE, filePath: '/repo/a.ts' })
    const snap2 = activeClient.getSessionsForScope({ route: REMOTE_ROUTE, filePath: '/repo/a.ts' })
    expect(snap1).toEqual([initialSession])
    expect(snap1).toBe(snap2)

    const statusPromise = activeClient.statusList(REMOTE_ROUTE, { worktree: '/repo' })
    await vi.waitFor(() => expect(resolveStatus).not.toBeNull())
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 2, pairingRevision: 20 }])

    const diagRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
    streamCallbacks[0].onResponse(
      okEnvelope(makeDiagEvent([{ range: diagRange, message: 'stale' }]))
    )
    streamCallbacks[0].onResponse(
      okEnvelope({ type: 'sessionStatus', session: makeSession('stale-session') })
    )
    expect(receivedDiagnostics).toEqual([])
    expect(activeClient.getSessionsForScope({ route: REMOTE_ROUTE })).toEqual([])
    expect(streamUnsubs[0]).toHaveBeenCalled()

    resolveStatus!(okEnvelope({ sessions: [makeSession('late-rpc')] }))
    await expect(statusPromise).rejects.toBeInstanceOf(HostRouteUnverifiableError)
    expect(activeClient.getSessionsForScope({ route: REMOTE_ROUTE })).toEqual([])
  })

  it('re-subscribes lsp.events and replays open documents after remote orcad disconnect', async () => {
    const syncCalls: unknown[] = []
    const { streamCallbacks } = stubRuntimeBridge({
      onCall: (args) => {
        if (args.method === 'lsp.syncDocument' && args.params) {
          syncCalls.push(args.params)
          return okEnvelope({ syncedSessions: ['runtime:env-1|/repo|vtsls'] })
        }
        return okEnvelope({})
      }
    })
    activeClient = createLspRuntimeClient({ initialReconnectDelayMs: 50, maxReconnectDelayMs: 200 })
    const diagnosticsUris: string[] = []
    activeClient.onDiagnostics((ev) => diagnosticsUris.push(ev.documentUri))
    await activeClient.ensureEventStream(REMOTE_ROUTE)
    let liveShadowText = 'const shadow = 1'
    const docA = makeDocScope('/repo/a.ts')
    const docB = makeDocScope('/repo/b.ts', 'file:///repo/.__orca_lsp_rev_1__.ts')
    const docClosed = makeDocScope('/repo/closed.ts')
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docA,
      syncKind: 'open',
      version: 1,
      text: 'const a = 1'
    })
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docA,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const a = 2' }]
    })
    await activeClient.syncDocument(
      REMOTE_ROUTE,
      { ...docB, syncKind: 'open', version: 1, text: liveShadowText, isShadowDocument: true },
      { getText: () => liveShadowText }
    )
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docClosed,
      syncKind: 'open',
      version: 1,
      text: 'gone'
    })
    await activeClient.syncDocument(REMOTE_ROUTE, { ...docClosed, syncKind: 'close' })
    streamCallbacks[0].onResponse(
      okEnvelope({ type: 'sessionStatus', session: makeSession('runtime:env-1|/old|vtsls') })
    )
    liveShadowText = 'const shadow = 99'
    syncCalls.length = 0
    advanceRuntimeEnvironmentConnectionGeneration('env-1')
    streamCallbacks[0].onClose?.()
    await vi.advanceTimersByTimeAsync(60)
    expect(streamCallbacks).toHaveLength(2)
    streamCallbacks[1].onResponse(okEnvelope({ type: 'sessionStatus', session: makeSession() }))
    await vi.waitFor(() => expect(syncCalls).toHaveLength(3))
    expect(activeClient.getSessionsForScope({ route: REMOTE_ROUTE })).toEqual([makeSession()])
    expect(syncCalls).toEqual([
      { ...docA, syncKind: 'open', version: 1, text: 'const a = 2' },
      { ...docA, syncKind: 'change', version: 2, contentChanges: [{ text: 'const a = 2' }] },
      { ...docB, syncKind: 'open', version: 1, text: 'const shadow = 99', isShadowDocument: true }
    ])
    streamCallbacks[1].onResponse(okEnvelope(makeDiagEvent([])))
    expect(diagnosticsUris).toEqual(['file:///repo/a.ts'])
  })

  it('matches remote orcad local-coordinate sessions without leaking them into local host scope', async () => {
    const localSession = makeSession('local|/local-repo|vtsls')
    const remoteSession = makeSession('local|/repo|vtsls')
    const { streamCallbacks } = stubRuntimeBridge()
    activeClient = createLspRuntimeClient()
    await activeClient.ensureEventStream(REMOTE_ROUTE)
    streamCallbacks[0].onResponse(okEnvelope({ type: 'sessionStatus', session: remoteSession }))
    vi.mocked(window.api.runtime.call).mockResolvedValueOnce(
      okEnvelope({ sessions: [localSession] })
    )
    await activeClient.statusList(LOCAL_LSP_HOST_ROUTE)

    const primitives = selectActiveLspEditorTarget(
      {
        activeTabType: 'editor',
        activeFileId: 'wt-remote::a.ts',
        openFiles: [
          {
            id: 'wt-remote::a.ts',
            filePath: '/repo/a.ts',
            relativePath: 'a.ts',
            worktreeId: 'repo-1::/repo',
            runtimeEnvironmentId: 'env-1',
            language: 'typescript',
            isDirty: false,
            mode: 'edit'
          }
        ]
      },
      true
    )
    const target = primitives ? buildLspTargetFromPrimitives(primitives) : null
    expect(target?.route).toEqual(REMOTE_ROUTE)
    expect(
      filterLspSessionsForTarget(activeClient.getSessionsForScope(target?.scope), target)
    ).toEqual([remoteSession])
    expect(activeClient.getSessionsForScope({ executionHostId: 'runtime:env-1' })).toEqual([
      remoteSession
    ])
    expect(activeClient.getSessionsForScope({ executionHostId: 'local' })).toEqual([localSession])
    expect(
      activeClient.getSessionsForScope({ route: REMOTE_ROUTE, languageId: 'TypeScript' })
    ).toEqual([remoteSession])
    const taploSession = {
      ...makeSession('local|/repo|taplo'),
      serverId: 'taplo',
      languageIds: ['toml'],
      fileExtensions: ['.toml']
    }
    streamCallbacks[0].onResponse(okEnvelope({ type: 'sessionStatus', session: taploSession }))
    expect(
      activeClient.getSessionsForScope({
        route: REMOTE_ROUTE,
        filePath: '/repo/Cargo.toml',
        languageId: 'ini'
      })
    ).toEqual([taploSession])

    const extPrimitives = selectActiveLspEditorTarget({
      activeTabType: 'editor',
      activeFileId: 'ext::lib.d.ts',
      openFiles: [
        {
          id: 'ext::lib.d.ts',
          filePath: '/usr/lib/node_modules/typescript/lib/lib.d.ts',
          relativePath: '/usr/lib/node_modules/typescript/lib/lib.d.ts',
          worktreeId: 'repo-1::/repo',
          runtimeEnvironmentId: 'env-1',
          language: 'typescript',
          isDirty: false,
          mode: 'edit',
          readOnly: true,
          lspExternalDefinitionToken: 'allow-1'
        }
      ]
    })
    const extTarget = extPrimitives ? buildLspTargetFromPrimitives(extPrimitives) : null
    expect(
      filterLspSessionsForTarget(activeClient.getSessionsForScope(extTarget?.scope), extTarget)
    ).toEqual([remoteSession])

    const extTomlPrimitives = selectActiveLspEditorTarget({
      activeTabType: 'editor',
      activeFileId: 'ext::Cargo.toml',
      openFiles: [
        {
          id: 'ext::Cargo.toml',
          filePath: '/home/dev/.cargo/registry/src/pkg/Cargo.toml',
          relativePath: '/home/dev/.cargo/registry/src/pkg/Cargo.toml',
          worktreeId: 'repo-1::/repo',
          runtimeEnvironmentId: 'env-1',
          language: 'ini',
          isDirty: false,
          mode: 'edit',
          readOnly: true,
          lspExternalDefinitionToken: 'allow-2'
        }
      ]
    })
    const extTomlTarget = extTomlPrimitives ? buildLspTargetFromPrimitives(extTomlPrimitives) : null
    expect(
      filterLspSessionsForTarget(
        activeClient.getSessionsForScope(extTomlTarget?.scope),
        extTomlTarget
      )
    ).toEqual([taploSession])

    const multiExtProfile = buildLanguageCapabilityProfile(
      [
        { ...taploSession, capabilities: { hoverProvider: true } },
        {
          ...makeSession('local|/repo|nginx-ls'),
          serverId: 'nginx-ls',
          languageIds: ['nginx'],
          fileExtensions: ['.conf'],
          capabilities: { definitionProvider: true }
        }
      ],
      'ini',
      new Set(['/repo/Cargo.toml', '/repo/nginx.conf'])
    )
    expect(multiExtProfile.hover).toBe(true)
    expect(multiExtProfile.definition).toBe(true)
    expect(buildRestartSessionScope('repo-1::/repo', '/repo')).toEqual({
      worktree: 'id:repo-1::/repo'
    })
    expect(buildRestartSessionScope('__orca_floating_terminal__', '/home/dev')).toEqual({
      worktree: 'id:__orca_floating_terminal__'
    })
    expect(buildRestartSessionScope('github-pr:repo-1:42', '/repo/packages/web')).toEqual({
      folderPath: '/repo/packages/web'
    })
  })

  it('suppresses stale delayed LSP saves on 0.6.0/unknown runtimes while sending savedVersion on 0.7.0 runtimes (#07)', async () => {
    expect(RUNTIME_CAPABILITIES).toContain(LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY)

    const syncCalls: unknown[] = []
    let advertisedCapabilities: string[] = []
    let failStatusProbe = false
    stubRuntimeBridge({
      onCall: (args) => {
        if (args.method === 'lsp.syncDocument' && args.params) {
          syncCalls.push(args.params)
          return okEnvelope({ syncedSessions: ['local|/repo|vtsls'] })
        }
        return okEnvelope({})
      }
    })
    vi.mocked(window.api.runtimeEnvironments.call).mockImplementation(async (args) => {
      if (args.method === 'status.get') {
        if (failStatusProbe) {
          throw new Error('offline')
        }
        return {
          id: 'status',
          ok: true as const,
          result: {
            runtimeId: 'rt-1',
            rendererGraphEpoch: 0,
            graphStatus: 'ready',
            authoritativeWindowId: null,
            liveTabCount: 0,
            liveLeafCount: 0,
            runtimeProtocolVersion: 3,
            minCompatibleRuntimeClientVersion: 2,
            capabilities: advertisedCapabilities
          },
          _meta: { runtimeId: 'rt-1' }
        }
      }
      if (args.method === 'lsp.syncDocument' && args.params && typeof args.params === 'object') {
        syncCalls.push(args.params)
        return okEnvelope({ syncedSessions: ['local|/repo|vtsls'] })
      }
      return okEnvelope({})
    })

    activeClient = createLspRuntimeClient()
    const doc = makeDocScope('/repo/a.ts')

    // 1. 0.6.0 remote orcad (no lsp.staleSaveVersion.v1): stale delayed save MUST be suppressed.
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...doc,
      syncKind: 'open',
      version: 1,
      text: 'A'
    })
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...doc,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'B' }]
    })
    syncCalls.length = 0
    const suppressedResult = await activeClient.syncDocument(REMOTE_ROUTE, {
      ...doc,
      syncKind: 'save',
      version: 1,
      savedVersion: 1,
      text: 'A'
    })
    expect(suppressedResult).toEqual({ syncedSessions: [] })
    expect(syncCalls).toEqual([])
    expect(activeClient.getTrackedOpenDocuments(REMOTE_ROUTE)).toEqual([
      expect.objectContaining({ documentUri: doc.documentUri, version: 2, text: 'B', dirty: true })
    ])

    // 2. Unknown / failed capability probe also fails closed and suppresses stale saves.
    runtimeCompatibilityChecks.clear()
    failStatusProbe = true
    const unknownResult = await activeClient.syncDocument(REMOTE_ROUTE, {
      ...doc,
      syncKind: 'save',
      version: 1,
      savedVersion: 1,
      text: 'A'
    })
    expect(unknownResult).toEqual({ syncedSessions: [] })
    expect(syncCalls).toEqual([])

    // 3. 0.7.0 remote orcad advertising lsp.staleSaveVersion.v1 receives savedVersion intact.
    runtimeCompatibilityChecks.clear()
    failStatusProbe = false
    advertisedCapabilities = [LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY]
    const sentResult = await activeClient.syncDocument(REMOTE_ROUTE, {
      ...doc,
      syncKind: 'save',
      version: 1,
      savedVersion: 1,
      text: 'A'
    })
    expect(sentResult).toEqual({ syncedSessions: ['local|/repo|vtsls'] })
    expect(syncCalls).toEqual([
      expect.objectContaining({
        ...doc,
        syncKind: 'save',
        version: 1,
        savedVersion: 1,
        text: 'A'
      })
    ])
  })

  it('preserves live version/text across stale saves so reconnect replays B@v2 and accepts v2 diagnostics immediately (N03)', async () => {
    const syncCalls: unknown[] = []
    const { streamCallbacks } = stubRuntimeBridge({
      onCall: (args) => {
        if (args.method === 'lsp.syncDocument' && args.params) {
          syncCalls.push(args.params)
          return okEnvelope({ syncedSessions: ['local|/repo|vtsls'] })
        }
        if (args.method === 'lsp.ensureSession') {
          return okEnvelope({ sessions: [makeSession()] })
        }
        return okEnvelope({})
      }
    })
    activeClient = createLspRuntimeClient({ initialReconnectDelayMs: 50, maxReconnectDelayMs: 200 })
    const harness = createFakeMonacoHarness()
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: activeClient
    })
    const arbiter = new LspDocumentSyncArbiter(registry)

    const model = createFakeMonacoModel('file:///repo/a.ts', 'typescript', 'const a = 1;\n', 1)
    harness.models.set(model.uri.toString(), model)
    const attach = arbiter.attachModeAModel({
      model,
      context: {
        route: REMOTE_ROUTE,
        worktree: '/repo',
        filePath: '/repo/a.ts',
        languageId: 'typescript',
        documentUri: 'file:///repo/a.ts'
      }
    })
    await vi.waitFor(() => expect(syncCalls).toHaveLength(1))

    // Edit A@v1 -> B@v2, then deliver delayed stale save A@v1.
    const snapshotV1 = attach.captureSaveSnapshot()!
    model.emitEdit(
      'const a = 2;\n',
      { startLineNumber: 1, startColumn: 11, endLineNumber: 1, endColumn: 12 },
      '2',
      1
    )
    await vi.waitFor(() => expect(syncCalls).toHaveLength(2))
    attach.notifySave(snapshotV1.text, { isAsyncSnapshot: true, savedVersion: snapshotV1.version })
    await vi.waitFor(() => expect(syncCalls).toHaveLength(3))
    expect(syncCalls[2]).toMatchObject({
      syncKind: 'save',
      version: 1,
      savedVersion: 1,
      text: 'const a = 1;\n'
    })

    // Reconnect MUST replay B@v2 as open(v1) + full change(v2) so server leases stay dirty at v2!
    syncCalls.length = 0
    advanceRuntimeEnvironmentConnectionGeneration('env-1')
    streamCallbacks[0].onClose?.()
    await vi.advanceTimersByTimeAsync(60)
    await vi.waitFor(() => expect(syncCalls).toHaveLength(2))
    expect(syncCalls).toEqual([
      expect.objectContaining({
        syncKind: 'open',
        version: 1,
        text: 'const a = 2;\n'
      }),
      expect.objectContaining({
        syncKind: 'change',
        version: 2,
        contentChanges: [{ text: 'const a = 2;\n' }]
      })
    ])

    // Versioned push diagnostics at v2 must be applied immediately without another edit.
    streamCallbacks[1].onResponse(
      okEnvelope({
        ...makeDiagEvent([
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            severity: 1,
            message: 'v2-after-reconnect'
          }
        ]),
        version: 2
      })
    )
    expect(harness.markers.get(model.uri.toString())?.get('lsp:vtsls')?.[0]?.message).toBe(
      'v2-after-reconnect'
    )

    attach.dispose()
    registry.dispose()
  })

  it('re-verifies tracked entry before dirty replay change step when saved or closed mid-replay (N03)', async () => {
    const syncCalls: Record<string, unknown>[] = []
    let releaseFirstReplayOpen: (() => void) | null = null
    let holdNextOpen = false
    const { streamCallbacks } = stubRuntimeBridge({
      onCall: async (args) => {
        if (args.method === 'lsp.syncDocument' && args.params) {
          syncCalls.push(args.params)
          if (holdNextOpen && args.params.syncKind === 'open') {
            holdNextOpen = false
            await new Promise<void>((resolve) => {
              releaseFirstReplayOpen = resolve
            })
          }
          return okEnvelope({ syncedSessions: ['local|/repo|vtsls'] })
        }
        return okEnvelope({})
      }
    })
    activeClient = createLspRuntimeClient({ initialReconnectDelayMs: 50, maxReconnectDelayMs: 200 })
    await activeClient.ensureEventStream(REMOTE_ROUTE)

    const docSaved = makeDocScope('/repo/saved-mid-replay.ts')
    const docClosed = makeDocScope('/repo/closed-mid-replay.ts')
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docSaved,
      syncKind: 'open',
      version: 1,
      text: 'const s = 1;'
    })
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docSaved,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const s = 2;' }]
    })
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docClosed,
      syncKind: 'open',
      version: 1,
      text: 'const c = 1;'
    })
    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docClosed,
      syncKind: 'change',
      version: 2,
      contentChanges: [{ text: 'const c = 2;' }]
    })

    // Hold docSaved's replay open(v1), then save docSaved AND close docClosed before open resolves.
    syncCalls.length = 0
    holdNextOpen = true
    advanceRuntimeEnvironmentConnectionGeneration('env-1')
    streamCallbacks[0].onClose?.()
    await vi.advanceTimersByTimeAsync(60)
    await vi.waitFor(() => expect(releaseFirstReplayOpen).not.toBeNull())

    await activeClient.syncDocument(REMOTE_ROUTE, {
      ...docSaved,
      syncKind: 'save',
      version: 2,
      savedVersion: 2,
      text: 'const s = 2;'
    })
    await activeClient.syncDocument(REMOTE_ROUTE, { ...docClosed, syncKind: 'close' })

    releaseFirstReplayOpen!()
    await vi.advanceTimersByTimeAsync(10)

    // docSaved must NOT receive a stale dirty change after save, and docClosed must NOT be replayed at all.
    expect(syncCalls).toEqual([
      { ...docSaved, syncKind: 'open', version: 1, text: 'const s = 2;' },
      { ...docSaved, syncKind: 'save', version: 2, savedVersion: 2, text: 'const s = 2;' },
      { ...docClosed, syncKind: 'close' }
    ])
  })

  it('orders cold capability negotiation against close/repair before wire send and preserves starting/degraded await budget (r3)', async () => {
    vi.useRealTimers()
    let holdStatusGet = false
    let releaseStatusGet: (() => void) | null = null
    let awaitCalls = 0
    let serverGen = 1
    let allowConfirm = false
    const wireSyncUris: string[] = []
    const buildReceiptReply = (synced: boolean, awaitStatus?: 'settled' | 'timeout') => {
      const state = synced ? ('ready' as const) : ('starting' as const)
      const session = { ...makeSession(), serviceGeneration: serverGen, state }
      return okEnvelope({
        syncedSessions: synced ? [session.sessionKey] : [],
        sessionReceipts: [
          {
            sessionKey: session.sessionKey,
            serverId: 'vtsls',
            serviceGeneration: serverGen,
            state,
            synced,
            ...(synced ? { confirmedClientVersion: 1 } : {}),
            session
          }
        ],
        ...(awaitStatus ? { awaitStatus } : {})
      })
    }

    const { streamCallbacks } = stubRuntimeBridge({
      onCall: async ({ method, params }) => {
        if (method === 'lsp.syncDocument') {
          wireSyncUris.push(String(params?.documentUri ?? ''))
          return buildReceiptReply(false)
        }
        return okEnvelope({})
      }
    })
    const origSub = vi.mocked(window.api.runtimeEnvironments.subscribe)
    const baseSub = origSub.getMockImplementation()!
    origSub.mockImplementation(async (args, cb) => {
      if ((args as { method?: string }).method === 'lsp.syncDocument') {
        awaitCalls += 1
        queueMicrotask(() =>
          cb.onResponse(buildReceiptReply(allowConfirm, allowConfirm ? 'settled' : 'timeout'))
        )
        return { unsubscribe: vi.fn(), sendBinary: vi.fn() }
      }
      return baseSub(args, cb)
    })
    const origEnvCall = vi.mocked(window.api.runtimeEnvironments.call)
    const baseImpl = origEnvCall.getMockImplementation()!
    origEnvCall.mockImplementation(async (args) => {
      if (args.method === 'status.get' && holdStatusGet) {
        holdStatusGet = false
        await new Promise<void>((resolve) => {
          releaseStatusGet = resolve
        })
      }
      return baseImpl(args)
    })

    const clientRef = createLspRuntimeClient()
    activeClient = clientRef
    await clientRef.ensureEventStream(REMOTE_ROUTE)

    const docBudget = makeDocScope('/repo/budget.ts')
    const budgetGen = clientRef.mintDocumentLeaseGeneration()
    const syncDoc = (p: Parameters<LspRuntimeClient['syncDocument']>[1], leaseGeneration: number) =>
      clientRef.syncDocument(REMOTE_ROUTE, p, { leaseGeneration })
    await syncDoc({ ...docBudget, syncKind: 'open', version: 1, text: 'const b = 1;' }, budgetGen)
    await vi.waitFor(() => expect(awaitCalls).toBe(8))
    const emitState = (gen: number, state: LspSessionStatusSnapshot['state']) =>
      streamCallbacks[0]!.onResponse(
        okEnvelope({
          type: 'sessionStatus',
          session: { ...makeSession(), serviceGeneration: gen, state }
        })
      )
    emitState(1, 'degraded')
    emitState(1, 'starting')
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(awaitCalls).toBe(8)

    serverGen = 2
    allowConfirm = true
    emitState(2, 'starting')
    await vi.waitFor(() =>
      expect(
        clientRef.getDocumentSyncSnapshot(REMOTE_ROUTE, docBudget.documentUri)?.servers[0]
      ).toMatchObject({
        synced: true,
        serviceGeneration: 2,
        confirmedVersion: 1
      })
    )

    wireSyncUris.length = 0
    runtimeCompatibilityChecks.clear()
    holdStatusGet = true
    const docCold = makeDocScope('/repo/cold.ts')
    const coldGen = clientRef.mintDocumentLeaseGeneration()
    const pOpen = syncDoc(
      { ...docCold, syncKind: 'open', version: 1, text: 'const cold = 1;' },
      coldGen
    )
    await vi.waitFor(() => expect(releaseStatusGet).not.toBeNull())
    const pClose = syncDoc({ ...docCold, syncKind: 'close' }, coldGen)
    const release1 = releaseStatusGet!
    releaseStatusGet = null
    release1()
    await Promise.all([pOpen, pClose])
    expect(wireSyncUris).not.toContain(docCold.documentUri)

    runtimeCompatibilityChecks.clear()
    holdStatusGet = true
    const docRePaired = makeDocScope('/repo/repaired.ts')
    const rePairedGen = clientRef.mintDocumentLeaseGeneration()
    const pRePaired = syncDoc(
      { ...docRePaired, syncKind: 'open', version: 1, text: 'secret-old-host' },
      rePairedGen
    )
    await vi.waitFor(() => expect(releaseStatusGet).not.toBeNull())
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 9, pairingRevision: 99 }])
    releaseStatusGet!()
    await expect(pRePaired).rejects.toBeInstanceOf(HostRouteUnverifiableError)
    expect(wireSyncUris).not.toContain(docRePaired.documentUri)
  })
})
