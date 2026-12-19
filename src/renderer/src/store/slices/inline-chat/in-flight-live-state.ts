import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatThreadLiveState,
  ResolvedInlineAnchor,
  ResolveInlineChatsForFileResult
} from '../../../../../shared/inline-chat/inline-chat-types'

export type InlineChatInFlightLiveStatePatch = {
  readonly hostId: ExecutionHostId
  readonly anchorId: string
  readonly threadId: string
  readonly liveState: InlineChatThreadLiveState
}

type InFlightLiveStateBucket = {
  generation: number
  patches: Map<string, InlineChatInFlightLiveStatePatch>
}

/** Tracks `threadLiveStateChanged` patches arriving while file resolutions are in flight. */
export class InlineChatInFlightLiveStateTracker {
  private readonly buckets = new Map<string, InFlightLiveStateBucket>()

  record(
    inFlightGenerations: ReadonlyMap<string, number>,
    hostId: ExecutionHostId,
    patch: { anchorId: string; threadId: string; liveState: InlineChatThreadLiveState }
  ): void {
    const patchKey = `${hostId}\0${patch.anchorId}\0${patch.threadId}`
    for (const [key, generation] of inFlightGenerations) {
      let bucket = this.buckets.get(key)
      if (!bucket || bucket.generation !== generation) {
        bucket = { generation, patches: new Map() }
        this.buckets.set(key, bucket)
      }
      bucket.patches.set(patchKey, {
        hostId,
        anchorId: patch.anchorId,
        threadId: patch.threadId,
        liveState: patch.liveState
      })
    }
  }

  consume(key: string, generation: number): readonly InlineChatInFlightLiveStatePatch[] {
    const bucket = this.buckets.get(key)
    if (!bucket) {
      return []
    }
    this.buckets.delete(key)
    return bucket.generation === generation ? Array.from(bucket.patches.values()) : []
  }

  clear(key: string): void {
    this.buckets.delete(key)
  }

  clearForGeneration(key: string, generation: number): void {
    if (this.buckets.get(key)?.generation === generation) {
      this.buckets.delete(key)
    }
  }
}

function patchAnchorList(
  anchors: readonly ResolvedInlineAnchor[],
  byThread: ReadonlyMap<string, InlineChatThreadLiveState>
): ResolvedInlineAnchor[] | null {
  let listChanged = false
  const next = anchors.map((anchor) => {
    let anchorChanged = false
    const nextThreads = anchor.threads.map((thread) => {
      const nextLiveState = byThread.get(`${anchor.anchorId}\0${thread.threadId}`)
      if (nextLiveState === undefined || nextLiveState === thread.liveState) {
        return thread
      }
      anchorChanged = true
      return { ...thread, liveState: nextLiveState }
    })
    if (!anchorChanged) {
      return anchor
    }
    listChanged = true
    return { ...anchor, threads: nextThreads }
  })
  return listChanged ? next : null
}

/** Overlay newer live-state subscription patches onto a resolved file result before committing. */
export function applyThreadLiveStatePatchesToResult(
  result: ResolveInlineChatsForFileResult,
  hostId: ExecutionHostId,
  patches: readonly InlineChatInFlightLiveStatePatch[]
): ResolveInlineChatsForFileResult {
  if (patches.length === 0) {
    return result
  }
  const byThread = new Map<string, InlineChatThreadLiveState>()
  for (const patch of patches) {
    if (patch.hostId === hostId) {
      byThread.set(`${patch.anchorId}\0${patch.threadId}`, patch.liveState)
    }
  }
  if (byThread.size === 0) {
    return result
  }
  const anchored = patchAnchorList(result.anchored, byThread)
  const unanchored = patchAnchorList(result.unanchored, byThread)
  if (!anchored && !unanchored) {
    return result
  }
  return {
    ...result,
    anchored: anchored ?? result.anchored,
    unanchored: unanchored ?? result.unanchored
  }
}
