import type { StateCreator } from 'zustand'
import type { AppState } from '../../types'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import type { Worktree } from '../../../../../shared/worktree/types'
import { getRepoIdFromWorktreeId } from '../../../../../shared/worktree/id'
import { findCopyRows } from './worktree-diff-comments-selector'
import {
  diffCommentOwnerKey,
  findOwnedFolder,
  readOwnedDiffComments,
  type DiffCommentOwner
} from './diff-comment-owner'
import type { getExecutionHostIdForFolderWorkspace } from '@/lib/workspace/ownership/folder-workspace-runtime-owner'
import { writeDiffCommentsToHost } from './diff-comment-host-write'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import { replaceRecordEntries } from '@/store/record-transitions/keyed-record-transitions'
import { latestReconciled, recordReconciledSwap } from './diff-comment-reconciled-arrays'
import {
  clearDiffCommentFailureOwner,
  collectProtectedEditIds,
  recordDiffCommentFailureOwner,
  recordUnpersistedDiffCommentEdits,
  resolveDiffCommentsBaseAfterFailure
} from './diff-comment-failure-owners'
import {
  diffTouchedCommentIds,
  mergeProtectedEditsIntoRollbackFloor,
  normalizeDiffComment,
  readPersistedStateList
} from './diff-comment-recovery-base'

export { normalizeDiffComment }

// Why: IPC writes aren't ordered, so serialize per worktree to stop an older snapshot from overwriting a newer one on disk.
const persistQueueByWorktree = new Map<string, Promise<void>>()

// Why: twins share a queue (one id), but each keeps its own rollback floor and mutation chain.
const floorKeysByQueue = new Map<string, Set<string>>()

// Why: rollback must converge to what actually reached disk; in a burst of failed writes each mutation's own predecessor is stale.
const lastPersistedByQueue = new Map<string, DiffComment[] | undefined>()

// Why: the floor is only valid across an unbroken mutation chain; this is how an out-of-band replacement mid-burst is detected.
const lastMutationNextByQueue = new Map<string, DiffComment[]>()

// Why: bumped on every re-seed, so an in-flight write can tell whether the floor it captured is still the current one.
const floorSeedEpochByQueue = new Map<string, number>()

/** One change to one copy's notes; the owner alone says which rows it reads, writes and rolls back. */
export type DiffCommentMutation = {
  owner: DiffCommentOwner
  previous: DiffComment[] | undefined
  next: DiffComment[]
}

function folderExecutionHostIdOf(
  owner: DiffCommentOwner
): ReturnType<typeof getExecutionHostIdForFolderWorkspace> | undefined {
  return owner.kind === 'folder' ? owner.executionHostId : undefined
}

// Why: one key for the queue and both bookkeeping maps, so they can never drift apart.
function persistQueueKey(
  worktreeId: string,
  folderExecutionHostId?: ReturnType<typeof getExecutionHostIdForFolderWorkspace>
): string {
  return folderExecutionHostId ? `${folderExecutionHostId}\0${worktreeId}` : worktreeId
}

function enqueueDiffCommentWrite(queueKey: string, run: () => Promise<void>): Promise<void> {
  const prior = persistQueueByWorktree.get(queueKey) ?? Promise.resolve()
  const next = prior.then(run, run)
  persistQueueByWorktree.set(queueKey, next)
  const cleanup = (): void => {
    if (persistQueueByWorktree.get(queueKey) === next) {
      persistQueueByWorktree.delete(queueKey)
      for (const key of floorKeysByQueue.get(queueKey) ?? []) {
        lastPersistedByQueue.delete(key)
        lastMutationNextByQueue.delete(key)
        floorSeedEpochByQueue.delete(key)
      }
      floorKeysByQueue.delete(queueKey)
    }
  }
  next.then(cleanup, cleanup)
  return next
}

export function enqueueDiffCommentHostWrite(
  owner: DiffCommentOwner,
  run: () => Promise<void>
): Promise<void> {
  return enqueueDiffCommentWrite(
    persistQueueKey(owner.worktreeId, folderExecutionHostIdOf(owner)),
    run
  )
}

