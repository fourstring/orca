import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeAgentSessionRecord } from '../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionConversationView,
  type AgentSessionConversationView
} from '../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { formatOrcaSessionAddress } from '../../shared/agent-session/identity/orca-session-address'
import { testOrcaSessionId } from '../../shared/agent-session/identity/orca-session-address-test-fixture'
import { chatPaneKey } from '../../shared/agent-session/view/structured-agent-session-projection'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import { agentSessionOperationKey } from '../../shared/agent-session/lifecycle/operations/agent-session-operation-ledger'
import { readDomainProviderHandleRows } from '../inline-chat/db-worker/inline-chat-domain-db-reader'
import {
  buildInlineChatDbWorkerBundle,
  makeLocalFolderInlineChatRuntime,
  spawnBundledInlineChatDbWorkerClient
} from '../inline-chat/db-worker/inline-chat-db-worker.test-fixture'
import { pruneJournalWriterOperations } from '../native-chat/agent-session-journal/journal-writer-operation-expiry'
import { agentSessionTabIndexMayHold } from '../runtime/agent-session/records/agent-session-tab-index-holds'
import { openInlineChatDatabase } from '../inline-chat/inline-chat-database'
import { sweepOrphanedInlineChatSessions } from '../inline-chat/inline-chat-orphan-sweep'
import { InlineChatService } from '../inline-chat/inline-chat-service'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { deleteOrcaChat } from '../native-chat/chat-deletion/orca-chat-delete'
import { openRawJournalDomainStore } from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import SyncDatabase from '../sqlite/sync-database'
import '../runtime/orchestration/db/contract-constants'
import '../runtime/orchestration/db/messages/mailbox-routing-page'
import '../runtime/orchestration/db/dispatch-row-writer'
import '../runtime/orchestration/db/attempt-outcome-projection'
import { makeTestBot } from './bot.test-fixture'
import { searchBotChats } from './bot-chat-search-host'
import { readBotChatTree, readBotChatTreeParts, type BotChatTreeHost } from './bot-chat-tree-host'
import { createBotChatTreeIndex } from './bot-chat-tree-index'
import { botOfSession } from './bot-session-tabs'

const CHAT = testOrcaSessionId('parent-chat')
const KEPT = testOrcaSessionId('kept-worker')
const DELETED = testOrcaSessionId('deleted-worker')

let dir: string | undefined
let db: OrchestrationDb | undefined
afterEach(() => {
  db?.close()
  db = undefined
  if (dir) {
    rmSync(dir, { recursive: true, force: true })
    dir = undefined
  }
})

/** A settled Dispatch `creator` started, whose worker ran in its own chat in `worktreeId`. */
function chatWorker(
  orchestration: OrchestrationDb,
  worker: typeof KEPT,
  worktreeId: string,
  { creator = CHAT, spec = worker }: { creator?: typeof CHAT; spec?: string } = {}
): string {
  const dispatch = orchestration.createDispatchContext({
    taskId: orchestration.createTask({ runId: 'run_legacy_local', spec }).id,
    assigneeHandle: formatOrcaSessionAddress(worker),
    creator: { kind: 'session', orcaSessionId: creator },
    maxDepth: Number.MAX_SAFE_INTEGER
  })
  orchestration.db
    .prepare(
      "INSERT INTO worker_dispatches (dispatch_id, state, worktree_id) VALUES (?, 'stopped', ?)"
    )
    .run(dispatch.id, worktreeId)
  orchestration.failDispatch(dispatch.id, 'stopped')
  return dispatch.id
}

const parentChatLink: ExternalConversationLink = {
  source: 'slack',
  externalId: 'x',
  sessionId: CHAT,
  agent: 'codex',
  paneKey: chatPaneKey(CHAT),
  createdAt: 0
}

it("drops a deleted chat's worker from its parent chat, keeping its workspace there", async () => {
  dir = mkdtempSync(join(tmpdir(), 'orca-bot-chat-tree-host-'))
  const orchestration = new OrchestrationDb(join(dir, 'orchestration.db'))
  db = orchestration
  chatWorker(orchestration, KEPT, 'wt-kept')
  chatWorker(orchestration, DELETED, 'wt-deleted')
  const bot = makeTestBot()
  const host: BotChatTreeHost = {
    bots: () => [bot],
    // The parent chat's link makes it one of the bot's, so its Dispatches are the bot's.
    externalConversations: () => [parentChatLink],
    chatTabs: async () => [],
    statusRows: () => [],
    automations: () => [],
    automationRuns: () => new Map(),
    recordedWorkers: async () => [],
    sessionRecords: async () => null,
    db: () => orchestration,
    dispatchWorkers: async () => [],
    backgroundRuns: { botOfLook: () => null, botOfTidyUp: () => null },
    chatDeleted: (sessionId) => sessionId === DELETED
  }

  const tree = await readBotChatTree(host, { botId: bot.id })

  const workers = tree.chats.flatMap((chat) => chat.finished)
  expect(workers.map((worker) => worker.title)).toEqual([KEPT])
  expect(tree.chats.reduce((total, chat) => total + chat.finishedTotal, 0)).toBe(1)
  expect(tree.workspaceChats).toEqual({ 'wt-kept': '', 'wt-deleted': '' })
})

