import { parseWorkspaceKey } from '../workspace/identity/workspace-scope'

function isPersonWorkspaceKey(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith('person:') && value.length > 'person:'.length
}

function isTeammateViewOwner(value: string | null | undefined): boolean {
  return (
    typeof value === 'string' &&
    value.startsWith('teammate-view:') &&
    value.length > 'teammate-view:'.length
  )
}

function isTeammateViewHostId(value: string | null | undefined): boolean {
  return (
    typeof value === 'string' &&
    value.startsWith('remote:teammate-view:') &&
    value.length > 'remote:teammate-view:'.length
  )
}
import { parseOwnedEditorFileId } from '../workspace-session/workspace-session-pane-ownership'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity,
  isWorktreeHostIdentity
} from '../worktree/host-qualified-identity'
import {
  filterAuxiliaryEditorDeck,
  isAuxiliaryEditorDeckRecordEmpty,
  type AuxiliaryEditorDecksBySlot
} from './auxiliary-editor-deck-filter'
import type { AuxiliaryEditorDeckRecord } from './auxiliary-editor-deck-types'

export function isTeammateAuxiliaryWorkspaceKey(key: string | null | undefined): boolean {
  if (!key) {
    return false
  }
  if (isPersonWorkspaceKey(key) || isTeammateViewOwner(key) || isTeammateViewHostId(key)) {
    return true
  }
  if (isWorktreeHostIdentity(key)) {
    return (
      isTeammateViewHostId(getExecutionHostIdFromWorktreeHostIdentity(key)) ||
      isPersonWorkspaceKey(getWorktreeIdFromHostIdentity(key))
    )
  }
  const parsed = parseWorkspaceKey(key)
  return parsed?.type === 'worktree' && isPersonWorkspaceKey(parsed.worktreeId)
}

export function isTeammateAuxiliaryEditorId(id: string | null | undefined): boolean {
  if (!id) {
    return false
  }
  const parsed = parseOwnedEditorFileId(id)
  return Boolean(
    parsed &&
    (isPersonWorkspaceKey(parsed.worktreeId) ||
      isTeammateViewOwner(parsed.runtimeKey) ||
      isTeammateViewHostId(parsed.runtimeKey))
  )
}

export function withoutTeammateAuxiliaryDeck(
  deck: AuxiliaryEditorDeckRecord
): AuxiliaryEditorDeckRecord {
  return filterAuxiliaryEditorDeck(deck, {
    keepKey: (key) => !isTeammateAuxiliaryWorkspaceKey(key),
    keepFile: (file) =>
      !isTeammateViewOwner(file.runtimeEnvironmentId) &&
      !isTeammateViewHostId(file.runtimeEnvironmentId),
    keepTab: (tab) =>
      !isTeammateViewHostId(tab.executionHostId) &&
      !isTeammateAuxiliaryEditorId(tab.id) &&
      !isTeammateAuxiliaryEditorId(tab.entityId),
    dropId: (id) => isTeammateAuxiliaryEditorId(id)
  })
}

export function withoutTeammateAuxiliaryDecks(
  decks: AuxiliaryEditorDecksBySlot | undefined
): AuxiliaryEditorDecksBySlot | undefined {
  if (decks === undefined || Object.keys(decks).length === 0) {
    return decks
  }
  let changed = false
  const nextDecks = Object.fromEntries(
    Object.entries(decks).flatMap(([slotKey, deck]) => {
      const sanitized = withoutTeammateAuxiliaryDeck(deck)
      const empty = isAuxiliaryEditorDeckRecordEmpty(sanitized)
      if (sanitized !== deck || empty) {
        changed = true
      }
      return empty ? [] : [[slotKey, sanitized]]
    })
  )
  return changed ? nextDecks : decks
}
