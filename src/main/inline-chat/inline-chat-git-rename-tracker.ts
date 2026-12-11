import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import { registerInlineChatAnchorCacheInvalidationListener } from './inline-chat-anchor-cache'
import type {
  InlineChatDiscoverRenamedPathsHook,
  InlineChatDiscoverRenamedPathsResult
} from './inline-chat-anchor-resolver-hooks'
import { computeExcludedAnchorIdsForRenames } from './inline-chat-git-recreated-file-dedup'
import { InlineChatGitRenameCacheStore } from './inline-chat-git-rename-cache'
import {
  runPass1FollowHistory,
  type Pass1CommandResult,
  type RenameCommandConfig,
  type RenameCommandContext
} from './inline-chat-git-rename-commands'
import {
  createRenameConcurrencyLimiter,
  RENAME_HELPER_CONCURRENCY
} from './inline-chat-git-rename-concurrency'
import { createRenameDeadlineBudget, withRenameBudget } from './inline-chat-git-rename-exec'
import { refineMergeRenameSteps } from './inline-chat-git-rename-merge-refinement'
import type { Pass1RenameStep } from './inline-chat-git-rename-parsing'
import { discoverPass2RenamedPaths } from './inline-chat-git-rename-pass2'

export type InlineChatGitRenameTrackerOptions = {
  pass1TimeoutMs?: number
  pass1MaxCount?: number
  pass2TimeoutMs?: number
  pass2MaxCommitCount?: number
  pass2MaxRefCommits?: number
  renameLimit?: number
  timeoutCooldownMs?: number
  now?: () => number
  registerInvalidation?: boolean
}

export type InlineChatGitRenameTracker = {
  discoverRenamedPaths: InlineChatDiscoverRenamedPathsHook
  invalidateCache: (
    worktreePaths?: readonly string[] | null,
    options?: { clearImmutable?: boolean }
  ) => void
  dispose: () => void
}

const DEFAULT_PASS1_TIMEOUT_MS = 3000
const DEFAULT_PASS1_MAX_COUNT = 500
const DEFAULT_PASS2_TIMEOUT_MS = 3000
const DEFAULT_PASS2_MAX_COMMIT_COUNT = 20
const DEFAULT_PASS2_MAX_REF_COMMITS = 20
const DEFAULT_RENAME_LIMIT = 2000
const DEFAULT_TIMEOUT_COOLDOWN_MS = 45_000

/**
 * Create a bounded-cache Git rename discovery hook implementing Pass 1 (`--follow --first-parent`),
 * Pass 2 (missing-path merge & commit-pair fallback), and recreated-filename deduplication.
 */
