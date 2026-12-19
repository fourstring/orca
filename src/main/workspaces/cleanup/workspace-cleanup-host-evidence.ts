// Host-level workspace filtering, Git-scan gating, and local editor/activity blockers for cleanup.
import type { RuntimeStore } from '../../runtime/construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import {
  assignWorkspaceCleanupCandidatesToTargets,
  workspaceCleanupCheckoutAliasKey
} from './workspace-cleanup-checkout-identity'
import { summaryHostId } from './workspace-cleanup-folder-membership'
import { listClientUnsavedEditorWorktreeIds } from './workspace-cleanup-client-unsaved-editors'
import type { Repo } from '../../../shared/repository/repo-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  normalizeExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type { RuntimeWorktreePsSummary } from '../../../shared/worktree/catalog/runtime-worktree-contracts'
import type { AgentStatusState } from '../../../shared/agent-status/contracts/agent-status-types'
import {
  getPersistedWorkspaceCleanupActivityAt,
  WORKSPACE_CLEANUP_TARGET_BATCH_LIMIT,
  type WorkspaceCleanupBlocker,
  type WorkspaceCleanupCandidate
} from '../../../shared/workspace-cleanup/workspace-cleanup'
import type {
  ResolvedWorkspaceCleanupPolicy,
  WorkspaceCleanupRules
} from '../../../shared/workspace-cleanup/workspace-cleanup-policy'
import {
  evaluateWorkspaceCleanup,
  type WorkspaceCleanupEvaluation,
  type WorkspaceCleanupEvaluationInput
} from '../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import { scanWorkspaceCleanup } from '../../ipc/workspace-cleanup/workspace-cleanup-scan'
import type { WorkspaceCleanupGitEvidencePass } from '../../ipc/workspace-cleanup/workspace-cleanup-git-evidence-reuse'
import type { BotAutomationIndex } from './workspace-cleanup-bot-automation-index'

export { findBotCleanupPRBackfillIds } from './workspace-cleanup-bot-pr-backfill'
export { listWorkspaceCleanupOwnedRepos } from './workspace-cleanup-rules-state'

const DAY_MS = 24 * 60 * 60 * 1000

export function isOwnedCleanupSummary(
  summary: RuntimeWorktreePsSummary,
  repos: Map<string, Repo>
): boolean {
  return (
    repos.has(summary.repoId) &&
    summaryHostId(summary) === LOCAL_EXECUTION_HOST_ID &&
    summary.workspaceKind !== 'folder-workspace'
  )
}

/** Reads complete owned worktree ID multiplicity from an unfiltered listing to prove alias uniqueness on narrowed rechecks. */
export async function readCompleteOwnedCleanupSummaryIdCounts(
  runtime: OrcaRuntimeService,
  repos: Map<string, Repo>,
  limit: number,
  requiredIds: ReadonlySet<string>
): Promise<Map<string, number> | null> {
  try {
    const fullPs = await runtime.getWorktreePs(limit, true, false)
    if (fullPs.truncated) {
      return null
    }
    const counts = new Map<string, number>()
    for (const summary of fullPs.worktrees) {
      if (isOwnedCleanupSummary(summary, repos)) {
        counts.set(summary.worktreeId, (counts.get(summary.worktreeId) ?? 0) + 1)
      }
    }
    for (const id of requiredIds) {
      if (!counts.has(id)) {
        return null
      }
    }
    return counts
  } catch {
    return null
  }
}

