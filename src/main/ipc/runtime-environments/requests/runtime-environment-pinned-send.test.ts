import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnownRuntimeEnvironment } from '../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { RuntimeRpcResponse } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import type { RuntimeStatus } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { RuntimeEnvironmentCall } from './runtime-environment-call'

type Send = { method: string; params: unknown }
type PinnedSend = Send & { runtimeId: string }
type RoutingState = {
  environment: KnownRuntimeEnvironment
  wokenEnvironment: KnownRuntimeEnvironment | null
  wokenPairingRevision: number | null
  sharedControlSupport: 'supported' | 'unsupported'
  supportRuntimeId: string
  socketRuntimeId: string
  cachedSends: Send[]
  sharedPinnedSends: PinnedSend[]
  oneShotSends: PinnedSend[]
}

const state = vi.hoisted((): RoutingState => ({
  environment: {
    id: 'env-1',
    name: 'Remote Host',
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    preferredEndpointId: 'primary',
    endpoints: [
      {
        id: 'primary',
        kind: 'websocket',
        label: 'Remote Host',
        endpoint: 'ws://remote-1',
        deviceToken: 'tok-remote-1',
        publicKeyB64: 'pk-remote-1'
      }
    ],
    pairingRevision: 5,
    runtimeId: 'rt-1'
  },
  wokenEnvironment: null,
  wokenPairingRevision: null,
  sharedControlSupport: 'supported',
  supportRuntimeId: 'rt-1',
  socketRuntimeId: 'rt-1',
  cachedSends: [],
  sharedPinnedSends: [],
  oneShotSends: []
}))

vi.mock('electron', () => ({ app: { getPath: () => '/data' } }))
vi.mock('../../../../shared/remote-runtime/host-store/runtime-environment-store', () => ({
  resolveEnvironment: async () => ({ ...state.environment })
}))
vi.mock('../../../../shared/remote-runtime/host-catalog/runtime-environments', async (actual) => ({
  ...(await actual<object>()),
  getPreferredPairedRuntimeConnection: () => ({
    endpoint: 'ws://remote-1',
    hostPublicKeyB64: 'pk-remote-1',
    credential: { kind: 'token', deviceToken: 'tok-remote-1' }
  })
}))
vi.mock('../../../../shared/remote-runtime/host-store/runtime-environment-usage-record', () => ({
  recordRuntimeEnvironmentUsage: vi.fn()
}))
vi.mock('../connections/runtime-environment-relay-host-link', () => ({
  openRelayHostLink: () => {}
}))
vi.mock('../managed-orcad/runtime-environment-managed-tunnel', () => ({
  requireWslHostWithoutStart: async () => {},
  wakeIdleStoppedWslHost: async () => {},
  prepareManagedRuntimeRequest: async () => ({
    before: { ...state.environment },
    environment: state.wokenEnvironment ? { ...state.wokenEnvironment } : { ...state.environment },
    wokenPairingRevision: state.wokenPairingRevision
  })
}))
vi.mock('../connections/runtime-environment-shared-control-support', () => ({
  supportsSharedControl: async () => ({
    kind: state.sharedControlSupport,
    runtimeId: state.supportRuntimeId,
    evidence: {}
  })
}))
vi.mock('../connections/runtime-environment-capability-evidence', () => ({
  isRuntimeEnvironmentCapabilityOutcomeCurrent: () => true
}))
vi.mock('../connections/runtime-environment-request-connections', () => ({
  getRemoteRuntimeSharedControlDiagnostics: () => null,
  sendRemoteRuntimeConnectionRequest: async (
    _environmentId: string,
    _connection: unknown,
    method: string,
    params: unknown
  ): Promise<RuntimeRpcResponse<unknown>> => {
    state.cachedSends.push({ method, params })
    return {
      id: method,
      ok: true,
      result: { send: { accepted: true } },
      _meta: { runtimeId: state.socketRuntimeId }
    }
  },
  sendRemoteRuntimeSharedControlRequest: async (
    _environmentId: string,
    _connection: unknown,
    method: string
  ): Promise<RuntimeRpcResponse<unknown>> => ({
    id: method,
    ok: true,
    result: { ok: true },
    _meta: { runtimeId: state.socketRuntimeId }
  }),
  sendRemoteRuntimeSharedControlRequestOnRuntime: async (
    _environmentId: string,
    _connection: unknown,
    call: RuntimeEnvironmentCall,
    expectedRuntimeId: string
  ): Promise<RuntimeRpcResponse<unknown> | null> => {
    if (state.socketRuntimeId !== expectedRuntimeId) {
      return null
    }
    state.sharedPinnedSends.push({
      method: call.method,
      params: call.params,
      runtimeId: state.socketRuntimeId
    })
    return {
      id: call.method,
      ok: true,
      result: { send: { accepted: true } },
      _meta: { runtimeId: state.socketRuntimeId }
    }
  }
}))
vi.mock('../../../../shared/remote-runtime/requests/remote-runtime-request-socket', () => ({
  sendRemoteRuntimeRequestOnSocket: async (
    _connection: unknown,
    method: string,
    params: unknown,
    _timeoutMs: number,
    _envelope: unknown,
    onStatus?: (status: RuntimeRpcResponse<RuntimeStatus>) => void
  ): Promise<RuntimeRpcResponse<unknown>> => {
    onStatus?.({
      id: 'status.get',
      ok: true,
      result: {
        runtimeId: state.socketRuntimeId,
        rendererGraphEpoch: 1,
        graphStatus: 'ready',
        authoritativeWindowId: null,
        liveTabCount: 0,
        liveLeafCount: 0
      },
      _meta: { runtimeId: state.socketRuntimeId }
    })
    state.oneShotSends.push({ method, params, runtimeId: state.socketRuntimeId })
    return {
      id: method,
      ok: true,
      result: { send: { accepted: true } },
      _meta: { runtimeId: state.socketRuntimeId }
    }
  }
}))

