import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { encodeAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import {
  buildInlineChatDbWorkerBundle,
  makeLocalFolderInlineChatRuntime,
  spawnBundledInlineChatDbWorkerClient
} from '../../../inline-chat/db-worker/inline-chat-db-worker.test-fixture'
import { openInlineChatDatabase } from '../../../inline-chat/inline-chat-database'
import { InlineChatDatabaseReplacedError } from '../../../inline-chat/inline-chat-database-types'
import { sweepOrphanedInlineChatSessions } from '../../../inline-chat/inline-chat-orphan-sweep'
import { InlineChatService } from '../../../inline-chat/inline-chat-service'
import { assertAllCleanupViewsUnverified } from '../../../inline-chat/inline-chat-uncommitted-promoter.test-fixture'
import { encodeCleanupHoldRecord } from '../host/testing/structured-agent-session-rest-test-rig.test-fixture'
import { openRawJournalDomainStore } from '../../../runtime/agent-session/records/agent-session-record-store-test-harness'
import { agentSessionTabIndexMayHold } from '../../../runtime/agent-session/records/agent-session-tab-index-holds'
import {
  forgetKeptProviderRelay,
  keptProviderRelay,
  rememberKeptProviderRelay,
  type KeptProviderRelay
} from '../../../provider-relay/provider-relay-launch-inventory'
import { AgentSessionRecoveryCapsule } from '../../../runtime/agent-session/records/agent-session-recovery-capsule'
import { loadAgentSessionStoreRows } from '../../../runtime/agent-session/records/agent-session-record-rows'
import { AgentSessionRecordStore } from '../../../runtime/agent-session/records/agent-session-record-store'
import type { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import SyncDatabase from '../../../sqlite/sync-database'
import { migrateJournalDomainSchema } from '../../agent-session-journal/database/journal-domain-migrations'
import type { JournalSqlDatabase } from '../../agent-session-journal/database/journal-sql-database'
import { applyJournalWriterStoreEffect } from '../../agent-session-journal/journal-writer-store-effect'
import type {
  JournalWriterEffect,
  JournalWriterStoreResult
} from '../../agent-session-journal/journal-writer-effects'
import type { SqlAgentSessionJournal } from '../../agent-session-journal/journal-sql-store'
import { deleteOrcaChat } from '../../chat-deletion/orca-chat-delete'
import type { StructuredAgentSessionHost } from '../host/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../host/structured-agent-session-registry'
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
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: narrow journal read surface for working-at-stop and crash-cut witness paths.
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

function openRealChatDeleteStoreHarness(args: {
  records: Record<string, unknown>[]
  onAfterStoreCommit?: () => void
}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-chat-delete-real-'))
  const domainDbPath = join(dir, 'agent-session-domain.db')
  const domainDb = new SyncDatabase(domainDbPath)
  migrateJournalDomainSchema(domainDb)
  const insert = domainDb.prepare(
    'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
  )
  for (const rec of args.records) {
    insert.run(String(rec.sessionId), JSON.stringify(rec))
  }
  const loaded = loadAgentSessionStoreRows(domainDb)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real SQLite transaction adapter for AgentSessionRecordStore.open.
  const journalDatabase = {
    stateDirectory: dir,
    readOnly: false,
    forgetChat: (_sessionId: string, work: () => Promise<boolean>) => work(),
    effects: async (effects: readonly JournalWriterEffect[]) => {
      domainDb.exec('BEGIN IMMEDIATE')
      const results: JournalWriterStoreResult[] = []
      try {
        for (const effect of effects) {
          if (effect.kind === 'store') {
            results.push(applyJournalWriterStoreEffect(domainDb, effect))
          }
        }
        domainDb.exec('COMMIT')
      } catch (error) {
        if (domainDb.isTransaction) {
          domainDb.exec('ROLLBACK')
        }
        throw error
      }
      args.onAfterStoreCommit?.()
      return results
    }
  } as unknown as JournalSqlDatabase
  const store = AgentSessionRecordStore.open({
    journalDatabase,
    records: loaded,
    hostId: 'host-1',
    legacySessionTabIds: []
  })
  const countSqlRecords = (): number =>
    Number(
      domainDb.prepare('SELECT COUNT(*) AS count FROM agent_session_records').get()?.count ?? 0
    )
  return {
    dir,
    domainDb,
    store,
    countSqlRecords,
    close: () => {
      domainDb.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function makeReleasedInlineUuidRecord(
  sessionId: string,
  createdAt: number,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const lease = agentSessionLeaseFixture({ sessionId })
  const base = agentSessionRecordFixture(lease)
  return {
    ...encodeAgentSessionRecord({
      ...base,
      sessionId,
      purpose: 'inline-chat',
      createdAt,
      updatedAt: createdAt,
      lease: { ...lease, claimStatus: 'released', ownerProcess: null, unreconciled: false }
    }),
    ...extra
  }
}

describe('deleteOrcaChat orphan lineage & post-commit relay fencing (Stage 2 R3 P1-2, P1-3)', () => {
  it('P1-2: orphan sweep refuses /clear lineage expansion so linked B with a thread/subscriber stays intact while non-linked A sweeps', async () => {
    const sessionA = '11111111-1111-4111-8111-111111111111'
    const sessionB = '22222222-2222-4222-8222-222222222222'
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat reads only these runtime fields.
    const runtime = {
      ensureStructuredAgentSessionHost: async () => {},
      bots: { list: () => [] },
      getOrchestrationDb: () => {
        throw new Error('no orchestration db')
      }
    } as unknown as OrcaRuntimeService

    const runScenario = async (withClearEdge: boolean) => {
      const recA = makeReleasedInlineUuidRecord(
        sessionA,
        20_000,
        withClearEdge
          ? {
              conversationCommand: {
                command: 'clear',
                phase: 'committed',
                state: 'completed',
                replacementSessionId: sessionB,
                operationId: 'op-clear',
                callerKey: 'test'
              }
            }
          : {}
      )
      const recB = makeReleasedInlineUuidRecord(sessionB, 30_000)
      const harness = openRealChatDeleteStoreHarness({ records: [recA, recB] })
      const inlineDb = openInlineChatDatabase(join(harness.dir, 'inline-chats.db'), {
        now: () => 10_000
      })
      try {
        inlineDb.createAnchorAndThread(
          {
            repoCommonDirKey: 'repo-1',
            remoteKeys: [],
            anchorKind: 'folder',
            anchorFilePath: 'src/a.ts',
            startLine: 1,
            startCol: 1,
            endLine: 1,
            endCol: 5,
            selectedRawText: 'const',
            selectedLinesSha256: 'hash-b'
          },
          {
            sessionId: sessionB,
            forkKind: 'root',
            originWorkspaceId: 'ws-1',
            originWorktreeIdentityKey: 'wt2:local:ws-1'
          }
        )
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real-store host adapter exercising deleteOrcaChat lineage check.
        const host = {
          deps: { store: harness.store, adapter: {} },
          hasSession: () => false,
          isSessionTabVisible: () => false,
          getSessionSubscriberCount: (id: string) => (id === sessionB ? 1 : 0),
          mutations: { removeStatus: vi.fn() },
          serialize: async (_id: string, work: () => Promise<unknown>) => work()
        } as unknown as StructuredAgentSessionHost
        setStructuredAgentSessionHost(host)
        const maintenanceDb = {
          isOpen: () => inlineDb.isOpen(),
          readOnly: inlineDb.readOnly,
          openGeneration: 'gen-1',
          fileReplaced: false,
          refreshOpenState: async () => ({
            openGeneration: 'gen-1',
            fileIdentity: null,
            schemaAccess: inlineDb.schemaAccess,
            readOnly: inlineDb.readOnly,
            dbCreatedAt: inlineDb.getDbCreatedAt()
          }),
          checkIntegrity: async () => inlineDb.checkIntegrity(),
          getDbCreatedAt: async () => inlineDb.getDbCreatedAt(),
          listAllThreadSessionIds: async () => inlineDb.listAllThreadSessionIds(),
          getThreadBySessionId: async (id: string) => inlineDb.getThreadBySessionId(id),
          deleteThreadBySessionId: async (id: string) => inlineDb.deleteThreadBySessionId(id)
        }
        const sweep = await sweepOrphanedInlineChatSessions({
          inlineChatDb: maintenanceDb,
          getHost: () => host,
          deleteSession: (id, fence) => deleteOrcaChat(runtime, id, fence),
          now: () => 200_000,
          logger: { warn: () => {} }
        })
        return {
          swept: sweep.sweptSessionIds,
          storeCount: harness.store.listRecords().length,
          sqlCount: harness.countSqlRecords(),
          hasA: harness.store.getRecord(sessionA) !== null,
          hasB: harness.store.getRecord(sessionB) !== null
        }
      } finally {
        setStructuredAgentSessionHost(null)
        inlineDb.close()
        harness.close()
      }
    }

    expect(await runScenario(true)).toEqual({
      swept: [],
      storeCount: 2,
      sqlCount: 2,
      hasA: true,
      hasB: true
    })
    expect(await runScenario(false)).toEqual({
      swept: [sessionA],
      storeCount: 1,
      sqlCount: 1,
      hasA: false,
      hasB: true
    })
  })

  it('P1-3: post-commit cleanup skips stale global relay drop after a replacement host registers a new relay for the deleted session', async () => {
    const sessionA = '33333333-3333-4333-8333-333333333333'
    const closeRelay = vi.fn(async () => ({ closed: true }))
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: recording relay channel fixture for post-commit relay fencing.
    const newRelay = {
      channel: { close: closeRelay, list: vi.fn(async () => ({ relays: [] })) },
      info: {
        relayId: 'new-relay',
        agent: null,
        attached: false,
        exit: null,
        pid: 4242,
        ackedSeq: 0
      }
    } as unknown as KeptProviderRelay
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: replacement host stub installed after durable forgetChat commit.
    const replacementHost = {
      close: vi.fn(),
      deps: { store: { readOnly: false } }
    } as unknown as StructuredAgentSessionHost

    const harness = openRealChatDeleteStoreHarness({
      records: [makeReleasedInlineUuidRecord(sessionA, 20_000)],
      onAfterStoreCommit: () => {
        setStructuredAgentSessionHost(replacementHost)
        rememberKeptProviderRelay(sessionA, newRelay)
      }
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat reads only these runtime fields.
    const runtime = {
      ensureStructuredAgentSessionHost: async () => {},
      bots: { list: () => [] },
      getOrchestrationDb: () => {
        throw new Error('no orchestration db')
      }
    } as unknown as OrcaRuntimeService
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real-store host adapter exercising post-commit host swap.
    const oldHost = {
      deps: { store: harness.store, adapter: {} },
      hasSession: () => false,
      isSessionTabVisible: () => false,
      mutations: { removeStatus: vi.fn() },
      serialize: async (_id: string, work: () => Promise<unknown>) => work()
    } as unknown as StructuredAgentSessionHost

    try {
      setStructuredAgentSessionHost(oldHost)
      const outcome = await deleteOrcaChat(runtime, sessionA, {
        expectedHost: oldHost,
        singleSessionOnly: true
      })
      expect(outcome).toEqual({ outcome: 'deleted' })
      expect(harness.countSqlRecords()).toBe(0)
      expect(closeRelay).not.toHaveBeenCalled()
      expect(keptProviderRelay(sessionA)).toBe(newRelay)
    } finally {
      forgetKeptProviderRelay(sessionA, newRelay)
      setStructuredAgentSessionHost(null)
      harness.close()
    }
  })

  it('Stage 2 R5 P1-2: rejects leading UTF-8 BOM db_created_at across live/retired rename, deleteThread, deleteAnchor, and real deleteOrcaChat orphan sweeps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r5-p1-2-'))
    tempDirs.push(dir)
    const { bundleRoot, workerBundlePath } = await buildInlineChatDbWorkerBundle('orca-r5-p1-2-w-')
    tempDirs.push(bundleRoot)
    const bomValue = '\uFEFF10000'
    const expectedHex = 'EFBBBF3130303030'
    const anchorInput = {
      repoCommonDirKey: 'repo-bom',
      remoteKeys: [],
      anchorKind: 'folder' as const,
      anchorFilePath: 'src/bom.ts',
      startLine: 1,
      startCol: 1,
      endLine: 1,
      endCol: 5,
      selectedRawText: 'const',
      selectedLinesSha256: 'hash-bom'
    }
    // 1. All 12 combinations: live/retired × original/swapped × renameThread/deleteThread/deleteAnchor.
    for (const retireWorker of [false, true]) {
      for (const swapSession of [false, true]) {
        for (const op of ['renameThread', 'deleteThread', 'deleteAnchor'] as const) {
          const dbPath = join(dir, `svc-${retireWorker}-${swapSession}-${op}.db`)
          const seeded = openInlineChatDatabase(dbPath, { now: () => 10_000 })
          const created = seeded.createAnchorAndThread(anchorInput, {
            sessionId: 'sess-b',
            forkKind: 'root',
            originWorkspaceId: 'ws-1',
            originWorktreeIdentityKey: 'wt2:local:ws-1',
            title: 'init'
          })
          seeded.close()
          const { client, getWorker } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
          let nativeDeletes = 0
          const service = new InlineChatService({
            runtime: makeLocalFolderInlineChatRuntime(dir),
            dbPath,
            domainDbPath: null,
            dbWorkerClient: client,
            deleteOrcaChat: async () => {
              nativeDeletes += 1
              return { outcome: 'deleted' }
            },
            now: () => 10_000,
            logger: { warn: () => {} }
          })
          try {
            await service.renameThread({ threadId: created.thread.id, title: 'warm' })
            const ext = new SyncDatabase(dbPath)
            try {
              ext
                .prepare("UPDATE schema_meta SET value = ? WHERE key = 'db_created_at'")
                .run(bomValue)
              if (swapSession) {
                ext
                  .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
                  .run('sess-a', created.thread.id)
              }
            } finally {
              ext.close()
            }
            if (retireWorker) {
              await getWorker()!.terminate()
              await client.retired()
            }
            const opPromise =
              op === 'renameThread'
                ? service.renameThread({ threadId: created.thread.id, title: 'mutated' })
                : op === 'deleteThread'
                  ? service.deleteThread({ threadId: created.thread.id })
                  : service.deleteAnchor({ anchorId: created.anchor.id })
            await expect(opPromise).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
            const verify = new SyncDatabase(dbPath, { readonly: true, fileMustExist: true })
            try {
              const metaRow = verify
                .prepare(
                  "SELECT typeof(value) AS t, hex(CAST(value AS BLOB)) AS h FROM schema_meta WHERE key = 'db_created_at'"
                )
                .get()
              const threadRow = verify
                .prepare('SELECT title FROM inline_chat_threads WHERE id = ?')
                .get(created.thread.id)
              expect([metaRow?.t, metaRow?.h, threadRow?.title, nativeDeletes]).toEqual([
                'text',
                expectedHex,
                'warm',
                0
              ])
            } finally {
              verify.close()
            }
          } finally {
            await service.dispose()
            client.dispose()
            await client.retired()
          }
        }
      }
    }
    // 2. Real live & retired-worker orphan sweeps wired to real deleteOrcaChat refuse (0 forgets, SQL & store stay 2).
    const [sessionA, sessionB] = [
      '44444444-4444-4444-8444-444444444444',
      '55555555-5555-4555-8555-555555555555'
    ]
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat reads only these runtime fields.
    const runtime = {
      ensureStructuredAgentSessionHost: async () => {},
      bots: { list: () => [] },
      getOrchestrationDb: () => {
        throw new Error('no orchestration db')
      }
    } as unknown as OrcaRuntimeService
    for (const retireWorker of [false, true]) {
      const harness = openRealChatDeleteStoreHarness({
        records: [
          makeReleasedInlineUuidRecord(sessionA, 20_000),
          makeReleasedInlineUuidRecord(sessionB, 30_000)
        ]
      })
      const dbPath = join(harness.dir, 'inline-chats.db')
      const { client, getWorker } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
      let deleteCalls = 0
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real-store host adapter exercising deleteOrcaChat during BOM orphan sweep.
      const host = {
        deps: { store: harness.store, adapter: {} },
        hasSession: () => false,
        isSessionTabVisible: () => false,
        getSessionSubscriberCount: (id: string) => (id === sessionB ? 1 : 0),
        mutations: { removeStatus: vi.fn() },
        serialize: async (_id: string, work: () => Promise<unknown>) => work()
      } as unknown as StructuredAgentSessionHost
      try {
        setStructuredAgentSessionHost(host)
        const handle = await client.openDatabase(dbPath, { now: () => 10_000 })
        await handle.createAnchorAndThread(anchorInput, {
          sessionId: sessionB,
          forkKind: 'root',
          originWorkspaceId: 'ws-1',
          originWorktreeIdentityKey: 'wt2:local:ws-1'
        })
        const ext = new SyncDatabase(dbPath)
        try {
          ext.prepare("UPDATE schema_meta SET value = ? WHERE key = 'db_created_at'").run(bomValue)
        } finally {
          ext.close()
        }
        if (retireWorker) {
          await getWorker()!.terminate()
          await client.retired()
        }
        const sweep = await sweepOrphanedInlineChatSessions({
          inlineChatDb: handle,
          getHost: () => host,
          deleteSession: (id, fence) => {
            deleteCalls += 1
            return deleteOrcaChat(runtime, id, fence)
          },
          now: () => 200_000,
          logger: { warn: () => {} }
        })
        const verify = new SyncDatabase(dbPath, { readonly: true, fileMustExist: true })
        try {
          const hex = verify
            .prepare(
              "SELECT hex(CAST(value AS BLOB)) AS h FROM schema_meta WHERE key = 'db_created_at'"
            )
            .get()?.h
          expect({
            swept: sweep.sweptSessionIds,
            skippedReason: sweep.skippedReason,
            deleteCalls,
            storeCount: harness.store.listRecords().length,
            sqlCount: harness.countSqlRecords(),
            hex
          }).toEqual({
            swept: [],
            skippedReason: 'inline-db-read-failed',
            deleteCalls: 0,
            storeCount: 2,
            sqlCount: 2,
            hex: expectedHex
          })
        } finally {
          verify.close()
          await handle.close()
        }
      } finally {
        setStructuredAgentSessionHost(null)
        client.dispose()
        await client.retired()
        harness.close()
      }
    }
  })

  it('Stage 1 R13 P1-1: corrupt tab/background metadata fails closed with zero or trusted-location unreadable records and duplicate session_id tabs', async () => {
    const chatA = '11111111-1111-4111-8111-111111111111'
    const chatB = '22222222-2222-4222-8222-222222222222'
    const ubuntuA = encodeCleanupHoldRecord(
      chatA,
      'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo',
      'Ubuntu'
    )
    const metaSql =
      "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
    const tabSql = 'INSERT INTO agent_session_tabs VALUES '
    const bgSql = "INSERT INTO agent_session_store_meta VALUES ('background_sessions',"
    const bgRaw = `["${chatA}","bad\\u0000id"]`
    const cases: ((db: SyncDatabase) => void)[] = [
      (db) => db.prepare(`${tabSql}(X'FFFE',?,0)`).run(chatA),
      (db) => db.prepare(`${tabSql}(CAST(X'FFFE' AS TEXT),?,0)`).run(chatA),
      (db) => db.prepare(`${tabSql}(CAST('tab-1' AS BLOB),?,0)`).run(chatA),
      (db) => db.prepare(`${tabSql}(?,?,0)`).run('tab-1\0bad', chatA),
      (db) => db.prepare(`${tabSql}('tab-1',CAST(? AS BLOB),0)`).run(chatA),
      (db) => db.exec(`${tabSql}('tab-1',X'FFFE',0)`),
      (db) => db.exec(`${tabSql}('tab-1',CAST(X'FFFE' AS TEXT),0)`),
      (db) => db.prepare(`${tabSql}(?,?,0)`).run('tab-1', `${chatA}\0bad`),
      (db) => {
        db.prepare(`${tabSql}(?,?,0)`).run('tab-1', chatA)
        db.prepare(`${tabSql}(?,?,1)`).run('tab-2', chatA)
      },
      (db) => db.exec(`${bgSql}'{broken')`),
      (db) => db.exec(`${bgSql}'{"a":1,"a":2}')`),
      (db) => db.prepare(`${bgSql}?)`).run(bgRaw),
      (db) => db.exec(`${bgSql}CAST(X'5B22FFFE225D' AS TEXT))`),
      (db) => db.prepare(`${bgSql}CAST(? AS BLOB))`).run(`["${chatA}"]`),
      (db) => {
        db.exec(`${bgSql}'[]')`)
        db.prepare(
          "INSERT INTO agent_session_store_meta VALUES (CAST('background_sessions' AS BLOB),?)"
        ).run(`["${chatA}"]`)
      }
    ]
    for (const seed of cases) {
      const env = openRawJournalDomainStore([[chatA, ubuntuA]], 'orca-r13-p1-1-')
      try {
        env.db.exec(metaSql)
        seed(env.db)
        const store = env.openStore()
        expect([
          agentSessionTabIndexMayHold(env.db, chatA),
          agentSessionTabIndexMayHold(env.db, chatB),
          store.isSessionExplicitlyClosed(chatA)
        ]).toEqual([true, true, false])
        await assertAllCleanupViewsUnverified(store)
      } finally {
        env.close()
      }
    }
    const trustedEnv = openRawJournalDomainStore(
      [
        [chatA, ubuntuA],
        [chatB, encodeCleanupHoldRecord(chatB, 'repo::C:/Repo/Other', null, true)]
      ],
      'orca-r13-p1-1-trusted-'
    )
    try {
      trustedEnv.db.exec(metaSql)
      trustedEnv.db
        .prepare("INSERT INTO agent_session_store_meta VALUES ('background_sessions',?)")
        .run(bgRaw)
      await assertAllCleanupViewsUnverified(trustedEnv.openStore())
    } finally {
      trustedEnv.close()
    }
  })
})
