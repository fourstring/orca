// Bounded bot PR backfill selection for workspace cleanup before catalog resolution.
import type { RuntimeStore } from '../../runtime/construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { Repo } from '../../../shared/repository/repo-types'
import type { RuntimeWorktreePsSummary } from '../../../shared/worktree/catalog/runtime-worktree-contracts'
import {
  hasEnabledWorkspaceCleanupRule,
  type ResolvedWorkspaceCleanupPolicy
} from '../../../shared/workspace-cleanup/workspace-cleanup-policy'
import {
  HOST_PR_BACKFILL_MAX_PER_RUN,
  eligibleHostPRBackfillTarget,
  hostPRBackfillSortAt,
  isHostPRBackfillEntryFreshOrFinal,
  linkedPRAttemptKey,
  takeBoundedUnblockedBackfillTargets,
  type HostPRBackfillWorktree
} from '../../github/pull-requests/refresh/host-pr-cache-read'
import { hostPRCacheKey } from '../../github/pull-requests/refresh/host-pr-cache-recording'
import {
  readWorkspaceCleanupPRBackfillState,
  readWorkspaceCleanupPRVerifiedAt
} from '../../ipc/workspace-cleanup/workspace-cleanup-pr-backfill'
import type { BotCleanupPreGitContext } from './workspace-cleanup-bot-evidence-collection'
import { readLocalWorktreeMeta } from './workspace-cleanup-bot-ownership'
import {
  hasStaleUnlinkedClosedPR,
  toWorktreeReviewView
} from './workspace-cleanup-bot-review-holds'

/**
 * Selects up to `HOST_PR_BACKFILL_MAX_PER_RUN` oldest unblocked stale bot PR backfill targets
 * (plus any already in-flight reads to join) before catalog resolution.
 */
export async function findBotCleanupPRBackfillIds(args: {
  summaries: readonly RuntimeWorktreePsSummary[]
  repos: ReadonlyMap<string, Repo>
  policies: ReadonlyMap<string, ResolvedWorkspaceCleanupPolicy>
  store: RuntimeStore
  runtime: OrcaRuntimeService
  preGit: BotCleanupPreGitContext
  anyRuleEnabled: boolean
  anyGeneralRuleEnabled: boolean
  hasRepoOverride: boolean
  alreadyBackfilledIds: readonly string[]
  now: number
  signal?: AbortSignal
}): Promise<string[]> {
  if (!args.anyRuleEnabled || args.signal?.aborted) {
    return []
  }
  const done = new Set(args.alreadyBackfilledIds)
  const includePotentialBotTargets =
    (args.hasRepoOverride || !args.anyGeneralRuleEnabled) && args.preGit.potentialBotIds.size > 0
  const prCache = args.store.getGitHubCache().pr
  const orchByWorktree =
    args.preGit.orchestrationSnapshot.status === 'ok'
      ? args.preGit.orchestrationSnapshot.byWorktreeId
      : null
  const { store, runtime } = args
  const readPrVerifiedAt = (
    targetRepo: Pick<Repo, 'id' | 'path' | 'connectionId' | 'executionHostId'>,
    branch: string,
    prNumber: number
  ) => readWorkspaceCleanupPRVerifiedAt({ store, runtime, repo: targetRepo, branch, prNumber })

  const inFlightIds: string[] = []
  const candidates: { sortAt: number; target: { worktreeId: string; repo: Repo } }[] = []
  const seenAttemptKeys = new Set<string>()
  for (const summary of args.summaries) {
    const repo = args.repos.get(summary.repoId)
    const policy = args.policies.get(summary.repoId)
    if (
      summary.isMainWorktree ||
      summary.isPinned ||
      !repo ||
      !policy ||
      !hasEnabledWorkspaceCleanupRule(policy.rules)
    ) {
      continue
    }
    const isPotentialBotTarget =
      includePotentialBotTargets &&
      args.preGit.potentialBotIds.has(summary.worktreeId) &&
      policy.rules.botWorkspaces.enabled &&
      !done.has(summary.worktreeId)
    const meta = readLocalWorktreeMeta(args.store, summary.worktreeId)
    const botAssociated =
      args.preGit.potentialBotIds.has(summary.worktreeId) ||
      meta?.botOwner !== undefined ||
      orchByWorktree?.has(summary.worktreeId) === true
    if (!isPotentialBotTarget && !botAssociated) {
      continue
    }
    if (
      !isPotentialBotTarget &&
      !hasStaleUnlinkedClosedPR(
        toWorktreeReviewView(summary.branch, meta),
        repo,
        prCache,
        args.now,
        readPrVerifiedAt
      )
    ) {
      continue
    }
    const worktree: HostPRBackfillWorktree = {
      id: summary.worktreeId,
      repoId: summary.repoId,
      hostId: summary.hostId,
      branch: summary.branch,
      head: '',
      linkedPR: meta?.linkedPR ?? null,
      isMainWorktree: summary.isMainWorktree,
      linkedWorkItem: meta?.linkedWorkItem,
      linkedItems: meta?.linkedItems,
      suppressedGitHubPR: meta?.suppressedGitHubPR
    }
    const eligible = eligibleHostPRBackfillTarget(worktree, repo, null, prCache, {
      includeClosedUnlinked: true
    })
    if (eligible === null) {
      continue
    }
    const key = hostPRCacheKey(repo, summary.branch)
    if (!key) {
      continue
    }
    const attemptKey = linkedPRAttemptKey(key, eligible.linkedPR)
    if (seenAttemptKeys.has(attemptKey)) {
      continue
    }
    seenAttemptKeys.add(attemptKey)
    const state = readWorkspaceCleanupPRBackfillState({
      store,
      runtime,
      repo,
      branch: summary.branch,
      prNumber: eligible.linkedPR
    })
    if (state.inFlight) {
      inFlightIds.push(summary.worktreeId)
      continue
    }
    const entry = prCache[key]
    if (isHostPRBackfillEntryFreshOrFinal(entry, eligible.linkedPR, state, args.now)) {
      continue
    }
    candidates.push({
      sortAt: hostPRBackfillSortAt(entry, eligible.linkedPR, state),
      target: { worktreeId: summary.worktreeId, repo }
    })
  }
  const selected = await takeBoundedUnblockedBackfillTargets(
    candidates,
    HOST_PR_BACKFILL_MAX_PER_RUN,
    args.signal
  )
  return [...inFlightIds, ...selected.map((entry) => entry.worktreeId)]
}
