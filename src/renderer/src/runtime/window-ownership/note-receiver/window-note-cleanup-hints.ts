import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import {
  isRuntimeHostContactRevoked,
  lastVerifiedRuntimeStatus
} from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../shared/window-ownership/window-claims'
import type {
  NoteReservationItem,
  NoteSnapshot
} from '../../../../../shared/window-ownership/window-note-reservation'
import {
  getWindowOwnershipSnapshot,
  hasWindowOwnershipSnapshotHydrated,
  workspaceRefForRenderer
} from '@/lib/workspace/ownership/window-ownership-client'
import { resolveOwnerOnHost } from '@/lib/workspace/ownership/workspace-copy-owner'
import { isRemovedRuntimeEnvironmentId } from '@/store/host-catalog/removed-runtime-host-rows'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import {
  diffCommentOwnerKey,
  readOwnedDiffComments,
  selectDiffCommentView,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import type { AppState } from '@/store/types'
import {
  hasCurrentWindowShareForDisplay,
  resolveWindowDisplayForDiffCommentOwner,
  type NoteOwnerDisplay
} from '../note-source/note-source-display'
import { resolveWindowNoteOwner } from './window-note-owner'

export const MAX_PENDING_CLEANUP_HINTS = 128

export function subscribeNoteCleanupWorkspace(listener: () => void): () => void {
  return subscribeAppStoreKeys(
    [
      'worktreesByRepo',
      'detectedWorktreesByRepo',
      'repos',
      'runtimeEnvironments',
      'runtimeEnvironmentCatalogHydrated',
      'removedRuntimeEnvironmentIds',
      'restoredRuntimeHostIdByWorkspaceSessionKey',
      'runtimeStatusByEnvironmentId',
      'settings',
      'layoutByWorktree',
      'groupsByWorktree',
      'unifiedTabsByWorktree',
      'tabsByWorktree',
      'activeWorktreeId',
      'activeWorkspaceExecutionHostId',
      'workspaceSessionReady'
    ],
    listener
  )
}

export type PendingCleanupHint = {
  readonly hostId: ExecutionHostId
  readonly workspaceKey: string
  readonly expectedServer?: NoteOwnerDisplay['server']
  readonly noticeRevision?: number
}

export type PendingHintEvaluation =
  | { readonly kind: 'drop' }
  | { readonly kind: 'wait' }
  | {
      readonly kind: 'ready'
      readonly owner: DiffCommentOwner
      readonly ownerKey: string
      readonly display: NoteOwnerDisplay
    }

export function serverGenerationKey(server: NoteOwnerDisplay['server'] | undefined): string {
  return server ? `${server.pairingRevision}\0${server.runtimeId}` : 'local'
}

export function hintFromDisplay(display: NoteOwnerDisplay): PendingCleanupHint {
  const { hostId, workspaceKey, server: expectedServer } = display
  return { hostId, workspaceKey, expectedServer }
}

export function displaySignature(display: NoteOwnerDisplay): string {
  return JSON.stringify([
    display.hostId,
    display.workspaceKey,
    display.server?.pairingRevision ?? null,
    display.server?.runtimeId ?? null,
    display.server?.epoch ?? null
  ])
}

export function isCrossGenerationServer(
  expected: NoteOwnerDisplay['server'] | undefined,
  actual: NoteOwnerDisplay['server'] | undefined
): boolean {
  if (!expected) {
    return false
  }
  return (
    !actual ||
    actual.runtimeId !== expected.runtimeId ||
    actual.pairingRevision !== expected.pairingRevision
  )
}

export function upsertPendingHint(
  hints: Map<WorkspaceIdentity, PendingCleanupHint>,
  hint: PendingCleanupHint,
  max: number = MAX_PENDING_CLEANUP_HINTS
): WorkspaceIdentity | null {
  if (!parseExecutionHostId(hint.hostId) || hint.workspaceKey.length === 0) {
    return null
  }
  const key = workspaceIdentityOf(hint.hostId, hint.workspaceKey)
  const existing = hints.get(key)
  if (existing) {
    if (hint.expectedServer === undefined && hint.noticeRevision === undefined) {
      hints.delete(key)
      hints.set(key, existing)
      return key
    }
    if (
      existing.noticeRevision !== undefined &&
      hint.noticeRevision !== undefined &&
      serverGenerationKey(existing.expectedServer) === serverGenerationKey(hint.expectedServer) &&
      hint.noticeRevision < existing.noticeRevision
    ) {
      return key
    }
    hints.delete(key)
  } else if (hints.size >= max) {
    const oldest = hints.keys().next().value
    if (oldest !== undefined) {
      hints.delete(oldest)
    }
  }
  hints.set(key, hint)
  return key
}

function isRuntimeEnvRevoked(state: AppState, environmentId: string): boolean {
  return (
    isRemovedRuntimeEnvironmentId(environmentId, state.removedRuntimeEnvironmentIds) ||
    isRuntimeHostContactRevoked(state.runtimeStatusByEnvironmentId?.get(environmentId))
  )
}

export function evaluatePendingHint(
  state: AppState,
  hint: PendingCleanupHint
): PendingHintEvaluation {
  const { hostId, workspaceKey } = hint
  const host = parseExecutionHostId(hostId)
  if (!host || workspaceKey.length === 0) {
    return { kind: 'drop' }
  }
  if (host.kind === 'runtime') {
    if (isRuntimeEnvRevoked(state, host.environmentId)) {
      return { kind: 'drop' }
    }
    if (hint.expectedServer) {
      const statusEntry = state.runtimeStatusByEnvironmentId?.get(host.environmentId)
      const environment = state.runtimeEnvironments?.find((env) => env.id === host.environmentId)
      const currentRuntimeId = lastVerifiedRuntimeStatus(statusEntry)?.runtimeId
      const currentPairingRevision =
        statusEntry?.snapshot?.pairingRevision ??
        environment?.pairingRevision ??
        environment?.createdAt
      if (
        (currentRuntimeId !== undefined && currentRuntimeId !== hint.expectedServer.runtimeId) ||
        (currentPairingRevision !== undefined &&
          currentPairingRevision !== hint.expectedServer.pairingRevision)
      ) {
        return { kind: 'drop' }
      }
    }
  }
  const snapshot = getWindowOwnershipSnapshot()
  if (!hasCurrentWindowShareForDisplay(hint, snapshot)) {
    const identity = workspaceIdentityOf(hostId, workspaceKey)
    const explicitlyOwnedElsewhere = Object.hasOwn(snapshot.ownerByWorkspace, identity)
    return hasWindowOwnershipSnapshotHydrated() || explicitlyOwnedElsewhere
      ? { kind: 'drop' }
      : { kind: 'wait' }
  }
  let owner: DiffCommentOwner | null
  if (host.kind === 'runtime') {
    owner = selectDiffCommentView(state, workspaceKey, {
      runtimeEnvironmentId: host.environmentId
    }).owner
  } else {
    const match = resolveOwnerOnHost(state, workspaceKey, hostId)
    owner =
      match.kind === 'resolved'
        ? { kind: 'worktree', worktreeId: workspaceKey, authority: match.owner }
        : null
  }
  if (!owner || !readOwnedDiffComments(state, owner)) {
    return { kind: 'wait' }
  }
  const resolved = resolveWindowDisplayForDiffCommentOwner(owner)
  if (!resolved.ok) {
    return resolved.reason === 'paired_route_unavailable' ? { kind: 'wait' } : { kind: 'drop' }
  }
  if (
    isCrossGenerationServer(hint.expectedServer, resolved.display.server) ||
    (host.kind !== 'runtime' && resolved.display.server !== undefined)
  ) {
    return { kind: 'drop' }
  }
  const verified = resolveWindowNoteOwner(state, resolved.display)
  if (!verified) {
    const resolvedId = workspaceIdentityOf(resolved.display.hostId, resolved.display.workspaceKey)
    const ownedElsewhere = Object.hasOwn(snapshot.ownerByWorkspace, resolvedId)
    const lostShare =
      !hasCurrentWindowShareForDisplay(resolved.display, snapshot) &&
      (hasWindowOwnershipSnapshotHydrated() || ownedElsewhere)
    return lostShare ? { kind: 'drop' } : { kind: 'wait' }
  }
  return {
    kind: 'ready',
    owner: verified,
    ownerKey: diffCommentOwnerKey(verified),
    display: resolved.display
  }
}

export function cleanupBatch(items: readonly NoteReservationItem[]): {
  readonly notes: NoteSnapshot[]
  readonly pendingCount: number
} {
  const ids = new Set<string>()
  const notes: NoteSnapshot[] = []
  let pendingCount = 0
  for (const item of items) {
    if (item.state !== 'pending_cleanup' || !item.cleanupSnapshot) {
      continue
    }
    pendingCount += 1
    if (ids.has(item.noteId) || notes.length === 128) {
      continue
    }
    ids.add(item.noteId)
    notes.push(item.cleanupSnapshot)
  }
  return { notes, pendingCount }
}

export function isScopeHostRevoked(state: AppState, scopeKey: WorkspaceIdentity): boolean {
  const ref = workspaceRefForRenderer(scopeKey)
  const host = parseExecutionHostId(ref.hostId)
  return host?.kind === 'runtime' && isRuntimeEnvRevoked(state, host.environmentId)
}

export function resolveActiveWorkspaceCleanupHint(state: AppState): PendingCleanupHint | null {
  if (!state.workspaceSessionReady || !state.activeWorktreeId) {
    return null
  }
  const { owner } = selectDiffCommentView(state, state.activeWorktreeId, 'selection')
  const resolved = owner && resolveWindowDisplayForDiffCommentOwner(owner)
  return resolved?.ok
    ? { hostId: resolved.display.hostId, workspaceKey: resolved.display.workspaceKey }
    : null
}

export type SettledCleanupStamp = { readonly serverKey: string; readonly revision: number }

function isNoticeAtOrBefore(
  hint: PendingCleanupHint | undefined,
  serverKey: string,
  revision: number
): boolean {
  return (
    hint?.noticeRevision !== undefined &&
    serverGenerationKey(hint.expectedServer) === serverKey &&
    hint.noticeRevision <= revision
  )
}

export function isSettledCleanupNotice(
  settledByScope: ReadonlyMap<WorkspaceIdentity, SettledCleanupStamp>,
  scopeKey: WorkspaceIdentity,
  hint: PendingCleanupHint
): boolean {
  const settled = settledByScope.get(scopeKey)
  return settled !== undefined && isNoticeAtOrBefore(hint, settled.serverKey, settled.revision)
}

export function pruneQueuedNoticeAtOrBefore(
  queued: Map<WorkspaceIdentity, PendingCleanupHint>,
  scopeKey: WorkspaceIdentity,
  serverKey: string,
  revision: number
): void {
  if (isNoticeAtOrBefore(queued.get(scopeKey), serverKey, revision)) {
    queued.delete(scopeKey)
  }
}

export function collectRevokedScopeKeys(
  state: AppState,
  collections: readonly Iterable<WorkspaceIdentity>[]
): WorkspaceIdentity[] {
  const scopes = new Set(collections.flatMap((collection) => [...collection]))
  return [...scopes].filter((scopeKey) => isScopeHostRevoked(state, scopeKey))
}
