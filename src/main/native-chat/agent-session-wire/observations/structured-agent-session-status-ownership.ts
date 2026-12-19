import type {
  AgentSessionExecutionLocation,
  AgentSessionRecord
} from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionStatusSummary } from '../../../../shared/agent-session/agent-session-wire'
import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import type { AgentChildWorkRecord } from '../../../../shared/agent-status/child-work/agent-status-child-work'
import type { AgentChildWorkReconcileOutcome } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence-admission'
import type { AgentChildWorkView } from '../../../../shared/agent-status/child-work/agent-status-child-work-view'
import {
  parseAgentStatusSubject,
  serializeAgentStatusSubject,
  type AgentStatusStructuredSessionSubject
} from '../../../../shared/agent-status/contracts/agent-status-subject'
import {
  StructuredAgentSessionOpenChildWork,
  type ChildWorkLifetimeToken
} from './structured-agent-session-open-child-work'
import type { StructuredAgentSessionChildWorkProducer } from './structured-agent-session-subagent-rows'
import type {
  StatusFeedSession,
  StructuredAgentSessionStatusFeedDeps
} from './structured-agent-session-status-feed-deps'
import type {
  StructuredChildWorkAuthority,
  StructuredCommandDetailSlot
} from '../command-details/structured-command-detail-slots'

type Subject = AgentStatusStructuredSessionSubject
type Deps = StructuredAgentSessionStatusFeedDeps

export type StructuredCommandDetailRecord = {
  record: AgentChildWorkRecord
  slot: StructuredCommandDetailSlot | undefined
}

export type StructuredAgentSessionStatusPublisher = {
  publish: (summary: AgentSessionStatusSummary, subject: Subject) => void
  forget: (subject: Subject) => void
}

export type StructuredAgentSessionStatusSink = StructuredAgentSessionStatusPublisher & {
  withSavedStatusGroup?: (visit: (sink: StructuredAgentSessionStatusPublisher) => void) => void
  /** Address evidence by the parent row’s landed subject; `authority` requires a current bound Codex producer at the owner fence. */
  publishChildWork?: (
    subject: Subject,
    evidence: AgentChildWorkEvidence[],
    provider: AgentSessionRecord['provider'],
    authority?: StructuredChildWorkAuthority
  ) => AgentChildWorkReconcileOutcome | null | void
  readChildWork?: (subject: Subject) => AgentChildWorkView[]
  /** Includes host-only facts omitted from views. */
  readChildWorkRecords?: (subject: Subject) => AgentChildWorkRecord[]
  readChildWorkHandles?: (subject: Subject) => ReadonlySet<string>
  /** One child of this exact parent by its indexed ID, with its private exact command if any. */
  readCommandDetail?: (
    subject: Subject,
    childWorkId: string
  ) => StructuredCommandDetailRecord | null
}

export type CapturedChildWorkStops = {
  current: (handleId: string) => boolean
  acknowledge: (evidence: readonly AgentChildWorkEvidence[]) => void
}

/** Retain addresses through record removal for final callbacks. */
export class StructuredAgentSessionStatusOwnership {
  private readonly subjects = new Map<string, Subject>()
  // Retain failed-publish addresses for cleanup, but only returned publication proves landing.
  private readonly landed = new Set<string>()
  private readonly open = new StructuredAgentSessionOpenChildWork()

  /** The producer authority of the delivery being admitted right now, in this same stack only. */
  private authority: StructuredChildWorkAuthority | undefined

  constructor(private readonly deps: () => Pick<Deps, 'statusSink' | 'onSubjectForgotten'>) {}

  private readonly sink = (): StructuredAgentSessionStatusSink | undefined =>
    this.deps().statusSink?.()

  private readonly landedSubject = (sessionId: string): Subject | undefined =>
    this.landed.has(sessionId) ? this.subjects.get(sessionId) : undefined

