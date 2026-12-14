import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  AgentSessionCancelResult,
  AgentSessionMutationEnvelope,
  AgentSessionMutationResult
} from '../../shared/agent-session/agent-session-wire'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  HOST_TEST_NOW,
  HOST_TEST_SESSION
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import { createQueuedMessageTestRig } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { deleteOrcaChat } from '../native-chat/chat-deletion/orca-chat-delete'
import {
  captureStructuredSessionSurface,
  retireCapturedStructuredSessionSurface
} from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import {
  seedTestAgentSessionRecordStore,
  withTestAgentSessionDatabase
} from '../runtime/agent-session/records/agent-session-record-store-persistence.test-fixture'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionRecordStore
} from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import SyncDatabase from '../sqlite/sync-database'
import { installInProcessInlineChatDbWorker } from './db-worker/inline-chat-db-worker.test-fixture'
import {
  confirmDomainDbStamp,
  readCoherentDomainFileStampSync,
  readDomainProviderHandleRows
} from './db-worker/inline-chat-domain-db-reader'
import { InlineChatEventBus } from './inline-chat-event-bus'
import {
  buildInlineChatWatchdogCancelEnvelope,
  createInlineChatLifecycleMaintenance,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  FORGOTTEN_CHAT_META_PREFIX,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER,
  reconcileMissingInlineChatThreads,
  sweepOrphanedInlineChatSessions,
  type InlineChatApprovalWatchdogHost
} from './inline-chat-lifecycle-maintenance'
import { InlineChatServiceRuntimeState } from './inline-chat-service-runtime-state'
import {
  createRealHostAndRuntime,
  DB_CREATED_AT,
  makeInlineRecord,
  makeTempDir,
  openReadOnlyInlineChatDb,
  openRealReadOnlyAgentSessionRecordStore,
  openTrackedInlineDb,
  QUIET_LOGGER,
  seedDomainDb,
  seedRootThread,
  type CleanupRegistry
} from './inline-chat-lifecycle-maintenance.test-fixture'

const cleanupCallbacks: CleanupRegistry = []
let restoreInlineChatWorker: (() => void) | null = null

beforeAll(() => {
  restoreInlineChatWorker = installInProcessInlineChatDbWorker()
})

afterAll(() => {
  restoreInlineChatWorker?.()
  restoreInlineChatWorker = null
})

afterEach(async () => {
  vi.useRealTimers()
  setStructuredAgentSessionHost(null)
  await cleanupCallbacks
    .splice(0)
    .toReversed()
    .reduce<Promise<void>>((chain, fn) => chain.then(() => fn()), Promise.resolve())
})

