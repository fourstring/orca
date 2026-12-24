import { describe, expect, it } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { BACKEND_WINDOW_HOST_CORE_CHANNEL } from '../../../shared/backend/backend-window-host-contract'
import { workspaceIdentityOf } from '../../../shared/window-ownership/window-claims'
import {
  explicitOpenFileCommitResultSchema,
  explicitOpenFileResultSchema,
  type ExplicitOpenFileCommitResult
} from '../../../shared/window-ownership/window-open-file'
import {
  asLoaded,
  emptyModel,
  WS
} from '../../../shared/workspace-layout/commands/workspace-layout-command.test-fixture'
import { publishWorkspaceLayout } from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import { applyLayoutCommand } from '../../../shared/workspace-layout/workspace-layout-commands'
import type { WorkspaceLayoutModel } from '../../../shared/workspace-layout/workspace-layout-model'
import { createBackendCoreIpcHost } from '../../backend/backend-core-ipc-host'
import { installBackendWindowHost } from '../../backend/backend-window-host'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { RuntimeSplitWorkspaces } from '../../runtime/window-ownership/runtime-split-workspace-layout'
import {
  harness,
  WS_ID
} from '../../runtime/window-ownership/window-ownership-tab-windows.test-fixture'
import { createNoopWindowOwnershipPorts } from '../../runtime/window-ownership/window-ownership-validation'
import {
  RemoteServerLayoutManager,
  type RemoteLayoutUpstreamCallbacks
} from '../../runtime/workspace-layout/remote-server-layout-client'
import {
  createBackendExplicitOpenBridge,
  registerDesktopExplicitOpenFileIpc
} from './desktop-window-open-file-ipc'
import {
  bindExplicitOpenHarness,
  createTestInvokeEventMapper,
  makeDoc,
  makePairedRemoteStatus,
  resolutionOf,
  spyWorkspaceVisibilityListeners,
  type TestRequestDoc
} from './window-explicit-file-open-harness.test-fixture'
import { WindowRequestBroker, type RequestDocument } from './window-request-broker'

