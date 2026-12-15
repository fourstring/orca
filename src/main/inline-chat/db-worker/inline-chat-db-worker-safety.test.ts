// @orca-isolated-worker -- Suite hooks own the temporary esbuild worker bundle and real Worker thread.
import { build } from 'esbuild'
import { EventEmitter } from 'node:events'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { codexProviderHandle } from '../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { encodeAgentSessionRecord } from '../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { JOURNAL_DOMAIN_SCHEMA_001 } from '../../native-chat/agent-session-journal/database/journal-domain-schema-001'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { deleteOrcaChat } from '../../native-chat/chat-deletion/orca-chat-delete'
import { seedTestAgentSessionRecordStore } from '../../runtime/agent-session/records/agent-session-record-store-persistence.test-fixture'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import SyncDatabase from '../../sqlite/sync-database'
import { inProcessWorker } from '../../worker-threads/in-process-worker.test-fixture'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import type { WorkerRequestTransport } from '../../worker-threads/worker-thread-transport'
import { InlineChatDatabaseLifecycle } from '../inline-chat-database-lifecycle'
import {
  InlineChatDatabaseReadOnlyError,
  InlineChatDatabaseReplacedError,
  type InlineChatAnchorRecord
} from '../inline-chat-database-types'
import type { InlineChatKeepAliveCandidate } from '../inline-chat-git-commit-candidates'
import {
  createRealHostAndRuntime,
  DB_CREATED_AT,
  makeEncodedCodexInlineOwner,
  makeInlineRecord,
  QUIET_LOGGER,
  seedDomainDb as seedDomain,
  type CleanupRegistry
} from '../inline-chat-lifecycle-maintenance.test-fixture'
import { sweepOrphanedInlineChatSessions } from '../inline-chat-orphan-sweep'
import {
  isInlineChatTranscriptProtected,
  readInlineChatProviderHandleIndex,
  resetInlineChatProviderHandleIndexForTests
} from '../inline-chat-provider-handle-index'
import {
  deleteInlineChatAnchorAcrossDbs,
  deleteInlineChatThreadAcrossDbs
} from '../inline-chat-session-deletion'
import {
  inlineChatLinkageCount,
  markInlineChatSessionLinkageSync,
  observeInlineChatDeletion,
  persistInlineChatOrRollback
} from '../inline-chat-session-rollback'
import { createInlineChatTrunkKeepAliveHook } from '../inline-chat-trunk-keep-alive'
import {
  cleanupKeepAliveTempDirs,
  cleanupKeepAliveTestCase,
  commitFiles,
  GIT_AVAILABLE,
  initRepo,
  resolveGitIdentity,
  runGit
} from '../inline-chat-trunk-keep-alive.test-fixture'
import {
  InlineChatDbWorkerClient,
  resetSharedInlineChatDbWorkerClient,
  setSharedInlineChatDbWorkerFactory
} from './inline-chat-db-worker-client'
import { handleInlineChatDbRequest } from './inline-chat-db-worker-entry'
import type {
  InlineChatDbWorkerRequest,
  InlineChatDbWorkerResponse
} from './inline-chat-db-worker-protocol'

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const LINES_SHA = '1111111111111111111111111111111111111111111111111111111111111111'

let bundleRoot = ''
let workerBundlePath = ''
const tempDirs: string[] = []
const activeClients: InlineChatDbWorkerClient[] = []
const cleanups: CleanupRegistry = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeAnchorInput(anchorFilePath = 'src/old.ts') {
  return {
    repoCommonDirKey: '/repos/demo/.git',
    remoteKeys: ['git-remote:github.com/org/demo'],
    anchorKind: 'commit' as const,
    originCommitSha: COMMIT_A,
    originCommitSubject: 'feat: baseline',
    originCommitTimestamp: 1_700_000_000,
    anchorFilePath,
    startLine: 1,
    startCol: 1,
    endLine: 2,
    endCol: 10,
    selectedRawText: 'const x = 1',
    selectedLinesSha256: LINES_SHA
  }
}

