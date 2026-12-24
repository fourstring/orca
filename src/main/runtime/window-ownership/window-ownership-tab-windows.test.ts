import { describe, expect, it } from 'vitest'
import { MAIN_WINDOW_KEY, type WindowClaim } from '../../../shared/window-ownership/window-claims'
import { persisted, wt } from '../../../shared/window-ownership/window-ownership.test-fixture'
import { WS } from '../../../shared/workspace-layout/commands/workspace-layout-command.test-fixture'
import { layoutGroupsVisibility } from '../../../shared/workspace-layout/client-views/workspace-layout-client-visibility'
import {
  fileTabElsewhere,
  tabsPoppedOutWith
} from '../../../shared/window-ownership/window-group-layout-moves'
import { RuntimeSplitWorkspaces } from './runtime-split-workspace-layout'
import {
  HOST,
  REPO,
  WS_ID,
  harness,
  runtimeSplitWorkspaces
} from './window-ownership-tab-windows.test-fixture'
import {
  ownerOfBoundPty,
  ownerOfWorkspaceBrowserPage,
  ownerOfWorkspaceTab,
  setWindowOwnershipReader
} from './window-ownership-reader'

describe('tab windows (stage 2 §11 file 3)', () => {
  it('compares real documents in the executing SSH namespace, not the paths of synthetic review surfaces', () => {
    const file = { filePath: '/w/a.ts', relativePath: 'a.ts', language: 'typescript' }
    const root = { ...file, filePath: '/w' }
    const world = harness({
      more: () => [
        {
          type: 'openEditorTab',
          workspace: WS,
          tabId: 'doc',
          fileId: file.filePath,
          contentType: 'editor',
          file
        },
        {
          type: 'openEditorTab',
          workspace: WS,
          tabId: 'working',
          fileId: 'diff:working',
          contentType: 'diff',
          view: {
            file: { ...file, externalSshTargetId: 'one' },
            view: { mode: 'diff', diffSource: 'unstaged' }
          }
        },
        {
          type: 'openEditorTab',
          workspace: WS,
          tabId: 'all',
          fileId: 'diff:all',
          contentType: 'diff',
          view: { file: root, view: { mode: 'diff', diffSource: 'combined-all' } }
        },
        {
          type: 'openEditorTab',
          workspace: WS,
          tabId: 'review',
          fileId: 'review',
          contentType: 'conflict-review',
          view: { file: root, view: { mode: 'conflict-review' } }
        }
      ]
    })
    const layout = world.layout()
    expect(tabsPoppedOutWith(layout, 'doc', 'ssh:one')).toEqual(['doc', 'working'])
    expect(tabsPoppedOutWith(layout, 'doc', 'ssh:two')).toEqual(['doc'])
    expect(tabsPoppedOutWith(layout, 'all', 'ssh:one')).toEqual(['all'])
    expect(
      fileTabElsewhere(
        layout,
        {
          contentType: 'diff',
          fileId: 'diff:commit',
          view: { file: root, view: { mode: 'diff', diffSource: 'combined-commit' } }
        },
        () => false,
        'ssh:one'
      )
    ).toBeUndefined()
  })
  it('pops a tab out atomically: claim, layout, holder and frame change in one task', async () => {
    const h = harness({ heldInput: { 'pty-a': 'a', 'pty-b': 'ls\r' } })
    h.service.bindPty('pty-a', WS_ID, h.a)
    h.service.bindPty('pty-b', WS_ID, h.b)

    const tabWindow = await h.popOut(h.b)

    // Quiesce saw all-old and asked the source to hold only the moved tab.
    expect(h.observations[0]).toEqual({
      at: 'quiesce',
      ownerOfB: MAIN_WINDOW_KEY,
      groups: 1,
      holderOfB: MAIN_WINDOW_KEY
    })
    expect(h.releases).toEqual([{ windowKey: MAIN_WINDOW_KEY, tabIds: [h.b] }])
    // Every later observer (the holder move, the broadcast, the frame) saw all-new.
    for (const seen of h.observations.slice(1)) {
      expect(seen).toEqual({ at: seen.at, ownerOfB: tabWindow, groups: 2, holderOfB: tabWindow })
    }
    expect(h.observations.map((o) => o.at)).toEqual(['quiesce', 'move:pty-b', 'broadcast', 'frame'])
    expect(h.held).toEqual([{ ptyId: 'pty-b', to: tabWindow, text: 'ls\r' }])
    expect(h.holders.get('pty-a')).toBe(MAIN_WINDOW_KEY)
    expect(h.service.shareOf(tabWindow, WS_ID)).toEqual({
      kind: 'groups',
      groupIds: new Set([h.groupOf(h.b)])
    })
    h.assertInvariants()

    // Move back: the tab returns to its old place in the strip and the window closes.
    await h.service.release(tabWindow)
    expect(h.layout().groups.map((g) => g.tabOrder)).toEqual([[h.a, h.b, h.c]])
    expect(h.holders.get('pty-b')).toBe(MAIN_WINDOW_KEY)
    expect(h.closed).toEqual([tabWindow])
    expect(h.service.claimsSnapshot().claims).toEqual([])
    h.assertInvariants()
  })

  it('pops out a file open in two groups: the other same-kind tab closes into it (S10)', async () => {
    const h = harness({
      more: (model) => {
        const first = model.workspaces[WS]!.groups[0]!.id
        const file = { filePath: '/w/a.ts', relativePath: 'a.ts', language: 'typescript' }
        return [
          { type: 'openEditorTab', workspace: WS, fileId: '/w/a.ts', contentType: 'editor', file },
          {
            type: 'openEditorTab',
            workspace: WS,
            fileId: '/w/a.ts',
            contentType: 'editor',
            file,
            groupId: 'beside',
            split: { besideGroupId: first, direction: 'right' }
          }
        ]
      }
    })
    const [left, right] = h.extraTabIds
    if (!left || !right) {
      throw new Error('expected two editor tabs')
    }
    expect(left).not.toBe(right)

    const tabWindow = await h.popOut(left)

    // One tab shows the file, in the tab window; the other window keeps none of it.
    expect(h.layout().tabs.map((tab) => tab.id)).toContain(left)
    expect(h.layout().tabs.map((tab) => tab.id)).not.toContain(right)
    expect(h.service.groups.ownerOfTab(WS_ID, left)).toBe(tabWindow)
    h.assertInvariants()
  })

  it('a failed target changes nothing', async () => {
    const h = harness({ readySucceeds: false })
    h.service.bindPty('pty-b', WS_ID, h.b)

    const result = await h.service.groups.claimTab(
      { kind: 'tab', hostId: HOST, workspaceKey: WS, tabId: h.b },
      'new-window',
      { cause: 'user' }
    )

    expect(result).toEqual({ ok: false, code: 'target_failed' })
    expect(h.layout().groups.map((g) => g.tabOrder)).toEqual([[h.a, h.b, h.c]])
    expect(h.service.claimsSnapshot().claims).toEqual([])
    expect(h.holders.get('pty-b')).toBe(MAIN_WINDOW_KEY)
    expect(h.releases).toEqual([])
    expect(h.destroyed).toHaveLength(1)
  })

  it('runs a cross-owner moveTab as a transfer, and the holder follows the tab', async () => {
    const h = harness()
    h.service.bindPty('pty-a', WS_ID, h.a)
    const tabWindow = await h.popOut(h.b)
    h.releases.length = 0

    const reply = await h.service.groups.routeLayoutCommand({
      type: 'moveTab',
      workspace: WS,
      tabId: h.a,
      toGroupId: h.groupOf(h.b),
      index: 1
    })

    expect(reply?.ok).toBe(true)
    expect(h.releases).toEqual([{ windowKey: MAIN_WINDOW_KEY, tabIds: [h.a] }])
    expect(h.groupOf(h.a)).toBe(h.groupOf(h.b))
    expect(h.holders.get('pty-a')).toBe(tabWindow)
    h.assertInvariants()
  })

  it('a split beside a claimed group joins its tab window (S7)', async () => {
    const h = harness()
    const tabWindow = await h.popOut(h.b)
    const created = await h.service.groups.routeLayoutCommand({
      type: 'createTerminalTab',
      workspace: WS,
      tabId: 'new-tab',
      groupId: 'below',
      split: { besideGroupId: h.groupOf(h.b), direction: 'down' }
    })

    expect(created).toMatchObject({ ok: true })
    expect(h.groupOf('new-tab')).toBe('below')
    expect(h.service.groups.ownerOfTab(WS_ID, 'new-tab')).toBe(tabWindow)
    h.assertInvariants()
  })

  it('waits for a claimed empty split before admitting its editor but never waits on a source release', async () => {
    const world = harness()
    const child = await world.popOut(world.b)
    const groupId = 'beside'
    const create = world.service.groups.routeLayoutCommand({
      type: 'createEmptyGroup',
      workspace: WS,
      groupId,
      split: { besideGroupId: world.groupOf(world.b), direction: 'right' }
    })
    const open = () =>
      world.service.groups.admitEditorOpen(
        WS_ID,
        {
          type: 'openEditorTab',
          workspace: WS,
          groupId,
          tabId: 'edit',
          fileId: '/w/file',
          contentType: 'editor',
          file: { filePath: '/w/file', relativePath: 'file', language: 'plaintext' }
        },
        child,
        async (command) => ({ ok: true, result: world.write(command) }),
        { policy: 'ordinary', validate: () => true }
      )
    const editing = open()
    expect(await create).toMatchObject({ ok: true })
    expect(await editing).toMatchObject({ ok: true, result: { tabId: 'edit' } })
    expect(world.groupOf('edit')).toBe(groupId)
    expect(world.service.groups.ownerOfTab(WS_ID, 'edit')).toBe(child)
    const transfer = world.service.groups.routeLayoutCommand({
      type: 'moveTab',
      workspace: WS,
      tabId: world.a,
      toGroupId: groupId,
      index: 1
    })
    expect(await open()).toEqual({ ok: false, code: 'group_set_changed' })
    expect(await transfer).toMatchObject({ ok: true })
    world.assertInvariants()
  })

  it('a workspace move leaves the PTYs of claimed groups in their tab window (N5)', async () => {
    const h = harness()
    h.service.bindPty('pty-a', WS_ID, h.a)
    h.service.bindPty('pty-b', WS_ID, h.b)
    const workspaceClaim: WindowClaim = { kind: 'workspace', hostId: HOST, workspaceKey: WS }
    const claimed = await h.service.claim(workspaceClaim, 'new-window', { cause: 'user' })
    const workspaceWindow = claimed.ok ? claimed.windowKey : ''
    expect(h.holders.get('pty-a')).toBe(workspaceWindow)

    const tabWindow = await h.popOut(h.b)
    expect(h.holders.get('pty-b')).toBe(tabWindow)
    await h.service.release(workspaceWindow)

    expect(h.service.ownerOf(WS_ID)).toBe(MAIN_WINDOW_KEY)
    expect(h.holders.get('pty-a')).toBe(MAIN_WINDOW_KEY)
    expect(h.holders.get('pty-b')).toBe(tabWindow)
    h.assertInvariants()

    // Closing the tab window now returns its tab to main, into its origin strip (N4/N5).
    await h.service.handleWindowClosing(tabWindow, null)
    expect(h.layout().groups.map((g) => g.tabOrder)).toEqual([[h.a, h.b, h.c]])
    expect(h.holders.get('pty-b')).toBe(MAIN_WINDOW_KEY)
  })

  it('binds a new PTY in a claimed group to the tab window', async () => {
    const h = harness()
    const tabWindow = await h.popOut(h.b)
    h.service.bindPty('pty-new', WS_ID, h.b)
    h.service.bindPty('pty-other', WS_ID, h.c)
    expect(h.holders.get('pty-new')).toBe(tabWindow)
    expect(h.holders.get('pty-other')).toBe(MAIN_WINDOW_KEY)
  })

  it('reserves restored group claims before the first snapshot, and drops claims on missing groups', async () => {
    const h = harness()
    const group = h.groupOf(h.a)
    const claim = (groupId: string): WindowClaim => ({
      kind: 'group',
      hostId: HOST,
      workspaceKey: WS,
      groupId
    })

    await h.service.beginRestore(
      Promise.resolve([
        persisted('tab-window', 'tab', [claim(group)]),
        persisted('gone-window', 'tab', [claim('missing-group')])
      ])
    )

    // Before any window opens: main draws nothing claimed, and the claimed tab's owner is its window.
    expect(h.service.shareOf(MAIN_WINDOW_KEY, WS_ID)).toEqual({
      kind: 'groups',
      groupIds: new Set()
    })
    expect(h.service.groups.ownerOfTab(WS_ID, h.a)).toBe('tab-window')

    h.live.add('tab-window')
    await h.service.finishRestore(new Set(['tab-window']))
    await h.service.waitForOwnershipSettled()
    expect(h.service.claimsSnapshot().claims.map((entry) => entry.windowKey)).toEqual([
      'tab-window'
    ])
    // W20: a workspace gone from a loaded layout drops its group claims.
    h.removeWorkspace()
    h.service.groups.noteLayoutCommitted()
    await h.service.waitForOwnershipSettled()
    expect(h.service.claimsSnapshot().claims).toEqual([])
  })

  it('routes tab, pane and browser-page readers to the tab window (census R4)', async () => {
    const h = harness()
    h.service.bindPty('pty-b', WS_ID, h.b)
    const tabWindow = await h.popOut(h.b)
    setWindowOwnershipReader(h.service)
    try {
      expect(ownerOfWorkspaceTab(WS_ID, h.b)).toBe(tabWindow)
      expect(ownerOfWorkspaceTab(WS_ID, h.a)).toBe(MAIN_WINDOW_KEY)
      expect(ownerOfWorkspaceTab(WS_ID, null)).toBe(MAIN_WINDOW_KEY)
      expect(ownerOfBoundPty('pty-b')).toBe(tabWindow)
      expect(ownerOfWorkspaceBrowserPage(WS_ID, 'no-such-page')).toBe(MAIN_WINDOW_KEY)
    } finally {
      setWindowOwnershipReader(null)
    }
  })

  it('a claim change with no layout write publishes it; a split pop-out rides its write', async () => {
    const h = harness({
      more: (model) => [
        {
          type: 'splitGroup',
          workspace: WS,
          tabId: model.workspaces[WS]!.tabs[2]!.id,
          besideGroupId: model.workspaces[WS]!.groups[0]!.id,
          direction: 'right'
        }
      ]
    })
    const count = (at: string) => h.observations.filter((o) => o.at === at).length

    // c has a group of its own: the pop-out is a claim and nothing else.
    await h.popOut(h.c)
    expect([count('publish'), count('frame')]).toEqual([1, 0])

    h.observations.length = 0
    await h.popOut(h.b)
    expect([count('publish'), count('frame')]).toEqual([0, 1])
    expect(h.service.hasNonMainOwners()).toBe(true)
    h.assertInvariants()
  })

  it('a holder move that fails inside the write vetoes it: no split, no claim', async () => {
    const h = harness({ ptyMoveFails: true })
    h.service.bindPty('pty-b', WS_ID, h.b)
    const before = structuredClone(h.layout())

    await expect(h.popOut(h.b)).rejects.toThrow()

    expect(h.layout()).toEqual(before)
    expect(h.service.claimsSnapshot().claims).toEqual([])
  })

  it('held input for a pane in a tab window goes to that window when its workspace moves', async () => {
    const h = harness({ heldInput: { 'pty-b': 'ls\r' } })
    h.service.bindPty('pty-b', WS_ID, h.b)
    const tabWindow = await h.popOut(h.b)
    h.held.length = 0

    const moved = await h.service.claim(
      { kind: 'workspace', hostId: HOST, workspaceKey: WS },
      'new-window',
      { cause: 'user' }
    )
    expect(moved.ok).toBe(true)

    expect(h.held.filter((entry) => entry.ptyId === 'pty-b').map((entry) => entry.to)).toEqual([
      tabWindow
    ])
    h.assertInvariants()
  })

  it('a whole group moved into a tab window keeps its place, and closing the window leaves it there (§6.3)', async () => {
    const h = harness({
      more: (model) => [
        {
          type: 'splitGroup',
          workspace: WS,
          tabId: model.workspaces[WS]!.tabs[2]!.id,
          besideGroupId: model.workspaces[WS]!.groups[0]!.id,
          direction: 'right'
        }
      ]
    })
    const tabWindow = await h.popOut(h.a)
    const tree = structuredClone(h.layout().groupLayout)
    const groupC = h.groupOf(h.c)

    const moved = await h.service.groups.moveTabs(
      { hostId: HOST, workspaceKey: WS, tabIds: [h.c], target: { windowKey: tabWindow } },
      { cause: 'user' }
    )
    expect(moved).toEqual({ ok: true, windowKey: tabWindow })
    expect(h.layout().groupLayout).toEqual(tree)
    expect(h.service.groups.ownerOfGroup(WS_ID, groupC)).toBe(tabWindow)
    h.assertInvariants()

    await h.service.release(tabWindow)
    expect(h.groupOf(h.c)).toBe(groupC)
    expect(h.layout().groupLayout).toEqual(tree)
    expect(h.service.claimsSnapshot().claims).toEqual([])
    h.assertInvariants()
  })

  it('opening a file another window shows focuses its tab there instead of opening it twice (S10)', async () => {
    const file = { filePath: '/w/a.ts', relativePath: 'a.ts', language: 'typescript' }
    const h = harness({
      more: () => [
        { type: 'openEditorTab', workspace: WS, fileId: '/w/a.ts', contentType: 'editor', file }
      ]
    })
    const [editor] = h.extraTabIds
    const tabWindow = await h.popOut(editor!)
    const tabs = h.layout().tabs.length
    const share = h.service.shareOf(MAIN_WINDOW_KEY, WS_ID)
    const mainSees = layoutGroupsVisibility(
      h.layout(),
      share.kind === 'groups' ? share.groupIds : new Set()
    )

    const reply = await h.service.groups.routeLayoutCommand(
      {
        type: 'openEditorTab',
        workspace: WS,
        tabId: 'opened-again',
        fileId: '/w/a.ts',
        contentType: 'editor',
        file
      },
      mainSees
    )

    expect(reply).toEqual({ ok: true, result: { tabId: editor } })
    expect(h.layout().tabs).toHaveLength(tabs)
    expect(h.focused.at(-1)).toBe(tabWindow)

    // The CLI, agents and phones send no share; a file or a diff of it opens where it is shown too.
    const split = runtimeSplitWorkspaces(h.service)
    h.focused.length = 0
    const fromCli = await split.route(
      {
        type: 'openEditorTab',
        workspace: WS,
        tabId: 'cli',
        fileId: '/w/a.ts',
        contentType: 'editor',
        file
      },
      undefined
    )
    const diff = await split.route(
      {
        type: 'openEditorTab',
        workspace: WS,
        tabId: 'phone-diff',
        fileId: 'diff:unstaged:a.ts',
        contentType: 'diff',
        view: { view: { mode: 'diff', diffSource: 'unstaged' }, file: { ...file, worktreeId: WS } }
      },
      undefined
    )
    expect([fromCli, diff]).toEqual([
      { ok: true, result: { tabId: editor } },
      { ok: true, result: { tabId: editor } }
    ])
    expect(h.layout().tabs).toHaveLength(tabs)
    expect(h.focused).toEqual([tabWindow, tabWindow])
  })

  it('routes a tab move from any sender as a transfer; the commit’s own apply is not routed again', async () => {
    const h = harness()
    h.service.bindPty('pty-a', WS_ID, h.a)
    const tabWindow = await h.popOut(h.b)
    const split = runtimeSplitWorkspaces(h.service)
    const move = {
      type: 'moveTab' as const,
      workspace: WS,
      tabId: h.a,
      toGroupId: h.groupOf(h.b),
      index: 1
    }

    expect(split.route(move, { onApplied: () => true })).toBeNull()
    // A phone's move-to-group: no window, no share.
    const reply = await split.route(move, undefined)

    expect(reply).toMatchObject({ ok: true })
    expect(h.groupOf(h.a)).toBe(h.groupOf(h.b))
    expect(h.holders.get('pty-a')).toBe(tabWindow)
    h.assertInvariants()
  })

  it('keeps every claimed group when the owner creates a sibling root and rejects windowless duplicates in a named group', async () => {
    const world = harness()
    const claimed = world.groupOf(world.a)
    const moved = await world.service.groups.claimGroup(
      { kind: 'group', hostId: HOST, workspaceKey: WS, groupId: claimed },
      'new-window',
      { cause: 'user' }
    )
    if (!moved.ok) {
      throw new Error(moved.code)
    }
    const file = { filePath: '/w/a.ts', relativePath: 'a.ts', language: 'typescript' }
    const open = {
      type: 'openEditorTab' as const,
      workspace: WS,
      fileId: file.filePath,
      file,
      tabId: 'new-editor',
      contentType: 'editor' as const
    }
    const result = await world.service.groups.admitEditorOpen(
      WS_ID,
      open,
      MAIN_WINDOW_KEY,
      async (command) => ({ ok: true, result: world.write(command) }),
      { policy: 'ordinary', paired: true, validate: () => true }
    )
    expect(result).toMatchObject({ ok: true, result: { tabId: 'new-editor' } })
    expect(world.groupOf('new-editor')).not.toBe(claimed)
    expect(world.service.groups.ownerOfGroup(WS_ID, claimed)).toBe(moved.windowKey)
    expect(world.service.groups.ownerOfTab(WS_ID, 'new-editor')).toBe(MAIN_WINDOW_KEY)
    const duplicate = await world.service.groups.routeLayoutCommand({
      ...open,
      tabId: 'cli',
      groupId: claimed
    })
    expect(duplicate).toEqual({ ok: true, result: { tabId: 'new-editor' } })
    world.assertInvariants()
  })

  it('orders simultaneous editor opens with claims and checks the writable side of a diff before redirecting', async () => {
    const world = harness()
    const tabWindow = await world.popOut(world.b)
    const file = { filePath: '/w/a.ts', relativePath: 'a.ts', language: 'typescript' }
    const split = new RuntimeSplitWorkspaces({
      ownership: world.service,
      resolveWorkspace: () => WS_ID,
      sessionHostOf: () => null,
      readPartition: () => null,
      apply: async (command) => {
        if (command.type !== 'openEditorTab') {
          throw new Error('unexpected layout command')
        }
        await Promise.resolve()
        return { ok: true, result: world.write(command) }
      }
    })
    const open = {
      type: 'openEditorTab' as const,
      workspace: WS,
      tabId: 'edit',
      fileId: '/w/a.ts',
      file,
      contentType: 'editor' as const,
      groupId: world.groupOf(world.a)
    }
    const editing = split.applyClient(
      {
        type: 'openEditorTab',
        workspace: WS,
        tabId: 'working',
        fileId: 'diff:working',
        contentType: 'diff',
        groupId: world.groupOf(world.b),
        view: { file, view: { mode: 'diff', diffSource: 'unstaged' } }
      },
      tabWindow,
      undefined
    )
    const competing = split.applyClient(open, MAIN_WINDOW_KEY, undefined)
    const move = world.service.groups.claimTab(
      { kind: 'tab', hostId: HOST, workspaceKey: WS, tabId: world.a },
      'new-window',
      { cause: 'user' }
    )
    expect(await editing).toMatchObject({ ok: true, result: { tabId: 'working' } })
    expect(await competing).toMatchObject({
      ok: true,
      result: { editorDisposition: 'redirected', tabId: 'working' }
    })
    expect(await move).toEqual({ ok: false, code: 'busy' })
    expect(world.layout().tabs.some((tab) => tab.id === 'edit')).toBe(false)
    world.focused.length = 0
    const conflict = await world.service.groups.admitEditorOpen(
      WS_ID,
      open,
      MAIN_WINDOW_KEY,
      async (command) => ({ ok: true, result: world.write(command) }),
      { policy: 'explicit', validate: () => true }
    )
    expect(conflict).toMatchObject({ ok: true, result: { editorDisposition: 'conflict' } })
    expect(world.focused).toEqual([])
    const own = await split.applyClient(
      { ...open, groupId: world.groupOf(world.b) },
      tabWindow,
      undefined
    )
    expect(own).toMatchObject({ ok: true, result: { tabId: 'edit' } })
    const returned = await world.service.groups.claimTab(
      { kind: 'tab', hostId: HOST, workspaceKey: WS, tabId: 'working' },
      { windowKey: MAIN_WINDOW_KEY },
      { cause: 'user' }
    )
    expect(returned.ok).toBe(true)
    expect(world.service.groups.ownerOfTab(WS_ID, 'edit')).toBe(MAIN_WINDOW_KEY)
    expect(world.service.groups.ownerOfTab(WS_ID, 'working')).toBe(MAIN_WINDOW_KEY)
    world.assertInvariants()
  })

  it('a move back the origin strip refuses leaves the tabs where they are and drops the claim', async () => {
    const file = { filePath: '/w/a.ts', relativePath: 'a.ts', language: 'typescript' }
    const h = harness({
      more: () => [
        { type: 'openEditorTab', workspace: WS, fileId: '/w/a.ts', contentType: 'editor', file }
      ]
    })
    const [editor] = h.extraTabIds
    const tabWindow = await h.popOut(editor!)
    const popped = h.groupOf(editor!)
    // The origin strip opens the same file again, so the popped tab cannot return into it.
    const origin = h.groupOf(h.a)
    const again = h.write({
      type: 'openEditorTab',
      workspace: WS,
      fileId: '/w/a.ts',
      contentType: 'editor',
      file,
      groupId: origin
    })
    expect(again.tabId).not.toBe(editor)

    await h.service.release(tabWindow)

    expect(h.groupOf(editor!)).toBe(popped)
    expect(h.service.claimsSnapshot().claims).toEqual([])
    expect(h.closed).toEqual([tabWindow])
  })

  it('lists hidden tabs in other windows of a split workspace and notifies state change when tab count changes', async () => {
    const h = harness()
    const tabWindow = await h.popOut(h.b)

    // Workspace owner sees only the tab held by the tab window; tab window sees only main's tabs.
    const hiddenFromMain = h.service.groups.listOtherWindowTabs(MAIN_WINDOW_KEY)
    expect(
      hiddenFromMain.map((entry) => ({ tabId: entry.tabId, windowKey: entry.windowKey }))
    ).toEqual([{ tabId: h.b, windowKey: tabWindow }])
    const hiddenFromTabWin = h.service.groups.listOtherWindowTabs(tabWindow)
    expect(
      hiddenFromTabWin.map((entry) => ({ tabId: entry.tabId, windowKey: entry.windowKey }))
    ).toEqual([
      { tabId: h.a, windowKey: MAIN_WINDOW_KEY },
      { tabId: h.c, windowKey: MAIN_WINDOW_KEY }
    ])

    // Adding a tab inside the tab window triggers onStateChanged so the focused Window menu refreshes.
    let stateChanges = 0
    const unsub = h.service.onStateChanged(() => {
      stateChanges += 1
    })
    h.write({ type: 'createTerminalTab', workspace: WS, groupId: h.groupOf(h.b) })
    h.service.groups.noteLayoutCommitted()
    unsub()
    expect(stateChanges).toBe(1)
  })

  it('lists tabs from popped-out bot windows without broadening Cmd+J overview to plain workspace or project windows', async () => {
    const botHome = 'folder:bot-home-overview'
    const projectRepo = 'repo-project-overview'
    const projectWs = `${projectRepo}::/work/proj-ws`
    const h = harness({ extraRows: [wt(botHome, REPO), wt(projectWs, projectRepo)] })
    h.write({ type: 'createTerminalTab', workspace: projectWs, tabId: 'proj-tab-1' })

    // Popping out WS as a plain workspace window alone must not add its tabs to main's Cmd+J overview.
    const wsClaimed = await h.service.claim(
      { kind: 'workspace', hostId: HOST, workspaceKey: WS },
      'new-window',
      { cause: 'user' }
    )
    expect(wsClaimed.ok).toBe(true)
    expect(h.service.groups.listOtherWindowTabs(MAIN_WINDOW_KEY)).toEqual([])

    // Keep the workspace window AND add a project window open at the same time as the bot window:
    // main's overview must still expose ONLY the bot window's tabs (kills M11b widening to all owners).
    const projectClaimed = await h.service.claim(
      { kind: 'project', hostId: HOST, repoId: projectRepo },
      'new-window',
      { cause: 'user' }
    )
    expect(projectClaimed.ok).toBe(true)

    h.write({ type: 'createTerminalTab', workspace: botHome, tabId: 'bot-tab-1' })
    const botClaimed = await h.service.claim(
      { kind: 'bot', hostId: HOST, homeWorkspaceKey: botHome, botId: 'bot-overview' },
      'new-window',
      { cause: 'user' }
    )
    expect(botClaimed.ok).toBe(true)
    const botWindowKey = botClaimed.ok ? botClaimed.windowKey : ''
    expect(
      h.service.groups
        .listOtherWindowTabs(MAIN_WINDOW_KEY)
        .map((entry) => ({ tabId: entry.tabId, windowKey: entry.windowKey }))
    ).toEqual([{ tabId: 'bot-tab-1', windowKey: botWindowKey }])
  })

  it('publishes agentSessionIds in splitByWorkspace for reopened agent-chat-tab-v1-* tab ids', async () => {
    const h = harness({
      more: () => [
        {
          type: 'openAgentSessionTab',
          workspace: WS,
          tabId: 'agent-chat-tab-v1-1234',
          sessionId: 'side-reopened',
          agent: 'codex'
        }
      ]
    })
    const [chatTabId] = h.extraTabIds
    expect(chatTabId).toBe('agent-chat-tab-v1-1234')

    const tabWindow = await h.popOut(chatTabId!)
    expect(h.service.claimsSnapshot().splitByWorkspace?.[WS_ID]).toEqual([
      {
        windowKey: tabWindow,
        tabIds: ['agent-chat-tab-v1-1234'],
        agentSessionIds: ['side-reopened']
      }
    ])
    expect(h.service.groups.ownerOfTab(WS_ID, 'agent-session:side-reopened')).toBe(tabWindow)
    h.assertInvariants()
  })

  it('refuses popping out a bot locked Home tab via claimTab, claimGroup, and moveTabs (B7)', async () => {
    const h = harness({
      more: () => [
        {
          type: 'openAgentSessionTab',
          workspace: WS,
          tabId: 'agent-chat-tab-v1-home',
          sessionId: 'home-session',
          agent: 'codex'
        },
        {
          type: 'openAgentSessionTab',
          workspace: WS,
          tabId: 'agent-chat-tab-v1-side',
          sessionId: 'side-session',
          agent: 'codex'
        }
      ],
      isBotHomeTab: (_hostId, _workspaceKey, tab) =>
        tab.kind === 'agent-session' && tab.entityId === 'home-session'
    })
    const [homeTabId, sideTabId] = h.extraTabIds
    const homeGroupId = h.groupOf(homeTabId!)

    // Direct tab pop-out (e.g. CLI or window.claim tab) is refused.
    expect(
      await h.service.groups.claimTab(
        { kind: 'tab', hostId: HOST, workspaceKey: WS, tabId: homeTabId! },
        'new-window',
        { cause: 'user' }
      )
    ).toEqual({ ok: false, code: 'invalid_target' })

    // Whole-group pop-out containing Home is refused.
    expect(
      await h.service.groups.claimGroup(
        { kind: 'group', hostId: HOST, workspaceKey: WS, groupId: homeGroupId },
        'new-window',
        { cause: 'user' }
      )
    ).toEqual({ ok: false, code: 'invalid_target' })

    // A side chat still pops out cleanly, and moving Home into that tab window is refused.
    const tabWindow = await h.popOut(sideTabId!)
    expect(
      await h.service.groups.moveTabs(
        { hostId: HOST, workspaceKey: WS, tabIds: [homeTabId!], target: { windowKey: tabWindow } },
        { cause: 'user' }
      )
    ).toEqual({ ok: false, code: 'invalid_target' })

    expect(h.service.groups.ownerOfTab(WS_ID, homeTabId!)).toBe(MAIN_WINDOW_KEY)
    expect(h.service.groups.ownerOfTab(WS_ID, sideTabId!)).toBe(tabWindow)
    expect(h.service.groups.ownerOfTab(WS_ID, 'agent-session:home-session')).toBe(MAIN_WINDOW_KEY)
    expect(h.service.groups.ownerOfTab(WS_ID, 'agent-session:side-session')).toBe(tabWindow)
    h.assertInvariants()
  })

  it('refuses popping out a tab or group from an archived workspace without splitting or opening a window (W16)', async () => {
    let archived = false
    const h = harness({ isArchived: () => archived })

    // Pop out tab b while active so we can also verify moving into a tab window vs moving back once archived.
    const tabWindow = await h.popOut(h.b)
    expect(h.layout().groups).toHaveLength(2)

    archived = true
    const groupOfA = h.groupOf(h.a)

    // Popping out a tab to a new window is refused without splitting the group or opening a window.
    expect(
      await h.service.groups.claimTab(
        { kind: 'tab', hostId: HOST, workspaceKey: WS, tabId: h.a },
        'new-window',
        { cause: 'user' }
      )
    ).toEqual({ ok: false, code: 'workspace_archived' })
    expect(h.layout().groups).toHaveLength(2)
    expect(h.live.size).toBe(2)

    // Popping out a whole group to a new window is refused without opening a window.
    expect(
      await h.service.groups.claimGroup(
        { kind: 'group', hostId: HOST, workspaceKey: WS, groupId: groupOfA },
        'new-window',
        { cause: 'user' }
      )
    ).toEqual({ ok: false, code: 'workspace_archived' })
    expect(h.live.size).toBe(2)

    // Moving a tab into an existing tab window of an archived workspace is also refused.
    expect(
      await h.service.groups.moveTabs(
        { hostId: HOST, workspaceKey: WS, tabIds: [h.a], target: { windowKey: tabWindow } },
        { cause: 'user' }
      )
    ).toEqual({ ok: false, code: 'workspace_archived' })

    // Moving a tab back to its workspace owner stays allowed.
    expect(
      await h.service.groups.moveTabs(
        { hostId: HOST, workspaceKey: WS, tabIds: [h.b], target: { windowKey: MAIN_WINDOW_KEY } },
        { cause: 'user' }
      )
    ).toEqual({ ok: true, windowKey: MAIN_WINDOW_KEY })
    expect(h.layout().groups).toHaveLength(1)
    expect(h.service.claimsSnapshot().claims).toEqual([])
    h.assertInvariants()
  })
})