it('tells the bot a deleted worker chat in its own workspace worked for', () => {
  dir = mkdtempSync(join(tmpdir(), 'orca-bot-chat-tree-index-'))
  const orchestration = new OrchestrationDb(join(dir, 'orchestration.db'))
  db = orchestration
  chatWorker(orchestration, DELETED, 'wt-deleted')
  const bot = makeTestBot()
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the index reads only the id and workspace of a record outside the bot's home.
  const worker = {
    sessionId: DELETED,
    location: { workspaceId: 'wt-deleted' }
  } as unknown as AgentSessionConversationView
  const records = new Map<string, AgentSessionConversationView>([[DELETED, worker]])
  let committed: (ids: readonly string[], tabsChanged: boolean) => void = () => {}
  const changed = vi.fn()
  const index = createBotChatTreeIndex({
    bots: () => [bot],
    records: () => ({
      getRecord: (id) => records.get(id) ?? null,
      listRecords: () => [...records.values()],
      onRecordsChanged: (listener) => {
        committed = listener
        return () => {}
      }
    }),
    db: () => orchestration,
    backgroundRuns: { botOfLook: () => null, botOfTidyUp: () => null },
    inputs: () => ({
      bot,
      workspaceId: folderWorkspaceKey(bot.folderWorkspaceId),
      links: [parentChatLink],
      automationById: new Map(),
      runs: []
    }),
    changed
  })
  index.base(bot)

  records.delete(DELETED)
  committed([DELETED], false)

  expect(changed).toHaveBeenCalledWith({ botIds: [bot.id], kinds: ['chats'] })
  index.dispose()
})

it("tells the bot when its chat's tab moves to or from the background, and not on a commit that moved none", () => {
  dir = mkdtempSync(join(tmpdir(), 'orca-bot-chat-tree-index-'))
  const orchestration = new OrchestrationDb(join(dir, 'orchestration.db'))
  db = orchestration
  const bot = makeTestBot()
  const home = folderWorkspaceKey(bot.folderWorkspaceId)
  const base = agentSessionRecordFixture(agentSessionLeaseFixture({ sessionId: CHAT }))
  const chat = agentSessionConversationView({
    ...base,
    location: { ...base.location, workspaceId: home }
  })
  const retired = new Set<string>()
  const background = new Set<string>()
  let committed: (ids: readonly string[], tabsChanged: boolean) => void = () => {}
  const changed = vi.fn()
  const index = createBotChatTreeIndex({
    bots: () => [bot],
    records: () => ({
      getRecord: (id) => (id === CHAT ? chat : null),
      listRecords: () => [chat],
      isSessionTabRetired: (id) => retired.has(id),
      isSessionInBackground: (id) => background.has(id),
      onRecordsChanged: (listener) => {
        committed = listener
        return () => {}
      }
    }),
    db: () => orchestration,
    backgroundRuns: { botOfLook: () => null, botOfTidyUp: () => null },
    inputs: () => ({ bot, workspaceId: home, links: [], automationById: new Map(), runs: [] }),
    changed
  })
  index.base(bot)

  committed([], true)
  expect(changed).not.toHaveBeenCalled()

  retired.add(CHAT)
  background.add(CHAT)
  committed([], true)
  expect(changed).toHaveBeenCalledWith({ botIds: [bot.id], kinds: ['chats'] })

  retired.clear()
  background.clear()
  committed([], true)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenLastCalledWith({ botIds: [bot.id], kinds: ['chats'] })
  index.dispose()
})