  matchesLocation(sessionId: string, location: AgentSessionExecutionLocation): boolean {
    const subject = this.subjects.get(sessionId)
    return (
      this.landed.has(sessionId) &&
      subject?.executionHostId === location.executionHostId &&
      subject.wslDistro === location.wslDistro &&
      subject.workspaceId === location.workspaceId &&
      subject.workspaceKind === location.workspaceKind
    )
  }

  publish(
    summary: AgentSessionStatusSummary,
    location?: AgentSessionExecutionLocation,
    sink: StructuredAgentSessionStatusPublisher | undefined = this.sink()
  ): void {
    if (
      summary.purpose === 'inline-chat' ||
      !sink ||
      (!location && !this.subjects.has(summary.sessionId))
    ) {
      return
    }
    const subject = location
      ? parseAgentStatusSubject({
          ...location,
          kind: 'structured-session',
          sessionId: summary.sessionId
        })
      : this.subjects.get(summary.sessionId)
    if (!subject || subject.kind !== 'structured-session') {
      throw new Error('Structured status requires its full trusted execution location')
    }
    const previous = this.subjects.get(summary.sessionId)
    const relocated =
      previous && serializeAgentStatusSubject(previous) !== serializeAgentStatusSubject(subject)
    if (relocated) {
      sink.forget(previous)
    }
    this.subjects.set(summary.sessionId, subject)
    this.landed.delete(summary.sessionId)
    // Once forget succeeded the old children are gone: readers re-derive availability even when
    // publishing the new subject throws (it then stays not landed).
    const forgotten = relocated ? this.deps().onSubjectForgotten : undefined
    try {
      sink.publish(summary, subject)
      this.landed.add(summary.sessionId)
    } finally {
      forgotten?.(summary.sessionId)
    }
  }

  /** Publish children only after parent landing; track all provider edges independently of display admission. */
  publishChildWork(
    sessionId: string,
    evidence: AgentChildWorkEvidence[],
    provider: AgentSessionRecord['provider']
  ): void {
    this.open.observe(sessionId, evidence)
    this.deliverChildWork(sessionId, evidence, provider)
  }

  establish(
    sessionId: string,
    location: AgentSessionExecutionLocation,
    provider: AgentSessionRecord['provider'],
    now: number,
    purpose?: AgentSessionRecord['purpose']
  ): void {
    if (purpose === 'inline-chat' || this.matchesLocation(sessionId, location)) {
      return
    }
    this.publish(
      {
        sessionId,
        workspaceId: location.workspaceId,
        agent: provider,
        ...(purpose ? { purpose } : {}),
        status: null,
        latestPrompt: '',
        runtimePermission: null,
        updatedAt: now
      },
      location
    )
  }

  publishChildWorkAfterWrites(
    deps: StructuredAgentSessionStatusFeedDeps,
    sessionId: string,
    evidence: AgentChildWorkEvidence[],
    producer: StructuredAgentSessionChildWorkProducer | undefined,
    publish: (session: StatusFeedSession, drained: boolean) => void
  ): void {
    const session = deps.sessions.get(sessionId)
    if (!session) {
      return
    }
    // Capture the transition now. Later evidence can arrive before these writes land.
    const wasOpen = this.open.hasOpen(sessionId)
    this.open.observe(sessionId, evidence)
    const drained = wasOpen && !this.open.hasOpen(sessionId)
    const apply = (boundFence?: number) => {
      if (deps.sessions.get(sessionId) !== session || deps.rowRetired?.(sessionId)) {
        return
      }
      const { location, provider } = session.params
      const conversation = deps.getConversation(sessionId)
      if (conversation?.purpose !== 'inline-chat') {
        try {
          this.establish(sessionId, location, provider, deps.now(), conversation?.purpose)
        } catch (error) {
          deps.logger.warn('status sink publish failed', {
            scope: 'status-sink-publish',
            sessionId,
            error
          })
        }
      }
      // Never stamp a fence on an unfenced, synthetic, replaced or late producer callback.
      this.authority =
        boundFence !== undefined &&
        boundFence > 0 &&
        provider === 'codex' &&
        conversation?.currentFence === boundFence &&
        this.matchesLocation(sessionId, location)
          ? { fence: boundFence }
          : undefined
      try {
        publish(session, drained)
      } finally {
        this.authority = undefined
      }
    }
    if (producer?.publishChildWork) {
      producer.publishChildWork(evidence, (_journal, fence) => apply(fence))
    } else {
      apply()
    }
  }

