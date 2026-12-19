import { describe, expect, it, vi } from 'vitest'
import type { AgentSessionStatusEvent } from '../../shared/agent-session/agent-session-wire'
import type { InlineChatSubscriptionEvent } from '../../shared/inline-chat/inline-chat-types'
import { InlineChatEventBus } from './inline-chat-event-bus'
import { InlineChatHostObserver, type InlineChatObservedHost } from './inline-chat-host-observer'
import {
  emitThreadLiveStateEventForSession,
  type InlineChatLiveStateEventDb
} from './inline-chat-service-projections'
import { readFreshInlineChatSessionLiveState } from './inline-chat-session-metadata'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('inline-chat liveState invariants', () => {
  it('emits idle when fallback agentRunning seeded working before the first status event arrives', () => {
    let emitStatus: ((event: AgentSessionStatusEvent) => void) | null = null
    let running = true
    const store = { getConversation: () => null, getRecord: () => null }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: InlineChatHostObserver only accesses host.deps.store.{getConversation,getRecord}.
    const deps = { store } as unknown as InlineChatObservedHost['deps']
    const host: InlineChatObservedHost = {
      deps,
      subscribeStatus: (sub) => {
        emitStatus = sub.emit
        return () => {}
      },
      subscribeTurnCompletions: () => () => {},
      readStatusSummary: () => undefined,
      publishedWork: () => undefined,
      approvalPrompt: async () => null,
      getSessionSubscriberCount: () => 0,
      agentRunning: () => running,
      cancel: vi.fn<InlineChatObservedHost['cancel']>()
    }

    const changes: { sessionId: string; liveState: string }[] = []
    const observer = new InlineChatHostObserver({
      getHost: () => host,
      subscribeHostChanged: () => () => {},
      isHostInSameRuntime: () => true,
      onLiveStateChanged: (sessionId, liveState) => changes.push({ sessionId, liveState }),
      onPendingApproval: () => {},
      onApprovalCleared: () => {},
      onSubscriberCountChanged: () => {},
      onTurnCompleted: () => {},
      onHostBound: () => {}
    })
    observer.syncHostBinding()

    // Fallback metadata read during inlineChat.create observes working while status feed is still cold.
    const initial = readFreshInlineChatSessionLiveState('sess-cold', {
      host,
      liveStates: observer.getLiveStateMap(),
      onFallbackLiveState: (sid, state) => observer.seedObservedLiveStateIfUnset(sid, state)
    })
    expect(initial).toBe('working')
    expect(observer.getLiveStateMap().get('sess-cold')).toBe('working')

    // Async coalesced status feed emits idle as its first event -> must emit idle instead of dropping.
    running = false
    emitStatus!({
      type: 'status',
      session: {
        sessionId: 'sess-cold',
        workspaceId: 'wt-1',
        agent: 'opencode2',
        purpose: 'inline-chat',
        status: 'idle',
        latestPrompt: 'Explain',
        updatedAt: Date.now()
      }
    })
    expect(changes).toEqual([{ sessionId: 'sess-cold', liveState: 'idle' }])
    expect(
      readFreshInlineChatSessionLiveState('sess-cold', {
        host,
        liveStates: observer.getLiveStateMap(),
        onFallbackLiveState: (sid, state) => observer.seedObservedLiveStateIfUnset(sid, state)
      })
    ).toBe('idle')

    observer.dispose()
  })

  it('drops stale out-of-order working emissions after liveState already settled to idle', async () => {
    const eventBus = new InlineChatEventBus()
    const emitted: InlineChatSubscriptionEvent[] = []
    eventBus.subscribe((event) => emitted.push(event))

    const workingLookup = createDeferred<{ id: string; anchorId: string } | null>()
    let call = 0
    const db: InlineChatLiveStateEventDb = {
      isOpen: () => true,
      getThreadBySessionId: () => {
        call += 1
        return call === 1 ? workingLookup.promise : Promise.resolve({ id: 't1', anchorId: 'a1' })
      },
      getAnchorById: async () => ({ id: 'a1', repoCommonDirKey: 'repo-1' }),
      getAnchorRemotes: async () => []
    }

    let currentLiveState: 'working' | 'idle' = 'working'
    const staleWorkingEmit = emitThreadLiveStateEventForSession({
      db,
      eventBus,
      sessionId: 's1',
      liveState: 'working',
      isStillCurrent: () => currentLiveState === 'working'
    })

    currentLiveState = 'idle'
    await emitThreadLiveStateEventForSession({
      db,
      eventBus,
      sessionId: 's1',
      liveState: 'idle',
      isStillCurrent: () => currentLiveState === 'idle'
    })

    // Resolve the earlier working DB lookup AFTER idle was already emitted.
    workingLookup.resolve({ id: 't1', anchorId: 'a1' })
    await staleWorkingEmit

    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      type: 'threadLiveStateChanged',
      anchorId: 'a1',
      threadId: 't1',
      liveState: 'idle'
    })
  })
})
