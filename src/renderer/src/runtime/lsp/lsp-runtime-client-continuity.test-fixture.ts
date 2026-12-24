import { vi } from 'vitest'
import type { RemoteRuntimeSharedConnectionDiagnostics } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-types'
import type { RuntimeHostStatusSnapshot } from '../../../../shared/remote-runtime/host-status/runtime-host-status'
import type {
  LspServerDocumentSyncReceipt,
  LspSessionStatusSnapshot,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { createCompatibleRuntimeStatusResponse } from '../rpc/testing/runtime-compatibility-test-fixture'

export type SubCallbacks = {
  onResponse: (response: unknown) => void
  onError?: (error: { code: string; message: string }) => void
  onClose?: () => void
}

export type ControlDiagEvent = {
  environmentId: string
  transportGeneration: number
  diagnostics: RemoteRuntimeSharedConnectionDiagnostics
}

export const REMOTE_ROUTE: HostRoute = {
  target: { kind: 'environment', environmentId: 'env-1' },
  at: 'local'
}

export const RELAYED_WSL_ROUTE: HostRoute = {
  target: { kind: 'environment', environmentId: 'relayed-wsl:env-1:wsl-ubuntu' },
  at: 'local'
}

export const okEnvelope = <T>(result: T, runtimeId = 'rt-1') => ({
  id: 'rpc-1',
  ok: true as const,
  result,
  _meta: { runtimeId }
})

export const makeDoc = (name: string, languageId = 'typescript') => ({
  worktree: '/repo',
  filePath: `/repo/${name}`,
  languageId,
  documentUri: `file:///repo/${name}`
})

export const makeTsSession = (
  serviceGeneration = 1,
  state: LspSessionStatusSnapshot['state'] = 'ready'
): LspSessionStatusSnapshot => ({
  sessionKey: 'local|/repo|vtsls',
  serverId: 'vtsls',
  displayName: 'TypeScript',
  languageIds: ['typescript'],
  state,
  projectRoot: '/repo',
  executionHostId: 'local',
  capabilities: { hoverProvider: true },
  serviceGeneration,
  trustedWorkspace: true
})

export const makeReceipt = (
  session: LspSessionStatusSnapshot,
  synced: boolean,
  confirmedClientVersion?: number,
  documentStamp?: string
): LspServerDocumentSyncReceipt => ({
  sessionKey: session.sessionKey,
  serverId: session.serverId,
  serviceGeneration: session.serviceGeneration ?? 1,
  state: session.state,
  synced,
  ...(synced && confirmedClientVersion !== undefined ? { confirmedClientVersion } : {}),
  ...(synced && documentStamp !== undefined ? { documentStamp } : {}),
  session
})

export const makeSyncEnvelope = (
  receipts: LspServerDocumentSyncReceipt[],
  runtimeId = 'rt-1',
  awaitStatus?: LspSyncDocumentResult['awaitStatus']
) =>
  okEnvelope<LspSyncDocumentResult>(
    {
      syncedSessions: receipts.filter((r) => r.synced).map((r) => r.sessionKey),
      sessionReceipts: receipts,
      ...(awaitStatus ? { awaitStatus } : {})
    },
    runtimeId
  )

export function makePySession(
  serverId: 'basedpyright' | 'ruff',
  state: LspSessionStatusSnapshot['state'],
  serviceGeneration = 1,
  restartCount = 0
): LspSessionStatusSnapshot {
  return {
    sessionKey: `local|/repo|${serverId}`,
    serverId,
    displayName: serverId,
    languageIds: ['python'],
    state,
    projectRoot: '/repo',
    executionHostId: 'local',
    capabilities:
      serverId === 'basedpyright'
        ? { hoverProvider: true, semanticTokensProvider: { full: true } }
        : { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } },
    serviceGeneration,
    restartCount,
    trustedWorkspace: true
  }
}

const makeDiagnostics = (
  state: RemoteRuntimeSharedConnectionDiagnostics['state'],
  lastConnectedAt: number | null
): RemoteRuntimeSharedConnectionDiagnostics => ({
  state,
  pendingRequestCount: 0,
  subscriptionCount: 1,
  reconnectAttempt: state === 'ready' ? 0 : 1,
  lastConnectedAt,
  lastClose: null,
  lastError: null
})

