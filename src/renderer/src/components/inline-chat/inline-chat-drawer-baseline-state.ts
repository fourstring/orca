import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { getWrittenContentDiskSignature } from '../../../../shared/file-write/disk-baseline-signature'
import type { InlineChatViewTarget } from '../../../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatFileResolutionEntry,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/inline-chat-store-types'
import type { SharedInlineChatLoadOutcome } from './inline-chat-drawer-types'

const BASELINE_SEPARATOR = '\x1f'
const MAX_TRACKED_BASELINE_SIGNATURES = 512

type ResolvedBaselineRecord = {
  readonly effective: string
  readonly descriptor: string
}

type FailedBaselineRecord = {
  readonly effective: string
  readonly failedGeneration?: number
}

const resolvedBaselineByKey = new Map<string, ResolvedBaselineRecord>()
const failedBaselineByKey = new Map<string, FailedBaselineRecord>()

export function readReadyInlineChatEntryGeneration(
  entry:
    | Pick<InlineChatFileResolutionEntry, 'status' | 'result' | 'stale' | 'generation'>
    | undefined
): number | undefined {
  return entry?.status === 'ready' && entry.result !== null && !entry.stale
    ? entry.generation
    : undefined
}

function setBoundedEntry<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= MAX_TRACKED_BASELINE_SIGNATURES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }
  map.set(key, value)
}

export type InlineChatBaselineReference =
  | string
  | {
      readonly descriptor: string | null
      readonly effective: string | null
    }
  | null
  | undefined

export type InlineChatInFlightBaselineSnapshot = {
  readonly origin: 'initial' | 'stale' | 'refresh' | 'baseline'
  readonly startingBaselineDescriptor: string | null
  readonly startingEffectiveBaseline: string | null
}

export type InlineChatBaselineInspection = {
  /** Resolved effective mutable baseline signature (if any). */
  readonly effective: string | null
  /** Current baseline disagrees with last resolved or in-flight starting baseline, or reconciliation is pending/failed. */
  readonly mismatch: boolean
  /** The last reconciliation attempt for this effective baseline failed and no retry is in flight. */
  readonly failed: boolean
  /** A new load must be launched (or supersede an older-baseline in-flight load) for this baseline. */
  readonly needsReconcile: boolean
}

export function encodeInlineChatBaselineDescriptor(
  diskSignature: string | undefined,
  contentSignature: string | null
): string | null {
  if (diskSignature && contentSignature && diskSignature !== contentSignature) {
    return `${diskSignature}${BASELINE_SEPARATOR}${contentSignature}`
  }
  return diskSignature ?? contentSignature ?? null
}

export function computeMutableInlineChatBaselineKey(args: {
  readonly viewTarget: InlineChatViewTarget
  readonly baselineText: string | null
  readonly diskSignature: string | undefined
}): string | null {
  const { viewTarget, baselineText, diskSignature } = args
  if (viewTarget.kind === 'working-tree' || viewTarget.kind === 'folder') {
    const contentSig = baselineText !== null ? getWrittenContentDiskSignature(baselineText) : null
    return encodeInlineChatBaselineDescriptor(diskSignature, contentSig)
  }
  if (viewTarget.kind === 'index' && baselineText !== null) {
    return getWrittenContentDiskSignature(baselineText)
  }
  return null
}

function resolveChangedBaselineHalf(
  first: string,
  second: string,
  previousDescriptor: string | null | undefined
): string | null {
  if (!previousDescriptor) {
    return null
  }
  const prevSep = previousDescriptor.indexOf(BASELINE_SEPARATOR)
  if (prevSep === -1) {
    return null
  }
  const prevFirst = previousDescriptor.slice(0, prevSep)
  const prevSecond = previousDescriptor.slice(prevSep + 1)
  if (first === prevFirst && second !== prevSecond) {
    return second
  }
  if (second === prevSecond && first !== prevFirst) {
    return first
  }
  return null
}

/**
 * Resolve the effective mutable baseline signature from an encoded `(diskSignature, contentSignature)`
 * descriptor. When the two transiently disagree during a save or external reload, pick whichever
 * signature moved away from the reference baseline (active in-flight or last resolved baseline)
 * so we reconcile once without a second RPC when the lagging field catches up.
 */
export function resolveEffectiveInlineChatBaseline(
  key: string,
  descriptor: string | null,
  reference?: InlineChatBaselineReference
): string | null {
  if (!descriptor) {
    return null
  }
  const recorded = resolvedBaselineByKey.get(key)
  const refObj =
    typeof reference === 'string' ? { descriptor: null, effective: reference } : (reference ?? null)

  if (refObj && refObj.descriptor === descriptor && refObj.effective) {
    return refObj.effective
  }
  if (recorded && recorded.descriptor === descriptor) {
    return recorded.effective
  }
  const sepIndex = descriptor.indexOf(BASELINE_SEPARATOR)
  if (sepIndex === -1) {
    return descriptor
  }
  const first = descriptor.slice(0, sepIndex)
  const second = descriptor.slice(sepIndex + 1)
  if (!first) {
    return second || null
  }
  if (!second || first === second) {
    return first
  }
  if (refObj?.effective === first) {
    return second
  }
  if (refObj?.effective === second) {
    return first
  }
  if (recorded?.effective === first) {
    return second
  }
  if (recorded?.effective === second) {
    return first
  }
  return (
    resolveChangedBaselineHalf(first, second, refObj?.descriptor) ??
    resolveChangedBaselineHalf(first, second, recorded?.descriptor) ??
    first
  )
}

