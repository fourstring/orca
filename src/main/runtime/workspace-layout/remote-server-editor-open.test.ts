import { expect, it } from 'vitest'
import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf
} from '../../../shared/window-ownership/window-claims'
import { explicitOpenFileCommitResultSchema } from '../../../shared/window-ownership/window-open-file'
import type { PublishedWorkspaceLayout } from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import type { RemoteLayoutUpstreamCallbacks } from './remote-server-layout-client'
import { ownedEditorFileId } from '../../../shared/workspace-session/workspace-session-pane-ownership'
import {
  BACKEND_WINDOW_HOST_CORE_CHANNEL,
  type BackendWindowTableRow
} from '../../../shared/backend/backend-window-host-contract'
import { createBackendCoreIpcHost } from '../../backend/backend-core-ipc-host'
import { installBackendWindowHost } from '../../backend/backend-window-host'
import type { OrcaRuntimeService } from '../orca-runtime'
import { workspaceIdentityFor } from '../window-ownership/workspace-identity-resolution'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import type { EditorOpen } from '../window-ownership/window-editor-admission'
import {
  ENV,
  HOST_ID,
  WS_A,
  WS_B,
  WS_C,
  WS_BROKEN,
  HOST_TERM_A,
  SERVER_REF,
  MAIN_SOURCE,
  pairedDisplay,
  pairedFile,
  originA,
  routeOriginA,
  createPairedEditorLayout,
  createColdPairedHarness
} from './remote-server-editor-open.test-fixture'

function makeLayout(
  worktreeId: string,
  groups: { id: string; tabIds: string[] }[],
  tabs: PublishedWorkspaceLayout['tabs']
): PublishedWorkspaceLayout {
  return {
    worktreeId,
    groups,
    tabs,
    editorFiles: [],
    browserTabs: []
  }
}

