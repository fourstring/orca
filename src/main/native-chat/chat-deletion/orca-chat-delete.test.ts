import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
import { runGuardedEffects } from '../../inline-chat/inline-chat-uncommitted-promoter.test-fixture'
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
import { migrateJournalDomainSchema } from '../agent-session-journal/database/journal-domain-migrations'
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
let workerBundleRoot = ''
let workerBundlePath = ''
const activeWorkerClients: InlineChatDbWorkerClient[] = []
const tempDirs: string[] = []

beforeAll(async () => {
  const built = await buildInlineChatDbWorkerBundle('orca-r7-chat-del-w-')
  workerBundleRoot = built.bundleRoot
  workerBundlePath = built.workerBundlePath
})

afterAll(() => {
  if (workerBundleRoot) {
    rmSync(workerBundleRoot, { recursive: true, force: true })
  }
})

afterEach(async () => {
  setStructuredAgentSessionHost(null)
  await rig?.dispose()
  rig = undefined
  for (const client of activeWorkerClients.splice(0)) {
    client.dispose()
    await client.retired().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    await closeTestAgentSessionDatabase(dir)
    rmSync(dir, { recursive: true, force: true })
  }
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
  const seen: AgentSessionStatusEvent[] = []
  host.subscribeStatus({ id: 'client', emit: (event) => seen.push(event) })
  // A client not shown this agent's sessions is not told their ids either.
  const otherAgent: AgentSessionStatusEvent[] = []
  host.subscribeStatus({
    id: 'other-agent',
    emit: (event) => otherAgent.push(event),
    readsAgent: (agent) => agent !== 'codex'
  })
  await host.setSessionTabVisibility(SESSION, true)
  const { journal } = await host.conversation(SESSION)
  const fence = store.getRecord(SESSION)!.lease.runtimeFence
  await appendUsageLimitedTurn(journal, { fence, resetsAt: NOW + 60 * 60_000 })
  host.collaboratorsForTests().clientDelivery.publishStatus(SESSION)
  await eventually(() => expect(fold(seen).get(SESSION)?.usageLimitContinue).toBeDefined())
  // A phone that kept the row and went offline before the delete.
  const offline: AgentSessionStatusEvent[] = []
  host.subscribeStatus({ id: 'phone', emit: (event) => offline.push(event) })()
  const kept = fold(offline)
  expect(kept.has(SESSION)).toBe(true)
  expect(await deleteOrcaChat(makeMinimalRuntime(), SESSION)).toEqual({ outcome: 'deleted' })

  expect(fold(seen).has(SESSION)).toBe(false)
  expect(otherAgent.some((event) => event.type === 'removed')).toBe(false)
  const later: AgentSessionStatusEvent[] = []
  host.subscribeStatus({ id: 'later', emit: (event) => later.push(event) })
  expect(fold(later).has(SESSION)).toBe(false)
  const laterOtherAgent: AgentSessionStatusEvent[] = []
  host.subscribeStatus({
    id: 'later-other-agent',
    emit: (event) => laterOtherAgent.push(event),
    readsAgent: (agent) => agent !== 'codex'
  })
  expect(laterOtherAgent.some((event) => event.type === 'removed')).toBe(false)
  const reconnected: AgentSessionStatusEvent[] = []
  host.subscribeStatus({ id: 'phone', emit: (event) => reconnected.push(event) })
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
const QUIET_LOG = { warn: () => {} }
const META_OK =
  "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
const TEST_LOC = {
  executionHostId: 'local' as const,
  workspaceKind: 'git-worktree' as const,
  workspaceId: 'repo::C:/Repo/X',
  wslDistro: null
}
type InlineDb = Awaited<ReturnType<InlineChatDbWorkerClient['openDatabase']>>

function makeRecordJson(sessionId: string, overrides: Partial<AgentSessionRecord> = {}): string {
  const base = { sessionId, createdAt: 30_000, updatedAt: 30_000, location: TEST_LOC }
  return JSON.stringify(
    encodeAgentSessionRecord(agentSessionRecordFixture({ ...base, ...overrides }))
  )
}

function makeClearJson(sessionId: string, replacementSessionId: string, operationId = 'op-clear') {
  return makeRecordJson(sessionId, {
    purpose: 'inline-chat',
    conversationCommand: {
      command: 'clear',
      phase: 'committed',
      state: 'completed',
      replacementSessionId,
      operationId,
      callerKey: 'test'
    }
  })
}

const inlineRow = (id: string): [string, string] => [
  id,
  makeRecordJson(id, { purpose: 'inline-chat' })
]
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
    getOrchestrationDb: () => {
      throw new Error('no orchestration db')
    }
  } as unknown as OrcaRuntimeService
}

