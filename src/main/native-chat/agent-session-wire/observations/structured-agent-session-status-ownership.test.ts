import { describe, expect, it, vi } from 'vitest'
import type { AgentSessionStatusSummary } from '../../../../shared/agent-session/agent-session-wire'
import type { AgentSessionConversationView } from '../../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { AgentChildWorkEvidence } from '../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import type { StructuredAgentSessionStatusFeedDeps } from './structured-agent-session-status-feed-deps'
import {
  StructuredAgentSessionStatusOwnership,
  type StructuredAgentSessionStatusSink
} from './structured-agent-session-status-ownership'

const FIRST = {
  executionHostId: 'local',
  wslDistro: null,
  workspaceId: '/w1',
  workspaceKind: 'folder'
} as const
const MOVED = { ...FIRST, workspaceId: '/w2' } as const

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double; publish reads only sessionId here
const summary = { sessionId: 'session-1' } as AgentSessionStatusSummary

function setup(publish: StructuredAgentSessionStatusSink['publish']) {
  const forget = vi.fn()
  const onSubjectForgotten = vi.fn()
  const sink: StructuredAgentSessionStatusSink = { publish, forget }
  const ownership = new StructuredAgentSessionStatusOwnership(() => ({
    statusSink: () => sink,
    onSubjectForgotten
  }))
  return { ownership, forget, onSubjectForgotten }
}

describe('structured status relocation', () => {
  it('tells readers the old subject is gone after a relocation', () => {
    const { ownership, forget, onSubjectForgotten } = setup(() => {})
    ownership.publish(summary, FIRST)
    expect(onSubjectForgotten).not.toHaveBeenCalled()
    ownership.publish(summary, MOVED)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(onSubjectForgotten).toHaveBeenCalledWith('session-1')
  })

  it('still tells readers when publishing the relocated subject throws, and leaves it not landed', () => {
    let fail = false
    const { ownership, forget, onSubjectForgotten } = setup(() => {
      if (fail) {
        throw new Error('publish failed')
      }
    })
    ownership.publish(summary, FIRST)
    fail = true
    expect(() => ownership.publish(summary, MOVED)).toThrow('publish failed')
    expect(forget).toHaveBeenCalledTimes(1)
    expect(onSubjectForgotten).toHaveBeenCalledWith('session-1')
    expect(ownership.matchesLocation('session-1', MOVED)).toBe(false)
  })
})

describe('inline-chat status sink and child-work isolation', () => {
  it('never lands inline-chat parent rows or child subagent work in statusSink', () => {
    const publishedParents: string[] = []
    const publishedChildWork: string[] = []
    const sink: StructuredAgentSessionStatusSink = {
      publish: (published) => {
        publishedParents.push(published.sessionId)
      },
      forget: () => {},
      publishChildWork: (subject) => {
        publishedChildWork.push(subject.sessionId)
      }
    }
    const ownership = new StructuredAgentSessionStatusOwnership(() => ({
      statusSink: () => sink
    }))

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test double; publish reads only sessionId and purpose here
    const inlineSummary = {
      sessionId: 'inline-1',
      purpose: 'inline-chat'
    } as AgentSessionStatusSummary
    ownership.publish(inlineSummary, FIRST)
    expect(publishedParents).toEqual([])
    expect(ownership.matchesLocation('inline-1', FIRST)).toBe(false)

    const evidence: AgentChildWorkEvidence[] = [
      {
        type: 'live',
        observedAt: 1_800_000_000_000,
        child: {
          handle: { idKind: 'task_id', id: 'subagent-1' },
          kind: 'agent',
          residency: 'foreground',
          state: 'working',
          stoppable: true
        }
      }
    ]
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow session fixture for child-work establishment isolation test
    const session = {
      params: { location: FIRST, provider: 'claude' as const }
    } as NonNullable<ReturnType<StructuredAgentSessionStatusFeedDeps['sessions']['get']>>
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow status feed deps fixture exercising child-work isolation for inline-chat.
    const deps = {
      sessions: new Map([['inline-1', session]]),
      getConversation: () =>
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow conversation fixture carrying purpose and fence
        ({
          sessionId: 'inline-1',
          purpose: 'inline-chat',
          currentFence: 1
        }) as AgentSessionConversationView,
      rowRetired: () => false,
      now: () => 1_800_000_000_000,
      logger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }
    } as unknown as StructuredAgentSessionStatusFeedDeps

    let admitted = false
    ownership.publishChildWorkAfterWrites(deps, 'inline-1', evidence, undefined, (liveSession) => {
      admitted = ownership.admitChildWork(deps, 'inline-1', liveSession, evidence)
    })

    expect(admitted).toBe(true)
    expect(ownership.childWorkOpen('inline-1')).toBe(true)
    expect(ownership.matchesLocation('inline-1', FIRST)).toBe(false)
    expect(ownership.readChildWork('inline-1')).toBeUndefined()
    expect(publishedParents).toEqual([])
    expect(publishedChildWork).toEqual([])
  })
})
