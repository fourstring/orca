import type { AppState } from '../../types'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import type { DiffCommentDeliverySnapshot } from '../../../../../shared/file-review/diff-comment-mutation'
import type { StoreObserverHost } from '../../store-observer-installers'
import { findCopyRows } from './worktree-diff-comments-selector'
import { diffCommentOwnerKey, findOwnedFolder, type DiffCommentOwner } from './diff-comment-owner'
import { readDiffCommentsFromHost, type DiffCommentHostGuard } from './diff-comment-host-write'
import {
  appendUncertainSnapshots,
  buildRecoveredDiffCommentsBase,
  mergeUnpersistedOrigins,
  pruneUncertainSnapshots,
  removeConfirmedSnapshots,
  retainUnpersistedOrigins,
  selectProtectedEditIds
} from './diff-comment-recovery-base'
import { getRepoIdFromWorktreeId } from '../../../../../shared/worktree/id'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '../../workspaces/catalog/workspace-record-fields'

type TrackedSnapshotEntry = {
  owner: DiffCommentOwner
  snapshots: Map<string, DiffCommentDeliverySnapshot[]>
  guard?: DiffCommentHostGuard
}

// Why: a failed write may still have landed, so until a write succeeds this copy can't name what the host holds.
// The ids are every note this copy listed or tried to write since: only those are its to change on the host.
const ownNoteIdsAfterFailure = new Map<string, { owner: DiffCommentOwner; ids: Set<string> }>()
const uncertainCleanups = new Map<string, TrackedSnapshotEntry>()
const unpersistedEdits = new Map<string, TrackedSnapshotEntry>()
// Why: a worktree row update need only look at the repos that hold tracked copies.
const trackedKeysByRepo = new Map<string, Set<string>>()

function hasTrackedState(): boolean {
  return ownNoteIdsAfterFailure.size > 0 || uncertainCleanups.size > 0 || unpersistedEdits.size > 0
}

function trackKey(key: string, owner: DiffCommentOwner): void {
  if (owner.kind === 'worktree') {
    const repoId = getRepoIdFromWorktreeId(owner.worktreeId)
    trackedKeysByRepo.set(repoId, (trackedKeysByRepo.get(repoId) ?? new Set()).add(key))
  }
}

function ownerOfTrackedKey(key: string): DiffCommentOwner | undefined {
  return (
    ownNoteIdsAfterFailure.get(key)?.owner ??
    uncertainCleanups.get(key)?.owner ??
    unpersistedEdits.get(key)?.owner
  )
}

function allTrackedKeys(): Set<string> {
  return new Set([
    ...ownNoteIdsAfterFailure.keys(),
    ...uncertainCleanups.keys(),
    ...unpersistedEdits.keys()
  ])
}

function dropRepoKey(key: string, owner: DiffCommentOwner | undefined): void {
  if (owner?.kind === 'worktree') {
    const repoId = getRepoIdFromWorktreeId(owner.worktreeId)
    const keys = trackedKeysByRepo.get(repoId)
    keys?.delete(key)
    if (keys?.size === 0) {
      trackedKeysByRepo.delete(repoId)
    }
  }
}

function untrack(key: string): void {
  const owner = ownerOfTrackedKey(key)
  ownNoteIdsAfterFailure.delete(key)
  uncertainCleanups.delete(key)
  unpersistedEdits.delete(key)
  dropRepoKey(key, owner)
}

function untrackIfEmpty(key: string, owner: DiffCommentOwner | undefined): void {
  const active =
    ownNoteIdsAfterFailure.has(key) || uncertainCleanups.has(key) || unpersistedEdits.has(key)
  if (owner && !active) {
    dropRepoKey(key, owner)
  }
}

const lengthOf = (rows: readonly unknown[] | undefined): number => rows?.length ?? 0

function hasOwnedCopy(state: AppState, owner: DiffCommentOwner): boolean {
  return owner.kind === 'folder'
    ? findOwnedFolder(state, owner) !== null
    : findCopyRows(state, owner.worktreeId, owner.authority).length > 0
}

function ensureOwnedCopy(state: AppState, floorKey: string, owner: DiffCommentOwner): boolean {
  sweepDiffCommentFailureOwners(state)
  if (!hasOwnedCopy(state, owner)) {
    untrack(floorKey)
    return false
  }
  return true
}

