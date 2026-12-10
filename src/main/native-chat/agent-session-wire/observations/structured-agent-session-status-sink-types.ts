import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionStatusSummary } from '../../../../shared/agent-session/agent-session-wire'
import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import type { AgentChildWorkRecord } from '../../../../shared/agent-status/child-work/agent-status-child-work'
import type { AgentChildWorkReconcileOutcome } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence-admission'
import type { AgentChildWorkView } from '../../../../shared/agent-status/child-work/agent-status-child-work-view'
import type { AgentStatusStructuredSessionSubject } from '../../../../shared/agent-status/contracts/agent-status-subject'
import type {
  StructuredChildWorkAuthority,
  StructuredCommandDetailSlot
} from '../command-details/structured-command-detail-slots'

export type StructuredCommandDetailRecord = {
  record: AgentChildWorkRecord
  slot: StructuredCommandDetailSlot | undefined
}

export type StructuredAgentSessionStatusPublisher = {
  publish: (
    summary: AgentSessionStatusSummary,
    subject: AgentStatusStructuredSessionSubject
  ) => void
  forget: (subject: AgentStatusStructuredSessionSubject) => void
}

export type StructuredAgentSessionStatusSink = StructuredAgentSessionStatusPublisher & {
  withSavedStatusGroup?: (visit: (sink: StructuredAgentSessionStatusPublisher) => void) => void
  /** Address evidence by the parent row’s landed subject. */
  /** `authority`: only a current bound Codex producer at the conversation's owner fence. */
  publishChildWork?: (
    subject: AgentStatusStructuredSessionSubject,
    evidence: AgentChildWorkEvidence[],
    provider: AgentSessionRecord['provider'],
    authority?: StructuredChildWorkAuthority
  ) => AgentChildWorkReconcileOutcome | null | void
  readChildWork?: (subject: AgentStatusStructuredSessionSubject) => AgentChildWorkView[]
  /** Includes host-only facts omitted from views. */
  readChildWorkRecords?: (subject: AgentStatusStructuredSessionSubject) => AgentChildWorkRecord[]
  readChildWorkHandles?: (subject: AgentStatusStructuredSessionSubject) => ReadonlySet<string>
  /** One child of this exact parent by its indexed ID, with its private exact command if any. */
  readCommandDetail?: (
    subject: AgentStatusStructuredSessionSubject,
    childWorkId: string
  ) => StructuredCommandDetailRecord | null
}

export type CapturedChildWorkStops = {
  current: (handleId: string) => boolean
  acknowledge: (evidence: readonly AgentChildWorkEvidence[]) => void
}
