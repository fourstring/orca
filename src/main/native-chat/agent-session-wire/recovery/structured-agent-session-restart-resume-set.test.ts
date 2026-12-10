import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { SqlAgentSessionJournal } from '../../agent-session-journal/journal-sql-store'
import { AgentSessionRecoveryCapsule } from '../../../runtime/agent-session/records/agent-session-recovery-capsule'
import { structuredAgentSessionWorkingAtStop } from '../termination/structured-agent-session-working-at-teardown'
import { crashCutResumeMarker } from './structured-agent-session-crash-cut-marker'
import { structuredAgentSessionResumableSet } from './structured-agent-session-restart-resume-set'
import { createStructuredAgentSessionRestartWitnesses } from './structured-agent-session-restart-witnesses'
import {
  EPOCH,
  NOW,
  marker,
  record,
  turnItem
} from './testing/structured-agent-session-restart-resume.test-fixture'

const REGULAR_SESSION = 'session-regular-1'
const INLINE_SESSION = 'session-inline-1'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createTempCapsule(): Promise<AgentSessionRecoveryCapsule> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-restart-resume-set-'))
  tempDirs.push(dir)
  return new AgentSessionRecoveryCapsule(dir)
}

function sessionRecord(
  sessionId: string,
  purpose?: AgentSessionRecord['purpose']
): AgentSessionRecord {
  const base = record()
  return {
    ...base,
    sessionId,
    lease: { ...base.lease, sessionId },
    ...(purpose ? { purpose } : {})
  }
}

