// @orca-isolated-worker -- Suite hooks own the temporary esbuild worker bundle and real Worker thread.
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import { migrateSqliteSchema, type SqliteMigration } from '../../sqlite/sqlite-schema-write-floor'
import SyncDatabase from '../../sqlite/sync-database'
import { INLINE_CHAT_MIGRATIONS } from '../inline-chat-database-schema'
import { InlineChatDatabaseReadOnlyError } from '../inline-chat-database-types'
import { InlineChatTurnContextController } from '../inline-chat-turn-context-wiring'
import { InlineChatDbWorkerClient } from './inline-chat-db-worker-client'

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const LINES_SHA = '1111111111111111111111111111111111111111111111111111111111111111'

let bundleRoot = ''
let workerBundlePath = ''
const tempDirs: string[] = []
const activeClients: InlineChatDbWorkerClient[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeAll(async () => {
  bundleRoot = mkdtempSync(join(tmpdir(), 'orca-inline-chat-db-worker-bundle-'))
  await build({
    entryPoints: [resolve('src/main/inline-chat/db-worker/inline-chat-db-worker-entry.ts')],
    outdir: bundleRoot,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent'
  })
  workerBundlePath = join(bundleRoot, 'inline-chat-db-worker-entry.js')
})

afterEach(async () => {
  for (const client of activeClients.splice(0)) {
    client.dispose()
    await client.retired().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

afterAll(() => {
  if (bundleRoot) {
    rmSync(bundleRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function spawnRealClient(): InlineChatDbWorkerClient {
  const client = new InlineChatDbWorkerClient(() =>
    spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
  )
  activeClients.push(client)
  return client
}

describe('InlineChatDbWorkerClient (real worker_threads)', () => {
  it('runs CRUD, Set/Map trunk tracking, and FIFO serialized writes/reads in a real Worker thread', async () => {
    const dir = makeTempDir('orca-ic-worker-crud-')
    const dbPath = join(dir, 'inline-chats.db')
    let clock = 1_800_000_000_000
    const nextNow = () => {
      clock += 1_000
      return clock
    }
    const client = spawnRealClient()
    const db = await client.openDatabase(dbPath, { now: nextNow })
    expect(db.isOpen()).toBe(true)
    expect(db.readOnly).toBe(false)
    expect(await db.checkIntegrity()).toBe(true)

    const created = await db.createAnchorAndThread(
      {
        repoCommonDirKey: '/repos/demo/.git',
        remoteKeys: ['git-remote:github.com/org/demo'],
        anchorKind: 'commit',
        originCommitSha: COMMIT_A,
        originCommitSubject: 'feat: initial',
        originCommitTimestamp: 1_700_000_000,
        anchorFilePath: 'src/index.ts',
        startLine: 10,
        startCol: 1,
        endLine: 15,
        endCol: 10,
        selectedRawText: 'export const x = 1',
        selectedLinesSha256: LINES_SHA
      },
      {
        sessionId: 'sess-worker-1',
        forkKind: 'root',
        originWorkspaceId: 'ws-1',
        originWorktreeIdentityKey: 'wt2:local:ws-1',
        title: 'Initial title'
      }
    )

    // Enqueue a fire-and-forget write followed immediately by a read to verify FIFO serialization.
    const writePromise = db.updateThreadDeliveredInstructions(
      created.thread.id,
      'k'.repeat(64),
      '{"provider":"claude"}'
    )
    const readAfterWrite = await db.getThreadBySessionId('sess-worker-1')
    expect(await writePromise).toBe(true)
    expect(readAfterWrite?.deliveredInstructionsKey).toBe('k'.repeat(64))
    expect(readAfterWrite?.deliveredInstructionsContext).toBe('{"provider":"claude"}')

    // Verify Set and Map arguments round-trip over worker structured clone.
    const tracking = await db.upsertTrunkTracking(
      {
        anchorId: created.anchor.id,
        repoCommonDirKey: '/repos/demo/.git',
        branchRef: 'refs/heads/main',
        trackingCommitSha: COMMIT_B,
        trackingFilePath: 'src/index.ts',
        trackingStartLine: 12,
        trackingEndLine: 17
      },
      {
        headAncestorShas: new Set([COMMIT_B]),
        branchReachableShas: new Set([COMMIT_B]),
        evaluatedTrackingShas: new Map([['refs/heads/main', COMMIT_B]])
      }
    )
    expect(tracking.upserted).toBe(true)
    expect(tracking.tracking?.trackingCommitSha).toBe(COMMIT_B)

    await db.close()
    expect(db.isOpen()).toBe(false)
    expect(await db.checkIntegrity()).toBe(false)
    await expect(db.getThreadBySessionId('sess-worker-1')).rejects.toThrow(/closed/i)
  })

  it('round-trips InlineChatDatabaseReadOnlyError across the real worker boundary', async () => {
    const dir = makeTempDir('orca-ic-worker-ro-')
    const dbPath = join(dir, 'inline-chats.db')
    const raw = new SyncDatabase(dbPath)
    const futureBreaking: SqliteMigration = {
      raisesWriteFloor: true,
      sql: 'ALTER TABLE inline_chat_threads ADD COLUMN future_required TEXT NOT NULL DEFAULT ""'
    }
    migrateSqliteSchema(raw, [...INLINE_CHAT_MIGRATIONS, futureBreaking])
    raw.close()

    const client = spawnRealClient()
    const db = await client.openDatabase(dbPath)
    expect(db.readOnly).toBe(true)
    await expect(
      db.createAnchorAndThread(
        {
          repoCommonDirKey: '/repos/demo/.git',
          remoteKeys: [],
          anchorKind: 'commit',
          originCommitSha: COMMIT_A,
          anchorFilePath: 'src/ro.ts',
          startLine: 1,
          startCol: 1,
          endLine: 2,
          endCol: 1,
          selectedRawText: 'const a = 1',
          selectedLinesSha256: LINES_SHA
        },
        {
          sessionId: 'sess-ro-1',
          forkKind: 'root',
          originWorkspaceId: 'ws-1',
          originWorktreeIdentityKey: 'wt2:local:ws-1'
        }
      )
    ).rejects.toThrow(InlineChatDatabaseReadOnlyError)
    await db.close()
  })

  it('executes domainRead metadata, tombstone, and provider-handle queries inside the worker thread', async () => {
    const dir = makeTempDir('orca-ic-worker-domain-')
    const domainDbPath = join(dir, 'agent-session-domain.db')
    const raw = new SyncDatabase(domainDbPath)
    raw.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);
      CREATE TABLE agent_session_store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
      CREATE TABLE journal_items (
        item_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        hidden INTEGER NOT NULL,
        root INTEGER NOT NULL,
        kind TEXT NOT NULL,
        message_role TEXT NOT NULL
      );
    `)
    raw.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      'sess-ic-1',
      JSON.stringify({
        sessionId: 'sess-ic-1',
        provider: 'claude',
        purpose: 'inline-chat',
        location: { executionHostId: 'local', wslDistro: null }
      })
    )
    raw
      .prepare('INSERT INTO agent_session_store_meta (key, value) VALUES (?, ?)')
      .run('journal.forgotten-chat:sess-gone-1', '1')
    raw
      .prepare('INSERT INTO journal_chat_state (session_id, epoch) VALUES (?, ?)')
      .run('sess-ic-1', 1)
    raw
      .prepare(
        'INSERT INTO journal_items (item_id, session_id, epoch, hidden, root, kind, message_role) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run('item-1', 'sess-ic-1', 1, 0, 1, 'message', 'user')
    raw.close()

    const client = spawnRealClient()
    const meta = await client.readDomainSessionMetadata(domainDbPath, ['sess-ic-1'], ['sess-ic-1'])
    expect(meta.providers).toEqual([['sess-ic-1', 'claude']])
    expect(meta.messageCounts).toEqual([['sess-ic-1', 1]])

    const tombstones = await client.readDomainForgottenChatTombstones(domainDbPath, [
      'sess-gone-1',
      'sess-ic-1'
    ])
    expect(tombstones.tombstones).toEqual(['sess-gone-1'])

    const handles = await client.readDomainProviderHandleRows(domainDbPath)
    expect(handles.readable).toBe(true)
    expect(handles.rows).toHaveLength(1)
    expect(handles.rows[0]?.sessionId).toBe('sess-ic-1')
  })

  it('does not respawn an idle-torn-down worker on close() and fails closed on checkIntegrity() worker fault', async () => {
    const dir = makeTempDir('orca-ic-worker-idle-close-')
    const dbPath = join(dir, 'inline-chats.db')
    let spawnCount = 0
    let resolveFirstExit!: () => void
    const firstWorkerExited = new Promise<void>((resolve) => {
      resolveFirstExit = resolve
    })
    const client = new InlineChatDbWorkerClient(
      () => {
        spawnCount += 1
        const worker = spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
        if (spawnCount === 1) {
          const origTerminate = worker.terminate.bind(worker)
          worker.terminate = async () => {
            const code = await origTerminate()
            resolveFirstExit()
            return code
          }
        }
        return worker
      },
      10_000,
      50
    )
    activeClients.push(client)

    const db = await client.openDatabase(dbPath)
    expect(spawnCount).toBe(1)
    await firstWorkerExited
    await client.retired()

    // Closing after idle teardown must be a clean no-op without spawning a replacement worker.
    await db.close()
    expect(spawnCount).toBe(1)

    // checkIntegrity() must fail closed (return false) when the worker queue is faulted/disposed.
    const db2 = await client.openDatabase(dbPath)
    expect(spawnCount).toBe(2)
    client.dispose()
    await client.retired()
    expect(await db2.checkIntegrity()).toBe(false)
    await db2.close()
    expect(spawnCount).toBe(2)
  })

  it('keeps manual user renames atomic against concurrent persistDerivedTitle via onlyIfBlank', async () => {
    const dir = makeTempDir('orca-ic-worker-rename-race-')
    const dbPath = join(dir, 'inline-chats.db')
    const client = spawnRealClient()
    const db = await client.openDatabase(dbPath)
    const created = await db.createAnchorAndThread(
      {
        repoCommonDirKey: '/repos/demo/.git',
        remoteKeys: [],
        anchorKind: 'commit',
        originCommitSha: COMMIT_A,
        anchorFilePath: 'src/race.ts',
        startLine: 1,
        startCol: 1,
        endLine: 2,
        endCol: 1,
        selectedRawText: 'const race = 1',
        selectedLinesSha256: LINES_SHA
      },
      {
        sessionId: 'sess-rename-race',
        forkKind: 'root',
        originWorkspaceId: 'ws-1',
        originWorktreeIdentityKey: 'wt2:local:ws-1'
      }
    )

    let releaseRead!: () => void
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let markReadStarted!: () => void
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve
    })
    let markRenameSettled!: (result: unknown) => void
    const renameSettled = new Promise<unknown>((resolve) => {
      markRenameSettled = resolve
    })
    const origGetThread = db.getThreadBySessionId.bind(db)
    const origRename = db.renameThread.bind(db)
    const getThreadSpy = vi
      .spyOn(db, 'getThreadBySessionId')
      .mockImplementation(async (sessionId) => {
        const thread = await origGetThread(sessionId)
        markReadStarted()
        await readGate
        return thread
      })
    const renameSpy = vi
      .spyOn(db, 'renameThread')
      .mockImplementation(async (threadId, title, updatedAt, options) => {
        const result = await origRename(threadId, title, updatedAt, options)
        if (options?.onlyIfBlank) {
          markRenameSettled(result)
        }
        return result
      })
    const emitted: unknown[] = []
    const controller = new InlineChatTurnContextController({
      getRecord: () => null,
      getDatabaseIfAvailable: async () => db,
      peekDatabase: () => db,
      emitEvent: (event) => void emitted.push(event)
    })

    controller.turnContext.handedOver?.('sess-rename-race', {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'Auto derived first sentence.' }]
    })
    await readStarted
    const manual = await origRename(created.thread.id, 'User Custom Title')
    expect(manual?.title).toBe('User Custom Title')
    releaseRead()
    expect(await renameSettled).toBeNull()
    getThreadSpy.mockRestore()
    renameSpy.mockRestore()

    const finalThread = await db.getThreadById(created.thread.id)
    expect(finalThread?.title).toBe('User Custom Title')
    expect(emitted).toEqual([])
    await db.close()
  })
})
