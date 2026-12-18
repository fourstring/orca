import {
  agentSessionExecutionLocationsEqual,
  type AgentSessionExecutionLocation,
  type AgentSessionRecord
} from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { agentSessionLeaseIsReleased } from '../../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
import { setAgentSessionTabVisibility } from './agent-session-tab-table'
import { clearSuccessor } from './agent-session-sender-identity-revision'
import type { AgentSessionStoreState } from './agent-session-store-state'
import type { DeletedChat } from '../../../native-chat/chat-deletion/deleted-chats'

/** Restricts a forget operation to records matching the caller's authorized purpose inside the writer transaction. */
export type AgentSessionForgetPurposePolicy = 'inline-chat-only' | 'exclude-inline-chat'

function matchesForgetPurposePolicy(
  purpose: AgentSessionRecord['purpose'],
  policy: AgentSessionForgetPurposePolicy | undefined
): boolean {
  if (policy === 'inline-chat-only') {
    return purpose === 'inline-chat'
  }
  if (policy === 'exclude-inline-chat') {
    return purpose !== 'inline-chat'
  }
  return true
}

/** A chat to delete for good, if it is still where the caller saw it and nobody used it since `idleBefore`. */
export type AgentSessionIdleForget = {
  sessionId: string
  location: AgentSessionExecutionLocation
  idleBefore: number
  purposePolicy?: AgentSessionForgetPurposePolicy
}

/**
 * When the user last started or used the chat. Not `updatedAt` or the lease's renewal: every launch's
 * lease reconciliation moves both without anyone touching the chat. The journal adds its activity.
 */
export function agentSessionRecordLastUsedAt(record: AgentSessionRecord): number {
  return Math.max(record.createdAt, record.lastTurn?.at ?? 0)
}

/** Deletes the record and its tab when no owner holds it; false keeps it. The writer checks the journal first. */
export function forgetIdleAgentSessionRecord(
  state: AgentSessionStoreState,
  forget: AgentSessionIdleForget & { tabless?: boolean },
  legacyTabIds: readonly string[]
): boolean {
  const record = state.records.get(forget.sessionId)
  // A /clear continuation takes its identity from this chat, so this one goes only after it.
  const successor = clearSuccessor(record)
  if (
    !record ||
    !matchesForgetPurposePolicy(record.purpose, forget.purposePolicy) ||
    !agentSessionExecutionLocationsEqual(record.location, forget.location) ||
    !agentSessionLeaseIsReleased(record.lease) ||
    record.lastTurn?.state === 'open' ||
    agentSessionRecordLastUsedAt(record) > forget.idleBefore ||
    (successor !== null && (state.records.has(successor) || state.unreadableRecords.has(successor)))
  ) {
    return false
  }
  // A tabless chat's writer never loaded the tab index, which then stays exactly as saved.
  if (!(forget.tabless === true && state.sessionTabs === null)) {
    setAgentSessionTabVisibility(state, forget.sessionId, false, undefined, legacyTabIds)
  }
  state.records.delete(forget.sessionId)
  return true
}

export const DeleteAdmission = {
  revoked: 0,
  open: 1,
  committing: 2,
  committed: 3,
  aborted: 4,
  committingRevoked: 5
} as const

export class DeleteAdmissionBatch {
  readonly guards: Int32Array[] = []
  private readonly sealed: Int32Array[] = []

  seal(): boolean {
    const uniqueFences = [...new Set(this.guards)]
    const { open, committing } = DeleteAdmission
    if (uniqueFences.some((fence) => Atomics.load(fence, 0) !== open)) {
      return false
    }
    for (const fence of uniqueFences) {
      if (Atomics.compareExchange(fence, 0, open, committing) !== open) {
        return false
      }
      this.sealed.push(fence)
    }
    return true
  }

