import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isAgentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { encodeAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/structured-agent-session-projection'
import { CREATE_TAB_FIELDS } from '../../../../shared/rpc-contract/structured-agent-session/structured-agent-session-create-tab-params'
import { assertAllCleanupViewsUnverified } from '../../../inline-chat/inline-chat-uncommitted-promoter.test-fixture'
import { makeTabReserveRequest } from '../../../inline-chat/inline-chat-turn-context.test-fixture'
import { journalDomainDatabasePath } from '../../../native-chat/agent-session-journal/database/journal-host-database'
import { migrateJournalDomainSchema } from '../../../native-chat/agent-session-journal/database/journal-domain-migrations'
import { agentSessionRecordFixture } from '../../../native-chat/testing/agent-session-record-test-fixture'
import SyncDatabase from '../../../sqlite/sync-database'
import { AgentSessionClearIndex } from './agent-session-record-lineage'
import {
  closeTestAgentSessionDatabase,
  openRawJournalDomainStore,
  openTestAgentSessionDatabase
} from './agent-session-record-store-test-harness'
import { AgentSessionRecordStore } from './agent-session-record-store'
import { hasUnreadableSessionTabsState } from './agent-session-records-changed'
import type { AgentSessionStoreState } from './agent-session-store-state'
import {
  agentSessionTabIndexMayHold,
  loadAgentSessionStoreTabsWithStatus
} from './agent-session-tab-index-holds'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const E = '55555555-5555-4555-8555-555555555555'

const cleanupDirs: string[] = []
const cleanupDbs: string[] = []
afterEach(async () => {
  for (const dir of cleanupDbs.splice(0)) {
    await closeTestAgentSessionDatabase(dir)
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function encodeReleased(sessionId: string, workspaceId = 'repo::C:/Repo/X') {
  return JSON.stringify(
    encodeAgentSessionRecord(
      agentSessionRecordFixture({
        sessionId,
        createdAt: 20_000,
        updatedAt: 20_000,
        location: {
          executionHostId: 'local',
          workspaceKind: 'git-worktree',
          workspaceId,
          wslDistro: null
        }
      })
    )
  )
}

function refusalOf(error: unknown) {
  return isAgentSessionRefusalError(error) ? error.refusal : null
}

function clearedRecord(sessionId: string, replacementSessionId: string) {
  return agentSessionRecordFixture({
    sessionId,
    conversationCommand: {
      command: 'clear',
      phase: 'committed',
      state: 'completed',
      replacementSessionId,
      operationId: `clear-${sessionId}`,
      callerKey: 'test'
    }
  })
}

function stateWith(records: ReturnType<typeof clearedRecord>[]): AgentSessionStoreState {
  return {
    records: new Map(records.map((record) => [record.sessionId, record])),
    operations: new Map(),
    retiredClaimKeys: [],
    unreadableRecords: new Map(),
    sessionTabs: null
  }
}

describe('AgentSessionClearIndex', () => {
  it('maintains insertion order and O(1) latest predecessor across newest-first removals and repointing', () => {
    const index = new AgentSessionClearIndex(new Map([['succ', new Set(['p1', 'p2', 'p3'])]]))
    expect(index.list('succ')).toEqual(['p1', 'p2', 'p3'])
    expect(index.latest('succ')).toBe('p3')

    const s1 = stateWith([
      clearedRecord('p1', 'succ'),
      clearedRecord('p2', 'succ'),
      clearedRecord('p3', 'succ')
    ])
    const s2 = stateWith([clearedRecord('p1', 'succ'), clearedRecord('p2', 'succ')])
    index.applyCommitted(s1, s2, { upsert: [], remove: ['p3'] })
    expect(index.list('succ')).toEqual(['p1', 'p2'])
    expect(index.latest('succ')).toBe('p2')

    const s3 = stateWith([clearedRecord('p1', 'succ'), clearedRecord('p2', 'succ-2')])
    index.applyCommitted(s2, s3, { upsert: [['p2', '']], remove: [] })
    expect(index.list('succ')).toEqual(['p1'])
    expect(index.latest('succ')).toBe('p1')
    expect(index.list('succ-2')).toEqual(['p2'])
    expect(index.latest('succ-2')).toBe('p2')

    const s4 = stateWith([])
    index.applyCommitted(s3, s4, { upsert: [], remove: ['p1', 'p2'] })
    expect(index.list('succ')).toEqual([])
    expect(index.latest('succ')).toBeNull()
    expect(index.list('succ-2')).toEqual([])
    expect(index.latest('succ-2')).toBeNull()
  })
})

describe('Stage 2 R7 tab protection, propagation, background validation, and reservation', () => {
  it('P1-4: rejects NUL and lone-surrogate tab IDs at RPC and writer validation before fence and preserves persisted bytes', async () => {
    expect(CREATE_TAB_FIELDS.tabId.safeParse('tab-\ud800').success).toBe(false)
    expect(CREATE_TAB_FIELDS.tabId.safeParse('tab\u0000bad').success).toBe(false)
    expect(CREATE_TAB_FIELDS.tabId.safeParse('tab-valid').success).toBe(true)

    const env = openRawJournalDomainStore([[A, encodeReleased(A)]], 'orca-r7-p1-4-')
    try {
      env.db.exec(
        "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      )
      env.db.prepare("INSERT INTO agent_session_tabs VALUES ('tab-'||char(65533), X'FF', 0)").run()
      const store = env.openStore()
      const fence = new Int32Array(new SharedArrayBuffer(4))
      Atomics.store(fence, 0, 1)

      let err: unknown
      try {
        await store.setSessionTabVisibility(A, true, 'tab-\ud800', { writerFence: fence })
      } catch (caught) {
        err = caught
      }
      expect(refusalOf(err)).toMatchObject({
        code: 'agent_session_operation_invalid',
        details: { reason: 'requestMalformed' }
      })
      expect(Atomics.load(fence, 0)).toBe(1)
      const row = env.db
        .prepare(
          'SELECT hex(CAST(tab_id AS BLOB)) AS tab_hex, hex(CAST(session_id AS BLOB)) AS sess_hex FROM agent_session_tabs'
        )
        .get()
      expect(row).toEqual({ tab_hex: '7461622DEFBFBD', sess_hex: 'FF' })

      // NUL tab ID on clean DB also refuses before consuming the publication fence.
      const clean = openRawJournalDomainStore([[A, encodeReleased(A)]], 'orca-r7-p1-4-clean-')
      try {
        clean.db.exec(
          "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
        )
        const cleanStore = clean.openStore()
        const cleanFence = new Int32Array(new SharedArrayBuffer(4))
        Atomics.store(cleanFence, 0, 1)
        let nulErr: unknown
        try {
          await cleanStore.setSessionTabVisibility(A, true, 'tab\u0000bad', {
            writerFence: cleanFence
          })
        } catch (caught) {
          nulErr = caught
        }
        expect(refusalOf(nulErr)).toMatchObject({
          code: 'agent_session_operation_invalid',
          details: { reason: 'requestMalformed' }
        })
        expect(Atomics.load(cleanFence, 0)).toBe(1)
        expect(cleanStore.getSessionTabId(A)).toBeNull()
      } finally {
        clean.close()
      }
    } finally {
      env.close()
    }
  })

  it('P1-5: propagates freshly detected external tab corruption from worker acknowledgements into live cache and cleanup views atomically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-r7-p1-5-'))
    cleanupDirs.push(dir)
    cleanupDbs.push(dir)
    const dbPath = journalDomainDatabasePath(dir)
    const seed = new SyncDatabase(dbPath)
    migrateJournalDomainSchema(seed)
    seed
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(A, encodeReleased(A, 'repo::C:/Repo/X'))
    seed
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(B, encodeReleased(B, 'repo::C:/Repo/Other'))
    seed.prepare('INSERT INTO agent_session_tabs VALUES(?, ?, ?)').run('tab-a', A, 0)
    seed.exec(
      "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
    )
    seed.close()

    const journalDb = await openTestAgentSessionDatabase(dir)
    const liveStore = AgentSessionRecordStore.open({
      journalDatabase: journalDb,
      records: await journalDb.installRecords(),
      hostId: 'local',
      legacySessionTabIds: []
    })
    expect(liveStore.getSessionTabId(A)).toBe('tab-a')

    // Externally corrupt A's tab position to fractional 1.25 after installation.
    const ext = new SyncDatabase(dbPath)
    try {
      ext.prepare("UPDATE agent_session_tabs SET position = 1.25 WHERE tab_id = 'tab-a'").run()
    } finally {
      ext.close()
    }

    // Unrelated tab show for B discovers corruption on writer and publishes it into liveStore.
    await liveStore.setSessionTabVisibility(B, true, 'two')
    expect(liveStore.getSessionTabId(B)).toBe('two')
    expect(liveStore.getSessionTabId(A)).toBeNull()
    expect(liveStore.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(liveStore)

    // Protected session/tab IDs from the writer also block live duplicate publication.
    const fence = new Int32Array(new SharedArrayBuffer(4))
    Atomics.store(fence, 0, 1)
    let dupErr: unknown
    try {
      await liveStore.setSessionTabVisibility(A, true, 'new-tab', { writerFence: fence })
    } catch (caught) {
      dupErr = caught
    }
    expect(refusalOf(dupErr)).toMatchObject({
      code: 'agent_session_conflict',
      details: { reason: 'tabIdTaken' }
    })
    expect(Atomics.load(fence, 0)).toBe(1)

    // Fresh reader load agrees on unreadable hold and protected state.
    const reloaded = await journalDb.loadRecords()
    expect(hasUnreadableSessionTabsState(reloaded)).toBe(true)
    const freshStore = AgentSessionRecordStore.open({
      journalDatabase: journalDb,
      records: reloaded,
      hostId: 'local',
      legacySessionTabIds: []
    })
    expect(freshStore.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(freshStore)
  })

  it('P1-6: rejects invalid background session IDs and non-canonical meta flag encodings as unreadable', async () => {
    const cases: { name: string; setup: (db: SyncDatabase) => void }[] = [
      {
        name: 'trailing space session id',
        setup: (db) => {
          db.exec(
            "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
          )
          db.prepare("INSERT INTO agent_session_store_meta VALUES ('background_sessions', ?)").run(
            JSON.stringify([`${A} `])
          )
        }
      },
      {
        name: 'invalid non-session-id token',
        setup: (db) => {
          db.exec(
            "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
          )
          db.prepare("INSERT INTO agent_session_store_meta VALUES ('background_sessions', ?)").run(
            JSON.stringify(['bad'])
          )
        }
      },
      {
        name: 'session_tabs_recorded with X FF value',
        setup: (db) => {
          db.exec(
            "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded', X'FF'),('background_sessions_backfilled','1')"
          )
        }
      },
      {
        name: 'background_sessions_backfilled with X FF value',
        setup: (db) => {
          db.exec(
            "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled', X'FF')"
          )
        }
      },
      {
        name: 'background_sessions_backfilled with 0 value',
        setup: (db) => {
          db.exec(
            "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','0')"
          )
        }
      },
      {
        name: 'session_tabs_recorded with BLOB 1 value',
        setup: (db) => {
          db.exec(
            "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded', CAST('1' AS BLOB)),('background_sessions_backfilled','1')"
          )
        }
      }
    ]
    for (const entry of cases) {
      const env = openRawJournalDomainStore([[A, encodeReleased(A)]], 'orca-r7-p1-6-')
      try {
        entry.setup(env.db)
        const loaded = loadAgentSessionStoreTabsWithStatus(env.db)
        const store = env.openStore()
        expect([
          entry.name,
          loaded.hasUnreadableEntries,
          agentSessionTabIndexMayHold(env.db, A),
          store.isSessionExplicitlyClosed(A)
        ]).toEqual([entry.name, true, true, false])
        await assertAllCleanupViewsUnverified(store)
      } finally {
        env.close()
      }
    }
  })

  it('P2-1: blocks creating a second tab mapping for any session whose existing tab row is unreadable', async () => {
    const corruptTabInserts = [
      `INSERT INTO agent_session_tabs VALUES ('unsafe', '${A}', 1.5)`,
      `INSERT INTO agent_session_tabs VALUES ('dup-1', '${A}', 0), ('dup-2', '${A}', 1)`,
      `INSERT INTO agent_session_tabs VALUES ('nul'||char(0)||'tab', '${A}', 0)`,
      `INSERT INTO agent_session_tabs VALUES (X'FFFE', '${A}', 0)`
    ]
    for (const sql of corruptTabInserts) {
      const env = openRawJournalDomainStore([[A, encodeReleased(A)]], 'orca-r7-p2-1-')
      try {
        env.db.exec(
          "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
        )
        env.db.exec(sql)
        const store = env.openStore()
        const fence = new Int32Array(new SharedArrayBuffer(4))
        Atomics.store(fence, 0, 1)
        let err: unknown
        try {
          await store.setSessionTabVisibility(A, true, 'new', { writerFence: fence })
        } catch (caught) {
          err = caught
        }
        expect(refusalOf(err)).toMatchObject({
          code: 'agent_session_conflict',
          details: { reason: 'tabIdTaken' }
        })
        expect(Atomics.load(fence, 0)).toBe(1)
        expect(store.getSessionTabId(A)).toBeNull()
        expect(env.openStore().getSessionTabId(A)).toBeNull()
      } finally {
        env.close()
      }
    }
  })

  it('P2-2: persists background updates durably via overlay when background_sessions is corrupt and refuses when both are corrupt', async () => {
    const rawCorrupt = `["${A}","bad\\u0000id"]`
    const env = openRawJournalDomainStore(
      [
        [A, encodeReleased(A)],
        [B, encodeReleased(B)]
      ],
      'orca-r7-p2-2-'
    )
    try {
      env.db.exec(
        "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      )
      env.db
        .prepare("INSERT INTO agent_session_store_meta VALUES ('background_sessions', ?)")
        .run(rawCorrupt)
      const store = env.openStore()
      await store.setSessionTabVisibility(B, true, 'tab-b')
      await store.setSessionTabVisibility(B, false, undefined, { background: true })
      expect(store.listBackgroundSessionIds()).toEqual([B])
      expect(env.openStore().listBackgroundSessionIds()).toEqual([B])

      const foundRes = await store.founding.commit(
        makeTabReserveRequest(E, 'r7-p2-2-inline', undefined, 'inline-chat')
      )
      expect(foundRes.disposition).toBe('created')
      expect(store.listBackgroundSessionIds()).toEqual([B, E])
      const reopened = env.openStore()
      expect(reopened.listBackgroundSessionIds()).toEqual([B, E])
      expect(
        env.db
          .prepare("SELECT value FROM agent_session_store_meta WHERE key = 'background_sessions'")
          .get()?.value
      ).toBe(rawCorrupt)
      expect(reopened.isSessionExplicitlyClosed(A)).toBe(false)
      await assertAllCleanupViewsUnverified(reopened)

      // Corrupt the overlay as well: background writes must now refuse before consuming writerFence.
      env.db
        .prepare(
          "INSERT OR REPLACE INTO agent_session_store_meta VALUES ('background_sessions_overlay', '{corrupt')"
        )
        .run()
      const fence = new Int32Array(new SharedArrayBuffer(4))
      Atomics.store(fence, 0, 1)
      let dualErr: unknown
      try {
        await store.setSessionTabVisibility(B, false, undefined, {
          background: true,
          writerFence: fence
        })
      } catch (caught) {
        dualErr = caught
      }
      expect(refusalOf(dualErr)).toMatchObject({
        code: 'agent_session_journal_unreadable',
        details: { reason: 'journalCorrupt' }
      })
      expect(Atomics.load(fence, 0)).toBe(1)
    } finally {
      env.close()
    }
  })

  it('P2-3: checks implicit derived ordinary tab reservation before owner acquisition without blocking tabless inline or resume paths', async () => {
    const env = openRawJournalDomainStore([[A, encodeReleased(A)]], 'orca-r7-p2-3-')
    try {
      env.db.exec(
        "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      )
      env.db
        .prepare("INSERT INTO agent_session_tabs VALUES (?, X'FF', 0)")
        .run(structuredAgentSessionTabId(E))
      const store = env.openStore()

      // Ordinary create with implicit derived tab ID must refuse pre-spawn without writing a record.
      let ordErr: unknown
      try {
        await store.reserveOwner(makeTabReserveRequest(E, 'r7-p2-3-ord'))
      } catch (caught) {
        ordErr = caught
      }
      expect(refusalOf(ordErr)).toMatchObject({
        code: 'agent_session_conflict',
        details: { reason: 'tabIdTaken' }
      })
      expect(store.getRecord(E)).toBeNull()

      // Tabless inline-chat create for E is not falsely blocked by the corrupt ordinary tab ID.
      const inlineRes = await store.reserveOwner(
        makeTabReserveRequest(E, 'r7-p2-3-inline', undefined, 'inline-chat')
      )
      expect(inlineRes.disposition).toBe('created')

      // Resume of existing session A (expectedFence !== null, no explicit surfaceTabId) succeeds.
      const existingA = store.getRecord(A)!
      const resumeRes = await store.reserveOwner({
        ...makeTabReserveRequest(A, 'r7-p2-3-resume'),
        location: existingA.location,
        provider: existingA.provider,
        accountHome: existingA.accountHome,
        expectedFence: existingA.lease.runtimeFence
      })
      expect(resumeRes.disposition).toBe('reserved')
    } finally {
      env.close()
    }
  })

  it('Stage 1 R16 P1-1: refuses overwriting malformed session_tabs_recorded or background_sessions_backfilled flags before fence', async () => {
    const malformedValues: (string | Buffer)[] = [
      '0',
      '',
      Buffer.from('1', 'utf8'),
      Buffer.from([0xff])
    ]
    const readMetaRaw = (dbPath: string, key: string) => {
      const check = new SyncDatabase(dbPath)
      try {
        return check
          .prepare(
            'SELECT typeof(value) AS vt, hex(CAST(value AS BLOB)) AS vh FROM agent_session_store_meta WHERE key = ?'
          )
          .get(key)
      } finally {
        check.close()
      }
    }

    for (const rawValue of malformedValues) {
      // Malformed session_tabs_recorded + unrelated show B must refuse before fence and keep bytes intact.
      const dirRec = mkdtempSync(join(tmpdir(), 'orca-r16-p1-1-rec-'))
      cleanupDirs.push(dirRec)
      cleanupDbs.push(dirRec)
      const recDbPath = journalDomainDatabasePath(dirRec)
      const seedRec = new SyncDatabase(recDbPath)
      migrateJournalDomainSchema(seedRec)
      seedRec
        .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
        .run(A, encodeReleased(A, 'repo::C:/Repo/X'))
      seedRec
        .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
        .run(B, encodeReleased(B, 'repo::C:/Repo/Other'))
      seedRec
        .prepare("INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded', ?)")
        .run(rawValue)
      seedRec.exec(
        "INSERT INTO agent_session_store_meta VALUES ('background_sessions_backfilled','1')"
      )
      seedRec.close()
      const beforeRec = readMetaRaw(recDbPath, 'session_tabs_recorded')

      const journalRec = await openTestAgentSessionDatabase(dirRec)
      const storeRec = AgentSessionRecordStore.open({
        journalDatabase: journalRec,
        records: await journalRec.installRecords(),
        hostId: 'local',
        legacySessionTabIds: []
      })
      const fence = new Int32Array(new SharedArrayBuffer(4))
      Atomics.store(fence, 0, 1)
      let showErr: unknown
      try {
        await storeRec.setSessionTabVisibility(B, true, 'tab-b', { writerFence: fence })
      } catch (caught) {
        showErr = caught
      }
      expect(refusalOf(showErr)).toMatchObject({
        code: 'agent_session_journal_unreadable',
        details: { reason: 'journalCorrupt' }
      })
      expect(Atomics.load(fence, 0)).toBe(1)
      expect(readMetaRaw(recDbPath, 'session_tabs_recorded')).toEqual(beforeRec)
      expect(storeRec.isSessionExplicitlyClosed(A)).toBe(false)
      await assertAllCleanupViewsUnverified(storeRec)
      const freshRec = AgentSessionRecordStore.open({
        journalDatabase: journalRec,
        records: await journalRec.loadRecords(),
        hostId: 'local',
        legacySessionTabIds: []
      })
      expect(freshRec.isSessionExplicitlyClosed(A)).toBe(false)
      await assertAllCleanupViewsUnverified(freshRec)

      // Malformed background_sessions_backfilled + startup backfillBackgroundSessions must refuse and keep bytes intact.
      const dirBg = mkdtempSync(join(tmpdir(), 'orca-r16-p1-1-bg-'))
      cleanupDirs.push(dirBg)
      cleanupDbs.push(dirBg)
      const bgDbPath = journalDomainDatabasePath(dirBg)
      const seedBg = new SyncDatabase(bgDbPath)
      migrateJournalDomainSchema(seedBg)
      seedBg
        .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
        .run(A, encodeReleased(A, 'repo::C:/Repo/X'))
      seedBg.exec("INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1')")
      seedBg
        .prepare(
          "INSERT INTO agent_session_store_meta VALUES ('background_sessions_backfilled', ?)"
        )
        .run(rawValue)
      seedBg.close()
      const beforeBg = readMetaRaw(bgDbPath, 'background_sessions_backfilled')

      const journalBg = await openTestAgentSessionDatabase(dirBg)
      const storeBg = AgentSessionRecordStore.open({
        journalDatabase: journalBg,
        records: await journalBg.installRecords(),
        hostId: 'local',
        legacySessionTabIds: []
      })
      let backfillErr: unknown
      try {
        await storeBg.backfillBackgroundSessions(() => false)
      } catch (caught) {
        backfillErr = caught
      }
      expect(refusalOf(backfillErr)).toMatchObject({
        code: 'agent_session_journal_unreadable',
        details: { reason: 'journalCorrupt' }
      })
      expect(readMetaRaw(bgDbPath, 'background_sessions_backfilled')).toEqual(beforeBg)
      expect(storeBg.isSessionExplicitlyClosed(A)).toBe(false)
      await assertAllCleanupViewsUnverified(storeBg)
      const freshBg = AgentSessionRecordStore.open({
        journalDatabase: journalBg,
        records: await journalBg.loadRecords(),
        hostId: 'local',
        legacySessionTabIds: []
      })
      expect(freshBg.isSessionExplicitlyClosed(A)).toBe(false)
      await assertAllCleanupViewsUnverified(freshBg)
    }

    // Colliding TEXT '1' + BLOB twin on session_tabs_recorded keeps the BLOB twin intact on tab show.
    const dirTwin = mkdtempSync(join(tmpdir(), 'orca-r16-p1-1-twin-'))
    cleanupDirs.push(dirTwin)
    cleanupDbs.push(dirTwin)
    const twinDbPath = journalDomainDatabasePath(dirTwin)
    const seedTwin = new SyncDatabase(twinDbPath)
    migrateJournalDomainSchema(seedTwin)
    seedTwin
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(A, encodeReleased(A, 'repo::C:/Repo/X'))
    seedTwin
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(B, encodeReleased(B, 'repo::C:/Repo/Other'))
    seedTwin.exec(
      "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),(CAST('session_tabs_recorded' AS BLOB), X'FF'),('background_sessions_backfilled','1')"
    )
    seedTwin.close()
    const journalTwin = await openTestAgentSessionDatabase(dirTwin)
    const storeTwin = AgentSessionRecordStore.open({
      journalDatabase: journalTwin,
      records: await journalTwin.installRecords(),
      hostId: 'local',
      legacySessionTabIds: []
    })
    await storeTwin.setSessionTabVisibility(B, true, 'tab-b')
    const freshTwin = AgentSessionRecordStore.open({
      journalDatabase: journalTwin,
      records: await journalTwin.loadRecords(),
      hostId: 'local',
      legacySessionTabIds: []
    })
    expect(freshTwin.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(freshTwin)
  })

  it('Stage 1 R16 P2-1: syncs authoritative background and backfill state on external corruption and refuses no-op close when both lists are corrupt', async () => {
    // ADV-5A: external background_sessions corruption + show B clears stale live background list.
    const dir5a = mkdtempSync(join(tmpdir(), 'orca-r16-p2-1-5a-'))
    cleanupDirs.push(dir5a)
    cleanupDbs.push(dir5a)
    const db5aPath = journalDomainDatabasePath(dir5a)
    const seed5a = new SyncDatabase(db5aPath)
    migrateJournalDomainSchema(seed5a)
    seed5a
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(A, encodeReleased(A, 'repo::C:/Repo/X'))
    seed5a
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(B, encodeReleased(B, 'repo::C:/Repo/Other'))
    seed5a.exec(
      "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
    )
    seed5a
      .prepare("INSERT INTO agent_session_store_meta VALUES ('background_sessions', ?)")
      .run(JSON.stringify([A]))
    seed5a.close()

    const journal5a = await openTestAgentSessionDatabase(dir5a)
    const store5a = AgentSessionRecordStore.open({
      journalDatabase: journal5a,
      records: await journal5a.installRecords(),
      hostId: 'local',
      legacySessionTabIds: []
    })
    expect(store5a.listBackgroundSessionIds()).toEqual([A])

    const ext5a = new SyncDatabase(db5aPath)
    try {
      ext5a
        .prepare(
          "INSERT OR REPLACE INTO agent_session_store_meta VALUES ('background_sessions', ?)"
        )
        .run(`["${A}","bad\\u0000id"]`)
    } finally {
      ext5a.close()
    }
    await store5a.setSessionTabVisibility(B, true, 'tab-b')
    expect(store5a.listBackgroundSessionIds()).toEqual([])
    expect(
      AgentSessionRecordStore.open({
        journalDatabase: journal5a,
        records: await journal5a.loadRecords(),
        hostId: 'local',
        legacySessionTabIds: []
      }).listBackgroundSessionIds()
    ).toEqual([])
    await assertAllCleanupViewsUnverified(store5a)

    // External background_sessions_backfilled flip '1' -> '0' clears live backgroundBackfilled too.
    const dirBf = mkdtempSync(join(tmpdir(), 'orca-r16-p2-1-bf-'))
    cleanupDirs.push(dirBf)
    cleanupDbs.push(dirBf)
    const dbBfPath = journalDomainDatabasePath(dirBf)
    const seedBf = new SyncDatabase(dbBfPath)
    migrateJournalDomainSchema(seedBf)
    seedBf
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(A, encodeReleased(A, 'repo::C:/Repo/X'))
    seedBf
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(B, encodeReleased(B, 'repo::C:/Repo/Other'))
    seedBf.exec(
      "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
    )
    seedBf.close()
    const journalBf = await openTestAgentSessionDatabase(dirBf)
    const storeBf = AgentSessionRecordStore.open({
      journalDatabase: journalBf,
      records: await journalBf.installRecords(),
      hostId: 'local',
      legacySessionTabIds: []
    })
    expect(storeBf.isSessionExplicitlyClosed(A)).toBe(true)
    const extBf = new SyncDatabase(dbBfPath)
    try {
      extBf.exec(
        "INSERT OR REPLACE INTO agent_session_store_meta VALUES ('background_sessions_backfilled','0')"
      )
    } finally {
      extBf.close()
    }
    await storeBf.setSessionTabVisibility(B, true, 'tab-b')
    expect(storeBf.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(storeBf)

    // ADV-8A: external background_sessions_overlay corruption while primary is corrupt refuses close E before fence.
    const dir8a = mkdtempSync(join(tmpdir(), 'orca-r16-p2-1-8a-'))
    cleanupDirs.push(dir8a)
    cleanupDbs.push(dir8a)
    const db8aPath = journalDomainDatabasePath(dir8a)
    const seed8a = new SyncDatabase(db8aPath)
    migrateJournalDomainSchema(seed8a)
    seed8a
      .prepare('INSERT INTO agent_session_records(session_id, record_json) VALUES(?, ?)')
      .run(A, encodeReleased(A, 'repo::C:/Repo/X'))
    seed8a.exec(
      "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
    )
    seed8a
      .prepare("INSERT INTO agent_session_store_meta VALUES ('background_sessions', ?)")
      .run(`["${A}","bad\\u0000id"]`)
    seed8a.close()

    const journal8a = await openTestAgentSessionDatabase(dir8a)
    const store8a = AgentSessionRecordStore.open({
      journalDatabase: journal8a,
      records: await journal8a.installRecords(),
      hostId: 'local',
      legacySessionTabIds: []
    })
    const createdE = await store8a.founding.commit(
      makeTabReserveRequest(E, 'r16-p2-1-8a-inline', undefined, 'inline-chat')
    )
    expect(createdE.disposition).toBe('created')
    expect(store8a.listBackgroundSessionIds()).toEqual([E])

    const ext8a = new SyncDatabase(db8aPath)
    try {
      ext8a
        .prepare(
          "INSERT OR REPLACE INTO agent_session_store_meta VALUES ('background_sessions_overlay', ?)"
        )
        .run('["bad"]')
    } finally {
      ext8a.close()
    }
    const fence8a = new Int32Array(new SharedArrayBuffer(4))
    Atomics.store(fence8a, 0, 1)
    let closeErr: unknown
    try {
      await store8a.setSessionTabVisibility(E, false, undefined, { writerFence: fence8a })
    } catch (caught) {
      closeErr = caught
    }
    expect(refusalOf(closeErr)).toMatchObject({
      code: 'agent_session_journal_unreadable',
      details: { reason: 'journalCorrupt' }
    })
    expect(Atomics.load(fence8a, 0)).toBe(1)
  })

  it('Stage 1 R16 P2-2: refuses implicit ordinary reserveOwner when another readable session holds structuredAgentSessionTabId(E)', async () => {
    const env = openRawJournalDomainStore([[A, encodeReleased(A)]], 'orca-r16-p2-2-')
    try {
      env.db.exec(
        "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      )
      env.db
        .prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 0)')
        .run(structuredAgentSessionTabId(E), A)
      const store = env.openStore()

      // Ordinary reserveOwner with implicit derived tab ID must refuse pre-spawn without writing a record.
      let ordErr: unknown
      try {
        await store.reserveOwner(makeTabReserveRequest(E, 'r16-p2-2-ord'))
      } catch (caught) {
        ordErr = caught
      }
      expect(refusalOf(ordErr)).toMatchObject({
        code: 'agent_session_conflict',
        details: { reason: 'tabIdTaken' }
      })
      expect(store.getRecord(E)).toBeNull()

      // Inline-chat create (no surfaceTabId) and resume of A (expectedFence !== null) still succeed.
      const inlineRes = await store.reserveOwner(
        makeTabReserveRequest(E, 'r16-p2-2-inline', undefined, 'inline-chat')
      )
      expect(inlineRes.disposition).toBe('created')
      const existingA = store.getRecord(A)!
      const resumeRes = await store.reserveOwner({
        ...makeTabReserveRequest(A, 'r16-p2-2-resume'),
        location: existingA.location,
        provider: existingA.provider,
        accountHome: existingA.accountHome,
        expectedFence: existingA.lease.runtimeFence
      })
      expect(resumeRes.disposition).toBe('reserved')
    } finally {
      env.close()
    }
  })
})