/** Scans Git candidates in bounded batches and assigns each candidate 1-to-1 with complete alias-uniqueness proof on narrowed rechecks. */
export async function scanWorkspaceCleanupTargets(args: {
  store: RuntimeStore
  runtime: OrcaRuntimeService
  repos: Map<string, Repo>
  worktreeIds: string[]
  summaryIdCounts: Map<string, number>
  isNarrowedListing: boolean
  worktreePsLimit: number
  signal: AbortSignal | undefined
  readAutomationIndex: () => BotAutomationIndex
  gitEvidenceReuse: WorkspaceCleanupGitEvidencePass | undefined
}): Promise<{
  candidatesByTargetId: Map<string, WorkspaceCleanupCandidate>
  summaryIdCounts: Map<string, number>
}> {
  const { store, runtime, repos, worktreeIds, summaryIdCounts, isNarrowedListing } = args
  if (worktreeIds.length === 0) {
    return { candidatesByTargetId: new Map(), summaryIdCounts }
  }
  const localById = new Map<string, WorkspaceCleanupCandidate>()
  const duplicateInBatch = new Set<string>()
  for (let start = 0; start < worktreeIds.length; start += WORKSPACE_CLEANUP_TARGET_BATCH_LIMIT) {
    const batch = worktreeIds.slice(start, start + WORKSPACE_CLEANUP_TARGET_BATCH_LIMIT)
    const result = await scanWorkspaceCleanup(
      store,
      { worktreeIds: batch, refreshActivity: true },
      {
        signal: args.signal,
        getOrchestrationDb: () => runtime.getExistingOrchestrationDb(),
        findAutomationRun: (runId) => {
          const runRead = args.readAutomationIndex().readRun(runId)
          return runRead.status === 'ok' ? runRead.run : undefined
        },
        gitEvidenceReuse: args.gitEvidenceReuse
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
  let effectiveCounts = summaryIdCounts
  let allowAliasFallback = true
  const needsAliasFallback =
    isNarrowedListing &&
    uniqueCandidates.length > 0 &&
    worktreeIds.some((id) => !localById.has(id) || duplicateInBatch.has(id))
  if (needsAliasFallback) {
    const completeCounts = await readCompleteOwnedCleanupSummaryIdCounts(
      runtime,
      repos,
      args.worktreePsLimit,
      new Set(summaryIdCounts.keys())
    )
    if (completeCounts) {
      effectiveCounts = completeCounts
    } else {
      allowAliasFallback = false
    }
  }
  if (!allowAliasFallback) {
    const exactOnly = new Map<string, WorkspaceCleanupCandidate>()
    for (const entry of uniqueCandidates) {
      if (effectiveCounts.has(entry.id)) {
        exactOnly.set(entry.id, entry.value)
      }
    }
    return { candidatesByTargetId: exactOnly, summaryIdCounts: effectiveCounts }
  }
  return {
    candidatesByTargetId: assignWorkspaceCleanupCandidatesToTargets(
      uniqueCandidates,
      new Set(effectiveCounts.keys()),
      { hostId: LOCAL_EXECUTION_HOST_ID }
    ),
    summaryIdCounts: effectiveCounts
  }
}

function summaryActivityAt(summary: RuntimeWorktreePsSummary): number {
  return getPersistedWorkspaceCleanupActivityAt({
    lastActivityAt: summary.lastActivityAt ?? 0,
    createdAt: summary.createdAt
  })
}

/** Git evidence costs a status and merge proof per checkout; skip it where no enabled rule can fire. */
export function needsCleanupGitEvidence(
  summary: RuntimeWorktreePsSummary,
  rules: WorkspaceCleanupRules,
  now: number,
  potentialBot: boolean
): boolean {
  if (summary.isMainWorktree || summary.isPinned) {
    return false
  }
  // These reasons come only from the scan's Git and run/worker evidence.
  if (
    rules.merged.enabled ||
    rules.unchanged.enabled ||
    rules.automationRuns.enabled ||
    rules.orchestrationWorkers.enabled ||
    (rules.botWorkspaces.enabled && potentialBot)
  ) {
    return true
  }
  // Filesystem activity can only make a workspace newer, so the persisted stamp bounds the inactive rule.
  return (
    rules.inactive.enabled && now - summaryActivityAt(summary) >= rules.inactive.afterDays * DAY_MS
  )
}

export function cleanupInputWithoutGit(
  summary: RuntimeWorktreePsSummary,
  missingGit = false
): WorkspaceCleanupEvaluationInput {
  const blockers: WorkspaceCleanupBlocker[] = []
  if (summary.isMainWorktree) {
    blockers.push('main-worktree')
  }
  if (summary.isPinned) {
    blockers.push('pinned')
  }
  if (missingGit) {
    blockers.push('git-status-error')
  }
  return {
    reasons: [],
    blockers,
    lastActivityAt: summaryActivityAt(summary),
    git: { clean: null, upstreamAhead: null, upstreamBehind: null, checkedAt: null }
  }
}

/** Every connected window, this host's own included, reports its unsaved buffers; the session adds drafts no window holds open. Keyed by safe local checkout identity so path spellings match without POSIX NFC collisions. */
export function dirtyEditorWorktreeIds(
  store: RuntimeStore,
  runtime: OrcaRuntimeService
): Set<string> {
  const localKey = (id: string) =>
    workspaceCleanupCheckoutAliasKey(id, { hostId: LOCAL_EXECUTION_HOST_ID })
  const session = store.getWorkspaceSession?.(LOCAL_EXECUTION_HOST_ID)
  const ids = new Set([...listClientUnsavedEditorWorktreeIds(runtime)].map(localKey))
  for (const [worktreeId, files] of Object.entries(session?.openFilesByWorktree ?? {})) {
    if (files.some((file) => file.dirtyDraftContent !== undefined)) {
      ids.add(localKey(worktreeId))
    }
  }
  return ids
}

const LIVE_AGENT_STATES: ReadonlySet<AgentStatusState> = new Set(['working', 'blocked', 'waiting'])

export function withCleanupHostBlockers(
  input: WorkspaceCleanupEvaluationInput,
  summary: RuntimeWorktreePsSummary,
  dirtyEditor: boolean
): WorkspaceCleanupEvaluationInput {
  const blockers = [...input.blockers]
  if (summary.isMainWorktree && !blockers.includes('main-worktree')) {
    blockers.push('main-worktree')
  }
  if (summary.isPinned && !blockers.includes('pinned')) {
    blockers.push('pinned')
  }
  if (summary.agents.some((agent) => LIVE_AGENT_STATES.has(agent.state))) {
    blockers.push('live-agent')
  }
  // The workspace a window or phone has open; removing it would pull it out from under the user.
  if (summary.isActive) {
    blockers.push('active-workspace')
  }
  // Old hosts omit the count; current ones send zero, so absence is unknown liveness.
  if (summary.unverifiableTerminalCount !== 0) {
    blockers.push('terminal-liveness-unknown')
  }
  if (dirtyEditor) {
    blockers.push('dirty-editor-buffer')
  }
  return { ...input, blockers }
}

/** The evaluator's verdict once a live check adds its blocker; it still ranks the causes. */
export function evaluateWithCleanupBlocker(
  input: WorkspaceCleanupEvaluationInput,
  blocker: WorkspaceCleanupBlocker | null,
  policy: ResolvedWorkspaceCleanupPolicy,
  now: number
): WorkspaceCleanupEvaluation {
  return evaluateWorkspaceCleanup(
    blocker ? { ...input, blockers: [...input.blockers, blocker] } : input,
    policy,
    now
  )
}