it('matches deduplicated home worker chats by chat title, preview, and transcript without duplicating shown chats', async () => {
  dir = mkdtempSync(join(tmpdir(), 'orca-bot-chat-search-'))
  const orchestration = new OrchestrationDb(join(dir, 'orchestration.db'))
  db = orchestration
  const bot = makeTestBot()
  const home = folderWorkspaceKey(bot.folderWorkspaceId)
  const parentWorker = testOrcaSessionId('parent-worker')
  const grandchildWorker = testOrcaSessionId('grandchild-worker')

  const olderLeafDispatchId = chatWorker(orchestration, KEPT, home, { spec: 'Earlier audit pass' })
  orchestration.db
    .prepare("UPDATE dispatch_contexts SET completed_at = '2026-01-01 00:00:00' WHERE id = ?")
    .run(olderLeafDispatchId)
  const leafDispatchId = chatWorker(orchestration, KEPT, home, { spec: 'Audit login flow' })
  chatWorker(orchestration, DELETED, home, { spec: 'Deleted task' })
  chatWorker(orchestration, parentWorker, home, { spec: 'Parent worker task' })
  const grandchildDispatchId = chatWorker(orchestration, grandchildWorker, home, {
    creator: parentWorker,
    spec: 'Grandchild task'
  })

  const makeRecord = (
    sessionId: typeof CHAT,
    conversationName: string,
    reply: string,
    at: number
  ): AgentSessionConversationView => {
    const base = agentSessionRecordFixture(agentSessionLeaseFixture({ sessionId }))
    return agentSessionConversationView({
      ...base,
      conversationName,
      lastTurn: { prompt: 'Run', reply, at, state: 'settled' },
      location: { ...base.location, workspaceId: home }
    })
  }
  const records = new Map<string, AgentSessionConversationView>(
    [
      makeRecord(CHAT, 'Sprint planning', 'Starting workers', 100),
      makeRecord(KEPT, 'OAuth refresh fix', 'Found PKCE verifier mismatch', 200),
      makeRecord(parentWorker, 'Parent worker chat', 'Delegating sub-check', 300),
      makeRecord(grandchildWorker, 'Grandchild chat title', 'Sub-check done', 400)
    ].map((record) => [record.sessionId, record])
  )

  const treeHost: BotChatTreeHost = {
    bots: () => [bot],
    externalConversations: () => [],
    chatTabs: async () => [],
    statusRows: () => [],
    automations: () => [],
    automationRuns: () => new Map(),
    recordedWorkers: async () => [],
    sessionRecords: async () => ({
      getRecord: (id) => records.get(id) ?? null,
      listRecords: () => [...records.values()]
    }),
    db: () => orchestration,
    dispatchWorkers: async () => [],
    backgroundRuns: { botOfLook: () => null, botOfTidyUp: () => null },
    chatDeleted: (sessionId) => sessionId === DELETED
  }

  const parts = await readBotChatTreeParts(treeHost, { botId: bot.id })
  // Leaf worker chats are deduplicated from the tree; a worker chat with its own worker stays shown.
  expect(parts.tree.chats.map((chat) => chat.chatId)).toEqual(
    expect.arrayContaining([CHAT, parentWorker])
  )
  expect(parts.tree.chats.map((chat) => chat.chatId)).not.toContain(KEPT)
  expect(parts.tree.chats.map((chat) => chat.chatId)).not.toContain(grandchildWorker)

  const searchWith = (query: string, contentHits: readonly string[] = []) =>
    searchBotChats(
      {
        bots: treeHost.bots,
        treeParts: async () => parts,
        contentMatches: async () => contentHits,
        dispatchWorkers: treeHost.dispatchWorkers
      },
      { botId: bot.id, query }
    )

  // Worker-chat-specific title (distinct from task title) matches its worker row under the parent chat.
  const byTitle = await searchWith('OAuth refresh')
  expect(byTitle.matches).toEqual([{ chatId: CHAT, workerKeys: [`worker:${leafDispatchId}`] }])
  expect(byTitle.chats[0]?.finished.map((worker) => worker.key)).toEqual([
    `worker:${leafDispatchId}`
  ])

  // Worker-chat preview matches even when the transcript index returns nothing.
  const byPreview = await searchWith('PKCE verifier')
  expect(byPreview.matches).toEqual([{ chatId: CHAT, workerKeys: [`worker:${leafDispatchId}`] }])

  // Worker-chat transcript match resolves to its worker row under the parent chat.
  const byTranscript = await searchWith('nonce-rotation-token', [KEPT])
  expect(byTranscript.matches).toEqual([{ chatId: CHAT, workerKeys: [`worker:${leafDispatchId}`] }])

  // Nested hidden worker chat matches under the worker chat that started it.
  const byNestedTranscript = await searchWith('grandchild-token', [grandchildWorker])
  expect(byNestedTranscript.matches).toEqual([
    { chatId: parentWorker, workerKeys: [`worker:${grandchildDispatchId}`] }
  ])

  // A deleted worker chat never leaks back into search results.
  const deletedHit = await searchWith('deleted-token', [DELETED])
  expect(deletedHit.matches).toEqual([])

  // A worker chat that stays shown in the tree matches once as a chat row, not twice as a worker row.
  const shownWorkerHit = await searchWith('Parent worker chat', [parentWorker])
  expect(shownWorkerHit.matches).toEqual([{ chatId: parentWorker, workerKeys: null }])
})

