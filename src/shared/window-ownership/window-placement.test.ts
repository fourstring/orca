import { expect, it } from 'vitest'

import {
  build,
  testContext
} from '../workspace-layout/commands/workspace-layout-command.test-fixture'
import type { LayoutCommand } from '../workspace-layout/workspace-layout-command-types'
import { workspaceIdentityOf } from './window-claims'
import { resolveExplicitWindow, resolveSourceGroup, resolveTargetOwner } from './window-placement'

const workspace = 'folder:shared'
const display = workspaceIdentityOf('local', workspace)
const twin = workspaceIdentityOf('runtime:remote', workspace)
const leafId = '00000000-0000-4000-8000-000000000009'
const parent = { display, kind: 'agent-session', entityId: 'session' } as const
const chat = { ...parent, tabId: 'slot' }

function current(...changes: LayoutCommand[]) {
  const { model } = build(testContext(), [
    {
      type: 'createTerminalTab',
      workspace,
      groupId: 'left',
      tabId: 'shell',
      leafId,
      adopt: { ptyId: 'process' }
    },
    {
      type: 'openAgentSessionTab',
      workspace,
      sessionId: 'session',
      tabId: 'slot',
      agent: 'claude'
    },
    {
      type: 'createEmptyGroup',
      workspace,
      groupId: 'middle',
      split: { besideGroupId: 'left', direction: 'right' }
    },
    {
      type: 'createEmptyGroup',
      workspace,
      groupId: 'right',
      split: { besideGroupId: 'middle', direction: 'right' }
    },
    ...changes
  ])
  const claims = new Map([
    ['left', 'first'],
    ['middle', 'second'],
    ['right', 'second']
  ])
  const live = new Set(['main', 'owner', 'first', 'second'])
  return {
    display,
    layout: model.workspaces[workspace]!,
    owners: { workspaces: new Map([[display, 'owner']]), groups: new Map([[display, claims]]) },
    isLive: (windowKey: string) => live.has(windowKey)
  }
}

it('uses only the selected live window’s share and its own selection on this host', () => {
  const state = current()
  const target = { display, windowKey: 'second' }
  const selection = { ...target, activeGroupId: 'right' }
  expect(resolveExplicitWindow(target, state, selection)).toEqual({
    ok: true,
    windowKey: 'second',
    groupId: 'right'
  })
  for (const stale of [
    { ...selection, display: twin },
    { ...selection, windowKey: 'first' },
    { ...selection, activeGroupId: 'left' }
  ]) {
    expect(resolveExplicitWindow(target, state, stale)).toEqual({
      ok: true,
      windowKey: 'second',
      groupId: 'middle'
    })
  }
  const resolve = (windowKey: string) =>
    resolveExplicitWindow({ display, windowKey }, state, selection)
  expect(resolve('owner')).toEqual({ ok: false, reason: 'owner_empty' })
  expect(resolve('main')).toEqual({ ok: false, reason: 'no_share' })
  expect(resolve('gone')).toEqual({ ok: false, reason: 'window_unavailable' })
})

it('follows a moved session only with a unique actual tab and group in the same display', () => {
  const moved = current({ type: 'moveTab', workspace, tabId: 'slot', toGroupId: 'right', index: 0 })
  expect(resolveTargetOwner(chat, moved)).toEqual({
    ok: true,
    windowKey: 'second',
    groupId: 'right',
    tabId: 'slot'
  })
  expect(resolveSourceGroup(parent, moved)).toEqual({
    ok: true,
    groupId: 'right',
    afterTabId: 'slot'
  })
  expect(resolveTargetOwner({ ...chat, display: twin }, moved)).toEqual({
    ok: false,
    reason: 'display_mismatch'
  })
  expect(resolveTargetOwner({ ...chat, tabId: 'agent-session:session' }, moved)).toEqual({
    ok: false,
    reason: 'binding_changed'
  })
  moved.layout.groups[0]!.tabOrder.push('slot')
  expect(resolveTargetOwner(chat, moved)).toEqual({ ok: false, reason: 'ambiguous_group' })
  const closed = current({ type: 'closeTabs', workspace, tabIds: ['slot'] })
  expect(resolveSourceGroup(parent, closed)).toEqual({ ok: false, reason: 'missing_tab' })
})

it('follows a terminal leaf to its new tab but refuses a rebound or ambiguous PTY', () => {
  const sibling = '00000000-0000-4000-8000-000000000010'
  const state = current(
    {
      type: 'splitPane',
      workspace,
      tabId: 'shell',
      leafId,
      direction: 'vertical',
      newLeafId: sibling
    },
    {
      type: 'movePaneToNewTab',
      workspace,
      tabId: 'shell',
      leafId,
      groupId: 'middle',
      windowDetach: { tabId: 'detached', ptyId: 'process' }
    }
  )
  const { layout } = state
  const anchor = { display, kind: 'terminal', leafId, ptyId: 'process' } as const
  expect(resolveSourceGroup(anchor, { display, layout })).toEqual({
    ok: true,
    groupId: 'middle',
    afterTabId: 'detached'
  })
  expect(resolveTargetOwner(anchor, state)).toEqual({
    ok: true,
    windowKey: 'second',
    groupId: 'middle',
    tabId: 'detached'
  })
  layout.leaves = { [leafId]: { ptyId: 'process' }, [sibling]: { ptyId: 'process' } }
  expect(resolveTargetOwner(anchor, state)).toEqual({ ok: false, reason: 'ambiguous_tab' })
  layout.leaves = { [leafId]: { ptyId: 'replacement' } }
  expect(resolveSourceGroup(anchor, { display, layout })).toEqual({
    ok: false,
    reason: 'binding_changed'
  })
})
