import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import * as promoter from '../../inline-chat/inline-chat-uncommitted-promoter.test-fixture'
import { holdAgentSessionPublicationFence } from '../../runtime/agent-session/agent-session-publication-fence'
import type { AgentSessionStoreCommand } from '../../runtime/agent-session/records/agent-session-store-command'
import * as inlineFixture from '../../inline-chat/inline-chat-lifecycle-maintenance.test-fixture'
import * as rollback from '../../inline-chat/inline-chat-session-rollback'
import Database from '../../sqlite/sync-database'
import { setStructuredAgentSessionHost } from '../agent-session-wire/host/structured-agent-session-registry'
import type { AgentSessionInlineChatCommitGuard } from '../../runtime/agent-session/records/agent-session-record-forget'
import { migrateJournalDomainSchema } from './journal-domain-schema'
import { runJournalTransaction as inTransaction } from './database/journal-database'
import { applyJournalWriterEffect } from './journal-writer-effects'
import { applyJournalSqlMaintenance } from './journal-sql-maintenance'
import { readJournalSqlDatabase } from './journal-sql-database-read'
import { JournalSqlBackgroundMaintenance } from './journal-sql-background-maintenance'
import { JournalSqlActivity } from './journal-sql-activity'
import { JournalSqlBatch, reserveJournalBatchDatabase } from './journal-sql-batch'
import { JournalForkStages } from './journal-fork-stages'
import { JournalSqlCommand } from './journal-sql-command'
import { runJournalSqlWorkerWrites } from './journal-sql-worker-writes'
import * as operations from './journal-writer-operation-expiry'
import { applyJournalWriterStoreEffect } from './journal-writer-store-effect'
import { encodeAgentSessionRecord } from '../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import * as storeRows from '../../runtime/agent-session/records/agent-session-record-rows'
import { openRawJournalDomainStore } from '../../runtime/agent-session/records/agent-session-record-store-test-harness'
import { agentSessionTabIndexMayHold } from '../../runtime/agent-session/records/agent-session-tab-index-holds'
import { getRecordCorruptionSnapshot } from '../../runtime/agent-session/records/agent-session-background-meta'
import { agentSessionRecordFixture } from '../testing/agent-session-record-test-fixture'

const { runGuardedEffects, spySelectPlans } = promoter
const { markInlineChatSessionLinkageSync, observeInlineChatDeletion } = rollback
const { installAgentSessionStoreRows, loadAgentSessionStoreRows } = storeRows
const { loadJournalWriterOperations, pruneJournalWriterOperations } = operations
const UNKNOWN_SESSION = '66666666-6666-4666-8666-666666666666'
const RECORDED_TABS =
  "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
const local = { executionHostId: 'local', wslDistro: null, workspaceKind: 'git-worktree' } as const
const LOCATION = { ...local, workspaceId: 'repo::/workspaces/repo/gone' }
const initial = { createdAt: 5_000, location: LOCATION }
type Overrides = Partial<AgentSessionRecord>
const recJson = (sessionId: string, overrides: Overrides = {}) => {
  const args = { sessionId, ...initial, ...overrides }
  return JSON.stringify(encodeAgentSessionRecord(agentSessionRecordFixture(args)))
}
const released = agentSessionRecordFixture({ sessionId: 'gone-chat' }).lease
function clearTo(replacementSessionId: string, operationId: string, callerKey: string) {
  const clear = { command: 'clear', state: 'completed', phase: 'committed' } as const
  return { ...clear, replacementSessionId, operationId, callerKey }
}

const { makeTempDir, openTrackedInlineDb, seedRootThread, createRealHostAndRuntime } = inlineFixture
const cleanups: inlineFixture.CleanupRegistry = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup()
  }
})

function connect(path: string, timeout?: number) {
  const db = new Database(path, { timeout })
  cleanups.push(() => db.close())
  return db
}
function openDomain(path = ':memory:') {
  const db = connect(path)
  migrateJournalDomainSchema(db)
  return db
}

/** Two chats with tabs and history; `gone` has 70 items over two epochs, more than one page. */
function journal(gone: Overrides = {}, path = ':memory:') {
  const db = openDomain(path)
  // Every launch's lease reconciliation stamps both; the user did nothing.
  const lease = { ...released, lastRenewedAt: 20_000 }
  const updated = { updatedAt: 20_000, lease, ...gone }
  const records = ['gone-chat', 'kept-chat']
  records.forEach((id, position) => {
    const json = recJson(id, position === 0 ? updated : {})
    db.prepare('INSERT INTO agent_session_records VALUES(?,?)').run(id, json)
    db.prepare('INSERT INTO agent_session_tabs VALUES(?,?,?)').run(`tab-${id}`, id, position)
    db.prepare(`INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_activity_at)
      VALUES(?,?,'current',5000)`).run(id, LOCATION.workspaceId)
  })
  db.exec(`INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),
    ('journal.legacy-revision:gone-chat','["legacy",3]')`)
  const item = db.prepare(`INSERT INTO journal_items(session_id,epoch,item_id,ordinal,revision,
    sequence,sequence_index,owner_fence,payload_json) VALUES(?,?,?,?,1,?,0,1,'{"text":"saved"}')`)
  for (let index = 0; index < 70; index++) {
    item.run('gone-chat', index < 35 ? 'retired' : 'current', `item-${index}`, index, index)
  }
  item.run('kept-chat', 'current', 'item-0', 0, 0)
  db.prepare(`INSERT INTO journal_events VALUES('gone-chat','current',1,100,'{}')`).run()
  db.prepare(`INSERT INTO journal_provider_activity VALUES('gone-chat','current',1,5000)`).run()
  return db
}