function makeInlineThreadInput(sessionId: string) {
  return {
    sessionId,
    forkKind: 'root' as const,
    originWorkspaceId: 'repo::C:/Repo/X',
    originWorktreeIdentityKey: 'wt2:local:repo::C:/Repo/X',
    title: 'thread'
  }
}

const createRoot = (db: InlineDb, id = ID_A) => seedRootThread(db, 1, id)

function execSqlFile<T>(dbPath: string, fn: (db: SyncDatabase) => T): T {
  const ext = new SyncDatabase(dbPath)
  try {
    return fn(ext)
  } finally {
    ext.close()
  }
}

const makeDeleteDeps = (
  runtime: OrcaRuntimeService,
  db: InlineDb,
  host: StructuredAgentSessionHost,
  invalidateIndex = () => {}
) => ({
  db,
  deleteSession: (id: string, fence?: Parameters<typeof deleteOrcaChat>[2]) =>
    deleteOrcaChat(runtime, id, fence),
  getHost: () => host,
  requireHost: true as const,
  invalidateIndex,
  logger: QUIET_LOG
})

type Host = StructuredAgentSessionHost
const runSweep = (runtime: OrcaRuntimeService, inlineChatDb: InlineDb, host: Host) =>
  sweepOrphanedInlineChatSessions({
    inlineChatDb,
    getHost: () => host,
    deleteSession: (id, fence) => deleteOrcaChat(runtime, id, fence),
    now: () => 200_000,
    logger: QUIET_LOG
  })

const runMissingAnchorRollback = (
  r: OrcaRuntimeService,
  db: InlineDb,
  host: StructuredAgentSessionHost,
  owner?: Parameters<typeof persistInlineChatOrRollback>[5]
) =>
  persistInlineChatOrRollback(
    { db, deleteSession: (id, fence) => deleteOrcaChat(r, id, fence), logger: QUIET_LOG },
    ID_A,
    host,
    false,
    () => db.createThreadOnAnchor('missing-anchor', makeInlineThreadInput(ID_A), []),
    owner
  )

function installHost(args: {
  store: ReturnType<typeof openRawJournalDomainStore>['store']
  stateDirectory: string
  beforeSerialize?: (sessionId: string) => void | Promise<void>
  onRemoveStatus?: (items: readonly { sessionId: string; agent: string }[]) => void
}): StructuredAgentSessionHost {
  const { store, stateDirectory } = args
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real-store host adapter exercising deleteOrcaChat, rollback, and cleanup lanes.
  const host = {
    deps: { store, journalDatabase: { stateDirectory }, adapter: {} },
    hasSession: () => false,
    subscribeStatus: () => () => {},
    subscribeTurnCompletions: () => () => {},
    isSessionTabVisible: () => false,
    setSessionTabVisibility: async () => null,
    mutations: {
      removeStatus: (items: readonly { sessionId: string; agent: string }[]) =>
        args.onRemoveStatus?.(items)
    },
    serialize: async <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
      await args.beforeSerialize?.(sessionId)
      return work()
    }
  } as unknown as StructuredAgentSessionHost
  setStructuredAgentSessionHost(host)
  return host
}

async function withInlineEnv<T>(
  rows: readonly [string, string][],
  prefix: string,
  run: (ctx: {
    env: ReturnType<typeof openRawJournalDomainStore>
    inlineDb: InlineDb
    execInlineSql: (fn: (db: SyncDatabase) => void) => void
  }) => Promise<T>
): Promise<T> {
  const env = openRawJournalDomainStore(rows, prefix)
  const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
  activeWorkerClients.push(client)
  const inlineDbPath = join(env.root, 'inline-chats.db')
  const inlineDb = await client.openDatabase(inlineDbPath, { now: () => 10_000 })
  env.db.exec(META_OK)
  try {
    return await run({
      env,
      inlineDb,
      execInlineSql: (fn) => execSqlFile(inlineDbPath, fn)
    })
  } finally {
    await inlineDb.close()
    env.close()
  }
}

