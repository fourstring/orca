import type { InlineChatDirtyBufferPayload } from '../../../../shared/inline-chat/inline-chat-types'
import type { CapturedInlineChatSelection } from '@/components/editor/agent-selection/inline-chat-monaco-selection-reader'
import type { ResolvedInlineChatSelectionEligibility } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/store-types'
import type { InlineChatDiffSide } from './diff-limit-registry'
import {
  normalizeInlineChatRevealOutcome,
  type InlineChatRevealAnchorHandler,
  type InlineChatRevealAnchorOutcome,
  type InlineChatRevealAnchorRequest
} from './reveal-contract'

export type InlineChatDiffLayout = 'side-by-side' | 'inline'

export type VerifiedInlineChatSelectionTarget = {
  readonly contentDigest?: Promise<string | null>
  readonly dirtyBufferHasHiddenBom?: boolean
  readonly eligible: ResolvedInlineChatSelectionEligibility
  readonly selection: CapturedInlineChatSelection
  readonly dirtyBuffer: InlineChatDirtyBufferPayload | undefined
}

export type InlineChatSurfaceRegistrationDescriptor = {
  readonly fileId: string | null
  readonly viewStateId: string | null
  readonly sectionKey?: string | null
  readonly side: InlineChatDiffSide | null
  readonly surfaceKind: InlineChatSurfaceKind
  readonly effectiveDiffLayout?: InlineChatDiffLayout | null
  readonly hasFastSelection?: () => boolean
  readonly hasLiveSelection: () => boolean
  readonly captureVerifiedSelection: () => VerifiedInlineChatSelectionTarget | null
  readonly revealAnchor?: InlineChatRevealAnchorHandler
  readonly revealSection?: InlineChatRevealAnchorHandler
}

export type InlineChatSurfaceSyncOptions = {
  readonly touchActivity?: boolean
  readonly selectionHint?: boolean
}

export type InlineChatSurfaceRegistrationHandle = {
  readonly sync: (
    next: InlineChatSurfaceRegistrationDescriptor,
    options?: InlineChatSurfaceSyncOptions
  ) => void
  readonly notifySelectionChanged: (touchActivity?: boolean, selectionHint?: boolean) => void
  readonly update: (next: InlineChatSurfaceRegistrationDescriptor) => void
  readonly dispose: () => void
}

export type InlineChatSurfaceLookupFilter = {
  readonly fileId: string | null
  readonly viewStateId: string | null
  readonly sectionKey?: string | null
  readonly allowedSides?: readonly (InlineChatDiffSide | null)[]
  readonly preferredSide?: InlineChatDiffSide | null
}

type RegisteredSurfaceEntry = {
  readonly id: number
  descriptor: InlineChatSurfaceRegistrationDescriptor
  lastHasSelection: boolean
  lastActiveSeq: number
}

let nextRegistrationId = 1
let nextActiveSeq = 1
const entries = new Map<number, RegisteredSurfaceEntry>()
const selectionListeners = new Set<() => void>()
const layoutListeners = new Set<() => void>()

function emitListeners(set: Set<() => void>): void {
  for (const listener of Array.from(set)) {
    listener()
  }
}

function safeCheck(fn: () => boolean): boolean {
  try {
    return fn()
  } catch {
    return false
  }
}

const safeFastSelection = (d: InlineChatSurfaceRegistrationDescriptor): boolean =>
  safeCheck(d.hasFastSelection ?? d.hasLiveSelection)

const safeLiveSelection = (d: InlineChatSurfaceRegistrationDescriptor): boolean =>
  safeCheck(d.hasLiveSelection)

function normalizeScopeId(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : null
}