const commandInput = (command: AgentSessionStoreCommand) => ({ kind: 'command' as const, command })
type Location = AgentSessionRecord['location']
const idle = (sessionId: string, location: Location = LOCATION, tabless = true) => {
  const defaults = { legacyTabIds: [], idleBefore: 10_000 }
  return commandInput({ kind: 'forget-idle', sessionId, location, tabless, ...defaults })
}
const singleForget = (chatId: string, inlineChatGuard?: AgentSessionInlineChatCommitGuard) => {
  const chat = { chatId, sessionIds: [chatId], conversations: [], legacyTabIds: [] }
  return commandInput({ kind: 'forget-chat', ...chat, inlineChatGuard, singleSessionOnly: true })
}
type Admission = 'global-admit' | 'admit'
function admission(kind: Admission, callerKey: string, id: string, fp: string, now: number) {
  return commandInput({ kind, args: { callerKey, operationId: id, fingerprint: fp, now } })
}

function savedOperation(index: number, operationId: string, sessionId: string, expiresAt: number) {
  const operationTimestamp = Number(operationId.split('-')[0])
  const key = { callerKey: `caller-${index}`, operationId, fingerprint: `fp-${index}` }
  const outcome = { status: 'succeeded', sessionId }
  return { ...key, operationTimestamp, recordedAt: operationTimestamp, expiresAt, outcome }
}

function forget(db: Database, location: Location = LOCATION, tabless = false) {
  const result = runStoreMutation(db, idle('gone-chat', location, tabless))
  return typeof result === 'object' && result !== null && 'value' in result ? result.value : null
}

const count = (db: Database.Database, sql: string): number =>
  Number(db.prepare(`SELECT COUNT(*) AS count FROM ${sql}`).get()?.count)

function showTab(sessionId: string, tabId: string, writerFence?: Int32Array) {
  const kind = 'tab-visibility' as const
  return { kind, visible: true, sessionId, tabId, legacyTabIds: [], writerFence }
}

function holdSource(id: number, sessionId: string) {
  const operation = { kind: 'fork-source-hold' as const, sessionId }
  return { id, command: { type: 'maintenance' as const, operation } }
}

type StoreInput = Parameters<typeof applyJournalWriterStoreEffect>[1]['mutation']['input']
const storeEffect = (input: StoreInput) => ({ kind: 'store' as const, mutation: { input } })
function effect(id: number, input: StoreInput) {
  return { id, command: { type: 'effects' as const, effects: [storeEffect(input)] } }
}

function fencedTabs(path?: string) {
  const db = journal({}, path)
  db.exec('DELETE FROM agent_session_tabs')
  const first = holdAgentSessionPublicationFence(['chat-b'])
  const second = holdAgentSessionPublicationFence(['chat-c'])
  cleanups.push(first.release, second.release)
  return { db, first, second }
}

function forkWorker() {
  const stateDirectory = makeTempDir(cleanups, 'orca-fork-')
  const path = join(stateDirectory, 'agent-session-domain.db')
  const { db, first, second } = fencedTabs(path)
  const forks = new JournalForkStages(db, stateDirectory)
  const executor = new JournalSqlCommand(db, stateDirectory, forks)
  const custody = { legacyCustody: undefined, destinationCurrent: () => true }
  const context = { database: db, stateDirectory, executor, forks, ...custody }
  const writer = new JournalSqlBatch(db)
  const left = effect(2, commandInput(showTab('gone-chat', 'tab-b', first.fence)))
  const right = effect(3, commandInput(showTab('kept-chat', 'tab-c', second.fence)))
  const tabs = (id: string) => count(db, `agent_session_tabs WHERE tab_id='tab-${id}'`)
  return { db, path, context, writer, first, second, left, right, tabs }
}

const deferredConstraint = `PRAGMA foreign_keys=ON; CREATE TABLE parent(id PRIMARY KEY);
  CREATE TABLE child(id REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)`
const options = { urgent: false, readOnly: false, fault: undefined }
const hold = holdSource(4, 'source-d')
const held = { type: 'maintenance', id: 4, result: { token: expect.any(String) } }
const shown = { type: 'effects', id: 2, results: [{ value: 'tab-b' }] }
const failed = { type: 'failed', outcome: 'rolled-back' }

it.each([
  ['deferred', 'FOREIGN KEY constraint failed'],
  ['deferred after hold', 'FOREIGN KEY constraint failed'],
  ['locked', 'database is locked'],
  ['trigger', 'suffix aborted']
])('keeps committed chunks when a fork suffix rolls back: %s', async (mode, message) => {
  const { db, path, context, writer, first, second, left, right, tabs } = forkWorker()
  db.prepare('INSERT INTO agent_session_records VALUES(?,?)').run('chat-a-1', recJson('chat-a-1'))
  const trigger = `CREATE TRIGGER reject_a AFTER INSERT ON agent_session_tabs
    WHEN NEW.tab_id='tab-a' BEGIN`
  if (mode === 'locked') {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=0')
    const reader = connect(path)
    const exec = db.exec.bind(db)
    db.exec = (sql) => {
      if (sql === 'COMMIT' && tabs('a')) {
        reader.exec('BEGIN; SELECT * FROM agent_session_tabs')
      }
      exec(sql)
    }
  } else if (mode === 'trigger') {
    db.exec(`${trigger} SELECT RAISE(ROLLBACK, 'suffix aborted'); END`)
  } else {
    db.exec(`${deferredConstraint}; ${trigger} INSERT INTO child VALUES(1); END`)
  }
  const last = effect(1, commandInput(showTab('chat-a-1', 'tab-a')))
  const prior = mode !== 'deferred'
  const suffixHold = prior ? holdSource(5, 'source-e') : hold
  const commands = [...(prior ? [left, hold, right] : [left, right]), suffixHold, last]
  const result = await runJournalSqlWorkerWrites(context, writer, commands, options)
  expect(result.rolledBack).toBe(false)
  expect(result.fault).toBeUndefined()
  const shownC = { type: 'effects', id: 3, results: [{ value: 'tab-c' }] }
  const prefix = prior ? [shown, held, shownC] : [shown, shownC]
  const error = { message: expect.stringContaining(message) }
  const rejected = (id: number) => ({ ...failed, id, error })
  expect(result.responses).toMatchObject([...prefix, rejected(prior ? 5 : 4), rejected(1)])
  expect([tabs('b'), tabs('c'), tabs('a')]).toEqual([1, 1, 0])
  expect([first.fence[0], second.fence[0]]).toEqual([2, 2])
  expect(context.forks.holdsAttachments('source-d')).toBe(prior)
  expect(context.forks.holdsAttachments('source-e')).toBe(false)
})

