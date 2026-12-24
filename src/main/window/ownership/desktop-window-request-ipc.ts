import { app, type ipcMain, type IpcMainInvokeEvent } from 'electron'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { OWNERSHIP_NOTE_RESERVATIONS_CHANGED_CHANNEL } from '../../../shared/window-ownership/window-note-reservation'
import {
  windowOperationSchema,
  windowReplySchema,
  windowRequestSchema,
  type WindowOperation,
  type WindowReceipt
} from '../../../shared/window-ownership/window-request'
import { electronDocumentEndpoint } from '../../backend-desktop/electron-document-endpoint'
import {
  appWindowByKey,
  isAppWindowRendererCrashed,
  isFullTrustWindowSender,
  onAppWindowsChanged,
  windowOfSender
} from '../app-window-registry'
import { desktopRendererHtmlPath } from '../desktop-bundle-paths'
import { revealAndFocusWindow } from '../activation/reveal-and-focus-window'
import { isRendererDocumentNavigation } from '../security/renderer-document-navigation'
import type { DesktopWindowOwnershipIpcCore } from './desktop-window-ownership-draft-ipc'
import {
  registerDesktopNoteReservationIpc,
  type NoteReservationIpcDocument
} from './desktop-window-note-reservation-ipc'
import { registerDesktopExplicitOpenFileIpc } from './desktop-window-open-file-ipc'
import { prepareMinimizedDesktopWindowForNavigation } from './prepare-minimized-window-navigation'
import { windowDocTokenOf } from './window-document-generation'
import { WindowNoteReservationTable } from './window-note-reservations'
import { WindowRequestBroker } from './window-request-broker'

type RegisteredDocument = NoteReservationIpcDocument & {
  receiver: string | null
  retire(): void
}

function trustedWindow(event: IpcMainInvokeEvent) {
  const { sender, senderFrame } = event
  if (!isFullTrustWindowSender(sender) || !senderFrame || senderFrame !== sender.mainFrame) {
    return null
  }
  const entry = windowOfSender(sender)
  if (!entry || entry.window.webContents !== sender || sender.getType() !== 'window') {
    return null
  }
  const dev = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
  const root = dev || pathToFileURL(desktopRendererHtmlPath('index.html')).href
  if (
    entry !== appWindowByKey(entry.windowKey) ||
    isAppWindowRendererCrashed(entry) ||
    !electronDocumentEndpoint(event).isCurrent() ||
    !isRendererDocumentNavigation(root, sender.getURL())
  ) {
    return null
  }
  return entry
}

