import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { toWindowsWslUncPath } from '../../../../shared/file-access/wsl-paths'
import {
  ownedEditorFileId,
  parseOwnedEditorFileId
} from '../../../../shared/workspace-session/workspace-session-pane-ownership'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import {
  parseWorkspaceKey,
  worktreeWorkspaceKey
} from '../../../../shared/workspace/identity/workspace-scope'
import { rewriteWorktreeIdPath, splitWorktreeIdForFilesystem } from '../../../../shared/worktree/id'
import {
  mapAuxiliaryEditorDecks,
  remapAuxiliaryDeckEditorFileId,
  type AuxiliaryEditorDecksBySlot
} from '../../loading-store/workspace-sessions/auxiliary-editor-deck-operations'
import { pruneAuxiliaryEditorDecksForOwners } from '../../restoring-sessions/session-owner-removal'
import type { WslMoveRewriteScope } from '../desktop-state/wsl-move-rewrite-scope'
import { createWslMoveStringNormalizer } from '../manifest-scope/wsl-move-canonical-form'
import type { WslMoveProjectionScope } from '../manifest-scope/wsl-move-state-projection'
import type { WslMoveOwnerInScope } from './wsl-move-session-projection'

export type AuxiliaryDeckWslPathRewriteScope = {
  inScope?: (owner: string) => boolean
  worktreeId?: (worktreeId: string) => string
  path: (value: string) => string
  relativePath?: (value: string) => string
  destinationHostId?: ExecutionHostId
  runtimeEnvironmentId?: string | null
  clearRuntimeEnvironmentId?: string
  dropRuntimeEnvironmentAliases?: ReadonlySet<string>
}

export function rewriteAuxiliaryEditorDecksForWslMove(
  decks: AuxiliaryEditorDecksBySlot | undefined,
  scope: AuxiliaryDeckWslPathRewriteScope
): AuxiliaryEditorDecksBySlot | null {
  const inScope = scope.inScope ?? (() => true)
  const mapWorktreeId = scope.worktreeId ?? ((id: string) => rewriteWorktreeIdPath(id, scope.path))
  const mapOwnerKey = (owner: string): string => {
    const parsed = parseWorkspaceKey(owner)
    if (parsed?.type === 'folder') {
      return owner
    }
    if (parsed?.type === 'worktree') {
      const nextId = mapWorktreeId(parsed.worktreeId)
      return nextId === parsed.worktreeId ? owner : worktreeWorkspaceKey(nextId)
    }
    return mapWorktreeId(owner)
  }
  const mapEditorId = (id: string): string => {
    if (scope.clearRuntimeEnvironmentId) {
      const parsed = parseOwnedEditorFileId(id)
      if (parsed) {
        const nextWt = mapWorktreeId(parsed.worktreeId)
        const nextRt =
          parsed.runtimeKey === scope.clearRuntimeEnvironmentId ? 'local' : parsed.runtimeKey
        const nextFp = scope.path(parsed.filePath)
        return nextWt === parsed.worktreeId &&
          nextRt === parsed.runtimeKey &&
          nextFp === parsed.filePath
          ? id
          : ownedEditorFileId(nextFp, nextWt, nextRt)
      }
      return scope.path(id)
    }
    return remapAuxiliaryDeckEditorFileId(id, mapWorktreeId, scope.path, scope.runtimeEnvironmentId)
  }
  return mapAuxiliaryEditorDecks(decks, {
    inScope,
    mapOwnerKey,
    mapWorktreeId,
    mapEditorId,
    mapTabExecutionHostId: scope.destinationHostId
      ? (hostId) =>
          scope.clearRuntimeEnvironmentId
            ? hostId === scope.destinationHostId
              ? LOCAL_EXECUTION_HOST_ID
              : hostId
            : hostId === LOCAL_EXECUTION_HOST_ID
              ? scope.destinationHostId
              : hostId
      : undefined,
    mapFile: ({ runtimeEnvironmentId, ...file }) => {
      const cleared =
        Boolean(scope.clearRuntimeEnvironmentId) &&
        runtimeEnvironmentId === scope.clearRuntimeEnvironmentId
      const dropAlias =
        cleared ||
        (scope.dropRuntimeEnvironmentAliases &&
          (!runtimeEnvironmentId || scope.dropRuntimeEnvironmentAliases.has(runtimeEnvironmentId)))
      const nextEnv =
        !cleared &&
        scope.runtimeEnvironmentId !== undefined &&
        (runtimeEnvironmentId === undefined || runtimeEnvironmentId === null) &&
        !file.externalSshTargetId
          ? scope.runtimeEnvironmentId
          : runtimeEnvironmentId
      return {
        ...file,
        filePath: scope.path(file.filePath),
        relativePath: scope.relativePath
          ? scope.relativePath(file.relativePath)
          : file.relativePath,
        worktreeId: mapWorktreeId(file.worktreeId),
        ...(!dropAlias && nextEnv !== undefined ? { runtimeEnvironmentId: nextEnv } : {})
      }
    }
  })
}

