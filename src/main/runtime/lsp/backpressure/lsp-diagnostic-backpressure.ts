import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { LspDiagnosticBackpressureTransform } from '../session-pool/lsp-session-dynamic-capabilities'
import {
  LspWorkspaceBurstDetector,
  type LspWorkspaceBurstDetectorOptions
} from './lsp-workspace-burst-detector'

export { LspWorkspaceBurstDetector, type LspWorkspaceBurstDetectorOptions }

export type LspDiagnosticsPushEvent = Extract<LspServerPushEvent, { type: 'diagnostics' }>

export type LspDiagnosticBackpressureOptions = {
  readonly isDocumentOpen: (sessionKey: string, documentUri: string) => boolean
  readonly emitDeferredEvent: (sessionKey: string, event: LspDiagnosticsPushEvent) => void
  readonly burstDetector?: LspWorkspaceBurstDetector
  readonly activeOpenThrottleMs?: number
  readonly backgroundWindowMs?: number
  readonly burstBackgroundWindowMs?: number
  readonly maxQueuedPerSession?: number
  readonly now?: () => number
}

type SessionDiagnosticQueue = {
  readonly pendingByUri: Map<string, LspDiagnosticsPushEvent>
  readonly lastOpenEmitAtByUri: Map<string, number>
  timer: ReturnType<typeof setTimeout> | null
  timerDueAt: number
}

export class LspDiagnosticBackpressureController {
  private readonly isDocumentOpen: LspDiagnosticBackpressureOptions['isDocumentOpen']
  private readonly emitDeferredEvent: LspDiagnosticBackpressureOptions['emitDeferredEvent']
  private readonly burstDetector?: LspWorkspaceBurstDetector
  private readonly activeOpenThrottleMs: number
  private readonly backgroundWindowMs: number
  private readonly burstBackgroundWindowMs: number
  private readonly maxQueuedPerSession: number
  private readonly now: () => number
  private readonly sessions = new Map<string, SessionDiagnosticQueue>()
  private coalescedRevisions = 0
  private evictedEntries = 0
  private disposed = false

  constructor(options: LspDiagnosticBackpressureOptions) {
    this.isDocumentOpen = options.isDocumentOpen
    this.emitDeferredEvent = options.emitDeferredEvent
    this.burstDetector = options.burstDetector
    this.activeOpenThrottleMs = Math.max(0, options.activeOpenThrottleMs ?? 40)
    this.backgroundWindowMs = Math.max(0, options.backgroundWindowMs ?? 120)
    this.burstBackgroundWindowMs = Math.max(
      this.backgroundWindowMs,
      options.burstBackgroundWindowMs ?? 350
    )
    this.maxQueuedPerSession = Math.max(4, options.maxQueuedPerSession ?? 256)
    this.now = options.now ?? (() => Date.now())
  }

  get stats(): { coalescedRevisions: number; evictedEntries: number; pendingSessions: number } {
    return {
      coalescedRevisions: this.coalescedRevisions,
      evictedEntries: this.evictedEntries,
      pendingSessions: this.sessions.size
    }
  }
  createTransform(): LspDiagnosticBackpressureTransform {
    return (event) => this.transform(event)
  }
  hasPendingDiagnostic(sessionKey: string, documentUri: string): boolean {
    return Boolean(this.sessions.get(sessionKey)?.pendingByUri.has(documentUri))
  }

  transform(event: LspDiagnosticsPushEvent): LspServerPushEvent | null {
    if (this.disposed) {
      return null
    }
    const queue = this.sessions.get(event.sessionKey)

    // Never delay or drop `diagnostics: []` clears so closed/deleted/fixed files never retain ghost markers.
    if (event.diagnostics.length === 0) {
      if (queue?.pendingByUri.delete(event.documentUri)) {
        this.coalescedRevisions += 1
        if (queue.pendingByUri.size === 0) {
          this.clearQueueTimer(queue)
        }
      }
      queue?.lastOpenEmitAtByUri.delete(event.documentUri)
      return event
    }

    const existingQueued = queue?.pendingByUri.get(event.documentUri)
    if (
      existingQueued?.version !== undefined &&
      event.version !== undefined &&
      event.version < existingQueued.version
    ) {
      this.coalescedRevisions += 1
      return null
    }

    const currentNow = this.now()
    if (this.isDocumentOpen(event.sessionKey, event.documentUri)) {
      const lastEmitAt = queue?.lastOpenEmitAtByUri.get(event.documentUri)
      if (
        !existingQueued &&
        (this.activeOpenThrottleMs === 0 ||
          lastEmitAt === undefined ||
          currentNow - lastEmitAt >= this.activeOpenThrottleMs)
      ) {
        this.recordOpenEmit(this.getOrCreateQueue(event.sessionKey), event.documentUri, currentNow)
        return event
      }
      const delayMs =
        lastEmitAt !== undefined
          ? Math.max(1, this.activeOpenThrottleMs - (currentNow - lastEmitAt))
          : Math.max(1, this.activeOpenThrottleMs)
      this.enqueueLatest(event.sessionKey, event, delayMs, currentNow)
      return null
    }

    const bgWindowMs = this.burstDetector?.isBurstActive()
      ? this.burstBackgroundWindowMs
      : this.backgroundWindowMs
    if (bgWindowMs === 0) {
      return event
    }
    this.enqueueLatest(event.sessionKey, event, bgWindowMs, currentNow)
    return null
  }

