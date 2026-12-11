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

/** Fan-out event bus for inline-chat incremental subscription events with optional repo filtering. */
export class InlineChatEventBus {
  private readonly subscribers = new Set<SubscriberEntry>()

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

  clear(): void {
    this.subscribers.clear()
  }
}
