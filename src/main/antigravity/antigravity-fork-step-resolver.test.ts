import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentJournalItemKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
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
      antigravityStepIndex: 99
    })
    expect(resolved).toEqual({ ok: true, stepIndex: 17, source: 'imported-item' })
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
})