function getOrCreateSnapshotEntry(
  map: Map<string, TrackedSnapshotEntry>,
  floorKey: string,
  owner: DiffCommentOwner,
  guard: DiffCommentHostGuard | undefined
): TrackedSnapshotEntry {
  const entry = map.get(floorKey) ?? {
    owner,
    snapshots: new Map<string, DiffCommentDeliverySnapshot[]>()
  }
  entry.owner = owner
  if (guard) {
    entry.guard = guard
  }
  map.set(floorKey, entry)
  return entry
}

export type ResolvedDiffCommentsBase = {
  readonly base: DiffComment[]
  readonly guard?: DiffCommentHostGuard
  readonly readAuthoritative: boolean
  readonly deferredUnpersistedIds?: ReadonlySet<string>
}

export function resolveDiffCommentsBaseAfterFailure(args: {
  floorKey: string
  owner: DiffCommentOwner
  floor: DiffComment[]
  requested: DiffComment[]
  touchedIds?: ReadonlySet<string>
  normalize: (comment: DiffComment) => DiffComment
}): ResolvedDiffCommentsBase | Promise<ResolvedDiffCommentsBase> {
  const { floorKey, owner, floor, requested, touchedIds, normalize } = args
  const own = ownNoteIdsAfterFailure.get(floorKey)?.ids
  const cleanup = uncertainCleanups.get(floorKey)
  const unpersisted = unpersistedEdits.get(floorKey)
  if (!own && !cleanup && !unpersisted) {
    return { base: floor, readAuthoritative: false }
  }
  const guard = cleanup?.guard ?? unpersisted?.guard
  if (guard && !guard.isCurrent()) {
    return Promise.reject(new Error('The workspace copy changed during review note delivery.'))
  }
  return readDiffCommentsFromHost(owner, guard).then((held) => {
    if (guard && !guard.isCurrent()) {
      throw new Error('The workspace copy changed during review note delivery.')
    }
    const { base, conflictedTouchedIds, deferredUnpersistedIds } = buildRecoveredDiffCommentsBase({
      floor,
      requested,
      held: held.map(normalize),
      touchedIds,
      ownIds: own,
      uncertainSnapshots: cleanup?.snapshots,
      unpersistedOrigins: unpersisted?.snapshots
    })
    if (conflictedTouchedIds.size > 0) {
      throw new Error('Review note changed on the workspace host; local edit was kept unsaved.')
    }
    return { base, guard, readAuthoritative: true, deferredUnpersistedIds }
  })
}

export function collectProtectedEditIds(
  floorKey: string,
  requested: readonly DiffComment[]
): Set<string> {
  return selectProtectedEditIds(
    requested,
    uncertainCleanups.get(floorKey)?.snapshots,
    unpersistedEdits.get(floorKey)?.snapshots
  )
}

export function recordUncertainDiffCommentCleanup(args: {
  state: AppState
  owner: DiffCommentOwner
  snapshots: readonly DiffCommentDeliverySnapshot[]
  guard?: DiffCommentHostGuard
}): void {
  const { state, owner, snapshots, guard } = args
  const floorKey = diffCommentOwnerKey(owner)
  if (!ensureOwnedCopy(state, floorKey, owner)) {
    return
  }
  const entry = getOrCreateSnapshotEntry(uncertainCleanups, floorKey, owner, guard)
  appendUncertainSnapshots(entry.snapshots, snapshots)
  trackKey(floorKey, owner)
}

export function clearConfirmedDiffCommentCleanup(
  owner: DiffCommentOwner,
  snapshots: readonly DiffCommentDeliverySnapshot[]
): void {
  const floorKey = diffCommentOwnerKey(owner)
  const entry = uncertainCleanups.get(floorKey)
  if (!entry) {
    return
  }
  if (removeConfirmedSnapshots(entry.snapshots, snapshots)) {
    uncertainCleanups.delete(floorKey)
    untrackIfEmpty(floorKey, owner)
  }
}

export function hasUnpersistedDiffCommentEdit(owner: DiffCommentOwner, commentId: string): boolean {
  return unpersistedEdits.get(diffCommentOwnerKey(owner))?.snapshots.has(commentId) ?? false
}

export function recordUnpersistedDiffCommentEdits(
  state: AppState,
  floorKey: string,
  owner: DiffCommentOwner,
  ids: ReadonlySet<string>
): void {
  if (!ensureOwnedCopy(state, floorKey, owner) || ids.size === 0) {
    return
  }
  const cleanup = uncertainCleanups.get(floorKey)
  const entry = getOrCreateSnapshotEntry(unpersistedEdits, floorKey, owner, cleanup?.guard)
  mergeUnpersistedOrigins(entry.snapshots, ids, cleanup?.snapshots)
  trackKey(floorKey, owner)
}

