import { ipcRenderer } from 'electron'
import type { NoteReservationsChangedNotice } from '../../../shared/window-ownership/window-note-reservation'
import type {
  WindowDelivery,
  WindowOperation,
  WindowReply,
  WindowRequestHandlers
} from '../../../shared/window-ownership/window-request'
import { subscribeToIpc } from '../subscribe-to-ipc'
import type { WindowNoteReservationsApi, WindowRequestsApi } from './ownership-api'

let nextId = 0

async function receive(
  handlers: WindowRequestHandlers,
  delivery: WindowDelivery
): Promise<WindowReply['result']> {
  if (Date.now() >= delivery.expiresAt) {
    return { status: 'notExecuted', reason: 'timeout' }
  }
  const { request } = delivery
  try {
    switch (request.op) {
      case 'openFile':
        if (handlers.openFile) {
          return await handlers.openFile({ ...delivery, request })
        }
        break
      case 'listNoteTargets':
        if (handlers.listNoteTargets) {
          return await handlers.listNoteTargets({ ...delivery, request })
        }
        break
      case 'deliverNotes':
        if (handlers.deliverNotes) {
          return await handlers.deliverNotes({ ...delivery, request })
        }
        break
    }
  } catch {
    return { status: 'unknown', stage: 'dispatched', reason: 'unconfirmed' }
  }
  return { status: 'notExecuted', reason: 'unsupported' }
}

export const windowRequests: WindowRequestsApi = {
  nextId: () => ++nextId,
  openFile: (request) => ipcRenderer.invoke('ownership:openFile', request),
  listNoteTargets: (request) => ipcRenderer.invoke('ownership:listNoteTargets', request),
  deliverNotes: (request) => ipcRenderer.invoke('ownership:deliverNotes', request),
  listen: (handlers) => {
    const receiver = crypto.randomUUID()
    const operations: WindowOperation[] = ['openFile', 'listNoteTargets', 'deliverNotes']
    const announce = (enabled: WindowOperation[] | null) => {
      void ipcRenderer
        .invoke('ownership:requestsReady', { receiver, operations: enabled })
        .catch(() => {})
    }
    const unsubscribe = subscribeToIpc(
      'ownership:requestDelivery',
      (_event, packet: { receiver: string; delivery: WindowDelivery }) => {
        if (packet.receiver !== receiver) {
          return
        }
        const { delivery } = packet
        void receive(handlers, delivery)
          .then((result) =>
            ipcRenderer.invoke('ownership:requestReply', {
              v: 1,
              op: delivery.request.op,
              attempt: delivery.attempt,
              result
            })
          )
          .catch(() => {})
      }
    )
    announce(operations.filter((op) => typeof handlers[op] === 'function'))
    return () => {
      unsubscribe()
      announce(null)
    }
  }
}

export const windowNoteReservations: WindowNoteReservationsApi = {
  query: (request) => ipcRenderer.invoke('ownership:queryNoteReservations', request),
  releaseUnconfirmed: (request) => ipcRenderer.invoke('ownership:releaseUnconfirmedNotes', request),
  confirmCleaned: (request) => ipcRenderer.invoke('ownership:confirmCleanedNotes', request),
  onChanged: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      notice: NoteReservationsChangedNotice
    ): void => callback(notice)
    return subscribeToIpc('ownership:noteReservationsChanged', listener)
  }
}
