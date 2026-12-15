// @orca-isolated-worker -- Owns temporary esbuild bundle and real worker_threads for inline-chat safety regressions.
import { spawnSync } from 'node:child_process'
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runProcessSync } from '@orca/process-host'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { resolvePinnedBunExecutable } from '../../../config/scripts/tool-invocation/pinned-bun-executable.mjs'
import { codexProviderHandle } from '../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import { encodeAgentSessionRecord } from '../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { JOURNAL_DOMAIN_SCHEMA_001 } from '../native-chat/agent-session-journal/database/journal-domain-schema-001'
import SyncDatabase from '../sqlite/sync-database'
import { inProcessWorker } from '../worker-threads/in-process-worker.test-fixture'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'

type StatHook = (filePath: string) => Promise<void> | void
let activeStatHook: StatHook | null = null
let activePostStatHook: StatHook | null = null

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const wrappedStat = async (
    filePath: Parameters<typeof actual.stat>[0],
    options?: Parameters<typeof actual.stat>[1]
  ) => {
    if (typeof filePath === 'string' && activeStatHook) {
      await activeStatHook(filePath)
    }
    const result = await actual.stat(filePath, options)
    if (typeof filePath === 'string' && activePostStatHook) {
      await activePostStatHook(filePath)
    }
    return result
  }
  return {
    ...actual,
    default: { ...actual, stat: wrappedStat },
    stat: wrappedStat
  }
})

import {
  getSharedInlineChatDbWorkerClient,
  InlineChatDbWorkerClient,
  resetSharedInlineChatDbWorkerClient,
  setSharedInlineChatDbWorkerFactory
} from './db-worker/inline-chat-db-worker-client'
import { handleInlineChatDbRequest } from './db-worker/inline-chat-db-worker-entry'
import type { InlineChatDbWorkerRequest } from './db-worker/inline-chat-db-worker-protocol'
import {
  buildInlineChatDbWorkerBundle,
  makeLocalFolderInlineChatRuntime,
  resetBundledSharedInlineChatWorker,
  runMwmwDirectRaces,
  spawnBundledInlineChatDbWorkerClient
} from './db-worker/inline-chat-db-worker.test-fixture'
import { openInlineChatDatabase } from './inline-chat-database'
import {
  InlineChatDatabaseReplacedError,
  type InlineChatDbWorkerOpenIfExistsOptions,
  type InlineChatDbWorkerOpenOptions
} from './inline-chat-database-types'
import { runRealCodexSweepShouldDelete } from './inline-chat-git-rename-tracker.test-fixture'
import {
  makeAnchorInput,
  makeEncodedCodexInlineOwner,
  openSweepRaceDb,
  QUIET_LOGGER
} from './inline-chat-lifecycle-maintenance.test-fixture'
import {
  isInlineChatTranscriptProtected,
  readInlineChatProviderHandleIndex,
  resetInlineChatProviderHandleIndexForTests
} from './inline-chat-provider-handle-index'
import { InlineChatService } from './inline-chat-service'
import {
  createInlineChatRepoIdentityCache,
  type CachedInlineChatFolderIdentity,
  type CachedInlineChatGitIdentity,
  type InlineChatRepoCacheQuery
} from './inline-chat-repo-identity-cache'

const tempDirs: string[] = []
const activeClients: InlineChatDbWorkerClient[] = []
const activeServices: InlineChatService[] = []
let bundleRoot = ''
let workerBundlePath = ''

const bunExecutable = resolvePinnedBunExecutable(
  join(import.meta.dirname, '../../..'),
  runProcessSync
)