describe('sweepOrphanedInlineChatSessions (startup idle orphan sweep)', () => {
  it('protects pre-watermark, fresh, live/handoff/winding-down, subscribed, regular, and linked records while sweeping genuine orphans', async () => {
    const root = makeTempDir(cleanupCallbacks, 'orca-ic-sweep-')
    const nowMs = DB_CREATED_AT + 120_000
    const inlineChatDb = await openTrackedInlineDb(cleanupCallbacks, join(root, 'inline-chats.db'))
    expect((await seedRootThread(inlineChatDb, 10, 'inline-linked-01')).thread.sessionId).toBe(
      'inline-linked-01'
    )

    const preWatermark = makeInlineRecord('inline-pre-wm-01', {
      createdAt: DB_CREATED_AT - 1_000,
      updatedAt: DB_CREATED_AT - 1_000
    })
    const exactBoundaryFresh = makeInlineRecord('inline-fresh-01', {
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000
    })
    const liveLeaseBase = makeInlineRecord('inline-live-01')
    const liveLease: AgentSessionRecord = {
      ...liveLeaseBase,
      lease: {
        ...liveLeaseBase.lease,
        claimStatus: 'live',
        ownerProcess: {
          hostId: 'local',
          pid: 9999,
          processStartTimeMs: DB_CREATED_AT,
          spawnToken: 'live-token'
        }
      }
    }
    const handoffBase = makeInlineRecord('inline-handoff-01')
    const handoffLease: AgentSessionRecord = {
      ...handoffBase,
      lease: { ...handoffBase.lease, handoffStage: 'recovering' }
    }
    const windingDownOrphan = makeInlineRecord('inline-winding-01')
    const regularBase = makeInlineRecord('regular-chat-01', { purpose: undefined })
    const linkedRecord = makeInlineRecord('inline-linked-01')
    const subscribedOrphan = makeInlineRecord('inline-subbed-01')
    const genuineOrphan = makeInlineRecord('inline-orphan-01')
    const inlineRecords = [
      preWatermark,
      exactBoundaryFresh,
      liveLease,
      handoffLease,
      windingDownOrphan,
      linkedRecord,
      subscribedOrphan,
      genuineOrphan
    ]

    await seedTestAgentSessionRecordStore(root, {
      records: [...inlineRecords, regularBase],
      backgroundSessionIds: inlineRecords.map((record) => record.sessionId)
    })

    const { host, store, runtime } = await createRealHostAndRuntime(cleanupCallbacks, root, nowMs)
    await host.subscribe({
      id: 'active-viewer',
      sessionId: subscribedOrphan.sessionId,
      emit: () => {}
    })
    expect(host.getSessionSubscriberCount(subscribedOrphan.sessionId)).toBe(1)

    const hostWithWindingDown = {
      deps: host.deps,
      agentRunning: host.agentRunning,
      reads: {
        agentRunning: host.reads.agentRunning,
        agentStarting: host.reads.agentStarting,
        startWindingDown: (id: string) =>
          id === windingDownOrphan.sessionId || host.reads.startWindingDown(id)
      },
      getSessionSubscriberCount: host.getSessionSubscriberCount
    }

    const result = await sweepOrphanedInlineChatSessions({
      inlineChatDb,
      deleteSession: (sessionId) => deleteOrcaChat(runtime, sessionId),
      getHost: () => hostWithWindingDown,
      now: () => nowMs,
      logger: QUIET_LOGGER
    })

    expect(result).toEqual({ sweptSessionIds: ['inline-orphan-01'], inspectedCount: 8 })
    expect(store.getRecord('inline-orphan-01')).toBeNull()
    for (const id of [
      'inline-pre-wm-01',
      'inline-fresh-01',
      'inline-live-01',
      'inline-handoff-01',
      'inline-winding-01',
      'regular-chat-01',
      'inline-linked-01',
      'inline-subbed-01'
    ]) {
      expect(store.getRecord(id)).not.toBeNull()
    }
    expect(await inlineChatDb.getThreadBySessionId('inline-linked-01')).not.toBeNull()
  })

  it('aborts mid-sweep on concurrent thread insertion, disposal, or host teardown', async () => {
    const root = makeTempDir(cleanupCallbacks, 'orca-ic-sweep-toctou-')
    const nowMs = DB_CREATED_AT + 120_000
    const inlineChatDb = await openTrackedInlineDb(cleanupCallbacks, join(root, 'inline-chats.db'))
    const orphans = ['inline-toctou-01', 'inline-toctou-02', 'inline-toctou-03'].map((id) =>
      makeInlineRecord(id)
    )
    await seedTestAgentSessionRecordStore(root, {
      records: orphans,
      backgroundSessionIds: orphans.map((record) => record.sessionId)
    })
    const { host, store, runtime } = await createRealHostAndRuntime(cleanupCallbacks, root, nowMs)
    const toctouResult = await sweepOrphanedInlineChatSessions({
      inlineChatDb,
      getHost: () => host,
      now: () => nowMs,
      logger: QUIET_LOGGER,
      deleteSession: async (sessionId) => {
        const res = await deleteOrcaChat(runtime, sessionId)
        if (sessionId === 'inline-toctou-01') {
          await seedRootThread(inlineChatDb, 50, 'inline-toctou-02')
        }
        return res
      }
    })
    expect(toctouResult).toEqual({
      sweptSessionIds: ['inline-toctou-01', 'inline-toctou-03'],
      inspectedCount: 3
    })
    expect(store.getRecord('inline-toctou-01')).toBeNull()
    expect(store.getRecord('inline-toctou-02')).not.toBeNull()
    expect(store.getRecord('inline-toctou-03')).toBeNull()

    // Mid-sweep disposal aborts remaining candidates.
    const dispRoot = makeTempDir(cleanupCallbacks, 'orca-ic-sweep-dispose-')
    const dispDb = await openTrackedInlineDb(cleanupCallbacks, join(dispRoot, 'inline-chats.db'))
    const dispPair = [makeInlineRecord('inline-disp-01'), makeInlineRecord('inline-disp-02')]
    await seedTestAgentSessionRecordStore(dispRoot, {
      records: dispPair,
      backgroundSessionIds: dispPair.map((record) => record.sessionId)
    })
    const disp = await createRealHostAndRuntime(cleanupCallbacks, dispRoot, nowMs)
    const maintenance = createInlineChatLifecycleMaintenance({
      inlineChatDb: dispDb,
      getHost: () => disp.host,
      now: () => nowMs,
      logger: QUIET_LOGGER,
      deleteSession: async (sessionId) => {
        const res = await deleteOrcaChat(disp.runtime, sessionId)
        if (sessionId === 'inline-disp-01') {
          maintenance.dispose()
        }
        return res
      }
    })
    cleanupCallbacks.push(() => maintenance.dispose())
    expect(await maintenance.sweepOrphans()).toEqual({
      sweptSessionIds: ['inline-disp-01'],
      inspectedCount: 2
    })
    expect(disp.store.getRecord('inline-disp-01')).toBeNull()
    expect(disp.store.getRecord('inline-disp-02')).not.toBeNull()

    // Mid-sweep host teardown aborts remaining candidates.
    const teardownRoot = makeTempDir(cleanupCallbacks, 'orca-ic-sweep-teardown-')
    const teardownDb = await openTrackedInlineDb(
      cleanupCallbacks,
      join(teardownRoot, 'inline-chats.db')
    )
    const pair = [makeInlineRecord('inline-td-01'), makeInlineRecord('inline-td-02')]
    await seedTestAgentSessionRecordStore(teardownRoot, {
      records: pair,
      backgroundSessionIds: pair.map((record) => record.sessionId)
    })
    const td = await createRealHostAndRuntime(cleanupCallbacks, teardownRoot, nowMs)
    let activeTdHost: typeof td.host | null = td.host
    const tdResult = await sweepOrphanedInlineChatSessions({
      inlineChatDb: teardownDb,
      getHost: () => activeTdHost,
      now: () => nowMs,
      logger: QUIET_LOGGER,
      deleteSession: async (sessionId) => {
        const res = await deleteOrcaChat(td.runtime, sessionId)
        if (sessionId === 'inline-td-01') {
          activeTdHost = null
        }
        return res
      }
    })
    expect(tdResult).toEqual({ sweptSessionIds: ['inline-td-01'], inspectedCount: 2 })
    expect(td.store.getRecord('inline-td-01')).toBeNull()
    expect(td.store.getRecord('inline-td-02')).not.toBeNull()
  })

  it('fails closed when inline-chats.db is readOnly, closed, missing db_created_at, corrupt, or store is readOnly/uninstalled', async () => {
    const root = makeTempDir(cleanupCallbacks, 'orca-ic-sweep-guards-')
    const nowMs = DB_CREATED_AT + 120_000
    const orphan = makeInlineRecord('inline-orphan-guard-01')
    await seedTestAgentSessionRecordStore(root, {
      records: [orphan],
      backgroundSessionIds: [orphan.sessionId]
    })
    const { host, store, runtime } = await createRealHostAndRuntime(cleanupCallbacks, root, nowMs)
    const deleteSession = (sessionId: string) => deleteOrcaChat(runtime, sessionId)
    const runSweep = (
      inlineChatDb: Parameters<typeof sweepOrphanedInlineChatSessions>[0]['inlineChatDb'],
      getHost: Parameters<typeof sweepOrphanedInlineChatSessions>[0]['getHost'] = () => host
    ) =>
      sweepOrphanedInlineChatSessions({
        inlineChatDb,
        deleteSession,
        getHost,
        now: () => nowMs,
        logger: QUIET_LOGGER
      })

    const readOnlyDb = await openReadOnlyInlineChatDb(
      cleanupCallbacks,
      join(root, 'readonly.db'),
      DB_CREATED_AT
    )
    expect(await runSweep(readOnlyDb)).toEqual({
      sweptSessionIds: [],
      skippedReason: 'inline-db-read-only',
      inspectedCount: 0
    })

    const writableDb = await openTrackedInlineDb(cleanupCallbacks, join(root, 'writable.db'))
    const noWatermarkDb = {
      isOpen: () => writableDb.isOpen(),
      get readOnly() {
        return writableDb.readOnly
      },
      get openGeneration() {
        return writableDb.openGeneration
      },
      get fileReplaced() {
        return writableDb.fileReplaced
      },
      refreshOpenState: async () => ({
        ...(await writableDb.refreshOpenState()),
        dbCreatedAt: null
      }),
      checkIntegrity: () => writableDb.checkIntegrity(),
      getDbCreatedAt: () => Promise.resolve(null),
      listAllThreadSessionIds: () => writableDb.listAllThreadSessionIds(),
      getThreadBySessionId: (id: string) => writableDb.getThreadBySessionId(id),
      deleteThreadBySessionId: (id: string) => writableDb.deleteThreadBySessionId(id)
    }
    expect(await runSweep(noWatermarkDb)).toEqual({
      sweptSessionIds: [],
      skippedReason: 'missing-db-created-at',
      inspectedCount: 0
    })
    expect(await runSweep(writableDb, () => null)).toEqual({
      sweptSessionIds: [],
      skippedReason: 'host-uninstalled',
      inspectedCount: 0
    })

    const damagedPath = join(root, 'damaged.db')
    const damagedDb = await openTrackedInlineDb(cleanupCallbacks, damagedPath)
    const sabotage = new SyncDatabase(damagedPath)
    sabotage.exec('DROP TABLE inline_chat_threads')
    sabotage.close()
    expect(await runSweep(damagedDb)).toEqual({
      sweptSessionIds: [],
      skippedReason: 'inline-db-integrity-failed',
      inspectedCount: 0
    })

    await writableDb.close()
    expect(await runSweep(writableDb)).toEqual({
      sweptSessionIds: [],
      skippedReason: 'inline-db-closed',
      inspectedCount: 0
    })
    expect(store.getRecord(orphan.sessionId)).not.toBeNull()

    const newerRoot = makeTempDir(cleanupCallbacks, 'orca-ic-sweep-ro-store-')
    const newerInlineDb = await openTrackedInlineDb(cleanupCallbacks, join(newerRoot, 'inline.db'))
    await seedTestAgentSessionRecordStore(newerRoot, { records: [orphan] })
    const roStore = await openRealReadOnlyAgentSessionRecordStore(cleanupCallbacks, newerRoot)
    expect(roStore.readOnly).toBe(true)
    expect(await runSweep(newerInlineDb, () => ({ deps: { store: roStore } }))).toEqual({
      sweptSessionIds: [],
      skippedReason: 'store-read-only',
      inspectedCount: 0
    })
  })
})

