import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toRuntimeExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import {
  applyDiffCommentWrite,
  matchesDeliveredDiffComment,
  type DiffCommentBaseMutation,
  type DiffCommentDeliverySnapshot
} from '../../../../../shared/file-review/diff-comment-mutation'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import type { PublicKnownRuntimeEnvironment } from '../../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { RuntimeEnvironmentStatus } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import type { RuntimeStatus } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { Repo } from '../../../../../shared/repository/repo-types'
import { workspaceIdentityOf } from '../../../../../shared/window-ownership/window-claims'
import {
  noteReservationMutationRequestSchema,
  noteReservationQueryRequestSchema,
  resolveVerifiedNoteOwnerKey,
  type NoteReservationItem,
  type NoteReservationMutationRequest,
  type NoteReservationMutationResult,
  type NoteReservationQueryRequest,
  type NoteReservationQueryResult,
  type NoteReservationsChangedNotice,
  type NoteSnapshot
} from '../../../../../shared/window-ownership/window-note-reservation'
import type { Worktree } from '../../../../../shared/worktree/types'
import type { WindowNoteReservationsApi } from '../../../../../preload/api/window-ui/ownership-api'
import { setWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import { publicRuntimeEnvironment } from '@/runtime/rpc/testing/paired-runtime-environment-test-fixture'
import { worktreeIdFromRuntimeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import { provideServerLayoutApplyRoutes } from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import { useAppStore } from '@/store/index'
import { forgetDiffCommentFailureOwners } from '@/store/slices/diff-comments/diff-comment-failure-owners'
import {
  hasCurrentWindowShareForDisplay,
  type NoteOwnerDisplay
} from '../note-source/note-source-display'
import { installWindowNoteCleanup } from './window-note-cleanup'
import { resolveWindowNoteOwner } from './window-note-owner'

vi.mock('sonner', () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
}))

type HostWriteRecord = {
  readonly worktreeId: string
  readonly deliveredSnapshots?: readonly DiffCommentDeliverySnapshot[]
  readonly diffComments?: readonly DiffComment[]
}

const ENV = 'env-paired-1'
const HOST_ID = toRuntimeExecutionHostId(ENV)
const REPO = 'repo-paired'
const WT_X = `${REPO}::/work/x`
const WT_Y = `${REPO}::/work/y`
const WT_Z = `${REPO}::/work/z`

type HostWriteGate = (
  worktreeId: string,
  snapshots?: readonly DiffCommentDeliverySnapshot[]
) => Promise<void>

const hostState = vi.hoisted<{
  server: { pairingRevision: number; runtimeId: string; epoch: string }
  notesByWorktree: Map<string, DiffComment[]>
  writes: HostWriteRecord[]
  writeGate: HostWriteGate | null
}>(() => ({
  server: { pairingRevision: 1, runtimeId: 'rt-1', epoch: 'ep-1' },
  notesByWorktree: new Map<string, DiffComment[]>(),
  writes: [],
  writeGate: null
}))

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: async (
    _target: unknown,
    method: string,
    params: { worktree?: string; diffComments?: DiffComment[] } & DiffCommentBaseMutation,
    options?: {
      beforeSend?: () => void
      expectedEnvironmentPairingRevision?: number
      expectedEnvironmentRuntimeId?: string
    }
  ) => {
    options?.beforeSend?.()
    if (
      (options?.expectedEnvironmentPairingRevision !== undefined &&
        options.expectedEnvironmentPairingRevision !== hostState.server.pairingRevision) ||
      (options?.expectedEnvironmentRuntimeId !== undefined &&
        options.expectedEnvironmentRuntimeId !== hostState.server.runtimeId)
    ) {
      throw new Error('Paired server identity changed')
    }
    const worktreeId = params.worktree ? worktreeIdFromRuntimeSelector(params.worktree) : null
    if (!worktreeId) {
      throw new Error(`Invalid worktree selector: ${String(params.worktree)}`)
    }
    const current = hostState.notesByWorktree.get(worktreeId) ?? []
    if (method === 'worktree.show') {
      return { worktree: { diffComments: current } }
    }
    if (method === 'worktree.set') {
      await hostState.writeGate?.(worktreeId, params.deliveredDiffCommentSnapshots)
      const latest = hostState.notesByWorktree.get(worktreeId) ?? []
      hostState.writes.push({
        worktreeId,
        deliveredSnapshots: params.deliveredDiffCommentSnapshots,
        diffComments: params.diffComments
      })
      const updated = applyDiffCommentWrite(latest, params) ?? latest
      hostState.notesByWorktree.set(worktreeId, updated)
      return { worktree: { diffComments: updated } }
    }
    throw new Error(`Unexpected RPC method: ${method}`)
  }
}))

