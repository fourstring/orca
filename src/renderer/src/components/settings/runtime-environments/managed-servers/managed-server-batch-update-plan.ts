import {
  isOrcadUncountedTerminalsDeferral,
  isOrcadUpdateChatsDeferral,
  orcadUpdateAnywayConfirmation,
  type OrcadManagedDeferral,
  type OrcadManagedDeployResult,
  type OrcadManagedPastLiveTerminals,
  type OrcadManagedRuntimeStatus
} from '../../../../../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import { countOrcadTerminals } from '../../../../../../shared/remote-runtime/orcad-lifecycle/orcad-terminal-census'
import { ORCAD_HOST_NEWER_DEFERRAL_CODE } from '../../../../../../shared/remote-runtime/wsl-hosts/wsl-host-types'

export type ManagedServerUpdateEligibility =
  | 'checking'
  | 'unreachable'
  | 'recovery-required'
  | 'migrating'
  | 'in-process-terminals'
  | 'host-newer'
  | 'not-running'
  | 'update-available'
  | 'up-to-date'

export type ManagedServerBatchAssessment = {
  environmentId: string
  name: string
  eligibility: ManagedServerUpdateEligibility
  selectable: boolean
  defaultSelected: boolean
  activeVersion: string | null
  activeAppVersion: string | null
  candidateVersion: string | null
  runningTerminals: number | null
  liveSessions: number | null
  hasLiveSessions: boolean
  hasActiveChats: boolean
  uncountedTerminals: boolean
  deferred: boolean
  inProcessSessions: number
  statusError: string | null
  status: OrcadManagedRuntimeStatus | null
}

export type ManagedServerBatchItemPhase =
  | 'queued'
  | 'updating'
  | 'updated'
  | 'already-current'
  | 'deferred'
  | 'failed'

export type ManagedServerBatchItemState = {
  phase: ManagedServerBatchItemPhase
  message: string | null
  forceableConfirmation: OrcadManagedPastLiveTerminals | null
  activeVersion: string | null
}

export function assessManagedServerForBatchUpdate(input: {
  environmentId: string
  name: string
  status: OrcadManagedRuntimeStatus | null
  statusError: string | null
  statusLoading: boolean
}): ManagedServerBatchAssessment {
  const { environmentId, name, status, statusError, statusLoading } = input
  const base = {
    environmentId,
    name,
    activeVersion: status?.activeVersion ?? null,
    activeAppVersion: status?.activeAppVersion ?? null,
    candidateVersion: status?.availableUpdate ?? status?.deferredUpdate?.candidateVersion ?? null,
    runningTerminals: status ? countOrcadTerminals(status.terminals) : null,
    liveSessions: status?.terminals.liveSessions ?? null,
    hasLiveSessions: (status?.terminals.liveSessions ?? 0) > 0,
    hasActiveChats:
      typeof status?.terminals.chatSessions === 'number' && status.terminals.chatSessions > 0,
    uncountedTerminals: status ? status.terminals.liveSessions === null : false,
    deferred: status?.deferredUpdate != null,
    inProcessSessions: status?.terminals.inProcessSessions ?? 0,
    statusError,
    status
  }

  if (statusLoading && !status) {
    return { ...base, eligibility: 'checking', selectable: false, defaultSelected: false }
  }
  if (!status) {
    return { ...base, eligibility: 'unreachable', selectable: false, defaultSelected: false }
  }
  if (status.recovery !== null) {
    return { ...base, eligibility: 'recovery-required', selectable: false, defaultSelected: false }
  }
  if (status.migration !== null) {
    return { ...base, eligibility: 'migrating', selectable: false, defaultSelected: false }
  }
  if (base.inProcessSessions > 0) {
    return {
      ...base,
      eligibility: 'in-process-terminals',
      selectable: false,
      defaultSelected: false
    }
  }
  if (status.deferredUpdate?.code === ORCAD_HOST_NEWER_DEFERRAL_CODE) {
    return { ...base, eligibility: 'host-newer', selectable: false, defaultSelected: false }
  }
  if (status.activeVersion === null) {
    return { ...base, eligibility: 'not-running', selectable: false, defaultSelected: false }
  }
  const hasActionableDeferral =
    status.deferredUpdate !== null &&
    status.deferredUpdate.code !== 'orcad_update_ends_in_process_terminals'
  if (status.availableUpdate != null || hasActionableDeferral) {
    const deferredUncounted =
      status.deferredUpdate !== null &&
      isOrcadUncountedTerminalsDeferral(status.deferredUpdate.code)
    const deferredChats =
      status.deferredUpdate !== null && isOrcadUpdateChatsDeferral(status.deferredUpdate.code)
    return {
      ...base,
      eligibility: 'update-available',
      selectable: true,
      defaultSelected: !deferredUncounted && !deferredChats && !base.hasActiveChats
    }
  }
  return {
    ...base,
    eligibility: 'up-to-date',
    selectable: true,
    defaultSelected: false
  }
}

