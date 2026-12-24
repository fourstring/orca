import type { BackendRuntimeCoreIpcHostParams } from '../../shared/backend/backend-runtime-contract'
import {
  BACKEND_WINDOW_HOST_CORE_CHANNEL,
  BackendWindowHostCoreCallSchema,
  BackendWindowOpenResultSchema,
  BackendWindowReleaseResultSchema,
  BackendWindowVisibilityStateSchema,
  type BackendWindowHostAction,
  type BackendWindowRestoreResult,
  type BackendWindowTableRow
} from '../../shared/backend/backend-window-host-contract'
import { MAIN_WINDOW_KEY } from '../../shared/window-ownership/window-claims'
import type { AgentHookIpcRegistrar } from '../ipc/agent-hooks/agent-hooks'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type {
  WindowOwnershipPersistencePort,
  WindowOwnershipWindowPort
} from '../runtime/window-ownership/window-ownership-ports'
import { createNoopWindowOwnershipPorts } from '../runtime/window-ownership/window-ownership-validation'
import { handleExplicitOpenBackendCall } from '../runtime/window-ownership/window-explicit-open-paired-root'
import { resolveBackendInvokeSignal } from './backend-core-ipc-host'
import { createHeldInputRehydrator } from './backend-window-held-input'
import { createBackendWindowReadyWaiters } from './backend-window-ready-waiters'
import {
  buildBackendReleaseResponse,
  createBackendViewStateWindowPort,
  handleBackendViewStateCoreCall,
  notifyBackendDocGenerationChanges
} from './backend-window-host-view-state'

export type BackendWindowHostDeps = {
  readonly runtime: OrcaRuntimeService
  readonly store?: { markQuitPending?(): void; resumeAfterQuitAborted?(): void }
  readonly registrar: AgentHookIpcRegistrar
  readonly callHost: (params: BackendRuntimeCoreIpcHostParams) => Promise<unknown>
}
export type BackendWindowHost = { dispose(): void }

const noop = () => {}

