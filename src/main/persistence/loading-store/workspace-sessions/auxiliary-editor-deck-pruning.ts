import {
  canonicalExecutionHostId,
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import {
  AUXILIARY_EDITOR_DECK_KEYS,
  filterAuxiliaryEditorDeck,
  isAuxiliaryEditorDeckRecordEmpty,
  withoutTeammateAuxiliaryDeck,
  type AuxiliaryEditorDecksBySlot
} from '../../../../shared/multi-window/auxiliary-editor-deck-persistence'
import type { PersistedState } from '../../../../shared/orca-profiles/persisted-state-types'
import {
  folderWorkspaceKey,
  parseWorkspaceKey,
  worktreeWorkspaceKey
} from '../../../../shared/workspace/identity/workspace-scope'
import { parseOwnedEditorFileId } from '../../../../shared/workspace-session/workspace-session-pane-ownership'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import { workspaceIdsNamedByPartition } from '../../../../shared/workspace-session/workspace-session-stranded-partition-adoption'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity,
  isWorktreeHostIdentity
} from '../../../../shared/worktree/host-qualified-identity'
import { getRepoMainWorktreeId } from '../../../../shared/worktree/id'
import { ownerKeyBelongsToRepo } from '../../../orca-profiles/project-transfer/profile-project-worktree-identity'
import { isWslMoveWorkspaceSessionFrozen } from '../../moving-wsl-projects/quiescence/wsl-move-scope-guard'

export function collectAuxiliaryEditorDeckWorkspaceKeys(
  decks: Readonly<AuxiliaryEditorDecksBySlot> | undefined
): Set<string> {
  return new Set(
    Object.values(decks ?? {}).flatMap((deck) => [
      ...AUXILIARY_EDITOR_DECK_KEYS.flatMap((field) => Object.keys(deck[field] ?? {})),
      ...Object.values(deck.deckOpenFilesByWorkspace).flatMap((files) =>
        files.map((f) => f.worktreeId)
      ),
      ...Object.values(deck.deckTabsByWorkspace).flatMap((tabs) => tabs.map((t) => t.worktreeId)),
      ...Object.values(deck.deckGroupsByWorkspace).flatMap((groups) =>
        groups.map((g) => g.worktreeId)
      )
    ])
  )
}

export function matchesAuxiliaryDeckWorkspaceOwner(
  key: string,
  predicate: (ownerKey: string) => boolean,
  options?: { matchAllHosts?: boolean }
): boolean {
  if (predicate(key)) {
    return true
  }
  const parsed = parseWorkspaceKey(key)
  if (parsed?.type === 'worktree') {
    return predicate(parsed.worktreeId)
  }
  if (parsed?.type === 'folder') {
    return (
      predicate(parsed.folderWorkspaceId) || predicate(folderWorkspaceKey(parsed.folderWorkspaceId))
    )
  }
  if (isWorktreeHostIdentity(key)) {
    const keyHost = getExecutionHostIdFromWorktreeHostIdentity(key)
    if (!options?.matchAllHosts && keyHost && keyHost !== LOCAL_EXECUTION_HOST_ID) {
      return false
    }
    const raw = getWorktreeIdFromHostIdentity(key)
    return predicate(raw) || predicate(worktreeWorkspaceKey(raw))
  }
  return predicate(worktreeWorkspaceKey(key))
}

export function pruneAuxiliaryEditorDecksForOwners(
  decks: AuxiliaryEditorDecksBySlot | undefined,
  isRemovedOwner: (worktreeId: string) => boolean,
  options?: { matchAllHosts?: boolean }
): AuxiliaryEditorDecksBySlot | undefined {
  if (decks === undefined) {
    return undefined
  }
  const matchesOwner = (key: string): boolean =>
    matchesAuxiliaryDeckWorkspaceOwner(key, isRemovedOwner, options)
  const isRemovedEditorId = (id: string): boolean => {
    const parsed = parseOwnedEditorFileId(id)
    return Boolean(parsed && matchesOwner(parsed.worktreeId))
  }
  let changed = false
  const nextDecks = Object.fromEntries(
    Object.entries(decks).flatMap(([slotKey, deck]) => {
      const sanitized = withoutTeammateAuxiliaryDeck(deck)
      const filtered = filterAuxiliaryEditorDeck(sanitized, {
        keepKey: (key) => !matchesOwner(key),
        keepTab: (tab) => !isRemovedEditorId(tab.id) && !isRemovedEditorId(tab.entityId),
        dropId: (id) => isRemovedEditorId(id)
      })
      const empty = isAuxiliaryEditorDeckRecordEmpty(filtered)
      if (filtered !== deck || empty) {
        changed = true
      }
      return empty ? [] : [[slotKey, filtered]]
    })
  )
  return changed ? nextDecks : decks
}

