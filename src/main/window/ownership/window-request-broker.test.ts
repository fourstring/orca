import { expect, it } from 'vitest'
import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import { fileTabElsewhere } from '../../../shared/window-ownership/window-group-layout-moves'
import {
  windowReplySchema,
  windowRequestSchema,
  type WindowDelivery,
  type WindowOperation,
  type WindowReply,
  type WindowRequest
} from '../../../shared/window-ownership/window-request'
import {
  asLoaded,
  emptyModel,
  WS
} from '../../../shared/workspace-layout/commands/workspace-layout-command.test-fixture'
import { publishWorkspaceLayout } from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import {
  RemoteServerLayoutManager,
  type RemoteLayoutUpstreamCallbacks
} from '../../runtime/workspace-layout/remote-server-layout-client'
import { RuntimeSplitWorkspaces } from '../../runtime/window-ownership/runtime-split-workspace-layout'
import {
  harness,
  WS_ID
} from '../../runtime/window-ownership/window-ownership-tab-windows.test-fixture'
import { createNoopWindowOwnershipPorts } from '../../runtime/window-ownership/window-ownership-validation'
import { WindowRequestBroker, type RequestDocument } from './window-request-broker'

const display = { hostId: 'local', workspaceKey: WS } as const
const target = { kind: 'agent-session', entityId: 'session' } as const
const request = {
  v: 1,
  id: 1,
  budgetMs: 5000,
  display,
  op: 'deliverNotes',
  target,
  ownerKey: JSON.stringify([WS, 'local']),
  notes: [{ id: 'first', filePath: 'file.ts', body: 'review', lineNumber: 14 }]
} satisfies WindowRequest

function documentFor(windowKey: string, doc: string) {
  const retired = new AbortController()
  const deliveries: WindowDelivery[] = []
  const next = Promise.withResolvers<WindowDelivery>()
  const operations = new Set<WindowOperation>(['openFile', 'listNoteTargets', 'deliverNotes'])
  const document: RequestDocument = {
    windowKey,
    doc,
    operations,
    lifetime: retired.signal,
    isCurrent: () => !retired.signal.aborted,
    send: (delivery) => {
      deliveries.push(delivery)
      next.resolve(delivery)
    }
  }
  return { document, retired, deliveries, next: next.promise, operations }
}

async function setup() {
  const world = harness({
    more: () => [
      {
        type: 'openAgentSessionTab',
        workspace: WS,
        tabId: 'actual-view',
        sessionId: 'session',
        agent: 'claude'
      }
    ]
  })
  const childKey = await world.popOut(world.b)
  const childGroup = world.groupOf(world.b)
  const source = documentFor('main', '1:1')
  const child = documentFor(childKey, '2:1')
  const documents = new Map([
    ['main', source.document],
    [childKey, child.document]
  ])
  world.service.setPorts({
    windows: {
      ...createNoopWindowOwnershipPorts().windows,
      isLive: (key) => world.live.has(key),
      isReady: (key) => world.live.has(key),
      getDocumentGeneration: (key) => documents.get(key)?.doc ?? null
    }
  })
  const split = new RuntimeSplitWorkspaces({
    ownership: world.service,
    sessionHostOf: () => 'local',
    readPartition: () => asLoaded({ ...emptyModel(), workspaces: { [WS]: world.layout() } }),
    resolveWorkspace: () => WS_ID,
    apply: async () => {
      throw new Error('Placement must not write')
    }
  })
  const move = () => {
    world.write({
      type: 'moveTab',
      workspace: WS,
      tabId: 'actual-view',
      toGroupId: childGroup,
      index: 0
    })
  }
  const core = {
    isWindowClosing: world.service.isWindowClosing,
    resolveWindowRoute: async (query: Parameters<typeof split.resolveWindowRoute>[0]) =>
      split.resolveWindowRoute(query),
    waitUntilWindowReady: async () => true
  }
  const broker = new WindowRequestBroker(core, (key) => documents.get(key))
  const dispatch = (input: WindowRequest) => broker.dispatch(source.document, input)
  const reply = (
    sender: RequestDocument,
    delivery: WindowDelivery,
    result: WindowReply['result']
  ) =>
    broker.reply(sender, {
      v: 1,
      op: delivery.request.op,
      attempt: delivery.attempt,
      result
    })
  return { world, source, child, childGroup, documents, move, core, broker, dispatch, reply }
}

