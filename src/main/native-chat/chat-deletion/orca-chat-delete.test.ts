import { rmSync } from 'node:fs'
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
import { openRawJournalDomainStore } from '../../runtime/agent-session/records/agent-session-record-store-test-harness'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import SyncDatabase from '../../sqlite/sync-database'
import {
  forgetHostNativeChats,
  listHostNativeChats
} from '../../workspaces/cleanup/chat-history/deleted-workspace-native-chats'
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
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat reads only these runtime members; its orchestration-db steps catch this throw.
  const runtime = {
    ensureStructuredAgentSessionHost: async () => {},
    bots: { list: () => [] },
    getOrchestrationDb: () => {
      throw new Error('no orchestration db in this test')
    }
  } as unknown as OrcaRuntimeService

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

  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat reads only these runtime members; its orchestration-db steps catch this throw.
  const runtime = {
    ensureStructuredAgentSessionHost: async () => {},
    bots: { list: () => [] },
    getOrchestrationDb: () => {
      throw new Error('no orchestration db in this test')
    }
  } as unknown as OrcaRuntimeService

  expect(await deleteOrcaChat(runtime, SESSION)).toEqual({ outcome: 'deleted' })
  expect(waitingAtClose).toBe(0)
  expect(dispatch).toHaveBeenCalledTimes(1)
})

const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'
const QUIET_LOG = { warn: () => {} }
const TEST_LOC = {
  executionHostId: 'local' as const,
  workspaceKind: 'git-worktree' as const,
  workspaceId: 'repo::C:/Repo/X',
  wslDistro: null
}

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
  const remoteKeys: string[] = []
  return {
    repoCommonDirKey: 'folder:C:/Repo/X',
    remoteKeys,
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
      removeStatus: (items: readonly { sessionId: string; agent: string }[]) => {
        args.onRemoveStatus?.(items)
      }
    },
    serialize: async <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
      await args.beforeSerialize?.(sessionId)
      return work()
    }
  } as unknown as StructuredAgentSessionHost
}

