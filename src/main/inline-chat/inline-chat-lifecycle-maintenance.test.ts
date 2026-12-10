import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentSessionCancelResult,
  AgentSessionMutationEnvelope,
  AgentSessionMutationResult
} from '../../shared/agent-session/agent-session-wire'
import { agentJournalItemKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import { parseAgentSessionOperationTimestamp } from '../../shared/agent-session/lifecycle/operations/agent-session-host-authority'
import { CLAUDE_STRUCTURED_AGENT } from '../claude/structured/claude-structured-agent-definition'
import { JOURNAL_DOMAIN_SCHEMA_VERSION } from '../native-chat/agent-session-journal/database/journal-domain-migrations'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { createStructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  HOST_TEST_NOW,
  HOST_TEST_SESSION
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  APPROVAL,
  leaveUnfinishedWork
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-leftover-settlement.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import type { StructuredAgentSessionAdapter } from '../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import { StructuredAgentRegistry } from '../native-chat/agent-session-wire/providers/structured-agent-registry'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { deleteOrcaChat } from '../native-chat/chat-deletion/orca-chat-delete'
import {
  captureStructuredSessionSurface,
  retireCapturedStructuredSessionSurface
} from '../runtime/agent-session/lifecycle/structured-agent-session-close'
import {
  seedTestAgentSessionRecordStore,
  withTestAgentSessionDatabase
} from '../runtime/agent-session/records/agent-session-record-store-persistence.test-fixture'
import { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase,
  openTestAgentSessionRecordStore
} from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { migrateSqliteSchema, type SqliteMigration } from '../sqlite/sqlite-schema-write-floor'
import SyncDatabase from '../sqlite/sync-database'
import {
  INLINE_CHAT_MIGRATIONS,
  InlineChatDatabase,
  type CreateInlineChatAnchorInput
} from './inline-chat-database'
import {
  buildInlineChatWatchdogCancelEnvelope,
  createInlineChatApprovalWatchdog,
  createInlineChatLifecycleMaintenance,
  DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS,
  FORGOTTEN_CHAT_META_PREFIX,
  INLINE_CHAT_APPROVAL_WATCHDOG_CALLER,
  reconcileMissingInlineChatThreads,
  sweepOrphanedInlineChatSessions,
  type InlineChatApprovalWatchdogHost,
  type InlineChatPendingApprovalPrompt,
  type InlineChatWatchdogClock,
  type InlineChatWatchdogTimerHandle
} from './inline-chat-lifecycle-maintenance'

const DB_CREATED_AT = 1_800_000_000_000
const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const LINES_SHA = '1111111111111111111111111111111111111111111111111111111111111111'
const QUIET_LOGGER = { warn: () => {} }

const cleanupCallbacks: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.useRealTimers()
  setStructuredAgentSessionHost(null)
  await cleanupCallbacks
    .splice(0)
    .toReversed()
    .reduce<Promise<void>>((chain, fn) => chain.then(() => fn()), Promise.resolve())
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupCallbacks.push(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function makeAnchorInput(
  line: number,
  overrides: Partial<CreateInlineChatAnchorInput> = {}
): CreateInlineChatAnchorInput {
  return {
    repoCommonDirKey: '/repos/demo/.git',
    remoteKeys: ['git-remote:github.com/org/demo'],
    anchorKind: 'commit',
    originCommitSha: COMMIT_A,
    originCommitSubject: 'feat: baseline',
    originCommitTimestamp: 1_700_000_000,
    anchorFilePath: 'src/app.ts',
    startLine: line,
    startCol: 1,
    endLine: line,
    endCol: 16,
    selectedRawText: `const line${line} = ${line}`,
    selectedLinesSha256: LINES_SHA,
    contextBefore: '',
    contextAfter: '',
    ...overrides
  }
}

function seedRootThread(db: InlineChatDatabase, line: number, sessionId: string) {
  return db.createAnchorAndThread(makeAnchorInput(line), {
    sessionId,
    forkKind: 'root',
    originWorkspaceId: 'ws-1',
    originWorktreeIdentityKey: 'wt2:local:ws-1'
  })
}

function openTrackedInlineDb(dbPath: string, nowMs = DB_CREATED_AT): InlineChatDatabase {
  const db = InlineChatDatabase.open(dbPath, { now: () => nowMs })
  cleanupCallbacks.push(() => db.close())
  return db
}

function makeInlineRecord(
  sessionId: string,
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord {
  const base = agentSessionRecordFixture({
    sessionId,
    provider: 'claude',
    accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-home' },
    location: {
      executionHostId: 'local',
      wslDistro: null,
      workspaceId: 'ws-1',
      workspaceKind: 'git-worktree'
    },
    createdAt: DB_CREATED_AT + 10_000,
    updatedAt: DB_CREATED_AT + 10_000
  })
  return {
    ...base,
    purpose: 'inline-chat',
    ...overrides
  }
}

function openReadOnlyInlineChatDb(dbPath: string, nowMs: number): InlineChatDatabase {
  const initial = InlineChatDatabase.open(dbPath, { now: () => nowMs })
  initial.close()
  const raw = new SyncDatabase(dbPath)
  const futureMigration: SqliteMigration = {
    raisesWriteFloor: true,
    sql: 'ALTER TABLE inline_chat_threads ADD COLUMN future_col TEXT NOT NULL DEFAULT ""'
  }
  migrateSqliteSchema(raw, [...INLINE_CHAT_MIGRATIONS, futureMigration])
  raw.close()
  const readOnlyDb = InlineChatDatabase.open(dbPath, { now: () => nowMs })
  cleanupCallbacks.push(() => readOnlyDb.close())
  return readOnlyDb
}

function createFakeClock(startMs: number): {
  clock: InlineChatWatchdogClock
  advanceBy: (deltaMs: number) => void
  pendingTimerCount: () => number
} {
  let currentMs = startMs
  let nextId = 1
  const timers = new Map<number, { dueMs: number; callback: () => void }>()
  return {
    clock: {
      now: () => currentMs,
      setTimeout: (callback, delayMs) => {
        const id = nextId++
        timers.set(id, { dueMs: currentMs + Math.max(0, delayMs), callback })
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fake clock maps opaque timer handles strictly through its paired clearTimeout.
        return id as unknown as InlineChatWatchdogTimerHandle
      },
      clearTimeout: (handle) => {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: reverses the numeric handle minted by this fake clock's setTimeout.
        timers.delete(handle as unknown as number)
      }
    },
    advanceBy: (deltaMs) => {
      currentMs += deltaMs
      let fired = true
      while (fired) {
        fired = false
        let nextDueId: number | null = null
        let nextDueTime = Number.POSITIVE_INFINITY
        for (const [id, entry] of timers) {
          if (entry.dueMs <= currentMs && entry.dueMs < nextDueTime) {
            nextDueId = id
            nextDueTime = entry.dueMs
          }
        }
        if (nextDueId !== null) {
          const entry = timers.get(nextDueId)
          timers.delete(nextDueId)
          if (entry) {
            fired = true
            entry.callback()
          }
        }
      }
    },
    pendingTimerCount: () => timers.size
  }
}

async function openRealReadOnlyAgentSessionRecordStore(
  stateDirectory: string
): Promise<AgentSessionRecordStore> {
  await withTestAgentSessionDatabase(stateDirectory, (db) =>
    db.pragma(`user_version = ${JOURNAL_DOMAIN_SCHEMA_VERSION + 1}`)
  )
  const journalDatabase = await openTestAgentSessionDatabase(stateDirectory)
  cleanupCallbacks.push(() => closeTestAgentSessionDatabase(stateDirectory))
  return AgentSessionRecordStore.open({
    journalDatabase,
    records: await journalDatabase.loadRecords(),
    hostId: 'local',
    legacySessionTabIds: [],
    deletedChats: []
  })
}

async function createRealHostAndRuntime(root: string, nowMs: number) {
  const store = await openTestAgentSessionRecordStore(root)
  const journalDatabase = await openTestAgentSessionDatabase(root)
  cleanupCallbacks.push(() => closeTestAgentSessionDatabase(root))
  const unused = (): never => {
    throw new Error('unused adapter method in lifecycle maintenance test')
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests exercise real store/deleteOrcaChat/subscribe without spawning external agent CLIs.
  const adapter = {
    supportsCreate: () => true,
    compact: unused,
    changeThreadGoal: unused,
    rewind: unused,
    recoverRewind: unused,
    copyConversation: unused
  } as unknown as StructuredAgentSessionAdapter
  const host = new StructuredAgentSessionHost({
    agents: new StructuredAgentRegistry([{ definition: CLAUDE_STRUCTURED_AGENT, adapter }]),
    logger: createStructuredAgentSessionLogger(),
    store,
    adapter,
    journalDatabase,
    claimKeyId: 'lifecycle-test-key',
    mintSpawnToken: () => 'spawn-unused',
    now: () => nowMs
  })
  setStructuredAgentSessionHost(host)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat only reads these runtime members.
  const runtime = {
    ensureStructuredAgentSessionHost: () => Promise.resolve(),
    captureStructuredAgentSessionPresentation: () => null,
    bots: { list: () => [] }
  } as unknown as OrcaRuntimeService

  cleanupCallbacks.push(async () => {
    setStructuredAgentSessionHost(null)
    await host.flushAllStreamedEvents()
  })
  return { host, store, runtime }
}

describe('sweepOrphanedInlineChatSessions (startup idle orphan sweep)', () => {
  it('protects pre-watermark, fresh, live-lease, subscribed, regular, and linked records while sweeping genuine orphans', async () => {
    const root = makeTempDir('orca-ic-sweep-')
    const nowMs = DB_CREATED_AT + 120_000
    const inlineChatDb = openTrackedInlineDb(join(root, 'inline-chats.db'))
    expect(seedRootThread(inlineChatDb, 10, 'inline-linked-01').thread.sessionId).toBe(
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
    const regularBase = makeInlineRecord('regular-chat-01', { purpose: undefined })
    const linkedRecord = makeInlineRecord('inline-linked-01')
    const subscribedOrphan = makeInlineRecord('inline-subbed-01')
    const genuineOrphan = makeInlineRecord('inline-orphan-01')
    const inlineRecords = [
      preWatermark,
      exactBoundaryFresh,
      liveLease,
      linkedRecord,
      subscribedOrphan,
      genuineOrphan
    ]

    await seedTestAgentSessionRecordStore(root, {
      records: [...inlineRecords, regularBase],
      backgroundSessionIds: inlineRecords.map((record) => record.sessionId)
    })

    const { host, store, runtime } = await createRealHostAndRuntime(root, nowMs)
    await host.subscribe({
      id: 'active-viewer',
      sessionId: subscribedOrphan.sessionId,
      emit: () => {}
    })
    expect(host.getSessionSubscriberCount(subscribedOrphan.sessionId)).toBe(1)

    const result = await sweepOrphanedInlineChatSessions({
      inlineChatDb,
      deleteSession: (sessionId) => deleteOrcaChat(runtime, sessionId),
      getHost: () => host,
      now: () => nowMs,
      logger: QUIET_LOGGER
    })

    expect(result).toEqual({ sweptSessionIds: ['inline-orphan-01'], inspectedCount: 6 })
    expect(store.getRecord('inline-orphan-01')).toBeNull()
    for (const id of [
      'inline-pre-wm-01',
      'inline-fresh-01',
      'inline-live-01',
      'regular-chat-01',
      'inline-linked-01',
      'inline-subbed-01'
    ]) {
      expect(store.getRecord(id)).not.toBeNull()
    }
    expect(inlineChatDb.getThreadBySessionId('inline-linked-01')).not.toBeNull()
  })

  it('fails closed when inline-chats.db is readOnly, closed, missing db_created_at, corrupt, or store is readOnly/uninstalled', async () => {
    const root = makeTempDir('orca-ic-sweep-guards-')
    const nowMs = DB_CREATED_AT + 120_000
    const orphan = makeInlineRecord('inline-orphan-guard-01')
    await seedTestAgentSessionRecordStore(root, {
      records: [orphan],
      backgroundSessionIds: [orphan.sessionId]
    })
    const { host, store, runtime } = await createRealHostAndRuntime(root, nowMs)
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

    const readOnlyDb = openReadOnlyInlineChatDb(join(root, 'readonly.db'), DB_CREATED_AT)
    expect(await runSweep(readOnlyDb)).toEqual({
      sweptSessionIds: [],
      skippedReason: 'inline-db-read-only',
      inspectedCount: 0
    })

    const writableDb = openTrackedInlineDb(join(root, 'writable.db'))
    const noWatermarkDb = {
      isOpen: () => writableDb.isOpen(),
      readOnly: writableDb.readOnly,
      checkIntegrity: () => writableDb.checkIntegrity(),
      getDbCreatedAt: () => null,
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
    const damagedDb = openTrackedInlineDb(damagedPath)
    const sabotage = new SyncDatabase(damagedPath)
    sabotage.exec('DROP TABLE inline_chat_threads')
    sabotage.close()
    expect(await runSweep(damagedDb)).toEqual({
      sweptSessionIds: [],
      skippedReason: 'inline-db-integrity-failed',
      inspectedCount: 0
    })

    writableDb.close()
    expect(await runSweep(writableDb)).toEqual({
      sweptSessionIds: [],
      skippedReason: 'inline-db-closed',
      inspectedCount: 0
    })
    expect(store.getRecord(orphan.sessionId)).not.toBeNull()

    const newerRoot = makeTempDir('orca-ic-sweep-ro-store-')
    const newerInlineDb = openTrackedInlineDb(join(newerRoot, 'inline.db'))
    await seedTestAgentSessionRecordStore(newerRoot, { records: [orphan] })
    const roStore = await openRealReadOnlyAgentSessionRecordStore(newerRoot)
    expect(roStore.readOnly).toBe(true)
    expect(await runSweep(newerInlineDb, () => ({ deps: { store: roStore } }))).toEqual({
      sweptSessionIds: [],
      skippedReason: 'store-read-only',
      inspectedCount: 0
    })
  })
})

describe('reconcileMissingInlineChatThreads (confirmed-missing read-time reconciliation)', () => {
  it('prunes via explicit journal.forgotten-chat tombstone even when host is uninstalled and keeps non-tombstoned threads intact', async () => {
    const root = makeTempDir('orca-ic-reconcile-tombstone-')
    const inlineChatDb = openTrackedInlineDb(join(root, 'inline-chats.db'))
    const tombstoned = seedRootThread(inlineChatDb, 12, 'inline-tombstoned-01')
    const surviving = seedRootThread(inlineChatDb, 24, 'inline-uninstalled-keep-01')

    await withTestAgentSessionDatabase(root, (db) => {
      db.prepare('INSERT INTO agent_session_store_meta (key, value) VALUES (?, ?)').run(
        `${FORGOTTEN_CHAT_META_PREFIX}inline-tombstoned-01`,
        '1'
      )
    })

    const result = reconcileMissingInlineChatThreads(
      {
        inlineChatDb,
        getHost: () => null,
        domainDbPath: journalDomainDatabasePath(root),
        logger: QUIET_LOGGER
      },
      ['inline-tombstoned-01', 'inline-uninstalled-keep-01']
    )

    expect(result).toEqual({
      prunedSessionIds: ['inline-tombstoned-01'],
      deletedAnchorIds: [tombstoned.anchor.id]
    })
    expect(inlineChatDb.getThreadBySessionId('inline-tombstoned-01')).toBeNull()
    expect(inlineChatDb.getAnchorById(tombstoned.anchor.id)).toBeNull()
    expect(inlineChatDb.getThreadBySessionId('inline-uninstalled-keep-01')).not.toBeNull()
    expect(inlineChatDb.getAnchorById(surviving.anchor.id)).not.toBeNull()
  })

  it('never deletes on readOnly store or unreadable rows, and prunes confirmed missing threads on writable store', async () => {
    const root = makeTempDir('orca-ic-reconcile-store-')
    const inlineChatDb = openTrackedInlineDb(join(root, 'inline-chats.db'))
    const liveEntry = seedRootThread(inlineChatDb, 1, 'inline-live-keep-01')
    const unreadableEntry = seedRootThread(inlineChatDb, 2, 'inline-corrupt-keep-01')
    const missingEntry = seedRootThread(inlineChatDb, 3, 'inline-missing-prune-01')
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

    const readOnlyRoot = makeTempDir('orca-ic-reconcile-ro-')
    await seedTestAgentSessionRecordStore(readOnlyRoot, {
      records: [makeInlineRecord('inline-live-keep-01')]
    })
    const roStore = await openRealReadOnlyAgentSessionRecordStore(readOnlyRoot)
    expect(roStore.readOnly).toBe(true)

    expect(
      reconcileMissingInlineChatThreads(
        {
          inlineChatDb,
          getHost: () => ({ deps: { store: roStore } }),
          domainDbPath: journalDomainDatabasePath(readOnlyRoot),
          logger: QUIET_LOGGER
        },
        allIds
      )
    ).toEqual({ prunedSessionIds: [], deletedAnchorIds: [] })
    expect(inlineChatDb.getThreadBySessionId('inline-missing-prune-01')).not.toBeNull()

    expect(
      reconcileMissingInlineChatThreads(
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
    expect(inlineChatDb.getThreadBySessionId('inline-missing-prune-01')).toBeNull()
    expect(inlineChatDb.getAnchorById(missingEntry.anchor.id)).toBeNull()
    expect(inlineChatDb.getThreadBySessionId('inline-live-keep-01')).not.toBeNull()
    expect(inlineChatDb.getAnchorById(liveEntry.anchor.id)).not.toBeNull()
    expect(inlineChatDb.getThreadBySessionId('inline-corrupt-keep-01')).not.toBeNull()
    expect(inlineChatDb.getAnchorById(unreadableEntry.anchor.id)).not.toBeNull()

    const roInlineDb = openReadOnlyInlineChatDb(join(root, 'inline-ro.db'), DB_CREATED_AT)
    expect(
      reconcileMissingInlineChatThreads(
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

describe('InlineChatApprovalWatchdog (15-minute unviewed pending-approval timeout)', () => {
  async function createPendingApprovalRig(): Promise<{
    rig: QueuedMessageTestRig
    approvalItemId: string
  }> {
    const rig = await createQueuedMessageTestRig({
      attach: { purpose: 'inline-chat' }
    })
    cleanupCallbacks.push(() => rig.dispose())
    await eventually(() =>
      expect(rig.host.collaboratorsForTests().sessions.get(HOST_TEST_SESSION)?.child?.phase).toBe(
        'ready'
      )
    )
    rig.adapter.routePromptCancel = () => ({ kind: 'dismiss' })
    await leaveUnfinishedWork(rig, { prompt: true })
    const approvalItemId = agentJournalItemKey(APPROVAL)
    const item = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(item?.body.kind).toBe('approval')
    if (item?.body.kind === 'approval') {
      expect(item.body.resolution.state).toBe('pending')
    }
    return { rig, approvalItemId }
  }

  it('cancels a real pending approval prompt at 15m00s (not 14m59s) with a deterministic idempotent envelope', async () => {
    const { rig, approvalItemId } = await createPendingApprovalRig()
    const fake = createFakeClock(HOST_TEST_NOW)
    const cancelled: { sessionId: string; prompt: InlineChatPendingApprovalPrompt }[] = []

    const watchdog = createInlineChatApprovalWatchdog({
      getHost: () => rig.host,
      clock: fake.clock,
      onWatchdogCancelled: (sessionId, prompt) => {
        cancelled.push({ sessionId, prompt })
      },
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => watchdog.dispose())

    const prompt = { turnId: 'unfinished', itemId: approvalItemId, expectedRevision: 1 }
    watchdog.onPendingApproval(HOST_TEST_SESSION, prompt)
    expect(watchdog.isTimerArmed(HOST_TEST_SESSION)).toBe(true)

    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS - 1_000)
    await watchdog.whenIdle()
    expect(cancelled).toEqual([])
    const beforeExpiry = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(beforeExpiry?.body.kind === 'approval' && beforeExpiry.body.resolution.state).toBe(
      'pending'
    )

    fake.advanceBy(1_000)
    await watchdog.whenIdle()
    const afterExpiry = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(afterExpiry?.body.kind).toBe('approval')
    if (afterExpiry?.body.kind === 'approval') {
      expect(afterExpiry.body.resolution.state).toBe('cancelled')
      expect(afterExpiry.body.resolution.resolvedBy).toBe(
        INLINE_CHAT_APPROVAL_WATCHDOG_CALLER.callerKey
      )
    }
    expect(cancelled).toEqual([{ sessionId: HOST_TEST_SESSION, prompt }])

    const expectedEnvelope = buildInlineChatWatchdogCancelEnvelope({
      sessionId: HOST_TEST_SESSION,
      prompt,
      timestampMs: HOST_TEST_NOW,
      expectedRuntimeFence: rig.store.getRecord(HOST_TEST_SESSION)?.lease.runtimeFence ?? null
    })
    expect(parseAgentSessionOperationTimestamp(expectedEnvelope.clientOperationId)).toBe(
      HOST_TEST_NOW
    )
    const replay = await rig.host.cancel(INLINE_CHAT_APPROVAL_WATCHDOG_CALLER, {
      envelope: expectedEnvelope,
      turnId: prompt.turnId,
      prompt: { itemId: prompt.itemId, expectedRevision: prompt.expectedRevision }
    })
    expect(replay.ok).toBe(true)
    if (replay.ok) {
      expect(replay.replayed).toBe(true)
    }
  })

  it('resets the 15-minute clock on re-subscribe at minute 14 and fires 15 minutes after unsubscribe', async () => {
    const { rig, approvalItemId } = await createPendingApprovalRig()
    const fake = createFakeClock(HOST_TEST_NOW)
    const watchdog = createInlineChatApprovalWatchdog({
      getHost: () => rig.host,
      clock: fake.clock,
      logger: QUIET_LOGGER
    })
    cleanupCallbacks.push(() => watchdog.dispose())

    const prompt = { turnId: 'unfinished', itemId: approvalItemId, expectedRevision: 1 }
    watchdog.onPendingApproval(HOST_TEST_SESSION, prompt)

    fake.advanceBy(14 * 60 * 1_000)
    await rig.host.subscribe({
      id: 'inline-window-1',
      sessionId: HOST_TEST_SESSION,
      emit: () => {}
    })
    expect(rig.host.getSessionSubscriberCount(HOST_TEST_SESSION)).toBe(1)
    watchdog.onSubscriberCountChanged(HOST_TEST_SESSION, 1)
    expect(watchdog.isTimerArmed(HOST_TEST_SESSION)).toBe(false)

    fake.advanceBy(2 * 60 * 1_000)
    await watchdog.whenIdle()
    const whileSubscribed = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(whileSubscribed?.body.kind === 'approval' && whileSubscribed.body.resolution.state).toBe(
      'pending'
    )

    rig.host.unsubscribe(HOST_TEST_SESSION, 'inline-window-1')
    expect(rig.host.getSessionSubscriberCount(HOST_TEST_SESSION)).toBe(0)
    watchdog.onSubscriberCountChanged(HOST_TEST_SESSION, 0)
    expect(watchdog.isTimerArmed(HOST_TEST_SESSION)).toBe(true)

    fake.advanceBy(DEFAULT_INLINE_CHAT_APPROVAL_TIMEOUT_MS - 1_000)
    await watchdog.whenIdle()
    const atFresh14m59s = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(atFresh14m59s?.body.kind === 'approval' && atFresh14m59s.body.resolution.state).toBe(
      'pending'
    )

    fake.advanceBy(1_000)
    await watchdog.whenIdle()
    const atFresh15m00s = await rig.host.approvalPrompt(HOST_TEST_SESSION, approvalItemId)
    expect(atFresh15m00s?.body.kind === 'approval' && atFresh15m00s.body.resolution.state).toBe(
      'cancelled'
    )
  })

  it('cancels timers cleanly on approval clearance, default global fake timers, and maintenance dispose', async () => {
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

    const root = makeTempDir('orca-ic-maintenance-facade-')
    const inlineChatDb = InlineChatDatabase.open(join(root, 'inline-chats.db'), {
      now: () => HOST_TEST_NOW
    })
    cleanupCallbacks.push(() => inlineChatDb.close())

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
  it('refuses visible=true at host tab choke point and retires a stray tab while keeping background membership', async () => {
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
})
