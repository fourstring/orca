import {
  LspWorkspaceBurstDetector,
  type LspWorkspaceBurstDetectorOptions
} from '../backpressure/lsp-workspace-burst-detector'
import type { LspRawHostWatchEvent } from './lsp-host-watcher-source'
import { comparablePathKey } from '../descriptor-registry/lsp-project-root-resolver'
import {
  isIgnoredLspWatchedPath,
  LSP_FILE_CHANGE_TYPE,
  type LspFileChangeType
} from './lsp-watched-file-matcher'

export type CoalescedWatchedFileChange = {
  readonly filePath: string
  readonly type: LspFileChangeType
}

export type LspWatchedFileCoalescerOptions = {
  readonly windowMs?: number
  readonly maxBatchSize?: number
  readonly maxPendingPaths?: number
  readonly burstDetector?: LspWorkspaceBurstDetector
  readonly burstOptions?: LspWorkspaceBurstDetectorOptions
  readonly now?: () => number
  readonly onFlush: (changes: readonly CoalescedWatchedFileChange[]) => void
}

const DEFAULT_COALESCE_WINDOW_MS = 50
const DEFAULT_MAX_BATCH_SIZE = 128
const DEFAULT_MAX_PENDING_PATHS = 2_048
const MAX_BACKLOG_DRAIN_DELAY_MS = 10

export function mergeWatchedFileChangeType(
  previous: LspFileChangeType,
  incoming: LspFileChangeType
): LspFileChangeType | null {
  if (previous === LSP_FILE_CHANGE_TYPE.Created) {
    if (incoming === LSP_FILE_CHANGE_TYPE.Deleted) {
      return null
    }
    return LSP_FILE_CHANGE_TYPE.Created
  }
  if (previous === LSP_FILE_CHANGE_TYPE.Changed) {
    return incoming === LSP_FILE_CHANGE_TYPE.Deleted
      ? LSP_FILE_CHANGE_TYPE.Deleted
      : LSP_FILE_CHANGE_TYPE.Changed
  }
  return incoming === LSP_FILE_CHANGE_TYPE.Deleted
    ? LSP_FILE_CHANGE_TYPE.Deleted
    : LSP_FILE_CHANGE_TYPE.Changed
}

export function coalesceWatchedFileChanges(
  events: readonly CoalescedWatchedFileChange[]
): CoalescedWatchedFileChange[] {
  const byPathKey = new Map<string, CoalescedWatchedFileChange>()
  for (const event of events) {
    if (isIgnoredLspWatchedPath(event.filePath)) {
      continue
    }
    const key = comparablePathKey(event.filePath)
    const existing = byPathKey.get(key)
    if (!existing) {
      byPathKey.set(key, event)
      continue
    }
    const merged = mergeWatchedFileChangeType(existing.type, event.type)
    if (merged === null) {
      byPathKey.delete(key)
    } else {
      byPathKey.set(key, { filePath: event.filePath, type: merged })
    }
  }
  return [...byPathKey.values()]
}

export function mapRawHostWatchEvents(
  events: readonly LspRawHostWatchEvent[]
): CoalescedWatchedFileChange[] {
  const mapped: CoalescedWatchedFileChange[] = []
  for (const event of events) {
    if (event.kind === 'create') {
      mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Created })
    } else if (event.kind === 'update') {
      mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Changed })
    } else if (event.kind === 'delete') {
      mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Deleted })
    } else if (event.kind === 'rename') {
      if (event.oldAbsolutePath && event.oldAbsolutePath !== event.absolutePath) {
        mapped.push({ filePath: event.oldAbsolutePath, type: LSP_FILE_CHANGE_TYPE.Deleted })
        mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Created })
      } else {
        mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Changed })
      }
    }
  }
  return mapped
}

export class LspWatchedFileCoalescer {
  private readonly windowMs: number
  private readonly maxBatchSize: number
  private readonly maxPendingPaths: number
  private readonly burstDetector: LspWorkspaceBurstDetector
  private readonly now: () => number
  private readonly onFlush: (changes: readonly CoalescedWatchedFileChange[]) => void
  private readonly pending = new Map<string, CoalescedWatchedFileChange>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private batchStartedAt = 0
  private armedWindowMs = 0
  private drainingBacklog = false
  private disposed = false

