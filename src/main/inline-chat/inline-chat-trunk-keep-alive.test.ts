import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import {
  classifyInlineChatAnchorForCreate,
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile,
  type InlineChatKeepAliveOnTrunkHook
} from './inline-chat-anchor-resolver'
import {
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE,
  openInlineChatDatabase,
  type InlineChatDatabase
} from './inline-chat-database'
import {
  invalidateInlineChatRepoIdentityCache,
  resolveInlineChatRepoIdentity,
  type InlineChatGitRepoIdentity
} from './inline-chat-repo-identity'
import {
  createInlineChatTrunkKeepAliveHook,
  keepAliveInlineChatAnchorsOnTrunk
} from './inline-chat-trunk-keep-alive'

const GIT_AVAILABLE = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const describeWithGit = GIT_AVAILABLE ? describe : describe.skip
const tempRoots: string[] = []
const openDatabases: InlineChatDatabase[] = []

const GIT_CONFIG_ARGS = [
  '-c',
  'user.name=Test User',
  '-c',
  'user.email=test@example.com',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.autocrlf=false'
]

const EMPTY_PREDICATES = {
  headAncestorShas: new Set<string>(),
  branchReachableShas: new Set<string>(),
  evaluatedTrackingShas: new Map<string, string>()
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function makeDb(now?: () => number): InlineChatDatabase {
  const db = openInlineChatDatabase(':memory:', now ? { now } : {})
  openDatabases.push(db)
  return db
}

function runGit(args: string[], cwd: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANGUAGE: 'en' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return execFileSync('git', [...GIT_CONFIG_ARGS, ...args], {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function runGitAllowFailure(args: string[], cwd: string): boolean {
  try {
    runGit(args, cwd)
    return true
  } catch {
    return false
  }
}

function commitFiles(repoDir: string, files: Record<string, string>, message: string): string {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(repoDir, ...relPath.split('/'))
    mkdirSync(join(absPath, '..'), { recursive: true })
    writeFileSync(absPath, content)
  }
  runGit(['add', '--', ...Object.keys(files)], repoDir)
  runGit(['commit', '-m', message], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

function initRepo(files: Record<string, string>, message = 'initial commit'): string {
  const repoDir = makeTempDir('orca-ic-keepalive-')
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
  commitFiles(repoDir, files, message)
  return repoDir
}

function pruneUnreachableObjects(repoDir: string): void {
  runGit(['reflog', 'expire', '--expire=now', '--all'], repoDir)
  runGit(['gc', '--prune=now'], repoDir)
}

const commitExists = (repoDir: string, sha: string): boolean =>
  runGitAllowFailure(['cat-file', '-e', `${sha}^{commit}`], repoDir)

async function resolveGitIdentity(
  repoDir: string,
  filePath: string
): Promise<InlineChatGitRepoIdentity> {
  const identity = await resolveInlineChatRepoIdentity(repoDir, filePath, { useCache: false })
  if (identity.kind !== 'git') {
    throw new Error(`Expected git identity, got ${identity.kind}`)
  }
  return identity
}

let sessionCounter = 0

async function createAnchor(
  db: InlineChatDatabase,
  repoDir: string,
  filePath: string,
  range: [number, number, number, number],
  selectedRawText: string,
  worktreeKey = 'wt2:main'
): Promise<{ anchorId: string; originCommitSha: string; identity: InlineChatGitRepoIdentity }> {
  const headSha = runGit(['rev-parse', 'HEAD'], repoDir)
  const identity = await resolveGitIdentity(repoDir, filePath)
  const [startLine, startCol, endLine, endCol] = range
  const classified = await classifyInlineChatAnchorForCreate({
    repoIdentity: identity,
    filePath,
    viewTarget: { kind: 'working-tree', headSha },
    range: { startLine, startCol, endLine, endCol },
    selectedRawText,
    ownerWorktreeKey: worktreeKey
  })
  sessionCounter += 1
  const created = db.createAnchorAndThread(classified, {
    sessionId: `session-ka-${sessionCounter}`,
    forkKind: 'root',
    originWorkspaceId: 'ws-ka',
    originWorktreeIdentityKey: worktreeKey,
    title: `Thread ${sessionCounter}`
  })
  return { anchorId: created.anchor.id, originCommitSha: headSha, identity }
}

const resolveWt = (
  db: InlineChatDatabase,
  workspaceRoot: string,
  filePath: string,
  headSha: string | null,
  hook: InlineChatKeepAliveOnTrunkHook = keepAliveInlineChatAnchorsOnTrunk,
  extra?: Partial<Parameters<typeof resolveInlineChatAnchorsForFile>[0]>
) =>
  resolveInlineChatAnchorsForFile({
    db,
    workspaceRoot,
    filePath,
    viewTarget: { kind: 'working-tree', headSha },
    hooks: { keepAliveOnTrunk: hook },
    ...extra
  })

function seedTracking(
  db: InlineChatDatabase,
  anchorId: string,
  repoCommonDirKey: string,
  branchRef: string,
  trackingCommitSha: string,
  trackingFilePath: string,
  lines: [number, number],
  updatedAt: number
): void {
  db.upsertTrunkTracking(
    {
      anchorId,
      repoCommonDirKey,
      branchRef,
      trackingCommitSha,
      trackingFilePath,
      trackingStartLine: lines[0],
      trackingEndLine: lines[1],
      updatedAt
    },
    EMPTY_PREDICATES
  )
}

const anchored = (sL: number, sC: number, eL: number, eC: number) => ({
  kind: 'anchored' as const,
  currentStartLine: sL,
  currentStartCol: sC,
  currentEndLine: eL,
  currentEndCol: eC
})

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close()
  }
  invalidateInlineChatRepoIdentityCache()
  invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
})

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
})

