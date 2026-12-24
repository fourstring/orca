// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WindowNoteReservationsApi } from '../../../preload/api/window-ui/ownership-api'
import { applyDiffCommentWrite } from '../../../shared/file-review/diff-comment-mutation'
import type { DiffComment } from '../../../shared/file-review/diff-comment-types'
import { WorktreeSet } from '../../../shared/rpc-contract/workspaces/worktree-params'
import { WRITE_ACCEPTED } from '../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type { NoteSnapshot } from '../../../shared/window-ownership/window-note-reservation'
import {
  windowReplySchema,
  windowRequestSchema,
  type NoteCandidate,
  type WindowDelivery,
  type WindowRequest,
  type WindowRequestHandlers
} from '../../../shared/window-ownership/window-request'
import type {
  WindowRouteQuery,
  WindowRouteResult
} from '../../../shared/window-ownership/window-request-route'
import {
  createDesktopNoteReservationController,
  type NoteReservationIpcDocument
} from './desktop-window-note-reservation-ipc'
import { WindowNoteReservationTable } from './window-note-reservations'
import { WindowRequestBroker } from './window-request-broker'

// Load the real browser-side handlers at the shared message boundary of the Node project.
const receiver = '@/runtime/window-ownership/note-receiver/'
const { createWindowNoteRequestHandlers } = await vi.importActual<{
  createWindowNoteRequestHandlers: (
    isInstalled: () => boolean
  ) => Required<Pick<WindowRequestHandlers, 'listNoteTargets' | 'deliverNotes'>>
}>(`${receiver}window-note-request-handlers`)
const { seedPairedWorkspace, disposePairedWorkspaceRoute } = await vi.importActual<{
  seedPairedWorkspace(options: { notes: DiffComment[]; backgroundActive: boolean }): void
  disposePairedWorkspaceRoute(): void
}>(`${receiver}window-note-workspace.test-fixture`)
const { installPairedApi, makeAcceptedSendReply } = await vi.importActual<{
  makeAcceptedSendReply(id: string, runtimeId: string): unknown
  installPairedApi(options: {
    hostNotes(): DiffComment[]
    onAgentSessionSend(id: string): unknown
    onTerminalSend(params: Record<string, unknown>): {
      accepted: boolean
      writeSettlement: typeof WRITE_ACCEPTED
    }
  }): {
    chatSends: { sessionId: string; text: string; clientMessageId: string }[]
    terminalWrites: string[]
    calls: { method: string; params?: Record<string, unknown> }[]
  }
}>(`${receiver}window-note-test-api`)
const { DISPLAY, OWNER_KEY, WINDOW_KEY, GROUP_ID, makeNote } = await vi.importActual<{
  DISPLAY: WindowRequest['display']
  OWNER_KEY: string
  WINDOW_KEY: string
  GROUP_ID: string
  makeNote(options: Partial<DiffComment>): DiffComment
}>(`${receiver}window-note-test-data`)
const { toStrictNoteSnapshot } = await vi.importActual<{
  toStrictNoteSnapshot(note: DiffComment): NoteSnapshot
}>('@/runtime/window-ownership/note-source/note-source-batch')
const { drainNoteCleanupScope } = await vi.importActual<{
  drainNoteCleanupScope(args: {
    api: Pick<WindowNoteReservationsApi, 'query' | 'confirmCleaned'>
    display: WindowRequest['display']
    ownerKey: string
    isDisposed(): boolean
    onRetry(): void
    onLayoutRefusal(reason: string): void
    onNoProgress(): void
    onSettled(): void
  }): Promise<void>
}>(`${receiver}window-note-cleanup-discovery`)
const { noteStructuredAgentSessionFence } = await vi.importActual<{
  noteStructuredAgentSessionFence(sessionId: string, fence: number): void
}>('@/components/native-chat/session/structured/delivery/structured-agent-session-send-attempt')
const { resetStructuredAgentSessionSendsForTests } = await vi.importActual<{
  resetStructuredAgentSessionSendsForTests(): void
}>('@/components/native-chat/session/structured/delivery/structured-agent-session-message-sender')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
})

