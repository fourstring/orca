import { rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import {
  agentSessionProviderHandleKey,
  claudeProviderHandle,
  codexProviderHandle
} from '../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { encodeAgentSessionRecord } from '../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import {
  searchHit,
  searchResults
} from '../../../shared/ai-vault/search/ai-vault-search-test-fixture'
import { buildOrcaJournalSessionPath } from '../../../shared/ai-vault/session-display/orca-journal-session-path'
import { setSharedInlineChatDbWorkerFactory } from '../../inline-chat/db-worker/inline-chat-db-worker-client'
import { handleInlineChatDbRequest } from '../../inline-chat/db-worker/inline-chat-db-worker-entry'
import type { InlineChatDbWorkerRequest } from '../../inline-chat/db-worker/inline-chat-db-worker-protocol'
import { installInProcessInlineChatDbWorker } from '../../inline-chat/db-worker/inline-chat-db-worker.test-fixture'
import {
  invalidateInlineChatProviderHandleIndex,
  isInlineChatTranscriptProtected,
  resetInlineChatProviderHandleIndexForTests
} from '../../inline-chat/inline-chat-provider-handle-index'
import { inProcessWorker } from '../../worker-threads/in-process-worker.test-fixture'
import { JOURNAL_DOMAIN_SCHEMA_001 } from '../../native-chat/agent-session-journal/database/journal-domain-schema-001'
import { journalDomainDatabasePath } from '../../native-chat/agent-session-journal/database/journal-host-database'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { getProfileUserDataPath } from '../../orca-profiles/profile-storage-paths'
import { withR14TabStore } from '../../inline-chat/inline-chat-git-rename-tracker.test-fixture'
import { R14_TAB_CHATS } from '../../inline-chat/inline-chat-trunk-keep-alive.test-fixture'
import { makeTabReserveRequest } from '../../inline-chat/inline-chat-turn-context.test-fixture'
import { assertAllCleanupViewsUnverified } from '../../inline-chat/inline-chat-uncommitted-promoter.test-fixture'
import {
  TAB_ID_TAKEN,
  tabRefusalOf
} from '../../native-chat/agent-session-wire/host/testing/structured-agent-session-rest-test-rig.test-fixture'
import { agentSessionTabIndexMayHold } from '../../runtime/agent-session/records/agent-session-tab-index-holds'
import { AgentSessionRecordsChanged } from '../../runtime/agent-session/records/agent-session-records-changed'
import type { AgentSessionStoreState } from '../../runtime/agent-session/records/agent-session-store-state'
import SyncDatabase from '../../sqlite/sync-database'
import { readOrcaJournalDiscoveryRows } from '../scanners/orca-journal/session-scanner-orca-journal-sqlite-dispatch'
import { parseOrcaJournalSqliteSession } from '../scanners/orca-journal/session-scanner-orca-journal-sqlite-read'
import { cursorChatAcpSessions } from './cursor-chat-acp-sessions'
import { historyRowOwnershipLookup } from './history-row-ownership-lookup'
import {
  assertLegacyAiVaultResumeCommandAllowed,
  finalizeUnprojectedSearchResponse,
  OPENS_EVERY_STRUCTURED_CHAT,
  projectStructuredAiVaultSearchResponse,
  projectStructuredAiVaultSessions
} from './structured-session-ownership'
import {
  codexChatHolding,
  historySession,
  installChats,
  installOwnership,
  listResult,
  PROVIDER_SESSION
} from './structured-session-ownership.test-support'

let restoreInlineChatWorker: (() => void) | null = null

beforeAll(() => {
  restoreInlineChatWorker = installInProcessInlineChatDbWorker()
})

afterAll(() => {
  restoreInlineChatWorker?.()
  restoreInlineChatWorker = null
})

// The host is process-wide: a shared test runner must not hand this partial one to the next file.
afterEach(() => {
  setStructuredAgentSessionHost(null)
  const dbPath = journalDomainDatabasePath(getProfileUserDataPath())
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmSync(`${dbPath}${suffix}`, { force: true })
  }
  resetInlineChatProviderHandleIndexForTests()
})