  constructor(options: LspWatchedFileCoalescerOptions) {
    this.now = options.now ?? (() => Date.now())
    this.windowMs = Math.max(0, options.windowMs ?? DEFAULT_COALESCE_WINDOW_MS)
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)
    this.maxPendingPaths = Math.max(
      this.maxBatchSize,
      options.maxPendingPaths ?? DEFAULT_MAX_PENDING_PATHS
    )
    this.burstDetector =
      options.burstDetector ??
      new LspWorkspaceBurstDetector({
        ...options.burstOptions,
        baseWindowMs: this.windowMs,
        now: this.now
      })
    this.onFlush = options.onFlush
  }

  get pendingCount(): number {
    return this.pending.size
  }

  get activeWindowMs(): number {
    return this.burstDetector.resolveCoalesceWindowMs(this.windowMs)
  }

  enqueue(changes: readonly CoalescedWatchedFileChange[]): void {
    if (this.disposed || changes.length === 0) {
      return
    }
    let acceptedEvents = 0
    for (const change of changes) {
      if (isIgnoredLspWatchedPath(change.filePath)) {
        continue
      }
      acceptedEvents += 1
      const key = comparablePathKey(change.filePath)
      const existing = this.pending.get(key)
      if (!existing) {
        if (this.pending.size >= this.maxPendingPaths) {
          this.drainSingleChunkSync()
          if (this.disposed) {
            return
          }
        }
        this.pending.set(key, change)
        continue
      }
      const merged = mergeWatchedFileChangeType(existing.type, change.type)
      if (merged === null) {
        this.pending.delete(key)
      } else {
        this.pending.set(key, { filePath: change.filePath, type: merged })
      }
    }
    if (acceptedEvents > 0) {
      this.burstDetector.recordEvents(acceptedEvents)
    }
    if (this.pending.size === 0) {
      this.clearTimer()
      return
    }
    this.armOrWidenSingleShotTimer()
  }

  flushNow(): void {
    this.clearTimer()
    if (this.disposed || this.pending.size === 0) {
      return
    }
    const all = [...this.pending.values()]
    this.pending.clear()
    for (let offset = 0; offset < all.length; offset += this.maxBatchSize) {
      this.onFlush(all.slice(offset, offset + this.maxBatchSize))
    }
  }

  clear(): void {
    this.clearTimer()
    this.pending.clear()
  }

  dispose(): void {
    this.disposed = true
    this.clear()
  }

  private drainSingleChunkSync(): void {
    if (this.disposed || this.pending.size === 0) {
      return
    }
    const chunk: CoalescedWatchedFileChange[] = []
    for (const [key, value] of this.pending) {
      chunk.push(value)
      this.pending.delete(key)
      if (chunk.length >= this.maxBatchSize) {
        break
      }
    }
    this.onFlush(chunk)
  }

  private armOrWidenSingleShotTimer(): void {
    const currentNow = this.now()
    const targetWindowMs = this.burstDetector.resolveCoalesceWindowMs(this.windowMs)
    if (this.timer !== null) {
      if (this.drainingBacklog || targetWindowMs <= this.armedWindowMs) {
        return
      }
      // Widen batch window once up to batchStartedAt + targetWindowMs without starving sustained writes.
      const remainingMs = Math.max(1, this.batchStartedAt + targetWindowMs - currentNow)
      clearTimeout(this.timer)
      this.armedWindowMs = targetWindowMs
      this.scheduleSingleShot(remainingMs)
      return
    }
    this.drainingBacklog = false
    this.batchStartedAt = currentNow
    this.armedWindowMs = targetWindowMs
    this.scheduleSingleShot(targetWindowMs)
  }

  private scheduleSingleShot(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = null
      this.armedWindowMs = 0
      this.flushDueChunk()
    }, delayMs)
    this.timer.unref?.()
  }

  private flushDueChunk(): void {
    if (this.disposed || this.pending.size === 0) {
      this.drainingBacklog = false
      return
    }
    this.drainSingleChunkSync()
    if (!this.disposed && this.pending.size > 0) {
      const followUpDelayMs = Math.min(this.windowMs, MAX_BACKLOG_DRAIN_DELAY_MS)
      this.drainingBacklog = true
      this.batchStartedAt = this.now()
      this.armedWindowMs = followUpDelayMs
      this.scheduleSingleShot(followUpDelayMs)
    } else {
      this.drainingBacklog = false
    }
  }

  private clearTimer(): void {
    this.drainingBacklog = false
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
      this.armedWindowMs = 0
    }
  }
}