it('joins one version, follows the moved chat and ignores foreign replies', async () => {
  const { core, move, dispatch, reply, child, childGroup, source } = await setup()
  core.waitUntilWindowReady = async () => {
    move()
    core.waitUntilWindowReady = async () => true
    return true
  }
  const pending = dispatch(windowRequestSchema.parse(request))
  const duplicate = dispatch(windowRequestSchema.parse({ ...request, notes: [...request.notes] }))
  const changed = { ...request, notes: [{ ...request.notes[0]!, body: 'edited' }] }
  expect(await dispatch(changed)).toEqual({ status: 'notExecuted', reason: 'id_conflict' })
  const delivery = await child.next
  expect(delivery).toMatchObject({ tabId: 'actual-view', groupId: childGroup })
  reply(source.document, delivery, { status: 'notExecuted', reason: 'cancelled' })
  reply(child.document, delivery, { status: 'completed', stage: 'submitted', tabId: 'actual-view' })
  reply(child.document, delivery, { status: 'completed', stage: 'recorded', tabId: 'actual-view' })
  const receipt = {
    status: 'completed',
    stage: 'recorded',
    tabId: 'actual-view',
    windowKey: child.document.windowKey
  }
  expect(await pending).toEqual(receipt)
  expect(await duplicate).toEqual(receipt)
  expect(await dispatch(request)).toEqual(receipt)
  expect(child.deliveries).toHaveLength(1)
  expect(source.deliveries).toEqual([])
})

it('keeps a dispatched write unknown across reload and a late answer', async () => {
  const { documents, child, dispatch, reply, move } = await setup()
  move()
  const pending = dispatch(windowRequestSchema.parse(request))
  const delivery = await child.next
  const next = documentFor(child.document.windowKey, '2:2')
  documents.set(next.document.windowKey, next.document)
  child.retired.abort()
  const result = { status: 'completed', stage: 'recorded', tabId: 'actual-view' } as const
  reply(next.document, delivery, result)
  reply(child.document, delivery, result)
  expect(await pending).toEqual({ status: 'unknown', stage: 'dispatched', reason: 'lost' })
  expect(await dispatch(request)).toEqual(await pending)
  expect(await dispatch({ ...request, id: 2 })).toEqual({
    status: 'notExecuted',
    reason: 'busy',
    noteConflict: 'unconfirmed'
  })
  expect(child.deliveries).toHaveLength(1)
  expect(next.deliveries).toEqual([])
})

it('uses the selected document’s visible group, not a sibling or a same-name host', async () => {
  const { world, child, dispatch, reply, source } = await setup()
  const open = {
    v: 1,
    id: 1,
    budgetMs: 5000,
    op: 'openFile',
    display,
    windowKey: 'main',
    action: { kind: 'placement' }
  } satisfies WindowRequest
  world.write({
    type: 'createEmptyGroup',
    workspace: WS,
    groupId: 'selected',
    split: { besideGroupId: world.groupOf(world.a), direction: 'right' }
  })
  const pending = dispatch(open)
  reply(source.document, await source.next, { status: 'selection', activeGroupId: 'selected' })
  expect(await pending).toEqual({ status: 'placement', windowKey: 'main', groupId: 'selected' })
  const twin = { ...open, id: 2, display: { ...display, hostId: 'ssh:twin' as const } }
  expect(await dispatch(twin)).toEqual({ status: 'notExecuted', reason: 'display_mismatch' })
  child.operations.clear()
  expect(await dispatch({ ...open, id: 3, windowKey: child.document.windowKey })).toEqual({
    status: 'notExecuted',
    reason: 'unsupported'
  })
  expect(child.deliveries).toEqual([])
})