it.each([
  // The line Session History copies for a real-home Codex session.
  `cd '/repo' && env -u CODEX_HOME -u ORCA_CODEX_HOME codex 'resume' '${PROVIDER_SESSION}'`,
  `sudo -u dev codex resume ${PROVIDER_SESSION}`
])('refuses an owned resume behind launcher options: %s', async (command) => {
  installOwnership()

  await expect(
    assertLegacyAiVaultResumeCommandAllowed(command, async () => undefined)
  ).rejects.toThrow('agent_session_conflict')
})

it('lists a Cursor ACP session only as its owning chat, previewed from the last turn', async () => {
  const owned = '6f1c2a54-0d4e-4c55-9a7e-2b8f0c1d3e4a'
  installOwnership({
    handle: { transport: 'acp', agent: 'cursor', nativeId: owned },
    providerSessionId: owned,
    lastTurn: {
      state: 'settled',
      at: Date.parse('2026-11-20T09:30:00.000Z'),
      prompt: 'Fix the build',
      reply: 'Fixed.'
    }
  })
  const acpRow = (sessionId: string) =>
    historySession({
      id: `local:cursor:${sessionId}`,
      agent: 'cursor',
      sessionId,
      filePath: `/home/ada/.cursor/acp-sessions/${sessionId}/store.db`,
      messageCount: 0,
      resumeCommand: ''
    })
  const result = await projectStructuredAiVaultSessions(
    {
      ...listResult(),
      sessions: [
        acpRow(owned),
        // Forgotten since the scan.
        acpRow('aaaaaaaa-0000-4000-8000-000000000000'),
        // A runtime host projected its own chat's row before this one restamped it.
        {
          ...acpRow('bbbbbbbb-0000-4000-8000-000000000000'),
          executionHostId: 'runtime:remote',
          structuredSession: { sessionId: 'remote-chat', workspaceId: 'remote-workspace' }
        }
      ]
    },
    OPENS_EVERY_STRUCTURED_CHAT
  )

  expect(result.sessions).toEqual([
    expect.objectContaining({
      sessionId: owned,
      structuredSession: { sessionId: 'session-alpha', workspaceId: 'workspace-1' },
      previewMessages: [
        { role: 'user', text: 'Fix the build', timestamp: '2026-11-20T09:30:00.000Z' },
        { role: 'assistant', text: 'Fixed.', timestamp: '2026-11-20T09:30:00.000Z' }
      ]
    }),
    expect.objectContaining({ sessionId: 'bbbbbbbb-0000-4000-8000-000000000000' })
  ])
})

it('lists a chat that holds a rewound-away conversation once, as its head', async () => {
  const original = '019fd532-7c11-7a90-b6de-4e1a2c3d5f61'
  const rewound = '019fd532-7c11-7a90-b6de-4e1a2c3d5f62'
  installChats([codexChatHolding('chat-1', [original, rewound])])
  const row = (sessionId: string) =>
    historySession({
      id: `local:codex:${sessionId}`,
      sessionId,
      filePath: `/sessions/rollout-${sessionId}.jsonl`
    })

  const result = await projectStructuredAiVaultSessions(
    { ...listResult(), sessions: [row(original), row(rewound)] },
    OPENS_EVERY_STRUCTURED_CHAT
  )

  expect(result.sessions).toEqual([
    expect.objectContaining({
      sessionId: rewound,
      structuredSession: { sessionId: 'chat-1', workspaceId: 'workspace-1' }
    })
  ])
  // Show more still sees a full scan.
  expect(result.hiddenRowCount).toBe(1)
})

function persistedRecord(
  sessionId: string,
  provider: 'codex' | 'claude',
  nativeIds: readonly string[],
  purpose?: 'inline-chat'
): AgentSessionRecord {
  const lease = agentSessionLeaseFixture({ sessionId })
  const base = agentSessionRecordFixture(lease)
  const handles = nativeIds.map((nativeId) =>
    provider === 'claude' ? claudeProviderHandle(nativeId, null) : codexProviderHandle(nativeId)
  )
  return {
    ...base,
    sessionId,
    provider,
    ...(purpose ? { purpose } : {}),
    providerHandleChain: handles.map((handle, index) => ({
      ...base.providerHandleChain[0]!,
      linkId: `${sessionId}-${index}`,
      ...(index > 0
        ? {
            origin: 'forked' as const,
            forkedFromKey: agentSessionProviderHandleKey(handles[index - 1]!)
          }
        : {}),
      handle
    })),
    lease
  }
}

