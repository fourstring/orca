import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import { encodeAgentSessionRecord } from '../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import { foldAgentSessionStatusEvent } from '../../../shared/agent-session/view/agent-session-status-snapshot-fold'
import type { AgentSessionStatusEvent } from '../../../shared/agent-session/agent-session-wire'
import {
  buildInlineChatDbWorkerBundle,
  spawnBundledInlineChatDbWorkerClient
} from '../../inline-chat/db-worker/inline-chat-db-worker.test-fixture'
import type { InlineChatDbWorkerClient } from '../../inline-chat/db-worker/inline-chat-db-worker-client'
import { sweepOrphanedInlineChatSessions } from '../../inline-chat/inline-chat-orphan-sweep'
import { InlineChatService } from '../../inline-chat/inline-chat-service'
import { seedRootThread } from '../../inline-chat/inline-chat-lifecycle-maintenance.test-fixture'
import {
  assertCleanupViews,
  runGuardedEffects,
  spySelectPlans
} from '../../inline-chat/inline-chat-uncommitted-promoter.test-fixture'
import { installAgentSessionStoreRows } from '../../runtime/agent-session/records/agent-session-record-rows'
import { holdAgentSessionPublicationFence } from '../../runtime/agent-session/agent-session-publication-fence'
import {
  deleteInlineChatAnchorAcrossDbs,
  deleteInlineChatThreadAcrossDbs
} from '../../inline-chat/inline-chat-session-deletion'
import {
  markInlineChatSessionLinkageSync,
  observeInlineChatDeletion,
  persistInlineChatOrRollback,
  reserveInlineChatSessionLinkage
} from '../../inline-chat/inline-chat-session-rollback'
import {
  closeTestAgentSessionDatabase,
  openRawJournalDomainStore,
  openTestAgentSessionDatabase,
  openTestAgentSessionRecordStore
} from '../../runtime/agent-session/records/agent-session-record-store-test-harness'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import SyncDatabase from '../../sqlite/sync-database'
import {
  forgetHostNativeChats,
  listHostNativeChats
} from '../../workspaces/cleanup/chat-history/deleted-workspace-native-chats'
import { journalDomainDatabasePath } from '../agent-session-journal/database/journal-host-database'
import type { StructuredAgentSessionHost } from '../agent-session-wire/host/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../agent-session-wire/host/structured-agent-session-registry'
import { agentSessionRecordFixture } from '../testing/agent-session-record-test-fixture'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION
} from '../agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { appendUsageLimitedTurn } from '../agent-session-wire/host/testing/structured-agent-session-usage-limited-turn.test-fixture'
import { deleteOrcaChat } from './orca-chat-delete'

let rig: QueuedMessageTestRig | undefined
let bundle: Awaited<ReturnType<typeof buildInlineChatDbWorkerBundle>>

beforeAll(async () => {
  bundle = await buildInlineChatDbWorkerBundle('orca-r7-chat-del-w-')
})

afterAll(() => {
  if (bundle?.bundleRoot) {
    rmSync(bundle.bundleRoot, { recursive: true, force: true })
  }
})

afterEach(async () => {
  setStructuredAgentSessionHost(null)
  await rig?.dispose()
  rig = undefined
})

const fold = (events: readonly AgentSessionStatusEvent[]) =>
  events.reduce(foldAgentSessionStatusEvent, new Map())

