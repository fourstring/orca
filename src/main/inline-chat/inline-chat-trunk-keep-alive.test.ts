import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import {
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile
} from './inline-chat-anchor-resolver'
import {
  MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE,
  openInlineChatDatabase
} from './inline-chat-database'
import { invalidateInlineChatRepoIdentityCache } from './inline-chat-repo-identity'
import {
  createInlineChatTrunkKeepAliveHook,
  keepAliveInlineChatAnchorsOnTrunk
} from './inline-chat-trunk-keep-alive'
import {
  anchored,
  cleanupKeepAliveTempDirs,
  cleanupKeepAliveTestCase,
  commitExists,
  commitFiles,
  createAnchor,
  createDanglingCommits,
  GIT_AVAILABLE,
  gitExitError,
  initRepo,
  makeDb,
  makeTempDir,
  pruneUnreachableObjects,
  resolveGitIdentity,
  resolveWt,
  runGit,
  runGitAllowFailure,
  seedTracking,
  setupSquashMergedMain
} from './inline-chat-trunk-keep-alive.test-fixture'

const describeWithGit = GIT_AVAILABLE ? describe : describe.skip

afterEach(cleanupKeepAliveTestCase)
afterAll(cleanupKeepAliveTempDirs)

describeWithGit('T1.6c silent trunk keep-alive (local & remote-tracking trunk)', () => {
  it('keeps a squash-merged feature anchor alive on local main after GC and short-circuits steady-state re-opens', async () => {
    let clock = 1_000
    const db = makeDb(() => clock)
    const repoDir = initRepo({ 'src/app.ts': 'line1\nline2\nline3\nline4\n' })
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

    const afterAnchor = db.getAnchorById(featAnchor.anchorId)
    expect(afterAnchor?.dedupKey).toBe(beforeAnchor?.dedupKey)
    expect(afterAnchor?.originCommitSha).toBe(featureSha)
    expect(afterAnchor?.startLine).toBe(beforeAnchor?.startLine)

    // Delete feat-squash and permanently prune the original feature commit.
    runGit(['branch', '-D', 'feat-squash'], repoDir)
    pruneUnreachableObjects(repoDir)
    expect(commitExists(repoDir, featureSha)).toBe(false)

    // Steady-state re-open on the exact same commit must short-circuit before merge-base/cat-file/diff.
    clock = 3_000
    const steadyGitCommands: string[] = []
    const liveFeatAnchor = db.getAnchorById(featAnchor.anchorId)
    if (!liveFeatAnchor) {
      throw new Error('Expected anchor to exist')
    }
    await keepAliveInlineChatAnchorsOnTrunk({
      db,
      repoIdentity: await resolveGitIdentity(repoDir, 'src/app.ts'),
      targetCommitSha: squashSha,
      currentBranchRef: 'refs/heads/main',
      candidates: [
        {
          anchor: liveFeatAnchor,
          existingTracking: db.listTrunkTrackingForAnchor(featAnchor.anchorId, repoKey),
          resolvedFilePath: 'src/app.ts',
          resolvedStartLine: 4,
          resolvedEndLine: 5,
          selectedReference: {
            source: 'tracking',
            branchRef: 'refs/heads/main',
            commitSha: squashSha,
            filePath: 'src/app.ts',
            startLine: 4,
            endLine: 5,
            updatedAt: 2_000
          }
        }
      ],
      gitOptions: {
        useCache: false,
        gitExec: async (args, options) => {
          steadyGitCommands.push(args[0] ?? '')
          return gitExecFileAsync(args, options)
        }
      }
    })
    expect(steadyGitCommands).toEqual(['rev-parse'])
    expect(db.listTrunkTrackingForAnchor(featAnchor.anchorId, repoKey)[0]?.updatedAt).toBe(2_000)

    // Advance main +2 lines, clear caches, and verify anchor survives via trunk tracking + touch refresh.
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
      originCommitSha: featureSha,
      isFromHistoricalCommit: true,
      isAncestorCommit: true,
      resolution: anchored(6, 1, 7, 8)
    })
    expect(db.listTrunkTrackingForAnchor(featAnchor.anchorId, repoKey)).toEqual([
      expect.objectContaining({
        branchRef: 'refs/heads/main',
        trackingCommitSha: squashSha,
        updatedAt: 4_000
      })
    ])
  })

  it('tracks under refs/remotes/origin/main at merge-base with exact lines, handles renamed-file collision fallback, no-downgrade, and local main ahead of origin/HEAD', async () => {
    const db = makeDb()
    const originDir = makeTempDir('orca-ic-origin-')
    runGit(['init', '--bare'], originDir)
    runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], originDir)

    const seedDir = makeTempDir('orca-ic-seed-')
    runGit(['clone', originDir, seedDir], seedDir)
    runGit(['checkout', '-b', 'main'], seedDir)
    commitFiles(
      seedDir,
      { 'src/service.ts': 'a\nb\nc\nd\n', 'src/new.ts': 'unrelated1\nunrelated2\n' },
      'initial'
    )
    runGit(['push', '-u', 'origin', 'main'], seedDir)

    const cloneDir = makeTempDir('orca-ic-clone-')
    runGit(['clone', originDir, cloneDir], cloneDir)
    runGit(['remote', 'set-head', 'origin', 'main'], cloneDir)

    runGit(['checkout', '-b', 'feat-a', 'origin/main'], cloneDir)
    const featASha = commitFiles(
      cloneDir,
      {
        'src/service.ts': 'a\nfn work() {\n  return 1\n}\nb\nc\nd\n',
        'src/old.ts': 'oldTop\nkeepMe()\noldEnd\n'
      },
      'feat: add work() and old.ts'
    )
    const squashAnchor = await createAnchor(
      db,
      cloneDir,
      'src/service.ts',
      [2, 1, 4, 2],
      'fn work() {\n  return 1\n}'
    )
    const renameAnchor = await createAnchor(db, cloneDir, 'src/old.ts', [2, 1, 2, 9], 'keepMe()')

    runGit(['checkout', 'main'], cloneDir)
    runGit(['merge', '--squash', 'feat-a'], cloneDir)
    runGit(['commit', '-m', 'squash feat-a'], cloneDir)
    const originMainT1 = runGit(['rev-parse', 'HEAD'], cloneDir)
    runGit(['push', 'origin', 'main'], cloneDir)
    runGit(['fetch', 'origin'], cloneDir)

    // Delete local refs/heads/main so only refs/remotes/origin/main exists.
    runGit(['checkout', '--detach', 'origin/main'], cloneDir)
    runGit(['branch', '-D', 'main'], cloneDir)

    // Cut linked worktree from refs/remotes/origin/main, shift service.ts +3, and replace colliding src/new.ts via rename of src/old.ts.
    const featWtDir = join(makeTempDir('orca-ic-wt-'), 'feat-b')
    runGit(['worktree', 'add', '-b', 'feat-b', featWtDir, 'refs/remotes/origin/main'], cloneDir)
    rmSync(join(featWtDir, 'src', 'new.ts'))
    runGit(['mv', 'src/old.ts', 'src/new.ts'], featWtDir)
    const featBSha = commitFiles(
      featWtDir,
      {
        'src/service.ts': 'b1\nb2\nb3\na\nfn work() {\n  return 1\n}\nb\nc\nd\nonlyOnFeatB()\n',
        'src/new.ts': 'hdr1\nhdr2\noldTop\nkeepMe()\noldEnd\n'
      },
      'feat-b: shift service and rename old.ts over colliding new.ts'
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
    commitFiles(seedDir, { 'README.md': 'v2\n' }, 'advance origin/main to T2')
    runGit(['push', 'origin', 'main'], seedDir)
    runGit(['fetch', 'origin'], featWtDir)
    const originMainT2 = runGit(['rev-parse', 'refs/remotes/origin/main'], featWtDir)

    invalidateInlineChatRepoIdentityCache()
    const wtIdentity = await resolveGitIdentity(featWtDir, 'src/service.ts')
    const repoKey = wtIdentity.repoCommonDirKey
    expect(wtIdentity.trunkRef).toBe('refs/remotes/origin/main')

    const resolvedOnFeatB = await resolveWt(db, featWtDir, 'src/service.ts', featBSha)
    expect(
      resolvedOnFeatB.anchored.find((item) => item.anchorId === squashAnchor.anchorId)?.resolution
    ).toEqual(anchored(5, 1, 7, 2))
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

    // P2-3: At mergeBaseSha (T1), BOTH src/new.ts (unrelated) and src/old.ts (real origin) exist.
    await resolveWt(db, featWtDir, 'src/new.ts', featBSha, keepAliveInlineChatAnchorsOnTrunk, {
      hooks: {
        discoverRenamedPaths: () =>
          Promise.resolve({
            knownPaths: new Set(['src/new.ts', 'src/old.ts']),
            excludedAnchorIds: new Set(),
            renameLimitExceeded: false,
            renameLookupTimedOut: false
          }),
        keepAliveOnTrunk: keepAliveInlineChatAnchorsOnTrunk
      }
    })
    expect(db.listTrunkTrackingForAnchor(renameAnchor.anchorId, repoKey)).toEqual([
      expect.objectContaining({
        branchRef: 'refs/remotes/origin/main',
        trackingCommitSha: originMainT1,
        trackingFilePath: 'src/old.ts',
        trackingStartLine: 2,
        trackingEndLine: 2
      })
    ])

    // Delete feat-a + GC: feat-b STILL resolves squashAnchor via refs/remotes/origin/main (T1).
    runGit(['branch', '-D', 'feat-a'], cloneDir)
    pruneUnreachableObjects(cloneDir)
    expect(commitExists(featWtDir, featASha)).toBe(false)
    invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
    expect(
      (await resolveWt(db, featWtDir, 'src/service.ts', featBSha)).anchored.find(
        (item) => item.anchorId === squashAnchor.anchorId
      )?.resolution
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
      expect.objectContaining({ trackingCommitSha: originMainT2, updatedAt: 9_999 })
    ])

    // Cross-ref covering touch + unpushed local main squash-merge while origin/HEAD points to origin/main.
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

    runGit(['checkout', '-b', 'feat-local', originMainT2], cloneDir)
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
    runGit(['merge', '--squash', 'feat-local'], cloneDir)
    runGit(['commit', '-m', 'squash local unpushed'], cloneDir)
    const localMainAheadSha = runGit(['rev-parse', 'HEAD'], cloneDir)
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

  it('respects custom worktreeBaseRef via factory, skips when no trunk ref exists, and filters malformed candidates', async () => {
    const db = makeDb()
    const repoDir = initRepo({ 'src/app.ts': 'alpha\nbeta\n' }, 'release')
    runGit(['checkout', '-b', 'feat-x'], repoDir)
    commitFiles(repoDir, { 'src/app.ts': 'alpha\ngamma\nbeta\n' }, 'feat-x')
    const anchor = await createAnchor(db, repoDir, 'src/app.ts', [2, 1, 2, 6], 'gamma')
    const repoKey = anchor.identity.repoCommonDirKey

    runGit(['checkout', 'release'], repoDir)
    runGit(['merge', '--squash', 'feat-x'], repoDir)
    runGit(['commit', '-m', 'squash feat-x into release'], repoDir)
    const releaseSha = runGit(['rev-parse', 'HEAD'], repoDir)

    await resolveWt(db, repoDir, 'src/app.ts', releaseSha)
    expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([])

    const customHook = createInlineChatTrunkKeepAliveHook({ getWorktreeBaseRef: () => 'release' })
    const liveAnchor = db.getAnchorById(anchor.anchorId)
    if (!liveAnchor) {
      throw new Error('Expected anchor')
    }
    const baseRef = {
      source: 'origin' as const,
      branchRef: null,
      commitSha: anchor.originCommitSha,
      filePath: 'src/app.ts',
      startLine: 2,
      endLine: 2,
      updatedAt: 1
    }
    await customHook({
      db,
      repoIdentity: await resolveGitIdentity(repoDir, 'src/app.ts'),
      targetCommitSha: releaseSha,
      currentBranchRef: 'refs/heads/release',
      candidates: [
        {
          anchor: { ...liveAnchor, id: 'malformed-anchor' },
          existingTracking: [],
          resolvedFilePath: '../escape.ts',
          resolvedStartLine: 1.5,
          resolvedEndLine: 2,
          selectedReference: baseRef
        },
        {
          anchor: liveAnchor,
          existingTracking: [],
          resolvedFilePath: 'src/app.ts',
          resolvedStartLine: 2,
          resolvedEndLine: 2,
          selectedReference: baseRef
        }
      ],
      gitOptions: {}
    })
    expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([
      expect.objectContaining({
        branchRef: 'refs/heads/release',
        trackingCommitSha: releaseSha,
        trackingStartLine: 2,
        trackingEndLine: 2
      })
    ])
  })
})

