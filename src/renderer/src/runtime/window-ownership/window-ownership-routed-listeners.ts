import { createLazyEventBridge } from '@/hooks/ipc-events/lazy-event-bridge'
import { loadChunkWithRetry } from '@/app-shell/startup/lazy-with-retry'
import type { BotOpenRequest } from '../../../../shared/window-ownership/bot-open-request'
import type { WindowWorkspaceRef } from '../../../../shared/window-ownership/window-claims'
import type { OwnershipAgentLaunchRequest } from '../../../../shared/window-ownership/window-ownership-contracts'
import type { NoteReservationsChangedNotice } from '../../../../shared/window-ownership/window-note-reservation'
import type { WindowRequestHandlers } from '../../../../shared/window-ownership/window-request'
import type { createOwnerWindowAgentLaunchHandler } from './window-ownership-agent-launch-listener'
import { createWindowOpenFileRequestHandler } from './window-open-file-request-handler'

type NoteHandlers = Required<Pick<WindowRequestHandlers, 'listNoteTargets' | 'deliverNotes'>>

export function installWindowOwnershipRoutedListeners(unsubs: (() => void)[]): void {
  installWindowOwnershipAgentLaunchListener(unsubs)
  const requests = typeof window !== 'undefined' && window.api?.ownership?.requests
  if (requests) {
    const openFile = createWindowOpenFileRequestHandler()
    const noteReservations = window.api.ownership?.noteReservations
    if (!noteReservations) {
      unsubs.push(requests.listen({ openFile }))
      return
    }
    let disposed = false
    let stopCleanup: (() => void) | undefined
    const isInstalled = (): boolean => !disposed
    const earlyNotices = new Map<string, NoteReservationsChangedNotice>()
    let onNotice: ((notice: NoteReservationsChangedNotice) => void) | null = null
    const stopEarlyNotices = noteReservations.onChanged((notice) => {
      if (disposed) {
        return
      }
      if (onNotice) {
        onNotice(notice)
        return
      }
      const key = `${notice.display.hostId}\0${notice.display.workspaceKey}`
      earlyNotices.delete(key)
      if (earlyNotices.size >= 128) {
        const oldest = earlyNotices.keys().next().value
        if (oldest !== undefined) {
          earlyNotices.delete(oldest)
        }
      }
      earlyNotices.set(key, notice)
    })
    let handlers: NoteHandlers | undefined
    const notes = async (): Promise<NoteHandlers> => {
      if (!handlers) {
        const module = await loadChunkWithRetry(
          () => import('./note-receiver/window-note-request-handlers'),
          { reloadKey: 'window-note-requests', canRecover: isInstalled }
        )
        handlers ??= module.createWindowNoteRequestHandlers(isInstalled)
      }
      return handlers
    }
    unsubs.push(
      () => {
        disposed = true
        onNotice = null
        earlyNotices.clear()
        stopCleanup?.()
        stopEarlyNotices()
      },
      requests.listen({
        openFile,
        listNoteTargets: async (delivery) => (await notes()).listNoteTargets(delivery),
        deliverNotes: async (delivery) => (await notes()).deliverNotes(delivery)
      })
    )
    void loadChunkWithRetry(() => import('./note-receiver/window-note-cleanup'), {
      reloadKey: 'window-note-cleanup',
      canRecover: isInstalled
    })
      .then(({ installWindowNoteCleanup }) => {
        if (!disposed) {
          stopCleanup = installWindowNoteCleanup({
            subscribeNotices: (listener) => {
              onNotice = listener
              const queued = [...earlyNotices.values()]
              earlyNotices.clear()
              for (const notice of queued) {
                listener(notice)
              }
              return () => {
                if (onNotice === listener) {
                  onNotice = null
                }
              }
            }
          })
        }
      })
      .catch(() => {
        if (!disposed) {
          console.error('Unable to start review note cleanup')
        }
      })
  }
}

/** Listen in any full window for cross-window bot open requests routed by main. */
export function installBotOpenRoutingListener(unsubs: (() => void)[]): void {
  if (typeof window === 'undefined') {
    return
  }
  const ownership = window.api?.ownership
  // Bot open handlers pull in file-link and chat-launch code no idle window needs.
  const handlers = createLazyEventBridge(
    () => import('./bot-open-routing-listener'),
    'bot-open-routing'
  )
  unsubs.push(handlers.dispose)
  if (ownership?.onBotOpen) {
    unsubs.push(
      ownership.onBotOpen(
        handlers.bind((module, request: BotOpenRequest) => void module.applyBotOpenRequest(request))
      )
    )
  }
  if (ownership?.onMoveRemoteFolderToNewWindow) {
    unsubs.push(
      ownership.onMoveRemoteFolderToNewWindow(
        handlers.bind(
          (module, ref: WindowWorkspaceRef) => void module.handleMoveRemoteFolderToNewWindow(ref)
        )
      )
    )
  }
  const consumePending = ownership?.consumePendingBotOpen
  if (consumePending) {
    void consumePending()
      .then((pending) => {
        if (pending) {
          // Main already removed it, so this must run even if this install was disposed meanwhile.
          handlers.runConsumed((module) => module.applyBotOpenRequest(pending))
        }
      })
      .catch(() => {})
  }
}

/** Receive main-routed cross-window agent launches for workspaces owned by this window. */
export function installWindowOwnershipAgentLaunchListener(unsubs: (() => void)[]): void {
  const ownership = typeof window !== 'undefined' ? window.api?.ownership : undefined
  if (!ownership?.onLaunchAgent || !ownership?.replyLaunchAgentResult) {
    return
  }
  const handlers = createLazyEventBridge(() => import('./window-ownership-agent-launch-listener'))
  let handler: ReturnType<typeof createOwnerWindowAgentLaunchHandler> | null = null
  unsubs.push(
    handlers.dispose,
    ownership.onLaunchAgent(
      handlers.bind((module, request: OwnershipAgentLaunchRequest) => {
        handler ??= module.createOwnerWindowAgentLaunchHandler(ownership)
        void handler.handle(request)
      })
    )
  )
}