// A deleted chat stopped on its usage limit: the stop the bot rows and parent chats read goes too.
it('drops a deleted chat from status readers subscribed, offline at the delete, or later', async () => {
  rig = await createQueuedMessageTestRig({
    usageLimitAutoContinue: {
      isEnabled: () => false,
      isWorkspaceAsleep: () => false,
      subscribe: () => () => {}
    }
  })
  const { host, store } = rig
  setStructuredAgentSessionHost(host)
  await eventually(() =>
    expect(host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe('ready')
  )
  function subscribe(id: string, other = false, disconnect = false) {
    const events: AgentSessionStatusEvent[] = []
    const readsAgent = other ? (agent: string) => agent !== 'codex' : undefined
    const emit = (event: AgentSessionStatusEvent) => events.push(event)
    const unsubscribe = host.subscribeStatus({ id, emit, readsAgent })
    if (disconnect) {
      unsubscribe()
    }
    return events
  }
  const seen = subscribe('client')
  // A client not shown this agent's sessions is not told their ids either.
  const otherAgent = subscribe('other-agent', true)
  await host.setSessionTabVisibility(SESSION, true)
  const { journal } = await host.conversation(SESSION)
  const fence = store.getRecord(SESSION)!.lease.runtimeFence
  await appendUsageLimitedTurn(journal, { fence, resetsAt: NOW + 60 * 60_000 })
  host.collaboratorsForTests().clientDelivery.publishStatus(SESSION)
  await eventually(() => expect(fold(seen).get(SESSION)?.usageLimitContinue).toBeDefined())
  // A phone that kept the row and went offline before the delete.
  const offline = subscribe('phone', false, true)
  const kept = fold(offline)
  expect(kept.has(SESSION)).toBe(true)
  expect(await deleteOrcaChat(makeMinimalRuntime(), SESSION)).toEqual({ outcome: 'deleted' })

  expect(fold(seen).has(SESSION)).toBe(false)
  expect(otherAgent.some((event) => event.type === 'removed')).toBe(false)
  const later = subscribe('later')
  expect(fold(later).has(SESSION)).toBe(false)
  const laterOtherAgent = subscribe('later-other-agent', true)
  expect(laterOtherAgent.some((event) => event.type === 'removed')).toBe(false)
  const reconnected = subscribe('phone')
  expect(reconnected.reduce(foldAgentSessionStatusEvent, kept).has(SESSION)).toBe(false)
})

it('drops Orca queued follow-ups before stopping the provider when deleting a chat', async () => {
  rig = await createQueuedMessageTestRig()
  const { host, drafts, closeSession, dispatch, workingSend, send } = rig
  setStructuredAgentSessionHost(host)
  await eventually(() =>
    expect(host.collaboratorsForTests().sessions.get(SESSION)?.child?.phase).toBe('ready')
  )
  await workingSend()
  await send('follow-up that must never send after delete')
  await eventually(async () => expect(await drafts()).toHaveLength(1))

  const { journal } = await host.conversation(SESSION)
  let waitingAtClose: number | null = null
  const originalClose = closeSession.getMockImplementation()
  closeSession.mockImplementation(async (...args) => {
    waitingAtClose = journal.queuedMessages.waitingCount() ?? null
    return originalClose ? originalClose(...args) : true
  })

  expect(await deleteOrcaChat(makeMinimalRuntime(), SESSION)).toEqual({ outcome: 'deleted' })
  expect(waitingAtClose).toBe(0)
  expect(dispatch).toHaveBeenCalledTimes(1)
})

const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'
const ID_C = '33333333-3333-4333-8333-333333333333'
const QUIET_LOG = { warn: () => {} }
const META_OK =
  "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
const TEST_LOC = { workspaceKind: 'git-worktree' as const, workspaceId: 'repo::C:/Repo/X' }
const OTHER_LOC = { ...TEST_LOC, workspaceId: 'repo::C:/Repo/Y' }
const inline = { purpose: 'inline-chat' } as const
type InlineDb = Awaited<ReturnType<InlineChatDbWorkerClient['openDatabase']>>

type Overrides = Partial<AgentSessionRecord>
function makeRecordJson(sessionId: string, overrides: Overrides = {}, location = TEST_LOC) {
  const base = { sessionId, createdAt: 30_000, updatedAt: 30_000, location }
  const record = agentSessionRecordFixture({ ...base, ...overrides })
  return JSON.stringify(encodeAgentSessionRecord(record))
}

function makeClearJson(sessionId: string, replacementSessionId: string) {
  const clear = { command: 'clear', phase: 'committed', state: 'completed' } as const
  const identity = { operationId: 'op-clear', callerKey: 'test' }
  const conversationCommand = { ...clear, replacementSessionId, ...identity }
  return makeRecordJson(sessionId, { ...inline, conversationCommand })
}

const inlineRow = (id: string): [string, string] => [id, makeRecordJson(id, inline)]
const inlineRows = [inlineRow(ID_A), inlineRow(ID_B)]
const rebind = 'UPDATE inline_chat_threads SET session_id = ? WHERE id = ?'
const changeRecord = 'UPDATE agent_session_records SET record_json = ? WHERE session_id = ?'
const tombstoneSql =
  "SELECT COUNT(*) AS c FROM agent_session_store_meta WHERE key LIKE 'chat.deleted:%'"
const bumpFloor = (db: SyncDatabase) =>
  db.exec(
    "PRAGMA user_version=100; INSERT OR REPLACE INTO schema_meta VALUES ('write_floor','100')"
  )

function makeMinimalRuntime(): OrcaRuntimeService {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat reads only these runtime members in isolated tests.
  return {
    ensureStructuredAgentSessionHost: async () => {},
    bots: { list: () => [] },
    chatTabPeople: () => [],
    // Only the host's list holds the chat here.
    closeChatTabs: async () => ({ hostList: true }),
    getExistingOrchestrationDb: () => null
  } as unknown as OrcaRuntimeService
}

const missingAnchorThread = {
  sessionId: ID_A,
  forkKind: 'root' as const,
  title: 'thread',
  originWorkspaceId: TEST_LOC.workspaceId,
  originWorktreeIdentityKey: `wt2:local:${TEST_LOC.workspaceId}`
}

const createRoot = (db: InlineDb, id = ID_A) => seedRootThread(db, 1, id)

function execSqlFile(dbPath: string, fn: (db: SyncDatabase) => void): void {
  const ext = new SyncDatabase(dbPath)
  try {
    fn(ext)
  } finally {
    ext.close()
  }
}

const runtime = makeMinimalRuntime()
const makeDeleteDeps = (db: InlineDb, host: Host, invalidateIndex = () => {}) => ({
  db,
  deleteSession: (id: string, fence?: Parameters<typeof deleteOrcaChat>[2]) =>
    deleteOrcaChat(runtime, id, fence),
  getHost: () => host,
  requireHost: true as const,
  invalidateIndex,
  logger: QUIET_LOG
})

type Host = StructuredAgentSessionHost
const runSweep = (inlineChatDb: InlineDb, host: Host) => {
  const deps = makeDeleteDeps(inlineChatDb, host)
  return sweepOrphanedInlineChatSessions({ ...deps, inlineChatDb, now: () => 200_000 })
}

const runMissingAnchorRollback = (
  db: InlineDb,
  host: Host,
  owner?: Parameters<typeof persistInlineChatOrRollback>[5]
) => {
  const create = () => db.createThreadOnAnchor('missing-anchor', missingAnchorThread, [])
  return persistInlineChatOrRollback(makeDeleteDeps(db, host), ID_A, host, false, create, owner)
}

type Domain = ReturnType<typeof openRawJournalDomainStore>
function installHost(
  { root: stateDirectory }: Domain,
  store: Domain['store'],
  beforeSerialize?: (sessionId: string) => void | Promise<void>,
  removeStatus = () => {}
): Host {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real-store host adapter exercising deleteOrcaChat, rollback, and cleanup lanes.
  const host = {
    deps: { store, journalDatabase: { stateDirectory }, adapter: {} },
    hasSession: () => false,
    subscribeStatus: () => () => {},
    subscribeTurnCompletions: () => () => {},
    isSessionTabVisible: () => false,
    setSessionTabVisibility: async () => null,
    mutations: { removeStatus },
    serialize: async <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
      await beforeSerialize?.(sessionId)
      return work()
    }
  } as unknown as StructuredAgentSessionHost
  setStructuredAgentSessionHost(host)
  return host
}

