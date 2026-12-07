import { randomUUID } from 'node:crypto'
import {
  MULTI_WINDOW_IPC_CHANNELS,
  type WorkspaceDragTokenRecord
} from '../../../shared/multi-window/window-bus-protocol'
import type { OrcaWindowId, WindowRole } from '../../../shared/multi-window/window-descriptor-types'
import { setMultiWindowIpcHandlers } from '../../ipc/register-multi-window-ipc'
import {
  windowRegistry,
  type FrameTokenRotatedEvent,
  type ManagedSenderIdentity,
  type WindowGoneEvent
} from '../registry/managed-window-registry'
import {
  isLiveTopLevelWindowSender,
  readFrameToken,
  readSenderMainFrame,
  type WindowTrustEventLike,
  type WindowTrustSenderLike
} from '../registry/window-sender-trust-types'

export const WORKSPACE_DRAG_TOKEN_TTL_MS = 30_000

export type DragTokenSenderRecord = {
  readonly windowId: OrcaWindowId
  readonly role: WindowRole
  readonly mainFrameToken?: string | null
}

export type DragTokenSenderLike = WindowTrustSenderLike

export type DragTokenEventLike = WindowTrustEventLike

export type WorkspaceDragTokenBrokerDeps = {
  readonly fromSender: (sender: ManagedSenderIdentity) => DragTokenSenderRecord | null
  readonly broadcastDragTokens: (tokens: readonly WorkspaceDragTokenRecord[]) => void
  readonly onWindowGone?: (listener: (info: WindowGoneEvent) => void) => () => void
  readonly onFrameTokenRotated?: (listener: (info: FrameTokenRotatedEvent) => void) => () => void
  readonly now?: () => number
  readonly createToken?: () => string
}

type ActiveDragTokenEntry = {
  readonly record: WorkspaceDragTokenRecord
  readonly timer: ReturnType<typeof setTimeout>
}

function isWorkbenchRole(role: WindowRole): boolean {
  return role === 'primary' || role === 'auxiliary-workbench'
}

function resolveTrustedWorkbenchSender(
  event: DragTokenEventLike | null | undefined,
  fromSender: WorkspaceDragTokenBrokerDeps['fromSender']
): DragTokenSenderRecord | null {
  const sender = event?.sender
  if (!isLiveTopLevelWindowSender(sender)) {
    return null
  }
  const mainFrame = readSenderMainFrame(sender)
  if (mainFrame === null || event?.senderFrame == null || event.senderFrame !== mainFrame) {
    return null
  }
  const liveFrameToken = readFrameToken(mainFrame)
  if (liveFrameToken === null) {
    return null
  }
  const record = fromSender(sender)
  if (!record || !isWorkbenchRole(record.role) || record.mainFrameToken === null) {
    return null
  }
  if (record.mainFrameToken !== undefined && record.mainFrameToken !== liveFrameToken) {
    return null
  }
  return record
}