function writeDomainRecords(dbPath: string, records: readonly AgentSessionRecord[]): void {
  const db = new SyncDatabase(dbPath)
  try {
    db.exec(JOURNAL_DOMAIN_SCHEMA_001)
    const upsert = db.prepare(
      'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET record_json = excluded.record_json'
    )
    for (const record of records) {
      upsert.run(record.sessionId, JSON.stringify(encodeAgentSessionRecord(record)))
    }
  } finally {
    db.close()
  }
}

function emptyStoreState(records: readonly AgentSessionRecord[]): AgentSessionStoreState {
  return {
    records: new Map(records.map((record) => [record.sessionId, record])),
    operations: new Map(),
    retiredClaimKeys: [],
    unreadableRecords: new Map(),
    sessionTabs: null
  }
}

it('excludes inline-chat sessions from AI Vault list and search without an installed host and invalidates immediately on new handle links', async () => {
  setStructuredAgentSessionHost(null)
  expect(historyRowOwnershipLookup()).toBeNull()

  const userDataPath = getProfileUserDataPath()
  const domainDbPath = journalDomainDatabasePath(userDataPath)
  const inlineCodexA = '019fd532-7c11-7a90-b6de-4e1a2c3d5f71'
  const inlineCodexB = '019fd532-7c11-7a90-b6de-4e1a2c3d5f72'
  const inlineClaudeA = '019fd532-7c11-7a90-b6de-4e1a2c3d5f73'
  const ordinaryCodex = '019fd532-7c11-7a90-b6de-4e1a2c3d5f74'

  const initialInlineCodex = persistedRecord(
    'inline-codex-a',
    'codex',
    [inlineCodexA],
    'inline-chat'
  )
  const initialInlineClaude = persistedRecord(
    'inline-claude-a',
    'claude',
    [inlineClaudeA],
    'inline-chat'
  )
  const ordinaryRecord = persistedRecord('ordinary-codex-a', 'codex', [ordinaryCodex])
  writeDomainRecords(domainDbPath, [initialInlineCodex, initialInlineClaude, ordinaryRecord])
  const pinnedTime = new Date('2026-08-11T00:00:00.000Z')
  utimesSync(domainDbPath, pinnedTime, pinnedTime)
  const pinnedStat = statSync(domainDbPath, { bigint: true })

  const codexRow = (sessionId: string) =>
    historySession({
      id: `local:codex:${sessionId}`,
      agent: 'codex',
      sessionId,
      filePath: `/sessions/rollout-${sessionId}.jsonl`
    })
  const claudeRow = (sessionId: string) =>
    historySession({
      id: `local:claude:${sessionId}`,
      agent: 'claude',
      sessionId,
      filePath: `/claude/projects/-repo/${sessionId}.jsonl`
    })
  const makeSearch = (items: readonly { agent: 'codex' | 'claude'; sessionId: string }[]) => ({
    ...searchResults(),
    hits: items.map(({ agent, sessionId }) => ({
      ...searchHit(),
      agent,
      sessionId,
      source: {
        presence: 'present' as const,
        filePath:
          agent === 'claude'
            ? `/claude/projects/-repo/${sessionId}.jsonl`
            : `/sessions/rollout-${sessionId}.jsonl`
      }
    }))
  })

  // Initial read populates the host-independent index cache.
  const firstList = await projectStructuredAiVaultSessions(
    {
      ...listResult(),
      sessions: [
        codexRow(inlineCodexA),
        codexRow(inlineCodexB),
        claudeRow(inlineClaudeA),
        codexRow(ordinaryCodex)
      ]
    },
    OPENS_EVERY_STRUCTURED_CHAT
  )
  expect(firstList.sessions.map((session) => session.sessionId)).toEqual([
    inlineCodexB,
    ordinaryCodex
  ])
  expect(firstList.hiddenRowCount).toBe(2)

  const firstSearch = await projectStructuredAiVaultSearchResponse(
    makeSearch([
      { agent: 'codex', sessionId: inlineCodexA },
      { agent: 'codex', sessionId: inlineCodexB },
      { agent: 'claude', sessionId: inlineClaudeA },
      { agent: 'codex', sessionId: ordinaryCodex }
    ]),
    OPENS_EVERY_STRUCTURED_CHAT
  )
  expect(firstSearch.kind).toBe('results')
  if (firstSearch.kind === 'results') {
    expect(firstSearch.hits.map((hit) => hit.sessionId)).toEqual([inlineCodexB, ordinaryCodex])
  }

  // Update handle chain in-place and restore the exact whole-second timestamp so file stamp is unchanged.
  const updatedInlineCodex = persistedRecord(
    'inline-codex-a',
    'codex',
    [inlineCodexA, inlineCodexB],
    'inline-chat'
  )
  const db = new SyncDatabase(domainDbPath)
  try {
    db.prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?').run(
      JSON.stringify(encodeAgentSessionRecord(updatedInlineCodex)),
      updatedInlineCodex.sessionId
    )
  } finally {
    db.close()
  }
  utimesSync(domainDbPath, pinnedTime, pinnedTime)
  const updatedStat = statSync(domainDbPath, { bigint: true })
  expect(updatedStat.size).toBe(pinnedStat.size)
  expect(updatedStat.mtimeNs).toBe(pinnedStat.mtimeNs)

  // Even before store-commit invalidation, snapshotStamp detects the equal-mtime SQLite header change and hides inlineCodexB immediately.
  const freshBeforeInvalidation = await projectStructuredAiVaultSessions(
    {
      ...listResult(),
      sessions: [
        codexRow(inlineCodexA),
        codexRow(inlineCodexB),
        claudeRow(inlineClaudeA),
        codexRow(ordinaryCodex)
      ]
    },
    OPENS_EVERY_STRUCTURED_CHAT
  )
  expect(freshBeforeInvalidation.sessions.map((session) => session.sessionId)).toEqual([
    ordinaryCodex
  ])
  expect(freshBeforeInvalidation.hiddenRowCount).toBe(3)

  // Store commit notification invalidates the cached index immediately for the next list & search.
  const recordsChanged = new AgentSessionRecordsChanged()
  recordsChanged.notify(
    {
      records: {
        upsert: [
          [
            updatedInlineCodex.sessionId,
            JSON.stringify(encodeAgentSessionRecord(updatedInlineCodex))
          ]
        ],
        remove: []
      },
      operations: { upsert: [], remove: [] },
      retiredClaimKeys: null,
      sessionTabs: null
    },
    emptyStoreState([initialInlineCodex]),
    emptyStoreState([updatedInlineCodex]),
    userDataPath
  )

  const afterList = await projectStructuredAiVaultSessions(
    {
      ...listResult(),
      sessions: [
        codexRow(inlineCodexA),
        codexRow(inlineCodexB),
        claudeRow(inlineClaudeA),
        codexRow(ordinaryCodex)
      ]
    },
    OPENS_EVERY_STRUCTURED_CHAT
  )
  expect(afterList.sessions.map((session) => session.sessionId)).toEqual([ordinaryCodex])
  expect(afterList.hiddenRowCount).toBe(3)

  const afterSearch = await projectStructuredAiVaultSearchResponse(
    makeSearch([
      { agent: 'codex', sessionId: inlineCodexA },
      { agent: 'codex', sessionId: inlineCodexB },
      { agent: 'claude', sessionId: inlineClaudeA },
      { agent: 'codex', sessionId: ordinaryCodex }
    ]),
    OPENS_EVERY_STRUCTURED_CHAT
  )
  expect(afterSearch.kind).toBe('results')
  if (afterSearch.kind === 'results') {
    expect(afterSearch.hits.map((hit) => hit.sessionId)).toEqual([ordinaryCodex])
  }
})