describeWithGit('T1.6c silent trunk keep-alive (local & remote-tracking trunk)', () => {
  it('keeps a squash-merged feature anchor alive on local main even after branch deletion and git gc --prune=now', async () => {
    let clock = 1_000
    const db = makeDb(() => clock)
    const repoDir = initRepo({ 'src/app.ts': 'line1\nline2\nline3\nline4\n' })

    // Normal commit anchor already on main must NOT create redundant tracking rows.
    const mainOriginAnchor = await createAnchor(db, repoDir, 'src/app.ts', [1, 1, 1, 6], 'line1')

    runGit(['checkout', '-b', 'feat-squash'], repoDir)
    const featureSha = commitFiles(
      repoDir,
      { 'src/app.ts': 'line1\nline2\nfeatA()\nfeatB()\nline3\nline4\n' },
      'feat: add feature lines'
    )
    const featAnchor = await createAnchor(
      db,
      repoDir,
      'src/app.ts',
      [3, 1, 4, 8],
      'featA()\nfeatB()'
    )
    const beforeAnchor = db.getAnchorById(featAnchor.anchorId)
    expect(beforeAnchor?.originCommitSha).toBe(featureSha)

    // Advance main with an unrelated header line, then squash-merge feat-squash so lines shift +1.
    runGit(['checkout', 'main'], repoDir)
    commitFiles(repoDir, { 'src/app.ts': 'header0\nline1\nline2\nline3\nline4\n' }, 'chore: header')
    runGit(['merge', '--squash', 'feat-squash'], repoDir)
    runGit(['commit', '-m', 'feat: squash feat-squash into main'], repoDir)
    const squashSha = runGit(['rev-parse', 'HEAD'], repoDir)
    const repoKey = featAnchor.identity.repoCommonDirKey

    clock = 2_000
    const firstResolve = await resolveWt(db, repoDir, 'src/app.ts', squashSha)
    expect(firstResolve.unanchored).toHaveLength(0)
    expect(
      firstResolve.anchored.find((item) => item.anchorId === featAnchor.anchorId)?.resolution
    ).toEqual(anchored(4, 1, 5, 8))

    expect(db.listTrunkTrackingForAnchor(mainOriginAnchor.anchorId, repoKey)).toEqual([])
    expect(db.listTrunkTrackingForAnchor(featAnchor.anchorId, repoKey)).toEqual([
      {
        anchorId: featAnchor.anchorId,
        repoCommonDirKey: repoKey,
        branchRef: 'refs/heads/main',
        trackingCommitSha: squashSha,
        trackingFilePath: 'src/app.ts',
        trackingStartLine: 4,
        trackingEndLine: 5,
        updatedAt: 2_000
      }
    ])

    // Anchor metadata (dedupKey / origin_*) must remain strictly untouched.
    const afterAnchor = db.getAnchorById(featAnchor.anchorId)
    expect(afterAnchor?.dedupKey).toBe(beforeAnchor?.dedupKey)
    expect(afterAnchor?.originCommitSha).toBe(beforeAnchor?.originCommitSha)
    expect(afterAnchor?.originCommitSubject).toBe(beforeAnchor?.originCommitSubject)
    expect(afterAnchor?.startLine).toBe(beforeAnchor?.startLine)
    expect(afterAnchor?.endLine).toBe(beforeAnchor?.endLine)

    // Re-opening on the exact same commit must be a zero-write no-op (updatedAt stays 2_000).
    clock = 3_000
    await resolveWt(db, repoDir, 'src/app.ts', squashSha)
    expect(db.listTrunkTrackingForAnchor(featAnchor.anchorId, repoKey)[0]?.updatedAt).toBe(2_000)

    // Delete feat-squash and force Git GC to permanently prune the original feature commit.
    runGit(['branch', '-D', 'feat-squash'], repoDir)
    pruneUnreachableObjects(repoDir)
    expect(commitExists(repoDir, featureSha)).toBe(false)

    // Shift lines +2 further on main, clear caches, and verify anchor survives via trunk tracking.
    const nextMainSha = commitFiles(
      repoDir,
      { 'src/app.ts': 'topA\ntopB\nheader0\nline1\nline2\nfeatA()\nfeatB()\nline3\nline4\n' },
      'chore: prepend two lines on main'
    )
    invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
    clock = 4_000
    const postGc = await resolveWt(db, repoDir, 'src/app.ts', nextMainSha)

    expect(postGc.unanchored).toHaveLength(0)
    expect(postGc.anchored.find((item) => item.anchorId === featAnchor.anchorId)).toMatchObject({
      anchorId: featAnchor.anchorId,
      originCommitSha: featureSha,
      isFromHistoricalCommit: true,
      isAncestorCommit: true,
      resolution: anchored(6, 1, 7, 8)
    })
    // Covering ancestor row refreshes updatedAt without inserting a duplicate row.
    expect(db.listTrunkTrackingForAnchor(featAnchor.anchorId, repoKey)).toEqual([
      {
        anchorId: featAnchor.anchorId,
        repoCommonDirKey: repoKey,
        branchRef: 'refs/heads/main',
        trackingCommitSha: squashSha,
        trackingFilePath: 'src/app.ts',
        trackingStartLine: 4,
        trackingEndLine: 5,
        updatedAt: 4_000
      }
    ])
  })

  it('tracks under refs/remotes/origin/main at merge-base with exact mapped lines from a feature worktree when local main never exists', async () => {
    const db = makeDb()
    const originDir = makeTempDir('orca-ic-origin-')
    runGit(['init', '--bare'], originDir)
    runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], originDir)

    const seedDir = makeTempDir('orca-ic-seed-')
    runGit(['clone', originDir, seedDir], seedDir)
    runGit(['checkout', '-b', 'main'], seedDir)
    commitFiles(seedDir, { 'src/service.ts': 'a\nb\nc\nd\n' }, 'initial')
    runGit(['push', '-u', 'origin', 'main'], seedDir)

    const cloneDir = makeTempDir('orca-ic-clone-')
    runGit(['clone', originDir, cloneDir], cloneDir)
    runGit(['remote', 'set-head', 'origin', 'main'], cloneDir)

    runGit(['checkout', '-b', 'feat-a', 'origin/main'], cloneDir)
    const featASha = commitFiles(
      cloneDir,
      { 'src/service.ts': 'a\nfn work() {\n  return 1\n}\nb\nc\nd\n' },
      'feat: add work()'
    )
    const squashAnchor = await createAnchor(
      db,
      cloneDir,
      'src/service.ts',
      [2, 1, 4, 2],
      'fn work() {\n  return 1\n}'
    )

    runGit(['checkout', 'main'], cloneDir)
    runGit(['merge', '--squash', 'feat-a'], cloneDir)
    runGit(['commit', '-m', 'squash feat-a'], cloneDir)
    const originMainT1 = runGit(['rev-parse', 'HEAD'], cloneDir)
    runGit(['push', 'origin', 'main'], cloneDir)
    runGit(['fetch', 'origin'], cloneDir)

    // Delete local refs/heads/main so only refs/remotes/origin/main exists.
    runGit(['checkout', '--detach', 'origin/main'], cloneDir)
    runGit(['branch', '-D', 'main'], cloneDir)
    expect(runGitAllowFailure(['show-ref', '--verify', 'refs/heads/main'], cloneDir)).toBe(false)

    // Cut linked feature worktree directly from refs/remotes/origin/main and shift lines +3 on feat-b.
    const featWtDir = join(makeTempDir('orca-ic-wt-'), 'feat-b')
    runGit(['worktree', 'add', '-b', 'feat-b', featWtDir, 'refs/remotes/origin/main'], cloneDir)
    const featBSha = commitFiles(
      featWtDir,
      {
        'src/service.ts':
          'banner1\nbanner2\nbanner3\na\nfn work() {\n  return 1\n}\nb\nc\nd\nonlyOnFeatB()\n'
      },
      'feat-b: add banner and feature-only line'
    )
    const featOnlyAnchor = await createAnchor(
      db,
      featWtDir,
      'src/service.ts',
      [11, 1, 11, 14],
      'onlyOnFeatB()',
      'wt2:feat-b'
    )

    // Advance origin/main to T2 so merge-base(feat-b, origin/main) = T1 !== T2.
    runGit(['pull', 'origin', 'main'], seedDir)
    commitFiles(seedDir, { 'README.md': 'v2\n' }, 'docs: advance origin/main to T2')
    runGit(['push', 'origin', 'main'], seedDir)
    runGit(['fetch', 'origin'], featWtDir)
    const originMainT2 = runGit(['rev-parse', 'refs/remotes/origin/main'], featWtDir)
    expect(originMainT2).not.toBe(originMainT1)

    invalidateInlineChatRepoIdentityCache()
    const resolvedOnFeatB = await resolveWt(db, featWtDir, 'src/service.ts', featBSha)
    expect(
      resolvedOnFeatB.anchored.find((item) => item.anchorId === squashAnchor.anchorId)?.resolution
    ).toEqual(anchored(5, 1, 7, 2))

    // Tracking MUST be under refs/remotes/origin/main at T1 with T1's lines [2..4] (never refs/heads/feat-b or featOnlyAnchor).
    const wtIdentity = await resolveGitIdentity(featWtDir, 'src/service.ts')
    const repoKey = wtIdentity.repoCommonDirKey
    expect(wtIdentity.trunkRef).toBe('refs/remotes/origin/main')
    expect(db.listTrunkTrackingForAnchor(squashAnchor.anchorId, repoKey)).toEqual([
      expect.objectContaining({
        branchRef: 'refs/remotes/origin/main',
        trackingCommitSha: originMainT1,
        trackingFilePath: 'src/service.ts',
        trackingStartLine: 2,
        trackingEndLine: 4
      })
    ])
    expect(db.listTrunkTrackingForAnchor(featOnlyAnchor.anchorId, repoKey)).toEqual([])

    // Delete feat-a + GC: feat-b MUST STILL resolve squashAnchor via refs/remotes/origin/main (T1).
    runGit(['branch', '-D', 'feat-a'], cloneDir)
    pruneUnreachableObjects(cloneDir)
    expect(commitExists(featWtDir, featASha)).toBe(false)

    invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
    const afterGc = await resolveWt(db, featWtDir, 'src/service.ts', featBSha)
    expect(
      afterGc.anchored.find((item) => item.anchorId === squashAnchor.anchorId)?.resolution
    ).toEqual(anchored(5, 1, 7, 2))

    // No-downgrade guard: newer T2 on refs/remotes/origin/main must NOT be downgraded to T1.
    seedTracking(
      db,
      squashAnchor.anchorId,
      repoKey,
      'refs/remotes/origin/main',
      originMainT2,
      'src/service.ts',
      [2, 4],
      9_999
    )
    await resolveWt(db, featWtDir, 'src/service.ts', featBSha)
    expect(db.listTrunkTrackingForAnchor(squashAnchor.anchorId, repoKey)).toEqual([
      expect.objectContaining({
        branchRef: 'refs/remotes/origin/main',
        trackingCommitSha: originMainT2,
        updatedAt: 9_999
      })
    ])

    // Cross-ref covering touch: local main at T2 (descendant of T1) touches refs/remotes/origin/main without duplicate insert.
    let localClock = 12_000
    const coveringHook = createInlineChatTrunkKeepAliveHook({ now: () => localClock })
    runGit(['checkout', '-b', 'main', originMainT2], cloneDir)
    seedTracking(
      db,
      squashAnchor.anchorId,
      repoKey,
      'refs/remotes/origin/main',
      originMainT1,
      'src/service.ts',
      [2, 4],
      5_000
    )
    invalidateInlineChatRepoIdentityCache()
    await resolveWt(db, cloneDir, 'src/service.ts', originMainT2, coveringHook)
    expect(db.listTrunkTrackingForAnchor(squashAnchor.anchorId, repoKey)).toEqual([
      expect.objectContaining({
        branchRef: 'refs/remotes/origin/main',
        trackingCommitSha: originMainT1,
        updatedAt: 12_000
      })
    ])

    // Unpushed local squash-merge on local main while origin/HEAD points to refs/remotes/origin/main must track refs/heads/main.
    runGit(['checkout', '-b', 'feat-local-unpushed', originMainT2], cloneDir)
    commitFiles(
      cloneDir,
      { 'src/service.ts': 'a\nfn work() {\n  return 1\n}\nlocalOnly()\nb\nc\nd\n' },
      'feat: local unpushed'
    )
    const localUnpushed = await createAnchor(
      db,
      cloneDir,
      'src/service.ts',
      [5, 1, 5, 12],
      'localOnly()'
    )
    runGit(['checkout', 'main'], cloneDir)
    runGit(['merge', '--squash', 'feat-local-unpushed'], cloneDir)
    runGit(['commit', '-m', 'squash local unpushed'], cloneDir)
    const localMainAheadSha = runGit(['rev-parse', 'HEAD'], cloneDir)
    localClock = 15_000
    await resolveWt(db, cloneDir, 'src/service.ts', localMainAheadSha, coveringHook)
    expect(db.listTrunkTrackingForAnchor(localUnpushed.anchorId, repoKey)).toEqual([
      expect.objectContaining({
        branchRef: 'refs/heads/main',
        trackingCommitSha: localMainAheadSha,
        trackingStartLine: 5,
        trackingEndLine: 5
      })
    ])
  })

  it('respects custom worktreeBaseRef via factory and skips cleanly when no trunk ref exists', async () => {
    const db = makeDb()
    const repoDir = makeTempDir('orca-ic-custom-trunk-')
    runGit(['init'], repoDir)
    runGit(['symbolic-ref', 'HEAD', 'refs/heads/release'], repoDir)
    commitFiles(repoDir, { 'src/app.ts': 'alpha\nbeta\n' }, 'init on release')

    runGit(['checkout', '-b', 'feat-x'], repoDir)
    commitFiles(repoDir, { 'src/app.ts': 'alpha\ngamma\nbeta\n' }, 'feat-x')
    const anchor = await createAnchor(db, repoDir, 'src/app.ts', [2, 1, 2, 6], 'gamma')

    runGit(['checkout', 'release'], repoDir)
    runGit(['merge', '--squash', 'feat-x'], repoDir)
    runGit(['commit', '-m', 'squash feat-x into release'], repoDir)
    const releaseSha = runGit(['rev-parse', 'HEAD'], repoDir)

    // Without worktreeBaseRef and without main/master/origin HEAD, default hook writes ZERO tracking rows.
    await resolveWt(db, repoDir, 'src/app.ts', releaseSha)
    expect(
      db.listTrunkTrackingForAnchor(anchor.anchorId, anchor.identity.repoCommonDirKey)
    ).toEqual([])

    const customHook = createInlineChatTrunkKeepAliveHook({ getWorktreeBaseRef: () => 'release' })
    await resolveWt(db, repoDir, 'src/app.ts', releaseSha, customHook)
    expect(
      db.listTrunkTrackingForAnchor(anchor.anchorId, anchor.identity.repoCommonDirKey)
    ).toEqual([
      expect.objectContaining({
        branchRef: 'refs/heads/release',
        trackingCommitSha: releaseSha,
        trackingFilePath: 'src/app.ts',
        trackingStartLine: 2,
        trackingEndLine: 2
      })
    ])
  })
})

