// Runs the inline-chat DB worker's real request handler behind the same async worker-queue
// boundary so unit tests execute real SQLite without building out/main/inline-chat-db-worker-entry.js.
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, renameSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { vi } from 'vitest'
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
  makeEncodedCodexInlineOwner,
  QUIET_LOGGER,
  R4_CODEX_ID,
  seedDomainDb,
  seedRootThread
} from '../inline-chat-lifecycle-maintenance.test-fixture'
import {
  isInlineChatTranscriptProtected,
  readInlineChatProviderHandleIndex,
  resetInlineChatProviderHandleIndexForTests
} from '../inline-chat-provider-handle-index'
import { deleteInlineChatThreadAcrossDbs } from '../inline-chat-session-deletion'
import {
  getSharedInlineChatDbWorkerClient,
  InlineChatDbWorkerClient,
  resetSharedInlineChatDbWorkerClient,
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

export function makeLocalInlineChatRuntime(
  dir: string,
  kind: 'folder' | 'git' = 'folder'
): OrcaRuntimeService {
  const identity = { key: `wt2:local:${kind}-1` }
  const repo = { id: kind, path: dir, kind }
  const storeStub = {
    getRepos: () => [repo],
    getRepo: (id: string) => (id === kind ? repo : undefined),
    getWorktreeMeta: () => undefined,
    getSettings: () => ({})
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: local folder runtime fixture for real InlineChatService regressions.
  return {
    resolveRuntimeFileTarget: async () => ({
      route: { kind: 'local' },
      executionHostId: 'local',
      worktree: { id: `${kind}::${dir}`, repoId: kind, path: dir, identity }
    }),
    requireStore: () => storeStub,
    store: storeStub
  } as unknown as OrcaRuntimeService
}

export function resetBundledSharedInlineChatWorker(workerBundlePath: string): void {
  resetSharedInlineChatDbWorkerClient()
  resetInlineChatProviderHandleIndexForTests()
  setSharedInlineChatDbWorkerFactory(() =>
    spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
  )
}

export async function runMwmwDirectRaces(params: {
  dir: string
  workerBundlePath: string
  setPostStatHook: (hook: ((filePath: string) => void) | null) => void
}) {
  const { dir, workerBundlePath, setPostStatHook } = params
  const ownerRow: [string, string] = [
    'sess-mwmw',
    JSON.stringify(makeEncodedCodexInlineOwner('sess-mwmw'))
  ]
  const codexTarget = { agent: 'codex', filePath: `/sessions/rollout-${R4_CODEX_ID}.jsonl` }
  const swapFiles = (dbPath: string, stagedPath: string) => {
    renameSync(dbPath, `${dbPath}.park`)
    renameSync(stagedPath, dbPath)
  }
  const runDirectRace = async (
    name: string,
    walTruncated: boolean,
    concurrent: boolean,
    mutate: (dbPath: string, stagedPath: string) => void
  ) => {
    const outcomes: boolean[] = []
    let [warmSame, allInjected] = [true, true]
    for (let trial = 0; trial < (concurrent ? 1 : 3); trial += 1) {
      resetBundledSharedInlineChatWorker(workerBundlePath)
      const subDir = join(dir, `${name}-${trial}`)
      mkdirSync(subDir, { recursive: true })
      const dbPath = join(subDir, 'agent-session-domain.db')
      const stagedPath = join(subDir, 'staged.db')
      seedDomainDb(dbPath, [], { walTruncated })
      if (name !== 'rollback-insert') {
        seedDomainDb(stagedPath, [ownerRow])
      }
      const warm1 = await readInlineChatProviderHandleIndex(dbPath)
      warmSame &&= warm1 === (await readInlineChatProviderHandleIndex(dbPath))
      const client = getSharedInlineChatDbWorkerClient()
      const origRead = client.readDomainProviderHandleRows.bind(client)
      let [replies, postMainStats, injected] = [0, 0, false]
      const spy = vi.spyOn(client, 'readDomainProviderHandleRows').mockImplementation(async (p) => {
        const res = await origRead(p)
        replies += 1
        return res
      })
      setPostStatHook((filePath) => {
        if (!injected && replies >= 1 && filePath === dbPath && ++postMainStats === 2) {
          injected = true
          mutate(dbPath, stagedPath)
        }
      })
      try {
        const calls = Array.from({ length: concurrent ? 3 : 1 }, () =>
          isInlineChatTranscriptProtected(codexTarget, dbPath)
        )
        outcomes.push(...(await Promise.all(calls)))
        allInjected &&= injected
      } finally {
        setPostStatHook(null)
        spy.mockRestore()
      }
    }
    return { warmSame, injected: allInjected, outcomes }
  }
  let sameInode = true
  const rollbackInsert = await runDirectRace('rollback-insert', false, false, (dbPath) => {
    const before = statSync(dbPath, { bigint: true }).ino
    const ext = new SyncDatabase(dbPath)
    try {
      ext
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(...ownerRow)
    } finally {
      ext.close()
    }
    sameInode &&= statSync(dbPath, { bigint: true }).ino === before
  })
  return {
    noWalSwap: await runDirectRace('no-wal-swap', false, false, swapFiles),
    rollbackInsert: { ...rollbackInsert, sameInode },
    walModeSwap: await runDirectRace('wal-mode-swap', true, true, swapFiles)
  }
}

export { closeInlineChatDbStores, makeLocalInlineChatRuntime as makeLocalFolderInlineChatRuntime }
