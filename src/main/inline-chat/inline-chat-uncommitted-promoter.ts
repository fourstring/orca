import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatUncommittedSource } from '../../shared/inline-chat/inline-chat-types'
import { relocateAnchorByHashAndContext } from './inline-chat-anchor-fingerprint'
import type {
  InlineChatPromoteUncommittedContext,
  InlineChatPromoteUncommittedHook
} from './inline-chat-anchor-resolver-hooks'
import type { InlineChatAnchorRecord } from './inline-chat-database-types'
import {
  DEFAULT_MAX_PROMOTION_COMMIT_SCAN,
  DEFAULT_MAX_PROMOTION_REFLOG_ENTRIES
} from './inline-chat-uncommitted-git-history'
import {
  planAnchorCommitCandidates,
  type PlannedAnchorCommitCandidate
} from './inline-chat-uncommitted-history-parser'
import {
  clearUncommittedPromoterKeepActiveCache,
  filterUncachedPromoterAnchors,
  recordCacheableKeepActiveActions,
  shouldUsePromoterKeepActiveCache
} from './inline-chat-uncommitted-keep-active-cache'
import {
  createPromotionRunState,
  getOrLoadCommitBlobLines,
  getOrLoadCommitChain,
  getOrLoadCommitMetadata,
  getOrLoadHasInProgressGitOperation,
  getOrLoadIsCommitAncestor,
  getOrLoadIsCommitReachableFromLocalBranch,
  getOrLoadLiveSourceLines,
  getOrLoadReachableSiblingTipsForBase,
  getOrLoadReflogTipsForBase,
  getOrLoadStagedRenamesForPaths,
  type PromotionRunState
} from './inline-chat-uncommitted-promoter-cache'
import {
  applyUncommittedPromotionAction,
  type AnchorPromotionAction,
  type CommitMatchOutcome,
  type CreateUncommittedPromoterOptions,
  type InlineChatAnchorBaseAdvancedEvent,
  type InlineChatAnchorOrphanedEvent,
  type InlineChatAnchorPromotedEvent,
  type InlineChatUncommittedMutationEvent,
  type LiveMatchOutcome
} from './inline-chat-uncommitted-promoter-mutations'

export { clearUncommittedPromoterKeepActiveCache }
export type {
  CreateUncommittedPromoterOptions,
  InlineChatAnchorBaseAdvancedEvent,
  InlineChatAnchorOrphanedEvent,
  InlineChatAnchorPromotedEvent,
  InlineChatUncommittedMutationEvent
}

type LineageResolution =
  | { kind: 'same-branch'; tipSha: string }
  | { kind: 'reflog-branch-switch'; prevTip: string }
  | { kind: 'dormant' }

async function resolveLineageForBase(
  state: PromotionRunState,
  baseCommitSha: string | null
): Promise<LineageResolution> {
  if (baseCommitSha === null) {
    return { kind: 'same-branch', tipSha: state.headSha }
  }
  const sameBranch = await getOrLoadIsCommitAncestor(state, baseCommitSha, state.headSha)
  if (sameBranch) {
    return { kind: 'same-branch', tipSha: state.headSha }
  }
  const prevTips = await getOrLoadReflogTipsForBase(state, baseCommitSha)
  if (prevTips.length === 0) {
    return { kind: 'dormant' }
  }
  // Spec §4.7: inspect ONLY the single most recent reflog entry descended from baseCommitSha,
  // and refuse dangling pre-amend / reset --hard tips unreachable from any local branch ref.
  const latestTip = prevTips[0]
  const reachable = await getOrLoadIsCommitReachableFromLocalBranch(state, latestTip)
  return reachable ? { kind: 'reflog-branch-switch', prevTip: latestTip } : { kind: 'dormant' }
}

/** Inspect candidate commits strictly oldest-to-newest and short-circuit on the earliest strong match. */
async function findEarliestCommitMatch(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  candidates: readonly PlannedAnchorCommitCandidate[],
  index = 0
): Promise<CommitMatchOutcome | null> {
  if (index >= candidates.length) {
    return null
  }
  const candidate = candidates[index]
  const parsed = await getOrLoadCommitBlobLines(state, candidate.commitSha, candidate.filePath)
  if (parsed.lines) {
    const matched = relocateAnchorByHashAndContext(parsed.lines, anchor, parsed.windowHashCache)
    if (matched) {
      return {
        commitSha: candidate.commitSha,
        filePath: candidate.filePath,
        range: matched,
        lines: parsed.lines
      }
    }
  }
  return findEarliestCommitMatch(state, anchor, candidates, index + 1)
}