function makeNote(id: string, body: string, worktreeId: string = WT_X): DiffComment {
  return {
    id,
    worktreeId,
    filePath: 'src/app.ts',
    lineNumber: 10,
    body,
    createdAt: 1,
    side: 'modified'
  }
}

function toSnapshot(comment: DiffComment): NoteSnapshot {
  return {
    id: comment.id,
    filePath: comment.filePath,
    body: comment.body,
    lineNumber: comment.lineNumber,
    ...(comment.startLine !== undefined ? { startLine: comment.startLine } : {}),
    ...(comment.selectedText !== undefined ? { selectedText: comment.selectedText } : {}),
    ...(comment.source !== undefined ? { source: comment.source } : {}),
    ...(comment.updatedAt !== undefined ? { updatedAt: comment.updatedAt } : {})
  }
}

function makeWorktree(id: string, diffComments: DiffComment[]): Worktree {
  return {
    id,
    repoId: REPO,
    path: id.slice(REPO.length + 2),
    head: 'abc',
    branch: 'refs/heads/main',
    isBare: false,
    isMainWorktree: false,
    displayName: id,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    hostId: HOST_ID,
    diffComments
  }
}

function makePairedRepo(): Repo {
  return {
    id: REPO,
    path: '/work',
    displayName: 'paired',
    badgeColor: '#000',
    addedAt: 0,
    executionHostId: HOST_ID
  }
}

function makePairedEnvironment(
  runtimeId: string,
  pairingRevision: number
): PublicKnownRuntimeEnvironment {
  return publicRuntimeEnvironment({ id: ENV, runtimeId, pairingRevision })
}

function makeRuntimeStatus(
  runtimeId: string,
  pairingRevision: number,
  options?: { retired?: true; verification?: 'verified' | 'blocked' }
): RuntimeEnvironmentStatus {
  const status: RuntimeStatus = {
    runtimeId,
    rendererGraphEpoch: 0,
    graphStatus: 'ready',
    authoritativeWindowId: null,
    liveTabCount: 0,
    liveLeafCount: 0,
    capabilities: []
  }
  return {
    checkedAt: 1,
    status: null,
    snapshot: {
      environmentId: ENV,
      pairingRevision,
      sequence: 1,
      checkedAt: 1,
      verification: options?.verification ?? 'verified',
      transport: 'ready',
      ...(options?.retired ? { retired: true } : {}),
      status
    }
  }
}

function makeDisplay(
  workspaceKey: string,
  server: NoteOwnerDisplay['server'] = { ...hostState.server }
): NoteOwnerDisplay {
  return { hostId: HOST_ID, workspaceKey, server }
}

