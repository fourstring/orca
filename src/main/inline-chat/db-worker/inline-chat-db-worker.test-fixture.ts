// Runs the inline-chat DB worker's real request handler behind the same async worker-queue
// boundary so unit tests execute real SQLite without building out/main/inline-chat-db-worker-entry.js.
import { build } from 'esbuild'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import SyncDatabase from '../../sqlite/sync-database'
import { inProcessWorker } from '../../worker-threads/in-process-worker.test-fixture'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import {
  InlineChatDatabaseReplacedError,
  type InlineChatDatabaseOpenOptions
} from '../inline-chat-database-types'
import {
  DB_CREATED_AT,
  QUIET_LOGGER,
  seedRootThread
} from '../inline-chat-lifecycle-maintenance.test-fixture'
import { deleteInlineChatThreadAcrossDbs } from '../inline-chat-session-deletion'
import {
  InlineChatDbWorkerClient,
  setSharedInlineChatDbWorkerFactory,
  type InlineChatDatabaseHandle
} from './inline-chat-db-worker-client'
import { closeInlineChatDbStores, handleInlineChatDbRequest } from './inline-chat-db-worker-entry'

export function createInProcessInlineChatDbWorkerClient(): InlineChatDbWorkerClient {
  return new InlineChatDbWorkerClient(inProcessWorker(handleInlineChatDbRequest).factory)
}

export function installInProcessInlineChatDbWorker(): () => void {
  setSharedInlineChatDbWorkerFactory(inProcessWorker(handleInlineChatDbRequest).factory)
  return () => {
    setSharedInlineChatDbWorkerFactory(null)
    closeInlineChatDbStores()
  }
}

export async function openInProcessInlineChatDatabase(
  dbPath: string,
  options?: InlineChatDatabaseOpenOptions
): Promise<{ client: InlineChatDbWorkerClient; db: InlineChatDatabaseHandle }> {
  const client = createInProcessInlineChatDbWorkerClient()
  const db = await client.openDatabase(dbPath, options)
  return { client, db }
}

export function mutateInlineChatSchemaMeta(
  dbPath: string,
  options: { version: number; writeFloor: string; dbCreatedAt?: number }
): void {
  const raw = new SyncDatabase(dbPath)
  try {
    raw.exec(`PRAGMA user_version = ${options.version}`)
    raw
      .prepare("UPDATE schema_meta SET value = ? WHERE key = 'write_floor'")
      .run(options.writeFloor)
    if (options.dbCreatedAt !== undefined) {
      raw
        .prepare("UPDATE schema_meta SET value = ? WHERE key = 'db_created_at'")
        .run(options.dbCreatedAt)
    }
  } finally {
    raw.close()
  }
}

export async function runReadOnlyToWritableReproA(client: InlineChatDbWorkerClient, dir: string) {
  const dbPath = join(dir, 'repro-a.db')
  const seed = await client.openDatabase(dbPath, { now: () => DB_CREATED_AT })
  const seeded = await seedRootThread(seed, 1, 'sess-split-brain')
  await seed.close()
  mutateInlineChatSchemaMeta(dbPath, { version: 100, writeFloor: '100' })
  const roHandle = await client.openDatabase(dbPath, { now: () => DB_CREATED_AT })
  const initialReadOnly = roHandle.readOnly
  mutateInlineChatSchemaMeta(dbPath, { version: 1, writeFloor: '1' })
  const lookup = await roHandle.getThreadBySessionId('nonexistent', { requireWritable: true })
  const afterLookupReadOnly = roHandle.readOnly
  const added = await seedRootThread(roHandle, 2, 'sess-after-unlock')
  const deletedSessions: string[] = []
  const del = await deleteInlineChatThreadAcrossDbs(
    {
      db: roHandle,
      deleteSession: async (id) => {
        deletedSessions.push(id)
        return { outcome: 'deleted' }
      },
      invalidateIndex: () => {},
      logger: QUIET_LOGGER
    },
    seeded.thread.id
  )
  const seededAfterDelete = await roHandle.getThreadById(seeded.thread.id)
  const addedAfterDelete = await roHandle.getThreadById(added.thread.id)
  await roHandle.close()
  return {
    initialReadOnly,
    lookup,
    afterLookupReadOnly,
    addedSessionId: added.thread.sessionId,
    deleteOutcome: del.outcome,
    deletedSessions,
    seededAfterDelete,
    addedStillPresent: addedAfterDelete !== null
  }
}