describeWithGit(
  'T1.6c hard guards (detached HEAD, mid-operation markers, worktree isolation)',
  () => {
    it('writes ZERO tracking rows during detached HEAD, MERGE_HEAD, rebase-merge/REBASE_HEAD/rebase-apply, CHERRY_PICK_HEAD, REVERT_HEAD, BISECT_LOG, historical diff, and closed DB', async () => {
      const db = makeDb()
      const repoDir = initRepo({ 'src/a.ts': 'keep1\nkeep2\n', 'src/conflict.txt': 'base\n' })

      runGit(['checkout', '-b', 'feat-ok'], repoDir)
      commitFiles(repoDir, { 'src/a.ts': 'keep1\nanchoredLine\nkeep2\n' }, 'feat-ok')
      const anchor = await createAnchor(db, repoDir, 'src/a.ts', [2, 1, 2, 13], 'anchoredLine')
      const repoKey = anchor.identity.repoCommonDirKey

      runGit(['checkout', 'main'], repoDir)
      runGit(['checkout', '-b', 'branch-conflict'], repoDir)
      const conflictBranchSha = commitFiles(repoDir, { 'src/conflict.txt': 'from-branch\n' }, 'br')

      runGit(['checkout', 'main'], repoDir)
      runGit(['merge', '--squash', 'feat-ok'], repoDir)
      runGit(['commit', '-m', 'squash feat-ok'], repoDir)
      const revertTargetSha = commitFiles(
        repoDir,
        { 'src/conflict.txt': 'from-main-1\n' },
        'main-1'
      )
      const mainHeadSha = commitFiles(repoDir, { 'src/conflict.txt': 'from-main-2\n' }, 'main-2')

      const assertZero = async (headSha: string | null = mainHeadSha): Promise<void> => {
        await resolveWt(db, repoDir, 'src/a.ts', headSha)
        expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([])
      }

      // Historical Commit Diff view & stale working-tree headSha (!== live HEAD).
      await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'src/a.ts',
        viewTarget: { kind: 'commit', commitSha: mainHeadSha },
        hooks: { keepAliveOnTrunk: keepAliveInlineChatAnchorsOnTrunk }
      })
      expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([])
      await assertZero(revertTargetSha)

      // Guard 2: Detached HEAD.
      runGit(['checkout', '--detach', 'HEAD'], repoDir)
      await assertZero()
      runGit(['checkout', 'main'], repoDir)

      // Guard 3a–3e: Real conflicted merge, cherry-pick, revert, bisect, and rebase.
      expect(runGitAllowFailure(['merge', 'branch-conflict'], repoDir)).toBe(false)
      await assertZero()
      runGit(['merge', '--abort'], repoDir)

      expect(runGitAllowFailure(['cherry-pick', conflictBranchSha], repoDir)).toBe(false)
      await assertZero()
      runGit(['cherry-pick', '--abort'], repoDir)

      expect(runGitAllowFailure(['revert', revertTargetSha], repoDir)).toBe(false)
      await assertZero()
      runGit(['revert', '--abort'], repoDir)

      runGit(['bisect', 'start'], repoDir)
      await assertZero()
      runGit(['bisect', 'reset'], repoDir)

      expect(runGitAllowFailure(['rebase', 'branch-conflict'], repoDir)).toBe(false)
      await assertZero(null)
      runGit(['rebase', '--abort'], repoDir)

      // Guard 3f: REBASE_HEAD, rebase-merge, and rebase-apply independently block even with attached HEAD.
      const gitDir = join(repoDir, '.git')
      writeFileSync(join(gitDir, 'REBASE_HEAD'), `${mainHeadSha}\n`)
      await assertZero()
      rmSync(join(gitDir, 'REBASE_HEAD'))

      mkdirSync(join(gitDir, 'rebase-merge'), { recursive: true })
      await assertZero()
      rmSync(join(gitDir, 'rebase-merge'), { recursive: true, force: true })

      mkdirSync(join(gitDir, 'rebase-apply'), { recursive: true })
      await assertZero()
      rmSync(join(gitDir, 'rebase-apply'), { recursive: true, force: true })

      // Guard 3g: Per-worktree gitDir isolation on linked worktree.
      const linkedWtDir = join(makeTempDir('orca-ic-linked-'), 'wt-check')
      runGit(['worktree', 'add', '-b', 'feat-linked', linkedWtDir, 'main'], repoDir)
      const linkedGitDir = runGit(['rev-parse', '--git-dir'], linkedWtDir)
      writeFileSync(join(linkedGitDir, 'MERGE_HEAD'), `${conflictBranchSha}\n`)
      await resolveWt(db, linkedWtDir, 'src/a.ts', mainHeadSha)
      expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([])
      rmSync(join(linkedGitDir, 'MERGE_HEAD'))

      // Guard 1: Closed database aborts safely without throwing.
      const closedDb = openInlineChatDatabase(':memory:')
      closedDb.close()
      await expect(
        keepAliveInlineChatAnchorsOnTrunk({
          db: closedDb,
          repoIdentity: anchor.identity,
          targetCommitSha: mainHeadSha,
          currentBranchRef: 'refs/heads/main',
          candidates: [],
          gitOptions: {}
        })
      ).resolves.toBeUndefined()

      // Once all guards are clean, main keep-alive writes the expected tracking row.
      await resolveWt(db, repoDir, 'src/a.ts', mainHeadSha)
      expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([
        expect.objectContaining({
          branchRef: 'refs/heads/main',
          trackingCommitSha: mainHeadSha,
          trackingFilePath: 'src/a.ts',
          trackingStartLine: 2,
          trackingEndLine: 2
        })
      ])
    })
  }
)

