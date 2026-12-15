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
})