function matchesScope(
  descriptor: InlineChatSurfaceRegistrationDescriptor,
  filter: InlineChatSurfaceLookupFilter,
  hasExactViewStatePeer: boolean
): boolean {
  const filterSection = normalizeScopeId(filter.sectionKey)
  if (filterSection !== normalizeScopeId(descriptor.sectionKey)) {
    return false
  }
  const filterFileId = normalizeScopeId(filter.fileId)
  const entryFileId = normalizeScopeId(descriptor.fileId)
  if (filterSection === null) {
    if (filterFileId === null || entryFileId !== filterFileId) {
      return false
    }
  } else if (filterFileId !== null && entryFileId !== null && entryFileId !== filterFileId) {
    return false
  }
  const filterViewStateId = normalizeScopeId(filter.viewStateId)
  const entryViewStateId = normalizeScopeId(descriptor.viewStateId)
  return !(
    filterViewStateId !== null &&
    ((entryViewStateId !== null && entryViewStateId !== filterViewStateId) ||
      (entryViewStateId === null && hasExactViewStatePeer))
  )
}

function collectScopedEntries(filter: InlineChatSurfaceLookupFilter): RegisteredSurfaceEntry[] {
  const filterFileId = normalizeScopeId(filter.fileId)
  const filterViewStateId = normalizeScopeId(filter.viewStateId)
  const filterSection = normalizeScopeId(filter.sectionKey)

  const candidates = Array.from(entries.values())
  const hasExactViewStatePeer =
    filterViewStateId !== null &&
    candidates.some(
      ({ descriptor }) =>
        filterSection === normalizeScopeId(descriptor.sectionKey) &&
        (filterFileId === null || normalizeScopeId(descriptor.fileId) === filterFileId) &&
        normalizeScopeId(descriptor.viewStateId) !== null
    )
  const matched = candidates.filter(({ descriptor }) =>
    matchesScope(descriptor, filter, hasExactViewStatePeer)
  )
  matched.sort((left, right) => {
    if (right.lastActiveSeq !== left.lastActiveSeq) {
      return right.lastActiveSeq - left.lastActiveSeq
    }
    if (filter.preferredSide !== undefined) {
      const diff =
        (right.descriptor.side === filter.preferredSide ? 1 : 0) -
        (left.descriptor.side === filter.preferredSide ? 1 : 0)
      if (diff !== 0) {
        return diff
      }
    }
    return right.id - left.id
  })
  return matched
}

function collectMatchingEntries(filter: InlineChatSurfaceLookupFilter): RegisteredSurfaceEntry[] {
  const scoped = collectScopedEntries(filter)
  const allowed = filter.allowedSides
  return allowed ? scoped.filter((entry) => allowed.includes(entry.descriptor.side)) : scoped
}

/**
 * Choose the most recently active owner across all scope-matched surfaces BEFORE applying
 * `allowedSides` or validity checks; disallowed/stale/empty active owners never fall back.
 */
function resolveSelectionCandidates(
  filter: InlineChatSurfaceLookupFilter
): readonly RegisteredSurfaceEntry[] {
  const scoped = collectScopedEntries(filter)
  if (scoped.length === 0) {
    return scoped
  }
  if (scoped[0].lastActiveSeq > 0) {
    const active = scoped[0]
    return filter.allowedSides && !filter.allowedSides.includes(active.descriptor.side)
      ? []
      : [active]
  }
  const allowed = filter.allowedSides
  return allowed ? scoped.filter((entry) => allowed.includes(entry.descriptor.side)) : scoped
}