it.each(['last', 'middle', 'unsplit', 'rollback'])(
  'reports split commits with fork %s',
  async (mode) => {
    const { db, context, writer, first, second, left, right, tabs } = forkWorker()
    const { stateDirectory, forks } = context
    const inline = await openTrackedInlineDb(cleanups, join(stateDirectory, 'inline.db'))
    const observer = observeInlineChatDeletion('gone-chat', null)
    cleanups.push(observer.release)
    const guard = observer.guard(inline, await inline.verifyWritable())
    const unsplit = mode === 'unsplit'
    const split = mode === 'middle' ? [left, hold, right] : [left, right, hold]
    const commands = unsplit ? [hold, effect(1, singleForget('gone-chat', guard))] : split
    const remaining = () => count(db, "agent_session_records WHERE session_id='gone-chat'")
    const exec = db.exec.bind(db)
    db.exec = (sql) => {
      exec(sql)
      if (sql === 'RELEASE journal_command' && (unsplit ? !remaining() : tabs('c'))) {
        if (mode === 'rollback') {
          exec('ROLLBACK')
          throw new Error('suffix aborted')
        }
        Atomics.compareExchange(unsplit ? guard.admissionFence! : second.fence, 0, 1, 0)
      }
    }
    const result = await runJournalSqlWorkerWrites(context, writer, commands, options)
    expect(result.rolledBack).toBe(unsplit)
    expect(result.fault).toBeUndefined()
    const refused = { ...failed, id: 3, error: { message: 'bot_link_target_changed' } }
    const rolledBack = mode === 'rollback'
    const suffix = mode === 'middle' ? [held, refused] : [refused, held]
    const expected = rolledBack ? [shown, failed, failed] : [shown, ...suffix]
    expect(result.responses).toMatchObject(unsplit ? [failed, failed] : expected)
    expect([tabs('b'), tabs('c')]).toEqual([+!unsplit, 0])
    expect([first.fence[0], second.fence[0]]).toEqual(unsplit ? [1, 1] : [2, +rolledBack])
    expect(remaining()).toBe(1)
    expect(count(db, "agent_session_store_meta WHERE key LIKE 'chat.deleted:%'")).toBe(0)
    forks.rollback()
    expect(forks.holdsAttachments('source-d')).toBe(!unsplit && !rolledBack)
  }
)

it.each(['distinct', 'shared', 'split'])('seals one publication authority: %s', async (mode) => {
  const { db, first, second } = fencedTabs()
  const shared = mode === 'shared'
  const split = mode === 'split'
  const left = showTab('gone-chat', 'tab-b', first.fence)
  const right = showTab('kept-chat', 'tab-c', shared ? first.fence : second.fence)
  const groups = split ? [[left], [right]] : [[left, right]]
  const result = await runGuardedEffects(db, groups, (index) => {
    if (index === 1) {
      expect(first.fence[0]).toBe(2)
      Atomics.compareExchange(second.fence, 0, 1, 0)
    }
  })
  const error = new Error('bot_link_target_changed')
  const shown = { kind: 'store', value: 'tab-b' }
  const last = shared ? { kind: 'store', value: 'tab-c' } : error
  expect(result).toMatchObject(shared || split ? [shown, last] : [error])
  expect([first.fence[0], second.fence[0]]).toEqual([shared || split ? 2 : 1, split ? 0 : 1])
  expect(count(db, "agent_session_tabs WHERE tab_id='tab-b'")).toBe(+(shared || split))
  expect(count(db, "agent_session_tabs WHERE tab_id='tab-c'")).toBe(+shared)
})

it.each(['effects', 'batch', 'show-first', 'show-last'])(
  'preserves sibling authority across %s retries',
  async (mode) => {
    const dir = makeTempDir(cleanups, 'orca-replay-')
    const inline = await openTrackedInlineDb(cleanups, join(dir, 'inline-chats.db'))
    const state = await inline.verifyWritable()
    const show = mode.startsWith('show')
    const stages = ['check', 'release', 'seal', ...(mode === 'effects' ? ['sequential'] : [])]
    for (const stage of stages) {
      const db = journal()
      db.exec('DELETE FROM agent_session_tabs')
      const first = observeInlineChatDeletion('gone-chat', null)
      const second = observeInlineChatDeletion('kept-chat', null)
      const publication = holdAgentSessionPublicationFence(['workspace'])
      const guard = first.guard(inline, state)
      const other = second.guard(inline, state)
      const forget = singleForget('gone-chat', guard).command
      const sibling = show
        ? showTab('kept-chat', 'tab-b', publication.fence)
        : singleForget('kept-chat', other).command
      const commands = mode === 'show-first' ? [sibling, forget] : [forget, sibling]
      const groups = mode === 'batch' ? commands.map((command) => [command]) : [commands]
      let attempts = 0
      const revoke = () => markInlineChatSessionLinkageSync('gone-chat').release()
      const exec = db.exec.bind(db)
      db.exec = (sql) => {
        if (stage === 'release' && sql === 'RELEASE journal_command') {
          revoke()
        }
        exec(sql)
        if (stage === 'seal' && sql === 'RELEASE journal_command' && attempts === groups.length) {
          revoke()
        }
      }
      try {
        const result = await runGuardedEffects(db, groups, () => {
          attempts++
          if (stage === 'check' || stage === 'sequential') {
            revoke()
            if (stage === 'sequential' && attempts === 2) {
              markInlineChatSessionLinkageSync('kept-chat').release()
            }
          }
        })
        const deleted = !show && stage !== 'sequential'
        const values = [false, show ? 'tab-b' : deleted]
        const ordered = mode === 'show-first' ? values.toReversed() : values
        expect(result, stage).toMatchObject(ordered.map((value) => ({ kind: 'store', value })))
        expect(guard.admissionFence![0]).toBe(0)
        const final = show ? publication.fence : other.admissionFence!
        expect(final[0]).toBe(show ? 2 : deleted ? 3 : 0)
        expect(count(db, "agent_session_records WHERE session_id='gone-chat'")).toBe(1)
        expect(count(db, "agent_session_records WHERE session_id='kept-chat'")).toBe(+!deleted)
        expect(count(db, 'agent_session_tabs')).toBe(+show)
        expect(count(db, "agent_session_store_meta WHERE key LIKE 'chat.deleted:%'")).toBe(+deleted)
      } finally {
        publication.release()
        first.release()
        second.release()
      }
    }
  }
)

