import type { ResolveInlineChatsForFileResult } from '../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatStoreResolutionState } from '@/store/slices/inline-chat/inline-chat-resolution-actions'
import type { InlineChatFileResolutionEntry } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  recordFailedInlineChatBaseline,
  recordResolvedInlineChatBaseline
} from './inline-chat-drawer-baseline-state'
import type {
  EnsureInFlightArgs,
  SharedInFlightLoad,
  SharedInlineChatLoadOrigin,
  SharedInlineChatLoadOutcome,
  SharedInlineChatLoadStatus,
  SharedInlineChatResolveFn,
  SharedKeyRecord
} from './inline-chat-drawer-types'

export type { SharedInFlightLoad, SharedKeyRecord }

export function finalizeSharedLoadRecord(args: {
  readonly keyMap: Map<string, SharedKeyRecord>
  readonly key: string
  readonly currentRecord: SharedKeyRecord
  readonly inFlight: SharedInFlightLoad
  readonly status: SharedInlineChatLoadStatus
  readonly finalResult: ResolveInlineChatsForFileResult | null
  readonly recordBaseline: boolean
  readonly failedGeneration?: number
  readonly resolveOutcome: (outcome: SharedInlineChatLoadOutcome) => void
}): void {
  const { keyMap, key, currentRecord, inFlight, status, finalResult, resolveOutcome } = args
  inFlight.cancelFollow = null
  const startingRef = {
    descriptor: inFlight.startingBaselineDescriptor,
    effective: inFlight.startingEffectiveBaseline
  }
  const baselineUpdated =
    args.recordBaseline &&
    inFlight.startingBaselineDescriptor !== null &&
    (status === 'succeeded' || status === 'failed')
  if (baselineUpdated) {
    if (status === 'succeeded') {
      recordResolvedInlineChatBaseline(key, inFlight.startingBaselineDescriptor, startingRef)
    } else {
      recordFailedInlineChatBaseline(
        key,
        inFlight.startingBaselineDescriptor,
        startingRef,
        args.failedGeneration
      )
    }
  }
  const clearedInFlight = currentRecord.inFlight?.generation === inFlight.generation
  if (clearedInFlight) {
    currentRecord.inFlight = null
    if (currentRecord.consumers.size === 0 && keyMap.get(key) === currentRecord) {
      keyMap.delete(key)
    }
  }
  if (baselineUpdated || (clearedInFlight && inFlight.origin === 'baseline')) {
    for (const listener of Array.from(currentRecord.baselineListeners.values())) {
      listener()
    }
  }
  resolveOutcome({
    generation: inFlight.generation,
    origin: inFlight.origin,
    forceKey: inFlight.forceKey,
    status,
    result: status === 'succeeded' ? finalResult : null,
    baselineDescriptor: inFlight.startingBaselineDescriptor,
    effectiveBaseline: inFlight.startingEffectiveBaseline,
    supersededBy: inFlight.supersededBy
  })
}

export type StoreFollowOutcome =
  | { readonly kind: 'succeeded'; readonly result: ResolveInlineChatsForFileResult }
  | { readonly kind: 'failed' }
  | { readonly kind: 'reconcile-stale' }

export function classifyStoreResolutionState(args: {
  readonly resolveFn: SharedInlineChatResolveFn
  readonly key: string
  readonly entry: InlineChatFileResolutionEntry | undefined
}): StoreFollowOutcome | 'pending' {
  const { resolveFn, key, entry } = args
  const storeMeta = getInlineChatStoreResolutionState(resolveFn, key)
  if (entry?.status === 'error') {
    return { kind: 'failed' }
  }
  if (storeMeta?.inFlightOrPending) {
    return 'pending'
  }
  if (entry?.status === 'ready' && entry.result !== null && !entry.stale) {
    return { kind: 'succeeded', result: entry.result }
  }
  if (
    storeMeta !== null &&
    storeMeta.invalidatedGeneration !== null &&
    storeMeta.invalidatedGeneration === storeMeta.latestGeneration
  ) {
    return { kind: 'reconcile-stale' }
  }
  return { kind: 'failed' }
}

/**
 * Passively follow a store-owned replacement generation (e.g. from a live subscription event)
 * until it settles to ready, error, or post-invalidation stale reconciliation.
 */
export function followInlineChatStoreResolution(args: {
  readonly resolveFn: SharedInlineChatResolveFn
  readonly key: string
  readonly getStoreEntry: () => InlineChatFileResolutionEntry | undefined
  readonly subscribeStoreEntry: (listener: () => void) => () => void
  readonly onTerminal: (outcome: StoreFollowOutcome) => void
}): () => void {
  let stopped = false
  let unsubscribe: (() => void) | null = null
  const stop = (): void => {
    if (stopped) {
      return
    }
    stopped = true
    unsubscribe?.()
    unsubscribe = null
  }
  const check = (): void => {
    if (stopped) {
      return
    }
    const classified = classifyStoreResolutionState({
      resolveFn: args.resolveFn,
      key: args.key,
      entry: args.getStoreEntry()
    })
    if (classified === 'pending') {
      return
    }
    stop()
    args.onTerminal(classified)
  }
  unsubscribe = args.subscribeStoreEntry(check)
  check()
  return stop
}

