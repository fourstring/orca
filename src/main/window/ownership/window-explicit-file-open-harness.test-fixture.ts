import type { IpcMainInvokeEvent } from 'electron'
import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import type {
  ExplicitOpenFileCommitResult,
  ExplicitOpenFileListResult,
  ExplicitOpenFileResult
} from '../../../shared/window-ownership/window-open-file'
import type {
  WindowDelivery,
  WindowOperation,
  WindowReply
} from '../../../shared/window-ownership/window-request'
import type { RuntimeSplitWorkspaces } from '../../runtime/window-ownership/runtime-split-workspace-layout'
import type {
  harness,
  WS_ID
} from '../../runtime/window-ownership/window-ownership-tab-windows.test-fixture'
import type { RemoteServerLayoutManager } from '../../runtime/workspace-layout/remote-server-layout-client'
import { registerDesktopExplicitOpenFileIpc } from './desktop-window-open-file-ipc'
import { WindowRequestBroker, type RequestDocument } from './window-request-broker'

export type TestRequestDoc = ReturnType<typeof makeDoc>

export const resolutionOf = (
  kind: 'reveal' | 'move',
  conflict: Extract<ExplicitOpenFileResult, { status: 'conflict' }>
) => ({
  kind,
  conflictToken: conflict.conflictToken,
  holderWindowKey: conflict.holderWindowKey,
  holderDoc: conflict.holderDoc,
  primaryTab: {
    tabId: conflict.primaryTab.tabId,
    entityId: conflict.primaryTab.entityId,
    kind: conflict.primaryTab.kind
  }
})

export function makeDoc(windowKey: string, doc: string) {
  const retired = new AbortController()
  const deliveries: WindowDelivery[] = []
  const waiters: ((delivery: WindowDelivery) => void)[] = []
  const operations = new Set<WindowOperation>(['openFile', 'listNoteTargets', 'deliverNotes'])
  const document: RequestDocument = {
    windowKey,
    doc,
    operations,
    lifetime: retired.signal,
    isCurrent: () => !retired.signal.aborted,
    send: (delivery) => {
      const waiter = waiters.shift()
      if (waiter) {
        waiter(delivery)
      } else {
        deliveries.push(delivery)
      }
    }
  }
  const nextDelivery = () =>
    new Promise<WindowDelivery>((resolve) => {
      const existing = deliveries.shift()
      if (existing) {
        resolve(existing)
      } else {
        waiters.push(resolve)
      }
    })
  return { document, retired, deliveries, nextDelivery, operations }
}

export function createTestInvokeEventMapper() {
  const senderDocs = new Map<unknown, RequestDocument>()
  return {
    senderOf: (event: IpcMainInvokeEvent) => senderDocs.get(event) ?? null,
    eventFor: (doc: RequestDocument): IpcMainInvokeEvent => {
      const token = {}
      senderDocs.set(token, doc)
      // oxlint-disable-next-line typescript/consistent-type-assertions -- minimal test event token
      return token as IpcMainInvokeEvent
    }
  }
}