describe('Stage 2 R7 P1-1, P1-2, P1-3, P2-4 regressions', () => {
  it('P1-1: verifies purpose policy inside the journal forget transaction in both inline and deleted-workspace directions while preserving ordinary delete', async () => {
    const runtime = makeMinimalRuntime()
    // Direction 1: inline deleteThread and deleteAnchor refuse when A flips to ordinary in SQL on lane entry.
    for (const mode of ['thread', 'anchor'] as const) {
      const env = openRawJournalDomainStore(
        [
          [ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })],
          [ID_B, makeRecordJson(ID_B, { purpose: 'inline-chat' })]
        ],
        `orca-r7-p1-1-${mode}-`
      )
      const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
      activeWorkerClients.push(client)
      const inlineDb = await client.openDatabase(join(env.root, 'inline-chats.db'), {
        now: () => 10_000
      })
      try {
        env.db.exec(
          "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
        )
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
        const deps = {
          db: inlineDb,
          deleteSession: (id: string, fence?: Parameters<typeof deleteOrcaChat>[2]) =>
            deleteOrcaChat(runtime, id, fence),
          getHost: () => host,
          requireHost: true,
          invalidateIndex: () => {},
          logger: QUIET_LOG
        }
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

        // Control: ordinary user deleteOrcaChat (no purposePolicy) still deletes the ordinary record.
        const ordinaryDelete = await deleteOrcaChat(runtime, ID_A)
        expect(ordinaryDelete).toEqual({ outcome: 'deleted' })
        expect(env.countSql()).toBe(1)
      } finally {
        await inlineDb.close()
        env.close()
      }
    }

    // Direction 2: deleted-workspace native chat forget refuses when A flips to inline-chat in SQL on lane entry.
    const goneEnv = openRawJournalDomainStore(
      [[ID_A, makeRecordJson(ID_A, { createdAt: 1_000, updatedAt: 1_000 })]],
      'orca-r7-p1-1-rev-'
    )
    try {
      goneEnv.db.exec(
        "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      )
      const store = goneEnv.openStore()
      const host = makeAdapterHost({
        store,
        stateDirectory: goneEnv.root,
        beforeSerialize: (id) => {
          if (id === ID_A) {
            goneEnv.db
              .prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?')
              .run(
                makeRecordJson(ID_A, {
                  createdAt: 1_000,
                  updatedAt: 1_000,
                  purpose: 'inline-chat'
                }),
                ID_A
              )
          }
        }
      })
      setStructuredAgentSessionHost(host)
      const chats = listHostNativeChats()
      expect(chats.map((chat) => chat.sessionId)).toEqual([ID_A])
      const sweep = await forgetHostNativeChats(chats, async () => true)
      expect(sweep.deleted).toBe(0)
      expect(goneEnv.countSql()).toBe(1)
    } finally {
      goneEnv.close()
    }
  })

  it('P1-2: preserves conservative /clear lineage regardless of BLOB/TEXT order, duplicate keys, or unparseable rows and revalidates on writer', async () => {
    const runtime = makeMinimalRuntime()
    const clearCmd = {
      command: 'clear' as const,
      phase: 'committed' as const,
      state: 'completed' as const,
      replacementSessionId: ID_A,
      operationId: 'op-clear',
      callerKey: 'test'
    }
    const bClearJson = makeRecordJson(ID_B, {
      purpose: 'inline-chat',
      conversationCommand: clearCmd
    })
    const dupPurposeJson = bClearJson.replace(
      '"purpose":"inline-chat"',
      '"purpose":"inline-chat","purpose":"inline-chat"'
    )
    const dupCmdJson = bClearJson.replace(
      '"conversationCommand":{',
      '"conversationCommand":null,"conversationCommand":{'
    )
    const variants: {
      name: string
      expectListed: boolean
      seedB: (db: SyncDatabase) => void
    }[] = [
      {
        name: 'BLOB-before-TEXT',
        expectListed: true,
        seedB: (db) => {
          const ins = db.prepare('INSERT INTO agent_session_records VALUES(?, ?)')
          ins.run(Buffer.from(ID_B, 'utf8'), bClearJson)
          ins.run(ID_B, bClearJson)
        }
      },
      {
        name: 'TEXT-before-BLOB',
        expectListed: true,
        seedB: (db) => {
          const ins = db.prepare('INSERT INTO agent_session_records VALUES(?, ?)')
          ins.run(ID_B, bClearJson)
          ins.run(Buffer.from(ID_B, 'utf8'), bClearJson)
        }
      },
      {
        name: 'sole duplicate purpose',
        expectListed: true,
        seedB: (db) => {
          db.prepare('INSERT INTO agent_session_records VALUES(?, ?)').run(ID_B, dupPurposeJson)
        }
      },
      {
        name: 'sole shadowed duplicate conversationCommand',
        expectListed: true,
        seedB: (db) => {
          db.prepare('INSERT INTO agent_session_records VALUES(?, ?)').run(ID_B, dupCmdJson)
        }
      },
      {
        name: 'unparseable broken JSON',
        expectListed: false,
        seedB: (db) => {
          db.prepare('INSERT INTO agent_session_records VALUES(?, ?)').run(
            ID_B,
            '{"purpose":"inline-chat", broken'
          )
        }
      }
    ]

    for (const variant of variants) {
      const env = openRawJournalDomainStore(
        [[ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })]],
        'orca-r7-p1-2-'
      )
      const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
      activeWorkerClients.push(client)
      const inlineDb = await client.openDatabase(join(env.root, 'inline-chats.db'), {
        now: () => 10_000
      })
      try {
        env.db.exec(
          "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
        )
        variant.seedB(env.db)
        const initialCount = env.countSql()
        const store = env.openStore()
        expect(store.isSessionUnreadable(ID_B), variant.name).toBe(true)
        expect(store.selectWritableRecord(ID_B).kind, variant.name).toBe('unreadable')
        if (variant.expectListed) {
          expect(store.listClearedFrom(ID_A), variant.name).toContain(ID_B)
        }
        const host = makeAdapterHost({ store, stateDirectory: env.root })
        setStructuredAgentSessionHost(host)

        const swept = await sweepOrphanedInlineChatSessions({
          inlineChatDb: inlineDb,
          getHost: () => host,
          deleteSession: (id, fence) => deleteOrcaChat(runtime, id, fence),
          now: () => 200_000,
          logger: QUIET_LOG
        })
        expect(swept.sweptSessionIds, variant.name).toEqual([])
        expect(env.countSql(), variant.name).toBe(initialCount)
        expect(store.getRecord(ID_A), variant.name).not.toBeNull()

        // Direct writer revalidation refuses even if caller bypasses store cache.
        const directForget = await store.forgetChat({
          chatId: ID_A,
          sessionIds: [ID_A],
          conversations: [],
          singleSessionOnly: true,
          purposePolicy: 'inline-chat-only'
        })
        expect(directForget, variant.name).toBe(false)
        expect(env.countSql(), variant.name).toBe(initialCount)
      } finally {
        await inlineDb.close()
        env.close()
      }
    }

    // Clean orphan control without any predecessor or unparseable record sweeps A cleanly.
    const cleanEnv = openRawJournalDomainStore(
      [[ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })]],
      'orca-r7-p1-2-clean-'
    )
    const { client: cleanClient } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    activeWorkerClients.push(cleanClient)
    const cleanDb = await cleanClient.openDatabase(join(cleanEnv.root, 'inline-chats.db'), {
      now: () => 10_000
    })
    try {
      cleanEnv.db.exec(
        "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      )
      const store = cleanEnv.openStore()
      const host = makeAdapterHost({ store, stateDirectory: cleanEnv.root })
      setStructuredAgentSessionHost(host)
      const swept = await sweepOrphanedInlineChatSessions({
        inlineChatDb: cleanDb,
        getHost: () => host,
        deleteSession: (id, fence) => deleteOrcaChat(runtime, id, fence),
        now: () => 200_000,
        logger: QUIET_LOG
      })
      expect(swept.sweptSessionIds).toEqual([ID_A])
      expect(cleanEnv.countSql()).toBe(0)
    } finally {
      await cleanDb.close()
      cleanEnv.close()
    }
  })

  it('P1-3: fences failed-create rollback inside the native lane against competing thread linkage and read-only schema bumps', async () => {
    const runtime = makeMinimalRuntime()
    const scenarios = [
      'concurrent-link',
      'competing-epoch',
      'schema-readonly',
      'clean-rollback'
    ] as const
    for (const scenario of scenarios) {
      const env = openRawJournalDomainStore(
        [
          [ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })],
          [ID_B, makeRecordJson(ID_B, { purpose: 'inline-chat' })]
        ],
        `orca-r7-p1-3-${scenario}-`
      )
      const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
      activeWorkerClients.push(client)
      const inlineDbPath = join(env.root, 'inline-chats.db')
      const inlineDb = await client.openDatabase(inlineDbPath, { now: () => 10_000 })
      let competingRelease: (() => void) | undefined
      const linkage = await reserveInlineChatSessionLinkage(ID_A)
      try {
        env.db.exec(
          "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
        )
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
              const ext = new SyncDatabase(inlineDbPath)
              try {
                ext.pragma('user_version = 100')
                ext
                  .prepare("INSERT OR REPLACE INTO schema_meta VALUES ('write_floor', '100')")
                  .run()
              } finally {
                ext.close()
              }
            }
          }
        })
        setStructuredAgentSessionHost(host)
        await expect(
          persistInlineChatOrRollback(
            {
              db: inlineDb,
              deleteSession: (id, fence) => deleteOrcaChat(runtime, id, fence),
              logger: QUIET_LOG
            },
            ID_A,
            host,
            false,
            () => inlineDb.createThreadOnAnchor('missing-anchor', makeInlineThreadInput(ID_A), [])
          )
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
        await inlineDb.close()
        env.close()
      }
    }
  })

  it('P2-4: returns refused conflict and invalidates index when deleteThread sees a rebound thread after journal commit', async () => {
    const runtime = makeMinimalRuntime()
    const env = openRawJournalDomainStore(
      [
        [ID_A, makeRecordJson(ID_A, { purpose: 'inline-chat' })],
        [ID_B, makeRecordJson(ID_B, { purpose: 'inline-chat' })]
      ],
      'orca-r7-p2-4-'
    )
    const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    activeWorkerClients.push(client)
    const inlineDbPath = join(env.root, 'inline-chats.db')
    const inlineDb = await client.openDatabase(inlineDbPath, { now: () => 10_000 })
    try {
      env.db.exec(
        "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      )
      const store = env.openStore()
      const created = await inlineDb.createAnchorAndThread(
        makeInlineAnchorInput(),
        makeInlineThreadInput(ID_A)
      )
      const host = makeAdapterHost({
        store,
        stateDirectory: env.root,
        onRemoveStatus: () => {
          const ext = new SyncDatabase(inlineDbPath)
          try {
            ext
              .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
              .run(ID_B, created.thread.id)
          } finally {
            ext.close()
          }
        }
      })
      setStructuredAgentSessionHost(host)
      const invalidateIndex = vi.fn()
      const result = await deleteInlineChatThreadAcrossDbs(
        {
          db: inlineDb,
          deleteSession: (id, fence) => deleteOrcaChat(runtime, id, fence),
          getHost: () => host,
          requireHost: true,
          invalidateIndex,
          logger: QUIET_LOG
        },
        created.thread.id
      )
      expect(result).toEqual({ outcome: 'refused', reason: 'unavailable' })
      expect(invalidateIndex).toHaveBeenCalledTimes(1)
      expect((await inlineDb.getThreadById(created.thread.id))?.sessionId).toBe(ID_B)
      expect(store.getRecord(ID_B)).not.toBeNull()
    } finally {
      await inlineDb.close()
      env.close()
    }
  })
})