describe('Stage 2 R7 P1-1, P1-2, P1-3, P2-4 regressions', () => {
  it.each(['revoked', 'consumed', 'late', 'linkage'])(
    'fails closed on %s publication without losing concurrent linkage',
    async (stage) => {
      await withInlineEnv(inlineRows, 'orca-sealed-', async ({ env, inlineDb }) => {
        const { db } = env
        const observer = observeInlineChatDeletion(ID_A, null)
        const guard = observer.guard(inlineDb, await inlineDb.verifyWritable())
        const admission = guard.admissionFence!
        const { fence, release } = holdAgentSessionPublicationFence(['workspace'])
        const forget = {
          kind: 'forget-chat' as const,
          chatId: ID_A,
          sessionIds: [ID_A],
          conversations: [],
          singleSessionOnly: true,
          legacyTabIds: [],
          inlineChatGuard: guard
        }
        const show = {
          kind: 'tab-visibility' as const,
          visible: true,
          sessionId: ID_B,
          legacyTabIds: [],
          writerFence: fence
        }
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
    const runtime = makeMinimalRuntime()
    for (const mode of ['thread', 'anchor'] as const) {
      await withInlineEnv(inlineRows, `orca-r7-p1-1-${mode}-`, async ({ env, inlineDb }) => {
        const store = env.openStore()
        const created = await createRoot(inlineDb)
        let flipped = false
        const host = installHost({
          store,
          stateDirectory: env.root,
          beforeSerialize: (id) => {
            if (!flipped && id === ID_A) {
              flipped = true
              env.db.prepare(changeRecord).run(makeRecordJson(ID_A, { purpose: undefined }), ID_A)
            }
          }
        })
        const deps = makeDeleteDeps(runtime, inlineDb, host)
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
        installHost({
          store,
          stateDirectory: goneEnv.root,
          beforeSerialize: (id) => {
            if (flipped && id === ID_A) {
              goneEnv.db.prepare(changeRecord).run(flippedJson, ID_A)
            }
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
    const runtime = makeMinimalRuntime()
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
      await withInlineEnv([inlineRow(ID_A)], 'orca-r7-p1-2-', async ({ env, inlineDb }) => {
        const insert = env.db.prepare('INSERT INTO agent_session_records VALUES(?, ?)')
        keys.forEach((key) => insert.run(key, json))
        const initialCount = env.countSql()
        const store = env.openStore()
        expect(store.isSessionUnreadable(ID_B), name).toBe(true)
        expect(store.selectWritableRecord(ID_B).kind, name).toBe('unreadable')
        if (expectListed) {
          expect(store.listClearedFrom(ID_A), name).toContain(ID_B)
        }
        const host = installHost({ store, stateDirectory: env.root })
        const swept = await runSweep(runtime, inlineDb, host)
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
    await withInlineEnv([inlineRow(ID_A)], 'orca-r7-p1-2-clean-', async ({ env, inlineDb }) => {
      const store = env.openStore()
      const host = installHost({ store, stateDirectory: env.root })
      const swept = await runSweep(runtime, inlineDb, host)
      expect(swept.sweptSessionIds).toEqual([ID_A])
      expect(env.countSql()).toBe(0)
    })
  })

  it('P1-3: fences failed-create rollback inside the native lane against competing thread linkage and read-only schema bumps', async () => {
    const runtime = makeMinimalRuntime()
    const races = ['concurrent-link', 'competing-epoch', 'schema-readonly', 'clean-rollback']
    for (const scenario of races) {
      await withInlineEnv(
        inlineRows,
        `orca-r7-p1-3-${scenario}-`,
        async ({ env, inlineDb, execInlineSql }) => {
          let competingRelease: (() => void) | undefined
          const linkage = await reserveInlineChatSessionLinkage(ID_A)
          try {
            const store = env.openStore()
            let injected = false
            const host = installHost({
              store,
              stateDirectory: env.root,
              beforeSerialize: async (id) => {
                if (injected || id !== ID_A) {
                  return
                }
                injected = true
                if (scenario === 'concurrent-link') {
                  await createRoot(inlineDb)
                } else if (scenario === 'competing-epoch') {
                  competingRelease = markInlineChatSessionLinkageSync(ID_A).release
                } else if (scenario === 'schema-readonly') {
                  execInlineSql(bumpFloor)
                }
              }
            })
            await expect(
              runMissingAnchorRollback(runtime, inlineDb, host, linkage)
            ).rejects.toThrow()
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
        }
      )
    }
  })

  it('P2-4: returns refused conflict and invalidates index when deleteThread sees a rebound thread after journal commit', async () => {
    const runtime = makeMinimalRuntime()
    await withInlineEnv(inlineRows, 'orca-r7-p2-4-', async ({ env, inlineDb, execInlineSql }) => {
      const store = env.openStore()
      const created = await createRoot(inlineDb)
      const host = installHost({
        store,
        stateDirectory: env.root,
        onRemoveStatus: () =>
          execInlineSql((ext) => ext.prepare(rebind).run(ID_B, created.thread.id))
      })
      const invalidateIndex = vi.fn()
      const result = await deleteInlineChatThreadAcrossDbs(
        makeDeleteDeps(runtime, inlineDb, host, invalidateIndex),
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
    const runtime = makeMinimalRuntime()
    const [stage, mode = ''] = scenario.split(':')
    const posted = stage === 'posted'
    const clean = mode.endsWith('clean')
    const sweep = mode.startsWith('sweep')
    const rollback = mode.startsWith('rollback')
    const dir = mkdtempSync(join(tmpdir(), `orca-r8-p1-1-${mode}-`))
    tempDirs.push(dir)
    const domainPath = journalDomainDatabasePath(dir)
    execSqlFile(domainPath, (seed) => {
      migrateJournalDomainSchema(seed)
      seed.exec(META_OK)
      const ins = seed.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
      inlineRows.forEach((row) => ins.run(...row))
    })
    const journal = await openTestAgentSessionDatabase(dir)
    const store = await openTestAgentSessionRecordStore(dir)
    const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    activeWorkerClients.push(client)
    const inlineDbPath = join(dir, 'inline-chats.db')
    const inlineDb = await client.openDatabase(inlineDbPath, { now: () => 10_000 })
    const service =
      mode === 'thread-chmod'
        ? new InlineChatService({
            runtime,
            dbPath: inlineDbPath,
            dbWorkerClient: client,
            now: () => 30_000,
            logger: QUIET_LOG
          })
        : null
    const gate = Promise.withResolvers<void>()
    const queued = Promise.withResolvers<void>()
    const domain = new SyncDatabase(domainPath)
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
    const host = installHost({ store, stateDirectory: dir })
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
        ? runMissingAnchorRollback(runtime, inlineDb, host, link1!).catch(() => 'threw')
        : sweep
          ? runSweep(runtime, inlineDb, host)
          : service
            ? service.deleteThread({ threadId: created!.thread.id })
            : deleteInlineChatThreadAcrossDbs(
                makeDeleteDeps(runtime, inlineDb, host),
                created!.thread.id
              )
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
      domain.close()
      link2?.release()
      link1?.release()
      await service?.dispose()
      await inlineDb.close()
    }
  })

  it('distinguishes competing linkage owners', async () => {
    const runtime = makeMinimalRuntime()
    for (const twoOwners of [true, false]) {
      await withInlineEnv(
        [inlineRow(ID_A)],
        `orca-r8-p1-1-owners-${twoOwners ? '2' : '1'}-`,
        async ({ env, inlineDb }) => {
          const ownerA = await reserveInlineChatSessionLinkage(ID_A)
          const ownerB = twoOwners ? await reserveInlineChatSessionLinkage(ID_A) : null
          try {
            const store = env.openStore()
            const host = installHost({ store, stateDirectory: env.root })
            await expect(
              runMissingAnchorRollback(runtime, inlineDb, host, ownerA)
            ).rejects.toThrow()
            expect(env.countSql()).toBe(twoOwners ? 1 : 0)
          } finally {
            ownerB?.release()
            ownerA.release()
          }
        }
      )
    }
  })

  it('Stage 2 R8 P1-2 & P1-3: protects BLOB thread IDs and invalid-UTF8 SQL-valid records', async () => {
    const runtime = makeMinimalRuntime()
    for (const variant of ['rollback', 'sweep'] as const) {
      await withInlineEnv(
        [inlineRow(ID_A)],
        `orca-r8-p1-2-${variant}-`,
        async ({ env, inlineDb, execInlineSql }) => {
          const { thread } = await createRoot(inlineDb, variant === 'rollback' ? ID_A : ID_B)
          const setBlob = () =>
            execInlineSql((ext) => ext.prepare(rebind).run(Buffer.from(ID_A), thread.id))
          if (variant === 'rollback') {
            setBlob()
          }
          const host = installHost({
            store: env.openStore(),
            stateDirectory: env.root,
            beforeSerialize: (id) => (variant === 'sweep' && id === ID_A ? setBlob() : undefined)
          })
          if (variant === 'rollback') {
            await expect(runMissingAnchorRollback(runtime, inlineDb, host)).rejects.toThrow()
          } else {
            expect((await runSweep(runtime, inlineDb, host)).sweptSessionIds).toEqual([])
          }
          expect(env.countSql(), variant).toBe(1)
        }
      )
    }

    await withInlineEnv([inlineRow(ID_A)], 'orca-r8-p1-3-', async ({ env, inlineDb }) => {
      const store = env.openStore()
      execSqlFile(join(env.root, 'agent-session-domain.db'), (ext) =>
        ext
          .prepare(
            "INSERT INTO agent_session_records VALUES (?, CAST(X'7B2261223A22FF227D' AS TEXT))"
          )
          .run(ID_B)
      )
      const host = installHost({ store, stateDirectory: env.root })
      expect((await runSweep(runtime, inlineDb, host)).sweptSessionIds).toEqual([])
      expect(env.countSql()).toBe(2)
    })
  })
})
