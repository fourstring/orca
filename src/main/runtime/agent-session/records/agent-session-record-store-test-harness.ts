// @orca-isolated-worker -- Suite hooks own the temporary SQL worker bundle.
import type { TeammateHomeBots } from './agent-session-record-home-names'
import { afterAll } from 'vitest'
/** Centralize store fixtures in the worker-owned journal DB; closeTestAgentSessionRecordStores owns their cleanup. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { encodeAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import * as recordFixtures from '../../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { Project } from '../../../../shared/project/project-types'
import type { Repo } from '../../../../shared/repository/repo-types'
import { withTestAgentSessionDatabase } from './agent-session-record-store-persistence.test-fixture'
import { JOURNAL_DOMAIN_SCHEMA_001 } from '../../../native-chat/agent-session-journal/database/journal-domain-schema-001'
import * as domainMigrations from '../../../native-chat/agent-session-journal/database/journal-domain-migrations'
import { JournalSqlDatabase } from '../../../native-chat/agent-session-journal/database/journal-sql-database'
import * as dbRead from '../../../native-chat/agent-session-journal/journal-sql-database-read'
import { applyJournalWriterStoreEffect } from '../../../native-chat/agent-session-journal/journal-writer-store-effect'
import { JournalSqlBatch } from '../../../native-chat/agent-session-journal/journal-sql-batch'
import type * as writerEffects from '../../../native-chat/agent-session-journal/journal-writer-effects'
import * as workerBundles from '../../../native-chat/agent-session-journal/journal-sql-worker-bundle.test-fixture'
import SyncDatabase from '../../../sqlite/sync-database'
import * as usageLimitHold from '../../../workspaces/cleanup/workspace-cleanup-bot-usage-limit'
import type { RuntimeStore } from '../../construction/runtime-store-contract'
import { loadAgentSessionStoreRows } from './agent-session-record-rows'
import { AgentSessionRecordStore } from './agent-session-record-store'
import { readDeletedChats } from './agent-session-record-forgets'
import { openAgentSessionRecordStoreOnce } from './agent-session-record-store-slot'
import { ensureStructuredAgentSessionHost } from '../installation/structured-agent-session-runtime'
import type { StructuredAgentSessionRuntimeDeps } from '../installation/structured-agent-session-runtime-contract'

const TEST_HOST_ID = 'local'

const databases = new Map<string, Promise<JournalSqlDatabase>>()

afterAll(closeTestAgentSessionRecordStores)

export async function ensureTestStructuredAgentSessionHost(
  deps: StructuredAgentSessionRuntimeDeps
): ReturnType<typeof ensureStructuredAgentSessionHost> {
  await openTestAgentSessionRecordStoreSlot({
    stateDirectory: deps.stateDirectory,
    hostId: deps.hostId,
    logger: deps.logger,
    legacySessionTabIds: deps.legacySessionTabIds ?? [],
    teammateHomeBots: deps.teammateHomeBots
  })
  return ensureStructuredAgentSessionHost(deps)
}

export function openTestAgentSessionRecordStoreSlot(
  location: Omit<
    Parameters<typeof openAgentSessionRecordStoreOnce>[0],
    'writerPath' | 'readerPath' | 'onMaintenanceTick'
  > &
    Partial<Pick<Parameters<typeof openAgentSessionRecordStoreOnce>[0], 'onMaintenanceTick'>>
): ReturnType<typeof openAgentSessionRecordStoreOnce> {
  return openAgentSessionRecordStoreOnce({
    onMaintenanceTick: () => {},
    ...location,
    writerPath: workerBundles.journalSqlWorkerPath(),
    readerPath: workerBundles.journalSqlReaderPath()
  })
}

/** Stores reopened in one directory share its writer, like one runtime's slot. */
export function openTestAgentSessionDatabase(stateDirectory: string): Promise<JournalSqlDatabase> {
  const directory = resolve(stateDirectory)
  let opened = databases.get(directory)
  if (!opened) {
    opened = JournalSqlDatabase.open(directory, {
      writerPath: workerBundles.journalSqlWorkerPath(),
      readerPath: workerBundles.journalSqlReaderPath(),
      onMaintenanceError: () => {}
    })
    databases.set(directory, opened)
  }
  return opened
}

export async function closeTestAgentSessionDatabase(stateDirectory: string): Promise<void> {
  const directory = resolve(stateDirectory)
  const opened = databases.get(directory)
  databases.delete(directory)
  await closeOpenedDatabase(opened)
}

