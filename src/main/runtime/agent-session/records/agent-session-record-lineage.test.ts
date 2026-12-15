import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { isAgentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { createOrcaSessionId } from '../../../../shared/agent-session/identity/orca-session-address'
import { canonicalOrcaSessionId } from '../../orchestration/addressing/session-lineage/canonical-orca-session-id'
import { conversationRecordReader } from '../../orchestration/addressing/session-lineage/structured-session-lineage'
import { encodeAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/structured-agent-session-projection'
import { CREATE_TAB_FIELDS } from '../../../../shared/rpc-contract/structured-agent-session/structured-agent-session-create-tab-params'
import {
  assertAllCleanupViewsUnverified,
  assertCleanupViews,
  spySelectPlans
} from '../../../inline-chat/inline-chat-uncommitted-promoter.test-fixture'
import { makeTabReserveRequest } from '../../../inline-chat/inline-chat-turn-context.test-fixture'
import { journalDomainDatabasePath } from '../../../native-chat/agent-session-journal/database/journal-host-database'
import { migrateJournalDomainSchema } from '../../../native-chat/agent-session-journal/database/journal-domain-migrations'
import { JournalSqlBatch } from '../../../native-chat/agent-session-journal/journal-sql-batch'
import { installAgentSessionStoreRows } from './agent-session-record-rows'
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
const B = createOrcaSessionId(() => '22222222-2222-4222-8222-222222222222')
const C = '33333333-3333-4333-8333-333333333333'
const D = '44444444-4444-4444-8444-444444444444'
const E = '55555555-5555-4555-8555-555555555555'

const cleanupDirs: string[] = []
afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await closeTestAgentSessionDatabase(dir)
    rmSync(dir, { recursive: true, force: true })
  }
})

function encodeReleased(sessionId: string, workspaceId = 'repo::C:/Repo/X') {
  const location = { workspaceKind: 'git-worktree' as const, workspaceId }
  const times = { createdAt: 20_000, updatedAt: 20_000 }
  const record = agentSessionRecordFixture({ sessionId, location, ...times })
  return JSON.stringify(encodeAgentSessionRecord(record))
}

const META_OK =
  "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
const malformed = {
  code: 'agent_session_operation_invalid',
  details: { reason: 'requestMalformed' }
}
const catchRefusal = (fn: () => Promise<unknown>) =>
  Promise.resolve()
    .then(fn)
    .then(
      () => null,
      (error: unknown) => (isAgentSessionRefusalError(error) ? error.refusal : null)
    )
const taken = { code: 'agent_session_conflict', details: { reason: 'tabIdTaken' } }
const corrupt = { code: 'agent_session_journal_unreadable', details: { reason: 'journalCorrupt' } }
const reject = async (fn: () => Promise<unknown>, expected = taken) =>
  expect(await catchRefusal(fn)).toMatchObject(expected)
const setMeta = (db: SyncDatabase, key: string, value: string | Uint8Array) =>
  db.prepare('INSERT OR REPLACE INTO agent_session_store_meta VALUES (?, ?)').run(key, value)
const insertRecord = 'INSERT INTO agent_session_records VALUES (?,?)'
const putRecord = (db: SyncDatabase, id: string | Buffer, json: string) =>
  db.prepare(insertRecord).run(id, json)
const tabB = (db: SyncDatabase) =>
  db.prepare("INSERT INTO agent_session_tabs VALUES ('tab-b',?,0)").run(B)
const tabA = (db: SyncDatabase) =>
  db.prepare("INSERT INTO agent_session_tabs VALUES ('tab-a',?,0)").run(A)
const ownerA = (db: SyncDatabase, kind: string) =>
  kind === 'background'
    ? setMeta(db, 'background_sessions', JSON.stringify([A]))
    : db.prepare("INSERT INTO agent_session_tabs VALUES ('tab-a',?,1)").run(A)
const retireA = `DELETE FROM agent_session_tabs WHERE tab_id='tab-a'; DELETE FROM agent_session_store_meta WHERE key='background_sessions'`
const otherA = encodeReleased(A, 'repo::C:/Repo/Y')

function rawOwner(prefix: string, ids = [A], meta = META_OK) {
  const rows = ids.map((id): [string, string] => [id, encodeReleased(id)])
  const env = openRawJournalDomainStore(rows, prefix)
  onTestFinished(env.close)
  env.db.exec(meta)
  return env
}

