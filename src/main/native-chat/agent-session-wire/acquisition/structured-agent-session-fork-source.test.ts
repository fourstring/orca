import { afterEach, describe, expect, it } from 'vitest'
import type { AgentJournalSnapshot } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import {
  AGENT_SESSION_RECORD_SCHEMA_VERSION,
  type AgentSessionExecutionLocation,
  type AgentSessionRecord
} from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { isAgentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import {
  observeAcpCheckpointForkUnsupported,
  resetAcpCheckpointForkUnsupportedForTest
} from '../../../acp/capabilities/acp-fork-support'
import {
  admitStructuredAgentSessionFork,
  type StructuredAgentSessionForkHost
} from './structured-agent-session-fork-source'

afterEach(() => {
  resetAcpCheckpointForkUnsupportedForTest('antigravity')
})

const LOCATION: AgentSessionExecutionLocation = {
  executionHostId: 'local',
  wslDistro: null,
  workspaceId: 'w1',
  workspaceKind: 'git-worktree'
}

function makeRecord(): AgentSessionRecord {
  return {
    schemaVersion: AGENT_SESSION_RECORD_SCHEMA_VERSION,
    sessionId: 'src-chat',
    provider: 'antigravity',
    location: LOCATION,
    launchDirectory: '/tmp/ws',
    accountHome: { variable: 'GEMINI_HOME', path: '/tmp/.gemini' },
    providerHandleChain: [
      {
        linkId: 'l1',
        handle: {
          transport: 'acp',
          agent: 'antigravity',
          nativeId: '11111111-1111-4111-8111-111111111111'
        },
        origin: 'created' as const,
        mintedAtFence: 1,
        observedAt: 1
      }
    ],
    lease: {
      sessionId: 'src-chat',
      runtimeKind: 'native',
      runtimeFence: 1,
      handoffStage: null,
      provenHandleLinkId: 'l1',
      ownerProcess: null,
      reservedSpawnToken: null,
      leaseDeadlineAt: 0,
      lastRenewedAt: 0,
      handoffOperationId: null,
      claimKeyId: 'k1',
      claimStatus: 'released',
      unreconciled: false,
      deathEvidence: null
    },
    createdAt: 1,
    updatedAt: 1
  }
}

function makeSnapshot(turn2State: 'running' | 'completed'): AgentJournalSnapshot {
  return {
    sessionId: 'src-chat',
    cursor: { epoch: 'e1', sequence: 6 },
    submissions: [],
    items: [
      {
        itemId: 'u1',
        sequence: 1,
        revision: 1,
        observedAt: 1,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'turn 1' }] }
      },
      {
        itemId: 't1',
        sequence: 2,
        revision: 1,
        observedAt: 2,
        body: { kind: 'turn', turnId: 't1', userItemId: 'u1', state: 'completed' }
      },
      {
        itemId: 'a1',
        sequence: 3,
        revision: 1,
        observedAt: 3,
        turnScope: { kind: 'turn', turnItemId: 't1' },
        body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'reply 1' }] }
      },
      {
        itemId: 'u2',
        sequence: 4,
        revision: 1,
        observedAt: 4,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'turn 2' }] }
      },
      {
        itemId: 't2',
        sequence: 5,
        revision: 1,
        observedAt: 5,
        body: { kind: 'turn', turnId: 't2', userItemId: 'u2', state: turn2State }
      },
      {
        itemId: 'a2',
        sequence: 6,
        revision: 1,
        observedAt: 6,
        turnScope: { kind: 'turn', turnItemId: 't2' },
        body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'reply 2' }] }
      }
    ]
  }
}

function makeHost(state: {
  snapshot: AgentJournalSnapshot
  admissions: number
  submissionsToken: string
  compareSubmissionsCalls: boolean[]
}): StructuredAgentSessionForkHost {
  const record = makeRecord()
  return {
    forkBoundary: async (_sessionId, _throughItemId, _anchor, compareSubmissions) => {
      state.compareSubmissionsCalls.push(Boolean(compareSubmissions))
      return {
        snapshot: state.snapshot,
        submissionsToken: compareSubmissions ? state.submissionsToken : null
      }
    },
    deps: {
      store: {
        selectWritableRecord: () => ({ kind: 'writable', record }),
        requireWritableRecord: () => record,
        getRecord: () => record,
        admittedSendCount: () => state.admissions
      },
      agents: {
        capabilities: () => ({ fork: 'checkpoint' })
      },
      adapter: {
        copyConversation: async () => ({ sessionId: 'new-sess' })
      },
      resolveWorkspacePath: async () => '/tmp/ws',
      resolveLaunchEnv: async () => ({})
    }
  }
}

