import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  agentJournalItemKey,
  agentJournalSubmissionKey
} from '../../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  AGENT_SESSION_RECORD_SCHEMA_VERSION,
  type AgentSessionRecord
} from '../../../shared/agent-session/lifecycle/agent-session-record'
import { resolveAntigravityForkStepIndex } from '../../antigravity/antigravity-fork-step-resolver'
import { structuredAgentSessionForkBoundary } from '../agent-session-wire/acquisition/structured-agent-session-fork-boundary'
import { openJournalDomainDatabase } from './database/journal-domain-database'
import { writeJournalDomainCurrentItem } from './journal-domain-current-item'
import { readJournalDomainForkBoundary } from './journal-domain-fork-reads'
import { JournalSqlScope } from './journal-sql-scope'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const run of cleanups.splice(0).toReversed()) {
    await run()
  }
})

function makeAntigravityRecord(sessionId: string): AgentSessionRecord {
  return {
    schemaVersion: AGENT_SESSION_RECORD_SCHEMA_VERSION,
    sessionId,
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
      sessionId,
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
}

async function createSeededJournal(sessionId: string, items: AgentJournalRenderItem[]) {
  const dir = await mkdtemp(join(tmpdir(), 'orca-agy-fork-read-'))
  const { db } = openJournalDomainDatabase(join(dir, 'journal.db'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }).catch(() => undefined))
  cleanups.push(() => db.close())

  const epoch = 'ep1'
  db.prepare(
    `INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, retained_sequence, highest_fence)
     VALUES(?, 'w1', ?, ?, 0, 1)`
  ).run(sessionId, epoch, items.length)

  db.exec('BEGIN')
  items.forEach((item, index) => {
    writeJournalDomainCurrentItem(
      db,
      { sessionId, epoch },
      {
        item,
        ordinal: index + 1,
        ownerFence: 1,
        hidden: false
      }
    )
  })
  db.exec('COMMIT')
  return { dir, db, scope: new JournalSqlScope(db, sessionId, epoch) }
}

