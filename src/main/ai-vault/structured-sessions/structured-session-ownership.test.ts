import { rmSync, statSync, utimesSync } from 'node:fs'
import { afterEach, expect, it } from 'vitest'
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
import { invalidateInlineChatProviderHandleIndex } from '../../inline-chat/inline-chat-provider-handle-index'
import { JOURNAL_DOMAIN_SCHEMA_001 } from '../../native-chat/agent-session-journal/database/journal-domain-schema-001'
import { journalDomainDatabasePath } from '../../native-chat/agent-session-journal/database/journal-host-database'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { getProfileUserDataPath } from '../../orca-profiles/profile-storage-paths'
import { AgentSessionRecordsChanged } from '../../runtime/agent-session/records/agent-session-records-changed'
import type { AgentSessionStoreState } from '../../runtime/agent-session/records/agent-session-store-state'
import SyncDatabase from '../../sqlite/sync-database'
import { readOrcaJournalDiscoveryRows } from '../scanners/orca-journal/session-scanner-orca-journal-sqlite-dispatch'
import { parseOrcaJournalSqliteSession } from '../scanners/orca-journal/session-scanner-orca-journal-sqlite-read'
import { historyRowOwnershipLookup } from './history-row-ownership-lookup'
import {
  assertLegacyAiVaultResumeCommandAllowed,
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

// The host is process-wide: a shared test runner must not hand this partial one to the next file.
afterEach(() => {
  setStructuredAgentSessionHost(null)
  const dbPath = journalDomainDatabasePath(getProfileUserDataPath())
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${dbPath}${suffix}`, { force: true })
  }
  invalidateInlineChatProviderHandleIndex()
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

it('lists a Cursor ACP session only as its owning chat, previewed from the last turn', () => {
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
  const result = projectStructuredAiVaultSessions(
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

it('lists a chat that holds a rewound-away conversation once, as its head', () => {
  const original = '019fd532-7c11-7a90-b6de-4e1a2c3d5f61'
  const rewound = '019fd532-7c11-7a90-b6de-4e1a2c3d5f62'
  installChats([codexChatHolding('chat-1', [original, rewound])])
  const row = (sessionId: string) =>
    historySession({
      id: `local:codex:${sessionId}`,
      sessionId,
      filePath: `/sessions/rollout-${sessionId}.jsonl`
    })

  const result = projectStructuredAiVaultSessions(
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

it('excludes inline-chat sessions from AI Vault list and search without an installed host and invalidates immediately on new handle links', () => {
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
  const firstList = projectStructuredAiVaultSessions(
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

  const firstSearch = projectStructuredAiVaultSearchResponse(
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

  // Replace handle in-place with identical mtime/size to prove store-commit invalidation drives refresh.
  const beforeStat = statSync(domainDbPath)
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
  utimesSync(domainDbPath, beforeStat.atime, beforeStat.mtime)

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

  const afterList = projectStructuredAiVaultSessions(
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

  const afterSearch = projectStructuredAiVaultSearchResponse(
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

it('excludes inline-chat sessions from AI Vault list and search when the host is installed', () => {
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

  const listed = projectStructuredAiVaultSessions(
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

  const searched = projectStructuredAiVaultSearchResponse(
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
