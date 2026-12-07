/**
 * Once a move has paused a project, its workspaces' session stays exactly as the quiesce left it:
 * that slept state is what the move carries to the host, so a later renderer write must neither
 * change nor drop it. Every other workspace's rows, and the global fields, are taken as written.
 * Once the host owns the project, its native chat tabs are taken as written too.
 */
import { WORKSPACE_SESSION_FIELD_OWNERSHIP } from '../../../../shared/workspace-session/workspace-session-host-field-ownership'
import {
  mergeWorkspaceSessionArrayField,
  mergeWorkspaceSessionRecordField
} from '../../../../shared/workspace-session/workspace-session-host-records'
import {
  filterWorkspaceRows,
  withoutWorkspaces,
  workspaceIdsNamedByPartition
} from '../../../../shared/workspace-session/workspace-session-stranded-partition-adoption'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import {
  hasWslMoveFrozenSessions,
  isWslMoveWorkspaceHostOwned,
  isWslMoveWorkspaceSessionFrozen
} from '../quiescence/wsl-move-scope-guard'
import type { AuxiliaryEditorDeckRecord } from '../../../../shared/multi-window/auxiliary-editor-deck-types'
import {
  filterAuxiliaryEditorDeckWorkspaces,
  isAuxiliaryEditorDeckRecordEmpty,
  type AuxiliaryEditorDecksBySlot
} from '../../loading-store/workspace-sessions/auxiliary-editor-deck-operations'
import {
  collectAuxiliaryEditorDeckWorkspaceKeys,
  matchesAuxiliaryDeckWorkspaceOwner
} from '../../restoring-sessions/session-owner-removal'
import { hostOwnedChatTabRows } from '../desktop-state/wsl-move-host-owned-chat-tabs'

const CHAT_TAB_FIELDS = ['unifiedTabs', 'tabGroups', 'tabGroupLayouts'] as const

function keepFrozenAuxiliaryEditorDecks(
  nextDecks: AuxiliaryEditorDecksBySlot | undefined,
  priorDecks: AuxiliaryEditorDecksBySlot | undefined,
  isFrozen: (workspaceId: string) => boolean
): AuxiliaryEditorDecksBySlot | undefined {
  if (nextDecks === undefined && priorDecks === undefined) {
    return undefined
  }
  // An omitted field (undefined) falls back to priorDecks; an explicit clear passes {}.
  const unfrozenSource = nextDecks ?? priorDecks
  const mergedDecks: AuxiliaryEditorDecksBySlot = {}
  for (const slotKey of new Set([
    ...Object.keys(unfrozenSource ?? {}),
    ...Object.keys(priorDecks ?? {})
  ])) {
    const unfrozen = unfrozenSource?.[slotKey]
      ? filterAuxiliaryEditorDeckWorkspaces(
          unfrozenSource[slotKey],
          (key) => !matchesAuxiliaryDeckWorkspaceOwner(key, isFrozen)
        )
      : null
    const frozen = priorDecks?.[slotKey]
      ? filterAuxiliaryEditorDeckWorkspaces(priorDecks[slotKey], (key) =>
          matchesAuxiliaryDeckWorkspaceOwner(key, isFrozen)
        )
      : null
    if (!unfrozen && !frozen) {
      continue
    }
    const activeTabs = {
      ...unfrozen?.deckActiveTabByWorkspace,
      ...frozen?.deckActiveTabByWorkspace
    }
    const merged: AuxiliaryEditorDeckRecord = {
      deckOpenFilesByWorkspace: {
        ...unfrozen?.deckOpenFilesByWorkspace,
        ...frozen?.deckOpenFilesByWorkspace
      },
      deckActiveFileByWorkspace: {
        ...unfrozen?.deckActiveFileByWorkspace,
        ...frozen?.deckActiveFileByWorkspace
      },
      deckTabsByWorkspace: {
        ...unfrozen?.deckTabsByWorkspace,
        ...frozen?.deckTabsByWorkspace
      },
      deckGroupsByWorkspace: {
        ...unfrozen?.deckGroupsByWorkspace,
        ...frozen?.deckGroupsByWorkspace
      },
      deckLayoutsByWorkspace: {
        ...unfrozen?.deckLayoutsByWorkspace,
        ...frozen?.deckLayoutsByWorkspace
      },
      deckActiveGroupByWorkspace: {
        ...unfrozen?.deckActiveGroupByWorkspace,
        ...frozen?.deckActiveGroupByWorkspace
      },
      ...(Object.keys(activeTabs).length > 0 ? { deckActiveTabByWorkspace: activeTabs } : {})
    }
    if (!isAuxiliaryEditorDeckRecordEmpty(merged)) {
      mergedDecks[slotKey] = merged
    }
  }
  return mergedDecks
}

