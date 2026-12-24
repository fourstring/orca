// Trusted background bot-source and same-PTY handle-remint verification facts for worker source anchoring.

import { botHomes } from '../../../../../../../../shared/bots/bot-home-of'
import { botOfHomeWorkspace } from '../../../../../../../../shared/bots/bot-homes'
import { isBotGroupMemberSession } from '../../../../../../../../shared/bots/bot-group'
import { isPersonWorkspaceKey } from '../../../../../../../../shared/workspace/identity/person-workspace-key'
import { parsePaneKey } from '../../../../../../../../shared/workspace-layout/stable-pane-id'
import type {
  OrchestrationCompatibilityEvidence,
  OrchestrationCompatibilityHostStamp
} from '../../../../../../../../shared/orchestration/orchestration-compatibility-evidence'
import type { WorkspaceSessionState } from '../../../../../../../../shared/workspace-session/workspace-session-state-types'
import { isStructuredWorkerHandle } from '../../../../../../../../shared/orchestration/workers/structured-worker-handle'
import { isBotBackgroundRun } from '../../../../../../../bots/bot-background-run-records'
import { isBotSessionThreadLinked } from '../../../../../../../bots/bot-chat-replacement'
import { readBotConversationActsFor } from '../../../../../../../bots/bot-conversation-acts-for'
import { getStructuredAgentSessionHost } from '../../../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrchestrationEntryCaller } from '../../../../../../orchestration/addressing/orchestration-caller-identity'
import { createChatOrcaSessionIdResolver } from '../../../../../../orchestration/addressing/session-lineage/canonical-orca-session-id'
import {
  readAgentSessionRecordStore,
  resolveLineageRunningSession
} from '../../../../../../orchestration/addressing/session-lineage/structured-session-lineage'
import {
  resolveStructuredWorkerAuthority,
  resolveStructuredWorkerIdentityForSession
} from '../../../../../../orchestration/terminal-authority/structured-sessions/structured-worker-authority'
import type { OrchestrationDb } from '../../../../../../orchestration/db/orchestration-db'
import type { OrchestrationCompatibilityTerminalAuthority } from '../../../../../../orchestration/terminal-authority/orchestration-compatibility-authority'
import type { OrcaRuntimeService } from '../../../../../../orca-runtime'
import { personTabListOf } from '../../../../../../session-tabs/person/person-workspace-target'
import {
  hadStructuredSessionTabInRuntime,
  markStructuredSessionHadTab,
  wasCreatedBackgroundTablessSession
} from '../../../../../../session-tabs/chat/background-tabless-chat-sessions'
import { resolveDispatchCreator } from '../../../runs/dispatch-creator'
import type { WorkerStartInput } from '../worker-start-input'
import { readLiveTerminalParent, type LiveTerminalParent } from './worker-source-anchor-resolution'

export function hostScopesEqual(
  left: OrchestrationCompatibilityTerminalAuthority['hostScope'],
  right: OrchestrationCompatibilityTerminalAuthority['hostScope']
): boolean {
  if (left.kind !== right.kind) {
    return false
  }
  if (left.kind === 'local') {
    return true
  }
  if (left.kind === 'wsl' && right.kind === 'wsl') {
    return left.hostId === right.hostId && left.distro === right.distro
  }
  return left.kind === 'ssh' && right.kind === 'ssh' && left.targetId === right.targetId
}

export function hostScopeMatchesEvidence(
  hostScope: OrchestrationCompatibilityTerminalAuthority['hostScope'],
  host: OrchestrationCompatibilityHostStamp | undefined
): boolean {
  if (hostScope.kind === 'local') {
    return host === undefined
  }
  if (hostScope.kind === 'wsl') {
    return (
      host?.kind === 'wsl' && host.hostId === hostScope.hostId && host.distro === hostScope.distro
    )
  }
  return host?.kind === 'ssh' && host.targetId === hostScope.targetId
}

export function savedSessionReferencesPane(
  session: WorkspaceSessionState | null,
  list: string,
  paneKey: string
): boolean {
  const parsed = session ? parsePaneKey(paneKey) : null
  if (!parsed) {
    return false
  }
  return Boolean(
    session?.terminalLayoutsByTabId?.[parsed.tabId] ||
    session?.unifiedTabs?.[list]?.some((tab) => tab.id === parsed.tabId) ||
    session?.closedTerminalTabTombstonesByTabId?.[parsed.tabId]?.worktreeId === list
  )
}

