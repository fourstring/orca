import { describe, expect, it } from 'vitest'
import {
  BackendWindowHostActionSchema,
  BackendWindowHostCoreCallSchema,
  BackendWindowReleaseResultSchema,
  BackendWindowVisibilityStateSchema
} from '../../../shared/backend/backend-window-host-contract'
import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import {
  TAB_VIEW_STATE_LIMITS,
  sanitizeTabViewStateSnapshot,
  sanitizeTabViewStateSnapshots,
  type TabViewStateHandoffV1,
  type TabViewStateSnapshotV1
} from '../../../shared/window-ownership/tab-view-state-handoff'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import { parseSerializableOwnershipReleaseResponse } from '../../window/ownership/ownership-release-response-parser'
import {
  PENDING_VIEW_STATE_TTL_MS,
  WindowViewStateHandoffCoordinator
} from './window-view-state-handoff'
import { WindowOwnershipService } from './window-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'

const ENV = 'env-view-1'
const HOST = toRuntimeExecutionHostId(ENV)
const WS_KEY = 'repo::/srv/ws'
const WS: WorkspaceIdentity = workspaceIdentityOf(HOST, WS_KEY)

function makeLayout(
  groups: WorkspaceLayout['groups'],
  tabs: WorkspaceLayout['tabs']
): WorkspaceLayout {
  return { worktreeId: WS_KEY, groups, tabs, editorFiles: [], editorViews: {} }
}

function codeSnapshot(
  tabId: string,
  line: number,
  entityId = `/srv/ws/${tabId}.ts`,
  contentKey = `edit:${tabId}`
): TabViewStateSnapshotV1 {
  return {
    ref: { display: WS, tabId, entityId, kind: 'code', contentKey },
    mode: 'edit',
    anchor: {
      kind: 'code',
      firstVisibleLine: line,
      firstVisibleDeltaTop: -4,
      scrollLeft: 12,
      selections: [
        {
          selectionStartLineNumber: line + 2,
          selectionStartColumn: 5,
          positionLineNumber: line + 2,
          positionColumn: 5
        }
      ],
      foldedRanges: [{ startLineNumber: 10, endLineNumber: 25 }]
    }
  }
}