describeWithGit('T1.6c pre-tx eviction predicates, 8-row cap, and TOCTOU fail-safe', () => {
  it('preserves HEAD-ancestor and branch-reachable rows while evicting oldest unreachable rows within <= 8 cap', async () => {
    const db = makeDb()
    const repoDir = initRepo({ 'src/core.ts': 'l1\nl2\nl3\n' })

    runGit(['checkout', '-b', 'feat-a'], repoDir)
    commitFiles(repoDir, { 'src/core.ts': 'l1\ntarget()\nl2\nl3\n' }, 'feat-a')
    const anchor = await createAnchor(db, repoDir, 'src/core.ts', [2, 1, 2, 9], 'target()')
    const beforeAnchor = db.getAnchorById(anchor.anchorId)
    const repoKey = anchor.identity.repoCommonDirKey

    runGit(['checkout', 'main'], repoDir)
    runGit(['merge', '--squash', 'feat-a'], repoDir)
    runGit(['commit', '-m', 'squash feat-a into main'], repoDir)
    const trunkSha = runGit(['rev-parse', 'HEAD'], repoDir)

    runGit(['checkout', '-b', 'side-live', trunkSha], repoDir)
    const sideLiveSha = commitFiles(repoDir, { 'side.txt': 'side\n' }, 'side live commit')

    const unreachableShas: string[] = []
    for (let i = 1; i <= 6; i += 1) {
      runGit(['checkout', '-b', `temp-stale-${i}`, trunkSha], repoDir)
      unreachableShas.push(commitFiles(repoDir, { [`stale-${i}.txt`]: `${i}\n` }, `stale ${i}`))
    }

    // feat-work: trunkSha -> headAncestorSha (F1) -> headSha (F2); F1 is HEAD ancestor, NOT trunkSha ancestor.
    runGit(['checkout', '-b', 'feat-work', trunkSha], repoDir)
    const headAncestorSha = commitFiles(repoDir, { 'work1.txt': '1\n' }, 'feat-work 1')
    const headSha = commitFiles(repoDir, { 'work2.txt': '2\n' }, 'feat-work 2')

    for (let i = 1; i <= 6; i += 1) {
      runGit(['branch', '-D', `temp-stale-${i}`], repoDir)
    }
    pruneUnreachableObjects(repoDir)
    expect(commitExists(repoDir, unreachableShas[0])).toBe(false)

    seedTracking(
      db,
      anchor.anchorId,
      repoKey,
      'refs/heads/head-ancestor-slot',
      headAncestorSha,
      'src/core.ts',
      [2, 2],
      10
    )
    seedTracking(
      db,
      anchor.anchorId,
      repoKey,
      'refs/heads/live-branch-slot',
      sideLiveSha,
      'src/core.ts',
      [2, 2],
      20
    )
    for (let i = 0; i < unreachableShas.length; i += 1) {
      seedTracking(
        db,
        anchor.anchorId,
        repoKey,
        `refs/heads/stale-${i + 1}`,
        unreachableShas[i],
        'src/core.ts',
        [2, 2],
        (i + 1) * 100
      )
    }

    await resolveWt(db, repoDir, 'src/core.ts', headSha)
    const finalRows = db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)
    expect(finalRows).toHaveLength(MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE)
    const remainingRefs = new Set(finalRows.map((row) => row.branchRef))
    expect(remainingRefs.has('refs/heads/main')).toBe(true)
    expect(remainingRefs.has('refs/heads/head-ancestor-slot')).toBe(true)
    expect(remainingRefs.has('refs/heads/live-branch-slot')).toBe(true)
    expect(remainingRefs.has('refs/heads/stale-1')).toBe(false)
    for (let i = 2; i <= 6; i += 1) {
      expect(remainingRefs.has(`refs/heads/stale-${i}`)).toBe(true)
    }

    const afterAnchor = db.getAnchorById(anchor.anchorId)
    expect(afterAnchor?.dedupKey).toBe(beforeAnchor?.dedupKey)
    expect(afterAnchor?.originCommitSha).toBe(beforeAnchor?.originCommitSha)
  })

  it('omits rows whose pre-tx reachability check fails from evaluatedTrackingShas (TOCTOU fail-safe) and preserves them over evaluated rows', async () => {
    const db = makeDb()
    const repoDir = initRepo({ 'src/toctou.ts': 'a\nb\nc\n' })

    runGit(['checkout', '-b', 'feat-src'], repoDir)
    commitFiles(repoDir, { 'src/toctou.ts': 'a\nneedle()\nb\nc\n' }, 'feat-src')
    const anchor = await createAnchor(db, repoDir, 'src/toctou.ts', [2, 1, 2, 9], 'needle()')
    const repoKey = anchor.identity.repoCommonDirKey

    runGit(['checkout', 'main'], repoDir)
    runGit(['merge', '--squash', 'feat-src'], repoDir)
    runGit(['commit', '-m', 'squash feat-src'], repoDir)
    const mainSha = runGit(['rev-parse', 'HEAD'], repoDir)

    const danglingShas: string[] = []
    for (let i = 1; i <= 8; i += 1) {
      runGit(['checkout', '-b', `tmp-dangling-${i}`, mainSha], repoDir)
      danglingShas.push(commitFiles(repoDir, { [`d-${i}.txt`]: `${i}\n` }, `dangling ${i}`))
    }
    runGit(['checkout', 'main'], repoDir)
    for (let i = 1; i <= 8; i += 1) {
      runGit(['branch', '-D', `tmp-dangling-${i}`], repoDir)
    }

    for (let i = 0; i < danglingShas.length; i += 1) {
      seedTracking(
        db,
        anchor.anchorId,
        repoKey,
        `refs/heads/dangling-${i + 1}`,
        danglingShas[i],
        'src/toctou.ts',
        [2, 2],
        (i + 1) * 10
      )
    }

    // Fail reachability probe ONLY for dangling-1 (oldest, updatedAt=10); MUST keep dangling-1 and evict dangling-2.
    const failedSha = danglingShas[0]
    await resolveWt(db, repoDir, 'src/toctou.ts', mainSha, keepAliveInlineChatAnchorsOnTrunk, {
      gitOptions: {
        useCache: false,
        gitExec: async (args, options) => {
          if (args[0] === 'for-each-ref' && args.includes(`--contains=${failedSha}`)) {
            throw new Error('simulated transient git failure')
          }
          return gitExecFileAsync(args, options)
        }
      }
    })

    const remainingRefs = new Set(
      db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey).map((row) => row.branchRef)
    )
    expect(remainingRefs.size).toBe(MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE)
    expect(remainingRefs.has('refs/heads/main')).toBe(true)
    expect(remainingRefs.has('refs/heads/dangling-1')).toBe(true)
    expect(remainingRefs.has('refs/heads/dangling-2')).toBe(false)
  })
})
