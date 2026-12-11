import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatUncommittedSource } from '../../shared/inline-chat/inline-chat-types'
import { relocateAnchorByHashAndContext } from './inline-chat-anchor-fingerprint'
import { isGitCommitAncestor, readCommitMetadata } from './inline-chat-anchor-git-commands'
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
  getOrLoadLiveSourceLines,
  getOrLoadReflogTipsForBase,
  getOrLoadStagedRename,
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
  | { kind: 'reflog-branch-switch'; prevTips: string[] }
  | { kind: 'dormant' }

async function resolveLineageForBase(
  state: PromotionRunState,
  baseCommitSha: string | null
): Promise<LineageResolution> {
  if (baseCommitSha === null) {
    return { kind: 'same-branch', tipSha: state.headSha }
  }
  const sameBranch = await isGitCommitAncestor(
    state.context.repoIdentity.repoRoot,
    baseCommitSha,
    state.headSha,
    state.context.gitOptions
  )
  if (sameBranch) {
    return { kind: 'same-branch', tipSha: state.headSha }
  }
  const prevTips = await getOrLoadReflogTipsForBase(state, baseCommitSha)
  return prevTips.length > 0 ? { kind: 'reflog-branch-switch', prevTips } : { kind: 'dormant' }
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

async function scanReflogTipsForMatch(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  prevTips: readonly string[],
  index = 0
): Promise<CommitMatchOutcome | null> {
  if (index >= prevTips.length) {
    return null
  }
  const snapshot = await getOrLoadCommitChain(state, anchor.baseCommitSha, prevTips[index])
  const { candidates } = planAnchorCommitCandidates(anchor.anchorFilePath, snapshot)
  const match = await findEarliestCommitMatch(state, anchor, candidates)
  if (match) {
    return match
  }
  return scanReflogTipsForMatch(state, anchor, prevTips, index + 1)
}

async function matchAnchorInLivePath(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  filePath: string
): Promise<{ match: LiveMatchOutcome | null; anyReadable: boolean }> {
  const sourceOrder: readonly InlineChatUncommittedSource[] =
    anchor.uncommittedSource === 'index' ? ['index', 'working-tree'] : ['working-tree', 'index']

  const primary = await getOrLoadLiveSourceLines(state, sourceOrder[0], filePath)
  if (primary.lines) {
    const matched = relocateAnchorByHashAndContext(primary.lines, anchor, primary.windowHashCache)
    if (matched) {
      return { match: { filePath, range: matched, lines: primary.lines }, anyReadable: true }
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
      return { match: { filePath, range: matched, lines: secondary.lines }, anyReadable: true }
    }
  }
  return { match: null, anyReadable: primary.lines !== null || secondary.lines !== null }
}

async function findLiveWorktreeMatch(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  trackedPath: string
): Promise<LiveMatchOutcome | null> {
  const primary = await matchAnchorInLivePath(state, anchor, trackedPath)
  if (primary.match) {
    return primary.match
  }
  if (trackedPath !== anchor.anchorFilePath) {
    const original = await matchAnchorInLivePath(state, anchor, anchor.anchorFilePath)
    if (original.match) {
      return original.match
    }
  }
  if (!primary.anyReadable) {
    const stagedNewPath = await getOrLoadStagedRename(state, trackedPath)
    if (stagedNewPath && stagedNewPath !== trackedPath) {
      const renamed = await matchAnchorInLivePath(state, anchor, stagedNewPath)
      if (renamed.match) {
        return renamed.match
      }
    }
  }
  return null
}

async function buildPromoteAction(
  state: PromotionRunState,
  anchor: InlineChatAnchorRecord,
  match: CommitMatchOutcome
): Promise<AnchorPromotionAction> {
  const commitMeta = await readCommitMetadata(
    state.context.repoIdentity.repoRoot,
    match.commitSha,
    state.context.gitOptions
  )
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
    const reflogMatch = await scanReflogTipsForMatch(state, anchor, lineage.prevTips)
    // Branch-switch reflog miss MUST keep the anchor active rather than falsely orphaning it.
    return reflogMatch ? buildPromoteAction(state, anchor, reflogMatch) : { kind: 'keep-active' }
  }

  const snapshot = await getOrLoadCommitChain(state, anchor.baseCommitSha, lineage.tipSha)
  const { candidates, finalPath } = planAnchorCommitCandidates(anchor.anchorFilePath, snapshot)
  const commitMatch = await findEarliestCommitMatch(state, anchor, candidates)
  if (commitMatch) {
    return buildPromoteAction(state, anchor, commitMatch)
  }
  const liveMatch = await findLiveWorktreeMatch(state, anchor, finalPath)
  if (liveMatch) {
    return { kind: 'advance-base', anchor, newBaseCommitSha: state.headSha, match: liveMatch }
  }
  // Guard against committing on a sibling branch from the same base and then fast-forwarding HEAD.
  if (anchor.baseCommitSha !== null) {
    const prevTips = await getOrLoadReflogTipsForBase(state, anchor.baseCommitSha)
    const headAncestorFlags = await Promise.all(
      prevTips.map((sha) =>
        isGitCommitAncestor(
          state.context.repoIdentity.repoRoot,
          sha,
          state.headSha,
          state.context.gitOptions
        )
      )
    )
    const siblingTips = prevTips.filter((_, index) => !headAncestorFlags[index])
    const siblingMatch = await scanReflogTipsForMatch(state, anchor, siblingTips)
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
