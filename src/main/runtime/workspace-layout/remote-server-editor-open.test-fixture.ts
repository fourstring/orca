import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import { MAIN_WINDOW_KEY } from '../../../shared/window-ownership/window-claims'
import { publishWorkspaceLayout } from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import { toWebTerminalSurfaceTabId } from '../../../shared/workspace-layout/terminal-surface-id'
import type { LayoutCommand } from '../../../shared/workspace-layout/workspace-layout-command-types'
import { applyLayoutCommand } from '../../../shared/workspace-layout/workspace-layout-commands'
import type { WorkspaceLayoutModel } from '../../../shared/workspace-layout/workspace-layout-model'
import {
  RemoteServerLayoutManager,
  type RemoteLayoutUpstreamCallbacks
} from './remote-server-layout-client'
import { RuntimeSplitWorkspaces } from '../window-ownership/runtime-split-workspace-layout'
import { createRuntimeWindowOwnershipCatalog } from '../window-ownership/runtime-window-ownership-catalog'
import { WindowOwnershipService } from '../window-ownership/window-ownership'
import { createNoopWindowOwnershipPorts } from '../window-ownership/window-ownership-validation'
import { workspaceIdentityFor } from '../window-ownership/workspace-identity-resolution'
import { RuntimeWorkspaceSessionController } from '../workspaces/session-hosts/runtime-workspace-session-controller'

export const ENV = 'env-remote-1'
export const HOST_ID = toRuntimeExecutionHostId(ENV)
export const WS_A = 'repo::/ws-a'
export const WS_B = 'repo::/ws-b'
export const WS_C = 'repo::/ws-c'
export const WS_BROKEN = 'repo::/ws-broken'
export const HOST_TERM_A = 'term-a'
const DESKTOP_TERM_A = toWebTerminalSurfaceTabId(HOST_TERM_A)
const LEAF_A = '11111111-1111-4111-8111-111111111111'
export const SERVER_REF = { pairingRevision: 1, runtimeId: 'rt-1', epoch: 'ep-1' } as const
export const MAIN_SOURCE = { windowKey: MAIN_WINDOW_KEY, doc: '1:1' } as const

type ColdLookupFn = (query: {
  readonly environmentId: string
  readonly workspaceKey: string
  readonly pairingRevision: number
  readonly runtimeId: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}) => Promise<
  | {
      readonly status: 'found'
      readonly row: {
        readonly exists: true
        readonly workspaceKey: string
        readonly isArchived: boolean
        readonly path: string
      }
    }
  | { readonly status: 'not_found' | 'stale' | 'timeout' | 'unavailable' | 'cancelled' }
>

export function createPairedEditorLayout() {
  const ownership = new WindowOwnershipService()
  const manager = new RemoteServerLayoutManager((windowKey, ws) => ownership.shareOf(windowKey, ws))
  const controller = new RuntimeWorkspaceSessionController({
    getStore: () => null,
    hasRuntimeOwnedPtyCandidate: () => false
  })
  const split = new RuntimeSplitWorkspaces({
    ownership,
    resolveWorkspace: (id) => workspaceIdentityFor(id),
    sessionHostOf: (id) => controller.tryGetHostId(id),
    readPartition: () => {
      throw new Error('read local partition')
    },
    remoteLayouts: () => manager,
    apply: async () => {
      throw new Error('wrote local partition')
    }
  })
  return { ownership, manager, split }
}

export const pairedDisplay = (
  workspaceKey: string,
  server: {
    readonly pairingRevision: number
    readonly runtimeId: string
    readonly epoch?: string
  } = SERVER_REF
) => ({ hostId: HOST_ID, workspaceKey, server })
export const pairedFile = (filePath: string, relativePath = 'a.ts') => ({
  filePath,
  relativePath,
  language: 'typescript',
  runtimeEnvironmentId: ENV
})
export const originA = { display: pairedDisplay(WS_A), sourceTabId: DESKTOP_TERM_A }
export const routeOriginA = (filePath: string) => ({ ...originA, filePath })