export function reconcileDiffCommentQueueFloor(
  set: Parameters<StateCreator<AppState>>[0],
  owner: DiffCommentOwner,
  reconcile: (notes: DiffComment[]) => DiffComment[] | null
): void {
  // A queued optimistic write must diff against the same receipt result as the visible list.
  const floorKey = diffCommentOwnerKey(owner)
  const floor = lastPersistedByQueue.get(floorKey)
  if (floor) {
    lastPersistedByQueue.set(floorKey, reconcile(floor) ?? floor)
  }
  const mutation = mutateDiffComments(set, owner, reconcile)
  if (mutation?.previous) {
    recordReconciledSwap(mutation.previous, mutation.next)
  }
  if (mutation && lastMutationNextByQueue.get(floorKey) === mutation.previous) {
    lastMutationNextByQueue.set(floorKey, mutation.next)
  }
}

// Why: chain each write onto the prior promise so writes land in call order; both then handlers keep the chain alive past a failure.
// Why: queued work reads the latest list at dequeue time, and the returned promise settles for THIS write.
// Why: this promise rejects only after this write's rollback has been applied — callers must not roll back themselves.
export function enqueueDiffCommentPersist(
  set: Parameters<StateCreator<AppState>>[0],
  worktreeId: string,
  get: () => AppState,
  mutation: DiffCommentMutation
): Promise<void> {
  const folderExecutionHostId = folderExecutionHostIdOf(mutation.owner)
  const queueKey = persistQueueKey(worktreeId, folderExecutionHostId)
  // Copies sharing an id share one queue; each keeps its own floor, so a floor never restores another copy.
  const floorKey = diffCommentOwnerKey(mutation.owner)
  floorKeysByQueue.set(queueKey, (floorKeysByQueue.get(queueKey) ?? new Set()).add(floorKey))
  // Why: an idle queue means disk still holds the pre-mutation list, so that list is this burst's rollback floor.
  // If previous differs from last mutation’s next, hydration/refresh/push broke the chain; reseed floor before enqueue makes has true.
  const chainBroken = lastMutationNextByQueue.get(floorKey) !== mutation.previous
  if (
    !persistQueueByWorktree.has(queueKey) ||
    !lastMutationNextByQueue.has(floorKey) ||
    chainBroken
  ) {
    lastPersistedByQueue.set(floorKey, mutation.previous)
    floorSeedEpochByQueue.set(floorKey, (floorSeedEpochByQueue.get(floorKey) ?? 0) + 1)
  }
  lastMutationNextByQueue.set(floorKey, mutation.next)
  const run = async (): Promise<void> => {
    // Capture epoch at dequeue with coalesced stateList; enqueue-time epochs would reject floors spanning chain breaks.
    const seedEpoch = floorSeedEpochByQueue.get(floorKey)
    // Retain state-side array rather than disk-normalized clone so rollback preserves getDiffComments identity.
    let stateList: DiffComment[] | undefined
    const floor = (
      (lastPersistedByQueue.has(floorKey)
        ? lastPersistedByQueue.get(floorKey)
        : mutation.previous) ?? []
    ).map(normalizeDiffComment)
    let sent: DiffComment[] = []
    let writeAttempted = false
    let protectedEditIds: ReadonlySet<string> = new Set()
    let deferredUnpersistedIds: ReadonlySet<string> | undefined
    const touchedIds = diffTouchedCommentIds(mutation.previous, mutation.next)
    try {
      const current = readPersistedStateList(get(), worktreeId, mutation.owner)
      if (!current.valid) {
        return
      }
      stateList = current.list
      const requested = (stateList ?? []).map(normalizeDiffComment)
      sent = requested
      protectedEditIds = collectProtectedEditIds(floorKey, requested)
      const resolved = resolveDiffCommentsBaseAfterFailure({
        floorKey,
        owner: mutation.owner,
        floor,
        requested,
        touchedIds,
        normalize: normalizeDiffComment
      })
      const baseResolution = resolved instanceof Promise ? await resolved : resolved
      const { base: diffCommentsBase, guard, readAuthoritative } = baseResolution
      deferredUnpersistedIds = baseResolution.deferredUnpersistedIds
      if (
        (readAuthoritative && !readOwnedDiffComments(get(), mutation.owner)) ||
        guard?.isCurrent() === false
      ) {
        throw new Error('The workspace copy changed during review note delivery.')
      }
      writeAttempted = true
      const saved = await writeDiffCommentsToHost(
        mutation.owner,
        { diffComments: requested, diffCommentsBase },
        guard
      )
      if (guard && (!saved || !guard.isCurrent())) {
        throw new Error('The workspace host did not return its review notes.')
      }
    } catch (err) {
      const rollbackFloor = lastPersistedByQueue.has(floorKey)
        ? lastPersistedByQueue.get(floorKey)
        : mutation.previous
      if (protectedEditIds.size > 0) {
        recordUnpersistedDiffCommentEdits(get(), floorKey, mutation.owner, protectedEditIds)
      }
      const targetFloor = mergeProtectedEditsIntoRollbackFloor(
        rollbackFloor,
        mutation.next,
        protectedEditIds
      )
      if (targetFloor !== mutation.next) {
        rollback(set, worktreeId, targetFloor, mutation)
      }
      recordDiffCommentFailureOwner({
        state: get(),
        floorKey,
        owner: mutation.owner,
        writeAttempted,
        floor,
        sent
      })
      throw err
    }
    clearDiffCommentFailureOwner(floorKey, sent, deferredUnpersistedIds)
    // Out-of-band replacement during await reseeded floor; never restore the older captured list as floor.
    if (floorSeedEpochByQueue.get(floorKey) === seedEpoch) {
      lastPersistedByQueue.set(floorKey, stateList)
    }
  }
  return enqueueDiffCommentWrite(queueKey, run)
}

