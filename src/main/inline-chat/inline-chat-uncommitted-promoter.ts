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
  createPromotionRunState,
  getOrLoadCommitBlobLines,
  getOrLoadCommitChain,
  getOrLoadCommitMetadata,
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
): Promise<CommitMatchOutcome | null> {
  if (index >= tips.length) {
    return null
  }
  const snapshot = await getOrLoadCommitChain(state, anchor.baseCommitSha, tips[index])
  const { candidates } = planAnchorCommitCandidates(anchor.anchorFilePath, snapshot)
  const match = await findEarliestCommitMatch(state, anchor, candidates)
  if (match) {
    return match
  }
  return scanTipsForCommitMatch(state, anchor, tips, index + 1)
}

async function matchAnchorInLivePath(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  filePath: string
): Promise<LiveMatchOutcome | null> {
  const sourceOrder: readonly InlineChatUncommittedSource[] =
    anchor.uncommittedSource === 'index' ? ['index', 'working-tree'] : ['working-tree', 'index']

  const primary = await getOrLoadLiveSourceLines(state, sourceOrder[0], filePath)
  if (primary.lines) {
    const matched = relocateAnchorByHashAndContext(primary.lines, anchor, primary.windowHashCache)
    if (matched) {
      return { filePath, range: matched, lines: primary.lines }
    }
  }
  const secondary = await getOrLoadLiveSourceLines(state, sourceOrder[1], filePath)
  if (secondary.lines) {
    const matched = relocateAnchorByHashAndContext(
      secondary.lines,
      anchor,
      secondary.windowHashCache
    )
    if (matched) {
      return { filePath, range: matched, lines: secondary.lines }
    }
  }
  return null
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
  const match = await matchAnchorInLivePath(state, anchor, paths[index])
  if (match) {
    return match
  }
  return matchAnchorInLivePaths(state, anchor, paths, index + 1)
}

async function findLiveWorktreeMatch(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  fallbackPaths: readonly string[]
): Promise<LiveMatchOutcome | null> {
  const direct = await matchAnchorInLivePaths(state, anchor, fallbackPaths)
  if (direct) {
    return direct
  }
  const stagedTargets = await getOrLoadStagedRenamesForPaths(state, fallbackPaths)
  return stagedTargets.length > 0 ? matchAnchorInLivePaths(state, anchor, stagedTargets) : null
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
    return { kind: 'keep-active' }
  }
  if (lineage.kind === 'reflog-branch-switch') {
    const reflogMatch = await scanTipsForCommitMatch(state, anchor, [lineage.prevTip])
    // Branch-switch reflog miss MUST keep the anchor active rather than falsely orphaning it.
    return reflogMatch ? buildPromoteAction(state, anchor, reflogMatch) : { kind: 'keep-active' }
  }

  const snapshot = await getOrLoadCommitChain(state, anchor.baseCommitSha, lineage.tipSha)
  const { candidates, fallbackPaths } = planAnchorCommitCandidates(anchor.anchorFilePath, snapshot)
  const commitMatch = await findEarliestCommitMatch(state, anchor, candidates)
  if (commitMatch) {
    return buildPromoteAction(state, anchor, commitMatch)
  }
  const liveMatch = await findLiveWorktreeMatch(state, anchor, fallbackPaths)
  if (liveMatch) {
    return { kind: 'advance-base', anchor, newBaseCommitSha: state.headSha, match: liveMatch }
  }
  if (anchor.baseCommitSha !== null) {
    const siblingTips = await getOrLoadReachableSiblingTipsForBase(state, anchor.baseCommitSha)
    const siblingMatch =
      siblingTips.length > 0 ? await scanTipsForCommitMatch(state, anchor, siblingTips) : null
    if (siblingMatch) {
      return buildPromoteAction(state, anchor, siblingMatch)
    }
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
    const distinctBases = [...new Set(eligible.map((anchor) => anchor.baseCommitSha))]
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
      eligible.map((anchor) =>
        evaluateUncommittedAnchor(
          state,
          anchor,
          lineageByBase.get(anchor.baseCommitSha) ?? { kind: 'dormant' }
        )
      )
    )
    for (const action of actions) {
      applyUncommittedPromotionAction(context, options, action)
    }
  }
}

export const promoteUncommittedInlineChatAnchors: InlineChatPromoteUncommittedHook =
  createUncommittedInlineChatPromoter()