beforeAll(async () => {
  const built = await buildInlineChatDbWorkerBundle('orca-ic-r3-bundle-')
  bundleRoot = built.bundleRoot
  workerBundlePath = built.workerBundlePath
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  activeStatHook = null
  activePostStatHook = null
  vi.restoreAllMocks()
  for (const service of activeServices.splice(0)) {
    await service.dispose()
  }
  for (const client of activeClients.splice(0)) {
    client.dispose()
    await client.retired()
  }
  resetSharedInlineChatDbWorkerClient()
  setSharedInlineChatDbWorkerFactory(null)
  resetInlineChatProviderHandleIndexForTests()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

afterAll(() => {
  if (bundleRoot) {
    rmSync(bundleRoot, { recursive: true, force: true })
  }
})

function makeGitFixture(prefix: string) {
  const repoDir = makeTempDir(prefix)
  const gitDir = join(repoDir, '.git')
  mkdirSync(gitDir, { recursive: true })
  const configPath = join(gitDir, 'config')
  writeFileSync(configPath, '[core]\n\trepositoryformatversion = 0\n')
  const configStat = statSync(configPath)

  const query: InlineChatRepoCacheQuery = {
    workspaceRoot: repoDir,
    probeDir: repoDir,
    runtimeKey: 'local',
    workspaceKind: 'git',
    worktreeBaseRef: 'main',
    platform: process.platform
  }
  const makeEntry = (repoCommonDirKey: string, mtimeMs: number): CachedInlineChatGitIdentity => ({
    kind: 'git',
    repoCommonDirKey,
    repoRoot: repoDir,
    normalizedRepoRoot: repoDir,
    gitCommonDir: gitDir,
    remoteKeys: [],
    trunkRef: 'refs/heads/main',
    watchedStamps: [{ path: configPath, mtimeMs, size: configStat.size }],
    hadDotGitMarker: true,
    scopeRoot: repoDir,
    aliasPaths: [repoDir]
  })

  return { repoDir, configPath, configStat, query, makeEntry }
}

describe('inline-chat repo-identity cache concurrency and cancellation races', () => {
  it('does not return a stale git entry when invalidated and replaced during awaited freshness stat', async () => {
    const { repoDir, configPath, configStat, query, makeEntry } =
      makeGitFixture('orca-ic-cache-stale-')
    const cache = createInlineChatRepoIdentityCache(process.platform)
    const oldEntry = makeEntry('repo-old', configStat.mtimeMs)
    const newEntry = makeEntry('repo-new', configStat.mtimeMs)
    await cache.store(query, repoDir, oldEntry)

    let markStatEntered!: () => void
    const statEntered = new Promise<void>((resolve) => {
      markStatEntered = resolve
    })
    let releaseStat!: () => void
    const statGate = new Promise<void>((resolve) => {
      releaseStat = resolve
    })
    let pausedOnce = false
    activeStatHook = async (filePath) => {
      if (!pausedOnce && filePath === configPath) {
        pausedOnce = true
        markStatEntered()
        await statGate
      }
    }

    const lookupPromise = cache.lookup(query)
    await statEntered

    cache.invalidate()
    await cache.store(query, repoDir, newEntry)
    releaseStat()

    const resolved = await lookupPromise
    expect(resolved).toBe(newEntry)
  })

  it('does not evict a replacement entry when an outdated freshness check completes as stale', async () => {
    const { repoDir, configPath, configStat, query, makeEntry } =
      makeGitFixture('orca-ic-cache-evict-')
    const cache = createInlineChatRepoIdentityCache(process.platform)
    // Old entry carries a stale mtime so its freshness check evaluates to false after the gate releases.
    const oldStaleEntry = makeEntry('repo-old-stale', configStat.mtimeMs - 5_000)
    const replacementEntry = makeEntry('repo-replacement', configStat.mtimeMs)
    await cache.store(query, repoDir, oldStaleEntry)

    let markStatEntered!: () => void
    const statEntered = new Promise<void>((resolve) => {
      markStatEntered = resolve
    })
    let releaseStat!: () => void
    const statGate = new Promise<void>((resolve) => {
      releaseStat = resolve
    })
    let pausedOnce = false
    activeStatHook = async (filePath) => {
      if (!pausedOnce && filePath === configPath) {
        pausedOnce = true
        markStatEntered()
        await statGate
      }
    }

    const lookupPromise = cache.lookup(query)
    await statEntered

    cache.invalidate()
    await cache.store(query, repoDir, replacementEntry)
    releaseStat()

    // First lookup retries after noticing generation/entry conflict and sees replacementEntry.
    expect(await lookupPromise).toBe(replacementEntry)
    // A subsequent lookup must still hit replacementEntry (never evicted by the stale first attempt).
    expect(await cache.lookup(query)).toBe(replacementEntry)
  })

  it('rejects with AbortError when AbortSignal is aborted before or during a warm folder cache lookup', async () => {
    const folderDir = makeTempDir('orca-ic-cache-abort-')
    const cache = createInlineChatRepoIdentityCache(process.platform)
    const query: InlineChatRepoCacheQuery = {
      workspaceRoot: folderDir,
      probeDir: folderDir,
      runtimeKey: 'local',
      workspaceKind: 'folder',
      worktreeBaseRef: '',
      platform: process.platform
    }
    const entry: CachedInlineChatFolderIdentity = {
      kind: 'folder',
      repoCommonDirKey: `folder:${folderDir}`,
      repoRoot: folderDir,
      normalizedRepoRoot: folderDir,
      scopeRoot: folderDir,
      aliasPaths: [folderDir]
    }
    await cache.store(query, folderDir, entry)

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(cache.lookup(query, preAborted.signal)).rejects.toMatchObject({
      name: 'AbortError'
    })

    // Confirm the warm entry is still intact and readable with an active signal.
    expect(await cache.lookup(query, new AbortController().signal)).toBe(entry)
  })
})

const BUN_LAST_CHECK_RACE_CHILD = `
import fs from 'node:fs'
import { join } from 'node:path'
import SyncDatabase from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../sqlite/sync-database.ts')).href)}

const directory = process.argv.at(-1)
const dbPath = join(directory, 'race.db')
const parkPath = join(directory, 'race.park')
const seeded = new SyncDatabase(dbPath)
seeded.exec('CREATE TABLE t(x); INSERT INTO t VALUES(42)')
seeded.close()
const seededSize = fs.statSync(dbPath).size

const origExistsSync = fs.existsSync.bind(fs)
let raced = false
fs.existsSync = (target) => {
  const ok = origExistsSync(target)
  if (!raced && ok && String(target) === dbPath) {
    raced = true
    fs.renameSync(dbPath, parkPath)
  }
  return ok
}
let threw = false
try {
  new SyncDatabase(dbPath, { fileMustExist: true }).close()
} catch {
  threw = true
} finally {
  fs.existsSync = origExistsSync
}
console.log(JSON.stringify({
  raced,
  threw,
  origExistsAfter: fs.existsSync(dbPath),
  parkSizeMatches: fs.existsSync(parkPath) && fs.statSync(parkPath).size === seededSize
}))
`

describe('Stage 2 R3 inline-chat & DB worker safety regressions', () => {
  it('P1-1: InlineChatService never retries stale renameThread, deleteThread, or deleteAnchor across same-inode watermark replacement (live or retired), then allows fresh calls', async () => {
    for (const retireWorker of [false, true]) {
      for (const swapSessionId of [false, true]) {
        for (const op of ['rename', 'deleteThread', 'deleteAnchor'] as const) {
          const dir = makeTempDir(`orca-r3-p1-1-${op}-`)
          const dbPath = join(dir, 'inline-chats.db')
          const seeded = openInlineChatDatabase(dbPath, { now: () => 10_000 })
          const created = seeded.createAnchorAndThread(makeAnchorInput(1), {
            sessionId: 'source',
            forkKind: 'root',
            originWorkspaceId: 'ws-1',
            originWorktreeIdentityKey: 'wt2:local:ws-1',
            title: 'initial'
          })
          seeded.close()

          const { client, getWorker } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
          activeClients.push(client)
          const nativeDelete = vi.fn(async () => ({ outcome: 'deleted' as const }))
          const service = new InlineChatService({
            runtime: makeLocalFolderInlineChatRuntime(dir),
            dbPath,
            domainDbPath: null,
            dbWorkerClient: client,
            deleteOrcaChat: nativeDelete,
            now: () => 10_000,
            logger: QUIET_LOGGER
          })
          activeServices.push(service)

          const warmed = await service.renameThread({ threadId: created.thread.id, title: 'warm' })
          expect(warmed.thread.title).toBe('warm')

          const beforeStat = statSync(dbPath, { bigint: true })
          const ext = new SyncDatabase(dbPath)
          try {
            ext.prepare("UPDATE schema_meta SET value = 90000 WHERE key = 'db_created_at'").run()
            if (swapSessionId) {
              ext
                .prepare('UPDATE inline_chat_threads SET session_id = ? WHERE id = ?')
                .run('other-session', created.thread.id)
            }
          } finally {
            ext.close()
          }
          expect(statSync(dbPath, { bigint: true }).ino).toBe(beforeStat.ino)

          if (retireWorker) {
            await getWorker()!.terminate()
            await client.retired()
          }

          const staleCall =
            op === 'rename'
              ? service.renameThread({ threadId: created.thread.id, title: 'BAD' })
              : op === 'deleteThread'
                ? service.deleteThread({ threadId: created.thread.id })
                : service.deleteAnchor({ anchorId: created.anchor.id })
          await expect(staleCall).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
          expect(nativeDelete).not.toHaveBeenCalled()

          const verify = new SyncDatabase(dbPath, { readonly: true, fileMustExist: true })
          try {
            expect(
              verify
                .prepare('SELECT title, session_id FROM inline_chat_threads WHERE id = ?')
                .get(created.thread.id)
            ).toEqual({ title: 'warm', session_id: swapSessionId ? 'other-session' : 'source' })
          } finally {
            verify.close()
          }

          const fresh = await service.renameThread({
            threadId: created.thread.id,
            title: 'fresh-ok'
          })
          expect(fresh.thread.title).toBe('fresh-ok')
          await service.dispose()
        }
      }
    }
  })

  it('P1-4: protects transcript across WAL-only commit injected after post-worker WAL stat and before trailing main stat on a warmed index', async () => {
    const dir = makeTempDir('orca-r3-p1-4-')
    const dbPath = join(dir, 'agent-session-domain.db')
    const codexId = '019fd532-7c11-7a90-b6de-4e1a2c3d9999'
    const codexTarget = { agent: 'codex', filePath: `/sessions/rollout-${codexId}.jsonl` }

    const writer = new SyncDatabase(dbPath)
    try {
      writer.pragma('journal_mode = WAL')
      writer.pragma('wal_autocheckpoint = 0')
      writer.exec(JOURNAL_DOMAIN_SCHEMA_001)
      writer.pragma('wal_checkpoint(TRUNCATE)')

      setSharedInlineChatDbWorkerFactory(() =>
        spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
      )
      const warm1 = await readInlineChatProviderHandleIndex(dbPath)
      const warm2 = await readInlineChatProviderHandleIndex(dbPath)
      expect(warm1).toBe(warm2)
      expect(warm1.readable).toBe(true)

      const lease = agentSessionLeaseFixture({ sessionId: 'sess-wal-race' })
      const base = agentSessionRecordFixture(lease)
      const encoded = encodeAgentSessionRecord({
        ...base,
        sessionId: 'sess-wal-race',
        provider: 'codex',
        purpose: 'inline-chat',
        accountHome: { variable: 'CODEX_HOME', path: '/home/user/.codex' },
        providerHandleChain: [
          {
            ...base.providerHandleChain[0]!,
            linkId: 'link-wal',
            handle: codexProviderHandle(codexId)
          }
        ],
        lease: {
          ...lease,
          claimStatus: 'released',
          ownerProcess: null,
          provenHandleLinkId: 'link-wal'
        }
      })

      const sharedClient = getSharedInlineChatDbWorkerClient()
      const origReadRows = sharedClient.readDomainProviderHandleRows.bind(sharedClient)
      let postWorkerReplies = 0
      const readSpy = vi
        .spyOn(sharedClient, 'readDomainProviderHandleRows')
        .mockImplementation(async (pathArg) => {
          const res = await origReadRows(pathArg)
          postWorkerReplies += 1
          return res
        })
      let committed = false
      activePostStatHook = (filePath) => {
        if (!committed && postWorkerReplies > 0 && filePath === `${dbPath}-wal`) {
          committed = true
          writer
            .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
            .run('sess-wal-race', JSON.stringify(encoded))
        }
      }
      try {
        const outcomes = await Promise.all([
          isInlineChatTranscriptProtected(codexTarget, dbPath),
          isInlineChatTranscriptProtected(codexTarget, dbPath),
          isInlineChatTranscriptProtected(codexTarget, dbPath)
        ])
        expect(postWorkerReplies).toBeGreaterThanOrEqual(1)
        expect(committed).toBe(true)
        expect(outcomes).toEqual([true, true, true])
      } finally {
        activePostStatHook = null
        readSpy.mockRestore()
      }
    } finally {
      writer.close()
    }
  })

  it('P1-5: second malformed field (blank wslDistro or trailing corrupt chain link) never conceals a provider/chain mismatch', async () => {
    const dir = makeTempDir('orca-r3-p1-5-')
    const codexId = '019fd532-7c11-7a90-b6de-4e1a2c3d9999'
    const claudeId = '019fd532-7c11-7a90-b6de-4e1a2c3d8888'
    const codexTarget = { agent: 'codex', filePath: `/sessions/rollout-${codexId}.jsonl` }
    const claudeTarget = { agent: 'claude', filePath: `/claude/projects/-repo/${claudeId}.jsonl` }

    const lease = agentSessionLeaseFixture({ sessionId: 'sess-p1-5' })
    const base = agentSessionRecordFixture(lease)
    const validEncoded = encodeAgentSessionRecord({
      ...base,
      sessionId: 'sess-p1-5',
      provider: 'codex',
      purpose: 'inline-chat',
      accountHome: { variable: 'CODEX_HOME', path: '/home/user/.codex' },
      providerHandleChain: [
        { ...base.providerHandleChain[0]!, linkId: 'link-1', handle: codexProviderHandle(codexId) }
      ],
      lease: { ...lease, claimStatus: 'released', ownerProcess: null, provenHandleLinkId: 'link-1' }
    })

    const seed = (name: string, overrides: Record<string, unknown>) => {
      const dbPath = join(dir, `${name}.db`)
      const db = new SyncDatabase(dbPath)
      try {
        db.exec(JOURNAL_DOMAIN_SCHEMA_001)
        db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
          'sess-p1-5',
          JSON.stringify({ ...validEncoded, ...overrides })
        )
      } finally {
        db.close()
      }
      return dbPath
    }

    setSharedInlineChatDbWorkerFactory(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )

    const badDistroPath = seed('mismatch-bad-distro', {
      provider: 'claude',
      location: { ...validEncoded.location, wslDistro: ' ' }
    })
    expect((await readInlineChatProviderHandleIndex(badDistroPath)).readable).toBe(false)
    expect(await isInlineChatTranscriptProtected(codexTarget, badDistroPath)).toBe(true)

    const partialChainPath = seed('mismatch-partial-chain', {
      provider: 'claude',
      providerHandleChain: [validEncoded.providerHandleChain[0], 'broken']
    })
    expect((await readInlineChatProviderHandleIndex(partialChainPath)).readable).toBe(false)
    expect(await isInlineChatTranscriptProtected(codexTarget, partialChainPath)).toBe(true)

    const remoteMismatchPath = seed('remote-mismatch-partial', {
      provider: 'claude',
      location: { ...validEncoded.location, executionHostId: 'ssh:server' },
      providerHandleChain: [validEncoded.providerHandleChain[0], 'broken']
    })
    expect((await readInlineChatProviderHandleIndex(remoteMismatchPath)).readable).toBe(false)

    const validPath = seed('valid-codex', {})
    expect((await readInlineChatProviderHandleIndex(validPath)).readable).toBe(true)
    expect(await isInlineChatTranscriptProtected(codexTarget, validPath)).toBe(true)

    const sshPath = seed('valid-ssh', {
      location: { ...validEncoded.location, executionHostId: 'ssh:server' }
    })
    expect((await readInlineChatProviderHandleIndex(sshPath)).readable).toBe(true)
    expect(await isInlineChatTranscriptProtected(codexTarget, sshPath)).toBe(false)

    const brokenWholePath = seed('broken-whole-codex', { providerHandleChain: 'broken' })
    expect((await readInlineChatProviderHandleIndex(brokenWholePath)).readable).toBe(true)
    expect(await isInlineChatTranscriptProtected(codexTarget, brokenWholePath)).toBe(true)
    expect(await isInlineChatTranscriptProtected(claudeTarget, brokenWholePath)).toBe(false)

    for (const [index, badHost] of [
      'runtime:unresolved%2Downer',
      'ssh:%20',
      'runtime:%20',
      'ssh:server%20',
      'runtime:%00'
    ].entries()) {
      const badHostPath = seed(`bad-encoded-host-${index}`, {
        location: { ...validEncoded.location, executionHostId: badHost }
      })
      expect((await readInlineChatProviderHandleIndex(badHostPath)).readable).toBe(false)
      expect(await isInlineChatTranscriptProtected(codexTarget, badHostPath)).toBe(true)
    }

    for (const [index, validRemoteHost] of ['runtime:wsl:x', 'runtime:wsl%3Ax'].entries()) {
      const remotePath = seed(`valid-runtime-host-${index}`, {
        location: { ...validEncoded.location, executionHostId: validRemoteHost }
      })
      expect((await readInlineChatProviderHandleIndex(remotePath)).readable).toBe(true)
      expect(await isInlineChatTranscriptProtected(codexTarget, remotePath)).toBe(false)
    }
  })

  it('P2-2: holds Codex provider when inline-chat wslDistro contains ASCII control or NUL characters', async () => {
    const dir = makeTempDir('orca-r7-p2-2-')
    const codexId = '019fd532-7c11-7a90-b6de-4e1a2c3d9999'
    const otherCodexId = '019fd532-7c11-7a90-b6de-4e1a2c3d0000'
    const claudeId = '019fd532-7c11-7a90-b6de-4e1a2c3d8888'
    const wslCodexTarget = {
      agent: 'codex',
      filePath: `\\\\wsl$\\Ubuntu\\home\\user\\.codex\\sessions\\2026\\04\\18\\rollout-2026-04-18T12-00-00-${codexId}.jsonl`
    }
    const otherWslCodexTarget = {
      agent: 'codex',
      filePath: `\\\\wsl$\\Ubuntu\\home\\user\\.codex\\sessions\\2026\\04\\18\\rollout-2026-04-18T12-00-00-${otherCodexId}.jsonl`
    }
    const claudeTarget = { agent: 'claude', filePath: `/claude/projects/-repo/${claudeId}.jsonl` }

    const lease = agentSessionLeaseFixture({ sessionId: 'sess-p2-2' })
    const base = agentSessionRecordFixture(lease)
    const validEncoded = encodeAgentSessionRecord({
      ...base,
      sessionId: 'sess-p2-2',
      provider: 'codex',
      purpose: 'inline-chat',
      accountHome: { variable: 'CODEX_HOME', path: '/home/user/.codex' },
      providerHandleChain: [
        { ...base.providerHandleChain[0]!, linkId: 'link-1', handle: codexProviderHandle(codexId) }
      ],
      lease: { ...lease, claimStatus: 'released', ownerProcess: null, provenHandleLinkId: 'link-1' }
    })

    const seed = (name: string, wslDistro: string) => {
      const dbPath = join(dir, `${name}.db`)
      const db = new SyncDatabase(dbPath)
      try {
        db.exec(JOURNAL_DOMAIN_SCHEMA_001)
        db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
          'sess-p2-2',
          JSON.stringify({
            ...validEncoded,
            location: { ...validEncoded.location, wslDistro }
          })
        )
      } finally {
        db.close()
      }
      return dbPath
    }

    setSharedInlineChatDbWorkerFactory(() =>
      spawnWorkerThread(workerBundlePath, { name: 'orca-inline-chat-db' })
    )

    for (const [index, badDistro] of ['Ubuntu\0', 'Ubuntu\x1f', 'Ubuntu\x7f'].entries()) {
      const badPath = seed(`bad-ctrl-distro-${index}`, badDistro)
      expect((await readInlineChatProviderHandleIndex(badPath)).readable).toBe(true)
      expect(await isInlineChatTranscriptProtected(wslCodexTarget, badPath)).toBe(true)
      expect(await isInlineChatTranscriptProtected(otherWslCodexTarget, badPath)).toBe(true)
      expect(await isInlineChatTranscriptProtected(claudeTarget, badPath)).toBe(false)
    }

    const validWslPath = seed('valid-wsl-distro', 'Ubuntu')
    expect((await readInlineChatProviderHandleIndex(validWslPath)).readable).toBe(true)
    expect(await isInlineChatTranscriptProtected(wslCodexTarget, validWslPath)).toBe(true)
    expect(await isInlineChatTranscriptProtected(otherWslCodexTarget, validWslPath)).toBe(false)
  })

  it('P2-9, P2-10, Nit-12: blocks final-open race on Node & Bun, enforces typed worker open options on fresh & cached opens, and applies clock on refresh migration', async () => {
    const dir = makeTempDir('orca-r3-p2-9-10-12-')

    const racePath = join(dir, 'race-db.db')
    const parkedPath = join(dir, 'race-db.park')
    const seed = openInlineChatDatabase(racePath, { now: () => 10_000 })
    seed.close()
    const seededSize = statSync(racePath).size
    expect(seededSize).toBeGreaterThan(0)

    const origExistsSync = fs.existsSync.bind(fs)
    let parked = false
    const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      const ok = origExistsSync(p)
      if (!parked && ok && String(p) === racePath) {
        parked = true
        renameSync(racePath, parkedPath)
      }
      return ok
    })
    try {
      expect(() => new SyncDatabase(racePath, { fileMustExist: true })).toThrow()
      expect(parked).toBe(true)
      expect(existsSync(racePath)).toBe(false)
      expect(statSync(parkedPath).size).toBe(seededSize)
    } finally {
      existsSpy.mockRestore()
    }

    renameSync(parkedPath, racePath)
    let workerParked = false
    const workerExistsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      const ok = origExistsSync(p)
      if (!workerParked && ok && String(p) === racePath) {
        workerParked = true
        renameSync(racePath, parkedPath)
      }
      return ok
    })
    const inProcClient = new InlineChatDbWorkerClient(
      inProcessWorker<InlineChatDbWorkerRequest>(handleInlineChatDbRequest).factory
    )
    activeClients.push(inProcClient)
    try {
      await expect(
        inProcClient.openDatabaseIfExists(racePath, { now: () => 20_000 })
      ).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
      expect(workerParked).toBe(true)
      expect(existsSync(racePath)).toBe(false)
      expect(statSync(parkedPath).size).toBe(seededSize)
    } finally {
      workerExistsSpy.mockRestore()
    }

    if (bunExecutable) {
      const bunDir = makeTempDir('orca-r3-bun-race-')
      const child = spawnSync(bunExecutable, ['-e', BUN_LAST_CHECK_RACE_CHILD, bunDir], {
        encoding: 'utf8',
        timeout: 30_000
      })
      expect(child.stderr).toBe('')
      expect(child.status).toBe(0)
      expect(JSON.parse(child.stdout)).toEqual({
        raced: true,
        threw: true,
        origExistsAfter: false,
        parkSizeMatches: true
      })
    }

    const missingPath = join(dir, 'never-create.db')
    const { client } = spawnBundledInlineChatDbWorkerClient(workerBundlePath)
    activeClients.push(client)
    const validWorkerOpts: InlineChatDbWorkerOpenOptions = {
      fileMustExist: true,
      now: () => 10_000
    }
    const validIfExistsOpts: InlineChatDbWorkerOpenIfExistsOptions = {
      expectedDbCreatedAt: 89_999,
      now: () => 10_000
    }
    await expect(client.openDatabase(missingPath, validWorkerOpts)).rejects.toBeInstanceOf(
      InlineChatDatabaseReplacedError
    )
    expect(existsSync(missingPath)).toBe(false)
    await expect(
      client.openDatabase(missingPath, { expectedDbCreatedAt: 89_999 })
    ).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
    expect(existsSync(missingPath)).toBe(false)

    const p10Path = join(dir, 'p10.db')
    const seededP10 = await client.openDatabase(p10Path, { now: () => 10_000 })
    const createdP10 = await seededP10.createAnchorAndThread(makeAnchorInput(2), {
      sessionId: 'sess-p10',
      forkKind: 'root',
      originWorkspaceId: 'ws-1',
      originWorktreeIdentityKey: 'wt2:local:ws-1',
      title: 'keep-me'
    })
    await expect(
      client.openDatabase(p10Path, { expectedDbCreatedAt: 89_999 })
    ).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
    await expect(client.openDatabaseIfExists(p10Path, validIfExistsOpts)).rejects.toBeInstanceOf(
      InlineChatDatabaseReplacedError
    )
    await seededP10.close()
    await expect(
      client.openDatabase(p10Path, { expectedDbCreatedAt: 89_999 })
    ).rejects.toBeInstanceOf(InlineChatDatabaseReplacedError)
    await expect(client.openDatabaseIfExists(p10Path, validIfExistsOpts)).rejects.toBeInstanceOf(
      InlineChatDatabaseReplacedError
    )
    const matched = await client.openDatabaseIfExists(p10Path, { expectedDbCreatedAt: 10_000 })
    expect((await matched!.getThreadById(createdP10.thread.id))?.title).toBe('keep-me')
    await matched!.close()

    const nit12Path = join(dir, 'nit12.db')
    const raw = new SyncDatabase(nit12Path)
    try {
      raw.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      raw.prepare("INSERT INTO schema_meta (key, value) VALUES ('write_floor', '100')").run()
      raw.exec('PRAGMA user_version = 100')
    } finally {
      raw.close()
    }
    const roHandle = await client.openDatabase(nit12Path, { now: () => 10_000 })
    expect(roHandle.readOnly).toBe(true)
    const lower = new SyncDatabase(nit12Path)
    try {
      lower.exec('PRAGMA user_version = 1')
      lower.prepare("UPDATE schema_meta SET value = '1' WHERE key = 'write_floor'").run()
    } finally {
      lower.close()
    }
    const refreshed = await roHandle.refreshOpenState()
    expect(refreshed.readOnly).toBe(false)
    expect(refreshed.dbCreatedAt).toBe(10_000)
    await roHandle.close()
    const verifyClock = new SyncDatabase(nit12Path, { readonly: true, fileMustExist: true })
    try {
      expect(
        Number(
          verifyClock.prepare("SELECT value FROM schema_meta WHERE key = 'db_created_at'").get()
            ?.value
        )
      ).toBe(10_000)
    } finally {
      verifyClock.close()
    }
  })

  it('Stage 2 R4 P1-1: confirms snapshot synchronously inside worker across MWM!W main swaps, rollback inserts, and real sweep rechecks', async () => {
    const dir = makeTempDir('orca-r4-p1-1-')
    const direct = await runMwmwDirectRaces({
      dir,
      workerBundlePath,
      setPostStatHook: (hook) => {
        activePostStatHook = hook
      }
    })
    expect(direct).toEqual({
      noWalSwap: { warmSame: true, injected: true, outcomes: [true, true, true] },
      rollbackInsert: {
        warmSame: true,
        injected: true,
        sameInode: true,
        outcomes: [true, true, true]
      },
      walModeSwap: { warmSame: true, injected: true, outcomes: [true, true, true] }
    })
    const ownerRow: [string, string] = [
      'sess-mwmw',
      JSON.stringify(makeEncodedCodexInlineOwner('sess-mwmw'))
    ]
    for (const mode of ['wal-only', 'mwmw-no-wal', 'mwmw-wal'] as const) {
      resetBundledSharedInlineChatWorker(workerBundlePath)
      const subDir = join(dir, `sweep-${mode}`)
      mkdirSync(subDir, { recursive: true })
      const dbPath = join(subDir, 'agent-session-domain.db')
      const stagedPath = join(subDir, 'staged.db')
      const walWriter = openSweepRaceDb(dbPath, stagedPath, mode, ownerRow)
      await readInlineChatProviderHandleIndex(dbPath)
      await readInlineChatProviderHandleIndex(dbPath)
      const client = getSharedInlineChatDbWorkerClient()
      const origRead = client.readDomainProviderHandleRows.bind(client)
      let [replies, postMainStats, injected] = [0, 0, false]
      const spy = vi.spyOn(client, 'readDomainProviderHandleRows').mockImplementation(async (p) => {
        const res = await origRead(p)
        replies += 1
        postMainStats = 0
        return res
      })
      activePostStatHook = (filePath) => {
        if (injected || replies !== 2) {
          return
        }
        if (mode === 'wal-only' && filePath === `${dbPath}-wal`) {
          injected = true
          walWriter!
            .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
            .run(...ownerRow)
        } else if (mode !== 'wal-only' && filePath === dbPath && ++postMainStats === 2) {
          injected = true
          renameSync(dbPath, `${dbPath}.park`)
          renameSync(stagedPath, dbPath)
        }
      }
      try {
        const shouldDelete = await runRealCodexSweepShouldDelete(subDir, dbPath)
        expect([mode, injected, shouldDelete]).toEqual([mode, true, false])
      } finally {
        activePostStatHook = null
        spy.mockRestore()
        walWriter?.close()
      }
    }
  })
})
