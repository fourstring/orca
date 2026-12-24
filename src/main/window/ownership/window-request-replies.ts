import type {
  WindowDelivery,
  WindowOperation,
  WindowReceipt,
  WindowRefusal,
  WindowReply,
  WindowRequest
} from '../../../shared/window-ownership/window-request'
import type {
  WindowRouteQuery,
  WindowRouteResult
} from '../../../shared/window-ownership/window-request-route'
import type { DesktopWindowOwnershipCore } from './desktop-window-ownership-core'

export type RequestDocument = {
  windowKey: string
  doc: string
  lifetime: AbortSignal
  operations: ReadonlySet<WindowOperation>
  isCurrent(): boolean
  send(delivery: WindowDelivery): void
}

export type RoutingCore = Pick<
  DesktopWindowOwnershipCore,
  'resolveWindowRoute' | 'windowRouteLifetime' | 'waitUntilWindowReady' | 'isWindowClosing'
>
export type Reply = WindowReply['result']
export type Pending = {
  target: RequestDocument
  operations: ReadonlySet<WindowOperation>
  op: WindowOperation
  expected: ReturnType<typeof expectedReply>
  tabId?: string
  expiresAt: number
  settle: (reply: Reply) => void
}
export type Route = Extract<WindowRouteResult, { ok: true }>
export type InternalDispatchOptions = {
  readonly origin?: WindowRouteQuery['origin']
  readonly expectedTargetDoc?: string
  readonly signal?: AbortSignal
}
export type Work = {
  source: RequestDocument
  request: WindowRequest
  origin?: WindowRouteQuery['origin']
  expectedTargetDoc?: string
  expiresAt: number
  signal: AbortSignal
  deliverySignal: AbortSignal
  dispatched: boolean
  reservationBatchId?: string
  summary?: WindowTargetSummary
}

export function createWorkSignals(
  closed: AbortSignal,
  sourceLifetime: AbortSignal,
  backend: AbortSignal | undefined,
  internalSignal: AbortSignal | undefined,
  budgetMs: number
) {
  const deadline = new AbortController()
  const deliverySignal = AbortSignal.any([
    closed,
    deadline.signal,
    ...(internalSignal ? [internalSignal] : [])
  ])
  const signal = AbortSignal.any([deliverySignal, sourceLifetime, ...(backend ? [backend] : [])])
  return { deadline, deliverySignal, signal, expiresAt: Date.now() + budgetMs }
}

export function isPostDispatchDetachedDelivery(work: Work): boolean {
  return work.request.op === 'deliverNotes' && work.dispatched
}

export async function raceWorkWithDeadline(
  work: Work,
  deadline: AbortController,
  budgetMs: number,
  run: () => Promise<WindowReceipt>
): Promise<WindowReceipt> {
  const timer = setTimeout(() => deadline.abort(), budgetMs)
  timer.unref?.()
  const stopped = Promise.withResolvers<WindowReceipt>()
  const stopDelivery = () =>
    stopped.resolve(
      (deadline.signal.aborted ? work.summary?.result(true) : undefined) ?? interrupted(work)
    )
  const stopPreDispatch = () => {
    if (!isPostDispatchDetachedDelivery(work)) {
      stopDelivery()
    }
  }
  work.signal.addEventListener('abort', stopPreDispatch, { once: true })
  work.deliverySignal.addEventListener('abort', stopDelivery, { once: true })
  try {
    return await Promise.race([run(), stopped.promise])
  } catch {
    return interrupted(work)
  } finally {
    work.signal.removeEventListener('abort', stopPreDispatch)
    work.deliverySignal.removeEventListener('abort', stopDelivery)
    clearTimeout(timer)
    deadline.abort()
  }
}

export function resolveDeliveryReply(work: Work, reply: Reply, windowKey: string): WindowReceipt {
  if (reply.status === 'notExecuted' || reply.status === 'unknown') {
    return reply
  }
  if (reply.status === 'completed' && (reply.stage === 'recorded' || reply.stage === 'submitted')) {
    return { ...reply, windowKey }
  }
  return interrupted(work)
}

