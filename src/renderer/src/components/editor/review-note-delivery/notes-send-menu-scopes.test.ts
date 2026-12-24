import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store/index'
import { setWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import { provideServerLayoutApplyRoutes } from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import { SELF_LOCAL_AUTHORITY } from '../../../../../shared/execution-host/host-authority'
import type { Worktree } from '../../../../../shared/worktree/types'
import type { NoteReservationQueryResult } from '../../../../../shared/window-ownership/window-note-reservation'
import { workspaceIdentityOf } from '../../../../../shared/window-ownership/window-claims'
import type {
  NoteCandidate,
  WindowReceipt,
  WindowRequest
} from '../../../../../shared/window-ownership/window-request'
import {
  EMPTY_UNCONFIRMED_RELEASES,
  captureNoteDeliveryBatch,
  captureNoteDeliveryBatchResult,
  deliverCapturedNoteBatch,
  getNoteTargetDiscoverySnapshot,
  refreshNoteTargetDiscoverySession,
  refreshOwnerReservations,
  resetNoteReservationClientForTests,
  resetNoteTargetDiscoverySessionsForTests,
  verifyCapturedNoteBatchBeforeSend,
  type NoteReservationView,
  type UnconfirmedNoteRelease
} from '@/runtime/window-ownership/note-source'
import { subscribeOwnerReservationBucket } from '@/runtime/window-ownership/note-source/note-source-reservations-store'
import {
  classifyNotesScopes,
  selectDefaultScope,
  selectMenuStatusScope,
  type NotesSendMenuScope
} from './notes-send-menu-scopes'
import {
  activateScopeCaptureForTargetMode,
  createFrozenScopeCapture,
  openTargetModeForFrozenCapture,
  resolveDesktopMenuDeliveryForScope,
  type FrozenScopeCapture
} from './notes-send-menu-capture'

vi.mock('sonner', () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), loading: vi.fn() }
}))

const REPO = 'repo'
const WT = `${REPO}::/work/feature`
const OWNER: DiffCommentOwner = {
  kind: 'worktree',
  worktreeId: WT,
  authority: SELF_LOCAL_AUTHORITY
}
const PAIRED_OWNER: DiffCommentOwner = {
  kind: 'worktree',
  worktreeId: WT,
  authority: { at: 'ssh:nested', endpoint: { kind: 'environment', environmentId: 'env-1' } }
}

function makeNote(id: string, filePath: string, body: string, updatedAt = 1): DiffComment {
  return {
    id,
    worktreeId: WT,
    filePath,
    lineNumber: 5,
    body,
    createdAt: 1,
    updatedAt,
    side: 'modified'
  }
}

function emptyReservationView(overrides: Partial<NoteReservationView> = {}): NoteReservationView {
  return {
    getStatus: overrides.getStatus ?? (() => null),
    getPriorUnconfirmedForNoteId:
      overrides.getPriorUnconfirmedForNoteId ?? (() => EMPTY_UNCONFIRMED_RELEASES),
    priorUnconfirmed: overrides.priorUnconfirmed ?? EMPTY_UNCONFIRMED_RELEASES
  }
}

function seedStoreWorktree(diffComments: DiffComment[], extra: Partial<Worktree> = {}): void {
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
  useAppStore.setState({ worktreesByRepo: { [REPO]: [wt] }, agentSendPopoverTargetMode: null })
}

type DeliverNotesFn = (
  req: Extract<WindowRequest, { op: 'deliverNotes' }>
) => Promise<WindowReceipt>
type ListTargetsFn = (
  req: Extract<WindowRequest, { op: 'listNoteTargets' }>
) => Promise<WindowReceipt>

type DesktopBridgeArgs = {
  readonly remoteTarget?: NoteCandidate & { windowKey: string }
  readonly listNoteTargets?: ReturnType<typeof vi.fn<ListTargetsFn>>
  readonly deliverNotes?: ReturnType<typeof vi.fn<DeliverNotesFn>>
  readonly query?: () => Promise<NoteReservationQueryResult>
}

