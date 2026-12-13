import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

type StatHook = (filePath: string) => Promise<void> | void
let activeStatHook: StatHook | null = null

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    stat: async (
      filePath: Parameters<typeof actual.stat>[0],
      options?: Parameters<typeof actual.stat>[1]
    ) => {
      if (typeof filePath === 'string' && activeStatHook) {
        await activeStatHook(filePath)
      }
      return actual.stat(filePath, options)
    }
  }
})

import {
  createInlineChatRepoIdentityCache,
  type CachedInlineChatFolderIdentity,
  type CachedInlineChatGitIdentity,
  type InlineChatRepoCacheQuery
} from './inline-chat-repo-identity-cache'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  activeStatHook = null
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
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
