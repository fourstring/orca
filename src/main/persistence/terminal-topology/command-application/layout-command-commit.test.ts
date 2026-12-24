import { describe, expect, it } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { getDefaultUIState } from '../../../../shared/orca-profiles/constants'
import type {
  CommandOf,
  LayoutCommand
} from '../../../../shared/workspace-layout/workspace-layout-command-types'
import type { PartitionHeldLayout } from '../../loading-store/workspace-sessions/held-layouts'
import { fleet, key, leaf } from '../pane-admission/pane-admission-slice.test-fixture'
import type { TerminalTopologyCommitContext } from '../terminal-topology-commit'
import { commitLayoutCommand } from './layout-command-commit'

describe('commitLayoutCommand', () => {
  it('a command that leaves the model unchanged writes, publishes and reloads nothing', () => {
    const state: TerminalTopologyCommitContext['state'] = {
      workspaceSession: fleet(),
      workspaceSessionsByHostId: {},
      ui: getDefaultUIState(),
      sshRemotePtyLeases: []
    }
    const layoutEditorViews = new Map<typeof LOCAL_EXECUTION_HOST_ID, PartitionHeldLayout>()
    const context: TerminalTopologyCommitContext = {
      state,
      hostIds: () => [LOCAL_EXECUTION_HOST_ID],
      getSession: () => state.workspaceSession,
      markDirty: () => {},
      editorViews: { heldLayouts: layoutEditorViews }
    }
    const grid: LayoutCommand = {
      type: 'setPaneGrid',
      workspace: key(3),
      tabId: 't3',
      leafId: leaf(3),
      grid: { cols: 100, rows: 30 }
    }
    const first = commitLayoutCommand([LOCAL_EXECUTION_HOST_ID], grid, context)
    expect(first.value.ok).toBe(true)
    expect(first.writtenWorkspaces?.get(LOCAL_EXECUTION_HOST_ID)).toEqual(new Set([key(3)]))
    const session = state.workspaceSession
    const views = layoutEditorViews.get(LOCAL_EXECUTION_HOST_ID)

    const again = commitLayoutCommand([LOCAL_EXECUTION_HOST_ID], grid, context)

    expect(again).toEqual({ value: first.value, persist: false })
    expect(state.workspaceSession).toBe(session)
    expect(layoutEditorViews.get(LOCAL_EXECUTION_HOST_ID)).toBe(views)
  })
})

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) {
      deepFreeze(child)
    }
  }
  return value
}

function editorMoveFixture() {
  const workspace = key(4)
  const host: typeof LOCAL_EXECUTION_HOST_ID = LOCAL_EXECUTION_HOST_ID
  const context: TerminalTopologyCommitContext = {
    state: {
      workspaceSession: fleet(),
      workspaceSessionsByHostId: {},
      ui: getDefaultUIState(),
      sshRemotePtyLeases: []
    },
    hostIds: () => [host],
    getSession: () => context.state.workspaceSession,
    markDirty: () => {},
    editorViews: { heldLayouts: new Map() }
  }
  for (const groupId of ['a', 'b', 'c']) {
    const opened = commitLayoutCommand(
      [host],
      {
        type: 'openEditorTab',
        workspace,
        contentType: 'editor',
        fileId: '/fleet/w4/file.ts',
        file: { filePath: '/fleet/w4/file.ts', relativePath: 'file.ts', language: 'typescript' },
        tabId: `view-${groupId}`,
        groupId,
        split: { besideGroupId: 'group-t4', direction: 'right' }
      },
      context
    )
    expect(opened.value.ok).toBe(true)
  }
  const command: CommandOf<'moveTabs'> = {
    type: 'moveTabs',
    workspace,
    toGroupId: 'group-t4',
    moves: [{ tabId: 'view-a', index: 1 }],
    editorFolds: ['b', 'c'].map((fromGroupId) => ({
      tabId: `view-${fromGroupId}`,
      fromGroupId,
      survivorTabId: 'view-a',
      survivorGroupId: 'a'
    }))
  }
  const before = deepFreeze(context.state.workspaceSession)
  return { context, host, workspace, command, before }
}

it('commits editor folds and the surviving view together or leaves all views in place', () => {
  const { context, host, workspace, command, before } = editorMoveFixture()
  const views = context.editorViews!.heldLayouts.get(host)
  const stale = { ...command.editorFolds![1]!, fromGroupId: 'a' }
  const refused = commitLayoutCommand(
    [host],
    { ...command, editorFolds: [command.editorFolds![0]!, stale] },
    context
  )
  expect(refused.value.ok).toBe(false)
  expect(context.state.workspaceSession).toBe(before)
  const vetoed = commitLayoutCommand([host], command, context, { onApplied: () => false })
  expect(vetoed.value).toEqual({ ok: false, code: 'group_set_changed' })
  expect(context.state.workspaceSession).toBe(before)
  expect(context.editorViews!.heldLayouts.get(host)).toBe(views)

  const accepted = commitLayoutCommand([host], command, context)
  expect(accepted.value).toMatchObject({ ok: true, result: { closed: ['view-b', 'view-c'] } })
  const session = context.state.workspaceSession
  expect(session.tabGroups![workspace]!.map((group) => group.tabOrder)).toEqual([['t4', 'view-a']])
  expect(session.openFilesByWorktree?.[workspace]?.map((file) => file.filePath)).toEqual([
    '/fleet/w4/file.ts'
  ])
})