it('excludes inline-chat sessions from AI Vault list and search when the host is installed', async () => {
  const inlineThread = '019fd532-7c11-7a90-b6de-4e1a2c3d5f81'
  const ordinaryThread = '019fd532-7c11-7a90-b6de-4e1a2c3d5f82'
  const inlineChat = {
    ...codexChatHolding('inline-chat-1', [inlineThread]),
    purpose: 'inline-chat' as const
  }
  const ordinaryChat = codexChatHolding('ordinary-chat-1', [ordinaryThread])
  installChats([inlineChat, ordinaryChat])

  const row = (sessionId: string) =>
    historySession({
      id: `local:codex:${sessionId}`,
      sessionId,
      filePath: `/sessions/rollout-${sessionId}.jsonl`
    })

  const listed = await projectStructuredAiVaultSessions(
    { ...listResult(), sessions: [row(inlineThread), row(ordinaryThread)] },
    OPENS_EVERY_STRUCTURED_CHAT
  )
  expect(listed.sessions).toEqual([
    expect.objectContaining({
      sessionId: ordinaryThread,
      structuredSession: { sessionId: 'ordinary-chat-1', workspaceId: 'workspace-1' }
    })
  ])
  expect(listed.hiddenRowCount).toBe(1)

  const searched = await projectStructuredAiVaultSearchResponse(
    {
      ...searchResults(),
      hits: [
        {
          ...searchHit(),
          agent: 'codex',
          sessionId: inlineThread,
          source: { presence: 'present', filePath: `/sessions/rollout-${inlineThread}.jsonl` }
        },
        {
          ...searchHit(),
          agent: 'codex',
          sessionId: ordinaryThread,
          source: { presence: 'present', filePath: `/sessions/rollout-${ordinaryThread}.jsonl` }
        }
      ]
    },
    OPENS_EVERY_STRUCTURED_CHAT
  )
  expect(searched.kind).toBe('results')
  if (searched.kind === 'results') {
    expect(searched.hits).toEqual([
      expect.objectContaining({
        sessionId: ordinaryThread,
        structuredSession: { sessionId: 'ordinary-chat-1', workspaceId: 'workspace-1' }
      })
    ])
  }
})

