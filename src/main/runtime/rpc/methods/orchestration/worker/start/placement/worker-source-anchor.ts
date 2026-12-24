// Build a verified main-internal parent source anchor for same-partition new worker creation.

import type { WorkspaceSessionPartitionId } from '../../../../../../../../shared/workspace-session/teammate-homes-session-partition'
import { physicalWorkspaceOf } from '../../../../../../../../shared/workspace/identity/person-workspace-key'
import { isStructuredWorkerHandle } from '../../../../../../../../shared/orchestration/workers/structured-worker-handle'
import type { OrchestrationCompatibilityEvidence } from '../../../../../../../../shared/orchestration/orchestration-compatibility-evidence'
import type { OrchestrationPartyIdentity as OrchestrationCallerIdentity } from '../../../../../../../../shared/orchestration/mailbox/orchestration-party-identity'
import type { NewChatTabPerson } from '../../../../../../../bots/team-share/teammate-rules'
import type { VerifiedSourceGroupAnchor } from '../../../../../../../persistence/terminal-topology/pane-admission/source-group-anchor'
import { personTabListOf } from '../../../../../../session-tabs/person/person-workspace-target'
import type { OrcaRuntimeService } from '../../../../../../orca-runtime'
import type { OrchestrationDb } from '../../../../../../orchestration/db/orchestration-db'
import type { OrchestrationError } from '../../../../../../orchestration/orchestration-error'
import type { OrchestrationEntryCaller } from '../../../../../../orchestration/addressing/orchestration-caller-identity'
import { resolveStructuredWorkerAuthority } from '../../../../../../orchestration/terminal-authority/structured-sessions/structured-worker-authority'
import { resolveDispatchCreator } from '../../../runs/dispatch-creator'
import type { WorkerStartInput } from '../worker-start-input'
import {
  buildTerminalSourceAnchor,
  hasRuntimeWorkspaceStore,
  parentUnverifiableError,
  readLiveTerminalParent,
  resolveSessionSourceAnchor,
  resolveTargetPartition,
  type LiveTerminalParent
} from './worker-source-anchor-resolution'
import {
  hostScopeMatchesEvidence,
  resolveRemintedTerminalParent,
  savedSessionReferencesPane
} from './worker-source-anchor-facts'

export type WorkerSourceAnchorInput = {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  params: WorkerStartInput
  requestedWorktree: string
  createsWorktree: boolean
  worktreeId: string
  person: NewChatTabPerson
  coordinator: OrchestrationCallerIdentity | null
  callerSession: OrchestrationEntryCaller | undefined
  orchestrationCompatibilityEvidence: OrchestrationCompatibilityEvidence | undefined
  /** True when the verified parent session held a tab at worker-start entry and must stay anchored. */
  requireSourceAnchor?: boolean
}

export type WorkerSourceAnchorResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'anchored'; readonly anchor: VerifiedSourceGroupAnchor }
  | { readonly kind: 'refused'; readonly error: OrchestrationError }