export function stubContinuityBridge(opts: {
  runtimeId?: () => string
  omitCapabilities?: readonly string[]
  onEventsSubscribe?: () => Promise<void>
  onCall: (args: {
    selector?: string
    method: string
    params?: Record<string, unknown>
    signal?: AbortSignal
  }) => unknown
}) {
  const streamCallbacks: SubCallbacks[] = []
  const diagListeners = new Set<(event: ControlDiagEvent) => void>()
  const statusListeners = new Set<(snapshot: RuntimeHostStatusSnapshot) => void>()
  const relayedStaleListeners = new Set<(pairedEnvironmentId: string) => void>()
  const getRuntimeId = opts.runtimeId ?? (() => 'rt-1')

  vi.stubGlobal('window', {
    api: {
      runtime: { call: vi.fn(), subscribe: vi.fn() },
      runtimeEnvironments: {
        call: vi.fn(
          async (args: { selector?: string; method: string; params?: Record<string, unknown> }) => {
            if (args.method === 'status.get') {
              const base = createCompatibleRuntimeStatusResponse(getRuntimeId())
              if (!opts.omitCapabilities || opts.omitCapabilities.length === 0) {
                return base
              }
              const baseCapabilities = base.result.capabilities
              if (!baseCapabilities) {
                throw new Error(
                  'Expected compatible runtime status fixture to populate capabilities'
                )
              }
              return {
                ...base,
                result: {
                  ...base.result,
                  capabilities: baseCapabilities.filter(
                    (cap) => !opts.omitCapabilities?.includes(cap)
                  )
                }
              }
            }
            return opts.onCall(args)
          }
        ),
        subscribe: vi.fn(
          async (
            args: { selector?: string; method: string; params?: Record<string, unknown> },
            cb: SubCallbacks
          ) => {
            if (args.method === 'lsp.events') {
              if (opts.onEventsSubscribe) {
                await opts.onEventsSubscribe()
              }
              streamCallbacks.push(cb)
              return { unsubscribe: vi.fn(), sendBinary: vi.fn() }
            }
            const abort = new AbortController()
            void Promise.resolve(opts.onCall({ ...args, signal: abort.signal })).then(
              (response) => {
                if (!abort.signal.aborted) {
                  cb.onResponse(response)
                }
              },
              (err: unknown) => {
                if (!abort.signal.aborted) {
                  cb.onError?.({
                    code: 'aborted',
                    message: err instanceof Error ? err.message : String(err)
                  })
                }
              }
            )
            return {
              unsubscribe: vi.fn(() => abort.abort()),
              sendBinary: vi.fn()
            }
          }
        ),
        cancelSubscription: vi.fn(async () => undefined),
        onSharedControlDiagnostics: (cb: (event: ControlDiagEvent) => void) => {
          diagListeners.add(cb)
          return () => void diagListeners.delete(cb)
        },
        onStatusChanged: (cb: (snapshot: RuntimeHostStatusSnapshot) => void) => {
          statusListeners.add(cb)
          return () => void statusListeners.delete(cb)
        },
        onRelayedWslHostListStale: (cb: (pairedEnvironmentId: string) => void) => {
          relayedStaleListeners.add(cb)
          return () => void relayedStaleListeners.delete(cb)
        }
      }
    }
  })

  return {
    streamCallbacks,
    emitControlState(
      transportGeneration: number,
      state: RemoteRuntimeSharedConnectionDiagnostics['state'],
      lastConnectedAt: number | null
    ) {
      const ev = {
        environmentId: 'env-1',
        transportGeneration,
        diagnostics: makeDiagnostics(state, lastConnectedAt)
      }
      Array.from(diagListeners).forEach((fn) => fn(ev))
    },
    emitStatusChanged(snapshot: RuntimeHostStatusSnapshot) {
      Array.from(statusListeners).forEach((fn) => fn(snapshot))
    },
    emitRelayedWslStale(pairedEnvironmentId: string) {
      Array.from(relayedStaleListeners).forEach((fn) => fn(pairedEnvironmentId))
    }
  }
}