export async function closeTestAgentSessionRecordStores(): Promise<void> {
  const opened = [...databases.values()]
  databases.clear()
  await Promise.all(opened.map(closeOpenedDatabase))
}

async function closeOpenedDatabase(opening: Promise<JournalSqlDatabase> | undefined) {
  await (await opening?.catch(() => undefined))?.close()
}

export type TestAgentSessionRecordStoreOptions = {
  hostId?: string
  legacySessionTabIds?: readonly string[]
  mode?: 'observe'
  teammateHomeBots?: TeammateHomeBots
}

export async function openTestAgentSessionRecordStore(
  stateDirectory: string,
  options: TestAgentSessionRecordStoreOptions = {}
): Promise<AgentSessionRecordStore> {
  const journalDatabase = await openTestAgentSessionDatabase(stateDirectory)
  const records = await (options.mode === 'observe'
    ? journalDatabase.loadRecords()
    : journalDatabase.installRecords())
  return AgentSessionRecordStore.open({
    journalDatabase,
    records,
    hostId: options.hostId ?? TEST_HOST_ID,
    legacySessionTabIds: options.legacySessionTabIds ?? [],
    deletedChats: await readDeletedChats(journalDatabase),
    teammateHomeBots: options.teammateHomeBots ?? (() => [])
  })
}

export async function reloadTestAgentSessionRecordStore(
  stateDirectory: string,
  options?: TestAgentSessionRecordStoreOptions
): Promise<AgentSessionRecordStore> {
  await closeTestAgentSessionDatabase(stateDirectory)
  return openTestAgentSessionRecordStore(stateDirectory, options)
}

export async function seedTestAgentSessionStoreFromNewerBuild(
  stateDirectory: string
): Promise<void> {
  await closeTestAgentSessionRecordStores()
  await withTestAgentSessionDatabase(stateDirectory, (db) =>
    db.pragma(`user_version = ${domainMigrations.JOURNAL_DOMAIN_SCHEMA_VERSION + 1}`)
  )
}

const CLEANUP_HOLD_REPO: Repo = {
  id: 'repo',
  path: 'C:/Repo',
  displayName: 'repo',
  badgeColor: '#000',
  addedAt: 0
}

const DEFAULT_CLEANUP_HOLD_VARIANTS = [
  { worktreeId: 'repo::C:/Repo/X', path: 'C:/Repo/X' },
  { worktreeId: 'repo::C:\\Repo\\X', path: 'C:\\Repo\\X' },
  { worktreeId: 'repo::c:\\repo\\x', path: 'c:\\repo\\x' }
] as const

function makeSqliteEffectsJournalDatabase(
  stateDirectory: string,
  db: SyncDatabase
): JournalSqlDatabase {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: real SQLite transaction adapter for AgentSessionRecordStore.open.
  return {
    stateDirectory,
    readOnly: false,
    readers: {
      database: async (operation: dbRead.JournalSqlDatabaseRead) =>
        dbRead.readJournalSqlDatabase(db, operation)
    },
    forgetChat: async (_sessionId: string, work: () => Promise<boolean>) => work(),
    effects: async (effects: readonly writerEffects.JournalWriterEffect[]) => {
      const { outcomes } = await new JournalSqlBatch(db).run([effects], (group) =>
        group.flatMap((effect): writerEffects.JournalWriterStoreResult[] =>
          effect.kind === 'store' ? [applyJournalWriterStoreEffect(db, effect)] : []
        )
      )
      const outcome = outcomes[0]!
      if (!outcome.committed) {
        throw outcome.error
      }
      return outcome.value
    }
  } as unknown as JournalSqlDatabase
}

