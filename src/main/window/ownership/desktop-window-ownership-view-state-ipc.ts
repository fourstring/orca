import type { ipcMain } from 'electron'
import {
  parsePendingViewStateQueryResult,
  type BackendWindowHostCoreCall
} from '../../../shared/backend/backend-window-host-contract'
import {
  OWNERSHIP_QUERY_VIEW_STATE_HANDOFFS_CHANNEL,
  OWNERSHIP_SETTLE_VIEW_STATE_HANDOFF_CHANNEL,
  OWNERSHIP_VIEW_STATE_HANDOFF_CHANNEL,
  parsePendingViewStateQueryRequest,
  parseTabViewStateSettlement,
  type PendingViewStateQueryResult,
  type TabViewStateHandoffV1
} from '../../../shared/window-ownership/tab-view-state-handoff'
import {
  appWindowByKey,
  fullAppWindows,
  onAppWindowsChanged,
  windowOfSender,
  type AppWindowEntry
} from '../app-window-registry'
import type { DesktopWindowOwnershipCore } from './desktop-window-ownership-core'
import { watchWindowDocumentGeneration, windowDocTokenOf } from './window-document-generation'

export function registerViewStateHandoffOwnershipIpc(params: {
  readonly bindHandler: <T extends Parameters<typeof ipcMain.handle>[1]>(
    channel: string,
    handler: T
  ) => void
  readonly assertFullTrust: (channel: string, sender: Electron.WebContents) => void
  readonly core: Pick<
    DesktopWindowOwnershipCore,
    'queryPendingViewStateHandoffs' | 'settleViewStateHandoff'
  >
}): void {
  const { bindHandler, assertFullTrust, core } = params
  bindHandler(
    OWNERSHIP_QUERY_VIEW_STATE_HANDOFFS_CHANNEL,
    async (event, rawRequest: unknown): Promise<PendingViewStateQueryResult> => {
      assertFullTrust(OWNERSHIP_QUERY_VIEW_STATE_HANDOFFS_CHANNEL, event.sender)
      if (event.senderFrame !== event.sender.mainFrame) {
        return { status: 'none' }
      }
      const parsed = parsePendingViewStateQueryRequest(rawRequest)
      const senderWindow = windowOfSender(event.sender)
      if (!parsed || !senderWindow || !core.queryPendingViewStateHandoffs) {
        return { status: 'none' }
      }
      return await core.queryPendingViewStateHandoffs(
        senderWindow.windowKey,
        windowDocTokenOf(event.sender),
        parsed.tabs
      )
    }
  )

  bindHandler(
    OWNERSHIP_SETTLE_VIEW_STATE_HANDOFF_CHANNEL,
    async (event, rawSettlement: unknown): Promise<void> => {
      assertFullTrust(OWNERSHIP_SETTLE_VIEW_STATE_HANDOFF_CHANNEL, event.sender)
      if (event.senderFrame !== event.sender.mainFrame) {
        return
      }
      const parsed = parseTabViewStateSettlement(rawSettlement)
      const senderWindow = windowOfSender(event.sender)
      if (!parsed || !senderWindow || !core.settleViewStateHandoff) {
        return
      }
      await core.settleViewStateHandoff(
        senderWindow.windowKey,
        windowDocTokenOf(event.sender),
        parsed
      )
    }
  )
}

export function createBackendViewStateHandoffBridge(
  invoke: (call: BackendWindowHostCoreCall) => Promise<unknown>,
  isDisposed: () => boolean
): Pick<
  DesktopWindowOwnershipCore,
  'queryPendingViewStateHandoffs' | 'settleViewStateHandoff' | 'clearStaleViewStateDocument'
> {
  return {
    queryPendingViewStateHandoffs: async (windowKey, docGeneration, tabs) => {
      if (isDisposed()) {
        return { status: 'none' }
      }
      try {
        return parsePendingViewStateQueryResult(
          await invoke({
            call: 'queryPendingViewStateHandoffs',
            args: { windowKey, docGeneration, tabs: [...tabs] }
          })
        )
      } catch {
        return { status: 'none' }
      }
    },
    settleViewStateHandoff: async (windowKey, docGeneration, settlement) => {
      if (isDisposed()) {
        return
      }
      await invoke({
        call: 'settleViewStateHandoff',
        args: { windowKey, docGeneration, settlement }
      }).catch(() => {})
    },
    clearStaleViewStateDocument: (windowKey, currentDoc) => {
      if (isDisposed()) {
        return
      }
      void invoke({
        call: 'clearStaleViewStateDocument',
        args: { windowKey, currentDoc }
      }).catch(() => {})
    }
  }
}

export function createDesktopViewStateWindowHooks(
  core: Pick<DesktopWindowOwnershipCore, 'clearStaleViewStateDocument'>,
  sendToWindow: (windowKey: string, channel: string, payload: unknown) => void
) {
  const unsubs = new Map<number, () => void>()
  const attach = (entry: AppWindowEntry): void => {
    if (entry.trust !== 'full') {
      return
    }
    unsubs.get(entry.webContentsId)?.()
    unsubs.set(
      entry.webContentsId,
      watchWindowDocumentGeneration(entry.window.webContents, (nextDoc) => {
        core.clearStaleViewStateDocument?.(entry.windowKey, nextDoc)
      })
    )
  }
  const detach = (entry: AppWindowEntry): void => {
    unsubs.get(entry.webContentsId)?.()
    unsubs.delete(entry.webContentsId)
  }
  for (const existing of fullAppWindows()) {
    attach(existing)
  }
  const unsubscribeRegistry = onAppWindowsChanged((event) => {
    if (event.type === 'registered') {
      attach(event.entry)
    } else {
      detach(event.entry)
    }
  })
  return {
    windowPort: {
      getDocumentGeneration: (windowKey: string): string | null => {
        const entry = appWindowByKey(windowKey)
        return entry ? windowDocTokenOf(entry.window.webContents) : null
      },
      sendViewStateHandoff: (windowKey: string, handoff: TabViewStateHandoffV1): void => {
        sendToWindow(windowKey, OWNERSHIP_VIEW_STATE_HANDOFF_CHANNEL, handoff)
      }
    },
    dispose: (): void => {
      unsubscribeRegistry()
      for (const unsub of unsubs.values()) {
        unsub()
      }
      unsubs.clear()
    }
  }
}