it.each(['savepoint', 'outer', 'transient', 'host', 'commit', 'rollback', 'lost'])(
  'arbitrates linkage at %s',
  async (stage) => {
    const domain = journal({ purpose: 'inline-chat' })
    const dir = makeTempDir(cleanups, 'orca-admission-')
    const handle = await openTrackedInlineDb(cleanups, join(dir, 'inline-chats.db'))
    const chatId = 'gone-chat'
    const host =
      stage === 'host' ? (await createRealHostAndRuntime(cleanups, dir, 30_000)).host : null
    const observer = observeInlineChatDeletion(chatId, host)
    try {
      const inlineChatGuard = observer.guard(handle, await handle.verifyWritable())
      const fence = inlineChatGuard.admissionFence!
      const input = singleForget(chatId, inlineChatGuard)
      const sealed = ['commit', 'rollback', 'lost'].includes(stage)
      const deleted = stage === 'commit' || stage === 'lost'
      let linkage: Promise<unknown> | undefined
      let settled = false
      const compete = () => {
        linkage = seedRootThread(handle, 1, chatId).finally(() => {
          settled = true
        })
      }
      if (stage === 'rollback') {
        domain.exec(deferredConstraint)
      }
      const exec = domain.exec.bind(domain)
      domain.exec = (sql) => {
        const committing = sql === 'COMMIT' && sealed
        if (committing) {
          expect(Atomics.load(fence, 0)).toBe(2)
          compete()
        }
        exec(sql)
        if (committing && stage === 'lost') {
          throw new Error('lost commit acknowledgement')
        }
      }
      const writer = new JournalSqlBatch(domain)
      const result = writer.run(['delete', 'sibling'], (step) => {
        if (step === 'delete') {
          const applied = applyJournalWriterStoreEffect(domain, storeEffect(input))
          if (applied.value && stage === 'savepoint') {
            compete()
          }
          return applied.value
        }
        if (stage === 'outer' && !linkage) {
          compete()
        } else if (stage === 'transient') {
          markInlineChatSessionLinkageSync(chatId).release()
        } else if (stage === 'host') {
          setStructuredAgentSessionHost(null)
        } else if (stage === 'rollback') {
          domain.exec('INSERT INTO child VALUES (1)')
        }
        domain.exec('CREATE TABLE sibling(id)')
        return true
      })
      if (stage === 'lost' || stage === 'rollback') {
        await expect(result).rejects.toMatchObject({
          outcome: deleted ? 'indeterminate' : 'rolled-back'
        })
        expect(Boolean(writer.fault)).toBe(stage === 'lost')
      } else {
        expect((await result).outcomes).toEqual([
          { committed: true, value: deleted },
          { committed: true, value: true }
        ])
        expect(count(domain, "sqlite_master WHERE name='sibling'")).toBe(1)
      }
      expect(Atomics.load(fence, 0)).toBe(deleted ? 3 : sealed ? 4 : 0)
      const tombstones = count(domain, "agent_session_store_meta WHERE key LIKE 'chat.deleted:%'")
      expect(tombstones).toBe(Number(deleted))
      expect(count(domain, 'agent_session_records')).toBe(deleted ? 1 : 2)
      const late = deleted ? rollback.reserveInlineChatSessionLinkage(chatId) : null
      if (sealed) {
        expect(await handle.getThreadBySessionId(chatId)).toBeNull()
        expect(settled).toBe(false)
      }
      observer.release()
      if (late) {
        await expect(late).rejects.toThrow('deleted before thread linkage')
        await expect(linkage).rejects.toThrow('deleted before thread linkage')
        expect(await handle.getThreadBySessionId(chatId)).toBeNull()
      } else if (stage !== 'transient' && stage !== 'host') {
        await linkage
        expect((await handle.getThreadBySessionId(chatId))?.sessionId).toBe(chatId)
      }
    } finally {
      observer.release()
    }
  }
)

it('holds the second write reservation through the batch but releases failed savepoints', async () => {
  const domain = journal()
  const dir = makeTempDir(cleanups, 'orca-batch-reserve-')
  const path = join(dir, 'inline-chats.db')
  const open = () => new Database(path, { timeout: 0 })
  const competing = connect(path, 0)
  const write = () => competing.exec('BEGIN IMMEDIATE; ROLLBACK')
  const reserve = () => reserveJournalBatchDatabase(domain, path, open, () => true)
  const result = await new JournalSqlBatch(domain).run(['fail', 'retry', 'held'], (step) => {
    if (step === 'retry') {
      write()
    }
    if (step === 'held') {
      expect(write).toThrow(/locked/)
    }
    expect(reserve()).toBe(true)
    if (step === 'fail') {
      throw new Error('abort')
    }
  })
  expect(result.outcomes.map((entry) => entry.committed)).toEqual([false, true, true])
  write()
})

