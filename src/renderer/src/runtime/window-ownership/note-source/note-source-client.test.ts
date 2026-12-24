import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  diffCommentSendKey,
  holdNotesForSend
} from '@/components/notes/delivery/notes-send-in-flight'
import {
  formatMarkdownReviewNotes,
  type MarkdownReviewNote
} from '@/lib/editor/markdown/review-notes/markdown-review-notes'
import { setWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import {
  noteLegacyLayoutEnvironments,
  provideServerLayoutApplyRoutes
} from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import { createTestStore } from '@/store/testing/app-store-test-fixture'
import type { Worktree } from '../../../../../shared/worktree/types'
import { SELF_LOCAL_AUTHORITY } from '../../../../../shared/execution-host/host-authority'
import { formatDiffComments } from '../../../../../shared/file-review/diff-comments-format'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import {
  noteReservationReleaseRequestSchema,
  type NoteReservationMutationResult,
  type NoteReservationQueryRequest,
  type NoteReservationQueryResult,
  type NoteReservationReleaseRequest
} from '../../../../../shared/window-ownership/window-note-reservation'
import {
  windowRequestSchema,
  type NoteCandidate,
  type WindowReceipt,
  type WindowRequest
} from '../../../../../shared/window-ownership/window-request'
import {
  isTerminalLeafId,
  type TerminalLeafId
} from '../../../../../shared/workspace-layout/stable-pane-id'
import {
  acquireNoteTargetDiscoverySession,
  buildDeliverNotesRequest,
  captureNoteDeliveryBatch,
  deliverCapturedNoteBatch,
  disposeNoteTargetDiscoverySession,
  findDesktopNoteTargetBySelectionKey,
  formatDeliveredNotesPrompt,
  getNoteDeliveryStatus,
  getNoteTargetDiscoverySnapshot,
  normalizeDesktopNoteTargets,
  refreshNoteTargetDiscoverySession,
  refreshOwnerReservations,
  releaseUnconfirmedNoteEntries,
  resetNoteReservationClientForTests,
  resetNoteTargetDiscoverySessionsForTests,
  resolveNoteSourceRoutingMode,
  resolveWindowDisplayForDiffCommentOwner,
  verifyCapturedNoteBatchBeforeSend,
  type CapturedNoteBatch,
  type DesktopNoteTargetItem,
  type NoteOwnerDisplay
} from './index'
import {
  readOwnerBucketSnapshot,
  subscribeOwnerReservationBucket
} from './note-source-reservations-store'

vi.mock('sonner', () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), loading: vi.fn() }
}))

const REPO = 'repo-1'
const WT = `${REPO}::/work/feature`
const LOCAL_OWNER: DiffCommentOwner = {
  kind: 'worktree',
  worktreeId: WT,
  authority: SELF_LOCAL_AUTHORITY
}
const SSH_OWNER: DiffCommentOwner = {
  kind: 'worktree',
  worktreeId: WT,
  authority: { at: 'ssh:box', endpoint: { kind: 'self' } }
}
const PAIRED_NESTED_SSH_OWNER: DiffCommentOwner = {
  kind: 'worktree',
  worktreeId: WT,
  authority: { at: 'ssh:nested', endpoint: { kind: 'environment', environmentId: 'env-1' } }
}
const FOLDER_OWNER: DiffCommentOwner = {
  kind: 'folder',
  worktreeId: 'folder:f1',
  executionHostId: 'local',
  runtimeEnvironmentId: null
}

function makeNote(overrides: Partial<DiffComment> = {}): DiffComment {
  return {
    id: 'n1',
    worktreeId: WT,
    filePath: 'src/app.ts',
    lineNumber: 12,
    body: 'Fix null handling',
    createdAt: 100,
    side: 'modified',
    ...overrides
  }
}

function makeLeafId(raw: string): TerminalLeafId {
  if (!isTerminalLeafId(raw)) {
    throw new Error(`Invalid test leafId: ${raw}`)
  }
  return raw
}

function makeSessionCandidate(
  entityId: string,
  name = 'Codex',
  tabId = 'tab-remote'
): NoteCandidate & { windowKey: string } {
  return { windowKey: 'win-2', tabId, name, target: { kind: 'agent-session', entityId } }
}