describe('TabViewStateHandoff codec, bounds, and Backend schema parity', () => {
  it('whitelists valid fields, strips unknown secrets/bodies, bounds counts/bytes, and isolates WP3D release parsing', () => {
    const dirtyInput = {
      ref: {
        display: WS,
        tabId: 'tab-1',
        entityId: '/srv/ws/a.ts',
        kind: 'code',
        contentKey: 'k1',
        serverWindowId: 99
      },
      mode: 'edit',
      anchor: {
        kind: 'code',
        firstVisibleLine: 459,
        firstVisibleDeltaTop: -6,
        scrollLeft: 20,
        fallbackScrollTop: Number.NaN,
        rawBody: 'SECRET_UNSAVED_BODY',
        modelUri: 'file:///secret.ts'
      },
      extraBody: 'SHOULD_BE_STRIPPED'
    }
    const clean = sanitizeTabViewStateSnapshot(dirtyInput)
    expect(clean).toEqual({
      ref: {
        display: WS,
        tabId: 'tab-1',
        entityId: '/srv/ws/a.ts',
        kind: 'code',
        contentKey: 'k1'
      },
      mode: 'edit',
      anchor: { kind: 'code', firstVisibleLine: 459, firstVisibleDeltaTop: -6, scrollLeft: 20 }
    })
    expect(JSON.stringify(clean)).not.toContain('SECRET_UNSAVED_BODY')
    expect(JSON.stringify(clean)).not.toContain('serverWindowId')

    // Rejects non-finite/invalid snapshots and bounds snapshot count.
    const overflow = Array.from(
      { length: TAB_VIEW_STATE_LIMITS.maxEntriesPerRelease + 10 },
      (_, i) => codeSnapshot(`tab-${i}`, i + 1)
    )
    expect(sanitizeTabViewStateSnapshots(overflow).length).toBe(
      TAB_VIEW_STATE_LIMITS.maxEntriesPerRelease
    )

    // Corrupt views never fail WP3D release parsing or alter flushIncomplete / heldInput.
    const parsed = parseSerializableOwnershipReleaseResponse({
      transferId: 'tx-1',
      heldInput: { 'pty-1': [{ data: 'abc', inputKind: 'driving' }] },
      flushIncomplete: true,
      views: [
        { broken: true },
        { v: 1, ref: { display: WS, tabId: '', kind: 'code', contentKey: 'x' } },
        clean
      ]
    })
    expect(parsed).toEqual({
      transferId: 'tx-1',
      heldInput: { 'pty-1': [{ data: 'abc', inputKind: 'driving' }] },
      flushIncomplete: true,
      views: [clean]
    })

    // Dual-deployment Backend contract schemas accept docGeneration, views, viewStateHandoff, and core calls.
    expect(
      BackendWindowVisibilityStateSchema.safeParse({
        live: true,
        visible: true,
        focused: true,
        battery: false,
        windows: [
          {
            windowKey: MAIN_WINDOW_KEY,
            kind: 'main',
            rendererId: 1,
            docGeneration: 3,
            windowId: 10,
            crashed: false,
            focused: true
          }
        ]
      }).success
    ).toBe(true)
    expect(
      BackendWindowReleaseResultSchema.safeParse({
        rendererId: 1,
        sourceDoc: '1:3',
        response: { transferId: 'tx-1', heldInput: {}, views: [clean] }
      }).success
    ).toBe(true)
    const envelope: TabViewStateHandoffV1 = {
      v: 1,
      transferId: 'tx-1',
      seq: 1,
      fromDoc: '1:3',
      toDoc: '2:0',
      workspaces: [WS],
      entries: [{ ...clean!, handoffSeq: 1 }]
    }
    expect(
      BackendWindowHostActionSchema.safeParse({
        type: 'viewStateHandoff',
        windowKey: 'win-2',
        handoff: envelope
      }).success
    ).toBe(true)
    expect(
      BackendWindowHostCoreCallSchema.safeParse({
        call: 'queryPendingViewStateHandoffs',
        args: { windowKey: 'win-2', docGeneration: '2:0', tabs: [{ display: WS, tabId: 'tab-1' }] }
      }).success
    ).toBe(true)
    expect(
      BackendWindowHostCoreCallSchema.safeParse({
        call: 'settleViewStateHandoff',
        args: {
          windowKey: 'win-2',
          docGeneration: '2:0',
          settlement: {
            transferId: 'tx-1',
            seq: 1,
            display: WS,
            tabId: 'tab-1',
            outcome: 'consumed'
          }
        }
      }).success
    ).toBe(true)
  })
})