export function registerDesktopWindowRequests(
  core: DesktopWindowOwnershipIpcCore,
  bindHandler: <Handler extends Parameters<typeof ipcMain.handle>[1]>(
    channel: string,
    handler: Handler
  ) => void
): () => void {
  const documents = new Map<string, RegisteredDocument>()
  const readyListeners = new Set<(windowKey: string) => void>()
  const windowChangeListeners = new Set<(windowKey: string) => void>()
  const notifyReady = (windowKey: string): void => {
    for (const listener of readyListeners) {
      listener(windowKey)
    }
  }
  const notifyWindowChange = (windowKey: string): void => {
    for (const listener of windowChangeListeners) {
      listener(windowKey)
    }
  }
  const reservations = new WindowNoteReservationTable()
  const broker = new WindowRequestBroker(core, (key) => documents.get(key), reservations)
  const unwatch = onAppWindowsChanged(({ entry }) => {
    const current = documents.get(entry.windowKey)
    if (current && !current.isCurrent()) {
      current.retire()
    }
    notifyWindowChange(entry.windowKey)
  })
  const docGenerationOf = (windowKey: string): string | null => {
    const entry = appWindowByKey(windowKey)
    if (!entry || isAppWindowRendererCrashed(entry)) {
      return null
    }
    return windowDocTokenOf(entry.window.webContents)
  }
  const senderOf = (event: IpcMainInvokeEvent) => {
    const entry = trustedWindow(event)
    const document = entry && documents.get(entry.windowKey)
    if (!document?.receiver || !document.isCurrent()) {
      return null
    }
    return document.doc === windowDocTokenOf(event.sender) ? document : null
  }
  const readiness = z.strictObject({
    receiver: z.uuid(),
    operations: z.array(windowOperationSchema).max(3).nullable()
  })
  bindHandler('ownership:requestsReady', (event, raw: unknown) => {
    const entry = trustedWindow(event)
    const parsed = readiness.safeParse(raw)
    if (!entry || !parsed.success) {
      return false
    }
    const { windowKey } = entry
    const { receiver, operations } = parsed.data
    const previous = documents.get(windowKey)
    if (previous?.isCurrent()) {
      if (operations || previous.receiver === receiver) {
        previous.receiver = operations ? receiver : null
        previous.operations = new Set(operations)
        if (previous.operations.has('openFile')) {
          notifyReady(windowKey)
        }
      }
      return true
    }
    previous?.retire()
    if (!operations) {
      return false
    }
    const endpoint = electronDocumentEndpoint(event)
    const { sender } = event
    const doc = windowDocTokenOf(sender)
    const watch = endpoint.watchRetirement()
    const retired = new AbortController()
    const document: RegisteredDocument = {
      windowKey,
      doc,
      receiver,
      operations: new Set(operations),
      lifetime: retired.signal,
      isCurrent: () =>
        !retired.signal.aborted &&
        endpoint.isCurrent() &&
        appWindowByKey(windowKey) === entry &&
        !isAppWindowRendererCrashed(entry) &&
        windowDocTokenOf(sender) === doc,
      send: (delivery) => {
        endpoint.send('ownership:requestDelivery', { receiver: document.receiver, delivery })
      },
      sendNoteReservationNotice: (notice) => {
        endpoint.send(OWNERSHIP_NOTE_RESERVATIONS_CHANGED_CHANNEL, notice)
      },
      retire: () => {
        if (documents.get(windowKey) === document) {
          documents.delete(windowKey)
        }
        retired.abort()
        watch.dispose()
        notifyWindowChange(windowKey)
      }
    }
    documents.set(windowKey, document)
    watch.signal.addEventListener('abort', document.retire, { once: true })
    if (document.operations.has('openFile')) {
      notifyReady(windowKey)
    }
    return true
  })
  const bindRequest = (op: WindowOperation): void => {
    bindHandler(`ownership:${op}`, async (event, raw: unknown): Promise<WindowReceipt> => {
      const source = senderOf(event)
      if (!source) {
        return { status: 'notExecuted', reason: 'forbidden' }
      }
      const parsed = windowRequestSchema.safeParse(raw)
      if (!parsed.success || parsed.data.op !== op) {
        return { status: 'notExecuted', reason: 'invalid_request' }
      }
      return broker.dispatch(source, parsed.data)
    })
  }
  bindRequest('openFile')
  bindRequest('listNoteTargets')
  bindRequest('deliverNotes')
  const disposeNoteReservations = registerDesktopNoteReservationIpc({
    core,
    reservations,
    senderOf,
    listDocuments: () => documents.values(),
    documentOf: (key) => documents.get(key),
    bindHandler
  })
  registerDesktopExplicitOpenFileIpc({
    core,
    broker,
    senderOf,
    docGenerationOf,
    watchTargetWindow: (windowKey, expectedDoc, onInvalidated) => {
      const check = (changedKey: string): void => {
        if (changedKey === windowKey && docGenerationOf(windowKey) !== expectedDoc) {
          onInvalidated()
        }
      }
      windowChangeListeners.add(check)
      if (docGenerationOf(windowKey) !== expectedDoc) {
        onInvalidated()
      }
      return () => void windowChangeListeners.delete(check)
    },
    waitForOpenFileReady: (windowKey, expectedDoc, remainingMs, signal) => {
      const isOpenFileReady = (): boolean => {
        const doc = documents.get(windowKey)
        return Boolean(
          doc?.receiver &&
          doc.doc === expectedDoc &&
          doc.isCurrent() &&
          doc.operations.has('openFile')
        )
      }
      const isInvalidated = (): boolean => {
        const currentDoc = docGenerationOf(windowKey)
        return currentDoc !== expectedDoc
      }
      if (isOpenFileReady()) {
        return Promise.resolve(true)
      }
      if (remainingMs <= 0 || signal.aborted || isInvalidated()) {
        return Promise.resolve(false)
      }
      return new Promise<boolean>((resolve) => {
        let settled = false
        const finish = (ok: boolean): void => {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          readyListeners.delete(onReady)
          windowChangeListeners.delete(onWindowChange)
          signal.removeEventListener('abort', onAbort)
          resolve(ok)
        }
        const onReady = (readyKey: string): void => {
          if (readyKey === windowKey && isOpenFileReady()) {
            finish(true)
          } else if (readyKey === windowKey && isInvalidated()) {
            finish(false)
          }
        }
        const onWindowChange = (changedKey: string): void => {
          if (changedKey === windowKey && isInvalidated()) {
            finish(false)
          }
        }
        const onAbort = (): void => finish(false)
        const timer = setTimeout(() => finish(isOpenFileReady()), remainingMs)
        timer.unref?.()
        readyListeners.add(onReady)
        windowChangeListeners.add(onWindowChange)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    },
    prepareMinimizedTargetForNavigation: prepareMinimizedDesktopWindowForNavigation,
    focusWindow: (windowKey, expectedDoc) => {
      const entry = appWindowByKey(windowKey)
      if (
        entry &&
        !isAppWindowRendererCrashed(entry) &&
        windowDocTokenOf(entry.window.webContents) === expectedDoc
      ) {
        revealAndFocusWindow(entry.window, app)
      }
    },
    bindHandler
  })
  bindHandler('ownership:requestReply', (event, raw: unknown) => {
    const sender = senderOf(event)
    if (sender) {
      const parsed = windowReplySchema.safeParse(raw)
      if (parsed.success) {
        broker.reply(sender, parsed.data)
      }
    }
  })
  return () => {
    unwatch()
    disposeNoteReservations()
    readyListeners.clear()
    windowChangeListeners.clear()
    broker.dispose()
    reservations.clear()
    for (const document of documents.values()) {
      document.retire()
    }
  }
}
