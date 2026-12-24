import {
  canonicalExecutionHostId,
  parseExecutionHostId,
  toRuntimeExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { matchesDeliveredDiffComment } from '../../../../../shared/file-review/diff-comment-mutation'
import {
  MAIN_WINDOW_KEY,
  isNonFloatingWindowClaim,
  workspaceIdentityOf,
  type GroupWindowClaim,
  type WindowClaim,
  type WindowOwnershipSnapshot,
  type WindowWorkspaceRef,
  type WorkspaceIdentity,
  type WorkspaceWindowClaim
} from '../../../../../shared/window-ownership/window-claims'
import type { NoteSnapshot } from '../../../../../shared/window-ownership/window-note-reservation'
import { workspaceRefForRenderer } from '@/lib/workspace/ownership/window-ownership-client'
import { claimsForWindowKey } from '@/lib/workspace/ownership/window-ownership-snapshot-queries'
import { resolveRecordOwner } from '@/lib/workspace/ownership/workspace-copy-owner'
import type { AppState } from '@/store/types'
import { selectWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import { appStoreActions } from '@/store/actions'
import { useAppStore } from '@/store/index'
import type { WindowNoteReservationsApi } from '../../../../../preload/api/window-ui/ownership-api'
import {
  hasCurrentWindowShareForDisplay,
  type NoteOwnerDisplay
} from '../note-source/note-source-display'
import {
  MAX_PENDING_CLEANUP_HINTS,
  cleanupBatch,
  serverGenerationKey
} from './window-note-cleanup-hints'
import { resolveWindowNoteOwner } from './window-note-owner'

function hasWindowShareInSnapshot(
  snapshot: WindowOwnershipSnapshot,
  identity: WorkspaceIdentity,
  windowKey: string
): boolean {
  if ((snapshot.ownerByWorkspace[identity] ?? MAIN_WINDOW_KEY) === windowKey) {
    return true
  }
  return (snapshot.splitByWorkspace?.[identity] ?? []).some(
    (entry) => entry.windowKey === windowKey
  )
}

function isClaimedWorkspaceScope(
  claim: WindowClaim
): claim is WorkspaceWindowClaim | GroupWindowClaim {
  return (claim.kind === 'workspace' && isNonFloatingWindowClaim(claim)) || claim.kind === 'group'
}

function rowScopeRef(
  state: AppState,
  row: AppState['worktreesByRepo'][string][number]
): { readonly id: WorkspaceIdentity; readonly ref: WindowWorkspaceRef } | null {
  const match = resolveRecordOwner(state, row)
  if (match.kind !== 'resolved') {
    return null
  }
  const hostId =
    match.owner.endpoint.kind === 'environment'
      ? toRuntimeExecutionHostId(match.owner.endpoint.environmentId)
      : canonicalExecutionHostId(match.owner.at)
  if (!hostId) {
    return null
  }
  return { id: workspaceIdentityOf(hostId, row.id), ref: { hostId, workspaceKey: row.id } }
}

export function collectInitialWindowShareRefs(
  snapshot: WindowOwnershipSnapshot,
  windowKey: string,
  max: number = MAX_PENDING_CLEANUP_HINTS
): WindowWorkspaceRef[] {
  const refs = new Map<WorkspaceIdentity, WindowWorkspaceRef>()
  const add = (ref: WindowWorkspaceRef): void => {
    if (refs.size >= max || !parseExecutionHostId(ref.hostId) || ref.workspaceKey.length === 0) {
      return
    }
    const id = workspaceIdentityOf(ref.hostId, ref.workspaceKey)
    if (!refs.has(id)) {
      refs.set(id, ref)
    }
  }
  for (const [identity, owner] of Object.entries(snapshot.ownerByWorkspace)) {
    if (owner === windowKey) {
      add(workspaceRefForRenderer(identity))
    }
  }
  for (const [identity, entries] of Object.entries(snapshot.splitByWorkspace ?? {})) {
    const owner = snapshot.ownerByWorkspace[identity] ?? MAIN_WINDOW_KEY
    if (owner === windowKey || entries.some((entry) => entry.windowKey === windowKey)) {
      add(workspaceRefForRenderer(identity))
    }
  }
  for (const claim of claimsForWindowKey(windowKey, snapshot)) {
    if (isClaimedWorkspaceScope(claim)) {
      add({ hostId: claim.hostId, workspaceKey: claim.workspaceKey })
    }
  }
  return [...refs.values()]
}

export function diffWindowShareTransitions(
  previous: WindowOwnershipSnapshot,
  next: WindowOwnershipSnapshot,
  windowKey: string,
  wasHydrated: boolean
): { readonly arrived: WindowWorkspaceRef[]; readonly revoked: WorkspaceIdentity[] } {
  const arrived = new Map<WorkspaceIdentity, WindowWorkspaceRef>()
  const revoked = new Set<WorkspaceIdentity>()
  const candidates = new Set<string>([
    ...Object.keys(previous.ownerByWorkspace),
    ...Object.keys(next.ownerByWorkspace),
    ...Object.keys(previous.splitByWorkspace ?? {}),
    ...Object.keys(next.splitByWorkspace ?? {})
  ])
  for (const claim of [
    ...claimsForWindowKey(windowKey, previous),
    ...claimsForWindowKey(windowKey, next)
  ]) {
    if (isClaimedWorkspaceScope(claim)) {
      candidates.add(workspaceIdentityOf(claim.hostId, claim.workspaceKey))
    }
  }
  for (const rawId of candidates) {
    const ref = workspaceRefForRenderer(rawId)
    if (!parseExecutionHostId(ref.hostId) || ref.workspaceKey.length === 0) {
      continue
    }
    const id = workspaceIdentityOf(ref.hostId, ref.workspaceKey)
    const hadShare = wasHydrated && hasWindowShareInSnapshot(previous, id, windowKey)
    const hasShare = hasWindowShareInSnapshot(next, id, windowKey)
    if (!hadShare && hasShare) {
      arrived.set(id, ref)
      continue
    }
    if (!hasShare && (hadShare || !wasHydrated)) {
      revoked.add(id)
      continue
    }
    if (hadShare && hasShare) {
      const nextPeers = new Set(
        (next.splitByWorkspace?.[id] ?? [])
          .map((entry) => entry.windowKey)
          .filter((key) => key !== windowKey)
      )
      const lostPeer = (previous.splitByWorkspace?.[id] ?? []).some(
        (entry) => entry.windowKey !== windowKey && !nextPeers.has(entry.windowKey)
      )
      if (lostPeer) {
        arrived.set(id, ref)
      }
    }
  }
  return { arrived: [...arrived.values()], revoked: [...revoked] }
}

export function collectNewlyCatalogedNoteWorkspaces(
  state: AppState,
  previousByRepo: AppState['worktreesByRepo'] | null,
  seenCopies: Set<WorkspaceIdentity>,
  max: number = MAX_PENDING_CLEANUP_HINTS
): WindowWorkspaceRef[] {
  const currentByRepo = selectWorktreesByRepo(state)
  if (currentByRepo === previousByRepo) {
    return []
  }
  if (previousByRepo && seenCopies.size > 0) {
    const liveIds = new Set<WorkspaceIdentity>()
    for (const rows of Object.values(currentByRepo)) {
      for (const row of rows) {
        const entry = rowScopeRef(state, row)
        if (entry) {
          liveIds.add(entry.id)
        }
      }
    }
    for (const seenId of seenCopies) {
      if (!liveIds.has(seenId)) {
        seenCopies.delete(seenId)
      }
    }
  }
  const discovered: WindowWorkspaceRef[] = []
  for (const [repoId, rows] of Object.entries(currentByRepo)) {
    if (rows === previousByRepo?.[repoId]) {
      continue
    }
    for (const row of rows) {
      const entry = rowScopeRef(state, row)
      if (!entry || seenCopies.has(entry.id)) {
        continue
      }
      seenCopies.add(entry.id)
      if (
        discovered.length < max &&
        row.diffComments &&
        row.diffComments.length > 0 &&
        hasCurrentWindowShareForDisplay(entry.ref)
      ) {
        discovered.push(entry.ref)
      }
    }
  }
  return discovered
}

export type DrainCleanupScopeArgs = {
  readonly api: WindowNoteReservationsApi
  readonly display: NoteOwnerDisplay
  readonly ownerKey: string
  readonly isDisposed: () => boolean
  readonly onRetry: () => void
  readonly onLayoutRefusal: (reason: string) => void
  readonly onNoProgress: (serverKey: string, revision: number) => void
  readonly onSettled: (serverKey: string, revision: number) => void
}

export async function drainNoteCleanupScope(args: DrainCleanupScopeArgs): Promise<void> {
  const { api, display, ownerKey, isDisposed } = args
  const { onRetry, onLayoutRefusal, onNoProgress, onSettled } = args
  const owner = resolveWindowNoteOwner(useAppStore.getState(), display, ownerKey)
  if (!owner) {
    return
  }
  const scope = { v: 1 as const, display, ownerKey }
  const isCurrent = (): boolean =>
    !isDisposed() && resolveWindowNoteOwner(useAppStore.getState(), display, ownerKey) !== null
  const serverKey = serverGenerationKey(display.server)
  let lastQueryRevision = -1
  let lastConfirmedNotes: readonly NoteSnapshot[] = []
  while (isCurrent()) {
    const result = await api.query({ ...scope, includePendingCleanupSnapshots: true })
    if (!isCurrent()) {
      return
    }
    if (!result.ok) {
      onLayoutRefusal(result.reason)
      return
    }
    const { notes, pendingCount } = cleanupBatch(result.items)
    if (!notes.length) {
      if (pendingCount === 0 && !result.truncated) {
        onSettled(serverKey, result.revision)
      }
      return
    }
    const repeatedConfirmed = notes.some((note) =>
      lastConfirmedNotes.some((confirmedNote) => matchesDeliveredDiffComment(note, confirmedNote))
    )
    if (result.revision <= lastQueryRevision || repeatedConfirmed) {
      onNoProgress(serverKey, result.revision)
      return
    }
    lastQueryRevision = result.revision
    const cleared = await appStoreActions.clearDeliveredDiffComments(owner, notes, {
      requireHostConfirmation: true,
      guard: { server: display.server, isCurrent },
      retryCleanup: onRetry
    })
    if (!cleared || !isCurrent()) {
      return
    }
    const confirmed = await api.confirmCleaned({ ...scope, notes })
    if (!isCurrent()) {
      return
    }
    if (!confirmed.ok) {
      onLayoutRefusal(confirmed.reason)
      return
    }
    // Re-query after confirmation so concurrent pending items are drained and settlement only uses query evidence.
    lastConfirmedNotes = notes
  }
}