/** Distinguish originally tabless background bot chats (WorkspaceOwner) from tabbed/closed chats and unknown identities (refuse). */
export function isOriginallyTablessBotBackgroundSession(args: {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  sessionId: string
  worktreeId: string
  targetList: string
  requireSourceAnchor?: boolean
}): boolean {
  const { runtime, db, sessionId, worktreeId, targetList, requireSourceAnchor } = args
  if (requireSourceAnchor) {
    return false
  }
  const host = getStructuredAgentSessionHost()
  if (!host || host.deps.store.isSessionInBackground?.(sessionId) !== true) {
    return false
  }
  const saved = runtime.getWorkspaceSessionForWorktree(targetList)
  const savedHasTab = Boolean(
    saved?.unifiedTabs?.[targetList]?.some(
      (tab) => tab.contentType === 'agent-session' && tab.entityId === sessionId
    )
  )
  if (savedHasTab) {
    return false
  }
  if (isPersonWorkspaceKey(targetList)) {
    if (host.deps.teammateListsChat?.(sessionId, worktreeId) === true) {
      return false
    }
  } else if (host.isSessionTabVisible?.(sessionId) === true) {
    return false
  }
  const rootOf = createChatOrcaSessionIdResolver()
  const rootId = rootOf(sessionId)
  if (hadStructuredSessionTabInRuntime(runtime, sessionId, rootId)) {
    return false
  }
  if (resolveStructuredWorkerIdentityForSession(sessionId, db) !== null) {
    return false
  }
  const bot = botOfHomeWorkspace(runtime.bots.list(), worktreeId)
  if (!bot) {
    return false
  }
  if (botHomes(bot).some((entry) => rootOf(entry.sessionId) === rootId)) {
    return false
  }
  const actsFor = readBotConversationActsFor(runtime, rootId, db)
  // Chats created for a specific tab list holder (teammate/owner list) are tabbed conversations, never tabless background runs.
  if (actsFor?.listHolder !== undefined) {
    return false
  }
  if (wasCreatedBackgroundTablessSession(runtime, sessionId, rootId)) {
    return true
  }
  if (
    runtime
      .listAutomationRuns?.()
      .some((run) => run.chatSessionId === rootId || run.chatSessionId === sessionId)
  ) {
    return true
  }
  const lookAround = runtime.lookAround
  if (lookAround) {
    const currentRecord = host.deps.store.getRecord(sessionId)
    const rootRecord = rootId !== sessionId ? host.deps.store.getRecord(rootId) : null
    if (
      (currentRecord && isBotBackgroundRun(lookAround, currentRecord)) ||
      (rootRecord && isBotBackgroundRun(lookAround, rootRecord))
    ) {
      return true
    }
  }
  if (isBotSessionThreadLinked(runtime, rootId) || isBotGroupMemberSession(rootId)) {
    return true
  }
  return actsFor?.triggeredBy !== undefined
}