function makeTerminalCandidate(
  name: string,
  leaf: string,
  ptyId: string,
  handle: string
): NoteCandidate & { windowKey: string } {
  return {
    windowKey: 'win-2',
    tabId: 'tab-1',
    name,
    target: { kind: 'terminal', leafId: makeLeafId(leaf), ptyId, handle, incarnationId: 'inc-1' }
  }
}

function targetsReceipt(entityId: string, name: string, partial = false): WindowReceipt {
  return { status: 'targets', items: [makeSessionCandidate(entityId, name)], partial }
}

function unconfirmedItem(noteId: string, releaseId: string, matchesCallerNote: boolean) {
  return {
    noteId,
    state: 'unconfirmed' as const,
    stage: 'pasted' as const,
    matchesCallerNote,
    releaseId
  }
}

const COMPLETED_RECEIPT = {
  status: 'completed' as const,
  stage: 'recorded' as const,
  windowKey: 'win-2',
  tabId: 'tab-remote'
}
const PENDING_CLEANUP_ITEM = {
  noteId: 'n1',
  state: 'pending_cleanup' as const,
  stage: 'recorded' as const,
  matchesCallerNote: true
}

function pairedDisplay(epoch: string, pairingRevision = 7): NoteOwnerDisplay {
  return {
    hostId: 'runtime:env-1',
    workspaceKey: WT,
    server: { pairingRevision, runtimeId: 'rt-1', epoch }
  }
}

function openNoteTargetMode(
  store: ReturnType<typeof createWorktreeStore>,
  id: string,
  sessionId: string,
  owner: DiffCommentOwner,
  display: NoteOwnerDisplay,
  batch: CapturedNoteBatch,
  note: DiffComment
): void {
  store.getState().openAgentSendPopoverTargetMode({
    id,
    worktreeId: WT,
    source: 'diff-notes',
    prompt: formatDiffComments([note]),
    label: '1 note',
    launchSource: 'notes_send',
    noteDelivery: { sessionId, owner, ownerKey: diffCommentOwnerKey(owner), display, batch }
  })
}

function createWorktreeStore(diffComments: DiffComment[], extra: Partial<Worktree> = {}) {
  const store = createTestStore()
  const wt: Worktree = {
    id: WT,
    repoId: REPO,
    path: '/work/feature',
    head: 'abc',
    branch: 'refs/heads/feature',
    isBare: false,
    isMainWorktree: false,
    displayName: 'feature',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    hostId: 'local',
    diffComments,
    ...extra
  }
  store.setState({ worktreesByRepo: { [REPO]: [wt] } })
  return store
}