it('excludes purpose=inline-chat rows from Orca journal SQL discovery and parsing', () => {
  const domainDbPath = journalDomainDatabasePath(getProfileUserDataPath())
  const inlineRecord = persistedRecord(
    'inline-journal-1',
    'codex',
    ['019fd532-7c11-7a90-b6de-4e1a2c3d5f91'],
    'inline-chat'
  )
  const ordinaryRecord = persistedRecord('ordinary-journal-1', 'codex', [
    '019fd532-7c11-7a90-b6de-4e1a2c3d5f92'
  ])
  writeDomainRecords(domainDbPath, [inlineRecord, ordinaryRecord])
  const db = new SyncDatabase(domainDbPath)
  try {
    for (const record of [inlineRecord, ordinaryRecord]) {
      db.prepare(
        `INSERT INTO journal_chat_state(session_id, workspace_id, epoch, last_sequence, highest_fence, last_activity_at)
         VALUES (?, ?, 'epoch-1', 1, 1, 1775000000000)`
      ).run(record.sessionId, record.location.workspaceId)
      db.prepare(
        `INSERT INTO journal_items(
           session_id, epoch, item_id, ordinal, revision, sequence, sequence_index,
           owner_fence, hidden, root, kind, message_role, payload_json
         ) VALUES (?, 'epoch-1', 'm1', 1, 1, 1, 0, 1, 0, 1, 'message', 'user', ?)`
      ).run(
        record.sessionId,
        JSON.stringify({
          itemId: 'm1',
          revision: 1,
          sequence: 1,
          observedAt: 1775000000000,
          body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'hello' }] }
        })
      )
    }
  } finally {
    db.close()
  }

  const discovered = readOrcaJournalDiscoveryRows({ dbPath: domainDbPath })
  expect(discovered.rows.map((row) => row.sessionId)).toEqual(['ordinary-journal-1'])
  expect(
    parseOrcaJournalSqliteSession({
      dbPath: domainDbPath,
      orcaSessionId: 'inline-journal-1',
      platform: process.platform
    })
  ).toBeNull()
  expect(
    parseOrcaJournalSqliteSession({
      dbPath: domainDbPath,
      orcaSessionId: 'ordinary-journal-1',
      platform: process.platform
    })
  ).not.toBeNull()
})