/** Pin source-anchor requirement synchronously at worker-start entry before any await so closing the parent tab mid-start cannot fall back to WorkspaceOwner. */
export function pinWorkerSourceAnchor(
  runtime: OrcaRuntimeService,
  params: Pick<WorkerStartInput, 'from' | 'on' | 'terminal' | 'worktree'>,
  callerSession: OrchestrationEntryCaller | undefined,
  db?: OrchestrationDb | null
): boolean {
  if (
    params.on ||
    params.terminal ||
    params.worktree === 'new-child' ||
    params.worktree === 'new-top-level' ||
    callerSession?.kind === 'peer'
  ) {
    return false
  }
  let seedSessionId: string | undefined = callerSession?.sessionId
  if (!seedSessionId && params.from) {
    const creator = resolveDispatchCreator(runtime, params.from, undefined)
    if (creator.kind === 'session') {
      seedSessionId = creator.orcaSessionId
    } else if (creator.kind === 'terminal' && isStructuredWorkerHandle(creator.handle)) {
      const resolvedDb = db ?? runtime.getExistingOrchestrationDb?.() ?? null
      seedSessionId =
        resolveStructuredWorkerAuthority(creator.handle, resolvedDb)?.identity.sessionId ??
        creator.orcaSessionId ??
        undefined
    }
  }
  if (!seedSessionId) {
    return false
  }
  const running = resolveLineageRunningSession(readAgentSessionRecordStore(), seedSessionId)
  if (running.kind !== 'here' || running.record.purpose === 'inline-chat') {
    return false
  }
  const workspaceId = running.record.location.workspaceId
  const person = runtime.chatTabPersonOf(running.sessionId)
  if (person === 'no-one') {
    return false
  }
  const list = personTabListOf(runtime.bots.list(), workspaceId, person)
  const saved = runtime.getWorkspaceSessionForWorktree(list)
  const hasSavedTab = Boolean(
    saved?.unifiedTabs?.[list]?.some(
      (tab) => tab.contentType === 'agent-session' && tab.entityId === running.sessionId
    )
  )
  const hasLiveTab = isPersonWorkspaceKey(list)
    ? runtime.teammateListsChat?.(running.sessionId, workspaceId) === true
    : getStructuredAgentSessionHost()?.isSessionTabVisible?.(running.sessionId) === true
  if (hasSavedTab || hasLiveTab) {
    markStructuredSessionHadTab(runtime, running.sessionId)
    return true
  }
  return false
}

/** Resolve a live terminal parent after same-PTY handle remint ONLY when Runtime/DB facts prove exact host, leaf, PTY, and incarnation continuity. */
export function resolveRemintedTerminalParent(args: {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  evidence: OrchestrationCompatibilityEvidence
}): { kind: 'resolved'; parent: LiveTerminalParent } | { kind: 'unverifiable' } | null {
  const { runtime, db, evidence } = args
  const oldHandle = evidence.terminalHandle?.trim()
  const paneKey = evidence.paneKey?.trim()
  if (!oldHandle || !paneKey) {
    return null
  }
  // If the old handle still resolves to a live terminal, direct verification failed for another reason (forged token/pane/host).
  if (runtime.getOrchestrationDispatchAuthority(oldHandle) !== null) {
    return null
  }
  const candidateHandle = runtime.getTerminalHandleForPaneKey(paneKey)
  if (!candidateHandle || candidateHandle === oldHandle) {
    return null
  }
  if (evidence.launchToken) {
    const attested = runtime.verifyOrchestrationCompatibilityCaller(
      { ...evidence, terminalHandle: candidateHandle },
      { currentRuntimeLaunchSufficient: true }
    )
    if (!attested) {
      return { kind: 'unverifiable' }
    }
    const parent = readLiveTerminalParent(runtime, attested.terminalHandle, {
      expectedPaneKey: attested.paneKey,
      expectedIncarnation: attested.processIncarnation,
      expectedHostScope: attested.hostScope
    })
    return parent ? { kind: 'resolved', parent } : { kind: 'unverifiable' }
  }
  const authority = runtime.getOrchestrationDispatchAuthority(candidateHandle)
  if (
    !authority ||
    authority.ptyId === '' ||
    authority.launchTokenHash !== null ||
    authority.paneKey !== paneKey ||
    !authority.processIncarnation ||
    !hostScopeMatchesEvidence(authority.hostScope, evidence.host)
  ) {
    return { kind: 'unverifiable' }
  }
  const oldIncarnation = runtime.getTerminalProcessIncarnation(oldHandle)
  const runtimeContinuity =
    oldIncarnation !== null && oldIncarnation === authority.processIncarnation
  const custody = db.getWorkerTerminalResourceByHandle?.(oldHandle)
  const dbContinuity = Boolean(
    custody &&
    custody.terminal_handle === oldHandle &&
    custody.pane_key === authority.paneKey &&
    custody.process_incarnation === authority.processIncarnation &&
    custody.host_scope === JSON.stringify(authority.hostScope)
  )
  if (!runtimeContinuity && !dbContinuity) {
    return { kind: 'unverifiable' }
  }
  const parent = readLiveTerminalParent(runtime, candidateHandle, {
    expectedPaneKey: authority.paneKey,
    expectedPtyId: authority.ptyId,
    expectedIncarnation: authority.processIncarnation,
    expectedHostScope: authority.hostScope
  })
  return parent ? { kind: 'resolved', parent } : { kind: 'unverifiable' }
}