function createReservationHarness() {
  let revision = 0
  let ignoreConfirmRemoval = false
  const listeners = new Set<(notice: NoteReservationsChangedNotice) => void>()
  const pendingByCanonicalKey = new Map<string, NoteSnapshot[]>()
  const queryCounts = new Map<string, number>()
  const confirmCounts = new Map<string, number>()
  const confirmWaiters = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const emptyQueryWaiters = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const queryCountWaiters = new Map<
    string,
    { target: number; waiter: ReturnType<typeof Promise.withResolvers<void>> }
  >()

  function emit(display: NoteOwnerDisplay): number {
    revision += 1
    const notice: NoteReservationsChangedNotice = { v: 1, display, revision }
    for (const listener of listeners) {
      listener(notice)
    }
    return revision
  }

  function serverMatches(display: NoteOwnerDisplay): boolean {
    return (
      display.server?.pairingRevision === hostState.server.pairingRevision &&
      display.server?.runtimeId === hostState.server.runtimeId &&
      display.server?.epoch === hostState.server.epoch
    )
  }

  function seedPending(workspaceKey: string, snapshots: readonly NoteSnapshot[]): void {
    const key = JSON.stringify([HOST_ID, workspaceKey])
    pendingByCanonicalKey.set(key, [...snapshots])
  }

  function addPending(workspaceKey: string, snapshots: readonly NoteSnapshot[]): void {
    const key = JSON.stringify([HOST_ID, workspaceKey])
    const existing = pendingByCanonicalKey.get(key) ?? []
    pendingByCanonicalKey.set(key, [...existing, ...snapshots])
  }

  function waitForConfirmed(workspaceKey: string): Promise<void> {
    const key = JSON.stringify([HOST_ID, workspaceKey])
    let waiter = confirmWaiters.get(key)
    if (!waiter) {
      waiter = Promise.withResolvers<void>()
      confirmWaiters.set(key, waiter)
    }
    return waiter.promise
  }

  function waitForEmptyQuery(workspaceKey: string): Promise<void> {
    const key = JSON.stringify([HOST_ID, workspaceKey])
    let waiter = emptyQueryWaiters.get(key)
    if (!waiter) {
      waiter = Promise.withResolvers<void>()
      emptyQueryWaiters.set(key, waiter)
    }
    return waiter.promise
  }

  function waitForQueryCount(workspaceKey: string, target: number): Promise<void> {
    const key = JSON.stringify([HOST_ID, workspaceKey])
    if ((queryCounts.get(key) ?? 0) >= target) {
      return Promise.resolve()
    }
    const waiter = Promise.withResolvers<void>()
    queryCountWaiters.set(key, { target, waiter })
    return waiter.promise
  }

  const api: WindowNoteReservationsApi = {
    query: async (raw: NoteReservationQueryRequest): Promise<NoteReservationQueryResult> => {
      const parsed = noteReservationQueryRequestSchema.safeParse(raw)
      if (!parsed.success) {
        return { ok: false, reason: 'invalid_request' }
      }
      const canonical = resolveVerifiedNoteOwnerKey(parsed.data.ownerKey, parsed.data.display)
      if (!canonical) {
        return { ok: false, reason: 'owner_mismatch' }
      }
      if (!hasCurrentWindowShareForDisplay(parsed.data.display)) {
        return { ok: false, reason: 'no_share' }
      }
      if (!serverMatches(parsed.data.display)) {
        return { ok: false, reason: 'stale_layout' }
      }
      const nextCount = (queryCounts.get(canonical) ?? 0) + 1
      queryCounts.set(canonical, nextCount)
      const countWaiter = queryCountWaiters.get(canonical)
      if (countWaiter && nextCount >= countWaiter.target) {
        countWaiter.waiter.resolve()
        queryCountWaiters.delete(canonical)
      }
      const snapshots = pendingByCanonicalKey.get(canonical) ?? []
      const items: NoteReservationItem[] = snapshots.map((snapshot) => ({
        noteId: snapshot.id,
        state: 'pending_cleanup',
        stage: 'submitted',
        ...(parsed.data.includePendingCleanupSnapshots ? { cleanupSnapshot: snapshot } : {})
      }))
      if (snapshots.length === 0) {
        emptyQueryWaiters.get(canonical)?.resolve()
        emptyQueryWaiters.delete(canonical)
      }
      return { ok: true, revision, items }
    },
    releaseUnconfirmed: async () => ({ ok: false, reason: 'not_found' }),
    confirmCleaned: async (
      raw: NoteReservationMutationRequest
    ): Promise<NoteReservationMutationResult> => {
      const parsed = noteReservationMutationRequestSchema.safeParse(raw)
      if (!parsed.success) {
        return { ok: false, reason: 'invalid_request' }
      }
      const canonical = resolveVerifiedNoteOwnerKey(parsed.data.ownerKey, parsed.data.display)
      if (!canonical) {
        return { ok: false, reason: 'owner_mismatch' }
      }
      if (!hasCurrentWindowShareForDisplay(parsed.data.display)) {
        return { ok: false, reason: 'no_share' }
      }
      if (!serverMatches(parsed.data.display)) {
        return { ok: false, reason: 'stale_layout' }
      }
      confirmCounts.set(canonical, (confirmCounts.get(canonical) ?? 0) + 1)
      const existing = pendingByCanonicalKey.get(canonical) ?? []
      if (!ignoreConfirmRemoval) {
        const remaining = existing.filter(
          (entry) => !parsed.data.notes.some((note) => matchesDeliveredDiffComment(entry, note))
        )
        if (remaining.length === existing.length) {
          return { ok: false, reason: 'not_found' }
        }
        if (remaining.length === 0) {
          pendingByCanonicalKey.delete(canonical)
        } else {
          pendingByCanonicalKey.set(canonical, remaining)
        }
      }
      const nextRevision = emit(parsed.data.display)
      confirmWaiters.get(canonical)?.resolve()
      confirmWaiters.delete(canonical)
      return { ok: true, revision: nextRevision }
    },
    onChanged: (callback) => {
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    }
  }

  return {
    api,
    emit,
    seedPending,
    addPending,
    waitForConfirmed,
    waitForEmptyQuery,
    waitForQueryCount,
    setIgnoreConfirmRemoval: (ignore: boolean) => {
      ignoreConfirmRemoval = ignore
    },
    queryCountFor: (workspaceKey: string) =>
      queryCounts.get(JSON.stringify([HOST_ID, workspaceKey])) ?? 0,
    confirmCountFor: (workspaceKey: string) =>
      confirmCounts.get(JSON.stringify([HOST_ID, workspaceKey])) ?? 0,
    pendingFor: (workspaceKey: string) =>
      pendingByCanonicalKey.get(JSON.stringify([HOST_ID, workspaceKey])) ?? []
  }
}