function liveWorkingSession(
  turnState: 'running' | 'interrupted',
  recoveredAt?: number
): {
  journal: SqlAgentSessionJournal
  child: { fence: number; phase: 'ready'; heldSends: () => ReadonlySet<string> | undefined }
} {
  const turn = {
    ...turnItem('turn-1', turnState),
    ...(recoveredAt === undefined ? {} : { recoveredAt })
  }
  const journal = {
    wroteBeforeOpen: () => false,
    reads: {
      generation: async () => ({
        cursor: { epoch: EPOCH, sequence: 1 },
        items: [turn],
        submissions: [],
        itemFences: [[turn.itemId, 1] as const]
      }),
      restartCut: async () => ({
        cursor: { epoch: EPOCH, sequence: 1 },
        turn,
        movedOn: false,
        recovered: [turn]
      })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow journal read surface for working-at-stop and crash-cut witness paths.
  } as unknown as SqlAgentSessionJournal
  const emptyHeld = new Set<string>()
  return {
    journal,
    child: { fence: 1, phase: 'ready', heldSends: () => emptyHeld }
  }
}

describe('structuredAgentSessionResumableSet inline-chat P0-1 isolation', () => {
  it('moves inline-chat markers into superseded and excludes them from resumable candidates', async () => {
    const records = new Map<string, AgentSessionRecord>([
      [REGULAR_SESSION, sessionRecord(REGULAR_SESSION)],
      [INLINE_SESSION, sessionRecord(INLINE_SESSION, 'inline-chat')]
    ])
    const regularMarker = marker({ sessionId: REGULAR_SESSION })
    const inlineMarker = marker({ sessionId: INLINE_SESSION })

    const result = await structuredAgentSessionResumableSet({
      markers: [regularMarker, inlineMarker],
      getRecord: (id) => records.get(id) ?? null,
      supportsRecord: () => true,
      latestPrompt: () => 'explain this diff',
      movedOn: () => false,
      savedByNewerOrca: () => false
    })

    expect(result.candidates.map((candidate) => candidate.sessionId)).toEqual([REGULAR_SESSION])
    expect(result.superseded).toEqual([inlineMarker])
  })

  it('retires inline-chat markers into superseded even when the host does not support the provider', async () => {
    const inlineRecord = sessionRecord(INLINE_SESSION, 'inline-chat')
    const inlineMarker = marker({ sessionId: INLINE_SESSION })

    const result = await structuredAgentSessionResumableSet({
      markers: [inlineMarker],
      getRecord: (id) => (id === INLINE_SESSION ? inlineRecord : null),
      supportsRecord: () => false,
      latestPrompt: () => 'explain this diff',
      movedOn: () => false,
      savedByNewerOrca: () => false
    })

    expect(result.candidates).toEqual([])
    expect(result.superseded).toEqual([inlineMarker])
  })

  it('prunes pre-existing inline-chat markers from the durable recovery capsule once reconciled', async () => {
    const capsule = await createTempCapsule()
    const inlineMarker = marker({ sessionId: INLINE_SESSION, recordedAt: NOW })
    await capsule.record([inlineMarker], NOW)
    expect(await capsule.list(NOW)).toEqual([inlineMarker])

    const inlineRecord = sessionRecord(INLINE_SESSION, 'inline-chat')
    const { candidates, superseded } = await structuredAgentSessionResumableSet({
      markers: await capsule.list(NOW),
      getRecord: (id) => (id === INLINE_SESSION ? inlineRecord : null),
      supportsRecord: () => true,
      latestPrompt: () => 'explain this diff',
      movedOn: () => false,
      savedByNewerOrca: () => false
    })

    expect(candidates).toEqual([])
    expect(superseded).toEqual([inlineMarker])

    await capsule.forgetSuperseded(
      superseded.map(({ sessionId, recordedAt }) => ({ sessionId, recordedAt })),
      NOW + 1
    )
    expect(await capsule.list(NOW + 1)).toEqual([])
  })
})

describe('restart recovery marker write path inline-chat suppression', () => {
  it('skips creating crash-cut and teardown markers for purpose inline-chat records', async () => {
    const regularRecord = sessionRecord(REGULAR_SESSION)
    const inlineRecord = sessionRecord(INLINE_SESSION, 'inline-chat')
    const interruptedTurn = { ...turnItem('turn-1', 'interrupted'), recoveredAt: NOW }
    const cut = {
      cursor: { epoch: EPOCH, sequence: 1 },
      turn: interruptedTurn,
      movedOn: false,
      recovered: [interruptedTurn]
    }

    expect(
      crashCutResumeMarker({
        sessionId: REGULAR_SESSION,
        cut,
        record: regularRecord,
        crashedRuntime: 'runtime-1',
        settledSince: 0
      })?.sessionId
    ).toBe(REGULAR_SESSION)
    expect(
      crashCutResumeMarker({
        sessionId: INLINE_SESSION,
        cut,
        record: inlineRecord,
        crashedRuntime: 'runtime-1',
        settledSince: 0
      })
    ).toBeNull()

    const regularLive = liveWorkingSession('running')
    const inlineLive = liveWorkingSession('running')
    expect(
      (
        await structuredAgentSessionWorkingAtStop({
          sessionId: REGULAR_SESSION,
          session: regularLive,
          getRecord: () => regularRecord,
          childWork: () => undefined,
          childWorkOpen: () => false,
          trigger: 'quit',
          teardownId: 'teardown-1',
          now: NOW
        })
      )?.sessionId
    ).toBe(REGULAR_SESSION)
    expect(
      await structuredAgentSessionWorkingAtStop({
        sessionId: INLINE_SESSION,
        session: inlineLive,
        getRecord: () => inlineRecord,
        childWork: () => undefined,
        childWorkOpen: () => false,
        trigger: 'quit',
        teardownId: 'teardown-1',
        now: NOW
      })
    ).toBeNull()
  })

  it('never opens inline-chat journals or writes inline-chat markers through restart witnesses', async () => {
    const capsule = await createTempCapsule()
    const records = new Map<string, AgentSessionRecord>([
      [REGULAR_SESSION, sessionRecord(REGULAR_SESSION)],
      [INLINE_SESSION, sessionRecord(INLINE_SESSION, 'inline-chat')]
    ])
    const sessions = new Map([
      [REGULAR_SESSION, liveWorkingSession('interrupted', NOW)],
      [INLINE_SESSION, liveWorkingSession('interrupted', NOW)]
    ])
    const opened: string[] = []
    const witnesses = createStructuredAgentSessionRestartWitnesses({
      sessions,
      getRecord: (id) => records.get(id) ?? null,
      childWork: () => undefined,
      childWorkOpen: () => false,
      capsule,
      open: async (id) => {
        opened.push(id)
        return { readable: true }
      },
      teardownId: 'teardown-1',
      now: () => NOW,
      enqueue: (operation) => operation()
    })

    const recordedCuts = await witnesses.recordCrashCuts(
      [
        { sessionId: REGULAR_SESSION, crashedRuntime: 'runtime-1' },
        { sessionId: INLINE_SESSION, crashedRuntime: 'runtime-1' }
      ],
      0
    )
    expect(recordedCuts).toBe(1)
    expect(opened).toEqual([REGULAR_SESSION])
    expect((await capsule.list(NOW)).map((entry) => entry.sessionId)).toEqual([REGULAR_SESSION])

    sessions.set(INLINE_SESSION, liveWorkingSession('running'))
    witnesses.begin('quit')
    await witnesses.beforeStop(INLINE_SESSION)
    witnesses.stopped(INLINE_SESSION)
    await witnesses.record()
    expect((await capsule.list(NOW)).map((entry) => entry.sessionId)).toEqual([REGULAR_SESSION])
  })
})
