import type { StateCreator } from 'zustand'
import type { AppState } from '../../types'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import {
  createDeliveredDiffCommentMatcher,
  matchesDeliveredDiffComment,
  type DiffCommentDeliverySnapshot
} from '../../../../../shared/file-review/diff-comment-mutation'
import { readOwnedDiffComments, type DiffCommentOwner } from './diff-comment-owner'
import {
  readDiffCommentsFromHost,
  writeDiffCommentsToHost,
  type DiffCommentHostGuard
} from './diff-comment-host-write'
import {
  clearConfirmedDiffCommentCleanup,
  recordUncertainDiffCommentCleanup
} from './diff-comment-failure-owners'
import {
  enqueueDiffCommentHostWrite,
  reconcileDiffCommentQueueFloor
} from './diff-comment-persistence'

/** The host answered without removing a delivered note it still holds unchanged. */
export class DeliveredCleanupNotAppliedError extends Error {
  constructor() {
    super('The workspace host kept the delivered review notes; it may not support removing them.')
  }
}

export async function verifyUnsentDiffComments(
  owner: DiffCommentOwner,
  snapshots: readonly DiffCommentDeliverySnapshot[],
  guard: DiffCommentHostGuard
): Promise<boolean> {
  const pending = new Map(snapshots.map((note) => [note.id, note]))
  if (pending.size === 0 || pending.size !== snapshots.length) {
    return false
  }
  let verified = false
  await enqueueDiffCommentHostWrite(owner, async () => {
    const saved = await readDiffCommentsFromHost(owner, guard)
    const matched = new Set<string>()
    for (const note of saved) {
      const expected = pending.get(note.id)
      if (!expected) {
        continue
      }
      if (
        matched.has(note.id) ||
        note.sentAt != null ||
        !matchesDeliveredDiffComment(note, expected)
      ) {
        return
      }
      matched.add(note.id)
    }
    verified = matched.size === pending.size
  })
  return verified && guard.isCurrent()
}

export function enqueueDeliveredDiffCommentCleanup(
  set: Parameters<StateCreator<AppState>>[0],
  get: () => AppState,
  owner: DiffCommentOwner,
  snapshots: readonly DiffCommentDeliverySnapshot[],
  guard?: DiffCommentHostGuard
): Promise<void> {
  return enqueueDiffCommentHostWrite(owner, async () => {
    if (!readOwnedDiffComments(get(), owner)) {
      throw new Error('The workspace copy is gone; review notes were not saved.')
    }
    if (guard && !guard.isCurrent()) {
      throw new Error('The workspace copy changed during review note delivery.')
    }
    // Send only the conditional command so older hosts cannot mistake it for a list replacement.
    let saved: DiffComment[] | undefined
    let writeAttempted = false
    try {
      writeAttempted = true
      saved = await writeDiffCommentsToHost(
        owner,
        { deliveredDiffCommentSnapshots: snapshots },
        guard
      )
      if (!saved || (guard && !guard.isCurrent())) {
        throw new Error('The workspace host did not return its review notes.')
      }
      // Why: a host that processed the command never answers with an unchanged delivered note; one that
      // dropped the unknown field (older host, stripped transport) answers with it, which is not success.
      if (saved.some(createDeliveredDiffCommentMatcher(snapshots))) {
        throw new DeliveredCleanupNotAppliedError()
      }
    } catch (err) {
      if (writeAttempted && !(err instanceof DeliveredCleanupNotAppliedError)) {
        recordUncertainDiffCommentCleanup({ state: get(), owner, snapshots, guard })
      }
      throw err
    }
    clearConfirmedDiffCommentCleanup(owner, snapshots)
    const expected = new Map(snapshots.map((note) => [note.id, note]))
    const authoritative = new Map(saved.map((note) => [note.id, note]))
    const reconcile = (notes: DiffComment[]): DiffComment[] | null => {
      let changed = false
      const next = notes.flatMap((note) => {
        const snapshot = expected.get(note.id)
        if (!snapshot || !matchesDeliveredDiffComment(note, snapshot)) {
          return [note]
        }
        changed = true
        const current = authoritative.get(note.id)
        return current ? [current] : []
      })
      return changed ? next : null
    }
    reconcileDiffCommentQueueFloor(set, owner, reconcile)
  })
}