function makeSyntheticKeepAliveCandidate(
  index: number,
  repoCommonDirKey: string,
  originCommitSha: string
): InlineChatKeepAliveCandidate {
  const anchor: InlineChatAnchorRecord = {
    id: `synthetic-anchor-${index}`,
    dedupKey: `dedup-${index}`,
    repoCommonDirKey,
    anchorKind: 'commit',
    uncommittedState: 'active',
    uncommittedSource: null,
    originCommitSha,
    originCommitSubject: 'feat: synthetic',
    originCommitTimestamp: 1_700_000_000,
    baseCommitSha: null,
    ownerWorktreeKey: null,
    anchorFilePath: 'src/app.ts',
    startLine: 1,
    startCol: 1,
    endLine: 1,
    endCol: 6,
    selectedRawText: 'line1',
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    selectedLinesSha256: '1'.repeat(64),
    contextBefore: '',
    contextAfter: '',
    reanchoredHistoryJson: '[]',
    reanchoredHistory: [],
    createdAt: 1_000,
    updatedAt: 1_000
  }
  return {
    anchor,
    existingTracking: [],
    resolvedFilePath: 'src/app.ts',
    resolvedStartLine: 1,
    resolvedEndLine: 1,
    selectedReference: {
      source: 'origin',
      branchRef: null,
      commitSha: originCommitSha,
      filePath: 'src/app.ts',
      startLine: 1,
      endLine: 1,
      updatedAt: 1_000
    }
  }
}