it('deletes an idle chat with its tab, then every journal row in background pages, keeping its legacy revision', async () => {
  const db = journal()
  expect(forget(db)).toBe(true)
  expect(count(db, "agent_session_records WHERE session_id='gone-chat'")).toBe(0)
  expect(count(db, "agent_session_tabs WHERE session_id='gone-chat'")).toBe(0)

  const maintenance = new JournalSqlBackgroundMaintenance(
    {
      maintain: async (operation) =>
        inTransaction(db, () => applyJournalSqlMaintenance(db, operation))
    },
    { database: async (operation) => readJournalSqlDatabase(db, operation) },
    {
      rememberListedHead: () => false,
      ensure: async () => null,
      compareLegacyChats: async () => {},
      deferred: () => false,
      resumed: () => false,
      passCompleted: () => {},
      deferPass: () => {}
    },
    new JournalSqlActivity(),
    (error) => {
      throw error
    }
  )
  await maintenance.requestSweep()
  maintenance.stop()

  expect(count(db, "journal_items WHERE session_id='gone-chat'")).toBe(0)
  expect(count(db, "journal_events WHERE session_id='gone-chat'")).toBe(0)
  expect(count(db, "journal_provider_activity WHERE session_id='gone-chat'")).toBe(0)
  expect(count(db, "journal_chat_state WHERE session_id='gone-chat'")).toBe(0)
  expect(count(db, "agent_session_store_meta WHERE key LIKE 'journal.forgotten-chat:%'")).toBe(0)
  expect(legacyRevision(db)).toBe('["legacy",3]')
  expect(count(db, "agent_session_records WHERE session_id='kept-chat'")).toBe(1)
  expect(count(db, "agent_session_tabs WHERE session_id='kept-chat'")).toBe(1)
  expect(count(db, "journal_items WHERE session_id='kept-chat'")).toBe(1)
  expect(count(db, "journal_chat_state WHERE session_id='kept-chat'")).toBe(1)
})

it('deletes a tabless chat without loading the tab index, and never takes a tab main missed', () => {
  const db = journal()
  db.prepare("DELETE FROM agent_session_tabs WHERE session_id='gone-chat'").run()
  const prepare = db.prepare.bind(db)
  let indexLoads = 0
  const tabReads: string[] = []
  db.prepare = (sql: string) => {
    indexLoads += sql.includes('FROM agent_session_tabs ORDER BY position') ? 1 : 0
    if (sql.includes('FROM agent_session_tabs WHERE')) {
      tabReads.push(sql)
    }
    return prepare(sql)
  }
  expect(forget(db, LOCATION, true)).toBe(true)
  expect(indexLoads).toBe(0)
  // Its one lookup searches by chat; scanning every tab per deleted chat is what this avoids.
  expect(tabReads.length).toBeGreaterThan(0)
  for (const sql of tabReads) {
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all('gone-chat')
      .map((step) => String(step.detail))
    expect(plan.join(' ')).toMatch(
      /SEARCH agent_session_tabs USING .*INDEX agent_session_tabs_session/
    )
  }
  expect(count(db, "agent_session_records WHERE session_id='gone-chat'")).toBe(0)
  expect(db.prepare('SELECT tab_id, session_id, position FROM agent_session_tabs').all()).toEqual([
    { tab_id: 'tab-kept-chat', session_id: 'kept-chat', position: 1 }
  ])

  // Main's word is checked: a tab it didn't know about still goes with its chat.
  const stale = journal()
  expect(forget(stale, LOCATION, true)).toBe(true)
  expect(count(stale, "agent_session_tabs WHERE session_id='gone-chat'")).toBe(0)
  expect(count(stale, "agent_session_tabs WHERE session_id='kept-chat'")).toBe(1)
})

const revisionSql = `SELECT value FROM agent_session_store_meta WHERE key='journal.legacy-revision:gone-chat'`
const legacyRevision = (db: Database) => db.prepare(revisionSql).get()?.value

it('takes the revision a chat awaiting its older-Orca compare waited on, so no copy brings it back', () => {
  const db = journal()
  db.exec(`DELETE FROM agent_session_store_meta WHERE key='journal.legacy-revision:gone-chat';
    INSERT INTO agent_session_store_meta VALUES('journal.legacy-compare:gone-chat','["legacy",4]')`)
  expect(forget(db)).toBe(true)
  expect(count(db, "agent_session_store_meta WHERE key LIKE 'journal.legacy-compare:%'")).toBe(0)
  expect(legacyRevision(db)).toBe('["legacy",4]')
})

it("drops a forgotten copy's mapping and failure, so none of its keys outlive it", () => {
  const db = journal()
  for (const [key, value] of [
    ['journal.legacy-copy-source:gone-chat', 'original-chat'],
    ['journal.legacy-failed:gone-chat', '{"revision":null,"error":"damaged"}'],
    ['journal.legacy-pending-copy:original-chat', 'gone-chat']
  ]) {
    db.prepare('INSERT INTO agent_session_store_meta VALUES(?,?)').run(key, value)
  }
  expect(forget(db)).toBe(true)
  const stale = `agent_session_store_meta WHERE key LIKE 'journal.legacy-copy-source:%'
    OR key LIKE 'journal.legacy-failed:%' OR key LIKE 'journal.legacy-pending-copy:%'`
  expect(count(db, stale)).toBe(0)
})

const submission = `INSERT INTO journal_submission_attempts(session_id,epoch,message_id,attempt_sequence,
  attempt_index,current,item_id,ordinal,submitted_at,fingerprint,dispatch_state,payload_json)`
