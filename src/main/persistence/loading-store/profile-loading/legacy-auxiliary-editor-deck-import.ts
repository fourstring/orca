// One-shot raw-profile importer for 0.6.0 `auxiliaryEditorDecksBySlot` before Zod schema stripping.

import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import type { PersistedOpenFile } from '../../../../shared/workspace-session/workspace-session-state-types'
import { normalizeWorkspaceSessionPartitionId } from '../../../../shared/workspace-session/teammate-homes-session-partition'
import type { StoreRuntimeState } from '../store-runtime-state'
import {
  buildAuxiliaryDraftRecoveryPair,
  type LegacyAuxiliaryDraftRecoveryExport
} from './legacy-auxiliary-draft-recovery-export'
import {
  buildAuxiliaryHostRoutingIndex,
  isPlainRecord,
  parseDeckTabsByWorkspace,
  salvageAuxiliaryOpenFile
} from './legacy-auxiliary-editor-deck-routing'
import {
  appendEditorTabForImportedFile,
  ensureOpenFilesBucket,
  findExistingOpenFileIndex,
  findMatchingDeckTab
} from './legacy-auxiliary-editor-deck-tabs'

type RawDeckSource = {
  sourceHostId: ExecutionHostId
  slotKey: string
  deck: Record<string, unknown>
}

export type LegacyAuxiliaryDeckImportResult<T> = {
  state: T
  changed: boolean
  recoveryExports: LegacyAuxiliaryDraftRecoveryExport[]
}

function emptySessionShell(): Record<string, unknown> {
  return {
    activeRepoId: null,
    activeWorktreeId: null,
    activeTabId: null,
    tabsByWorktree: {},
    terminalLayoutsByTabId: {}
  }
}

function stripAuxiliaryDecksField(session: Record<string, unknown>): Record<string, unknown> {
  const { auxiliaryEditorDecksBySlot: _removed, ...rest } = session
  return rest
}

