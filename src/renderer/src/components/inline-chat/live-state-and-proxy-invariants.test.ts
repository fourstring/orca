import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store'
import { appStoreActions } from '@/store/actions'
import { createInlineChatResolutionActions } from '@/store/slices/inline-chat/resolution-actions'
import { InlineChatResolutionQueue } from '@/store/slices/inline-chat/resolution-queue'
import { applyInlineChatSubscriptionEvent } from '@/store/slices/inline-chat/store'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/store-keys'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFileResolutionRequest
} from '@/store/slices/inline-chat/store-types'
import type { AppState } from '@/store/types'
import {
  claimSharedInlineChatConsumer,
  clearInlineChatLoadCoordinatorForTests,
  inspectResolvedInlineChatBaseline,
  readReadyInlineChatEntryGeneration
} from './drawer-load-coordinator'

type Deferred<T> = {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const pendingCalls: { filePath: string; deferred: Deferred<ResolveInlineChatsForFileResult> }[] = []

vi.mock('@/runtime/inline-chat/inline-chat-rpc-client', () => ({
  resolveInlineChatsForFile: vi.fn((params: { filePath: string }) => {
    const deferred = createDeferred<ResolveInlineChatsForFileResult>()
    pendingCalls.push({ filePath: params.filePath, deferred })
    return deferred.promise
  })
}))

vi.mock('@/runtime/inline-chat/inline-chat-rpc-target', () => ({
  normalizeInlineChatWorktreeSelector: (selector: string) => selector,
  resolveInlineChatCanonicalHostId: (hostId: string) => hostId,
  resolveInlineChatRpcTarget: () => ({ kind: 'local' })
}))

const REPO_KEY = 'repo-common-dir-key-1'
const HEAD_SHA = '1111111111111111111111111111111111111111'

function makeAnchor(anchorId: string, liveState: 'working' | 'idle'): ResolvedInlineAnchor {
  return {
    anchorId,
    anchorKind: 'commit',
    uncommittedSource: null,
    originCommitSha: HEAD_SHA,
    originCommitSubject: 'seed',
    originCommitTimestamp: 1_760_000_000_000,
    baseCommitSha: HEAD_SHA,
    anchorFilePath: 'src/target.ts',
    originalRange: { startLine: 6, startCol: 1, endLine: 6, endCol: 7 },
    selectedRawText: 'const x',
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    isFromHistoricalCommit: false,
    isAncestorCommit: true,
    resolution: {
      kind: 'anchored',
      currentStartLine: 6,
      currentStartCol: 1,
      currentEndLine: 6,
      currentEndCol: 7
    },
    threads: [
      {
        threadId: 't1',
        anchorId,
        sessionId: 's1',
        parentThreadId: null,
        forkSourceItemId: null,
        forkKind: 'root',
        originWorkspaceId: 'wt-1',
        originWorktreeIdentityKey: 'id:wt-1',
        isForeignWorktree: false,
        agentId: 'opencode2',
        supportsPermissionMode: true,
        liveState,
        title: 'Quick chat',
        messageCount: 1,
        createdAt: 1_760_000_000_000,
        updatedAt: 1_760_000_000_000
      }
    ]
  }
}

function makeResult(anchored: ResolvedInlineAnchor[]): ResolveInlineChatsForFileResult {
  return {
    repoIdentity: { kind: 'git', repoCommonDirKey: REPO_KEY, remoteKeys: [] },
    anchored,
    unanchored: [],
    hasHiddenNonAncestorUnanchored: false,
    renameLimitExceeded: false,
    renameLookupTimedOut: false
  }
}

function makeRequest(filePath: string): InlineChatFileResolutionRequest {
  return {
    hostId: 'local',
    worktree: '/repo/wt-1',
    filePath,
    viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
    includeNonAncestorUnanchored: false
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

describe('inline-chat appStoreActions proxy and live-state resolution invariants', () => {
  beforeEach(() => {
    pendingCalls.length = 0
    clearInlineChatLoadCoordinatorForTests()
  })

  afterEach(() => {
    clearInlineChatLoadCoordinatorForTests()
  })

  it('follows superseding store generations through appStoreActions.resolveInlineChatFile without poisoning baseline', async () => {
    const initialStore = useAppStore.getState()
    const req = makeRequest('src/proxy-race.ts')
    const key = buildInlineChatFileResolutionKey(req)
    try {
      const consumer = claimSharedInlineChatConsumer({
        key,
        resolveFn: appStoreActions.resolveInlineChatFile
      })
      const getStoreEntry = () => useAppStore.getState().inlineChatFileResolutions[key]
      const subscribeStoreEntry = (listener: () => void) => {
        let prev = getStoreEntry()
        return useAppStore.subscribe(() => {
          const next = getStoreEntry()
          if (next !== prev) {
            prev = next
            listener()
          }
        })
      }

      // Consumer starts G1 via appStoreActions proxy; FloatingHost concurrently launches G2.
      const outcomePromise = consumer.ensureInFlightOutcome({
        request: req,
        origin: 'initial',
        baselineDescriptor: 'sig-proxy',
        getStoreEntry,
        subscribeStoreEntry
      })
      const g1 = pendingCalls.shift()!
      const g2Promise = appStoreActions.resolveInlineChatFile(req)
      const g2 = pendingCalls.shift()!

      // G1 returns null after being superseded while G2 is still in flight.
      g1.deferred.resolve(makeResult([]))
      await flushMicrotasks()

      // G2 finishes with the newly created anchor; baseline must succeed instead of failing at G2.
      g2.deferred.resolve(makeResult([makeAnchor('anchor-1', 'idle')]))
      await g2Promise
      const outcome = await outcomePromise
      expect(outcome.status).toBe('succeeded')

      const entry = getStoreEntry()
      const baseline = inspectResolvedInlineChatBaseline(
        key,
        'sig-proxy',
        appStoreActions.resolveInlineChatFile,
        0,
        Boolean(entry?.result),
        readReadyInlineChatEntryGeneration(entry)
      )
      expect(baseline.mismatch).toBe(false)
      expect(baseline.failed).toBe(false)
      consumer.release()
    } finally {
      useAppStore.getState().evictInlineChatFileResolution(key)
      useAppStore.setState(initialStore, true)
    }
  })

  it('preserves newer threadLiveStateChanged idle over an in-flight resolve carrying stale working', async () => {
    type StoreSet = Parameters<typeof createInlineChatResolutionActions>[0]
    const state: Pick<AppState, 'inlineChatFileResolutions' | 'inlineChatFloatingWindow'> = {
      inlineChatFileResolutions: {},
      inlineChatFloatingWindow: null
    }
    const set: StoreSet = (updater) => {
      const current: AppState = Object.assign(Object.create(null), state)
      const patch = typeof updater === 'function' ? updater(current) : updater
      if (patch && patch !== current) {
        if ('inlineChatFileResolutions' in patch && patch.inlineChatFileResolutions) {
          state.inlineChatFileResolutions = patch.inlineChatFileResolutions
        }
        if ('inlineChatFloatingWindow' in patch) {
          state.inlineChatFloatingWindow = patch.inlineChatFloatingWindow ?? null
        }
      }
    }
    let actions!: ReturnType<typeof createInlineChatResolutionActions>
    const queue = new InlineChatResolutionQueue({
      onTriggerDebouncedResolve: async (resolutionKey) => {
        const entry: InlineChatFileResolutionEntry | undefined =
          state.inlineChatFileResolutions[resolutionKey]
        if (entry) {
          await actions.resolveInlineChatFile(entry.request, { background: true })
        }
      }
    })
    actions = createInlineChatResolutionActions(set, queue)
    const get = (): AppState => Object.assign(Object.create(null), state, actions)

    const req = makeRequest('src/live-state-race.ts')
    const key = buildInlineChatFileResolutionKey(req)
    state.inlineChatFloatingWindow = {
      mode: 'thread',
      hostId: 'local',
      worktree: req.worktree,
      worktreeId: 'wt-1',
      fileId: 'file-1',
      filePath: req.filePath,
      viewTarget: req.viewTarget,
      resolutionKey: key,
      surfaceKind: 'monaco-file',
      anchorId: 'a1',
      threadId: 't1',
      sessionId: 's1',
      anchorSnapshot: makeAnchor('a1', 'working'),
      anchorRect: null
    }

    const inFlightResolve = actions.resolveInlineChatFile(req)
    const pendingRpc = pendingCalls.shift()!

    // Turn completes while resolveInlineChatFile is still in flight.
    applyInlineChatSubscriptionEvent(
      set,
      get,
      'local',
      {
        type: 'threadLiveStateChanged',
        repoCommonDirKey: REPO_KEY,
        remoteKeys: [],
        anchorId: 'a1',
        threadId: 't1',
        sessionId: 's1',
        liveState: 'idle'
      },
      queue
    )

    // In-flight resolve settles later with stale pre-completion liveState: 'working'.
    pendingRpc.deferred.resolve(makeResult([makeAnchor('a1', 'working')]))
    const resolved = await inFlightResolve

    expect(resolved?.anchored[0]?.threads[0]?.liveState).toBe('idle')
    expect(state.inlineChatFileResolutions[key]?.result?.anchored[0]?.threads[0]?.liveState).toBe(
      'idle'
    )
    expect(state.inlineChatFloatingWindow?.mode).toBe('thread')
    if (state.inlineChatFloatingWindow?.mode === 'thread') {
      expect(state.inlineChatFloatingWindow.anchorSnapshot?.threads[0]?.liveState).toBe('idle')
    }
  })
})