it.each([WS_A, folderWorkspaceKey('test-folder')])(
  'admits %s via a subscribed live session without any local registration, and waits for its exact frame',
  async (key) => {
    const status: RuntimeHostStatusSnapshot = {
      environmentId: ENV,
      pairingRevision: 1,
      sequence: 1,
      checkedAt: 1,
      verification: 'verified',
      transport: 'ready',
      status: {
        runtimeId: 'rt-1',
        rendererGraphEpoch: 0,
        graphStatus: 'ready',
        authoritativeWindowId: null,
        liveTabCount: 0,
        liveLeafCount: 0,
        capabilities: ['layout.intents.v1', 'layout.remoteClient.v1', 'layout.guardedPreview.v1']
      }
    }
    const callbacks: RemoteLayoutUpstreamCallbacks[] = []
    const { ownership, manager, split } = createPairedEditorLayout()
    ownership.setPorts({ layout: { ...split.layoutPort(), publishOwnerChange: () => {} } })
    expect(workspaceIdentityFor(key)).toBe(`local|${key}`)
    const detach = manager.attachTransport({
      getInitialStatuses: () => [status],
      getStatus: () => status,
      onStatusChanged: () => () => {},
      subscribeLayout: async (_environment, upstream) => {
        callbacks.push(upstream)
        return { close: () => {} }
      },
      applyLayout: async (_environment, command) => {
        expect(command).toMatchObject({
          type: 'openEditorTab',
          workspace: key,
          fileId: ownedEditorFileId('/ws-a/new', key, undefined),
          expectedPreview: { tabId: 'old', entityId: '/ws-a/old', groupId: 'group' }
        })
        return { ok: true, result: { tabId: 'new' }, frameSeq: 2 }
      }
    })
    const sub = manager.subscribeForWindow({
      environmentId: ENV,
      subscriptionId: 'sub',
      windowKey: MAIN_WINDOW_KEY,
      emit: () => {}
    })
    const send = (id: string, entityId: string, seq: number) => {
      const layout = makeLayout(
        key,
        [{ id: 'group', tabIds: [id] }],
        [
          {
            id,
            entityId,
            kind: 'editor',
            isPreview: true,
            executionHostId: 'local',
            createdAt: 1,
            customTitle: null,
            color: null
          }
        ]
      )
      layout.editorFiles = [{ filePath: `/ws-a/${id}`, relativePath: id, language: 'plaintext' }]
      callbacks[0]!.onResponse({
        id: 'sub',
        ok: true,
        result: { type: 'snapshot', epoch: 'ep-1', seq, workspaces: [{ key, layout }] },
        _meta: { runtimeId: 'rt-1' }
      })
    }
    send('old', '/ws-a/old', 1)
    const workspace = workspaceIdentityOf(HOST_ID, key)
    let complete = false
    const server = { environmentId: ENV, epoch: 'ep-1', pairingRevision: 1, runtimeId: 'rt-1' }
    const open: EditorOpen = {
      type: 'openEditorTab',
      workspace: key,
      tabId: 'new',
      contentType: 'editor',
      groupId: 'group',
      fileId: ownedEditorFileId('/ws-a/new', key, ENV),
      preview: true,
      file: {
        filePath: '/ws-a/new',
        relativePath: 'new',
        language: 'plaintext',
        runtimeEnvironmentId: ENV
      },
      expectedPreview: {
        tabId: 'old',
        groupId: 'group',
        entityId: ownedEditorFileId('/ws-a/old', key, ENV)
      }
    }
    for (const request of [
      { ...open, workspace: `local|${key}` },
      { ...open, workspace: 'missing' }
    ]) {
      expect(
        await split.applyClient(request, MAIN_WINDOW_KEY, undefined, false, { server })
      ).toEqual({ ok: false, code: 'host_not_owned' })
    }
    expect(
      await split.applyClient(open, MAIN_WINDOW_KEY, undefined, false, {
        server: { ...server, epoch: 'old' }
      })
    ).toEqual({ ok: false, code: 'host_not_owned' })
    const pending = split
      .applyClient(open, MAIN_WINDOW_KEY, undefined, false, { server })
      .then((reply) => {
        complete = true
        return reply
      })
    await Promise.resolve()
    await Promise.resolve()
    expect(complete).toBe(false)
    send('new', ownedEditorFileId('/ws-a/new', key, undefined), 2)
    expect(await pending).toMatchObject({ ok: true, result: { tabId: 'new' }, frameSeq: 2 })
    expect(manager.readWorkspace(workspace)?.tabs[0]?.entityId).toBe(
      ownedEditorFileId('/ws-a/new', key, ENV)
    )
    sub.unsubscribe()
    expect(await split.applyClient(open, MAIN_WINDOW_KEY, undefined, false, { server })).toEqual({
      ok: false,
      code: 'host_not_owned'
    })
    detach()
  }
)

function mountBackendWindowCore(h: ReturnType<typeof createColdPairedHarness>) {
  const ipc = createBackendCoreIpcHost()
  const rows = new Map<string, BackendWindowTableRow>([
    [
      MAIN_WINDOW_KEY,
      {
        windowKey: MAIN_WINDOW_KEY,
        kind: 'main',
        rendererId: 1,
        docGeneration: 1,
        windowId: 1,
        crashed: false,
        focused: true
      }
    ]
  ])
  const host = installBackendWindowHost({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: backend window calls use only the ownership, split and layout subscription ports provided here.
    runtime: {
      windowOwnership: h.ownership,
      splitWorkspaces: h.split,
      hasLayoutSubscription: (key: string) => h.live.has(key),
      onLayoutSubscriptionReady: () => () => {}
    } as unknown as OrcaRuntimeService,
    registrar: ipc.registrar,
    callHost: async (params) => {
      if (params.op === 'window' && params.action.type === 'open') {
        const key = params.action.request.windowKey
        h.live.add(key)
        const id = h.live.size
        const row: BackendWindowTableRow = {
          windowKey: key,
          kind: params.action.request.kind,
          rendererId: id,
          docGeneration: 1,
          windowId: id,
          crashed: false,
          focused: false
        }
        rows.set(key, row)
        return { ok: true, row }
      }
      if (params.op === 'window' && params.action.type === 'destroy') {
        h.live.delete(params.action.windowKey)
        rows.delete(params.action.windowKey)
      }
      return null
    }
  })
  ipc.notify({
    channel: 'window:visibility',
    senderId: 0,
    args: [
      { live: true, visible: true, focused: true, battery: false, windows: [...rows.values()] }
    ]
  })
  return {
    call: (payload: unknown, signal = new AbortController().signal) =>
      ipc.invoke(
        { channel: BACKEND_WINDOW_HOST_CORE_CHANNEL, senderId: 0, args: [payload] },
        signal
      ),
    dispose: () => {
      host.dispose()
      ipc.dispose()
    }
  }
}

