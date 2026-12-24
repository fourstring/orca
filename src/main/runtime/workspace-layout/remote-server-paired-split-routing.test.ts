import { describe, expect, it } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf
} from '../../../shared/window-ownership/window-claims'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { applyLayoutCommand } from '../../../shared/workspace-layout/workspace-layout-commands'
import type {
  LayoutApplyReply,
  LayoutCommand
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import type {
  WorkspaceLayout,
  WorkspaceLayoutModel
} from '../../../shared/workspace-layout/workspace-layout-model'
import {
  publishEditorFile,
  type PublishedWorkspaceLayout
} from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import { applyWorkspaceLayoutRecordChange } from '../../../shared/workspace-layout/published-layout/workspace-layout-records'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import { toWebTerminalSurfaceTabId } from '../../../shared/workspace-layout/terminal-surface-id'
import { eraseRpcMethods, type RpcContext, type RpcMethod } from '../rpc/core'
import { LAYOUT_APPLY_METHODS } from '../rpc/methods/workspace-layout/workspace-layout'
import { resolveReplyFrameSeq } from '../terminal/surface/workspace-layout-stream-hydration'
import { RuntimeSplitWorkspaces } from '../window-ownership/runtime-split-workspace-layout'
import { WindowOwnershipService } from '../window-ownership/window-ownership'
import { workspaceIdentityFor } from '../window-ownership/workspace-identity-resolution'
import { RuntimeWorkspaceSessionController } from '../workspaces/session-hosts/runtime-workspace-session-controller'
import {
  RemoteServerLayoutManager,
  type RemoteLayoutUpstreamCallbacks
} from './remote-server-layout-client'

const ENV = 'env-remote-1'
const ENV_OTHER = 'env-remote-2'
const HOST_ID = toRuntimeExecutionHostId(ENV)
const WS_A = 'repo::/ws-a'
const LOCAL_WINDOW_SEQ = 99
const HOST_TERM_ID = 'host-term-1'
const DESKTOP_TERM_ID = toWebTerminalSurfaceTabId(HOST_TERM_ID)
const TERM_LEAF = '11111111-1111-4111-8111-111111111111'

const layoutApplyMethod: RpcMethod = eraseRpcMethods(LAYOUT_APPLY_METHODS).find(
  (method) => method.name === 'layout.apply'
)!

function makeStatus(
  environmentId: string,
  options?: {
    readonly runtimeId?: string
    readonly capabilities?: readonly string[]
    readonly transport?: RuntimeHostStatusSnapshot['transport']
  }
): RuntimeHostStatusSnapshot {
  return {
    environmentId,
    pairingRevision: 1,
    sequence: 1,
    checkedAt: 1,
    verification: 'verified',
    transport: options?.transport ?? 'ready',
    status: {
      runtimeId: options?.runtimeId ?? 'rt-1',
      rendererGraphEpoch: 0,
      graphStatus: 'ready',
      authoritativeWindowId: null,
      liveTabCount: 0,
      liveLeafCount: 0,
      capabilities: [
        ...(options?.capabilities ?? [
          'layout.intents.v1',
          'layout.remoteClient.v1',
          'layout.emptyGroups.v1',
          'layout.guardedPreview.v1'
        ])
      ]
    }
  }
}

function publishWorkspace(layout: WorkspaceLayout): PublishedWorkspaceLayout {
  return {
    worktreeId: layout.worktreeId,
    groups: layout.groups.map((group) => ({ id: group.id, tabIds: [...group.tabOrder] })),
    ...(layout.groupLayout ? { groupLayout: layout.groupLayout } : {}),
    tabs: layout.tabs.map((tab) => ({
      id: tab.id,
      entityId: tab.entityId,
      kind: tab.kind,
      executionHostId: 'local',
      customTitle: tab.customTitle ?? null,
      color: tab.color ?? null,
      createdAt: tab.createdAt,
      ...(tab.kind === 'terminal'
        ? {
            terminal: {
              root: tab.panes.root ?? { type: 'leaf' as const, leafId: TERM_LEAF },
              panes: [{ leafId: TERM_LEAF }]
            }
          }
        : {})
    })),
    editorFiles: (layout.editorFiles ?? []).map(publishEditorFile),
    browserTabs: []
  }
}

function createFrameTracker(
  manager: RemoteServerLayoutManager,
  environmentId: string,
  windowKey: string,
  workspaceKey: string
) {
  let latest: PublishedWorkspaceLayout | undefined
  const sub = manager.subscribeForWindow({
    environmentId,
    subscriptionId: `sub-${environmentId}-${windowKey}`,
    windowKey,
    emit: (frame: WorkspaceLayoutStreamFrame) => {
      if (frame.type === 'snapshot') {
        latest = frame.workspaces.find((entry) => entry.key === workspaceKey)?.layout
      } else if (frame.type === 'records') {
        for (const change of frame.workspaces) {
          if (change.key === workspaceKey) {
            latest = applyWorkspaceLayoutRecordChange(latest, change)
          }
        }
      } else if (frame.type === 'workspace' && frame.key === workspaceKey) {
        latest = frame.layout
      } else if (frame.type === 'removed' && frame.key === workspaceKey) {
        latest = undefined
      }
    }
  })
  return {
    latest: () => latest,
    unsubscribe: () => sub.unsubscribe()
  }
}

function makeInitialServerModel(workspaceKey: string): WorkspaceLayoutModel {
  const files = ['g2-keep.ts', 'g2-short.ts', 'g2-third.ts'].map((name) => ({
    filePath: `/ws-a/${name}`,
    relativePath: name,
    language: 'typescript'
  }))
  return {
    hostId: LOCAL_EXECUTION_HOST_ID,
    workspaces: {
      [workspaceKey]: {
        worktreeId: workspaceKey,
        groups: [{ id: 'g-a', tabOrder: [HOST_TERM_ID, ...files.map((file) => file.filePath)] }],
        groupLayout: { type: 'leaf', groupId: 'g-a' },
        tabs: [
          {
            id: HOST_TERM_ID,
            kind: 'terminal' as const,
            entityId: HOST_TERM_ID,
            createdAt: 0,
            customTitle: null,
            color: null,
            terminal: {},
            panes: { root: { type: 'leaf' as const, leafId: TERM_LEAF } }
          },
          ...files.map((file, index) => ({
            id: file.filePath,
            kind: 'editor' as const,
            entityId: file.filePath,
            createdAt: index + 1,
            customTitle: null,
            color: null
          }))
        ],
        editorFiles: files
      }
    },
    records: {},
    legacy: { terminalRowOwners: {} }
  }
}

type HarnessOptions = {
  readonly workspaceKey: string
  readonly otherEnv?: boolean
  readonly resolveWorkspace?: (key: string) => ReturnType<typeof workspaceIdentityFor>
  readonly capabilities?: readonly string[]
}

async function setupPairedSplitHarness(options: HarnessOptions) {
  const { workspaceKey } = options
  const statuses = new Map<string, RuntimeHostStatusSnapshot>([
    [ENV, makeStatus(ENV, { capabilities: options.capabilities })]
  ])
  if (options.otherEnv) {
    statuses.set(ENV_OTHER, makeStatus(ENV_OTHER, { runtimeId: 'rt-other' }))
  }
  const upstreamByEnv = new Map<string, RemoteLayoutUpstreamCallbacks>()
  const models = new Map<string, WorkspaceLayoutModel>([
    [ENV, makeInitialServerModel(workspaceKey)]
  ])
  if (options.otherEnv) {
    models.set(ENV_OTHER, makeInitialServerModel(workspaceKey))
  }
  const seqByEnv = new Map<string, number>([
    [ENV, 1],
    [ENV_OTHER, 1]
  ])
  let mintedGroup = 0
  const appliedOnServer: { envId: string; command: LayoutCommand; durable: boolean }[] = []
  const localApplyCalls: unknown[] = []
  const statusListeners = new Set<(snapshot: RuntimeHostStatusSnapshot) => void>()
  const liveWindows = new Set<string>([MAIN_WINDOW_KEY, 'win-other'])
  const rendererIds = new Map<string, number>([
    [MAIN_WINDOW_KEY, 1],
    ['win-other', 2]
  ])
  let nextRendererId = 3

  const ownership = new WindowOwnershipService()
  const manager = new RemoteServerLayoutManager((windowKey, ws) => ownership.shareOf(windowKey, ws))
  const controller = new RuntimeWorkspaceSessionController({
    getStore: () => null,
    hasRuntimeOwnedPtyCandidate: () => false
  })
  const split = new RuntimeSplitWorkspaces({
    ownership,
    resolveWorkspace: options.resolveWorkspace ?? ((id) => workspaceIdentityFor(id)),
    sessionHostOf: (id) => controller.tryGetHostId(id),
    readPartition: () => {
      throw new Error('read local partition')
    },
    remoteLayouts: () => manager,
    apply: async (command) => {
      localApplyCalls.push(command)
      throw new Error('wrote local partition')
    }
  })
  ownership.groups.resolveLayoutWorkspace =
    options.resolveWorkspace ?? ((id) => workspaceIdentityFor(id))
  ownership.setPorts({
    layout: {
      ...split.layoutPort(),
      publishOwnerChange: (workspaces) => manager.publishOwnerChange(workspaces)
    },
    windows: {
      isLive: (windowKey) => liveWindows.has(windowKey),
      isReady: (windowKey) => liveWindows.has(windowKey),
      openWindow: (request) => {
        liveWindows.add(request.windowKey)
        rendererIds.set(request.windowKey, nextRendererId++)
        return true
      },
      waitUntilReady: async (windowKey) => liveWindows.has(windowKey),
      destroyWindow: (windowKey) => void liveWindows.delete(windowKey),
      closeWindow: (windowKey) => void liveWindows.delete(windowKey),
      focusWindow: () => true,
      requestRelease: async (_windowKey, req) => ({ transferId: req.transferId, heldInput: {} }),
      notifyReleaseAborted: () => {},
      broadcastChanged: () => {},
      sendMoved: () => {},
      sendMoveFailed: () => {},
      getBounds: () => null,
      listRegisteredWindowKeys: () => [...liveWindows],
      getRendererId: (windowKey) =>
        liveWindows.has(windowKey) ? (rendererIds.get(windowKey) ?? null) : null
    },
    catalog: {
      getMembershipInput: () => ({ rows: [] }),
      getRestoreCatalogSnapshot: () => ({
        registeredProjects: new Set(),
        existingFolderWorkspaces: new Set()
      }),
      hasProject: () => false,
      hasBot: () => false,
      isBotHome: () => false,
      findWorkspaceRow: () => ({ exists: true, isArchived: false }),
      getMainActiveWorkspace: () => null,
      getMainActiveRepoId: () => null
    }
  })

  const pushSnapshot = (envId: string) => {
    const model = models.get(envId)!
    const wsLayout = model.workspaces[workspaceKey]!
    const seq = seqByEnv.get(envId)!
    upstreamByEnv.get(envId)?.onResponse({
      id: `sub-${envId}`,
      ok: true,
      result: {
        type: 'snapshot',
        epoch: `ep-${envId}`,
        seq,
        workspaces: [{ key: workspaceKey, layout: publishWorkspace(wsLayout) }]
      },
      _meta: { runtimeId: statuses.get(envId)?.status?.runtimeId ?? 'rt-1' }
    })
  }

  const detach = manager.attachTransport({
    getInitialStatuses: () => [...statuses.values()],
    getStatus: (envId) => statuses.get(envId) ?? null,
    onStatusChanged: (listener) => {
      statusListeners.add(listener)
      return () => void statusListeners.delete(listener)
    },
    subscribeLayout: async (envId, upstream) => {
      upstreamByEnv.set(envId, upstream)
      return { close: () => {} }
    },
    applyLayout: async (envId, command, applyOptions) => {
      appliedOnServer.push({ envId, command, durable: applyOptions?.durable === true })
      const current = models.get(envId)!
      const outcome = applyLayoutCommand(current, command, {
        mintId: () => `g-srv-${++mintedGroup}`,
        mintLeafId: () => TERM_LEAF,
        now: () => 100
      })
      if (!outcome.ok) {
        return { ok: false, code: outcome.code }
      }
      models.set(envId, outcome.model)
      const nextSeq = (seqByEnv.get(envId) ?? 0) + 1
      seqByEnv.set(envId, nextSeq)
      pushSnapshot(envId)
      return { ok: true, result: outcome.result, frameSeq: nextSeq }
    }
  })

  const mainFrames = createFrameTracker(manager, ENV, MAIN_WINDOW_KEY, workspaceKey)
  pushSnapshot(ENV)
  let otherEnvFrames: ReturnType<typeof createFrameTracker> | undefined
  if (options.otherEnv) {
    otherEnvFrames = createFrameTracker(manager, ENV_OTHER, MAIN_WINDOW_KEY, workspaceKey)
    pushSnapshot(ENV_OTHER)
  }

  // Pop out g2-third.ts into child tab window C, matching WP3D-C3-4 s1.
  const claimed = await ownership.groups.claimTab(
    { kind: 'tab', hostId: HOST_ID, workspaceKey, tabId: '/ws-a/g2-third.ts' },
    'new-window',
    { cause: 'user' }
  )
  expect(claimed.ok).toBe(true)
  if (!claimed.ok) {
    throw new Error(`claimTab failed: ${claimed.code}`)
  }
  const tabWindowKey = claimed.windowKey
  const tabFrames = createFrameTracker(manager, ENV, tabWindowKey, workspaceKey)
  const otherWinFrames = createFrameTracker(manager, ENV, 'win-other', workspaceKey)

  const runtime = {
    splitWorkspaces: split,
    answerLayoutWrite: async <T extends object>(request: () => Promise<T>) => {
      const reply = await request()
      return {
        ...reply,
        frameSeq: resolveReplyFrameSeq(reply, LOCAL_WINDOW_SEQ, LOCAL_WINDOW_SEQ)
      }
    }
  }

  const invokeLayoutApply = async (
    params: Record<string, unknown>,
    caller: { readonly windowKey?: string; readonly pairedDeviceId?: string }
  ): Promise<LayoutApplyReply> => {
    const parsed = layoutApplyMethod.params ? layoutApplyMethod.params.parse(params) : params
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test provides the runtime and caller fields read by layout.apply.
    const ctx = { runtime, ...caller } as unknown as RpcContext
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: layout.apply resolves to LayoutApplyReply.
    return (await layoutApplyMethod.handler(parsed, ctx)) as LayoutApplyReply
  }

  const addServerTabToGroup = (groupId: string, fileName: string) => {
    const model = models.get(ENV)!
    const ws = model.workspaces[workspaceKey]!
    const filePath = `/ws-a/${fileName}`
    const next: WorkspaceLayout = {
      ...ws,
      groups: ws.groups.map((group) =>
        group.id === groupId ? { ...group, tabOrder: [...group.tabOrder, filePath] } : group
      ),
      tabs: [
        ...ws.tabs,
        {
          id: filePath,
          kind: 'editor',
          entityId: filePath,
          createdAt: 99,
          customTitle: null,
          color: null
        }
      ],
      editorFiles: [
        ...(ws.editorFiles ?? []),
        { filePath, relativePath: fileName, language: 'typescript' }
      ]
    }
    models.set(ENV, { ...model, workspaces: { ...model.workspaces, [workspaceKey]: next } })
    seqByEnv.set(ENV, (seqByEnv.get(ENV) ?? 0) + 1)
    pushSnapshot(ENV)
  }

  return {
    ws: workspaceIdentityOf(HOST_ID, workspaceKey),
    serverStamp: {
      environmentId: ENV,
      pairingRevision: 1,
      runtimeId: 'rt-1',
      epoch: `ep-${ENV}`
    },
    ownership,
    manager,
    tabWindowKey,
    mainFrames,
    tabFrames,
    appliedOnServer,
    localApplyCalls,
    seqOf: (envId = ENV) => seqByEnv.get(envId)!,
    invokeLayoutApply,
    addServerTabToGroup,
    closeUpstream: (envId = ENV) => upstreamByEnv.get(envId)?.onClose(),
    dispose: () => {
      mainFrames.unsubscribe()
      tabFrames.unsubscribe()
      otherWinFrames.unsubscribe()
      otherEnvFrames?.unsubscribe()
      detach()
    }
  }
}

describe('paired pure-client split-ownership routing via desktop main (WP3D-C3-4)', () => {
  it.each([WS_A, folderWorkspaceKey('test-folder')])(
    'routes splitGroup, createEmptyGroup, moveTab, moveTabs for %s across main and child windows without local registration',
    async (key) => {
      expect(workspaceIdentityFor(key)).toBe(`local|${key}`)
      const h = await setupPairedSplitHarness({ workspaceKey: key })
      try {
        const tabKeep = '/ws-a/g2-keep.ts'
        const tabShort = '/ws-a/g2-short.ts'
        const tabThird = '/ws-a/g2-third.ts'
        const tabFourth = '/ws-a/g2-fourth.ts'
        const claimedGroupId = h.tabFrames.latest()!.groups[0]!.id
        h.appliedOnServer.length = 0

        // WP3D-C3-4 exact case: window A splits g2-short.ts right beside g-a while child window C holds claimedGroupId.
        const splitA = await h.invokeLayoutApply(
          {
            command: {
              type: 'splitGroup',
              workspace: key,
              tabId: tabShort,
              besideGroupId: 'g-a',
              direction: 'right'
            },
            desktopServer: h.serverStamp
          },
          { windowKey: MAIN_WINDOW_KEY }
        )
        expect(h.localApplyCalls).toEqual([])
        expect(splitA).toEqual({
          ok: true,
          result: { groupId: 'g-srv-2' },
          frameSeq: h.seqOf(ENV)
        })
        expect(splitA.frameSeq).not.toBe(LOCAL_WINDOW_SEQ)
        expect(h.appliedOnServer[0]).toEqual({
          envId: ENV,
          durable: false,
          command: {
            type: 'splitGroup',
            workspace: key,
            tabId: '/ws-a/g2-short.ts',
            besideGroupId: 'g-a',
            direction: 'right'
          }
        })
        expect(h.mainFrames.latest()?.groups.map((g) => g.id)).toEqual(['g-a', 'g-srv-2'])
        expect(h.tabFrames.latest()?.groups.map((g) => g.id)).toEqual([claimedGroupId])

        // createEmptyGroup in A forwards to paired server without joining C's claim.
        const emptyA = await h.invokeLayoutApply(
          {
            command: {
              type: 'createEmptyGroup',
              workspace: key,
              groupId: 'g-empty-a',
              split: { besideGroupId: 'g-a', direction: 'right' }
            },
            desktopServer: h.serverStamp
          },
          { windowKey: MAIN_WINDOW_KEY }
        )
        expect(emptyA).toEqual({
          ok: true,
          result: { groupId: 'g-empty-a' },
          frameSeq: h.seqOf(ENV)
        })
        expect(h.mainFrames.latest()?.groups.some((g) => g.id === 'g-empty-a')).toBe(true)
        expect(h.tabFrames.latest()?.groups.some((g) => g.id === 'g-empty-a')).toBe(false)

        // moveTab in A translates both desktop web-terminal tabId and afterTabId to server native IDs.
        const movedA = await h.invokeLayoutApply(
          {
            command: {
              type: 'moveTab',
              workspace: key,
              tabId: tabShort,
              toGroupId: 'g-a',
              index: 1,
              afterTabId: DESKTOP_TERM_ID
            },
            desktopServer: h.serverStamp
          },
          { windowKey: MAIN_WINDOW_KEY }
        )
        expect(movedA).toEqual({ ok: true, result: {}, frameSeq: h.seqOf(ENV) })
        expect(h.appliedOnServer.at(-1)?.command).toEqual({
          type: 'moveTab',
          workspace: key,
          tabId: '/ws-a/g2-short.ts',
          toGroupId: 'g-a',
          index: 1,
          afterTabId: HOST_TERM_ID
        })

        // moveTabs in A reorders using translated server IDs (including desktop web-terminal ID).
        const movedTabsA = await h.invokeLayoutApply(
          {
            command: {
              type: 'moveTabs',
              workspace: key,
              toGroupId: 'g-a',
              moves: [
                { tabId: DESKTOP_TERM_ID, index: 0, afterTabId: null },
                { tabId: tabShort, index: 1, afterTabId: DESKTOP_TERM_ID },
                { tabId: tabKeep, index: 2, afterTabId: tabShort }
              ]
            },
            desktopServer: h.serverStamp
          },
          { windowKey: MAIN_WINDOW_KEY }
        )
        expect(movedTabsA).toEqual({ ok: true, result: {}, frameSeq: h.seqOf(ENV) })
        expect(h.mainFrames.latest()?.groups.find((g) => g.id === 'g-a')?.tabIds).toEqual([
          HOST_TERM_ID,
          '/ws-a/g2-short.ts',
          '/ws-a/g2-keep.ts'
        ])

        // Child tab window C splits beside its claimed group -> passes ownership, S7 joins C's claim (durable commit).
        h.addServerTabToGroup(claimedGroupId, 'g2-fourth.ts')
        const splitC = await h.invokeLayoutApply(
          {
            command: {
              type: 'splitGroup',
              workspace: key,
              tabId: tabFourth,
              besideGroupId: claimedGroupId,
              direction: 'right'
            },
            desktopServer: h.serverStamp
          },
          { windowKey: h.tabWindowKey }
        )
        expect(splitC.ok).toBe(true)
        if (!splitC.ok) {
          return
        }
        const newCGroup = splitC.result.groupId!
        expect(h.appliedOnServer.at(-1)?.durable).toBe(true)
        expect(h.ownership.groups.ownerOfGroup(h.ws, newCGroup)).toBe(h.tabWindowKey)
        expect(h.tabFrames.latest()?.groups.map((g) => g.id)).toEqual([claimedGroupId, newCGroup])
        expect(h.mainFrames.latest()?.groups.some((g) => g.id === newCGroup)).toBe(false)

        // Child window C createEmptyGroup also joins C's claim via S7.
        const emptyC = await h.invokeLayoutApply(
          {
            command: {
              type: 'createEmptyGroup',
              workspace: key,
              groupId: 'g-empty-c',
              split: { besideGroupId: claimedGroupId, direction: 'right' }
            },
            desktopServer: h.serverStamp
          },
          { windowKey: h.tabWindowKey }
        )
        expect(emptyC).toEqual({
          ok: true,
          result: { groupId: 'g-empty-c' },
          frameSeq: h.seqOf(ENV)
        })
        expect(h.ownership.groups.ownerOfGroup(h.ws, 'g-empty-c')).toBe(h.tabWindowKey)

        // Child window C moves its tab between its two claimed groups.
        const movedC = await h.invokeLayoutApply(
          {
            command: {
              type: 'moveTab',
              workspace: key,
              tabId: tabFourth,
              toGroupId: claimedGroupId,
              index: 1,
              afterTabId: tabThird
            },
            desktopServer: h.serverStamp
          },
          { windowKey: h.tabWindowKey }
        )
        expect(movedC).toEqual({ ok: true, result: {}, frameSeq: h.seqOf(ENV) })
        expect(h.localApplyCalls).toEqual([])
      } finally {
        h.dispose()
      }
    }
  )

  it('enforces window share visibility, caller permissions, and never falls back to local or another host', async () => {
    const h = await setupPairedSplitHarness({ workspaceKey: WS_A, otherEnv: true })
    try {
      const tabShort = '/ws-a/g2-short.ts'
      const tabThird = '/ws-a/g2-third.ts'
      const claimedGroupId = h.tabFrames.latest()!.groups[0]!.id
      h.appliedOnServer.length = 0

      // Cross-share visibility isolation: A cannot target C's group or tab; C cannot target A's group or tab.
      expect(
        await h.invokeLayoutApply(
          {
            command: {
              type: 'splitGroup',
              workspace: WS_A,
              tabId: tabShort,
              besideGroupId: claimedGroupId,
              direction: 'right'
            },
            desktopServer: h.serverStamp
          },
          { windowKey: MAIN_WINDOW_KEY }
        )
      ).toMatchObject({ ok: false, code: 'group_not_found' })
      expect(
        await h.invokeLayoutApply(
          {
            command: {
              type: 'moveTab',
              workspace: WS_A,
              tabId: tabThird,
              toGroupId: 'g-a',
              index: 0
            },
            desktopServer: h.serverStamp
          },
          { windowKey: MAIN_WINDOW_KEY }
        )
      ).toMatchObject({ ok: false, code: 'tab_not_found' })
      expect(
        await h.invokeLayoutApply(
          {
            command: {
              type: 'moveTab',
              workspace: WS_A,
              tabId: tabThird,
              toGroupId: 'g-a',
              index: 0
            },
            desktopServer: h.serverStamp
          },
          { windowKey: h.tabWindowKey }
        )
      ).toMatchObject({ ok: false, code: 'group_not_found' })

      // Unauthorized third window, windowless caller, and remote paired caller are all refused.
      const validSplit = {
        type: 'splitGroup' as const,
        workspace: WS_A,
        tabId: tabShort,
        besideGroupId: 'g-a',
        direction: 'right' as const
      }
      expect(
        await h.invokeLayoutApply(
          { command: validSplit, desktopServer: h.serverStamp },
          { windowKey: 'win-other' }
        )
      ).toMatchObject({ ok: false, code: 'host_not_owned' })
      expect(
        await h.invokeLayoutApply({ command: validSplit, desktopServer: h.serverStamp }, {})
      ).toMatchObject({ ok: false, code: 'host_not_owned' })
      expect(
        await h.invokeLayoutApply(
          { command: validSplit, desktopServer: h.serverStamp },
          { pairedDeviceId: 'peer-1' }
        )
      ).toMatchObject({ ok: false, code: 'host_not_owned' })

      // Mismatched identity, embedded host mismatch, unknown env, non-split command, and openEditorTab with desktopServer are refused.
      for (const badParams of [
        { command: validSplit, desktopServer: { ...h.serverStamp, epoch: 'stale-epoch' } },
        { command: validSplit, desktopServer: { ...h.serverStamp, runtimeId: 'rt-other' } },
        { command: validSplit, desktopServer: { ...h.serverStamp, pairingRevision: 99 } },
        {
          command: { ...validSplit, workspace: `local|${WS_A}` },
          desktopServer: h.serverStamp
        },
        {
          command: validSplit,
          desktopServer: { ...h.serverStamp, environmentId: 'env-unknown' }
        },
        {
          command: { type: 'closeTabs', workspace: WS_A, tabIds: [tabShort] },
          desktopServer: h.serverStamp
        },
        {
          command: {
            type: 'openEditorTab',
            workspace: WS_A,
            tabId: 'ed-1',
            fileId: tabShort,
            contentType: 'editor',
            groupId: 'g-a'
          },
          desktopServer: h.serverStamp
        }
      ]) {
        expect(await h.invokeLayoutApply(badParams, { windowKey: MAIN_WINDOW_KEY })).toMatchObject({
          ok: false,
          code: 'host_not_owned'
        })
      }

      // Disconnecting ENV must refuse rather than falling back to local or guessing live ENV_OTHER with same WS_A.
      h.closeUpstream(ENV)
      expect(
        await h.invokeLayoutApply(
          { command: validSplit, desktopServer: h.serverStamp },
          { windowKey: MAIN_WINDOW_KEY }
        )
      ).toMatchObject({ ok: false, code: 'host_not_owned' })
      expect(h.appliedOnServer).toEqual([])
      expect(h.localApplyCalls).toEqual([])
    } finally {
      h.dispose()
    }
  })

  it('enforces layout.emptyGroups.v1 capability and blocks unvalidated bare window split commands on active pure-client hosts', async () => {
    const h = await setupPairedSplitHarness({
      workspaceKey: WS_A,
      capabilities: ['layout.intents.v1', 'layout.remoteClient.v1'],
      resolveWorkspace: (key) => workspaceIdentityOf(HOST_ID, key)
    })
    try {
      const tabShort = '/ws-a/g2-short.ts'
      h.appliedOnServer.length = 0

      expect(
        await h.invokeLayoutApply(
          {
            command: {
              type: 'createEmptyGroup',
              workspace: WS_A,
              groupId: 'g-empty-no-cap',
              split: { besideGroupId: 'g-a', direction: 'right' }
            },
            desktopServer: h.serverStamp
          },
          { windowKey: MAIN_WINDOW_KEY }
        )
      ).toMatchObject({ ok: false, code: 'host_not_owned' })

      // Bare window split command without desktopServer must not bypass paired validation.
      expect(
        await h.invokeLayoutApply(
          {
            command: {
              type: 'splitGroup',
              workspace: WS_A,
              tabId: tabShort,
              besideGroupId: 'g-a',
              direction: 'right'
            }
          },
          { windowKey: MAIN_WINDOW_KEY }
        )
      ).toMatchObject({ ok: false, code: 'host_not_owned' })
      expect(h.appliedOnServer).toEqual([])
      expect(h.localApplyCalls).toEqual([])
    } finally {
      h.dispose()
    }
  })
})