function installDesktopBridge(args: DesktopBridgeArgs = {}): void {
  let reqId = 0
  const items = args.remoteTarget ? [args.remoteTarget] : []
  const query = args.query ?? (async () => ({ ok: true as const, revision: 1, items: [] }))
  vi.stubGlobal('window', {
    api: {
      ownership: {
        windowKey: 'main',
        windowKind: 'main',
        requests: {
          nextId: () => ++reqId,
          listNoteTargets:
            args.listNoteTargets ??
            vi.fn(async () => ({
              status: 'targets' as const,
              items,
              partial: false
            })),
          deliverNotes:
            args.deliverNotes ??
            vi.fn(async () => ({
              status: 'completed' as const,
              stage: 'recorded' as const,
              windowKey: 'win-2',
              tabId: 'tab-remote'
            })),
          listen: () => () => {}
        },
        noteReservations: {
          query,
          releaseUnconfirmed: async () => ({ ok: true as const, revision: 2 }),
          confirmCleaned: async () => ({ ok: true as const, revision: 1 }),
          onChanged: () => () => {}
        }
      }
    }
  })
  setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function sidebarBatchNoteIds(): string[] | undefined {
  const notes = useAppStore.getState().agentSendPopoverTargetMode?.noteDelivery?.batch.notes
  return notes?.map((note) => note.id)
}

describe('NotesSendMenu scope, frozen capture, and desktop routing invariants', () => {
  afterEach(() => {
    useAppStore.setState({ worktreesByRepo: {}, agentSendPopoverTargetMode: null })
    resetNoteTargetDiscoverySessionsForTests()
    resetNoteReservationClientForTests()
    setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} })
    vi.unstubAllGlobals()
  })

  it('freezes open-instance A+B capture so live lock or edit refuses the whole batch instead of shrinking to B', () => {
    const noteA = makeNote('a1', 'src/a.ts', 'Fix A', 1)
    const noteB = makeNote('b1', 'src/a.ts', 'Fix B', 1)
    const scope: NotesSendMenuScope<DiffComment> = {
      id: 'file',
      label: 'This file',
      notes: [noteA, noteB],
      formatPrompt: (notes) => notes.map((n) => n.body).join('\n'),
      deliveryFormat: 'diff'
    }
    const [opened] = classifyNotesScopes(OWNER, [scope], emptyReservationView())
    const frozen = createFrozenScopeCapture(opened)
    expect(frozen.batch?.notes.map((n) => n.id)).toEqual(['a1', 'b1'])

    // Live state mutates while menu stays open: A becomes locked, then A is edited to A'.
    const [reclassifiedLocked] = classifyNotesScopes(
      OWNER,
      [scope],
      emptyReservationView({
        getStatus: (note) => (note.id === 'a1' ? { state: 'in_flight' } : null)
      })
    )
    expect(reclassifiedLocked.notes.map((n) => n.id)).toEqual(['b1'])
    expect(reclassifiedLocked.capturedBatch?.notes.map((n) => n.id)).toEqual(['b1'])
    // Real menu delivery selection MUST pick frozen A+B over recalculated B and refuse whole batch.
    const menuDelivery = resolveDesktopMenuDeliveryForScope({
      owner: OWNER,
      source: 'diff-notes',
      routingMode: {
        mode: 'desktop-multi-window',
        ownerKey: diffCommentOwnerKey(OWNER),
        display: { hostId: 'local', workspaceKey: WT }
      },
      activeSessionId: 'session-ab',
      scope: reclassifiedLocked,
      frozenCapture: frozen,
      onRetryUnavailable: () => {}
    })
    expect(menuDelivery?.kind).toBe('active')
    if (menuDelivery?.kind !== 'active') {
      throw new Error('Expected active desktop delivery')
    }
    expect(menuDelivery.batch.notes.map((n) => n.id)).toEqual(['a1', 'b1'])
    expect(
      verifyCapturedNoteBatchBeforeSend([noteA, noteB], menuDelivery.batch, (_o, n) =>
        n.id === 'a1' ? 'in_flight' : null
      )
    ).toEqual({ ok: false, reason: 'reserved_in_flight' })

    const editedA = makeNote('a1', 'src/a.ts', 'Edited A', 2)
    expect(
      verifyCapturedNoteBatchBeforeSend([editedA, noteB], menuDelivery.batch, () => null)
    ).toEqual({ ok: false, reason: 'stale_selection' })
  })

  it('never falls back from locked defaultScopeId file to all in multi-scope Combined menus', () => {
    const noteA = makeNote('a1', 'src/a.ts', 'Locked A')
    const noteB = makeNote('b1', 'src/b.ts', 'Unlocked B')
    const scopes: NotesSendMenuScope<DiffComment>[] = [
      {
        id: 'file',
        label: 'This file',
        notes: [noteA],
        trackedNotes: [noteA],
        formatPrompt: () => 'A'
      },
      {
        id: 'all',
        label: 'All unsent notes',
        notes: [noteA, noteB],
        trackedNotes: [noteA, noteB],
        includesWholeOwner: true,
        formatPrompt: () => 'A+B'
      }
    ]
    const classified = classifyNotesScopes(
      OWNER,
      scopes,
      emptyReservationView({
        getStatus: (note) => (note.id === 'a1' ? { state: 'in_flight' } : null)
      })
    )

    expect(selectDefaultScope(classified, 'file')).toBeNull()
    expect(selectDefaultScope(classified, 'all')?.id).toBe('all')
    expect(selectDefaultScope(classified, undefined)?.id).toBe('all')
    expect(selectMenuStatusScope(classified, 'file')?.id).toBe('file')
  })

  it('keeps Markdown id=all file-scoped so File A never unlocks File B prior unconfirmed locks', () => {
    const noteA = makeNote('md-a', 'docs/a.md', 'Edited A', 2)
    const relA: UnconfirmedNoteRelease = { noteId: 'md-a', releaseId: 'rel-a', stage: 'pasted' }
    const relB: UnconfirmedNoteRelease = { noteId: 'md-b', releaseId: 'rel-b', stage: 'pasted' }
    const view = emptyReservationView({
      getPriorUnconfirmedForNoteId: (id) => (id === 'md-a' ? [relA] : id === 'md-b' ? [relB] : []),
      priorUnconfirmed: [relA, relB]
    })
    const mdFileScope: NotesSendMenuScope<DiffComment> = {
      id: 'all',
      label: 'All unsent notes',
      notes: [noteA],
      trackedNotes: [noteA],
      formatPrompt: () => 'A',
      deliveryFormat: 'markdown'
    }
    const [classifiedMd] = classifyNotesScopes(OWNER, [mdFileScope], view)
    expect(classifiedMd.priorUnconfirmedReleases).toEqual([relA])

    const worktreeAllScope: NotesSendMenuScope<DiffComment> = {
      id: 'all',
      label: 'All unsent notes',
      notes: [noteA],
      trackedNotes: [noteA],
      includesWholeOwner: true,
      formatPrompt: () => 'A'
    }
    const [classifiedAll] = classifyNotesScopes(OWNER, [worktreeAllScope], view)
    expect(classifiedAll.priorUnconfirmedReleases).toEqual([relA, relB])
  })

  it('emits batch_error instead of falling back to single-window when a desktop batch exceeds limits', () => {
    installDesktopBridge()
    seedStoreWorktree([])
    const many = Array.from({ length: 129 }, (_, idx) =>
      makeNote(`n-${idx}`, 'src/a.ts', `Body ${idx}`)
    )
    const scope: NotesSendMenuScope<DiffComment> = {
      id: 'all',
      label: 'All unsent notes',
      notes: many,
      formatPrompt: () => 'too many'
    }
    const [classified] = classifyNotesScopes(OWNER, [scope], emptyReservationView())
    expect(classified.capturedBatch).toBeNull()
    expect(classified.captureError).toBe('too_many_notes')
    const frozen = createFrozenScopeCapture(classified)
    const desktopDelivery = resolveDesktopMenuDeliveryForScope({
      owner: OWNER,
      source: 'diff-notes',
      routingMode: {
        mode: 'desktop-multi-window',
        ownerKey: '["repo::/work/feature","self:local"]',
        display: { hostId: 'local', workspaceKey: WT }
      },
      activeSessionId: 'session-1',
      scope: classified,
      frozenCapture: frozen,
      onRetryUnavailable: () => {}
    })
    expect(desktopDelivery).toEqual({
      kind: 'batch_error',
      owner: OWNER,
      reason: 'too_many_notes'
    })
    // Prime a prior mode under the same id; oversized desktop batch MUST close it with no legacy mode.
    useAppStore.getState().openAgentSendPopoverTargetMode({
      id: 'oversized-mode',
      worktreeId: WT,
      source: 'diff-notes',
      prompt: 'old',
      label: 'old',
      launchSource: 'notes_send'
    })
    expect(
      openTargetModeForFrozenCapture({
        owner: OWNER,
        worktreeId: WT,
        targetModeId: 'oversized-mode',
        source: 'diff-notes',
        sessionId: 'session-1',
        captured: frozen,
        canSendNotes: () => () => true,
        markDelivered: () => {},
        holdInFlight: () => () => {}
      })
    ).toBe(false)
    expect(useAppStore.getState().agentSendPopoverTargetMode).toBeNull()
    expect(captureNoteDeliveryBatch({ owner: OWNER, notes: many, format: 'diff' })).toBeNull()

    const oversizedSelection = {
      ...makeNote('big-sel', 'src/a.ts', 'ok'),
      selectedText: 'x'.repeat(65537)
    }
    expect(
      captureNoteDeliveryBatchResult({
        owner: OWNER,
        notes: [oversizedSelection],
        format: 'diff'
      })
    ).toEqual({ ok: false, reason: 'note_too_large' })
    const [oversizedSelScope] = classifyNotesScopes(
      OWNER,
      [{ id: 'file', label: 'This file', notes: [oversizedSelection], formatPrompt: () => 'big' }],
      emptyReservationView()
    )
    expect(
      openTargetModeForFrozenCapture({
        owner: OWNER,
        worktreeId: WT,
        targetModeId: 'oversized-sel-mode',
        source: 'diff-notes',
        sessionId: 'session-1',
        captured: createFrozenScopeCapture(oversizedSelScope),
        canSendNotes: () => () => true,
        markDelivered: () => {},
        holdInFlight: () => () => {}
      })
    ).toBe(false)
    expect(useAppStore.getState().agentSendPopoverTargetMode).toBeNull()

    const largePayload = Array.from({ length: 5 }, (_, idx) =>
      makeNote(`p-${idx}`, 'src/a.ts', 'a'.repeat(55000))
    )
    expect(
      captureNoteDeliveryBatchResult({ owner: OWNER, notes: largePayload, format: 'diff' })
    ).toEqual({ ok: false, reason: 'payload_too_large' })
  })

  it('re-binds original A or revokes selection when switching back from all(B) to newly locked file(A)', async () => {
    const noteA = makeNote('a1', 'src/a.ts', 'Fix A', 1)
    const noteB = makeNote('b1', 'src/b.ts', 'Fix B', 1)
    seedStoreWorktree([noteA, noteB])
    let lockedInOtherWindow = false
    const deliverNotes = vi.fn<DeliverNotesFn>(async () => ({
      status: 'completed',
      stage: 'recorded',
      windowKey: 'win-2',
      tabId: 'tab-remote'
    }))
    installDesktopBridge({
      deliverNotes,
      remoteTarget: {
        windowKey: 'win-2',
        tabId: 'tab-remote',
        name: 'Remote Codex',
        target: { kind: 'agent-session', entityId: 'sess-remote' }
      },
      query: async () => ({
        ok: true,
        revision: lockedInOtherWindow ? 2 : 1,
        items: lockedInOtherWindow
          ? [{ noteId: 'a1', state: 'in_flight', stage: 'dispatched', matchesCallerNote: true }]
          : []
      })
    })
    const ownerKey = diffCommentOwnerKey(OWNER)
    const unsub = subscribeOwnerReservationBucket({
      owner: OWNER,
      ownerKey,
      token: Symbol('combined-switch-back'),
      getNotes: () => [noteA, noteB],
      onChange: () => {}
    })
    const scopes: NotesSendMenuScope<DiffComment>[] = [
      {
        id: 'file',
        label: 'This file',
        notes: [noteA],
        trackedNotes: [noteA],
        formatPrompt: (notes) => notes.map((n) => n.body).join('\n'),
        deliveryFormat: 'diff'
      },
      {
        id: 'all',
        label: 'All unsent notes',
        notes: [noteA, noteB],
        trackedNotes: [noteA, noteB],
        includesWholeOwner: true,
        formatPrompt: (notes) => notes.map((n) => n.body).join('\n'),
        deliveryFormat: 'diff'
      }
    ]
    const common = {
      owner: OWNER,
      worktreeId: WT,
      targetModeId: 'note-send:combined-a',
      source: 'diff-notes' as const,
      sessionId: 'combined-session-1',
      canSendNotes: () => () => true,
      markDelivered: () => {},
      holdInFlight: () => () => {}
    }
    try {
      const [openedFile] = classifyNotesScopes(OWNER, scopes, emptyReservationView())
      const stepOpen = activateScopeCaptureForTargetMode({
        ...common,
        scope: openedFile,
        frozenCaptures: new Map<string, FrozenScopeCapture<DiffComment>>(),
        forceRecapture: true
      })
      await flushMicrotasks()
      expect(stepOpen.activeScopeId).toBe('file')
      expect(sidebarBatchNoteIds()).toEqual(['a1'])

      // Another window locks A while the menu stays open; user moves into All (captures B).
      lockedInOtherWindow = true
      expect(await refreshOwnerReservations(OWNER, { force: true })).toBe(true)
      const [lockedFile, allOnlyB] = classifyNotesScopes(
        OWNER,
        scopes,
        emptyReservationView({
          getStatus: (note) =>
            note.id === 'a1' ? { state: 'in_flight', stage: 'dispatched' } : null
        })
      )
      expect(lockedFile.notes).toEqual([])
      expect(allOnlyB.notes.map((n) => n.id)).toEqual(['b1'])
      const stepAll = activateScopeCaptureForTargetMode({
        ...common,
        scope: allOnlyB,
        frozenCaptures: stepOpen.frozenCaptures,
        forceRecapture: stepOpen.activeScopeId !== allOnlyB.id
      })
      expect(stepAll.activeScopeId).toBe('all')
      expect(sidebarBatchNoteIds()).toEqual(['b1'])

      // Switching back to locked File A MUST NOT leave sidebar armed with B.
      const stepBack = activateScopeCaptureForTargetMode({
        ...common,
        scope: lockedFile,
        frozenCaptures: stepAll.frozenCaptures,
        forceRecapture: stepAll.activeScopeId !== lockedFile.id
      })
      expect(stepBack.activeScopeId).toBe('file')
      expect(sidebarBatchNoteIds()).toEqual(['a1'])
      const fileMenuDelivery = resolveDesktopMenuDeliveryForScope({
        owner: OWNER,
        source: 'diff-notes',
        routingMode: {
          mode: 'desktop-multi-window',
          ownerKey,
          display: { hostId: 'local', workspaceKey: WT }
        },
        activeSessionId: common.sessionId,
        scope: lockedFile,
        frozenCapture: stepBack.frozenCaptures.get('file'),
        onRetryUnavailable: () => {}
      })
      expect(fileMenuDelivery?.kind).toBe('active')
      if (fileMenuDelivery?.kind !== 'active') {
        throw new Error('Expected frozen File A delivery')
      }
      expect(fileMenuDelivery.batch.notes.map((n) => n.id)).toEqual(['a1'])

      const target = getNoteTargetDiscoverySnapshot(common.sessionId).items[0]
      expect(await useAppStore.getState().sendPromptToSidebarAgentTarget(target.targetKey)).toBe(
        false
      )
      expect(
        await deliverCapturedNoteBatch({
          batch: fileMenuDelivery.batch,
          targetItem: target,
          getState: () => useAppStore.getState()
        })
      ).toEqual({ kind: 'batch_invalid', reason: 'reserved_in_flight' })
      expect(deliverNotes).not.toHaveBeenCalled()

      // When File A was never captured before open, returning from All (B) revokes sidebar mode.
      const freshAll = activateScopeCaptureForTargetMode({
        ...common,
        scope: allOnlyB,
        frozenCaptures: new Map<string, FrozenScopeCapture<DiffComment>>(),
        forceRecapture: true
      })
      expect(sidebarBatchNoteIds()).toEqual(['b1'])
      const revoked = activateScopeCaptureForTargetMode({
        ...common,
        scope: lockedFile,
        frozenCaptures: freshAll.frozenCaptures,
        forceRecapture: freshAll.activeScopeId !== lockedFile.id
      })
      expect(revoked.activeScopeId).toBe('file')
      expect(revoked.expectsTargetMode).toBe(false)
      expect(useAppStore.getState().agentSendPopoverTargetMode).toBeNull()
    } finally {
      unsub()
    }
  })

  it('recovers from initial discovery error after epoch refresh, enforces source share, and guards newer mode instances', async () => {
    const noteA = makeNote('a1', 'src/a.ts', 'Fix A', 1)
    seedStoreWorktree([noteA], { hostId: 'ssh:nested', runtimeOwnerEnvironmentId: 'env-1' })
    const batch = captureNoteDeliveryBatch({ owner: PAIRED_OWNER, notes: [noteA], format: 'diff' })!
    let epoch = 'ep-1'
    const detach = provideServerLayoutApplyRoutes('env-1', (worktreeId) =>
      worktreeId === WT
        ? {
            environmentId: 'env-1',
            editorServer: { environmentId: 'env-1', pairingRevision: 7, runtimeId: 'rt-1', epoch },
            serverTabId: (id) => id,
            desktopTabId: (id) => id,
            redraw: () => {}
          }
        : null
    )
    let listCall = 0
    let deliverCall = 0
    const deliverDeferred = Promise.withResolvers<WindowReceipt>()
    const deliverNotes = vi.fn<DeliverNotesFn>(() => {
      deliverCall += 1
      return deliverCall === 1
        ? Promise.resolve({
            status: 'completed',
            stage: 'recorded',
            windowKey: 'win-2',
            tabId: 'tab-remote'
          })
        : deliverDeferred.promise
    })
    installDesktopBridge({
      listNoteTargets: vi.fn<ListTargetsFn>(async () => {
        listCall += 1
        return listCall === 1
          ? { status: 'notExecuted', reason: 'stale_layout' }
          : {
              status: 'targets',
              items: [
                {
                  windowKey: 'win-2',
                  tabId: 'tab-remote',
                  name: 'Paired EP2',
                  target: { kind: 'agent-session', entityId: 'sess-ep2' }
                }
              ],
              partial: false
            }
      }),
      deliverNotes
    })
    try {
      const sessionId = 'paired-error-session'
      useAppStore.getState().openAgentSendPopoverTargetMode({
        id: 'paired-err-mode',
        worktreeId: WT,
        source: 'diff-notes',
        prompt: 'Fix A',
        label: '1 note',
        launchSource: 'notes_send',
        noteDelivery: {
          sessionId,
          owner: PAIRED_OWNER,
          ownerKey: diffCommentOwnerKey(PAIRED_OWNER),
          display: {
            hostId: 'runtime:env-1',
            workspaceKey: WT,
            server: { pairingRevision: 7, runtimeId: 'rt-1', epoch: 'ep-1' }
          },
          batch
        }
      })
      await flushMicrotasks()
      expect(getNoteTargetDiscoverySnapshot(sessionId).status).toBe('error')

      epoch = 'ep-2'
      refreshNoteTargetDiscoverySession(sessionId, PAIRED_OWNER)
      await flushMicrotasks()
      const [ep2Target] = getNoteTargetDiscoverySnapshot(sessionId).items
      expect(ep2Target.discoveredDisplay.server?.epoch).toBe('ep-2')

      // Source window without workspace share MUST refuse refreshed target in both sidebar and menu.
      setWindowOwnershipSnapshot(
        { claims: [], ownerByWorkspace: { [workspaceIdentityOf('runtime:env-1', WT)]: 'win-2' } },
        { hydrated: true }
      )
      expect(await useAppStore.getState().sendPromptToSidebarAgentTarget(ep2Target.targetKey)).toBe(
        false
      )
      expect(
        await deliverCapturedNoteBatch({
          batch,
          targetItem: ep2Target,
          getState: () => useAppStore.getState()
        })
      ).toEqual({ kind: 'not_executed', reason: 'no_share' })
      expect(deliverNotes).not.toHaveBeenCalled()

      // Restore share: menu succeeds at ep-2, sidebar succeeds at ep-2 without clobbering newer mode.
      setWindowOwnershipSnapshot({ claims: [], ownerByWorkspace: {} }, { hydrated: true })
      expect(
        await deliverCapturedNoteBatch({
          batch,
          targetItem: ep2Target,
          getState: () => useAppStore.getState()
        })
      ).toEqual({ kind: 'delivered', stage: 'recorded', windowKey: 'win-2', tabId: 'tab-remote' })
      expect(deliverNotes.mock.calls[0][0].display.server?.epoch).toBe('ep-2')

      const inFlight = useAppStore.getState().sendPromptToSidebarAgentTarget(ep2Target.targetKey)
      useAppStore.getState().openAgentSendPopoverTargetMode({
        id: 'newer-mode',
        worktreeId: WT,
        source: 'browser-annotations',
        prompt: 'newer',
        label: 'newer',
        launchSource: 'notes_send'
      })
      deliverDeferred.resolve({
        status: 'completed',
        stage: 'recorded',
        windowKey: 'win-2',
        tabId: 'tab-remote'
      })
      expect(await inFlight).toBe(true)
      expect(useAppStore.getState().agentSendPopoverTargetMode?.id).toBe('newer-mode')
      expect(deliverNotes.mock.calls[1][0].display.server?.epoch).toBe('ep-2')
      expect(deliverNotes.mock.calls[1][0].notes).toEqual(batch.notes)
    } finally {
      detach()
    }
  })
})
