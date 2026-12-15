import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_CHAT_PERMISSION_MODE_OPTION_ID } from '../../shared/agent-launch/permissions/agent-chat-permission-mode'
import {
  AGENT_JOURNAL_THREAD_SCOPE,
  type AgentJournalMessageItem
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { agentSessionFailureFact } from '../../shared/agent-session/failures/agent-session-failure'
import { agentSessionFailureWords } from '../../shared/agent-session/failures/agent-session-failure-words'
import type { AgentSessionExecutionLocation } from '../../shared/agent-session/lifecycle/agent-session-record'
import { claudeProviderHandle } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { agentSessionSendBodyFingerprint } from '../../shared/agent-session/requests/structured-agent-session-send-mutation'
import {
  formatReferencedPriorConversation,
  MAX_INLINE_CHAT_PRIOR_CONVERSATION_BYTES
} from '../../shared/inline-chat/inline-chat-turn-prompt'
import { CLAUDE_STRUCTURED_AGENT } from '../claude/structured/claude-structured-agent-definition'
import { resolveStructuredAgentSessionForkIntent } from '../native-chat/agent-session-wire/acquisition/structured-agent-session-fork-intent'
import { isWithheldOpeningMessage } from '../native-chat/agent-session-wire/acquisition/structured-agent-session-opening-withdrawal'
import { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { createStructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionAdapter } from '../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import { StructuredAgentRegistry } from '../native-chat/agent-session-wire/providers/structured-agent-registry'
import { deleteOrcaChat } from '../native-chat/chat-deletion/orca-chat-delete'
import { PI_RPC_AGENT } from '../pi/rpc-agent-definition'
import { structuredAgentRuntimeMetadata } from '../runtime/agent-session/installation/structured-agent-runtime-metadata'
import type { StructuredAgentSessionCreateIntentInput } from '../runtime/agent-session/ownership/structured-agent-session-create-adoption'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase,
  openTestAgentSessionRecordStore
} from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { migrateSqliteSchema, type SqliteMigration } from '../sqlite/sqlite-schema-write-floor'
import SyncDatabase from '../sqlite/sync-database'
import { parseInlineChatSeedContext } from './inline-chat-branch-seed'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import { openInProcessInlineChatDatabase } from './db-worker/inline-chat-db-worker.test-fixture'
import { INLINE_CHAT_MIGRATIONS, InlineChatDatabase } from './inline-chat-database'
import {
  InlineChatDatabaseReadOnlyError,
  type CreateInlineChatAnchorInput
} from './inline-chat-database-types'
import {
  createInlineChatSessionBridge,
  InlineChatBranchSourceItemNotFoundError,
  InlineChatCrossWorktreeForkError
} from './inline-chat-session-bridge'
import { deriveInlineChatInitialTitle } from './inline-chat-session-policy'

const TEST_NOW = 1_800_000_000_000
const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const LINES_SHA = '1111111111111111111111111111111111111111111111111111111111111111'
const WT_A_KEY = 'wt2:local:worktree-a'
const WT_B_KEY = 'wt2:local:worktree-b'

type BridgeHarness = {
  root: string
  db: InlineChatDatabaseClient
  dbPath: string
  host: StructuredAgentSessionHost
  store: Awaited<ReturnType<typeof openTestAgentSessionRecordStore>>
  runtime: OrcaRuntimeService
  bridge: ReturnType<typeof createInlineChatSessionBridge>
  openDispatchSessionIds: Set<string>
  dispose: () => Promise<void>
}

const activeHarnesses: BridgeHarness[] = []

afterEach(async () => {
  setStructuredAgentSessionHost(null)
  await Promise.all(activeHarnesses.splice(0).map((harness) => harness.dispose()))
})

function anchorInput(
  overrides: Partial<CreateInlineChatAnchorInput> = {}
): CreateInlineChatAnchorInput {
  return {
    repoCommonDirKey: '/repos/demo/.git',
    remoteKeys: ['git-remote:github.com/org/demo'],
    anchorKind: 'commit',
    originCommitSha: COMMIT_A,
    originCommitSubject: 'feat: anchor baseline',
    originCommitTimestamp: 1_700_000_000,
    anchorFilePath: 'src/app.ts',
    startLine: 10,
    startCol: 1,
    endLine: 14,
    endCol: 20,
    selectedRawText: 'export function run() {\n  return 1\n}',
    selectedLinesSha256: LINES_SHA,
    contextBefore: '// before',
    contextAfter: '// after',
    ...overrides
  }
}

function worktreeLocation(worktree: string): AgentSessionExecutionLocation {
  return {
    executionHostId: 'local',
    wslDistro: null,
    workspaceId: worktree,
    workspaceKind: 'git-worktree'
  }
}

async function createBridgeHarness(
  options: {
    readOnlyInlineDb?: boolean
    seedClaudePermission?: string
  } = {}
): Promise<BridgeHarness> {
  const root = mkdtempSync(join(tmpdir(), 'orca-inline-bridge-'))
  const dbPath = join(root, 'inline-chats.db')
  let clock = TEST_NOW
  const nextNow = () => {
    clock += 1000
    return clock
  }
  if (options.readOnlyInlineDb) {
    const seed = InlineChatDatabase.open(dbPath, { now: nextNow })
    seed.close()
    const raw = new SyncDatabase(dbPath)
    const futureBreaking: SqliteMigration = {
      raisesWriteFloor: true,
      sql: 'ALTER TABLE inline_chat_threads ADD COLUMN future_required TEXT NOT NULL DEFAULT ""'
    }
    migrateSqliteSchema(raw, [...INLINE_CHAT_MIGRATIONS, futureBreaking])
    raw.close()
  }
  const { client: dbWorkerClient, db } = await openInProcessInlineChatDatabase(dbPath, {
    now: nextNow
  })

  const store = await openTestAgentSessionRecordStore(root)
  const journalDatabase = await openTestAgentSessionDatabase(root)
  const openDispatchSessionIds = new Set<string>()
  let forkCopyCounter = 0

  const unused = (): never => {
    throw new Error('unused adapter capability in bridge test')
  }

  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests exercise at-rest creation, journal reads, fork copy, and deletion without spawning external agent CLIs.
  const adapter = {
    supportsCreate: () => true,
    compact: unused,
    changeThreadGoal: unused,
    rewind: unused,
    recoverRewind: unused,
    copyConversation: ({ providerSessionId }: { providerSessionId: string }) => {
      forkCopyCounter += 1
      return Promise.resolve({
        sessionId: `${providerSessionId}-fork-${forkCopyCounter}`,
        filePath: join(root, `fork-${forkCopyCounter}.jsonl`)
      })
    }
  } as unknown as StructuredAgentSessionAdapter

  const augMetadata = structuredAgentRuntimeMetadata('aug')
  const agents = new StructuredAgentRegistry([
    { definition: CLAUDE_STRUCTURED_AGENT, adapter },
    { definition: PI_RPC_AGENT, adapter },
    ...(augMetadata ? [{ definition: augMetadata.definition, adapter }] : [])
  ])

  const host = new StructuredAgentSessionHost({
    agents,
    logger: createStructuredAgentSessionLogger(),
    store,
    adapter,
    journalDatabase,
    claimKeyId: 'inline-bridge-test-key',
    mintSpawnToken: () => 'spawn-unused',
    now: () => TEST_NOW,
    resolveWorkspacePath: (workspaceId) => Promise.resolve(join(root, workspaceId)),
    hasOpenDispatch: (record) => openDispatchSessionIds.has(record.sessionId)
  })
  setStructuredAgentSessionHost(host)

  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: bridge & deleteOrcaChat only call these runtime members; publishStructuredAgentSessionTab throws to enforce tab: null.
  const runtime = {
    ensureStructuredAgentSessionHost: () => Promise.resolve(),
    captureStructuredAgentSessionPresentation: () => null,
    bots: { list: () => [] },
    getOrchestrationDb: () => {
      throw new Error('orchestration db not used in bridge harness')
    },
    publishStructuredAgentSessionTab: () =>
      Promise.reject(new Error('inline-chat must never publish a workspace tab')),
    resolveStructuredAgentSessionCreateIntent: (input: StructuredAgentSessionCreateIntentInput) => {
      const location = worktreeLocation(input.worktree)
      if (input.forkFrom) {
        return resolveStructuredAgentSessionForkIntent({
          host,
          forkFrom: input.forkFrom,
          agent: input.agent,
          location,
          envelope: input.envelope,
          callerKey: input.callerKey
        })
      }
      const accountVariable =
        input.agent === 'pi'
          ? 'PI_CODING_AGENT_DIR'
          : input.agent === 'aug'
            ? 'AUGMENT_CACHE_DIR'
            : 'CLAUDE_CONFIG_DIR'
      const seededOptions =
        input.agent === 'claude' && options.seedClaudePermission
          ? { [AGENT_CHAT_PERMISSION_MODE_OPTION_ID]: options.seedClaudePermission }
          : undefined
      return Promise.resolve({
        envelope: {
          sessionId: input.envelope.sessionId,
          clientOperationId: input.envelope.clientOperationId,
          expectedRuntimeFence: null,
          payloadFingerprint: ''
        },
        location,
        provider: input.agent,
        agent: input.agent,
        accountHome: { variable: accountVariable, path: join(root, `home-${input.agent}`) },
        ...(seededOptions ? { options: seededOptions } : {}),
        runtimeKind: 'native' as const
      })
    }
  } as unknown as OrcaRuntimeService

  const bridge = createInlineChatSessionBridge({
    db,
    runtime,
    ensureHost: () => Promise.resolve(host),
    now: nextNow,
    logger: { warn: () => {} }
  })

  const harness: BridgeHarness = {
    root,
    db,
    dbPath,
    host,
    store,
    runtime,
    bridge,
    openDispatchSessionIds,
    dispose: async () => {
      setStructuredAgentSessionHost(null)
      await host.flushAllStreamedEvents()
      if (db.isOpen()) {
        await db.close()
      }
      dbWorkerClient.dispose()
      await closeTestAgentSessionDatabase(root)
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
  activeHarnesses.push(harness)
  return harness
}

async function appendJournalTurn(
  host: StructuredAgentSessionHost,
  sessionId: string,
  turn: { userId: string; userText: string; assistantId: string; assistantText: string }
): Promise<void> {
  const { journal } = await host.conversation(sessionId)
  const fence = host.deps.store.getRecord(sessionId)!.lease.runtimeFence
  const userBody: AgentJournalMessageItem = {
    kind: 'message',
    role: 'user',
    blocks: [{ type: 'text', text: turn.userText }]
  }
  const assistantBody: AgentJournalMessageItem = {
    kind: 'message',
    role: 'assistant',
    blocks: [{ type: 'text', text: turn.assistantText }]
  }
  await journal.appendItem(
    { provider: 'claude', sessionId: 'claude-src-1', uuid: turn.userId },
    userBody,
    { turnScope: AGENT_JOURNAL_THREAD_SCOPE, fence }
  )
  await journal.appendItem(
    { provider: 'claude', sessionId: 'claude-src-1', uuid: turn.assistantId },
    assistantBody,
    { turnScope: AGENT_JOURNAL_THREAD_SCOPE, fence }
  )
}

const ROOT_WS_A = {
  worktree: 'ws-a',
  currentWorkspaceId: 'ws-a',
  currentWorktreeIdentityKey: WT_A_KEY,
  agent: 'claude' as const
}

describe('InlineChatSessionBridge', () => {
  it('preserves session on future-schema read-only failure and rolls back on writable InlineChatDatabase write failure', async () => {
    const readOnlyHarness = await createBridgeHarness({ readOnlyInlineDb: true })
    const readOnlySessionId = 'session-rollback-ro-1'
    await expect(
      readOnlyHarness.bridge.createRootThread({
        ...ROOT_WS_A,
        target: { kind: 'new-anchor', anchor: anchorInput() },
        sessionId: readOnlySessionId
      })
    ).rejects.toThrow(InlineChatDatabaseReadOnlyError)
    // P1-3 fail-closed rollback: never delete/tombstone against a future-schema read-only inline DB.
    expect(readOnlyHarness.store.getRecord(readOnlySessionId)).not.toBeNull()
    expect(readOnlyHarness.store.listRecords()).toHaveLength(1)
    expect(readOnlyHarness.store.deletedChats.hasSession(readOnlySessionId)).toBe(false)

    const writableHarness = await createBridgeHarness()
    const missingAnchorSessionId = 'session-rollback-missing-anchor-1'
    await expect(
      writableHarness.bridge.createRootThread({
        ...ROOT_WS_A,
        target: { kind: 'existing-anchor', anchorId: 'nonexistent-anchor' },
        sessionId: missingAnchorSessionId
      })
    ).rejects.toThrow(/Inline chat anchor not found/)
    expect(writableHarness.store.getRecord(missingAnchorSessionId)).toBeNull()
    expect(writableHarness.store.listRecords()).toHaveLength(0)
    expect(writableHarness.store.deletedChats.hasSession(missingAnchorSessionId)).toBe(true)
  })

  it('keeps SQLite rows intact when deleteOrcaChat refuses with workers or unavailable, and preserves refused threads during deleteAnchor', async () => {
    const harness = await createBridgeHarness()
    const first = await harness.bridge.createRootThread({
      ...ROOT_WS_A,
      target: { kind: 'new-anchor', anchor: anchorInput() },
      title: 'First thread'
    })
    const second = await harness.bridge.createRootThread({
      ...ROOT_WS_A,
      target: { kind: 'existing-anchor', anchorId: first.anchor.id },
      title: 'Worker-owed thread'
    })

    harness.openDispatchSessionIds.add(second.sessionId)
    const workersRefusal = await harness.bridge.deleteThread(second.thread.id)
    expect(workersRefusal).toEqual({ outcome: 'refused', reason: 'workers' })
    expect(await harness.db.getThreadById(second.thread.id)).not.toBeNull()
    expect(await harness.db.getAnchorById(first.anchor.id)).not.toBeNull()
    expect(harness.store.getRecord(second.sessionId)).not.toBeNull()

    setStructuredAgentSessionHost(null)
    const unavailableRefusal = await harness.bridge.deleteThread(first.thread.id)
    expect(unavailableRefusal).toEqual({ outcome: 'refused', reason: 'unavailable' })
    expect(await harness.db.getThreadById(first.thread.id)).not.toBeNull()
    expect(await harness.db.getAnchorById(first.anchor.id)).not.toBeNull()

    // Re-attach host: deleteAnchor deletes idle thread 1 from both DBs while keeping refused thread 2 and the anchor intact.
    setStructuredAgentSessionHost(harness.host)
    const anchorRefusal = await harness.bridge.deleteAnchor(first.anchor.id)
    expect(anchorRefusal.outcome).toBe('refused')
    if (anchorRefusal.outcome === 'refused') {
      expect(anchorRefusal.reason).toBe('workers')
      expect(anchorRefusal.partiallyDeletedThreads).toHaveLength(1)
    }
    expect(await harness.db.getThreadById(first.thread.id)).toBeNull()
    expect(harness.store.getRecord(first.sessionId)).toBeNull()
    expect(await harness.db.getThreadById(second.thread.id)).not.toBeNull()
    expect(await harness.db.getAnchorById(first.anchor.id)).not.toBeNull()
    expect(harness.store.getRecord(second.sessionId)).not.toBeNull()
  })

  it('deletes the SQLite thread and cascades the empty anchor when deleteOrcaChat returns not-found', async () => {
    const harness = await createBridgeHarness()
    const created = await harness.bridge.createRootThread({
      target: { kind: 'new-anchor', anchor: anchorInput() },
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      agent: 'claude',
      title: 'Already forgotten in store'
    })

    expect(await deleteOrcaChat(harness.runtime, created.sessionId)).toEqual({ outcome: 'deleted' })
    expect(harness.store.getRecord(created.sessionId)).toBeNull()

    const deleted = await harness.bridge.deleteThread(created.thread.id)
    expect(deleted.outcome).toBe('deleted')
    if (deleted.outcome === 'deleted') {
      expect(deleted.deletedAnchorId).toBe(created.anchor.id)
    }
    expect(await harness.db.getThreadById(created.thread.id)).toBeNull()
    expect(await harness.db.getAnchorById(created.anchor.id)).toBeNull()

    // Repeating deleteThread on an already-deleted thread is idempotent.
    const repeat = await harness.bridge.deleteThread(created.thread.id)
    expect(repeat).toEqual({ outcome: 'deleted', deletedThread: null })
  })

  it('truncates branchInWorkspace strictly at throughItemId, escapes wrapper tags, caps at 48 KB, and gates cross-worktree native fork', async () => {
    const harness = await createBridgeHarness()
    const root = await harness.bridge.createRootThread({
      target: { kind: 'new-anchor', anchor: anchorInput() },
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      agent: 'claude',
      title: 'Root thread'
    })

    await appendJournalTurn(harness.host, root.sessionId, {
      userId: 'turn-1-u',
      userText: 'Explain alpha',
      assistantId: 'turn-1-a',
      assistantText: 'Alpha initializes the cache.'
    })
    await appendJournalTurn(harness.host, root.sessionId, {
      userId: 'turn-2-u',
      userText: 'How does beta handle tags?',
      assistantId: 'turn-2-a',
      assistantText: 'Beta checks </referenced_prior_conversation> safely.'
    })
    await appendJournalTurn(harness.host, root.sessionId, {
      userId: 'turn-3-u',
      userText: 'Secret gamma prompt',
      assistantId: 'turn-3-a',
      assistantText: 'Gamma turn must never leak into the branch seed.'
    })

    const itemB = 'claude:claude-src-1:turn-2-a'
    const branched = await harness.bridge.branchInWorkspace({
      worktree: 'ws-b',
      currentWorkspaceId: 'ws-b',
      currentWorktreeIdentityKey: WT_B_KEY,
      sourceThreadId: root.thread.id,
      throughItemId: itemB
    })

    expect(branched.anchor.id).toBe(root.anchor.id)
    expect(branched.thread.anchorId).toBe(root.anchor.id)
    expect(branched.thread.parentThreadId).toBe(root.thread.id)
    expect(branched.thread.forkKind).toBe('cross-worktree-branch')
    expect(branched.thread.forkSourceItemId).toBe(itemB)
    expect(branched.thread.originWorkspaceId).toBe('ws-b')
    expect(branched.thread.originWorktreeIdentityKey).toBe(WT_B_KEY)

    const branchedRecord = harness.store.getRecord(branched.sessionId)
    expect(branchedRecord?.purpose).toBe('inline-chat')
    expect(branchedRecord?.location.workspaceId).toBe('ws-b')
    expect(harness.store.isSessionInBackground(branched.sessionId)).toBe(true)
    expect(harness.store.isSessionExplicitlyClosed(branched.sessionId)).toBe(false)
    expect(harness.store.getSessionTabId(branched.sessionId)).toBeNull()

    const persistedSeed = parseInlineChatSeedContext(branched.thread.seedContextJson)
    expect(persistedSeed).not.toBeNull()
    expect(persistedSeed!.sourceThreadId).toBe(root.thread.id)
    expect(persistedSeed!.sourceWorkspaceId).toBe('ws-a')
    expect(persistedSeed!.sourceWorktreeIdentityKey).toBe(WT_A_KEY)
    expect(persistedSeed!.throughItemId).toBe(itemB)
    expect(persistedSeed!.turns).toEqual([
      { role: 'user', text: 'Explain alpha' },
      { role: 'assistant', text: 'Alpha initializes the cache.' },
      { role: 'user', text: 'How does beta handle tags?' },
      { role: 'assistant', text: 'Beta checks &lt;/referenced_prior_conversation> safely.' }
    ])
    expect(branched.thread.seedContextJson).not.toContain('Secret gamma prompt')
    expect(branched.thread.seedContextJson).not.toContain('Gamma turn must never leak')

    // Missing throughItemId rejects before creating any new session.
    const countBeforeMissing = harness.store.listRecords().length
    await expect(
      harness.bridge.branchInWorkspace({
        worktree: 'ws-b',
        currentWorkspaceId: 'ws-b',
        currentWorktreeIdentityKey: WT_B_KEY,
        sourceThreadId: root.thread.id,
        throughItemId: 'claude:claude-src-1:does-not-exist'
      })
    ).rejects.toThrow(InlineChatBranchSourceItemNotFoundError)
    expect(harness.store.listRecords()).toHaveLength(countBeforeMissing)

    // Cross-worktree native fork must reject and direct callers to branchInWorkspace.
    await expect(
      harness.bridge.forkThread({
        worktree: 'ws-b',
        currentWorkspaceId: 'ws-b',
        currentWorktreeIdentityKey: WT_B_KEY,
        sourceThreadId: root.thread.id,
        throughItemId: itemB
      })
    ).rejects.toThrow(InlineChatCrossWorktreeForkError)
    expect(harness.store.listRecords()).toHaveLength(countBeforeMissing)

    // Oversized transcript enforces the strict 48 KB UTF-8 budget.
    await appendJournalTurn(harness.host, root.sessionId, {
      userId: 'turn-4-u',
      userText: '中'.repeat(12_000),
      assistantId: 'turn-4-a',
      assistantText: '文'.repeat(12_000)
    })
    const cappedBranch = await harness.bridge.branchInWorkspace({
      worktree: 'ws-b',
      currentWorkspaceId: 'ws-b',
      currentWorktreeIdentityKey: WT_B_KEY,
      sourceThreadId: root.thread.id
    })
    expect(cappedBranch.seedTruncated).toBe(true)
    const cappedFormatted = formatReferencedPriorConversation(cappedBranch.seedContext.turns)
    expect(cappedFormatted.byteLength).toBeLessThanOrEqual(MAX_INLINE_CHAT_PRIOR_CONVERSATION_BYTES)
    expect(cappedFormatted.body.endsWith('[...prior conversation truncated at 48 KB]')).toBe(true)
  })

  it('performs same-worktree native fork inheriting delivered_instructions_key with the forked chain head root ID', async () => {
    const harness = await createBridgeHarness()
    const root = await harness.bridge.createRootThread({
      target: { kind: 'new-anchor', anchor: anchorInput() },
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      agent: 'claude',
      title: 'Root fork source'
    })

    const existing = harness.store.getRecord(root.sessionId)!
    const reserved = await harness.store.reserveOwner({
      sessionId: root.sessionId,
      location: existing.location,
      provider: 'claude',
      accountHome: existing.accountHome,
      purpose: 'inline-chat',
      expectedFence: existing.lease.runtimeFence,
      spawnToken: 'spawn-proof-1',
      claimKeyId: 'inline-bridge-test-key',
      handoffOperationId: null,
      probe: { outcome: 'pid-absent' },
      operation: {
        callerKey: 'inline-chat:test',
        operationId: `${TEST_NOW}-00000000000000000000000000000001`,
        fingerprint: 'f'.repeat(64)
      },
      now: TEST_NOW + 5000
    })
    const liveFence = reserved.record.lease.runtimeFence
    await harness.store.updateRecord(root.sessionId, {
      kind: 'provider-handle',
      args: {
        fence: liveFence,
        link: {
          linkId: 'link-src-1',
          handle: claudeProviderHandle('claude-src-1', null),
          origin: 'created',
          mintedAtFence: liveFence,
          observedAt: TEST_NOW + 5000
        },
        now: TEST_NOW + 5000
      }
    })
    await harness.store.updateRecord(root.sessionId, {
      kind: 'evict',
      args: {
        expectedFence: liveFence,
        probe: { outcome: 'pid-absent' },
        now: TEST_NOW + 5000
      }
    })
    await appendJournalTurn(harness.host, root.sessionId, {
      userId: 'u1',
      userText: 'First question',
      assistantId: 'a1',
      assistantText: 'First answer'
    })
    const deliveredKey = 'a'.repeat(64)
    await harness.db.updateThreadDeliveredInstructions(
      root.thread.id,
      deliveredKey,
      JSON.stringify({
        provider: 'claude',
        providerContextBoundary: null,
        rewind: null,
        handleRootId: 'claude:"claude-src-1"'
      })
    )

    const forked = await harness.bridge.forkThread({
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      sourceThreadId: root.thread.id,
      throughItemId: 'claude:claude-src-1:a1'
    })

    expect(forked.thread.anchorId).toBe(root.anchor.id)
    expect(forked.thread.parentThreadId).toBe(root.thread.id)
    expect(forked.thread.forkKind).toBe('native-fork')
    expect(forked.thread.forkSourceItemId).toBe('claude:claude-src-1:a1')
    expect(forked.thread.deliveredInstructionsKey).toBe(deliveredKey)
    expect(JSON.parse(forked.thread.deliveredInstructionsContext!)).toEqual({
      provider: 'claude',
      providerContextBoundary: null,
      rewind: null,
      handleRootId: 'claude:"claude-src-1-fork-1"'
    })

    const forkedRecord = harness.store.getRecord(forked.sessionId)
    expect(forkedRecord?.purpose).toBe('inline-chat')
    expect(harness.store.isSessionInBackground(forked.sessionId)).toBe(true)
    expect(harness.store.isSessionExplicitlyClosed(forked.sessionId)).toBe(false)
    expect(harness.store.getSessionTabId(forked.sessionId)).toBeNull()

    // Stale deliveredInstructionsContext (mismatched handleRootId) must not inherit deliveredInstructionsKey.
    await harness.db.updateThreadDeliveredInstructions(
      root.thread.id,
      deliveredKey,
      JSON.stringify({
        provider: 'claude',
        providerContextBoundary: null,
        rewind: null,
        handleRootId: 'claude:"stale-root-id"'
      })
    )
    const staleFork = await harness.bridge.forkThread({
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      sourceThreadId: root.thread.id,
      throughItemId: 'claude:claude-src-1:a1'
    })
    expect(staleFork.thread.deliveredInstructionsKey).toBeNull()
    expect(staleFork.thread.deliveredInstructionsContext).toBeNull()

    // Full deleteAnchor removes root and both forked sessions across both DBs.
    const anchorDeleted = await harness.bridge.deleteAnchor(root.anchor.id)
    expect(anchorDeleted.outcome).toBe('deleted')
    if (anchorDeleted.outcome === 'deleted') {
      expect(anchorDeleted.deletedAnchorId).toBe(root.anchor.id)
    }
    expect(await harness.db.getAnchorById(root.anchor.id)).toBeNull()
    expect(harness.store.getRecord(root.sessionId)).toBeNull()
    expect(harness.store.getRecord(forked.sessionId)).toBeNull()
    expect(harness.store.getRecord(staleFork.sessionId)).toBeNull()
  })

  it('omits permissionMode and reports supportsPermissionMode=false for pi/aug while defaulting claude to ask', async () => {
    const harness = await createBridgeHarness({ seedClaudePermission: 'full-access' })

    const piCreated = await harness.bridge.createRootThread({
      target: { kind: 'new-anchor', anchor: anchorInput({ anchorFilePath: 'src/pi.ts' }) },
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      agent: 'pi',
      permissionMode: 'ask'
    })
    expect(piCreated.supportsPermissionMode).toBe(false)
    expect(piCreated.permissionMode).toBeUndefined()
    const piRecord = harness.store.getRecord(piCreated.sessionId)
    expect(piRecord?.purpose).toBe('inline-chat')
    expect(piRecord?.permissionMode).toBeUndefined()
    expect(harness.store.isSessionInBackground(piCreated.sessionId)).toBe(true)

    const augCreated = await harness.bridge.createRootThread({
      target: { kind: 'new-anchor', anchor: anchorInput({ anchorFilePath: 'src/aug.ts' }) },
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      agent: 'aug'
    })
    expect(augCreated.supportsPermissionMode).toBe(false)
    expect(augCreated.permissionMode).toBeUndefined()
    expect(harness.store.getRecord(augCreated.sessionId)?.permissionMode).toBeUndefined()

    const claudeCreated = await harness.bridge.createRootThread({
      target: { kind: 'new-anchor', anchor: anchorInput({ anchorFilePath: 'src/claude.ts' }) },
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      agent: 'claude'
    })
    expect(claudeCreated.supportsPermissionMode).toBe(true)
    expect(claudeCreated.permissionMode).toBe('ask')
    const claudeRecord = harness.store.getRecord(claudeCreated.sessionId)
    expect(claudeRecord?.purpose).toBe('inline-chat')
    expect(claudeRecord?.permissionMode).toBe('ask')
    expect(harness.store.isSessionInBackground(claudeCreated.sessionId)).toBe(true)
    expect(harness.store.isSessionExplicitlyClosed(claudeCreated.sessionId)).toBe(false)
    expect(harness.store.getSessionTabId(claudeCreated.sessionId)).toBeNull()
  })

  it('preserves committed sessions on idempotency replay against a closed DB and returns existing threads on healthy replay', async () => {
    const harness = await createBridgeHarness()
    const rootInput = {
      target: { kind: 'new-anchor' as const, anchor: anchorInput() },
      worktree: 'ws-a',
      currentWorkspaceId: 'ws-a',
      currentWorktreeIdentityKey: WT_A_KEY,
      agent: 'claude' as const,
      sessionId: 'session-replay-root-1',
      clientOperationId: `${TEST_NOW}-00000000000000000000000000000010`,
      title: 'Replay root'
    }
    const created = await harness.bridge.createRootThread(rootInput)
    expect(created.replayed).toBe(false)

    const replayed = await harness.bridge.createRootThread(rootInput)
    expect(replayed.replayed).toBe(true)
    expect(replayed.thread.id).toBe(created.thread.id)
    expect(replayed.anchor.id).toBe(created.anchor.id)

    await appendJournalTurn(harness.host, created.sessionId, {
      userId: 'r-u1',
      userText: 'Initial turn',
      assistantId: 'r-a1',
      assistantText: 'Initial answer'
    })
    const branchInput = {
      worktree: 'ws-b',
      currentWorkspaceId: 'ws-b',
      currentWorktreeIdentityKey: WT_B_KEY,
      sourceThreadId: created.thread.id,
      sessionId: 'session-replay-branch-1',
      clientOperationId: `${TEST_NOW}-00000000000000000000000000000011`
    }
    const firstBranch = await harness.bridge.branchInWorkspace(branchInput)
    expect(firstBranch.replayed).toBe(false)

    // Append another turn after the branch; replay must return the persisted seedContext from SQLite.
    await appendJournalTurn(harness.host, created.sessionId, {
      userId: 'r-u2',
      userText: 'Later turn after branch',
      assistantId: 'r-a2',
      assistantText: 'Later answer'
    })
    const replayedBranch = await harness.bridge.branchInWorkspace(branchInput)
    expect(replayedBranch.replayed).toBe(true)
    expect(replayedBranch.thread.id).toBe(firstBranch.thread.id)
    expect(replayedBranch.seedContext).toEqual(firstBranch.seedContext)

    // Replay against a closed inline-chats.db must propagate the read error WITHOUT deleting the Orca session.
    await harness.db.close()
    await expect(harness.bridge.createRootThread(rootInput)).rejects.toThrow(/closed/i)
    expect(harness.store.getRecord(created.sessionId)).not.toBeNull()
    expect(harness.store.deletedChats.hasSession(created.sessionId)).toBe(false)
  })

  it('withdraws firstMessage before delivery and rolls back session on SQLite failure, and slices emoji titles by codepoints', async () => {
    const readOnlyHarness = await createBridgeHarness({ readOnlyInlineDb: true })
    const sessionId = 'session-first-msg-ro-1'
    const clientMessageId = 'first-msg-withdrawn-1'
    const firstMessage = {
      clientMessageId,
      body: {
        kind: 'message' as const,
        role: 'user' as const,
        blocks: [{ type: 'text' as const, text: '🚀'.repeat(65) }]
      }
    }

    await expect(
      readOnlyHarness.bridge.createRootThread({
        ...ROOT_WS_A,
        target: { kind: 'new-anchor', anchor: anchorInput() },
        sessionId,
        firstMessage
      })
    ).rejects.toThrow(InlineChatDatabaseReadOnlyError)
    expect(isWithheldOpeningMessage(clientMessageId)).toBe(true)
    expect(readOnlyHarness.store.getRecord(sessionId)).not.toBeNull()
    expect(readOnlyHarness.store.deletedChats.hasSession(sessionId)).toBe(false)

    // Writable DB write failure still withdraws firstMessage AND rolls back + tombstones the session.
    const writableHarness = await createBridgeHarness()
    const writableSessionId = 'session-first-msg-missing-anchor-1'
    const writableClientMessageId = 'first-msg-withdrawn-writable-1'
    await expect(
      writableHarness.bridge.createRootThread({
        ...ROOT_WS_A,
        target: { kind: 'existing-anchor', anchorId: 'nonexistent-anchor' },
        sessionId: writableSessionId,
        firstMessage: { ...firstMessage, clientMessageId: writableClientMessageId }
      })
    ).rejects.toThrow(/Inline chat anchor not found/)
    expect(isWithheldOpeningMessage(writableClientMessageId)).toBe(true)
    expect(writableHarness.store.getRecord(writableSessionId)).toBeNull()
    expect(writableHarness.store.deletedChats.hasSession(writableSessionId)).toBe(true)

    const derivedEmojiTitle = deriveInlineChatInitialTitle(firstMessage)
    expect([...derivedEmojiTitle]).toHaveLength(60)
    expect(derivedEmojiTitle.isWellFormed()).toBe(true)
  })

  it('preserves Thread B turns across multi-hop branchInWorkspace (A -> B -> C), strips prior notices, and excludes rejected submissions', async () => {
    const harness = await createBridgeHarness()
    const threadA = await harness.bridge.createRootThread({
      ...ROOT_WS_A,
      target: { kind: 'new-anchor', anchor: anchorInput() },
      title: 'Thread A'
    })
    await appendJournalTurn(harness.host, threadA.sessionId, {
      userId: 'a-u1',
      userText: 'A1 '.repeat(6_000),
      assistantId: 'a-a1',
      assistantText: 'R1 '.repeat(14_000)
    })

    const threadB = await harness.bridge.branchInWorkspace({
      worktree: 'ws-b',
      currentWorkspaceId: 'ws-b',
      currentWorktreeIdentityKey: WT_B_KEY,
      sourceThreadId: threadA.thread.id
    })
    expect(threadB.seedTruncated).toBe(true)

    // Add a rejected orca:* submission plus two valid turns and one post-cut turn on Thread B.
    const { journal: journalB } = await harness.host.conversation(threadB.sessionId)
    const fenceB = harness.store.getRecord(threadB.sessionId)!.lease.runtimeFence
    const rejectedBody: AgentJournalMessageItem = {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Rejected prompt must not leak' }]
    }
    await journalB.appendSubmission({
      clientMessageId: 'rejected-b-1',
      fence: fenceB,
      origin: 'client',
      body: rejectedBody,
      payloadFingerprint: agentSessionSendBodyFingerprint(threadB.sessionId, rejectedBody)
    })
    await journalB.resolveDispatch({
      clientMessageId: 'rejected-b-1',
      state: 'rejected',
      ...agentSessionFailureWords(agentSessionFailureFact('cancelled'), { surface: 'rejection' }),
      fence: fenceB,
      recovered: true
    })
    await appendJournalTurn(harness.host, threadB.sessionId, {
      userId: 'b-u1',
      userText: 'Thread B turn 1 question',
      assistantId: 'b-a1',
      assistantText: 'Thread B turn 1 answer'
    })
    await appendJournalTurn(harness.host, threadB.sessionId, {
      userId: 'b-u2',
      userText: 'Thread B turn 2 question',
      assistantId: 'b-a2',
      assistantText: 'Thread B turn 2 answer'
    })
    await appendJournalTurn(harness.host, threadB.sessionId, {
      userId: 'b-u3',
      userText: 'Thread B post-cut secret',
      assistantId: 'b-a3',
      assistantText: 'Thread B post-cut answer'
    })

    const threadC = await harness.bridge.branchInWorkspace({
      worktree: 'ws-c',
      currentWorkspaceId: 'ws-c',
      currentWorktreeIdentityKey: 'wt2:local:worktree-c',
      sourceThreadId: threadB.thread.id,
      throughItemId: 'claude:claude-src-1:b-a2'
    })

    expect(threadC.seedTruncated).toBe(true)
    const formattedC = formatReferencedPriorConversation(threadC.seedContext.turns)
    expect(formattedC.truncated).toBe(false)
    expect(formattedC.byteLength).toBeLessThanOrEqual(MAX_INLINE_CHAT_PRIOR_CONVERSATION_BYTES)
    expect(formattedC.body).toContain('Thread B turn 1 question')
    expect(formattedC.body).toContain('Thread B turn 2 answer')
    expect(formattedC.body).not.toContain('Thread B post-cut secret')
    expect(formattedC.body).not.toContain('Rejected prompt must not leak')
    // Exactly one trailing truncation notice, never embedded mid-transcript.
    const noticeMatches = formattedC.body.match(/\[\.\.\.prior conversation truncated at 48 KB\]/g)
    expect(noticeMatches).toHaveLength(1)
    expect(formattedC.body.endsWith('[...prior conversation truncated at 48 KB]')).toBe(true)
  })
})
