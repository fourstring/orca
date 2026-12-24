// Pre-commit source-anchor validation and post-create tab publication reconciliation for structured workers.

import { stampWorkerChatActsFor } from '../../../../../bots/team-share/bot-share-chats'
import { antigravityListedFamilySelection } from '../../../../../acp/acp-dialects/antigravity-dialect'
import { isDefinitiveAgentSessionCreateRefusal } from '../../../../../../shared/agent-session/failures/agent-session-definitive-refusal'
import {
  closeStructuredAgentSessionChild,
  type StructuredAgentSessionCloseOptions
} from '../../../../agent-session/lifecycle/structured-agent-session-close'
import type { AgentSessionRecord } from '../../../../../../shared/agent-session/lifecycle/agent-session-record'
import { isPersonWorkspaceKey } from '../../../../../../shared/workspace/identity/person-workspace-key'
import type { StructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { NewChatTabPerson } from '../../../../../bots/team-share/teammate-rules'
import { loadPaneCommandLayout } from '../../../../../persistence/terminal-topology/pane-admission/pane-admission-slice-load'
import {
  resolveAnchoredSourceGroup,
  sourceAnchorSliceIds,
  type VerifiedSourceGroupAnchor
} from '../../../../../persistence/terminal-topology/pane-admission/source-group-anchor'
import type { OrcaRuntimeService } from '../../../../orca-runtime'
import type { OrchestrationDb } from '../../../../orchestration/db/orchestration-db'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import {
  structuredWorkerHostScope,
  type StructuredWorkerIdentity
} from '../../../../orchestration/terminal-authority/structured-sessions/structured-worker-identity'
import { ChatTabPublicationRefusedError } from '../../../../session-tabs/chat/chat-tab-publication-confirmation'
import { WORKER_TAB_PUBLISH_UNKNOWN_STAGE } from '../../../../orchestration/workers/turn-stops/worker-start-delivery-state'
import type { AnchoredChatTabCommit } from '../../../../session-tabs/chat/pending-anchored-chat-publication'
import { personChatTabId } from '../../../../session-tabs/person/person-chat-tabs'
import { personTabListOf } from '../../../../session-tabs/person/person-workspace-target'
import type { WorkerEffect } from '../worker/start/placement/worker-placement-topology'
import type { createStructuredAgentSessionForWorktree } from '../../structured-sessions/creation/structured-agent-session-create'

/** A chat lists a leveled id's family with a level picker, so seed that row while the chat is at rest (#46913). */
export async function seedListedAntigravityFamily(
  host: StructuredAgentSessionHost,
  record: AgentSessionRecord
): Promise<Readonly<Record<string, string>> | undefined> {
  const { sessionId, provider, lease, options: requested } = record
  const listed =
    provider === 'antigravity' ? host.deps.modelCatalog?.peek(sessionId)?.models : undefined
  const options = requested && listed && antigravityListedFamilySelection(requested, listed)
  if (!options) {
    return requested
  }
  try {
    const { options: seeded } = await host.deps.store.replaceSessionOptions({
      sessionId,
      fence: lease.runtimeFence,
      options,
      now: Date.now()
    })
    host.reads.publishStatus(sessionId)
    return seeded
  } catch (error) {
    console.warn("[orchestration] kept a worker's Antigravity level id", sessionId, error)
    return requested
  }
}

/** Whom a new worker chat acts for, stamped before it is founded, once its host can tell it is new. */
export async function stampWorkerChat(
  runtime: OrcaRuntimeService,
  worktreeId: string,
  sessionId: string,
  dispatchId: string
): Promise<void> {
  const dispatch = runtime.getOrchestrationDb().getDispatchContextById(dispatchId)
  if (dispatch) {
    await runtime.ensureStructuredAgentSessionHost()
    stampWorkerChatActsFor(runtime, worktreeId, sessionId, dispatch.starter_person ?? 'owner')
  }
}

/** Only definitive refusal proves no session exists. Unknown/throws after attach may leave a live child and tab. */
export function structuredCreateMayHaveCommitted(
  created: Awaited<ReturnType<typeof createStructuredAgentSessionForWorktree>> | undefined
): boolean {
  return !created || created.ok || !isDefinitiveAgentSessionCreateRefusal(created.refusal.code)
}

export function needsStructuredWorkerTabReconciliation(
  created: Awaited<ReturnType<typeof createStructuredAgentSessionForWorktree>>,
  sourceAnchor: VerifiedSourceGroupAnchor | undefined,
  person: NewChatTabPerson,
  anchoredCommit: AnchoredChatTabCommit | undefined
): boolean {
  if (created.ok) {
    return Boolean(sourceAnchor) && person !== 'no-one' && !anchoredCommit
  }
  return (
    created.refusal.code === 'agent_session_operation_unknown' &&
    created.refusal.details?.reason === 'tabUnconfirmed'
  )
}

export function requireInstalledStructuredHost(): StructuredAgentSessionHost {
  const host = getStructuredAgentSessionHost()
  if (!host) {
    throw new OrchestrationError(
      'agent_unconfigured',
      'Structured agent sessions are unavailable on this runtime.'
    )
  }
  return host
}

export function assertStructuredWorkerSourceAnchorReady(
  runtime: OrcaRuntimeService,
  sourceAnchor: VerifiedSourceGroupAnchor
): void {
  const saved = runtime.getWorkspaceSessionForWorktree(sourceAnchor.expectedList)
  const sliceIds = sourceAnchorSliceIds(sourceAnchor)
  const workspace = saved
    ? loadPaneCommandLayout(sourceAnchor.expectedPartition, saved, {
        workspace: sourceAnchor.expectedList,
        tabIds: sliceIds.tabIds,
        leafIds: sliceIds.leafIds
      }).loaded.layout.workspaces[sourceAnchor.expectedList]
    : undefined
  const precheck = resolveAnchoredSourceGroup(
    sourceAnchor.expectedPartition,
    sourceAnchor.expectedList,
    workspace,
    sourceAnchor
  )
  if (!precheck.ok) {
    throw new OrchestrationError(
      'worker_parent_tab_missing',
      `The parent tab for this worker is no longer available (${precheck.reason}). No worker was started.`,
      { effectsApplied: false, reason: precheck.reason }
    )
  }
}

/** Reconcile a session whose tab publication failed or stayed unconfirmed without duplicating or killing live work. */
export async function reconcileTabUnconfirmedStructuredWorker(args: {
  runtime: OrcaRuntimeService
  db: OrchestrationDb | undefined
  effects: WorkerEffect[] | undefined
  dispatchId: string
  worktreeId: string
  person: NewChatTabPerson
  identity: StructuredWorkerIdentity
  sourceAnchor?: VerifiedSourceGroupAnchor
  anchoredCommit?: AnchoredChatTabCommit
  tabPublishError: unknown
  keepBinding: (identity: Pick<StructuredWorkerIdentity, 'sessionId' | 'handle'>) => void
}): Promise<
  | {
      kind: 'recovered'
      host: StructuredAgentSessionHost
      fence: number
      options?: Readonly<Record<string, string>>
    }
  | { kind: 'refused-retired'; error: OrchestrationError }
  | { kind: 'preserve-unknown'; error: OrchestrationError }
> {
  const { runtime, db, effects, dispatchId, worktreeId, person, identity, tabPublishError } = args
  const host = getStructuredAgentSessionHost()
  const record = host?.deps.store.getRecord(identity.sessionId) ?? null
  const list = person === 'no-one' ? null : personTabListOf(runtime.bots.list(), worktreeId, person)
  const anchoredCommitValid =
    !args.sourceAnchor ||
    (args.anchoredCommit !== undefined &&
      args.anchoredCommit.groupId.length > 0 &&
      list === args.sourceAnchor.expectedList)
  const tabCommitted =
    anchoredCommitValid &&
    list !== null &&
    isStructuredWorkerTabCommittedInSavedLayout(
      runtime,
      list,
      identity.sessionId,
      args.anchoredCommit?.tabId
    )
  if (host && record && structuredWorkerHostScope(record.location) && tabCommitted && list) {
    runtime.projectStructuredAgentSessionTab({
      workspaceId: list,
      sessionId: identity.sessionId,
      agent: record.provider,
      activate: false,
      ...(isPersonWorkspaceKey(list) ? { rowId: personChatTabId(identity.sessionId) } : {})
    })
    const options = await seedListedAntigravityFamily(host, record)
    args.keepBinding(identity)
    return { kind: 'recovered', host, fence: record.lease.runtimeFence, options }
  }
  const liveChild = Boolean(
    host && (host.reads.agentStarting(identity.sessionId) || record?.lease.claimStatus === 'live')
  )
  const definiteRefusal =
    tabPublishError instanceof ChatTabPublicationRefusedError && tabPublishError.definiteRefusal
  if (definiteRefusal && !liveChild) {
    const closed = host
      ? await closeStructuredAgentSessionChild(identity.sessionId, { runtime })
      : { stopped: true as const }
    if (closed.stopped) {
      const code =
        tabPublishError.code === 'source_parent_unavailable'
          ? 'worker_parent_tab_missing'
          : 'worker_tab_publish_refused'
      return {
        kind: 'refused-retired',
        error: new OrchestrationError(code, tabPublishError.message, {
          code: tabPublishError.code,
          ...(tabPublishError.reason ? { reason: tabPublishError.reason } : {})
        })
      }
    }
  }
  args.keepBinding(identity)
  if (
    effects &&
    !effects.some((effect) => effect.kind === 'terminal' && effect.sessionId === identity.sessionId)
  ) {
    effects.push({
      kind: 'terminal',
      role: 'agent',
      action: 'created',
      id: identity.handle,
      sessionId: identity.sessionId,
      surface: 'background'
    })
  }
  if (db) {
    const existingDispatch = db.getDispatchContextById(dispatchId)
    const existingWorker = db.getWorkerDispatch(dispatchId)
    if (existingDispatch?.status === 'pending' && existingWorker?.state === 'starting') {
      // Reuse the standard authority-binding transaction so start_unknown workers remain observable and controllable without granting ready/send.
      db.prepareStartingWorkerAuthority({
        dispatchId,
        handle: identity.handle,
        paneKey: identity.paneKey,
        processIncarnation: identity.processIncarnation,
        worktreeId,
        effects: effects ?? [],
        setupState: 'not_applicable',
        hostScope: JSON.stringify(identity.hostScope),
        stage: WORKER_TAB_PUBLISH_UNKNOWN_STAGE,
        terminalOwnership: 'created'
      })
    } else if (existingWorker) {
      db.recordWorkerStage({
        dispatchId,
        stage: 'terminal_creating',
        worktreeId,
        ...(effects ? { effects } : {})
      })
      db.recordCreatedWorkerTerminalCustody({
        dispatchId,
        handle: identity.handle,
        paneKey: identity.paneKey,
        processIncarnation: identity.processIncarnation,
        worktreeId,
        hostScope: JSON.stringify(identity.hostScope)
      })
    }
  }
  return {
    kind: 'preserve-unknown',
    error: new OrchestrationError(
      'operation_unknown',
      `Structured worker session ${identity.sessionId} was created, but its tab publication could not be confirmed. Inspect Dispatch ${dispatchId} instead of starting a duplicate worker.`,
      { dispatchId, sessionId: identity.sessionId, handle: identity.handle }
    )
  }
}

function isStructuredWorkerTabCommittedInSavedLayout(
  runtime: OrcaRuntimeService,
  list: string,
  sessionId: string,
  expectedTabId?: string
): boolean {
  const session = runtime.getWorkspaceSessionForWorktree(list)
  const savedTab = session?.unifiedTabs?.[list]?.find(
    (tab) =>
      tab.contentType === 'agent-session' &&
      tab.entityId === sessionId &&
      (!expectedTabId || tab.id === expectedTabId)
  )
  if (!savedTab) {
    return false
  }
  const groups = session?.tabGroups?.[list]
  return !groups || groups.some((group) => group.tabOrder.includes(savedTab.id))
}

/** Failed starts close the child, hide its durable tab, then retire its live tab only after successful close.
 * Keep the tab reachable if close throws. Later authority/preamble failures also use this cleanup. */
export async function discardStructuredWorkerSession(
  sessionId: string,
  runtime: NonNullable<StructuredAgentSessionCloseOptions['runtime']>
): Promise<void> {
  const host = getStructuredAgentSessionHost()
  if (!host) {
    return
  }
  const outcome = await closeStructuredAgentSessionChild(sessionId, { runtime })
  if (!outcome.stopped) {
    console.warn(
      '[orchestration] failed to discard a half-started structured worker',
      sessionId,
      outcome.reason
    )
  }
}