it('skips purpose=inline-chat sessions in cursorChatAcpSessions and protects transcripts under # ancestor directories', async () => {
  const inlineCursorId = '11111111-1111-4111-8111-111111111111'
  const ordinaryCursorId = '22222222-2222-4222-8222-222222222222'
  const makeCursorRecord = (
    sessionId: string,
    nativeId: string,
    purpose?: 'inline-chat'
  ): AgentSessionRecord => {
    const lease = agentSessionLeaseFixture({ sessionId })
    const base = agentSessionRecordFixture(lease)
    return {
      ...base,
      sessionId,
      provider: 'cursor',
      ...(purpose ? { purpose } : {}),
      providerHandleChain: [
        {
          ...base.providerHandleChain[0]!,
          linkId: `link-${sessionId}`,
          handle: { transport: 'acp', agent: 'cursor', nativeId }
        }
      ],
      lease
    }
  }
  installChats([
    makeCursorRecord('cursor-inline', inlineCursorId, 'inline-chat'),
    makeCursorRecord('cursor-ordinary', ordinaryCursorId)
  ])
  expect(cursorChatAcpSessions()).toEqual({
    folders: [
      expect.objectContaining({
        sessionIds: [ordinaryCursorId]
      })
    ],
    wslSessionIds: []
  })

  const domainDbPath = journalDomainDatabasePath(getProfileUserDataPath())
  const inlineCodexId = '019fd532-7c11-7a90-b6de-4e1a2c3d5fa1'
  const inlineClaudeId = '019fd532-7c11-7a90-b6de-4e1a2c3d5fa2'
  const inlineOpenCodeId = 'ses_inline_opencode_1'
  const openCodeBase = agentSessionRecordFixture(
    agentSessionLeaseFixture({ sessionId: 'inline-opencode-1' })
  )
  writeDomainRecords(domainDbPath, [
    persistedRecord('inline-hash-codex', 'codex', [inlineCodexId], 'inline-chat'),
    persistedRecord('inline-hash-claude', 'claude', [inlineClaudeId], 'inline-chat'),
    {
      ...openCodeBase,
      sessionId: 'inline-opencode-1',
      provider: 'opencode',
      purpose: 'inline-chat',
      providerHandleChain: [
        {
          ...openCodeBase.providerHandleChain[0]!,
          linkId: 'link-opencode-1',
          handle: { transport: 'acp', agent: 'opencode', nativeId: inlineOpenCodeId }
        }
      ]
    }
  ])

  expect(
    await isInlineChatTranscriptProtected(
      {
        agent: 'codex',
        filePath: `C:\\Users\\dev#1\\.codex\\sessions\\2026\\11\\01\\rollout-2026-11-01T10-00-00-${inlineCodexId}.jsonl`
      },
      domainDbPath
    )
  ).toBe(true)
  expect(
    await isInlineChatTranscriptProtected(
      {
        agent: 'claude',
        filePath: `/home/dev#1/.claude/projects/-work-c#app/${inlineClaudeId}.jsonl`
      },
      domainDbPath
    )
  ).toBe(true)
  expect(
    await isInlineChatTranscriptProtected(
      {
        agent: 'opencode',
        filePath: `/home/dev#1/.local/share/opencode/opencode.db#${inlineOpenCodeId}`
      },
      domainDbPath
    )
  ).toBe(true)
})