describe('window note cleanup deferred readiness and takeover', () => {
  const cleanups: (() => void)[] = []

  beforeEach(() => {
    hostState.server = { pairingRevision: 1, runtimeId: 'rt-1', epoch: 'ep-1' }
    hostState.notesByWorktree.clear()
    hostState.writes.length = 0
    hostState.writeGate = null
    forgetDiffCommentFailureOwners([WT_X, WT_Y, WT_Z])
    useAppStore.setState(useAppStore.getInitialState(), true)
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
  })

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
    hostState.writeGate = null
    forgetDiffCommentFailureOwners([WT_X, WT_Y, WT_Z])
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: false })
    vi.unstubAllGlobals()
  })

  function stubWindowWith(api: WindowNoteReservationsApi): void {
    vi.stubGlobal('window', {
      api: { ownership: { windowKey: 'main', windowKind: 'main', noteReservations: api } }
    })
  }

  function registerPairedRoutes(workspaces: ReadonlySet<string>): () => void {
    const stop = provideServerLayoutApplyRoutes(ENV, (worktreeId) =>
      workspaces.has(worktreeId)
        ? {
            environmentId: ENV,
            editorServer: {
              environmentId: ENV,
              pairingRevision: hostState.server.pairingRevision,
              runtimeId: hostState.server.runtimeId,
              epoch: hostState.server.epoch
            },
            serverTabId: (id) => id,
            desktopTabId: (id) => id,
            redraw: () => {}
          }
        : null
    )
    cleanups.push(stop)
    return stop
  }

  function seedPairedBaseStore(worktrees: Worktree[], activeWorktreeId: string = WT_Y): void {
    useAppStore.setState({
      workspaceSessionReady: true,
      activeWorktreeId,
      activeWorkspaceExecutionHostId: HOST_ID,
      repos: [makePairedRepo()],
      runtimeEnvironments: [
        makePairedEnvironment(hostState.server.runtimeId, hostState.server.pairingRevision)
      ],
      runtimeStatusByEnvironmentId: new Map([
        [ENV, makeRuntimeStatus(hostState.server.runtimeId, hostState.server.pairingRevision)]
      ]),
      removedRuntimeEnvironmentIds: new Set(),
      worktreesByRepo: { [REPO]: worktrees }
    })
  }

  it('cleans inactive X after early notice and hydration without leaving Y', async () => {
    const harness = createReservationHarness()
    stubWindowWith(harness.api)
    const v1 = makeNote('a', 'Delivered V1', WT_X)
    const editedOldV1 = makeNote('c', 'Delivered old C', WT_X)
    const editedCurrentV2 = makeNote('c', 'Edited C V2', WT_X)
    const unsentV2 = makeNote('b', 'Unsent V2', WT_X)
    const zNote = makeNote('z1', 'Barrier Z', WT_Z)
    hostState.notesByWorktree.set(WT_X, [v1, editedCurrentV2, unsentV2])
    hostState.notesByWorktree.set(WT_Z, [zNote])
    harness.seedPending(WT_X, [toSnapshot(v1), toSnapshot(editedOldV1)])
    harness.seedPending(WT_Z, [toSnapshot(zNote)])

    // Window is viewing Y; X is neither in worktreesByRepo nor drawn by paired layout routes yet.
    seedPairedBaseStore([makeWorktree(WT_Y, []), makeWorktree(WT_Z, [zNote])], WT_Y)
    const gatedRoutes = new Set<string>([WT_Y])
    registerPairedRoutes(gatedRoutes)
    cleanups.push(installWindowNoteCleanup())

    // Early notice for inactive X arrives before X's catalog row and paired layout route exist.
    harness.emit(makeDisplay(WT_X))

    // Step 1: X's worktree row hydrates while paired layout route for X is still absent.
    useAppStore.setState({
      worktreesByRepo: {
        [REPO]: [
          makeWorktree(WT_Y, []),
          makeWorktree(WT_X, [v1, editedCurrentV2, unsentV2]),
          makeWorktree(WT_Z, [zNote])
        ]
      }
    })
    expect(hostState.writes.filter((w) => w.worktreeId === WT_X)).toEqual([])

    // Step 2: Paired layout route for X becomes ready and flushes X's layout while Y stays active.
    const xConfirmed = harness.waitForConfirmed(WT_X)
    gatedRoutes.add(WT_X)
    useAppStore.setState({
      layoutByWorktree: {
        ...useAppStore.getState().layoutByWorktree,
        [WT_X]: { type: 'leaf', groupId: 'g-x' }
      }
    })
    await xConfirmed

    expect(useAppStore.getState().activeWorktreeId).toBe(WT_Y)
    expect(hostState.notesByWorktree.get(WT_X)?.map((n) => [n.id, n.body, n.sentAt])).toEqual([
      ['c', 'Edited C V2', undefined],
      ['b', 'Unsent V2', undefined]
    ])
    const xRow = useAppStore.getState().worktreesByRepo[REPO]?.find((w) => w.id === WT_X)
    expect(xRow?.diffComments?.map((n) => [n.id, n.body, n.sentAt])).toEqual([
      ['c', 'Edited C V2', undefined],
      ['b', 'Unsent V2', undefined]
    ])
    expect(harness.pendingFor(WT_X)).toEqual([])
    const writesAfterConfirm = hostState.writes.filter((w) => w.worktreeId === WT_X)
    expect(writesAfterConfirm).toHaveLength(1)
    expect(writesAfterConfirm[0].deliveredSnapshots?.map((s) => [s.id, s.body])).toEqual([
      ['a', 'Delivered V1'],
      ['c', 'Delivered old C']
    ])

    // Step 3: Trigger unrelated store/ownership activity and drain a barrier workspace Z to prove
    // confirmed X performs no additional host writes.
    const zConfirmed = harness.waitForConfirmed(WT_Z)
    gatedRoutes.add(WT_Z)
    useAppStore.setState({
      layoutByWorktree: {
        ...useAppStore.getState().layoutByWorktree,
        [WT_Y]: { type: 'leaf', groupId: 'g-y-2' },
        [WT_Z]: { type: 'leaf', groupId: 'g-z' }
      }
    })
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
    harness.emit(makeDisplay(WT_Z))
    await zConfirmed

    expect(hostState.writes.filter((w) => w.worktreeId === WT_X)).toHaveLength(1)
  })

  it('discovers inactive X cleanup on share takeover and reload without leaving Y', async () => {
    const harness = createReservationHarness()
    stubWindowWith(harness.api)
    const v1 = makeNote('a', 'Delivered V1', WT_X)
    const v2 = makeNote('b', 'Unsent V2', WT_X)
    hostState.notesByWorktree.set(WT_X, [v1, v2])
    harness.seedPending(WT_X, [toSnapshot(v1)])

    // Takeover: another window initially owns X while this window views Y.
    setWindowOwnershipSnapshot(
      { claims: [], ownerByWorkspace: { [workspaceIdentityOf(HOST_ID, WT_X)]: 'win-source' } },
      { hydrated: true }
    )
    seedPairedBaseStore([makeWorktree(WT_Y, []), makeWorktree(WT_X, [v1, v2])], WT_Y)
    const gatedRoutes = new Set<string>([WT_Y, WT_X])
    registerPairedRoutes(gatedRoutes)
    cleanups.push(installWindowNoteCleanup())

    const takeoverConfirmed = harness.waitForConfirmed(WT_X)
    // Source window closes -> ownership of X returns to main with no new onChanged notice.
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
    await takeoverConfirmed

    expect(useAppStore.getState().activeWorktreeId).toBe(WT_Y)
    expect(hostState.notesByWorktree.get(WT_X)?.map((n) => [n.id, n.body])).toEqual([
      ['b', 'Unsent V2']
    ])
    expect(harness.pendingFor(WT_X)).toEqual([])

    // Reload: dispose old cleanup, seed a new pending note on X, and reinstall while viewing Y.
    cleanups.pop()?.()
    const v3 = makeNote('d', 'Delivered before reload', WT_X)
    hostState.notesByWorktree.set(WT_X, [v3, v2])
    harness.seedPending(WT_X, [toSnapshot(v3)])
    seedPairedBaseStore([makeWorktree(WT_Y, [])], WT_Y)
    cleanups.push(installWindowNoteCleanup())

    const reloadConfirmed = harness.waitForConfirmed(WT_X)
    useAppStore.setState({
      worktreesByRepo: { [REPO]: [makeWorktree(WT_Y, []), makeWorktree(WT_X, [v3, v2])] }
    })
    await reloadConfirmed

    expect(useAppStore.getState().activeWorktreeId).toBe(WT_Y)
    expect(hostState.notesByWorktree.get(WT_X)?.map((n) => [n.id, n.body])).toEqual([
      ['b', 'Unsent V2']
    ])
    expect(harness.pendingFor(WT_X)).toEqual([])
  })

  it('drops deferred hints on revocation, cross-generation change, and disposal', async () => {
    const harness = createReservationHarness()
    stubWindowWith(harness.api)
    const v1 = makeNote('a', 'Delivered V1', WT_X)
    const zNote1 = makeNote('z1', 'Barrier Z 1', WT_Z)
    const zNote2 = makeNote('z2', 'Barrier Z 2', WT_Z)
    hostState.notesByWorktree.set(WT_X, [v1])
    hostState.notesByWorktree.set(WT_Z, [zNote1])
    harness.seedPending(WT_X, [toSnapshot(v1)])
    harness.seedPending(WT_Z, [toSnapshot(zNote1)])

    seedPairedBaseStore([makeWorktree(WT_Y, []), makeWorktree(WT_Z, [zNote1])], WT_Y)
    const gatedRoutes = new Set<string>([WT_Y])
    registerPairedRoutes(gatedRoutes)
    const stop = installWindowNoteCleanup()
    cleanups.push(stop)

    // 1. Early notice for X, then share is revoked before X hydrates.
    harness.emit(makeDisplay(WT_X))
    setWindowOwnershipSnapshot(
      { claims: [], ownerByWorkspace: { [workspaceIdentityOf(HOST_ID, WT_X)]: 'win-other' } },
      { hydrated: true }
    )
    const zBarrier1 = harness.waitForConfirmed(WT_Z)
    gatedRoutes.add(WT_X)
    gatedRoutes.add(WT_Z)
    useAppStore.setState({
      worktreesByRepo: {
        [REPO]: [makeWorktree(WT_Y, []), makeWorktree(WT_X, [v1]), makeWorktree(WT_Z, [zNote1])]
      },
      layoutByWorktree: {
        [WT_X]: { type: 'leaf', groupId: 'g-x' },
        [WT_Z]: { type: 'leaf', groupId: 'g-z-1' }
      }
    })
    harness.emit(makeDisplay(WT_Z))
    await zBarrier1
    expect(hostState.writes.filter((w) => w.worktreeId === WT_X)).toEqual([])
    expect(hostState.notesByWorktree.get(WT_X)).toEqual([v1])

    // 2. Cross-generation: notice carries rt-1/rev 1 while X hydrates under rt-2/rev 2.
    cleanups.pop()?.()
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
    gatedRoutes.delete(WT_X)
    gatedRoutes.delete(WT_Z)
    hostState.notesByWorktree.set(WT_Z, [zNote2])
    seedPairedBaseStore([makeWorktree(WT_Y, []), makeWorktree(WT_Z, [zNote2])], WT_Y)
    const stop2 = installWindowNoteCleanup()
    cleanups.push(stop2)
    harness.emit(makeDisplay(WT_X, { pairingRevision: 1, runtimeId: 'rt-1', epoch: 'ep-1' }))
    hostState.server = { pairingRevision: 2, runtimeId: 'rt-2', epoch: 'ep-2' }
    const zBarrier2 = harness.waitForConfirmed(WT_Z)
    gatedRoutes.add(WT_X)
    gatedRoutes.add(WT_Z)
    harness.seedPending(WT_Z, [toSnapshot(zNote2)])
    useAppStore.setState({
      runtimeEnvironments: [makePairedEnvironment('rt-2', 2)],
      runtimeStatusByEnvironmentId: new Map([[ENV, makeRuntimeStatus('rt-2', 2)]]),
      worktreesByRepo: {
        [REPO]: [makeWorktree(WT_Y, []), makeWorktree(WT_X, [v1]), makeWorktree(WT_Z, [zNote2])]
      },
      layoutByWorktree: {
        [WT_X]: { type: 'leaf', groupId: 'g-x-2' },
        [WT_Z]: { type: 'leaf', groupId: 'g-z-2' }
      }
    })
    harness.emit(makeDisplay(WT_Z))
    await zBarrier2
    expect(hostState.writes.filter((w) => w.worktreeId === WT_X)).toEqual([])
    expect(hostState.notesByWorktree.get(WT_X)).toEqual([v1])

    // 3. Disposal: early notice arrives, cleanup is disposed, then X hydrates -> no host writes.
    cleanups.pop()?.()
    gatedRoutes.delete(WT_X)
    seedPairedBaseStore([makeWorktree(WT_Y, [])], WT_Y)
    const stop3 = installWindowNoteCleanup()
    harness.emit(makeDisplay(WT_X))
    stop3()
    gatedRoutes.add(WT_X)
    useAppStore.setState({
      worktreesByRepo: { [REPO]: [makeWorktree(WT_Y, []), makeWorktree(WT_X, [v1])] },
      layoutByWorktree: { [WT_X]: { type: 'leaf', groupId: 'g-x-3' } }
    })
    await Promise.resolve()
    expect(hostState.writes.filter((w) => w.worktreeId === WT_X)).toEqual([])
  })

  it('keeps resolveWindowNoteOwner signature and enforces share and revocation', () => {
    const v1 = makeNote('a', 'Delivered V1', WT_X)
    seedPairedBaseStore([makeWorktree(WT_X, [v1])], WT_Y)
    registerPairedRoutes(new Set([WT_X]))
    const display = makeDisplay(WT_X)

    const resolved = resolveWindowNoteOwner(useAppStore.getState(), display)
    expect(resolved).toEqual({
      kind: 'worktree',
      worktreeId: WT_X,
      authority: { at: 'local', endpoint: { kind: 'environment', environmentId: ENV } }
    })
    expect(resolveWindowNoteOwner(useAppStore.getState(), display, 'wrong-owner-key')).toBeNull()

    useAppStore.setState({
      runtimeStatusByEnvironmentId: new Map([
        [ENV, makeRuntimeStatus('rt-1', 1, { verification: 'blocked' })]
      ])
    })
    expect(resolveWindowNoteOwner(useAppStore.getState(), display)).toBeNull()
  })

  it('drains concurrent B arriving while A host cleanup is in flight on inactive X', async () => {
    const harness = createReservationHarness()
    stubWindowWith(harness.api)
    const a = makeNote('a', 'Delivered A', WT_X)
    const b = makeNote('b', 'Delivered B', WT_X)
    const unsentV2 = makeNote('v2', 'Unsent V2', WT_X)
    const zNote = makeNote('z1', 'Barrier Z', WT_Z)
    hostState.notesByWorktree.set(WT_X, [a, b, unsentV2])
    hostState.notesByWorktree.set(WT_Z, [zNote])
    harness.seedPending(WT_X, [toSnapshot(a)])
    harness.seedPending(WT_Z, [toSnapshot(zNote)])

    const aWriteStarted = Promise.withResolvers<void>()
    const releaseAWrite = Promise.withResolvers<void>()
    hostState.writeGate = async (worktreeId, snapshots) => {
      if (worktreeId === WT_X && snapshots?.some((snap) => snap.id === 'a')) {
        aWriteStarted.resolve()
        await releaseAWrite.promise
      }
    }

    seedPairedBaseStore(
      [makeWorktree(WT_Y, []), makeWorktree(WT_X, [a, b, unsentV2]), makeWorktree(WT_Z, [zNote])],
      WT_Y
    )
    const gatedRoutes = new Set<string>([WT_Y, WT_X])
    registerPairedRoutes(gatedRoutes)
    cleanups.push(installWindowNoteCleanup())

    await aWriteStarted.promise
    harness.addPending(WT_X, [toSnapshot(b)])
    harness.emit(makeDisplay(WT_X))

    const xSettledEmpty = harness.waitForEmptyQuery(WT_X)
    releaseAWrite.resolve()
    await xSettledEmpty

    expect(useAppStore.getState().activeWorktreeId).toBe(WT_Y)
    expect(hostState.notesByWorktree.get(WT_X)?.map((n) => [n.id, n.body, n.sentAt])).toEqual([
      ['v2', 'Unsent V2', undefined]
    ])
    const xRow = useAppStore.getState().worktreesByRepo[REPO]?.find((w) => w.id === WT_X)
    expect(xRow?.diffComments?.map((n) => [n.id, n.body, n.sentAt])).toEqual([
      ['v2', 'Unsent V2', undefined]
    ])
    expect(harness.pendingFor(WT_X)).toEqual([])
    const xWrites = hostState.writes.filter((w) => w.worktreeId === WT_X)
    expect(xWrites.map((w) => w.deliveredSnapshots?.map((s) => s.id))).toEqual([['a'], ['b']])
    const queriesAfterSettle = harness.queryCountFor(WT_X)

    // Drain barrier Z and trigger unrelated ownership/layout churn to confirm X stops writing.
    const zEmpty = harness.waitForEmptyQuery(WT_Z)
    gatedRoutes.add(WT_Z)
    useAppStore.setState({
      layoutByWorktree: {
        ...useAppStore.getState().layoutByWorktree,
        [WT_Y]: { type: 'leaf', groupId: 'g-y-concurrent' },
        [WT_Z]: { type: 'leaf', groupId: 'g-z-concurrent' }
      }
    })
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
    harness.emit(makeDisplay(WT_Z))
    await zEmpty

    expect(hostState.writes.filter((w) => w.worktreeId === WT_X)).toHaveLength(2)
    expect(harness.queryCountFor(WT_X)).toBe(queriesAfterSettle)
  })

  it('stops mid-drain on revocation and does not spin when confirm makes no progress', async () => {
    const harness = createReservationHarness()
    stubWindowWith(harness.api)
    const a = makeNote('a', 'Delivered A', WT_X)
    const zNote1 = makeNote('z1', 'Barrier Z 1', WT_Z)
    const zNote2 = makeNote('z2', 'Barrier Z 2', WT_Z)
    hostState.notesByWorktree.set(WT_X, [a])
    hostState.notesByWorktree.set(WT_Z, [zNote1])
    harness.seedPending(WT_X, [toSnapshot(a)])
    harness.seedPending(WT_Z, [toSnapshot(zNote1)])

    const aWriteStarted = Promise.withResolvers<void>()
    const releaseAWrite = Promise.withResolvers<void>()
    hostState.writeGate = async (worktreeId) => {
      if (worktreeId === WT_X) {
        aWriteStarted.resolve()
        await releaseAWrite.promise
      }
    }

    seedPairedBaseStore(
      [makeWorktree(WT_Y, []), makeWorktree(WT_X, [a]), makeWorktree(WT_Z, [zNote1])],
      WT_Y
    )
    const gatedRoutes = new Set<string>([WT_Y, WT_X])
    registerPairedRoutes(gatedRoutes)
    cleanups.push(installWindowNoteCleanup())

    await aWriteStarted.promise
    setWindowOwnershipSnapshot(
      { claims: [], ownerByWorkspace: { [workspaceIdentityOf(HOST_ID, WT_X)]: 'win-other' } },
      { hydrated: true }
    )
    releaseAWrite.resolve()

    const zBarrier1 = harness.waitForEmptyQuery(WT_Z)
    gatedRoutes.add(WT_Z)
    useAppStore.setState({
      layoutByWorktree: { [WT_Z]: { type: 'leaf', groupId: 'g-z-revoke' } }
    })
    harness.emit(makeDisplay(WT_Z))
    await zBarrier1

    expect(harness.confirmCountFor(WT_X)).toBe(0)
    expect(harness.queryCountFor(WT_X)).toBe(1)

    // No-progress guard: confirm returns ok without removing A -> re-queries once and stops.
    cleanups.pop()?.()
    hostState.writeGate = null
    hostState.writes.length = 0
    hostState.notesByWorktree.set(WT_X, [a])
    hostState.notesByWorktree.set(WT_Z, [zNote2])
    harness.setIgnoreConfirmRemoval(true)
    harness.seedPending(WT_X, [toSnapshot(a)])
    harness.seedPending(WT_Z, [toSnapshot(zNote2)])
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
    gatedRoutes.delete(WT_Z)
    seedPairedBaseStore(
      [makeWorktree(WT_Y, []), makeWorktree(WT_X, [a]), makeWorktree(WT_Z, [zNote2])],
      WT_Y
    )

    const xTwoQueries = harness.waitForQueryCount(WT_X, harness.queryCountFor(WT_X) + 2)
    cleanups.push(installWindowNoteCleanup())
    await xTwoQueries

    const writesAfterStop = hostState.writes.filter((w) => w.worktreeId === WT_X).length
    const queriesAfterStop = harness.queryCountFor(WT_X)
    harness.setIgnoreConfirmRemoval(false)
    const zBarrier2 = harness.waitForEmptyQuery(WT_Z)
    gatedRoutes.add(WT_Z)
    useAppStore.setState({
      layoutByWorktree: { [WT_Z]: { type: 'leaf', groupId: 'g-z-noprogress' } }
    })
    harness.emit(makeDisplay(WT_Z))
    await zBarrier2

    expect(writesAfterStop).toBe(1)
    expect(hostState.writes.filter((w) => w.worktreeId === WT_X)).toHaveLength(1)
    expect(harness.queryCountFor(WT_X)).toBe(queriesAfterStop)
  })
})