/**
 * Classify a settled `resolveFn` call against store-owned generations and invalidation state,
 * chaining a successor on post-start lazy invalidation or following an active store replacement.
 */
export function settleSharedInlineChatLoad(args: {
  readonly resolveFn: SharedInlineChatResolveFn
  readonly key: string
  readonly prevStoreGen: number
  readonly startedStoreGen: number
  readonly result: ResolveInlineChatsForFileResult | null
  readonly rejected: boolean
  readonly isSuperseded: () => boolean
  readonly isAborted: () => boolean
  readonly getStoreEntry?: () => InlineChatFileResolutionEntry | undefined
  readonly subscribeStoreEntry?: (listener: () => void) => () => void
  readonly setCancelFollow: (cancel: (() => void) | null) => void
  readonly onChainStaleSuccessor: () => void
  readonly onFinalize: (
    status: SharedInlineChatLoadStatus,
    finalResult: ResolveInlineChatsForFileResult | null,
    recordBaseline: boolean
  ) => void
}): void {
  const {
    resolveFn,
    key,
    prevStoreGen,
    startedStoreGen,
    result,
    rejected,
    isSuperseded,
    isAborted,
    getStoreEntry,
    subscribeStoreEntry,
    setCancelFollow,
    onChainStaleSuccessor,
    onFinalize
  } = args

  if (isSuperseded()) {
    onFinalize('superseded', null, false)
    return
  }
  if (isAborted()) {
    onFinalize('aborted', null, false)
    return
  }
  if (rejected) {
    onFinalize('failed', null, true)
    return
  }

  const applyFollowOutcome = (outcome: StoreFollowOutcome): void => {
    if (isSuperseded() || isAborted()) {
      onFinalize(isSuperseded() ? 'superseded' : 'aborted', null, false)
      return
    }
    if (outcome.kind === 'succeeded') {
      onFinalize('succeeded', outcome.result, true)
    } else if (outcome.kind === 'reconcile-stale') {
      onChainStaleSuccessor()
    } else {
      onFinalize('failed', null, true)
    }
  }

  const liveEntry = getStoreEntry?.()
  const storeMeta = getInlineChatStoreResolutionState(resolveFn, key)
  const startedInStore = storeMeta !== null && startedStoreGen > prevStoreGen
  if (
    startedInStore &&
    liveEntry?.status !== 'error' &&
    (storeMeta.latestGeneration > startedStoreGen || storeMeta.inFlightOrPending)
  ) {
    const classified = classifyStoreResolutionState({ resolveFn, key, entry: liveEntry })
    if (classified !== 'pending') {
      applyFollowOutcome(classified)
      return
    }
    if (getStoreEntry && subscribeStoreEntry) {
      const stopFollow = followInlineChatStoreResolution({
        resolveFn,
        key,
        getStoreEntry,
        subscribeStoreEntry,
        onTerminal: applyFollowOutcome
      })
      setCancelFollow(() => {
        stopFollow()
        onFinalize(isSuperseded() ? 'superseded' : 'aborted', null, false)
      })
      return
    }
  }
  if (
    startedInStore &&
    storeMeta.invalidatedGeneration === startedStoreGen &&
    !storeMeta.inFlightOrPending &&
    liveEntry?.status !== 'error'
  ) {
    onChainStaleSuccessor()
    return
  }
  if (
    result !== null ||
    (liveEntry?.status === 'ready' && liveEntry.result !== null && !liveEntry.stale)
  ) {
    onFinalize('succeeded', result ?? liveEntry?.result ?? null, true)
    return
  }
  onFinalize('failed', null, true)
}

export function createAbortedLoadOutcome(
  ensureArgs: Pick<EnsureInFlightArgs, 'origin' | 'forceKey' | 'baselineDescriptor'>
): SharedInlineChatLoadOutcome {
  return {
    generation: 0,
    origin: ensureArgs.origin ?? 'initial',
    forceKey: ensureArgs.forceKey ?? null,
    status: 'aborted',
    result: null,
    baselineDescriptor: ensureArgs.baselineDescriptor ?? null,
    effectiveBaseline: null,
    supersededBy: null
  }
}

export function releaseSharedConsumerRecord(
  keyMap: Map<string, SharedKeyRecord>,
  key: string,
  consumerId: symbol
): void {
  const current = keyMap.get(key)
  if (!current) {
    return
  }
  current.consumers.delete(consumerId)
  current.baselineListeners.delete(consumerId)
  if (current.consumers.size > 0) {
    return
  }
  const running = current.inFlight
  current.inFlight = null
  keyMap.delete(key)
  if (running) {
    running.aborted = true
    running.controller.abort()
    running.cancelFollow?.()
  }
}

export function shouldReuseInFlightLoad(args: {
  readonly existing: SharedInFlightLoad
  readonly nextEffective: string | null
  readonly origin: SharedInlineChatLoadOrigin
  readonly force: boolean
  readonly forceKey: string | null
}): boolean {
  // Unknown-start (null) -> known mutable descriptor must supersede rather than relabeling.
  const baselineChanged =
    args.nextEffective !== null && args.existing.startingEffectiveBaseline !== args.nextEffective
  const forceSupersedes =
    args.origin === 'baseline'
      ? baselineChanged
      : args.force && (args.forceKey === null || args.existing.forceKey !== args.forceKey)
  return !baselineChanged && !forceSupersedes
}
