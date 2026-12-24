import { describe, expect, it, vi } from 'vitest'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf
} from '../../../shared/window-ownership/window-claims'
import { applyLayoutCommand } from '../../../shared/workspace-layout/workspace-layout-commands'
import type {
  LayoutApplyReply,
  LayoutCommand,
  LayoutCommandResult
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import type {
  WorkspaceLayout,
  WorkspaceLayoutModel
} from '../../../shared/workspace-layout/workspace-layout-model'
import {
  publishEditorFile,
  type PublishedWorkspaceLayout
} from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import { LAYOUT_ATOMIC_MOVE_TABS_CAPABILITY } from '../../../shared/workspace-layout/published-layout/layout-intents-capability'
import { toWebTerminalSurfaceTabId } from '../../../shared/workspace-layout/terminal-surface-id'
import { darkSwitchRuntimeCapabilities } from '../construction/dark-switch-runtime-capabilities'
import { eraseRpcMethods, type RpcContext, type RpcMethod } from '../rpc/core'
import { LAYOUT_APPLY_METHODS } from '../rpc/methods/workspace-layout/workspace-layout'
import {
  WORKTREE_ID,
  setupMainOwnedWorkspace
} from '../terminal/layout/main-owned-workspace-runtime-fixture'
import { RuntimeSplitWorkspaces } from '../window-ownership/runtime-split-workspace-layout'
import { WindowOwnershipService } from '../window-ownership/window-ownership'
import { isUnconfirmedApplyReply } from '../window-ownership/window-group-commit'
import { RemoteServerLayoutManager } from './remote-server-layout-client'
import {
  applyRemoteDirectCommand,
  applyRemoteOwnershipCommand,
  translateOwnershipCommandForServer
} from './remote-server-layout-ownership-port'
import type {
  RemoteLayoutUpstreamCallbacks,
  RemoteServerLayoutTransport
} from './remote-server-layout-types'
import { RemoteServerUpstreamSession } from './remote-server-upstream-session'

const ENV = 'env-atomic-1'
const HOST_ID = toRuntimeExecutionHostId(ENV)
const WS_KEY = 'repo::/ws-atomic'
const WS_ID = workspaceIdentityOf(HOST_ID, WS_KEY)
const HOST_TERM_ID = 'host-term-1'
const DESKTOP_TERM_ID = toWebTerminalSurfaceTabId(HOST_TERM_ID)
const TERM_LEAF = '11111111-1111-4111-8111-111111111111'
const FILE_A = '/ws-atomic/a.ts'
const FILE_B = '/ws-atomic/b.ts'
const ATOMIC_CAP = LAYOUT_ATOMIC_MOVE_TABS_CAPABILITY

const layoutApplyMethod: RpcMethod = eraseRpcMethods(LAYOUT_APPLY_METHODS).find(
  (method) => method.name === 'layout.apply'
)!

function makeStatus(
  capabilities: readonly string[],
  transport: RuntimeHostStatusSnapshot['transport'] = 'ready'
): RuntimeHostStatusSnapshot {
  return {
    environmentId: ENV,
    pairingRevision: 1,
    sequence: 1,
    checkedAt: 1,
    verification: 'verified',
    transport,
    status: {
      runtimeId: 'rt-1',
      rendererGraphEpoch: 0,
      graphStatus: 'ready',
      authoritativeWindowId: null,
      liveTabCount: 0,
      liveLeafCount: 0,
      capabilities: [...capabilities]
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

function makeTwoGroupModel(): WorkspaceLayoutModel {
  return {
    hostId: LOCAL_EXECUTION_HOST_ID,
    workspaces: {
      [WS_KEY]: {
        worktreeId: WS_KEY,
        groups: [
          { id: 'g-1', tabOrder: [HOST_TERM_ID, 'ed-a-1', 'ed-b-1'] },
          { id: 'g-2', tabOrder: ['ed-a-2'] }
        ],
        groupLayout: {
          type: 'split',
          direction: 'horizontal',
          ratio: 0.5,
          first: { type: 'leaf', groupId: 'g-1' },
          second: { type: 'leaf', groupId: 'g-2' }
        },
        tabs: [
          {
            id: HOST_TERM_ID,
            kind: 'terminal',
            entityId: HOST_TERM_ID,
            createdAt: 1,
            customTitle: null,
            color: null,
            terminal: {},
            panes: { root: { type: 'leaf', leafId: TERM_LEAF } }
          },
          {
            id: 'ed-a-1',
            kind: 'editor',
            entityId: FILE_A,
            createdAt: 2,
            customTitle: null,
            color: null
          },
          {
            id: 'ed-b-1',
            kind: 'editor',
            entityId: FILE_B,
            createdAt: 3,
            customTitle: null,
            color: null
          },
          {
            id: 'ed-a-2',
            kind: 'editor',
            entityId: FILE_A,
            createdAt: 4,
            customTitle: null,
            color: null
          }
        ],
        editorFiles: [
          { filePath: FILE_A, relativePath: 'a.ts', language: 'typescript' },
          { filePath: FILE_B, relativePath: 'b.ts', language: 'typescript' }
        ]
      }
    },
    records: {},
    legacy: { terminalRowOwners: {} }
  }
}

async function setupPairedSession(options?: {
  readonly capabilities?: readonly string[]
  readonly interceptApply?: (
    command: LayoutCommand,
    runServer: () => LayoutApplyReply
  ) => Promise<LayoutApplyReply | null>
}) {
  let model = makeTwoGroupModel()
  let seq = 1
  let transportState: RuntimeHostStatusSnapshot['transport'] = 'ready'
  const capabilities = options?.capabilities ?? [
    'layout.intents.v1',
    'layout.remoteClient.v1',
    ATOMIC_CAP
  ]
  const sent: { command: LayoutCommand; durable: boolean }[] = []
  let upstream!: RemoteLayoutUpstreamCallbacks

  const emitLayout = () => {
    upstream.onResponse({
      id: 'sub-1',
      ok: true,
      result: {
        type: 'snapshot',
        epoch: 'ep-1',
        seq,
        workspaces: [{ key: WS_KEY, layout: publishWorkspace(model.workspaces[WS_KEY]!) }]
      },
      _meta: { runtimeId: 'rt-1' }
    })
  }

  const runServer = (command: LayoutCommand): LayoutApplyReply => {
    // Validate wire params as a real paired server's layout.apply RPC does.
    const parsed = layoutApplyMethod.params!.parse({ command }) as { command: LayoutCommand }
    const outcome = applyLayoutCommand(model, parsed.command, {
      mintId: () => 'g-minted',
      mintLeafId: () => TERM_LEAF,
      now: () => 100
    })
    if (!outcome.ok) {
      return { ok: false, code: outcome.code }
    }
    model = outcome.model
    seq += 1
    emitLayout()
    return { ok: true, result: outcome.result, frameSeq: seq }
  }

  const transport: RemoteServerLayoutTransport = {
    getInitialStatuses: () => [makeStatus(capabilities, transportState)],
    getStatus: () => makeStatus(capabilities, transportState),
    onStatusChanged: () => () => {},
    subscribeLayout: async (_envId, callbacks) => {
      upstream = callbacks
      return { close: () => {} }
    },
    applyLayout: async (_envId, command, opts) => {
      sent.push({ command, durable: opts?.durable === true })
      if (options?.interceptApply) {
        return options.interceptApply(command, () => runServer(command))
      }
      return runServer(command)
    }
  }

  const session = new RemoteServerUpstreamSession(ENV, 1, '1:rt-1', {
    isActive: () => true,
    getTransport: () => transport,
    shareForWindow: () => ({ kind: 'all' }),
    logFailure: () => {},
    onCommitted: () => {},
    onRefused: () => {}
  })
  session.ensureUpstream()
  await Promise.resolve()
  emitLayout()

  return {
    session,
    transport,
    sent,
    getModel: () => model,
    getSeq: () => seq,
    setModelAndPush: (next: WorkspaceLayoutModel) => {
      model = next
      seq += 1
      emitLayout()
    },
    setDisconnected: () => {
      transportState = 'disconnected'
    },
    dispose: () => session.teardown()
  }
}

describe('atomic moveTabs RPC, capability negotiation, ID mapping, and lost-reply reconciliation', () => {
  it('advertises layout.atomicMoveTabs.v1 and handles fold+move, collapse-only, fold+split, and refusal zero-write via local layout.apply RPC', async () => {
    expect(darkSwitchRuntimeCapabilities()).toContain(ATOMIC_CAP)

    const fixture = await setupMainOwnedWorkspace({ split: true })
    const callApply = async (command: Record<string, unknown>): Promise<LayoutApplyReply> => {
      const parsed = layoutApplyMethod.params!.parse({ command })
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test provides runtime/caller fields read by layout.apply.
      const ctx = {
        runtime: fixture.runtime,
        connectionId: 'conn-remote',
        pairedDeviceId: 'dev-1'
      } as unknown as RpcContext
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: layout.apply resolves to LayoutApplyReply.
      return (await layoutApplyMethod.handler(parsed, ctx)) as LayoutApplyReply
    }

    const readWs = () => {
      const ws =
        fixture.runtime.workspaceLayoutReads.readPartition('local')?.layout.workspaces[WORKTREE_ID]
      if (!ws) {
        throw new Error('missing local workspace')
      }
      return ws
    }
    const openEd = (
      tabId: string,
      fileId: string,
      groupId: string,
      split?: { besideGroupId: string; direction: 'right' }
    ) =>
      callApply({
        type: 'openEditorTab',
        workspace: WORKTREE_ID,
        tabId,
        fileId,
        contentType: 'editor',
        groupId,
        ...(split ? { split } : {})
      })
    const g1 = readWs().groups[0]!.id

    // Seed two groups holding duplicate views of /w/a.ts plus /w/b.ts.
    expect((await openEd('ed-a-1', '/w/a.ts', g1)).ok).toBe(true)
    expect((await openEd('ed-b-1', '/w/b.ts', g1)).ok).toBe(true)
    expect(
      (await openEd('ed-a-2', '/w/a.ts', 'g-2', { besideGroupId: g1, direction: 'right' })).ok
    ).toBe(true)

    // Refusal zero-write: folding tabs of different files leaves layout and seq untouched.
    const beforeRefusal = JSON.stringify(readWs())
    const refused = await callApply({
      type: 'moveTabs',
      workspace: WORKTREE_ID,
      toGroupId: 'g-2',
      moves: [],
      editorFolds: [
        { tabId: 'ed-b-1', fromGroupId: g1, survivorTabId: 'ed-a-2', survivorGroupId: 'g-2' }
      ]
    })
    expect(refused).toMatchObject({ ok: false, code: 'group_set_changed' })
    expect(JSON.stringify(readWs())).toBe(beforeRefusal)

    // Collapse-only (moves: []) routes via first fold tabId, closes duplicate, returns result.closed.
    const collapseOnly = await callApply({
      type: 'moveTabs',
      workspace: WORKTREE_ID,
      toGroupId: 'g-2',
      moves: [],
      editorFolds: [
        { tabId: 'ed-a-1', fromGroupId: g1, survivorTabId: 'ed-a-2', survivorGroupId: 'g-2' }
      ]
    })
    expect(collapseOnly).toMatchObject({ ok: true, result: { closed: ['ed-a-1'] } })
    expect(collapseOnly.frameSeq).toBeTypeOf('number')
    expect(readWs().tabs.some((tab) => tab.id === 'ed-a-1')).toBe(false)
    expect(readWs().groups.find((group) => group.id === 'g-2')?.tabOrder).toContain('ed-a-2')

    // Open a duplicate /w/b.ts in g-2, then fold + split into a pre-allocated new group g-split.
    expect((await openEd('ed-b-2', '/w/b.ts', 'g-2')).ok).toBe(true)
    const foldSplit = await callApply({
      type: 'moveTabs',
      workspace: WORKTREE_ID,
      toGroupId: 'g-split',
      moves: [{ tabId: 'ed-b-1', index: 0 }],
      editorFolds: [
        { tabId: 'ed-b-2', fromGroupId: 'g-2', survivorTabId: 'ed-b-1', survivorGroupId: g1 }
      ],
      split: { besideGroupId: g1, direction: 'right' }
    })
    expect(foldSplit).toMatchObject({ ok: true, result: { closed: ['ed-b-2'] } })
    expect(readWs().groups.find((group) => group.id === 'g-split')?.tabOrder).toEqual(['ed-b-1'])
    expect(readWs().tabs.some((tab) => tab.id === 'ed-b-2')).toBe(false)
  })

  it('refuses unnegotiated atomic moveTabs without downgrade while keeping ordinary moveTabs working', async () => {
    const h = await setupPairedSession({
      capabilities: ['layout.intents.v1', 'layout.remoteClient.v1', 'layout.emptyGroups.v1']
    })
    try {
      const commit = vi.fn(() => true)
      const foldMoveReply = await applyRemoteOwnershipCommand(
        h.session,
        h.transport,
        WS_ID,
        {
          type: 'moveTabs',
          workspace: WS_KEY,
          toGroupId: 'g-2',
          moves: [{ tabId: 'ed-b-1', index: 1 }],
          editorFolds: [
            { tabId: 'ed-a-1', fromGroupId: 'g-1', survivorTabId: 'ed-a-2', survivorGroupId: 'g-2' }
          ]
        },
        commit
      )
      expect(foldMoveReply).toEqual({ ok: false, code: 'host_not_owned' })

      const collapseOnlyDirect = await applyRemoteDirectCommand(h.session, h.transport, WS_ID, {
        type: 'moveTabs',
        workspace: WS_KEY,
        toGroupId: 'g-2',
        moves: [],
        editorFolds: [
          { tabId: 'ed-a-1', fromGroupId: 'g-1', survivorTabId: 'ed-a-2', survivorGroupId: 'g-2' }
        ]
      })
      expect(collapseOnlyDirect).toEqual({ ok: false, code: 'host_not_owned' })

      const foldSplitReply = await applyRemoteOwnershipCommand(
        h.session,
        h.transport,
        WS_ID,
        {
          type: 'moveTabs',
          workspace: WS_KEY,
          toGroupId: 'g-new',
          moves: [{ tabId: 'ed-a-1', index: 0 }],
          editorFolds: [
            { tabId: 'ed-a-2', fromGroupId: 'g-2', survivorTabId: 'ed-a-1', survivorGroupId: 'g-1' }
          ],
          split: { besideGroupId: 'g-1', direction: 'right' }
        },
        commit
      )
      expect(foldSplitReply).toEqual({ ok: false, code: 'host_not_owned' })
      expect(h.sent).toEqual([])
      expect(commit).not.toHaveBeenCalled()

      // Ordinary non-fold moveTabs still works with no new fields sent.
      const plainReply = await applyRemoteOwnershipCommand(
        h.session,
        h.transport,
        WS_ID,
        {
          type: 'moveTabs',
          workspace: WS_KEY,
          toGroupId: 'g-2',
          moves: [{ tabId: DESKTOP_TERM_ID, index: 1, afterTabId: 'ed-a-2' }]
        },
        commit
      )
      expect(plainReply.ok).toBe(true)
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0]!.command).toEqual({
        type: 'moveTabs',
        workspace: WS_KEY,
        toGroupId: 'g-2',
        moves: [{ tabId: HOST_TERM_ID, index: 1, afterTabId: 'ed-a-2' }]
      })
      expect(h.sent[0]!.command).not.toHaveProperty('editorFolds')
      expect(h.sent[0]!.command).not.toHaveProperty('split')
    } finally {
      h.dispose()
    }
  })

  it('maps every tabId (moves, afterTabId, editorFolds) to server IDs and maps result.closed back to desktop IDs after cache eviction', async () => {
    const h = await setupPairedSession()
    try {
      // Remap ed-a-1 / ed-a-2 via cache translation hook to prove non-identity ID round-trip even after closure removes the tab from cache.
      const origServerTabId = h.session.cache.serverTabId.bind(h.session.cache)
      const origDesktopTabId = h.session.cache.desktopTabId.bind(h.session.cache)
      const desktopToServer = new Map<string, string>([
        ['desktop-fold-a1', 'ed-a-1'],
        ['desktop-surv-a2', 'ed-a-2']
      ])
      const serverToDesktop = new Map<string, string>([
        ['ed-a-1', 'desktop-fold-a1'],
        ['ed-a-2', 'desktop-surv-a2']
      ])
      h.session.cache.serverTabId = (key, id) => desktopToServer.get(id) ?? origServerTabId(key, id)
      h.session.cache.desktopTabId = (key, id) => {
        const stillPresent = h.session.cache.get(key)?.tabs.some((tab) => tab.id === id)
        return stillPresent ? (serverToDesktop.get(id) ?? origDesktopTabId(key, id)) : id
      }

      // Verify direct translation maps moves[*].tabId, moves[*].afterTabId (string & null), editorFolds[*].tabId, and editorFolds[*].survivorTabId.
      const translated = translateOwnershipCommandForServer(h.session.cache, {
        type: 'moveTabs',
        workspace: WS_KEY,
        toGroupId: 'g-2',
        moves: [
          { tabId: DESKTOP_TERM_ID, index: 0, afterTabId: null },
          { tabId: 'ed-b-1', index: 2, afterTabId: DESKTOP_TERM_ID }
        ],
        editorFolds: [
          {
            tabId: 'desktop-fold-a1',
            fromGroupId: 'g-1',
            survivorTabId: 'desktop-surv-a2',
            survivorGroupId: 'g-2'
          }
        ]
      })
      expect(translated).toEqual({
        type: 'moveTabs',
        workspace: WS_KEY,
        toGroupId: 'g-2',
        moves: [
          { tabId: HOST_TERM_ID, index: 0, afterTabId: null },
          { tabId: 'ed-b-1', index: 2, afterTabId: HOST_TERM_ID }
        ],
        editorFolds: [
          {
            tabId: 'ed-a-1',
            fromGroupId: 'g-1',
            survivorTabId: 'ed-a-2',
            survivorGroupId: 'g-2'
          }
        ]
      })

      // End-to-end paired apply: server frame removes ed-a-1 from cache BEFORE reply translation runs; result.closed must still map back to desktop-fold-a1!
      const committedResults: LayoutCommandResult[] = []
      const reply = await applyRemoteOwnershipCommand(
        h.session,
        h.transport,
        WS_ID,
        {
          type: 'moveTabs',
          workspace: WS_KEY,
          toGroupId: 'g-2',
          moves: [{ tabId: DESKTOP_TERM_ID, index: 1, afterTabId: 'desktop-surv-a2' }],
          editorFolds: [
            {
              tabId: 'desktop-fold-a1',
              fromGroupId: 'g-1',
              survivorTabId: 'desktop-surv-a2',
              survivorGroupId: 'g-2'
            }
          ]
        },
        (result) => {
          committedResults.push(result)
          return true
        }
      )
      expect(reply).toEqual({
        ok: true,
        result: { closed: ['desktop-fold-a1'], refused: [] },
        frameSeq: 2
      })
      expect(committedResults).toEqual([{ closed: ['desktop-fold-a1'], refused: [] }])
      expect(h.sent[0]!.durable).toBe(true)
      expect(h.sent[0]!.command).toEqual({
        type: 'moveTabs',
        workspace: WS_KEY,
        toGroupId: 'g-2',
        moves: [{ tabId: HOST_TERM_ID, index: 1, afterTabId: 'ed-a-2' }],
        editorFolds: [
          {
            tabId: 'ed-a-1',
            fromGroupId: 'g-1',
            survivorTabId: 'ed-a-2',
            survivorGroupId: 'g-2'
          }
        ]
      })
    } finally {
      h.dispose()
    }
  })

  it('reconciles lost replies for fold+move, collapse-only (moves: []), and fold+split, and rejects partial unfolded frames', async () => {
    // 1. Collapse-only (moves: []) committed on server before reply drops.
    const h1 = await setupPairedSession({
      interceptApply: async (_command, runServer) => {
        runServer()
        throw new Error('reply lost')
      }
    })
    try {
      const commit = vi.fn((_result: LayoutCommandResult) => true)
      const reply = await applyRemoteOwnershipCommand(
        h1.session,
        h1.transport,
        WS_ID,
        {
          type: 'moveTabs',
          workspace: WS_KEY,
          toGroupId: 'g-2',
          moves: [],
          editorFolds: [
            { tabId: 'ed-a-1', fromGroupId: 'g-1', survivorTabId: 'ed-a-2', survivorGroupId: 'g-2' }
          ]
        },
        commit
      )
      expect(reply).toEqual({ ok: true, result: { closed: ['ed-a-1'] } })
      expect(commit).toHaveBeenCalledTimes(1)
      expect(commit.mock.calls[0]![0]).toEqual({ closed: ['ed-a-1'] })
    } finally {
      h1.dispose()
    }

    // 2. Fold + split committed on server before reply drops.
    const h2 = await setupPairedSession({
      interceptApply: async (_command, runServer) => {
        runServer()
        return null
      }
    })
    try {
      const commit = vi.fn(() => true)
      const reply = await applyRemoteOwnershipCommand(
        h2.session,
        h2.transport,
        WS_ID,
        {
          type: 'moveTabs',
          workspace: WS_KEY,
          toGroupId: 'g-split-new',
          moves: [{ tabId: 'ed-a-1', index: 0 }],
          editorFolds: [
            { tabId: 'ed-a-2', fromGroupId: 'g-2', survivorTabId: 'ed-a-1', survivorGroupId: 'g-1' }
          ],
          split: { besideGroupId: 'g-1', direction: 'right' }
        },
        commit
      )
      expect(reply).toEqual({ ok: true, result: { closed: ['ed-a-2'] } })
      expect(commit).toHaveBeenCalledTimes(1)
      expect(h2.getModel().workspaces[WS_KEY]!.groups.some((g) => g.id === 'g-split-new')).toBe(
        true
      )
    } finally {
      h2.dispose()
    }

    // 3. Partial/unfolded state: moves arrived in target and seq advanced, but folded tab was NOT closed -> MUST stay unconfirmed!
    const h3 = await setupPairedSession({
      interceptApply: async () => {
        // Simulate move-only state (ed-b-1 moved to g-2, but ed-a-1 still alive in g-1!).
        const outcome = applyLayoutCommand(
          h3.getModel(),
          {
            type: 'moveTabs',
            workspace: WS_KEY,
            toGroupId: 'g-2',
            moves: [{ tabId: 'ed-b-1', index: 1 }]
          },
          { mintId: () => 'g-x', mintLeafId: () => TERM_LEAF, now: () => 100 }
        )
        if (outcome.ok) {
          h3.setModelAndPush(outcome.model)
        }
        h3.setDisconnected()
        return null
      }
    })
    try {
      const commit = vi.fn(() => true)
      const reply = await applyRemoteOwnershipCommand(
        h3.session,
        h3.transport,
        WS_ID,
        {
          type: 'moveTabs',
          workspace: WS_KEY,
          toGroupId: 'g-2',
          moves: [{ tabId: 'ed-b-1', index: 1 }],
          editorFolds: [
            { tabId: 'ed-a-1', fromGroupId: 'g-1', survivorTabId: 'ed-a-2', survivorGroupId: 'g-2' }
          ]
        },
        commit
      )
      expect(reply).toEqual({ ok: false, code: 'group_set_changed' })
      expect(isUnconfirmedApplyReply(reply)).toBe(true)
      expect(commit).not.toHaveBeenCalled()
      expect(h3.sent).toHaveLength(1)
    } finally {
      h3.dispose()
    }

    // 4. Server refusal returns exact refusal with zero writes and never calls commit.
    const h4 = await setupPairedSession()
    try {
      const before = JSON.stringify(h4.getModel())
      const commit = vi.fn(() => true)
      const reply = await applyRemoteOwnershipCommand(
        h4.session,
        h4.transport,
        WS_ID,
        {
          type: 'moveTabs',
          workspace: WS_KEY,
          toGroupId: 'g-2',
          moves: [],
          editorFolds: [
            { tabId: 'ed-b-1', fromGroupId: 'g-1', survivorTabId: 'ed-a-2', survivorGroupId: 'g-2' }
          ]
        },
        commit
      )
      expect(reply).toEqual({ ok: false, code: 'group_set_changed' })
      expect(isUnconfirmedApplyReply(reply)).toBe(false)
      expect(commit).not.toHaveBeenCalled()
      expect(JSON.stringify(h4.getModel())).toBe(before)
    } finally {
      h4.dispose()
    }
  })

  it('runs real WindowOwnershipService pop-out fold+split end-to-end on paired server and refuses without downgrade when capability is absent', async () => {
    const runPopOut = async (capabilities: readonly string[]) => {
      let model = makeTwoGroupModel()
      let seq = 1
      const applied: { command: LayoutCommand; durable: boolean }[] = []
      let upstream!: RemoteLayoutUpstreamCallbacks
      const liveWindows = new Set<string>([MAIN_WINDOW_KEY])
      const ownership = new WindowOwnershipService()
      const manager = new RemoteServerLayoutManager((win, ws) => ownership.shareOf(win, ws))
      const split = new RuntimeSplitWorkspaces({
        ownership,
        resolveWorkspace: () => WS_ID,
        sessionHostOf: () => null,
        readPartition: () => null,
        remoteLayouts: () => manager,
        apply: async () => {
          throw new Error('unexpected local apply')
        }
      })
      ownership.setPorts({
        layout: {
          ...split.layoutPort(),
          publishOwnerChange: (workspaces) => manager.publishOwnerChange(workspaces)
        },
        windows: {
          isLive: (win) => liveWindows.has(win),
          isReady: (win) => liveWindows.has(win),
          openWindow: (req) => {
            liveWindows.add(req.windowKey)
            return true
          },
          waitUntilReady: async (win) => liveWindows.has(win),
          destroyWindow: (win) => void liveWindows.delete(win),
          closeWindow: (win) => void liveWindows.delete(win),
          focusWindow: () => true,
          requestRelease: async (_win, req) => ({ transferId: req.transferId, heldInput: {} }),
          notifyReleaseAborted: () => {},
          broadcastChanged: () => {},
          sendMoved: () => {},
          sendMoveFailed: () => {},
          getBounds: () => null,
          listRegisteredWindowKeys: () => [...liveWindows]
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
      const push = () =>
        upstream.onResponse({
          id: 'sub-e2e',
          ok: true,
          result: {
            type: 'snapshot',
            epoch: 'ep-e2e',
            seq,
            workspaces: [{ key: WS_KEY, layout: publishWorkspace(model.workspaces[WS_KEY]!) }]
          },
          _meta: { runtimeId: 'rt-1' }
        })
      const detach = manager.attachTransport({
        getInitialStatuses: () => [makeStatus(capabilities)],
        getStatus: () => makeStatus(capabilities),
        onStatusChanged: () => () => {},
        subscribeLayout: async (_env, cb) => {
          upstream = cb
          return { close: () => {} }
        },
        applyLayout: async (_env, command, opts) => {
          applied.push({ command, durable: opts?.durable === true })
          const parsed = layoutApplyMethod.params!.parse({ command }) as { command: LayoutCommand }
          const outcome = applyLayoutCommand(model, parsed.command, {
            mintId: () => 'g-unused',
            mintLeafId: () => TERM_LEAF,
            now: () => 200
          })
          if (!outcome.ok) {
            return { ok: false, code: outcome.code }
          }
          model = outcome.model
          seq += 1
          push()
          return { ok: true, result: outcome.result, frameSeq: seq }
        }
      })
      const sub = manager.subscribeForWindow({
        environmentId: ENV,
        subscriptionId: 'sub-main',
        windowKey: MAIN_WINDOW_KEY,
        emit: () => {}
      })
      push()
      try {
        const moved = await ownership.groups.moveTabs(
          {
            hostId: HOST_ID,
            workspaceKey: WS_KEY,
            tabIds: ['ed-a-1', 'ed-a-2'],
            target: 'new-window'
          },
          { cause: 'user' }
        )
        return { moved, applied, model, ownership }
      } finally {
        sub.unsubscribe()
        detach()
        manager.dispose()
      }
    }

    // 1. Negotiated paired server: single atomic durable moveTabs with editorFolds + split succeeds.
    const okRun = await runPopOut(['layout.intents.v1', 'layout.remoteClient.v1', ATOMIC_CAP])
    expect(okRun.moved.ok).toBe(true)
    expect(okRun.applied).toHaveLength(1)
    expect(okRun.applied[0]!.durable).toBe(true)
    expect(okRun.applied[0]!.command).toMatchObject({
      type: 'moveTabs',
      workspace: WS_KEY,
      moves: [{ tabId: 'ed-a-1', index: Number.MAX_SAFE_INTEGER }],
      editorFolds: [
        { tabId: 'ed-a-2', fromGroupId: 'g-2', survivorTabId: 'ed-a-1', survivorGroupId: 'g-1' }
      ],
      split: { besideGroupId: 'g-1', direction: 'right' }
    })
    const wsAfter = okRun.model.workspaces[WS_KEY]!
    expect(wsAfter.tabs.some((tab) => tab.id === 'ed-a-2')).toBe(false)
    expect(wsAfter.groups.some((g) => g.tabOrder.includes('ed-a-1') && g.id !== 'g-1')).toBe(true)

    // 2. Unnegotiated paired server: refuses cleanly with 0 RPC calls and 0 writes.
    const oldRun = await runPopOut(['layout.intents.v1', 'layout.remoteClient.v1'])
    expect(oldRun.moved.ok).toBe(false)
    expect(oldRun.applied).toEqual([])
    expect(oldRun.model.workspaces[WS_KEY]!.tabs.map((t) => t.id)).toEqual([
      HOST_TERM_ID,
      'ed-a-1',
      'ed-b-1',
      'ed-a-2'
    ])
  })
})
