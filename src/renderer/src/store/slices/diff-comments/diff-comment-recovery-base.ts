import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import {
  matchesDeliveredDiffComment,
  type DiffCommentDeliverySnapshot
} from '../../../../../shared/file-review/diff-comment-mutation'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import type { AppState } from '../../types'
import { findOwnedFolder, type DiffCommentOwner } from './diff-comment-owner'
import { findCopyRows } from './worktree-diff-comments-selector'

export function readPersistedStateList(
  state: AppState,
  worktreeId: string,
  owner: DiffCommentOwner
): { readonly valid: boolean; readonly list: DiffComment[] | undefined } {
  const scope = parseWorkspaceKey(worktreeId)
  if (scope?.type === 'folder' && owner.kind === 'folder') {
    const folderWorkspace = findOwnedFolder(state, owner)
    if (!folderWorkspace) {
      throw new Error('The workspace copy is gone; review notes were not saved.')
    }
    return { valid: true, list: folderWorkspace.diffComments }
  }
  if (owner.kind === 'worktree') {
    const rows = findCopyRows(state, worktreeId, owner.authority)
    if (rows.length === 0) {
      throw new Error('The workspace copy is gone; review notes were not saved.')
    }
    return { valid: true, list: rows.at(-1)?.diffComments }
  }
  return { valid: false, list: undefined }
}

export function normalizeDiffComment(comment: DiffComment): DiffComment {
  const rawSource = (comment as { source?: unknown }).source
  const source = rawSource === 'markdown' || rawSource === 'diff' ? rawSource : undefined
  const rawStartLine = (comment as { startLine?: unknown }).startLine
  const startLine =
    Number.isInteger(rawStartLine) &&
    typeof rawStartLine === 'number' &&
    rawStartLine >= 1 &&
    rawStartLine <= comment.lineNumber
      ? rawStartLine
      : undefined
  const rawSelectedText = (comment as { selectedText?: unknown }).selectedText
  const selectedText =
    typeof rawSelectedText === 'string' && rawSelectedText.trim().length > 0
      ? rawSelectedText.trim()
      : undefined
  const rawSentAt = (comment as { sentAt?: unknown }).sentAt
  const sentAt =
    typeof rawSentAt === 'number' && Number.isFinite(rawSentAt) && rawSentAt > 0
      ? rawSentAt
      : undefined

  return {
    ...comment,
    source,
    selectedText,
    startLine,
    sentAt
  }
}

export type RecoveredDiffCommentsBaseResult = {
  readonly base: DiffComment[]
  readonly conflictedTouchedIds: Set<string>
  readonly deferredUnpersistedIds: Set<string>
}

export function diffTouchedCommentIds(
  previous: readonly DiffComment[] | undefined,
  next: readonly DiffComment[]
): Set<string> {
  const prevById = new Map((previous ?? []).map((note) => [note.id, note]))
  const nextById = new Map(next.map((note) => [note.id, note]))
  const touched = new Set<string>()
  for (const [id, note] of nextById) {
    if (prevById.get(id) !== note) {
      touched.add(id)
    }
  }
  for (const id of prevById.keys()) {
    if (!nextById.has(id)) {
      touched.add(id)
    }
  }
  return touched
}