export function resolveWorkerSourceAnchor(
  input: WorkerSourceAnchorInput
): WorkerSourceAnchorResolution {
  const {
    runtime,
    db,
    params,
    requestedWorktree,
    createsWorktree,
    worktreeId,
    person,
    coordinator,
    callerSession,
    orchestrationCompatibilityEvidence: evidence
  } = input
  // Preserve explicit reuse, new worktree creation, tabless targets, and paired peer coordinators.
  if (params.terminal || createsWorktree || person === 'no-one' || callerSession?.kind === 'peer') {
    return { kind: 'none' }
  }
  const hasStore = hasRuntimeWorkspaceStore(runtime)
  const bots = runtime.bots.list()
  const targetList = personTabListOf(bots, worktreeId, person)
  const targetPartition = resolveTargetPartition(runtime, targetList, worktreeId, hasStore)

  // 1. Runtime-verified structured session caller (ignores --from and virtual structured-worker panes).
  if (callerSession) {
    return resolveSessionSourceAnchor({
      runtime,
      db,
      seedSessionId: callerSession.sessionId,
      knownWorkspaceId: callerSession.workspaceId,
      worktreeId,
      targetList,
      targetPartition,
      hasStore,
      requireSourceAnchor: input.requireSourceAnchor
    })
  }

  // 2. Terminal caller with compatibility evidence (attested agent PTY or un-tokened interactive shell).
  if (
    evidence &&
    (evidence.terminalHandle !== undefined ||
      evidence.paneKey !== undefined ||
      evidence.launchToken !== undefined ||
      evidence.host !== undefined)
  ) {
    const attested = runtime.verifyOrchestrationCompatibilityCaller(evidence, {
      currentRuntimeLaunchSufficient: true
    })
    if (attested) {
      const parent = readLiveTerminalParent(runtime, attested.terminalHandle, {
        expectedPaneKey: attested.paneKey,
        expectedIncarnation: attested.processIncarnation,
        expectedHostScope: attested.hostScope
      })
      if (!parent) {
        return { kind: 'refused', error: parentUnverifiableError('terminal_parent_not_live') }
      }
      return terminalParentResolution(
        runtime,
        parent,
        worktreeId,
        targetList,
        targetPartition,
        hasStore
      )
    }
    // Plain interactive shells inside Orca carry handle + paneKey without an agent launchToken.
    if (!evidence.launchToken && evidence.terminalHandle && evidence.paneKey) {
      const authority = runtime.getOrchestrationDispatchAuthority(evidence.terminalHandle)
      if (
        authority &&
        authority.ptyId !== '' &&
        authority.launchTokenHash === null &&
        authority.paneKey === evidence.paneKey &&
        authority.processIncarnation &&
        hostScopeMatchesEvidence(authority.hostScope, evidence.host)
      ) {
        const parent = readLiveTerminalParent(runtime, evidence.terminalHandle, {
          expectedPaneKey: authority.paneKey,
          expectedIncarnation: authority.processIncarnation,
          expectedHostScope: authority.hostScope
        })
        if (parent) {
          return terminalParentResolution(
            runtime,
            parent,
            worktreeId,
            targetList,
            targetPartition,
            hasStore
          )
        }
      }
    }
    // Same-PTY handle remint: allow only when Runtime/DB facts prove exact host, leaf, PTY, and incarnation continuity.
    const reminted = resolveRemintedTerminalParent({ runtime, db, evidence })
    if (reminted?.kind === 'resolved') {
      return terminalParentResolution(
        runtime,
        reminted.parent,
        worktreeId,
        targetList,
        targetPartition,
        hasStore
      )
    }
    if (reminted?.kind === 'unverifiable') {
      return {
        kind: 'refused',
        error: parentUnverifiableError('terminal_handle_remint_unverifiable')
      }
    }
    // Unverified terminal evidence (wrong token, wrong incarnation, exited PTY, or mismatched paneKey).
    const claimedAuthority = evidence.terminalHandle
      ? runtime.getOrchestrationDispatchAuthority(evidence.terminalHandle)
      : null
    const claimedPhysical = claimedAuthority?.worktreeId
      ? physicalWorkspaceOf(claimedAuthority.worktreeId)
      : null
    if (claimedPhysical && claimedPhysical !== worktreeId) {
      return { kind: 'none' }
    }
    return { kind: 'refused', error: parentUnverifiableError('terminal_evidence_unverified') }
  }

  // 3. No session or terminal evidence: inspect runtime-backed dispatch creator records only.
  if (!hasStore) {
    return { kind: 'none' }
  }
  const creator = resolveDispatchCreator(runtime, params.from, undefined)
  if (creator.kind === 'system') {
    return { kind: 'none' }
  }
  const authority =
    creator.kind === 'terminal' ? runtime.getOrchestrationDispatchAuthority(creator.handle) : null
  if (
    creator.kind === 'session' ||
    isStructuredWorkerHandle(creator.handle) ||
    (authority !== null && authority.ptyId === '')
  ) {
    const structured =
      creator.kind === 'terminal' ? resolveStructuredWorkerAuthority(creator.handle, db) : null
    const seedSessionId =
      creator.kind === 'session'
        ? creator.orcaSessionId
        : (structured?.identity.sessionId ?? creator.orcaSessionId)
    if (!seedSessionId) {
      return requestedWorktree === 'current'
        ? { kind: 'refused', error: parentUnverifiableError('structured_parent_unverifiable') }
        : { kind: 'none' }
    }
    return resolveSessionSourceAnchor({
      runtime,
      db,
      seedSessionId,
      knownWorkspaceId: structured?.identity.worktreeId ?? authority?.worktreeId,
      worktreeId,
      targetList,
      targetPartition,
      hasStore,
      requireSourceAnchor: input.requireSourceAnchor
    })
  }

  if (authority && authority.ptyId !== '') {
    const parent = readLiveTerminalParent(runtime, creator.handle, {
      expectedPaneKey: authority.paneKey ?? undefined,
      expectedIncarnation: authority.processIncarnation ?? undefined
    })
    if (!parent) {
      return physicalWorkspaceOf(authority.worktreeId) === worktreeId
        ? { kind: 'refused', error: parentUnverifiableError('terminal_parent_unverifiable') }
        : { kind: 'none' }
    }
    return terminalParentResolution(
      runtime,
      parent,
      worktreeId,
      targetList,
      targetPartition,
      hasStore
    )
  }

  // Dead or wrong-generation terminal known to belong to this workspace must refuse, not fall back.
  const knownSameWorkspaceDead =
    requestedWorktree === 'current' ||
    Boolean(
      coordinator?.paneKey &&
      savedSessionReferencesPane(
        runtime.getWorkspaceSessionForWorktree(targetList),
        targetList,
        coordinator.paneKey
      )
    )
  if (knownSameWorkspaceDead) {
    return { kind: 'refused', error: parentUnverifiableError('terminal_parent_not_live') }
  }
  return { kind: 'none' }
}

function terminalParentResolution(
  runtime: OrcaRuntimeService,
  parent: LiveTerminalParent,
  worktreeId: string,
  targetList: string,
  targetPartition: WorkspaceSessionPartitionId,
  hasStore: boolean
): WorkerSourceAnchorResolution {
  if (
    parent.physicalWorkspaceId !== worktreeId ||
    parent.list !== targetList ||
    parent.partition !== targetPartition
  ) {
    return { kind: 'none' }
  }
  if (!hasStore) {
    return { kind: 'none' }
  }
  return {
    kind: 'anchored',
    anchor: buildTerminalSourceAnchor(runtime, parent, targetPartition, targetList)
  }
}