describe('reconcileMissingInlineChatThreads (confirmed-missing read-time reconciliation)', () => {
  it('prunes via explicit journal.forgotten-chat tombstones across >200 chunks and fails closed without meta table', async () => {
    const root = makeTempDir(cleanupCallbacks, 'orca-ic-reconcile-tombstone-')
    const inlineChatDb = await openTrackedInlineDb(cleanupCallbacks, join(root, 'inline-chats.db'))
    const first = await seedRootThread(inlineChatDb, 1, 'inline-chunk-000')
    const middle = await seedRootThread(inlineChatDb, 2, 'inline-chunk-100')
    const tail = await seedRootThread(inlineChatDb, 3, 'inline-chunk-204')

    await withTestAgentSessionDatabase(root, (db) => {
      const insert = db.prepare('INSERT INTO agent_session_store_meta (key, value) VALUES (?, ?)')
      insert.run(`${FORGOTTEN_CHAT_META_PREFIX}inline-chunk-000`, '1')
      insert.run(`${FORGOTTEN_CHAT_META_PREFIX}inline-chunk-204`, '1')
    })

    const sessionIds = Array.from(
      { length: 205 },
      (_, index) => `inline-chunk-${String(index).padStart(3, '0')}`
    )
    const result = await reconcileMissingInlineChatThreads(
      {
        inlineChatDb,
        getHost: () => null,
        domainDbPath: journalDomainDatabasePath(root),
        logger: QUIET_LOGGER
      },
      sessionIds
    )

    expect(result).toEqual({
      prunedSessionIds: ['inline-chunk-000', 'inline-chunk-204'],
      deletedAnchorIds: [first.anchor.id, tail.anchor.id]
    })
    expect(await inlineChatDb.getThreadBySessionId('inline-chunk-000')).toBeNull()
    expect(await inlineChatDb.getAnchorById(first.anchor.id)).toBeNull()
    expect(await inlineChatDb.getThreadBySessionId('inline-chunk-204')).toBeNull()
    expect(await inlineChatDb.getAnchorById(tail.anchor.id)).toBeNull()
    expect(await inlineChatDb.getThreadBySessionId('inline-chunk-100')).not.toBeNull()
    expect(await inlineChatDb.getAnchorById(middle.anchor.id)).not.toBeNull()

    const noMetaDbPath = join(root, 'no-meta-domain.db')
    const noMetaRaw = new SyncDatabase(noMetaDbPath)
    noMetaRaw.exec('CREATE TABLE unrelated_table (id TEXT PRIMARY KEY)')
    noMetaRaw.close()
    expect(
      await reconcileMissingInlineChatThreads(
        {
          inlineChatDb,
          getHost: () => null,
          domainDbPath: noMetaDbPath,
          logger: QUIET_LOGGER
        },
        ['inline-chunk-100']
      )
    ).toEqual({ prunedSessionIds: [], deletedAnchorIds: [] })
    expect(await inlineChatDb.getThreadBySessionId('inline-chunk-100')).not.toBeNull()
  })

  it('never deletes on readOnly store or unreadable rows, and prunes confirmed missing threads on writable store', async () => {
    const root = makeTempDir(cleanupCallbacks, 'orca-ic-reconcile-store-')
    const inlineChatDb = await openTrackedInlineDb(cleanupCallbacks, join(root, 'inline-chats.db'))
    const liveEntry = await seedRootThread(inlineChatDb, 1, 'inline-live-keep-01')
    const unreadableEntry = await seedRootThread(inlineChatDb, 2, 'inline-corrupt-keep-01')
    const missingEntry = await seedRootThread(inlineChatDb, 3, 'inline-missing-prune-01')
    const allIds = ['inline-live-keep-01', 'inline-corrupt-keep-01', 'inline-missing-prune-01']

    await seedTestAgentSessionRecordStore(root, {
      records: [makeInlineRecord('inline-live-keep-01')]
    })
    await withTestAgentSessionDatabase(root, (db) => {
      db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
        'inline-corrupt-keep-01',
        '{corrupt-record-json'
      )
    })

    const writableStore = await openTestAgentSessionRecordStore(root)
    cleanupCallbacks.push(() => closeTestAgentSessionDatabase(root))
    expect(writableStore.selectWritableRecord('inline-live-keep-01').kind).toBe('writable')
    expect(writableStore.selectWritableRecord('inline-corrupt-keep-01').kind).toBe('unreadable')
    expect(writableStore.selectWritableRecord('inline-missing-prune-01').kind).toBe('missing')

    const readOnlyRoot = makeTempDir(cleanupCallbacks, 'orca-ic-reconcile-ro-')
    await seedTestAgentSessionRecordStore(readOnlyRoot, {
      records: [makeInlineRecord('inline-live-keep-01')]
    })
    const roStore = await openRealReadOnlyAgentSessionRecordStore(cleanupCallbacks, readOnlyRoot)
    expect(roStore.readOnly).toBe(true)

    expect(
      await reconcileMissingInlineChatThreads(
        {
          inlineChatDb,
          getHost: () => ({ deps: { store: roStore } }),
          domainDbPath: journalDomainDatabasePath(readOnlyRoot),
          logger: QUIET_LOGGER
        },
        allIds
      )
    ).toEqual({ prunedSessionIds: [], deletedAnchorIds: [] })
    expect(await inlineChatDb.getThreadBySessionId('inline-missing-prune-01')).not.toBeNull()

    expect(
      await reconcileMissingInlineChatThreads(
        {
          inlineChatDb,
          getHost: () => ({ deps: { store: writableStore } }),
          domainDbPath: journalDomainDatabasePath(root),
          logger: QUIET_LOGGER
        },
        allIds
      )
    ).toEqual({
      prunedSessionIds: ['inline-missing-prune-01'],
      deletedAnchorIds: [missingEntry.anchor.id]
    })
    expect(await inlineChatDb.getThreadBySessionId('inline-missing-prune-01')).toBeNull()
    expect(await inlineChatDb.getAnchorById(missingEntry.anchor.id)).toBeNull()
    expect(await inlineChatDb.getThreadBySessionId('inline-live-keep-01')).not.toBeNull()
    expect(await inlineChatDb.getAnchorById(liveEntry.anchor.id)).not.toBeNull()
    expect(await inlineChatDb.getThreadBySessionId('inline-corrupt-keep-01')).not.toBeNull()
    expect(await inlineChatDb.getAnchorById(unreadableEntry.anchor.id)).not.toBeNull()

    const roInlineDb = await openReadOnlyInlineChatDb(
      cleanupCallbacks,
      join(root, 'inline-ro.db'),
      DB_CREATED_AT
    )
    expect(
      await reconcileMissingInlineChatThreads(
        {
          inlineChatDb: roInlineDb,
          getHost: () => ({ deps: { store: writableStore } }),
          domainDbPath: journalDomainDatabasePath(root),
          logger: QUIET_LOGGER
        },
        ['inline-missing-prune-01']
      )
    ).toEqual({ prunedSessionIds: [], deletedAnchorIds: [] })
  })
})

