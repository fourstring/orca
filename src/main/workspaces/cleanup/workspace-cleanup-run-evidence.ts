import type { RuntimeStore } from '../../runtime/construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import {
  assignWorkspaceCleanupCandidatesToTargets,
  workspaceCleanupCheckoutAliasKey
} from './workspace-cleanup-checkout-identity'
import {
  buildFolderMembership,
  folderGroupByKey,
  folderGroupOf,
  summaryIdentity,
  type FolderMembershipIndex
} from './workspace-cleanup-folder-membership'
import {
  pairedFolderChildrenOnce,
  type PairedFolderChildren
} from './workspace-cleanup-paired-folder-children'
import { scanWorkspaceCleanup } from '../../ipc/workspace-cleanup/workspace-cleanup-scan'
import { backfillWorkspaceCleanupPRCache } from '../../ipc/workspace-cleanup/workspace-cleanup-pr-backfill'
import type { Repo } from '../../../shared/repository/repo-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId
} from '../../../shared/execution-host/execution-host'
import {
  WORKSPACE_CLEANUP_TARGET_BATCH_LIMIT,
  type WorkspaceCleanupCandidate
} from '../../../shared/workspace-cleanup/workspace-cleanup'
import type {
  ResolvedWorkspaceCleanupPolicy,
  WorkspaceCleanupRules
} from '../../../shared/workspace-cleanup/workspace-cleanup-policy'
import type { WorkspaceCleanupEvaluationInput } from '../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import type { WorkspaceCleanupWorkspaceRef } from '../../../shared/workspace-cleanup/workspace-cleanup-run'
import { shortWorkspaceCleanupBranchName } from '../../../shared/workspace-cleanup/workspace-cleanup-candidate-fields'
import type { WorkspaceCleanupPaneAgentStates } from './workspace-cleanup-terminal-activity'
import {
  applyBotWorkspaceEvidence,
  collectBotCleanupPostGitContext,
  collectBotCleanupPreGitContext,
  findBotBackfillTargetIds,
  resolveWorkspaceCleanupPolicyScope
} from './workspace-cleanup-bot-evidence-collection'
import {
  createPassBotAutomationIndex,
  type BotAutomationIndex
} from './workspace-cleanup-bot-automation-index'
import type { WorkspaceCleanupGitEvidencePass } from '../../ipc/workspace-cleanup/workspace-cleanup-git-evidence-reuse'
import {
  cleanupInputWithoutGit,
  dirtyEditorWorktreeIds,
  isOwnedCleanupSummary,
  listWorkspaceCleanupOwnedRepos,
  needsCleanupGitEvidence,
  withCleanupHostBlockers
} from './workspace-cleanup-host-evidence'

export { listWorkspaceCleanupOwnedRepos } from './workspace-cleanup-host-evidence'

const WORKTREE_PS_LIMIT = 100_000
const LIVE_AGENT_STATES = new Set(['working', 'blocked', 'waiting'])

export type WorkspaceCleanupWorkspace = {
  ref: WorkspaceCleanupWorkspaceRef
  repo: Repo
  policy: ResolvedWorkspaceCleanupPolicy
  input: WorkspaceCleanupEvaluationInput
  paneAgentStates: WorkspaceCleanupPaneAgentStates
  removing: boolean
  /** Its host identity; every workspace here is this host's. */
  identity: string
  /** The host identities of the worktrees its folder workspace lists, on any host. */
  folderSiblings: readonly string[]
  /** Local folder key (`folder:<id>`) when this workspace belongs to a folder on this host. */
  localFolderKey: string | null
  findPairedHeldFolders: FolderMembershipIndex['findPairedHeldFolders']
  readPairedFolderChildren: () => Promise<PairedFolderChildren>
}