it('excludes inline-chat records in a bot home from botOfSession, rebuild, and incremental tree updates', () => {
  dir = mkdtempSync(join(tmpdir(), 'orca-bot-chat-tree-inline-'))
  const orchestration = new OrchestrationDb(join(dir, 'orchestration.db'))
  db = orchestration
  const bot = makeTestBot()
  const home = folderWorkspaceKey(bot.folderWorkspaceId)
  const existingInline = testOrcaSessionId('existing-inline')
  const addedInline = testOrcaSessionId('added-inline')
  const makeHomeView = (
    sessionId: typeof CHAT,
    purpose?: 'inline-chat'
  ): AgentSessionConversationView => {
    const base = agentSessionRecordFixture(agentSessionLeaseFixture({ sessionId }))
    return agentSessionConversationView({
      ...base,
      ...(purpose ? { purpose } : {}),
      location: { ...base.location, workspaceId: home }
    })
  }
  const records = new Map<string, AgentSessionConversationView>([
    [CHAT, makeHomeView(CHAT)],
    [existingInline, makeHomeView(existingInline, 'inline-chat')]
  ])
  const sessionLookup = {
    deps: { store: { getConversation: (id: string) => records.get(id) ?? null } }
  }
  expect(botOfSession({ list: () => [bot] }, CHAT, sessionLookup)?.id).toBe(bot.id)
  expect(botOfSession({ list: () => [bot] }, existingInline, sessionLookup)).toBeNull()

  let committed: (ids: readonly string[], tabsChanged: boolean) => void = () => {}
  const changed = vi.fn()
  const index = createBotChatTreeIndex({
    bots: () => [bot],
    records: () => ({
      getRecord: (id) => records.get(id) ?? null,
      listRecords: () => [...records.values()],
      conversationCount: () => records.size,
      onRecordsChanged: (listener) => {
        committed = listener
        return () => {}
      }
    }),
    db: () => orchestration,
    backgroundRuns: { botOfLook: () => null, botOfTidyUp: () => null },
    inputs: () => ({ bot, workspaceId: home, links: [], automationById: new Map(), runs: [] }),
    changed
  })

  const initial = index.base(bot)
  expect([...initial.chats.keys()]).toEqual([CHAT])
  expect(initial.sessionByPaneKey.has(chatPaneKey(existingInline))).toBe(false)
  expect(index.botOfSession(CHAT)).toBe(bot.id)
  expect(index.botOfSession(existingInline)).toBeNull()
  expect(index.verify(bot.id).drift).toBe(false)

  // Adding, updating, and deleting an inline-chat in the bot home emits no spurious notice or drift.
  records.set(addedInline, makeHomeView(addedInline, 'inline-chat'))
  committed([addedInline], false)
  expect(changed).not.toHaveBeenCalled()
  expect(index.botOfSession(addedInline)).toBeNull()
  expect(index.base(bot).chats.has(addedInline)).toBe(false)
  expect(index.base(bot).sessionByPaneKey.has(chatPaneKey(addedInline))).toBe(false)

  records.set(addedInline, { ...makeHomeView(addedInline, 'inline-chat'), updatedAt: 999 })
  committed([addedInline], false)
  expect(changed).not.toHaveBeenCalled()

  records.delete(addedInline)
  committed([addedInline], false)
  expect(changed).not.toHaveBeenCalled()
  expect(index.verify(bot.id).drift).toBe(false)
  index.dispose()
})

const R6_ANCHOR = {
  repoCommonDirKey: 'repo-r6',
  remoteKeys: [],
  anchorKind: 'folder' as const,
  anchorFilePath: 'src/r6.ts',
  startLine: 1,
  startCol: 1,
  endLine: 1,
  endCol: 5,
  selectedRawText: 'const',
  selectedLinesSha256: 'hash-r6'
}