describe('InlineChatLifecycleMaintenance facade (global fake timers and dispose)', () => {
  it('cancels timers cleanly on approval clearance, default global fake timers, and maintenance dispose', async () => {
    const root = makeTempDir(cleanupCallbacks, 'orca-ic-maintenance-facade-')
    const inlineChatDb = await openTrackedInlineDb(
      cleanupCallbacks,
      join(root, 'inline-chats.db'),
      HOST_TEST_NOW
    )
    vi.useFakeTimers()
    vi.setSystemTime(HOST_TEST_NOW)

    const recordedCancels: {
      callerKey: string
      envelope: AgentSessionMutationEnvelope
      turnId?: string
      prompt?: { itemId: string; expectedRevision: number }
    }[] = []
    const host: InlineChatApprovalWatchdogHost = {
      getSessionSubscriberCount: () => 0,
      cancel: (caller, params): Promise<AgentSessionMutationResult<AgentSessionCancelResult>> => {
        recordedCancels.push({
          callerKey: caller.callerKey,
          envelope: params.envelope,
          turnId: params.turnId,
          prompt: params.prompt
        })
        return Promise.resolve({
          ok: true,
          replayed: false,
          fence: 2,
          cursor: { epoch: 'e1', sequence: 1 },
          value: { ...(params.turnId ? { turnId: params.turnId } : {}), cancelled: true }
        })
      }
    }

    const maintenance = createInlineChatLifecycleMaintenance({
      inlineChatDb,
      deleteSession: () => Promise.resolve({ outcome: 'refused', reason: 'not-found' }),
      getHost: () => ({
        ...host,
        deps: {
          store: {
            readOnly: false,
            listRecords: () => [],
            getRecord: (sessionId: string) =>
              sessionId === 'regular-session' ? null : makeInlineRecord(sessionId),
            isSessionUnreadable: () => false,
            selectWritableRecord: () => ({ kind: 'missing' as const })
          }
        }
      }),
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => maintenance.dispose())

    maintenance.onPendingApproval('regular-session', {
      turnId: 'turn-regular',
      itemId: 'item-regular',
      expectedRevision: 1
    })
    expect(maintenance.watchdog.hasPendingApproval('regular-session')).toBe(false)

    maintenance.onPendingApproval('session-cleared', {
      turnId: 'turn-cleared',
      itemId: 'item-cleared',
      expectedRevision: 1
    })
    maintenance.onPendingApproval('session-fires', {
      turnId: 'turn-fires',
      itemId: 'item-fires',
      expectedRevision: 3
    })

    await vi.advanceTimersByTimeAsync(10 * 60 * 1_000)
    maintenance.onApprovalCleared('session-cleared')

    await vi.advanceTimersByTimeAsync(4 * 60 * 1_000 + 59 * 1_000)
    expect(recordedCancels).toEqual([])

    await vi.advanceTimersByTimeAsync(1_000)
    await maintenance.watchdog.whenIdle()

    expect(recordedCancels).toHaveLength(1)
    const [fired] = recordedCancels
    expect(fired.callerKey).toBe(INLINE_CHAT_APPROVAL_WATCHDOG_CALLER.callerKey)
    expect(fired.turnId).toBe('turn-fires')
    expect(fired.prompt).toEqual({ itemId: 'item-fires', expectedRevision: 3 })
    expect(fired.envelope).toEqual(
      buildInlineChatWatchdogCancelEnvelope({
        sessionId: 'session-fires',
        prompt: { turnId: 'turn-fires', itemId: 'item-fires', expectedRevision: 3 },
        timestampMs: HOST_TEST_NOW,
        expectedRuntimeFence: 1
      })
    )

    maintenance.onPendingApproval('session-disposed', {
      turnId: 'turn-disposed',
      itemId: 'item-disposed',
      expectedRevision: 1
    })
    maintenance.dispose()
    await vi.advanceTimersByTimeAsync(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS + 1_000)
    expect(recordedCancels).toHaveLength(1)
    expect(await maintenance.sweepOrphans()).toEqual({
      sweptSessionIds: [],
      skippedReason: 'disposed',
      inspectedCount: 0
    })
  })
})

describe('inline-chat tab visibility defense-in-depth hardening', () => {
  it('keeps inline-chat in background on both visible=true and direct visible=false, ignores showSessionTabs, and retires stray store tabs', async () => {
    const rig = await createQueuedMessageTestRig({
      attach: { purpose: 'inline-chat' }
    })
    cleanupCallbacks.push(() => rig.dispose())
    await eventually(() =>
      expect(rig.host.collaboratorsForTests().sessions.get(HOST_TEST_SESSION)?.child?.phase).toBe(
        'ready'
      )
    )
    await rig.store.backfillBackgroundSessions(() => false)

    await rig.host.setSessionTabVisibility(HOST_TEST_SESSION, true, 'stray-attempt-tab')
    expect(rig.host.getSessionTabId(HOST_TEST_SESSION)).toBeNull()
    expect(rig.host.isSessionTabVisible(HOST_TEST_SESSION)).toBe(false)
    expect(rig.store.isSessionInBackground(HOST_TEST_SESSION)).toBe(true)
    expect(rig.store.isSessionExplicitlyClosed(HOST_TEST_SESSION)).toBe(false)

    // Direct hide without background: true must still preserve inline-chat background membership.
    await rig.host.setSessionTabVisibility(HOST_TEST_SESSION, false)
    expect(rig.host.getSessionTabId(HOST_TEST_SESSION)).toBeNull()
    expect(rig.store.isSessionInBackground(HOST_TEST_SESSION)).toBe(true)
    expect(rig.store.isSessionExplicitlyClosed(HOST_TEST_SESSION)).toBe(false)

    await rig.host.showSessionTabs([HOST_TEST_SESSION])
    expect(rig.host.getSessionTabId(HOST_TEST_SESSION)).toBeNull()
    expect(rig.store.isSessionInBackground(HOST_TEST_SESSION)).toBe(true)

    expect(
      await retireCapturedStructuredSessionSurface(
        rig.host,
        HOST_TEST_SESSION,
        captureStructuredSessionSurface(rig.host, HOST_TEST_SESSION)
      )
    ).toEqual({ committed: false })

    // Simulate a stray tab written directly into the store; retiring it must close the tab and restore background.
    await rig.store.setSessionTabVisibility(HOST_TEST_SESSION, true, 'stray-store-tab')
    expect(rig.host.getSessionTabId(HOST_TEST_SESSION)).toBe('stray-store-tab')

    const retired = await retireCapturedStructuredSessionSurface(
      rig.host,
      HOST_TEST_SESSION,
      captureStructuredSessionSurface(rig.host, HOST_TEST_SESSION)
    )
    expect(retired).toEqual({ committed: true })
    expect(rig.host.getSessionTabId(HOST_TEST_SESSION)).toBeNull()
    expect(rig.host.isSessionTabVisible(HOST_TEST_SESSION)).toBe(false)
    expect(rig.store.isSessionInBackground(HOST_TEST_SESSION)).toBe(true)
    expect(rig.store.isSessionExplicitlyClosed(HOST_TEST_SESSION)).toBe(false)
  })

  it('fences orphan sweep post-await disposal/host/close, fenced deleteOrcaChat, and runtimeState.dispose() quiescence', async () => {
    const root = makeTempDir(cleanupCallbacks, 'orca-ic-sweep-fence-')
    const nowMs = DB_CREATED_AT + 120_000
    const inlineChatDb = await openTrackedInlineDb(cleanupCallbacks, join(root, 'inline-chats.db'))
    const orphan = makeInlineRecord('inline-orphan-race-01')
    await seedTestAgentSessionRecordStore(root, { records: [orphan] })
    const { host, runtime } = await createRealHostAndRuntime(cleanupCallbacks, root, nowMs)
    setStructuredAgentSessionHost(host)

    let disposed = false
    let activeHost: typeof host | null = host
    const deleteSession = vi.fn(
      (sessionId: string, fence?: { expectedHost?: object; isDisposed?: () => boolean }) =>
        deleteOrcaChat(runtime, sessionId, fence)
    )
    let releaseLookup!: () => void
    const lookupGate = new Promise<void>((r) => {
      releaseLookup = r
    })
    let markLookupEntered!: () => void
    const lookupEntered = new Promise<void>((r) => {
      markLookupEntered = r
    })
    const origLookup = inlineChatDb.getThreadBySessionId.bind(inlineChatDb)
    vi.spyOn(inlineChatDb, 'getThreadBySessionId').mockImplementation(async (sessionId, fence) => {
      markLookupEntered()
      await lookupGate
      return origLookup(sessionId, fence)
    })

    const sweepPromise = sweepOrphanedInlineChatSessions({
      inlineChatDb,
      getHost: () => activeHost,
      deleteSession,
      isDisposed: () => disposed,
      now: () => nowMs,
      logger: QUIET_LOGGER
    })
    await lookupEntered
    disposed = true
    activeHost = null
    setStructuredAgentSessionHost(null)
    const closePromise = inlineChatDb.close()
    releaseLookup()
    const [sweepResult] = await Promise.all([sweepPromise, closePromise])
    expect(sweepResult.sweptSessionIds).toEqual([])
    expect(deleteSession).not.toHaveBeenCalled()
    expect(host.deps.store.getRecord(orphan.sessionId)).not.toBeNull()

    // Fenced deleteOrcaChat refuses on disposal, host mismatch, or host unbind without bootstrapping.
    setStructuredAgentSessionHost(host)
    expect(
      await deleteOrcaChat(runtime, orphan.sessionId, {
        expectedHost: host,
        isDisposed: () => true
      })
    ).toEqual({ outcome: 'refused', reason: 'unavailable' })
    expect(
      await deleteOrcaChat(runtime, orphan.sessionId, { expectedHost: { other: true } })
    ).toEqual({ outcome: 'refused', reason: 'unavailable' })
    setStructuredAgentSessionHost(null)
    expect(await deleteOrcaChat(runtime, orphan.sessionId, { expectedHost: host })).toEqual({
      outcome: 'refused',
      reason: 'unavailable'
    })

    // RuntimeState.dispose() quiesces an active maintenance orphan sweep before resolving.
    setStructuredAgentSessionHost(host)
    const qDbPath = join(root, 'inline-chats-quiesce.db')
    const seedDb = await openTrackedInlineDb(cleanupCallbacks, qDbPath)
    await seedDb.close()
    let markSweepIn!: () => void
    const sweepIn = new Promise<void>((r) => {
      markSweepIn = r
    })
    let releaseSweep!: () => void
    const sweepGate = new Promise<void>((r) => {
      releaseSweep = r
    })
    let disposeSettled = false
    const deleteSpy = vi.fn(async () => ({ outcome: 'deleted' as const }))
    const runtimeState = new InlineChatServiceRuntimeState({
      runtime,
      eventBus: new InlineChatEventBus(QUIET_LOGGER),
      dbPath: qDbPath,
      domainDbPath: join(root, 'agent-session-domain.db'),
      isSqliteAvailable: () => true,
      getHost: () => host,
      deleteOrcaChat: deleteSpy,
      platform: process.platform,
      now: () => DB_CREATED_AT + 180_000,
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => runtimeState.dispose())
    const openDb = await runtimeState.openDatabaseIfExists()
    const origQ = openDb!.getThreadBySessionId.bind(openDb!)
    vi.spyOn(openDb!, 'getThreadBySessionId').mockImplementation(async (sessionId, fence) => {
      markSweepIn()
      await sweepGate
      return origQ(sessionId, fence)
    })
    const activeSweep = runtimeState.ensureMaintenance(openDb!).sweepOrphans()
    await sweepIn
    const disposePromise = runtimeState.dispose().then(() => {
      disposeSettled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(disposeSettled).toBe(false)
    releaseSweep()
    const [qOutcome] = await Promise.all([activeSweep, disposePromise])
    expect(disposeSettled).toBe(true)
    expect(qOutcome.sweptSessionIds).toEqual([])
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it('Stage 1 R9 P2-3: detects every same-tick pre-allocated WAL commit via -shm header, rejects torn/uninit -shm, and allows cleanly closed DBs', () => {
    const dbPath = join(makeTempDir(cleanupCallbacks, 'orca-r9-p2-3-'), 'prealloc-wal.db')
    seedDomainDb(dbPath, [])
    const matchStamp = (s: ReturnType<typeof readCoherentDomainFileStampSync>) =>
      s.kind === 'present'
        ? confirmDomainDbStamp(dbPath, s.fileStamp, s.snapshotStamp).kind
        : s.kind
    const writer = new SyncDatabase(dbPath)
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0')
      const insert = writer.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
      for (let i = 0; i < 60; i += 1) {
        insert.run(`seed-${i}`, JSON.stringify({ pad: 'x'.repeat(1_500), i }))
      }
      writer.exec('PRAGMA wal_checkpoint(PASSIVE)')
      insert.run('dummy-cycle', '{}')
      let prev = readCoherentDomainFileStampSync(dbPath)
      expect(matchStamp(prev)).toBe('matched')
      let [collisions, missedConfirm] = [0, 0]
      for (let i = 0; i < 100; i += 1) {
        insert.run(`burst-${i}`, `{"i":${i}}`)
        missedConfirm += matchStamp(prev) === 'changed' ? 0 : 1
        const next = readCoherentDomainFileStampSync(dbPath)
        if (prev.kind === 'present' && next.kind === 'present') {
          collisions += next.snapshotStamp === prev.snapshotStamp ? 1 : 0
        } else {
          missedConfirm += 1
        }
        prev = next
      }
      expect([collisions, missedConfirm, matchStamp(prev)]).toEqual([0, 0, 'matched'])
      expect(readDomainProviderHandleRows(dbPath).readable).toBe(true)
    } finally {
      writer.close()
    }
    expect([
      existsSync(`${dbPath}-shm`),
      matchStamp(readCoherentDomainFileStampSync(dbPath))
    ]).toEqual([false, 'matched'])
    const shmPath = `${dbPath}-shm`
    const validHdr = Buffer.alloc(96, 0)
    validHdr[12] = validHdr[60] = 1
    writeFileSync(shmPath, validHdr)
    expect(readCoherentDomainFileStampSync(dbPath).kind).toBe('present')
    const tornHdr = Buffer.from(validHdr)
    tornHdr[56] = 0xff
    for (const badShm of [tornHdr, Buffer.alloc(32, 1), Buffer.alloc(96, 0)]) {
      writeFileSync(shmPath, badShm)
      expect([
        readCoherentDomainFileStampSync(dbPath).kind,
        confirmDomainDbStamp(dbPath, 'a', 'b').kind
      ]).toEqual(['changed', 'changed'])
    }
  })
})