export function createColdPairedHarness(options?: {
  readonly seededRoots?: Record<string, string>
  readonly lookupWorkspaceRow?: ColdLookupFn
}) {
  const status: RuntimeHostStatusSnapshot = {
    environmentId: ENV,
    pairingRevision: 1,
    sequence: 1,
    checkedAt: 1,
    verification: 'verified',
    transport: 'ready',
    status: {
      runtimeId: 'rt-1',
      rendererGraphEpoch: 0,
      graphStatus: 'ready',
      authoritativeWindowId: null,
      liveTabCount: 1,
      liveLeafCount: 1,
      capabilities: [
        'layout.intents.v1',
        'layout.remoteClient.v1',
        'layout.emptyGroups.v1',
        'layout.guardedPreview.v1'
      ]
    }
  }
  let serverModel: WorkspaceLayoutModel = {
    hostId: LOCAL_EXECUTION_HOST_ID,
    workspaces: {
      [WS_A]: {
        worktreeId: WS_A,
        groups: [{ id: 'g-a', tabOrder: [HOST_TERM_A] }],
        tabs: [
          {
            id: HOST_TERM_A,
            entityId: HOST_TERM_A,
            kind: 'terminal',
            createdAt: 1,
            customTitle: null,
            color: null,
            terminal: { defaultTitle: 'Terminal 1' },
            panes: { root: { type: 'leaf', leafId: LEAF_A } }
          }
        ]
      },
      [WS_BROKEN]: {
        worktreeId: WS_BROKEN,
        groups: [{ id: 'g-br', tabOrder: ['br-tab'] }],
        tabs: [
          {
            id: 'br-tab',
            entityId: '/remote/ws-broken/a.ts',
            kind: 'editor',
            createdAt: 1,
            customTitle: null,
            color: null
          }
        ],
        editorFiles: [
          { filePath: '/remote/ws-broken/a.ts', relativePath: 'a.ts', language: 'typescript' }
        ]
      }
    },
    records: {},
    legacy: { terminalRowOwners: {} }
  }
  const callbacks: RemoteLayoutUpstreamCallbacks[] = []
  let seq = 1
  let mintSeq = 0
  let applyCount = 0
  const live = new Set<string>([MAIN_WINDOW_KEY])
  const docs = new Map<string, string>([[MAIN_WINDOW_KEY, '1:1']])
  const rendererIds = new Map<string, number>([[MAIN_WINDOW_KEY, 1]])
  const { ownership, manager, split } = createPairedEditorLayout()
  const noopPorts = createNoopWindowOwnershipPorts()
  const catalog = options?.seededRoots
    ? {
        ...noopPorts.catalog,
        findWorkspaceRow: (hostId: ExecutionHostId, key: string) =>
          hostId === HOST_ID && options.seededRoots![key]
            ? { exists: true, isArchived: false, path: options.seededRoots![key] }
            : { exists: false, isArchived: false }
      }
    : createRuntimeWindowOwnershipCatalog({
        getStore: () => null,
        getWorkspaceRows: () => null,
        getPairedServerRows: () => null,
        getRemoteServerLayouts: () => manager,
        getCachedResolvedWorktrees: () => undefined,
        getOwnInstallationId: () => undefined
      })
  ownership.setPorts({
    windows: {
      ...noopPorts.windows,
      isLive: (key) => live.has(key),
      isReady: (key) => live.has(key),
      listRegisteredWindowKeys: () => [...live],
      getDocumentGeneration: (key) => docs.get(key) ?? null,
      getRendererId: (key) => rendererIds.get(key) ?? null,
      openWindow: (req) => {
        live.add(req.windowKey)
        docs.set(req.windowKey, `${live.size}:1`)
        rendererIds.set(req.windowKey, live.size)
        return true
      },
      waitUntilReady: async (key) => live.has(key),
      destroyWindow: (key) => {
        live.delete(key)
        docs.delete(key)
        rendererIds.delete(key)
      }
    },
    catalog,
    layout: {
      ...noopPorts.layout,
      ...split.layoutPort(),
      publishOwnerChange: (ws) => manager.publishOwnerChange(ws)
    }
  })
  const transport = {
    getInitialStatuses: () => [status],
    getStatus: () => status,
    onStatusChanged: () => () => {},
    subscribeLayout: async (_environment: string, upstream: RemoteLayoutUpstreamCallbacks) => {
      callbacks.push(upstream)
      return { close: () => {} }
    },
    applyLayout: async (_environment: string, command: LayoutCommand) => {
      applyCount += 1
      const applied = applyLayoutCommand(serverModel, command, {
        now: () => 1,
        mintId: () => `srv-${++mintSeq}`,
        mintLeafId: () => `leaf-${++mintSeq}`
      })
      if (!applied.ok) {
        return { ok: false as const, code: applied.code }
      }
      serverModel = applied.model
      if ('workspace' in command) {
        const wsLayout = serverModel.workspaces[command.workspace]
        if (wsLayout) {
          callbacks[0]!.onResponse({
            id: 'sub',
            ok: true,
            result: {
              type: 'workspace',
              epoch: 'ep-1',
              seq: ++seq,
              key: command.workspace,
              layout: publishWorkspaceLayout(wsLayout, 'local')
            },
            _meta: { runtimeId: 'rt-1' }
          })
        }
      }
      return { ok: true as const, result: applied.result, frameSeq: seq }
    },
    ...(options?.lookupWorkspaceRow ? { lookupWorkspaceRow: options.lookupWorkspaceRow } : {})
  }
  const detach = manager.attachTransport(transport)
  const mainFrames: WorkspaceLayoutStreamFrame[] = []
  const subscribeMain = (subscriptionId = 'sub-main') =>
    manager.subscribeForWindow({
      environmentId: ENV,
      subscriptionId,
      windowKey: MAIN_WINDOW_KEY,
      emit: (frame) => mainFrames.push(frame)
    })
  const sendInitialSnapshot = () =>
    callbacks[0]!.onResponse({
      id: 'sub',
      ok: true,
      result: {
        type: 'snapshot',
        epoch: 'ep-1',
        seq,
        workspaces: [WS_A, WS_BROKEN].map((key) => ({
          key,
          layout: publishWorkspaceLayout(serverModel.workspaces[key]!, 'local')
        }))
      },
      _meta: { runtimeId: 'rt-1' }
    })
  return {
    ownership,
    manager,
    split,
    catalog,
    callbacks,
    live,
    mainFrames,
    detach,
    subscribeMain,
    sendInitialSnapshot,
    getModel: () => serverModel,
    getApplyCount: () => applyCount
  }
}