beforeAll(async () => {
  bundleRoot = mkdtempSync(join(tmpdir(), 'orca-ic-worker-safety-bundle-'))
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
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup()
  }
  setStructuredAgentSessionHost(null)
  resetSharedInlineChatDbWorkerClient()
  setSharedInlineChatDbWorkerFactory(null)
  resetInlineChatProviderHandleIndexForTests()
  await cleanupKeepAliveTestCase()
  for (const client of activeClients.splice(0)) {
    client.dispose()
    await client.retired().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

afterAll(() => {
  cleanupKeepAliveTempDirs()
  if (bundleRoot) {
    rmSync(bundleRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('InlineChatDbWorker safety regressions (real worker_threads)', () => {
  it('evicts every released linkage once observers exit', () => {
    for (let index = 0; index < 10_000; index++) {
      markInlineChatSessionLinkageSync(`link-${index}`).release()
    }
    expect(inlineChatLinkageCount()).toBe(0)
  })

  it('rejects guards for another chat or an unreservable inline database', async () => {
    const dir = makeTempDir('orca-guard-target-')
    const target = 'session-a'
    const other = 'session-b'
    await seedTestAgentSessionRecordStore(dir, {
      records: [makeInlineRecord(target), makeInlineRecord(other)]
    })
    const { host, store } = await createRealHostAndRuntime(cleanups, dir, DB_CREATED_AT + 120_000)
    const client = new InlineChatDbWorkerClient(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )
    activeClients.push(client)
    const db = await client.openDatabase(join(dir, 'inline-chats.db'))
    const state = await db.verifyWritable()
    const observer = observeInlineChatDeletion(target, host)
    try {
      const guard = observer.guard(db, state)
      const forget = (chatId: string, id: string, inlineChatGuard = guard) =>
        store.forgetChat({ chatId, sessionIds: [id], conversations: [], inlineChatGuard })
      expect(await forget(target, other)).toBe(false)
      expect(await forget(other, other)).toBe(false)
      for (const path of [{}, { dbPath: ':memory:' }]) {
        expect(await forget(target, target, observer.guard(path, state))).toBe(false)
      }
      for (const id of [target, other]) {
        expect(store.getRecord(id)).not.toBeNull()
        expect(store.deletedChats.hasSession(id)).toBe(false)
      }
      expect(await host.deps.journalDatabase.readers.database({ kind: 'deleted-chats' })).toEqual({
        kind: 'deleted-chats',
        chats: []
      })
    } finally {
      observer.release()
      await db.close()
    }
  })

  it('re-checks authoritative schema access and file replacement across idle worker reopens before destructive deletes or sweeps', async () => {
    const dir = makeTempDir('orca-ic-reopen-ro-')
    const dbPath = join(dir, 'inline-chats.db')
    const idleResolvers: (() => void)[] = []
    let idleCount = 0
    const waitForIdleTeardown = (targetCount: number): Promise<void> =>
      idleCount >= targetCount
        ? Promise.resolve()
        : new Promise<void>((resolveWait) => {
            idleResolvers.push(() => {
              if (idleCount >= targetCount) {
                resolveWait()
              }
            })
          })

    const client = new InlineChatDbWorkerClient(
      () => {
        const worker = spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
        const origTerminate = worker.terminate.bind(worker)
        worker.terminate = async () => {
          const code = await origTerminate()
          idleCount += 1
          for (const notify of idleResolvers) {
            notify()
          }
          return code
        }
        return worker
      },
      10_000,
      40
    )
    activeClients.push(client)

    const lifecycle = new InlineChatDatabaseLifecycle({
      isSqliteAvailable: () => true,
      resolveDbPath: () => dbPath,
      dbWorkerClient: client,
      now: () => DB_CREATED_AT,
      onOpened: () => {}
    })

    const openedDb = (await lifecycle.requireWritable({ createIfMissing: true }))!
    const created = await openedDb.createAnchorAndThread(makeAnchorInput(), {
      sessionId: 'sess-reopen-ro',
      forkKind: 'root',
      originWorkspaceId: 'ws-1',
      originWorktreeIdentityKey: 'wt2:local:ws-1'
    })
    const initialGen = openedDb.openGeneration

    await waitForIdleTeardown(1)
    await client.retired()

    const bump = new SyncDatabase(dbPath)
    try {
      bump.exec('PRAGMA user_version = 100')
      bump.prepare("UPDATE schema_meta SET value = '100' WHERE key = 'write_floor'").run()
    } finally {
      bump.close()
    }

    const deleteSession = vi.fn(async () => ({ outcome: 'deleted' as const }))
    const deps = { db: openedDb, deleteSession, invalidateIndex: () => {}, logger: QUIET_LOGGER }
    await expect(lifecycle.requireWritable({ createIfMissing: false })).rejects.toBeInstanceOf(
      InlineChatDatabaseReadOnlyError
    )
    expect(openedDb.readOnly).toBe(true)
    expect(openedDb.openGeneration).not.toBe(initialGen)

    await expect(deleteInlineChatThreadAcrossDbs(deps, created.thread.id)).rejects.toBeInstanceOf(
      InlineChatDatabaseReadOnlyError
    )
    await expect(deleteInlineChatAnchorAcrossDbs(deps, created.anchor.id)).rejects.toBeInstanceOf(
      InlineChatDatabaseReadOnlyError
    )
    expect(deleteSession).not.toHaveBeenCalled()
    expect(await openedDb.getThreadById(created.thread.id)).not.toBeNull()

    const orphan = makeInlineRecord('sess-orphan-ro')
    const makeHostStub = () =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal host stub for orphan sweep check.
      ({
        deps: {
          store: {
            listRecords: () => [orphan],
            getRecord: (id: string) => (id === orphan.sessionId ? orphan : null)
          }
        },
        collaboratorsForTests: () => ({ subscriptions: { subscriberCount: () => 0 } }),
        isSessionWindingDown: () => false
      }) as never

    const sweepReadOnly = await sweepOrphanedInlineChatSessions({
      inlineChatDb: openedDb,
      getHost: makeHostStub,
      deleteSession,
      now: () => DB_CREATED_AT + 180_000,
      logger: QUIET_LOGGER
    })
    expect(sweepReadOnly.skippedReason).toBe('inline-db-read-only')
    expect(sweepReadOnly.sweptSessionIds).toEqual([])
    expect(deleteSession).not.toHaveBeenCalled()

    await waitForIdleTeardown(2)
    await client.retired()
    const restoreFloor = new SyncDatabase(dbPath)
    try {
      restoreFloor.exec('PRAGMA user_version = 1')
      restoreFloor.prepare("UPDATE schema_meta SET value = '1' WHERE key = 'write_floor'").run()
    } finally {
      restoreFloor.close()
    }
    expect(await lifecycle.requireWritable({ createIfMissing: false })).toBe(openedDb)
    expect(openedDb.readOnly).toBe(false)

    await waitForIdleTeardown(3)
    await client.retired()
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${dbPath}${suffix}`, { force: true })
    }
    const replacementClient = new InlineChatDbWorkerClient(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )
    activeClients.push(replacementClient)
    const replacementDb = await replacementClient.openDatabase(dbPath, {
      now: () => DB_CREATED_AT + 50_000
    })
    await replacementDb.close()

    await expect(deleteInlineChatThreadAcrossDbs(deps, created.thread.id)).rejects.toBeInstanceOf(
      InlineChatDatabaseReplacedError
    )
    expect(openedDb.fileReplaced).toBe(true)
    expect(deleteSession).not.toHaveBeenCalled()

    const sweepReplaced = await sweepOrphanedInlineChatSessions({
      inlineChatDb: openedDb,
      getHost: makeHostStub,
      deleteSession,
      now: () => DB_CREATED_AT + 180_000,
      logger: QUIET_LOGGER
    })
    expect(sweepReplaced.skippedReason).toBe('inline-db-read-failed')
    expect(sweepReplaced.sweptSessionIds).toEqual([])
    expect(deleteSession).not.toHaveBeenCalled()

    await lifecycle.dispose()
  })

  it('preserves a committed thread when its commit ack is lost, rolls back only on confirmed absence, and preserves on unknown DB state', async () => {
    const dir = makeTempDir('orca-ic-lost-ack-')
    const dbPath = join(dir, 'inline-chats.db')
    let spawnCount = 0
    let dropAckId: number | null = null

    const client = new InlineChatDbWorkerClient(() => {
      spawnCount += 1
      const real = spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
      if (spawnCount !== 1) {
        return real
      }
      const emitter = new EventEmitter()
      real.on('message', (msg: InlineChatDbWorkerResponse) => {
        if (dropAckId !== null && msg.id === dropAckId) {
          dropAckId = null
          void real.terminate().then(() => {
            emitter.emit('exit', 1)
          })
          return
        }
        emitter.emit('message', msg)
      })
      real.on('error', (err) => emitter.emit('error', err))
      real.on('exit', (code) => {
        if (dropAckId === null) {
          emitter.emit('exit', code)
        }
      })
      const transport: WorkerRequestTransport = {
        unref: () => real.unref(),
        postMessage: (value: unknown) => {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worker transport carries InlineChatDbWorkerRequest messages.
          const req = value as InlineChatDbWorkerRequest
          if (req.store === 'inlineChat' && req.op === 'createAnchorAndThread') {
            dropAckId = req.id
          }
          real.postMessage(value)
        },
        terminate: () => real.terminate(),
        on: (...args) => emitter.on(...args),
        off: (...args) => emitter.off(...args),
        removeAllListeners: () => emitter.removeAllListeners()
      }
      return transport
    })
    activeClients.push(client)

    const db = await client.openDatabase(dbPath, { now: () => DB_CREATED_AT })
    const deleteSession = vi.fn(async () => ({ outcome: 'deleted' as const }))
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: rollback inspects host registry identity, store writability/purpose, and stateDirectory.
    const fakeHost = {
      deps: {
        journalDatabase: { stateDirectory: dir },
        store: {
          readOnly: false,
          isSessionUnreadable: () => false,
          getRecord: () => ({ purpose: 'inline-chat' })
        }
      }
    } as unknown as StructuredAgentSessionHost
    setStructuredAgentSessionHost(fakeHost)
    const ctx = { db, deleteSession, domainDbPath: join(dir, 'domain.db'), logger: QUIET_LOGGER }
    await expect(
      persistInlineChatOrRollback(ctx, 'sess-lost-ack', fakeHost, false, () =>
        db.createAnchorAndThread(makeAnchorInput('src/committed.ts'), {
          sessionId: 'sess-lost-ack',
          forkKind: 'root',
          originWorkspaceId: 'ws-1',
          originWorktreeIdentityKey: 'wt2:local:ws-1'
        })
      )
    ).rejects.toThrow()
    expect(deleteSession).not.toHaveBeenCalled()
    expect(spawnCount).toBe(2)
    expect((await db.getThreadBySessionId('sess-lost-ack'))?.sessionId).toBe('sess-lost-ack')

    await expect(
      persistInlineChatOrRollback(ctx, 'sess-confirmed-absent', fakeHost, false, async () => {
        throw new Error('pre-commit failure')
      })
    ).rejects.toThrow('pre-commit failure')
    expect(deleteSession).toHaveBeenCalledTimes(1)
    expect(deleteSession).toHaveBeenCalledWith(
      'sess-confirmed-absent',
      expect.objectContaining({
        expectedHost: fakeHost,
        singleSessionOnly: true,
        purposePolicy: 'inline-chat-only'
      })
    )
    deleteSession.mockClear()
    await db.close()
    await expect(
      persistInlineChatOrRollback(ctx, 'sess-unknown-closed', fakeHost, false, async () => {
        throw new Error('closed during write')
      })
    ).rejects.toThrow('closed during write')
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it.skipIf(!GIT_AVAILABLE)(
    'batches 502 trunk keep-alive tracking reads without exhausting the 500-waiter worker queue or starving foreground reads',
    async () => {
      const dir = makeTempDir('orca-ic-keep-alive-pressure-')
      const dbPath = join(dir, 'inline-chats.db')
      const client = new InlineChatDbWorkerClient(() =>
        spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
      )
      activeClients.push(client)
      const db = await client.openDatabase(dbPath, { now: () => 2_000 })

      const repoDir = initRepo({ 'src/app.ts': 'line1\nline2\n' })
      runGit(['checkout', '-b', 'feat-pressure'], repoDir)
      const featureSha = commitFiles(
        repoDir,
        { 'src/app.ts': 'line1\nfeat\nline2\n' },
        'feat: work'
      )
      runGit(['checkout', 'main'], repoDir)
      const mainSha = commitFiles(repoDir, { 'src/app.ts': 'line1\nmain\nline2\n' }, 'chore: main')
      const repoIdentity = await resolveGitIdentity(repoDir, 'src/app.ts')

      const listBatchedSpy = vi.spyOn(db, 'listTrunkTrackingForAnchors')
      const listSingleSpy = vi.spyOn(db, 'listTrunkTrackingForAnchor')
      const hook = createInlineChatTrunkKeepAliveHook({ now: () => 2_000 })

      const candidates = Array.from({ length: 502 }, (_, index) =>
        makeSyntheticKeepAliveCandidate(index, repoIdentity.repoCommonDirKey, featureSha)
      )
      const keepAlivePromise = hook({
        db,
        repoIdentity,
        targetCommitSha: mainSha,
        currentBranchRef: 'refs/heads/main',
        candidates,
        gitOptions: {}
      })
      const foregroundRead = db.getThreadById('nonexistent-foreground-thread')

      await expect(keepAlivePromise).resolves.toBeUndefined()
      await expect(foregroundRead).resolves.toBeNull()
      expect(listSingleSpy).not.toHaveBeenCalled()
      expect(listBatchedSpy).toHaveBeenCalledTimes(6)

      listBatchedSpy.mockClear()
      const directHeadCandidates = Array.from({ length: 502 }, (_, index) =>
        makeSyntheticKeepAliveCandidate(index, repoIdentity.repoCommonDirKey, mainSha)
      )
      await hook({
        db,
        repoIdentity,
        targetCommitSha: mainSha,
        currentBranchRef: 'refs/heads/main',
        candidates: directHeadCandidates,
        gitOptions: {}
      })
      expect(listBatchedSpy).not.toHaveBeenCalled()
      await db.close()
    }
  )

  it('fails closed transcript protection on missing explicit DB, post-stat disappearance, missing table, malformed JSON, and undecodable handle chains', async () => {
    const dir = makeTempDir('orca-ic-ownership-corrupt-')
    const codexId = '019fd532-7c11-7a90-b6de-4e1a2c3d8001'
    const claudeId = '019fd532-7c11-7a90-b6de-4e1a2c3d8002'
    const codexTarget = { agent: 'codex', filePath: `/sessions/rollout-${codexId}.jsonl` }
    const claudeTarget = { agent: 'claude', filePath: `/claude/projects/-repo/${claudeId}.jsonl` }

    setSharedInlineChatDbWorkerFactory(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )
    expect((await readInlineChatProviderHandleIndex(join(dir, 'missing.db'))).readable).toBe(false)
    expect(await isInlineChatTranscriptProtected(codexTarget, join(dir, 'missing.db'))).toBe(true)

    const seedRaw = (name: string, sql: string, row?: [string, string]) => {
      const p = join(dir, name)
      const d = new SyncDatabase(p)
      try {
        d.exec(sql)
        if (row) {
          d.prepare(
            'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
          ).run(...row)
        }
      } finally {
        d.close()
      }
      return p
    }
    const noTablePath = seedRaw('no-table.db', 'CREATE TABLE unrelated (id TEXT PRIMARY KEY)')
    expect((await readInlineChatProviderHandleIndex(noTablePath)).readable).toBe(false)
    expect(await isInlineChatTranscriptProtected(codexTarget, noTablePath)).toBe(true)

    const badJsonPath = seedRaw('bad-json.db', JOURNAL_DOMAIN_SCHEMA_001, [
      'bad-json',
      '{"purpose":"inline-chat", broken'
    ])
    expect((await readInlineChatProviderHandleIndex(badJsonPath)).readable).toBe(false)
    expect(await isInlineChatTranscriptProtected(codexTarget, badJsonPath)).toBe(true)

    const base = agentSessionRecordFixture(agentSessionLeaseFixture({ sessionId: 'bad-chain' }))
    const encoded = encodeAgentSessionRecord({
      ...base,
      sessionId: 'bad-chain',
      provider: 'codex',
      purpose: 'inline-chat',
      providerHandleChain: [
        { ...base.providerHandleChain[0]!, handle: codexProviderHandle(codexId) }
      ]
    })
    const badChainPath = seedRaw('bad-chain.db', JOURNAL_DOMAIN_SCHEMA_001, [
      'bad-chain',
      JSON.stringify({ ...encoded, providerHandleChain: 'corrupt-not-an-array' })
    ])
    expect(await isInlineChatTranscriptProtected(codexTarget, badChainPath)).toBe(true)
    expect(await isInlineChatTranscriptProtected(claudeTarget, badChainPath)).toBe(false)

    // Post-stat disappearance between main-thread stat and worker open must fail closed.
    const vanishPath = seedRaw('vanish.db', JOURNAL_DOMAIN_SCHEMA_001)
    setSharedInlineChatDbWorkerFactory(
      inProcessWorker<InlineChatDbWorkerRequest>((request) => {
        if (request.store === 'domainRead' && request.op === 'readProviderHandleRows') {
          rmSync(vanishPath, { force: true })
        }
        return handleInlineChatDbRequest(request)
      }).factory
    )
    expect((await readInlineChatProviderHandleIndex(vanishPath)).readable).toBe(false)
    expect(await isInlineChatTranscriptProtected(codexTarget, vanishPath)).toBe(true)
  })

  it('P1-4 & P1-5: protects warmed domain DB across unlink/replace races and fails closed on corrupt provider, namespace mismatch, or bad host', async () => {
    const dir = makeTempDir('orca-ic-p1-4-5-')
    const codexId = '019fd532-7c11-7a90-b6de-4e1a2c3d8001'
    const claudeId = '019fd532-7c11-7a90-b6de-4e1a2c3d8002'
    const codexTarget = { agent: 'codex', filePath: `/sessions/rollout-${codexId}.jsonl` }
    const claudeTarget = { agent: 'claude', filePath: `/claude/projects/-repo/${claudeId}.jsonl` }
    const encodedRow = (
      sessionId: string,
      overrides: Record<string, unknown> = {}
    ): [string, string] => {
      return [sessionId, JSON.stringify(makeEncodedCodexInlineOwner(sessionId, codexId, overrides))]
    }
    setSharedInlineChatDbWorkerFactory(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )

    // P1-4: external unlink & external replacement between main-file stat and -wal stat on a warmed index.
    const origStat = fsPromises.stat.bind(fsPromises)
    const runStatRace = async (dbPath: string, mutateOnFirstStat: () => void) => {
      let injected = false
      const spy = vi.spyOn(fsPromises, 'stat').mockImplementation(async (...args) => {
        const res = await origStat(...args)
        if (!injected && String(args[0]) === dbPath) {
          injected = true
          mutateOnFirstStat()
        }
        return res
      })
      try {
        expect(await isInlineChatTranscriptProtected(codexTarget, dbPath)).toBe(true)
        expect(injected).toBe(true)
      } finally {
        spy.mockRestore()
      }
    }
    const unlinkDbPath = join(dir, 'unlink-domain.db')
    seedDomain(unlinkDbPath)
    expect(await isInlineChatTranscriptProtected(codexTarget, unlinkDbPath)).toBe(false)
    await runStatRace(unlinkDbPath, () => rmSync(unlinkDbPath, { force: true }))

    const replaceDbPath = join(dir, 'replace-domain.db')
    const stagedDbPath = join(dir, 'staged-with-b.db')
    seedDomain(replaceDbPath)
    seedDomain(stagedDbPath, [encodedRow('session-inline-b')])
    expect(await isInlineChatTranscriptProtected(codexTarget, replaceDbPath)).toBe(false)
    await runStatRace(replaceDbPath, () => renameSync(stagedDbPath, replaceDbPath))

    // P1-5: valid Codex control, corrupt provider, provider/chain mismatch, bad host, ssh:server, broken chain.
    const validPath = join(dir, 'valid.db')
    seedDomain(validPath, [encodedRow('session-alpha-1')])
    expect((await readInlineChatProviderHandleIndex(validPath)).readable).toBe(true)
    expect(await isInlineChatTranscriptProtected(codexTarget, validPath)).toBe(true)
    expect(await isInlineChatTranscriptProtected(claudeTarget, validPath)).toBe(false)

    const spacePath = join(dir, 'space-provider.db')
    seedDomain(spacePath, [encodedRow('session-alpha-1', { provider: 'codex ' })])
    expect((await readInlineChatProviderHandleIndex(spacePath)).readable).toBe(false)
    expect(await isInlineChatTranscriptProtected(codexTarget, spacePath)).toBe(true)

    const mismatchPath = join(dir, 'mismatch-provider.db')
    seedDomain(mismatchPath, [encodedRow('session-alpha-1', { provider: 'claude' })])
    const mismatchIndex = await readInlineChatProviderHandleIndex(mismatchPath)
    expect(mismatchIndex.readable).toBe(false)
    expect(mismatchIndex.entries).toEqual([])
    expect(await isInlineChatTranscriptProtected(codexTarget, mismatchPath)).toBe(true)

    const badLoc = {
      executionHostId: 'not-a-host',
      wslDistro: null,
      workspaceId: 'repo::/tmp/wt',
      workspaceKind: 'git-worktree'
    }
    const badHostPath = join(dir, 'bad-host.db')
    seedDomain(badHostPath, [encodedRow('session-alpha-1', { location: badLoc })])
    expect((await readInlineChatProviderHandleIndex(badHostPath)).readable).toBe(false)
    expect(await isInlineChatTranscriptProtected(codexTarget, badHostPath)).toBe(true)

    const sshPath = join(dir, 'ssh-host.db')
    seedDomain(sshPath, [
      encodedRow('session-alpha-1', { location: { ...badLoc, executionHostId: 'ssh:server' } })
    ])
    const sshIndex = await readInlineChatProviderHandleIndex(sshPath)
    expect(sshIndex.readable).toBe(true)
    expect(sshIndex.entries).toEqual([])
    expect(await isInlineChatTranscriptProtected(codexTarget, sshPath)).toBe(false)

    const brokenChainPath = join(dir, 'broken-chain.db')
    seedDomain(brokenChainPath, [encodedRow('session-alpha-1', { providerHandleChain: 'broken' })])
    expect((await readInlineChatProviderHandleIndex(brokenChainPath)).readable).toBe(true)
    expect(await isInlineChatTranscriptProtected(codexTarget, brokenChainPath)).toBe(true)
    expect(await isInlineChatTranscriptProtected(claudeTarget, brokenChainPath)).toBe(false)
  })

  it('P1-2 Repro A & B: blocks orphan deletion across queued createThreadOnAnchor and commit-lane subscriber/insert/schema-ro races while sweeping clean orphans', async () => {
    const dir = makeTempDir('orca-ic-p1-2-')
    const nowMs = DB_CREATED_AT + 120_000

    // Repro A: FIFO createThreadOnAnchor queued right behind getThreadBySessionId on same worker.
    const reproAPath = join(dir, 'repro-a.db')
    const clientA = new InlineChatDbWorkerClient(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )
    activeClients.push(clientA)
    const dbA = await clientA.openDatabase(reproAPath, { now: () => DB_CREATED_AT })
    const rootThread = (sessionId: string) => ({
      sessionId,
      forkKind: 'root' as const,
      originWorkspaceId: 'ws-1',
      originWorktreeIdentityKey: 'wt2:local:ws-1'
    })
    const anchorA = (
      await dbA.createAnchorAndThread(makeAnchorInput('src/a.ts'), rootThread('seed-a'))
    ).anchor
    const recA = makeInlineRecord('orphan-insert')
    const origLookup = dbA.getThreadBySessionId
    let queuedInsert: Promise<unknown> | null = null
    dbA.getThreadBySessionId = (sessionId, fence) => {
      const pending = origLookup(sessionId, fence)
      if (sessionId === 'orphan-insert' && queuedInsert === null) {
        queuedInsert = dbA.createThreadOnAnchor(anchorA.id, rootThread('orphan-insert'))
      }
      return pending
    }
    const deleteA = vi.fn(async () => ({ outcome: 'deleted' as const }))
    await seedTestAgentSessionRecordStore(dir, { records: [recA] })
    const { host: hostA } = await createRealHostAndRuntime(cleanups, dir, nowMs)
    const resA = await sweepOrphanedInlineChatSessions({
      inlineChatDb: dbA,
      deleteSession: deleteA,
      getHost: () => hostA,
      now: () => nowMs,
      logger: QUIET_LOGGER
    })
    await queuedInsert
    expect(resA.sweptSessionIds).toEqual([])
    expect(deleteA).not.toHaveBeenCalled()
    expect((await origLookup('orphan-insert'))?.sessionId).toBe('orphan-insert')
    await dbA.close()

    // Repro B: real deleteOrcaChat commit-lane races (subscriber, DB insert, schema read-only) + clean control.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: deleteOrcaChat reads only these runtime fields.
    const runtime = {
      ensureStructuredAgentSessionHost: async () => {},
      bots: { list: () => [] },
      getOrchestrationDb: () => {
        throw new Error('no orchestration db')
      }
    } as unknown as OrcaRuntimeService
    for (const scenario of ['subscriber', 'db-insert', 'schema-ro', 'clean'] as const) {
      const dbPath = join(dir, `repro-b-${scenario}.db`)
      const client = new InlineChatDbWorkerClient(() =>
        spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
      )
      activeClients.push(client)
      const db = await client.openDatabase(dbPath, { now: () => DB_CREATED_AT })
      const anchor = (
        await db.createAnchorAndThread(makeAnchorInput('src/b.ts'), rootThread(`seed-${scenario}`))
      ).anchor
      const candidate = makeInlineRecord(`orphan-${scenario}`)
      let subscriberCount = 0
      const forgetChat = vi.fn(async () => scenario === 'clean')
      let injected = false
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: host stub exercising real deleteOrcaChat commit lane.
      const host = {
        deps: {
          store: {
            readOnly: false,
            listRecords: () => [candidate],
            getRecord: (id: string) => (id === candidate.sessionId ? candidate : null),
            getConversation: () => null,
            listConversations: () => [],
            getVisibleSessionTabIndex: () => ({ present: true, sessionIds: [] }),
            isSessionUnreadable: () => false,
            forgetChat
          },
          adapter: {}
        },
        hasSession: () => false,
        isSessionTabVisible: () => false,
        getSessionSubscriberCount: (id: string) =>
          id === candidate.sessionId ? subscriberCount : 0,
        mutations: { removeStatus: vi.fn() },
        serialize: async (_id: string, work: () => Promise<unknown>) => {
          if (!injected) {
            injected = true
            if (scenario === 'subscriber') {
              subscriberCount = 1
            } else if (scenario === 'db-insert') {
              await db.createThreadOnAnchor(anchor.id, rootThread(candidate.sessionId))
            } else if (scenario === 'schema-ro') {
              const ext = new SyncDatabase(dbPath)
              try {
                ext.exec('PRAGMA user_version = 100')
                ext.prepare("UPDATE schema_meta SET value = '100' WHERE key = 'write_floor'").run()
              } finally {
                ext.close()
              }
            }
          }
          return work()
        }
      } as unknown as StructuredAgentSessionHost
      setStructuredAgentSessionHost(host)
      const warnings: unknown[][] = []
      const res = await sweepOrphanedInlineChatSessions({
        inlineChatDb: db,
        getHost: () => host,
        deleteSession: (sessionId, fence) => deleteOrcaChat(runtime, sessionId, fence),
        now: () => nowMs,
        logger: { warn: (...args: unknown[]) => warnings.push(args) }
      })
      expect(warnings.filter((args) => String(args[0]).includes('threw'))).toEqual([])
      expect(injected).toBe(true)
      if (scenario === 'clean') {
        expect(forgetChat).toHaveBeenCalledTimes(1)
        expect(res.sweptSessionIds).toEqual([candidate.sessionId])
      } else {
        expect(forgetChat).not.toHaveBeenCalled()
        expect(res.sweptSessionIds).toEqual([])
      }
      await db.close()
    }
  })
})
