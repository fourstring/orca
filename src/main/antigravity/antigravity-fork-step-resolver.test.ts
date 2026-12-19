import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentJournalItemKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalSnapshot } from '../../shared/agent-session/journal/agent-session-journal-types'
import {
  AGENT_SESSION_RECORD_SCHEMA_VERSION,
  type AgentSessionRecord
} from '../../shared/agent-session/lifecycle/agent-session-record'
import { structuredAgentSessionForkBoundary } from '../native-chat/agent-session-wire/acquisition/structured-agent-session-fork-boundary'
import { createAntigravityTurnCheckpointRecorder } from '../acp/session/acp-antigravity-turn-checkpoint'
import { decideTurnCheckpoint } from '../native-chat/agent-session-timeline/provider-timeline-turn-decisions'
import { ANTIGRAVITY_LAUNCH_SPEC } from './antigravity-acp-launch-spec'
import {
  createAntigravityTurnCheckpointTracker,
  parseAntigravityImportedStepIndex,
  resolveAntigravityForkStepIndex
} from './antigravity-fork-step-resolver'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined))
  )
})

async function makeTranscriptFixture(
  lines: Record<string, unknown>[],
  filename = 'transcript.jsonl'
) {
  const appDataDir = await mkdtemp(join(tmpdir(), 'orca-agy-resolver-'))
  tempDirs.push(appDataDir)
  const sessionId = '44444444-4444-4444-4444-444444444444'
  const logsDir = join(appDataDir, 'brain', sessionId, '.system_generated', 'logs')
  await mkdir(logsDir, { recursive: true })
  const filePath = join(logsDir, filename)
  await writeFile(filePath, `${lines.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8')
  return { appDataDir, brainDir: join(appDataDir, 'brain'), sessionId, filePath }
}

describe('antigravity-fork-step-resolver', () => {
  it('Tier 1: parses exact step_index from encoded agentJournalItemKey and literal legacy:antigravity:<sessionId>:step:<N>', async () => {
    const encodedKey = agentJournalItemKey({
      provider: 'legacy',
      agent: 'antigravity',
      sessionId: '44444444-4444-4444-4444-444444444444',
      recordId: 'step:42'
    })
    expect(parseAntigravityImportedStepIndex(encodedKey)).toBe(42)
    expect(
      parseAntigravityImportedStepIndex(
        'legacy:antigravity:44444444-4444-4444-4444-444444444444:step:42'
      )
    ).toBe(42)
    expect(parseAntigravityImportedStepIndex('legacy:claude:abc:step:42')).toBeNull()
    expect(parseAntigravityImportedStepIndex('legacy:antigravity:abc:msg:1')).toBeNull()

    const resolved = await resolveAntigravityForkStepIndex({
      appDataDir: '/unused',
      sourceSessionId: '44444444-4444-4444-4444-444444444444',
      selectedItemId: agentJournalItemKey({
        provider: 'legacy',
        agent: 'antigravity',
        sessionId: '44444444-4444-4444-4444-444444444444',
        recordId: 'step:17'
      }),
      turnEndItemId: agentJournalItemKey({
        provider: 'legacy',
        agent: 'antigravity',
        sessionId: '44444444-4444-4444-4444-444444444444',
        recordId: 'step:21'
      }),
      antigravityStepIndex: 99
    })
    expect(resolved).toEqual({ ok: true, stepIndex: 21, source: 'imported-item' })
  })

  it('Tier 2: tracks newly appended settled PLANNER_RESPONSE step_index via FileTail and resolves from checkpoint', async () => {
    const fixture = await makeTranscriptFixture([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nold\n</USER_REQUEST>'
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'old reply'
      }
    ])
    const tracker = createAntigravityTurnCheckpointTracker(fixture.brainDir, fixture.sessionId)!
    await tracker.seed()

    // Nothing appended yet -> null.
    expect(await tracker.readSettledStepIndex()).toBeNull()

    // Append an intermediate tool-calling step (must be ignored) followed by a final settled reply.
    await appendFile(
      fixture.filePath,
      `${[
        JSON.stringify({
          step_index: 2,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nnew prompt\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'running tool',
          tool_calls: [{ name: 'read_file' }]
        }),
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'final answer'
        })
      ].join('\n')}\n`,
      'utf8'
    )

    const captured = await tracker.readSettledStepIndex()
    expect(captured).toBe(5)
    // Subsequent call without new lines returns null (monotonic cursor).
    expect(await tracker.readSettledStepIndex()).toBeNull()

    const resolved = await resolveAntigravityForkStepIndex({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.sessionId,
      selectedItemId: 'legacy:antigravity:chat-1:acp-msg-1',
      antigravityStepIndex: captured!
    })
    expect(resolved).toEqual({ ok: true, stepIndex: 5, source: 'turn-checkpoint' })
  })

  it('Tier 3: aligns unrecorded legacy live sessions using root user turn ordinal + dual prefix verification', async () => {
    const fixture = await makeTranscriptFixture([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nExplain WAL mode in SQLite.\n</USER_REQUEST>'
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Let me check...',
        tool_calls: [{ name: 'read_file' }]
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'WAL mode separates writes into a write-ahead log so readers stay lock-free.'
      },
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nNow explain checkpointing.\n</USER_REQUEST>'
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Checkpointing merges WAL frames back into the main database file.'
      }
    ])

    const ok = await resolveAntigravityForkStepIndex({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.sessionId,
      selectedItemId: 'legacy:antigravity:chat-1:live-msg-1',
      antigravityTurnFingerprint: {
        rootUserTurnOrdinal: 1,
        userPrefix: 'Explain WAL mode in SQLite.',
        assistantPrefix: 'WAL mode separates writes into a write-ahead log'
      }
    })
    expect(ok).toEqual({ ok: true, stepIndex: 3, source: 'transcript-alignment' })

    // Fail closed when user prompt prefix does not match.
    const badUser = await resolveAntigravityForkStepIndex({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.sessionId,
      selectedItemId: 'legacy:antigravity:chat-1:live-msg-1',
      antigravityTurnFingerprint: {
        rootUserTurnOrdinal: 1,
        userPrefix: 'Different user question',
        assistantPrefix: 'WAL mode separates writes into a write-ahead log'
      }
    })
    expect(badUser.ok).toBe(false)

    // Fail closed when assistant reply prefix does not match.
    const badAssistant = await resolveAntigravityForkStepIndex({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.sessionId,
      selectedItemId: 'legacy:antigravity:chat-1:live-msg-1',
      antigravityTurnFingerprint: {
        rootUserTurnOrdinal: 1,
        userPrefix: 'Explain WAL mode in SQLite.',
        assistantPrefix: 'Completely unrelated assistant output'
      }
    })
    expect(badAssistant.ok).toBe(false)

    // Fail closed when turn ordinal is out of bounds.
    const badOrdinal = await resolveAntigravityForkStepIndex({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.sessionId,
      selectedItemId: 'legacy:antigravity:chat-1:live-msg-1',
      antigravityTurnFingerprint: {
        rootUserTurnOrdinal: 9,
        userPrefix: 'Explain WAL mode in SQLite.',
        assistantPrefix: 'WAL mode separates writes into a write-ahead log'
      }
    })
    expect(badOrdinal.ok).toBe(false)
  })

  it('Tier 3: isolates post-settlement SYSTEM_MESSAGE reactive wakeups without breaking user turns', async () => {
    const fixture = await makeTranscriptFixture([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nStart a background task.\n</USER_REQUEST>'
      },
      // Mid-turn SYSTEM_MESSAGE before turn settles must NOT create a new sub-turn.
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: 'mid-turn notice'
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Background task started; I will report back when done.'
      },
      // Post-settlement reactive wakeup starts sub-turn #1.
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: 'The following is a <SYSTEM_MESSAGE> task finished'
      },
      {
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'The background task finished with zero errors.'
      }
    ])

    const userTurn = await resolveAntigravityForkStepIndex({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.sessionId,
      selectedItemId: 'live-1',
      antigravityTurnFingerprint: {
        rootUserTurnOrdinal: 1,
        subTurnOrdinal: 0,
        userPrefix: 'Start a background task.',
        assistantPrefix: 'Background task started; I will report back when done.'
      }
    })
    expect(userTurn).toEqual({ ok: true, stepIndex: 3, source: 'transcript-alignment' })

    const wakeupTurn = await resolveAntigravityForkStepIndex({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.sessionId,
      selectedItemId: 'live-2',
      antigravityTurnFingerprint: {
        rootUserTurnOrdinal: 1,
        subTurnOrdinal: 1,
        userPrefix: 'Start a background task.',
        assistantPrefix: 'The background task finished with zero errors.'
      }
    })
    expect(wakeupTurn).toEqual({ ok: true, stepIndex: 7, source: 'transcript-alignment' })
  })

  it('extracts turn-end step key and reactive-wakeup subTurnOrdinal in structuredAgentSessionForkBoundary', () => {
    const record: AgentSessionRecord = {
      schemaVersion: AGENT_SESSION_RECORD_SCHEMA_VERSION,
      sessionId: 'chat-agy',
      provider: 'antigravity',
      location: {
        executionHostId: 'local',
        wslDistro: null,
        workspaceId: 'w1',
        workspaceKind: 'git-worktree'
      },
      providerHandleChain: [],
      accountHome: { variable: 'GEMINI_HOME', path: '/tmp/.gemini' },
      lease: {
        sessionId: 'chat-agy',
        runtimeKind: 'native',
        runtimeFence: 1,
        handoffStage: null,
        provenHandleLinkId: null,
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
    const step1 = agentJournalItemKey({
      provider: 'legacy',
      agent: 'antigravity',
      sessionId: 's1',
      recordId: 'step:1'
    })
    const step3 = agentJournalItemKey({
      provider: 'legacy',
      agent: 'antigravity',
      sessionId: 's1',
      recordId: 'step:3'
    })
    const snapshot: AgentJournalSnapshot = {
      sessionId: 'chat-agy',
      cursor: { epoch: 'e1', sequence: 6 },
      submissions: [],
      items: [
        {
          itemId: 'u1',
          sequence: 1,
          revision: 1,
          observedAt: 1,
          body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'First prompt' }] }
        },
        {
          itemId: step1,
          sequence: 2,
          revision: 1,
          observedAt: 2,
          body: {
            kind: 'message',
            role: 'assistant',
            blocks: [{ type: 'text', text: 'Intermediate prose before tool' }]
          }
        },
        {
          itemId: step3,
          sequence: 3,
          revision: 1,
          observedAt: 3,
          body: {
            kind: 'message',
            role: 'assistant',
            blocks: [{ type: 'text', text: 'Final settled answer for turn 1' }]
          }
        },
        {
          itemId: 'wakeup-turn',
          sequence: 4,
          revision: 1,
          observedAt: 4,
          body: {
            kind: 'turn',
            turnId: 'wakeup-turn',
            userItemId: 'wakeup-turn',
            state: 'completed',
            providerTurnCheckpoint: { stepIndex: 7 }
          }
        },
        {
          itemId: 'wakeup-reply',
          sequence: 5,
          revision: 1,
          observedAt: 5,
          turnScope: { kind: 'turn', turnItemId: 'wakeup-turn' },
          body: {
            kind: 'message',
            role: 'assistant',
            blocks: [{ type: 'text', text: 'Reactive wakeup report' }]
          }
        }
      ]
    }

    const midClick = structuredAgentSessionForkBoundary(snapshot, record, step1, 'checkpoint')
    expect(midClick?.checkpoint.antigravityTurnEndItemId).toBe(step3)
    expect(midClick?.checkpoint.antigravityTurnFingerprint).toEqual({
      rootUserTurnOrdinal: 1,
      subTurnOrdinal: 0,
      userPrefix: 'First prompt',
      assistantPrefix: 'Final settled answer for turn 1'
    })

    const wakeupClick = structuredAgentSessionForkBoundary(
      snapshot,
      record,
      'wakeup-reply',
      'checkpoint'
    )
    expect(wakeupClick?.checkpoint.antigravityStepIndex).toBe(7)
    expect(wakeupClick?.checkpoint.antigravityTurnFingerprint).toEqual({
      rootUserTurnOrdinal: 1,
      subTurnOrdinal: 1,
      userPrefix: 'First prompt',
      assistantPrefix: 'Reactive wakeup report'
    })
  })

  it('Tier 2 recorder captures settled step_index for both prompted turns and reactive-wakeup turns', async () => {
    const fixture = await makeTranscriptFixture([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\ninitial\n</USER_REQUEST>'
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'initial reply'
      }
    ])
    const applied: unknown[] = []
    const recorder = createAntigravityTurnCheckpointRecorder({
      launch: {
        spec: ANTIGRAVITY_LAUNCH_SPEC,
        args: ['acp', `--gemini-dir=${fixture.appDataDir}`, '--app-data-dir=.'],
        env: {}
      },
      providerSessionId: fixture.sessionId,
      getLane: () => ({
        apply: (events) => {
          applied.push(...events)
        }
      }),
      isDisposed: () => false
    })!
    await recorder.ready

    await appendFile(
      fixture.filePath,
      `${JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'prompted reply'
      })}\n`,
      'utf8'
    )
    recorder.onTurnSettled({ turn: 'turn-1', stopReason: 'end_turn', cancelled: false })
    await vi.waitFor(() => expect(applied).toHaveLength(1))

    // Append reactive wakeup reply; cancelled must be ignored, completed must record step 6.
    await appendFile(
      fixture.filePath,
      `${JSON.stringify({
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'reactive wakeup reply'
      })}\n`,
      'utf8'
    )
    recorder.onAgentTurnEnded('wakeup-1', true)
    recorder.onAgentTurnEnded('wakeup-1', false)
    await vi.waitFor(() => expect(applied).toHaveLength(2))

    expect(applied).toEqual([
      {
        type: 'turn.checkpoint',
        checkpoint: { stepIndex: 3 },
        join: { thread: fixture.sessionId, turn: 'turn-1' }
      },
      {
        type: 'turn.checkpoint',
        checkpoint: { stepIndex: 6 },
        join: { thread: fixture.sessionId, turn: 'wakeup-1' }
      }
    ])
  })

  it('Tier 2 drains >2 MiB transcript appends to EOF and drops unknown named turn checkpoints instead of targeting newest', async () => {
    const fixture = await makeTranscriptFixture([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nhi\n</USER_REQUEST>'
      }
    ])
    const tracker = createAntigravityTurnCheckpointTracker(fixture.brainDir, fixture.sessionId)!
    await tracker.seed()

    // Append >2.2 MiB of tool output before the final settled response at step 9.
    const bigChunk = 'x'.repeat(600_000)
    await appendFile(
      fixture.filePath,
      `${[1, 2, 3, 4]
        .map((step) =>
          JSON.stringify({ step_index: step, source: 'SYSTEM', type: 'GENERIC', content: bigChunk })
        )
        .concat(
          JSON.stringify({
            step_index: 9,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'done after large output'
          })
        )
        .join('\n')}\n`,
      'utf8'
    )
    expect(await tracker.readSettledStepIndex()).toBe(9)

    // Unnamed turn checkpoints must be dropped instead of targeting `{ newest: true }` or `state.latest`.
    const dropped = decideTurnCheckpoint(
      {
        context: {
          rows: {
            turn: () => ({
              key: { source: 'provider', value: 'other-turn' },
              turnId: 'other-turn',
              identity: {
                provider: 'legacy',
                agent: 'antigravity',
                sessionId: 's1',
                recordId: 't-other'
              },
              itemId: 'legacy:antigravity:s1:t-other'
            })
          }
        }
      },
      {
        type: 'turn.checkpoint',
        checkpoint: { stepIndex: 9 },
        join: { thread: 's1' }
      }
    )
    expect(dropped.writes).toEqual([])
  })
})