export async function withSeededCleanupHold<T>(
  opts: {
    name: string
    openInTab: boolean
    backfilled?: boolean
    projects?: readonly Project[]
    variants?: readonly { worktreeId: string; path: string }[]
    mutate: (encoded: Record<string, unknown>) => Record<string, unknown>
    rawJson?: (mutated: Record<string, unknown>) => string
  },
  run: (ctx: {
    sessionId: string
    store: AgentSessionRecordStore
    checker: usageLimitHold.BotUsageLimitHoldChecker
    runtimeStore: RuntimeStore
    repo: Repo
    checkAll: () => Promise<{
      outcomes: usageLimitHold.BotUsageLimitHoldOutcome[]
      other: usageLimitHold.BotUsageLimitHoldOutcome
    }>
  }) => Promise<T>
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), `orca-p1-7-p2-8-${opts.name}-`))
  const sessionId = 'session-r3-1'
  const encoded = encodeAgentSessionRecord({
    ...recordFixtures.agentSessionRecordFixture(
      recordFixtures.agentSessionLeaseFixture({ sessionId })
    ),
    sessionId,
    location: {
      executionHostId: LOCAL_EXECUTION_HOST_ID,
      wslDistro: null,
      workspaceId: 'repo::C:/Repo/X',
      workspaceKind: 'git-worktree'
    }
  })
  const db = new SyncDatabase(join(dir, 'agent-sessions.db'))
  db.pragma('synchronous = OFF')
  db.exec(`BEGIN;${JOURNAL_DOMAIN_SCHEMA_001}`)
  const mutated = opts.mutate({ ...encoded })
  db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
    sessionId,
    opts.rawJson ? opts.rawJson(mutated) : JSON.stringify(mutated)
  )
  if (opts.openInTab) {
    db.prepare(
      'INSERT INTO agent_session_tabs (tab_id, session_id, position) VALUES (?, ?, 0)'
    ).run('tab-1', sessionId)
  }
  db.exec(
    `INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES ('session_tabs_recorded', '1')${opts.backfilled !== false ? ",('background_sessions_backfilled', '1')" : ''};COMMIT`
  )
  const journalDatabase = makeSqliteEffectsJournalDatabase(dir, db)
  const store = AgentSessionRecordStore.open({
    journalDatabase,
    records: loadAgentSessionStoreRows(db),
    hostId: 'host-1',
    legacySessionTabIds: [],
    teammateHomeBots: () => []
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal RuntimeStore for usage-limit checker.
  const runtimeStore = {
    getRepos: () => [CLEANUP_HOLD_REPO],
    getSettings: () => ({}),
    getProjects: () => opts.projects ?? []
  } as unknown as RuntimeStore
  const usageHost: usageLimitHold.BotUsageLimitHoldHost = {
    deps: { store },
    usageLimitContinue: {
      isSessionCachedOrLoaded: () => true,
      readCleanupUsageLimitWait: async () => 'waiting'
    }
  }
  const checker = usageLimitHold.createBotUsageLimitHoldChecker({
    store: runtimeStore,
    getHost: () => usageHost
  })
  const checkAll = async () => {
    const outcomes: usageLimitHold.BotUsageLimitHoldOutcome[] = []
    for (const variant of opts.variants ?? DEFAULT_CLEANUP_HOLD_VARIANTS) {
      outcomes.push(await checker.checkWorkspace({ ...variant, repo: CLEANUP_HOLD_REPO }))
    }
    const other = await checker.checkWorkspace({
      worktreeId: 'repo::C:/Repo/Other',
      path: 'C:/Repo/Other',
      repo: CLEANUP_HOLD_REPO
    })
    return { outcomes, other }
  }
  try {
    return await run({ sessionId, store, checker, runtimeStore, repo: CLEANUP_HOLD_REPO, checkAll })
  } finally {
    checker.dispose()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

export function openRawJournalDomainStore(
  rows: readonly [string, string][] = [],
  prefix = 'orca-raw-domain-'
) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const db = new SyncDatabase(join(root, 'agent-session-domain.db'))
  domainMigrations.migrateJournalDomainSchema(db)
  const ins = db.prepare(
    'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
  )
  rows.forEach(([id, json]) => ins.run(id, json))
  const journalDatabase = makeSqliteEffectsJournalDatabase(root, db)
  const openStore = () =>
    AgentSessionRecordStore.open({
      journalDatabase,
      records: loadAgentSessionStoreRows(db),
      hostId: 'local',
      legacySessionTabIds: [],
      teammateHomeBots: () => []
    })
  const countSql = () =>
    Number(db.prepare('SELECT COUNT(*) AS c FROM agent_session_records').get()?.c ?? 0)
  return {
    root,
    db,
    store: openStore(),
    openStore,
    countSql,
    close: () => (db.close(), rmSync(root, { recursive: true, force: true }))
  }
}

export const r14CorruptTabExprs = (a: string): readonly string[] => [
  `'${a}'||char(0)||'bad'`,
  "X'FFFE'",
  `CAST('${a}' AS BLOB)`,
  "CAST(X'FFFE' AS TEXT)",
  "''",
  "'bad'"
]
