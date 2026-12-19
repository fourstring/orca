import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionJournalIdentity } from '../../../../shared/agent-session/journal/agent-session-journal-identity'
import type { AgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'

export type StructuredAgentSessionConversationCopyInput = {
  record?: AgentSessionRecord
  checkpoint?: {
    selectedItemId: string
    settled: boolean
    latest?: boolean
    beforeMessage?: { sessionId: string; uuid: string }
    throughMessage?: { sessionId: string; uuid: string }
    rootMessage?: { sessionId: string; uuid: string }
    turnId?: string
    antigravityStepIndex?: number
    antigravityTurnEndItemId?: string
    antigravityTurnFingerprint?: {
      rootUserTurnOrdinal: number
      subTurnOrdinal?: number
      userPrefix: string
      assistantPrefix: string
    }
  }
  title?: string
  signal?: AbortSignal
  identity: AgentSessionJournalIdentity
  /** Destination chat session ID when forking into a new Orca chat; absent for CLI copies. */
  targetSessionId?: string
  providerSessionId: string
  accountHome: AgentSessionAccountHome
}
