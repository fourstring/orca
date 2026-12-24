import { randomUUID } from 'node:crypto'
import type {
  WindowReceipt,
  WindowReply,
  WindowRequest
} from '../../../shared/window-ownership/window-request'
import {
  routeIntent,
  type WindowDestination,
  type WindowRouteResult
} from '../../../shared/window-ownership/window-request-route'
import { WindowRequestLedger } from './window-request-ledger'
import { waitForWindowAck } from './window-request-lifetime'
import { WindowNoteReservationTable } from './window-note-reservations'
import {
  createWorkSignals,
  expectedReply,
  finalizeNonNoteReply,
  interrupted,
  matchesReply,
  raceWorkWithDeadline,
  refused,
  resolveDeliveryReply,
  WindowTargetSummary,
  type InternalDispatchOptions,
  type Pending,
  type Reply,
  type RequestDocument,
  type Route,
  type RoutingCore,
  type Work
} from './window-request-replies'

export type { RequestDocument } from './window-request-replies'

export class WindowRequestBroker {
  private readonly ledgers = new WeakMap<RequestDocument, WindowRequestLedger>()
  private readonly pending = new Map<string, Pending>()
  private readonly closed = new AbortController()
  private active = 0

  constructor(
    private readonly core: RoutingCore,
    private readonly documentOf: (key: string) => RequestDocument | undefined,
    private readonly reservations: WindowNoteReservationTable = new WindowNoteReservationTable()
  ) {}

  dispose(): void {
    this.closed.abort()
  }

  private live(document: RequestDocument): boolean {
    return (
      !document.lifetime.aborted &&
      this.documentOf(document.windowKey) === document &&
      !this.core.isWindowClosing(document.windowKey) &&
      document.isCurrent()
    )
  }

  reply(sender: RequestDocument, reply: WindowReply): void {
    const pending = this.pending.get(reply.attempt)
    if (
      pending?.target === sender &&
      pending.operations === sender.operations &&
      pending.op === reply.op &&
      matchesReply(reply.result, pending.expected, pending.tabId) &&
      Date.now() < pending.expiresAt &&
      this.live(sender)
    ) {
      pending.settle(reply.result)
    }
  }

  dispatch(
    source: RequestDocument,
    request: WindowRequest,
    internal?: InternalDispatchOptions
  ): Promise<WindowReceipt> {
    if (!this.live(source) || this.closed.signal.aborted) {
      return Promise.resolve(refused('forbidden'))
    }
    if (internal) {
      return this.run(source, request, internal)
    }
    const ledger = this.ledgers.get(source) ?? new WindowRequestLedger()
    this.ledgers.set(source, ledger)
    return ledger.dispatch(request, () => this.run(source, request))
  }

  private async run(
    source: RequestDocument,
    request: WindowRequest,
    internal?: InternalDispatchOptions
  ): Promise<WindowReceipt> {
    if (this.active >= 64) {
      return refused('busy')
    }
    const { deadline, deliverySignal, signal, expiresAt } = createWorkSignals(
      this.closed.signal,
      source.lifetime,
      this.core.windowRouteLifetime?.(),
      internal?.signal,
      request.budgetMs
    )
    const work: Work = {
      source,
      request,
      origin: internal?.origin,
      expectedTargetDoc: internal?.expectedTargetDoc,
      signal,
      deliverySignal,
      expiresAt,
      dispatched: false
    }
    if (signal.aborted) {
      return interrupted(work)
    }
    this.active++
    let receipt: WindowReceipt
    try {
      receipt = await raceWorkWithDeadline(work, deadline, request.budgetMs, () => this.route(work))
    } finally {
      this.active--
    }
    if (work.reservationBatchId) {
      this.reservations.settle(work.reservationBatchId, receipt)
    }
    return receipt
  }

  private current(work: Work): boolean {
    return !work.signal.aborted && Date.now() < work.expiresAt && this.live(work.source)
  }

  private async lookup(work: Work, intent = routeIntent(work.request)): Promise<WindowRouteResult> {
    if (!this.core.resolveWindowRoute || !this.current(work)) {
      return { ok: false, reason: 'unsupported' }
    }
    const { windowKey, doc } = work.source
    return this.core.resolveWindowRoute(
      {
        source: { windowKey, doc },
        display: work.request.display,
        ...(work.origin ? { origin: work.origin } : {}),
        intent
      },
      work.signal
    )
  }