it('does not resurrect a stale provider handle index cache entry when invalidated mid-read on an unchanged file stamp', async () => {
  const domainDbPath = journalDomainDatabasePath(getProfileUserDataPath())
  const handleA = '019fd532-7c11-7a90-b6de-4e1a2c3d6a01'
  const handleB = '019fd532-7c11-7a90-b6de-4e1a2c3d6b02'
  writeDomainRecords(domainDbPath, [
    persistedRecord('inline-race-1', 'codex', [handleA], 'inline-chat')
  ])
  const pinnedTime = new Date('2026-08-12T00:00:00.000Z')
  utimesSync(domainDbPath, pinnedTime, pinnedTime)
  const pinnedStat = statSync(domainDbPath, { bigint: true })

  let releaseFirstReply!: () => void
  const firstReplyGate = new Promise<void>((resolve) => {
    releaseFirstReply = resolve
  })
  let markFirstReadSnapshotted!: () => void
  const firstReadSnapshotted = new Promise<void>((resolve) => {
    markFirstReadSnapshotted = resolve
  })
  let providerReadCount = 0

  setSharedInlineChatDbWorkerFactory(
    inProcessWorker<InlineChatDbWorkerRequest>(async (request) => {
      const response = handleInlineChatDbRequest(request)
      if (request.store === 'domainRead' && request.op === 'readProviderHandleRows') {
        providerReadCount += 1
        if (providerReadCount === 1) {
          markFirstReadSnapshotted()
          await firstReplyGate
        }
      }
      return response
    }).factory
  )

  try {
    invalidateInlineChatProviderHandleIndex(domainDbPath)
    const firstCheck = isInlineChatTranscriptProtected(
      { agent: 'codex', filePath: `/sessions/rollout-${handleA}.jsonl` },
      domainDbPath
    )
    await firstReadSnapshotted

    // Mutate agent_session_records in place while read 1 is paused, preserving the exact file stamp.
    const updated = persistedRecord('inline-race-1', 'codex', [handleA, handleB], 'inline-chat')
    const db = new SyncDatabase(domainDbPath)
    try {
      db.prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?').run(
        JSON.stringify(encodeAgentSessionRecord(updated)),
        updated.sessionId
      )
    } finally {
      db.close()
    }
    utimesSync(domainDbPath, pinnedTime, pinnedTime)
    const updatedStat = statSync(domainDbPath, { bigint: true })
    expect(updatedStat.size).toBe(pinnedStat.size)
    expect(updatedStat.mtimeNs).toBe(pinnedStat.mtimeNs)

    invalidateInlineChatProviderHandleIndex(domainDbPath)
    releaseFirstReply()
    expect(await firstCheck).toBe(true)

    // Subsequent check must re-read rather than serve the stale invalidated V1 snapshot.
    expect(
      await isInlineChatTranscriptProtected(
        { agent: 'codex', filePath: `/sessions/rollout-${handleB}.jsonl` },
        domainDbPath
      )
    ).toBe(true)
    expect(providerReadCount).toBe(2)
  } finally {
    releaseFirstReply()
    restoreInlineChatWorker = installInProcessInlineChatDbWorker()
  }
})

it('retries mid-read invalidation so the first caller asking about newly committed B gets protected=true, and fails closed on missing/corrupt DBs and hostless AI Vault', async () => {
  const userDataPath = getProfileUserDataPath()
  const domainDbPath = journalDomainDatabasePath(userDataPath)
  const handleA = '019fd532-7c11-7a90-b6de-4e1a2c3d7a01'
  const handleB = '019fd532-7c11-7a90-b6de-4e1a2c3d7b02'
  const initialA = persistedRecord('inline-bfirst-1', 'codex', [handleA], 'inline-chat')
  writeDomainRecords(domainDbPath, [initialA])

  let releaseReply!: () => void
  let markSnap!: () => void
  const replyGate = new Promise<void>((r) => void (releaseReply = r))
  const snapReady = new Promise<void>((r) => void (markSnap = r))
  let reads = 0
  setSharedInlineChatDbWorkerFactory(
    inProcessWorker<InlineChatDbWorkerRequest>(async (request) => {
      const response = handleInlineChatDbRequest(request)
      if (
        request.store === 'domainRead' &&
        request.op === 'readProviderHandleRows' &&
        ++reads === 1
      ) {
        markSnap()
        await replyGate
      }
      return response
    }).factory
  )
  try {
    invalidateInlineChatProviderHandleIndex(domainDbPath)
    const firstB = isInlineChatTranscriptProtected(
      { agent: 'codex', filePath: `/sessions/rollout-${handleB}.jsonl` },
      domainDbPath
    )
    await snapReady
    const recordB = persistedRecord('inline-bfirst-2', 'codex', [handleB], 'inline-chat')
    const writer = new SyncDatabase(domainDbPath)
    writer
      .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      .run(recordB.sessionId, JSON.stringify(encodeAgentSessionRecord(recordB)))
    writer.close()
    new AgentSessionRecordsChanged().notify(
      {
        records: {
          upsert: [[recordB.sessionId, JSON.stringify(encodeAgentSessionRecord(recordB))]],
          remove: []
        },
        operations: { upsert: [], remove: [] },
        retiredClaimKeys: null,
        sessionTabs: null
      },
      emptyStoreState([initialA]),
      emptyStoreState([initialA, recordB]),
      userDataPath
    )
    releaseReply()
    expect(await firstB).toBe(true)
    expect(reads).toBe(2)
  } finally {
    releaseReply()
    restoreInlineChatWorker = installInProcessInlineChatDbWorker()
  }

  // Hostless AI Vault suppresses unverified local rows/hits on corrupt or locked DB while keeping remote rows and journal/relay rules.
  setStructuredAgentSessionHost(null)
  const ordId = '019fd532-7c11-7a90-b6de-4e1a2c3d9002'
  const remId = '019fd532-7c11-7a90-b6de-4e1a2c3d9003'
  const jId = '019fd532-7c11-7a90-b6de-4e1a2c3d9004'
  const rows = [
    historySession({ id: `local:codex:${handleA}`, sessionId: handleA }),
    historySession({ id: `local:codex:${ordId}`, sessionId: ordId }),
    historySession({ id: `remote:${remId}`, executionHostId: 'runtime:remote', sessionId: remId })
  ]
  const listNow = () =>
    projectStructuredAiVaultSessions(
      { ...listResult(), sessions: rows },
      OPENS_EVERY_STRUCTURED_CHAT
    )

  writeFileSync(domainDbPath, 'not-a-sqlite-db')
  invalidateInlineChatProviderHandleIndex(domainDbPath)
  const corruptList = await listNow()
  expect(corruptList.sessions.map((s) => s.sessionId)).toEqual([remId])
  expect(corruptList.hiddenRowCount).toBe(2)
  const corruptSearch = await finalizeUnprojectedSearchResponse(
    {
      ...searchResults(),
      hits: [
        { ...searchHit(), executionHostId: 'local' as const, sessionId: handleA },
        { ...searchHit(), executionHostId: undefined, sessionId: ordId },
        { ...searchHit(), executionHostId: 'runtime:remote' as const, sessionId: remId },
        {
          ...searchHit(),
          executionHostId: 'runtime:remote' as const,
          sessionId: jId,
          source: {
            presence: 'present' as const,
            filePath: buildOrcaJournalSessionPath(domainDbPath, jId)
          }
        }
      ]
    },
    'relay'
  )
  expect(
    corruptSearch.kind === 'results'
      ? corruptSearch.hits.map((h) => [h.sessionId, h.source.filePath])
      : []
  ).toEqual([[remId, undefined]])

  rmSync(domainDbPath, { force: true })
  writeDomainRecords(domainDbPath, [initialA])
  const locker = new SyncDatabase(domainDbPath)
  try {
    locker.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE')
    invalidateInlineChatProviderHandleIndex(domainDbPath)
    const lockedList = await listNow()
    expect(lockedList.sessions.map((s) => s.sessionId)).toEqual([remId])
    expect(lockedList.hiddenRowCount).toBe(2)
    locker.exec('COMMIT')
  } finally {
    locker.close()
  }
  invalidateInlineChatProviderHandleIndex(domainDbPath)
  const restored = await listNow()
  expect(restored.sessions.map((s) => s.sessionId)).toEqual([ordId, remId])
  expect(restored.hiddenRowCount).toBe(1)
})

