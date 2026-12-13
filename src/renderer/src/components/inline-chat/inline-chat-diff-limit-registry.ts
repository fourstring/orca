export type RenderedDiffLimitState = 'limited' | 'unrestricted'

export type RenderedDiffLimitEntry = {
  readonly fileId: string
  readonly viewStateId: string | null
  readonly originalContent: string
  readonly modifiedContent: string
  readonly limited: boolean
}

const entriesByFileId = new Map<string, Map<symbol, RenderedDiffLimitEntry>>()
const listenersByFileId = new Map<string, Set<() => void>>()

function normalizeViewStateId(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : null
}

function notifyFileListeners(fileId: string): void {
  const listeners = listenersByFileId.get(fileId)
  if (!listeners) {
    return
  }
  for (const listener of Array.from(listeners)) {
    listener()
  }
}

export function publishRenderedDiffLimit(token: symbol, entry: RenderedDiffLimitEntry): void {
  const normalizedViewStateId = normalizeViewStateId(entry.viewStateId)
  let bucket = entriesByFileId.get(entry.fileId)
  const existing = bucket?.get(token)
  if (
    existing &&
    existing.viewStateId === normalizedViewStateId &&
    existing.originalContent === entry.originalContent &&
    existing.modifiedContent === entry.modifiedContent &&
    existing.limited === entry.limited
  ) {
    return
  }
  if (!bucket) {
    bucket = new Map()
    entriesByFileId.set(entry.fileId, bucket)
  }
  bucket.set(token, {
    fileId: entry.fileId,
    viewStateId: normalizedViewStateId,
    originalContent: entry.originalContent,
    modifiedContent: entry.modifiedContent,
    limited: entry.limited
  })
  notifyFileListeners(entry.fileId)
}

export function unpublishRenderedDiffLimit(token: symbol, fileId: string): void {
  const bucket = entriesByFileId.get(fileId)
  if (!bucket || !bucket.delete(token)) {
    return
  }
  if (bucket.size === 0) {
    entriesByFileId.delete(fileId)
  }
  notifyFileListeners(fileId)
}

export function subscribeRenderedDiffLimit(
  fileId: string | null,
  listener: () => void
): () => void {
  if (!fileId) {
    return () => {}
  }
  let listeners = listenersByFileId.get(fileId)
  if (!listeners) {
    listeners = new Set()
    listenersByFileId.set(fileId, listeners)
  }
  listeners.add(listener)
  return () => {
    const active = listenersByFileId.get(fileId)
    if (!active) {
      return
    }
    active.delete(listener)
    if (active.size === 0) {
      listenersByFileId.delete(fileId)
    }
  }
}

/**
 * Look up an active rendered `DiffViewer`'s exact limit classification for the same owner pane
 * and exact `(originalContent, modifiedContent)` string identities.
 */
export function lookupRenderedDiffLimitState(args: {
  readonly fileId: string
  readonly viewStateId: string | null | undefined
  readonly originalContent: string
  readonly modifiedContent: string
}): RenderedDiffLimitState | null {
  const bucket = entriesByFileId.get(args.fileId)
  if (!bucket || bucket.size === 0) {
    return null
  }
  const targetViewStateId = normalizeViewStateId(args.viewStateId)
  let hasScopedEntry = false
  if (targetViewStateId !== null) {
    for (const entry of bucket.values()) {
      if (entry.viewStateId !== null) {
        hasScopedEntry = true
        break
      }
    }
  }
  let matchedUnrestricted = false
  for (const entry of bucket.values()) {
    const scopeMatches =
      targetViewStateId === null ||
      entry.viewStateId === targetViewStateId ||
      (entry.viewStateId === null && !hasScopedEntry)
    if (
      scopeMatches &&
      entry.originalContent === args.originalContent &&
      entry.modifiedContent === args.modifiedContent
    ) {
      if (entry.limited) {
        return 'limited'
      }
      matchedUnrestricted = true
    }
  }
  return matchedUnrestricted ? 'unrestricted' : null
}