  settle(
    state:
      | typeof DeleteAdmission.open
      | typeof DeleteAdmission.committed
      | typeof DeleteAdmission.aborted
  ): void {
    const { open, committing, aborted } = DeleteAdmission
    for (const fence of this.sealed) {
      if (state !== open) {
        Atomics.store(fence, 0, state)
      } else if (Atomics.compareExchange(fence, 0, committing, open) !== committing) {
        Atomics.store(fence, 0, aborted)
      }
    }
    this.sealed.length = 0
  }
}

export type AgentSessionInlineChatCommitGuard = {
  readonly targetSessionId: string
  readonly dbPath: string
  readonly expectedDbCreatedAt: number
  readonly expectedFileIdentity?: string | null
  readonly mode: 'absent' | 'exact-thread'
  readonly expectedThreadId?: string
  readonly expectedAnchorId?: string
  readonly admissionFence?: Int32Array
}

export type AgentSessionChatForgetGuards = {
  readonly purposePolicy?: AgentSessionForgetPurposePolicy
  readonly singleSessionOnly?: boolean
  readonly inlineChatGuard?: AgentSessionInlineChatCommitGuard
  readonly orphanGuard?: {
    readonly expectedCreatedAt: number
    readonly expectedUpdatedAt: number
    readonly minCreatedAtExclusive: number
    readonly maxLastUsedAtInclusive: number
  }
}

/** A whole chat to delete for good: every session of its /clear lineage, and the agent
 *  conversations it held, which Orca then never lists or adopts again. */
export type AgentSessionChatForget = Readonly<DeletedChat> & AgentSessionChatForgetGuards

export function matchesInlineChatTarget(
  guard: AgentSessionInlineChatCommitGuard,
  { sessionIds, chatId }: Pick<AgentSessionChatForget, 'sessionIds' | 'chatId'>
): boolean {
  return (
    typeof guard.targetSessionId === 'string' &&
    guard.targetSessionId.length > 0 &&
    sessionIds.length === 1 &&
    sessionIds[0] === guard.targetSessionId &&
    chatId === guard.targetSessionId
  )
}

/** Deletes every record of the chat and its tabs, or none: each lease must be released, and a /clear
 *  continuation outside the set keeps the chat it came from. A saved open turn doesn't refuse: a
 *  quit mid-turn leaves one for good, and the caller's lanes already prove nothing runs. */
export function forgetAgentSessionChat(
  state: AgentSessionStoreState,
  forget: AgentSessionChatForget,
  legacyTabIds: readonly string[]
): boolean {
  const ids = new Set(forget.sessionIds)
  const { orphanGuard } = forget
  if (
    (forget.singleSessionOnly === true && ids.size !== 1) ||
    (forget.inlineChatGuard && !matchesInlineChatTarget(forget.inlineChatGuard, forget))
  ) {
    return false
  }
  for (const sessionId of ids) {
    const record = state.records.get(sessionId)
    const successor = clearSuccessor(record)
    if (
      !record ||
      !matchesForgetPurposePolicy(record.purpose, forget.purposePolicy) ||
      !agentSessionLeaseIsReleased(record.lease) ||
      (orphanGuard &&
        !(
          record.createdAt === orphanGuard.expectedCreatedAt &&
          record.updatedAt === orphanGuard.expectedUpdatedAt &&
          record.createdAt > orphanGuard.minCreatedAtExclusive &&
          agentSessionRecordLastUsedAt(record) <= orphanGuard.maxLastUsedAtInclusive &&
          record.lastTurn?.state !== 'open'
        )) ||
      (forget.singleSessionOnly === true && successor !== null) ||
      (successor !== null &&
        !ids.has(successor) &&
        (state.records.has(successor) || state.unreadableRecords.has(successor)))
    ) {
      return false
    }
  }
  for (const sessionId of ids) {
    setAgentSessionTabVisibility(state, sessionId, false, undefined, legacyTabIds)
    state.records.delete(sessionId)
  }
  return true
}