export async function runReadOnlyToWritableReproB(client: InlineChatDbWorkerClient, dir: string) {
  const dbPath = join(dir, 'repro-b.db')
  const seed = await client.openDatabase(dbPath, { now: () => 10_000 })
  await seed.close()
  mutateInlineChatSchemaMeta(dbPath, { version: 100, writeFloor: '100' })
  const ro2 = await client.openDatabase(dbPath, { now: () => 10_000 })
  const ro2Sibling = await client.openDatabase(dbPath, { now: () => 10_000 })
  const initialGen = ro2.openGeneration
  mutateInlineChatSchemaMeta(dbPath, { version: 1, writeFloor: '1', dbCreatedAt: 90_000 })
  const refreshErr = await ro2.refreshOpenState().then(
    () => null,
    (error: unknown) => error
  )
  const siblingErr = await ro2Sibling.refreshOpenState().then(
    () => null,
    (error: unknown) => error
  )
  const fresh2 = await client.openDatabase(dbPath, { now: () => 90_000 })
  const freshReadOnly = fresh2.readOnly
  const freshDbCreatedAt = await fresh2.getDbCreatedAt()
  const created = await seedRootThread(fresh2, 3, 'sess-fresh-2')
  await fresh2.close()

  const dbPathDirect = join(dir, 'repro-b-direct.db')
  const seedDirect = await client.openDatabase(dbPathDirect, { now: () => 10_000 })
  await seedDirect.close()
  mutateInlineChatSchemaMeta(dbPathDirect, { version: 100, writeFloor: '100' })
  const roDirect = await client.openDatabase(dbPathDirect, { now: () => 10_000 })
  mutateInlineChatSchemaMeta(dbPathDirect, { version: 1, writeFloor: '1', dbCreatedAt: 95_000 })
  const freshDirect = await client.openDatabase(dbPathDirect, { now: () => 95_000 })
  const directReadOnly = freshDirect.readOnly
  const directCreated = await seedRootThread(freshDirect, 4, 'sess-direct-2')
  const roDirectErr = await roDirect.refreshOpenState().then(
    () => null,
    (error: unknown) => error
  )
  await freshDirect.close()
  return {
    refreshRejectedReplaced: refreshErr instanceof InlineChatDatabaseReplacedError,
    siblingRejectedReplaced: siblingErr instanceof InlineChatDatabaseReplacedError,
    ro2FileReplaced: ro2.fileReplaced,
    ro2ReadOnly: ro2.readOnly,
    ro2GenerationChanged: ro2.openGeneration !== initialGen,
    freshReadOnly,
    freshDbCreatedAt,
    createdSessionId: created.thread.sessionId,
    directReadOnly,
    directSessionId: directCreated.thread.sessionId,
    roDirectRejectedReplaced: roDirectErr instanceof InlineChatDatabaseReplacedError
  }
}

export async function buildInlineChatDbWorkerBundle(prefix: string): Promise<{
  bundleRoot: string
  workerBundlePath: string
}> {
  const bundleRoot = mkdtempSync(join(tmpdir(), prefix))
  await build({
    entryPoints: [resolve('src/main/inline-chat/db-worker/inline-chat-db-worker-entry.ts')],
    outdir: bundleRoot,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent'
  })
  return { bundleRoot, workerBundlePath: join(bundleRoot, 'inline-chat-db-worker-entry.js') }
}

export function spawnBundledInlineChatDbWorkerClient(workerBundlePath: string): {
  client: InlineChatDbWorkerClient
  getWorker: () => ReturnType<typeof spawnWorkerThread> | null
} {
  let activeWorker: ReturnType<typeof spawnWorkerThread> | null = null
  const client = new InlineChatDbWorkerClient(() => {
    activeWorker = spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    return activeWorker
  })
  return { client, getWorker: () => activeWorker }
}

export function makeLocalFolderInlineChatRuntime(dir: string): OrcaRuntimeService {
  const worktreeId = `folder::${dir}`
  const folderRepo = { id: 'folder', path: dir, kind: 'folder' }
  const storeStub = {
    getRepos: () => [folderRepo],
    getRepo: (id: string) => (id === 'folder' ? folderRepo : undefined),
    getWorktreeMeta: () => undefined,
    getSettings: () => ({})
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: local folder runtime fixture for real InlineChatService regressions.
  return {
    resolveRuntimeFileTarget: async () => ({
      route: { kind: 'local' },
      executionHostId: 'local',
      worktree: {
        id: worktreeId,
        repoId: 'folder',
        path: dir,
        identity: { key: 'wt2:local:folder-1' }
      }
    }),
    requireStore: () => storeStub,
    store: storeStub
  } as unknown as OrcaRuntimeService
}

export { closeInlineChatDbStores }