export function bindExplicitOpenHarness(params: {
  world: ReturnType<typeof harness>
  split: RuntimeSplitWorkspaces
  documents: Map<string, TestRequestDoc>
  focusedWindows: string[]
  windowWatchers?: Set<(windowKey: string) => void>
  openFileReadyGates?: Map<string, PromiseWithResolvers<boolean>>
  onOpenFileReadyEntered?: (windowKey: string) => void
  onBeforeCommit?: () => void
  onAfterCommit?: (result: ExplicitOpenFileCommitResult) => void
  onFocusWindow?: (windowKey: string) => void
  prepareMinimizedTargetForNavigation?: (
    windowKey: string,
    expectedDoc: string
  ) => (() => void) | undefined
}) {
  const { world, split, documents, focusedWindows, windowWatchers, openFileReadyGates } = params
  const core = {
    isWindowClosing: (key: string) => world.service.isWindowClosing(key),
    ownerOf: (ws: typeof WS_ID) => world.service.ownerOf(ws),
    waitForOwnershipSettled: () => world.service.waitForOwnershipSettled(),
    waitUntilWindowReady: async (key: string) => world.live.has(key),
    claimsSnapshot: async () => world.service.claimsSnapshot(),
    listOtherWindowTabs: (asking: string) => world.service.groups.listOtherWindowTabs(asking),
    deliverLateHeldInput: () => {},
    resolveWindowRoute: async (q: Parameters<typeof split.resolveWindowRoute>[0]) =>
      split.resolveWindowRoute(q),
    listExplicitOpenWindows: async (a: Parameters<typeof split.explicitOpen.list>[0]) =>
      split.explicitOpen.list(a),
    commitExplicitOpenFile: async (
      a: Parameters<typeof split.explicitOpen.commit>[0],
      signal: AbortSignal
    ) => {
      params.onBeforeCommit?.()
      const res = await split.explicitOpen.commit(a, signal)
      params.onAfterCommit?.(res)
      return res
    },
    waitExplicitOpenTargetPublished: async (
      a: Parameters<typeof split.explicitOpen.waitForPublished>[0],
      signal: AbortSignal
    ) => split.explicitOpen.waitForPublished(a, signal)
  }
  const broker = new WindowRequestBroker(core, (key) => documents.get(key)?.document)
  const handlers = new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>>()
  const { senderOf, eventFor } = createTestInvokeEventMapper()
  registerDesktopExplicitOpenFileIpc({
    core,
    broker,
    senderOf,
    docGenerationOf: (key) => documents.get(key)?.document.doc ?? null,
    ...(windowWatchers
      ? {
          watchTargetWindow: (windowKey, expectedDoc, onInvalidated) => {
            const watcher = (changedKey: string) => {
              if (
                changedKey === windowKey &&
                documents.get(windowKey)?.document.doc !== expectedDoc
              ) {
                onInvalidated()
              }
            }
            windowWatchers.add(watcher)
            return () => void windowWatchers.delete(watcher)
          }
        }
      : {}),
    waitForOpenFileReady: async (key, expectedDoc, _remainingMs, signal) => {
      const gate = openFileReadyGates?.get(key)
      if (gate) {
        params.onOpenFileReadyEntered?.(key)
        if (signal.aborted) {
          return false
        }
        const aborted = Promise.withResolvers<boolean>()
        const onAbort = () => aborted.resolve(false)
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          const ok = await Promise.race([gate.promise, aborted.promise])
          return (
            ok &&
            !signal.aborted &&
            documents.get(key)?.document.doc === expectedDoc &&
            Boolean(documents.get(key)?.operations.has('openFile'))
          )
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      }
      return (
        !signal.aborted &&
        documents.get(key)?.document.doc === expectedDoc &&
        Boolean(documents.get(key)?.operations.has('openFile'))
      )
    },
    ...(params.prepareMinimizedTargetForNavigation
      ? { prepareMinimizedTargetForNavigation: params.prepareMinimizedTargetForNavigation }
      : {}),
    focusWindow: (key, expectedDoc) => {
      if (documents.get(key)?.document.doc === expectedDoc) {
        focusedWindows.push(key)
        params.onFocusWindow?.(key)
      }
    },
    bindHandler: (channel, handler) => {
      handlers.set(
        channel,
        handler as (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>
      )
    }
  })
  return {
    broker,
    listWindows: (doc: RequestDocument, raw: unknown) =>
      handlers.get('ownership:listExplicitOpenFileWindows')!(
        eventFor(doc),
        raw
      ) as Promise<ExplicitOpenFileListResult>,
    openFile: (doc: RequestDocument, raw: unknown) =>
      handlers.get('ownership:openFileInWindow')!(
        eventFor(doc),
        raw
      ) as Promise<ExplicitOpenFileResult>,
    reply: (sender: RequestDocument, delivery: WindowDelivery, result: WindowReply['result']) =>
      broker.reply(sender, { v: 1, op: delivery.request.op, attempt: delivery.attempt, result })
  }
}

export function makePairedRemoteStatus(): RuntimeHostStatusSnapshot {
  return {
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
}

export function spyWorkspaceVisibilityListeners(
  session: NonNullable<ReturnType<RemoteServerLayoutManager['activeSessionOf']>>
) {
  const origWatch = session.fanout.onWorkspaceVisibilityChanged.bind(session.fanout)
  let activeCount = 0
  const subscribed = Promise.withResolvers<void>()
  session.fanout.onWorkspaceVisibilityChanged = (listener) => {
    activeCount += 1
    subscribed.resolve()
    const unsub = origWatch(listener)
    let removed = false
    return () => {
      if (!removed) {
        removed = true
        activeCount -= 1
      }
      unsub()
    }
  }
  return {
    subscribed: subscribed.promise,
    activeCount: () => activeCount
  }
}
