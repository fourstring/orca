import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import { codexProviderHandle } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { encodeAgentSessionRecord } from '../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture as sharedAgentSessionRecordFixture
} from '../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { CLAUDE_STRUCTURED_AGENT } from '../claude/structured/claude-structured-agent-definition'
import { JOURNAL_DOMAIN_SCHEMA_001 } from '../native-chat/agent-session-journal/database/journal-domain-schema-001'
import { JOURNAL_DOMAIN_SCHEMA_VERSION } from '../native-chat/agent-session-journal/database/journal-domain-migrations'
import { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { createStructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionAdapter } from '../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import { StructuredAgentRegistry } from '../native-chat/agent-session-wire/providers/structured-agent-registry'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import { withTestAgentSessionDatabase } from '../runtime/agent-session/records/agent-session-record-store-persistence.test-fixture'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase,
  openTestAgentSessionRecordStore
} from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { migrateSqliteSchema, type SqliteMigration } from '../sqlite/sqlite-schema-write-floor'
import SyncDatabase from '../sqlite/sync-database'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import { openInProcessInlineChatDatabase } from './db-worker/inline-chat-db-worker.test-fixture'
import { INLINE_CHAT_MIGRATIONS, InlineChatDatabase } from './inline-chat-database'
import type { CreateInlineChatAnchorInput } from './inline-chat-database-types'
import type {
  InlineChatWatchdogClock,
  InlineChatWatchdogTimerHandle
} from './inline-chat-lifecycle-maintenance'

export const DB_CREATED_AT = 1_800_000_000_000
export const QUIET_LOGGER = { warn: () => {} }

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const LINES_SHA = '1111111111111111111111111111111111111111111111111111111111111111'

export type CleanupRegistry = (() => Promise<void> | void)[]

export function makeTempDir(cleanups: CleanupRegistry, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

export function makeAnchorInput(
  line: number,
  overrides: Partial<CreateInlineChatAnchorInput> = {}
): CreateInlineChatAnchorInput {
  return {
    repoCommonDirKey: '/repos/demo/.git',
    remoteKeys: ['git-remote:github.com/org/demo'],
    anchorKind: 'commit',
    originCommitSha: COMMIT_A,
    originCommitSubject: 'feat: baseline',
    originCommitTimestamp: 1_700_000_000,
    anchorFilePath: 'src/app.ts',
    startLine: line,
    startCol: 1,
    endLine: line,
    endCol: 16,
    selectedRawText: `const line${line} = ${line}`,
    selectedLinesSha256: LINES_SHA,
    contextBefore: '',
    contextAfter: '',
    ...overrides
  }
}

export function seedRootThread(db: InlineChatDatabaseClient, line: number, sessionId: string) {
  return db.createAnchorAndThread(makeAnchorInput(line), {
    sessionId,
    forkKind: 'root',
    originWorkspaceId: 'ws-1',
    originWorktreeIdentityKey: 'wt2:local:ws-1'
  })
}

export async function openTrackedInlineDb(
  cleanups: CleanupRegistry,
  dbPath: string,
  nowMs = DB_CREATED_AT
): Promise<InlineChatDatabaseClient> {
  const { client, db } = await openInProcessInlineChatDatabase(dbPath, { now: () => nowMs })
  cleanups.push(async () => {
    await db.close()
    client.dispose()
  })
  return db
}

export function makeInlineRecord(
  sessionId: string,
  overrides: Partial<AgentSessionRecord> = {}
): AgentSessionRecord {
  const base = agentSessionRecordFixture({
    sessionId,
    provider: 'claude',
    accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: '/tmp/claude-home' },
    location: {
      executionHostId: 'local',
      wslDistro: null,
      workspaceId: 'ws-1',
      workspaceKind: 'git-worktree'
    },
    createdAt: DB_CREATED_AT + 10_000,
    updatedAt: DB_CREATED_AT + 10_000
  })
  return { ...base, purpose: 'inline-chat', ...overrides }
}

export async function openReadOnlyInlineChatDb(
  cleanups: CleanupRegistry,
  dbPath: string,
  nowMs: number
): Promise<InlineChatDatabaseClient> {
  const initial = InlineChatDatabase.open(dbPath, { now: () => nowMs })
  initial.close()
  const raw = new SyncDatabase(dbPath)
  const futureMigration: SqliteMigration = {
    raisesWriteFloor: true,
    sql: 'ALTER TABLE inline_chat_threads ADD COLUMN future_col TEXT NOT NULL DEFAULT ""'
  }
  migrateSqliteSchema(raw, [...INLINE_CHAT_MIGRATIONS, futureMigration])
  raw.close()
  return openTrackedInlineDb(cleanups, dbPath, nowMs)
}

export function createFakeClock(startMs: number): {
  clock: InlineChatWatchdogClock
  advanceBy: (deltaMs: number) => void
  pendingTimerCount: () => number
} {
  let currentMs = startMs
  let nextId = 1
  const timers = new Map<number, { dueMs: number; callback: () => void }>()
  return {
    clock: {
      now: () => currentMs,
      setTimeout: (callback, delayMs) => {
        const id = nextId++
        timers.set(id, { dueMs: currentMs + Math.max(0, delayMs), callback })
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fake clock maps opaque timer handles strictly through its paired clearTimeout.
        return id as unknown as InlineChatWatchdogTimerHandle
      },
      clearTimeout: (handle) => {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: reverses the numeric handle minted by this fake clock's setTimeout.
        timers.delete(handle as unknown as number)
      }
    },
    advanceBy: (deltaMs) => {
      currentMs += deltaMs
      let fired = true
      while (fired) {
        fired = false
        let nextDueId: number | null = null
        let nextDueTime = Number.POSITIVE_INFINITY
        for (const [id, entry] of timers) {
          if (entry.dueMs <= currentMs && entry.dueMs < nextDueTime) {
            nextDueId = id
            nextDueTime = entry.dueMs
          }
        }
        if (nextDueId !== null) {
          const entry = timers.get(nextDueId)
          timers.delete(nextDueId)
          if (entry) {
            fired = true
            entry.callback()
          }
        }
      }
    },
    pendingTimerCount: () => timers.size
  }
}

