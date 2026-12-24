import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyDiffCommentWrite } from '../../../shared/file-review/diff-comment-mutation'
import type { DiffComment } from '../../../shared/file-review/diff-comment-types'
import {
  noteReservationItemZ,
  noteReservationReleaseRequestSchema,
  resolveVerifiedNoteOwnerKey,
  type NoteReservationDisplay,
  type NoteReservationItem,
  type NoteReservationQueryResult,
  type NoteReservationReleaseEntry,
  type NoteReservationsChangedNotice,
  type NoteSnapshot
} from '../../../shared/window-ownership/window-note-reservation'
import {
  windowReplySchema,
  windowRequestSchema,
  type WindowDelivery,
  type WindowOperation,
  type WindowReply,
  type WindowRequest
} from '../../../shared/window-ownership/window-request'
import {
  routeIntent,
  type WindowRouteQuery,
  type WindowRouteResult
} from '../../../shared/window-ownership/window-request-route'
import { isTerminalLeafId } from '../../../shared/workspace-layout/stable-pane-id'
import {
  createDesktopNoteReservationController,
  type NoteReservationIpcDocument
} from './desktop-window-note-reservation-ipc'
import { WindowNoteReservationTable } from './window-note-reservations'
import { WindowRequestBroker } from './window-request-broker'

const DISPLAY_LOCAL: NoteReservationDisplay = { hostId: 'local', workspaceKey: 'wt-1' }
const OWNER_LOCAL = JSON.stringify(['wt-1', 'local'])
const DISPLAY_PAIRED: NoteReservationDisplay = {
  hostId: 'runtime:env-1',
  workspaceKey: 'wt-1',
  server: { pairingRevision: 2, runtimeId: 'rt-1', epoch: 'ep-1' }
}
const OWNER_PAIRED = JSON.stringify(['wt-1', 'runtime:env-1'])
const CHAT_TARGET = { kind: 'agent-session' as const, entityId: 'sess-1' }
const CHAT_TARGET_2 = { kind: 'agent-session' as const, entityId: 'sess-2' }
function testTerminalLeafId(value: string) {
  if (!isTerminalLeafId(value)) {
    throw new Error(`Invalid test terminal leafId: ${value}`)
  }
  return value
}
const TERM_TARGET = {
  kind: 'terminal' as const,
  leafId: testTerminalLeafId('11111111-1111-4111-8111-111111111111'),
  ptyId: 'pty-1',
  handle: 'term-1',
  incarnationId: 'inc-1'
}
const REPLY_RECORDED_1 = { status: 'completed', stage: 'recorded', tabId: 'tab-chat-1' } as const
const REPLY_RECORDED_2 = { status: 'completed', stage: 'recorded', tabId: 'tab-chat-2' } as const
const REPLY_SUBMITTED = { status: 'completed', stage: 'submitted', tabId: 'tab-term-1' } as const
const REPLY_PASTED = { status: 'unknown', stage: 'pasted', reason: 'unconfirmed' } as const
const RECEIPT_LOST = { status: 'unknown', stage: 'dispatched', reason: 'lost' }
const err = (reason: string) => ({ ok: false, reason })
const busy = (noteConflict: string) => ({ status: 'notExecuted', reason: 'busy', noteConflict })
type Extra = Record<string, unknown>
const ALL_OPS: readonly WindowOperation[] = ['openFile', 'listNoteTargets', 'deliverNotes']
const BASE_SCOPE = { v: 1 as const, display: DISPLAY_LOCAL }
const toComment = (n: NoteSnapshot): DiffComment => ({
  ...n,
  worktreeId: 'wt-1',
  createdAt: 50,
  side: 'modified'
})
const cleanHost = (host: NoteSnapshot[], delivered: NoteSnapshot[]) =>
  applyDiffCommentWrite(host.map(toComment), { deliveredDiffCommentSnapshots: delivered })
const DEFAULT_SHARES = new Map<string, ReadonlySet<string>>([
  ['local|wt-1', new Set(['win-a', 'win-b', 'win-c'])],
  ['runtime:env-1|wt-1', new Set(['win-a', 'win-b', 'win-c'])]
])
const DEFAULT_TARGETS = new Map([
  ['sess-1', { windowKey: 'win-c', tabId: 'tab-chat-1' }],
  ['sess-2', { windowKey: 'win-b', tabId: 'tab-chat-2' }],
  ['pty-1', { windowKey: 'win-c', tabId: 'tab-term-1' }]
])

const makeNote = (overrides: Partial<NoteSnapshot> = {}): NoteSnapshot => ({
  id: 'note-1',
  filePath: 'src/app.ts',
  body: 'Check boundary conditions',
  lineNumber: 12,
  updatedAt: 1000,
  ...overrides
})

function openFileReq(id: number, win: string, position?: { line: number; column: number }) {
  return {
    ...BASE_SCOPE,
    id,
    budgetMs: 5000,
    op: 'openFile' as const,
    windowKey: win,
    action: {
      kind: 'navigate' as const,
      view: { tabId: 'tab-file-1', entityId: 'file-1' },
      ...(position ? { position } : {})
    }
  }
}

