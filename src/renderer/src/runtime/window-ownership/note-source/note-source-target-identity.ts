import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import {
  isTerminalLeafId,
  makePaneKey
} from '../../../../../shared/workspace-layout/stable-pane-id'
import type {
  NoteCandidate,
  WindowRefusal
} from '../../../../../shared/window-ownership/window-request'
import { sameNoteDisplay, type NoteOwnerDisplay } from './note-source-display'

export type DesktopNoteTargetItem = {
  /** Unique identity by real Session entityId or terminal (leafId, ptyId, handle, incarnationId). */
  readonly targetKey: string
  /** Corresponding sidebar row paneKey when matched to an existing row. */
  readonly rowPaneKey: string
  readonly tabId: string
  readonly windowKey: string
  /** Exact WindowRequest.display under which this target was discovered; checked before sending. */
  readonly discoveredDisplay: NoteOwnerDisplay
  readonly target: NoteCandidate['target']
  readonly name: string
  readonly disabledReason?: string
  readonly agentType?: string
  readonly state?: NoteCandidate['state']
  readonly subtitle?: string
  readonly lastActivityAt?: number
}

export type DesktopNoteTargetsSnapshot = {
  readonly status: 'loading' | 'ready' | 'error'
  readonly items: readonly DesktopNoteTargetItem[]
  readonly partial: boolean
  readonly display: NoteOwnerDisplay | null
  readonly errorReason?: WindowRefusal['reason'] | 'unavailable' | 'paired_route_unavailable'
  readonly refreshing: boolean
}

export function isDesktopNoteTargetSelectable(
  snapshot: DesktopNoteTargetsSnapshot,
  item: DesktopNoteTargetItem
): boolean {
  return (
    snapshot.status === 'ready' &&
    !snapshot.refreshing &&
    snapshot.display !== null &&
    !item.disabledReason &&
    sameNoteDisplay(item.discoveredDisplay, snapshot.display)
  )
}

export function freezeNoteOwnerDisplay(display: NoteOwnerDisplay): NoteOwnerDisplay {
  return Object.freeze({
    hostId: display.hostId,
    workspaceKey: display.workspaceKey,
    ...(display.server
      ? {
          server: Object.freeze({
            pairingRevision: display.server.pairingRevision,
            runtimeId: display.server.runtimeId,
            ...(display.server.epoch !== undefined ? { epoch: display.server.epoch } : {})
          })
        }
      : {})
  })
}

/** Canonical target identity: Session entityId or terminal (leafId, ptyId, handle, incarnationId). */
export function desktopNoteTargetKey(target: NoteCandidate['target']): string {
  return target.kind === 'agent-session'
    ? JSON.stringify(['agent-session', target.entityId])
    : JSON.stringify(['terminal', target.leafId, target.ptyId, target.handle, target.incarnationId])
}

export function desktopNoteTargetRowPaneKey(
  tabId: string,
  target: NoteCandidate['target']
): string {
  if (target.kind === 'agent-session') {
    return chatPaneKey(target.entityId)
  }
  return !tabId.includes(':') && isTerminalLeafId(target.leafId)
    ? makePaneKey(tabId, target.leafId)
    : `${tabId}:${target.leafId}`
}

export function normalizeDesktopNoteTargets(
  items: readonly (NoteCandidate & { readonly windowKey: string })[],
  discoveredDisplay: NoteOwnerDisplay
): readonly DesktopNoteTargetItem[] {
  const frozenDisplay = freezeNoteOwnerDisplay(discoveredDisplay)
  const seen = new Set<string>()
  const normalized: DesktopNoteTargetItem[] = []
  for (const item of items) {
    const targetKey = desktopNoteTargetKey(item.target)
    if (seen.has(targetKey)) {
      continue
    }
    seen.add(targetKey)
    normalized.push(
      Object.freeze({
        targetKey,
        rowPaneKey: desktopNoteTargetRowPaneKey(item.tabId, item.target),
        tabId: item.tabId,
        windowKey: item.windowKey,
        discoveredDisplay: frozenDisplay,
        target: item.target,
        name: item.name,
        ...(item.disabledReason ? { disabledReason: item.disabledReason } : {}),
        ...(item.agentType ? { agentType: item.agentType } : {}),
        ...(item.state ? { state: item.state } : {}),
        ...(item.subtitle ? { subtitle: item.subtitle } : {}),
        ...(item.lastActivityAt !== undefined ? { lastActivityAt: item.lastActivityAt } : {})
      })
    )
  }
  return Object.freeze(normalized)
}
