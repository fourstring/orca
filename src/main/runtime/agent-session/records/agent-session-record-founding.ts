import { AGENT_SESSION_FOUNDING_FENCE } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { AGENT_CHAT_PERMISSION_MODE_OPTION_ID } from '../../../../shared/agent-launch/permissions/agent-chat-permission-mode'
import { agentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import {
  AGENT_SESSION_RECORD_SCHEMA_VERSION,
  isAgentSessionLaunchEnv,
  isAgentSessionOptions,
  isAgentSessionPurpose,
  type AgentSessionLaunchArgs,
  type AgentSessionLaunchEnv,
  type AgentSessionPurpose,
  type AgentSessionRecord
} from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { isAgentSessionLaunchArgs } from '../../../../shared/agent-session/lifecycle/records/agent-session-launch-args'
import { normalizeAgentSessionConversationName } from '../../../../shared/agent-session/conversation-naming/agent-session-conversation-name'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/structured-agent-session-projection'
import { protectedSessionIds, protectedSessionTabIds } from './agent-session-records-changed'
import { isReadableAgentSessionStoreTab } from './agent-session-store-row-rules'
import type { AgentSessionStoreState } from './agent-session-store-state'
import type { AgentSessionTabTable } from './agent-session-tab-table'

export type AgentSessionRecordIdentity = Pick<
  AgentSessionRecord,
  | 'sessionId'
  | 'location'
  | 'provider'
  | 'accountHome'
  | 'purpose'
  | 'options'
  | 'launchArgs'
  | 'launchDirectory'
  | 'forkedFrom'
  | 'conversationName'
  | 'conversationNameSource'
>

export function agentSessionRecordIdentityFields(
  identity: AgentSessionRecordIdentity,
  now: number
) {
  // Wire options carry permission mode; records store it separately.
  const { [AGENT_CHAT_PERMISSION_MODE_OPTION_ID]: permissionMode, ...options } =
    identity.options ?? {}
  const conversationName = normalizeAgentSessionConversationName(identity.conversationName)
  return {
    schemaVersion: AGENT_SESSION_RECORD_SCHEMA_VERSION,
    sessionId: identity.sessionId,
    location: identity.location,
    provider: identity.provider,
    accountHome: identity.accountHome,
    ...(identity.purpose ? { purpose: identity.purpose } : {}),
    ...(identity.forkedFrom ? { forkedFrom: identity.forkedFrom } : {}),
    ...(Object.keys(options).length > 0 ? { options } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(identity.launchArgs ? { launchArgs: [...identity.launchArgs] } : {}),
    // /clear retains its tab and launch directory.
    ...(identity.launchDirectory ? { launchDirectory: identity.launchDirectory } : {}),
    ...(conversationName ? { conversationName } : {}),
    ...(conversationName && identity.conversationNameSource
      ? { conversationNameSource: identity.conversationNameSource }
      : {}),
    createdAt: now,
    updatedAt: now
  }
}

/** An empty handle chain starts a fresh conversation on first send rather than resuming one. */
export function foundAgentSessionRecord(
  identity: AgentSessionRecordIdentity,
  lease: { claimKeyId: string; now: number }
): AgentSessionRecord {
  return {
    ...agentSessionRecordIdentityFields(identity, lease.now),
    providerHandleChain: [],
    lease: {
      sessionId: identity.sessionId,
      runtimeKind: 'native',
      // Wire expected fences must be positive; zero cannot represent a founded record.
      runtimeFence: AGENT_SESSION_FOUNDING_FENCE,
      handoffStage: null,
      provenHandleLinkId: null,
      ownerProcess: null,
      reservedSpawnToken: null,
      leaseDeadlineAt: lease.now,
      lastRenewedAt: lease.now,
      handoffOperationId: null,
      claimKeyId: lease.claimKeyId,
      claimStatus: 'released',
      unreconciled: false,
      deathEvidence: null
    }
  }
}

export function assertProtectedSessionTabUnheld(
  state: AgentSessionStoreState,
  tabId: string | undefined,
  sessionId?: string
): void {
  if (
    (tabId !== undefined && protectedSessionTabIds(state).has(tabId)) ||
    (sessionId !== undefined && protectedSessionIds(state).has(sessionId))
  ) {
    throw agentSessionRefusalError('agent_session_conflict', { reason: 'tabIdTaken' })
  }
}

export function assertReservedSessionTabUnheld(
  state: AgentSessionStoreState,
  request: {
    sessionId: string
    surfaceTabId?: string
    expectedFence: number | null
    purpose?: string
  }
): void {
  const tabId =
    request.surfaceTabId ??
    (request.expectedFence === null && request.purpose !== 'inline-chat'
      ? structuredAgentSessionTabId(request.sessionId)
      : undefined)
  if (tabId !== undefined) {
    assertProtectedSessionTabUnheld(state, tabId, request.sessionId)
  }
}

export function assertNoProtectedSessionTabsClaimed(
  state: AgentSessionStoreState,
  table: AgentSessionTabTable | null
): void {
  if (!table) {
    return
  }
  const protectedTabs = protectedSessionTabIds(state)
  const protectedSessions = protectedSessionIds(state)
  for (const [tabId, sessionId] of table.entries()) {
    if (!isReadableAgentSessionStoreTab({ tabId, sessionId })) {
      throw agentSessionRefusalError('agent_session_operation_invalid', {
        reason: 'requestMalformed'
      })
    }
    if (protectedTabs.has(tabId) || protectedSessions.has(sessionId)) {
      throw agentSessionRefusalError('agent_session_conflict', { reason: 'tabIdTaken' })
    }
  }
}

export function validateAgentSessionReservationInput(request: {
  launchEnv?: AgentSessionLaunchEnv
  launchArgs?: AgentSessionLaunchArgs
  options?: Readonly<Record<string, string>>
  purpose?: AgentSessionPurpose
}): void {
  if (request.launchEnv && !isAgentSessionLaunchEnv(request.launchEnv)) {
    throw new Error('agent_session_launch_env_invalid')
  }
  if (request.launchArgs && !isAgentSessionLaunchArgs(request.launchArgs)) {
    throw new Error('agent_session_launch_args_invalid')
  }
  if (request.options && !isAgentSessionOptions(request.options)) {
    throw new Error('agent_session_options_invalid')
  }
  if (request.purpose !== undefined && !isAgentSessionPurpose(request.purpose)) {
    throw new Error('agent_session_purpose_invalid')
  }
}
