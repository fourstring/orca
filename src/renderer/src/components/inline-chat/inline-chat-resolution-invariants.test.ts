import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../shared/inline-chat/inline-chat-types'
import { createInlineChatResolutionActions } from '@/store/slices/inline-chat/inline-chat-resolution-actions'
import { InlineChatResolutionQueue } from '@/store/slices/inline-chat/inline-chat-resolution-queue'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFileResolutionRequest
} from '@/store/slices/inline-chat/inline-chat-store-types'
import type { AppState } from '@/store/types'
import {
  awaitFinalSharedInlineChatOutcome,
  claimSharedInlineChatConsumer,
  clearInlineChatLoadCoordinatorForTests
} from './inline-chat-drawer-load-coordinator'

type Deferred<T> = {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type PendingTransportCall = {
  readonly filePath: string
  readonly deferred: Deferred<ResolveInlineChatsForFileResult>
}

const pendingCalls: PendingTransportCall[] = []

vi.mock('@/runtime/inline-chat/inline-chat-rpc-client', () => ({
  resolveInlineChatsForFile: (params: { filePath: string }) => {
    const deferred = createDeferred<ResolveInlineChatsForFileResult>()
    pendingCalls.push({ filePath: params.filePath, deferred })
    return deferred.promise
  }
}))

const REPO_KEY = 'repo:invariants'
const HEAD_SHA = '1'.repeat(40)

function makeResult(anchorIds: readonly string[], line = 2): ResolveInlineChatsForFileResult {
  const anchored: ResolvedInlineAnchor[] = anchorIds.map((anchorId) => ({
    anchorId,
    anchorKind: 'commit',
    uncommittedSource: null,
    originCommitSha: HEAD_SHA,
    originCommitSubject: 'seed',
    originCommitTimestamp: 1_760_000_000_000,
    baseCommitSha: null,
    anchorFilePath: 'src/target.ts',
    originalRange: { startLine: line, startCol: 1, endLine: line, endCol: 7 },
    selectedRawText: `line-${line}`,
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    isFromHistoricalCommit: false,
    isAncestorCommit: true,
    resolution: {
      kind: 'anchored',
      currentStartLine: line,
      currentStartCol: 1,
      currentEndLine: line,
      currentEndCol: 7
    },
    threads: []
  }))
  return {
    repoIdentity: { kind: 'git', repoCommonDirKey: REPO_KEY, remoteKeys: [] },
    anchored,
    unanchored: [],
    hasHiddenNonAncestorUnanchored: false,
    renameLimitExceeded: false,
    renameLookupTimedOut: false
  }
}

function createRealResolutionHarness() {
  type StoreSet = Parameters<typeof createInlineChatResolutionActions>[0]
  type ResolutionSliceState = Pick<
    AppState,
    'inlineChatFileResolutions' | 'inlineChatFloatingWindow'
  >
  const state: ResolutionSliceState = {
    inlineChatFileResolutions: {},
    inlineChatFloatingWindow: null
  }
  const listeners = new Set<() => void>()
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
      for (const listener of Array.from(listeners)) {
        listener()
      }
    }
  }
  let actions!: ReturnType<typeof createInlineChatResolutionActions>
  const queue = new InlineChatResolutionQueue({
    onTriggerDebouncedResolve: async (resolutionKey) => {
      const entry = state.inlineChatFileResolutions[resolutionKey]
      if (entry) {
        await actions.resolveInlineChatFile(entry.request, { background: true })
      }
    }
  })
  actions = createInlineChatResolutionActions(set, queue)

  return {
    actions,
    getEntry: (key: string): InlineChatFileResolutionEntry | undefined =>
      state.inlineChatFileResolutions[key],
    subscribeKey: (key: string, listener: () => void): (() => void) => {
      let prev = state.inlineChatFileResolutions[key]
      const onChange = (): void => {
        const next = state.inlineChatFileResolutions[key]
        if (next !== prev) {
          prev = next
          listener()
        }
      }
      listeners.add(onChange)
      return () => {
        listeners.delete(onChange)
      }
    }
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

describe('inline-chat production queue, actions, and coordinator invariants', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    pendingCalls.length = 0
    clearInlineChatLoadCoordinatorForTests()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reconciles cold and cached in-flight reconnect invalidations without reinstating deleted rows or refreshing inactive keys', async () => {
    const harness = createRealResolutionHarness()

    // Warm an inactive file A so it sits cached in the same repo.
    const reqA = makeRequest('src/a.ts')
    const keyA = buildInlineChatFileResolutionKey(reqA)
    const warmA = harness.actions.resolveInlineChatFile(reqA)
    pendingCalls.shift()!.deferred.resolve(makeResult(['a-row'], 1))
    await warmA

    // 1) Cold in-flight resolve of B interrupted by lazy reconnect invalidation after remote delete.
    const reqB = makeRequest('src/b.ts')
    const keyB = buildInlineChatFileResolutionKey(reqB)
    const consumerB = claimSharedInlineChatConsumer({
      key: keyB,
      resolveFn: harness.actions.resolveInlineChatFile
    })
    const coldOutcome = consumerB.ensureInFlightOutcome({
      request: reqB,
      origin: 'initial',
      baselineDescriptor: 'sig-b',
      getStoreEntry: () => harness.getEntry(keyB),
      subscribeStoreEntry: (listener) => harness.subscribeKey(keyB, listener)
    })
    const coldFinal = awaitFinalSharedInlineChatOutcome(coldOutcome, () => true)
    const preReconnectCold = pendingCalls.shift()!

    harness.actions.invalidateInlineChatRepo('local', REPO_KEY, { refreshLoaded: false })
    // Inactive file A becomes lazily stale without launching a transport call.
    expect(harness.getEntry(keyA)?.stale).toBe(true)
    expect(pendingCalls.some((call) => call.filePath === 'src/a.ts')).toBe(false)

    // Pre-reconnect cold response carrying deleted row 'lost' must not commit; successor reconciles once.
    preReconnectCold.deferred.resolve(makeResult(['lost'], 2))
    await flushMicrotasks()
    expect(pendingCalls.some((call) => call.filePath === 'src/b.ts')).toBe(true)
    expect(harness.getEntry(keyB)?.result).toBeNull()

    pendingCalls.shift()!.deferred.resolve(makeResult([], 2))
    const settledCold = await coldFinal
    expect(settledCold?.status).toBe('succeeded')
    expect(harness.getEntry(keyB)?.stale).toBe(false)
    expect(harness.getEntry(keyB)?.result?.anchored).toEqual([])
    consumerB.release()

    // 2) Cached refresh in-flight (already ready + stale:true) interrupted by lazy reconnect invalidation.
    const reqC = makeRequest('src/c.ts')
    const keyC = buildInlineChatFileResolutionKey(reqC)
    const consumerC1 = claimSharedInlineChatConsumer({
      key: keyC,
      resolveFn: harness.actions.resolveInlineChatFile
    })
    const consumerC2 = claimSharedInlineChatConsumer({
      key: keyC,
      resolveFn: harness.actions.resolveInlineChatFile
    })
    const seedC = consumerC1.ensureInFlightOutcome({
      request: reqC,
      origin: 'initial',
      baselineDescriptor: 'sig-c',
      getStoreEntry: () => harness.getEntry(keyC),
      subscribeStoreEntry: (listener) => harness.subscribeKey(keyC, listener)
    })
    pendingCalls.shift()!.deferred.resolve(makeResult(['lost-cached'], 2))
    await seedC

    const cachedRefresh = consumerC1.ensureInFlightOutcome({
      request: reqC,
      force: true,
      forceKey: 'refresh:1',
      origin: 'refresh',
      baselineDescriptor: 'sig-c',
      getStoreEntry: () => harness.getEntry(keyC),
      subscribeStoreEntry: (listener) => harness.subscribeKey(keyC, listener)
    })
    const cachedFinal = awaitFinalSharedInlineChatOutcome(cachedRefresh, () => true)
    const preReconnectCached = pendingCalls.shift()!
    expect(harness.getEntry(keyC)?.stale).toBe(true)

    // Initiator split pane unmounts while sibling survives; reconnect arrives while refresh is in flight.
    consumerC1.release()
    harness.actions.invalidateInlineChatRepo('local', REPO_KEY, { refreshLoaded: false })
    preReconnectCached.deferred.resolve(makeResult(['lost-cached'], 2))

    await flushMicrotasks()
    expect(pendingCalls.some((call) => call.filePath === 'src/c.ts')).toBe(true)
    expect(harness.getEntry(keyC)?.stale).toBe(true)

    pendingCalls.shift()!.deferred.resolve(makeResult([], 2))
    const settledCached = await cachedFinal
    expect(settledCached?.status).toBe('succeeded')
    expect(harness.getEntry(keyC)?.stale).toBe(false)
    expect(harness.getEntry(keyC)?.result?.anchored).toEqual([])
    expect(pendingCalls.some((call) => call.filePath === 'src/a.ts')).toBe(false)
    consumerC2.release()
  })

  it('follows a live subscription replacement generation to settlement without false failure and preserves genuine errors', async () => {
    const harness = createRealResolutionHarness()
    const req = makeRequest('src/d.ts')
    const key = buildInlineChatFileResolutionKey(req)
    const consumer = claimSharedInlineChatConsumer({
      key,
      resolveFn: harness.actions.resolveInlineChatFile
    })

    // Seed initial resolved entry so toggle refresh starts against cached data.
    const initial = consumer.ensureInFlightOutcome({
      request: req,
      origin: 'initial',
      baselineDescriptor: 'sig-d',
      getStoreEntry: () => harness.getEntry(key),
      subscribeStoreEntry: (listener) => harness.subscribeKey(key, listener)
    })
    pendingCalls.shift()!.deferred.resolve(makeResult(['ok'], 2))
    await initial

    // Toggle refresh starts G1; live subscription invalidation schedules replacement G2 via real queue.
    const toggleOutcome = consumer.ensureInFlightOutcome({
      request: req,
      force: true,
      forceKey: 'refresh:toggle',
      origin: 'refresh',
      baselineDescriptor: 'sig-d',
      getStoreEntry: () => harness.getEntry(key),
      subscribeStoreEntry: (listener) => harness.subscribeKey(key, listener)
    })
    const g1 = pendingCalls.shift()!
    harness.actions.invalidateInlineChatRepo('local', REPO_KEY, { refreshLoaded: true })
    vi.advanceTimersByTime(120)
    const g2 = pendingCalls.shift()!

    // G1 settles first while G2 is still pending; coordinator must follow G2 rather than failing.
    let settledEarly = false
    void toggleOutcome.then(() => {
      settledEarly = true
    })
    g1.deferred.resolve(makeResult(['ok'], 2))
    await Promise.resolve()
    await Promise.resolve()
    expect(settledEarly).toBe(false)

    // G2 succeeds with L3: awaited outcome resolves succeeded with L3 and clean ready state.
    g2.deferred.resolve(makeResult(['ok'], 3))
    const finalOutcome = await awaitFinalSharedInlineChatOutcome(toggleOutcome, () => true)
    expect(finalOutcome?.status).toBe('succeeded')
    expect(finalOutcome?.result?.anchored[0].resolution).toMatchObject({
      kind: 'anchored',
      currentStartLine: 3
    })
    expect(harness.getEntry(key)?.stale).toBe(false)

    // Genuine error on a replacement generation must still settle failed and expose store error.
    const errToggle = consumer.ensureInFlightOutcome({
      request: req,
      force: true,
      forceKey: 'refresh:err',
      origin: 'refresh',
      baselineDescriptor: 'sig-d',
      getStoreEntry: () => harness.getEntry(key),
      subscribeStoreEntry: (listener) => harness.subscribeKey(key, listener)
    })
    const g3 = pendingCalls.shift()!
    harness.actions.invalidateInlineChatRepo('local', REPO_KEY, { refreshLoaded: true })
    vi.advanceTimersByTime(120)
    const g4 = pendingCalls.shift()!
    g3.deferred.resolve(makeResult(['ok'], 3))
    g4.deferred.reject(new Error('daemon offline'))
    const errOutcome = await awaitFinalSharedInlineChatOutcome(errToggle, () => true)
    expect(errOutcome?.status).toBe('failed')
    expect(harness.getEntry(key)?.status).toBe('error')
    expect(harness.getEntry(key)?.error).toBe('daemon offline')

    consumer.release()
  })
})