/** Owns backend window/persistence ownership ports over the control channel. */
export function installBackendWindowHost(deps: BackendWindowHostDeps): BackendWindowHost {
  const { runtime, store, registrar, callHost } = deps
  const own = runtime.windowOwnership
  let table = new Map<string, BackendWindowTableRow>()
  let fifo: Promise<void> = Promise.resolve()
  let disposed = false

  const send = (action: BackendWindowHostAction): void => {
    if (!disposed) {
      fifo = fifo.then(() =>
        disposed ? undefined : callHost({ op: 'window', action }).then(noop, noop)
      )
    }
  }
  const ask = async (action: BackendWindowHostAction): Promise<unknown> => {
    await fifo
    return disposed ? undefined : callHost({ op: 'window', action })
  }
  const isLive = (k: string): boolean => table.get(k)?.crashed === false
  const { waitUntilReady, cancelWaiters, cancelAll } = createBackendWindowReadyWaiters({
    isDisposed: () => disposed,
    isLive,
    hasLayoutSubscription: (key) => runtime.hasLayoutSubscription(key),
    onLayoutSubscriptionReady: (listener) => runtime.onLayoutSubscriptionReady(listener)
  })
  const rehydrate = createHeldInputRehydrator(send)

  const windows: WindowOwnershipWindowPort = {
    ...createBackendViewStateWindowPort(() => table, send),
    isLive,
    isCrashed: (k) => table.get(k)?.crashed === true,
    getRendererId: (k) => table.get(k)?.rendererId ?? null,
    getWindowId: (k) => table.get(k)?.windowId ?? null,
    isFocused: (k) => table.get(k)?.focused === true,
    isReady: (k) => isLive(k) && runtime.hasLayoutSubscription(k),
    listRegisteredWindowKeys: () => [...table.keys()],
    getBounds: () => null,
    translateLabel: (k) => (k === 'mainWindow' ? 'Main Window' : 'Floating Terminal'),
    openWindow: async (request) => {
      const title = own.describeClaimsTitle(request.claims ?? [request.primaryClaim])
      const raw = await ask({ type: 'open', request, title }).catch(() => null)
      const res = BackendWindowOpenResultSchema.safeParse(raw)
      if (!res.success || !res.data.ok) {
        return false
      }
      const { row } = res.data
      if (row && !table.has(row.windowKey)) {
        table.set(row.windowKey, row)
      }
      return true
    },
    openMainWindow: async () => (await ask({ type: 'openMain' }).catch(() => false)) === true,
    waitUntilReady,
    destroyWindow: (windowKey) => {
      cancelWaiters(windowKey)
      send({ type: 'destroy', windowKey })
    },
    closeWindow: (windowKey) => send({ type: 'close', windowKey }),
    revealEditor: (windowKey, target) => send({ type: 'revealEditor', windowKey, target }),
    focusWindow: (windowKey, mode) => {
      const row = table.get(windowKey)
      if (!row) {
        return false
      }
      if (row.crashed && windowKey !== MAIN_WINDOW_KEY) {
        void own.handleWindowRendererGone(windowKey, row.rendererId).catch(noop)
        return false
      }
      send({ type: 'focus', windowKey, mode })
      return true
    },
    requestRelease: async (windowKey, request, timeoutMs) => {
      const raw = await ask({ type: 'release', windowKey, request, timeoutMs }).catch(() => null)
      const res = raw == null ? null : BackendWindowReleaseResultSchema.safeParse(raw)
      return res?.success && res.data ? buildBackendReleaseResponse(res.data, rehydrate) : null
    },
    notifyReleaseAborted: (windowKey, transferId) =>
      send({ type: 'releaseAborted', windowKey, transferId }),
    notifyReleaseSettled: (windowKey, { transferId, outcome, movedTabIds, unmovedTabIds }) =>
      send({
        type: 'releaseSettled',
        windowKey,
        notice: {
          transferId,
          outcome,
          ...(movedTabIds ? { movedTabIds: [...movedTabIds] } : {}),
          ...(unmovedTabIds ? { unmovedTabIds: [...unmovedTabIds] } : {})
        }
      }),
    broadcastChanged: (snapshot) => send({ type: 'changed', snapshot }),
    sendMoved: (windowKey, notice) => send({ type: 'moved', windowKey, notice }),
    sendMoveFailed: (windowKey, notice) => send({ type: 'moveFailed', windowKey, notice }),
    onBotMovesCommitted: (moves) => moves.length > 0 && send({ type: 'botMoves', moves })
  }
  const persistence: WindowOwnershipPersistencePort = {
    setWindowPayload: (windowKey, payload, opts) => {
      const parentWindowKey = opts?.parentWindowKey
      send({ type: 'payload', windowKey, payload, ...(parentWindowKey ? { parentWindowKey } : {}) })
    },
    clearWindowPayload: (windowKey) => send({ type: 'payload', windowKey })
  }
  own.setPorts({ windows, persistence })

  const onVisibility = (_event: unknown, payload: unknown): void => {
    const parsed = disposed ? null : BackendWindowVisibilityStateSchema.safeParse(payload)
    if (!parsed?.success) {
      return
    }
    const prevTable = table
    table = new Map(parsed.data.windows.map((row) => [row.windowKey, row]))
    notifyBackendDocGenerationChanges(own, prevTable, table)
    for (const key of prevTable.keys()) {
      if (!table.has(key)) {
        cancelWaiters(key)
        if (key !== MAIN_WINDOW_KEY && !own.isFrozenForQuit()) {
          void own.handleWindowUnregistered(key).catch(noop)
        }
      }
    }
    for (const [key, row] of table) {
      const prev = prevTable.get(key)
      if (row.crashed && !(prev?.crashed === true && prev.rendererId === row.rendererId)) {
        cancelWaiters(key)
      }
    }
  }

  registrar.on('window:visibility', onVisibility)
  registrar.handle(BACKEND_WINDOW_HOST_CORE_CHANNEL, async (event, raw: unknown) => {
    if (disposed) {
      throw new Error('Backend window host is disposed.')
    }
    const req = BackendWindowHostCoreCallSchema.parse(raw)
    const { call } = req
    const explicitOpen = await handleExplicitOpenBackendCall(
      own,
      runtime.splitWorkspaces,
      req,
      resolveBackendInvokeSignal(event),
      () => fifo
    )
    if (explicitOpen.handled) {
      return explicitOpen.result
    }
    if (call === 'closing' || call === 'settled') {
      const res =
        call === 'closing'
          ? await own.handleWindowClosing(req.args.windowKey, req.args.bounds)
          : (await own.waitForOwnershipSettled(), null)
      await fifo
      return res
    }
    if (call === 'snapshot') {
      await own.claimsReady
      return own.claimsSnapshot()
    }
    if (call === 'otherWindowTabs') {
      return own.groups.listOtherWindowTabs(req.args.askingWindowKey)
    }
    if (call === 'waitReady') {
      return waitUntilReady(req.args.windowKey, req.args.timeoutMs)
    }
    if (call === 'restore') {
      void own.beginRestore(Promise.resolve(req.args.records)).catch(noop)
      await own.claimsReady
      const seen = new Set<string>()
      const restorable: BackendWindowRestoreResult['restorable'] = []
      for (const { windowKey } of req.args.records) {
        if (!seen.has(windowKey)) {
          seen.add(windowKey)
          const r = own.getRestoredWindowRecord(windowKey)
          if (r) {
            restorable.push({
              windowKey: r.windowKey,
              kind: r.kind,
              payload: r.payload,
              title: own.describeClaimsTitle(r.payload.claims)
            })
          }
        }
      }
      await fifo
      return { restorable }
    }
    if (call === 'finishRestore') {
      await own.finishRestore(new Set(req.args.registeredWindowKeys))
      for (const key of req.args.registeredWindowKeys) {
        if (key !== MAIN_WINDOW_KEY && runtime.hasLayoutSubscription(key)) {
          own.syncWindowPtyHolders(key)
        }
      }
      await fifo
      return null
    }
    if (call === 'quitFreeze') {
      if (req.args.frozen) {
        own.freezeForQuit()
        store?.markQuitPending?.()
      } else {
        own.resumeAfterQuitAborted()
        store?.resumeAfterQuitAborted?.()
      }
      await fifo
      return null
    }
    if (call === 'rendererGone') {
      const { windowKey, rendererId } = req.args
      if (windowKey !== MAIN_WINDOW_KEY && !own.isFrozenForQuit()) {
        const row = table.get(windowKey)
        if (row && (rendererId === null || row.rendererId === rendererId)) {
          table.set(windowKey, row.crashed ? row : { ...row, crashed: true })
          cancelWaiters(windowKey)
        }
        await own.handleWindowRendererGone(windowKey, rendererId)
        await fifo
      }
      return null
    }
    if (call === 'acceptReleaseDrafts') {
      return own.draftHandoff.acceptReleaseDrafts(req.args.windowKey, {
        transferId: req.args.transferId,
        entries: req.args.entries
      })
    }
    if (call === 'confirmDraftAdoption') {
      return own.draftHandoff.confirmDraftAdoption(req.args.windowKey, req.args.entries)
    }
    if (call === 'queryOrCancelRelease') {
      return own.draftHandoff.queryOrCancelRelease(
        req.args.windowKey,
        req.args.transferId,
        req.args.cancelIfStuck
      )
    }
    const viewStateRes = handleBackendViewStateCoreCall(own, req)
    if (viewStateRes.handled) {
      return viewStateRes.result
    }
    if (req.call !== 'lateHeldInput') {
      return null
    }
    const { ptyId, rendererId, segments, allowedWorkspaces } = req.args
    own.groups.deliverLateHeldInput(
      ptyId,
      rehydrate(rendererId, segments),
      new Set(allowedWorkspaces)
    )
    return null
  })

  return {
    dispose(): void {
      if (!disposed) {
        disposed = true
        table.clear()
        cancelAll()
        registrar.removeHandler?.(BACKEND_WINDOW_HOST_CORE_CHANNEL)
        registrar.removeListener?.('window:visibility', onVisibility)
        const d = createNoopWindowOwnershipPorts()
        own.setPorts({ windows: d.windows, persistence: d.persistence })
      }
    }
  }
}