export type WslMoveUndoDeckSession = Pick<WorkspaceSessionState, 'tabsByWorktree'> &
  Partial<
    Pick<
      WorkspaceSessionState,
      | 'auxiliaryEditorDecksBySlot'
      | 'openFilesByWorktree'
      | 'unifiedTabs'
      | 'tabGroups'
      | 'lastVisitedAtByWorktreeId'
    >
  >

export function reverseAuxiliaryDecksForRelease(
  session: WslMoveUndoDeckSession,
  scope: WslMoveRewriteScope
): AuxiliaryEditorDecksBySlot | null {
  if (!session.auxiliaryEditorDecksBySlot) {
    return null
  }
  const localByHostId = new Map<string, string>()
  const rootPairs: { hostRoot: string; localRoot: string }[] = []
  const candidates = new Set([
    ...Object.keys(session.tabsByWorktree),
    ...Object.keys(session.openFilesByWorktree ?? {}),
    ...Object.keys(session.unifiedTabs ?? {}),
    ...Object.keys(session.tabGroups ?? {}),
    ...Object.keys(session.lastVisitedAtByWorktreeId ?? {})
  ])
  for (const rawKey of candidates) {
    const parsed = parseWorkspaceKey(rawKey)
    const localId = parsed?.type === 'worktree' ? parsed.worktreeId : rawKey
    if (!scope.inScope(localId)) {
      continue
    }
    const hostId = scope.worktreeId(localId)
    if (hostId !== localId && !localByHostId.has(hostId)) {
      localByHostId.set(hostId, localId)
      const localFs = splitWorktreeIdForFilesystem(localId)
      const hostFs = splitWorktreeIdForFilesystem(hostId)
      if (localFs && hostFs) {
        rootPairs.push({
          hostRoot: hostFs.worktreePath.replace(/\/+$/, ''),
          localRoot: localFs.worktreePath.replace(/[\\/]+$/, '')
        })
      }
    }
  }
  rootPairs.sort((a, b) => b.hostRoot.length - a.hostRoot.length)
  const reversePath = (value: string): string => {
    for (const { hostRoot, localRoot } of rootPairs) {
      if (value === hostRoot) {
        return localRoot
      }
      if (value.startsWith(`${hostRoot}/`)) {
        return `${localRoot}\\${value.slice(hostRoot.length + 1).replace(/\//g, '\\')}`
      }
    }
    return scope.distro && value.startsWith('/') ? toWindowsWslUncPath(value, scope.distro) : value
  }
  const reverseWorktreeId = (id: string): string =>
    localByHostId.get(id) ?? (scope.inScope(id) ? rewriteWorktreeIdPath(id, reversePath) : id)
  const parsedDest = parseExecutionHostId(scope.destinationHostId)
  return rewriteAuxiliaryEditorDecksForWslMove(session.auxiliaryEditorDecksBySlot, {
    inScope: scope.inScope,
    worktreeId: reverseWorktreeId,
    path: reversePath,
    destinationHostId: scope.destinationHostId,
    clearRuntimeEnvironmentId: parsedDest?.kind === 'runtime' ? parsedDest.environmentId : undefined
  })
}

export function projectScopedAuxiliaryEditorDecks(
  decks: AuxiliaryEditorDecksBySlot | undefined,
  scope: WslMoveProjectionScope,
  aliases: ReadonlySet<string>,
  ownerInScope: WslMoveOwnerInScope
): AuxiliaryEditorDecksBySlot | undefined {
  if (!decks) {
    return undefined
  }
  const normalizer = createWslMoveStringNormalizer({ ...scope, hostAliases: [...aliases] })
  const scoped = pruneAuxiliaryEditorDecksForOwners(decks, (owner) => !ownerInScope(owner))
  if (!scoped || Object.keys(scoped).length === 0) {
    return undefined
  }
  return (
    rewriteAuxiliaryEditorDecksForWslMove(scoped, {
      inScope: ownerInScope,
      path: normalizer,
      relativePath: (rel) => rel.replace(/\\/g, '/'),
      dropRuntimeEnvironmentAliases: aliases
    }) ?? scoped
  )
}
