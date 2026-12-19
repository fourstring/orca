import type { AgentSessionOperationRow } from '../../../../shared/agent-session/lifecycle/operations/agent-session-operation-ledger'
import type { PersistedAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/leases/agent-session-legacy-handoff-lease'
import {
  encodePersistedAgentSessionProviderHandle,
  isAgentSessionProviderHandle
} from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import {
  initializeJournalDomainDatabase,
  openJournalDomainDatabase
} from '../../../native-chat/agent-session-journal/database/journal-domain-database'
import type Database from '../../../sqlite/sync-database'
import {
  readAgentSessionBackgroundMeta,
  writeAgentSessionBackgroundMeta
} from './agent-session-background-meta'
import { decodeSqliteOperationKey } from './agent-session-record-rows'
import type { BotUsageLimitHoldOutcome } from '../../../workspaces/cleanup/workspace-cleanup-bot-usage-limit'
import type { RetiredAgentSessionClaimKey } from './agent-session-store-state'

export type PersistedTestAgentSessionStore = {
  /** Every record row as stored, including one this build cannot read. */
  records: Record<string, PersistedAgentSessionRecord>
  operations: Record<string, AgentSessionOperationRow>
  retiredClaimKeys: RetiredAgentSessionClaimKey[]
  /** Written as raw record rows; always empty on a read, where `records` holds every row. */
  unusableRecords: Record<string, { reason: string; raw: unknown }>
  /** Absent until the store first records a chat tab. */
  sessionTabs?: { tabId: string; sessionId: string }[]
  /** Absent until the store holds at least one tabless background session. */
  backgroundSessionIds?: string[]
}

/** A separate connection to the store's file, for seeding, read-back and injected failures. */
export async function withTestAgentSessionDatabase<T>(
  stateDirectory: string,
  read: (db: Database.Database) => T
): Promise<T> {
  const { db } = openJournalDomainDatabase(await initializeJournalDomainDatabase(stateDirectory))
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function writePersisted(db: Database.Database, persisted: PersistedTestAgentSessionStore): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const table of [
      'agent_session_records',
      'agent_session_operations',
      'agent_session_retired_claim_keys',
      'agent_session_tabs',
      'agent_session_background'
    ]) {
      db.prepare(`DELETE FROM ${table}`).run()
    }
    // The chat store's own provenance of the original journal is not record-store state.
    db.prepare("DELETE FROM agent_session_store_meta WHERE key NOT LIKE 'journal.%'").run()
    const insertRecord = db.prepare(
      'INSERT OR REPLACE INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
    )
    for (const [sessionId, { raw }] of Object.entries(persisted.unusableRecords)) {
      insertRecord.run(sessionId, JSON.stringify(raw ?? null))
    }
    for (const [sessionId, record] of Object.entries(persisted.records)) {
      insertRecord.run(sessionId, JSON.stringify(record))
    }
    for (const [key, row] of Object.entries(persisted.operations)) {
      db.prepare(
        'INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?)'
      ).run(key, JSON.stringify(row))
    }
    for (const { keyId, retiredAt } of persisted.retiredClaimKeys) {
      db.prepare(
        'INSERT INTO agent_session_retired_claim_keys (key_id, retired_at) VALUES (?, ?)'
      ).run(keyId, retiredAt)
    }
    if (persisted.sessionTabs || persisted.backgroundSessionIds?.length) {
      for (const [position, { tabId, sessionId }] of (persisted.sessionTabs ?? []).entries()) {
        db.prepare(
          'INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?, ?, ?)'
        ).run(tabId, sessionId, position)
      }
      db.prepare(
        "INSERT INTO agent_session_store_meta (key, value) VALUES ('session_tabs_recorded', '1')"
      ).run()
    }
    if (persisted.backgroundSessionIds?.length) {
      writeAgentSessionBackgroundMeta(db, {
        background: { add: persisted.backgroundSessionIds, remove: [] },
        backgroundBackfilled: false
      })
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Accept live fixtures or raw rows, whose handles already use persisted form. */
export function storedTestAgentSessionRecord(
  record: AgentSessionRecord | PersistedAgentSessionRecord
): PersistedAgentSessionRecord {
  return {
    ...record,
    providerHandleChain: record.providerHandleChain.map((link) => ({
      ...link,
      handle: isAgentSessionProviderHandle(link.handle)
        ? encodePersistedAgentSessionProviderHandle(link.handle)
        : link.handle
    }))
  }
}

export async function seedTestAgentSessionRecordStore(
  stateDirectory: string,
  seed: {
    records: readonly (AgentSessionRecord | PersistedAgentSessionRecord)[]
    sessionTabs?: { tabId: string; sessionId: string }[]
    backgroundSessionIds?: string[]
  }
): Promise<void> {
  await withTestAgentSessionDatabase(stateDirectory, (db) =>
    writePersisted(db, {
      records: Object.fromEntries(
        seed.records.map((record) => [record.sessionId, storedTestAgentSessionRecord(record)])
      ),
      operations: {},
      retiredClaimKeys: [],
      unusableRecords: {},
      ...(seed.sessionTabs ? { sessionTabs: seed.sessionTabs } : {}),
      ...(seed.backgroundSessionIds ? { backgroundSessionIds: seed.backgroundSessionIds } : {})
    })
  )
}

function parsed(json: unknown): unknown {
  return typeof json === 'string' ? JSON.parse(json) : null
}

export function readPersistedTestAgentSessionStore(
  stateDirectory: string
): Promise<PersistedTestAgentSessionStore> {
  return withTestAgentSessionDatabase(stateDirectory, readPersisted)
}

function readPersisted(db: Database.Database): PersistedTestAgentSessionStore {
  const persisted: PersistedTestAgentSessionStore = {
    records: {},
    operations: {},
    retiredClaimKeys: [],
    unusableRecords: {}
  }
  for (const row of db
    .prepare('SELECT session_id, record_json FROM agent_session_records ORDER BY rowid')
    .all()) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test read-back of rows the store wrote; a test asserting on a malformed row reads it as the value it stored.
    persisted.records[String(row.session_id)] = parsed(
      row.record_json
    ) as PersistedAgentSessionRecord
  }
  for (const row of db
    .prepare(
      'SELECT CAST(operation_key AS BLOB) AS operation_key, row_json FROM agent_session_operations ORDER BY rowid'
    )
    .all()) {
    const operationKey = decodeSqliteOperationKey(row.operation_key) ?? String(row.operation_key)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test read-back of rows the store wrote after validating them.
    persisted.operations[operationKey] = parsed(row.row_json) as AgentSessionOperationRow
  }
  for (const row of db
    .prepare('SELECT key_id, retired_at FROM agent_session_retired_claim_keys ORDER BY rowid')
    .all()) {
    persisted.retiredClaimKeys.push({
      keyId: String(row.key_id),
      retiredAt: Number(row.retired_at)
    })
  }
  if (
    db
      .prepare(
        "SELECT 1 AS present FROM agent_session_store_meta WHERE key = 'session_tabs_recorded'"
      )
      .get()
  ) {
    persisted.sessionTabs = db
      .prepare('SELECT tab_id, session_id FROM agent_session_tabs ORDER BY position')
      .all()
      .map((row) => ({ tabId: String(row.tab_id), sessionId: String(row.session_id) }))
  }
  const background = readAgentSessionBackgroundMeta(db)
  if (background.ids.length > 0) {
    persisted.backgroundSessionIds = background.ids
  }
  return persisted
}

/** Compare committed text to prove a value/action never changed disk state. */
export async function readPersistedTestAgentSessionStoreText(
  stateDirectory: string
): Promise<string> {
  return JSON.stringify(await readPersistedTestAgentSessionStore(stateDirectory))
}

/** Simulate older-build or disk changes outside the open store. */
export async function editPersistedTestAgentSessionStore(
  stateDirectory: string,
  edit: (persisted: PersistedTestAgentSessionStore) => void
): Promise<void> {
  const persisted = await readPersistedTestAgentSessionStore(stateDirectory)
  edit(persisted)
  await withTestAgentSessionDatabase(stateDirectory, (db) => writePersisted(db, persisted))
}

export async function runR4WslAndFolderSuffixHoldMatrix(
  seedHold: <T>(
    opts: {
      name: string
      openInTab: boolean
      variants?: readonly { worktreeId: string; path: string }[]
      mutate: (encoded: Record<string, unknown>) => Record<string, unknown>
    },
    run: (ctx: {
      checkAll: () => Promise<{
        outcomes: BotUsageLimitHoldOutcome[]
        other: BotUsageLimitHoldOutcome
      }>
    }) => Promise<T>
  ) => Promise<T>
) {
  const uuid = '12345678-1234-1234-1234-1234567890ab'
  const folderVars = ['C:/Repo/X', 'C:\\Repo\\X', 'c:\\repo\\x'].map((p) => ({
    worktreeId: `repo::${p}::workspace:${uuid}`,
    path: p
  }))
  const wslVars = [
    '\\\\wsl$\\Ubuntu\\home\\user\\repo',
    '\\\\wsl.localhost\\Ubuntu\\home\\user\\repo',
    '//wsl.localhost/ubuntu/home/user/repo'
  ].map((p) => ({ worktreeId: `repo::${p}`, path: p }))
  const shapes = [
    (r: Record<string, unknown>) => r,
    (r: Record<string, unknown>) => ({ ...r, providerHandleChain: 'broken' }),
    (r: Record<string, unknown>) => ({
      ...r,
      lease: Object.assign({}, r.lease, { minimumNextFence: -1 })
    })
  ]
  const run = (
    name: string,
    variants: readonly { worktreeId: string; path: string }[],
    loc: Record<string, unknown>,
    patch = shapes[0]!
  ) =>
    seedHold(
      {
        name,
        openInTab: true,
        variants,
        mutate: (r) => patch({ ...r, location: Object.assign({}, r.location, loc) })
      },
      async (h) => {
        const res = await h.checkAll()
        return [...res.outcomes, res.other]
      }
    )
  const badDistroResults: BotUsageLimitHoldOutcome[][] = []
  const badFolderResults: BotUsageLimitHoldOutcome[][] = []
  for (const [si, patch] of shapes.entries()) {
    for (const [i, wslDistro] of ['Ubuntu/subdir', 'Ubuntu\\bad', '.', '..'].entries()) {
      badDistroResults.push(
        await run(
          `r4-d-${si}-${i}`,
          wslVars,
          { workspaceId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo', wslDistro },
          patch
        )
      )
    }
    for (const [i, workspaceId] of [
      'repo::C:/Repo/X::workspace:nonsense',
      'repo::C:/Repo/X::workspace:12345678-1234-1234-1234-1234567890AB'
    ].entries()) {
      badFolderResults.push(
        await run(`r4-f-${si}-${i}`, folderVars, { workspaceId, workspaceKind: 'folder' }, patch)
      )
    }
  }
  const validDistroScoped = await run(
    'r4-valid-u',
    [
      ...wslVars,
      {
        worktreeId: 'repo::\\\\wsl$\\Debian\\home\\user\\repo',
        path: '\\\\wsl$\\Debian\\home\\user\\repo'
      }
    ],
    { workspaceId: 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo', wslDistro: 'Ubuntu' }
  )
  const validFolderSibling = await run(
    'r4-valid-f',
    [
      ...folderVars,
      {
        worktreeId: 'repo::C:/Repo/X::workspace:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        path: 'C:/Repo/X'
      }
    ],
    { workspaceId: `repo::C:/Repo/X::workspace:${uuid}`, workspaceKind: 'folder' }
  )
  return { badDistroResults, badFolderResults, validDistroScoped, validFolderSibling }
}

const BF = "'background_sessions_backfilled'"
export const R14_BACKFILL_CASES: readonly [string, boolean][] = [
  [`(${BF},'1'),(CAST(${BF} AS BLOB),'1')`, true],
  [`(CAST(${BF} AS BLOB),'1')`, true],
  [`(${BF},'1')`, false]
]