describeWithGit('T1.6c hard guards, mid-async races, and graceful degradation', () => {
  it('writes ZERO tracking rows during detached HEAD, all 7 mid-operation markers, historical diff, and closed DB', async () => {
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
    const revertTargetSha = commitFiles(repoDir, { 'src/conflict.txt': 'from-main-1\n' }, 'main-1')
    const mainHeadSha = commitFiles(repoDir, { 'src/conflict.txt': 'from-main-2\n' }, 'main-2')

    const assertZero = async (headSha: string | null = mainHeadSha): Promise<void> => {
      await resolveWt(db, repoDir, 'src/a.ts', headSha)
      expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([])
    }

    await resolveInlineChatAnchorsForFile({
      db,
      workspaceRoot: repoDir,
      filePath: 'src/a.ts',
      viewTarget: { kind: 'commit', commitSha: mainHeadSha },
      hooks: { keepAliveOnTrunk: keepAliveInlineChatAnchorsOnTrunk }
    })
    expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([])
    await assertZero(revertTargetSha)

    runGit(['checkout', '--detach', 'HEAD'], repoDir)
    await assertZero()
    runGit(['checkout', 'main'], repoDir)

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

    const linkedWtDir = join(makeTempDir('orca-ic-linked-'), 'wt-check')
    runGit(['worktree', 'add', '-b', 'feat-linked', linkedWtDir, 'main'], repoDir)
    const linkedGitDir = runGit(['rev-parse', '--git-dir'], linkedWtDir)
    writeFileSync(join(linkedGitDir, 'MERGE_HEAD'), `${conflictBranchSha}\n`)
    await resolveWt(db, linkedWtDir, 'src/a.ts', mainHeadSha)
    expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([])
    rmSync(join(linkedGitDir, 'MERGE_HEAD'))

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

    await resolveWt(db, repoDir, 'src/a.ts', mainHeadSha)
    expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([
      expect.objectContaining({
        branchRef: 'refs/heads/main',
        trackingCommitSha: mainHeadSha,
        trackingStartLine: 2,
        trackingEndLine: 2
      })
    ])
  })

  it('guards against mid-async reanchorAnchor poisoning, concurrent newer upsert downgrade, and degrades cleanly on transient errors while rethrowing AbortError', async () => {
    const db = makeDb()
    const { repoDir, anchor, repoKey } = await setupSquashMergedMain(
      db,
      'src/race.ts',
      'a\nb\nc\n',
      'a\nneedle()\nb\nc\n',
      [2, 1, 2, 9],
      'needle()'
    )
    const newerSha = commitFiles(repoDir, { 'src/other.ts': 'x\n' }, 'advance main to newerSha')

    // P1-1a: Mid-async reanchorAnchor during keep-alive's own cat-file probe must NOT write stale tracking.
    let batchCheckCount1 = 0
    let triggeredReanchor = false
    await resolveWt(db, repoDir, 'src/race.ts', newerSha, keepAliveInlineChatAnchorsOnTrunk, {
      gitOptions: {
        useCache: false,
        gitExec: async (args, options) => {
          const result = await gitExecFileAsync(args, options)
          if (
            args[0] === 'cat-file' &&
            args.includes('--batch-check=%(objectname) %(objecttype)')
          ) {
            batchCheckCount1 += 1
            if (batchCheckCount1 === 2) {
              triggeredReanchor = true
              db.reanchorAnchor({
                anchorId: anchor.anchorId,
                remoteKeys: [],
                anchorKind: 'commit',
                originCommitSha: newerSha,
                originCommitSubject: 'reanchored',
                originCommitTimestamp: 123,
                anchorFilePath: 'src/race.ts',
                startLine: 1,
                startCol: 1,
                endLine: 1,
                endCol: 2,
                selectedRawText: 'a',
                selectedLinesSha256: 'deadbeef'
              })
            }
          }
          return result
        }
      }
    })
    expect(triggeredReanchor).toBe(true)
    expect(db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey)).toEqual([])

    // P1-1b: Concurrent newer upsert on refs/heads/main AFTER snapshot read must NOT be downgraded.
    const db2 = makeDb()
    const setup2 = await setupSquashMergedMain(
      db2,
      'src/race2.ts',
      'a\nb\nc\n',
      'a\nneedle()\nb\nc\n',
      [2, 1, 2, 9],
      'needle()'
    )
    runGit(['checkout', '-b', 'feat-older', setup2.mainSha], setup2.repoDir)
    const featOlderSha = commitFiles(setup2.repoDir, { 'extra.txt': 'e\n' }, 'feat-older')
    runGit(['checkout', 'main'], setup2.repoDir)
    const concurrentNewerSha = commitFiles(setup2.repoDir, { 'main2.txt': 'm\n' }, 'newer on main')
    runGit(['checkout', 'feat-older'], setup2.repoDir)

    let batchCheckCount2 = 0
    let injectedConcurrentWrite = false
    await resolveWt(
      db2,
      setup2.repoDir,
      'src/race2.ts',
      featOlderSha,
      keepAliveInlineChatAnchorsOnTrunk,
      {
        gitOptions: {
          useCache: false,
          gitExec: async (args, options) => {
            const result = await gitExecFileAsync(args, options)
            if (
              args[0] === 'cat-file' &&
              args.includes('--batch-check=%(objectname) %(objecttype)')
            ) {
              batchCheckCount2 += 1
              if (batchCheckCount2 === 2) {
                injectedConcurrentWrite = true
                seedTracking(
                  db2,
                  setup2.anchor.anchorId,
                  setup2.repoKey,
                  'refs/heads/main',
                  concurrentNewerSha,
                  'src/race2.ts',
                  [2, 2],
                  8_888
                )
              }
            }
            return result
          }
        }
      }
    )
    expect(injectedConcurrentWrite).toBe(true)
    expect(db2.listTrunkTrackingForAnchor(setup2.anchor.anchorId, setup2.repoKey)).toEqual([
      expect.objectContaining({ trackingCommitSha: concurrentNewerSha, updatedAt: 8_888 })
    ])

    // P2-1: Transient errors degrade cleanly without breaking resolveForFile; AbortError still rethrows.
    const db3 = makeDb()
    const setup3 = await setupSquashMergedMain(
      db3,
      'src/degrade.ts',
      'a\nb\n',
      'a\nfoo()\nb\n',
      [2, 1, 2, 6],
      'foo()'
    )
    const degraded = await resolveWt(
      db3,
      setup3.repoDir,
      'src/degrade.ts',
      setup3.mainSha,
      createInlineChatTrunkKeepAliveHook({
        getWorktreeBaseRef: () => Promise.reject(new Error('SQLITE_BUSY: database is locked'))
      })
    )
    expect(degraded.anchored).toHaveLength(1)
    expect(db3.listTrunkTrackingForAnchor(setup3.anchor.anchorId, setup3.repoKey)).toEqual([])

    const ac = new AbortController()
    ac.abort()
    const live3 = db3.getAnchorById(setup3.anchor.anchorId)
    if (!live3) {
      throw new Error('Expected anchor 3')
    }
    await expect(
      keepAliveInlineChatAnchorsOnTrunk({
        db: db3,
        repoIdentity: setup3.anchor.identity,
        targetCommitSha: setup3.mainSha,
        currentBranchRef: 'refs/heads/main',
        candidates: [
          {
            anchor: live3,
            existingTracking: [],
            resolvedFilePath: 'src/degrade.ts',
            resolvedStartLine: 2,
            resolvedEndLine: 2,
            selectedReference: {
              source: 'origin',
              branchRef: null,
              commitSha: setup3.featureSha,
              filePath: 'src/degrade.ts',
              startLine: 2,
              endLine: 2,
              updatedAt: 1
            }
          }
        ],
        gitOptions: {
          signal: ac.signal,
          gitExec: () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describeWithGit(
  'T1.6c pre-tx eviction predicates, 8-row cap, and exit-128 TOCTOU fail-safe',
  () => {
    it('preserves HEAD-ancestor and branch-reachable rows while evicting oldest unreachable rows within <= 8 cap', async () => {
      const db = makeDb()
      const {
        repoDir,
        mainSha: trunkSha,
        anchor,
        repoKey
      } = await setupSquashMergedMain(
        db,
        'src/core.ts',
        'l1\nl2\nl3\n',
        'l1\ntarget()\nl2\nl3\n',
        [2, 1, 2, 9],
        'target()'
      )
      const beforeAnchor = db.getAnchorById(anchor.anchorId)

      runGit(['checkout', '-b', 'side-live', trunkSha], repoDir)
      const sideLiveSha = commitFiles(repoDir, { 'side.txt': 'side\n' }, 'side live commit')

      runGit(['checkout', '-b', 'feat-work', trunkSha], repoDir)
      const headAncestorSha = commitFiles(repoDir, { 'work1.txt': '1\n' }, 'feat-work 1')
      const headSha = commitFiles(repoDir, { 'work2.txt': '2\n' }, 'feat-work 2')
      const unreachableShas = createDanglingCommits(repoDir, trunkSha, 6, 'feat-work', 'temp-stale')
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
      const remainingRefs = new Set(
        db.listTrunkTrackingForAnchor(anchor.anchorId, repoKey).map((row) => row.branchRef)
      )
      expect(remainingRefs.size).toBe(MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE)
      expect(remainingRefs.has('refs/heads/main')).toBe(true)
      expect(remainingRefs.has('refs/heads/head-ancestor-slot')).toBe(true)
      expect(remainingRefs.has('refs/heads/live-branch-slot')).toBe(true)
      expect(remainingRefs.has('refs/heads/stale-1')).toBe(false)
      for (let i = 2; i <= 6; i += 1) {
        expect(remainingRefs.has(`refs/heads/stale-${i}`)).toBe(true)
      }
      expect(db.getAnchorById(anchor.anchorId)?.dedupKey).toBe(beforeAnchor?.dedupKey)
    })

    it('omits rows whose merge-base --is-ancestor or for-each-ref fails with exit 128 from evaluatedTrackingShas (P1-2 TOCTOU fail-safe)', async () => {
      const db = makeDb()
      const {
        repoDir,
        mainSha: trunkSha,
        anchor,
        repoKey
      } = await setupSquashMergedMain(
        db,
        'src/toctou.ts',
        'a\nb\nc\n',
        'a\nneedle()\nb\nc\n',
        [2, 1, 2, 9],
        'needle()'
      )

      runGit(['checkout', '-b', 'feat-work', trunkSha], repoDir)
      const headAncestorSha = commitFiles(repoDir, { 'w1.txt': '1\n' }, 'w1')
      const headSha = commitFiles(repoDir, { 'w2.txt': '2\n' }, 'w2')
      const danglingShas = createDanglingCommits(repoDir, trunkSha, 7, 'feat-work')

      seedTracking(
        db,
        anchor.anchorId,
        repoKey,
        'refs/heads/head-anc-128',
        headAncestorSha,
        'src/toctou.ts',
        [2, 2],
        5
      )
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

      const failedForEachSha = danglingShas[0]
      await resolveWt(db, repoDir, 'src/toctou.ts', headSha, keepAliveInlineChatAnchorsOnTrunk, {
        gitOptions: {
          useCache: false,
          gitExec: async (args, options) => {
            if (
              args[0] === 'merge-base' &&
              args[1] === '--is-ancestor' &&
              args[2] === headAncestorSha &&
              args[3] === headSha
            ) {
              throw gitExitError(128, 'fatal: simulated transient merge-base 128')
            }
            if (args[0] === 'for-each-ref' && args.includes(`--contains=${failedForEachSha}`)) {
              throw gitExitError(128, 'fatal: simulated transient for-each-ref 128')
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
      expect(remainingRefs.has('refs/heads/head-anc-128')).toBe(true)
      expect(remainingRefs.has('refs/heads/dangling-1')).toBe(true)
      expect(remainingRefs.has('refs/heads/dangling-2')).toBe(false)
    })
  }
)