function r6EncodedRecord(
  sessionId: string,
  opts: { purpose?: 'inline-chat'; createdAt?: number } = {}
): string {
  const createdAt = opts.createdAt ?? 20_000
  const lease = agentSessionLeaseFixture({ sessionId })
  const base = agentSessionRecordFixture(lease)
  return JSON.stringify(
    encodeAgentSessionRecord({
      ...base,
      sessionId,
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
      createdAt,
      updatedAt: createdAt,
      lease: { ...lease, claimStatus: 'released', ownerProcess: null, unreconciled: false }
    })
  )
}

function makeR6HostAndRuntime(
  root: string,
  store: AgentSessionRecordStore,
  opts: {
    subscribedId?: string
    onBeforeSerializeWork?: (sessionId: string) => void
  } = {}
) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real-store host adapter exercising deleteOrcaChat and InlineChatService.
  const host = {
    deps: { store, adapter: {}, journalDatabase: { stateDirectory: root } },
    hasSession: () => false,
    isSessionTabVisible: () => false,
    getSessionSubscriberCount: (id: string) => (id === opts.subscribedId ? 1 : 0),
    subscribeStatus: () => () => {},
    subscribeTurnCompletions: () => () => {},
    mutations: { removeStatus: vi.fn() },
    serialize: async (id: string, work: () => Promise<unknown>) => {
      opts.onBeforeSerializeWork?.(id)
      return work()
    }
  } as unknown as StructuredAgentSessionHost
  const baseRuntime = makeLocalFolderInlineChatRuntime(root)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: runtime adapter with real store/deleteOrcaChat fields.
  const runtime = {
    ...baseRuntime,
    ensureStructuredAgentSessionHost: async () => {},
    bots: { list: () => [] },
    getOrchestrationDb: () => {
      throw new Error('no orchestration db')
    }
  } as unknown as OrcaRuntimeService
  return { host, runtime }
}

it('Stage 2 R6 P1-1: ambiguous raw record_json is unreadable in AgentSessionRecordStore and never forgotten by orphan sweep across live and reopened workers', async () => {
  const { bundleRoot, workerBundlePath } = await buildInlineChatDbWorkerBundle('orca-r6-p1-1-w-')
  const sessionA = '66666666-6666-4666-8666-666666666666'
  const sessionB = '77777777-7777-4777-8777-777777777777'
  const baseA = r6EncodedRecord(sessionA, { purpose: 'inline-chat', createdAt: 20_000 })
  const baseB = r6EncodedRecord(sessionB, { purpose: 'inline-chat', createdAt: 30_000 })
  const ambiguousCases = [
    {
      name: 'dup-purpose',
      json: baseA.replace('"purpose":"inline-chat"', '"purpose":null,"purpose":"inline-chat"')
    },
    {
      name: 'dup-host',
      json: baseA.replace(
        '"executionHostId":"local"',
        '"executionHostId":"ssh:server","executionHostId":"local"'
      )
    },
    {
      name: 'dup-claim',
      json: baseA.replace(
        '"claimStatus":"released"',
        '"claimStatus":"live","claimStatus":"released"'
      )
    },
    { name: 'trailing-nul', json: `${baseA}\0BAD` }
  ]
  try {
    for (const variant of ambiguousCases) {
      expect(variant.json).not.toBe(baseA)
      for (const retireWorker of [false, true]) {
        const harness = openRawJournalDomainStore([
          [sessionA, variant.json],
          [sessionB, baseB]
        ])
        if (variant.name === 'trailing-nul') {
          const hex = String(
            harness.db
              .prepare(
                'SELECT hex(CAST(record_json AS BLOB)) AS h FROM agent_session_records WHERE session_id = ?'
              )
              .get(sessionA)?.h ?? ''
          )
          expect(hex.endsWith('00424144')).toBe(true)
        }
        const { client, getWorker } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
        const { host, runtime } = makeR6HostAndRuntime(harness.root, harness.store, {
          subscribedId: sessionB
        })
        let deleteCalls = 0
        try {
          setStructuredAgentSessionHost(host)
          const handle = await client.openDatabase(join(harness.root, 'inline-chats.db'), {
            now: () => 10_000
          })
          await handle.createAnchorAndThread(R6_ANCHOR, {
            sessionId: sessionB,
            forkKind: 'root',
            originWorkspaceId: 'ws-1',
            originWorktreeIdentityKey: 'wt2:local:ws-1'
          })
          if (retireWorker) {
            await getWorker()!.terminate()
            await client.retired()
          }
          expect(harness.store.isSessionUnreadable(sessionA)).toBe(true)
          expect(harness.store.getRecord(sessionA)).toBeNull()
          const sweep = await sweepOrphanedInlineChatSessions({
            inlineChatDb: handle,
            getHost: () => host,
            deleteSession: (id, fence) => {
              deleteCalls += 1
              return deleteOrcaChat(runtime, id, fence)
            },
            now: () => 200_000,
            logger: { warn: () => {} }
          })
          const directForget = await harness.store.forgetChat({
            chatId: sessionA,
            sessionIds: [sessionA],
            conversations: []
          })
          expect({
            swept: sweep.sweptSessionIds,
            deleteCalls,
            directForget,
            held: harness.store.listHeldSessionIds().length,
            sql: harness.countSql()
          }).toEqual({ swept: [], deleteCalls: 0, directForget: false, held: 2, sql: 2 })
          await handle.close()
        } finally {
          setStructuredAgentSessionHost(null)
          client.dispose()
          await client.retired()
          harness.close()
        }
      }
    }
    // Positive control: unambiguous valid orphan A sweeps cleanly while B stays intact.
    const control = openRawJournalDomainStore([
      [sessionA, baseA],
      [sessionB, baseB]
    ])
    const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    const { host, runtime } = makeR6HostAndRuntime(control.root, control.store, {
      subscribedId: sessionB
    })
    try {
      setStructuredAgentSessionHost(host)
      const handle = await client.openDatabase(join(control.root, 'inline-chats.db'), {
        now: () => 10_000
      })
      await handle.createAnchorAndThread(R6_ANCHOR, {
        sessionId: sessionB,
        forkKind: 'root',
        originWorkspaceId: 'ws-1',
        originWorktreeIdentityKey: 'wt2:local:ws-1'
      })
      const sweep = await sweepOrphanedInlineChatSessions({
        inlineChatDb: handle,
        getHost: () => host,
        deleteSession: (id, fence) => deleteOrcaChat(runtime, id, fence),
        now: () => 200_000,
        logger: { warn: () => {} }
      })
      expect(sweep.sweptSessionIds).toEqual([sessionA])
      expect(control.countSql()).toBe(1)
      expect(control.store.getRecord(sessionB)).not.toBeNull()
      await handle.close()
    } finally {
      setStructuredAgentSessionHost(null)
      client.dispose()
      await client.retired()
      control.close()
    }
  } finally {
    rmSync(bundleRoot, { recursive: true, force: true })
  }
})

