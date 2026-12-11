import type { AncestryPair } from './inline-chat-git-rename-dag'
import { mapWithConcurrency, RENAME_HELPER_CONCURRENCY } from './inline-chat-git-rename-concurrency'
import { runSafeIsCommitAncestor, type RenameCommandContext } from './inline-chat-git-rename-exec'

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