describe('WP5 explicit file-open remote subscription and backend cancellation', () => {
  it('A1: waits for delayed paired remote subscription before navigating a new window', async () => {
    const world = harness()
    let remoteModel: WorkspaceLayoutModel = {
      ...emptyModel(),
      workspaces: { [WS]: world.layout() }
    }
    let seq = 1
    const remoteWsId = workspaceIdentityOf('runtime:remote', WS)
    const manager = new RemoteServerLayoutManager((key, identity) =>
      world.service.shareOf(key, identity)
    )
    const status = makePairedRemoteStatus()
    const callbacks: RemoteLayoutUpstreamCallbacks[] = []
    let layoutSeq = 100
    const detach = manager.attachTransport({
      getInitialStatuses: () => [status],
      getStatus: () => status,
      onStatusChanged: () => () => {},
      subscribeLayout: async (_env, upstream) => {
        callbacks.push(upstream)
        return { close: () => {} }
      },
      applyLayout: async (_env, command) => {
        const applied = applyLayoutCommand(remoteModel, command, {
          now: () => 1,
          mintId: () => `rm-${++layoutSeq}`,
          mintLeafId: () => `rm-leaf-${++layoutSeq}`
        })
        if (!applied.ok) {
          return { ok: false, code: applied.code }
        }
        remoteModel = applied.model
        callbacks[0]!.onResponse({
          id: 'sub',
          ok: true,
          result: {
            type: 'workspace',
            epoch: 'current',
            seq: ++seq,
            key: WS,
            layout: publishWorkspaceLayout(remoteModel.workspaces[WS]!, 'local')
          },
          _meta: { runtimeId: 'rt' }
        })
        return { ok: true, result: applied.result, frameSeq: seq }
      }
    })
    const mainSub = manager.subscribeForWindow({
      environmentId: 'remote',
      subscriptionId: 'sub-main',
      windowKey: 'main',
      emit: () => {}
    })
    const mainDoc = makeDoc('main', '1:1')
    const documents = new Map<string, TestRequestDoc>([['main', mainDoc]])
    const focusedWindows: string[] = []
    const ports = createNoopWindowOwnershipPorts()
    world.service.setPorts({
      windows: {
        ...ports.windows,
        isLive: (key) => world.live.has(key),
        isReady: (key) => world.live.has(key),
        listRegisteredWindowKeys: () => [...world.live],
        getDocumentGeneration: (key) => documents.get(key)?.document.doc ?? null,
        openWindow: (req) => {
          world.live.add(req.windowKey)
          documents.set(req.windowKey, makeDoc(req.windowKey, '2:1'))
          return true
        },
        waitUntilReady: async (key) => world.live.has(key),
        focusWindow: (key) => {
          focusedWindows.push(key)
          return true
        }
      },
      catalog: {
        ...ports.catalog,
        findWorkspaceRow: () => ({ exists: true, isArchived: false, path: '/repos/w1' })
      }
    })
    const split = new RuntimeSplitWorkspaces({
      ownership: world.service,
      sessionHostOf: () => null,
      readPartition: () => null,
      remoteLayouts: () => manager,
      resolveWorkspace: () => remoteWsId,
      apply: async () => ({ ok: false, code: 'workspace_not_found' })
    })
    world.service.setPorts({
      layout: {
        ...ports.layout,
        ...split.layoutPort(),
        publishOwnerChange: (workspaces) => manager.publishOwnerChange(workspaces)
      }
    })
    callbacks[0]!.onResponse({
      id: 'sub',
      ok: true,
      result: {
        type: 'snapshot',
        epoch: 'current',
        seq,
        workspaces: [
          { key: WS, layout: publishWorkspaceLayout(remoteModel.workspaces[WS]!, 'local') }
        ]
      },
      _meta: { runtimeId: 'rt' }
    })
    const session = manager.activeSessionOf(remoteWsId)!
    const visibilitySpy = spyWorkspaceVisibilityListeners(session)
    const commitOpened = Promise.withResolvers<ExplicitOpenFileCommitResult>()
    const { openFile, reply } = bindExplicitOpenHarness({
      world,
      split,
      documents,
      focusedWindows,
      onAfterCommit: (res) => commitOpened.resolve(res)
    })
    const display = {
      hostId: 'runtime:remote' as const,
      workspaceKey: WS,
      server: { pairingRevision: 1, runtimeId: 'rt', epoch: 'current' }
    }
    let settled = false
    const pending = openFile(mainDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin: { display },
      display,
      file: {
        filePath: '/repos/w1/paired-new.ts',
        relativePath: 'paired-new.ts',
        language: 'typescript',
        runtimeEnvironmentId: 'remote'
      },
      target: { kind: 'new-window' }
    }).then((res) => {
      settled = true
      return res
    })
    // Deterministically prove commit returned opened, claim + unlock finished, and wait subscribed before subscribing target.
    const committed = await commitOpened.promise
    expect(committed.status).toBe('opened')
    if (committed.status !== 'opened') {
      return
    }
    const newKey = committed.windowKey
    const newDoc = documents.get(newKey)!
    expect(world.service.groups.ownerOfTab(remoteWsId, committed.view.tabId)).toBe(newKey)
    expect(world.service.groups.transferContext().state.isTransferring(remoteWsId)).toBe(false)
    let enteredWait = false
    await Promise.race([
      visibilitySpy.subscribed.then(() => {
        enteredWait = true
      }),
      pending
    ])
    expect(enteredWait).toBe(true)
    expect(settled).toBe(false)
    expect(visibilitySpy.activeCount()).toBe(1)
    expect(newDoc.deliveries).toEqual([])
    // Now the new window completes its async remote subscription; navigate fires immediately.
    const newFrames: WorkspaceLayoutStreamFrame[] = []
    const newSub = manager.subscribeForWindow({
      environmentId: 'remote',
      subscriptionId: 'sub-new',
      windowKey: newKey,
      emit: (frame) => newFrames.push(frame)
    })
    expect(
      newFrames.some(
        (frame) => frame.type === 'snapshot' && frame.workspaces.some((entry) => entry.key === WS)
      )
    ).toBe(true)
    const nav = await newDoc.nextDelivery()
    expect(nav.request.op === 'openFile' && nav.request.action.kind).toBe('navigate')
    expect(nav.tabId).toBe(committed.view.tabId)
    reply(newDoc.document, nav, {
      status: 'completed',
      stage: 'navigated',
      tabId: nav.tabId!
    })
    expect(await pending).toMatchObject({
      status: 'completed',
      stage: 'navigated',
      windowKey: newKey,
      tabId: committed.view.tabId,
      reused: false
    })
    expect(world.service.groups.ownerOfTab(remoteWsId, nav.tabId)).toBe(newKey)
    expect(focusedWindows).toEqual([newKey])
    expect(visibilitySpy.activeCount()).toBe(0)
    newSub.unsubscribe()
    mainSub.unsubscribe()
    detach()
  })

  it('A1-backend: cancels in-flight backend open, publish wait, and conflict move before write', async () => {
    const world = harness()
    let model: WorkspaceLayoutModel = { ...emptyModel(), workspaces: { [WS]: world.layout() } }
    let seq = 200
    const childKey = await world.popOut(world.b)
    model = { ...model, workspaces: { [WS]: world.layout() } }
    const childGroup = model.workspaces[WS]!.groups.find((g) => g.tabOrder.includes(world.b))!.id
    const mainDoc = makeDoc('main', '1:1')
    const childDoc = makeDoc(childKey, '2:1')
    const documents = new Map<string, TestRequestDoc>([
      ['main', mainDoc],
      [childKey, childDoc]
    ])
    const layoutSubscribed = new Set<string>(['main', childKey])
    const readyListeners = new Set<(key: string) => void>()
    const readyWaitEntered = Promise.withResolvers<string>()
    const openedWindows: string[] = []
    const destroyedWindows: string[] = []
    const focusedWindows: string[] = []
    let holdNextOpenLayoutSub = true
    const releaseEntered = Promise.withResolvers<string>()
    const releaseGate = Promise.withResolvers<void>()
    let nextRendererId = 11
    const remoteWsId = workspaceIdentityOf('runtime:remote', WS)
    const manager = new RemoteServerLayoutManager((key, id) => world.service.shareOf(key, id))
    const status = makePairedRemoteStatus()
    const remoteCallbacks: RemoteLayoutUpstreamCallbacks[] = []
    const detachRemote = manager.attachTransport({
      getInitialStatuses: () => [status],
      getStatus: () => status,
      onStatusChanged: () => () => {},
      subscribeLayout: async (_env, upstream) => {
        remoteCallbacks.push(upstream)
        return { close: () => {} }
      },
      applyLayout: async () => ({ ok: false, code: 'workspace_not_found' })
    })
    const split = new RuntimeSplitWorkspaces({
      ownership: world.service,
      sessionHostOf: (key) => (key === WS ? 'local' : null),
      readPartition: () => asLoaded(model),
      remoteLayouts: () => manager,
      resolveWorkspace: () => WS_ID,
      apply: async (command, run) => {
        if (command.type === 'renameTabs') {
          return { ok: true, result: {} }
        }
        const res = applyLayoutCommand(model, command, {
          now: () => 1,
          mintId: () => `bk-${++seq}`,
          mintLeafId: () => `bk-leaf-${++seq}`,
          ...(run?.visibility ? { visibility: run.visibility } : {})
        })
        if (!res.ok) {
          return { ok: false, code: res.code }
        }
        if (run?.onApplied?.(res.result, res.model.workspaces[command.workspace]) === false) {
          return { ok: false, code: 'group_set_changed' }
        }
        model = res.model
        return { ok: true, result: res.result }
      }
    })
    const ports = createNoopWindowOwnershipPorts()
    world.service.setPorts({
      catalog: {
        ...ports.catalog,
        findWorkspaceRow: () => ({ exists: true, isArchived: false, path: '/repos/w1' })
      },
      layout: { ...ports.layout, ...split.layoutPort() }
    })
    const coreIpcHost = createBackendCoreIpcHost()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: installBackendWindowHost only reads these ownership, split and layout readiness ports.
    const runtime = {
      windowOwnership: world.service,
      splitWorkspaces: split,
      hasLayoutSubscription: (key: string) => layoutSubscribed.has(key),
      onLayoutSubscriptionReady: (fn: (key: string) => void) => {
        readyListeners.add(fn)
        if (openedWindows.length > 0 && !layoutSubscribed.has(openedWindows.at(-1)!)) {
          readyWaitEntered.resolve(openedWindows.at(-1)!)
        }
        return () => void readyListeners.delete(fn)
      }
    } as unknown as OrcaRuntimeService
    const backendHost = installBackendWindowHost({
      runtime,
      registrar: coreIpcHost.registrar,
      callHost: async (params) => {
        if (params.op !== 'window') {
          return null
        }
        const { action } = params
        if (action.type === 'open') {
          const key = action.request.windowKey
          const rendererId = nextRendererId++
          world.live.add(key)
          openedWindows.push(key)
          documents.set(key, makeDoc(key, `${rendererId}:1`))
          if (!holdNextOpenLayoutSub) {
            layoutSubscribed.add(key)
          }
          return {
            ok: true,
            row: {
              windowKey: key,
              kind: 'tab' as const,
              rendererId,
              docGeneration: 1,
              windowId: rendererId,
              crashed: false,
              focused: false
            }
          }
        }
        if (action.type === 'destroy') {
          destroyedWindows.push(action.windowKey)
          world.live.delete(action.windowKey)
          documents.delete(action.windowKey)
          return null
        }
        if (action.type === 'release') {
          releaseEntered.resolve(action.request.transferId)
          await releaseGate.promise
          return {
            response: { transferId: action.request.transferId, heldInput: {} },
            rendererId: 2,
            sourceDoc: '2:1'
          }
        }
        return null
      }
    })
    coreIpcHost.notify({
      channel: 'window:visibility',
      senderId: 0,
      args: [
        {
          live: true,
          visible: true,
          focused: true,
          battery: false,
          windows: [
            {
              windowKey: 'main',
              kind: 'main',
              rendererId: 1,
              docGeneration: 1,
              windowId: 1,
              crashed: false,
              focused: true
            },
            {
              windowKey: childKey,
              kind: 'tab',
              rendererId: 2,
              docGeneration: 1,
              windowId: 2,
              crashed: false,
              focused: false
            }
          ]
        }
      ]
    })
    let xCommitBackendPromise: Promise<unknown> | null = null
    const routeLifetime = new AbortController()
    const bridge = createBackendExplicitOpenBridge(
      (call, signal) => {
        const peerCancel = new AbortController()
        const backendPromise = coreIpcHost.invoke(
          { channel: BACKEND_WINDOW_HOST_CORE_CHANNEL, senderId: 0, args: [call] },
          peerCancel.signal
        )
        if (call.call === 'commitExplicitOpenFile' && !xCommitBackendPromise) {
          xCommitBackendPromise = backendPromise
        }
        if (!signal) {
          return backendPromise
        }
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            peerCancel.abort()
            reject(Object.assign(new Error('The request was cancelled.'), { name: 'AbortError' }))
          }
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
          backendPromise.then(
            (val) => {
              signal.removeEventListener('abort', onAbort)
              resolve(val)
            },
            (err) => {
              signal.removeEventListener('abort', onAbort)
              reject(err)
            }
          )
        })
      },
      () => routeLifetime.signal,
      () => false
    )
    const core = {
      isWindowClosing: (key: string) => world.service.isWindowClosing(key),
      ownerOf: (ws: typeof WS_ID) => world.service.ownerOf(ws),
      waitForOwnershipSettled: () => world.service.waitForOwnershipSettled(),
      waitUntilWindowReady: async (key: string) => world.live.has(key),
      claimsSnapshot: async () => world.service.claimsSnapshot(),
      listOtherWindowTabs: (asking: string) => world.service.groups.listOtherWindowTabs(asking),
      deliverLateHeldInput: () => {},
      windowRouteLifetime: () => routeLifetime.signal,
      ...bridge
    }
    const broker = new WindowRequestBroker(core, (key) => documents.get(key)?.document)
    const handlers = new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => unknown>()
    const { senderOf, eventFor } = createTestInvokeEventMapper()
    registerDesktopExplicitOpenFileIpc({
      core,
      broker,
      senderOf,
      docGenerationOf: (key) => documents.get(key)?.document.doc ?? null,
      waitForOpenFileReady: async (key, expectedDoc) =>
        documents.get(key)?.document.doc === expectedDoc,
      focusWindow: (key, expectedDoc) => {
        if (documents.get(key)?.document.doc === expectedDoc) {
          focusedWindows.push(key)
        }
      },
      bindHandler: (channel, handler) => handlers.set(channel, handler)
    })
    const openFile = async (doc: RequestDocument, raw: unknown) =>
      explicitOpenFileResultSchema.parse(
        await handlers.get('ownership:openFileInWindow')!(eventFor(doc), raw)
      )
    const display = { hostId: 'local', workspaceKey: WS } as const
    const origin = { display, sourceTabId: world.a }

    // 1. Slow new-window X waiting in backend waitUntilReady superseded by fast Y on same senderId=0.
    const xPending = openFile(mainDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin,
      display,
      file: {
        filePath: '/repos/w1/backend-cancelled.ts',
        relativePath: 'backend-cancelled.ts',
        language: 'typescript'
      },
      target: { kind: 'new-window' }
    })
    const slowNewKey = await readyWaitEntered.promise
    const yPending = openFile(mainDoc.document, {
      v: 1,
      budgetMs: 5000,
      origin,
      display,
      file: {
        filePath: '/repos/w1/backend-winner.ts',
        relativePath: 'backend-winner.ts',
        language: 'typescript'
      },
      target: { kind: 'window', windowKey: childKey }
    })
    const yPlacement = await childDoc.nextDelivery()
    broker.reply(childDoc.document, {
      v: 1,
      op: 'openFile',
      attempt: yPlacement.attempt,
      result: { status: 'selection', activeGroupId: childGroup }
    })
    const yNav = await childDoc.nextDelivery()
    broker.reply(childDoc.document, {
      v: 1,
      op: 'openFile',
      attempt: yNav.attempt,
      result: { status: 'completed', stage: 'navigated', tabId: yNav.tabId! }
    })
    expect(await yPending).toMatchObject({
      status: 'completed',
      windowKey: childKey,
      tabId: yNav.tabId
    })
    // Release late readiness so even unfixed code settles promptly instead of hanging; fixed code already cancelled.
    const listenersBeforeLateReady = readyListeners.size
    layoutSubscribed.add(slowNewKey)
    readyListeners.forEach((fn) => fn(slowNewKey))
    expect(await xCommitBackendPromise).toEqual({ status: 'notExecuted', reason: 'cancelled' })
    expect(await xPending).toEqual({ status: 'unknown', stage: 'commit', reason: 'lost' })
    expect(listenersBeforeLateReady).toBe(0)
    expect(
      model.workspaces[WS]!.editorFiles?.some(
        (f) => f.filePath === '/repos/w1/backend-cancelled.ts'
      )
    ).toBeFalsy()
    expect(
      model.workspaces[WS]!.editorFiles?.some((f) => f.filePath === '/repos/w1/backend-winner.ts')
    ).toBe(true)
    expect(destroyedWindows).toContain(slowNewKey)
    expect(world.live.has(slowNewKey)).toBe(false)
    expect(focusedWindows).toEqual([childKey])
    expect(readyListeners.size).toBe(0)

    // 2. Backend waitExplicitOpenTargetPublished aborts promptly and unsubscribes fanout listener.
    remoteCallbacks[0]!.onResponse({
      id: 'sub',
      ok: true,
      result: {
        type: 'snapshot',
        epoch: 'current',
        seq: 1,
        workspaces: [{ key: WS, layout: publishWorkspaceLayout(model.workspaces[WS]!, 'local') }]
      },
      _meta: { runtimeId: 'rt' }
    })
    const remoteSession = manager.activeSessionOf(remoteWsId)!
    const pubVisibilitySpy = spyWorkspaceVisibilityListeners(remoteSession)
    const pubAbort = new AbortController()
    const pubCall = coreIpcHost.invoke(
      {
        channel: BACKEND_WINDOW_HOST_CORE_CHANNEL,
        senderId: 0,
        args: [
          {
            call: 'waitExplicitOpenTargetPublished',
            args: {
              display: {
                hostId: 'runtime:remote',
                workspaceKey: WS,
                server: { pairingRevision: 1, runtimeId: 'rt', epoch: 'current' }
              },
              windowKey: childKey,
              expectedDoc: '2:1',
              timeoutMs: 30000
            }
          }
        ]
      },
      pubAbort.signal
    )
    await pubVisibilitySpy.subscribed
    expect(pubVisibilitySpy.activeCount()).toBe(1)
    pubAbort.abort()
    expect(await pubCall).toEqual({ ok: false, reason: 'cancelled' })
    expect(pubVisibilitySpy.activeCount()).toBe(0)

    // 3. Conflict move cancelled during quiesceTabs stops before popOut, settles hold, unlocks, and destroys idle window.
    holdNextOpenLayoutSub = false
    const conflictFile = {
      filePath: '/repos/w1/conflict-cancel.ts',
      relativePath: 'conflict-cancel.ts',
      language: 'typescript'
    }
    const added = applyLayoutCommand(
      model,
      {
        type: 'openEditorTab',
        workspace: WS,
        groupId: childGroup,
        tabId: 'conflict-tab',
        fileId: conflictFile.filePath,
        contentType: 'editor',
        file: conflictFile
      },
      { now: () => 1, mintId: () => `bk-${++seq}`, mintLeafId: () => `bk-leaf-${++seq}` }
    )
    if (!added.ok) {
      throw new Error('Expected openEditorTab fixture to succeed')
    }
    model = added.model
    const inspectConflict = await coreIpcHost.invoke(
      {
        channel: BACKEND_WINDOW_HOST_CORE_CHANNEL,
        senderId: 0,
        args: [
          {
            call: 'commitExplicitOpenFile',
            args: {
              source: { windowKey: 'main', doc: '1:1' },
              origin,
              display,
              file: conflictFile,
              target: { kind: 'new-window' }
            }
          }
        ]
      },
      new AbortController().signal
    )
    const conflictPayload = explicitOpenFileCommitResultSchema.parse(inspectConflict)
    expect(conflictPayload.status).toBe('conflict')
    if (conflictPayload.status !== 'conflict') {
      return
    }
    const moveAbort = new AbortController()
    const moveCall = coreIpcHost.invoke(
      {
        channel: BACKEND_WINDOW_HOST_CORE_CHANNEL,
        senderId: 0,
        args: [
          {
            call: 'commitExplicitOpenFile',
            args: {
              source: { windowKey: 'main', doc: '1:1' },
              origin,
              display,
              file: conflictFile,
              target: { kind: 'new-window' },
              budgetMs: 5000,
              resolution: resolutionOf('move', conflictPayload)
            }
          }
        ]
      },
      moveAbort.signal
    )
    await releaseEntered.promise
    const moveNewKey = openedWindows.at(-1)!
    moveAbort.abort()
    releaseGate.resolve()
    expect(await moveCall).toEqual({ status: 'notExecuted', reason: 'cancelled' })
    expect(world.service.groups.ownerOfTab(WS_ID, 'conflict-tab')).toBe(childKey)
    expect(world.service.groups.transferContext().state.isTransferring(WS_ID)).toBe(false)
    expect(destroyedWindows).toContain(moveNewKey)

    backendHost.dispose()
    coreIpcHost.dispose()
    detachRemote()
  })
})