  flushDocument(sessionKey: string, documentUri: string): void {
    const queue = this.disposed ? undefined : this.sessions.get(sessionKey)
    if (!queue) {
      return
    }
    queue.lastOpenEmitAtByUri.delete(documentUri)
    const pending = queue.pendingByUri.get(documentUri)
    if (!pending) {
      return
    }
    queue.pendingByUri.delete(documentUri)
    if (queue.pendingByUri.size === 0) {
      this.clearQueueTimer(queue)
      if (queue.lastOpenEmitAtByUri.size === 0) {
        this.sessions.delete(sessionKey)
      }
    }
    this.emitDeferredEvent(sessionKey, pending)
  }

  flushSession(sessionKey: string): void {
    const queue = this.sessions.get(sessionKey)
    if (!queue) {
      return
    }
    this.clearQueueTimer(queue)
    this.sessions.delete(sessionKey)
    const batch = this.disposed ? [] : [...queue.pendingByUri.values()]
    queue.pendingByUri.clear()
    for (const item of batch) {
      this.emitDeferredEvent(sessionKey, item)
    }
  }

  discardSession(sessionKey: string): void {
    const queue = this.sessions.get(sessionKey)
    if (queue) {
      this.clearQueueTimer(queue)
      queue.pendingByUri.clear()
      queue.lastOpenEmitAtByUri.clear()
      this.sessions.delete(sessionKey)
    }
  }

  flushAll(): void {
    for (const sessionKey of this.sessions.keys()) {
      this.flushSession(sessionKey)
    }
  }

  dispose(): void {
    if (!this.disposed) {
      this.flushAll()
      this.disposed = true
      for (const sessionKey of this.sessions.keys()) {
        this.discardSession(sessionKey)
      }
      this.burstDetector?.reset()
    }
  }

  private enqueueLatest(
    sessionKey: string,
    event: LspDiagnosticsPushEvent,
    windowMs: number,
    currentNow: number
  ): void {
    const queue = this.getOrCreateQueue(sessionKey)
    if (queue.pendingByUri.has(event.documentUri)) {
      this.coalescedRevisions += 1
    } else if (queue.pendingByUri.size >= this.maxQueuedPerSession) {
      this.flushOldestEntryToMakeRoom(sessionKey, queue, currentNow)
    }
    queue.pendingByUri.set(event.documentUri, event)
    this.armQueueTimer(sessionKey, queue, windowMs, currentNow)
  }

  private flushOldestEntryToMakeRoom(
    sessionKey: string,
    queue: SessionDiagnosticQueue,
    currentNow: number
  ): void {
    let victimUri: string | undefined
    for (const uri of queue.pendingByUri.keys()) {
      if (!this.isDocumentOpen(sessionKey, uri)) {
        victimUri = uri
        break
      }
    }
    victimUri ??= queue.pendingByUri.keys().next().value
    const victim = victimUri !== undefined ? queue.pendingByUri.get(victimUri) : undefined
    if (victimUri !== undefined) {
      queue.pendingByUri.delete(victimUri)
      this.evictedEntries += 1
    }
    if (victim && !this.disposed) {
      if (this.isDocumentOpen(sessionKey, victim.documentUri)) {
        this.recordOpenEmit(queue, victim.documentUri, currentNow)
      }
      this.emitDeferredEvent(sessionKey, victim)
    }
  }

  private armQueueTimer(
    sessionKey: string,
    queue: SessionDiagnosticQueue,
    delayMs: number,
    currentNow: number
  ): void {
    const targetDueAt = currentNow + delayMs
    if (queue.timer !== null && queue.timerDueAt <= targetDueAt) {
      return
    }
    this.clearQueueTimer(queue)
    queue.timerDueAt = targetDueAt
    queue.timer = setTimeout(() => {
      queue.timer = null
      queue.timerDueAt = 0
      this.drainSessionDueBatch(sessionKey, queue)
    }, delayMs)
    queue.timer.unref?.()
  }

  private drainSessionDueBatch(sessionKey: string, queue: SessionDiagnosticQueue): void {
    if (!this.disposed && queue.pendingByUri.size > 0) {
      const flushNowAt = this.now()
      const batch = [...queue.pendingByUri.values()]
      queue.pendingByUri.clear()
      for (const item of batch) {
        if (this.isDocumentOpen(sessionKey, item.documentUri)) {
          this.recordOpenEmit(queue, item.documentUri, flushNowAt)
        }
        this.emitDeferredEvent(sessionKey, item)
      }
    }
  }

  private recordOpenEmit(queue: SessionDiagnosticQueue, uri: string, timestamp: number): void {
    queue.lastOpenEmitAtByUri.delete(uri)
    if (queue.lastOpenEmitAtByUri.size >= this.maxQueuedPerSession) {
      const oldest = queue.lastOpenEmitAtByUri.keys().next().value
      if (oldest !== undefined) {
        queue.lastOpenEmitAtByUri.delete(oldest)
      }
    }
    queue.lastOpenEmitAtByUri.set(uri, timestamp)
  }

  private getOrCreateQueue(sessionKey: string): SessionDiagnosticQueue {
    let queue = this.sessions.get(sessionKey)
    if (!queue) {
      queue = {
        pendingByUri: new Map(),
        lastOpenEmitAtByUri: new Map(),
        timer: null,
        timerDueAt: 0
      }
      this.sessions.set(sessionKey, queue)
    }
    return queue
  }

  private clearQueueTimer(queue: SessionDiagnosticQueue): void {
    if (queue.timer !== null) {
      clearTimeout(queue.timer)
      queue.timer = null
      queue.timerDueAt = 0
    }
  }
}
