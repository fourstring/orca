import { ancestryKey, resolveAncestryPairsBounded } from './inline-chat-git-rename-ancestry'
import {
  readSingleCommitRenames,
  runPass1FollowHistory,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import { mapWithConcurrency, RENAME_HELPER_CONCURRENCY } from './inline-chat-git-rename-concurrency'
import type { AncestryPair } from './inline-chat-git-rename-dag'
import { runSafeIsCommitAncestor } from './inline-chat-git-rename-exec'
import type { Pass1RenameStep } from './inline-chat-git-rename-parsing'
import { findLatestAddCommitForPath } from './inline-chat-git-rename-path-history'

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