function attachPairedRoute(
  getServer: () => {
    environmentId: string
    pairingRevision: number
    runtimeId: string
    epoch?: string
  }
): () => void {
  return provideServerLayoutApplyRoutes('env-1', (worktreeId) =>
    worktreeId === WT
      ? {
          environmentId: 'env-1',
          editorServer: getServer(),
          serverTabId: (id) => id,
          desktopTabId: (id) => id,
          redraw: () => {}
        }
      : null
  )
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

type MockOwnershipHandles = {
  listNoteTargets: ReturnType<
    typeof vi.fn<(req: Extract<WindowRequest, { op: 'listNoteTargets' }>) => Promise<WindowReceipt>>
  >
  deliverNotes: ReturnType<
    typeof vi.fn<(req: Extract<WindowRequest, { op: 'deliverNotes' }>) => Promise<WindowReceipt>>
  >
  query: ReturnType<
    typeof vi.fn<(req: NoteReservationQueryRequest) => Promise<NoteReservationQueryResult>>
  >
  releaseUnconfirmed: ReturnType<
    typeof vi.fn<(req: NoteReservationReleaseRequest) => Promise<NoteReservationMutationResult>>
  >
}

function installOwnershipBridge(
  overrides: Partial<MockOwnershipHandles> = {}
): MockOwnershipHandles {
  let reqId = 0
  const handles: MockOwnershipHandles = {
    listNoteTargets:
      overrides.listNoteTargets ??
      vi.fn(async () => ({ status: 'targets' as const, items: [], partial: false })),
    deliverNotes: overrides.deliverNotes ?? vi.fn(async () => COMPLETED_RECEIPT),
    query: overrides.query ?? vi.fn(async () => ({ ok: true as const, revision: 1, items: [] })),
    releaseUnconfirmed:
      overrides.releaseUnconfirmed ?? vi.fn(async () => ({ ok: true as const, revision: 2 }))
  }
  vi.stubGlobal('window', {
    api: {
      ownership: {
        windowKey: 'main',
        windowKind: 'main',
        requests: {
          nextId: () => ++reqId,
          listNoteTargets: handles.listNoteTargets,
          deliverNotes: handles.deliverNotes,
          listen: () => () => {}
        },
        noteReservations: {
          query: handles.query,
          releaseUnconfirmed: handles.releaseUnconfirmed,
          confirmCleaned: vi.fn(async () => ({ ok: true as const, revision: 1 })),
          onChanged: () => () => {}
        }
      }
    }
  })
  setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
  return handles
}

describe('WP6d note-source invariants', () => {
  let detachRoute: (() => void) | null = null

  beforeEach(() => {
    installOwnershipBridge()
  })

  afterEach(() => {
    detachRoute?.()
    detachRoute = null
    noteLegacyLayoutEnvironments(new Set())
    resetNoteTargetDiscoverySessionsForTests()
    resetNoteReservationClientForTests()
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} })
    vi.unstubAllGlobals()
  })

  it('resolves exact WindowRequest.display and separates single-window from temporarily unavailable paired routes', () => {
    expect(resolveWindowDisplayForDiffCommentOwner(LOCAL_OWNER)).toEqual({
      ok: true,
      display: { hostId: 'local', workspaceKey: WT }
    })
    expect(resolveWindowDisplayForDiffCommentOwner(SSH_OWNER)).toEqual({
      ok: true,
      display: { hostId: 'ssh:box', workspaceKey: WT }
    })

    // Paired route temporarily absent (not marked legacy) MUST be desktop-unavailable, never single-window.
    expect(resolveNoteSourceRoutingMode(PAIRED_NESTED_SSH_OWNER)).toEqual({
      mode: 'desktop-unavailable',
      reason: 'paired_route_unavailable'
    })

    // Verified legacy paired host uses single-window mode.
    noteLegacyLayoutEnvironments(new Set(['env-1']))
    expect(resolveNoteSourceRoutingMode(PAIRED_NESTED_SSH_OWNER)).toEqual({
      mode: 'single-window',
      reason: 'legacy_paired_host'
    })

    // Active paired route provides exact editorServer pairingRevision/runtimeId/epoch without leaking environmentId.
    const server = { environmentId: 'env-1', pairingRevision: 7, runtimeId: 'rt-1', epoch: 'ep-1' }
    detachRoute = attachPairedRoute(() => server)
    const paired = resolveNoteSourceRoutingMode(PAIRED_NESTED_SSH_OWNER)
    expect(paired).toEqual({
      mode: 'desktop-multi-window',
      ownerKey: diffCommentOwnerKey(PAIRED_NESTED_SSH_OWNER),
      display: pairedDisplay('ep-1')
    })
    if (paired.mode === 'desktop-multi-window') {
      expect('environmentId' in (paired.display.server ?? {})).toBe(false)
    }

    const single = (reason: string) => ({ mode: 'single-window', reason })
    expect(resolveNoteSourceRoutingMode(FOLDER_OWNER)).toEqual(single('folder'))
    expect(resolveNoteSourceRoutingMode(LOCAL_OWNER, { isWebClient: () => true })).toEqual(
      single('web')
    )
    expect(resolveNoteSourceRoutingMode(LOCAL_OWNER, { hasDesktopRequests: () => false })).toEqual(
      single('non_desktop')
    )
  })

  it('captures strict 8-field snapshots with lineNumber 0 and markdown fallbackExcerpts matching original formatting', () => {
    const wholeFile = makeNote({
      id: 'whole',
      lineNumber: 0,
      body: 'File-level note',
      scope: 'unstaged',
      oldPath: 'src/old.ts',
      diffIdentity: 'diff-1'
    })
    const diffBatch = captureNoteDeliveryBatch({
      owner: LOCAL_OWNER,
      notes: [wholeFile],
      format: 'diff'
    })
    expect(diffBatch).not.toBeNull()
    expect(Object.keys(diffBatch!.notes[0]).sort()).toEqual([
      'body',
      'filePath',
      'id',
      'lineNumber'
    ])
    expect(diffBatch!.notes[0].lineNumber).toBe(0)
    expect(formatDeliveredNotesPrompt({ notes: diffBatch!.notes, format: 'diff' })).toBe(
      formatDiffComments([wholeFile])
    )

    const mdContent = '# Architecture\n\nSecond paragraph line.\nThird line.'
    const mdNoSelection: MarkdownReviewNote = {
      ...makeNote({
        id: 'md-1',
        filePath: 'docs/plan.md',
        lineNumber: 3,
        body: 'Clarify this sentence'
      }),
      source: 'markdown'
    }
    const mdWithSelection: MarkdownReviewNote = {
      ...makeNote({
        id: 'md-2',
        filePath: 'docs/plan.md',
        lineNumber: 1,
        selectedText: 'Architecture',
        body: 'Rename heading'
      }),
      source: 'markdown'
    }
    const mdBatch = captureNoteDeliveryBatch({
      owner: LOCAL_OWNER,
      notes: [mdNoSelection, mdWithSelection],
      format: 'markdown',
      markdownContent: mdContent
    })
    expect(mdBatch).not.toBeNull()
    expect(Object.keys(mdBatch!.fallbackExcerpts ?? {})).toEqual(['md-1'])
    expect(mdBatch!.notes[0].selectedText).toBeUndefined()
    expect(
      formatDeliveredNotesPrompt({
        notes: mdBatch!.notes,
        format: mdBatch!.format,
        fallbackExcerpts: mdBatch!.fallbackExcerpts
      })
    ).toBe(formatMarkdownReviewNotes([mdNoSelection, mdWithSelection], mdContent))

    const request = buildDeliverNotesRequest({
      id: 1,
      budgetMs: 15000,
      display: { hostId: 'local', workspaceKey: WT },
      target: { kind: 'agent-session', entityId: 'sess-1' },
      batch: mdBatch!
    })
    expect(request).not.toBeNull()
    expect(windowRequestSchema.safeParse(request).success).toBe(true)
  })

  it('refuses the whole batch on any version drift, deletion, sentAt, or overlap without silently dropping notes', async () => {
    const n1 = makeNote({ id: 'n1', body: 'First' })
    const n2 = makeNote({ id: 'n2', body: 'Second', updatedAt: 5 })
    const batch = captureNoteDeliveryBatch({ owner: LOCAL_OWNER, notes: [n1, n2], format: 'diff' })!

    expect(verifyCapturedNoteBatchBeforeSend([n1, n2], batch, () => null)).toEqual({ ok: true })
    const stale = { ok: false, reason: 'stale_selection' }
    expect(
      verifyCapturedNoteBatchBeforeSend([n1, { ...n2, updatedAt: 6 }], batch, () => null)
    ).toEqual(stale)
    expect(verifyCapturedNoteBatchBeforeSend([n1], batch, () => null)).toEqual(stale)
    expect(
      verifyCapturedNoteBatchBeforeSend([n1, { ...n2, sentAt: 99 }], batch, () => null)
    ).toEqual(stale)
    expect(
      verifyCapturedNoteBatchBeforeSend([n1, n2], batch, (_o, n) =>
        n.id === 'n2' ? 'unconfirmed' : null
      )
    ).toEqual({ ok: false, reason: 'reserved_unconfirmed' })

    const deferred = Promise.withResolvers<void>()
    holdNotesForSend([diffCommentSendKey(LOCAL_OWNER, n1)], deferred.promise)
    try {
      expect(verifyCapturedNoteBatchBeforeSend([n1, n2], batch, () => null)).toEqual({
        ok: false,
        reason: 'reserved_in_flight'
      })
    } finally {
      deferred.resolve()
      await flushMicrotasks()
    }
  })

  it('reuses targets per open instance, ignores stale results after dispose/refresh, and preserves terminal identity', async () => {
    const first = Promise.withResolvers<WindowReceipt>()
    const second = Promise.withResolvers<WindowReceipt>()
    let call = 0
    const handles = installOwnershipBridge({
      listNoteTargets: vi.fn(() => {
        call += 1
        return call === 1 ? first.promise : second.promise
      })
    })
    const display = { hostId: 'local' as const, workspaceKey: WT }
    const ownerKey = diffCommentOwnerKey(LOCAL_OWNER)
    acquireNoteTargetDiscoverySession('menu-1', { owner: LOCAL_OWNER, ownerKey, display })
    acquireNoteTargetDiscoverySession('menu-1', { owner: LOCAL_OWNER, ownerKey, display })
    expect(handles.listNoteTargets).toHaveBeenCalledTimes(1)

    // Refresh supersedes first in-flight response.
    refreshNoteTargetDiscoverySession('menu-1', LOCAL_OWNER)
    expect(handles.listNoteTargets).toHaveBeenCalledTimes(2)

    const splitA = makeTerminalCandidate(
      'Claude left',
      '11111111-1111-4111-8111-111111111111',
      'pty-1',
      'h-1'
    )
    const splitB = makeTerminalCandidate(
      'Claude right',
      '22222222-2222-4222-8222-222222222222',
      'pty-2',
      'h-2'
    )
    second.resolve({ status: 'targets', items: [splitA, splitB, splitA], partial: true })
    await flushMicrotasks()

    // Stale first response resolving late must be ignored.
    first.resolve({ status: 'targets', items: [], partial: false })
    await flushMicrotasks()

    const snap = getNoteTargetDiscoverySnapshot('menu-1')
    expect(snap.status).toBe('ready')
    expect(snap.partial).toBe(true)
    expect(snap.items).toHaveLength(2)
    expect(snap.items[0].targetKey).not.toBe(snap.items[1].targetKey)

    disposeNoteTargetDiscoverySession('menu-1')
    expect(getNoteTargetDiscoverySnapshot('menu-1').items).toEqual([])
  })

  it('handles completed, unconfirmed, refused, and failed deliverNotes without auto-resend or legacy cleanup', async () => {
    const n1 = makeNote({ id: 'n1' })
    const batch = captureNoteDeliveryBatch({ owner: LOCAL_OWNER, notes: [n1], format: 'diff' })!
    const store = createWorktreeStore([n1])
    const [targetItem] = normalizeDesktopNoteTargets(
      [makeSessionCandidate('sess-remote', 'Codex', 'tab-2')],
      { hostId: 'local', workspaceKey: WT }
    )
    const ownerKey = diffCommentOwnerKey(LOCAL_OWNER)
    const unsub = subscribeOwnerReservationBucket({
      owner: LOCAL_OWNER,
      ownerKey,
      token: Symbol('test'),
      getNotes: () => [n1],
      onChange: () => {}
    })
    const send = () =>
      deliverCapturedNoteBatch({ batch, targetItem, getState: () => store.getState() })
    try {
      const refusedDispatchIds: number[] = []
      installOwnershipBridge({
        deliverNotes: vi.fn(async (req) => {
          refusedDispatchIds.push(req.id)
          return {
            status: 'notExecuted' as const,
            reason: 'busy' as const,
            noteConflict: 'unconfirmed' as const
          }
        })
      })
      expect(await send()).toEqual({
        kind: 'not_executed',
        reason: 'busy',
        noteConflict: 'unconfirmed'
      })
      expect(refusedDispatchIds).toEqual([1])
      expect(store.getState().worktreesByRepo[REPO][0].diffComments).toEqual([n1])

      const failedDispatchIds: number[] = []
      installOwnershipBridge({
        deliverNotes: vi.fn(async (req) => {
          failedDispatchIds.push(req.id)
          throw new Error('ipc channel closed')
        }),
        query: vi.fn(async () => {
          throw new Error('query channel also closed')
        })
      })
      // Post-dispatch invoke error MUST stay unconfirmed and keep anti-duplicate lock while query fails.
      expect(await send()).toEqual({
        kind: 'unconfirmed',
        stage: 'dispatched',
        reason: 'ipc_error'
      })
      expect(getNoteDeliveryStatus(LOCAL_OWNER, n1)).toEqual({
        state: 'unconfirmed',
        stage: 'dispatched'
      })
      expect(await send()).toEqual({ kind: 'batch_invalid', reason: 'reserved_unconfirmed' })
      expect(failedDispatchIds).toEqual([1])
      expect(store.getState().worktreesByRepo[REPO][0].diffComments).toEqual([n1])

      // Once IPC recovers, authoritative query exposes exact Main releaseId so user can inspect and unlock.
      let recoveredReleased = false
      installOwnershipBridge({
        query: vi.fn(async () => ({
          ok: true as const,
          revision: recoveredReleased ? 2 : 1,
          items: recoveredReleased ? [] : [unconfirmedItem('n1', 'rel-after-drop', true)]
        })),
        releaseUnconfirmed: vi.fn(async (req) => {
          expect(req.releases).toEqual([{ noteId: 'n1', releaseId: 'rel-after-drop' }])
          recoveredReleased = true
          return { ok: true as const, revision: 2 }
        })
      })
      expect(await refreshOwnerReservations(LOCAL_OWNER, { force: true })).toBe(true)
      const recoveredStatus = getNoteDeliveryStatus(LOCAL_OWNER, n1)
      expect(recoveredStatus).toEqual({
        state: 'unconfirmed',
        stage: 'pasted',
        release: { noteId: 'n1', releaseId: 'rel-after-drop', stage: 'pasted' }
      })
      expect(await releaseUnconfirmedNoteEntries(LOCAL_OWNER, [recoveredStatus!.release!])).toEqual(
        { ok: true, revision: 2 }
      )
      expect(getNoteDeliveryStatus(LOCAL_OWNER, n1)).toBeNull()

      let mainState: 'none' | 'unconfirmed' | 'pending_cleanup' = 'none'
      let mainRev = 2
      let deliverMode: 'unknown' | 'completed' = 'unknown'
      installOwnershipBridge({
        deliverNotes: vi.fn(async () => {
          mainRev += 1
          if (deliverMode === 'unknown') {
            mainState = 'unconfirmed'
            return {
              status: 'unknown' as const,
              stage: 'pasted' as const,
              reason: 'timeout' as const
            }
          }
          mainState = 'pending_cleanup'
          return {
            status: 'completed' as const,
            stage: 'recorded' as const,
            windowKey: 'win-2',
            tabId: 'tab-2'
          }
        }),
        query: vi.fn(async () => ({
          ok: true as const,
          revision: mainRev,
          items:
            mainState === 'unconfirmed'
              ? [unconfirmedItem('n1', 'rel-pasted', true)]
              : mainState === 'pending_cleanup'
                ? [PENDING_CLEANUP_ITEM]
                : []
        })),
        releaseUnconfirmed: vi.fn(async () => {
          mainRev += 1
          mainState = 'none'
          return { ok: true as const, revision: mainRev }
        })
      })
      expect(await send()).toEqual({ kind: 'unconfirmed', stage: 'pasted', reason: 'timeout' })
      await flushMicrotasks()
      expect(getNoteDeliveryStatus(LOCAL_OWNER, n1)).toEqual({
        state: 'unconfirmed',
        stage: 'pasted',
        release: { noteId: 'n1', releaseId: 'rel-pasted', stage: 'pasted' }
      })

      expect(
        await releaseUnconfirmedNoteEntries(LOCAL_OWNER, [
          { noteId: 'n1', releaseId: 'rel-pasted' }
        ])
      ).toEqual({ ok: true, revision: 4 })
      expect(getNoteDeliveryStatus(LOCAL_OWNER, n1)).toBeNull()

      deliverMode = 'completed'
      expect(await send()).toEqual({
        kind: 'delivered',
        stage: 'recorded',
        windowKey: 'win-2',
        tabId: 'tab-2'
      })
      expect(store.getState().worktreesByRepo[REPO][0].diffComments).toEqual([n1])
      expect(getNoteDeliveryStatus(LOCAL_OWNER, n1)?.state).toBe('pending_cleanup')
    } finally {
      unsub()
    }
  })

  it('unlocks exact prior V1 unconfirmed releaseId without blocking V2 or substituting newer releaseIds', async () => {
    const v2 = makeNote({ id: 'n1', body: 'Edited V2 body', updatedAt: 20 })
    const ownerKey = diffCommentOwnerKey(LOCAL_OWNER)
    const releasedPayloads: NoteReservationReleaseRequest[] = []
    let activeReleaseId: string | null = 'rel-v1'

    installOwnershipBridge({
      query: vi.fn(async () => ({
        ok: true as const,
        revision: activeReleaseId ? 3 : 4,
        items: activeReleaseId ? [unconfirmedItem('n1', activeReleaseId, false)] : []
      })),
      releaseUnconfirmed: vi.fn(async (req) => {
        releasedPayloads.push(req)
        expect(noteReservationReleaseRequestSchema.safeParse(req).success).toBe(true)
        if (req.releases.some((entry) => entry.releaseId !== activeReleaseId)) {
          return { ok: false as const, reason: 'not_found' as const }
        }
        activeReleaseId = null
        return { ok: true as const, revision: 4 }
      })
    })

    const unsub = subscribeOwnerReservationBucket({
      owner: LOCAL_OWNER,
      ownerKey,
      token: Symbol('v1-v2'),
      getNotes: () => [v2],
      onChange: () => {}
    })
    try {
      await flushMicrotasks()
      // V2 must NOT be blocked or shown as unconfirmed/delivered while old V1 is unconfirmed.
      expect(getNoteDeliveryStatus(LOCAL_OWNER, v2)).toBeNull()
      const batchV2 = captureNoteDeliveryBatch({ owner: LOCAL_OWNER, notes: [v2], format: 'diff' })!
      expect(
        verifyCapturedNoteBatchBeforeSend(
          [v2],
          batchV2,
          (o, n) => getNoteDeliveryStatus(o, n)?.state ?? null
        )
      ).toEqual({ ok: true })

      const prior = readOwnerBucketSnapshot(ownerKey).priorById?.get('n1') ?? []
      expect(prior).toEqual([{ noteId: 'n1', releaseId: 'rel-v1', stage: 'pasted' }])

      // Simulate same-version resend race: Main now holds rel-v2 while user inspected rel-v1.
      activeReleaseId = 'rel-v2'
      const staleOutcome = await releaseUnconfirmedNoteEntries(LOCAL_OWNER, prior)
      expect(staleOutcome).toEqual({ ok: false, reason: 'not_found' })
      // Must send the exact inspected releaseId ('rel-v1'), never substitute 'rel-v2' or legacy notes.
      expect(releasedPayloads[0]).toEqual({
        v: 1,
        display: { hostId: 'local', workspaceKey: WT },
        ownerKey,
        releases: [{ noteId: 'n1', releaseId: 'rel-v1' }]
      })
      expect('notes' in releasedPayloads[0]).toBe(false)

      // After refresh, inspecting and releasing 'rel-v2' succeeds cleanly.
      const refreshedPrior = readOwnerBucketSnapshot(ownerKey).priorById?.get('n1') ?? []
      expect(refreshedPrior).toEqual([{ noteId: 'n1', releaseId: 'rel-v2', stage: 'pasted' }])
      const okOutcome = await releaseUnconfirmedNoteEntries(LOCAL_OWNER, refreshedPrior)
      expect(okOutcome).toEqual({ ok: true, revision: 4 })
      expect(readOwnerBucketSnapshot(ownerKey).priorById?.get('n1')).toBeUndefined()
    } finally {
      unsub()
    }
  })

  it('delivers via sidebar target mode to a remote-window agent absent from local tabs without expanding browser annotations', async () => {
    const n1 = makeNote({ id: 'n1' })
    const batch = captureNoteDeliveryBatch({ owner: LOCAL_OWNER, notes: [n1], format: 'diff' })!
    const remoteCandidate = makeSessionCandidate('sess-only-in-win-2', 'Remote Codex')
    const handles = installOwnershipBridge({
      listNoteTargets: vi.fn(async () => ({
        status: 'targets' as const,
        items: [remoteCandidate],
        partial: false
      }))
    })
    const store = createWorktreeStore([n1])

    // Browser annotations MUST NOT invoke desktop multi-window note discovery.
    store.getState().openAgentSendPopoverTargetMode({
      id: 'browser-mode',
      worktreeId: WT,
      source: 'browser-annotations',
      prompt: 'Browser annotation',
      label: 'Browser annotations',
      launchSource: 'notes_send'
    })
    await flushMicrotasks()
    expect(handles.listNoteTargets).not.toHaveBeenCalled()

    // Review Notes with explicit noteDelivery discovers and sends to remote target not in local tabs.
    const sessionId = 'sidebar-session-1'
    const localDisplay: NoteOwnerDisplay = { hostId: 'local', workspaceKey: WT }
    openNoteTargetMode(store, 'notes-mode', sessionId, LOCAL_OWNER, localDisplay, batch, n1)
    await flushMicrotasks()
    const discovered = getNoteTargetDiscoverySnapshot(sessionId).items
    expect(discovered).toHaveLength(1)
    expect(store.getState().tabsByWorktree[WT]).toBeUndefined()

    await store.getState().sendPromptToSidebarAgentTarget(discovered[0].targetKey)
    expect(handles.deliverNotes).toHaveBeenCalledTimes(1)
    expect(handles.deliverNotes.mock.calls[0][0].target).toEqual(remoteCandidate.target)
    expect(store.getState().agentSendPopoverTargetMode).toBeNull()
  })

  it('rejects stale candidates, blocks borrowing during refresh, and allows refreshed epoch targets from both menu and sidebar', async () => {
    const n1 = makeNote({ id: 'n1' })
    const batch = captureNoteDeliveryBatch({
      owner: PAIRED_NESTED_SSH_OWNER,
      notes: [n1],
      format: 'diff'
    })!
    const store = createWorktreeStore([n1], {
      hostId: 'ssh:nested',
      runtimeOwnerEnvironmentId: 'env-1'
    })
    const deliver = (targetItem: DesktopNoteTargetItem) =>
      deliverCapturedNoteBatch({ batch, targetItem, getState: () => store.getState() })
    let pairingRevision = 7
    let epoch = 'ep-1'
    detachRoute = attachPairedRoute(() => ({
      environmentId: 'env-1',
      pairingRevision,
      runtimeId: 'rt-1',
      epoch
    }))
    const refreshDeferred = Promise.withResolvers<WindowReceipt>()
    let listCall = 0
    const handles = installOwnershipBridge({
      listNoteTargets: vi.fn(() => {
        listCall += 1
        return listCall === 1
          ? Promise.resolve(targetsReceipt('sess-ep1', 'Paired EP1', true))
          : refreshDeferred.promise
      })
    })
    const discoveredDisplay = pairedDisplay('ep-1')
    const sessionId = 'paired-stale-session'
    openNoteTargetMode(
      store,
      'paired-mode',
      sessionId,
      PAIRED_NESTED_SSH_OWNER,
      discoveredDisplay,
      batch,
      n1
    )
    await flushMicrotasks()
    const [staleTarget] = getNoteTargetDiscoverySnapshot(sessionId).items
    expect(staleTarget.discoveredDisplay).toEqual(discoveredDisplay)

    // Advance server generation after target discovery: both direct deliver and sidebar MUST refuse.
    pairingRevision = 8
    expect(await deliver(staleTarget)).toEqual({ kind: 'not_executed', reason: 'stale_layout' })

    pairingRevision = 7
    epoch = 'ep-2'
    expect(await store.getState().sendPromptToSidebarAgentTarget(staleTarget.targetKey)).toBe(false)
    expect(handles.deliverNotes).not.toHaveBeenCalled()

    // Explicit refresh after epoch change: in-flight refresh MUST NOT borrow old items.
    refreshNoteTargetDiscoverySession(sessionId, PAIRED_NESTED_SSH_OWNER)
    const whileRefreshing = getNoteTargetDiscoverySnapshot(sessionId)
    expect(whileRefreshing.refreshing).toBe(true)
    expect(whileRefreshing.items).toEqual([])
    expect(findDesktopNoteTargetBySelectionKey(sessionId, staleTarget.targetKey)).toBeNull()
    expect(await store.getState().sendPromptToSidebarAgentTarget(staleTarget.targetKey)).toBe(false)
    expect(handles.deliverNotes).not.toHaveBeenCalled()

    // Once refresh completes at ep-2: old item stays refused, new item works via both menu and sidebar.
    refreshDeferred.resolve(targetsReceipt('sess-ep2', 'Paired EP2'))
    await flushMicrotasks()
    const [refreshedTarget] = getNoteTargetDiscoverySnapshot(sessionId).items
    expect(refreshedTarget.discoveredDisplay.server?.epoch).toBe('ep-2')
    expect(await deliver(staleTarget)).toEqual({ kind: 'not_executed', reason: 'stale_layout' })
    expect(await deliver(refreshedTarget)).toEqual({
      kind: 'delivered',
      stage: 'recorded',
      windowKey: 'win-2',
      tabId: 'tab-remote'
    })
    expect(await store.getState().sendPromptToSidebarAgentTarget(refreshedTarget.targetKey)).toBe(
      true
    )
    expect(handles.deliverNotes).toHaveBeenCalledTimes(2)
    expect(handles.deliverNotes.mock.calls[0][0].display.server?.epoch).toBe('ep-2')
    expect(handles.deliverNotes.mock.calls[1][0].display.server?.epoch).toBe('ep-2')
    expect(handles.deliverNotes.mock.calls[1][0].notes).toEqual(batch.notes)
  })
})