const envelope = {
  sessionId: 'child-chat',
  clientOperationId: 'op-1',
  expectedRuntimeFence: null,
  payloadFingerprint: 'fp-1'
}

describe('admitStructuredAgentSessionFork (Antigravity tip/checkpoint guards)', () => {
  it('refuses unsettled latest Antigravity turn with turnActive even when declared fork is checkpoint', async () => {
    const host = makeHost({
      snapshot: makeSnapshot('running'),
      admissions: 2,
      submissionsToken: 'tok-1',
      compareSubmissionsCalls: []
    })
    let caught: unknown
    try {
      await admitStructuredAgentSessionFork({
        host,
        sessionId: 'src-chat',
        throughItemId: 'a2',
        agent: 'antigravity',
        location: LOCATION,
        envelope
      })
    } catch (error) {
      caught = error
    }
    expect(isAgentSessionRefusalError(caught)).toBe(true)
    if (isAgentSessionRefusalError(caught)) {
      expect(caught.refusal.details?.reason).toBe('turnActive')
    }
  })

  it('uses tip proof & rejects concurrent sends/submissions in requireCurrent for latest Antigravity forks', async () => {
    const state: {
      snapshot: AgentJournalSnapshot
      admissions: number
      submissionsToken: string
      compareSubmissionsCalls: boolean[]
    } = {
      snapshot: makeSnapshot('completed'),
      admissions: 2,
      submissionsToken: 'tok-1',
      compareSubmissionsCalls: []
    }
    const admitted = await admitStructuredAgentSessionFork({
      host: makeHost(state),
      sessionId: 'src-chat',
      throughItemId: 'a2',
      agent: 'antigravity',
      location: LOCATION,
      envelope
    })
    expect(admitted.proof.capability).toBe('tip')
    expect(admitted.proof.submissionsToken).toBe('tok-1')
    expect(state.compareSubmissionsCalls.every(Boolean)).toBe(true)

    // A concurrent send or submission change must fail requireCurrent().
    state.submissionsToken = 'tok-2'
    await expect(admitted.requireCurrent()).rejects.toMatchObject({
      refusal: {
        code: 'agent_session_operation_invalid',
        message: expect.stringMatching(/source context changed/)
      }
    })

    state.submissionsToken = 'tok-1'
    state.admissions = 3
    await expect(admitted.requireCurrent()).rejects.toMatchObject({
      refusal: {
        code: 'agent_session_operation_invalid',
        message: expect.stringMatching(/source context changed/)
      }
    })
  })

  it('admits non-latest Antigravity checkpoints normally, and downgrades to tip-only when schema is unsupported', async () => {
    const state: {
      snapshot: AgentJournalSnapshot
      admissions: number
      submissionsToken: string
      compareSubmissionsCalls: boolean[]
    } = {
      snapshot: makeSnapshot('completed'),
      admissions: 2,
      submissionsToken: 'tok-1',
      compareSubmissionsCalls: []
    }
    const checkpoint = await admitStructuredAgentSessionFork({
      host: makeHost(state),
      sessionId: 'src-chat',
      throughItemId: 'a1',
      agent: 'antigravity',
      location: LOCATION,
      envelope
    })
    expect(checkpoint.proof.capability).toBe('checkpoint')
    expect(checkpoint.selected.latest).toBe(false)

    observeAcpCheckpointForkUnsupported('antigravity')
    let caught: unknown
    try {
      await admitStructuredAgentSessionFork({
        host: makeHost(state),
        sessionId: 'src-chat',
        throughItemId: 'a1',
        agent: 'antigravity',
        location: LOCATION,
        envelope
      })
    } catch (error) {
      caught = error
    }
    expect(isAgentSessionRefusalError(caught)).toBe(true)
    if (isAgentSessionRefusalError(caught)) {
      expect(caught.refusal.details?.reason).toBe('turnActive')
    }
  })
})