async function seedWorkerJournal(
  prefix: string,
  ids: readonly string[],
  seedDb?: (db: SyncDatabase) => void,
  withDefaultMeta = true
) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  const dbPath = journalDomainDatabasePath(dir)
  const seed = new SyncDatabase(dbPath)
  migrateJournalDomainSchema(seed)
  ids.forEach((id) =>
    putRecord(seed, id, encodeReleased(id, id === A ? 'repo::C:/Repo/X' : 'repo::C:/Repo/Other'))
  )
  if (withDefaultMeta) {
    seed.exec(META_OK)
  }
  seedDb?.(seed)
  seed.close()
  const journal = await openTestAgentSessionDatabase(dir)
  const options = { journalDatabase: journal, hostId: 'local', legacySessionTabIds: [] }
  const openWith = (records: Awaited<ReturnType<typeof journal.loadRecords>>) =>
    AgentSessionRecordStore.open({ ...options, records })
  const openFresh = async () => openWith(await journal.loadRecords())
  const execExt = <Result>(fn: (db: SyncDatabase) => Result) => {
    const ext = new SyncDatabase(dbPath)
    try {
      return fn(ext)
    } finally {
      ext.close()
    }
  }
  return { dir, dbPath, journal, openFresh, openWith, execExt }
}

async function seedWorkerStore(...args: Parameters<typeof seedWorkerJournal>) {
  const ctx = await seedWorkerJournal(...args)
  return { ...ctx, store: ctx.openWith(await ctx.journal.installRecords()) }
}