it('opens links from live paired workspace A into catalog-backed cold workspaces B and C via existing owner and new window', async () => {
  const h = createColdPairedHarness({
    seededRoots: {
      [WS_A]: '/remote/ws-a',
      [WS_B]: '/remote/ws-b',
      [WS_C]: '/remote/ws-c',
      [WS_BROKEN]: '/remote/ws-broken'
    }
  })
  const { ownership, manager, split, mainFrames, detach } = h
  let subMain = h.subscribeMain()
  try {
    h.sendInitialSnapshot()
    const cache = manager.cacheFor(ENV)!
    const origDesktopLayout = cache.desktopLayout.bind(cache)
    cache.desktopLayout = (key) => (key === WS_BROKEN ? undefined : origDesktopLayout(key))

    const wsB = workspaceIdentityOf(HOST_ID, WS_B)
    const wsC = workspaceIdentityOf(HOST_ID, WS_C)
    const displayB = pairedDisplay(WS_B)
    const displayC = pairedDisplay(WS_C)
    const displayBroken = pairedDisplay(WS_BROKEN)
    const fileB = pairedFile('/remote/ws-b/src/index.ts', 'src/index.ts')
    const fileC = pairedFile('/remote/ws-c/src/app.ts', 'src/app.ts')
    const fileBroken = pairedFile('/remote/ws-broken/a.ts')
    const openRoute = (
      display: ReturnType<typeof pairedDisplay>,
      filePath: string,
      windowKey: string,
      view?: { tabId: string; entityId: string }
    ) =>
      split.resolveWindowRoute({
        source: MAIN_SOURCE,
        origin: routeOriginA(filePath),
        display,
        intent: { op: 'openFile', windowKey, ...(view ? { view } : {}) }
      })

    expect(cache.get(WS_B)).toBeUndefined()
    expect(cache.get(WS_BROKEN)).toBeDefined()
    expect(manager.activeSessionOf(wsB)?.fanout.hasWorkspace(MAIN_WINDOW_KEY, WS_B)).toBe(false)

    expect(
      split.explicitOpen.list({
        source: MAIN_SOURCE,
        origin: originA,
        display: displayB,
        file: fileB
      })
    ).toEqual({
      ok: true,
      windows: [
        {
          windowKey: MAIN_WINDOW_KEY,
          windowNumber: 1,
          title: 'Main Window',
          isCurrent: true,
          ownerEmpty: true
        }
      ],
      hasMultipleLiveWindows: false,
      canOpenNewWindow: true
    })
    expect(h.getModel().workspaces[WS_B]).toBeUndefined()
    expect(cache.get(WS_B)).toBeUndefined()
    expect(manager.activeSessionOf(wsB)?.fanout.hasWorkspace(MAIN_WINDOW_KEY, WS_B)).toBe(false)

    expect(
      split.explicitOpen.list({
        source: MAIN_SOURCE,
        origin: originA,
        display: displayBroken,
        file: fileBroken
      })
    ).toEqual({ ok: false, reason: 'layout_unavailable' })
    expect(openRoute(displayBroken, fileBroken.filePath, MAIN_WINDOW_KEY)).toEqual({
      ok: false,
      reason: 'layout_unavailable'
    })
    expect(
      split.explicitOpen.list({
        source: MAIN_SOURCE,
        origin: originA,
        display: pairedDisplay(WS_B, { ...SERVER_REF, epoch: 'ep-old' }),
        file: fileB
      })
    ).toEqual({ ok: false, reason: 'stale_layout' })
    expect(
      split.explicitOpen.list({
        source: MAIN_SOURCE,
        origin: originA,
        display: pairedDisplay('repo::/ws-missing'),
        file: pairedFile('/remote/ws-missing/a.ts')
      })
    ).toEqual({ ok: false, reason: 'unauthorized_resource' })
    expect(
      split.explicitOpen.list({
        source: MAIN_SOURCE,
        origin: originA,
        display: displayB,
        file: { ...fileB, filePath: '/remote/ws-b-other/a.ts' }
      })
    ).toEqual({ ok: false, reason: 'unauthorized_resource' })
    expect(
      split.explicitOpen.list({
        source: MAIN_SOURCE,
        origin: { display: pairedDisplay(WS_A), sourceTabId: 'forged-tab' },
        display: displayB,
        file: fileB
      })
    ).toEqual({ ok: false, reason: 'forbidden' })
    expect(
      split.resolveWindowRoute({
        source: MAIN_SOURCE,
        display: displayB,
        intent: { op: 'listNoteTargets' }
      })
    ).toEqual({ ok: false, reason: 'layout_unavailable' })
    expect(
      split.resolveWindowRoute({
        source: MAIN_SOURCE,
        display: displayB,
        intent: { op: 'deliverNotes', target: { kind: 'agent-session', entityId: 'sess-1' } }
      })
    ).toEqual({ ok: false, reason: 'layout_unavailable' })
    const ordinaryColdOpen: EditorOpen = {
      type: 'openEditorTab',
      workspace: WS_B,
      tabId: 'ordinary-cold',
      contentType: 'editor',
      fileId: ownedEditorFileId(fileB.filePath, WS_B, ENV),
      file: fileB
    }
    expect(
      await split.applyClient(ordinaryColdOpen, MAIN_WINDOW_KEY, undefined, false, {
        server: { environmentId: ENV, ...SERVER_REF }
      })
    ).toEqual({ ok: false, code: 'host_not_owned' })

    subMain.unsubscribe()
    const subOnlyA = manager.subscribeForWindow({
      environmentId: ENV,
      subscriptionId: 'sub-only-a',
      windowKey: MAIN_WINDOW_KEY,
      wanted: (key) => key === WS_A,
      emit: () => {}
    })
    expect(
      split.explicitOpen.list({
        source: MAIN_SOURCE,
        origin: originA,
        display: displayB,
        file: fileB
      })
    ).toEqual({ ok: true, windows: [], hasMultipleLiveWindows: false, canOpenNewWindow: true })
    expect(openRoute(displayB, fileB.filePath, MAIN_WINDOW_KEY)).toEqual({
      ok: false,
      reason: 'window_unavailable'
    })
    expect(
      await split.explicitOpen.commit({
        source: MAIN_SOURCE,
        origin: originA,
        display: displayB,
        file: fileB,
        target: { kind: 'window', windowKey: MAIN_WINDOW_KEY, ownerEmpty: true },
        expectedTargetDoc: '1:1'
      })
    ).toEqual({ status: 'notExecuted', reason: 'stale_layout' })
    subOnlyA.unsubscribe()
    subMain = h.subscribeMain('sub-main-2')

    expect(openRoute(displayB, fileB.filePath, MAIN_WINDOW_KEY)).toEqual({
      ok: false,
      reason: 'owner_empty'
    })
    expect(h.getModel().workspaces[WS_B]).toBeUndefined()

    const committedB = await split.explicitOpen.commit({
      source: MAIN_SOURCE,
      origin: originA,
      display: displayB,
      file: fileB,
      target: { kind: 'window', windowKey: MAIN_WINDOW_KEY, ownerEmpty: true },
      expectedTargetDoc: '1:1'
    })
    expect(committedB.status).toBe('opened')
    if (committedB.status !== 'opened') {
      return
    }
    expect(committedB).toMatchObject({
      status: 'opened',
      windowKey: MAIN_WINDOW_KEY,
      targetDoc: '1:1',
      kind: 'editor',
      reused: false,
      view: { entityId: ownedEditorFileId(fileB.filePath, WS_B, ENV) }
    })
    expect(h.getModel().workspaces[WS_A]!.tabs.map((tab) => tab.id)).toEqual([HOST_TERM_A])
    expect(h.getModel().workspaces[WS_B]!.groups).toHaveLength(1)
    expect(h.getModel().workspaces[WS_B]!.tabs).toHaveLength(1)
    expect(h.getModel().workspaces[WS_B]!.tabs[0]?.isPreview).toBeFalsy()
    expect(manager.activeSessionOf(wsB)?.fanout.hasWorkspace(MAIN_WINDOW_KEY, WS_B)).toBe(true)
    expect(
      await split.explicitOpen.waitForPublished({
        display: displayB,
        windowKey: MAIN_WINDOW_KEY,
        expectedDoc: '1:1',
        timeoutMs: 5000
      })
    ).toEqual({ ok: true })
    expect(openRoute(displayB, fileB.filePath, MAIN_WINDOW_KEY, committedB.view)).toMatchObject({
      ok: true,
      targets: [
        {
          windowKey: MAIN_WINDOW_KEY,
          doc: '1:1',
          groupId: committedB.groupId,
          tabId: committedB.view.tabId
        }
      ]
    })

    mainFrames.length = 0
    const committedC = await split.explicitOpen.commit({
      source: MAIN_SOURCE,
      origin: originA,
      display: displayC,
      file: fileC,
      target: { kind: 'new-window' }
    })
    expect(committedC.status).toBe('opened')
    if (committedC.status !== 'opened') {
      return
    }
    const newWinKey = committedC.windowKey
    expect(newWinKey).not.toBe(MAIN_WINDOW_KEY)
    expect(committedC.view.entityId).toBe(ownedEditorFileId(fileC.filePath, WS_C, ENV))
    expect(committedC.reused).toBe(false)
    expect(h.getModel().workspaces[WS_A]!.tabs.map((tab) => tab.id)).toEqual([HOST_TERM_A])
    expect(h.getModel().workspaces[WS_C]!.groups).toHaveLength(1)
    expect(h.getModel().workspaces[WS_C]!.tabs).toHaveLength(1)
    expect(h.getModel().workspaces[WS_C]!.tabs[0]?.isPreview).toBeFalsy()
    expect(ownership.groups.ownerOfTab(wsC, committedC.view.tabId)).toBe(newWinKey)
    expect(mainFrames.some((frame) => JSON.stringify(frame).includes(committedC.view.tabId))).toBe(
      false
    )
    expect(manager.activeSessionOf(wsC)?.fanout.hasWorkspace(newWinKey, WS_C)).toBe(false)

    let publishedSettled = false
    const waitNewPub = split.explicitOpen
      .waitForPublished({
        display: displayC,
        windowKey: newWinKey,
        expectedDoc: committedC.targetDoc,
        timeoutMs: 5000
      })
      .then((res) => {
        publishedSettled = true
        return res
      })
    await Promise.resolve()
    expect(publishedSettled).toBe(false)
    expect(openRoute(displayC, fileC.filePath, newWinKey, committedC.view)).toEqual({
      ok: false,
      reason: 'window_unavailable'
    })

    const newWinFrames: WorkspaceLayoutStreamFrame[] = []
    const subNew = manager.subscribeForWindow({
      environmentId: ENV,
      subscriptionId: 'sub-new',
      windowKey: newWinKey,
      emit: (frame) => newWinFrames.push(frame)
    })
    try {
      expect(await waitNewPub).toEqual({ ok: true })
      expect(manager.activeSessionOf(wsC)?.fanout.hasWorkspace(newWinKey, WS_C)).toBe(true)
      expect(
        newWinFrames.some(
          (f) =>
            f.type === 'snapshot' &&
            f.workspaces.some(
              (e) => e.key === WS_C && e.layout.tabs.some((t) => t.id === committedC.view.tabId)
            )
        )
      ).toBe(true)
      expect(openRoute(displayC, fileC.filePath, newWinKey, committedC.view)).toMatchObject({
        ok: true,
        targets: [
          {
            windowKey: newWinKey,
            doc: committedC.targetDoc,
            groupId: committedC.groupId,
            tabId: committedC.view.tabId
          }
        ]
      })
    } finally {
      subNew.unsubscribe()
    }
  } finally {
    subMain.unsubscribe()
    detach()
  }
})