export function createInlineChatGitRenameTracker(
  options: InlineChatGitRenameTrackerOptions = {}
): InlineChatGitRenameTracker {
  const cacheStore = new InlineChatGitRenameCacheStore()
  const config: RenameCommandConfig = {
    pass1TimeoutMs: options.pass1TimeoutMs ?? DEFAULT_PASS1_TIMEOUT_MS,
    pass1MaxCount: options.pass1MaxCount ?? DEFAULT_PASS1_MAX_COUNT,
    pass2TimeoutMs: options.pass2TimeoutMs ?? DEFAULT_PASS2_TIMEOUT_MS,
    pass2MaxCommitCount: options.pass2MaxCommitCount ?? DEFAULT_PASS2_MAX_COMMIT_COUNT,
    renameLimit: options.renameLimit ?? DEFAULT_RENAME_LIMIT,
    timeoutCooldownMs: options.timeoutCooldownMs ?? DEFAULT_TIMEOUT_COOLDOWN_MS,
    now: options.now ?? Date.now
  }
  const pass2MaxRefCommits = options.pass2MaxRefCommits ?? DEFAULT_PASS2_MAX_REF_COMMITS

  const invalidateCache = (
    worktreePaths?: readonly string[] | null,
    invalidateOptions?: { clearImmutable?: boolean }
  ): void => {
    cacheStore.invalidate(worktreePaths, invalidateOptions)
  }

  const unsubscribe =
    options.registerInvalidation === true
      ? registerInlineChatAnchorCacheInvalidationListener((worktreePaths) => {
          invalidateCache(worktreePaths)
        })
      : null

  const discoverRenamedPaths: InlineChatDiscoverRenamedPathsHook = async (
    context
  ): Promise<InlineChatDiscoverRenamedPathsResult> => {
    const knownPaths = new Set<string>(context.initialKnownPaths)
    knownPaths.add(context.anchorFilePath)
    if (context.workingTreeOldPath) {
      knownPaths.add(context.workingTreeOldPath)
    }

    if (context.commitAnchors.length === 0 || !isValidGitCommitSha(context.targetCommitSha)) {
      return {
        knownPaths,
        excludedAnchorIds: new Set(),
        renameLimitExceeded: false,
        renameLookupTimedOut: false
      }
    }

    const cmdCtx: RenameCommandContext = {
      repoRoot: context.repoIdentity.repoRoot,
      gitOptions: context.gitOptions,
      cacheStore,
      config,
      limiter: createRenameConcurrencyLimiter(RENAME_HELPER_CONCURRENCY)
    }
    let renameLimitExceeded = false
    let renameLookupTimedOut = false
    let pass1Result: Pass1CommandResult | null = null
    const discoveredRenameSteps: Pass1RenameStep[] = []

    const hasExternalCandidates = context.commitAnchors.some((entry) =>
      entry.candidates.some((candidate) => !knownPaths.has(candidate.filePath))
    )
    if (hasExternalCandidates) {
      pass1Result = await runPass1FollowHistory(cmdCtx, context.targetCommitSha, context.lookupPath)
      if (pass1Result.timedOut) {
        return {
          knownPaths,
          excludedAnchorIds: new Set(),
          renameLimitExceeded: false,
          renameLookupTimedOut: true
        }
      }
      renameLimitExceeded = renameLimitExceeded || pass1Result.renameLimitExceeded
      for (const path of pass1Result.historicalPaths) {
        knownPaths.add(path)
      }
      discoveredRenameSteps.push(...pass1Result.renameSteps)
    }

    const pass2CmdCtx = withRenameBudget(cmdCtx, createRenameDeadlineBudget(config.pass2TimeoutMs))

    const pass2 = await discoverPass2RenamedPaths({
      cmdCtx: pass2CmdCtx,
      context,
      pass1Result,
      knownPaths,
      discoveredRenameSteps,
      maxRefCommits: pass2MaxRefCommits
    })
    renameLimitExceeded = renameLimitExceeded || pass2.renameLimitExceeded
    renameLookupTimedOut = renameLookupTimedOut || pass2.renameLookupTimedOut
    if (renameLookupTimedOut) {
      return {
        knownPaths,
        excludedAnchorIds: new Set(),
        renameLimitExceeded,
        renameLookupTimedOut: true
      }
    }

    const candidatePaths = new Set<string>()
    for (const entry of context.commitAnchors) {
      for (const candidate of entry.candidates) {
        candidatePaths.add(candidate.filePath)
      }
    }
    const refined = await refineMergeRenameSteps({
      cmdCtx: pass2CmdCtx,
      lookupPath: context.lookupPath,
      knownPaths,
      candidatePaths,
      discoveredRenameSteps
    })
    renameLimitExceeded = renameLimitExceeded || refined.renameLimitExceeded
    renameLookupTimedOut = renameLookupTimedOut || refined.renameLookupTimedOut
    if (renameLookupTimedOut) {
      return {
        knownPaths,
        excludedAnchorIds: new Set(),
        renameLimitExceeded,
        renameLookupTimedOut: true
      }
    }

    const dedup = await computeExcludedAnchorIdsForRenames({
      cmdCtx: pass2CmdCtx,
      targetCommitSha: context.targetCommitSha,
      lookupPath: context.lookupPath,
      knownPaths,
      commitAnchors: context.commitAnchors,
      pass1: pass1Result,
      discoveredRenameSteps
    })

    return {
      knownPaths,
      excludedAnchorIds: dedup.excludedAnchorIds,
      renameLimitExceeded: renameLimitExceeded || dedup.renameLimitExceeded,
      renameLookupTimedOut: renameLookupTimedOut || dedup.renameLookupTimedOut
    }
  }

  return {
    discoverRenamedPaths,
    invalidateCache,
    dispose: () => {
      unsubscribe?.()
      cacheStore.invalidate(null, { clearImmutable: true })
    }
  }
}

let defaultRenameTracker: InlineChatGitRenameTracker | null = null

function getDefaultRenameTracker(): InlineChatGitRenameTracker {
  if (defaultRenameTracker === null) {
    defaultRenameTracker = createInlineChatGitRenameTracker({ registerInvalidation: true })
  }
  return defaultRenameTracker
}

export const discoverInlineChatRenamedPaths: InlineChatDiscoverRenamedPathsHook = (context) =>
  getDefaultRenameTracker().discoverRenamedPaths(context)

export function invalidateInlineChatRenameTrackerCaches(
  worktreePaths?: readonly string[] | null,
  options?: { clearImmutable?: boolean }
): void {
  defaultRenameTracker?.invalidateCache(worktreePaths, options)
}