type Run = (env: Domain, db: InlineDb, path: string, open: () => InlineChatService) => Promise<void>
async function withInlineEnv(rows: [string, string][], run: Run) {
  const env = openRawJournalDomainStore(rows)
  const { client: dbWorkerClient } = spawnBundledInlineChatDbWorkerClient(bundle.workerBundlePath)
  const dbPath = join(env.root, 'inline-chats.db')
  const options = { runtime, dbPath, dbWorkerClient, now: () => 30_000, logger: QUIET_LOG }
  let service: InlineChatService | undefined
  try {
    const inlineDb = await dbWorkerClient.openDatabase(dbPath, { now: () => 10_000 })
    env.db.exec(META_OK)
    await run(env, inlineDb, dbPath, () => (service ??= new InlineChatService(options)))
    await inlineDb.close()
  } finally {
    await service?.dispose()
    await closeTestAgentSessionDatabase(env.root)
    dbWorkerClient.dispose()
    await dbWorkerClient.retired().catch(() => {})
    env.close()
  }
}

const corruptPaths = ['immediate', 'tab', 'rename', 'install']
const repairs = ['plain', 'clear'].flatMap((kind) => [kind, `cold-${kind}`, `reload-${kind}`])
const secondChanges = ['drop-plain', 'reload-drop-plain', 'add-clear', 'delete', 'move']
it.each([...corruptPaths, ...repairs, 'removed', ...secondChanges])(
  'reconciles inline deletion after %s',
  async (mode) => {
    const corrupt = corruptPaths.includes(mode)
    const clear = mode.endsWith('clear')
    const plain = mode.endsWith('plain')
    const second = secondChanges.includes(mode)
    const initialClear = second ? plain || mode === 'delete' : clear
    const edge = makeClearJson(ID_C, ID_B)
    const json = initialClear ? edge : inlineRow(ID_C)[1]
    const other = (id: string) => makeRecordJson(id, {}, OTHER_LOC)
    const rows: [string, string][] = [
      [ID_B, other(ID_B)],
      [ID_C, json]
    ]
    await withInlineEnv(rows, async (env, inlineDb, _path, open) => {
      const { root, db } = env
      const twin = Buffer.from(ID_C)
      db.prepare("INSERT INTO agent_session_tabs VALUES ('tab-b',?,0)").run(ID_B)
      if (!corrupt) {
        db.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(twin, json)
      }
      const install = () => {
        installAgentSessionStoreRows(db)
        return env.openStore()
      }
      const live = mode.startsWith('cold')
        ? await openTestAgentSessionRecordStore(root, { mode: 'observe' })
        : install()
      expect(live.isSessionUnreadable(ID_C)).toBe(!corrupt)
      const { thread, anchor } = await createRoot(inlineDb, ID_C)
      execSqlFile(journalDomainDatabasePath(root), (ext) => {
        ext.exec('BEGIN IMMEDIATE')
        if (corrupt) {
          ext.prepare("INSERT INTO agent_session_tabs VALUES ('tab-a',?,1)").run(ID_A)
          ext
            .prepare("INSERT INTO agent_session_records VALUES (?,?),(CAST(X'FF' AS TEXT),'{}')")
            .run(ID_A, other(ID_A))
        } else {
          const remove = ext.prepare('DELETE FROM agent_session_records WHERE session_id=?')
          remove.run(twin)
          if (mode === 'removed') {
            remove.run(ID_C)
          }
        }
        ext.exec('COMMIT')
      })
      const store = mode === 'install' ? install() : live
      const { plans } = spySelectPlans(db)
      const scans = () => plans.filter((plan) => /SCAN agent_session_records\b/.test(plan)).length
      const rename = (now: number) =>
        store.updateRecord(ID_B, { kind: 'name', name: `edit${now}`, now })
      if (mode === 'tab') {
        await store.setSessionTabVisibility(ID_B, true, 'tab-b')
      } else if (!corrupt || mode === 'rename') {
        await rename(40001)
        if (second) {
          expect(store.getRecord(ID_C)?.sessionId).toBe(ID_C)
          expect(store.listClearedFrom(ID_B)).toEqual(initialClear ? [ID_C] : [])
          execSqlFile(journalDomainDatabasePath(root), (ext) => {
            if (mode === 'delete') {
              ext.prepare('DELETE FROM agent_session_records WHERE session_id=?').run(ID_C)
            } else {
              const moved = makeRecordJson(ID_C, inline, OTHER_LOC)
              const next = mode === 'move' ? moved : clear ? edge : inlineRow(ID_C)[1]
              ext.prepare(changeRecord).run(next, ID_C)
            }
          })
        }
        await rename(40002)
        if (second) {
          const fresh = env.openStore()
          expect(store.getRecord(ID_C)).toEqual(fresh.getRecord(ID_C))
          expect(store.listClearedFrom(ID_B)).toEqual(fresh.listClearedFrom(ID_B))
          const before = scans()
          await rename(40003)
          expect(scans()).toBe(before)
        }
      }
      if (!corrupt) {
        const removed = mode === 'removed' || mode === 'delete'
        for (const view of [store, env.openStore()]) {
          expect(view.isSessionUnreadable(ID_C)).toBe(false)
          expect(view.getRecord(ID_C)?.sessionId ?? null).toBe(removed ? null : ID_C)
          expect(view.listClearedFrom(ID_B)).toEqual(clear ? [ID_C] : [])
        }
        if (removed || mode === 'move') {
          return
        }
      }
      const target = mode.startsWith('reload') ? env.openStore() : store
      installHost(env, target)
      const forget = vi.spyOn(target, 'forgetChat')
      const result = await open().deleteThread({ threadId: thread.id })
      if (plain) {
        expect(result.outcome).toBe('deleted')
        expect(forget.mock.calls[0]?.[0].inlineChatGuard?.mode).toBe('exact-thread')
      } else {
        expect(result).toEqual({ outcome: 'refused', reason: 'unavailable' })
      }
      const native = db.prepare('SELECT 1 FROM agent_session_records WHERE session_id=?').get(ID_C)
      const linked = await inlineDb.getThreadById(thread.id)
      const anchored = await inlineDb.getAnchorById(anchor.id)
      const tombstones = db.prepare(tombstoneSql).get()?.c
      const counts = [+!!native, +!!linked, +!!anchored, tombstones]
      expect(counts).toEqual(plain ? [0, 0, 0, 1] : [1, 1, 1, 0])
      if (mode === 'immediate') {
        expect(scans()).toBe(1)
        await assertCleanupViews(store, 'unverified', undefined, true)
        await rename(40001)
        await rename(40002)
        expect(scans()).toBe(1)
        for (const view of [store, env.openStore()]) {
          expect(view.getSessionTabId(ID_A)).toBe('tab-a')
          await assertCleanupViews(view, 'unverified', undefined, true)
        }
      }
    })
  }
)

