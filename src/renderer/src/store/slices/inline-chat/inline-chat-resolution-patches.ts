import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatThreadLiveState,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread,
  ResolveInlineChatsForFileResult
} from '../../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatFileResolutionEntry } from './inline-chat-store-types'

type ResolutionMap = Record<string, InlineChatFileResolutionEntry>

export function resolutionMatchesRepoScope(
  entry: InlineChatFileResolutionEntry,
  hostId: ExecutionHostId,
  repoCommonDirKey: string,
  remoteKeys?: readonly string[]
): boolean {
  if (entry.request.hostId !== hostId) {
    return false
  }
  const identity = entry.result?.repoIdentity
  if (!identity || identity.kind === 'unavailable') {
    return false
  }
  if (identity.repoCommonDirKey === repoCommonDirKey) {
    return true
  }
  if (identity.kind !== 'git' || !remoteKeys || remoteKeys.length === 0) {
    return false
  }
  const remoteSet = new Set(remoteKeys)
  return identity.remoteKeys.some((key) => remoteSet.has(key))
}

function updateAnchorList(
  anchors: readonly ResolvedInlineAnchor[],
  transform: (anchor: ResolvedInlineAnchor) => ResolvedInlineAnchor | null
): ResolvedInlineAnchor[] | null {
  let changed = false
  const next: ResolvedInlineAnchor[] = []
  for (const anchor of anchors) {
    const updated = transform(anchor)
    if (updated === null) {
      changed = true
      continue
    }
    if (updated !== anchor) {
      changed = true
    }
    next.push(updated)
  }
  return changed ? next : null
}

function mapResolutions(
  resolutions: ResolutionMap,
  hostId: ExecutionHostId,
  transformResult: (
    result: ResolveInlineChatsForFileResult,
    entry: InlineChatFileResolutionEntry
  ) => ResolveInlineChatsForFileResult | null
): ResolutionMap {
  let next: ResolutionMap | null = null
  for (const [key, entry] of Object.entries(resolutions)) {
    if (entry.request.hostId !== hostId || !entry.result) {
      continue
    }
    const updated = transformResult(entry.result, entry)
    if (!updated || updated === entry.result) {
      continue
    }
    next ??= { ...resolutions }
    next[key] = { ...entry, result: updated }
  }
  return next ?? resolutions
}

export function patchAnchorThread(
  anchor: ResolvedInlineAnchor,
  anchorId: string,
  threadId: string,
  update: (thread: ResolvedInlineChatThread) => ResolvedInlineChatThread | null
): ResolvedInlineAnchor {
  if (anchor.anchorId !== anchorId) {
    return anchor
  }
  let changed = false
  const nextThreads = anchor.threads.map((thread) => {
    if (thread.threadId !== threadId) {
      return thread
    }
    const patched = update(thread)
    if (!patched || patched === thread) {
      return thread
    }
    changed = true
    return patched
  })
  return changed ? { ...anchor, threads: nextThreads } : anchor
}

export function patchThreadLiveStateInResolutions(
  resolutions: ResolutionMap,
  hostId: ExecutionHostId,
  patch: { anchorId: string; threadId: string; liveState: InlineChatThreadLiveState }
): ResolutionMap {
  const apply = (anchor: ResolvedInlineAnchor): ResolvedInlineAnchor =>
    patchAnchorThread(anchor, patch.anchorId, patch.threadId, (thread) =>
      thread.liveState === patch.liveState ? null : { ...thread, liveState: patch.liveState }
    )
  return mapResolutions(resolutions, hostId, (result) => {
    const anchored = updateAnchorList(result.anchored, apply)
    const unanchored = updateAnchorList(result.unanchored, apply)
    if (!anchored && !unanchored) {
      return null
    }
    return {
      ...result,
      anchored: anchored ?? result.anchored,
      unanchored: unanchored ?? result.unanchored
    }
  })
}

export function patchThreadMetadataInResolutions(
  resolutions: ResolutionMap,
  hostId: ExecutionHostId,
  patch: {
    anchorId: string
    threadId: string
    title?: string
    messageCount?: number
    updatedAt: number
  }
): ResolutionMap {
  const apply = (anchor: ResolvedInlineAnchor): ResolvedInlineAnchor =>
    patchAnchorThread(anchor, patch.anchorId, patch.threadId, (thread) => {
      const nextTitle = patch.title ?? thread.title
      const nextCount = patch.messageCount ?? thread.messageCount
      if (
        nextTitle === thread.title &&
        nextCount === thread.messageCount &&
        patch.updatedAt === thread.updatedAt
      ) {
        return null
      }
      return { ...thread, title: nextTitle, messageCount: nextCount, updatedAt: patch.updatedAt }
    })
  return mapResolutions(resolutions, hostId, (result) => {
    const anchored = updateAnchorList(result.anchored, apply)
    const unanchored = updateAnchorList(result.unanchored, apply)
    if (!anchored && !unanchored) {
      return null
    }
    return {
      ...result,
      anchored: anchored ?? result.anchored,
      unanchored: unanchored ?? result.unanchored
    }
  })
}

