import type { ResolveInlineChatsForFileResult } from '../../../../shared/inline-chat/inline-chat-types'
import { unwrapAppStoreAction } from '@/store/action-unwrap'
import { getInlineChatStoreResolutionState } from '@/store/slices/inline-chat/resolution-actions'
import type { InlineChatFileResolutionEntry } from '@/store/slices/inline-chat/store-types'
import {
  clearInlineChatBaselineStateForTests,
  inspectInlineChatBaselineWithInFlight,
  resolveEffectiveInlineChatBaseline,
  type InlineChatBaselineInspection
} from './drawer-baseline-state'
import {
  createAbortedLoadOutcome,
  finalizeSharedLoadRecord,
  releaseSharedConsumerRecord,
  settleSharedInlineChatLoad,
  shouldReuseInFlightLoad,
  type SharedInFlightLoad,
  type SharedKeyRecord
} from './drawer-store-follow'
import type {
  EnsureInFlightArgs,
  SharedInlineChatKeyConsumer,
  SharedInlineChatLoadOrigin,
  SharedInlineChatLoadOutcome,
  SharedInlineChatLoadStatus,
  SharedInlineChatResolutionLease,
  SharedInlineChatResolveFn
} from './drawer-types'

export * from './drawer-baseline-state'
export type {
  EnsureInFlightArgs,
  SharedInlineChatKeyConsumer,
  SharedInlineChatLoadOrigin,
  SharedInlineChatLoadOutcome,
  SharedInlineChatLoadStatus,
  SharedInlineChatResolutionLease,
  SharedInlineChatResolveFn
} from './drawer-types'

let nextLoadGeneration = 1
const recordsByResolver = new WeakMap<SharedInlineChatResolveFn, Map<string, SharedKeyRecord>>()

function getKeyMap(resolveFn: SharedInlineChatResolveFn): Map<string, SharedKeyRecord> {
  const canonical = unwrapAppStoreAction(resolveFn)
  let map = recordsByResolver.get(canonical)
  if (!map) {
    map = new Map()
    recordsByResolver.set(canonical, map)
  }
  return map
}

function getInFlightForKey(resolveFn: SharedInlineChatResolveFn | undefined, key: string) {
  return resolveFn
    ? (recordsByResolver.get(unwrapAppStoreAction(resolveFn))?.get(key)?.inFlight ?? null)
    : null
}

function ensureKeyRecord(
  keyMap: Map<string, SharedKeyRecord>,
  key: string,
  consumerId: symbol,
  onBaselineChange?: () => void
): SharedKeyRecord {
  let record = keyMap.get(key)
  if (!record) {
    record = { consumers: new Set(), baselineListeners: new Map(), inFlight: null }
    keyMap.set(key, record)
  }
  record.consumers.add(consumerId)
  if (onBaselineChange) {
    record.baselineListeners.set(consumerId, onBaselineChange)
  }
  return record
}

export const hasSharedInlineChatInFlight = (
  resolveFn: SharedInlineChatResolveFn,
  key: string
): boolean => getInFlightForKey(resolveFn, key) !== null

export const shouldAcquireDrawerResolutionEntry = (args: {
  readonly entry: InlineChatFileResolutionEntry | undefined
  readonly force: boolean
  readonly resolveFn: SharedInlineChatResolveFn
  readonly key: string
}): boolean =>
  !args.entry ||
  args.force ||
  (args.entry.stale && args.entry.status !== 'error') ||
  (args.entry.status === 'loading' && hasSharedInlineChatInFlight(args.resolveFn, args.key))

export const inspectResolvedInlineChatBaseline = (
  key: string,
  descriptor: string | null,
  resolveFn?: SharedInlineChatResolveFn,
  revision?: number,
  hasStoredResult = false,
  currentGeneration?: number
): InlineChatBaselineInspection =>
  revision === -1
    ? { effective: null, mismatch: false, failed: false, needsReconcile: false }
    : inspectInlineChatBaselineWithInFlight(
        key,
        descriptor,
        getInFlightForKey(resolveFn, key),
        hasStoredResult,
        currentGeneration
      )

export const doesResolvedInlineChatBaselineMismatch = (
  key: string,
  descriptor: string | null,
  resolveFn?: SharedInlineChatResolveFn
): boolean => inspectResolvedInlineChatBaseline(key, descriptor, resolveFn).mismatch

export const clearInlineChatLoadCoordinatorForTests = clearInlineChatBaselineStateForTests

