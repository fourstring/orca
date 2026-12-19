import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  LspDiagnostic,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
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
    const syncCalls: Record<string, unknown>[] = []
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
    await vi.waitFor(() => expect(syncCalls).toHaveLength(2))
    expect(activeClient.getSessionsForScope({ route: REMOTE_ROUTE })).toEqual([makeSession()])
    expect(syncCalls).toEqual([
      { ...docA, syncKind: 'open', version: 2, text: 'const a = 2' },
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
})