export function removeAnchorFromResolutions(
  resolutions: ResolutionMap,
  hostId: ExecutionHostId,
  anchorId: string
): ResolutionMap {
  const drop = (anchor: ResolvedInlineAnchor): ResolvedInlineAnchor | null =>
    anchor.anchorId === anchorId ? null : anchor
  return mapResolutions(resolutions, hostId, (result) => {
    const anchored = updateAnchorList(result.anchored, drop)
    const unanchored = updateAnchorList(result.unanchored, drop)
    if (!anchored && !unanchored) {
      return null
    }
    return {
      ...result,
      anchored: anchored ?? result.anchored,
      unanchored: unanchored ?? result.unanchored
    }
  })
}

export function removeThreadFromResolutions(
  resolutions: ResolutionMap,
  hostId: ExecutionHostId,
  anchorId: string,
  threadId: string,
  anchorDeleted: boolean
): ResolutionMap {
  if (anchorDeleted) {
    return removeAnchorFromResolutions(resolutions, hostId, anchorId)
  }
  const prune = (anchor: ResolvedInlineAnchor): ResolvedInlineAnchor | null => {
    if (anchor.anchorId !== anchorId) {
      return anchor
    }
    const nextThreads = anchor.threads.filter((thread) => thread.threadId !== threadId)
    if (nextThreads.length === anchor.threads.length) {
      return anchor
    }
    return nextThreads.length === 0 ? null : { ...anchor, threads: nextThreads }
  }
  return mapResolutions(resolutions, hostId, (result) => {
    const anchored = updateAnchorList(result.anchored, prune)
    const unanchored = updateAnchorList(result.unanchored, prune)
    if (!anchored && !unanchored) {
      return null
    }
    return {
      ...result,
      anchored: anchored ?? result.anchored,
      unanchored: unanchored ?? result.unanchored
    }
  })
}

export function insertThreadIntoResolutions(
  resolutions: ResolutionMap,
  hostId: ExecutionHostId,
  thread: ResolvedInlineChatThread,
  worktree?: string
): ResolutionMap {
  const insert = (anchor: ResolvedInlineAnchor): ResolvedInlineAnchor => {
    if (anchor.anchorId !== thread.anchorId) {
      return anchor
    }
    const existingIndex = anchor.threads.findIndex((item) => item.threadId === thread.threadId)
    if (existingIndex !== -1) {
      const nextThreads = anchor.threads.slice()
      nextThreads[existingIndex] = thread
      return { ...anchor, threads: nextThreads }
    }
    return { ...anchor, threads: [...anchor.threads, thread] }
  }
  return mapResolutions(resolutions, hostId, (result, entry) => {
    if (worktree && entry.request.worktree !== worktree) {
      return null
    }
    const anchored = updateAnchorList(result.anchored, insert)
    const unanchored = updateAnchorList(result.unanchored, insert)
    if (!anchored && !unanchored) {
      return null
    }
    return {
      ...result,
      anchored: anchored ?? result.anchored,
      unanchored: unanchored ?? result.unanchored
    }
  })
}

/**
 * Upsert an anchor on its target resolution (when not skipped for dirty-buffer creates), remove
 * explicitly merged-away anchor IDs across sibling views, and refresh threads in place on sibling
 * views that already carry `anchor.anchorId` without wiping their view-specific resolutions.
 */
export function upsertAnchorInResolutions(
  resolutions: ResolutionMap,
  hostId: ExecutionHostId,
  anchor: ResolvedInlineAnchor,
  options: {
    resolutionKey?: string | null
    worktree?: string
    removeAnchorIds?: readonly string[]
    skipTargetUpsert?: boolean
  }
): ResolutionMap {
  const mergedAwaySet = new Set(
    (options.removeAnchorIds ?? []).filter((id) => id !== anchor.anchorId)
  )
  return mapResolutions(resolutions, hostId, (result, entry) => {
    if (options.worktree && entry.request.worktree !== options.worktree) {
      return null
    }
    const targetMatch =
      options.resolutionKey !== undefined &&
      options.resolutionKey !== null &&
      entry.key === options.resolutionKey
    if (targetMatch && !options.skipTargetUpsert) {
      const filteredAnchored = result.anchored.filter(
        (item) => item.anchorId !== anchor.anchorId && !mergedAwaySet.has(item.anchorId)
      )
      const filteredUnanchored = result.unanchored.filter(
        (item) => item.anchorId !== anchor.anchorId && !mergedAwaySet.has(item.anchorId)
      )
      if (anchor.resolution.kind === 'anchored') {
        filteredAnchored.push(anchor)
      } else {
        filteredUnanchored.push(anchor)
      }
      return { ...result, anchored: filteredAnchored, unanchored: filteredUnanchored }
    }

    const syncSibling = (item: ResolvedInlineAnchor): ResolvedInlineAnchor | null => {
      if (mergedAwaySet.has(item.anchorId)) {
        return null
      }
      if (item.anchorId === anchor.anchorId) {
        return { ...item, threads: anchor.threads }
      }
      return item
    }
    const anchored = updateAnchorList(result.anchored, syncSibling)
    const unanchored = updateAnchorList(result.unanchored, syncSibling)
    if (!anchored && !unanchored) {
      return null
    }
    return {
      ...result,
      anchored: anchored ?? result.anchored,
      unanchored: unanchored ?? result.unanchored
    }
  })
}
