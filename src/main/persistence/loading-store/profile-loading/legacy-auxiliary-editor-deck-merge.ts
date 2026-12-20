// Existing-entry merge and deck-source collection helpers for one-shot 0.6.0 auxiliary deck import.

import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import { persistedOpenFileSchema } from '../../../../shared/workspace-session/workspace-session-editor-schema'
import type { PersistedOpenFile } from '../../../../shared/workspace-session/workspace-session-state-types'
import { normalizeWorkspaceSessionPartitionId } from '../../../../shared/workspace-session/teammate-homes-session-partition'
import type { LegacyAuxiliaryDraftRecoveryReason } from './legacy-auxiliary-draft-recovery-paths'
import {
  isPlainRecord,
  mergeAndValidatePrimaryOpenFile,
  salvageAuxiliaryOpenFile
} from './legacy-auxiliary-editor-deck-salvage'

export type RawDeckSource = {
  sourceHostId: ExecutionHostId
  slotKey: string
  deck: Record<string, unknown>
}

export function emptySessionShell(): Record<string, unknown> {
  return {
    activeRepoId: null,
    activeWorktreeId: null,
    activeTabId: null,
    tabsByWorktree: {},
    terminalLayoutsByTabId: {}
  }
}

export function stripAuxiliaryDecksField(
  session: Record<string, unknown>
): Record<string, unknown> {
  const { auxiliaryEditorDecksBySlot: _removed, ...rest } = session
  return rest
}

export function collectRawDeckSources(rawProfile: Record<string, unknown>): {
  hasLegacyField: boolean
  sources: RawDeckSource[]
} {
  const sources: RawDeckSource[] = []
  let hasLegacyField = false
  const pushFrom = (session: unknown, sourceHostId: ExecutionHostId) => {
    if (!isPlainRecord(session) || !Object.hasOwn(session, 'auxiliaryEditorDecksBySlot')) {
      return
    }
    hasLegacyField = true
    const rawDecks = session.auxiliaryEditorDecksBySlot
    if (!isPlainRecord(rawDecks)) {
      return
    }
    for (const slotKey of Object.keys(rawDecks).sort()) {
      const deck = rawDecks[slotKey]
      if (isPlainRecord(deck)) {
        sources.push({ sourceHostId, slotKey, deck })
      }
    }
  }
  pushFrom(rawProfile.workspaceSession, LOCAL_EXECUTION_HOST_ID)
  if (isPlainRecord(rawProfile.workspaceSessionsByHostId)) {
    for (const rawHostId of Object.keys(rawProfile.workspaceSessionsByHostId).sort()) {
      const normalized = normalizeWorkspaceSessionPartitionId(rawHostId)
      const execHost = normalized ? parseExecutionHostId(normalized)?.id : undefined
      pushFrom(rawProfile.workspaceSessionsByHostId[rawHostId], execHost ?? LOCAL_EXECUTION_HOST_ID)
    }
  }
  return { hasLegacyField, sources }
}

/** Merges a dirty auxiliary draft into a matched primary open-file bucket entry, repairing invalid primary fields or emitting a conflict. */
export function mergeDirtyAuxiliaryIntoExistingEntry(input: {
  bucket: unknown[]
  existingIndex: number
  normalizedFile: PersistedOpenFile
  slotKey: string
  targetHostId: ExecutionHostId
  targetWorkspaceKey: string
  pushDurableBackup: (params: {
    auxFile: PersistedOpenFile
    slotKey: string
    reason: LegacyAuxiliaryDraftRecoveryReason
    originalHostId: ExecutionHostId
    originalWorktreeId: string
  }) => void
  pushRecoveryEntry: (params: {
    auxFile: PersistedOpenFile
    slotKey: string
    reason: LegacyAuxiliaryDraftRecoveryReason
    originalHostId: ExecutionHostId
    originalWorktreeId: string
    placementWorkspaceKey: string
  }) => void
}): void {
  const {
    bucket,
    existingIndex,
    normalizedFile,
    slotKey,
    targetHostId,
    targetWorkspaceKey,
    pushDurableBackup,
    pushRecoveryEntry
  } = input
  const primary = bucket[existingIndex]
  if (!isPlainRecord(primary)) {
    bucket[existingIndex] = normalizedFile
    pushDurableBackup({
      auxFile: normalizedFile,
      slotKey,
      reason: 'repaired-primary-draft',
      originalHostId: targetHostId,
      originalWorktreeId: targetWorkspaceKey
    })
    return
  }
  if (
    primary.readOnly !== true &&
    (primary.dirtyDraftContent === undefined ||
      primary.dirtyDraftContent === normalizedFile.dirtyDraftContent)
  ) {
    const { file: mergedFile, repaired } = mergeAndValidatePrimaryOpenFile(
      primary,
      normalizedFile,
      targetWorkspaceKey
    )
    bucket[existingIndex] = mergedFile
    pushDurableBackup({
      auxFile: normalizedFile,
      slotKey,
      reason: repaired ? 'repaired-primary-draft' : 'imported-dirty-draft',
      originalHostId: targetHostId,
      originalWorktreeId: targetWorkspaceKey
    })
    return
  }
  // If primary itself holds a dirty draft on a malformed record, salvage it so schema parsing won't drop it.
  if (
    primary.readOnly !== true &&
    typeof primary.dirtyDraftContent === 'string' &&
    !persistedOpenFileSchema.safeParse(primary).success
  ) {
    const salvagedPrimary = salvageAuxiliaryOpenFile(primary, targetWorkspaceKey)
    if (salvagedPrimary) {
      bucket[existingIndex] = { ...salvagedPrimary, worktreeId: targetWorkspaceKey }
    }
  }
  // Conflicting dirty drafts: preserve primary intact and emit a distinct recoverable entry + disk backup.
  pushRecoveryEntry({
    auxFile: normalizedFile,
    slotKey,
    reason: 'conflicting-draft',
    originalHostId: targetHostId,
    originalWorktreeId: targetWorkspaceKey,
    placementWorkspaceKey:
      targetHostId === LOCAL_EXECUTION_HOST_ID ? targetWorkspaceKey : FLOATING_TERMINAL_WORKTREE_ID
  })
}