/**
 * Build the IPC request for one host in a batch update.
 * Never passes `uncounted: true` implicitly: forcing past an uncounted census may end in-process
 * terminals and requires explicit per-host confirmation.
 * Binds `pastLiveTerminals` per host: only hosts explicitly confirmed in `confirmedLiveTerminalIds`
 * that were shown with counted live sessions (`liveSessions > 0`) receive it; previously idle hosts
 * defer cleanly if a terminal starts before execution.
 */
export function buildManagedBatchUpdateRequest(
  environmentId: string,
  status: OrcadManagedRuntimeStatus | null,
  confirmedLiveTerminalIds: ReadonlySet<string>
): { selector: string; pastLiveTerminals?: OrcadManagedPastLiveTerminals } {
  if (
    confirmedLiveTerminalIds.has(environmentId) &&
    status !== null &&
    status.activeVersion !== null &&
    status.terminals.liveSessions !== null &&
    status.terminals.liveSessions > 0 &&
    !(typeof status.terminals.chatSessions === 'number' && status.terminals.chatSessions > 0)
  ) {
    return {
      selector: environmentId,
      pastLiveTerminals: { incumbentVersion: status.activeVersion }
    }
  }
  return { selector: environmentId }
}

export type ManagedBatchDeployClassification =
  | {
      phase: 'updated' | 'already-current'
      activeVersion: string
      forceableConfirmation: null
      deferral: null
    }
  | {
      phase: 'deferred'
      activeVersion: null
      forceableConfirmation: OrcadManagedPastLiveTerminals | null
      deferral: OrcadManagedDeferral
    }

export function classifyManagedBatchDeployResult(
  result: OrcadManagedDeployResult,
  incumbentVersion: string | null
): ManagedBatchDeployClassification {
  if (result.outcome === 'deferred') {
    const confirmation = orcadUpdateAnywayConfirmation(result)
    const forceableConfirmation: OrcadManagedPastLiveTerminals | null =
      confirmation === 'counted'
        ? { incumbentVersion }
        : confirmation === 'uncounted'
          ? { incumbentVersion, uncounted: true }
          : null
    return {
      phase: 'deferred',
      activeVersion: null,
      forceableConfirmation,
      deferral: result
    }
  }
  return {
    phase: result.outcome === 'already-current' ? 'already-current' : 'updated',
    activeVersion: result.activeVersion,
    forceableConfirmation: null,
    deferral: null
  }
}

export type ManagedBatchLiveTerminalsSummary = {
  serversWithLiveSessions: number
  totalRunningTerminals: number
  totalLiveSessions: number
  uncountedServers: number
}

export function summarizeManagedBatchLiveTerminals(
  assessments: readonly ManagedServerBatchAssessment[],
  selectedIds: ReadonlySet<string>
): ManagedBatchLiveTerminalsSummary {
  let serversWithLiveSessions = 0
  let totalRunningTerminals = 0
  let totalLiveSessions = 0
  let uncountedServers = 0
  for (const assessment of assessments) {
    if (!selectedIds.has(assessment.environmentId)) {
      continue
    }
    if (assessment.uncountedTerminals) {
      uncountedServers += 1
    }
    if (assessment.hasLiveSessions) {
      serversWithLiveSessions += 1
      totalRunningTerminals += assessment.runningTerminals ?? 0
      totalLiveSessions += assessment.liveSessions ?? 0
    }
  }
  return {
    serversWithLiveSessions,
    totalRunningTerminals,
    totalLiveSessions,
    uncountedServers
  }
}

export type ManagedBatchOutcomeSummary = {
  total: number
  completed: number
  inFlight: number
  updated: number
  alreadyCurrent: number
  deferred: number
  failed: number
}

export function summarizeManagedBatchOutcome(
  items: Readonly<Record<string, ManagedServerBatchItemState>>,
  targetIds: readonly string[]
): ManagedBatchOutcomeSummary {
  let updated = 0
  let alreadyCurrent = 0
  let deferred = 0
  let failed = 0
  let inFlight = 0
  for (const id of targetIds) {
    const phase = items[id]?.phase
    if (phase === 'updated') {
      updated += 1
    } else if (phase === 'already-current') {
      alreadyCurrent += 1
    } else if (phase === 'deferred') {
      deferred += 1
    } else if (phase === 'failed') {
      failed += 1
    } else if (phase === 'queued' || phase === 'updating') {
      inFlight += 1
    }
  }
  const completed = updated + alreadyCurrent + deferred + failed
  return {
    total: targetIds.length,
    completed,
    inFlight,
    updated,
    alreadyCurrent,
    deferred,
    failed
  }
}