export function clearDiffCommentFailureOwner(
  floorKey: string,
  persisted?: readonly DiffComment[],
  retainUnpersistedIds?: ReadonlySet<string>
): void {
  const owner = ownerOfTrackedKey(floorKey)
  ownNoteIdsAfterFailure.delete(floorKey)
  const unpersisted = unpersistedEdits.get(floorKey)
  if (unpersisted && retainUnpersistedOrigins(unpersisted.snapshots, retainUnpersistedIds)) {
    unpersistedEdits.delete(floorKey)
  }
  const cleanup = uncertainCleanups.get(floorKey)
  if (cleanup && (!persisted || pruneUncertainSnapshots(cleanup.snapshots, persisted))) {
    uncertainCleanups.delete(floorKey)
  }
  untrackIfEmpty(floorKey, owner)
}

export function recordDiffCommentFailureOwner(args: {
  state: AppState
  floorKey: string
  owner: DiffCommentOwner
  writeAttempted: boolean
  floor: readonly DiffComment[]
  sent: readonly DiffComment[]
}): void {
  const { state, floorKey, owner, writeAttempted, floor, sent } = args
  // Drop entries for copies that have left the store (e.g. host catalog sync without explicit remove).
  if (!ensureOwnedCopy(state, floorKey, owner)) {
    return
  }
  // Why: nothing left this copy (e.g. the recovery read failed), so the host can hold no new note of it; earlier debt stays.
  if (!writeAttempted) {
    return
  }
  const own = ownNoteIdsAfterFailure.get(floorKey)?.ids ?? new Set<string>()
  for (const note of [...floor, ...sent]) {
    own.add(note.id)
  }
  ownNoteIdsAfterFailure.set(floorKey, { owner, ids: own })
  trackKey(floorKey, owner)
}

/** Retires tracking for exactly the copies no longer in the store; a same-id copy on another host keeps its own. */
function sweepDiffCommentFailureOwners(
  state: AppState,
  keys: Iterable<string> = allTrackedKeys()
): void {
  for (const key of keys) {
    const owner = ownerOfTrackedKey(key)
    if (owner && !hasOwnedCopy(state, owner)) {
      untrack(key)
    }
  }
}

/** Every path that drops a copy shortens a catalog list or removes a host, so one listener retires its tracking. */
export function installDiffCommentFailureOwnerRetirement(store: StoreObserverHost): void {
  store.subscribe((state, previous) => {
    if (!hasTrackedState()) {
      return
    }
    // Why lengths: metadata, unread and activity writes replace catalog arrays without removing a row; they cost nothing.
    const hostsLeft =
      lengthOf(state.runtimeEnvironments) < lengthOf(previous.runtimeEnvironments) ||
      state.removedRuntimeEnvironmentIds !== previous.removedRuntimeEnvironmentIds ||
      lengthOf(state.repos) < lengthOf(previous.repos)
    if (
      hostsLeft ||
      lengthOf(selectFolderWorkspaces(state)) < lengthOf(selectFolderWorkspaces(previous)) ||
      lengthOf(state.projectGroups) < lengthOf(previous.projectGroups)
    ) {
      sweepDiffCommentFailureOwners(state)
      return
    }
    const rowsByRepo = selectWorktreesByRepo(state)
    const rowsByRepoBefore = selectWorktreesByRepo(previous)
    if (rowsByRepo === rowsByRepoBefore) {
      return
    }
    for (const [repoId, keys] of trackedKeysByRepo) {
      if (lengthOf(rowsByRepo?.[repoId]) < lengthOf(rowsByRepoBefore?.[repoId])) {
        sweepDiffCommentFailureOwners(state, keys)
      }
    }
  })
}

/** Retires failed-write note tracking for removed worktrees and folder workspaces. */
export function forgetDiffCommentFailureOwners(worktreeIds: Iterable<string>): void {
  const removed = worktreeIds instanceof Set ? worktreeIds : new Set(worktreeIds)
  if (removed.size === 0 || !hasTrackedState()) {
    return
  }
  for (const key of allTrackedKeys()) {
    const owner = ownerOfTrackedKey(key)
    if (owner && removed.has(owner.worktreeId)) {
      untrack(key)
    }
  }
}