export function hasResolvedInlineChatBaseline(key: string): boolean {
  return resolvedBaselineByKey.has(key)
}

export function recordResolvedInlineChatBaseline(
  key: string,
  descriptor: string | null,
  reference?: InlineChatBaselineReference
): void {
  if (!descriptor) {
    return
  }
  const effective = resolveEffectiveInlineChatBaseline(key, descriptor, reference)
  if (!effective) {
    return
  }
  failedBaselineByKey.delete(key)
  setBoundedEntry(resolvedBaselineByKey, key, { effective, descriptor })
}

export function recordFailedInlineChatBaseline(
  key: string,
  descriptor: string | null,
  reference?: InlineChatBaselineReference,
  failedGeneration?: number
): void {
  const effective = resolveEffectiveInlineChatBaseline(key, descriptor, reference)
  if (!effective) {
    return
  }
  setBoundedEntry(failedBaselineByKey, key, {
    effective,
    ...(failedGeneration !== undefined ? { failedGeneration } : {})
  })
}

export function inspectInlineChatBaselineWithInFlight(
  key: string,
  descriptor: string | null,
  inFlight: InlineChatInFlightBaselineSnapshot | null,
  hasStoredResult = false,
  currentGeneration?: number
): InlineChatBaselineInspection {
  const effective = resolveEffectiveInlineChatBaseline(
    key,
    descriptor,
    inFlight
      ? {
          descriptor: inFlight.startingBaselineDescriptor,
          effective: inFlight.startingEffectiveBaseline
        }
      : null
  )
  if (!effective) {
    return { effective: null, mismatch: false, failed: false, needsReconcile: false }
  }
  const recorded = resolvedBaselineByKey.get(key)
  // An already-ready result with no verified baseline (e.g. cold unknown-start resolve) must reconcile once.
  const recordedMismatch =
    (recorded === undefined && hasStoredResult) ||
    (recorded !== undefined && recorded.effective !== effective)
  // An unknown-start (null) or older-baseline in-flight load cannot satisfy a newly arrived mutable descriptor.
  const inFlightMismatch = inFlight !== null && inFlight.startingEffectiveBaseline !== effective
  const inFlightMatchesEffective =
    inFlight !== null && inFlight.startingEffectiveBaseline === effective
  const inFlightReconcilingCurrent =
    inFlight !== null && inFlight.origin === 'baseline' && inFlightMatchesEffective
  const failedRecord = failedBaselineByKey.get(key)
  const recoveredByNewerGeneration =
    failedRecord?.failedGeneration !== undefined &&
    currentGeneration !== undefined &&
    currentGeneration > failedRecord.failedGeneration
  const hasFailedCurrent = failedRecord?.effective === effective && !recoveredByNewerGeneration
  const mismatch =
    recordedMismatch || inFlightMismatch || inFlightReconcilingCurrent || hasFailedCurrent
  const failed = mismatch && !inFlightMatchesEffective && hasFailedCurrent
  const needsReconcile =
    (recordedMismatch || inFlightMismatch) && !failed && !inFlightMatchesEffective
  return { effective, mismatch, failed, needsReconcile }
}

export function clearInlineChatBaselineStateForTests(): void {
  resolvedBaselineByKey.clear()
  failedBaselineByKey.clear()
}

export function buildDrawerResolutionRequest(args: {
  readonly hostId: ExecutionHostId
  readonly worktree: string
  readonly filePath: string
  readonly viewTarget: InlineChatViewTarget
  readonly workingTreeOldPath: string | null
  readonly includeNonAncestorUnanchored: boolean
}): ResolveInlineChatFileInput {
  return {
    hostId: args.hostId,
    worktree: args.worktree,
    filePath: args.filePath,
    viewTarget: args.viewTarget,
    ...(args.workingTreeOldPath ? { workingTreeOldPath: args.workingTreeOldPath } : {}),
    includeNonAncestorUnanchored: args.includeNonAncestorUnanchored
  }
}

export async function awaitFinalSharedInlineChatOutcome(
  initialPromise: Promise<SharedInlineChatLoadOutcome>,
  isStillRelevant: () => boolean
): Promise<SharedInlineChatLoadOutcome | null> {
  let current = initialPromise
  while (isStillRelevant()) {
    const outcome = await current
    if (!isStillRelevant()) {
      return null
    }
    if (outcome.status === 'superseded' && outcome.supersededBy !== null) {
      current = outcome.supersededBy
      continue
    }
    return outcome
  }
  return null
}