  private async route(work: Work): Promise<WindowReceipt> {
    const { request } = work
    const explicit = request.op === 'openFile' && this.documentOf(request.windowKey)
    const route = await this.lookup(work)
    if (!this.current(work)) {
      return interrupted(work)
    }
    if (!route.ok) {
      return refused(route.reason)
    }
    if (request.op !== 'listNoteTargets') {
      if (request.op === 'deliverNotes') {
        const conflict = this.reservations.peekConflict(request)
        if (conflict) {
          return conflict
        }
      }
      const target = route.targets[0]
      if (request.op === 'openFile' && explicit !== this.documentOf(request.windowKey)) {
        return refused('window_unavailable')
      }
      return target ? this.deliver(work, route, target, true) : refused('window_unavailable')
    }
    const queue = route.targets.slice()
    const results = new WindowTargetSummary(!!route.partial)
    work.summary = results
    const collect = async () => {
      while (queue.length && this.current(work)) {
        const target = queue.shift()!
        results.add(await this.deliver(work, route, target, false).catch(() => null))
      }
    }
    await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, collect))
    return results.result(false) ?? refused('unsupported')
  }

  private async deliver(
    work: Work,
    route: Route,
    destination: WindowDestination,
    follow: boolean
  ): Promise<WindowReceipt> {
    const { windowKey, doc } = destination
    const { request, expiresAt, signal } = work
    const target = this.documentOf(windowKey)
    if (!target || !target.operations.has(request.op)) {
      return refused('unsupported')
    }
    if (
      doc !== target.doc ||
      (work.expectedTargetDoc && doc !== work.expectedTargetDoc) ||
      !this.live(target)
    ) {
      return refused('window_unavailable')
    }
    const remaining = Math.max(1, expiresAt - Date.now())
    const ready = await this.core.waitUntilWindowReady(windowKey, remaining)
    if (!this.current(work)) {
      return interrupted(work)
    }
    const fresh = await this.lookup(work)
    if (!this.current(work)) {
      return interrupted(work)
    }
    if (!fresh.ok || fresh.generation !== route.generation) {
      return refused(fresh.ok ? 'stale_layout' : fresh.reason)
    }
    const actual = fresh.targets.find((row) => row.windowKey === windowKey && row.doc === doc)
    if (!actual && follow && request.op === 'deliverNotes' && fresh.targets[0]) {
      if (fresh.targets[0].windowKey === windowKey) {
        return refused('window_unavailable')
      }
      return this.deliver(work, fresh, fresh.targets[0], false)
    }
    if (!ready || !actual || !this.live(target) || !target.operations.has(request.op)) {
      return refused(actual ? 'window_unavailable' : 'moved')
    }
    if (request.op === 'openFile' && windowKey !== request.windowKey) {
      return refused('moved')
    }
    if (work.expectedTargetDoc && actual.doc !== work.expectedTargetDoc) {
      return refused('window_unavailable')
    }
    const attempt = randomUUID()
    const detachedNotes = request.op === 'deliverNotes'
    const end = AbortSignal.any([detachedNotes ? work.deliverySignal : signal, target.lifetime])
    const { groupId, tabId } = actual
    const expected = expectedReply(request)
    if (expected !== 'selection' && expected !== 'targets' && (!groupId || !tabId)) {
      return refused('binding_changed')
    }
    if (Date.now() >= expiresAt) {
      return refused('timeout')
    }
    if (detachedNotes) {
      const reserved = this.reservations.reserve(request)
      if (!reserved.ok) {
        return reserved.refusal
      }
      work.reservationBatchId = reserved.batchId
    }
    work.dispatched =
      detachedNotes || (request.op === 'openFile' && request.action.kind === 'navigate')
    const reply = await waitForWindowAck<Reply>(
      Math.max(1, expiresAt - Date.now()),
      { status: 'unknown', stage: 'dispatched', reason: 'timeout' },
      { status: 'unknown', stage: 'dispatched', reason: 'lost' },
      (stop) => {
        end.addEventListener('abort', stop, { once: true })
        return () => end.removeEventListener('abort', stop)
      },
      (settle) => {
        this.pending.set(attempt, {
          target,
          operations: target.operations,
          op: request.op,
          expected,
          tabId,
          expiresAt,
          settle
        })
        return () => {
          this.pending.delete(attempt)
        }
      },
      () =>
        target.send({
          attempt,
          request,
          expiresAt,
          groupId,
          tabId,
          ...(request.op === 'openFile' ? {} : { sameWindow: work.source === target })
        })
    )
    if (detachedNotes) {
      return resolveDeliveryReply(work, reply, windowKey)
    }
    return finalizeNonNoteReply({
      work,
      route,
      reply,
      windowKey,
      doc,
      isStillValid: () => this.current(work) && this.live(target),
      lookup: (intent) => this.lookup(work, intent)
    })
  }
}