function launchSharedLoad(args: {
  readonly keyMap: Map<string, SharedKeyRecord>
  readonly key: string
  readonly resolveFn: SharedInlineChatResolveFn
  readonly currentRecord: SharedKeyRecord
  readonly ensureArgs: EnsureInFlightArgs
}): SharedInFlightLoad {
  const { keyMap, key, resolveFn, currentRecord, ensureArgs } = args
  const { request, force = false, forceKey = null, baselineDescriptor = null } = ensureArgs
  const { origin = force ? 'refresh' : 'initial', getStoreEntry, subscribeStoreEntry } = ensureArgs
  const existing = currentRecord.inFlight
  const nextEffective = resolveEffectiveInlineChatBaseline(
    key,
    baselineDescriptor,
    existing && {
      descriptor: existing.startingBaselineDescriptor,
      effective: existing.startingEffectiveBaseline
    }
  )
  if (
    existing !== null &&
    shouldReuseInFlightLoad({ existing, nextEffective, origin, force, forceKey })
  ) {
    return existing
  }

  const supersededLoad = currentRecord.inFlight
  const generation = nextLoadGeneration++
  const controller = new AbortController()
  const effectiveOrigin: SharedInlineChatLoadOrigin =
    supersededLoad !== null &&
    nextEffective !== null &&
    supersededLoad.startingEffectiveBaseline !== nextEffective &&
    origin !== 'refresh'
      ? 'baseline'
      : origin

  let resolveOutcome!: (outcome: SharedInlineChatLoadOutcome) => void
  const outcomePromise = new Promise<SharedInlineChatLoadOutcome>((resolve) => {
    resolveOutcome = resolve
  })
  const inFlight: SharedInFlightLoad = {
    generation,
    origin: effectiveOrigin,
    forceKey: force ? forceKey : null,
    startingBaselineDescriptor: baselineDescriptor,
    startingEffectiveBaseline: nextEffective,
    aborted: false,
    superseded: false,
    supersededBy: null,
    cancelFollow: null,
    controller,
    outcomePromise,
    resultPromise: outcomePromise.then((outcome) => outcome.result)
  }

  let finalized = false
  const finalizeOutcome = (
    status: SharedInlineChatLoadStatus,
    finalResult: ResolveInlineChatsForFileResult | null,
    recordBaseline: boolean
  ): void => {
    if (finalized) {
      return
    }
    finalized = true
    const storeGen =
      getStoreEntry?.()?.generation ??
      getInlineChatStoreResolutionState(resolveFn, key)?.latestGeneration
    finalizeSharedLoadRecord({
      keyMap,
      key,
      currentRecord,
      inFlight,
      status,
      finalResult,
      recordBaseline,
      failedGeneration: status === 'failed' ? storeGen : undefined,
      resolveOutcome
    })
  }

  const chainStaleSuccessor = (): void => {
    if (currentRecord.inFlight?.generation === generation) {
      currentRecord.inFlight = null
    }
    if (currentRecord.consumers.size === 0) {
      if (keyMap.get(key) === currentRecord) {
        keyMap.delete(key)
      }
      finalizeOutcome('aborted', null, false)
      return
    }
    const successor = launchSharedLoad({
      keyMap,
      key,
      resolveFn,
      currentRecord,
      ensureArgs: {
        request,
        force: false,
        forceKey: null,
        origin: effectiveOrigin === 'refresh' ? 'refresh' : 'stale',
        baselineDescriptor: inFlight.startingBaselineDescriptor,
        getStoreEntry,
        subscribeStoreEntry
      }
    })
    inFlight.superseded = true
    inFlight.supersededBy = successor.outcomePromise
    finalizeOutcome('superseded', null, false)
  }

  currentRecord.inFlight = inFlight
  if (supersededLoad !== null) {
    supersededLoad.superseded = true
    supersededLoad.supersededBy = outcomePromise
    supersededLoad.controller.abort()
    supersededLoad.cancelFollow?.()
  }

  const prevStoreGen = getInlineChatStoreResolutionState(resolveFn, key)?.latestGeneration ?? 0
  let startedStoreGen = prevStoreGen
  const dispatchSettle = (result: ResolveInlineChatsForFileResult | null, rejected: boolean) =>
    settleSharedInlineChatLoad({
      resolveFn,
      key,
      prevStoreGen,
      startedStoreGen,
      result,
      rejected,
      isSuperseded: () => inFlight.superseded,
      isAborted: () => inFlight.aborted || controller.signal.aborted,
      getStoreEntry,
      subscribeStoreEntry,
      setCancelFollow: (cancel) => {
        inFlight.cancelFollow = cancel
      },
      onChainStaleSuccessor: chainStaleSuccessor,
      onFinalize: finalizeOutcome
    })

  try {
    const callPromise = Promise.resolve(
      resolveFn(request, { signal: controller.signal, background: true })
    )
    startedStoreGen = getInlineChatStoreResolutionState(resolveFn, key)?.latestGeneration ?? 0
    void callPromise.then(
      (result) => dispatchSettle(result, false),
      () => dispatchSettle(null, true)
    )
  } catch {
    dispatchSettle(null, true)
  }
  return inFlight
}

/** Claim ref-counted consumer ownership for a host-qualified resolution key across split panes. */
export function claimSharedInlineChatConsumer(args: {
  readonly key: string
  readonly resolveFn: SharedInlineChatResolveFn
  readonly onBaselineChange?: () => void
}): SharedInlineChatKeyConsumer {
  const { key, resolveFn, onBaselineChange } = args
  const keyMap = getKeyMap(resolveFn)
  const consumerId = Symbol(key)
  ensureKeyRecord(keyMap, key, consumerId, onBaselineChange)
  let released = false

  const startOrJoin = (ensureArgs: EnsureInFlightArgs): SharedInFlightLoad | null => {
    if (released) {
      return null
    }
    const currentRecord = ensureKeyRecord(keyMap, key, consumerId, onBaselineChange)
    return launchSharedLoad({ keyMap, key, resolveFn, currentRecord, ensureArgs })
  }

  return {
    ensureInFlight: (ensureArgs) => startOrJoin(ensureArgs)?.resultPromise ?? Promise.resolve(null),
    ensureInFlightOutcome: (ensureArgs) =>
      startOrJoin(ensureArgs)?.outcomePromise ??
      Promise.resolve(createAbortedLoadOutcome(ensureArgs)),
    release: () => {
      if (released) {
        return
      }
      released = true
      releaseSharedConsumerRecord(keyMap, key, consumerId)
    }
  }
}

export function acquireSharedInlineChatResolution(
  args: EnsureInFlightArgs & {
    readonly key: string
    readonly resolveFn: SharedInlineChatResolveFn
  }
): SharedInlineChatResolutionLease {
  const consumer = claimSharedInlineChatConsumer({ key: args.key, resolveFn: args.resolveFn })
  return { promise: consumer.ensureInFlight(args), release: consumer.release }
}
