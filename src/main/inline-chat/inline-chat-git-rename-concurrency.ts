import { readSingleCommitRenames, runPass1FollowHistory } from './inline-chat-git-rename-commands'
import type { Pass1RenameStep } from './inline-chat-git-rename-parsing'
import { findLatestAddCommitForPath } from './inline-chat-git-rename-path-history'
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

type ConcreteRenameStep = Pass1RenameStep & { commitSha: string }

type QueuedMergeRenameStep = {
  index: number
  step: ConcreteRenameStep
  laterNonMergeSteps: ConcreteRenameStep[]
}

async function resolveMergeRenameStepViaGit(
  cmdCtx: RenameCommandContext,
  step: ConcreteRenameStep
): Promise<{
  resolvedStep: Pass1RenameStep | null
  renameLimitExceeded: boolean
  timedOut: boolean
}> {
  const addRes = await findLatestAddCommitForPath(cmdCtx, step.commitSha, step.newPath)
  if (addRes.timedOut || addRes.addCommit === null) {
    return { resolvedStep: null, renameLimitExceeded: false, timedOut: addRes.timedOut }
  }
  const commitSha = addRes.addCommit.commitSha
  const single = await readSingleCommitRenames(cmdCtx, commitSha)
  let renameLimitExceeded = single.renameLimitExceeded
  if (single.timedOut) {
    return { resolvedStep: null, renameLimitExceeded, timedOut: true }
  }
  let resolvedStep: Pass1RenameStep | null = null
  if (single.renames.some((r) => r.oldPath === step.oldPath && r.newPath === step.newPath)) {
    resolvedStep = {
      commitSha,
      edgeParentSha: addRes.addCommit.firstParentSha,
      isMerge: false,
      oldPath: step.oldPath,
      newPath: step.newPath
    }
  } else {
    const follow = await runPass1FollowHistory(cmdCtx, commitSha, step.newPath)
    renameLimitExceeded = renameLimitExceeded || follow.renameLimitExceeded
    if (follow.timedOut) {
      return { resolvedStep: null, renameLimitExceeded, timedOut: true }
    }
    resolvedStep =
      follow.renameSteps.find(
        (s) => s.commitSha !== null && !s.isMerge && s.oldPath === step.oldPath
      ) ?? null
  }
  if (resolvedStep === null || resolvedStep.commitSha === null) {
    return { resolvedStep: null, renameLimitExceeded, timedOut: false }
  }
  const edgeParentSha = step.edgeParentSha ?? null
  if (edgeParentSha !== null) {
    const preMerge = await runSafeIsCommitAncestor(cmdCtx, resolvedStep.commitSha, edgeParentSha)
    if (preMerge.timedOut) {
      return { resolvedStep: null, renameLimitExceeded, timedOut: true }
    }
    if (preMerge.isAncestor) {
      return { resolvedStep: null, renameLimitExceeded, timedOut: false }
    }
  }
  return { resolvedStep, renameLimitExceeded, timedOut: false }
}

/**
 * Replace newest-first merge rename steps in-place with their same-incarnation non-merge commit
 * so concurrent first-parent anchors are preserved while post-rename recreated anchors are excluded.
 */
export async function refineMergeRenameSteps(params: {
  cmdCtx: RenameCommandContext
  lookupPath: string
  knownPaths: ReadonlySet<string>
  candidatePaths: ReadonlySet<string>
  discoveredRenameSteps: Pass1RenameStep[]
}): Promise<{ renameLimitExceeded: boolean; renameLookupTimedOut: boolean }> {
  const { cmdCtx, lookupPath, knownPaths, candidatePaths, discoveredRenameSteps } = params
  const seenNonMergeOldPaths = new Set<string>()
  const queuedOldPaths = new Set<string>()
  const mergeSteps: QueuedMergeRenameStep[] = []
  for (let index = 0; index < discoveredRenameSteps.length; index += 1) {
    const step = discoveredRenameSteps[index]
    if (step.commitSha === null) {
      continue
    }
    if (!step.isMerge) {
      seenNonMergeOldPaths.add(step.oldPath)
      continue
    }
    if (
      step.oldPath === lookupPath ||
      !knownPaths.has(step.oldPath) ||
      !candidatePaths.has(step.oldPath) ||
      seenNonMergeOldPaths.has(step.oldPath) ||
      queuedOldPaths.has(step.oldPath)
    ) {
      continue
    }
    queuedOldPaths.add(step.oldPath)
    const laterNonMergeSteps: ConcreteRenameStep[] = []
    for (let laterIndex = index + 1; laterIndex < discoveredRenameSteps.length; laterIndex += 1) {
      const laterStep = discoveredRenameSteps[laterIndex]
      if (
        !laterStep.isMerge &&
        laterStep.commitSha !== null &&
        laterStep.oldPath === step.oldPath
      ) {
        laterNonMergeSteps.push({ ...laterStep, commitSha: laterStep.commitSha })
      }
    }
    mergeSteps.push({
      index,
      step: { ...step, commitSha: step.commitSha },
      laterNonMergeSteps
    })
  }
  if (mergeSteps.length === 0) {
    return { renameLimitExceeded: false, renameLookupTimedOut: false }
  }

  const ancestryMemo = new Map<string, boolean>()
  const preCheckPairs: AncestryPair[] = []
  for (const entry of mergeSteps) {
    const edgeParentSha = entry.step.edgeParentSha ?? null
    if (edgeParentSha === null) {
      continue
    }
    for (const candidate of entry.laterNonMergeSteps) {
      preCheckPairs.push(
        { ancestorSha: candidate.commitSha, descendantSha: edgeParentSha },
        { ancestorSha: candidate.commitSha, descendantSha: entry.step.commitSha }
      )
    }
  }
  if ((await resolveAncestryPairsBounded(cmdCtx, preCheckPairs, ancestryMemo)).timedOut) {
    return { renameLimitExceeded: false, renameLookupTimedOut: true }
  }

  const pendingGitRefinements: QueuedMergeRenameStep[] = []
  for (const entry of mergeSteps) {
    const edgeParentSha = entry.step.edgeParentSha ?? null
    const existingRefinement =
      edgeParentSha === null
        ? undefined
        : entry.laterNonMergeSteps.find(
            (candidate) =>
              ancestryMemo.get(ancestryKey(candidate.commitSha, edgeParentSha)) === false &&
              ancestryMemo.get(ancestryKey(candidate.commitSha, entry.step.commitSha)) === true
          )
    if (existingRefinement !== undefined) {
      discoveredRenameSteps[entry.index] = existingRefinement
    } else {
      pendingGitRefinements.push(entry)
    }
  }
  if (pendingGitRefinements.length === 0) {
    return { renameLimitExceeded: false, renameLookupTimedOut: false }
  }

  let renameLimitExceeded = false
  let renameLookupTimedOut = false
  const refined = await mapWithConcurrency(
    pendingGitRefinements,
    RENAME_HELPER_CONCURRENCY,
    async ({ index, step }) => {
      const outcome = await resolveMergeRenameStepViaGit(cmdCtx, step)
      renameLimitExceeded = renameLimitExceeded || outcome.renameLimitExceeded
      renameLookupTimedOut = renameLookupTimedOut || outcome.timedOut
      return outcome.resolvedStep !== null ? { index, resolvedStep: outcome.resolvedStep } : null
    }
  )
  for (const entry of refined) {
    if (entry !== null) {
      discoveredRenameSteps[entry.index] = entry.resolvedStep
    }
  }
  return { renameLimitExceeded, renameLookupTimedOut }
}