const sent = `${submission} VALUES('gone-chat','current','sent',1,0,1,'item-69',69,20000,'fingerprint','accepted','body')`
const pending = `${submission} VALUES('gone-chat','current','send',1,0,1,'item-69',69,1,'fingerprint','pending','body')`
const queued = `INSERT INTO journal_queue_cards(session_id,epoch,message_id,revision,state,position,command_turn_item_id,payload_json) VALUES('gone-chat','current','queued',1,'waiting',1,NULL,'body')`
const activity = `INSERT INTO journal_provider_activity VALUES('gone-chat','current',2,20000)`
const reserved = { ...released, claimStatus: 'reserved' as const, reservedSpawnToken: 'spawn' }
const unreconciled = { ...released, unreconciled: true }
const cleared = { conversationCommand: clearTo('kept-chat', 'clear-operation', 'caller') }
const elsewhere = { ...LOCATION, workspaceId: 'repo::/workspaces/repo/live' }
type Refusal = { name: string; gone?: Overrides; sql?: string; location?: Location }
const refusals: Refusal[] = [
  { name: 'an owner reserved it', gone: { lease: reserved } },
  { name: 'Orca has not reconciled it since launch', gone: { lease: unreconciled } },
  { name: 'it was created since the cutoff', gone: { createdAt: 20_000 } },
  { name: 'a turn ended since the cutoff', gone: { lastTurn: { state: 'settled', at: 20_000 } } },
  { name: 'the user sent since the cutoff', sql: sent },
  { name: 'its /clear continuation is still saved', gone: cleared },
  { name: 'its last turn is still open', gone: { lastTurn: { state: 'open', at: 5_000 } } },
  { name: 'the agent ran since the cutoff', sql: activity },
  { name: 'input waits to be sent', sql: pending },
  { name: 'queued text waits to be sent', sql: queued },
  { name: 'it is recorded somewhere other than where the sweep saw it', location: elsewhere }
]

it.each(refusals)('keeps a chat when $name', ({ gone, sql, location }) => {
  const db = journal(gone)
  if (sql) {
    db.exec(sql)
  }
  expect(forget(db, location)).toBe(false)
  expect(count(db, "agent_session_records WHERE session_id='gone-chat'")).toBe(1)
  expect(count(db, "agent_session_tabs WHERE session_id='gone-chat'")).toBe(1)
  expect(count(db, "agent_session_store_meta WHERE key LIKE 'journal.forgotten-chat:%'")).toBe(0)
})

it('Stage 2 R7 P2-5: handles full 64-bit SQLite rowid > MAX_SAFE_INTEGER on records and expired operations without RangeError', () => {
  const db = openDomain()
  const bigRecordId = '11111111-1111-4111-8111-111111111111'
  const insertRecord = `INSERT INTO agent_session_records(rowid, session_id, record_json) VALUES(9007199254740993, ?, ?)`
  db.prepare(insertRecord).run(bigRecordId, recJson(bigRecordId))
  const expiredTs = 1_700_000_001_000
  const expiredOpId = `${expiredTs}-${'a'.repeat(32)}`
  const expiredKey = `caller-1\u0000${expiredOpId}`
  const expiredRow = savedOperation(1, expiredOpId, bigRecordId, expiredTs + 1_000)
  const insertOperation = `INSERT INTO agent_session_operations(rowid, operation_key, row_json) VALUES(9007199254740993, ?, ?)`
  const insertExpired = db.prepare(insertOperation)
  insertExpired.run(expiredKey, JSON.stringify(expiredRow))

  const loaded = loadAgentSessionStoreRows(db)
  expect(loaded.records.get(bigRecordId)?.sessionId).toBe(bigRecordId)
  expect(loaded.unreadableRecords.size).toBe(0)
  const pruneNow = expiredTs + 10_000
  expect(pruneJournalWriterOperations(db, pruneNow)).toEqual([expiredKey])
  expect(count(db, 'agent_session_operations')).toBe(0)

  // Re-insert expired row at int64 rowid and run unrelated global admission through writer effect.
  insertExpired.run(expiredKey, JSON.stringify(expiredRow))
  const freshOpId = `${pruneNow}-${'b'.repeat(32)}`
  const input = admission('global-admit', 'caller-2', freshOpId, 'fp-fresh', pruneNow)
  const admitted = runStoreMutation(db, input)
  expect(admitted).toMatchObject({ kind: 'store', value: { decision: 'admit' } })
  const sql = 'SELECT COUNT(*) AS c FROM agent_session_operations WHERE operation_key = ?'
  const remaining = db.prepare(sql)
  expect(remaining.get(expiredKey)?.c).toBe(0)
})

const runStoreMutation = (db: Database.Database, input: StoreInput) =>
  inTransaction(db, () => applyJournalWriterEffect(db, '/state', storeEffect(input)))
const storeScan = /SCAN (?:agent_session_tabs|agent_session_records|agent_session_operations)\b/
const recordScan = /SCAN (?:agent_session_records|agent_session_operations)\b/
const rename = (sessionId: string, name: string, now = 30_000): StoreInput => ({
  kind: 'record',
  sessionId,
  command: { kind: 'name', name, now }
})