export async function finalizeNonNoteReply(args: {
  readonly work: Work
  readonly route: Route
  readonly reply: Reply
  readonly windowKey: string
  readonly doc: string
  readonly isStillValid: () => boolean
  readonly lookup: (intent: WindowRouteQuery['intent']) => Promise<WindowRouteResult>
}): Promise<WindowReceipt> {
  const { work, route, reply, windowKey, doc, isStillValid, lookup } = args
  if (!isStillValid()) {
    return interrupted(work)
  }
  if (reply.status === 'notExecuted' || reply.status === 'unknown') {
    return reply
  }
  if (work.request.op === 'listNoteTargets' && reply.status === 'targets') {
    const items = reply.items.map(({ tabId, target }) => ({ tabId, target }))
    const check = await lookup({ op: 'listNoteTargets', verify: { windowKey, doc, items } })
    if (!check.ok || check.generation !== route.generation || !isStillValid()) {
      return refused('moved')
    }
    return {
      status: 'targets',
      items: reply.items.map((item) => ({ ...item, windowKey })),
      partial: false
    }
  }
  if (reply.status === 'selection') {
    const check = await lookup({
      op: 'openFile',
      windowKey,
      selection: { doc, activeGroupId: reply.activeGroupId }
    })
    if (!check.ok) {
      return refused(check.reason)
    }
    const chosen = check.targets[0]?.groupId
    return chosen && check.generation === route.generation && isStillValid()
      ? { status: 'placement', windowKey, groupId: chosen }
      : refused('stale_layout')
  }
  return reply.status === 'completed' ? { ...reply, windowKey } : interrupted(work)
}

export const refused = (reason: WindowRefusal['reason']): WindowRefusal => ({
  status: 'notExecuted',
  reason
})

export function interrupted(work: Work): WindowReceipt {
  const timeout = Date.now() >= work.expiresAt
  return work.dispatched
    ? { status: 'unknown', stage: 'dispatched', reason: timeout ? 'timeout' : 'lost' }
    : refused(timeout ? 'timeout' : 'window_unavailable')
}

export function expectedReply(request: WindowRequest) {
  if (request.op === 'listNoteTargets') {
    return 'targets'
  }
  if (request.op === 'openFile') {
    return request.action.kind === 'placement' ? 'selection' : 'navigated'
  }
  return request.target.kind === 'terminal' ? 'submitted' : 'recorded'
}

export function matchesReply(
  result: WindowReply['result'],
  expected: ReturnType<typeof expectedReply>,
  tabId: string | undefined
): boolean {
  switch (result.status) {
    case 'completed':
      return result.stage === expected && result.tabId === tabId
    case 'unknown':
      if (result.stage === 'dispatched') {
        return true
      }
      if (expected === 'submitted') {
        return result.stage !== 'expired'
      }
      return expected === 'recorded' && result.stage === 'submitted'
    case 'notExecuted':
      return true
    case 'selection':
    case 'targets':
      return result.status === expected
  }
}

type Summary = Extract<WindowReceipt, { status: 'targets' }>

export class WindowTargetSummary {
  private readonly seen = new Set<string>()
  private bytes = 0
  private received = false
  private readonly items: Summary['items'] = []

  constructor(private partial: boolean) {}

  add(reply: WindowReceipt | null): void {
    if (reply?.status !== 'targets') {
      this.partial = true
      return
    }
    this.received = true
    for (const item of reply.items) {
      const key = JSON.stringify(item.target)
      if (this.seen.has(key)) {
        continue
      }
      this.bytes += Buffer.byteLength(JSON.stringify(item)) + 1
      if (this.items.length >= 128 || this.bytes > 256 * 1024 - 128) {
        this.partial = true
        break
      }
      this.seen.add(key)
      this.items.push(item)
    }
  }

  result(interrupted: boolean): Summary | undefined {
    return this.received
      ? { status: 'targets', items: [...this.items], partial: interrupted || this.partial }
      : undefined
  }
}