afterEach(() => {
  vi.useRealTimers()
  disposePairedWorkspaceRoute()
  resetStructuredAgentSessionSendsForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const scope = { v: 1, display: DISPLAY, ownerKey: OWNER_KEY } as const
const first = makeNote({
  id: 'a',
  filePath: 'src/a.ts',
  body: 'Review A',
  source: 'diff',
  startLine: 12,
  selectedText: 'original'
})
const edited = { ...first, body: 'Revised A' }
const second = makeNote({ id: 'b', filePath: 'src/b.ts', body: 'Review B' })
const added = makeNote({ id: 'c', filePath: 'src/c.ts', body: 'Review C' })
const promptA = 'File: src/a.ts\nLine: 12\nUser comment: "Review A"'
const promptB = 'File: src/b.ts\nLine: 12\nUser comment: "Review B"'

async function pairedReceiver(kind: NoteCandidate['target']['kind'], editDuringSend = false) {
  const host = { notes: [first, second] }
  seedPairedWorkspace({ notes: host.notes, backgroundActive: true })
  const edit = () => {
    if (editDuringSend) {
      host.notes = [edited, second, added]
    }
  }
  const ledger = installPairedApi({
    hostNotes: () => host.notes,
    onAgentSessionSend(id) {
      edit()
      return makeAcceptedSendReply(id, 'rt-1')
    },
    onTerminalSend(params) {
      if (params.text) {
        edit()
      }
      return { accepted: true, writeSettlement: WRITE_ACCEPTED }
    }
  })
  const runtime = window.api.runtimeEnvironments
  const call = runtime.call
  vi.spyOn(runtime, 'call').mockImplementation(async (request) => {
    if (request.method !== 'worktree.set') {
      return call(request)
    }
    const write = WorktreeSet.parse(request.params)
    expect(write.worktree).toBe('id:repo-1::wt-1')
    expect(write.diffComments).toBeUndefined()
    host.notes =
      applyDiffCommentWrite(host.notes, {
        deliveredDiffCommentSnapshots: write.deliveredDiffCommentSnapshots
      }) ?? host.notes
    return {
      id: request.method,
      ok: true,
      result: { worktree: { diffComments: host.notes } },
      _meta: { runtimeId: 'rt-1' }
    }
  })
  const handlers = createWindowNoteRequestHandlers(() => true)
  const listed = await handlers.listNoteTargets({
    attempt: '11111111-2222-4333-8444-555555555555',
    expiresAt: Date.now() + 5000,
    sameWindow: false,
    request: { v: 1, id: 1, budgetMs: 5000, display: DISPLAY, op: 'listNoteTargets' }
  })
  if (listed.status !== 'targets') {
    throw new Error(`Target discovery failed: ${listed.status}`)
  }
  const candidate = listed.items.find((item) => item.target.kind === kind && !item.disabledReason)
  if (!candidate) {
    throw new Error(`Missing paired target: ${kind}`)
  }
  if (kind === 'agent-session') {
    expect(candidate.target).toEqual({ kind, entityId: 'session-live-1' })
    noteStructuredAgentSessionFence('session-live-1', 4)
  } else {
    expect(candidate.target).toMatchObject({
      handle: 'term-handle-1',
      incarnationId: 'incarnation-1'
    })
  }
  return { host, ledger, handlers, candidate }
}

function endpoint(windowKey: string, generation = 1) {
  const lifetime = new AbortController()
  const packet = Promise.withResolvers<WindowDelivery>()
  const deliveries: WindowDelivery[] = []
  const doc: NoteReservationIpcDocument = {
    windowKey,
    doc: `${windowKey}-${generation}`,
    lifetime: lifetime.signal,
    operations: new Set(['deliverNotes']),
    isCurrent: () => !lifetime.signal.aborted,
    sendNoteReservationNotice: () => {},
    send(delivery) {
      deliveries.push(delivery)
      packet.resolve(delivery)
    }
  }
  return { doc, deliveries, packet: packet.promise, retire: () => lifetime.abort() }
}

function desktop(candidate: NoteCandidate, move: boolean) {
  const source = endpoint('main')
  const target = endpoint(WINDOW_KEY)
  const documents = new Map([source, target].map(({ doc }) => [doc.windowKey, doc]))
  const documentOf = (key: string) => documents.get(key)
  let owner = move ? source.doc : target.doc
  const bothReady = Promise.withResolvers<void>()
  let arrivals = 0
  const core = {
    isWindowClosing: () => false,
    ownerOf: () => source.doc.windowKey,
    waitUntilWindowReady: async (key: string) => {
      // Both sources pass peekConflict before the move. The second resumes after the first reserves.
      if (key === source.doc.windowKey) {
        if (++arrivals === 1) {
          await bothReady.promise
        } else {
          bothReady.resolve()
          await target.packet
        }
        owner = target.doc
      }
      return true
    },
    resolveWindowRoute: async ({ intent }: WindowRouteQuery): Promise<WindowRouteResult> => {
      const { windowKey, doc } = owner
      const targets =
        intent.op === 'listNoteTargets'
          ? [...documents.values()]
              .filter((d) => d.isCurrent())
              .map((d) => ({ windowKey: d.windowKey, doc: d.doc }))
          : [{ windowKey, doc, groupId: GROUP_ID, tabId: candidate.tabId }]
      return { ok: true, generation: 1, targets }
    }
  }
  const reservations = new WindowNoteReservationTable()
  const broker = new WindowRequestBroker(core, documentOf, reservations)
  const controller = createDesktopNoteReservationController({
    core,
    reservations,
    documentOf,
    listDocuments: () => documents.values()
  })
  const send = (from: NoteReservationIpcDocument, id: number, notes: DiffComment[]) =>
    broker.dispatch(
      from,
      windowRequestSchema.parse({
        ...scope,
        id,
        budgetMs: 5000,
        op: 'deliverNotes',
        target: candidate.target,
        notes: notes.map(toStrictNoteSnapshot),
        format: 'diff'
      })
    )
  const drain = async (doc = target.doc) => {
    let settled = false
    await drainNoteCleanupScope({
      ...scope,
      api: {
        query: (request) => controller.query(doc, request),
        confirmCleaned: (request) => controller.confirmCleaned(doc, request)
      },
      isDisposed: () => false,
      onRetry: () => expect.fail('Unexpected retry'),
      onLayoutRefusal: (reason) => expect.fail(reason),
      onNoProgress: () => expect.fail('Cleanup did not advance'),
      onSettled: () => {
        settled = true
      }
    })
    expect(settled).toBe(true)
  }
  return {
    source,
    target,
    broker,
    send,
    drain,
    reload() {
      const next = endpoint(WINDOW_KEY, 2)
      documents.set(WINDOW_KEY, next.doc)
      owner = next.doc
      target.retire()
      return next
    },
    query: () => controller.query(source.doc, { ...scope, includePendingCleanupSnapshots: true }),
    dispose: () => {
      controller.dispose()
      broker.dispose()
      reservations.clear()
    }
  }
}

const busy = (noteConflict: string) => ({ status: 'notExecuted', reason: 'busy', noteConflict })

it.each(['agent-session', 'terminal'] as const)(
  'delivers one paired %s batch across windows and only cleans unchanged revisions',
  async (kind) => {
    const { host, ledger, handlers, candidate } = await pairedReceiver(kind, true)
    const desk = desktop(candidate, true)
    const { source, target, send } = desk
    try {
      const batch = [first, second]
      const pending = send(source.doc, 1, batch)
      const competing = send(target.doc, 1, batch)
      const packet = await Promise.race([target.packet, pending])
      if (!('request' in packet) || packet.request.op !== 'deliverNotes') {
        throw new Error('Expected delivery to the moved target')
      }
      expect(packet.sameWindow).toBe(false)
      const response = handlers.deliverNotes({ ...packet, request: packet.request })
      expect(await competing).toEqual(busy('in_flight'))
      expect(await send(target.doc, 2, [second])).toEqual(busy('in_flight'))
      const result = await response
      expect(result).toEqual({
        status: 'completed',
        stage: kind === 'terminal' ? 'submitted' : 'recorded',
        tabId: candidate.tabId
      })
      expect(host.notes).toEqual([edited, second, added])
      const reply = windowReplySchema.parse({
        v: 1,
        op: 'deliverNotes',
        attempt: packet.attempt,
        result
      })
      desk.broker.reply(target.doc, reply)
      expect(await pending).toEqual({ ...result, windowKey: WINDOW_KEY })
      expect(await send(target.doc, 3, [second, added])).toEqual(busy('pending_cleanup'))
      await desk.drain()
      expect(host.notes).toEqual([edited, added])
      expect(await desk.query()).toMatchObject({ ok: true, items: [] })
      expect(await send(source.doc, 2, batch)).toEqual(busy('already_cleaned'))
      expect(source.deliveries).toEqual([])
      expect(target.deliveries).toHaveLength(1)
      const text = `${promptA}\n\n${promptB}`
      if (kind === 'terminal') {
        expect(ledger.chatSends).toEqual([])
        expect(ledger.terminalWrites).toEqual([`\u001b[200~${text}\u001b[201~`, '\r'])
        const writes = ledger.calls.filter((item) => item.method === 'terminal.send')
        expect(writes).toHaveLength(2)
        for (const call of writes) {
          expect(call.params).toMatchObject({
            terminal: 'term-handle-1',
            expectedIncarnationId: 'incarnation-1',
            requireWriteSettlement: true
          })
        }
      } else {
        expect(ledger.terminalWrites).toEqual([])
        expect(ledger.chatSends).toMatchObject([{ sessionId: 'session-live-1', text }])
      }
    } finally {
      desk.dispose()
    }
  }
)

it.each(['agent-session', 'terminal'] as const)(
  'preserves a paired %s single note after losing the receipt and blocks overlapping resends',
  async (kind) => {
    const { host, ledger, handlers, candidate } = await pairedReceiver(kind)
    const desk = desktop(candidate, false)
    const { source, target, send } = desk
    try {
      const pending = send(source.doc, 1, [first])
      const packet = await Promise.race([target.packet, pending])
      if (!('request' in packet) || packet.request.op !== 'deliverNotes') {
        throw new Error('Expected note delivery')
      }
      const result = await handlers.deliverNotes({ ...packet, request: packet.request })
      expect(result.status).toBe('completed')
      const next = desk.reload()
      expect(await pending).toEqual({ status: 'unknown', stage: 'dispatched', reason: 'lost' })
      desk.broker.reply(target.doc, { v: 1, op: 'deliverNotes', attempt: packet.attempt, result })
      await desk.drain(next.doc)
      expect(await send(source.doc, 2, [first, second])).toEqual(busy('unconfirmed'))
      expect(await send(next.doc, 1, [first])).toEqual(busy('unconfirmed'))
      expect(next.deliveries).toEqual([])
      const state = await desk.query()
      expect(state).toMatchObject({ ok: true, items: [{ noteId: 'a', state: 'unconfirmed' }] })
      if (state.ok) {
        expect(state.items[0]?.cleanupSnapshot).toBeUndefined()
      }
      expect(host.notes).toEqual([first, second])
      expect(target.deliveries).toHaveLength(1)
      if (kind === 'terminal') {
        expect(ledger.terminalWrites).toEqual([`\u001b[200~${promptA}\u001b[201~`, '\r'])
      } else {
        expect(ledger.chatSends).toMatchObject([{ sessionId: 'session-live-1', text: promptA }])
      }
    } finally {
      desk.dispose()
    }
  }
)