async function scanTipsForCommitMatch(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  tips: readonly string[],
  index = 0
): Promise<{ match: CommitMatchOutcome | null; degraded: boolean }> {
  if (index >= tips.length) {
    return { match: null, degraded: false }
  }
  const snapshot = await getOrLoadCommitChain(state, anchor.baseCommitSha, tips[index])
  const plan = planAnchorCommitCandidates(anchor.anchorFilePath, snapshot)
  const match = await findEarliestCommitMatch(state, anchor, plan.candidates)
  if (match) {
    return { match, degraded: false }
  }
  const rest = await scanTipsForCommitMatch(state, anchor, tips, index + 1)
  return { match: rest.match, degraded: plan.degraded || rest.degraded }
}

async function matchAnchorInLiveSource(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  source: InlineChatUncommittedSource,
  filePath: string
): Promise<LiveMatchOutcome | null> {
  const parsed = await getOrLoadLiveSourceLines(state, source, filePath)
  const matched = parsed.lines
    ? relocateAnchorByHashAndContext(parsed.lines, anchor, parsed.windowHashCache)
    : null
  return matched && parsed.lines ? { filePath, range: matched, lines: parsed.lines } : null
}

async function matchAnchorInLivePaths(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  paths: readonly string[],
  index = 0
): Promise<LiveMatchOutcome | null> {
  if (index >= paths.length) {
    return null
  }
  const filePath = paths[index]
  const primary: InlineChatUncommittedSource =
    anchor.uncommittedSource === 'index' ? 'index' : 'working-tree'
  const secondary: InlineChatUncommittedSource = primary === 'index' ? 'working-tree' : 'index'
  const match =
    (await matchAnchorInLiveSource(state, anchor, primary, filePath)) ??
    (await matchAnchorInLiveSource(state, anchor, secondary, filePath))
  return match ?? matchAnchorInLivePaths(state, anchor, paths, index + 1)
}

async function findLiveWorktreeMatch(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  fallbackPaths: readonly string[]
): Promise<{ match: LiveMatchOutcome | null; degraded: boolean }> {
  const direct = await matchAnchorInLivePaths(state, anchor, fallbackPaths)
  if (direct) {
    return { match: direct, degraded: false }
  }
  const { targets, degraded } = await getOrLoadStagedRenamesForPaths(state, fallbackPaths)
  if (targets.length === 0) {
    return { match: null, degraded }
  }
  const renamed = await matchAnchorInLivePaths(state, anchor, targets)
  return { match: renamed, degraded: renamed ? false : degraded }
}

async function buildPromoteAction(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  match: CommitMatchOutcome
): Promise<AnchorPromotionAction> {
  const commitMeta = await getOrLoadCommitMetadata(state, match.commitSha)
  return { kind: 'promote', anchor, match, commitMeta }
}