describe('Stage 2 R7 P1-1, P1-2, P1-3, P2-4 regressions', () => {
  it.each(['revoked', 'consumed', 'late', 'linkage'])(
    'fails closed on %s publication without losing concurrent linkage',
    async (stage) => {
      await withInlineEnv(inlineRows, async (env, inlineDb) => {
        const { db } = env
        const observer = observeInlineChatDeletion(ID_A, null)
        const guard = observer.guard(inlineDb, await inlineDb.verifyWritable())
        const admission = guard.admissionFence!
        const { fence, release } = holdAgentSessionPublicationFence(['workspace'])
        const chat = { chatId: ID_A, sessionIds: [ID_A], conversations: [] }
        const forget = {
          kind: 'forget-chat' as const,
          ...chat,
          singleSessionOnly: true,
          legacyTabIds: [],
          inlineChatGuard: guard
        }
        const tab = { visible: true, sessionId: ID_B, legacyTabIds: [], writerFence: fence }
        const show = { kind: 'tab-visibility' as const, ...tab }
        const linkage = stage === 'linkage'
        let competing: ReturnType<typeof createRoot> | undefined
        const unlocks: number[] = []
        const original = SyncDatabase.prototype.exec
        const spy = vi.spyOn(SyncDatabase.prototype, 'exec').mockImplementation(function (
          this: SyncDatabase,
          sql
        ) {
          if (sql === 'ROLLBACK' && this === db && linkage) {
            expect(admission[0]).toBe(2)
            competing = createRoot(inlineDb)
            expect(admission[0]).toBe(5)
          } else if (sql === 'ROLLBACK' && this !== db) {
            unlocks.push(admission[0]!)
          }
          original.call(this, sql)
        })
        try {
          Atomics.store(fence, 0, stage === 'revoked' ? 0 : stage === 'consumed' ? 2 : 1)
          const [deletion, failure] = await runGuardedEffects(db, [[forget], [show]], (id) => {
            if (id === 1) {
              Atomics.compareExchange(fence, 0, 1, 0)
            }
          })
          expect(failure).toEqual(new Error('bot_link_target_changed'))
          expect(deletion).toMatchObject({ kind: 'store', value: !linkage })
          expect(db.prepare('SELECT * FROM agent_session_tabs').all()).toEqual([])
          expect(db.prepare(tombstoneSql).get()?.c).toBe(linkage ? 0 : 1)
          expect(env.countSql()).toBe(linkage ? 2 : 1)
          expect(unlocks).toEqual(linkage ? [4] : stage === 'late' ? [1, 3] : [3])
        } finally {
          spy.mockRestore()
          observer.release()
          release()
        }
        if (linkage) {
          expect((await competing)?.thread.sessionId).toBe(ID_A)
        }
      })
    }
  )

  it('P1-1: verifies purpose policy inside the journal forget transaction in both inline and deleted-workspace directions while preserving ordinary delete', async () => {
    for (const mode of ['thread', 'anchor'] as const) {
      await withInlineEnv(inlineRows, async (env, inlineDb) => {
        const store = env.openStore()
        const created = await createRoot(inlineDb)
        let flipped = false
        const host = installHost(env, store, (id) => {
          if (!flipped && id === ID_A) {
            flipped = true
            env.db.prepare(changeRecord).run(makeRecordJson(ID_A, { purpose: undefined }), ID_A)
          }
        })
        const deps = makeDeleteDeps(inlineDb, host)
        const outcome =
          mode === 'thread'
            ? await deleteInlineChatThreadAcrossDbs(deps, created.thread.id)
            : await deleteInlineChatAnchorAcrossDbs(deps, created.anchor.id)
        expect(outcome.outcome).toBe('refused')
        expect(env.countSql()).toBe(2)
        expect(await inlineDb.getThreadById(created.thread.id)).not.toBeNull()
        expect(env.db.prepare(tombstoneSql).get()?.c).toBe(0)
        expect(await deleteOrcaChat(runtime, ID_A)).toEqual({ outcome: 'deleted' })
        expect(env.countSql()).toBe(1)
      })
    }

    // Direction 2 (P2-3): deleted-workspace native chat forget refuses when A flips to inline-chat, and deletes unchanged ordinary control with failed === 0.
    for (const flipped of [true, false]) {
      const times = { createdAt: 1_000, updatedAt: 1_000 }
      const original = makeRecordJson(ID_A, times)
      const goneEnv = openRawJournalDomainStore([[ID_A, original]], `orca-rev-${flipped}-`)
      try {
        goneEnv.db.exec(META_OK)
        const store = goneEnv.openStore()
        const flippedJson = makeRecordJson(ID_A, { ...times, purpose: 'inline-chat' })
        installHost(goneEnv, store, (id) => {
          if (flipped && id === ID_A) {
            goneEnv.db.prepare(changeRecord).run(flippedJson, ID_A)
          }
        })
        const chats = listHostNativeChats()
        expect(chats.map((chat) => chat.sessionId)).toEqual([ID_A])
        const sweep = await forgetHostNativeChats(chats, async () => true)
        expect(sweep.failed).toBe(0)
        expect(sweep.deleted).toBe(flipped ? 0 : 1)
        expect(goneEnv.countSql()).toBe(flipped ? 1 : 0)
      } finally {
        goneEnv.close()
      }
    }
  })

  it('P1-2: preserves conservative /clear lineage regardless of BLOB/TEXT order, duplicate keys, or unparseable rows and revalidates on writer', async () => {
    const bClearJson = makeClearJson(ID_B, ID_A)
    const blob = Buffer.from(ID_B)
    const purpose = '"purpose":"inline-chat"'
    const duplicate = bClearJson.replace(purpose, `${purpose},${purpose}`)
    const key = '"conversationCommand":'
    const shadowed = bClearJson.replace(`${key}{`, `${key}null,${key}{`)
    const variants: [string, boolean, (string | Buffer)[], string][] = [
      ['BLOB-before-TEXT', true, [blob, ID_B], bClearJson],
      ['TEXT-before-BLOB', true, [ID_B, blob], bClearJson],
      ['sole duplicate purpose', true, [ID_B], duplicate],
      ['sole shadowed duplicate conversationCommand', true, [ID_B], shadowed],
      ['unparseable broken JSON', false, [ID_B], '{"purpose":"inline-chat", broken']
    ]
    for (const [name, expectListed, keys, json] of variants) {
      await withInlineEnv([inlineRow(ID_A)], async (env, inlineDb) => {
        const insert = env.db.prepare('INSERT INTO agent_session_records VALUES(?, ?)')
        keys.forEach((key) => insert.run(key, json))
        const initialCount = env.countSql()
        const store = env.openStore()
        expect(store.isSessionUnreadable(ID_B), name).toBe(true)
        expect(store.selectWritableRecord(ID_B).kind, name).toBe('unreadable')
        if (expectListed) {
          expect(store.listClearedFrom(ID_A), name).toContain(ID_B)
        }
        const host = installHost(env, store)
        const swept = await runSweep(inlineDb, host)
        expect(swept.sweptSessionIds, name).toEqual([])
        expect(env.countSql(), name).toBe(initialCount)
        expect(store.getRecord(ID_A), name).not.toBeNull()
        const directForget = await store.forgetChat({
          chatId: ID_A,
          sessionIds: [ID_A],
          conversations: [],
          singleSessionOnly: true,
          purposePolicy: 'inline-chat-only'
        })
        expect(directForget, name).toBe(false)
        expect(env.countSql(), name).toBe(initialCount)
      })
    }
    await withInlineEnv([inlineRow(ID_A)], async (env, inlineDb) => {
      const store = env.openStore()
      const host = installHost(env, store)
      const swept = await runSweep(inlineDb, host)
      expect(swept.sweptSessionIds).toEqual([ID_A])
      expect(env.countSql()).toBe(0)
    })
  })

  it('P1-3: fences failed-create rollback inside the native lane against competing thread linkage and read-only schema bumps', async () => {
    const races = ['concurrent-link', 'competing-epoch', 'schema-readonly', 'clean-rollback']
    for (const scenario of races) {
      await withInlineEnv(inlineRows, async (env, inlineDb, path) => {
        let competingRelease: (() => void) | undefined
        const linkage = await reserveInlineChatSessionLinkage(ID_A)
        try {
          const store = env.openStore()
          let injected = false
          const host = installHost(env, store, async (id) => {
            if (injected || id !== ID_A) {
              return
            }
            injected = true
            if (scenario === 'concurrent-link') {
              await createRoot(inlineDb)
            } else if (scenario === 'competing-epoch') {
              competingRelease = markInlineChatSessionLinkageSync(ID_A).release
            } else if (scenario === 'schema-readonly') {
              execSqlFile(path, bumpFloor)
            }
          })
          await expect(runMissingAnchorRollback(inlineDb, host, linkage)).rejects.toThrow()
          if (scenario === 'clean-rollback') {
            expect(env.countSql(), scenario).toBe(1)
            expect(store.getRecord(ID_A), scenario).toBeNull()
          } else {
            expect(env.countSql(), scenario).toBe(2)
            expect(store.getRecord(ID_A), scenario).not.toBeNull()
            if (scenario === 'concurrent-link') {
              expect((await inlineDb.getThreadBySessionId(ID_A))?.sessionId).toBe(ID_A)
            }
          }
        } finally {
          competingRelease?.()
          linkage.release()
        }
      })
    }
  })

  it('P2-4: returns refused conflict and invalidates index when deleteThread sees a rebound thread after journal commit', async () => {
    await withInlineEnv(inlineRows, async (env, inlineDb, path) => {
      const store = env.openStore()
      const created = await createRoot(inlineDb)
      const host = installHost(env, store, undefined, () =>
        execSqlFile(path, (ext) => ext.prepare(rebind).run(ID_B, created.thread.id))
      )
      const invalidateIndex = vi.fn()
      const result = await deleteInlineChatThreadAcrossDbs(
        makeDeleteDeps(inlineDb, host, invalidateIndex),
        created.thread.id
      )
      expect(result).toEqual({ outcome: 'refused', reason: 'unavailable' })
      expect(invalidateIndex).toHaveBeenCalledTimes(1)
      expect((await inlineDb.getThreadById(created.thread.id))?.sessionId).toBe(ID_B)
      expect(store.getRecord(ID_B)).not.toBeNull()
    })
  })

  const cases = (prefix: string, modes: string[]) => modes.map((mode) => `${prefix}-${mode}`)
  const ages = ['fresh', 'old', 'updated', 'backdated', 'clean']
  const postedRaces = ['rebind', 'readonly', 'chmod', 'clean']
  it.each([
    ...cases('queued:rollback', ['link', 'readonly']),
    'queued:sweep-rebind',
    'queued:thread-rebind',
    ...cases('queued:sweep', ages),
    ...cases('posted:rollback', ['link', 'transient', 'clean']),
    ...cases('posted:sweep', [...postedRaces, 'close']),
    ...cases('posted:thread', [...postedRaces, 'host'])
  ])('rechecks inline admission at %s', async (scenario) => {
    const [stage, mode = ''] = scenario.split(':')
    const posted = stage === 'posted'
    const clean = mode.endsWith('clean')
    const sweep = mode.startsWith('sweep')
    const rollback = mode.startsWith('rollback')
    await withInlineEnv(inlineRows, async (env, inlineDb, inlineDbPath, open) => {
      const { root: dir, db: domain } = env
      const journal = await openTestAgentSessionDatabase(dir)
      const store = await openTestAgentSessionRecordStore(dir)
      const service = mode === 'thread-chmod' ? open() : null
      const gate = Promise.withResolvers<void>()
      const queued = Promise.withResolvers<void>()
      const holder = posted ? null : journal.serialize(ID_A, () => gate.promise)
      const send = Worker.prototype.postMessage
      const spy = vi.spyOn(Worker.prototype, 'postMessage')
      if (posted) {
        journal.conversions.onCopied(() => domain.exec('BEGIN IMMEDIATE'))
        spy.mockImplementation(function (this: Worker, ...args) {
          send.call(this, ...args)
          if (JSON.stringify(args[0])?.includes('"forget-chat"')) {
            queued.resolve()
          }
        })
      } else {
        const origForget = journal.forgetChat.bind(journal)
        journal.forgetChat = (id, work) => (queued.resolve(), origForget(id, work))
      }
      const host = installHost(env, store)
      const link1 = rollback ? await reserveInlineChatSessionLinkage(ID_A) : null
      let link2: ReturnType<typeof markInlineChatSessionLinkageSync> | null = null
      try {
        const created = rollback ? null : await createRoot(inlineDb, sweep ? ID_B : ID_A)
        if (service && created) {
          const active = await reserveInlineChatSessionLinkage(ID_A)
          const observer = observeInlineChatDeletion(ID_A, host)
          try {
            const guard = observer.guard(inlineDb, await inlineDb.verifyWritable())
            expect(Atomics.load(guard.admissionFence!, 0)).toBe(0)
            const refused = { outcome: 'refused', reason: 'unavailable' }
            expect(await service.deleteThread({ threadId: created.thread.id })).toEqual(refused)
            expect(await service.deleteAnchor({ anchorId: created.anchor.id })).toEqual(refused)
            expect(store.getRecord(ID_A)).not.toBeNull()
            expect(domain.prepare(tombstoneSql).get()?.c).toBe(0)
          } finally {
            observer.release()
            active.release()
          }
        }
        const op = rollback
          ? runMissingAnchorRollback(inlineDb, host, link1!).catch(() => 'threw')
          : sweep
            ? runSweep(inlineDb, host)
            : service
              ? service.deleteThread({ threadId: created!.thread.id })
              : deleteInlineChatThreadAcrossDbs(makeDeleteDeps(inlineDb, host), created!.thread.id)
        await Promise.race([
          queued.promise,
          op.then(() => {
            throw new Error('forget was not queued')
          })
        ])
        expect(domain.isTransaction).toBe(posted)
        if (mode === 'rollback-link') {
          if (!posted) {
            link2 = markInlineChatSessionLinkageSync(ID_A)
          }
          await createRoot(inlineDb)
        } else if (mode === 'rollback-transient') {
          markInlineChatSessionLinkageSync(ID_A).release()
        } else if (mode === 'thread-host') {
          setStructuredAgentSessionHost(null)
        } else if (mode === 'sweep-close') {
          await inlineDb.close()
        } else if (mode.endsWith('chmod')) {
          chmodSync(inlineDbPath, 0o444)
        } else if (mode === 'sweep-updated' || mode === 'sweep-backdated') {
          const sql =
            "UPDATE agent_session_records SET record_json=json_set(record_json,'$.updatedAt',?) WHERE session_id=?"
          domain.prepare(sql).run(mode === 'sweep-updated' ? 199999 : 29999, ID_A)
        } else if (mode === 'sweep-fresh' || mode === 'sweep-old') {
          const at = mode === 'sweep-fresh' ? 199999 : 5000
          const sql =
            "UPDATE agent_session_records SET record_json=json_set(record_json,'$.createdAt',?,'$.updatedAt',?) WHERE session_id=?"
          domain.prepare(sql).run(at, at, ID_A)
        } else if (!clean) {
          execSqlFile(inlineDbPath, (ext) =>
            mode.endsWith('readonly')
              ? bumpFloor(ext)
              : ext.prepare(rebind).run(mode === 'sweep-rebind' ? ID_A : ID_B, created!.thread.id)
          )
        }
        if (posted) {
          domain.exec('COMMIT')
        }
        gate.resolve()
        await holder
        const res = await op
        if (sweep) {
          expect(res).toMatchObject({ sweptSessionIds: clean ? [ID_A] : [] })
        } else if (!rollback && !clean) {
          expect(res).toEqual({ outcome: 'refused', reason: 'unavailable' })
        }
        const records = domain.prepare('SELECT COUNT(*) AS c FROM agent_session_records').get()?.c
        expect(records, mode).toBe(clean ? 1 : 2)
        expect(domain.prepare(tombstoneSql).get()?.c, mode).toBe(clean ? 1 : 0)
        if (clean) {
          expect(store.getRecord(ID_A), mode).toBeNull()
        } else {
          expect(store.getRecord(ID_A), mode).not.toBeNull()
        }
        if (mode.endsWith('chmod')) {
          await store.setSessionTabVisibility(ID_B, false)
          expect((await inlineDb.getThreadById(created!.thread.id))?.sessionId).toBe(
            sweep ? ID_B : ID_A
          )
        }
      } finally {
        if (mode.endsWith('chmod')) {
          chmodSync(inlineDbPath, 0o666)
        }
        gate.resolve()
        spy.mockRestore()
        link2?.release()
        link1?.release()
      }
    })
  })

  it('distinguishes competing linkage owners', async () => {
    for (const twoOwners of [true, false]) {
      await withInlineEnv([inlineRow(ID_A)], async (env, inlineDb) => {
        const ownerA = await reserveInlineChatSessionLinkage(ID_A)
        const ownerB = twoOwners ? await reserveInlineChatSessionLinkage(ID_A) : null
        try {
          const store = env.openStore()
          const host = installHost(env, store)
          await expect(runMissingAnchorRollback(inlineDb, host, ownerA)).rejects.toThrow()
          expect(env.countSql()).toBe(twoOwners ? 1 : 0)
        } finally {
          ownerB?.release()
          ownerA.release()
        }
      })
    }
  })

  it('Stage 2 R8 P1-2 & P1-3: protects BLOB thread IDs and invalid-UTF8 SQL-valid records', async () => {
    for (const variant of ['rollback', 'sweep'] as const) {
      await withInlineEnv([inlineRow(ID_A)], async (env, inlineDb, path) => {
        const { thread } = await createRoot(inlineDb, variant === 'rollback' ? ID_A : ID_B)
        const setBlob = () =>
          execSqlFile(path, (ext) => ext.prepare(rebind).run(Buffer.from(ID_A), thread.id))
        if (variant === 'rollback') {
          setBlob()
        }
        const host = installHost(env, env.openStore(), (id) =>
          variant === 'sweep' && id === ID_A ? setBlob() : undefined
        )
        if (variant === 'rollback') {
          await expect(runMissingAnchorRollback(inlineDb, host)).rejects.toThrow()
        } else {
          expect((await runSweep(inlineDb, host)).sweptSessionIds).toEqual([])
        }
        expect(env.countSql(), variant).toBe(1)
      })
    }

    await withInlineEnv([inlineRow(ID_A)], async (env, inlineDb) => {
      const store = env.openStore()
      execSqlFile(join(env.root, 'agent-session-domain.db'), (ext) =>
        ext
          .prepare(
            "INSERT INTO agent_session_records VALUES (?, CAST(X'7B2261223A22FF227D' AS TEXT))"
          )
          .run(ID_B)
      )
      const host = installHost(env, store)
      expect((await runSweep(inlineDb, host)).sweptSessionIds).toEqual([])
      expect(env.countSql()).toBe(2)
    })
  })
})
