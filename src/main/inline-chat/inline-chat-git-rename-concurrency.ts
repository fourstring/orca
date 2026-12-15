import type { AncestryPair } from './inline-chat-git-rename-dag'
import { runSafeIsCommitAncestor, type RenameCommandContext } from './inline-chat-git-rename-exec'

export const RENAME_HELPER_CONCURRENCY = 4

export type RenameConcurrencyLimiter = {
  run: <T>(task: () => Promise<T>) => Promise<T>
}

/** Shared FIFO concurrency limiter bounding total in-flight Git subprocesses across nested callers. */
export function createRenameConcurrencyLimiter(maxConcurrent: number): RenameConcurrencyLimiter {
  const limit = Math.max(1, maxConcurrent)
  let active = 0
  const waiters: (() => void)[] = []
  const release = (): void => {
    active -= 1
    const next = waiters.shift()
    if (next) {
      active += 1
      next()
    }
  }
  return {
    run: async <T>(task: () => Promise<T>): Promise<T> => {
      if (active >= limit) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve)
        })
      } else {
        active += 1
      }
      try {
        return await task()
      } finally {
        release()
      }
    }
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length })
  let nextIndex = 0
  let failed = false
  const runWorker = async (): Promise<void> => {
    if (failed) {
      return
    }
    const current = nextIndex
    if (current >= items.length) {
      return
    }
    nextIndex += 1
    try {
      results[current] = await worker(items[current])
    } catch (error) {
      failed = true
      throw error
    }
    await runWorker()
  }
  const workerCount = Math.min(concurrency, items.length)
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}

export function ancestryKey(ancestorSha: string, descendantSha: string): string {
  return `${ancestorSha}\0${descendantSha}`
}

/** Resolve unique ancestry pairs with bounded concurrency and fail-open timeout handling. */
export async function resolveAncestryPairsBounded(
  cmdCtx: RenameCommandContext,
  pairs: readonly AncestryPair[],
  memo: Map<string, boolean>
): Promise<{ timedOut: boolean }> {
  const uniquePending: AncestryPair[] = []
  const seen = new Set<string>()
  for (const pair of pairs) {
    const key = ancestryKey(pair.ancestorSha, pair.descendantSha)
    if (pair.ancestorSha === pair.descendantSha) {
      memo.set(key, true)
      continue
    }
    if (memo.has(key) || seen.has(key)) {
      continue
    }
    seen.add(key)
    uniquePending.push(pair)
  }
  if (uniquePending.length === 0) {
    return { timedOut: false }
  }
  let timedOut = false
  const results = await mapWithConcurrency(
    uniquePending,
    RENAME_HELPER_CONCURRENCY,
    async (pair) => {
      const check = await runSafeIsCommitAncestor(cmdCtx, pair.ancestorSha, pair.descendantSha)
      if (check.timedOut) {
        timedOut = true
      }
      return {
        key: ancestryKey(pair.ancestorSha, pair.descendantSha),
        timedOut: check.timedOut,
        isAncestor: check.isAncestor
      }
    }
  )
  for (const item of results) {
    if (!item.timedOut) {
      memo.set(item.key, item.isAncestor)
    }
  }
  return { timedOut }
}