it('allows the empty workspace owner as a sender but not as a destination', async () => {
  const { world, child, core, documents, move } = await setup()
  move()
  world.write({ type: 'closeTabs', workspace: WS, tabIds: [world.a, world.c] })
  expect(world.service.shareOf('main', WS_ID)).toEqual({ kind: 'groups', groupIds: new Set() })

  const owner = { windowKey: 'main', doc: '1:1' }
  const unrelated = { windowKey: 'unrelated', doc: '3:1' }
  world.live.add(unrelated.windowKey)
  documents.set(unrelated.windowKey, documentFor(unrelated.windowKey, unrelated.doc).document)
  const windowKey = child.document.windowKey
  const open = { op: 'openFile', windowKey } as const
  const intents = [open, { op: 'listNoteTargets' }, { op: 'deliverNotes', target }] as const
  for (const intent of intents) {
    expect(await core.resolveWindowRoute({ source: owner, display, intent })).toMatchObject({
      ok: true,
      targets: [{ windowKey, doc: '2:1' }]
    })
    expect(await core.resolveWindowRoute({ source: unrelated, display, intent })).toEqual({
      ok: false,
      reason: 'no_share'
    })
  }
  const place = (key: string) =>
    core.resolveWindowRoute({ source: owner, display, intent: { ...open, windowKey: key } })
  expect(await place('main')).toEqual({ ok: false, reason: 'owner_empty' })
  expect(await place('unrelated')).toEqual({ ok: false, reason: 'no_share' })
})

it('locates the exact single-file diff found by admission only in its actual window', async () => {
  const { world, child, childGroup, core } = await setup()
  const file = { filePath: '/w/a.ts', relativePath: 'a.ts', language: 'typescript' }
  world.write({
    type: 'openEditorTab',
    workspace: WS,
    groupId: childGroup,
    tabId: 'working',
    fileId: 'diff:working',
    contentType: 'diff',
    view: { file, view: { mode: 'diff', diffSource: 'unstaged' } }
  })
  world.write({ type: 'closeTabs', workspace: WS, tabIds: [world.b] })
  world.write({
    type: 'openEditorTab',
    workspace: WS,
    groupId: world.groupOf(world.a),
    tabId: 'all',
    fileId: 'diff:all',
    contentType: 'diff',
    view: { file, view: { mode: 'diff', diffSource: 'combined-all' } }
  })
  const layout = world.layout()
  expect(layout.groups.find((group) => group.id === childGroup)?.tabOrder).toEqual(['working'])
  const visible = (tab: { id: string }) => world.groupOf(tab.id) !== childGroup
  expect(fileTabElsewhere(layout, { file }, visible, 'local')).toBe('working')
  const navigate = (windowKey: string, tabId: string, entityId: string) =>
    core.resolveWindowRoute({
      source: { windowKey: 'main', doc: '1:1' },
      display,
      intent: { op: 'openFile', windowKey, view: { tabId, entityId } }
    })
  const windowKey = child.document.windowKey
  expect(await navigate(windowKey, 'working', 'diff:working')).toMatchObject({
    ok: true,
    targets: [{ windowKey, doc: '2:1', groupId: childGroup, tabId: 'working' }]
  })
  expect(await navigate('main', 'working', 'diff:working')).toEqual({ ok: false, reason: 'moved' })
  expect(await navigate(windowKey, 'working', file.filePath)).toEqual({
    ok: false,
    reason: 'binding_changed'
  })
  const missing = { ok: false, reason: 'missing_tab' }
  expect(await navigate('main', 'all', 'diff:all')).toEqual(missing)
  expect(await navigate('main', 'actual-view', 'session')).toEqual(missing)
  expect(world.layout()).toBe(layout)
})

