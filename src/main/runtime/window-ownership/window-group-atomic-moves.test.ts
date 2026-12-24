import { describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { wt } from '../../../shared/window-ownership/window-ownership.test-fixture'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import { WindowOwnershipService } from './window-ownership'
import { resolveDraftTransferDestination } from './window-draft-handoff-resolve'
import type { GroupLayoutCommand } from './window-group-commit'
import { createNoopWindowOwnershipPorts } from './window-ownership-validation'
import { WindowOwnershipState } from './window-ownership-state'

const HOST = LOCAL_EXECUTION_HOST_ID
const WS_KEY = 'repo::/local/wt'
const WS_ID: WorkspaceIdentity = workspaceIdentityOf(HOST, WS_KEY)
const SHARED_PATH = '/local/wt/shared.ts'

function makeRelatedViewsLayout(): WorkspaceLayout {
  return {
    worktreeId: WS_KEY,
    groups: [{ id: 'g-1', tabOrder: ['tab-edit', 'tab-diff', 'tab-keep'] }],
    tabs: [
      {
        id: 'tab-edit',
        kind: 'editor',
        entityId: SHARED_PATH,
        createdAt: 1,
        customTitle: null,
        color: null
      },
      {
        id: 'tab-diff',
        kind: 'diff',
        entityId: `diff:${WS_KEY}:unstaged:${SHARED_PATH}`,
        createdAt: 2,
        customTitle: null,
        color: null
      },
      {
        id: 'tab-keep',
        kind: 'terminal',
        entityId: 'term-1',
        createdAt: 3,
        customTitle: null,
        color: null,
        terminal: { defaultTitle: 'Shell' },
        panes: { root: null }
      }
    ],
    editorFiles: [{ filePath: SHARED_PATH, relativePath: 'shared.ts', language: 'ts' }],
    editorViews: {
      'tab-diff': {
        view: { mode: 'diff', diffSource: 'unstaged' },
        file: {
          worktreeId: WS_KEY,
          filePath: SHARED_PATH,
          relativePath: 'shared.ts',
          language: 'ts'
        }
      }
    }
  }
}

describe('atomic multi-view moves & split-owner veto (WP3D r1 Items 5 & 9)', () => {
  it('uses createEmptyGroup + single atomic moveTabs when supported, and cleans up empty group on moveTabs failure without splitting owners', async () => {
    const layout = makeRelatedViewsLayout()
    const commands: GroupLayoutCommand['type'][] = []
    let failMoveTabs = true
    const liveWindows = new Set<string>([MAIN_WINDOW_KEY, 'win-pop'])
    const service = new WindowOwnershipService()
    service.setPorts({
      windows: {
        isLive: (k) => liveWindows.has(k),
        isReady: (k) => liveWindows.has(k),
        openWindow: ({ windowKey }) => {
          liveWindows.add(windowKey)
          return true
        },
        waitUntilReady: async () => true,
        destroyWindow: (k) => void liveWindows.delete(k),
        closeWindow: () => {},
        focusWindow: () => true,
        requestRelease: async (_w, req) => ({ transferId: req.transferId, heldInput: {} }),
        notifyReleaseAborted: () => {},
        broadcastChanged: () => {},
        sendMoved: () => {},
        sendMoveFailed: () => {},
        getBounds: () => null,
        listRegisteredWindowKeys: () => [...liveWindows]
      },
      layout: {
        publishOwnerChange: () => {},
        readWorkspace: (ws) => (ws === WS_ID ? layout : undefined),
        hasLayoutPartition: (ws) => ws === WS_ID,
        supportsEmptyGroups: () => true,
        applyInCommit: async (_ws, cmd, commit) => {
          if (cmd.type === 'moveTabs' && cmd.editorFolds) {
            return { ok: false, code: 'group_set_changed' }
          }
          commands.push(cmd.type)
          if (cmd.type === 'createEmptyGroup') {
            layout.groups.push({ id: cmd.groupId, tabOrder: [] })
            const ok = commit({ groupId: cmd.groupId }, layout)
            return ok
              ? { ok: true, result: { groupId: cmd.groupId } }
              : { ok: false, code: 'group_set_changed' }
          }
          if (cmd.type === 'closeEmptyGroup') {
            layout.groups = layout.groups.filter((g) => g.id !== cmd.groupId)
            commit({}, layout)
            return { ok: true, result: {} }
          }
          if (cmd.type === 'moveTabs') {
            if (failMoveTabs) {
              return { ok: false, code: 'group_set_changed' }
            }
            const moving = new Set(cmd.moves.map((m) => m.tabId))
            for (const group of layout.groups) {
              group.tabOrder = group.tabOrder.filter((id) => !moving.has(id))
            }
            const target = layout.groups.find((g) => g.id === cmd.toGroupId)
            target?.tabOrder.push(...cmd.moves.map((m) => m.tabId))
            const ok = commit({}, layout)
            return ok ? { ok: true, result: {} } : { ok: false, code: 'group_set_changed' }
          }
          return { ok: false, code: 'group_set_changed' }
        }
      },
      catalog: {
        getMembershipInput: () => ({
          rows: [wt(WS_KEY, 'repo', { hostId: HOST, instanceId: 'i1' })]
        }),
        getRestoreCatalogSnapshot: () => ({
          registeredProjects: new Set(),
          existingFolderWorkspaces: new Set()
        }),
        hasProject: () => false,
        findWorkspaceRow: () => ({ exists: true, isArchived: false }),
        getMainActiveWorkspace: () => null,
        getMainActiveRepoId: () => null
      }
    })

    // A single-close owner cannot stage a split that would require two duplicate closes.
    const original = structuredClone(layout)
    for (const id of ['copy-1', 'copy-2']) {
      layout.groups.push({ id, tabOrder: [id] })
      layout.tabs.push({ ...layout.tabs[0]!, id })
    }
    const before = structuredClone(layout)
    const refused = await service.groups.claimTab(
      { kind: 'tab', hostId: HOST, workspaceKey: WS_KEY, tabId: 'tab-edit' },
      'new-window',
      { cause: 'user' }
    )
    expect(refused.ok).toBe(false)
    expect(layout).toEqual(before)
    expect(commands).toEqual([])
    Object.assign(layout, original)

    // 1. When moveTabs fails, closeEmptyGroup cleans up and BOTH related tabs stay on main.
    const failed = await service.groups.claimTab(
      { kind: 'tab', hostId: HOST, workspaceKey: WS_KEY, tabId: 'tab-edit' },
      'new-window',
      { cause: 'user' }
    )
    expect(failed.ok).toBe(false)
    expect(commands).toEqual(['createEmptyGroup', 'moveTabs', 'closeEmptyGroup'])
    expect(layout.groups).toHaveLength(1)
    expect(service.groups.ownerOfTab(WS_ID, 'tab-edit')).toBe(MAIN_WINDOW_KEY)
    expect(service.groups.ownerOfTab(WS_ID, 'tab-diff')).toBe(MAIN_WINDOW_KEY)

    // 2. When moveTabs succeeds, BOTH edit + unstaged diff move atomically in one moveTabs command.
    commands.length = 0
    failMoveTabs = false
    const succeeded = await service.groups.claimTab(
      { kind: 'tab', hostId: HOST, workspaceKey: WS_KEY, tabId: 'tab-edit' },
      'new-window',
      { cause: 'user' }
    )
    expect(succeeded.ok).toBe(true)
    const popWin = succeeded.ok ? succeeded.windowKey : ''
    expect(commands).toEqual(['createEmptyGroup', 'moveTabs'])
    expect(service.groups.ownerOfTab(WS_ID, 'tab-edit')).toBe(popWin)
    expect(service.groups.ownerOfTab(WS_ID, 'tab-diff')).toBe(popWin)
    expect(service.groups.ownerOfTab(WS_ID, 'tab-keep')).toBe(MAIN_WINDOW_KEY)
  })

  it('vetoes dirty draft promotion with split_writable_owners when sibling writable view remains on another window', () => {
    const layout = makeRelatedViewsLayout()
    layout.groups = [
      { id: 'g-1', tabOrder: ['tab-diff', 'tab-keep'] },
      { id: 'g-2', tabOrder: ['tab-edit'] }
    ]
    const state = new WindowOwnershipState()
    state.claimsByWindow.set('win-b', [
      {
        kind: 'group',
        hostId: HOST,
        workspaceKey: WS_KEY,
        groupId: 'g-2',
        returnTo: { groupId: 'g-1', beforeTabId: 'tab-diff' }
      }
    ])
    state.appliedGroups = new Map([[WS_ID, new Map([['g-2', 'win-b']])]])
    const ports = createNoopWindowOwnershipPorts()
    ports.windows.isLive = () => true

    const result = resolveDraftTransferDestination({
      entry: {
        kind: 'dirty',
        filePath: SHARED_PATH,
        executionHostId: HOST,
        mode: 'edit',
        tabIds: ['tab-edit']
      },
      sourceWindowKey: MAIN_WINDOW_KEY,
      ws: WS_ID,
      layout,
      state,
      ports,
      applicableChanges: [],
      workspaceChanged: true
    })
    expect(result).toEqual({ kind: 'veto', reason: 'split_writable_owners' })
  })
})