  deliverChildWork(
    sessionId: string,
    evidence: AgentChildWorkEvidence[],
    provider: AgentSessionRecord['provider']
  ): void {
    const subject = this.landedSubject(sessionId)
    if (subject) {
      this.sink()?.publishChildWork?.(subject, evidence, provider, this.authority)
    }
  }

  admitChildWork(
    deps: StructuredAgentSessionStatusFeedDeps,
    sessionId: string,
    session: StatusFeedSession,
    evidence: AgentChildWorkEvidence[],
    producer?: StructuredAgentSessionChildWorkProducer
  ): boolean {
    try {
      this.deliverChildWork(sessionId, evidence, session.params.provider)
    } catch (error) {
      deps.logger.warn('child work publish failed', {
        scope: 'child-work-publish',
        sessionId,
        error
      })
      return false
    }
    try {
      deps.onChildWorkChanged?.(sessionId, producer)
    } catch (error) {
      deps.logger.warn('child work observer failed', {
        scope: 'child-work-observer',
        sessionId,
        error
      })
    }
    return true
  }

  /** Capture lifetimes before provider awaits so Stop cannot close replacement runs. */
  captureChildWorkStops(sessionId: string, handleIds: readonly string[]): CapturedChildWorkStops {
    const captured = new Map<string, ChildWorkLifetimeToken | undefined>(
      handleIds.map((handleId) => [handleId, this.open.capture(sessionId, handleId)])
    )
    return {
      current: (handleId) =>
        captured.has(handleId) && this.open.matches(sessionId, handleId, captured.get(handleId)),
      acknowledge: (evidence) => {
        for (const edge of evidence) {
          if (edge.type === 'stop-acknowledged') {
            const token = captured.get(edge.handleId)
            if (token) {
              this.open.stopped(sessionId, edge.handleId, token)
            }
          }
        }
      }
    }
  }

  childWorkOpen(sessionId: string, filter?: 'non-agent'): boolean {
    return this.open.hasOpen(sessionId, filter)
  }

  /** Includes provider work rejected by display storage. */
  childWorkIncomplete(sessionId: string): boolean {
    const open = this.open.handles(sessionId)
    if (!open) {
      return false
    }
    const read = this.sink()?.readChildWorkHandles
    if (!read) {
      return true
    }
    const subject = this.landedSubject(sessionId)
    const recorded = subject ? read(subject) : new Set<string>()
    return [...open].some((handleId) => !recorded.has(handleId))
  }

  /** No parent landing means no stored children to read. */
  readChildWork(sessionId: string): AgentChildWorkView[] | undefined {
    const subject = this.landedSubject(sessionId)
    return subject ? this.sink()?.readChildWork?.(subject) : undefined
  }

  readChildWorkRecords(sessionId: string): AgentChildWorkRecord[] | undefined {
    const subject = this.landedSubject(sessionId)
    return subject ? this.sink()?.readChildWorkRecords?.(subject) : undefined
  }

  /** No parent landing means no stored child to read. */
  readCommandDetail(sessionId: string, childWorkId: string): StructuredCommandDetailRecord | null {
    const subject = this.landedSubject(sessionId)
    try {
      return subject ? (this.sink()?.readCommandDetail?.(subject, childWorkId) ?? null) : null
    } catch {
      // An unreadable store proves nothing: no exact command.
      return null
    }
  }

  forget(sessionId: string): void {
    this.open.forget(sessionId)
    const subject = this.subjects.get(sessionId)
    if (!subject) {
      return
    }
    this.landed.delete(sessionId)
    this.sink()?.forget(subject)
    this.subjects.delete(sessionId)
    this.deps().onSubjectForgotten?.(sessionId)
  }
}