async function scanTargets(
  store: RuntimeStore,
  runtime: OrcaRuntimeService,
  worktreeIds: string[],
  signal: AbortSignal | undefined,
  readAutomationIndex: () => BotAutomationIndex,
  gitEvidenceReuse: WorkspaceCleanupGitEvidencePass | undefined
): Promise<Map<string, WorkspaceCleanupCandidate>> {
  const localById = new Map<string, WorkspaceCleanupCandidate>()
  const duplicateInBatch = new Set<string>()
  for (let start = 0; start < worktreeIds.length; start += WORKSPACE_CLEANUP_TARGET_BATCH_LIMIT) {
    const batch = worktreeIds.slice(start, start + WORKSPACE_CLEANUP_TARGET_BATCH_LIMIT)
    const result = await scanWorkspaceCleanup(
      store,
      { worktreeIds: batch, refreshActivity: true },
      {
        signal,
        getOrchestrationDb: () => runtime.getExistingOrchestrationDb(),
        findAutomationRun: (runId) => readAutomationIndex().getRun(runId),
        gitEvidenceReuse
      }
    )
    const seenInBatch = new Set<string>()
    for (const candidate of result.candidates) {
      if (normalizeExecutionHostId(candidate.executionHostId) !== LOCAL_EXECUTION_HOST_ID) {
        continue
      }
      if (seenInBatch.has(candidate.worktreeId)) {
        duplicateInBatch.add(candidate.worktreeId)
      } else {
        seenInBatch.add(candidate.worktreeId)
        if (!localById.has(candidate.worktreeId)) {
          localById.set(candidate.worktreeId, candidate)
        }
      }
    }
  }
  const uniqueCandidates = [...localById.entries()]
    .filter(([id]) => !duplicateInBatch.has(id))
    .map(([id, value]) => ({ id, value }))
  return assignWorkspaceCleanupCandidatesToTargets(uniqueCandidates, new Set(worktreeIds), {
    hostId: LOCAL_EXECUTION_HOST_ID
  })
}

/** Every workspace this process owns, with the evidence the evaluator reads; one id narrows it for a
 * re-check, to that workspace and its folder siblings as listed now when `withFolderSiblings` is set. */