it('Stage 1 R14 P1-1b: enforces explicit protected tab_id refusals across recorded/unrecorded stores before and after unrelated writes', async () => {
  const { a, c, d, e } = R14_TAB_CHATS
  const req = (k: string) => makeTabReserveRequest(e, k, 'tab-1')
  const hex =
    "SELECT hex(CAST(session_id AS BLOB)) AS h FROM agent_session_tabs WHERE tab_id='tab-1'"
  for (const recorded of [true, false]) {
    await withR14TabStore(
      (db) => db.exec("INSERT INTO agent_session_tabs VALUES ('tab-1',X'FFFE',0)"),
      async ({ db, store, openStore }) => {
        for (const s of ['before', 'after'] as const) {
          if (s === 'after') {
            await store.setSessionTabVisibility(d, true, 'tab-d')
          }
          const got = [
            await tabRefusalOf(() => store.setSessionTabVisibility(c, true, 'tab-1')),
            await tabRefusalOf(() => store.founding.prepare(req(`fp-${s}`))),
            await tabRefusalOf(() => store.founding.commit(req(`fc-${s}`))),
            await tabRefusalOf(() => store.reserveOwner(req(`ro-${s}`)))
          ]
          expect(got).toEqual([TAB_ID_TAKEN, TAB_ID_TAKEN, TAB_ID_TAKEN, TAB_ID_TAKEN])
        }
        expect([db.prepare(hex).get()?.h, agentSessionTabIndexMayHold(db, a)]).toEqual([
          'FFFE',
          true
        ])
        await assertAllCleanupViewsUnverified(openStore())
      },
      recorded
    )
  }
})