it('never publishes the split or folds if a later move fails', () => {
  const { context, host, workspace, command, before } = editorMoveFixture()
  command.toGroupId = 'destination'
  command.split = { besideGroupId: 'group-t4', direction: 'right' }
  const failed = commitLayoutCommand(
    [host],
    { ...command, moves: [...command.moves, { tabId: 'gone', index: 1 }] },
    context
  )
  expect(failed.value.ok).toBe(false)
  expect(context.state.workspaceSession).toBe(before)
  const conflict = commitLayoutCommand(
    [host],
    {
      ...command,
      editorFolds: [command.editorFolds![0]!],
      moves: [...command.moves, { tabId: 'view-c', index: 1 }]
    },
    context
  )
  expect(conflict.value).toEqual({ ok: false, code: 'tab_exists' })
  expect(context.state.workspaceSession).toBe(before)
  const accepted = commitLayoutCommand([host], command, context)
  expect(accepted.value).toMatchObject({ ok: true, result: { closed: ['view-b', 'view-c'] } })
  const groups = context.state.workspaceSession.tabGroups![workspace]!
  expect(groups.map(({ id, tabOrder }) => [id, tabOrder])).toEqual([
    ['group-t4', ['t4']],
    ['destination', ['view-a']]
  ])
})

it('folds only the requested view into a visible survivor without a move step', () => {
  const { context, host, workspace, command, before } = editorMoveFixture()
  const onlyFold = {
    ...command,
    toGroupId: 'a',
    moves: [],
    editorFolds: [command.editorFolds![0]!]
  }
  const hidden = commitLayoutCommand([host], onlyFold, context, {
    live: { visibility: { tab: (tab) => tab.id !== 'view-a' } }
  })
  expect(hidden.value.ok).toBe(false)
  expect(context.state.workspaceSession).toBe(before)
  const accepted = commitLayoutCommand([host], onlyFold, context)
  expect(accepted.value).toMatchObject({ ok: true, result: { closed: ['view-b'] } })
  const groups = context.state.workspaceSession.tabGroups![workspace]!
  expect(groups.map(({ id, tabOrder }) => [id, tabOrder])).toEqual([
    ['group-t4', ['t4']],
    ['a', ['view-a']],
    ['c', ['view-c']]
  ])
})

describe('a tab move between windows (stage 2 group transfer)', () => {
  // The shared layout stream projects a partition only when its session object changes, so every
  // write, including one carrying an ownership commit, must hand it a new session.
  it('writes a new session and leaves the old one untouched, with its commit inside the write', () => {
    const state: TerminalTopologyCommitContext['state'] = {
      workspaceSession: deepFreeze(fleet()),
      workspaceSessionsByHostId: {},
      ui: getDefaultUIState(),
      sshRemotePtyLeases: []
    }
    const context: TerminalTopologyCommitContext = {
      state,
      hostIds: () => [LOCAL_EXECUTION_HOST_ID],
      getSession: () => state.workspaceSession,
      markDirty: () => {},
      editorViews: { heldLayouts: new Map<typeof LOCAL_EXECUTION_HOST_ID, PartitionHeldLayout>() }
    }
    const created = commitLayoutCommand(
      [LOCAL_EXECUTION_HOST_ID],
      { type: 'createTerminalTab', workspace: key(3) },
      context
    )
    expect(created.value.ok).toBe(true)
    const before = deepFreeze(state.workspaceSession)
    const groupId = before.tabGroups?.[key(3)]?.[0]?.id
    expect(groupId).toBeDefined()
    const seen: (readonly string[])[] = []

    const split = commitLayoutCommand(
      [LOCAL_EXECUTION_HOST_ID],
      {
        type: 'splitGroup',
        workspace: key(3),
        tabId: 't3',
        besideGroupId: groupId!,
        direction: 'right'
      },
      context,
      {
        onApplied: (_result, workspace) => {
          seen.push(workspace?.groups.map((g) => g.id) ?? [])
        }
      }
    )

    expect(split.value.ok).toBe(true)
    expect(state.workspaceSession).not.toBe(before)
    expect(state.workspaceSession.tabGroups?.[key(3)]).toHaveLength(2)
    // The commit saw the written layout: the new group beside the old.
    expect(seen).toHaveLength(1)
    expect(seen[0]).toHaveLength(2)
  })

  it('a failed ownership commit vetoes the write: nothing written, the session untouched', () => {
    const state: TerminalTopologyCommitContext['state'] = {
      workspaceSession: deepFreeze(fleet()),
      workspaceSessionsByHostId: {},
      ui: getDefaultUIState(),
      sshRemotePtyLeases: []
    }
    const context: TerminalTopologyCommitContext = {
      state,
      hostIds: () => [LOCAL_EXECUTION_HOST_ID],
      getSession: () => state.workspaceSession,
      markDirty: () => {},
      editorViews: { heldLayouts: new Map<typeof LOCAL_EXECUTION_HOST_ID, PartitionHeldLayout>() }
    }
    const before = state.workspaceSession
    let ran = 0

    const vetoed = commitLayoutCommand(
      [LOCAL_EXECUTION_HOST_ID],
      { type: 'createTerminalTab', workspace: key(3) },
      context,
      {
        onApplied: () => {
          ran += 1
          return false
        }
      }
    )

    expect(ran).toBe(1)
    expect(vetoed).toEqual({ value: { ok: false, code: 'group_set_changed' }, persist: false })
    expect(state.workspaceSession).toBe(before)
  })
})
