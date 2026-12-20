import type { InlineChatThreadLiveState } from '../../shared/inline-chat/inline-chat-types'

export type InlineChatLiveStateEpoch = {
  readonly hostEpoch: number
  readonly sessionEpoch: number
}

const MAX_SESSION_INVALIDATION_EPOCHS = 2048

/** Tracks observed inline-chat live states alongside host and per-session invalidation epochs. */
export class InlineChatLiveStateEpochTracker {
  private readonly liveStates = new Map<string, InlineChatThreadLiveState>()
  private readonly sessionEpochs = new Map<string, number>()
  private hostEpoch = 0
  private nextSessionEpoch = 0
  private evictedSessionEpochFloor = 0

  getMap(): ReadonlyMap<string, InlineChatThreadLiveState> {
    return this.liveStates
  }

  has(sessionId: string): boolean {
    return this.liveStates.has(sessionId)
  }

  capture(sessionId: string): InlineChatLiveStateEpoch {
    return {
      hostEpoch: this.hostEpoch,
      sessionEpoch: this.readSessionEpoch(sessionId)
    }
  }

  isCurrent(sessionId: string, captured: InlineChatLiveStateEpoch): boolean {
    return (
      captured.hostEpoch === this.hostEpoch &&
      captured.sessionEpoch === this.readSessionEpoch(sessionId)
    )
  }

  seedIfUnset(
    sessionId: string,
    liveState: InlineChatThreadLiveState,
    expectedEpoch?: InlineChatLiveStateEpoch
  ): void {
    if (
      liveState === 'idle' ||
      this.liveStates.has(sessionId) ||
      (expectedEpoch !== undefined && !this.isCurrent(sessionId, expectedEpoch))
    ) {
      return
    }
    this.liveStates.set(sessionId, liveState)
  }

  setIfUnset(sessionId: string, liveState: InlineChatThreadLiveState): void {
    if (!this.liveStates.has(sessionId)) {
      this.liveStates.set(sessionId, liveState)
    }
  }

  update(sessionId: string, nextState: InlineChatThreadLiveState): boolean {
    const previous = this.liveStates.get(sessionId) ?? 'idle'
    if (previous === nextState) {
      return false
    }
    this.liveStates.set(sessionId, nextState)
    return true
  }

  forget(sessionId: string): InlineChatThreadLiveState | undefined {
    this.bumpSession(sessionId)
    const previous = this.liveStates.get(sessionId)
    this.liveStates.delete(sessionId)
    return previous
  }

  bumpSession(sessionId: string): void {
    const next = ++this.nextSessionEpoch
    this.sessionEpochs.delete(sessionId)
    this.sessionEpochs.set(sessionId, next)
    if (this.sessionEpochs.size > MAX_SESSION_INVALIDATION_EPOCHS) {
      const oldest = this.sessionEpochs.entries().next().value
      if (oldest) {
        this.sessionEpochs.delete(oldest[0])
        this.evictedSessionEpochFloor = Math.max(this.evictedSessionEpochFloor, oldest[1])
      }
    }
  }

  detachHost(): [string, InlineChatThreadLiveState][] {
    this.hostEpoch += 1
    this.sessionEpochs.clear()
    this.evictedSessionEpochFloor = 0
    const previousStates = Array.from(this.liveStates.entries())
    this.liveStates.clear()
    return previousStates
  }

  bumpHost(): void {
    this.hostEpoch += 1
  }

  private readSessionEpoch(sessionId: string): number {
    return this.sessionEpochs.get(sessionId) ?? this.evictedSessionEpochFloor
  }
}