function seedHotScanDb(prefix: string, opCount: number) {
  const dir = makeTempDir(cleanups, prefix)
  const dbPath = join(dir, 'agent-session-domain.db')
  const db = openDomain(dbPath)
  db.exec(RECORDED_TABS)
  const insRecord = db.prepare('INSERT INTO agent_session_records VALUES(?, ?)')
  const insTab = db.prepare('INSERT INTO agent_session_tabs VALUES(?, ?, ?)')
  for (let i = 0; i < 512; i += 1) {
    insTab.run(`tab-${i}`, `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, i)
  }
  const pattern = 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'
  const tablessIds = ['1', '2', '3'].map((digit) => pattern.replaceAll('x', digit))
  const keptId = '44444444-4444-4444-8444-444444444444'
  const singleDeleteId = '55555555-5555-4555-8555-555555555555'
  for (const id of [...tablessIds, keptId, singleDeleteId]) {
    const lease = { ...released, sessionId: id, lastRenewedAt: 20_000 }
    insRecord.run(id, recJson(id, { updatedAt: 20_000, lease }))
  }
  const opBaseTs = 1_700_000_000_000
  const opNow = opBaseTs + 30_000
  const insOp = db.prepare('INSERT INTO agent_session_operations VALUES(?, ?)')
  for (let i = 0; i < opCount; i += 1) {
    const opId = `${opBaseTs}-${String(i).padStart(32, '0')}`
    const op = savedOperation(i, opId, keptId, opBaseTs + 86_400_000)
    insOp.run(`${op.callerKey}\0${opId}`, JSON.stringify(op))
  }
  const runStore = (input: StoreInput) => runStoreMutation(db, input)
  return { db, dbPath, tablessIds, keptId, singleDeleteId, opBaseTs, opNow, runStore }
}

it('Stage 2 R7 P2-6: executes zero full-table scans on tabless forgets, renames, single-session deletes, and operation lookups while invalidating on same-conn and external writes', () => {
  const { db, dbPath, tablessIds, keptId, singleDeleteId, opBaseTs, opNow, runStore } =
    seedHotScanDb('orca-r7-p2-6-', 16)
  installAgentSessionStoreRows(db)
  const { rawPrepare, plans } = spySelectPlans(db)

  for (const sessionId of tablessIds) {
    const res = runStore(idle(sessionId))
    expect(res).toMatchObject({ kind: 'store', value: true })
  }
  runStore(rename(keptId, 'Renamed'))
  const replayId = `${opBaseTs}-${'0'.repeat(32)}`
  const replayed = runStore(admission('admit', 'caller-0', replayId, 'fp-0', opNow))
  expect(replayed).toMatchObject({ kind: 'store', value: { decision: 'replay' } })
  const freshId = `${opNow}-${'f'.repeat(32)}`
  const admittedGlobal = runStore(admission('global-admit', 'caller-new', freshId, 'fp-new', opNow))
  expect(admittedGlobal).toMatchObject({ kind: 'store', value: { decision: 'admit' } })
  expect(plans.filter((detail) => storeScan.test(detail))).toEqual([])

  const beforeSingleDelete = plans.length
  const deletedSingle = runStore(singleForget(singleDeleteId))
  expect(deletedSingle).toMatchObject({ kind: 'store', value: true })

  db.prepare = rawPrepare
  const singleDeletePlans = plans.slice(beforeSingleDelete)
  expect(singleDeletePlans.filter((detail) => recordScan.test(detail))).toEqual([])
  const index = 'idx_agent_session_clear_successor'
  expect(singleDeletePlans.some((detail) => detail.includes(index))).toBe(true)

  const ext = connect(dbPath)
  ext.prepare("INSERT INTO agent_session_tabs VALUES ('ext-corrupt', ?, 1.5)").run(keptId)
  expect(agentSessionTabIndexMayHold(db, UNKNOWN_SESSION)).toBe(true)
  ext.prepare("DELETE FROM agent_session_tabs WHERE tab_id = 'ext-corrupt'").run()
  expect(agentSessionTabIndexMayHold(db, UNKNOWN_SESSION)).toBe(false)

  const id = UNKNOWN_SESSION
  const insert = 'INSERT INTO agent_session_records VALUES (?1,?2),(CAST(?1 AS BLOB),?2)'
  db.prepare(insert).run(id, recJson(id))
  installAgentSessionStoreRows(db)
  const purge = 'DELETE FROM agent_session_records WHERE session_id IN (?,?)'
  ext.prepare(purge).run(id, Buffer.from(id))
  ext.exec("INSERT INTO agent_session_records VALUES (CAST(X'FF' AS TEXT), '{}')")
  const scans = spySelectPlans(db).plans
  const tab = { sessionId: keptId, visible: false, legacyTabIds: [] }
  const hide = commandInput({ kind: 'tab-visibility', ...tab })
  for (const now of [40001, 40002, 40003]) {
    const result = runStore(rename(keptId, `other${now}`, now))
    if (now === 40001) {
      const remove = expect.arrayContaining([id])
      expect(result).toMatchObject({ writes: { records: { remove } } })
    }
    expect(result).toMatchObject({ kind: 'store', disposition: 'applied' })
    expect(runStore(hide)).toMatchObject({ kind: 'store', disposition: 'noop' })
    expect(scans.filter((plan) => /SCAN agent_session_records\b/.test(plan))).toHaveLength(1)
  }
  db.prepare = rawPrepare

  db.prepare("INSERT INTO agent_session_tabs VALUES ('local-corrupt', ?, 1.5)").run(keptId)
  expect(agentSessionTabIndexMayHold(db, UNKNOWN_SESSION)).toBe(true)
})

it('Stage 1 R16 P2-3: per-table TEMP triggers keep all 3 snapshot caches hot across interleaved non-store journal writes', () => {
  const seed = seedHotScanDb('orca-r16-p2-3-', 200)
  const { db, dbPath, tablessIds, keptId, singleDeleteId, opNow, runStore } = seed
  const triggers = "SELECT name FROM main.sqlite_master WHERE type = 'trigger' ORDER BY name"
  const mainTriggersBefore = db.prepare(triggers).all()
  installAgentSessionStoreRows(db)
  expect(db.prepare(triggers).all()).toEqual(mainTriggersBefore)

  const { rawPrepare, plans } = spySelectPlans(db)
  let seq = 0
  const updateState = `INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence) VALUES(?, ?, 'ep-1', ?) ON CONFLICT(session_id) DO UPDATE SET last_sequence = excluded.last_sequence`
  const insertEvent = `INSERT INTO journal_events(session_id, epoch, sequence, saved_at, changes_json) VALUES(?, 'ep-1', ?, 1000, '[]')`
  const writeNonStoreJournalNoise = () => {
    seq += 1
    rawPrepare(updateState).run(keptId, LOCATION.workspaceId, seq)
    rawPrepare(insertEvent).run(keptId, seq)
  }

  writeNonStoreJournalNoise()
  expect(
    runStore(admission('global-admit', 'caller-new', `${opNow}-${'e'.repeat(32)}`, 'fp-new', opNow))
  ).toMatchObject({ kind: 'store', value: { decision: 'admit' } })

  for (const sessionId of tablessIds) {
    writeNonStoreJournalNoise()
    expect(runStore(idle(sessionId))).toMatchObject({ kind: 'store', value: true })
  }

  writeNonStoreJournalNoise()
  runStore(rename(keptId, 'Renamed After Noise'))
  expect(plans.filter((detail) => storeScan.test(detail))).toEqual([])

  const beforeSingleDelete = plans.length
  writeNonStoreJournalNoise()
  expect(runStore(singleForget(singleDeleteId))).toMatchObject({ kind: 'store', value: true })
  const afterSingleDelete = plans.length
  writeNonStoreJournalNoise()
  expect(agentSessionTabIndexMayHold(db, '66666666-6666-4666-8666-666666666666')).toBe(false)

  db.prepare = rawPrepare
  const deletes = plans.slice(beforeSingleDelete)
  expect(deletes.filter((detail) => recordScan.test(detail))).toEqual([])
  const tabReads = plans
    .slice(afterSingleDelete)
    .filter((plan) => /SCAN agent_session_tabs\b/.test(plan))
  expect(tabReads).toEqual([])
  const schema = db.prepare("SELECT name FROM main.sqlite_master WHERE name LIKE '_orca_%'")
  expect(schema.all()).toEqual([])

  // Same-connection raw SQL writes to each store table still invalidate their cache immediately.
  db.prepare("INSERT INTO agent_session_tabs VALUES ('local-bad-tab', ?, 1.5)").run(keptId)
  expect(agentSessionTabIndexMayHold(db, '66666666-6666-4666-8666-666666666666')).toBe(true)
  db.prepare("DELETE FROM agent_session_tabs WHERE tab_id = 'local-bad-tab'").run()
  expect(agentSessionTabIndexMayHold(db, '66666666-6666-4666-8666-666666666666')).toBe(false)

  db.prepare("INSERT INTO agent_session_records VALUES ('bad-rec', '{corrupt')").run()
  expect(getRecordCorruptionSnapshot(db).hasUnparseableRecords).toBe(true)
  db.prepare("DELETE FROM agent_session_records WHERE session_id = 'bad-rec'").run()
  expect(getRecordCorruptionSnapshot(db).hasUnparseableRecords).toBe(false)

  const shadowedOpId = `${opNow}-${'a'.repeat(32)}`
  db.prepare('INSERT INTO agent_session_operations VALUES (?, ?)').run(
    `shadow\u0000${shadowedOpId}`,
    `{"operationId":"${shadowedOpId}","operationId":"other"}`
  )
  expect(() =>
    runStore(admission('global-admit', 'caller-check', shadowedOpId, 'fp-check', opNow))
  ).toThrow('agent_session_store_operation_unreadable')

  // External connection mutations invalidate via PRAGMA data_version.
  const ext = connect(dbPath)
  ext.prepare("INSERT INTO agent_session_tabs VALUES ('ext-bad-tab', ?, 1.5)").run(keptId)
  expect(agentSessionTabIndexMayHold(db, '66666666-6666-4666-8666-666666666666')).toBe(true)
  ext.prepare("DELETE FROM agent_session_tabs WHERE tab_id = 'ext-bad-tab'").run()
  expect(agentSessionTabIndexMayHold(db, '66666666-6666-4666-8666-666666666666')).toBe(false)
})

it('Stage 2 R8 P1-4: JournalSqlBatch savepoint rollback invalidates tab, record, and operation corruption caches even when TEMP revs repeat', async () => {
  const idA = '11111111-1111-4111-8111-111111111111'
  const idB = '22222222-2222-4222-8222-222222222222'
  const idD = '44444444-4444-4444-8444-444444444444'
  const opTs = 1_700_000_000_000
  const opId = `${opTs}-${'b'.repeat(32)}`
  const rows: [string, string][] = [
    [idA, recJson(idA, { purpose: 'inline-chat' })],
    [idD, recJson(idD)]
  ]
  const env = openRawJournalDomainStore(rows, 'orca-r8-p1-4-')
  cleanups.push(env.close)
  const { db } = env
  db.exec(RECORDED_TABS)
  const store = env.openStore()
  const conversationCommand = clearTo(idA, 'op-clr', 'test')
  const json = recJson(idB, { purpose: 'inline-chat', conversationCommand })
  const key = '"conversationCommand":'
  const clearJson = json.replace(`${key}{`, `${key}null,${key}{`)
  const operation = { callerKey: 'caller', operationId: opId, fingerprint: 'fp' }
  const outcome = { status: 'pending' }
  const opJson = JSON.stringify({ ...operation, outcome, expiresAt: opTs + 60_000 })
  const insertOp = db.prepare('INSERT INTO agent_session_operations VALUES (?, ?)')
  const lookup = () => loadJournalWriterOperations(db, { allCallers: true, operationId: opId })
  const res = await new JournalSqlBatch(db).run(['first', 'second'] as const, (cmd) => {
    if (cmd === 'first') {
      const input = rename(idD, 'tmp', 40_000)
      applyJournalWriterStoreEffect(db, { kind: 'store', mutation: { input } })
      db.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 0)').run('tab-d', idD)
      insertOp.run(`caller\0${opId}`, opJson)
      expect(agentSessionTabIndexMayHold(db, UNKNOWN_SESSION)).toBe(false)
      lookup()
      throw new Error('force-savepoint-rollback')
    }
    db.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(idB, clearJson)
    db.prepare('INSERT INTO agent_session_tabs VALUES (?, ?, 1.25)').run('tab-d', idD)
    insertOp.run(Buffer.from(`different\0${opId}`, 'utf8'), '{')
    return 'ok'
  })
  expect(res.outcomes.map((o) => o.committed)).toEqual([false, true])
  expect(agentSessionTabIndexMayHold(db, UNKNOWN_SESSION)).toBe(true)
  expect(getRecordCorruptionSnapshot(db).hiddenClearSuccessors.has(idA)).toBe(true)
  expect(lookup).toThrow('agent_session_store_operation_unreadable')
  const chat = { chatId: idA, sessionIds: [idA], conversations: [], singleSessionOnly: true }
  expect(await store.forgetChat({ ...chat, purposePolicy: 'inline-chat-only' })).toBe(false)
})