export async function openRealReadOnlyAgentSessionRecordStore(
  cleanups: CleanupRegistry,
  stateDirectory: string
): Promise<AgentSessionRecordStore> {
  await withTestAgentSessionDatabase(stateDirectory, (db) =>
    db.pragma(`user_version = ${JOURNAL_DOMAIN_SCHEMA_VERSION + 1}`)
  )
  const journalDatabase = await openTestAgentSessionDatabase(stateDirectory)
  cleanups.push(() => closeTestAgentSessionDatabase(stateDirectory))
  return AgentSessionRecordStore.open({
    journalDatabase,
    records: await journalDatabase.loadRecords(),
    hostId: 'local',
    legacySessionTabIds: [],
    deletedChats: []
  })
}

export async function createRealHostAndRuntime(
  cleanups: CleanupRegistry,
  root: string,
  nowMs: number
) {
  const store = await openTestAgentSessionRecordStore(root)
  const journalDatabase = await openTestAgentSessionDatabase(root)
  cleanups.push(() => closeTestAgentSessionDatabase(root))
  const unused = (): never => {
    throw new Error('unused adapter method in lifecycle maintenance test')
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests exercise real store/deleteOrcaChat/subscribe without spawning external agent CLIs.
  const adapter = {
    supportsCreate: () => true,
    compact: unused,
    changeThreadGoal: unused,
    rewind: unused,
    recoverRewind: unused,
    copyConversation: unused
  } as unknown as StructuredAgentSessionAdapter
  const host = new StructuredAgentSessionHost({
    agents: new StructuredAgentRegistry([{ definition: CLAUDE_STRUCTURED_AGENT, adapter }]),
    logger: createStructuredAgentSessionLogger(),
    store,
    adapter,
    journalDatabase,
    claimKeyId: 'lifecycle-test-key',
    mintSpawnToken: () => 'spawn-unused',
    now: () => nowMs
  })
  setStructuredAgentSessionHost(host)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat only reads these runtime members.
  const runtime = {
    ensureStructuredAgentSessionHost: () => Promise.resolve(),
    captureStructuredAgentSessionPresentation: () => null,
    bots: { list: () => [] }
  } as unknown as OrcaRuntimeService
  cleanups.push(async () => {
    setStructuredAgentSessionHost(null)
    await host.flushAllStreamedEvents()
  })
  return { host, store, runtime }
}

export const R4_CODEX_ID = '019fd532-7c11-7a90-b6de-4e1a2c3d9999'

export function makeEncodedCodexInlineOwner(
  sessionId = 'sess-r4-owner',
  threadId = R4_CODEX_ID,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const lease = agentSessionLeaseFixture({ sessionId })
  const base = sharedAgentSessionRecordFixture(lease)
  const encoded = encodeAgentSessionRecord({
    ...base,
    sessionId,
    provider: 'codex',
    purpose: 'inline-chat',
    accountHome: { variable: 'CODEX_HOME', path: '/home/user/.codex' },
    providerHandleChain: [
      { ...base.providerHandleChain[0]!, linkId: 'link-1', handle: codexProviderHandle(threadId) }
    ],
    lease: { ...lease, claimStatus: 'released', ownerProcess: null, provenHandleLinkId: 'link-1' }
  })
  return { ...encoded, ...overrides }
}

export function seedDomainDb(
  dbPath: string,
  rows: readonly [string, string][] = [],
  options: { walTruncated?: boolean } = {}
): void {
  const db = new SyncDatabase(dbPath)
  try {
    if (options.walTruncated) {
      db.pragma('journal_mode = WAL')
      db.pragma('wal_autocheckpoint = 0')
    }
    db.exec(JOURNAL_DOMAIN_SCHEMA_001)
    const stmt = db.prepare(
      'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
    )
    for (const [id, json] of rows) {
      stmt.run(id, json)
    }
    if (options.walTruncated) {
      db.pragma('wal_checkpoint(TRUNCATE)')
    }
  } finally {
    db.close()
  }
  if (options.walTruncated) {
    writeFileSync(`${dbPath}-wal`, '')
  }
}

export function openSweepRaceDb(
  dbPath: string,
  stagedPath: string,
  mode: 'wal-only' | 'mwmw-no-wal' | 'mwmw-wal',
  ownerRow: [string, string]
): SyncDatabase | null {
  if (mode === 'wal-only') {
    const walWriter = new SyncDatabase(dbPath)
    walWriter.pragma('journal_mode = WAL')
    walWriter.pragma('wal_autocheckpoint = 0')
    walWriter.exec(JOURNAL_DOMAIN_SCHEMA_001)
    walWriter.pragma('wal_checkpoint(TRUNCATE)')
    return walWriter
  }
  seedDomainDb(dbPath, [], { walTruncated: mode === 'mwmw-wal' })
  seedDomainDb(stagedPath, [ownerRow])
  return null
}