function clearedRecord(sessionId: string, replacementSessionId: string) {
  const clear = { command: 'clear', phase: 'committed', state: 'completed' } as const
  const operationId = `clear-${sessionId}`
  const conversationCommand = { ...clear, replacementSessionId, operationId, callerKey: 'test' }
  return agentSessionRecordFixture({ sessionId, conversationCommand })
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
  it('maintains deterministic order and O(1) latest predecessor across removals and repointing', () => {
    const index = new AgentSessionClearIndex(new Map([['succ', new Set(['p3', 'p1', 'p2'])]]))
    expect(index.list('succ')).toEqual(['p1', 'p2', 'p3'])
    expect(index.latest('succ')).toBe('p3')

    const predecessors = ['p1', 'p2', 'p3'].map((id) => clearedRecord(id, 'succ'))
    const s1 = stateWith(predecessors)
    const s2 = stateWith(predecessors.slice(0, 2))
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

const makeFence = () => new Int32Array(new SharedArrayBuffer(4)).fill(1)

describe('Stage 2 R7 tab protection, propagation, background validation, and reservation', () => {
  it('P1-4: rejects NUL and lone-surrogate tab IDs at RPC and writer validation before fence and preserves persisted bytes', async () => {
    expect(CREATE_TAB_FIELDS.tabId.safeParse('tab-\ud800').success).toBe(false)
    expect(CREATE_TAB_FIELDS.tabId.safeParse('tab\u0000bad').success).toBe(false)
    expect(CREATE_TAB_FIELDS.tabId.safeParse('tab-valid').success).toBe(true)

    const env = rawOwner('orca-r7-p1-4-')
    env.db.prepare("INSERT INTO agent_session_tabs VALUES ('tab-'||char(65533), X'FF', 0)").run()
    const store = env.openStore()
    const fence = makeFence()
    const badTab = () =>
      store.setSessionTabVisibility(A, true, 'tab-\ud800', { writerFence: fence })
    await reject(badTab, malformed)
    expect(Atomics.load(fence, 0)).toBe(1)
    const hex =
      'SELECT hex(CAST(tab_id AS BLOB)) AS tab_hex, hex(CAST(session_id AS BLOB)) AS sess_hex FROM agent_session_tabs'
    expect(env.db.prepare(hex).get()).toEqual({ tab_hex: '7461622DEFBFBD', sess_hex: 'FF' })

    const clean = rawOwner('orca-r7-p1-4-clean-')
    const cleanStore = clean.openStore()
    const cleanFence = makeFence()
    const options = { writerFence: cleanFence }
    await reject(
      () => cleanStore.setSessionTabVisibility(A, true, 'tab\u0000bad', options),
      malformed
    )
    expect(Atomics.load(cleanFence, 0)).toBe(1)
    expect(cleanStore.getSessionTabId(A)).toBeNull()
  })

  it('P1-5: propagates freshly detected external tab corruption from worker acknowledgements into live cache and cleanup views atomically', async () => {
    const ctx = await seedWorkerStore('orca-r7-p1-5-', [A, B], tabA)
    expect(ctx.store.getSessionTabId(A)).toBe('tab-a')
    ctx.execExt((ext) =>
      ext.prepare("UPDATE agent_session_tabs SET position = 1.25 WHERE tab_id = 'tab-a'").run()
    )
    await ctx.store.setSessionTabVisibility(B, true, 'two')
    expect(ctx.store.getSessionTabId(B)).toBe('two')
    expect(ctx.store.getSessionTabId(A)).toBeNull()
    expect(ctx.store.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(ctx.store)

    const fence = makeFence()
    await reject(() =>
      ctx.store.setSessionTabVisibility(A, true, 'new-tab', { writerFence: fence })
    )
    expect(Atomics.load(fence, 0)).toBe(1)

    const reloaded = await ctx.journal.loadRecords()
    expect(hasUnreadableSessionTabsState(reloaded)).toBe(true)
    const freshStore = ctx.openWith(reloaded)
    expect(freshStore.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(freshStore)
  })

  it('P1-6: rejects invalid background session IDs and non-canonical meta flag encodings as unreadable', async () => {
    const recorded = (value: string) =>
      META_OK.replace("'session_tabs_recorded','1'", `'session_tabs_recorded',${value}`)
    const backfilled = (value: string) =>
      META_OK.replace(
        "'background_sessions_backfilled','1'",
        `'background_sessions_backfilled',${value}`
      )
    const cases: [string, string][] = [
      [
        'unrecorded background',
        `INSERT INTO agent_session_store_meta VALUES ('background_sessions','["${A}"]')`
      ],
      ['trailing space session id', `${META_OK},('background_sessions','["${A} "]')`],
      ['invalid non-session-id token', `${META_OK},('background_sessions','["bad"]')`],
      ['session_tabs_recorded with X FF value', recorded("X'FF'")],
      ['background_sessions_backfilled with X FF value', backfilled("X'FF'")],
      ['background_sessions_backfilled with 0 value', backfilled("'0'")],
      ['session_tabs_recorded with BLOB 1 value', recorded("CAST('1' AS BLOB)")]
    ]
    for (const [name, sql] of cases) {
      const env = rawOwner('orca-r7-p1-6-', [A], sql)
      const loaded = loadAgentSessionStoreTabsWithStatus(env.db)
      const store = env.openStore()
      expect([
        name,
        loaded.hasUnreadableEntries,
        agentSessionTabIndexMayHold(env.db, A),
        store.isSessionExplicitlyClosed(A)
      ]).toEqual([name, true, true, false])
      await assertAllCleanupViewsUnverified(store)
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
      const env = rawOwner('orca-r7-p2-1-')
      env.db.exec(sql)
      const store = env.openStore()
      const fence = makeFence()
      await reject(() => store.setSessionTabVisibility(A, true, 'new', { writerFence: fence }))
      expect(Atomics.load(fence, 0)).toBe(1)
      expect(store.getSessionTabId(A)).toBeNull()
      expect(env.openStore().getSessionTabId(A)).toBeNull()
    }
  })

  it('P2-2: persists background updates durably via overlay when background_sessions is corrupt and refuses when both are corrupt', async () => {
    const rawCorrupt = `["${A}","bad\\u0000id"]`
    const env = rawOwner('orca-r7-p2-2-', [A, B])
    setMeta(env.db, 'background_sessions', rawCorrupt)
    const store = env.openStore()
    await store.setSessionTabVisibility(B, true, 'tab-b')
    await store.setSessionTabVisibility(B, false, undefined, { background: true })
    expect(store.listBackgroundSessionIds()).toEqual([B])
    expect(env.openStore().listBackgroundSessionIds()).toEqual([B])
    const request = makeTabReserveRequest(E, 'r7-p2-2-inline', undefined, 'inline-chat')
    expect((await store.founding.commit(request)).disposition).toBe('created')
    expect(store.listBackgroundSessionIds()).toEqual([B, E])
    const reopened = env.openStore()
    expect(reopened.listBackgroundSessionIds()).toEqual([B, E])
    const bg = "SELECT value FROM agent_session_store_meta WHERE key = 'background_sessions'"
    expect(env.db.prepare(bg).get()?.value).toBe(rawCorrupt)
    expect(reopened.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(reopened)

    setMeta(env.db, 'background_sessions_overlay', '{corrupt')
    const fence = makeFence()
    const options = { background: true, writerFence: fence } as const
    await reject(() => store.setSessionTabVisibility(B, false, undefined, options), corrupt)
    expect(Atomics.load(fence, 0)).toBe(1)
  })

  it.each(['r7-p2-3', 'r16-p2-2'])(
    '%s: protects implicit ordinary tab reservations held by unreadable and readable owners without blocking inline or resume',
    async (prefix) => {
      const env = rawOwner(`orca-${prefix}-`)
      const owner = prefix === 'r7-p2-3' ? Buffer.from([0xff]) : A
      env.db
        .prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 0)')
        .run(structuredAgentSessionTabId(E), owner)
      const store = env.openStore()
      await reject(() => store.reserveOwner(makeTabReserveRequest(E, `${prefix}-ord`)))
      expect(store.getRecord(E)).toBeNull()
      const inline = makeTabReserveRequest(E, `${prefix}-inline`, undefined, 'inline-chat')
      expect((await store.reserveOwner(inline)).disposition).toBe('created')
      const existingA = store.getRecord(A)!
      const resumed = await store.reserveOwner({
        ...makeTabReserveRequest(A, `${prefix}-resume`),
        location: existingA.location,
        provider: existingA.provider,
        accountHome: existingA.accountHome,
        expectedFence: existingA.lease.runtimeFence
      })
      expect(resumed.disposition).toBe('reserved')
    }
  )

  it('Stage 1 R16 P1-1: refuses overwriting malformed session_tabs_recorded or background_sessions_backfilled flags before fence', async () => {
    const malformedValues = ['0', '', Buffer.from('1', 'utf8'), Buffer.from([0xff])]
    const readMetaSql =
      'SELECT typeof(value) AS vt, hex(CAST(value AS BLOB)) AS vh FROM agent_session_store_meta WHERE key = ?'

    for (const rawValue of malformedValues) {
      for (const key of ['session_tabs_recorded', 'background_sessions_backfilled']) {
        const tabs = key === 'session_tabs_recorded'
        const ctx = await seedWorkerStore('orca-r16-p1-1-', tabs ? [A, B] : [A], (db) =>
          setMeta(db, key, rawValue)
        )
        const readMetaRaw = () => ctx.execExt((db) => db.prepare(readMetaSql).get(key))
        const before = readMetaRaw()
        const writerFence = makeFence()
        const refused = await catchRefusal(() =>
          tabs
            ? ctx.store.setSessionTabVisibility(B, true, 'tab-b', { writerFence })
            : ctx.store.backfillBackgroundSessions(() => false)
        )
        expect(refused).toMatchObject(corrupt)
        expect(Atomics.load(writerFence, 0)).toBe(1)
        expect(readMetaRaw()).toEqual(before)
        for (const store of [ctx.store, await ctx.openFresh()]) {
          expect(store.isSessionExplicitlyClosed(A)).toBe(false)
          await assertAllCleanupViewsUnverified(store)
        }
      }
    }

    const twin = await seedWorkerStore('orca-r16-p1-1-twin-', [A, B], (db) =>
      db.exec(
        "INSERT INTO agent_session_store_meta VALUES (CAST('session_tabs_recorded' AS BLOB), X'FF')"
      )
    )
    await twin.store.setSessionTabVisibility(B, true, 'tab-b')
    const freshTwin = await twin.openFresh()
    expect(freshTwin.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(freshTwin)
  })

  it('Stage 1 R16 P2-1: syncs authoritative background and backfill state on external corruption and refuses no-op close when both lists are corrupt', async () => {
    const s5a = await seedWorkerStore('orca-r16-p2-1-5a-', [A, B], (db) =>
      setMeta(db, 'background_sessions', JSON.stringify([A]))
    )
    expect(s5a.store.listBackgroundSessionIds()).toEqual([A])
    s5a.execExt((ext) => setMeta(ext, 'background_sessions', `["${A}","bad\\u0000id"]`))
    await s5a.store.setSessionTabVisibility(B, true, 'tab-b')
    expect(s5a.store.listBackgroundSessionIds()).toEqual([])
    expect((await s5a.openFresh()).listBackgroundSessionIds()).toEqual([])
    await assertAllCleanupViewsUnverified(s5a.store)

    const bf = await seedWorkerStore('orca-r16-p2-1-bf-', [A, B])
    expect(bf.store.isSessionExplicitlyClosed(A)).toBe(true)
    bf.execExt((ext) => setMeta(ext, 'background_sessions_backfilled', '0'))
    await bf.store.setSessionTabVisibility(B, true, 'tab-b')
    expect(bf.store.isSessionExplicitlyClosed(A)).toBe(false)
    await assertAllCleanupViewsUnverified(bf.store)

    const s8a = await seedWorkerStore('orca-r16-p2-1-8a-', [A], (db) =>
      setMeta(db, 'background_sessions', `["${A}","bad\\u0000id"]`)
    )
    const request = makeTabReserveRequest(E, 'r16-p2-1-8a-inline', undefined, 'inline-chat')
    expect((await s8a.store.founding.commit(request)).disposition).toBe('created')
    expect(s8a.store.listBackgroundSessionIds()).toEqual([E])
    s8a.execExt((ext) => setMeta(ext, 'background_sessions_overlay', '["bad"]'))
    const fence8a = makeFence()
    const options = { writerFence: fence8a }
    await reject(() => s8a.store.setSessionTabVisibility(E, false, undefined, options), corrupt)
    expect(Atomics.load(fence8a, 0)).toBe(1)
  })

  it('Stage 2 R8 P1-5 & P2-1: syncs authoritative clean tab snapshots on no-ops and replaces stale protection on repair or replacement', async () => {
    for (const kind of ['bg', 'tab', 'unbackfill'] as const) {
      const ctx = await seedWorkerStore(`orca-r8-p1-5-${kind}-`, [A, B], tabB)
      expect(ctx.store.isSessionExplicitlyClosed(A)).toBe(true)
      ctx.execExt((ext) => {
        if (kind === 'bg') {
          setMeta(ext, 'background_sessions', JSON.stringify([A]))
        } else if (kind === 'tab') {
          ext.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 1)').run('tab-a', A)
        } else {
          ext.exec(
            "DELETE FROM agent_session_store_meta WHERE key = 'background_sessions_backfilled'"
          )
        }
      })
      const fence = makeFence()
      await ctx.store.setSessionTabVisibility(B, true, 'tab-b', { writerFence: fence })
      expect(Atomics.load(fence, 0)).toBe(2)
      const fresh = await ctx.openFresh()
      expect(ctx.store.isSessionExplicitlyClosed(A), kind).toBe(false)
      expect(ctx.store.isSessionExplicitlyClosed(A), kind).toBe(fresh.isSessionExplicitlyClosed(A))
      expect(ctx.store.listBackgroundSessionIds(), kind).toEqual(fresh.listBackgroundSessionIds())
      expect(ctx.store.listVisibleSessionIds(), kind).toEqual(fresh.listVisibleSessionIds())
    }

    for (const replaceWithD of [false, true]) {
      const ctx = await seedWorkerStore(
        `orca-r8-p2-1-${replaceWithD ? 'rep' : 'del'}-`,
        [A, B, D],
        (db) => {
          db.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 1.25)').run('blocked-tab', A)
        }
      )
      expect(ctx.store.isSessionExplicitlyClosed(A)).toBe(false)
      ctx.execExt((ext) => {
        ext.exec("DELETE FROM agent_session_tabs WHERE tab_id = 'blocked-tab'")
        if (replaceWithD) {
          ext.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 1.25)').run('blocked-d', D)
        }
      })
      await ctx.store.setSessionTabVisibility(B, true, 'tab-b')
      const fresh = await ctx.openFresh()
      expect(ctx.store.isSessionExplicitlyClosed(A)).toBe(fresh.isSessionExplicitlyClosed(A))
      const unblocked = makeTabReserveRequest(E, 'r8-p2-1-unblocked', 'blocked-tab')
      expect(ctx.store.founding.prepare(unblocked).disposition).toBe('created')
      if (replaceWithD) {
        const request = makeTabReserveRequest(E, 'r8-p2-1-d', 'blocked-d')
        await reject(async () => ctx.store.founding.prepare(request))
        await assertAllCleanupViewsUnverified(ctx.store)
      } else {
        expect(ctx.store.isSessionExplicitlyClosed(A)).toBe(true)
        expect(fresh.isSessionExplicitlyClosed(A)).toBe(true)
        const scope = { executionHostId: 'local', workspaceKey: 'repo::c:/repo/x' } as const
        const held = ctx.store.hasUnreadableOpenHoldForWorkspace(scope, (id) => id.toLowerCase())
        expect(held).toBe(false)
      }
    }
  })

  it.each(['tab', 'background', 'mixed', 'missing'])(
    'reconciles externally committed %s owners in every cleanup view',
    async (kind) => {
      const ctx = await seedWorkerStore('orca-r9-owner-', kind === 'mixed' ? [A, B] : [B], tabB)
      await assertCleanupViews(ctx.store, 'waiting', async () => {
        ctx.execExt((db) => {
          db.exec('BEGIN IMMEDIATE')
          if (kind === 'mixed') {
            db.prepare(
              "UPDATE agent_session_records SET record_json=json_set(record_json,'$.updatedAt',30000) WHERE session_id=?"
            ).run(B)
          } else {
            putRecord(db, A, encodeReleased(A))
          }
          if (kind === 'missing') {
            db.exec(
              "DELETE FROM agent_session_store_meta WHERE key='session_tabs_recorded'; DELETE FROM agent_session_tabs"
            )
          }
          ownerA(db, kind)
          db.exec('COMMIT')
        })
        await ctx.store.setSessionTabVisibility(B, true, 'tab-b')
      })
      const fresh = await ctx.openFresh()
      for (const store of [ctx.store, fresh]) {
        expect(store.isSessionInBackground(A)).toBe(kind === 'background')
        expect(store.isSessionTabVisible(A)).toBe(kind !== 'background')
      }
      await assertCleanupViews(fresh, 'waiting')
    }
  )

  it('Stage 2 R8 P1-6, P1-7 & P1-8: protects unrecorded rows, removes fg/bg overlap atomically, and propagates targeted unreadable records', async () => {
    for (const marker of ['missing', '0'] as const) {
      const ctx = await seedWorkerStore(
        `orca-r8-p1-6-${marker}-`,
        [A, B, C],
        (db) => {
          db.exec(
            "INSERT INTO agent_session_store_meta VALUES ('background_sessions_backfilled','1')"
          )
          if (marker === '0') {
            db.exec("INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','0')")
          }
          const tab = structuredAgentSessionTabId(E)
          db.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 0)').run(tab, A)
        },
        false
      )
      await reject(() => ctx.store.reserveOwner(makeTabReserveRequest(E, 'r8-p1-6-res')))
      expect(ctx.store.getRecord(E)).toBeNull()
      ctx.execExt((ext) => putRecord(ext, E, encodeReleased(E, 'repo::C:/Repo/Other')))
      const fenceE = makeFence()
      const options = { writerFence: fenceE }
      await reject(() => ctx.store.setSessionTabVisibility(E, true, undefined, options))
      expect(Atomics.load(fenceE, 0)).toBe(1)
      if (marker === 'missing') {
        for (const background of [false, true]) {
          const writerFence = makeFence()
          const request = { background, writerFence }
          const hide = () => ctx.store.setSessionTabVisibility(A, false, undefined, request)
          expect(await catchRefusal(hide)).toMatchObject({
            code: 'agent_session_journal_unreadable'
          })
          expect(Atomics.load(writerFence, 0)).toBe(1)
        }
        await ctx.store.setSessionTabVisibility(B, true, 'tab-b')
        const fresh = await ctx.openFresh()
        expect(ctx.store.isSessionTabVisible(A)).toBe(true)
        expect(ctx.store.isSessionTabVisible(B)).toBe(true)
        expect(ctx.store.isSessionExplicitlyClosed(C)).toBe(true)
        expect(ctx.store.listVisibleSessionIds()).toEqual(fresh.listVisibleSessionIds())
      }
    }

    const fgBg = await seedWorkerStore('orca-r8-p1-7-', [A], tabA)
    fgBg.execExt((ext) => setMeta(ext, 'background_sessions', JSON.stringify([A])))
    await fgBg.store.setSessionTabVisibility(A, false)
    const freshFgBg = await fgBg.openFresh()
    expect(fgBg.store.isSessionExplicitlyClosed(A)).toBe(true)
    expect(freshFgBg.isSessionExplicitlyClosed(A)).toBe(true)
    expect(fgBg.store.listBackgroundSessionIds()).toEqual([])
    expect(freshFgBg.listBackgroundSessionIds()).toEqual([])

    const twinRec = await seedWorkerStore('orca-r8-p1-8-', [A], tabA)
    twinRec.execExt((ext) => putRecord(ext, Buffer.from(A), encodeReleased(A)))
    await twinRec.store.setSessionTabVisibility(A, false)
    const freshTwinRec = await twinRec.openFresh()
    expect(twinRec.store.isSessionUnreadable(A)).toBe(true)
    expect(twinRec.store.selectWritableRecord(A).kind).toBe('unreadable')
    expect(freshTwinRec.isSessionUnreadable(A)).toBe(true)
    await assertAllCleanupViewsUnverified(twinRec.store)
    twinRec.execExt((ext) => {
      expect(Number(ext.prepare('SELECT COUNT(*) AS c FROM agent_session_records').get()?.c)).toBe(
        2
      )
    })
    twinRec.execExt((db) => db.exec('DELETE FROM agent_session_records'))
    await twinRec.store.setSessionTabVisibility(A, false)
    for (const store of [twinRec.store, await twinRec.openFresh()]) {
      expect(store.isSessionUnreadable(A)).toBe(false)
      expect(store.selectWritableRecord(A).kind).toBe('missing')
      await assertCleanupViews(store, 'none')
    }
  })

  it.each(['tab', 'background'])(
    'holds unresolved %s owners and malformed physical keys until repaired',
    async (kind) => {
      const ctx = await seedWorkerStore('orca-owner-', [B], tabB)
      const check = async (expected: 'none' | 'unverified') => {
        await ctx.store.setSessionTabVisibility(B, true, 'tab-b')
        for (const store of [ctx.store, await ctx.openFresh()]) {
          await assertCleanupViews(store, expected, undefined, true)
        }
      }
      const addOwner = (db: SyncDatabase) => ownerA(db, kind)
      ctx.execExt(addOwner)
      await check('unverified')
      ctx.execExt((db) => db.exec(retireA))
      await check('none')
      ctx.execExt(addOwner)
      const invalid = ["CAST(X'FF' AS TEXT)", "X'FF'", 'NULL', "''"]
      const keys = [...invalid, "'id'||char(0)", "'id'||char(0)||'end'"]
      for (const key of keys) {
        const insert = `INSERT INTO agent_session_records VALUES (${key},?)`
        ctx.execExt((db) =>
          db.prepare('DELETE FROM agent_session_records WHERE session_id=?').run(A)
        )
        for (const readable of [false, true]) {
          const badRow = ctx.execExt((db) => db.prepare(insert).run(encodeReleased(A)))
          await check('unverified')
          const remove = 'DELETE FROM agent_session_records WHERE rowid=?'
          ctx.execExt((db) => db.prepare(remove).run(badRow.lastInsertRowid))
          if (!readable) {
            await check('unverified')
            ctx.execExt((db) => putRecord(db, A, otherA))
          }
          await check('none')
        }
        for (const install of [false, true]) {
          const row = ctx.execExt((db) => db.prepare(insert).run(otherA))
          const loaded = await (install ? ctx.journal.installRecords() : ctx.journal.loadRecords())
          const [id] = loaded.unreadableRecords.keys()
          const live = ctx.openWith(loaded)
          expect(live.isSessionUnreadable(id!)).toBe(true)
          const repair = async () => {
            ctx.execExt((db) =>
              db.prepare('DELETE FROM agent_session_records WHERE rowid=?').run(row.lastInsertRowid)
            )
            await live.setSessionTabVisibility(B, true, 'tab-b')
          }
          await assertCleanupViews(live, 'none', repair, true, 'unverified')
          expect(live.isSessionUnreadable(id!)).toBe(false)
          await assertCleanupViews(await ctx.openFresh(), 'none', undefined, true)
        }
      }
    }
  )

  it.each(['tab', 'background'])(
    'renames reconcile external %s owners before lifting holds',
    async (kind) => {
      for (const expected of ['unverified', 'waiting', 'none', 'retired'] as const) {
        const ctx = await seedWorkerStore('orca-repair-', [B], tabB)
        const { store, execExt } = ctx
        const retired = expected === 'retired'
        const bad = execExt((db) => {
          ownerA(db, kind)
          if (expected !== 'none') {
            putRecord(db, A, otherA)
          }
          if (retired) {
            putRecord(db, C, '{}')
            return putRecord(db, Buffer.from(A), otherA)
          }
          return db
            .prepare("INSERT INTO agent_session_records VALUES (CAST(X'FF' AS TEXT), ?)")
            .run(otherA)
        })
        await store.setSessionTabVisibility(B, true, 'tab-b')
        expect(store.isSessionUnreadable(A)).toBe(retired)
        expect(store.isSessionUnreadable(C)).toBe(retired)
        const rename = (now: number) =>
          store.updateRecord(B, { kind: 'name', name: `other${now - 40000}`, now })
        const repair = async () => {
          execExt((db) => {
            db.exec('BEGIN IMMEDIATE')
            db.prepare('DELETE FROM agent_session_records WHERE rowid=?').run(bad.lastInsertRowid)
            if (expected === 'waiting') {
              const sql = 'UPDATE agent_session_records SET record_json=? WHERE session_id=?'
              db.prepare(sql).run(encodeReleased(A), A)
            } else if (expected === 'none') {
              putRecord(db, A, otherA)
            } else {
              db.prepare('DELETE FROM agent_session_records WHERE session_id=?').run(A)
            }
            if (retired) {
              db.exec(retireA)
            }
            db.exec('COMMIT')
          })
          await rename(40001)
        }
        const verdict = expected === 'retired' ? 'none' : expected
        await assertCleanupViews(store, verdict, repair, true, 'unverified')
        await rename(40002)
        const fresh = await ctx.openFresh()
        expect(store.getRecord(A)).toEqual(fresh.getRecord(A))
        expect(store.listVisibleSessionIds()).toEqual(fresh.listVisibleSessionIds())
        expect(store.listBackgroundSessionIds()).toEqual(fresh.listBackgroundSessionIds())
        for (const view of [store, fresh]) {
          expect(view.isSessionUnreadable(A)).toBe(false)
          expect(view.isSessionUnreadable(C)).toBe(retired)
          await assertCleanupViews(view, verdict, undefined, true)
        }
      }
    }
  )

  it('reuses the busy-install scan for publication and subsequent renames', async () => {
    const { root, db, openStore } = rawOwner('orca-install-scan-', [B])
    const store = openStore()
    const writer = new JournalSqlBatch(db)
    const command = { type: 'maintenance', operation: { kind: 'records-install' } }
    const install = () => writer.run([{ command }], () => installAgentSessionStoreRows(db))
    const lock = new DatabaseSync(journalDomainDatabasePath(root))
    onTestFinished(() => lock.close())
    db.pragma('busy_timeout=0')
    lock.exec('BEGIN IMMEDIATE')
    await expect(install()).rejects.toThrow(/locked/)
    lock.exec('COMMIT')
    const { plans } = spySelectPlans(db)
    expect((await install()).outcomes[0]?.committed).toBe(true)
    for (const now of [40001, 40002]) {
      await store.updateRecord(B, { kind: 'name', name: `edit${now}`, now })
      expect(plans.filter((plan) => /SCAN agent_session_records\b/.test(plan))).toHaveLength(1)
    }
  })

  it.each(['waiting', 'unverified'] as const)(
    'publishes the retried installation to all cleanup views: %s',
    async (expected) => {
      const ctx = await seedWorkerJournal('orca-busy-', [B, C], tabB)
      const external = new DatabaseSync(ctx.dbPath)
      const invalid = expected === 'unverified'
      try {
        external.exec('BEGIN IMMEDIATE')
        external.prepare('DELETE FROM agent_session_records WHERE session_id=?').run(C)
        external.prepare("INSERT INTO agent_session_tabs VALUES ('tab-a',?,1)").run(A)
        external.prepare(insertRecord).run(A, invalid ? otherA : encodeReleased(A))
        if (invalid) {
          const bad = "INSERT INTO agent_session_records VALUES (CAST(X'FF' AS TEXT),?)"
          external.prepare(bad).run(encodeReleased(A))
        }
        const store = ctx.openWith(await ctx.journal.installRecords())
        const writer = ctx.journal['writer']
        expect(writer.recordsPending).toBe(true)
        expect(store.getRecord(C)?.sessionId).toBe(C)
        external.exec('COMMIT')
        await assertCleanupViews(store, 'none', undefined, true)
        const rename = async (now: number) => {
          await store.updateRecord(B, { kind: 'name', name: `edit${now}`, now })
        }
        await assertCleanupViews(store, expected, () => rename(40001), true)
        expect(writer.recordsPending).toBe(false)
        expect(store.getRecord(C)).toBeNull()
        await assertCleanupViews(await ctx.openFresh(), expected, undefined, true)
        await rename(40002)
        await assertCleanupViews(store, expected, undefined, true)
        await assertCleanupViews(await ctx.openFresh(), expected, undefined, true)
      } finally {
        external.close()
      }
    }
  )

  it.each(['waiting', 'unverified', 'guard'] as const)(
    'backfill or refused guard publishes external owners: %s',
    async (mode) => {
      const expected = mode === 'guard' ? 'waiting' : mode
      const { store, openFresh, execExt } = await seedWorkerStore('orca-backfill-', [B], tabB)
      const change = async () => {
        execExt((db) => {
          db.exec('BEGIN IMMEDIATE')
          putRecord(db, A, encodeReleased(A))
          ownerA(db, 'tab')
          if (expected === 'unverified') {
            db.exec("INSERT INTO agent_session_records VALUES (CAST(X'FF' AS TEXT), '{}')")
          }
          db.exec('COMMIT')
        })
        if (mode === 'guard') {
          const guard = { targetSessionId: B, dbPath: ':memory:', expectedDbCreatedAt: 1 }
          const inlineChatGuard = { ...guard, mode: 'absent' as const }
          const chat = { chatId: B, sessionIds: [B], conversations: [], inlineChatGuard }
          expect(await store.forgetChat({ ...chat, singleSessionOnly: true })).toBe(false)
        } else {
          await store.backfillChatPermissionModes(() => false)
        }
      }
      await assertCleanupViews(store, expected, change, true)
      for (const now of [40001, 40002]) {
        await store.updateRecord(B, { kind: 'name', name: `updated${now}`, now })
        await assertCleanupViews(store, expected, undefined, true)
      }
      const fresh = await openFresh()
      expect(store.getRecord(A)).toEqual(fresh.getRecord(A))
      await assertCleanupViews(fresh, expected, undefined, true)
    }
  )

  it('keeps targeted ambiguous clear edges and unparseable evidence in sync with reload', async () => {
    const ctx = await seedWorkerStore('orca-r9-clear-', [A, B, C])
    const edge = (id: string) => JSON.stringify(encodeAgentSessionRecord(clearedRecord(id, B)))
    ctx.execExt((db) => putRecord(db, Buffer.from(A), edge(A)))
    await ctx.store.setSessionTabVisibility(A, false)
    for (const store of [ctx.store, await ctx.openFresh()]) {
      expect(store.listClearedFrom(B)).toEqual([A])
      expect(canonicalOrcaSessionId(B, conversationRecordReader(store))).toBe(A)
    }
    ctx.execExt((db) => {
      db.prepare('DELETE FROM agent_session_records WHERE session_id=?').run(Buffer.from(A))
      db.prepare("UPDATE agent_session_records SET record_json='{' WHERE session_id=?").run(A)
    })
    await ctx.store.setSessionTabVisibility(A, false)
    for (const store of [ctx.store, await ctx.openFresh()]) {
      expect(store.listClearedFrom(B)).toEqual([])
      expect(store.hasUnparseableClearPredecessors()).toBe(true)
    }
    ctx.execExt((db) => putRecord(db, Buffer.from(C), edge(C)))
    await ctx.store.setSessionTabVisibility(C, false)
    for (const repair of [true, false]) {
      ctx.execExt((db) =>
        repair
          ? db
              .prepare('UPDATE agent_session_records SET record_json=? WHERE session_id=?')
              .run(edge(A), A)
          : db.prepare('DELETE FROM agent_session_records WHERE session_id=?').run(A)
      )
      await ctx.store.setSessionTabVisibility(A, false)
      for (const store of [ctx.store, await ctx.openFresh()]) {
        expect(store.listClearedFrom(B)).toEqual(repair ? [A, C] : [C])
        expect(canonicalOrcaSessionId(B, conversationRecordReader(store))).toBe(C)
      }
    }
  })

  it('Stage 2 R8 P2-2: rejects malformed bulk showSessionTabs IDs atomically and validates surfaceTabId before replay', async () => {
    const env = rawOwner('orca-r8-p2-2-')
    const store = env.openStore()
    for (const bad of [['tab-\ud800'], ['tab\0bad'], [A, 'tab-\ud800']]) {
      expect(await catchRefusal(() => store.showSessionTabs(bad))).toMatchObject(malformed)
    }
    expect(store.isSessionTabVisible(A)).toBe(false)
    await store.showSessionTabs([A, D])
    expect(store.isSessionTabVisible(A)).toBe(true)

    const resReq = makeTabReserveRequest(B, 'r8-p2-2-res-replay', 'tab-good')
    expect((await store.reserveOwner(resReq)).disposition).toBe('created')
    const surfaceTabId = 'tab-\ud800'
    await reject(() => store.reserveOwner({ ...resReq, surfaceTabId }), malformed)

    const foundReq = makeTabReserveRequest(C, 'r8-p2-2-found-replay', 'tab-good-2')
    expect((await store.founding.commit(foundReq)).disposition).toBe('created')
    await reject(() => store.founding.commit({ ...foundReq, surfaceTabId }), malformed)
  })
})