const reqBody = (notes: NoteSnapshot[], extra?: Extra) => ({
  ...BASE_SCOPE,
  ownerKey: OWNER_LOCAL,
  notes,
  ...extra
})
const releaseBody = (releases: NoteReservationReleaseEntry[], extra?: Extra) => ({
  ...BASE_SCOPE,
  ownerKey: OWNER_LOCAL,
  releases,
  ...extra
})

function requireUnconfirmed(res: NoteReservationQueryResult, noteId: string): NoteReservationItem {
  expect(res.ok).toBe(true)
  const item = res.ok
    ? res.items.find((entry) => entry.noteId === noteId && entry.state === 'unconfirmed')
    : undefined
  expect(item?.releaseId).toEqual(expect.any(String))
  return item!
}

function makeDeliverRequest(
  id: number,
  notes: NoteSnapshot[],
  overrides: Partial<Extract<WindowRequest, { op: 'deliverNotes' }>> = {}
): Extract<WindowRequest, { op: 'deliverNotes' }> {
  return {
    ...BASE_SCOPE,
    id,
    budgetMs: 5000,
    op: 'deliverNotes',
    target: CHAT_TARGET,
    ownerKey: OWNER_LOCAL,
    notes,
    ...overrides
  }
}

type HarnessDoc = NoteReservationIpcDocument & {
  readonly deliveries: WindowDelivery[]
  readonly notices: NoteReservationsChangedNotice[]
  retire(): void
  waitForDelivery(count: number): Promise<WindowDelivery>
  waitForNoticeRevision(minRevision: number): Promise<NoteReservationsChangedNotice>
}

function createDoc(windowKey: string, doc: string): HarnessDoc {
  const controller = new AbortController()
  let alive = true
  const deliveries: WindowDelivery[] = []
  const notices: NoteReservationsChangedNotice[] = []
  type DeliveryWaiter = { count: number; resolve: (d: WindowDelivery) => void }
  type NoticeWaiter = { minRev: number; resolve: (n: NoteReservationsChangedNotice) => void }
  const dWaiters: DeliveryWaiter[] = []
  const nWaiters: NoticeWaiter[] = []
  const drain = <T, W extends { resolve: (v: T) => void }>(
    list: W[],
    pick: (w: W) => T | undefined
  ): void => {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i]!
      const found = pick(entry)
      if (found !== undefined) {
        list.splice(i, 1)
        entry.resolve(found)
      }
    }
  }
  const waitFor = <T>(current: T | undefined, register: (resolve: (v: T) => void) => void) =>
    current !== undefined ? Promise.resolve(current) : new Promise<T>(register)
  return {
    windowKey,
    doc,
    lifetime: controller.signal,
    operations: new Set(ALL_OPS),
    deliveries,
    notices,
    isCurrent: () => alive && !controller.signal.aborted,
    send: (delivery) => {
      deliveries.push(delivery)
      drain<WindowDelivery, DeliveryWaiter>(dWaiters, (w) =>
        deliveries.length >= w.count ? deliveries[w.count - 1] : undefined
      )
    },
    sendNoteReservationNotice: (notice) => {
      notices.push(notice)
      drain<NoteReservationsChangedNotice, NoticeWaiter>(nWaiters, (w) =>
        notice.revision >= w.minRev ? notice : undefined
      )
    },
    retire: () => {
      alive = false
      controller.abort()
    },
    waitForDelivery: (count) =>
      waitFor(deliveries[count - 1], (resolve) => dWaiters.push({ count, resolve })),
    waitForNoticeRevision: (minRev) =>
      waitFor(
        notices.find((n) => n.revision >= minRev),
        (resolve) => nWaiters.push({ minRev, resolve })
      )
  }
}