it('Stage 2 R6 P1-2: embedded NUL in inline_chat_threads.session_id and ordinary non-inline chats are blocked before native forget while valid legacy non-UUID inline IDs delete cleanly', async () => {
  const { bundleRoot, workerBundlePath } = await buildInlineChatDbWorkerBundle('orca-r6-p1-2-w-')
  const ordinaryA = '1173a65a-4039-47b2-979f-3e44ce77a101'
  const inlineB = '88888888-8888-4888-8888-888888888888'
  const legacyInline = 'legacy-inline-1'
  try {
    for (const op of ['deleteThread', 'deleteAnchor'] as const) {
      // 1. Embedded NUL in inline_chat_threads.session_id rejects before touching ordinary chat A.
      const nulHarness = openRawJournalDomainStore([
        [ordinaryA, r6EncodedRecord(ordinaryA)],
        [inlineB, r6EncodedRecord(inlineB, { purpose: 'inline-chat' })]
      ])
      const dbPath = join(nulHarness.root, 'inline-chats.db')
      const seeded = openInlineChatDatabase(dbPath, { now: () => 10_000 })
      const created = seeded.createAnchorAndThread(R6_ANCHOR, {
        sessionId: inlineB,
        forkKind: 'root',
        originWorkspaceId: 'ws-1',
        originWorktreeIdentityKey: 'wt2:local:ws-1'
      })
      seeded.close()
      const tamper = new SyncDatabase(dbPath)
      try {
        tamper
          .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
          .run(`${ordinaryA}\0wrong`, created.thread.id)
        const exactCount = Number(
          tamper
            .prepare('SELECT COUNT(*) AS c FROM inline_chat_threads WHERE session_id = ?')
            .get(ordinaryA)?.c ?? 0
        )
        const hex = String(
          tamper
            .prepare(
              'SELECT hex(CAST(session_id AS BLOB)) AS h FROM inline_chat_threads WHERE id = ?'
            )
            .get(created.thread.id)?.h ?? ''
        )
        expect([exactCount, hex.endsWith('0077726F6E67')]).toEqual([0, true])
      } finally {
        tamper.close()
      }
      const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
      const { host, runtime } = makeR6HostAndRuntime(nulHarness.root, nulHarness.store)
      const service = new InlineChatService({
        runtime,
        dbPath,
        domainDbPath: null,
        dbWorkerClient: client,
        getHost: () => host,
        now: () => 10_000,
        logger: { warn: () => {} }
      })
      try {
        setStructuredAgentSessionHost(host)
        const call =
          op === 'deleteThread'
            ? service.deleteThread({ threadId: created.thread.id })
            : service.deleteAnchor({ anchorId: created.anchor.id })
        await expect(call).rejects.toThrow(/malformed/i)
        expect(nulHarness.store.getRecord(ordinaryA)).not.toBeNull()
        expect(nulHarness.countSql()).toBe(2)

        // 2. Valid non-NUL session_id pointing to ordinary chat A is refused before forgetting A.
        const pointOrdinary = new SyncDatabase(dbPath)
        try {
          pointOrdinary
            .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
            .run(ordinaryA, created.thread.id)
        } finally {
          pointOrdinary.close()
        }
        const refused =
          op === 'deleteThread'
            ? await service.deleteThread({ threadId: created.thread.id })
            : await service.deleteAnchor({ anchorId: created.anchor.id })
        expect(refused).toEqual({ outcome: 'refused', reason: 'unavailable' })
        expect(nulHarness.store.getRecord(ordinaryA)).not.toBeNull()
        expect(nulHarness.countSql()).toBe(2)
      } finally {
        setStructuredAgentSessionHost(null)
        await service.dispose()
        client.dispose()
        await client.retired()
        nulHarness.close()
      }

      // 3. Positive control: valid legacy non-UUID inline session ID deletes cleanly.
      const legacyHarness = openRawJournalDomainStore([
        [ordinaryA, r6EncodedRecord(ordinaryA)],
        [legacyInline, r6EncodedRecord(legacyInline, { purpose: 'inline-chat' })]
      ])
      const legacyDbPath = join(legacyHarness.root, 'inline-chats.db')
      const legacySeed = openInlineChatDatabase(legacyDbPath, { now: () => 10_000 })
      const legacyThread = legacySeed.createAnchorAndThread(R6_ANCHOR, {
        sessionId: legacyInline,
        forkKind: 'root',
        originWorkspaceId: 'ws-1',
        originWorktreeIdentityKey: 'wt2:local:ws-1'
      })
      legacySeed.close()
      const legacyWorker = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
      const legacyRuntime = makeR6HostAndRuntime(legacyHarness.root, legacyHarness.store)
      const legacyService = new InlineChatService({
        runtime: legacyRuntime.runtime,
        dbPath: legacyDbPath,
        domainDbPath: null,
        dbWorkerClient: legacyWorker.client,
        getHost: () => legacyRuntime.host,
        now: () => 10_000,
        logger: { warn: () => {} }
      })
      try {
        setStructuredAgentSessionHost(legacyRuntime.host)
        const outcome =
          op === 'deleteThread'
            ? await legacyService.deleteThread({ threadId: legacyThread.thread.id })
            : await legacyService.deleteAnchor({ anchorId: legacyThread.anchor.id })
        expect(outcome).toEqual({ outcome: 'deleted', deletedAnchorId: legacyThread.anchor.id })
        expect(legacyHarness.store.getRecord(legacyInline)).toBeNull()
        expect(legacyHarness.store.getRecord(ordinaryA)).not.toBeNull()
        expect(legacyHarness.countSql()).toBe(1)
      } finally {
        setStructuredAgentSessionHost(null)
        await legacyService.dispose()
        legacyWorker.client.dispose()
        await legacyWorker.client.retired()
        legacyHarness.close()
      }
    }
  } finally {
    rmSync(bundleRoot, { recursive: true, force: true })
  }
})