function sameSerializedComment(left: DiffComment, right: DiffComment | undefined): boolean {
  return right !== undefined && JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Derive `diffCommentsBase` from the authoritative host list after an uncertain write or cleanup.
 * Protects local unsent edits when the host already removed V1 while never overwriting a peer's
 * newer host version with an old local snapshot.
 */
export function buildRecoveredDiffCommentsBase(args: {
  floor: readonly DiffComment[]
  requested: readonly DiffComment[]
  held: readonly DiffComment[]
  touchedIds?: ReadonlySet<string>
  ownIds?: ReadonlySet<string>
  uncertainSnapshots?: ReadonlyMap<string, readonly DiffCommentDeliverySnapshot[]>
  unpersistedOrigins?: ReadonlyMap<string, readonly DiffCommentDeliverySnapshot[]>
}): RecoveredDiffCommentsBaseResult {
  const { floor, requested, held, touchedIds, ownIds } = args
  const { uncertainSnapshots, unpersistedOrigins } = args
  const floorById = new Map(floor.map((note) => [note.id, note]))
  const requestedById = new Map(requested.map((note) => [note.id, note]))
  const heldById = new Map(held.map((note) => [note.id, note]))
  const ids = new Set<string>([...floorById.keys(), ...requestedById.keys(), ...heldById.keys()])
  const base: DiffComment[] = []
  const conflictedTouchedIds = new Set<string>()
  const deferredUnpersistedIds = new Set<string>()
  for (const id of ids) {
    const before = floorById.get(id)
    const after = requestedById.get(id)
    const current = heldById.get(id)
    if (!before && !after) {
      continue
    }
    const unpersisted = unpersistedOrigins?.has(id) ?? false
    if (unpersisted && current) {
      const origins = unpersistedOrigins?.get(id) ?? uncertainSnapshots?.get(id)
      const matchesOrigin = origins?.some((snap) => matchesDeliveredDiffComment(current, snap))
      if (
        !matchesOrigin &&
        !sameSerializedComment(current, after) &&
        !sameSerializedComment(current, before)
      ) {
        if (touchedIds?.has(id)) {
          conflictedTouchedIds.add(id)
        } else {
          deferredUnpersistedIds.add(id)
          if (after) {
            base.push(after)
          }
        }
        continue
      }
    }
    if (before && after) {
      if (!unpersisted && sameSerializedComment(before, after)) {
        // Unchanged locally: matching base and requested keeps peer edits and deletions intact.
        base.push(after)
        continue
      }
      const snaps = uncertainSnapshots?.get(id)
      const matchesUncertain = (note: DiffComment): boolean =>
        Boolean(snaps?.some((snap) => matchesDeliveredDiffComment(note, snap)))
      if (!unpersisted && matchesUncertain(after) && matchesDeliveredDiffComment(before, after)) {
        // Only stamping sentAt on an uncertain delivered revision: never overwrite a peer's newer edit.
        base.push(current && matchesUncertain(current) ? current : after)
        continue
      }
      if (current) {
        base.push(current)
      }
      continue
    }
    if (!before && after) {
      if (current && (ownIds?.has(id) || unpersisted)) {
        base.push(current)
      }
      continue
    }
    if (current) {
      base.push(current)
    }
  }
  return { base, conflictedTouchedIds, deferredUnpersistedIds }
}

/** Keeps protected user edits in store when recovery fails, while still rolling back unrelated entries. */
export function mergeProtectedEditsIntoRollbackFloor(
  rollbackFloor: DiffComment[] | undefined,
  currentMutationNext: DiffComment[],
  protectedIds: ReadonlySet<string>
): DiffComment[] | undefined {
  if (protectedIds.size === 0) {
    return rollbackFloor
  }
  const preservedById = new Map(
    currentMutationNext.filter((note) => protectedIds.has(note.id)).map((note) => [note.id, note])
  )
  if (preservedById.size === 0) {
    return rollbackFloor
  }
  const seen = new Set<string>()
  const merged = (rollbackFloor ?? []).map((note) => {
    const preserved = preservedById.get(note.id)
    if (!preserved) {
      return note
    }
    seen.add(note.id)
    return preserved
  })
  for (const note of currentMutationNext) {
    if (preservedById.has(note.id) && !seen.has(note.id)) {
      merged.push(note)
    }
  }
  const unchanged =
    merged.length === currentMutationNext.length &&
    merged.every((note, index) => note === currentMutationNext[index])
  return unchanged ? currentMutationNext : merged
}

/** Identifies local edits on uncertain-cleanup or unpersisted notes that must survive recovery failures. */
export function selectProtectedEditIds(
  requested: readonly DiffComment[],
  uncertainSnapshots: ReadonlyMap<string, readonly DiffCommentDeliverySnapshot[]> | undefined,
  unpersisted: ReadonlyMap<string, readonly DiffCommentDeliverySnapshot[]> | undefined
): Set<string> {
  const protectedIds = new Set<string>()
  if (!uncertainSnapshots && !unpersisted) {
    return protectedIds
  }
  for (const note of requested) {
    if (unpersisted?.has(note.id)) {
      protectedIds.add(note.id)
      continue
    }
    const snaps = uncertainSnapshots?.get(note.id)
    if (snaps && !snaps.some((snap) => matchesDeliveredDiffComment(note, snap))) {
      protectedIds.add(note.id)
    }
  }
  return protectedIds
}

export function appendUncertainSnapshots(
  target: Map<string, DiffCommentDeliverySnapshot[]>,
  snapshots: readonly DiffCommentDeliverySnapshot[]
): void {
  for (const snapshot of snapshots) {
    const list = target.get(snapshot.id) ?? []
    if (!list.some((existing) => matchesDeliveredDiffComment(existing, snapshot))) {
      list.push(snapshot)
    }
    target.set(snapshot.id, list)
  }
}

function setOrDeleteSnapshots(
  target: Map<string, DiffCommentDeliverySnapshot[]>,
  id: string,
  remaining: DiffCommentDeliverySnapshot[]
): void {
  if (remaining.length === 0) {
    target.delete(id)
  } else {
    target.set(id, remaining)
  }
}

export function removeConfirmedSnapshots(
  target: Map<string, DiffCommentDeliverySnapshot[]>,
  snapshots: readonly DiffCommentDeliverySnapshot[]
): boolean {
  for (const snapshot of snapshots) {
    const list = target.get(snapshot.id)
    if (!list) {
      continue
    }
    setOrDeleteSnapshots(
      target,
      snapshot.id,
      list.filter((item) => !matchesDeliveredDiffComment(item, snapshot))
    )
  }
  return target.size === 0
}

export function pruneUncertainSnapshots(
  target: Map<string, DiffCommentDeliverySnapshot[]>,
  persisted: readonly DiffComment[]
): boolean {
  const persistedById = new Map(persisted.map((note) => [note.id, note]))
  for (const [id, list] of target) {
    const note = persistedById.get(id)
    const remaining = note ? list.filter((snap) => matchesDeliveredDiffComment(note, snap)) : []
    setOrDeleteSnapshots(target, id, remaining)
  }
  return target.size === 0
}

export function mergeUnpersistedOrigins(
  target: Map<string, DiffCommentDeliverySnapshot[]>,
  ids: ReadonlySet<string>,
  uncertainSnapshots: ReadonlyMap<string, readonly DiffCommentDeliverySnapshot[]> | undefined
): void {
  for (const id of ids) {
    const list = target.get(id) ?? []
    for (const snap of uncertainSnapshots?.get(id) ?? []) {
      if (!list.some((existing) => matchesDeliveredDiffComment(existing, snap))) {
        list.push(snap)
      }
    }
    target.set(id, list)
  }
}

export function retainUnpersistedOrigins(
  target: Map<string, DiffCommentDeliverySnapshot[]>,
  retainIds: ReadonlySet<string> | undefined
): boolean {
  if (!retainIds || retainIds.size === 0) {
    target.clear()
    return true
  }
  for (const id of target.keys()) {
    if (!retainIds.has(id)) {
      target.delete(id)
    }
  }
  return target.size === 0
}
