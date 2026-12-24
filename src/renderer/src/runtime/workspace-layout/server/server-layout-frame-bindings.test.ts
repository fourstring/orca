// A binding-only frame redraws every pane's binding as a build would, not only the panes it names.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { toRemoteRuntimePtyId } from '../../../../../shared/remote-runtime/remote-runtime-pty-id'
import { toWebTerminalSurfaceTabId } from '../../../../../shared/workspace-layout/terminal-surface-id'
import { paneKeyOf } from '../../../../../shared/workspace-layout/workspace-layout-model'
import type {
  PublishedPane,
  PublishedTab
} from '../../../../../shared/workspace-layout/published-layout/workspace-layout-published'
import { setFrameDrawnServerWorkspaces } from '../../web-session-tabs-sync/frame-drawn/frame-drawn-server-workspace-set'
import { resetMirroredTerminalHandlesForTests } from '../../web-session-tabs-sync/terminal-handles/mirrored-terminal-handle-index'
import { mainLayoutFrameSender } from '../testing/main-loaded-layout-frames.test-fixture'
import {
  CAPABLE,
  createFakeLayoutStreams,
  createServerHarness,
  ENV,
  LEAF_ID,
  SECOND_LEAF_ID,
  senderSnapshot,
  serverLayout,
  serverTerminalTab,
  settle,
  WT
} from './testing/server-layout-frames.test-fixture'

type Mocks = {
  streams: ReturnType<typeof createFakeLayoutStreams> | null
  owners: Map<string, string>
}

const mocks = vi.hoisted((): Mocks => ({ streams: null, owners: new Map() }))

vi.mock('../frames/runtime-layout-client', () => ({
  subscribeRuntimeLayout: (
    ...args: Parameters<ReturnType<typeof createFakeLayoutStreams>['subscribe']>
  ) => mocks.streams!.subscribe(...args)
}))

vi.mock('../../web-session-tabs-sync/workspace-selection/mirrored-workspace-owner', () => ({
  mirroredRuntimeEnvironmentIdForWorkspace: (_state: unknown, key: string | null | undefined) =>
    key ? (mocks.owners.get(key) ?? null) : null
}))

vi.mock('../../web-session-tabs-sync/frame-drawn/frame-drawn-server-workspaces', () => ({
  resyncMirroredServerWorkspace: async () => {}
}))

const harness = createServerHarness(mocks)

beforeEach(() => {
  vi.stubGlobal('window', { api: {} })
  mocks.streams = createFakeLayoutStreams()
  mocks.owners.clear()
  setFrameDrawnServerWorkspaces(ENV, new Set())
  resetMirroredTerminalHandlesForTests()
})

afterEach(() => {
  harness.uninstallAll()
  setFrameDrawnServerWorkspaces(ENV, new Set())
  resetMirroredTerminalHandlesForTests()
  vi.unstubAllGlobals()
})

function sleptTab(hostTabId: string, leafId: string): PublishedTab {
  const tab = serverTerminalTab(hostTabId, leafId, 'server-pty-2')
  return { ...tab, terminal: { ...tab.terminal!, panes: [{ leafId, status: 'sleeping' }] } }
}