export function keepWslMoveFrozenSessions(
  next: WorkspaceSessionState,
  prior: WorkspaceSessionState | undefined,
  isFrozen: (workspaceId: string) => boolean,
  // Committed moves only: the project's existing chats stay on this computer and keep working.
  acceptsChatTabs: (workspaceId: string) => boolean = () => false
): WorkspaceSessionState {
  const frozen = new Set<string>()
  for (const workspaceId of [
    ...workspaceIdsNamedByPartition(next),
    ...collectAuxiliaryEditorDeckWorkspaceKeys(next.auxiliaryEditorDecksBySlot)
  ]) {
    if (isFrozen(workspaceId)) {
      frozen.add(workspaceId)
    }
  }
  for (const workspaceId of prior
    ? [
        ...workspaceIdsNamedByPartition(prior),
        ...collectAuxiliaryEditorDeckWorkspaceKeys(prior.auxiliaryEditorDecksBySlot)
      ]
    : []) {
    if (isFrozen(workspaceId)) {
      frozen.add(workspaceId)
    }
  }
  if (frozen.size === 0) {
    return next
  }
  const merged = withoutWorkspaces(next, frozen)
  if (prior) {
    keepPriorRows(merged, prior, frozen)
  }
  // Auxiliary decks have disposition 'rewrite-desktop': freeze only mid-move, never after host cutover.
  const frozenDecks = keepFrozenAuxiliaryEditorDecks(
    next.auxiliaryEditorDecksBySlot,
    prior?.auxiliaryEditorDecksBySlot,
    (workspaceId) => frozen.has(workspaceId) && !acceptsChatTabs(workspaceId)
  )
  if (frozenDecks !== undefined) {
    merged.auxiliaryEditorDecksBySlot = frozenDecks
  }
  for (const workspaceId of frozen) {
    const chatRows = acceptsChatTabs(workspaceId)
      ? hostOwnedChatTabRows(merged, next, workspaceId)
      : null
    if (chatRows) {
      for (const field of CHAT_TAB_FIELDS) {
        mergeWorkspaceSessionRecordField(merged, field, chatRows)
      }
    }
  }
  return merged
}

function keepPriorRows(
  merged: WorkspaceSessionState,
  prior: WorkspaceSessionState,
  frozen: ReadonlySet<string>
): void {
  const kept = filterWorkspaceRows(prior, (workspaceId) => frozen.has(workspaceId))
  for (const [field, ownership] of Object.entries(WORKSPACE_SESSION_FIELD_OWNERSHIP)) {
    if (!isSessionField(field) || ownership === 'global' || ownership === 'hostPrivate') {
      continue
    }
    if (ownership === 'worktreeArray') {
      mergeWorkspaceSessionArrayField(merged, field, kept)
    } else {
      mergeWorkspaceSessionRecordField(merged, field, kept)
    }
  }
}

function isSessionField(field: string): field is keyof WorkspaceSessionState {
  return Object.hasOwn(WORKSPACE_SESSION_FIELD_OWNERSHIP, field)
}

export function keepWslMoveFrozenSessionsForStore(
  next: WorkspaceSessionState,
  prior: WorkspaceSessionState | undefined
): WorkspaceSessionState {
  if (!hasWslMoveFrozenSessions()) {
    return next
  }
  return keepWslMoveFrozenSessions(
    next,
    prior,
    isWslMoveWorkspaceSessionFrozen,
    isWslMoveWorkspaceHostOwned
  )
}
