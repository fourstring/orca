import type { InlineChatSubscriptionEvent } from '../../shared/inline-chat/inline-chat-types'

export type InlineChatEventListener = (event: InlineChatSubscriptionEvent) => void

export type InlineChatSubscribeOptions = {
  repoCommonDirKeys?: readonly string[]
}

type SubscriberEntry = {
  listener: InlineChatEventListener
  repoFilter: ReadonlySet<string> | null
}

function matchesRepoFilter(
  filter: ReadonlySet<string> | null,
  event: InlineChatSubscriptionEvent
): boolean {
  if (filter === null) {
    return true
  }
  if (filter.has(event.repoCommonDirKey)) {
    return true
  }
  return event.remoteKeys.some((remoteKey) => filter.has(remoteKey))
}

const MAX_CLAIMED_TURN_UPDATES = 512

/** Fan-out event bus for inline-chat incremental subscription events with optional repo filtering. */
export class InlineChatEventBus {
  private readonly subscribers = new Set<SubscriberEntry>()
  private readonly claimedTurnUpdates = new Set<string>()

  constructor(private readonly logger: Pick<Console, 'warn'> = console) {}

  subscribe(listener: InlineChatEventListener, options?: InlineChatSubscribeOptions): () => void {
    const rawKeys = options?.repoCommonDirKeys?.filter((key) => key.length > 0) ?? []
    const entry: SubscriberEntry = {
      listener,
      repoFilter: rawKeys.length > 0 ? new Set(rawKeys) : null
    }
    this.subscribers.add(entry)
    return () => {
      this.subscribers.delete(entry)
    }
  }

  emit(event: InlineChatSubscriptionEvent): void {
    if (this.subscribers.size === 0) {
      return
    }
    const snapshot = Array.from(this.subscribers)
    for (const entry of snapshot) {
      if (!this.subscribers.has(entry) || !matchesRepoFilter(entry.repoFilter, event)) {
        continue
      }
      try {
        entry.listener(event)
      } catch (error) {
        this.logger.warn('[inline-chat] Subscription event listener threw:', error)
      }
    }
  }

  subscriberCount(): number {
    return this.subscribers.size
  }

  claimTurnUpdate(sessionId: string, turnId: string): boolean {
    const key = `${sessionId}\0${turnId}`
    if (this.claimedTurnUpdates.has(key)) {
      return false
    }
    if (this.claimedTurnUpdates.size >= MAX_CLAIMED_TURN_UPDATES) {
      const oldest = this.claimedTurnUpdates.values().next().value
      if (oldest !== undefined) {
        this.claimedTurnUpdates.delete(oldest)
      }
    }
    this.claimedTurnUpdates.add(key)
    return true
  }

  forgetSessionTurnUpdates(sessionId: string): void {
    const prefix = `${sessionId}\0`
    for (const key of this.claimedTurnUpdates) {
      if (key.startsWith(prefix)) {
        this.claimedTurnUpdates.delete(key)
      }
    }
  }

  clear(): void {
    this.subscribers.clear()
    this.claimedTurnUpdates.clear()
  }
}