describe('WindowOwnershipService view-state handoff state machine', () => {
  function createHarness() {
    const liveWindows = new Set<string>([MAIN_WINDOW_KEY])
    const docs = new Map<string, string>([[MAIN_WINDOW_KEY, '1:0']])
    const delivered: { readonly windowKey: string; readonly handoff: TabViewStateHandoffV1 }[] = []
    let currentLayout: WorkspaceLayout = makeLayout(
      [
        { id: 'g1', tabOrder: ['tab-1'] },
        { id: 'g2', tabOrder: ['tab-2', 'tab-3'] }
      ],
      [
        {
          id: 'tab-1',
          kind: 'editor',
          entityId: '/srv/ws/a.ts',
          createdAt: 1,
          customTitle: null,
          color: null
        },
        {
          id: 'tab-2',
          kind: 'editor',
          entityId: '/srv/ws/b.ts',
          createdAt: 2,
          customTitle: null,
          color: null
        },
        {
          id: 'tab-3',
          kind: 'editor',
          entityId: '/srv/ws/c.ts',
          createdAt: 3,
          customTitle: null,
          color: null
        }
      ]
    )
    let applyCalls = 0
    let nextReleaseViews: (windowKey: string) => TabViewStateSnapshotV1[] = () => []
    let nextReleaseIncomplete = false
    let nextApplyResult: 'ok' | 'unconfirmed' | 'fold-tab-2' = 'ok'

    const service = new WindowOwnershipService()
    const ports: Partial<WindowOwnershipPorts> = {
      windows: {
        isLive: (k) => liveWindows.has(k),
        isReady: (k) => liveWindows.has(k),
        getDocumentGeneration: (k) => docs.get(k) ?? '0:0',
        openWindow: ({ windowKey }) => {
          liveWindows.add(windowKey)
          docs.set(windowKey, `${liveWindows.size}:0`)
          return true
        },
        waitUntilReady: async () => true,
        destroyWindow: (k) => void liveWindows.delete(k),
        closeWindow: () => {},
        focusWindow: () => true,
        requestRelease: async (windowKey, request) => ({
          transferId: request.transferId,
          heldInput: {},
          sourceDoc: docs.get(windowKey) ?? '0:0',
          ...(nextReleaseIncomplete ? { flushIncomplete: true } : {}),
          views: nextReleaseViews(windowKey)
        }),
        notifyReleaseAborted: () => {},
        broadcastChanged: () => {},
        sendMoved: () => {},
        sendMoveFailed: () => {},
        sendViewStateHandoff: (windowKey, handoff) => {
          delivered.push({ windowKey, handoff })
        },
        getBounds: () => null,
        listRegisteredWindowKeys: () => [...liveWindows]
      },
      layout: {
        publishOwnerChange: () => {},
        readWorkspace: (ws) => (ws === WS ? currentLayout : undefined),
        hasLayoutPartition: (ws) => ws === WS,
        applyInCommit: async (_ws, _cmd, onCommit) => {
          applyCalls += 1
          if (nextApplyResult === 'unconfirmed') {
            return { ok: false, code: 'other_partition', unconfirmed: true }
          }
          if (nextApplyResult === 'fold-tab-2') {
            currentLayout = makeLayout(
              [{ id: 'g1', tabOrder: ['tab-1'] }],
              [
                {
                  id: 'tab-1',
                  kind: 'editor',
                  entityId: '/srv/ws/a.ts',
                  createdAt: 1,
                  customTitle: null,
                  color: null
                }
              ]
            )
          }
          const ok = onCommit({ tabId: 'tab-2', groupId: 'g-split' }, currentLayout)
          return ok
            ? { ok: true, result: { tabId: 'tab-2', groupId: 'g-split' } }
            : { ok: false, code: 'window_not_owned' }
        }
      },
      catalog: {
        getMembershipInput: () => ({
          rows: [
            {
              id: WS_KEY,
              repoId: 'repo',
              hostId: HOST,
              instanceId: 'i1',
              displayName: 'ws',
              comment: '',
              linkedIssue: null,
              linkedPR: null,
              linkedLinearIssue: null,
              isArchived: false,
              isUnread: false,
              isPinned: false,
              sortOrder: 0,
              lastActivityAt: 0,
              path: '/srv/ws',
              head: '0000000',
              branch: 'main',
              isBare: false,
              isMainWorktree: true
            }
          ]
        }),
        getRestoreCatalogSnapshot: () => ({
          registeredProjects: new Set(),
          existingFolderWorkspaces: new Set()
        }),
        hasProject: () => false,
        findWorkspaceRow: (hostId, key) => ({
          exists: hostId === HOST && key === WS_KEY,
          isArchived: false
        }),
        getMainActiveWorkspace: () => null,
        getMainActiveRepoId: () => null
      }
    }
    service.setPorts(ports)
    return {
      service,
      liveWindows,
      docs,
      delivered,
      getApplyCalls: () => applyCalls,
      setReleaseViews: (fn: (w: string) => TabViewStateSnapshotV1[]) => {
        nextReleaseViews = fn
      },
      setReleaseIncomplete: (v: boolean) => {
        nextReleaseIncomplete = v
      },
      setApplyResult: (v: 'ok' | 'unconfirmed' | 'fold-tab-2') => {
        nextApplyResult = v
      }
    }
  }

  it('delivers 1-to-1 on whole-group claim-only pop-out without remote writes, inherits on rapid unmounted bounce, and filters pre-write scope', async () => {
    const h = createHarness()
    // Pop out whole group g1 (claim-only, zero remote applyInCommit writes) while forging tab-2 from g2.
    h.setReleaseViews(() => [codeSnapshot('tab-1', 459), codeSnapshot('tab-2', 999)])
    const popped = await h.service.groups.moveTabs(
      { hostId: HOST, workspaceKey: WS_KEY, tabIds: ['tab-1'], target: 'new-window' },
      { cause: 'user' }
    )
    expect(popped.ok).toBe(true)
    if (!popped.ok) {
      return
    }
    expect(h.getApplyCalls()).toBe(0)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0]!.windowKey).toBe(popped.windowKey)
    expect(
      h.delivered[0]!.handoff.entries.map((e) => [
        e.ref.tabId,
        e.anchor?.kind === 'code' ? e.anchor.firstVisibleLine : undefined
      ])
    ).toEqual([['tab-1', 459]])
    const firstSeq = h.delivered[0]!.handoff.entries[0]!.handoffSeq

    // Rapid A->B->A bounce before B mounts/consumes: B returns empty views, Main still inherits line 459 with seq > firstSeq!
    h.setReleaseViews(() => [])
    await h.service.release(popped.windowKey)
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1]!.windowKey).toBe(MAIN_WINDOW_KEY)
    const backAnchor = h.delivered[1]!.handoff.entries[0]!.anchor
    expect(backAnchor?.kind === 'code' ? backAnchor.firstVisibleLine : undefined).toBe(459)
    expect(h.delivered[1]!.handoff.entries[0]!.handoffSeq).toBeGreaterThan(firstSeq)
  })

  it('delivers nothing on aborted/unconfirmed transfers, drops folded duplicates, and purges stale target doc generations & expired TTLs', async () => {
    const h = createHarness()
    // 1. Flush incomplete -> aborts, delivers nothing.
    h.setReleaseIncomplete(true)
    h.setReleaseViews(() => [codeSnapshot('tab-1', 459)])
    const failed = await h.service.groups.moveTabs(
      { hostId: HOST, workspaceKey: WS_KEY, tabIds: ['tab-1'], target: 'new-window' },
      { cause: 'user' }
    )
    expect(failed.ok).toBe(false)
    expect(h.delivered).toHaveLength(0)

    // 2. Successful whole-group pop-out -> verify target docGeneration reload purges stale pending entry & rejects stale settle.
    h.setReleaseIncomplete(false)
    h.setReleaseViews(() => [codeSnapshot('tab-1', 320)])
    const moved = await h.service.groups.moveTabs(
      { hostId: HOST, workspaceKey: WS_KEY, tabIds: ['tab-1'], target: 'new-window' },
      { cause: 'user' }
    )
    expect(moved.ok).toBe(true)
    if (!moved.ok) {
      return
    }
    const targetDoc = h.docs.get(moved.windowKey)!
    const queried = h.service.viewStateHandoff.queryPending(moved.windowKey, targetDoc, [
      { display: WS, tabId: 'tab-1' }
    ])
    expect(queried.status).toBe('entries')
    const entry = queried.status === 'entries' ? queried.handoffs[0]! : null
    const queriedAnchor = entry?.entries[0]?.anchor
    expect(queriedAnchor?.kind === 'code' ? queriedAnchor.firstVisibleLine : undefined).toBe(320)

    // Stale docGeneration settle is rejected; reload clears pending entry.
    expect(
      h.service.viewStateHandoff.settle(moved.windowKey, 'wrong:99', {
        transferId: entry!.transferId,
        seq: entry!.seq,
        display: WS,
        tabId: 'tab-1',
        outcome: 'consumed'
      })
    ).toBe(false)
    h.service.viewStateHandoff.clearStaleDocument(moved.windowKey, 'reloaded:1')
    expect(
      h.service.viewStateHandoff.queryPending(moved.windowKey, targetDoc, [
        { display: WS, tabId: 'tab-1' }
      ])
    ).toEqual({ status: 'none' })

    // 3. Unconfirmed remote apply when splitting tab-2 out of 2-tab group g2 delivers nothing!
    h.setApplyResult('unconfirmed')
    h.setReleaseViews(() => [codeSnapshot('tab-2', 190)])
    const unconfirmed = await h.service.groups.moveTabs(
      {
        hostId: HOST,
        workspaceKey: WS_KEY,
        tabIds: ['tab-2'],
        target: 'new-window'
      },
      { cause: 'user' }
    )
    expect(unconfirmed.ok).toBe(false)
    expect(h.getApplyCalls()).toBe(1)
    expect(h.delivered).toHaveLength(1)

    // 4. Folded duplicate vanished tab is dropped and never overwrites surviving tab; TTL expires pending entries.
    h.setApplyResult('fold-tab-2')
    h.setReleaseViews(() => [codeSnapshot('tab-2', 888)])
    await h.service.groups.moveTabs(
      { hostId: HOST, workspaceKey: WS_KEY, tabIds: ['tab-2'], target: 'new-window' },
      { cause: 'user' }
    )
    // tab-2 vanished during commit (folded), so nothing was delivered for it!
    expect(h.delivered).toHaveLength(1)

    const coord = new WindowViewStateHandoffCoordinator()
    coord.beginRelease({
      transferId: 'tx-ttl',
      sourceWindowKey: MAIN_WINDOW_KEY,
      fromDoc: '1:0',
      workspaces: [WS],
      preWriteTabIdsByWorkspace: new Map([[WS, null]])
    })
    coord.stageReleaseViews('tx-ttl', MAIN_WINDOW_KEY, [codeSnapshot('tab-1', 77)], '1:0')
    coord.commitTransfers({
      transferIds: ['tx-ttl'],
      state: {
        readWorkspace: () => undefined,
        closingWindows: new Set()
      } as never,
      ports: {
        windows: {
          isLive: () => true,
          getDocumentGeneration: () => '2:0'
        }
      } as never,
      applicableChanges: [
        { workspace: WS, fromWindowKey: MAIN_WINDOW_KEY, toWindowKey: 'win-ttl' }
      ],
      changedWorkspaces: new Set([WS]),
      now: 1_000
    })
    expect(
      coord.queryPending('win-ttl', '2:0', [{ display: WS, tabId: 'tab-1' }], 1_000).status
    ).toBe('entries')
    expect(
      coord.queryPending(
        'win-ttl',
        '2:0',
        [{ display: WS, tabId: 'tab-1' }],
        1_000 + PENDING_VIEW_STATE_TTL_MS
      )
    ).toEqual({ status: 'none' })

    // Stale target docGeneration at actual send point must NOT push or store handoff.
    const staleSends: TabViewStateHandoffV1[] = []
    let docCalls = 0
    coord.beginRelease({
      transferId: 'tx-stale-doc',
      sourceWindowKey: MAIN_WINDOW_KEY,
      fromDoc: '1:0',
      workspaces: [WS],
      preWriteTabIdsByWorkspace: new Map([[WS, null]])
    })
    coord.stageReleaseViews('tx-stale-doc', MAIN_WINDOW_KEY, [codeSnapshot('tab-1', 88)], '1:0')
    coord.commitTransfers({
      transferIds: ['tx-stale-doc'],
      state: {
        readWorkspace: () => undefined,
        closingWindows: new Set()
      } as never,
      ports: {
        windows: {
          isLive: () => true,
          getDocumentGeneration: () => {
            docCalls += 1
            return docCalls === 1 ? '2:0' : '2:1'
          },
          sendViewStateHandoff: (_w: string, h: TabViewStateHandoffV1) => staleSends.push(h)
        }
      } as never,
      applicableChanges: [
        { workspace: WS, fromWindowKey: MAIN_WINDOW_KEY, toWindowKey: 'win-ttl' }
      ],
      changedWorkspaces: new Set([WS]),
      now: 2_000
    })
    expect(staleSends).toHaveLength(0)
    expect(coord.queryPending('win-ttl', '2:0', [{ display: WS, tabId: 'tab-1' }], 2_000)).toEqual({
      status: 'none'
    })
  })

  it('reconciles unconfirmed remote clean-file view states once on same-pairing reconnect and drops unmoved/pairing-changed entries', () => {
    const coord = new WindowViewStateHandoffCoordinator()
    const delivered: { windowKey: string; handoff: TabViewStateHandoffV1 }[] = []
    const statusIdentity = 'rt-1:rev-1'
    const ports = {
      windows: {
        isLive: () => true,
        getDocumentGeneration: (w: string) => (w === MAIN_WINDOW_KEY ? '1:0' : '2:0'),
        sendViewStateHandoff: (windowKey: string, handoff: TabViewStateHandoffV1) =>
          delivered.push({ windowKey, handoff })
      },
      layout: {
        editorDrafts: {
          getRemoteSessionMeta: () => ({ statusIdentity, epoch: 'ep-1', seq: 1 })
        }
      }
    } as never
    const state = {
      closingWindows: new Set<string>(),
      applied: new Map<WorkspaceIdentity, string>([[WS, MAIN_WINDOW_KEY]]),
      appliedGroups: new Map<WorkspaceIdentity, Map<string, string>>([
        [WS, new Map([['g-2', 'win-b']])]
      ]),
      readWorkspace: () => undefined
    } as never
    const movedLayout = makeLayout(
      [
        { id: 'g-1', tabOrder: ['tab-keep'] },
        { id: 'g-2', tabOrder: ['tab-w', 'tab-1'] }
      ],
      [
        {
          id: 'tab-keep',
          kind: 'editor',
          entityId: '/srv/ws/k.ts',
          createdAt: 1,
          customTitle: null,
          color: null
        },
        {
          id: 'tab-w',
          kind: 'editor',
          entityId: '/srv/ws/w.ts',
          createdAt: 2,
          customTitle: null,
          color: null
        },
        {
          id: 'tab-1',
          kind: 'editor',
          entityId: '/srv/ws/tab-1.ts',
          createdAt: 3,
          customTitle: null,
          color: null
        }
      ]
    )
    const unmovedLayout = makeLayout(
      [
        { id: 'g-1', tabOrder: ['tab-keep', 'tab-1'] },
        { id: 'g-2', tabOrder: ['tab-w'] }
      ],
      movedLayout.tabs
    )

    // 1. Clean-file unconfirmed move -> not sent while unconfirmed, delivered once on same-pairing reconnect.
    coord.beginRelease({
      transferId: 'tx-clean-uncertain',
      sourceWindowKey: MAIN_WINDOW_KEY,
      fromDoc: '1:0',
      workspaces: [WS],
      preWriteTabIdsByWorkspace: new Map([[WS, new Set(['tab-1'])]]),
      ports
    })
    coord.stageReleaseViews(
      'tx-clean-uncertain',
      MAIN_WINDOW_KEY,
      [{ ...codeSnapshot('tab-1', 320), diffStyle: 'inline' }],
      '1:0'
    )
    const envs = coord.markReleaseUnconfirmed('tx-clean-uncertain', ports, 1_000)
    expect([...envs]).toEqual([ENV])
    expect(delivered).toHaveLength(0)
    coord.reconcileUncertainRemoteViews({
      envId: ENV,
      statusIdentity,
      touchedWorkspaces: 'all',
      authoritativeForUnmoved: true,
      cache: {
        hadLiveSnapshot: true,
        status: 'live',
        epoch: 'ep-2',
        seq: 1,
        desktopLayout: () => ({ layout: movedLayout })
      },
      state,
      ports,
      now: 2_000
    })
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.windowKey).toBe('win-b')
    expect(delivered[0]!.handoff.entries[0]!.diffStyle).toBe('inline')
    expect(
      delivered[0]!.handoff.entries[0]!.anchor?.kind === 'code'
        ? delivered[0]!.handoff.entries[0]!.anchor.firstVisibleLine
        : undefined
    ).toBe(320)

    // 2. Unmoved authoritative snapshot drops without delivering; changed pairing identity also drops.
    coord.beginRelease({
      transferId: 'tx-unmoved',
      sourceWindowKey: MAIN_WINDOW_KEY,
      fromDoc: '1:0',
      workspaces: [WS],
      preWriteTabIdsByWorkspace: new Map([[WS, new Set(['tab-1'])]]),
      ports
    })
    coord.stageReleaseViews('tx-unmoved', MAIN_WINDOW_KEY, [codeSnapshot('tab-1', 111)], '1:0')
    coord.markReleaseUnconfirmed('tx-unmoved', ports, 3_000)
    coord.reconcileUncertainRemoteViews({
      envId: ENV,
      statusIdentity,
      touchedWorkspaces: 'all',
      authoritativeForUnmoved: true,
      cache: {
        hadLiveSnapshot: true,
        status: 'live',
        epoch: 'ep-3',
        seq: 1,
        desktopLayout: () => ({ layout: unmovedLayout })
      },
      state,
      ports,
      now: 4_000
    })
    expect(delivered).toHaveLength(1)

    coord.beginRelease({
      transferId: 'tx-pairing-changed',
      sourceWindowKey: MAIN_WINDOW_KEY,
      fromDoc: '1:0',
      workspaces: [WS],
      preWriteTabIdsByWorkspace: new Map([[WS, new Set(['tab-1'])]]),
      ports
    })
    coord.stageReleaseViews(
      'tx-pairing-changed',
      MAIN_WINDOW_KEY,
      [codeSnapshot('tab-1', 222)],
      '1:0'
    )
    coord.markReleaseUnconfirmed('tx-pairing-changed', ports, 5_000)
    coord.reconcileUncertainRemoteViews({
      envId: ENV,
      statusIdentity: 'rt-new:rev-2',
      touchedWorkspaces: 'all',
      authoritativeForUnmoved: true,
      cache: {
        hadLiveSnapshot: true,
        status: 'live',
        epoch: 'ep-4',
        seq: 1,
        desktopLayout: () => ({ layout: movedLayout })
      },
      state,
      ports,
      now: 6_000
    })
    expect(delivered).toHaveLength(1)
  })
})