function createHarness(
  options: {
    readonly reservations?: WindowNoteReservationTable
    readonly waitReady?: (windowKey: string) => Promise<boolean>
  } = {}
) {
  const reservations = options.reservations ?? new WindowNoteReservationTable()
  const docs = new Map<string, HarnessDoc>()
  const core = {
    ownerOf: () => 'win-a',
    isWindowClosing: () => false,
    waitUntilWindowReady: (windowKey: string) =>
      options.waitReady ? options.waitReady(windowKey) : Promise.resolve(true),
    resolveWindowRoute: async (query: WindowRouteQuery): Promise<WindowRouteResult> => {
      const wsKey = `${query.display.hostId}|${query.display.workspaceKey}`
      const sourceDoc = docs.get(query.source.windowKey)
      if (!sourceDoc || sourceDoc.doc !== query.source.doc || !sourceDoc.isCurrent()) {
        return { ok: false, reason: 'window_unavailable' }
      }
      const holders = DEFAULT_SHARES.get(wsKey)
      if (!holders?.has(query.source.windowKey)) {
        return { ok: false, reason: 'no_share' }
      }
      if (query.intent.op === 'listNoteTargets') {
        const targets = [...holders].flatMap((key) => {
          const doc = docs.get(key)
          return doc?.isCurrent() ? [{ windowKey: doc.windowKey, doc: doc.doc }] : []
        })
        return { ok: true, generation: 1, targets }
      }
      const resolved =
        query.intent.op === 'openFile'
          ? { windowKey: query.intent.windowKey, tabId: query.intent.view?.tabId ?? 'tab-file-1' }
          : DEFAULT_TARGETS.get(
              query.intent.target.kind === 'agent-session'
                ? query.intent.target.entityId
                : query.intent.target.ptyId
            )
      const dest = resolved ? docs.get(resolved.windowKey) : undefined
      if (!resolved || !dest || !dest.isCurrent() || !holders.has(dest.windowKey)) {
        return { ok: false, reason: 'window_unavailable' }
      }
      return {
        ok: true,
        generation: 1,
        targets: [
          { windowKey: dest.windowKey, doc: dest.doc, groupId: 'group-1', tabId: resolved.tabId }
        ]
      }
    }
  }

  const broker = new WindowRequestBroker(core, (key) => docs.get(key), reservations)
  const controller = createDesktopNoteReservationController({
    core,
    reservations,
    listDocuments: () => docs.values(),
    documentOf: (key) => docs.get(key)
  })

  const add = (windowKey: string, doc: string) => {
    const created = createDoc(windowKey, doc)
    docs.set(windowKey, created)
    return created
  }
  return {
    reservations,
    broker,
    controller,
    add,
    open: (): readonly [HarnessDoc, HarnessDoc, HarnessDoc, HarnessDoc] => [
      add('win-a', 'doc-a'),
      add('win-b', 'doc-b'),
      add('win-c', 'doc-c'),
      add('win-d', 'doc-d')
    ],
    peek: (notes: NoteSnapshot[], display = DISPLAY_LOCAL, ownerKey = OWNER_LOCAL) =>
      reservations.peekConflict({ display, ownerKey, notes }),
    q: (doc: HarnessDoc | null, notes?: NoteSnapshot[], extra?: Extra) =>
      controller.query(
        doc,
        notes ? reqBody(notes, extra) : { ...BASE_SCOPE, ownerKey: OWNER_LOCAL, ...extra }
      ),
    confirm: (doc: HarnessDoc | null, notes: NoteSnapshot[], extra?: Extra) =>
      controller.confirmCleaned(doc, reqBody(notes, extra)),
    rel: (doc: HarnessDoc | null, releases: NoteReservationReleaseEntry[], extra?: Extra) =>
      controller.releaseUnconfirmed(doc, releaseBody(releases, extra)),
    dispatch: (
      sender: HarnessDoc,
      id: number,
      notes: NoteSnapshot[],
      overrides?: Partial<Extract<WindowRequest, { op: 'deliverNotes' }>>
    ) => broker.dispatch(sender, makeDeliverRequest(id, notes, overrides)),
    replyNotes: (
      sender: HarnessDoc,
      attempt: string,
      result: WindowReply['result'],
      op: WindowOperation = 'deliverNotes'
    ) => broker.reply(sender, { v: 1, attempt, op, result }),
    dispose: () => {
      controller.dispose()
      broker.dispose()
      reservations.clear()
    }
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('window note reservations schema, owner verification, and broker state machine', () => {
  it('validates whole-file 0, markdown fallbackExcerpts, candidate display metadata, and topology-only routeIntent', () => {
    const wholeFile = makeNote({ id: 'whole-1', lineNumber: 0 })
    const mdNote = makeNote({
      id: 'md-1',
      filePath: 'docs/spec.md',
      source: 'markdown',
      lineNumber: 4
    })
    const parseReq = (req: unknown) => windowRequestSchema.safeParse(req).success
    const validDeliver = makeDeliverRequest(1, [wholeFile])
    expect(parseReq(validDeliver)).toBe(true)
    expect(routeIntent(validDeliver)).toEqual({ op: 'deliverNotes', target: CHAT_TARGET })
    expect('notes' in routeIntent(validDeliver)).toBe(false)
    expect('ownerKey' in routeIntent(validDeliver)).toBe(false)

    const validMarkdown = makeDeliverRequest(2, [mdNote], {
      format: 'markdown',
      fallbackExcerpts: { 'md-1': '> quoted line' }
    })
    expect(parseReq(validMarkdown)).toBe(true)
    expect(routeIntent(validMarkdown)).toEqual({ op: 'deliverNotes', target: CHAT_TARGET })

    const invalidReqs: unknown[] = [
      makeDeliverRequest(3, [makeNote({ lineNumber: 0, startLine: 1 })]),
      makeDeliverRequest(4, [makeNote({ lineNumber: 5, startLine: 0 })]),
      openFileReq(5, 'win-a', { line: 0, column: 1 }),
      makeDeliverRequest(6, [wholeFile, { ...wholeFile }]),
      makeDeliverRequest(7, [mdNote], { format: 'markdown', fallbackExcerpts: { other: '> bad' } }),
      makeDeliverRequest(8, [mdNote], { format: 'diff', fallbackExcerpts: { 'md-1': '> bad' } }),
      makeDeliverRequest(9, [{ ...mdNote, selectedText: 'already selected' }], {
        format: 'markdown',
        fallbackExcerpts: { 'md-1': '> redundant' }
      }),
      makeDeliverRequest(
        10,
        Array.from({ length: 6 }, (_, i) => makeNote({ id: `big-${i}`, body: 'x'.repeat(50_000) }))
      ),
      { ...validDeliver, sameWindow: true },
      { ...BASE_SCOPE, id: 11, budgetMs: 5000, op: 'listNoteTargets', sameWindow: true }
    ]
    for (const bad of invalidReqs) {
      expect(parseReq(bad)).toBe(false)
    }

    const attempt = '22222222-2222-4222-8222-222222222222'
    const parseReply = (r: unknown) => windowReplySchema.safeParse(r).success
    const validItem = {
      tabId: 'tab-chat-1',
      target: CHAT_TARGET,
      name: 'Claude',
      agentType: 'claude',
      state: 'monitoring',
      subtitle: 'Main chat',
      lastActivityAt: 1700000000000
    }
    expect(
      parseReply({
        v: 1,
        attempt,
        op: 'listNoteTargets',
        result: { status: 'targets', items: [validItem] }
      })
    ).toBe(true)
    expect(
      parseReply({
        v: 1,
        attempt,
        op: 'deliverNotes',
        result: { status: 'notExecuted', reason: 'busy', noteConflict: 'in_flight' }
      })
    ).toBe(false)

    const parseRelease = (r: unknown) => noteReservationReleaseRequestSchema.safeParse(r).success
    expect(parseRelease(releaseBody([{ noteId: 'whole-1', releaseId: 'rel-1' }]))).toBe(true)
    const badReleases: unknown[] = [
      reqBody([wholeFile]),
      releaseBody([]),
      releaseBody([
        { noteId: 'n1', releaseId: 'dup' },
        { noteId: 'n2', releaseId: 'dup' }
      ]),
      releaseBody([{ noteId: 'n1', releaseId: '' }])
    ]
    for (const bad of badReleases) {
      expect(parseRelease(bad)).toBe(false)
    }
    const itemZ = noteReservationItemZ()
    expect(itemZ.safeParse({ noteId: 'n1', state: 'unconfirmed', releaseId: 'r1' }).success).toBe(
      true
    )
    for (const badItem of [
      { noteId: 'n1', state: 'unconfirmed' },
      { noteId: 'n1', state: 'in_flight', releaseId: 'r1' },
      { noteId: 'n1', state: 'pending_cleanup', releaseId: 'r1' }
    ]) {
      expect(itemZ.safeParse(badItem).success).toBe(false)
    }
  })

  it('canonicalizes verified owners, blocks self-reported lock splitting, and isolates twin hosts', () => {
    const localKey = resolveVerifiedNoteOwnerKey(OWNER_LOCAL, DISPLAY_LOCAL)
    const pairedKey = resolveVerifiedNoteOwnerKey(OWNER_PAIRED, DISPLAY_PAIRED)
    const nestedPairedKey = resolveVerifiedNoteOwnerKey(
      JSON.stringify(['wt-1', 'nested:env-1/box']),
      DISPLAY_PAIRED
    )
    expect(localKey).not.toBeNull()
    expect(pairedKey).not.toBeNull()
    expect(localKey).not.toBe(pairedKey)
    expect(nestedPairedKey).toBe(pairedKey)

    const folderDisplay: NoteReservationDisplay = {
      hostId: 'runtime:env-1',
      workspaceKey: 'folder:f1'
    }
    const verify = resolveVerifiedNoteOwnerKey
    const folderDirect = verify(
      JSON.stringify(['folder:f1', 'runtime:env-1', 'env-1']),
      folderDisplay
    )
    const folderNested = verify(JSON.stringify(['folder:f1', 'ssh:box', 'env-1']), folderDisplay)
    expect(folderDirect).toBe(folderNested)
    expect(verify(JSON.stringify(['folder:f1', 'local', 'env-1']), folderDisplay)).toBeNull()
    expect(verify(JSON.stringify(['folder:f1', 'runtime:env-1', null]), folderDisplay)).toBeNull()
    expect(verify('arbitrary-owner', DISPLAY_LOCAL)).toBeNull()
    expect(verify(JSON.stringify(['wt-2', 'local']), DISPLAY_LOCAL)).toBeNull()
    expect(verify(JSON.stringify(['wt-1', 'runtime:env-2']), DISPLAY_PAIRED)).toBeNull()
    expect(verify(JSON.stringify(['wt-1', 'runtime:unresolved-owner']), DISPLAY_LOCAL)).toBeNull()

    const table = new WindowNoteReservationTable()
    const note = makeNote({ lineNumber: 0 })
    const localRes = table.reserve({ ownerKey: OWNER_LOCAL, display: DISPLAY_LOCAL, notes: [note] })
    const pairedRes = table.reserve({
      ownerKey: OWNER_PAIRED,
      display: DISPLAY_PAIRED,
      notes: [note]
    })
    expect(localRes.ok).toBe(true)
    expect(pairedRes.ok).toBe(true)
  })

  it('coalesces same-id retries, rejects cross-source/cross-target overlaps atomically, and releases multi-note zero-writes', async () => {
    const harness = createHarness()
    try {
      const [winA, winB, winC] = harness.open()

      const n1 = makeNote({ id: 'n1', lineNumber: 0 })
      const n2 = makeNote({ id: 'n2', lineNumber: 20 })
      const n3 = makeNote({ id: 'n3', lineNumber: 30 })

      const reqA = makeDeliverRequest(1, [n1, n2])
      const first = harness.broker.dispatch(winA, reqA)
      const coalesced = harness.broker.dispatch(winA, reqA)
      expect(await harness.dispatch(winA, 1, [n1])).toEqual({
        status: 'notExecuted',
        reason: 'id_conflict'
      })

      const deliveredA = await winC.waitForDelivery(1)
      expect(deliveredA.sameWindow).toBe(false)
      expect(await harness.dispatch(winB, 1, [n2, n3], { target: CHAT_TARGET_2 })).toEqual(
        busy('in_flight')
      )
      expect(winB.deliveries).toHaveLength(0)

      harness.replyNotes(winC, deliveredA.attempt, { status: 'notExecuted', reason: 'busy' })
      expect(await first).toEqual({ status: 'notExecuted', reason: 'busy' })
      expect(await coalesced).toEqual({ status: 'notExecuted', reason: 'busy' })

      const sendB = harness.dispatch(winB, 2, [n2, n3], { target: CHAT_TARGET_2 })
      const deliveredB = await winB.waitForDelivery(1)
      expect(deliveredB.sameWindow).toBe(true)
      expect(await harness.dispatch(winA, 2, [n2])).toEqual(busy('in_flight'))
      harness.replyNotes(winB, deliveredB.attempt, REPLY_RECORDED_2)
      expect(await sendB).toEqual({ ...REPLY_RECORDED_2, windowKey: 'win-b' })

      // listNoteTargets computes sameWindow per destination without accepting request-supplied flags.
      const listPromise = harness.broker.dispatch(winB, {
        ...BASE_SCOPE,
        id: 3,
        budgetMs: 5000,
        op: 'listNoteTargets'
      })
      const [listSelf, listOther, listWinA] = await Promise.all([
        winB.waitForDelivery(2),
        winC.waitForDelivery(2),
        winA.waitForDelivery(1)
      ])
      expect(listSelf.sameWindow).toBe(true)
      expect(listOther.sameWindow).toBe(false)
      expect(listWinA.sameWindow).toBe(false)
      const listReplies = [
        [winB, listSelf],
        [winC, listOther],
        [winA, listWinA]
      ] as const
      for (const [doc, del] of listReplies) {
        harness.replyNotes(doc, del.attempt, { status: 'targets', items: [] }, 'listNoteTargets')
      }
      expect(await listPromise).toEqual({ status: 'targets', items: [], partial: false })
    } finally {
      harness.dispose()
    }
  })

  it('settles dispatched notes after source retires, scopes notices to share holders, and preserves openFile lifetime', async () => {
    const readyGate = Promise.withResolvers<boolean>()
    let gateWindow: string | null = null
    const harness = createHarness({
      waitReady: (windowKey) =>
        windowKey === gateWindow ? readyGate.promise : Promise.resolve(true)
    })
    try {
      const [winA, winB, winC, winD] = harness.open()

      gateWindow = 'win-c'
      const preRetire = harness.dispatch(winA, 1, [makeNote({ id: 'pre-retire' })])
      await Promise.resolve()
      winA.retire()
      readyGate.resolve(true)
      expect(await preRetire).toEqual({ status: 'notExecuted', reason: 'window_unavailable' })
      expect(winC.deliveries).toHaveLength(0)

      gateWindow = null
      const winA2 = harness.add('win-a', 'doc-a-2')
      const openFilePromise = harness.broker.dispatch(winA2, openFileReq(1, 'win-c'))
      const deliverPromise = harness.dispatch(winA2, 2, [makeNote({ id: 'n-post', lineNumber: 0 })])
      await winC.waitForDelivery(2)
      const openDelivery = winC.deliveries.find((d) => d.request.op === 'openFile')!
      expect('sameWindow' in openDelivery).toBe(false)
      const deliverAttempt = winC.deliveries.find((d) => d.request.op === 'deliverNotes')!.attempt
      const revBeforeAck = harness.reservations.getRevision()

      winA2.retire()
      expect(await openFilePromise).toEqual(RECEIPT_LOST)

      const noticeForB = winB.waitForNoticeRevision(revBeforeAck + 1)
      harness.replyNotes(winC, deliverAttempt, REPLY_RECORDED_1)
      expect(await deliverPromise).toEqual({ ...REPLY_RECORDED_1, windowKey: 'win-c' })
      const notice = await noticeForB
      expect(notice).toEqual({ v: 1, display: DISPLAY_LOCAL, revision: revBeforeAck + 1 })
      expect('notes' in notice).toBe(false)
      expect('ownerKey' in notice).toBe(false)
      expect('releaseId' in notice).toBe(false)
      expect(winD.notices).toHaveLength(0)

      // Source retires after dispatch and target explicitly reports zero write -> reservation releases.
      const winA3 = harness.add('win-a', 'doc-a-3')
      const noteZero = makeNote({ id: 'n-zero', lineNumber: 3 })
      const zeroDelivery = harness.dispatch(winA3, 1, [noteZero])
      const deliveredZero = await winC.waitForDelivery(3)
      winA3.retire()
      harness.replyNotes(winC, deliveredZero.attempt, { status: 'notExecuted', reason: 'busy' })
      expect(await zeroDelivery).toEqual({ status: 'notExecuted', reason: 'busy' })
      expect(harness.peek([noteZero])).toBeNull()

      // Target retiring after dispatch settles as unconfirmed and drops late replies.
      const winA4 = harness.add('win-a', 'doc-a-4')
      const noteLost = makeNote({ id: 'n-lost', lineNumber: 7 })
      const lostDelivery = harness.dispatch(winA4, 1, [noteLost])
      const deliveredLost = await winC.waitForDelivery(4)
      winA4.retire()
      winC.retire()
      expect(await lostDelivery).toEqual(RECEIPT_LOST)
      harness.replyNotes(winC, deliveredLost.attempt, REPLY_RECORDED_1)
      expect(requireUnconfirmed(await harness.q(winB, [noteLost]), 'n-lost')).toMatchObject({
        stage: 'dispatched',
        matchesCallerNote: true
      })
    } finally {
      harness.dispose()
    }
  })

  it('retains partial/unknown reservations past RPC TTL, enforces capacity, and blocks stale releaseId on resend', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const harness = createHarness({
      reservations: new WindowNoteReservationTable({ maxReservedNotes: 1, maxBatches: 1 })
    })
    try {
      const [winA, winB, winC, winD] = harness.open()

      const note = makeNote({ id: 'n-term', body: 'Run checks', lineNumber: 15 })
      const sendPromise = harness.dispatch(winA, 1, [note], { target: TERM_TARGET })
      const firstDelivery = await winC.waitForDelivery(1)
      harness.replyNotes(winC, firstDelivery.attempt, REPLY_PASTED)
      expect(await sendPromise).toEqual(REPLY_PASTED)

      expect(
        await harness.dispatch(winA, 2, [makeNote({ id: 'n-other' })], { target: TERM_TARGET })
      ).toEqual(busy('capacity'))

      now += 35_000
      expect(await harness.dispatch(winA, 3, [note], { target: TERM_TARGET })).toEqual(
        busy('unconfirmed')
      )

      expect(await harness.confirm(winB, [note])).toEqual(err('wrong_state'))
      const rel1 = requireUnconfirmed(await harness.q(winA, [note]), note.id).releaseId!
      const itemB = requireUnconfirmed(await harness.q(winB, [note]), note.id)
      expect(itemB.releaseId).toBe(rel1)
      expect(itemB.cleanupSnapshot).toBeUndefined()

      expect(await harness.controller.releaseUnconfirmed(winB, reqBody([note]))).toEqual(
        err('invalid_request')
      )
      const entry1 = { noteId: note.id, releaseId: rel1 }
      type BadRel = [HarnessDoc | null, NoteReservationReleaseEntry[], Extra | undefined, string]
      const badRel: BadRel[] = [
        [winB, [entry1, entry1], undefined, 'invalid_request'],
        [winB, [entry1], { ownerKey: OWNER_PAIRED }, 'owner_mismatch'],
        [winB, [{ noteId: 'other-note', releaseId: rel1 }], undefined, 'not_found'],
        [winB, [{ noteId: note.id, releaseId: 'wrong-id' }], undefined, 'version_mismatch'],
        [winD, [entry1], undefined, 'no_share'],
        [null, [entry1], undefined, 'forbidden']
      ]
      for (const [doc, rels, extra, reason] of badRel) {
        expect(await harness.rel(doc, rels, extra)).toEqual(err(reason))
      }

      expect((await harness.rel(winB, [entry1])).ok).toBe(true)
      expect(winC.deliveries).toHaveLength(1)
      expect(await harness.rel(winB, [entry1])).toEqual(err('not_found'))

      // Explicit resend of the same snapshot failing again gets a fresh releaseId; stale rel1 fails.
      const resendUnknown = harness.dispatch(winA, 4, [note], { target: TERM_TARGET })
      const secondDelivery = await winC.waitForDelivery(2)
      harness.replyNotes(winC, secondDelivery.attempt, REPLY_PASTED)
      expect(await resendUnknown).toEqual(REPLY_PASTED)
      const rel2 = requireUnconfirmed(await harness.q(winB, [note]), note.id).releaseId!
      expect(rel2).not.toBe(rel1)
      expect(await harness.rel(winA, [entry1])).toEqual(err('version_mismatch'))
      expect(await harness.dispatch(winA, 5, [note], { target: TERM_TARGET })).toEqual(
        busy('unconfirmed')
      )

      expect((await harness.rel(winB, [{ noteId: note.id, releaseId: rel2 }])).ok).toBe(true)
      const resendOk = harness.dispatch(winA, 6, [note], { target: TERM_TARGET })
      const thirdDelivery = await winC.waitForDelivery(3)
      harness.replyNotes(winC, thirdDelivery.attempt, REPLY_SUBMITTED)
      expect(await resendOk).toEqual({ ...REPLY_SUBMITTED, windowKey: 'win-c' })
    } finally {
      harness.dispose()
    }
  })

  it('hands off V1 pending_cleanup after source closes when successor only holds V2, isolates V2, and blocks stale V1 redelivery', async () => {
    const harness = createHarness()
    try {
      const [winA, winB, winC, winD] = harness.open()

      const v1 = makeNote({ id: 'n-edit', body: 'Original V1 text', lineNumber: 8, updatedAt: 100 })
      const v2 = makeNote({ id: 'n-edit', body: 'Updated V2 text', lineNumber: 8, updatedAt: 100 })

      const sendV1 = harness.dispatch(winA, 1, [v1])
      const deliveredV1 = await winC.waitForDelivery(1)
      winA.retire()
      harness.replyNotes(winC, deliveredV1.attempt, REPLY_RECORDED_1)
      expect(await sendV1).toEqual({ ...REPLY_RECORDED_1, windowKey: 'win-c' })

      // Before V2 is reserved, confirmCleaned with V2 (same id + updatedAt) fails version_mismatch.
      expect(await harness.confirm(winB, [v2])).toEqual(err('version_mismatch'))

      // V2 is isolated from V1 pending_cleanup and can be dispatched concurrently.
      const sendV2 = harness.dispatch(winB, 1, [v2])
      const deliveredV2 = await winC.waitForDelivery(2)

      const defaultQuery = await harness.q(winB, [v2])
      expect(defaultQuery.ok).toBe(true)
      if (defaultQuery.ok) {
        const v1Row = defaultQuery.items.find((item) => item.state === 'pending_cleanup')
        expect(v1Row).toEqual({
          noteId: 'n-edit',
          state: 'pending_cleanup',
          stage: 'recorded',
          updatedAt: 100,
          matchesCallerNote: false
        })
        expect(v1Row?.cleanupSnapshot).toBeUndefined()
        expect(v1Row?.releaseId).toBeUndefined()
        expect(defaultQuery.items.find((i) => i.state === 'in_flight')?.releaseId).toBeUndefined()
      }
      expect(await harness.confirm(winB, [v2])).toEqual(err('wrong_state'))
      expect(await harness.rel(winB, [{ noteId: v1.id, releaseId: 'not-unconfirmed' }])).toEqual(
        err('wrong_state')
      )
      expect(await harness.q(winD, undefined, { includePendingCleanupSnapshots: true })).toEqual(
        err('no_share')
      )
      const handoffQuery = await harness.q(winB, [v2], { includePendingCleanupSnapshots: true })
      expect(handoffQuery.ok).toBe(true)
      const hItems = handoffQuery.ok ? handoffQuery.items : []
      const v1Snapshot = hItems.find((i) => i.state === 'pending_cleanup')!.cleanupSnapshot!
      expect(v1Snapshot).toEqual(v1)
      expect(hItems.find((i) => i.state === 'in_flight')?.cleanupSnapshot).toBeUndefined()
      expect(cleanHost([v2], [v1Snapshot])).toEqual([toComment(v2)])
      expect(cleanHost([v1], [v1Snapshot])).toEqual([])

      expect((await harness.confirm(winB, [v1Snapshot])).ok).toBe(true)
      // Repeating V1 cleanup while V2 (same id) is still active returns version_mismatch without touching V2.
      expect(await harness.confirm(winB, [v1Snapshot])).toEqual(err('version_mismatch'))

      harness.replyNotes(winC, deliveredV2.attempt, REPLY_RECORDED_1)
      expect(await sendV2).toEqual({ ...REPLY_RECORDED_1, windowKey: 'win-c' })
      expect((await harness.confirm(winB, [v2])).ok).toBe(true)
      expect(await harness.confirm(winB, [v2])).toEqual(err('not_found'))
      expect(await harness.dispatch(winC, 1, [v1])).toEqual(busy('already_cleaned'))
    } finally {
      harness.dispose()
    }
  })

  it('releases V1 unconfirmed after source retires when successor only holds V2, isolates V2, and keeps batch atomicity', async () => {
    const harness = createHarness()
    try {
      const [winA, winB, winC] = harness.open()
      const v1 = makeNote({ id: 'n-handoff', body: 'V1 sent before close', updatedAt: 100 })
      const peer = makeNote({ id: 'n-peer', body: 'Batch sibling', updatedAt: 100 })
      const v2 = makeNote({ id: 'n-handoff', body: 'V2 edited in successor', updatedAt: 200 })

      const sendV1 = harness.dispatch(winA, 1, [v1, peer])
      await winC.waitForDelivery(1)
      winA.retire()
      winC.retire()
      expect(await sendV1).toEqual(RECEIPT_LOST)

      const sendV2 = harness.dispatch(winB, 1, [v2], { target: CHAT_TARGET_2 })
      const deliveredV2 = await winB.waitForDelivery(1)
      const queried = await harness.q(winB, [v2])
      const v1Item = requireUnconfirmed(queried, v1.id)
      expect(v1Item).toEqual({
        noteId: v1.id,
        state: 'unconfirmed',
        stage: 'dispatched',
        updatedAt: 100,
        matchesCallerNote: false,
        releaseId: v1Item.releaseId
      })
      expect(v1Item.cleanupSnapshot).toBeUndefined()
      const peerItem = requireUnconfirmed(queried, peer.id)
      expect(peerItem.releaseId).not.toBe(v1Item.releaseId)

      const v1Rel = { noteId: v1.id, releaseId: v1Item.releaseId! }
      expect(
        await harness.rel(winB, [v1Rel], { display: DISPLAY_PAIRED, ownerKey: OWNER_PAIRED })
      ).toEqual(err('not_found'))
      expect(await harness.rel(winA, [v1Rel])).toEqual(err('window_unavailable'))
      expect(
        await harness.rel(winB, [v1Rel, { noteId: peer.id, releaseId: 'bad-sibling-id' }])
      ).toEqual(err('version_mismatch'))

      expect((await harness.rel(winB, [v1Rel])).ok).toBe(true)
      expect(winB.deliveries).toHaveLength(1)
      expect(await harness.rel(winB, [v1Rel])).toEqual(err('wrong_state'))
      expect(harness.peek([v1])).toBeNull()

      expect(requireUnconfirmed(await harness.q(winB, [v2]), peer.id).releaseId).toBe(
        peerItem.releaseId
      )
      harness.replyNotes(winB, deliveredV2.attempt, REPLY_RECORDED_2)
      expect(await sendV2).toEqual({ ...REPLY_RECORDED_2, windowKey: 'win-b' })
      expect((await harness.confirm(winB, [v2])).ok).toBe(true)
    } finally {
      harness.dispose()
    }
  })

  it('deduplicates same multi-file batch to the same paired Chat across in_flight, recorded pending_cleanup, and confirmCleaned while preserving in-flight edits', async () => {
    const harness = createHarness()
    try {
      const [, winB, winC] = harness.open()
      const paired = { display: DISPLAY_PAIRED, ownerKey: OWNER_PAIRED }
      const noteA1 = makeNote({ id: 't04-a', filePath: 'src/a.ts', body: 'A1', updatedAt: 100 })
      const noteB1 = makeNote({ id: 't04-b', filePath: 'src/b.ts', body: 'B1', lineNumber: 24 })
      const noteA2 = { ...noteA1, body: 'Alpha V2 edited in flight', updatedAt: 200 }
      const batch1 = [noteA1, noteB1]

      const send1 = harness.dispatch(winC, 1, batch1, paired)
      const delivered = await winC.waitForDelivery(1)
      expect(delivered).toMatchObject({
        sameWindow: true,
        tabId: 'tab-chat-1',
        request: {
          op: 'deliverNotes',
          target: CHAT_TARGET,
          display: DISPLAY_PAIRED,
          ownerKey: OWNER_PAIRED,
          notes: batch1
        }
      })

      expect(await harness.dispatch(winC, 2, batch1, paired)).toEqual(busy('in_flight'))
      expect(await harness.dispatch(winB, 1, batch1, paired)).toEqual(busy('in_flight'))
      expect(winC.deliveries).toHaveLength(1)

      const inFlightQ = await harness.q(winB, [noteA2, noteB1], paired)
      expect(inFlightQ).toMatchObject({
        ok: true,
        items: [
          { noteId: 't04-a', state: 'in_flight', stage: 'dispatched', matchesCallerNote: false },
          { noteId: 't04-b', state: 'in_flight', stage: 'dispatched', matchesCallerNote: true }
        ]
      })

      harness.replyNotes(winC, delivered.attempt, REPLY_RECORDED_1)
      expect(await send1).toEqual({ ...REPLY_RECORDED_1, windowKey: 'win-c' })

      expect(await harness.dispatch(winC, 3, batch1, paired)).toEqual(busy('pending_cleanup'))
      expect(await harness.dispatch(winB, 2, batch1, paired)).toEqual(busy('pending_cleanup'))
      expect(winC.deliveries).toHaveLength(1)

      const pendingQ = await harness.q(winB, [noteA2, noteB1], {
        ...paired,
        includePendingCleanupSnapshots: true
      })
      const expectPending = (n: NoteSnapshot, matchesCallerNote: boolean) => ({
        noteId: n.id,
        state: 'pending_cleanup',
        stage: 'recorded',
        updatedAt: n.updatedAt,
        matchesCallerNote,
        cleanupSnapshot: n
      })
      expect(pendingQ).toMatchObject({
        ok: true,
        items: [expectPending(noteA1, false), expectPending(noteB1, true)]
      })
      const snapshots = pendingQ.ok ? pendingQ.items.map((item) => item.cleanupSnapshot!) : []
      expect(cleanHost([noteA2, noteB1], snapshots)).toEqual([toComment(noteA2)])
      expect((await harness.confirm(winB, snapshots, paired)).ok).toBe(true)

      expect(await harness.dispatch(winC, 4, batch1, paired)).toEqual(busy('already_cleaned'))
      expect(await harness.dispatch(winB, 3, batch1, paired)).toEqual(busy('already_cleaned'))
      expect(winC.deliveries).toHaveLength(1)
      expect(harness.peek([noteA2], DISPLAY_PAIRED, OWNER_PAIRED)).toBeNull()
    } finally {
      harness.dispose()
    }
  })
})