const { callPairedRuntimeEnvironment } = await import('./runtime-environment-transport-routing')
const { prepareFencedRuntimeRequest } = await import('./runtime-environment-request-preparation')

beforeEach(() => {
  state.environment = { ...state.environment, pairingRevision: 5, runtimeId: 'rt-1' }
  state.wokenEnvironment = null
  state.wokenPairingRevision = null
  state.sharedControlSupport = 'supported'
  state.supportRuntimeId = 'rt-1'
  state.socketRuntimeId = 'rt-1'
  state.cachedSends.length = 0
  state.sharedPinnedSends.length = 0
  state.oneShotSends.length = 0
})

describe('runtime-pinned terminal.send transport routing', () => {
  it('bypasses cached unpinned request sockets and enforces runtimeId on the sending socket', async () => {
    const pinnedOk = await callPairedRuntimeEnvironment(
      '/data',
      'env-1',
      'terminal.send',
      { terminal: 'term-1', text: 'paste', expectedIncarnationId: 'inc-1' },
      5_000,
      5,
      undefined,
      { expectedEnvironmentRuntimeId: 'rt-1' }
    )
    expect(pinnedOk).toMatchObject({ ok: true, _meta: { runtimeId: 'rt-1' } })
    expect(state.cachedSends).toEqual([])
    expect(state.sharedPinnedSends).toHaveLength(1)

    // Same registry and cached support runtimeId, but the live socket reconnected to rt-2.
    state.socketRuntimeId = 'rt-2'
    const pinnedSocketSwap = await callPairedRuntimeEnvironment(
      '/data',
      'env-1',
      'terminal.send',
      { terminal: 'term-1', enter: true, expectedIncarnationId: 'inc-1' },
      5_000,
      5,
      undefined,
      { expectedEnvironmentRuntimeId: 'rt-1' }
    )
    expect(pinnedSocketSwap).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' }
    })
    expect(state.cachedSends).toEqual([])
    expect(state.sharedPinnedSends).toHaveLength(1)

    // Unsupported shared-control path verifies runtimeId on the one-shot socket before sending.
    state.sharedControlSupport = 'unsupported'
    const oneShotSwap = await callPairedRuntimeEnvironment(
      '/data',
      'env-1',
      'terminal.send',
      { terminal: 'term-1', enter: true, expectedIncarnationId: 'inc-1' },
      5_000,
      5,
      undefined,
      { expectedEnvironmentRuntimeId: 'rt-1' }
    )
    expect(oneShotSwap).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' }
    })
    expect(state.oneShotSends).toEqual([])

    // Non-support-routed fallback path also pins runtimeId on its one-shot socket.
    const fallbackSwap = await callPairedRuntimeEnvironment(
      '/data',
      'env-1',
      'session.tabs.list',
      {},
      5_000,
      5,
      undefined,
      { expectedEnvironmentRuntimeId: 'rt-1' }
    )
    expect(fallbackSwap).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' }
    })
    expect(state.oneShotSends).toEqual([])

    // Unpinned terminal.send keeps using the cached request connection for normal typing.
    const unpinned = await callPairedRuntimeEnvironment(
      '/data',
      'env-1',
      'terminal.send',
      { terminal: 'term-1', text: 'x' },
      5_000,
      5
    )
    expect(unpinned).toMatchObject({ ok: true })
    expect(state.cachedSends).toEqual([
      { method: 'terminal.send', params: { terminal: 'term-1', text: 'x' } }
    ])
  })

  it('refuses runtime-pinned calls when a recipe VM wake replaces pairing or runtime, while preserving unpinned wakes', async () => {
    state.wokenPairingRevision = 9
    state.wokenEnvironment = { ...state.environment, pairingRevision: 9, runtimeId: 'rt-2' }

    const pinnedPrepared = await prepareFencedRuntimeRequest(
      '/data',
      'env-1',
      'terminal.send',
      undefined,
      { pairingRevision: 5, runtimeId: 'rt-1' }
    )
    expect(pinnedPrepared.failure).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' }
    })

    const pinnedCall = await callPairedRuntimeEnvironment(
      '/data',
      'env-1',
      'terminal.send',
      { terminal: 'term-1', text: 'guarded', expectedIncarnationId: 'inc-1' },
      5_000,
      5,
      undefined,
      { expectedEnvironmentRuntimeId: 'rt-1' }
    )
    expect(pinnedCall).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' }
    })
    expect(state.cachedSends).toEqual([])
    expect(state.sharedPinnedSends).toEqual([])
    expect(state.oneShotSends).toEqual([])

    const unpinnedPrepared = await prepareFencedRuntimeRequest(
      '/data',
      'env-1',
      'worktree.activate',
      undefined,
      { pairingRevision: 5, runtimeId: undefined }
    )
    expect(unpinnedPrepared.failure).toBeNull()
    if (unpinnedPrepared.failure === null) {
      expect(unpinnedPrepared.expected).toEqual({ pairingRevision: 9, runtimeId: undefined })
      expect(unpinnedPrepared.environment.pairingRevision).toBe(9)
    }
  })
})
