import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import {
  deleteInlineChatAnchorAcrossDbs,
  deleteInlineChatThreadAcrossDbs
} from '../../inline-chat/inline-chat-session-deletion'
import {
  markInlineChatSessionLinkageSync,
  persistInlineChatOrRollback,
  reserveInlineChatSessionLinkage
} from '../../inline-chat/inline-chat-session-rollback'
import { AgentSessionRecordStore } from '../../runtime/agent-session/records/agent-session-record-store'
import {
  closeTestAgentSessionDatabase,
  openRawJournalDomainStore,
  openTestAgentSessionDatabase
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
  const runtime = makeMinimalRuntime()

  expect(await deleteOrcaChat(runtime, SESSION)).toEqual({ outcome: 'deleted' })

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

  const runtime = makeMinimalRuntime()

  expect(await deleteOrcaChat(runtime, SESSION)).toEqual({ outcome: 'deleted' })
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
  return JSON.stringify(
    encodeAgentSessionRecord(
      agentSessionRecordFixture({
        sessionId,
        createdAt: 30_000,
        updatedAt: 30_000,
        location: TEST_LOC,
        ...overrides
      })
    )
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

function makeInlineAnchorInput(filePath = 'src/a.ts') {
  return {
    repoCommonDirKey: 'folder:C:/Repo/X',
    remoteKeys: [] satisfies string[],
    anchorKind: 'folder' as const,
    anchorFilePath: filePath,
    startLine: 1,
    startCol: 1,
    endLine: 1,
    endCol: 5,
    selectedRawText: 'const',
    selectedLinesSha256: 'hash-a'
  }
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

const runSweep = (
  r: OrcaRuntimeService,
  inlineChatDb: InlineDb,
  host: StructuredAgentSessionHost
) =>
  sweepOrphanedInlineChatSessions({
    inlineChatDb,
    getHost: () => host,
    deleteSession: (id, fence) => deleteOrcaChat(r, id, fence),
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

function makeAdapterHost(args: {
  store: ReturnType<typeof openRawJournalDomainStore>['store']
  stateDirectory: string
  beforeSerialize?: (sessionId: string) => void | Promise<void>
  onRemoveStatus?: (items: readonly { sessionId: string; agent: string }[]) => void
}): StructuredAgentSessionHost {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real-store host adapter exercising deleteOrcaChat, rollback, and cleanup lanes.
  return {
    deps: {
      store: args.store,
      journalDatabase: { stateDirectory: args.stateDirectory },
      adapter: {}
    },
    hasSession: () => false,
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
  it('P1-1: verifies purpose policy inside the journal forget transaction in both inline and deleted-workspace directions while preserving ordinary delete', async () => {
    const runtime = makeMinimalRuntime()
    for (const mode of ['thread', 'anchor'] as const) {
      await withInlineEnv(
        [
          [ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })],
          [ID_B, makeRecordJson(ID_B, { purpose: 'inline-chat' })]
        ],
        `orca-r7-p1-1-${mode}-`,
        async ({ env, inlineDb }) => {
          const store = env.openStore()
          const created = await inlineDb.createAnchorAndThread(
            makeInlineAnchorInput(),
            makeInlineThreadInput(ID_A)
          )
          let flipped = false
          const host = makeAdapterHost({
            store,
            stateDirectory: env.root,
            beforeSerialize: (id) => {
              if (!flipped && id === ID_A) {
                flipped = true
                env.db
                  .prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?')
                  .run(makeRecordJson(ID_A, { purpose: undefined }), ID_A)
              }
            }
          })
          setStructuredAgentSessionHost(host)
          const deps = makeDeleteDeps(runtime, inlineDb, host)
          const outcome =
            mode === 'thread'
              ? await deleteInlineChatThreadAcrossDbs(deps, created.thread.id)
              : await deleteInlineChatAnchorAcrossDbs(deps, created.anchor.id)
          expect(outcome.outcome).toBe('refused')
          expect(env.countSql()).toBe(2)
          expect(await inlineDb.getThreadById(created.thread.id)).not.toBeNull()
          expect(
            env.db
              .prepare(
                "SELECT COUNT(*) AS c FROM agent_session_store_meta WHERE key LIKE 'chat.deleted:%'"
              )
              .get()?.c
          ).toBe(0)
          expect(await deleteOrcaChat(runtime, ID_A)).toEqual({ outcome: 'deleted' })
          expect(env.countSql()).toBe(1)
        }
      )
    }

    // Direction 2 (P2-3): deleted-workspace native chat forget refuses when A flips to inline-chat, and deletes unchanged ordinary control with failed === 0.
    for (const flipped of [true, false]) {
      const goneEnv = openRawJournalDomainStore(
        [[ID_A, makeRecordJson(ID_A, { createdAt: 1_000, updatedAt: 1_000 })]],
        `orca-r7-p1-1-rev-${flipped ? 'flip' : 'ctrl'}-`
      )
      try {
        goneEnv.db.exec(META_OK)
        const store = goneEnv.openStore()
        const flippedJson = makeRecordJson(ID_A, {
          createdAt: 1_000,
          updatedAt: 1_000,
          purpose: 'inline-chat'
        })
        const host = makeAdapterHost({
          store,
          stateDirectory: goneEnv.root,
          beforeSerialize: (id) => {
            if (flipped && id === ID_A) {
              goneEnv.db
                .prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?')
                .run(flippedJson, ID_A)
            }
          }
        })
        setStructuredAgentSessionHost(host)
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
    const variants: [string, boolean, (db: SyncDatabase) => void][] = [
      [
        'BLOB-before-TEXT',
        true,
        (db) => {
          const ins = db.prepare('INSERT INTO agent_session_records VALUES(?, ?)')
          ins.run(Buffer.from(ID_B, 'utf8'), bClearJson)
          ins.run(ID_B, bClearJson)
        }
      ],
      [
        'TEXT-before-BLOB',
        true,
        (db) => {
          const ins = db.prepare('INSERT INTO agent_session_records VALUES(?, ?)')
          ins.run(ID_B, bClearJson)
          ins.run(Buffer.from(ID_B, 'utf8'), bClearJson)
        }
      ],
      [
        'sole duplicate purpose',
        true,
        (db) =>
          void db
            .prepare('INSERT INTO agent_session_records VALUES(?, ?)')
            .run(
              ID_B,
              bClearJson.replace(
                '"purpose":"inline-chat"',
                '"purpose":"inline-chat","purpose":"inline-chat"'
              )
            )
      ],
      [
        'sole shadowed duplicate conversationCommand',
        true,
        (db) =>
          void db
            .prepare('INSERT INTO agent_session_records VALUES(?, ?)')
            .run(
              ID_B,
              bClearJson.replace(
                '"conversationCommand":{',
                '"conversationCommand":null,"conversationCommand":{'
              )
            )
      ],
      [
        'unparseable broken JSON',
        false,
        (db) =>
          void db
            .prepare('INSERT INTO agent_session_records VALUES(?, ?)')
            .run(ID_B, '{"purpose":"inline-chat", broken')
      ]
    ]
    for (const [name, expectListed, seedB] of variants) {
      await withInlineEnv(
        [[ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })]],
        'orca-r7-p1-2-',
        async ({ env, inlineDb }) => {
          seedB(env.db)
          const initialCount = env.countSql()
          const store = env.openStore()
          expect(store.isSessionUnreadable(ID_B), name).toBe(true)
          expect(store.selectWritableRecord(ID_B).kind, name).toBe('unreadable')
          if (expectListed) {
            expect(store.listClearedFrom(ID_A), name).toContain(ID_B)
          }
          const host = makeAdapterHost({ store, stateDirectory: env.root })
          setStructuredAgentSessionHost(host)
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
        }
      )
    }
    await withInlineEnv(
      [[ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })]],
      'orca-r7-p1-2-clean-',
      async ({ env, inlineDb }) => {
        const store = env.openStore()
        const host = makeAdapterHost({ store, stateDirectory: env.root })
        setStructuredAgentSessionHost(host)
        const swept = await runSweep(runtime, inlineDb, host)
        expect(swept.sweptSessionIds).toEqual([ID_A])
        expect(env.countSql()).toBe(0)
      }
    )
  })

  it('P1-3: fences failed-create rollback inside the native lane against competing thread linkage and read-only schema bumps', async () => {
    const runtime = makeMinimalRuntime()
    for (const scenario of [
      'concurrent-link',
      'competing-epoch',
      'schema-readonly',
      'clean-rollback'
    ] as const) {
      await withInlineEnv(
        [
          [ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })],
          [ID_B, makeRecordJson(ID_B, { purpose: 'inline-chat' })]
        ],
        `orca-r7-p1-3-${scenario}-`,
        async ({ env, inlineDb, execInlineSql }) => {
          let competingRelease: (() => void) | undefined
          const linkage = await reserveInlineChatSessionLinkage(ID_A)
          try {
            const store = env.openStore()
            let injected = false
            const host = makeAdapterHost({
              store,
              stateDirectory: env.root,
              beforeSerialize: async (id) => {
                if (injected || id !== ID_A) {
                  return
                }
                injected = true
                if (scenario === 'concurrent-link') {
                  await inlineDb.createAnchorAndThread(
                    makeInlineAnchorInput(),
                    makeInlineThreadInput(ID_A)
                  )
                } else if (scenario === 'competing-epoch') {
                  competingRelease = markInlineChatSessionLinkageSync(ID_A).release
                } else if (scenario === 'schema-readonly') {
                  execInlineSql((ext) => {
                    ext.pragma('user_version = 100')
                    ext
                      .prepare("INSERT OR REPLACE INTO schema_meta VALUES ('write_floor', '100')")
                      .run()
                  })
                }
              }
            })
            setStructuredAgentSessionHost(host)
            await expect(runMissingAnchorRollback(runtime, inlineDb, host)).rejects.toThrow()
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
    await withInlineEnv(
      [
        [ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })],
        [ID_B, makeRecordJson(ID_B, { purpose: 'inline-chat' })]
      ],
      'orca-r7-p2-4-',
      async ({ env, inlineDb, execInlineSql }) => {
        const store = env.openStore()
        const created = await inlineDb.createAnchorAndThread(
          makeInlineAnchorInput(),
          makeInlineThreadInput(ID_A)
        )
        const host = makeAdapterHost({
          store,
          stateDirectory: env.root,
          onRemoveStatus: () =>
            execInlineSql((ext) => {
              ext
                .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
                .run(ID_B, created.thread.id)
            })
        })
        setStructuredAgentSessionHost(host)
        const invalidateIndex = vi.fn()
        const result = await deleteInlineChatThreadAcrossDbs(
          makeDeleteDeps(runtime, inlineDb, host, invalidateIndex),
          created.thread.id
        )
        expect(result).toEqual({ outcome: 'refused', reason: 'unavailable' })
        expect(invalidateIndex).toHaveBeenCalledTimes(1)
        expect((await inlineDb.getThreadById(created.thread.id))?.sessionId).toBe(ID_B)
        expect(store.getRecord(ID_B)).not.toBeNull()
      }
    )
  })

  it('Stage 2 R8 P1-1: rechecks inline admission after journal.serialize gate and distinguishes competing linkage owners', async () => {
    const runtime = makeMinimalRuntime()
    const deferred = () => {
      let resolve = () => {}
      const promise = new Promise<void>((r) => (resolve = r))
      return { promise, resolve }
    }
    for (const mode of [
      'rollback-link',
      'rollback-readonly',
      'sweep-rebind',
      'thread-rebind'
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), `orca-r8-p1-1-${mode}-`))
      tempDirs.push(dir)
      const domainPath = journalDomainDatabasePath(dir)
      execSqlFile(domainPath, (seed) => {
        migrateJournalDomainSchema(seed)
        seed.exec(META_OK)
        const ins = seed.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
        ins.run(ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' }))
        ins.run(ID_B, makeRecordJson(ID_B, { purpose: 'inline-chat' }))
      })
      const journal = await openTestAgentSessionDatabase(dir)
      const store = AgentSessionRecordStore.open({
        journalDatabase: journal,
        records: await journal.installRecords(),
        hostId: 'local',
        legacySessionTabIds: []
      })
      const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
      activeWorkerClients.push(client)
      const inlineDbPath = join(dir, 'inline-chats.db')
      const inlineDb = await client.openDatabase(inlineDbPath, { now: () => 10_000 })
      const gate = deferred()
      const queued = deferred()
      const origForget = journal.forgetChat.bind(journal)
      journal.forgetChat = (id, work) => (queued.resolve(), origForget(id, work))
      const holder = journal.serialize(ID_A, () => gate.promise)
      const host = makeAdapterHost({ store, stateDirectory: dir })
      setStructuredAgentSessionHost(host)
      const link1 = mode.startsWith('rollback') ? await reserveInlineChatSessionLinkage(ID_A) : null
      let link2: ReturnType<typeof markInlineChatSessionLinkageSync> | null = null
      try {
        const created =
          mode === 'sweep-rebind' || mode === 'thread-rebind'
            ? await inlineDb.createAnchorAndThread(
                makeInlineAnchorInput(),
                makeInlineThreadInput(mode === 'sweep-rebind' ? ID_B : ID_A)
              )
            : null
        const op = mode.startsWith('rollback')
          ? runMissingAnchorRollback(runtime, inlineDb, host, link1!).catch(() => 'threw')
          : mode === 'sweep-rebind'
            ? runSweep(runtime, inlineDb, host)
            : deleteInlineChatThreadAcrossDbs(
                makeDeleteDeps(runtime, inlineDb, host),
                created!.thread.id
              )
        await queued.promise
        if (mode === 'rollback-link') {
          link2 = markInlineChatSessionLinkageSync(ID_A)
          await inlineDb.createAnchorAndThread(makeInlineAnchorInput(), makeInlineThreadInput(ID_A))
        } else {
          execSqlFile(inlineDbPath, (ext) =>
            mode === 'rollback-readonly'
              ? (ext.pragma('user_version = 100'),
                ext
                  .prepare("INSERT OR REPLACE INTO schema_meta VALUES ('write_floor', '100')")
                  .run())
              : ext
                  .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
                  .run(mode === 'sweep-rebind' ? ID_A : ID_B, created!.thread.id)
          )
        }
        gate.resolve()
        await holder
        const res = await op
        if (mode === 'sweep-rebind') {
          expect(res).toMatchObject({ sweptSessionIds: [] })
        } else if (mode === 'thread-rebind') {
          expect(res).toEqual({ outcome: 'refused', reason: 'unavailable' })
        }
        const [records, tombstones] = execSqlFile(domainPath, (db) => [
          Number(db.prepare('SELECT COUNT(*) AS c FROM agent_session_records').get()?.c),
          Number(
            db
              .prepare(
                "SELECT COUNT(*) AS c FROM agent_session_store_meta WHERE key LIKE 'chat.deleted:%'"
              )
              .get()?.c
          )
        ])
        expect(records, mode).toBe(2)
        expect(tombstones, mode).toBe(0)
        expect(store.getRecord(ID_A), mode).not.toBeNull()
      } finally {
        gate.resolve()
        link2?.release()
        link1?.release()
        await inlineDb.close()
      }
    }

    for (const twoOwners of [true, false]) {
      await withInlineEnv(
        [[ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })]],
        `orca-r8-p1-1-owners-${twoOwners ? '2' : '1'}-`,
        async ({ env, inlineDb }) => {
          const ownerA = await reserveInlineChatSessionLinkage(ID_A)
          const ownerB = twoOwners ? await reserveInlineChatSessionLinkage(ID_A) : null
          try {
            const store = env.openStore()
            const host = makeAdapterHost({ store, stateDirectory: env.root })
            setStructuredAgentSessionHost(host)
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
        [[ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })]],
        `orca-r8-p1-2-${variant}-`,
        async ({ env, inlineDb, execInlineSql }) => {
          const { thread } = await inlineDb.createAnchorAndThread(
            makeInlineAnchorInput(),
            makeInlineThreadInput(variant === 'rollback' ? ID_A : ID_B)
          )
          const setBlob = () =>
            execInlineSql((ext) =>
              ext
                .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
                .run(Buffer.from(ID_A, 'utf8'), thread.id)
            )
          if (variant === 'rollback') {
            setBlob()
          }
          const host = makeAdapterHost({
            store: env.openStore(),
            stateDirectory: env.root,
            beforeSerialize: (id) => (variant === 'sweep' && id === ID_A ? setBlob() : undefined)
          })
          setStructuredAgentSessionHost(host)
          if (variant === 'rollback') {
            await expect(runMissingAnchorRollback(runtime, inlineDb, host)).rejects.toThrow()
          } else {
            expect((await runSweep(runtime, inlineDb, host)).sweptSessionIds).toEqual([])
          }
          expect(env.countSql(), variant).toBe(1)
        }
      )
    }

    await withInlineEnv(
      [[ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })]],
      'orca-r8-p1-3-',
      async ({ env, inlineDb }) => {
        const store = env.openStore()
        execSqlFile(join(env.root, 'agent-session-domain.db'), (ext) =>
          ext
            .prepare(
              "INSERT INTO agent_session_records VALUES (?, CAST(X'7B2261223A22FF227D' AS TEXT))"
            )
            .run(ID_B)
        )
        const host = makeAdapterHost({ store, stateDirectory: env.root })
        setStructuredAgentSessionHost(host)
        expect((await runSweep(runtime, inlineDb, host)).sweptSessionIds).toEqual([])
        expect(env.countSql()).toBe(2)
      }
    )
  })
})