export type AuxiliaryDeckHostPruneState = Pick<
  PersistedState,
  | 'repos'
  | 'folderWorkspaces'
  | 'worktreeMeta'
  | 'worktreeMetaByIdentity'
  | 'worktreeIdentityAliases'
  | 'workspaceSession'
  | 'workspaceSessionsByHostId'
>

function partitionWorkspaceIds(session: WorkspaceSessionState | undefined): Set<string> {
  if (!session) {
    return new Set()
  }
  const ids = new Set<string>()
  for (const raw of workspaceIdsNamedByPartition(session)) {
    ids.add(raw)
    const parsed = parseWorkspaceKey(raw)
    if (parsed?.type === 'worktree') {
      ids.add(parsed.worktreeId)
    } else if (parsed?.type === 'folder') {
      ids.add(parsed.folderWorkspaceId)
    }
  }
  return ids
}

export function pruneAuxiliaryEditorDecksForHost(
  decks: AuxiliaryEditorDecksBySlot | undefined,
  state: AuxiliaryDeckHostPruneState,
  hostId: ExecutionHostId,
  options?: { repoId?: string; removedPartition?: WorkspaceSessionState }
): AuxiliaryEditorDecksBySlot | undefined {
  if (!decks || Object.keys(decks).length === 0) {
    return decks
  }
  const canonicalHost = canonicalExecutionHostId(hostId) ?? hostId
  const parsedHost = parseExecutionHostId(hostId)
  const matchesHost = (candidate: string | null | undefined): boolean =>
    Boolean(
      candidate && (candidate === hostId || canonicalExecutionHostId(candidate) === canonicalHost)
    )
  const inRepo = (ownerOrWorktreeId: string): boolean =>
    !options?.repoId || ownerKeyBelongsToRepo(ownerOrWorktreeId, options.repoId)
  const isFrozenLocal = (worktreeId: string): boolean =>
    hostId === LOCAL_EXECUTION_HOST_ID && isWslMoveWorkspaceSessionFrozen(worktreeId)

  const targetPartitionIds = partitionWorkspaceIds(
    options?.removedPartition ??
      (hostId === LOCAL_EXECUTION_HOST_ID
        ? state.workspaceSession
        : state.workspaceSessionsByHostId?.[hostId])
  )
  const otherPartitionIds = new Set<string>()
  if (hostId !== LOCAL_EXECUTION_HOST_ID) {
    for (const id of partitionWorkspaceIds(state.workspaceSession)) {
      otherPartitionIds.add(id)
    }
  }
  for (const [h, session] of Object.entries(state.workspaceSessionsByHostId ?? {})) {
    if (!matchesHost(h)) {
      for (const id of partitionWorkspaceIds(session)) {
        otherPartitionIds.add(id)
      }
    }
  }

  const resolveKeyOwnership = (key: string): { ownedByTarget: boolean; ownedByOther: boolean } => {
    if (isWorktreeHostIdentity(key)) {
      const keyHost = getExecutionHostIdFromWorktreeHostIdentity(key)
      const isTarget =
        keyHost === undefined ? hostId === LOCAL_EXECUTION_HOST_ID : matchesHost(keyHost)
      return { ownedByTarget: isTarget, ownedByOther: !isTarget }
    }
    const parsed = parseWorkspaceKey(key)
    if (parsed?.type === 'folder' || state.folderWorkspaces.some((f) => f.id === key)) {
      const folderId = parsed?.type === 'folder' ? parsed.folderWorkspaceId : key
      const rows = state.folderWorkspaces.filter((f) => f.id === folderId)
      return {
        ownedByTarget:
          targetPartitionIds.has(folderId) ||
          rows.some((f) => matchesHost(getRepoExecutionHostId(f))),
        ownedByOther:
          otherPartitionIds.has(folderId) ||
          rows.some((f) => !matchesHost(getRepoExecutionHostId(f)))
      }
    }
    const worktreeId = parsed?.type === 'worktree' ? parsed.worktreeId : key
    const legacyHost = state.worktreeMeta[worktreeId]?.hostId
    const aliasHosts = Object.entries(state.worktreeIdentityAliases ?? {})
      .filter(([alias]) => getWorktreeIdFromHostIdentity(alias) === worktreeId)
      .flatMap(([alias, idKeys]) => [
        getExecutionHostIdFromWorktreeHostIdentity(alias) ?? LOCAL_EXECUTION_HOST_ID,
        ...idKeys.flatMap((idKey) => {
          const metaHost = state.worktreeMetaByIdentity?.[idKey]?.hostId
          return metaHost ? [metaHost] : []
        })
      ])
    const repoMainHosts = state.repos
      .filter((r) => getRepoMainWorktreeId(r) === worktreeId)
      .map(getRepoExecutionHostId)
    const hasUnstampedLegacy = Object.hasOwn(state.worktreeMeta, worktreeId) && !legacyHost
    const ownedByTarget =
      matchesHost(legacyHost) ||
      (hostId === LOCAL_EXECUTION_HOST_ID && hasUnstampedLegacy) ||
      aliasHosts.some(matchesHost) ||
      repoMainHosts.some(matchesHost) ||
      targetPartitionIds.has(worktreeId)
    const ownedByOther =
      Boolean(legacyHost && !matchesHost(legacyHost)) ||
      (hostId !== LOCAL_EXECUTION_HOST_ID && hasUnstampedLegacy) ||
      aliasHosts.some((h) => !matchesHost(h)) ||
      repoMainHosts.some((h) => !matchesHost(h)) ||
      otherPartitionIds.has(worktreeId)
    return { ownedByTarget, ownedByOther }
  }

  const shouldDropWorkspaceKey = (key: string): boolean => {
    if (!inRepo(key)) {
      return false
    }
    const raw = isWorktreeHostIdentity(key) ? getWorktreeIdFromHostIdentity(key) : key
    const parsed = parseWorkspaceKey(raw)
    const bareId =
      parsed?.type === 'worktree'
        ? parsed.worktreeId
        : parsed?.type === 'folder'
          ? parsed.folderWorkspaceId
          : raw
    if (isFrozenLocal(bareId)) {
      return false
    }
    const { ownedByTarget, ownedByOther } = resolveKeyOwnership(key)
    return !ownedByOther && (ownedByTarget || hostId === LOCAL_EXECUTION_HOST_ID)
  }

  const runtimeIdMatchesTarget = (id: string): boolean => {
    if (parsedHost?.kind !== 'runtime') {
      return false
    }
    const parsed = parseOwnedEditorFileId(id)
    return Boolean(
      parsed && inRepo(parsed.worktreeId) && parsed.runtimeKey === parsedHost.environmentId
    )
  }

  let changed = false
  const nextDecks = Object.fromEntries(
    Object.entries(decks).flatMap(([slotKey, deck]) => {
      const sanitized = withoutTeammateAuxiliaryDeck(deck)
      const filtered = filterAuxiliaryEditorDeck(sanitized, {
        keepKey: (key) => !shouldDropWorkspaceKey(key),
        keepFile: (file, workspaceKey) => {
          if (!inRepo(file.worktreeId) || isFrozenLocal(file.worktreeId)) {
            return true
          }
          if (parsedHost?.kind === 'runtime') {
            return file.runtimeEnvironmentId !== parsedHost.environmentId
          }
          if (parsedHost?.kind === 'ssh') {
            return !(file.externalSshTargetId === parsedHost.targetId && !file.runtimeEnvironmentId)
          }
          if (file.runtimeEnvironmentId || file.externalSshTargetId) {
            return true
          }
          return (
            resolveKeyOwnership(workspaceKey).ownedByOther ||
            resolveKeyOwnership(file.worktreeId).ownedByOther
          )
        },
        keepTab: (tab, workspaceKey) => {
          if (!inRepo(tab.worktreeId) || isFrozenLocal(tab.worktreeId)) {
            return true
          }
          if (tab.executionHostId !== undefined) {
            return !matchesHost(tab.executionHostId)
          }
          if (parsedHost?.kind === 'local') {
            return (
              resolveKeyOwnership(workspaceKey).ownedByOther ||
              resolveKeyOwnership(tab.worktreeId).ownedByOther
            )
          }
          return !(runtimeIdMatchesTarget(tab.id) || runtimeIdMatchesTarget(tab.entityId))
        },
        dropId: (id) => runtimeIdMatchesTarget(id)
      })
      const empty = isAuxiliaryEditorDeckRecordEmpty(filtered)
      if (filtered !== deck || empty) {
        changed = true
      }
      return empty ? [] : [[slotKey, filtered]]
    })
  )
  return changed ? nextDecks : decks
}
