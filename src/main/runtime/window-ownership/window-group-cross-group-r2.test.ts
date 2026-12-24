// Real-path state-machine tests for WP3D r2 Group 5: same-window cross-group related views popOut,
// moveIntoTabWindow duplicate folding, and partial multi-group moveBack without emptyGroups.

import { describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { wt } from '../../../shared/window-ownership/window-ownership.test-fixture'
import type { TabViewStateSnapshotV1 } from '../../../shared/window-ownership/tab-view-state-handoff'
import { isPathInsideWorkspaceRoot } from '../../../shared/window-ownership/window-open-file'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import type { ReleaseEditorDraftEntry } from '../../../shared/window-ownership/window-ownership-contracts'
import {
  emptyModel,
  testContext
} from '../../../shared/workspace-layout/commands/workspace-layout-command.test-fixture'
import { applyLayoutCommand } from '../../../shared/workspace-layout/workspace-layout-commands'
import type {
  LayoutGroup,
  LayoutContentTab,
  WorkspaceLayout
} from '../../../shared/workspace-layout/workspace-layout-model'
import {
  partialRuntimeStore,
  storeFolderWorkspace
} from '../construction/test-context/runtime-store-partial-fixture'
import { createRuntimeWindowOwnershipCatalog } from './runtime-window-ownership-catalog'
import { WindowOwnershipService } from './window-ownership'
import type { GroupLayoutCommand } from './window-group-commit'

const WS_KEY = 'repo::/srv/wt'
const LOCAL_WS: WorkspaceIdentity = workspaceIdentityOf(LOCAL_EXECUTION_HOST_ID, WS_KEY)
const FILE_X = '/srv/wt/doc.ts'
const FILE_OTHER = '/srv/wt/other.ts'
const FILE_W = '/srv/wt/win.ts'
const FILE_KEEP_1 = '/srv/wt/keep1.ts'
const FILE_KEEP_2 = '/srv/wt/keep2.ts'

function createLocalCrossGroupHarness(opts?: {
  readonly supportsEmptyGroups?: boolean
  readonly refuseClose?: string
  readonly refuseMove?: boolean
  readonly loseTarget?: boolean
  readonly singleCloseOnly?: boolean
}) {
  let nextGroup = 10
  const liveWindows = new Set<string>([MAIN_WINDOW_KEY])
  let layout: WorkspaceLayout = {
    worktreeId: WS_KEY,
    groups: [],
    tabs: [],
    editorFiles: [
      { filePath: FILE_X, relativePath: 'doc.ts', language: 'ts' },
      { filePath: FILE_OTHER, relativePath: 'other.ts', language: 'ts' },
      { filePath: FILE_W, relativePath: 'win.ts', language: 'ts' },
      { filePath: FILE_KEEP_1, relativePath: 'keep1.ts', language: 'ts' },
      { filePath: FILE_KEEP_2, relativePath: 'keep2.ts', language: 'ts' }
    ],
    editorViews: {}
  }
  let stageFn: ((windowKey: string, transferId: string) => void) | null = null
  const appliedCommands: GroupLayoutCommand[] = []
  const delivered: TabViewStateSnapshotV1[] = []
  let views: TabViewStateSnapshotV1[] = []

  const cloneLayout = (src: WorkspaceLayout): WorkspaceLayout => ({
    ...src,
    groups: src.groups.map((g) => ({ ...g, tabOrder: [...g.tabOrder] })),
    tabs: [...src.tabs],
    editorFiles: [...(src.editorFiles ?? [])],
    editorViews: { ...src.editorViews }
  })

  const applyToLayout = (
    src: WorkspaceLayout,
    cmd: GroupLayoutCommand
  ): { next: WorkspaceLayout; result: { groupId?: string; closed?: string[] } } => {
    const next = cloneLayout(src)
    if (cmd.type === 'createEmptyGroup') {
      next.groups.push({ id: cmd.groupId, tabOrder: [] })
      return { next, result: { groupId: cmd.groupId } }
    }
    if (cmd.type === 'closeEmptyGroup') {
      next.groups = next.groups.filter((g) => g.id !== cmd.groupId)
      return { next, result: {} }
    }
    if (cmd.type === 'splitGroup') {
      const newId = `g-split-${++nextGroup}`
      for (const g of next.groups) {
        g.tabOrder = g.tabOrder.filter((id) => id !== cmd.tabId)
      }
      next.groups = next.groups.filter((g) => g.tabOrder.length > 0)
      next.groups.push({ id: newId, tabOrder: [cmd.tabId] })
      return { next, result: { groupId: newId } }
    }
    if (cmd.type === 'moveTabs') {
      const moving = new Set(cmd.moves.map((m) => m.tabId))
      for (const g of next.groups) {
        g.tabOrder = g.tabOrder.filter((id) => !moving.has(id))
      }
      const target = next.groups.find((g) => g.id === cmd.toGroupId)!
      target.tabOrder.push(...cmd.moves.map((m) => m.tabId))
      next.groups = next.groups.filter((g) => g.tabOrder.length > 0)
      return { next, result: {} }
    }
    if (cmd.type === 'closeTabs') {
      const drop = new Set(cmd.tabIds)
      for (const g of next.groups) {
        g.tabOrder = g.tabOrder.filter((id) => !drop.has(id))
      }
      next.groups = next.groups.filter((g) => g.tabOrder.length > 0)
      next.tabs = next.tabs.filter((t) => !drop.has(t.id))
      return { next, result: { closed: [...cmd.tabIds] } }
    }
    return { next, result: {} }
  }

  const service = new WindowOwnershipService({
    windows: {
      isLive: (k) => liveWindows.has(k),
      isReady: (k) => liveWindows.has(k),
      openWindow: (req) => {
        liveWindows.add(req.windowKey)
        return true
      },
      waitUntilReady: async () => true,
      destroyWindow: (k) => liveWindows.delete(k),
      closeWindow: (k) => liveWindows.delete(k),
      focusWindow: () => true,
      getDocumentGeneration: (key) => (key === MAIN_WINDOW_KEY ? '1:0' : '2:0'),
      sendViewStateHandoff: (_key, handoff) => delivered.push(...handoff.entries),
      requestRelease: async (windowKey, req) => {
        stageFn?.(windowKey, req.transferId)
        return { transferId: req.transferId, heldInput: {}, views }
      },
      notifyReleaseAborted: () => {},
      notifyReleaseSettled: () => {},
      broadcastChanged: () => {},
      sendMoved: () => {},
      sendMoveFailed: () => {},
      getBounds: () => null,
      listRegisteredWindowKeys: () => [...liveWindows]
    },
    ptys: {
      movePtyToWindow: () => true,
      bindPtyToWindow: () => {},
      clearPtyHolder: () => {}
    },
    layout: {
      publishOwnerChange: () => {},
      readWorkspace: (ws) => (ws === LOCAL_WS ? layout : undefined),
      hasLayoutPartition: () => true,
      supportsEmptyGroups: () => opts?.supportsEmptyGroups === true,
      applyInCommit: async (_ws, cmd, commit) => {
        if (
          cmd.type === 'closeTabs' &&
          (cmd.tabIds.length !== 1 || cmd.tabIds[0] === opts?.refuseClose)
        ) {
          return { ok: false, code: 'group_set_changed' }
        }
        appliedCommands.push(cmd)
        if (cmd.type === 'moveTabs' && cmd.editorFolds) {
          if (opts?.singleCloseOnly) {
            return { ok: false, code: 'group_set_changed' }
          }
          const applied = applyLayoutCommand(
            { ...emptyModel(), workspaces: { [WS_KEY]: layout } },
            {
              ...cmd,
              editorFolds: cmd.editorFolds.map((fold) =>
                fold.tabId === opts?.refuseClose ? { ...fold, fromGroupId: 'stale' } : fold
              )
            },
            testContext()
          )
          if (!applied.ok) {
            return applied
          }
          const next = applied.model.workspaces[WS_KEY]
          if (opts?.loseTarget) {
            for (const key of liveWindows) {
              if (key !== MAIN_WINDOW_KEY) {
                liveWindows.delete(key)
              }
            }
          }
          if (!next || opts?.refuseMove || !commit(applied.result, next)) {
            return { ok: false, code: 'group_set_changed' }
          }
          layout = next
          return { ok: true, result: applied.result }
        }
        if (cmd.type === 'moveTabs' && opts?.refuseMove) {
          return { ok: false, code: 'group_set_changed' }
        }
        const { next, result } = applyToLayout(layout, cmd)
        if (!commit(result, next)) {
          return { ok: false, code: 'group_set_changed' }
        }
        layout = next
        return { ok: true, result }
      }
    },
    catalog: {
      getMembershipInput: () => ({
        rows: [wt(WS_KEY, 'repo', { hostId: LOCAL_EXECUTION_HOST_ID, instanceId: 'i1' })]
      }),
      getRestoreCatalogSnapshot: () => ({
        registeredProjects: new Set(),
        existingFolderWorkspaces: new Set()
      }),
      hasProject: () => true,
      findWorkspaceRow: () => ({ exists: true, isArchived: false }),
      getMainActiveWorkspace: () => null,
      getMainActiveRepoId: () => null
    }
  })

  const setLayout = (
    groups: LayoutGroup[],
    tabs: Pick<LayoutContentTab, 'id' | 'kind' | 'entityId'>[],
    editorViews?: WorkspaceLayout['editorViews']
  ) => {
    layout = {
      ...layout,
      groups,
      tabs: tabs.map((tab, createdAt) => ({ ...tab, createdAt, customTitle: null, color: null })),
      editorViews: editorViews ?? {}
    }
  }
  return {
    service,
    liveWindows,
    appliedCommands,
    delivered,
    setViews: (entries: TabViewStateSnapshotV1[]) => {
      views = entries
    },
    getLayout: () => layout,
    setLayout,
    setStageFn: (fn: (windowKey: string, transferId: string) => void) => {
      stageFn = fn
    }
  }
}

const DIFF_VIEW = {
  file: { filePath: FILE_X, relativePath: 'doc.ts', worktreeId: WS_KEY, language: 'ts' },
  view: { mode: 'diff' as const, diffSource: 'unstaged' as const }
}

function localDirtyEntry(
  mode: 'edit' | 'diff',
  tabIds: string[],
  text: string
): ReleaseEditorDraftEntry {
  return {
    kind: 'dirty',
    authority: 'local',
    workspaceIdentity: LOCAL_WS,
    environmentId: null,
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    worktreeId: WS_KEY,
    filePath: FILE_X,
    relativePath: 'doc.ts',
    language: 'ts',
    mode,
    tabIds,
    dirtyDraftContent: text,
    lastKnownDiskSignature: 'sig-local'
  }
}

it('resolves the folder workspace root for file placement only on its owning host', () => {
  const folder = storeFolderWorkspace({
    id: 'docs',
    projectGroupId: 'project',
    folderPath: '/srv/docs',
    executionHostId: 'runtime:remote'
  })
  const store = partialRuntimeStore({
    getFolderWorkspace: (id) => (id === folder.id ? folder : undefined)
  })
  const catalog = createRuntimeWindowOwnershipCatalog({
    getStore: () => store,
    getWorkspaceRows: () => null,
    getPairedServerRows: () => null,
    getCachedResolvedWorktrees: () => undefined,
    getOwnInstallationId: () => undefined
  })
  const key = folderWorkspaceKey(folder.id)
  const row = catalog.findWorkspaceRow('runtime:remote', key)
  expect(isPathInsideWorkspaceRoot('/srv/docs/a.ts', row.path)).toBe(true)
  expect(isPathInsideWorkspaceRoot('/srv/docs-other/a.ts', row.path)).toBe(false)
  expect(catalog.findWorkspaceRow(LOCAL_EXECUTION_HOST_ID, key).exists).toBe(false)
})

describe('WP3D r2 Group 5: same-window cross-group related moves and partial multi-group moveBack', () => {
  it('pops out a lone dirty unstaged Diff group alongside its same-window cross-group edit view without split_writable_owners', async () => {
    const h = createLocalCrossGroupHarness({ supportsEmptyGroups: false })
    h.setLayout(
      [
        { id: 'g-1', tabOrder: ['tab-diff'] },
        { id: 'g-2', tabOrder: ['tab-edit', 'tab-other'] }
      ],
      [
        { id: 'tab-diff', kind: 'diff', entityId: `diff:unstaged:${FILE_X}` },
        { id: 'tab-edit', kind: 'editor', entityId: FILE_X },
        { id: 'tab-other', kind: 'editor', entityId: FILE_OTHER }
      ],
      { 'tab-diff': DIFF_VIEW }
    )
    h.setStageFn((windowKey, transferId) => {
      expect(
        h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
          transferId,
          entries: [localDirtyEntry('diff', ['tab-diff'], 'dirty-diff-cross-group')]
        })
      ).toEqual({ ok: true })
    })

    const res = await h.service.groups.claimTab(
      { kind: 'tab', hostId: LOCAL_EXECUTION_HOST_ID, workspaceKey: WS_KEY, tabId: 'tab-diff' },
      'new-window',
      { cause: 'user' }
    )
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-diff')).toBe(res.windowKey)
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-edit')).toBe(res.windowKey)
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-other')).toBe(MAIN_WINDOW_KEY)
      const handed = h.service.draftHandoff.readActiveLocalDraftsForWindow(res.windowKey, WS_KEY)
      expect(Object.values(handed ?? {})[0]?.dirtyDraftContent).toBe('dirty-diff-cross-group')
    }
  })

  it('claims multiple complete cross-group related groups atomically in one popOut commit', async () => {
    const h = createLocalCrossGroupHarness({ supportsEmptyGroups: false })
    h.setLayout(
      [
        { id: 'g-1', tabOrder: ['tab-diff'] },
        { id: 'g-2', tabOrder: ['tab-edit'] }
      ],
      [
        { id: 'tab-diff', kind: 'diff', entityId: `diff:unstaged:${FILE_X}` },
        { id: 'tab-edit', kind: 'editor', entityId: FILE_X }
      ],
      { 'tab-diff': DIFF_VIEW }
    )
    h.setStageFn((windowKey, transferId) => {
      expect(
        h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
          transferId,
          entries: [localDirtyEntry('diff', ['tab-diff'], 'dirty-two-whole')]
        })
      ).toEqual({ ok: true })
    })
    const res = await h.service.groups.claimTab(
      { kind: 'tab', hostId: LOCAL_EXECUTION_HOST_ID, workspaceKey: WS_KEY, tabId: 'tab-diff' },
      'new-window',
      { cause: 'user' }
    )
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-diff')).toBe(res.windowKey)
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-edit')).toBe(res.windowKey)
      const handed = h.service.draftHandoff.readActiveLocalDraftsForWindow(res.windowKey, WS_KEY)
      expect(Object.values(handed ?? {})[0]?.dirtyDraftContent).toBe('dirty-two-whole')
    }
  })

  async function moveDuplicateViews(opts?: {
    popOut?: boolean
    targetHasView?: boolean
    loseTarget?: boolean
    refuseClose?: string
    singleCloseOnly?: boolean
    refuseMove?: boolean
  }) {
    const h = createLocalCrossGroupHarness({ supportsEmptyGroups: false, ...opts })
    h.setLayout(
      [{ id: 'g-1', tabOrder: ['tab-e1'] }],
      [{ id: 'tab-e1', kind: 'editor', entityId: FILE_X }]
    )
    const source = await h.service.groups.claimGroup(
      { kind: 'group', hostId: LOCAL_EXECUTION_HOST_ID, workspaceKey: WS_KEY, groupId: 'g-1' },
      'new-window',
      { cause: 'user' }
    )
    if (!source.ok) {
      throw new Error(source.code)
    }
    h.setStageFn((windowKey, transferId) => {
      expect(
        h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
          transferId,
          entries: [localDirtyEntry('edit', ['tab-e1'], 'dirty-dup-join')]
        })
      ).toEqual({ ok: true })
    })
    await h.service.release(source.windowKey)
    h.setStageFn(() => {})
    const sourceDraft = () =>
      h.service.draftHandoff.readActiveLocalDraftsForWindow(MAIN_WINDOW_KEY, WS_KEY)
    const beforeDraft = structuredClone(sourceDraft())
    expect(Object.values(beforeDraft ?? {})[0]?.dirtyDraftContent).toBe('dirty-dup-join')
    expect(Object.values(beforeDraft ?? {})[0]?.handoffToken).toBeDefined()
    h.setLayout(
      [
        { id: 'g-1', tabOrder: ['tab-e1'] },
        { id: 'g-2', tabOrder: ['tab-e2', 'tab-other'] },
        { id: 'g-3', tabOrder: ['tab-e3'] },
        { id: 'g-w', tabOrder: ['tab-w'] }
      ],
      [
        { id: 'tab-e1', kind: 'editor', entityId: FILE_X },
        { id: 'tab-e2', kind: 'editor', entityId: FILE_X },
        { id: 'tab-e3', kind: 'editor', entityId: FILE_X },
        { id: 'tab-other', kind: 'editor', entityId: FILE_OTHER },
        { id: 'tab-w', kind: 'editor', entityId: FILE_W }
      ]
    )
    const claimedW = await h.service.groups.claimGroup(
      { kind: 'group', hostId: LOCAL_EXECUTION_HOST_ID, workspaceKey: WS_KEY, groupId: 'g-w' },
      'new-window',
      { cause: 'user' }
    )
    expect(claimedW.ok).toBe(true)
    const winT = claimedW.ok ? claimedW.windowKey : ''
    if (opts?.targetHasView) {
      const targetTab = h.getLayout().tabs.find((tab) => tab.id === 'tab-w')!
      targetTab.entityId = FILE_X
    }
    if (opts?.popOut) {
      h.getLayout().groups[0]!.tabOrder.push('tab-keep-1')
      h.getLayout().tabs.push({
        id: 'tab-keep-1',
        kind: 'editor',
        entityId: FILE_KEEP_1,
        createdAt: 9,
        customTitle: null,
        color: null
      })
    }
    expect(h.getLayout().groups.find((g) => g.id === 'g-2')?.tabOrder).toEqual([
      'tab-e2',
      'tab-other'
    ])
    h.setStageFn((windowKey, transferId) => {
      expect(
        h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
          transferId,
          entries: [localDirtyEntry('edit', ['tab-e1', 'tab-e2', 'tab-e3'], 'dirty-dup-join')]
        })
      ).toEqual({ ok: true })
    })

    const before = structuredClone(h.getLayout())
    h.setViews(
      ['tab-e1', 'tab-e2', 'tab-e3'].map((tabId, index) => ({
        ref: {
          display: LOCAL_WS,
          tabId,
          entityId: FILE_X,
          kind: 'code',
          contentKey: `edit:${FILE_X}`
        },
        mode: 'edit',
        anchor: { kind: 'code', firstVisibleLine: 51 + index, firstVisibleDeltaTop: 0 }
      }))
    )
    const res = await h.service.groups.moveTabs(
      {
        hostId: LOCAL_EXECUTION_HOST_ID,
        workspaceKey: WS_KEY,
        tabIds: ['tab-e1'],
        target: opts?.popOut ? 'new-window' : { windowKey: winT }
      },
      { cause: 'user' }
    )
    return { h, res, winT, before, beforeDraft, sourceDraft }
  }

  it('preserves all duplicate views and the source handoff if the destination move fails', async () => {
    const { h, res, winT, before, beforeDraft, sourceDraft } = await moveDuplicateViews({
      refuseMove: true
    })
    expect(res.ok).toBe(false)
    expect(h.getLayout()).toEqual(before)
    expect(h.delivered).toEqual([])
    expect(sourceDraft()).toEqual(beforeDraft)
    expect(h.service.draftHandoff.readActiveLocalDraftsForWindow(winT, WS_KEY)).toBeUndefined()
  })

  it('keeps the existing target view and its position on a fold-only move', async () => {
    const { h, res, winT } = await moveDuplicateViews({ targetHasView: true })
    expect(res.ok).toBe(true)
    expect(
      h
        .getLayout()
        .tabs.filter((tab) => tab.entityId === FILE_X)
        .map((tab) => tab.id)
    ).toEqual(['tab-w'])
    expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-w')).toBe(winT)
    expect(h.delivered).toEqual([])
    const handed = h.service.draftHandoff.readActiveLocalDraftsForWindow(winT, WS_KEY)
    expect(Object.values(handed ?? {})[0]?.dirtyDraftContent).toBe('dirty-dup-join')
  })

  it('splits and folds into a new tab window without leaving a duplicate on Main', async () => {
    const { h, res } = await moveDuplicateViews({ popOut: true })
    if (!res.ok) {
      throw new Error(res.code)
    }
    expect(
      h
        .getLayout()
        .tabs.filter((tab) => tab.entityId === FILE_X)
        .map((tab) => tab.id)
    ).toEqual(['tab-e1'])
    expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-e1')).toBe(res.windowKey)
    expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-keep-1')).toBe(MAIN_WINDOW_KEY)
    const handed = h.service.draftHandoff.readActiveLocalDraftsForWindow(res.windowKey, WS_KEY)
    expect(Object.values(handed ?? {})[0]?.dirtyDraftContent).toBe('dirty-dup-join')
  })

  it('vetoes the whole write if the receiving window closes before commit', async () => {
    const { h, res, before, beforeDraft, sourceDraft } = await moveDuplicateViews({
      loseTarget: true
    })
    expect(res.ok).toBe(false)
    expect(h.getLayout()).toEqual(before)
    expect(h.delivered).toEqual([])
    expect(sourceDraft()).toEqual(beforeDraft)
  })

  it('retains the original strips and source draft when the second duplicate close is refused', async () => {
    const { h, res, winT, before, beforeDraft, sourceDraft } = await moveDuplicateViews({
      refuseClose: 'tab-e3'
    })
    expect(res.ok).toBe(false)
    expect(h.getLayout()).toEqual(before)
    for (const id of ['tab-e1', 'tab-e2', 'tab-e3']) {
      expect(h.service.groups.ownerOfTab(LOCAL_WS, id)).toBe(MAIN_WINDOW_KEY)
    }
    expect(sourceDraft()).toEqual(beforeDraft)
    expect(h.service.draftHandoff.readActiveLocalDraftsForWindow(winT, WS_KEY)).toBeUndefined()
  })

  it('refuses a multi-fold before changing a layout that can only close one tab at a time', async () => {
    const { h, res, before, sourceDraft, beforeDraft } = await moveDuplicateViews({
      singleCloseOnly: true
    })
    expect(res.ok).toBe(false)
    expect(h.getLayout()).toEqual(before)
    expect(sourceDraft()).toEqual(beforeDraft)
  })

  it('folds same-kind duplicate views across same-window groups before moving into an existing tab window', async () => {
    const { h, res, winT } = await moveDuplicateViews()
    expect(res.ok).toBe(true)
    expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-e1')).toBe(winT)
    expect(h.getLayout().tabs.some((t) => t.id === 'tab-e2')).toBe(false)
    expect(h.getLayout().tabs.some((t) => t.id === 'tab-e3')).toBe(false)
    expect(h.getLayout().groups.find((g) => g.id === 'g-w')?.tabOrder).toEqual(['tab-w', 'tab-e1'])
    expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-other')).toBe(MAIN_WINDOW_KEY)
    const handed = h.service.draftHandoff.readActiveLocalDraftsForWindow(winT, WS_KEY)
    expect(Object.values(handed ?? {})[0]?.dirtyDraftContent).toBe('dirty-dup-join')
    expect(h.delivered).toMatchObject([
      { ref: { tabId: 'tab-e1' }, anchor: { firstVisibleLine: 51 } }
    ])
  })

  it('atomically moves partial multi-group related tabs back to Main without supportsEmptyGroups (whole+partial and partial+partial)', async () => {
    for (const [label, initialGroups] of [
      [
        'whole+partial',
        [
          { id: 'g-1', tabOrder: ['tab-diff'] },
          { id: 'g-2', tabOrder: ['tab-edit', 'tab-keep-2'] }
        ]
      ],
      [
        'partial+partial',
        [
          { id: 'g-1', tabOrder: ['tab-diff', 'tab-keep-1'] },
          { id: 'g-2', tabOrder: ['tab-edit', 'tab-keep-2'] }
        ]
      ]
    ] as const) {
      const h = createLocalCrossGroupHarness({ supportsEmptyGroups: false })
      // Claim g-1 and g-2 into winTab first, then arrange the multi-group related tabs inside winTab
      // (as when the user splits an unstaged Diff and its edit view across two panes of a tab window).
      h.setLayout(
        [
          { id: 'g-1', tabOrder: ['tab-keep-1'] },
          { id: 'g-2', tabOrder: ['tab-keep-2'] }
        ],
        [
          { id: 'tab-keep-1', kind: 'editor', entityId: FILE_KEEP_1 },
          { id: 'tab-keep-2', kind: 'editor', entityId: FILE_KEEP_2 }
        ]
      )
      const firstClaim = await h.service.groups.claimGroup(
        { kind: 'group', hostId: LOCAL_EXECUTION_HOST_ID, workspaceKey: WS_KEY, groupId: 'g-1' },
        'new-window',
        { cause: 'user' }
      )
      expect(firstClaim.ok).toBe(true)
      const winTab = firstClaim.ok ? firstClaim.windowKey : ''
      const secondClaim = await h.service.groups.claimGroup(
        { kind: 'group', hostId: LOCAL_EXECUTION_HOST_ID, workspaceKey: WS_KEY, groupId: 'g-2' },
        { windowKey: winTab },
        { cause: 'user' }
      )
      expect(secondClaim.ok).toBe(true)
      h.setLayout(
        initialGroups.map((g) => ({ id: g.id, tabOrder: [...g.tabOrder] })),
        [
          { id: 'tab-diff', kind: 'diff', entityId: `diff:unstaged:${FILE_X}` },
          { id: 'tab-edit', kind: 'editor', entityId: FILE_X },
          ...(label === 'partial+partial'
            ? [{ id: 'tab-keep-1', kind: 'editor' as const, entityId: FILE_KEEP_1 }]
            : []),
          { id: 'tab-keep-2', kind: 'editor', entityId: FILE_KEEP_2 }
        ],
        { 'tab-diff': DIFF_VIEW }
      )
      if (label === 'partial+partial') {
        expect(h.getLayout().groups.find((g) => g.id === 'g-1')?.tabOrder).toEqual([
          'tab-diff',
          'tab-keep-1'
        ])
      }
      expect(h.getLayout().groups.find((g) => g.id === 'g-2')?.tabOrder).toEqual([
        'tab-edit',
        'tab-keep-2'
      ])
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-diff')).toBe(winTab)
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-edit')).toBe(winTab)

      h.setStageFn((windowKey, transferId) => {
        expect(
          h.service.draftHandoff.acceptReleaseDrafts(windowKey, {
            transferId,
            entries: [localDirtyEntry('diff', ['tab-diff'], `dirty-back-${label}`)]
          })
        ).toEqual({ ok: true })
      })

      const back = await h.service.groups.moveTabs(
        {
          hostId: LOCAL_EXECUTION_HOST_ID,
          workspaceKey: WS_KEY,
          tabIds: ['tab-diff'],
          target: { windowKey: MAIN_WINDOW_KEY }
        },
        { cause: 'user' }
      )
      expect(back.ok).toBe(true)
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-diff')).toBe(MAIN_WINDOW_KEY)
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-edit')).toBe(MAIN_WINDOW_KEY)
      if (label === 'partial+partial') {
        expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-keep-1')).toBe(winTab)
      }
      expect(h.service.groups.ownerOfTab(LOCAL_WS, 'tab-keep-2')).toBe(winTab)
      const handed = h.service.draftHandoff.readActiveLocalDraftsForWindow(MAIN_WINDOW_KEY, WS_KEY)
      expect(Object.values(handed ?? {})[0]?.dirtyDraftContent).toBe(`dirty-back-${label}`)
    }
  })
})
