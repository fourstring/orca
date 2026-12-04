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
  readonly onFlush: (changes: readonly CoalescedWatchedFileChange[]) => void
}

const DEFAULT_COALESCE_WINDOW_MS = 50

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

export class LspWatchedFileCoalescer {
  private readonly windowMs: number
  private readonly onFlush: (changes: readonly CoalescedWatchedFileChange[]) => void
  private readonly pending = new Map<string, CoalescedWatchedFileChange>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: LspWatchedFileCoalescerOptions) {
    this.windowMs = Math.max(0, options.windowMs ?? DEFAULT_COALESCE_WINDOW_MS)
    this.onFlush = options.onFlush
  }

  get pendingCount(): number {
    return this.pending.size
  }

  enqueue(changes: readonly CoalescedWatchedFileChange[]): void {
    if (this.disposed || changes.length === 0) {
      return
    }
    for (const change of changes) {
      if (isIgnoredLspWatchedPath(change.filePath)) {
        continue
      }
      const key = comparablePathKey(change.filePath)
      const existing = this.pending.get(key)
      if (!existing) {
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
    if (this.pending.size === 0) {
      this.clearTimer()
      return
    }
    this.armTimerIfNeeded()
  }

  flushNow(): void {
    this.clearTimer()
    if (this.disposed || this.pending.size === 0) {
      return
    }
    const batch = [...this.pending.values()]
    this.pending.clear()
    this.onFlush(batch)
  }

  clear(): void {
    this.clearTimer()
    this.pending.clear()
  }

  dispose(): void {
    this.disposed = true
    this.clear()
  }

  private armTimerIfNeeded(): void {
    if (this.timer !== null) {
      return
    }
    // Single-shot bounded window avoids starving delivery during sustained agent writes.
    this.timer = setTimeout(() => {
      this.timer = null
      this.flushNow()
    }, this.windowMs)
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