async function evaluateUncommittedAnchor(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  lineage: LineageResolution
): Promise<AnchorPromotionAction> {
  if (lineage.kind === 'dormant') {
    return { kind: 'keep-active', anchor, cacheable: true }
  }
  if (lineage.kind === 'reflog-branch-switch') {
    const reflogResult = await scanTipsForCommitMatch(state, anchor, [lineage.prevTip])
    // Branch-switch reflog miss MUST keep the anchor active rather than falsely orphaning it.
    return reflogResult.match
      ? buildPromoteAction(state, anchor, reflogResult.match)
      : { kind: 'keep-active', anchor, cacheable: !reflogResult.degraded }
  }

  const snapshot = await getOrLoadCommitChain(state, anchor.baseCommitSha, lineage.tipSha)
  const plan = planAnchorCommitCandidates(anchor.anchorFilePath, snapshot)
  const commitMatch = await findEarliestCommitMatch(state, anchor, plan.candidates)
  if (commitMatch) {
    return buildPromoteAction(state, anchor, commitMatch)
  }
  const liveResult = await findLiveWorktreeMatch(state, anchor, plan.fallbackPaths)
  if (liveResult.match) {
    return {
      kind: 'advance-base',
      anchor,
      newBaseCommitSha: state.headSha,
      match: liveResult.match
    }
  }
  let siblingDegraded = false
  if (anchor.baseCommitSha !== null) {
    const siblingTips = await getOrLoadReachableSiblingTipsForBase(state, anchor.baseCommitSha)
    if (siblingTips.length > 0) {
      const siblingResult = await scanTipsForCommitMatch(state, anchor, siblingTips)
      if (siblingResult.match) {
        return buildPromoteAction(state, anchor, siblingResult.match)
      }
      siblingDegraded = siblingResult.degraded
    }
  }
  const degraded = plan.degraded || liveResult.degraded || siblingDegraded
  // Unsaved editor buffers / stashed edits over unrelated commits, degraded Git reads, or in-progress
  // merge/rebase/cherry-pick/revert operations MUST keep the anchor active rather than orphaning it.
  if (degraded) {
    return { kind: 'keep-active', anchor, cacheable: false }
  }
  if (!plan.anyTrackedPathTouched) {
    return { kind: 'keep-active', anchor, cacheable: true }
  }
  if (await getOrLoadHasInProgressGitOperation(state)) {
    return { kind: 'keep-active', anchor, cacheable: false }
  }
  return { kind: 'orphan', anchor }
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value >= 1 ? value : fallback
}

/** Create a Spec §4.7 uncommitted anchor auto-promoter hook with optional mutation callbacks. */
export function createUncommittedInlineChatPromoter(
  options: CreateUncommittedPromoterOptions = {}
): InlineChatPromoteUncommittedHook {
  const maxCommitScan = clampPositiveInt(options.maxCommitScan, DEFAULT_MAX_PROMOTION_COMMIT_SCAN)
  const maxReflogEntries = clampPositiveInt(
    options.maxReflogEntries,
    DEFAULT_MAX_PROMOTION_REFLOG_ENTRIES
  )

  return async (context: InlineChatPromoteUncommittedContext): Promise<void> => {
    if (
      !context.db.isOpen() ||
      context.db.readOnly ||
      context.activeUncommittedAnchors.length === 0 ||
      !context.headSha ||
      !isValidGitCommitSha(context.headSha)
    ) {
      return
    }
    const headSha = context.headSha
    const eligible = context.activeUncommittedAnchors.filter(
      (anchor) =>
        anchor.anchorKind === 'uncommitted' &&
        anchor.uncommittedState === 'active' &&
        anchor.ownerWorktreeKey === context.currentWorktreeKey &&
        anchor.repoCommonDirKey === context.repoIdentity.repoCommonDirKey &&
        anchor.baseCommitSha !== headSha &&
        (anchor.baseCommitSha === null || isValidGitCommitSha(anchor.baseCommitSha))
    )
    if (eligible.length === 0) {
      return
    }

    const state = createPromotionRunState(context, headSha, maxCommitScan, maxReflogEntries)
    const useKeepActiveCache = shouldUsePromoterKeepActiveCache(context.gitOptions)
    const toEvaluate = await filterUncachedPromoterAnchors(state, eligible, useKeepActiveCache)
    if (toEvaluate.length === 0) {
      return
    }

    const distinctBases = [...new Set(toEvaluate.map((anchor) => anchor.baseCommitSha))]
    const resolvedLineages = await Promise.all(
      distinctBases.map(async (baseSha) => ({
        baseSha,
        lineage: await resolveLineageForBase(state, baseSha)
      }))
    )
    const lineageByBase = new Map<string | null, LineageResolution>(
      resolvedLineages.map((entry) => [entry.baseSha, entry.lineage])
    )

    const actions = await Promise.all(
      toEvaluate.map((anchor) =>
        evaluateUncommittedAnchor(
          state,
          anchor,
          lineageByBase.get(anchor.baseCommitSha) ?? { kind: 'dormant' }
        )
      )
    )
    await recordCacheableKeepActiveActions(state, actions, useKeepActiveCache)
    for (const action of actions) {
      await applyUncommittedPromotionAction(context, options, action)
    }
  }
}

export const promoteUncommittedInlineChatAnchors: InlineChatPromoteUncommittedHook =
  createUncommittedInlineChatPromoter()
