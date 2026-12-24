import { parseExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { NoteReservationsChangedNotice } from '../../../../../shared/window-ownership/window-note-reservation'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../shared/window-ownership/window-claims'
import {
  currentWindowKey,
  getWindowOwnershipSnapshot,
  hasWindowOwnershipSnapshotHydrated,
  subscribeWindowOwnershipSnapshot
} from '@/lib/workspace/ownership/window-ownership-client'
import { useAppStore } from '@/store/index'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import type { AppState } from '@/store/types'
import { selectWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import type { NoteOwnerDisplay } from '../note-source/note-source-display'
import {
  collectInitialWindowShareRefs,
  collectNewlyCatalogedNoteWorkspaces,
  diffWindowShareTransitions,
  drainNoteCleanupScope
} from './window-note-cleanup-discovery'
import {
  CLEANUP_WATCH_KEYS,
  collectRevokedScopeKeys,
  displaySignature,
  evaluatePendingHint,
  hintFromDisplay,
  isSettledCleanupNotice,
  pruneQueuedNoticeAtOrBefore,
  resolveActiveWorkspaceCleanupHint,
  upsertPendingHint,
  type PendingCleanupHint,
  type SettledCleanupStamp
} from './window-note-cleanup-hints'

export type InstallWindowNoteCleanupOptions = {
  readonly subscribeNotices?: (
    listener: (notice: NoteReservationsChangedNotice) => void
  ) => () => void
}

export function installWindowNoteCleanup(options?: InstallWindowNoteCleanupOptions): () => void {
  const api = window.api?.ownership?.noteReservations
  if (!api) {
    return () => {}
  }
  let disposed = false
  let flushScheduled = false
  let prevSnapshot = getWindowOwnershipSnapshot()
  let prevHydrated = hasWindowOwnershipSnapshotHydrated()
  let prevWorktreesByRepo: AppState['worktreesByRepo'] | null = null
  let prevRemovedEnvs = useAppStore.getState().removedRuntimeEnvironmentIds
  let prevStatuses = useAppStore.getState().runtimeStatusByEnvironmentId
  let lastActiveKey = ''
  const pendingHints = new Map<WorkspaceIdentity, PendingCleanupHint>()
  const running = new Set<WorkspaceIdentity>()
  const queued = new Map<WorkspaceIdentity, PendingCleanupHint>()
  const settledByScope = new Map<WorkspaceIdentity, SettledCleanupStamp>()
  const blockedDisplayByScope = new Map<WorkspaceIdentity, string>()
  const seenCatalogCopies = new Set<WorkspaceIdentity>()

  function forgetScope(scopeKey: WorkspaceIdentity): void {
    pendingHints.delete(scopeKey)
    queued.delete(scopeKey)
    settledByScope.delete(scopeKey)
    blockedDisplayByScope.delete(scopeKey)
    seenCatalogCopies.delete(scopeKey)
  }

  function pruneRevokedScopes(state: AppState): void {
    for (const scopeKey of collectRevokedScopeKeys(state, [
      pendingHints.keys(),
      queued.keys(),
      settledByScope.keys(),
      blockedDisplayByScope.keys(),
      seenCatalogCopies
    ])) {
      forgetScope(scopeKey)
    }
  }

  function scheduleFlush(): void {
    if (disposed || flushScheduled) {
      return
    }
    flushScheduled = true
    queueMicrotask(() => {
      flushScheduled = false
      if (!disposed) {
        flushPending()
      }
    })
  }

  function enqueueHint(
    hint: PendingCleanupHint,
    flags?: { readonly bypassBlocked?: boolean; readonly bypassSettled?: boolean }
  ): void {
    if (disposed || !parseExecutionHostId(hint.hostId) || hint.workspaceKey.length === 0) {
      return
    }
    const scopeKey = workspaceIdentityOf(hint.hostId, hint.workspaceKey)
    if (flags?.bypassBlocked) {
      blockedDisplayByScope.delete(scopeKey)
    }
    if (flags?.bypassSettled) {
      settledByScope.delete(scopeKey)
    }
    if (isSettledCleanupNotice(settledByScope, scopeKey, hint)) {
      return
    }
    if (running.has(scopeKey)) {
      upsertPendingHint(queued, hint)
      return
    }
    if (upsertPendingHint(pendingHints, hint)) {
      scheduleFlush()
    }
  }

  function deferOnLayoutRefusal(
    scopeKey: WorkspaceIdentity,
    display: NoteOwnerDisplay,
    reason: string
  ): void {
    if (reason === 'stale_layout' || reason === 'layout_unavailable') {
      blockedDisplayByScope.set(scopeKey, displaySignature(display))
      upsertPendingHint(pendingHints, hintFromDisplay(display))
    }
  }

  function startDrain(
    scopeKey: WorkspaceIdentity,
    display: NoteOwnerDisplay,
    ownerKey: string
  ): void {
    if (!api) {
      return
    }
    running.add(scopeKey)
    void drainNoteCleanupScope({
      api,
      display,
      ownerKey,
      isDisposed: () => disposed,
      onRetry: () =>
        enqueueHint(hintFromDisplay(display), { bypassBlocked: true, bypassSettled: true }),
      onLayoutRefusal: (reason) => deferOnLayoutRefusal(scopeKey, display, reason),
      onNoProgress: (serverKey, revision) =>
        pruneQueuedNoticeAtOrBefore(queued, scopeKey, serverKey, revision),
      onSettled: (serverKey, revision) => settledByScope.set(scopeKey, { serverKey, revision })
    })
      .catch(() => {})
      .finally(() => {
        running.delete(scopeKey)
        if (disposed) {
          return
        }
        const next = queued.get(scopeKey)
        queued.delete(scopeKey)
        if (next && !isSettledCleanupNotice(settledByScope, scopeKey, next)) {
          enqueueHint(next)
        }
      })
  }

  function flushPending(): void {
    const state = useAppStore.getState()
    const droppedThisPass = new Set<WorkspaceIdentity>()
    for (const [scopeKey, hint] of Array.from(pendingHints.entries())) {
      if (running.has(scopeKey)) {
        pendingHints.delete(scopeKey)
        upsertPendingHint(queued, hint)
        continue
      }
      const verdict = evaluatePendingHint(state, hint)
      if (verdict.kind === 'drop') {
        forgetScope(scopeKey)
        seenCatalogCopies.add(scopeKey)
        droppedThisPass.add(scopeKey)
        continue
      }
      if (verdict.kind === 'wait') {
        continue
      }
      if (isSettledCleanupNotice(settledByScope, scopeKey, hint)) {
        pendingHints.delete(scopeKey)
        continue
      }
      const sig = displaySignature(verdict.display)
      if (hint.noticeRevision === undefined && blockedDisplayByScope.get(scopeKey) === sig) {
        continue
      }
      pendingHints.delete(scopeKey)
      blockedDisplayByScope.delete(scopeKey)
      startDrain(scopeKey, verdict.display, verdict.ownerKey)
    }
    const newlyCataloged = collectNewlyCatalogedNoteWorkspaces(
      state,
      prevWorktreesByRepo,
      seenCatalogCopies
    )
    prevWorktreesByRepo = selectWorktreesByRepo(state)
    for (const ref of newlyCataloged) {
      const scopeKey = workspaceIdentityOf(ref.hostId, ref.workspaceKey)
      if (
        !droppedThisPass.has(scopeKey) &&
        !pendingHints.has(scopeKey) &&
        !settledByScope.has(scopeKey)
      ) {
        enqueueHint({ hostId: ref.hostId, workspaceKey: ref.workspaceKey })
      }
    }
  }

  function seedActiveWorkspace(): void {
    const state = useAppStore.getState()
    const worktreeId = state.activeWorktreeId
    const activeKey = `${state.activeWorkspaceExecutionHostId ?? ''}\0${worktreeId ?? ''}`
    if (!state.workspaceSessionReady || !worktreeId || activeKey === lastActiveKey) {
      return
    }
    lastActiveKey = activeKey
    const hint = resolveActiveWorkspaceCleanupHint(state)
    if (hint && !settledByScope.has(workspaceIdentityOf(hint.hostId, hint.workspaceKey))) {
      enqueueHint(hint)
    }
  }

  function handleOwnershipChange(): void {
    const nextSnapshot = getWindowOwnershipSnapshot()
    const nextHydrated = hasWindowOwnershipSnapshotHydrated()
    const { arrived, revoked } = diffWindowShareTransitions(
      prevSnapshot,
      nextSnapshot,
      currentWindowKey(),
      prevHydrated
    )
    prevSnapshot = nextSnapshot
    prevHydrated = nextHydrated
    for (const scopeKey of revoked) {
      forgetScope(scopeKey)
    }
    for (const ref of arrived) {
      enqueueHint(
        { hostId: ref.hostId, workspaceKey: ref.workspaceKey },
        { bypassBlocked: true, bypassSettled: true }
      )
    }
    seedActiveWorkspace()
    if (pendingHints.size > 0) {
      scheduleFlush()
    }
  }

  const subscribeNotices = options?.subscribeNotices ?? api.onChanged
  const stopNotices = subscribeNotices((notice) => {
    enqueueHint(
      {
        hostId: notice.display.hostId,
        workspaceKey: notice.display.workspaceKey,
        expectedServer: notice.display.server,
        noticeRevision: notice.revision
      },
      { bypassBlocked: true }
    )
  })
  const stopOwnership = subscribeWindowOwnershipSnapshot(handleOwnershipChange)
  const stopWorkspace = subscribeAppStoreKeys(CLEANUP_WATCH_KEYS, () => {
    seedActiveWorkspace()
    const state = useAppStore.getState()
    if (
      state.removedRuntimeEnvironmentIds !== prevRemovedEnvs ||
      state.runtimeStatusByEnvironmentId !== prevStatuses
    ) {
      prevRemovedEnvs = state.removedRuntimeEnvironmentIds
      prevStatuses = state.runtimeStatusByEnvironmentId
      pruneRevokedScopes(state)
    }
    if (pendingHints.size > 0 || selectWorktreesByRepo(state) !== prevWorktreesByRepo) {
      scheduleFlush()
    }
  })
  for (const ref of collectInitialWindowShareRefs(prevSnapshot, currentWindowKey())) {
    enqueueHint({ hostId: ref.hostId, workspaceKey: ref.workspaceKey })
  }
  seedActiveWorkspace()
  scheduleFlush()
  return () => {
    disposed = true
    pendingHints.clear()
    queued.clear()
    settledByScope.clear()
    blockedDisplayByScope.clear()
    seenCatalogCopies.clear()
    stopWorkspace()
    stopOwnership()
    stopNotices()
  }
}