export function createWorkspaceDragTokenBroker(deps: WorkspaceDragTokenBrokerDeps) {
  const now = deps.now ?? (() => Date.now())
  const createToken = deps.createToken ?? (() => randomUUID())
  const activeTokens = new Map<string, ActiveDragTokenEntry>()

  const removeTokenEntry = (token: string): boolean => {
    const entry = activeTokens.get(token)
    if (!entry) {
      return false
    }
    clearTimeout(entry.timer)
    activeTokens.delete(token)
    return true
  }

  const pruneExpiredTokens = (currentTime: number): boolean => {
    let pruned = false
    for (const [token, entry] of Array.from(activeTokens.entries())) {
      if (entry.record.expiresAt <= currentTime) {
        clearTimeout(entry.timer)
        activeTokens.delete(token)
        pruned = true
      }
    }
    return pruned
  }

  const snapshotActiveTokens = (): WorkspaceDragTokenRecord[] =>
    Array.from(activeTokens.values(), (entry) => ({ ...entry.record }))

  const broadcastActiveTokens = (): void => {
    deps.broadcastDragTokens(snapshotActiveTokens())
  }

  const revokeTokensForWindow = (windowId: OrcaWindowId): number => {
    let removedForWindow = 0
    for (const [token, entry] of Array.from(activeTokens.entries())) {
      if (entry.record.issuedByWindowId === windowId) {
        clearTimeout(entry.timer)
        activeTokens.delete(token)
        removedForWindow += 1
      }
    }
    const pruned = pruneExpiredTokens(now())
    if (removedForWindow > 0 || pruned) {
      broadcastActiveTokens()
    }
    return removedForWindow
  }

  const issueDragToken = (event: DragTokenEventLike): WorkspaceDragTokenRecord | null => {
    const senderRecord = resolveTrustedWorkbenchSender(event, deps.fromSender)
    if (!senderRecord) {
      return null
    }
    const currentTime = now()
    pruneExpiredTokens(currentTime)

    const token = createToken()
    const record: WorkspaceDragTokenRecord = {
      token,
      issuedByWindowId: senderRecord.windowId,
      expiresAt: currentTime + WORKSPACE_DRAG_TOKEN_TTL_MS
    }
    const timer = setTimeout(() => {
      const current = activeTokens.get(token)
      if (!current || current.timer !== timer) {
        return
      }
      activeTokens.delete(token)
      pruneExpiredTokens(now())
      broadcastActiveTokens()
    }, WORKSPACE_DRAG_TOKEN_TTL_MS)
    timer.unref?.()

    activeTokens.set(token, { record, timer })
    broadcastActiveTokens()
    return { ...record }
  }

  const revokeDragToken = (event: DragTokenEventLike, token: string): void => {
    if (!resolveTrustedWorkbenchSender(event, deps.fromSender)) {
      return
    }
    if (typeof token !== 'string' || token.length === 0) {
      return
    }
    const removed = removeTokenEntry(token)
    const pruned = pruneExpiredTokens(now())
    if (removed || pruned) {
      broadcastActiveTokens()
    }
  }

  const listActiveDragTokens = (): WorkspaceDragTokenRecord[] => {
    pruneExpiredTokens(now())
    return snapshotActiveTokens()
  }

  const unsubs = [
    deps.onWindowGone?.((info) => {
      revokeTokensForWindow(info.windowId)
    }),
    deps.onFrameTokenRotated?.((info) => {
      revokeTokensForWindow(info.windowId)
    })
  ]

  const dispose = (): void => {
    for (const unsub of unsubs) {
      unsub?.()
    }
    for (const entry of activeTokens.values()) {
      clearTimeout(entry.timer)
    }
    activeTokens.clear()
  }

  return {
    issueDragToken,
    revokeDragToken,
    revokeTokensForWindow,
    listActiveDragTokens,
    dispose
  }
}

export type WorkspaceDragTokenBroker = ReturnType<typeof createWorkspaceDragTokenBroker>

let defaultBroker: WorkspaceDragTokenBroker | null = null
let uninstallDefaultHandlers: (() => void) | null = null

export function getDefaultWorkspaceDragTokenBroker(): WorkspaceDragTokenBroker {
  return (defaultBroker ??= createWorkspaceDragTokenBroker({
    fromSender: (sender) => windowRegistry.fromSender(sender),
    broadcastDragTokens: (tokens) =>
      windowRegistry.broadcastToWorkbenchWindows(
        MULTI_WINDOW_IPC_CHANNELS.DRAG_TOKENS_SYNCED,
        tokens
      ),
    onWindowGone: (listener) => windowRegistry.onWindowGone(listener),
    onFrameTokenRotated: (listener) => windowRegistry.onFrameTokenRotated(listener)
  }))
}

export function installWorkspaceDragTokenBroker(
  broker: WorkspaceDragTokenBroker = getDefaultWorkspaceDragTokenBroker()
): () => void {
  uninstallDefaultHandlers?.()
  const uninstall = setMultiWindowIpcHandlers({
    issueDragToken: (event) => broker.issueDragToken(event),
    revokeDragToken: (event, token) => broker.revokeDragToken(event, token)
  })
  uninstallDefaultHandlers = uninstall
  return () => {
    if (uninstallDefaultHandlers === uninstall) {
      uninstallDefaultHandlers = null
    }
    uninstall()
  }
}