it('Stage 1 R12 P1-1: BLOB-before-TEXT session_id collision stays unreadable, deduplicated, non-writable, and non-forgettable across store and targeted writer reloads', async () => {
  const sessionA = '66666666-6666-4666-8666-666666666666'
  const sessionB = '77777777-7777-4777-8777-777777777777'
  const baseA = r6EncodedRecord(sessionA, { purpose: 'inline-chat', createdAt: 20_000 })
  const baseB = r6EncodedRecord(sessionB, { purpose: 'inline-chat', createdAt: 30_000 })
  const env = openRawJournalDomainStore([], 'orca-r12-p1-1-blob-')
  try {
    env.db
      .prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (CAST(? AS BLOB), ?)'
      )
      .run(sessionA, baseA)
    env.db
      .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      .run(sessionA, baseA)
    env.db
      .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      .run(sessionB, baseB)
    expect(env.countSql()).toBe(3)
    expect(readDomainProviderHandleRows(join(env.root, 'agent-session-domain.db')).readable).toBe(
      false
    )
    const store = env.openStore()
    expect(store.isSessionUnreadable(sessionA)).toBe(true)
    expect(store.getRecord(sessionA)).toBeNull()
    const held = store.listHeldSessionIds()
    expect(new Set(held).size).toBe(held.length)
    expect(held.toSorted()).toEqual([sessionA, sessionB].toSorted())
    expect(store.selectWritableRecord(sessionA).kind).toBe('unreadable')
    await expect(store.setConversationName(sessionA, 'renamed')).rejects.toThrow()
    expect(
      await store.forgetChat({ chatId: sessionA, sessionIds: [sessionA], conversations: [] })
    ).toBe(false)
    expect(env.countSql()).toBe(3)
    // Invalid UTF-8 in record_json and malformed background_sessions meta both fail closed.
    env.db
      .prepare(
        "INSERT INTO agent_session_records (session_id, record_json) VALUES (?, CAST(X'7B2278223A22FFFE227D' AS TEXT))"
      )
      .run('99999999-9999-4999-8999-999999999999')
    env.db.exec(
      "INSERT OR REPLACE INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1'),('background_sessions','[\"bad\\u0000id\"]')"
    )
    const reopened = env.openStore()
    expect(reopened.isSessionUnreadable('99999999-9999-4999-8999-999999999999')).toBe(true)
    expect(agentSessionTabIndexMayHold(env.db, sessionB)).toBe(true)
    expect(
      reopened.hasUnreadableOpenHoldForWorkspace(
        { executionHostId: LOCAL_EXECUTION_HOST_ID, workspaceKey: 'other' },
        (id) => id
      )
    ).toBe(true)
  } finally {
    env.close()
  }
})