it('keeps verified summaries when another window claims a chat it does not hold', async () => {
  const { dispatch, reply, child, source } = await setup()
  const pending = dispatch({ v: 1, id: 1, budgetMs: 5000, op: 'listNoteTargets', display })
  const item = { target, tabId: 'actual-view', name: 'one' }
  reply(source.document, await source.next, { status: 'targets', items: [item] })
  reply(child.document, await child.next, { status: 'targets', items: [item] })
  expect(await pending).toEqual({
    status: 'targets',
    items: [{ ...item, windowKey: 'main' }],
    partial: true
  })
})

it('requires the live paired frame and subscription despite a local twin', async () => {
  const { world } = await setup()
  const manager = new RemoteServerLayoutManager((key, identity) =>
    world.service.shareOf(key, identity)
  )
  const split = new RuntimeSplitWorkspaces({
    ownership: world.service,
    sessionHostOf: () => 'local',
    readPartition: () => asLoaded({ ...emptyModel(), workspaces: { [WS]: world.layout() } }),
    resolveWorkspace: () => WS_ID,
    remoteLayouts: () => manager,
    apply: async () => {
      throw new Error('Placement must not write')
    }
  })
  const status: RuntimeHostStatusSnapshot = {
    environmentId: 'remote',
    pairingRevision: 1,
    sequence: 1,
    checkedAt: 1,
    verification: 'verified',
    transport: 'ready',
    status: {
      runtimeId: 'rt',
      rendererGraphEpoch: 0,
      graphStatus: 'ready',
      authoritativeWindowId: null,
      liveTabCount: 0,
      liveLeafCount: 0,
      capabilities: ['layout.intents.v1', 'layout.remoteClient.v1']
    }
  }
  const callbacks: RemoteLayoutUpstreamCallbacks[] = []
  const detach = manager.attachTransport({
    getInitialStatuses: () => [status],
    getStatus: () => status,
    onStatusChanged: () => () => {},
    subscribeLayout: async (_env, upstream) => {
      callbacks.push(upstream)
      return { close: () => {} }
    },
    applyLayout: async () => {
      throw new Error('Placement must not write')
    }
  })
  const sub = manager.subscribeForWindow({
    environmentId: 'remote',
    subscriptionId: 'sub',
    windowKey: 'main',
    emit: () => {}
  })
  try {
    const layout = publishWorkspaceLayout(world.layout(), 'local')
    callbacks[0]!.onResponse({
      id: 'sub',
      ok: true,
      result: { type: 'snapshot', epoch: 'current', seq: 1, workspaces: [{ key: WS, layout }] },
      _meta: { runtimeId: 'rt' }
    })
    const resolve = (epoch: string) =>
      split.resolveWindowRoute({
        source: { windowKey: 'main', doc: '1:1' },
        display: {
          hostId: 'runtime:remote',
          workspaceKey: WS,
          server: { pairingRevision: 1, runtimeId: 'rt', epoch }
        },
        intent: { op: 'deliverNotes', target }
      })
    expect(resolve('current')).toMatchObject({
      ok: true,
      targets: [{ windowKey: 'main', doc: '1:1', tabId: 'actual-view' }]
    })
    expect(resolve('old')).toEqual({ ok: false, reason: 'stale_layout' })
    sub.unsubscribe()
    expect(resolve('current').ok).toBe(false)
  } finally {
    detach()
  }
})

it('rejects note bodies on discovery, injected source identity and transport-only success', () => {
  const list = { v: 1, id: 1, budgetMs: 5000, op: 'listNoteTargets', display }
  expect(windowRequestSchema.safeParse({ ...list, notes: request.notes }).success).toBe(false)
  expect(windowRequestSchema.safeParse({ ...request, source: 'main' }).success).toBe(false)
  const reply = {
    v: 1,
    attempt: '10000000-0000-4000-8000-000000000001',
    op: 'deliverNotes',
    result: { status: 'completed', stage: 'recorded', tabId: 'actual-view' }
  }
  expect(windowReplySchema.safeParse(reply).success).toBe(true)
  const result = { ...reply.result, stage: 'forwarded' }
  expect(windowReplySchema.safeParse({ ...reply, result }).success).toBe(false)
})