export async function collectWorkspaceCleanupWorkspaces(args: {
  store: RuntimeStore
  runtime: OrcaRuntimeService
  globalRules: WorkspaceCleanupRules
  now: number
  /** Wall-clock reader evaluated after Git/bot-item reads so closed-review TTL checks use decision time. */
  reviewNow?: () => number
  worktreeId?: string
  withFolderSiblings?: boolean
  /** Narrows a full listing to every owned member of one local folder for a group recheck. */
  folderKey?: string
  /** The scan's read of paired servers, or a fresh reader for pre-removal rechecks. */
  readPairedFolderChildren?: () => Promise<PairedFolderChildren>
  /** Pass-scoped automation index reader reused across initial scan, backfill refresh, and rechecks. */
  readAutomationIndex?: () => BotAutomationIndex
  /** Background runner pass only; removal rechecks never pass it, so they always read fresh. */
  gitEvidenceReuse?: WorkspaceCleanupGitEvidencePass
  signal?: AbortSignal
}): Promise<WorkspaceCleanupWorkspace[]> {
  const { store, runtime, globalRules, now, worktreeId, folderKey, signal } = args
  const localAutomationIndex = args.readAutomationIndex
    ? null
    : createPassBotAutomationIndex(store, runtime)
  const readAutomationIndex = args.readAutomationIndex ?? localAutomationIndex!.read
  try {
    const repos = listWorkspaceCleanupOwnedRepos(store)
    // A targeted re-check projects only its worktree; a folder re-check projects once for the group.
    const needsFullListing = Boolean(args.withFolderSiblings || folderKey)
    const scopedWorktreeId = needsFullListing ? undefined : worktreeId
    const { policies, anyRuleEnabled, anyGeneralRuleEnabled } = resolveWorkspaceCleanupPolicyScope({
      repos,
      globalRules,
      scopedWorktreeId
    })
    // When general rules are on, backfill before getWorktreePs so active/live blockers reflect post-backfill state.
    if (anyGeneralRuleEnabled) {
      await backfillWorkspaceCleanupPRCache({
        store,
        runtime,
        worktreeId: scopedWorktreeId,
        signal
      })
    }
    const readPairedFolderChildren =
      args.readPairedFolderChildren ?? pairedFolderChildrenOnce(runtime)
    const loadSummaries = async () => {
      const ps = await runtime.getWorktreePs(WORKTREE_PS_LIMIT, true, false, scopedWorktreeId)
      if (ps.truncated) {
        throw new Error('Could not list every workspace on this host.')
      }
      const membership = buildFolderMembership(store, ps.worktrees)
      const owned = ps.worktrees.filter((summary) => isOwnedCleanupSummary(summary, repos))
      const summaries =
        folderKey !== undefined
          ? folderGroupByKey(owned, folderKey, membership.localFolderKeyOf)
          : args.withFolderSiblings && worktreeId !== undefined
            ? folderGroupOf(owned, worktreeId, membership.siblingsOf)
            : owned
      return { membership, summaries }
    }
    let { membership, summaries } = await loadSummaries()
    let preGit = await collectBotCleanupPreGitContext({
      store,
      runtime,
      summaries,
      anyRuleEnabled,
      readAutomationIndex
    })

    // Bot-only fast path: backfill PR cache ONLY for candidate bot worktrees, leaving human-only hosts untouched.
    if (!anyGeneralRuleEnabled && anyRuleEnabled && preGit.potentialBotIds.size > 0) {
      const backfillIds = findBotBackfillTargetIds({
        summaries,
        policies,
        potentialBotIds: preGit.potentialBotIds
      })
      if (backfillIds.length > 0) {
        await backfillWorkspaceCleanupPRCache({ store, runtime, worktreeIds: backfillIds, signal })
        ;({ membership, summaries } = await loadSummaries())
        // Refresh orchestration snapshot and read current automation index so work started during PR backfill is never missed.
        preGit = await collectBotCleanupPreGitContext({
          store,
          runtime,
          summaries,
          anyRuleEnabled,
          readAutomationIndex
        })
      }
    }

    const gitTargets = summaries
      .filter((summary) =>
        needsCleanupGitEvidence(
          summary,
          policies.get(summary.repoId)!.rules,
          now,
          preGit.potentialBotIds.has(summary.worktreeId)
        )
      )
      .map((summary) => summary.worktreeId)
    const gitTargetCounts = new Map<string, number>()
    for (const id of gitTargets) {
      gitTargetCounts.set(id, (gitTargetCounts.get(id) ?? 0) + 1)
    }
    const candidatesByTargetId = await scanTargets(
      store,
      runtime,
      gitTargets,
      signal,
      readAutomationIndex,
      args.gitEvidenceReuse
    )
    const botCtx = await collectBotCleanupPostGitContext({
      store,
      runtime,
      repos,
      summaries,
      anyGeneralRuleEnabled,
      preGit
    })

    const dirtyEditors = dirtyEditorWorktreeIds(store, runtime)
    const reviewAt = args.reviewNow ? args.reviewNow() : now
    return summaries.map((summary) => {
      const repo = repos.get(summary.repoId)!
      const targetCount = gitTargetCounts.get(summary.worktreeId) ?? 0
      const requestedGit = targetCount > 0
      // Consume each scanned candidate at most once and never attach evidence to excluded (e.g. pinned/main) or duplicate summaries.
      let candidate: WorkspaceCleanupCandidate | undefined
      if (targetCount === 1) {
        candidate = candidatesByTargetId.get(summary.worktreeId)
        if (candidate !== undefined) {
          candidatesByTargetId.delete(summary.worktreeId)
        }
      }
      const agentLive = summary.agents.some((agent) => LIVE_AGENT_STATES.has(agent.state))
      const paneAgentStates = new Map(summary.agents.map((agent) => [agent.paneKey, agent.state]))
      // A target Git no longer lists (or that matches ambiguously/duplicately) carries no evidence, so it is held.
      const withoutGit = cleanupInputWithoutGit(summary)
      const baseInput: WorkspaceCleanupEvaluationInput = candidate
        ? candidate
        : requestedGit
          ? {
              ...withoutGit,
              blockers: withoutGit.blockers.includes('git-status-error')
                ? withoutGit.blockers
                : [...withoutGit.blockers, 'git-status-error']
            }
          : withoutGit
      const hostInput = withCleanupHostBlockers(
        baseInput,
        summary,
        agentLive,
        dirtyEditors.has(
          workspaceCleanupCheckoutAliasKey(summary.worktreeId, { hostId: LOCAL_EXECUTION_HOST_ID })
        )
      )
      const folderSiblings = membership.siblingsOf(summary)
      const localFolderKey = membership.localFolderKeyOf(summary)
      const input = applyBotWorkspaceEvidence({
        summary,
        repo,
        store,
        runtime,
        now: reviewAt,
        hostInput,
        botCtx,
        isSharedFolderMember: localFolderKey !== null || folderSiblings.length > 0
      })
      return {
        ref: {
          worktreeId: summary.worktreeId,
          ...(candidate?.executionHostId ? { executionHostId: candidate.executionHostId } : {}),
          repoId: repo.id,
          repoName: repo.displayName,
          displayName: summary.displayName,
          branch: shortWorkspaceCleanupBranchName(summary.branch),
          path: summary.path
        },
        repo,
        policy: policies.get(summary.repoId)!,
        input,
        paneAgentStates,
        removing: summary.removing === true,
        identity: summaryIdentity(summary),
        folderSiblings,
        localFolderKey,
        findPairedHeldFolders: membership.findPairedHeldFolders,
        readPairedFolderChildren
      }
    })
  } finally {
    localAutomationIndex?.dispose()
  }
}