it('Stage 1 R12 P1-3: duplicate operationId or expiresAt keys in agent_session_operations.row_json block pruning and duplicate global admission', async () => {
  const opNow = 1_800_000_000_000
  const realOpId = `${opNow}-${'a'.repeat(32)}`
  const fakeOpId = `${opNow}-${'f'.repeat(32)}`
  const opCount = (env: ReturnType<typeof openRawJournalDomainStore>) =>
    Number(env.db.prepare('SELECT COUNT(*) AS c FROM agent_session_operations').get()?.c ?? 0)

  const dupIdEnv = openRawJournalDomainStore([], 'orca-r12-p1-3-dupid-')
  try {
    const dupIdJson = `{"callerKey":"client-A","operationId":"${fakeOpId}","operationId":"${realOpId}","fingerprint":"fp","operationTimestamp":${opNow},"recordedAt":${opNow},"expiresAt":1800086700000,"outcome":{"status":"pending"}}`
    dupIdEnv.db
      .prepare('INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?)')
      .run(agentSessionOperationKey('client-A', realOpId), dupIdJson)
    const store = dupIdEnv.openStore()
    expect(store.getOperationRow('client-A', realOpId)).toBeNull()
    await expect(
      store.admitGlobalOperation({
        callerKey: 'client-B',
        operationId: realOpId,
        fingerprint: 'identity',
        now: opNow
      })
    ).rejects.toThrow(/agent_session_store_operation_unreadable/)
    expect(opCount(dupIdEnv)).toBe(1)
  } finally {
    dupIdEnv.close()
  }

  const dupExpEnv = openRawJournalDomainStore([], 'orca-r12-p1-3-dupexp-')
  try {
    const dupExpJson = `{"callerKey":"client-A","operationId":"${realOpId}","fingerprint":"fp","operationTimestamp":${opNow},"recordedAt":${opNow},"expiresAt":1799999999999,"expiresAt":1800086700000,"outcome":{"status":"pending"}}`
    dupExpEnv.db
      .prepare('INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?)')
      .run(agentSessionOperationKey('client-A', realOpId), dupExpJson)
    const store = dupExpEnv.openStore()
    expect(store.getOperationRow('client-A', realOpId)).toBeNull()
    expect(pruneJournalWriterOperations(dupExpEnv.db, opNow)).toEqual([])
    expect(opCount(dupExpEnv)).toBe(1)
    await expect(
      store.admitGlobalOperation({
        callerKey: 'client-B',
        operationId: realOpId,
        fingerprint: 'identity',
        now: opNow
      })
    ).rejects.toThrow(/agent_session_store_operation_unreadable/)
    expect(opCount(dupExpEnv)).toBe(1)
  } finally {
    dupExpEnv.close()
  }
})