describe('readJournalDomainForkBoundary + Antigravity sparse-snapshot resolution (HIGH-1)', () => {
  it('resolves multi-message turn-end step key, prompted Tier 3 ordinals (skipping rejected sends), and reactive-wakeup ordinals end to end', async () => {
    const sessionId = 'chat-agy-e2e'
    const providerSessionId = '55555555-5555-4555-8555-555555555555'
    const record = makeAntigravityRecord(sessionId)

    const importedStep1 = agentJournalItemKey({
      provider: 'legacy',
      agent: 'antigravity',
      sessionId: providerSessionId,
      recordId: 'step:1'
    })
    const importedStep3 = agentJournalItemKey({
      provider: 'legacy',
      agent: 'antigravity',
      sessionId: providerSessionId,
      recordId: 'step:3'
    })
    const rejectedUserKey = agentJournalSubmissionKey('rejected-send')

    const items: AgentJournalRenderItem[] = [
      // Turn 1 (imported multi-message turn: step:1 intermediate prose, step:3 terminal reply)
      {
        itemId: 'u1',
        sequence: 1,
        revision: 1,
        observedAt: 1,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'First question' }] }
      },
      {
        itemId: importedStep1,
        sequence: 2,
        revision: 1,
        observedAt: 2,
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'Checking files first' }]
        }
      },
      {
        itemId: importedStep3,
        sequence: 3,
        revision: 1,
        observedAt: 3,
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'First final answer' }]
        }
      },
      // Rejected submission between Turn 1 and Turn 2 must NOT inflate rootUserTurnOrdinal.
      {
        itemId: rejectedUserKey,
        sequence: 4,
        revision: 1,
        observedAt: 4,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Rejected prompt' }] }
      },
      // Turn 2 (live prompted turn with no Tier 2 checkpoint + two assistant messages)
      {
        itemId: 'u2',
        sequence: 5,
        revision: 1,
        observedAt: 5,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Second question' }] }
      },
      {
        itemId: 't2',
        sequence: 6,
        revision: 1,
        observedAt: 6,
        body: { kind: 'turn', turnId: 't2', userItemId: 'u2', state: 'completed' }
      },
      {
        itemId: 'a2-mid',
        sequence: 7,
        revision: 1,
        observedAt: 7,
        turnScope: { kind: 'turn', turnItemId: 't2' },
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'Turn 2 intermediate prose' }]
        }
      },
      {
        itemId: 'a2-end',
        sequence: 8,
        revision: 1,
        observedAt: 8,
        turnScope: { kind: 'turn', turnItemId: 't2' },
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'Turn 2 final settled reply' }]
        }
      },
      // Reactive wakeup after Turn 2 (self-keyed unprompted turn with no Tier 2 checkpoint)
      {
        itemId: 'wakeup-after-t2',
        sequence: 9,
        revision: 1,
        observedAt: 9,
        body: {
          kind: 'turn',
          turnId: 'wakeup-after-t2',
          userItemId: 'wakeup-after-t2',
          state: 'completed'
        }
      },
      {
        itemId: 'wakeup-reply',
        sequence: 10,
        revision: 1,
        observedAt: 10,
        turnScope: { kind: 'turn', turnItemId: 'wakeup-after-t2' },
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'Wakeup task finished cleanly' }]
        }
      },
      // Turn 3 so Turn 2 and wakeup are non-latest checkpoints
      {
        itemId: 'u3',
        sequence: 11,
        revision: 1,
        observedAt: 11,
        body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'Third question' }] }
      },
      {
        itemId: 'a3',
        sequence: 12,
        revision: 1,
        observedAt: 12,
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'Third answer' }]
        }
      }
    ]

    const { dir, db, scope } = await createSeededJournal(sessionId, items)
    // Mark rejected-send as rejected in journal_submission_attempts.
    db.prepare(
      `INSERT INTO journal_submission_attempts(
        session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id, ordinal,
        submitted_at, fingerprint, dispatch_state, dispatch_fence, payload_json, outline_json
      ) VALUES(?, 'ep1', 'rejected-send', 4, 0, 1, ?, 1, 4, 'fp-rej', 'rejected', 1, '{}', '{}')`
    ).run(sessionId, rejectedUserKey)

    // Write real transcript.jsonl for Tier 3 resolution verification.
    const appDataDir = join(dir, 'agy-appdata')
    const logsDir = join(appDataDir, 'brain', providerSessionId, '.system_generated', 'logs')
    await mkdir(logsDir, { recursive: true })
    const transcriptLines = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nFirst question\n</USER_REQUEST>'
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Checking files first',
        tool_calls: [{ name: 'read_file' }]
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'First final answer'
      },
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nSecond question\n</USER_REQUEST>'
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Turn 2 intermediate prose',
        tool_calls: [{ name: 'read_file' }]
      },
      {
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Turn 2 final settled reply'
      },
      {
        step_index: 8,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: 'The following is a <SYSTEM_MESSAGE> task finished'
      },
      {
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Wakeup task finished cleanly'
      },
      {
        step_index: 11,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nThird question\n</USER_REQUEST>'
      },
      {
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Third answer'
      }
    ]
    await writeFile(
      join(logsDir, 'transcript.jsonl'),
      `${transcriptLines.map((l) => JSON.stringify(l)).join('\n')}\n`,
      'utf8'
    )

    // 1) Imported multi-message turn: clicking intermediate step:1 resolves turn-end step:3!
    const read1 = readJournalDomainForkBoundary(scope, importedStep1, undefined, true, true)
    expect(read1.snapshot.items.map((i) => i.itemId)).not.toContain(importedStep3) // proves snapshot stays sparse
    const boundary1 = structuredAgentSessionForkBoundary(
      read1.snapshot,
      record,
      importedStep1,
      'checkpoint',
      read1.antigravityContext
    )!
    expect(boundary1.checkpoint.antigravityTurnEndItemId).toBe(importedStep3)
    const step1Resolved = await resolveAntigravityForkStepIndex({
      appDataDir,
      sourceSessionId: providerSessionId,
      selectedItemId: boundary1.checkpoint.selectedItemId,
      turnEndItemId: boundary1.checkpoint.antigravityTurnEndItemId,
      antigravityTurnFingerprint: boundary1.checkpoint.antigravityTurnFingerprint
    })
    expect(step1Resolved).toEqual({ ok: true, stepIndex: 3, source: 'imported-item' })

    // 2) Unrecorded live prompted turn #2 (clicking intermediate a2-mid): Tier 3 gets ordinal 2 + final reply prefix!
    const read2 = readJournalDomainForkBoundary(scope, 'a2-mid', undefined, true, true)
    const boundary2 = structuredAgentSessionForkBoundary(
      read2.snapshot,
      record,
      'a2-mid',
      'checkpoint',
      read2.antigravityContext
    )!
    expect(boundary2.checkpoint.antigravityTurnEndItemId).toBe('a2-end')
    expect(boundary2.checkpoint.antigravityTurnFingerprint).toEqual({
      rootUserTurnOrdinal: 2,
      subTurnOrdinal: 0,
      userPrefix: 'Second question',
      assistantPrefix: 'Turn 2 final settled reply'
    })
    const step2Resolved = await resolveAntigravityForkStepIndex({
      appDataDir,
      sourceSessionId: providerSessionId,
      selectedItemId: boundary2.checkpoint.selectedItemId,
      turnEndItemId: boundary2.checkpoint.antigravityTurnEndItemId,
      antigravityTurnFingerprint: boundary2.checkpoint.antigravityTurnFingerprint
    })
    expect(step2Resolved).toEqual({ ok: true, stepIndex: 7, source: 'transcript-alignment' })

    // 3) Unrecorded reactive-wakeup turn after user turn #2: Tier 3 gets ordinal 2, subTurnOrdinal 1!
    const read3 = readJournalDomainForkBoundary(scope, 'wakeup-reply', undefined, true, true)
    const boundary3 = structuredAgentSessionForkBoundary(
      read3.snapshot,
      record,
      'wakeup-reply',
      'checkpoint',
      read3.antigravityContext
    )!
    expect(boundary3.checkpoint.antigravityTurnFingerprint).toEqual({
      rootUserTurnOrdinal: 2,
      subTurnOrdinal: 1,
      userPrefix: 'Second question',
      assistantPrefix: 'Wakeup task finished cleanly'
    })
    const step3Resolved = await resolveAntigravityForkStepIndex({
      appDataDir,
      sourceSessionId: providerSessionId,
      selectedItemId: boundary3.checkpoint.selectedItemId,
      turnEndItemId: boundary3.checkpoint.antigravityTurnEndItemId,
      antigravityTurnFingerprint: boundary3.checkpoint.antigravityTurnFingerprint
    })
    expect(step3Resolved).toEqual({ ok: true, stepIndex: 10, source: 'transcript-alignment' })
  })
})
