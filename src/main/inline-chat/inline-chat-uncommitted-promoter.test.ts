import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { classifyInlineChatAnchorForCreate } from './inline-chat-anchor-resolver'
import { computeInlineChatDedupKey } from './inline-chat-database'
import {
  createUncommittedInlineChatPromoter,
  promoteUncommittedInlineChatAnchors,
  type InlineChatAnchorPromotedEvent,
  type InlineChatUncommittedMutationEvent
} from './inline-chat-uncommitted-promoter'
import {
  amendFile,
  anchoredRange,
  cleanupPromoterTestAfterAll,
  cleanupPromoterTestAfterEach,
  commitFiles,
  createUncommittedAnchor,
  GIT_AVAILABLE,
  initRepo,
  makeDb,
  makeThreadInput,
  r,
  reanchorUncommittedAt,
  resolveGitIdentity,
  resolveWithPromoter,
  runGit,
  writeRepoFile
} from './inline-chat-uncommitted-promoter.test-fixture'

const describeWithGit = GIT_AVAILABLE ? describe : describe.skip

afterEach(cleanupPromoterTestAfterEach)
afterAll(cleanupPromoterTestAfterAll)

describeWithGit('InlineChat uncommitted auto-promoter (Spec §4.7)', () => {
  it('promotes across multi-commit chain (<=32) to earliest matching commit, supports git mv rename & unborn initial commit', async () => {
    const baseApp =
      'const alpha = 1\nconst beta = 2\nconst gamma = 3\nconst delta = 4\nconst epsilon = 5\nconst zeta = 6\n'
    const { repoDir, headSha: c0 } = initRepo(
      { 'src/app.ts': baseApp, 'src/other.ts': 'o1\n' },
      'c0: base'
    )
    runGit(['remote', 'add', 'origin', 'https://github.com/org/promo-repo.git'], repoDir)
    const db = makeDb()

    writeRepoFile(
      repoDir,
      'src/app.ts',
      'const alpha = 1\nconst beta = 2\nconst draft = 42\nconst gamma = 3\nconst delta = 4\nconst epsilon = 5\nconst zeta = 6\n'
    )
    const { anchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/app.ts',
      headSha: c0,
      range: r(3, 7, 3, 17),
      selectedRawText: 'draft = 42',
      mdBlockStartLine: 3,
      mdBlockEndLine: 3
    })

    // C1 touches unrelated file, C2 commits src/app.ts renamed -> src/renamed.ts with shift (R), C3 shifts again.
    commitFiles(repoDir, { 'src/other.ts': 'o1\no2\n' }, 'c1: unrelated')
    runGit(['mv', 'src/app.ts', 'src/renamed.ts'], repoDir)
    writeRepoFile(
      repoDir,
      'src/renamed.ts',
      'hdr1\nhdr2\nconst alpha = 1\nconst beta = 2\nconst draft = 42\nconst gamma = 3\nconst delta = 4\nconst epsilon = 5\nconst zeta = 6\n'
    )
    runGit(['add', 'src/renamed.ts'], repoDir)
    runGit(['commit', '-m', 'c2: commit draft with rename'], repoDir)
    const c2 = runGit(['rev-parse', 'HEAD'], repoDir)
    const c3 = commitFiles(
      repoDir,
      {
        'src/renamed.ts':
          'top0\nhdr1\nhdr2\nconst alpha = 1\nconst beta = 2\nconst draft = 42\nconst gamma = 3\nconst delta = 4\nconst epsilon = 5\nconst zeta = 6\n'
      },
      'c3: shift down once more'
    )

    const promotedEvents: InlineChatAnchorPromotedEvent[] = []
    const resolved = await resolveWithPromoter(db, repoDir, 'src/renamed.ts', c3, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorPromoted: (event) => promotedEvents.push(event)
      })
    })

    const stored = db.getAnchorById(anchor.id)
    expect(stored).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: c2,
      originCommitSubject: 'c2: commit draft with rename',
      baseCommitSha: null,
      ownerWorktreeKey: null,
      uncommittedSource: null,
      anchorFilePath: 'src/renamed.ts',
      startLine: 5,
      startCol: 7,
      endLine: 5,
      endCol: 17,
      mdBlockStartLine: 5,
      mdBlockEndLine: 5
    })
    expect(stored?.dedupKey).toBe(
      computeInlineChatDedupKey({
        repoCommonDirKey: stored!.repoCommonDirKey,
        anchorKind: 'commit',
        originCommitSha: c2,
        baseCommitSha: null,
        ownerWorktreeKey: null,
        anchorFilePath: 'src/renamed.ts',
        startLine: 5,
        startCol: 7,
        endLine: 5,
        endCol: 17,
        selectedVisibleText: null,
        visibleTextOccurrence: null
      })
    )
    expect(db.getAnchorRemotes(anchor.id)).toEqual(['git-remote:github.com/org/promo-repo'])
    expect(promotedEvents).toHaveLength(1)
    expect(promotedEvents[0]).toMatchObject({
      kind: 'promoted',
      sourceAnchorId: anchor.id,
      previousAnchorFilePath: 'src/app.ts',
      originCommitSha: c2
    })
    expect(resolved.anchored[0]).toMatchObject({
      anchorId: anchor.id,
      anchorKind: 'commit',
      originCommitSha: c2,
      isFromHistoricalCommit: true,
      resolution: anchoredRange(6, 7, 6, 17)
    })

    // Unborn repository stays active until first commit, then promotes cleanly on initial commit.
    const unborn = initRepo()
    writeRepoFile(unborn.repoDir, 'fresh.ts', 'u1\nu2\nu3\n')
    const { anchor: unbornAnchor } = await createUncommittedAnchor({
      db,
      repoDir: unborn.repoDir,
      filePath: 'fresh.ts',
      headSha: null,
      range: r(2, 1, 2, 3),
      selectedRawText: 'u2',
      worktreeKey: 'wt2:unborn'
    })
    await resolveWithPromoter(db, unborn.repoDir, 'fresh.ts', null, { worktreeKey: 'wt2:unborn' })
    expect(db.getAnchorById(unbornAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: null
    })

    const firstSha = commitFiles(unborn.repoDir, { 'fresh.ts': 'u0\nu1\nu2\nu3\n' }, 'root commit')
    const afterRoot = await resolveWithPromoter(db, unborn.repoDir, 'fresh.ts', firstSha, {
      worktreeKey: 'wt2:unborn'
    })
    expect(db.getAnchorById(unbornAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: firstSha,
      originCommitSubject: 'root commit',
      startLine: 3,
      endLine: 3
    })
    expect(afterRoot.anchored[0]?.resolution).toEqual(anchoredRange(3, 1, 3, 3))
  })

  it('promotes via HEAD reflog prevTip on branch switch and sibling fast-forward, while refusing dangling pre-amend / hard-reset commits', async () => {
    const { repoDir, headSha: baseMain } = initRepo(
      { 'src/feature.ts': 'l1\nl2\nl3\nl4\n' },
      'base'
    )
    runGit(['checkout', '-b', 'branch-b'], repoDir)
    const b0 = commitFiles(repoDir, { 'src/b.ts': 'b-only\n' }, 'branch-b commit')
    runGit(['checkout', 'main'], repoDir)
    runGit(['checkout', '-b', 'branch-a'], repoDir)
    const a0 = commitFiles(repoDir, { 'src/a.ts': 'a-base\n' }, 'branch-a base')

    const db = makeDb()
    const createFeatureAnchor = (headSha: string | null, lineText: string) => {
      writeRepoFile(repoDir, 'src/feature.ts', `l1\nl2\n${lineText}\nl3\nl4\n`)
      return createUncommittedAnchor({
        db,
        repoDir,
        filePath: 'src/feature.ts',
        headSha,
        range: r(3, 1, 3, lineText.length + 1),
        selectedRawText: lineText
      })
    }
    const { anchor } = await createFeatureAnchor(a0, 'const onBranchA = true')
    const a1 = commitFiles(
      repoDir,
      { 'src/feature.ts': 'l1\nl2\nconst onBranchA = true\nl3\nl4\n' },
      'a1: commit feature'
    )
    runGit(['checkout', 'branch-b'], repoDir)

    const promoted: InlineChatAnchorPromotedEvent[] = []
    await resolveWithPromoter(db, repoDir, 'src/feature.ts', b0, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorPromoted: (event) => promoted.push(event)
      })
    })
    expect(db.getAnchorById(anchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: a1,
      originCommitSubject: 'a1: commit feature'
    })
    expect(promoted.map((e) => e.originCommitSha)).toEqual([a1])

    // Sibling branch from shared base main: commit on feat-c then switch to main and advance main.
    runGit(['checkout', 'main'], repoDir)
    runGit(['checkout', '-b', 'feat-c'], repoDir)
    const { anchor: siblingAnchor } = await createFeatureAnchor(baseMain, 'const onFeatC = 99')
    const featC1 = commitFiles(
      repoDir,
      { 'src/feature.ts': 'l1\nl2\nconst onFeatC = 99\nl3\nl4\n' },
      'feat-c commit'
    )
    runGit(['checkout', 'main'], repoDir)
    const mainM1 = commitFiles(repoDir, { 'src/other-main.ts': 'm1\n' }, 'main advances')
    await resolveWithPromoter(db, repoDir, 'src/feature.ts', mainM1)
    expect(db.getAnchorById(siblingAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: featC1,
      originCommitSubject: 'feat-c commit'
    })

    // P1-1a: Same-branch git commit --amend removing anchor MUST NOT promote to dangling pre-amend commit.
    const { anchor: sameAmendAnchor } = await createFeatureAnchor(mainM1, 'const amendedAway = 1')
    commitFiles(
      repoDir,
      { 'src/feature.ts': 'l1\nl2\nconst amendedAway = 1\nl3\nl4\n' },
      'pre-amend commit'
    )
    const mainAmended = amendFile(
      repoDir,
      'src/feature.ts',
      'l1\nl2\nconst replacement = 2\nl3\nl4\n',
      'amended without anchor'
    )
    await resolveWithPromoter(db, repoDir, 'src/feature.ts', mainAmended)
    expect(db.getAnchorById(sameAmendAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'orphaned',
      originCommitSha: null
    })

    // P1-1b: Branch-switch after git commit --amend removing anchor scans ONLY prevTips[0] (stays active, never dangling).
    runGit(['checkout', 'branch-a'], repoDir)
    const a1Tip = runGit(['rev-parse', 'HEAD'], repoDir)
    const { anchor: switchAmendAnchor } = await createFeatureAnchor(
      a1Tip,
      'const branchAmendDrop = 3'
    )
    commitFiles(
      repoDir,
      { 'src/feature.ts': 'l1\nl2\nconst branchAmendDrop = 3\nl3\nl4\n' },
      'branch-a pre-amend'
    )
    amendFile(
      repoDir,
      'src/feature.ts',
      'l1\nl2\nconst branchAmendKept = 4\nl3\nl4\n',
      'branch-a amended'
    )
    runGit(['checkout', 'branch-b'], repoDir)
    await resolveWithPromoter(db, repoDir, 'src/feature.ts', b0)
    expect(db.getAnchorById(switchAmendAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: a1Tip,
      originCommitSha: null
    })

    // P1-1c: git reset --hard discards commit (dangling); neither branch-switch nor same-branch follow-up promotes to it.
    runGit(['checkout', 'main'], repoDir)
    const resetBase = runGit(['rev-parse', 'HEAD'], repoDir)
    const { anchor: hardResetAnchor } = await createFeatureAnchor(
      resetBase,
      'const hardResetDrop = 5'
    )
    commitFiles(
      repoDir,
      { 'src/feature.ts': 'l1\nl2\nconst hardResetDrop = 5\nl3\nl4\n' },
      'to be hard-reset'
    )
    runGit(['reset', '--hard', resetBase], repoDir)
    runGit(['checkout', 'branch-b'], repoDir)
    await resolveWithPromoter(db, repoDir, 'src/feature.ts', b0)
    expect(db.getAnchorById(hardResetAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      originCommitSha: null
    })
    runGit(['checkout', 'main'], repoDir)
    const afterResetCommit = commitFiles(repoDir, { 'src/after-reset.ts': 'ok\n' }, 'unrelated')
    await resolveWithPromoter(db, repoDir, 'src/feature.ts', afterResetCommit)
    expect(db.getAnchorById(hardResetAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'orphaned',
      originCommitSha: null
    })
  })

  it('tracks non-linear merge DAG side-branch renames to earliest commit A1 and follows low-similarity D+A chains', async () => {
    const baseDag =
      'const d1 = 1\nconst d2 = 2\nconst d3 = 3\nconst d4 = 4\nconst d5 = 5\nconst d6 = 6\n'
    const { repoDir, headSha: baseSha } = initRepo(
      { 'src/dag.ts': baseDag, 'src/tiny.ts': 'x\ny\n' },
      'dag base'
    )
    const db = makeDb()

    writeRepoFile(
      repoDir,
      'src/dag.ts',
      'const d1 = 1\nconst d2 = 2\nconst fromBranchA1 = 77\nconst d3 = 3\nconst d4 = 4\nconst d5 = 5\nconst d6 = 6\n'
    )
    const { anchor: dagAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/dag.ts',
      headSha: baseSha,
      range: r(3, 1, 3, 24),
      selectedRawText: 'const fromBranchA1 = 77'
    })

    // Side branch A1 commits the anchor in src/dag.ts; main branch B1 renames src/dag.ts -> src/dag-moved.ts; M1 merges A1 into B1.
    runGit(['checkout', '-b', 'edit-side'], repoDir)
    const a1 = commitFiles(
      repoDir,
      {
        'src/dag.ts':
          'const d1 = 1\nconst d2 = 2\nconst fromBranchA1 = 77\nconst d3 = 3\nconst d4 = 4\nconst d5 = 5\nconst d6 = 6\n'
      },
      'A1: introduce anchor in src/dag.ts'
    )
    runGit(['checkout', 'main'], repoDir)
    runGit(['mv', 'src/dag.ts', 'src/dag-moved.ts'], repoDir)
    runGit(['commit', '-m', 'B1: rename dag.ts -> dag-moved.ts'], repoDir)
    runGit(['merge', '--no-ff', 'edit-side', '-m', 'M1: merge edit-side'], repoDir)
    const m1 = runGit(['rev-parse', 'HEAD'], repoDir)

    await resolveWithPromoter(db, repoDir, 'src/dag-moved.ts', m1)
    expect(db.getAnchorById(dagAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: a1,
      originCommitSubject: 'A1: introduce anchor in src/dag.ts',
      anchorFilePath: 'src/dag.ts',
      startLine: 3,
      endLine: 3
    })

    // Low-similarity D + A rename in C1 followed by introducing anchor in C2 promotes cleanly to C2 at the new path.
    writeRepoFile(repoDir, 'src/tiny.ts', 'x\nconst lowSimTarget = 88\ny\n')
    const { anchor: lowSimAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/tiny.ts',
      headSha: m1,
      range: r(2, 1, 2, 24),
      selectedRawText: 'const lowSimTarget = 88'
    })
    runGit(['rm', '-f', 'src/tiny.ts'], repoDir)
    commitFiles(
      repoDir,
      { 'src/tiny-renamed.ts': 'completely\ndifferent\ncontent\nplaceholder\n' },
      'c1: low-similarity D+A rename'
    )
    const c2LowSim = commitFiles(
      repoDir,
      { 'src/tiny-renamed.ts': 'x\nconst lowSimTarget = 88\ny\n' },
      'c2: introduce anchor in tiny-renamed.ts'
    )
    await resolveWithPromoter(db, repoDir, 'src/tiny-renamed.ts', c2LowSim)
    expect(db.getAnchorById(lowSimAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: c2LowSim,
      anchorFilePath: 'src/tiny-renamed.ts',
      startLine: 2,
      endLine: 2
    })
  })

  it('keeps anchor active (never falsely orphaned) when switching branches with no reflog hit or unchanged HEAD', async () => {
    const { repoDir } = initRepo({ 'src/keep.ts': 'k1\nk2\nk3\n' }, 'init')
    runGit(['checkout', '-b', 'branch-b'], repoDir)
    const b0 = commitFiles(repoDir, { 'src/b.ts': 'b\n' }, 'b0')
    runGit(['checkout', 'main'], repoDir)
    const a0 = commitFiles(repoDir, { 'src/a.ts': 'a\n' }, 'a0')

    const db = makeDb()
    writeRepoFile(repoDir, 'src/keep.ts', 'k1\nk2-draft\nk3\n')
    const { anchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/keep.ts',
      headSha: a0,
      range: r(2, 1, 2, 9),
      selectedRawText: 'k2-draft'
    })

    commitFiles(repoDir, { 'src/unrelated-a.ts': 'u\n' }, 'a1: unrelated')
    runGit(['checkout', '--', 'src/keep.ts'], repoDir)
    runGit(['checkout', 'branch-b'], repoDir)

    const mutations: InlineChatUncommittedMutationEvent[] = []
    const assertStaysActive = async (headSha: string) => {
      await resolveWithPromoter(db, repoDir, 'src/keep.ts', headSha, {
        promoter: createUncommittedInlineChatPromoter({
          onAnchorMutated: (event) => mutations.push(event)
        })
      })
      expect(db.getAnchorById(anchor.id)).toMatchObject({
        anchorKind: 'uncommitted',
        uncommittedState: 'active',
        baseCommitSha: a0
      })
    }
    await assertStaysActive(b0)
    runGit(['reflog', 'expire', '--expire=now', '--all'], repoDir)
    rmSync(join(repoDir, '.git', 'logs'), { recursive: true, force: true })
    await assertStaysActive(b0)
    runGit(['checkout', a0], repoDir)
    await assertStaysActive(a0)
    expect(mutations).toEqual([])
  })

  it('advances base_commit_sha on partial commits (incl. >32 commits, staged git mv with untracked stub, and literal U+FFFD)', async () => {
    const { repoDir, headSha: c0 } = initRepo(
      { 'src/partial.ts': 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n', 'src/counter.txt': '0\n' },
      'c0: base'
    )
    const db = makeDb()

    writeRepoFile(
      repoDir,
      'src/partial.ts',
      'hunk1A\nl1\nl2\nl3\nl4\nl5\nl6\nhunk2Anchor\nl7\nl8\n'
    )
    const { anchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/partial.ts',
      headSha: c0,
      range: r(8, 1, 8, 12),
      selectedRawText: 'hunk2Anchor'
    })
    const initialDedupKey = anchor.dedupKey

    const c1 = commitFiles(
      repoDir,
      { 'src/partial.ts': 'hunk1A\nhunk1B\nhunk1C\nl1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n' },
      'c1: commit hunk 1 only'
    )
    writeRepoFile(
      repoDir,
      'src/partial.ts',
      'hunk1A\nhunk1B\nhunk1C\nl1\nl2\nl3\nl4\nl5\nl6\nhunk2Anchor\nl7\nl8\n'
    )

    const events: InlineChatUncommittedMutationEvent[] = []
    const afterPartial = await resolveWithPromoter(db, repoDir, 'src/partial.ts', c1, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorMutated: (event) => events.push(event)
      })
    })
    const advanced = db.getAnchorById(anchor.id)
    expect(advanced).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: c1,
      startLine: 10,
      endLine: 10
    })
    expect(advanced?.dedupKey).not.toBe(initialDedupKey)
    expect(advanced?.dedupKey).toBe(
      computeInlineChatDedupKey({
        repoCommonDirKey: advanced!.repoCommonDirKey,
        anchorKind: 'uncommitted',
        originCommitSha: null,
        baseCommitSha: c1,
        ownerWorktreeKey: 'wt2:main',
        uncommittedSource: 'working-tree',
        anchorFilePath: 'src/partial.ts',
        startLine: 10,
        startCol: 1,
        endLine: 10,
        endCol: 12,
        selectedVisibleText: null,
        visibleTextOccurrence: null,
        selectedLinesSha256: advanced!.selectedLinesSha256
      })
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      kind: 'base-advanced',
      previousBaseCommitSha: c0,
      newBaseCommitSha: c1
    })
    expect(afterPartial.anchored[0]?.resolution).toEqual(anchoredRange(10, 1, 10, 12))

    // Advance > 32 unrelated commits (bounded scan): anchor still on disk advances cleanly without orphaning.
    let latestSha = c1
    for (let step = 1; step <= 34; step += 1) {
      latestSha = commitFiles(repoDir, { 'src/counter.txt': `${step}\n` }, `tick ${step}`)
    }
    await resolveWithPromoter(db, repoDir, 'src/partial.ts', latestSha)
    expect(db.getAnchorById(anchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: latestSha,
      startLine: 10
    })

    const cFinal = commitFiles(
      repoDir,
      {
        'src/partial.ts': 'hunk1A\nhunk1B\nhunk1C\nl1\nl2\nl3\nl4\nl5\nl6\nhunk2Anchor\nl7\nl8\n'
      },
      'cFinal: commit hunk 2'
    )
    await resolveWithPromoter(db, repoDir, 'src/partial.ts', cFinal)
    expect(db.getAnchorById(anchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: cFinal,
      startLine: 10
    })

    // P2-2: Staged `git mv` with a brand-new untracked stub at the old path still follows the staged rename.
    const cWithIndexedBase = commitFiles(
      repoDir,
      { 'src/indexed.ts': 'i1\ni2-base\ni3\n' },
      'add indexed base'
    )
    writeRepoFile(repoDir, 'src/indexed.ts', 'i1\ni2-staged\ni3\n')
    runGit(['add', 'src/indexed.ts'], repoDir)
    const { anchor: stagedMoveAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/indexed.ts',
      headSha: cWithIndexedBase,
      range: r(2, 1, 2, 10),
      selectedRawText: 'i2-staged',
      source: 'index'
    })
    runGit(['mv', 'src/indexed.ts', 'src/indexed-moved.ts'], repoDir)
    writeRepoFile(repoDir, 'src/indexed.ts', '// untracked re-export stub\n')
    writeRepoFile(repoDir, 'src/unrelated-only.ts', 'u1\n')
    runGit(['add', 'src/unrelated-only.ts'], repoDir)
    runGit(['commit', '--only', 'src/unrelated-only.ts', '-m', 'partial other file'], repoDir)
    const cPartialMove = runGit(['rev-parse', 'HEAD'], repoDir)
    await resolveWithPromoter(db, repoDir, 'src/indexed-moved.ts', cPartialMove, {
      viewKind: 'index'
    })
    expect(db.getAnchorById(stagedMoveAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: cPartialMove,
      anchorFilePath: 'src/indexed-moved.ts'
    })

    // Nit-1: Literal U+FFFD commit blob does not promote to `commit` (consistent with T1.6a), advances base instead.
    writeRepoFile(repoDir, 'src/lossy.ts', 'l1\nkeep-lossy\nl3\uFFFD\n')
    const { anchor: lossyAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/lossy.ts',
      headSha: cPartialMove,
      range: r(2, 1, 2, 11),
      selectedRawText: 'keep-lossy'
    })
    const cLossy = commitFiles(
      repoDir,
      { 'src/lossy.ts': 'l1\nkeep-lossy\nl3\uFFFD\n' },
      'commit literal U+FFFD file'
    )
    await resolveWithPromoter(db, repoDir, 'src/lossy.ts', cLossy)
    expect(db.getAnchorById(lossyAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: cLossy,
      originCommitSha: null
    })
  })

  it('rejects stale snapshots during concurrent resolves, newer base advances, and manual reanchors (P1-3)', async () => {
    const { repoDir, headSha: c0 } = initRepo(
      { 'src/race.ts': 'r1\nr2\nr3\nr4\n', 'src/other.ts': 'o0\n' },
      'c0'
    )
    const db = makeDb()
    writeRepoFile(repoDir, 'src/race.ts', 'r1\nr2-draft\nr3\nr4\n')
    const { anchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/race.ts',
      headSha: c0,
      range: r(2, 1, 2, 9),
      selectedRawText: 'r2-draft'
    })
    const staleC0Snapshot = db.getAnchorById(anchor.id)!
    const c1 = commitFiles(repoDir, { 'src/other.ts': 'o1\n' }, 'c1')

    // Concurrent resolves sharing baseCommitSha = c0 must emit only ONE `base-advanced` event.
    const events: InlineChatUncommittedMutationEvent[] = []
    const promoter = createUncommittedInlineChatPromoter({
      onAnchorMutated: (event) => events.push(event)
    })
    await Promise.all([
      resolveWithPromoter(db, repoDir, 'src/race.ts', c1, { promoter }),
      resolveWithPromoter(db, repoDir, 'src/race.ts', c1, { promoter })
    ])
    expect(events.filter((e) => e.kind === 'base-advanced')).toHaveLength(1)
    expect(db.getAnchorById(anchor.id)?.baseCommitSha).toBe(c1)

    // Advance DB to c2, then replay stale c0 snapshot targeting c1 -> MUST NOT clobber baseCommitSha backward.
    const c2 = commitFiles(repoDir, { 'src/other.ts': 'o2\n' }, 'c2')
    await resolveWithPromoter(db, repoDir, 'src/race.ts', c2)
    expect(db.getAnchorById(anchor.id)?.baseCommitSha).toBe(c2)

    const runStalePromoter = (headSha: string, snapshot: typeof staleC0Snapshot) =>
      createUncommittedInlineChatPromoter({
        onAnchorMutated: (event) => staleEvents.push(event)
      })({
        db,
        repoIdentity: identity,
        currentWorktreeKey: 'wt2:main',
        headSha,
        activeUncommittedAnchors: [snapshot],
        gitOptions: {}
      })

    const staleEvents: InlineChatUncommittedMutationEvent[] = []
    const identity = await resolveGitIdentity(repoDir, 'src/race.ts')
    await runStalePromoter(c1, staleC0Snapshot)
    expect(db.getAnchorById(anchor.id)?.baseCommitSha).toBe(c2)
    expect(staleEvents).toEqual([])

    // Manual reanchor changes dedupKey; a stale pre-reanchor snapshot targeting c3 MUST NOT clobber or orphan it.
    const preReanchorSnapshot = db.getAnchorById(anchor.id)!
    const c3 = commitFiles(repoDir, { 'src/other.ts': 'o3\n' }, 'c3')
    writeRepoFile(repoDir, 'src/race.ts', 'r1\nr2\nr3-reanchored\nr4\n')
    await reanchorUncommittedAt({
      db,
      repoDir,
      anchorId: anchor.id,
      filePath: 'src/race.ts',
      headSha: c2,
      range: r(3, 1, 3, 14),
      selectedRawText: 'r3-reanchored'
    })
    await runStalePromoter(c3, preReanchorSnapshot)
    expect(db.getAnchorById(anchor.id)).toMatchObject({
      uncommittedState: 'active',
      baseCommitSha: c2,
      startLine: 3,
      selectedRawText: 'r3-reanchored'
    })
    expect(staleEvents).toEqual([])
  })

  it('marks discarded changes orphaned (never zombie-promoting later) and refuses cross-block teleportation or binary matches', async () => {
    const repeatedBase =
      'if (alpha) {\n  return value\n}\ns1\ns2\nif (beta) {\n  return oldValue\n}\ns1\ns2\n'
    const { repoDir, headSha: c0 } = initRepo(
      { 'src/discard.ts': 'd1\nd2\nd3\n', 'src/blocks.ts': repeatedBase, 'src/misc.ts': 'm0\n' },
      'c0'
    )
    const db = makeDb()

    writeRepoFile(repoDir, 'src/discard.ts', 'd1\nd2-ephemeral\nd3\n')
    const { anchor: discardedAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/discard.ts',
      headSha: c0,
      range: r(2, 1, 2, 13),
      selectedRawText: 'd2-ephemeral'
    })

    writeRepoFile(
      repoDir,
      'src/blocks.ts',
      'if (alpha) {\n  return value\n}\ns1\ns2\nif (beta) {\n  return value\n}\ns1\ns2\n'
    )
    const { anchor: betaAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/blocks.ts',
      headSha: c0,
      range: r(7, 3, 7, 15),
      selectedRawText: 'return value'
    })

    writeRepoFile(repoDir, 'src/discard.ts', 'd1\nd2\nd3\n')
    const c1 = commitFiles(
      repoDir,
      {
        'src/misc.ts': 'm1\n',
        'src/blocks.ts':
          'if (alpha) {\n  return value\n}\ns1\ns2\nif (beta) {\n  return replaced\n}\ns1\ns2\n'
      },
      'c1: discard and edit beta'
    )

    const mutations: InlineChatUncommittedMutationEvent[] = []
    await resolveWithPromoter(db, repoDir, 'src/discard.ts', c1, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorMutated: (event) => mutations.push(event)
      })
    })
    expect(db.getAnchorById(discardedAnchor.id)?.uncommittedState).toBe('orphaned')
    expect(db.getAnchorById(betaAnchor.id)?.uncommittedState).toBe('orphaned')
    expect(mutations.map((m) => m.kind)).toEqual(['orphaned', 'orphaned'])

    // Re-add identical lines and commit C2 -> orphaned anchor MUST NEVER zombie-promote.
    const c2 = commitFiles(
      repoDir,
      { 'src/discard.ts': 'd1\nd2-ephemeral\nd3\n' },
      'c2: reintroduce identical lines'
    )
    const afterReadd = await resolveWithPromoter(db, repoDir, 'src/discard.ts', c2)
    expect(afterReadd.anchored).toHaveLength(0)
    expect(afterReadd.unanchored[0]).toMatchObject({
      anchorId: discardedAnchor.id,
      resolution: { kind: 'unanchored', reason: 'uncommitted-modified' }
    })

    const identity = await resolveGitIdentity(repoDir, 'src/discard.ts')
    await promoteUncommittedInlineChatAnchors({
      db,
      repoIdentity: identity,
      currentWorktreeKey: 'wt2:main',
      headSha: c2,
      activeUncommittedAnchors: [db.getAnchorById(discardedAnchor.id)!],
      gitOptions: {}
    })
    expect(db.getAnchorById(discardedAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'orphaned',
      originCommitSha: null
    })

    // Binary/NUL commit guard: committing NUL-bearing bytes never matches or throws.
    writeRepoFile(repoDir, 'src/bin-guard.ts', 'x1\ntarget\nx3\n')
    const { anchor: binAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/bin-guard.ts',
      headSha: c2,
      range: r(2, 1, 2, 7),
      selectedRawText: 'target'
    })
    const c3 = commitFiles(
      repoDir,
      { 'src/bin-guard.ts': Buffer.from('x1\ntarget\0binary\nx3\n', 'utf8') },
      'c3: binary nul'
    )
    await resolveWithPromoter(db, repoDir, 'src/bin-guard.ts', c3)
    expect(db.getAnchorById(binAnchor.id)).toMatchObject({
      uncommittedState: 'orphaned',
      originCommitSha: null
    })
  })

  it('atomically merges threads, parent_thread_id, history, and remotes when promotion collides with an existing commit anchor', async () => {
    const { repoDir, headSha: c0 } = initRepo({ 'src/merge.ts': 'm1\nm2\nm3\n' }, 'c0')
    runGit(['remote', 'add', 'origin', 'https://github.com/org/merge-repo.git'], repoDir)
    const db = makeDb()

    writeRepoFile(repoDir, 'src/merge.ts', 'm1-edited\nconst shared = 7\nm2\nm3\n')
    const { anchor: initialUncommitted, thread: rootThread } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/merge.ts',
      headSha: c0,
      range: r(1, 1, 1, 10),
      selectedRawText: 'm1-edited'
    })
    writeRepoFile(repoDir, 'src/merge.ts', 'm1\nconst shared = 7\nm2\nm3\n')
    const identity = await resolveGitIdentity(repoDir, 'src/merge.ts')
    const uncommittedAnchor = await reanchorUncommittedAt({
      db,
      repoDir,
      anchorId: initialUncommitted.id,
      filePath: 'src/merge.ts',
      headSha: c0,
      range: r(2, 1, 2, 17),
      selectedRawText: 'const shared = 7',
      updatedAt: 1_700_000_500
    })
    const { thread: childForkThread } = db.createThreadOnAnchor(
      uncommittedAnchor.id,
      makeThreadInput('wt2:main', { parentThreadId: rootThread.id, forkKind: 'native-fork' }),
      ['git-remote:github.com/fork/extra-remote']
    )

    const c1 = commitFiles(
      repoDir,
      { 'src/merge.ts': 'm1\nconst shared = 7\nm2\nm3\n' },
      'c1: shared line'
    )
    const existingCommitClassified = await classifyInlineChatAnchorForCreate({
      repoIdentity: identity,
      filePath: 'src/merge.ts',
      viewTarget: { kind: 'commit', commitSha: c1 },
      range: r(2, 1, 2, 17),
      selectedRawText: 'const shared = 7'
    })
    const { anchor: existingCommitAnchor, thread: existingThread } = db.createAnchorAndThread(
      existingCommitClassified,
      makeThreadInput('wt2:other')
    )

    const promotedEvents: InlineChatAnchorPromotedEvent[] = []
    const resolved = await resolveWithPromoter(db, repoDir, 'src/merge.ts', c1, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorPromoted: (event) => promotedEvents.push(event)
      })
    })

    expect(db.getAnchorById(uncommittedAnchor.id)).toBeNull()
    const mergedAnchor = db.getAnchorById(existingCommitAnchor.id)
    expect(mergedAnchor).toMatchObject({
      id: existingCommitAnchor.id,
      anchorKind: 'commit',
      originCommitSha: c1
    })
    const mergedThreads = db.listThreadsForAnchor(existingCommitAnchor.id)
    expect(mergedThreads.map((t) => t.id).sort()).toEqual(
      [existingThread.id, rootThread.id, childForkThread.id].sort()
    )
    expect(mergedThreads.find((t) => t.id === childForkThread.id)?.parentThreadId).toBe(
      rootThread.id
    )
    expect(db.getAnchorRemotes(existingCommitAnchor.id)).toEqual([
      'git-remote:github.com/fork/extra-remote',
      'git-remote:github.com/org/merge-repo'
    ])
    expect(promotedEvents).toHaveLength(1)
    expect(promotedEvents[0]).toMatchObject({
      kind: 'promoted',
      sourceAnchorId: uncommittedAnchor.id,
      originCommitSha: c1,
      result: { anchor: { id: existingCommitAnchor.id }, mergedFromAnchorId: uncommittedAnchor.id }
    })
    expect(mergedAnchor?.reanchoredHistory).toHaveLength(1)
    expect(resolved.anchored[0]?.threads).toHaveLength(3)

    db.close()
    await expect(
      promoteUncommittedInlineChatAnchors({
        db,
        repoIdentity: identity,
        currentWorktreeKey: 'wt2:main',
        headSha: c1,
        activeUncommittedAnchors: [uncommittedAnchor],
        gitOptions: {}
      })
    ).resolves.toBeUndefined()
  })
})