it('resolves paired cross-workspace roots on demand when default catalog has pairedServerRows=null', async () => {
  const WS_ARCHIVED = 'repo::/ws-archived'
  const WS_WRONG_ID = 'repo::/ws-wrong-id'
  const lookupCalls: string[] = []
  let pendingGate: PromiseWithResolvers<void> | null = null
  let enteredLookup: PromiseWithResolvers<void> | null = null
  const remoteRows: Record<string, { workspaceKey: string; path: string; isArchived: boolean }> = {
    [WS_B]: { workspaceKey: WS_B, path: 'C:\\remote\\ws-b', isArchived: false },
    [WS_C]: { workspaceKey: WS_C, path: '/remote/ws-c', isArchived: false },
    [WS_ARCHIVED]: { workspaceKey: WS_ARCHIVED, path: '/remote/ws-archived', isArchived: true },
    [WS_WRONG_ID]: { workspaceKey: WS_C, path: '/remote/ws-wrong-id', isArchived: false }
  }
  const h = createColdPairedHarness({
    lookupWorkspaceRow: async (query) => {
      lookupCalls.push(query.workspaceKey)
      expect(query).toMatchObject({ environmentId: ENV, pairingRevision: 1, runtimeId: 'rt-1' })
      if (pendingGate) {
        const gate = pendingGate
        pendingGate = null
        enteredLookup?.resolve()
        enteredLookup = null
        await gate.promise
      }
      if (query.signal?.aborted) {
        return { status: 'cancelled' }
      }
      const row = remoteRows[query.workspaceKey]
      return row ? { status: 'found', row: { exists: true, ...row } } : { status: 'not_found' }
    }
  })
  const core = mountBackendWindowCore(h)
  const subMain = h.subscribeMain()
  try {
    h.sendInitialSnapshot()
    expect(h.catalog.findWorkspaceRow(HOST_ID, WS_B)).toEqual({ exists: false, isArchived: false })
    const displayB = pairedDisplay(WS_B)
    const displayC = pairedDisplay(WS_C)
    const fileB = pairedFile('C:/remote/ws-b/src/cold-target.ts', 'src/cold-target.ts')
    const fileC = pairedFile('/remote/ws-c/src/app.ts', 'src/app.ts')
    const listCall = (
      display: ReturnType<typeof pairedDisplay>,
      file: ReturnType<typeof pairedFile>,
      origin: {
        readonly display: ReturnType<typeof pairedDisplay>
        readonly sourceTabId: string
      } = originA
    ) => ({ call: 'listExplicitOpenWindows', args: { source: MAIN_SOURCE, origin, display, file } })
    const routeCall = (
      display: ReturnType<typeof pairedDisplay>,
      filePath: string,
      windowKey: string,
      view?: { tabId: string; entityId: string }
    ) => ({
      call: 'windowRoute',
      args: {
        source: MAIN_SOURCE,
        origin: routeOriginA(filePath),
        display,
        intent: { op: 'openFile', windowKey, ...(view ? { view } : {}) }
      }
    })

    // 1. Cold Windows-root target B lists existing owner window and new-window without catalog seeding.
    expect(await core.call(listCall(displayB, fileB))).toEqual({
      ok: true,
      windows: [
        {
          windowKey: MAIN_WINDOW_KEY,
          windowNumber: 1,
          title: 'Main Window',
          isCurrent: true,
          ownerEmpty: true
        }
      ],
      hasMultipleLiveWindows: false,
      canOpenNewWindow: true
    })
    expect(lookupCalls).toEqual([WS_B])
    expect(h.getApplyCount()).toBe(0)

    // 2. Negative guards refuse with zero writes: escape, missing, mismatched id, archived, stale epoch, forged source, abort.
    expect(
      await core.call(listCall(displayB, { ...fileB, filePath: 'C:/remote/ws-b-other/a.ts' }))
    ).toEqual({ ok: false, reason: 'unauthorized_resource' })
    expect(
      await core.call(
        listCall(pairedDisplay('repo::/ws-missing'), pairedFile('/remote/ws-missing/a.ts'))
      )
    ).toEqual({ ok: false, reason: 'unauthorized_resource' })
    expect(
      await core.call(listCall(pairedDisplay(WS_WRONG_ID), pairedFile('/remote/ws-wrong-id/a.ts')))
    ).toEqual({ ok: false, reason: 'unauthorized_resource' })
    const displayArch = pairedDisplay(WS_ARCHIVED)
    const fileArch = pairedFile('/remote/ws-archived/a.ts')
    expect(await core.call(listCall(displayArch, fileArch))).toMatchObject({
      ok: true,
      canOpenNewWindow: false
    })
    expect(
      await core.call({
        call: 'commitExplicitOpenFile',
        args: {
          source: MAIN_SOURCE,
          origin: originA,
          display: displayArch,
          file: fileArch,
          target: { kind: 'new-window' }
        }
      })
    ).toEqual({ status: 'notExecuted', reason: 'workspace_archived' })
    lookupCalls.length = 0
    expect(
      await core.call(listCall(pairedDisplay(WS_B, { ...SERVER_REF, epoch: 'ep-old' }), fileB))
    ).toEqual({ ok: false, reason: 'stale_layout' })
    expect(
      await core.call(
        listCall(displayB, fileB, { display: pairedDisplay(WS_A), sourceTabId: 'forged' })
      )
    ).toEqual({ ok: false, reason: 'forbidden' })
    expect(lookupCalls).toEqual([])
    const abortCtrl = new AbortController()
    const abortGate = Promise.withResolvers<void>()
    pendingGate = abortGate
    enteredLookup = Promise.withResolvers<void>()
    const abortedCall = core.call(listCall(displayB, fileB), abortCtrl.signal)
    await enteredLookup.promise
    abortCtrl.abort()
    abortGate.resolve()
    expect(await abortedCall).toEqual({ ok: false, reason: 'cancelled' })
    expect(h.getApplyCount()).toBe(0)

    // 3. Existing owner window B: placement -> commit -> publish -> post-commit navigate (still no root in catalog).
    expect(await core.call(routeCall(displayB, fileB.filePath, MAIN_WINDOW_KEY))).toEqual({
      ok: false,
      reason: 'owner_empty'
    })
    const committedB = explicitOpenFileCommitResultSchema.parse(
      await core.call({
        call: 'commitExplicitOpenFile',
        args: {
          source: MAIN_SOURCE,
          origin: originA,
          display: displayB,
          file: fileB,
          target: { kind: 'window', windowKey: MAIN_WINDOW_KEY, ownerEmpty: true },
          expectedTargetDoc: '1:1'
        }
      })
    )
    expect(committedB.status).toBe('opened')
    if (committedB.status !== 'opened') {
      return
    }
    expect(committedB).toMatchObject({
      status: 'opened',
      windowKey: MAIN_WINDOW_KEY,
      reused: false,
      view: { entityId: ownedEditorFileId(fileB.filePath, WS_B, ENV) }
    })
    expect(
      await core.call({
        call: 'waitExplicitOpenTargetPublished',
        args: { display: displayB, windowKey: MAIN_WINDOW_KEY, expectedDoc: '1:1', timeoutMs: 5000 }
      })
    ).toEqual({ ok: true })
    expect(h.catalog.findWorkspaceRow(HOST_ID, WS_B)).toEqual({ exists: true, isArchived: false })
    expect(
      await core.call(routeCall(displayB, fileB.filePath, MAIN_WINDOW_KEY, committedB.view))
    ).toMatchObject({
      ok: true,
      targets: [
        {
          windowKey: MAIN_WINDOW_KEY,
          doc: '1:1',
          groupId: committedB.groupId,
          tabId: committedB.view.tabId
        }
      ]
    })

    // 4. New window C: reuses single per-request lookup through new-window recheck, publishes and navigates.
    lookupCalls.length = 0
    h.mainFrames.length = 0
    const committedC = explicitOpenFileCommitResultSchema.parse(
      await core.call({
        call: 'commitExplicitOpenFile',
        args: {
          source: MAIN_SOURCE,
          origin: originA,
          display: displayC,
          file: fileC,
          target: { kind: 'new-window' }
        }
      })
    )
    expect(committedC.status).toBe('opened')
    if (committedC.status !== 'opened') {
      return
    }
    expect(lookupCalls).toEqual([WS_C])
    expect(h.getModel().workspaces[WS_A]!.tabs.map((tab) => tab.id)).toEqual([HOST_TERM_A])
    expect(h.mainFrames.some((f) => JSON.stringify(f).includes(committedC.view.tabId))).toBe(false)
    const subNew = h.manager.subscribeForWindow({
      environmentId: ENV,
      subscriptionId: 'sub-new-r7',
      windowKey: committedC.windowKey,
      emit: () => {}
    })
    try {
      expect(
        await core.call({
          call: 'waitExplicitOpenTargetPublished',
          args: {
            display: displayC,
            windowKey: committedC.windowKey,
            expectedDoc: committedC.targetDoc,
            timeoutMs: 5000
          }
        })
      ).toEqual({ ok: true })
      expect(
        await core.call(routeCall(displayC, fileC.filePath, committedC.windowKey, committedC.view))
      ).toMatchObject({
        ok: true,
        targets: [
          {
            windowKey: committedC.windowKey,
            doc: committedC.targetDoc,
            groupId: committedC.groupId,
            tabId: committedC.view.tabId
          }
        ]
      })
    } finally {
      subNew.unsubscribe()
    }

    // 5. Stream loss mid-lookup must discard resolved row and refuse stale_layout with zero writes.
    const lossGate = Promise.withResolvers<void>()
    pendingGate = lossGate
    enteredLookup = Promise.withResolvers<void>()
    const appliesBeforeLoss = h.getApplyCount()
    const lostCall = core.call(listCall(displayC, fileC))
    await enteredLookup.promise
    h.callbacks[0]!.onClose()
    lossGate.resolve()
    expect(await lostCall).toEqual({ ok: false, reason: 'stale_layout' })
    expect(h.getApplyCount()).toBe(appliesBeforeLoss)
  } finally {
    subMain.unsubscribe()
    core.dispose()
    h.detach()
  }
})