// Why: derive the next list inside the `set` updater so concurrent writes can't clobber each other via a stale closure.
export function mutateDiffComments(
  set: Parameters<StateCreator<AppState>>[0],
  owner: DiffCommentOwner,
  mutate: (existing: DiffComment[]) => DiffComment[] | null
): DiffCommentMutation | null {
  const worktreeId = owner.worktreeId
  const repoId = getRepoIdFromWorktreeId(worktreeId)
  let previous: DiffComment[] | undefined
  let next: DiffComment[] | null = null
  set((s) => {
    const scope = parseWorkspaceKey(worktreeId)
    if (scope?.type === 'folder') {
      if (owner.kind !== 'folder') {
        return s
      }
      const target = findOwnedFolder(s, owner)
      if (!target) {
        return s
      }
      previous = target.diffComments
      const computed = mutate(previous ?? [])
      if (computed === null) {
        return s
      }
      next = computed
      return {
        folderWorkspaces: s.folderWorkspaces.map((workspace) =>
          workspace === target ? { ...workspace, diffComments: computed } : workspace
        )
      }
    }
    if (owner.kind !== 'worktree') {
      return s
    }
    const repoList = s.worktreesByRepo[repoId]
    const rows = findCopyRows(s, worktreeId, owner.authority)
    if (!repoList || rows.length === 0) {
      return s
    }
    previous = rows.at(-1)?.diffComments
    const computed = mutate(previous ?? [])
    if (computed === null) {
      return s
    }
    next = computed
    const nextList: Worktree[] = repoList.map((w) =>
      rows.includes(w) ? { ...w, diffComments: computed } : w
    )
    return { worktreesByRepo: replaceRecordEntries(s.worktreesByRepo, [[repoId, nextList]]) }
  })
  if (next === null) {
    return null
  }
  return { owner, previous, next }
}

// Why: on IPC-write failure, roll back optimistic state so the renderer matches disk (identity-guarded below).
function rollback(
  set: Parameters<StateCreator<AppState>>[0],
  worktreeId: string,
  previous: DiffComment[] | undefined,
  { next, owner }: DiffCommentMutation
): void {
  const expectedCurrent = latestReconciled(next)
  const repoId = getRepoIdFromWorktreeId(worktreeId)
  set((s) => {
    const scope = parseWorkspaceKey(worktreeId)
    if (scope?.type === 'folder') {
      if (owner.kind !== 'folder') {
        return s
      }
      const target = findOwnedFolder(s, owner)
      if (!target || target.diffComments !== expectedCurrent) {
        return s
      }
      return {
        folderWorkspaces: s.folderWorkspaces.map((workspace) =>
          workspace === target ? { ...workspace, diffComments: previous } : workspace
        )
      }
    }
    const repoList = s.worktreesByRepo[repoId]
    if (!repoList) {
      return s
    }
    // Rollback only rows still holding this mutation’s array; later mutations and untouched twins must survive.
    const targets =
      owner.kind === 'worktree'
        ? findCopyRows(s, worktreeId, owner.authority).filter(
            (w) => w.diffComments === expectedCurrent
          )
        : []
    // Removed worktrees return before remapping to avoid pointless identity churn/notifications.
    if (targets.length === 0) {
      return s
    }
    const nextList: Worktree[] = repoList.map((w) =>
      targets.includes(w) ? { ...w, diffComments: previous } : w
    )
    return { worktreesByRepo: replaceRecordEntries(s.worktreesByRepo, [[repoId, nextList]]) }
  })
}