it('binds a vertical split like a fresh snapshot without losing the original leaf', async () => {
  const hostId = 'host-tab-1'
  const tabId = toWebTerminalSurfaceTabId(hostId)
  const paneKey = paneKeyOf(tabId, SECOND_LEAF_ID)
  const first = serverTerminalTab(hostId, LEAF_ID, 'server-pty-1', undefined, 'handle-1')
  const root = {
    type: 'split',
    direction: 'vertical',
    first: { type: 'leaf', leafId: LEAF_ID },
    second: { type: 'leaf', leafId: SECOND_LEAF_ID }
  } as const
  const split = (second: PublishedPane) =>
    serverLayout([
      {
        ...first,
        terminal: { ...first.terminal!, root, panes: [first.terminal!.panes[0]!, second] }
      }
    ])
  const open = () => {
    const store = harness.mirroredStore()
    harness.setServers(store, [{ ...CAPABLE, remoteClient: true }])
    harness.install(store)
    const stream = mocks.streams!.openTo(ENV)
    const send = async (frame: Parameters<typeof stream.onFrame>[0]) => {
      mocks.streams!.send(stream, frame)
      await new Promise<void>((resolve) => queueMicrotask(resolve))
      const state = store.getState()
      const layout = state.terminalLayoutsByTabId[tabId]!
      return {
        root: layout.root,
        bindings: layout.ptyIdsByLeafId,
        live: state.ptyIdsByTabId[tabId],
        start: state.terminalPaneStartsByPaneKey[paneKey]?.status
      }
    }
    return { store, send }
  }
  const { store, send } = open()
  const sender = mainLayoutFrameSender()
  const original = toRemoteRuntimePtyId('handle-1', ENV)
  const added = toRemoteRuntimePtyId('handle-2', ENV)
  const single = await send(senderSnapshot(sender, { [WT]: serverLayout([first]) }, 1))
  expect(single.bindings).toEqual({ [LEAF_ID]: original })
  const starting = split({ leafId: SECOND_LEAF_ID, status: 'starting' })
  expect(await send(sender.records(WT, starting))).toEqual({
    root,
    bindings: { [LEAF_ID]: original },
    live: [original],
    start: 'starting'
  })

  // The pane may have written a provisional binding before the server's handle arrives.
  const hint = toRemoteRuntimePtyId('previous-handle', ENV)
  store.getState().replaceTerminalLayoutPanePtyId(tabId, SECOND_LEAF_ID, hint)
  const ready = split({
    leafId: SECOND_LEAF_ID,
    ptyId: 'server-pty-2',
    terminalHandle: 'handle-2'
  })
  const bound = await send(sender.records(WT, ready))
  expect(bound).toEqual({
    root,
    bindings: { [LEAF_ID]: original, [SECOND_LEAF_ID]: added },
    live: [original, added],
    start: undefined
  })
  harness.uninstallAll()
  const fresh = open()
  const snapshot = senderSnapshot(mainLayoutFrameSender(), { [WT]: ready }, 1)
  expect(await fresh.send(snapshot)).toEqual(bound)
})

it('replaces a pane binding the window wrote ahead of the frames when another pane rebinds', async () => {
  const store = harness.mirroredStore()
  harness.setServers(store, [CAPABLE])
  harness.install(store)
  const stream = mocks.streams!.openTo(ENV)
  const sender = mainLayoutFrameSender()
  const first = serverTerminalTab('host-tab-1', LEAF_ID, 'server-pty-1', undefined, 'handle-1')
  const bound = serverLayout([
    first,
    serverTerminalTab('host-tab-2', SECOND_LEAF_ID, 'server-pty-2', undefined, 'handle-2')
  ])
  mocks.streams!.send(stream, senderSnapshot(sender, { [WT]: bound }, 1))
  await settle()

  // The first tab's pane binds a terminal the frames do not name yet, as a wake that beats them does.
  const firstTabId = toWebTerminalSurfaceTabId('host-tab-1')
  const layout = store.getState().terminalLayoutsByTabId[firstTabId]!
  store.getState().setTabLayout(firstTabId, {
    ...layout,
    ptyIdsByLeafId: { [LEAF_ID]: toRemoteRuntimePtyId('woken-ahead', ENV) }
  })

  // A frame that changes only the second tab's binding.
  mocks.streams!.send(
    stream,
    sender.records(WT, serverLayout([first, sleptTab('host-tab-2', SECOND_LEAF_ID)]), 3)
  )
  await settle()

  // As a full build of the workspace draws it.
  expect(store.getState().terminalLayoutsByTabId[firstTabId]?.ptyIdsByLeafId).toEqual({
    [LEAF_ID]: toRemoteRuntimePtyId('handle-1', ENV)
  })
  expect(
    store.getState().terminalLayoutsByTabId[toWebTerminalSurfaceTabId('host-tab-2')]?.ptyIdsByLeafId
  ).toEqual({})
})