function collectRawDeckSources(rawProfile: Record<string, unknown>): {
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

/** Imports 0.6.0 `auxiliaryEditorDecksBySlot` files/drafts into standard sessions before Zod strips unknown fields. */
export function importLegacyAuxiliaryEditorDecks<T extends object>(
  rawProfile: T,
  dataFile: string
): LegacyAuxiliaryDeckImportResult<T> {
  if (!isPlainRecord(rawProfile)) {
    return { state: rawProfile, changed: false, recoveryExports: [] }
  }
  const { hasLegacyField, sources } = collectRawDeckSources(rawProfile)
  if (!hasLegacyField) {
    return { state: rawProfile, changed: false, recoveryExports: [] }
  }

  let nextLocalSession: Record<string, unknown> = isPlainRecord(rawProfile.workspaceSession)
    ? stripAuxiliaryDecksField(rawProfile.workspaceSession)
    : emptySessionShell()
  const rawHostSessions = isPlainRecord(rawProfile.workspaceSessionsByHostId)
    ? rawProfile.workspaceSessionsByHostId
    : undefined
  const nextHostSessions: Record<string, unknown> = rawHostSessions ? { ...rawHostSessions } : {}
  if (rawHostSessions) {
    for (const [hostKey, session] of Object.entries(rawHostSessions)) {
      if (isPlainRecord(session) && Object.hasOwn(session, 'auxiliaryEditorDecksBySlot')) {
        nextHostSessions[hostKey] = stripAuxiliaryDecksField(session)
      }
    }
  }

  const getOrCreateTargetSession = (hostId: ExecutionHostId): Record<string, unknown> => {
    if (hostId === LOCAL_EXECUTION_HOST_ID) {
      return nextLocalSession
    }
    const existing = nextHostSessions[hostId]
    if (isPlainRecord(existing)) {
      const cloned = { ...existing }
      nextHostSessions[hostId] = cloned
      return cloned
    }
    const created = emptySessionShell()
    nextHostSessions[hostId] = created
    return created
  }

  const setTargetSession = (hostId: ExecutionHostId, session: Record<string, unknown>): void => {
    if (hostId === LOCAL_EXECUTION_HOST_ID) {
      nextLocalSession = session
    } else {
      nextHostSessions[hostId] = session
    }
  }

  const routing = buildAuxiliaryHostRoutingIndex(rawProfile)
  const recoveryExports: LegacyAuxiliaryDraftRecoveryExport[] = []
  const seenRecoveryPaths = new Set<string>()

  const pushRecoveryEntry = (params: {
    auxFile: PersistedOpenFile
    slotKey: string
    reason: 'conflicting-draft' | 'unplaceable-workspace'
    originalHostId: ExecutionHostId
    originalWorktreeId: string
    placementWorkspaceKey: string
  }): void => {
    const pair = buildAuxiliaryDraftRecoveryPair({ dataFile, ...params })
    if (!pair || seenRecoveryPaths.has(pair.exportRecord.recoveryFilePath)) {
      return
    }
    seenRecoveryPaths.add(pair.exportRecord.recoveryFilePath)
    recoveryExports.push(pair.exportRecord)
    const { session: withBucket, bucket } = ensureOpenFilesBucket(
      nextLocalSession,
      params.placementWorkspaceKey
    )
    nextLocalSession = withBucket
    if (findExistingOpenFileIndex(bucket, pair.openFile) === -1) {
      bucket.push(pair.openFile)
    }
    nextLocalSession = appendEditorTabForImportedFile({
      session: nextLocalSession,
      targetWorkspaceKey: params.placementWorkspaceKey,
      file: pair.openFile,
      deckTab: undefined,
      slotKey: params.slotKey,
      hostId: LOCAL_EXECUTION_HOST_ID
    })
  }

  for (const { sourceHostId, slotKey, deck } of sources) {
    const rawOpenFiles = deck.deckOpenFilesByWorkspace
    if (!isPlainRecord(rawOpenFiles)) {
      continue
    }
    const deckTabsByWorkspace = parseDeckTabsByWorkspace(deck)
    for (const rawWorkspaceKey of Object.keys(rawOpenFiles).sort()) {
      const rawFiles = rawOpenFiles[rawWorkspaceKey]
      if (!Array.isArray(rawFiles)) {
        continue
      }
      for (const rawFile of rawFiles) {
        const auxFile = salvageAuxiliaryOpenFile(rawFile, rawWorkspaceKey)
        if (!auxFile) {
          continue
        }
        const isDirty = auxFile.readOnly !== true && auxFile.dirtyDraftContent !== undefined
        const matchingTab = findMatchingDeckTab(deckTabsByWorkspace, rawWorkspaceKey, auxFile)
        const { targetHostId, targetWorkspaceKey, placeable } = routing.resolveTarget({
          rawWorkspaceKey,
          file: auxFile,
          matchingTab,
          sourceHostId
        })
        if (!placeable) {
          if (isDirty) {
            pushRecoveryEntry({
              auxFile,
              slotKey,
              reason: 'unplaceable-workspace',
              originalHostId: targetHostId,
              originalWorktreeId: targetWorkspaceKey,
              placementWorkspaceKey: FLOATING_TERMINAL_WORKTREE_ID
            })
          }
          continue
        }
        const { session: withBucket, bucket } = ensureOpenFilesBucket(
          getOrCreateTargetSession(targetHostId),
          targetWorkspaceKey
        )
        setTargetSession(targetHostId, withBucket)
        const normalizedFile: PersistedOpenFile = { ...auxFile, worktreeId: targetWorkspaceKey }
        const existingIndex = findExistingOpenFileIndex(bucket, normalizedFile)
        if (existingIndex === -1) {
          bucket.push(normalizedFile)
          setTargetSession(
            targetHostId,
            appendEditorTabForImportedFile({
              session: withBucket,
              targetWorkspaceKey,
              file: normalizedFile,
              deckTab: matchingTab,
              slotKey,
              hostId: targetHostId
            })
          )
          continue
        }
        if (!isDirty) {
          continue
        }
        const primary = bucket[existingIndex]
        if (!isPlainRecord(primary)) {
          continue
        }
        if (primary.readOnly !== true && primary.dirtyDraftContent === undefined) {
          const { isPreview: _preview, ...restPrimary } = primary
          bucket[existingIndex] = {
            ...restPrimary,
            dirtyDraftContent: normalizedFile.dirtyDraftContent,
            ...(normalizedFile.lastKnownDiskSignature !== undefined
              ? { lastKnownDiskSignature: normalizedFile.lastKnownDiskSignature }
              : {})
          }
          continue
        }
        if (
          primary.readOnly !== true &&
          primary.dirtyDraftContent === normalizedFile.dirtyDraftContent
        ) {
          if (
            primary.lastKnownDiskSignature === undefined &&
            normalizedFile.lastKnownDiskSignature !== undefined
          ) {
            bucket[existingIndex] = {
              ...primary,
              lastKnownDiskSignature: normalizedFile.lastKnownDiskSignature
            }
          }
          continue
        }
        // Conflicting dirty drafts: preserve primary intact and emit a distinct recoverable entry + disk backup.
        pushRecoveryEntry({
          auxFile: normalizedFile,
          slotKey,
          reason: 'conflicting-draft',
          originalHostId: targetHostId,
          originalWorktreeId: targetWorkspaceKey,
          placementWorkspaceKey:
            targetHostId === LOCAL_EXECUTION_HOST_ID
              ? targetWorkspaceKey
              : FLOATING_TERMINAL_WORKTREE_ID
        })
      }
    }
  }

  const workspaceSession = nextLocalSession
  const workspaceSessionsByHostId = nextHostSessions
  const nextState: T = { ...rawProfile }
  Object.assign(
    nextState,
    Object.keys(workspaceSessionsByHostId).length > 0 || rawHostSessions !== undefined
      ? { workspaceSession, workspaceSessionsByHostId }
      : { workspaceSession }
  )
  return { state: nextState, changed: true, recoveryExports }
}

export function applyLegacyAuxiliaryEditorDeckImport<T extends object>(
  parsed: T,
  runtime: Pick<StoreRuntimeState, 'dataFile' | 'loadNeedsSave' | 'pendingAuxiliaryDraftExports'>
): T {
  const imported = importLegacyAuxiliaryEditorDecks(parsed, runtime.dataFile)
  if (!imported.changed) {
    return parsed
  }
  runtime.loadNeedsSave = true
  if (imported.recoveryExports.length > 0) {
    runtime.pendingAuxiliaryDraftExports.push(...imported.recoveryExports)
  }
  return imported.state
}