export function registerInlineChatSurface(
  descriptor: InlineChatSurfaceRegistrationDescriptor
): InlineChatSurfaceRegistrationHandle {
  const id = nextRegistrationId++
  const entry: RegisteredSurfaceEntry = {
    id,
    descriptor,
    lastHasSelection: false,
    lastActiveSeq: 0
  }
  entries.set(id, entry)
  if (selectionListeners.size > 0) {
    entry.lastHasSelection = safeFastSelection(descriptor)
    emitListeners(selectionListeners)
  }
  if (descriptor.effectiveDiffLayout !== undefined && layoutListeners.size > 0) {
    emitListeners(layoutListeners)
  }

  let disposed = false
  const sync = (
    next: InlineChatSurfaceRegistrationDescriptor,
    options?: InlineChatSurfaceSyncOptions
  ): void => {
    if (disposed) {
      return
    }
    const prev = entry.descriptor
    const ownerIdentityChanged =
      prev.fileId !== next.fileId ||
      prev.viewStateId !== next.viewStateId ||
      prev.sectionKey !== next.sectionKey
    const scopeChanged =
      ownerIdentityChanged || prev.side !== next.side || prev.surfaceKind !== next.surfaceKind
    const layoutChanged = prev.effectiveDiffLayout !== next.effectiveDiffLayout
    entry.descriptor = next

    const touchActivity = options?.touchActivity === true
    if (touchActivity) {
      entry.lastActiveSeq = nextActiveSeq++
    } else if (ownerIdentityChanged) {
      entry.lastActiveSeq = 0
    }
    if (layoutChanged || scopeChanged) {
      emitListeners(layoutListeners)
    }
    if (selectionListeners.size > 0) {
      const nextHasSelection =
        options?.selectionHint !== undefined ? options.selectionHint : safeFastSelection(next)
      const selectionFlipped = nextHasSelection !== entry.lastHasSelection
      entry.lastHasSelection = nextHasSelection
      if (scopeChanged || layoutChanged || touchActivity || selectionFlipped) {
        emitListeners(selectionListeners)
      }
    }
  }

  return {
    sync,
    notifySelectionChanged: (touchActivity = true, selectionHint) => {
      sync(entry.descriptor, { touchActivity, selectionHint })
    },
    update: (next) => {
      sync(next, { touchActivity: false })
    },
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      const hadLayout = entry.descriptor.effectiveDiffLayout !== undefined
      entries.delete(id)
      if (selectionListeners.size > 0) {
        emitListeners(selectionListeners)
      }
      if (hadLayout && layoutListeners.size > 0) {
        emitListeners(layoutListeners)
      }
    }
  }
}

export function subscribeInlineChatSurfaceRegistry(listener: () => void): () => void {
  selectionListeners.add(listener)
  return () => selectionListeners.delete(listener)
}

export function subscribeInlineChatDiffLayout(listener: () => void): () => void {
  layoutListeners.add(listener)
  return () => layoutListeners.delete(listener)
}

export function getEffectiveInlineChatDiffLayout(
  filter: Pick<InlineChatSurfaceLookupFilter, 'fileId' | 'viewStateId' | 'sectionKey'>
): InlineChatDiffLayout | null {
  let detected: InlineChatDiffLayout | null = null
  for (const entry of collectMatchingEntries(filter)) {
    const layout = entry.descriptor.effectiveDiffLayout
    if (layout === 'inline') {
      return 'inline'
    }
    if (layout === 'side-by-side') {
      detected = 'side-by-side'
    }
  }
  return detected
}

export function hasFastInlineChatSurfaceSelection(filter: InlineChatSurfaceLookupFilter): boolean {
  return resolveSelectionCandidates(filter).some((entry) => safeFastSelection(entry.descriptor))
}

export function hasLiveInlineChatSurfaceSelection(filter: InlineChatSurfaceLookupFilter): boolean {
  return resolveSelectionCandidates(filter).some((entry) => safeLiveSelection(entry.descriptor))
}

export function captureLiveInlineChatSurfaceSelection(
  filter: InlineChatSurfaceLookupFilter
): VerifiedInlineChatSelectionTarget | null {
  for (const entry of resolveSelectionCandidates(filter)) {
    const captured = safeLiveSelection(entry.descriptor)
      ? entry.descriptor.captureVerifiedSelection()
      : null
    if (captured !== null) {
      return captured
    }
  }
  return null
}

/** Invoke a surface-registered `revealAnchor` override, or return `null` for ordinary-file reveal. */
export async function revealInlineChatAnchorViaRegisteredSurface(
  request: InlineChatRevealAnchorRequest
): Promise<InlineChatRevealAnchorOutcome | null> {
  const matched = collectMatchingEntries({
    ...request,
    ...(request.side !== null ? { allowedSides: [request.side], preferredSide: request.side } : {})
  })
  const list =
    request.sectionKey && request.fileId
      ? collectScopedEntries({ ...request, sectionKey: null }).find(
          (entry) => entry.descriptor.revealSection
        )
      : null
  const handler =
    list?.descriptor.revealSection ??
    matched.find((entry) => entry.descriptor.revealAnchor)?.descriptor.revealAnchor
  return handler ? normalizeInlineChatRevealOutcome(await handler(request)) : null
}
