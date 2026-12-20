import { describe, expect, it, vi } from 'vitest'
import type {
  AgentSessionStatusEvent,
  AgentSessionStatusSummary
} from '../../shared/agent-session/agent-session-wire'
import type { InlineChatSubscriptionEvent } from '../../shared/inline-chat/inline-chat-types'
import {
  resetSharedInlineChatDbWorkerClient,
  setSharedInlineChatDbWorkerFactory
} from './db-worker/inline-chat-db-worker-client'
import type { InlineChatDbWorkerResponse } from './db-worker/inline-chat-db-worker-protocol'
import { InlineChatEventBus } from './inline-chat-event-bus'
import { InlineChatHostObserver, type InlineChatObservedHost } from './inline-chat-host-observer'
import {
  emitThreadLiveStateEventForSession,
  type InlineChatLiveStateEventDb
} from './inline-chat-service-projections'
import {
  readFreshInlineChatSessionLiveState,
  readInlineChatSessionMetadataBatch
} from './inline-chat-session-metadata'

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

  it('does not re-seed working when slow metadata batch resolves after removed -> onClosed and emits idle on close (R33)', async () => {
    let emitStatus: ((event: AgentSessionStatusEvent) => void) | null = null
    let emitClosed: ((sessionId: string) => void) | null = null
    const workingSummary: AgentSessionStatusSummary = {
      sessionId: 'sess-close-race',
      workspaceId: 'wt-1',
      agent: 'opencode2',
      purpose: 'inline-chat',
      status: 'working',
      latestPrompt: 'Explain this function',
      updatedAt: Date.now()
    }
    let currentSummary: AgentSessionStatusSummary | undefined = workingSummary
    let running = true

    const store = {
      getConversation: (id: string) =>
        id === 'sess-close-race' ? { purpose: 'inline-chat', provider: 'opencode2' } : null,
      getRecord: () => null
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: InlineChatHostObserver only accesses host.deps.store.{getConversation,getRecord}.
    const deps = { store } as unknown as InlineChatObservedHost['deps']
    const makeHost = (): InlineChatObservedHost => ({
      deps,
      subscribeStatus: (sub) => {
        emitStatus = sub.emit
        return () => {}
      },
      subscribeTurnCompletions: (sub) => {
        emitClosed = sub.onClosed ?? null
        return () => {}
      },
      readStatusSummary: (id) => (id === 'sess-close-race' ? currentSummary : undefined),
      publishedWork: () => undefined,
      approvalPrompt: async () => null,
      getSessionSubscriberCount: () => 0,
      agentRunning: (id) => id === 'sess-close-race' && running,
      cancel: vi.fn<InlineChatObservedHost['cancel']>()
    })
    let activeHost: InlineChatObservedHost | null = makeHost()
    let notifyHostChanged: (() => void) | null = null

    const changes: { sessionId: string; liveState: string }[] = []
    const observer = new InlineChatHostObserver({
      getHost: () => activeHost,
      subscribeHostChanged: (listener) => {
        notifyHostChanged = listener
        return () => {}
      },
      isHostInSameRuntime: () => true,
      onLiveStateChanged: (sessionId, liveState) => changes.push({ sessionId, liveState }),
      onPendingApproval: () => {},
      onApprovalCleared: () => {},
      onSubscriberCountChanged: () => {},
      onTurnCompleted: () => {},
      onHostBound: () => {}
    })
    observer.syncHostBinding()

    // Seed observed working state via status event, then clear recorded transitions.
    emitStatus!({ type: 'status', session: workingSummary })
    expect(observer.getLiveStateMap().get('sess-close-race')).toBe('working')
    changes.length = 0

    // Delay the domain-DB read inside readInlineChatSessionMetadataBatch.
    const dbRequestReceived = createDeferred<void>()
    const dbReplyRelease = createDeferred<void>()
    setSharedInlineChatDbWorkerFactory(() => {
      const messageListeners = new Set<(message: unknown) => void>()
      const exitListeners = new Set<(code: number) => void>()
      return {
        postMessage(message: unknown) {
          const reqId =
            typeof message === 'object' &&
            message !== null &&
            'id' in message &&
            typeof message.id === 'number'
              ? message.id
              : 0
          dbRequestReceived.resolve()
          void dbReplyRelease.promise.then(() => {
            const resp: InlineChatDbWorkerResponse = {
              id: reqId,
              ok: true,
              value: { providers: [], messageCounts: [['sess-close-race', 2]] }
            }
            for (const listener of messageListeners) {
              listener(resp)
            }
          })
        },
        on(event, listener) {
          if (event === 'message') {
            messageListeners.add(listener)
          } else if (event === 'exit') {
            exitListeners.add(listener)
          }
        },
        off(event, listener) {
          if (event === 'message') {
            messageListeners.delete(listener)
          } else if (event === 'exit') {
            exitListeners.delete(listener)
          }
        },
        removeAllListeners() {
          messageListeners.clear()
          exitListeners.clear()
        },
        async terminate() {
          for (const listener of exitListeners) {
            listener(0)
          }
          return 0
        },
        unref() {}
      }
    })

    const buildMetadataOptions = () => ({
      host: activeHost,
      getHost: () => activeHost,
      openedStore: null,
      domainDbPath: '/tmp/agent-session-domain.db',
      sqliteAvailable: true,
      liveStates: observer.getLiveStateMap(),
      captureLiveStateEpoch: (sid: string) => observer.captureLiveStateEpoch(sid),
      isLiveStateEpochCurrent: (sid: string, epoch: { hostEpoch: number; sessionEpoch: number }) =>
        observer.isLiveStateEpochCurrent(sid, epoch),
      onFallbackLiveState: (
        sid: string,
        state: 'idle' | 'working' | 'waiting-approval',
        epoch?: { hostEpoch: number; sessionEpoch: number }
      ) => observer.seedObservedLiveStateIfUnset(sid, state, epoch)
    })

    try {
      const batchPromise = readInlineChatSessionMetadataBatch(
        ['sess-close-race'],
        buildMetadataOptions()
      )
      await dbRequestReceived.promise

      // Host closes the unlisted/non-background session: removed -> onClosed while DB read is in flight.
      currentSummary = undefined
      running = false
      emitStatus!({ type: 'removed', sessionIds: ['sess-close-race'] })
      emitClosed!('sess-close-race')

      // Transition down from observed working must emit idle exactly once (not []).
      expect(changes).toEqual([{ sessionId: 'sess-close-race', liveState: 'idle' }])
      expect(observer.getLiveStateMap().get('sess-close-race')).toBeUndefined()

      // Delayed DB resolves: must stay idle and MUST NOT re-seed working into observer.liveStates.
      dbReplyRelease.resolve()
      const batch = await batchPromise
      expect(batch.get('sess-close-race')?.liveState).toBe('idle')
      expect(observer.getLiveStateMap().get('sess-close-race')).toBeUndefined()

      // Subsequent fresh read must return idle (even if a stale pre-await fallbackSummary is supplied).
      expect(
        readFreshInlineChatSessionLiveState(
          'sess-close-race',
          {
            host: activeHost,
            liveStates: observer.getLiveStateMap(),
            onFallbackLiveState: (sid, state) => observer.seedObservedLiveStateIfUnset(sid, state)
          },
          workingSummary
        )
      ).toBe('idle')
      expect(observer.getLiveStateMap().get('sess-close-race')).toBeUndefined()

      // Per-session close epoch also rejects stale re-seeding even if agentRunning transiently stays true.
      const preCloseEpoch = observer.captureLiveStateEpoch('sess-close-race')
      running = true
      emitStatus!({ type: 'removed', sessionIds: ['sess-close-race'] })
      expect(
        readFreshInlineChatSessionLiveState(
          'sess-close-race',
          buildMetadataOptions(),
          workingSummary,
          preCloseEpoch
        )
      ).toBe('idle')
      expect(observer.getLiveStateMap().get('sess-close-race')).toBeUndefined()

      // Host change invalidates previously captured epochs even when agentRunning is still true.
      const preHostSwapEpoch = observer.captureLiveStateEpoch('sess-close-race')
      running = true
      activeHost = makeHost()
      notifyHostChanged!()
      observer.seedObservedLiveStateIfUnset('sess-close-race', 'working', preHostSwapEpoch)
      expect(observer.getLiveStateMap().get('sess-close-race')).toBeUndefined()
    } finally {
      observer.dispose()
      setSharedInlineChatDbWorkerFactory(null)
      resetSharedInlineChatDbWorkerClient()
    }
  })
})
