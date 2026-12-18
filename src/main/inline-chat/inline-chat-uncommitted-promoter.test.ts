import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import {
  classifyInlineChatAnchorForCreate,
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile
} from './inline-chat-anchor-resolver'
import { computeInlineChatDedupKey } from './inline-chat-database-queries'
import {
  createUncommittedInlineChatPromoter,
  promoteUncommittedInlineChatAnchors,
  type InlineChatAnchorPromotedEvent,
  type InlineChatUncommittedMutationEvent
} from './inline-chat-uncommitted-promoter'
import {
  anchoredRange,
  assertAllCleanupViewsUnverified,
  cleanupPromoterTestAfterAll,
  cleanupPromoterTestAfterEach,
  createPromoterTestRepo,
  GIT_AVAILABLE,
  makeThreadInput,
  r
} from './inline-chat-uncommitted-promoter.test-fixture'
import { encodeCleanupHoldRecord } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-rest-test-rig.test-fixture'
import { openRawJournalDomainStore } from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import { tabTableHasUnreadableEntries } from '../runtime/agent-session/records/agent-session-records-changed'
import { R14_BACKFILL_CASES } from '../runtime/agent-session/records/agent-session-record-store-persistence.test-fixture'
import { withR14TabStore } from './inline-chat-git-rename-tracker.test-fixture'
import {
  agentSessionTabIndexMayHold,
  loadAgentSessionStoreTabs,
  loadAgentSessionStoreTabsWithStatus
} from '../runtime/agent-session/records/agent-session-tab-index-holds'

const describeWithGit = GIT_AVAILABLE ? describe : describe.skip

afterEach(cleanupPromoterTestAfterEach)
afterAll(cleanupPromoterTestAfterAll)

describeWithGit('InlineChat uncommitted auto-promoter (Spec §4.7)', () => {
  it('promotes across multi-commit chain (<=32) to earliest matching commit, supports git mv rename & unborn initial commit', async () => {
    const baseApp =
      'const alpha = 1\nconst beta = 2\nconst gamma = 3\nconst delta = 4\nconst epsilon = 5\nconst zeta = 6\n'
    const repo = await createPromoterTestRepo(
      { 'src/app.ts': baseApp, 'src/other.ts': 'o1\n' },
      { message: 'c0: base' }
    )
    repo.git(['remote', 'add', 'origin', 'https://github.com/org/promo-repo.git'])

    repo.write(
      'src/app.ts',
      'const alpha = 1\nconst beta = 2\nconst draft = 42\nconst gamma = 3\nconst delta = 4\nconst epsilon = 5\nconst zeta = 6\n'
    )
    const { anchor } = await repo.draft('src/app.ts', repo.headSha, 3, 'draft = 42', {
      startCol: 7,
      mdBlockLine: 3
    })

    // C1 touches unrelated file, C2 commits src/app.ts renamed -> src/renamed.ts with shift (R), C3 shifts again.
    repo.commit({ 'src/other.ts': 'o1\no2\n' }, 'c1: unrelated')
    repo.git(['mv', 'src/app.ts', 'src/renamed.ts'])
    repo.write(
      'src/renamed.ts',
      'hdr1\nhdr2\nconst alpha = 1\nconst beta = 2\nconst draft = 42\nconst gamma = 3\nconst delta = 4\nconst epsilon = 5\nconst zeta = 6\n'
    )
    repo.git(['add', 'src/renamed.ts'])
    repo.git(['commit', '-m', 'c2: commit draft with rename'])
    const c2 = repo.git(['rev-parse', 'HEAD'])
    const c3 = repo.commit(
      {
        'src/renamed.ts':
          'top0\nhdr1\nhdr2\nconst alpha = 1\nconst beta = 2\nconst draft = 42\nconst gamma = 3\nconst delta = 4\nconst epsilon = 5\nconst zeta = 6\n'
      },
      'c3: shift down once more'
    )

    const promotedEvents: InlineChatAnchorPromotedEvent[] = []
    const resolved = await repo.resolve('src/renamed.ts', c3, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorPromoted: (event) => promotedEvents.push(event)
      })
    })

    const stored = await repo.db.getAnchorById(anchor.id)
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
    expect(await repo.db.getAnchorRemotes(anchor.id)).toEqual([
      'git-remote:github.com/org/promo-repo'
    ])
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
    const unborn = await createPromoterTestRepo(undefined, {
      db: repo.db,
      worktreeKey: 'wt2:unborn'
    })
    unborn.write('fresh.ts', 'u1\nu2\nu3\n')
    const { anchor: unbornAnchor } = await unborn.draft('fresh.ts', null, 2, 'u2')
    await unborn.resolve('fresh.ts', null)
    expect(await repo.db.getAnchorById(unbornAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: null
    })
    const firstSha = unborn.commit({ 'fresh.ts': 'u0\nu1\nu2\nu3\n' }, 'root commit')
    const afterRoot = await unborn.resolve('fresh.ts', firstSha)
    expect(await repo.db.getAnchorById(unbornAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: firstSha,
      originCommitSubject: 'root commit',
      startLine: 3,
      endLine: 3
    })
    expect(afterRoot.anchored[0]?.resolution).toEqual(anchoredRange(3, 1, 3, 3))
  })

  it('promotes via HEAD reflog prevTip on branch switch and sibling fast-forward, while refusing dangling pre-amend / hard-reset commits', async () => {
    const repo = await createPromoterTestRepo(
      { 'src/feature.ts': 'l1\nl2\nl3\nl4\n' },
      { message: 'base' }
    )
    const baseMain = repo.headSha
    repo.git(['checkout', '-b', 'branch-b'])
    const b0 = repo.commit({ 'src/b.ts': 'b-only\n' }, 'branch-b commit')
    repo.git(['checkout', 'main'])
    repo.git(['checkout', '-b', 'branch-a'])
    const a0 = repo.commit({ 'src/a.ts': 'a-base\n' }, 'branch-a base')

    const draftFeature = (baseSha: string | null, lineText: string) => {
      repo.write('src/feature.ts', `l1\nl2\n${lineText}\nl3\nl4\n`)
      return repo.draft('src/feature.ts', baseSha, 3, lineText)
    }

    const { anchor } = await draftFeature(a0, 'const onBranchA = true')
    const a1 = repo.commit(
      { 'src/feature.ts': 'l1\nl2\nconst onBranchA = true\nl3\nl4\n' },
      'a1: commit feature'
    )
    repo.git(['checkout', 'branch-b'])

    const promoted: InlineChatAnchorPromotedEvent[] = []
    await repo.resolve('src/feature.ts', b0, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorPromoted: (event) => promoted.push(event)
      })
    })
    expect(await repo.db.getAnchorById(anchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: a1,
      originCommitSubject: 'a1: commit feature'
    })
    expect(promoted.map((e) => e.originCommitSha)).toEqual([a1])

    // Sibling branch from shared base main: commit on feat-c then switch to main and advance main.
    repo.git(['checkout', 'main'])
    repo.git(['checkout', '-b', 'feat-c'])
    const { anchor: siblingAnchor } = await draftFeature(baseMain, 'const onFeatC = 99')
    const featC1 = repo.commit(
      { 'src/feature.ts': 'l1\nl2\nconst onFeatC = 99\nl3\nl4\n' },
      'feat-c commit'
    )
    repo.git(['checkout', 'main'])
    const mainM1 = repo.commit({ 'src/other-main.ts': 'm1\n' }, 'main advances')
    await repo.resolve('src/feature.ts', mainM1)
    expect(await repo.db.getAnchorById(siblingAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: featC1,
      originCommitSubject: 'feat-c commit'
    })

    // P1-1a: Same-branch git commit --amend removing anchor MUST NOT promote to dangling pre-amend commit.
    const { anchor: sameAmendAnchor } = await draftFeature(mainM1, 'const amendedAway = 1')
    repo.commit({ 'src/feature.ts': 'l1\nl2\nconst amendedAway = 1\nl3\nl4\n' }, 'pre-amend')
    const mainAmended = repo.amend(
      'src/feature.ts',
      'l1\nl2\nconst replacement = 2\nl3\nl4\n',
      'amended without anchor'
    )
    await repo.resolve('src/feature.ts', mainAmended)
    expect(await repo.db.getAnchorById(sameAmendAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'orphaned',
      originCommitSha: null
    })

    // P1-1b: Branch-switch after git commit --amend scans ONLY prevTips[0] (stays active, never dangling).
    repo.git(['checkout', 'branch-a'])
    const a1Tip = repo.git(['rev-parse', 'HEAD'])
    const { anchor: switchAmendAnchor } = await draftFeature(a1Tip, 'const branchAmendDrop = 3')
    repo.commit({ 'src/feature.ts': 'l1\nl2\nconst branchAmendDrop = 3\nl3\nl4\n' }, 'pre-amend')
    repo.amend('src/feature.ts', 'l1\nl2\nconst branchAmendKept = 4\nl3\nl4\n', 'branch-a amended')
    repo.git(['checkout', 'branch-b'])
    await repo.resolve('src/feature.ts', b0)
    expect(await repo.db.getAnchorById(switchAmendAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: a1Tip,
      originCommitSha: null
    })

    // P1-1c: git reset --hard leaves dangling commit; branch-switch, unrelated commit, and later edit never promote to it.
    repo.git(['checkout', 'main'])
    const resetBase = repo.git(['rev-parse', 'HEAD'])
    const { anchor: hardResetAnchor } = await draftFeature(resetBase, 'const hardResetDrop = 5')
    repo.commit({ 'src/feature.ts': 'l1\nl2\nconst hardResetDrop = 5\nl3\nl4\n' }, 'to hard-reset')
    repo.git(['reset', '--hard', resetBase])
    repo.git(['checkout', 'branch-b'])
    await repo.resolve('src/feature.ts', b0)
    expect(await repo.db.getAnchorById(hardResetAnchor.id)).toMatchObject({
      uncommittedState: 'active',
      originCommitSha: null
    })
    repo.git(['checkout', 'main'])
    const afterResetUnrelated = repo.commit({ 'src/after-reset.ts': 'ok\n' }, 'unrelated')
    await repo.resolve('src/feature.ts', afterResetUnrelated)
    expect(await repo.db.getAnchorById(hardResetAnchor.id)).toMatchObject({
      uncommittedState: 'active',
      originCommitSha: null
    })
    const afterResetEdit = repo.commit(
      { 'src/feature.ts': 'l1\nl2\nconst afterResetReplaced = 6\nl3\nl4\n' },
      'touch feature after reset'
    )
    await repo.resolve('src/feature.ts', afterResetEdit)
    expect(await repo.db.getAnchorById(hardResetAnchor.id)).toMatchObject({
      uncommittedState: 'orphaned',
      originCommitSha: null
    })
  })

  it('tracks non-linear merge DAG side-branch renames to earliest commit A1 and follows low-similarity D+A chains', async () => {
    const baseDag =
      'const d1 = 1\nconst d2 = 2\nconst d3 = 3\nconst d4 = 4\nconst d5 = 5\nconst d6 = 6\n'
    const repo = await createPromoterTestRepo(
      { 'src/dag.ts': baseDag, 'src/tiny.ts': 'x\ny\n' },
      { message: 'dag base' }
    )
    const dagWithAnchor =
      'const d1 = 1\nconst d2 = 2\nconst fromBranchA1 = 77\nconst d3 = 3\nconst d4 = 4\nconst d5 = 5\nconst d6 = 6\n'
    repo.write('src/dag.ts', dagWithAnchor)
    const { anchor: dagAnchor } = await repo.draft(
      'src/dag.ts',
      repo.headSha,
      3,
      'const fromBranchA1 = 77'
    )

    // Side branch A1 commits the anchor in src/dag.ts; main branch B1 renames src/dag.ts -> src/dag-moved.ts; M1 merges A1 into B1.
    repo.git(['checkout', '-b', 'edit-side'])
    const a1 = repo.commit({ 'src/dag.ts': dagWithAnchor }, 'A1: introduce anchor in src/dag.ts')
    repo.git(['checkout', 'main'])
    repo.git(['mv', 'src/dag.ts', 'src/dag-moved.ts'])
    repo.git(['commit', '-m', 'B1: rename dag.ts -> dag-moved.ts'])
    repo.git(['merge', '--no-ff', 'edit-side', '-m', 'M1: merge edit-side'])
    const m1 = repo.git(['rev-parse', 'HEAD'])

    await repo.resolve('src/dag-moved.ts', m1)
    expect(await repo.db.getAnchorById(dagAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: a1,
      originCommitSubject: 'A1: introduce anchor in src/dag.ts',
      anchorFilePath: 'src/dag.ts',
      startLine: 3
    })

    // Low-similarity D + A rename in C1 followed by introducing anchor in C2 promotes cleanly to C2 at the new path.
    repo.write('src/tiny.ts', 'x\nconst lowSimTarget = 88\ny\n')
    const { anchor: lowSimAnchor } = await repo.draft(
      'src/tiny.ts',
      m1,
      2,
      'const lowSimTarget = 88'
    )
    repo.git(['rm', '-f', 'src/tiny.ts'])
    repo.commit({ 'src/tiny-renamed.ts': 'completely\ndifferent\ncontent\nplaceholder\n' }, 'c1')
    const c2LowSim = repo.commit(
      { 'src/tiny-renamed.ts': 'x\nconst lowSimTarget = 88\ny\n' },
      'c2: introduce anchor in tiny-renamed.ts'
    )
    await repo.resolve('src/tiny-renamed.ts', c2LowSim)
    expect(await repo.db.getAnchorById(lowSimAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: c2LowSim,
      anchorFilePath: 'src/tiny-renamed.ts',
      startLine: 2
    })
  })

  it('keeps anchor active (never falsely orphaned) when switching branches with no reflog hit or unchanged HEAD', async () => {
    const repo = await createPromoterTestRepo(
      { 'src/keep.ts': 'k1\nk2\nk3\n' },
      { message: 'init' }
    )
    repo.git(['checkout', '-b', 'branch-b'])
    const b0 = repo.commit({ 'src/b.ts': 'b\n' }, 'b0')
    repo.git(['checkout', 'main'])
    const a0 = repo.commit({ 'src/a.ts': 'a\n' }, 'a0')

    repo.write('src/keep.ts', 'k1\nk2-draft\nk3\n')
    const { anchor } = await repo.draft('src/keep.ts', a0, 2, 'k2-draft')
    repo.commit({ 'src/unrelated-a.ts': 'u\n' }, 'a1: unrelated')
    repo.git(['checkout', '--', 'src/keep.ts'])
    repo.git(['checkout', 'branch-b'])

    const mutations: InlineChatUncommittedMutationEvent[] = []
    const assertStaysActive = async (headSha: string) => {
      await repo.resolve('src/keep.ts', headSha, {
        promoter: createUncommittedInlineChatPromoter({
          onAnchorMutated: (event) => mutations.push(event)
        })
      })
      expect(await repo.db.getAnchorById(anchor.id)).toMatchObject({
        anchorKind: 'uncommitted',
        uncommittedState: 'active',
        baseCommitSha: a0
      })
    }
    await assertStaysActive(b0)
    repo.git(['reflog', 'expire', '--expire=now', '--all'])
    rmSync(join(repo.repoDir, '.git', 'logs'), { recursive: true, force: true })
    await assertStaysActive(b0)
    repo.git(['checkout', a0])
    await assertStaysActive(a0)
    expect(mutations).toEqual([])
  })

  it('advances base_commit_sha on partial commits (incl. >32 commits, staged git mv with untracked stub, and literal U+FFFD)', async () => {
    const repo = await createPromoterTestRepo(
      { 'src/partial.ts': 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n', 'src/counter.txt': '0\n' },
      { message: 'c0: base' }
    )
    const c0 = repo.headSha

    repo.write('src/partial.ts', 'hunk1A\nl1\nl2\nl3\nl4\nl5\nl6\nhunk2Anchor\nl7\nl8\n')
    const { anchor } = await repo.draft('src/partial.ts', c0, 8, 'hunk2Anchor')
    const initialDedupKey = anchor.dedupKey

    const c1 = repo.commit(
      { 'src/partial.ts': 'hunk1A\nhunk1B\nhunk1C\nl1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n' },
      'c1: commit hunk 1 only'
    )
    const withHunk2 = 'hunk1A\nhunk1B\nhunk1C\nl1\nl2\nl3\nl4\nl5\nl6\nhunk2Anchor\nl7\nl8\n'
    repo.write('src/partial.ts', withHunk2)

    const events: InlineChatUncommittedMutationEvent[] = []
    const afterPartial = await repo.resolve('src/partial.ts', c1, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorMutated: (event) => events.push(event)
      })
    })
    const advanced = await repo.db.getAnchorById(anchor.id)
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
    expect(events[0]).toMatchObject({
      kind: 'base-advanced',
      previousBaseCommitSha: c0,
      newBaseCommitSha: c1
    })
    expect(afterPartial.anchored[0]?.resolution).toEqual(anchoredRange(10, 1, 10, 12))

    // Advance > 32 unrelated commits (bounded scan): anchor still on disk advances cleanly without orphaning.
    let latestSha = c1
    for (let step = 1; step <= 34; step += 1) {
      latestSha = repo.commit({ 'src/counter.txt': `${step}\n` }, `tick ${step}`)
    }
    await repo.resolve('src/partial.ts', latestSha)
    expect(await repo.db.getAnchorById(anchor.id)).toMatchObject({
      uncommittedState: 'active',
      baseCommitSha: latestSha,
      startLine: 10
    })

    const cFinal = repo.commit({ 'src/partial.ts': withHunk2 }, 'cFinal: commit hunk 2')
    await repo.resolve('src/partial.ts', cFinal)
    expect(await repo.db.getAnchorById(anchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: cFinal,
      startLine: 10
    })

    // P2-2: Staged `git mv` with a brand-new untracked stub at the old path still follows the staged rename.
    const cWithIndexedBase = repo.commit({ 'src/indexed.ts': 'i1\ni2-base\ni3\n' }, 'indexed base')
    repo.write('src/indexed.ts', 'i1\ni2-staged\ni3\n')
    repo.git(['add', 'src/indexed.ts'])
    const { anchor: stagedMoveAnchor } = await repo.draft(
      'src/indexed.ts',
      cWithIndexedBase,
      2,
      'i2-staged',
      { source: 'index' }
    )
    repo.git(['mv', 'src/indexed.ts', 'src/indexed-moved.ts'])
    repo.write('src/indexed.ts', '// untracked re-export stub\n')
    repo.write('src/unrelated-only.ts', 'u1\n')
    repo.git(['add', 'src/unrelated-only.ts'])
    repo.git(['commit', '--only', 'src/unrelated-only.ts', '-m', 'partial other file'])
    const cPartialMove = repo.git(['rev-parse', 'HEAD'])
    await repo.resolve('src/indexed-moved.ts', cPartialMove, { viewKind: 'index' })
    expect(await repo.db.getAnchorById(stagedMoveAnchor.id)).toMatchObject({
      uncommittedState: 'active',
      baseCommitSha: cPartialMove,
      anchorFilePath: 'src/indexed-moved.ts'
    })

    // Nit-1: Literal U+FFFD commit blob does not promote to `commit` (consistent with T1.6a), advances base instead.
    repo.write('src/lossy.ts', 'l1\nkeep-lossy\nl3\uFFFD\n')
    const { anchor: lossyAnchor } = await repo.draft('src/lossy.ts', cPartialMove, 2, 'keep-lossy')
    const cLossy = repo.commit({ 'src/lossy.ts': 'l1\nkeep-lossy\nl3\uFFFD\n' }, 'literal U+FFFD')
    await repo.resolve('src/lossy.ts', cLossy)
    expect(await repo.db.getAnchorById(lossyAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: cLossy,
      originCommitSha: null
    })
  })

  it('rejects stale snapshots during concurrent resolves, newer base advances, and manual reanchors (P1-3)', async () => {
    const repo = await createPromoterTestRepo(
      { 'src/race.ts': 'r1\nr2\nr3\nr4\n', 'src/other.ts': 'o0\n' },
      { message: 'c0' }
    )
    repo.write('src/race.ts', 'r1\nr2-draft\nr3\nr4\n')
    const { anchor } = await repo.draft('src/race.ts', repo.headSha, 2, 'r2-draft')
    const staleC0Snapshot = (await repo.db.getAnchorById(anchor.id))!
    const c1 = repo.commit({ 'src/other.ts': 'o1\n' }, 'c1')

    const events: InlineChatUncommittedMutationEvent[] = []
    const promoter = createUncommittedInlineChatPromoter({
      onAnchorMutated: (event) => events.push(event)
    })
    await Promise.all([
      repo.resolve('src/race.ts', c1, { promoter }),
      repo.resolve('src/race.ts', c1, { promoter })
    ])
    expect(events.filter((e) => e.kind === 'base-advanced')).toHaveLength(1)
    expect((await repo.db.getAnchorById(anchor.id))?.baseCommitSha).toBe(c1)

    const c2 = repo.commit({ 'src/other.ts': 'o2\n' }, 'c2')
    await repo.resolve('src/race.ts', c2)
    expect((await repo.db.getAnchorById(anchor.id))?.baseCommitSha).toBe(c2)

    const staleEvents: InlineChatUncommittedMutationEvent[] = []
    const identity = await repo.identity('src/race.ts')
    const runStalePromoter = (headSha: string, snapshot: typeof staleC0Snapshot) =>
      createUncommittedInlineChatPromoter({
        onAnchorMutated: (event) => staleEvents.push(event)
      })({
        db: repo.db,
        repoIdentity: identity,
        currentWorktreeKey: 'wt2:main',
        headSha,
        activeUncommittedAnchors: [snapshot],
        gitOptions: {}
      })

    await runStalePromoter(c1, staleC0Snapshot)
    expect((await repo.db.getAnchorById(anchor.id))?.baseCommitSha).toBe(c2)
    expect(staleEvents).toEqual([])

    const preReanchorSnapshot = (await repo.db.getAnchorById(anchor.id))!
    const c3 = repo.commit({ 'src/other.ts': 'o3\n' }, 'c3')
    repo.write('src/race.ts', 'r1\nr2\nr3-reanchored\nr4\n')
    await repo.reanchor(anchor.id, 'src/race.ts', c2, 3, 'r3-reanchored')
    await runStalePromoter(c3, preReanchorSnapshot)
    expect(await repo.db.getAnchorById(anchor.id)).toMatchObject({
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
    const repo = await createPromoterTestRepo(
      { 'src/discard.ts': 'd1\nd2\nd3\n', 'src/blocks.ts': repeatedBase },
      { message: 'c0' }
    )
    repo.write('src/discard.ts', 'd1\nd2-ephemeral\nd3\n')
    const { anchor: discardedAnchor } = await repo.draft(
      'src/discard.ts',
      repo.headSha,
      2,
      'd2-ephemeral'
    )
    repo.write(
      'src/blocks.ts',
      'if (alpha) {\n  return value\n}\ns1\ns2\nif (beta) {\n  return value\n}\ns1\ns2\n'
    )
    const { anchor: betaAnchor } = await repo.draft(
      'src/blocks.ts',
      repo.headSha,
      7,
      'return value',
      { startCol: 3 }
    )

    const c1 = repo.commit(
      {
        'src/discard.ts': 'd1\nd2-replaced\nd3\n',
        'src/blocks.ts':
          'if (alpha) {\n  return value\n}\ns1\ns2\nif (beta) {\n  return replaced\n}\ns1\ns2\n'
      },
      'c1: discard and edit beta'
    )
    const mutations: InlineChatUncommittedMutationEvent[] = []
    await repo.resolve('src/discard.ts', c1, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorMutated: (event) => mutations.push(event)
      })
    })
    expect((await repo.db.getAnchorById(discardedAnchor.id))?.uncommittedState).toBe('orphaned')
    expect((await repo.db.getAnchorById(betaAnchor.id))?.uncommittedState).toBe('orphaned')
    expect(mutations.map((m) => m.kind)).toEqual(['orphaned', 'orphaned'])

    // Re-add identical lines and commit C2 -> orphaned anchor MUST NEVER zombie-promote.
    const c2 = repo.commit({ 'src/discard.ts': 'd1\nd2-ephemeral\nd3\n' }, 'c2: reintroduce')
    const afterReadd = await repo.resolve('src/discard.ts', c2)
    expect(afterReadd.anchored).toHaveLength(0)
    expect(afterReadd.unanchored[0]).toMatchObject({
      anchorId: discardedAnchor.id,
      resolution: { kind: 'unanchored', reason: 'uncommitted-modified' }
    })
    await promoteUncommittedInlineChatAnchors({
      db: repo.db,
      repoIdentity: await repo.identity('src/discard.ts'),
      currentWorktreeKey: 'wt2:main',
      headSha: c2,
      activeUncommittedAnchors: [(await repo.db.getAnchorById(discardedAnchor.id))!],
      gitOptions: {}
    })
    expect(await repo.db.getAnchorById(discardedAnchor.id)).toMatchObject({
      uncommittedState: 'orphaned',
      originCommitSha: null
    })

    // Binary/NUL commit guard: committing NUL-bearing bytes never matches or throws.
    repo.write('src/bin-guard.ts', 'x1\ntarget\nx3\n')
    const { anchor: binAnchor } = await repo.draft('src/bin-guard.ts', c2, 2, 'target')
    const c3 = repo.commit(
      { 'src/bin-guard.ts': Buffer.from('x1\ntarget\0binary\nx3\n', 'utf8') },
      'c3: binary nul'
    )
    await repo.resolve('src/bin-guard.ts', c3)
    expect(await repo.db.getAnchorById(binAnchor.id)).toMatchObject({
      uncommittedState: 'orphaned',
      originCommitSha: null
    })
  })

  it('atomically merges threads, parent_thread_id, history, and remotes when promotion collides with an existing commit anchor', async () => {
    const repo = await createPromoterTestRepo({ 'src/merge.ts': 'm1\nm2\nm3\n' }, { message: 'c0' })
    repo.git(['remote', 'add', 'origin', 'https://github.com/org/merge-repo.git'])

    repo.write('src/merge.ts', 'm1-edited\nconst shared = 7\nm2\nm3\n')
    const { anchor: initialUncommitted, thread: rootThread } = await repo.draft(
      'src/merge.ts',
      repo.headSha,
      1,
      'm1-edited'
    )
    repo.write('src/merge.ts', 'm1\nconst shared = 7\nm2\nm3\n')
    const uncommittedAnchor = await repo.reanchor(
      initialUncommitted.id,
      'src/merge.ts',
      repo.headSha,
      2,
      'const shared = 7',
      1_700_000_500
    )
    const { thread: childForkThread } = await repo.db.createThreadOnAnchor(
      uncommittedAnchor.id,
      makeThreadInput('wt2:main', { parentThreadId: rootThread.id, forkKind: 'native-fork' }),
      ['git-remote:github.com/fork/extra-remote']
    )

    const c1 = repo.commit({ 'src/merge.ts': 'm1\nconst shared = 7\nm2\nm3\n' }, 'c1: shared line')
    const identity = await repo.identity('src/merge.ts')
    const existingCommitClassified = await classifyInlineChatAnchorForCreate({
      repoIdentity: identity,
      filePath: 'src/merge.ts',
      viewTarget: { kind: 'commit', commitSha: c1 },
      range: r(2, 1, 2, 17),
      selectedRawText: 'const shared = 7'
    })
    const { anchor: existingCommitAnchor, thread: existingThread } =
      await repo.db.createAnchorAndThread(existingCommitClassified, makeThreadInput('wt2:other'))

    const promotedEvents: InlineChatAnchorPromotedEvent[] = []
    const resolved = await repo.resolve('src/merge.ts', c1, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorPromoted: (event) => promotedEvents.push(event)
      })
    })
    expect(await repo.db.getAnchorById(uncommittedAnchor.id)).toBeNull()
    const mergedAnchor = await repo.db.getAnchorById(existingCommitAnchor.id)
    expect(mergedAnchor).toMatchObject({
      id: existingCommitAnchor.id,
      anchorKind: 'commit',
      originCommitSha: c1
    })
    const mergedThreads = await repo.db.listThreadsForAnchor(existingCommitAnchor.id)
    expect(mergedThreads.map((t) => t.id).sort()).toEqual(
      [existingThread.id, rootThread.id, childForkThread.id].sort()
    )
    expect(mergedThreads.find((t) => t.id === childForkThread.id)?.parentThreadId).toBe(
      rootThread.id
    )
    expect(await repo.db.getAnchorRemotes(existingCommitAnchor.id)).toEqual([
      'git-remote:github.com/fork/extra-remote',
      'git-remote:github.com/org/merge-repo'
    ])
    expect(promotedEvents[0]).toMatchObject({
      kind: 'promoted',
      sourceAnchorId: uncommittedAnchor.id,
      originCommitSha: c1,
      result: { anchor: { id: existingCommitAnchor.id }, mergedFromAnchorId: uncommittedAnchor.id }
    })
    expect(mergedAnchor?.reanchoredHistory).toHaveLength(1)
    expect(resolved.anchored[0]?.threads).toHaveLength(3)

    await repo.db.close()
    await expect(
      promoteUncommittedInlineChatAnchors({
        db: repo.db,
        repoIdentity: identity,
        currentWorktreeKey: 'wt2:main',
        headSha: c1,
        activeUncommittedAnchors: [uncommittedAnchor],
        gitOptions: {}
      })
    ).resolves.toBeUndefined()
  })

  it('preserves anchors across git stash, MERGE_HEAD, and degraded Git reads while caching dormant keep-active lookups', async () => {
    const repo = await createPromoterTestRepo(
      { 'src/stashed.ts': 's1\ns2\ns3\n', 'src/other.ts': 'o0\n' },
      { message: 'c0' }
    )

    // P1a: git stash + unrelated commit keeps anchor active (never orphaned), then stash pop + commit promotes cleanly.
    repo.write('src/stashed.ts', 's1\nconst stashedDraft = 1\ns2\ns3\n')
    const { anchor: stashedAnchor } = await repo.draft(
      'src/stashed.ts',
      repo.headSha,
      2,
      'const stashedDraft = 1'
    )
    repo.git(['stash', 'push', '-m', 'wip'])
    const c1 = repo.commit({ 'src/other.ts': 'o1\n' }, 'unrelated while stashed')
    await repo.resolve('src/stashed.ts', c1)
    expect(await repo.db.getAnchorById(stashedAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: repo.headSha
    })
    repo.git(['stash', 'pop'])
    const c2 = repo.commit(
      { 'src/stashed.ts': 's1\nconst stashedDraft = 1\ns2\ns3\n' },
      'commit popped stash'
    )
    await repo.resolve('src/stashed.ts', c2)
    expect(await repo.db.getAnchorById(stashedAnchor.id)).toMatchObject({
      anchorKind: 'commit',
      originCommitSha: c2,
      startLine: 2
    })

    // P1b: In-progress MERGE_HEAD prevents orphaning even when the file was modified in a commit; clearing it allows orphan.
    repo.write('src/stashed.ts', 's1\nconst midMerge = 2\ns2\ns3\n')
    const { anchor: mergeAnchor } = await repo.draft('src/stashed.ts', c2, 2, 'const midMerge = 2')
    const c3 = repo.commit({ 'src/stashed.ts': 's1\nconst otherEdit = 3\ns2\ns3\n' }, 'c3')
    const mergeHeadPath = join(repo.repoDir, '.git', 'MERGE_HEAD')
    writeFileSync(mergeHeadPath, `${c2}\n`)
    await repo.resolve('src/stashed.ts', c3)
    expect((await repo.db.getAnchorById(mergeAnchor.id))?.uncommittedState).toBe('active')
    rmSync(mergeHeadPath)

    // P2-1: Degraded Git log maxBuffer overflow fails closed (keep-active) instead of orphaning.
    const identity = await repo.identity('src/stashed.ts')
    await promoteUncommittedInlineChatAnchors({
      db: repo.db,
      repoIdentity: identity,
      currentWorktreeKey: 'wt2:main',
      headSha: c3,
      activeUncommittedAnchors: [(await repo.db.getAnchorById(mergeAnchor.id))!],
      gitOptions: {
        gitExec: (args, opts) =>
          args.includes('log')
            ? Promise.reject(
                Object.assign(new Error('stdout maxBuffer length exceeded'), {
                  code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                })
              )
            : gitExecFileAsync(args, opts)
      }
    })
    expect((await repo.db.getAnchorById(mergeAnchor.id))?.uncommittedState).toBe('active')
    await repo.resolve('src/stashed.ts', c3)
    expect((await repo.db.getAnchorById(mergeAnchor.id))?.uncommittedState).toBe('orphaned')

    // P2-2: Dormant branch-switch keep-active outcome is cached and invalidated cleanly.
    repo.git(['checkout', '-b', 'cache-side'])
    const sideBase = repo.commit({ 'src/side.ts': 'side\n' }, 'side base')
    repo.write('src/stashed.ts', 's1\nconst dormantCached = 9\ns2\ns3\n')
    await repo.draft('src/stashed.ts', sideBase, 2, 'const dormantCached = 9')
    repo.git(['checkout', '--', 'src/stashed.ts'])
    repo.git(['checkout', 'main'])
    const gitCalls: string[][] = []
    const runCountingResolve = () =>
      resolveInlineChatAnchorsForFile({
        db: repo.db,
        workspaceRoot: repo.repoDir,
        filePath: 'src/stashed.ts',
        viewTarget: { kind: 'working-tree', headSha: c3 },
        currentWorktreeKey: 'wt2:main',
        repoIdentity: identity,
        gitOptions: {
          useCache: true,
          gitExec: (args, opts) => {
            gitCalls.push(args)
            return gitExecFileAsync(args, opts)
          }
        },
        hooks: { promoteUncommitted: promoteUncommittedInlineChatAnchors }
      })
    await runCountingResolve()
    expect(gitCalls.some((args) => args[0] === 'merge-base')).toBe(true)
    gitCalls.length = 0
    await runCountingResolve()
    expect(gitCalls.filter((args) => args[0] === 'merge-base')).toHaveLength(0)
    expect(gitCalls.filter((args) => args[0] === 'reflog')).toHaveLength(1)
    invalidateInlineChatAnchorResolverCaches([repo.repoDir])
    gitCalls.length = 0
    await runCountingResolve()
    expect(gitCalls.some((args) => args[0] === 'merge-base')).toBe(true)
  })
})

it('Stage 1 R13 P1-3: unrelated background tab writes preserve malformed background_sessions on disk and retain live and reopened unreadable holds', async () => {
  const chatA = '11111111-1111-4111-8111-111111111111'
  const chatC = '33333333-3333-4333-8333-333333333333'
  const bgRaw = `["${chatA}","bad\\u0000id"]`
  const env = openRawJournalDomainStore(
    [
      [chatA, encodeCleanupHoldRecord(chatA, 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo', 'Ubuntu')],
      [chatC, encodeCleanupHoldRecord(chatC, 'repo::C:/Repo/Other', null)]
    ],
    'orca-r13-p1-3-'
  )
  try {
    env.db.prepare('INSERT INTO agent_session_tabs VALUES (?,?,0)').run('tab-c', chatC)
    env.db.exec(
      "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
    )
    env.db
      .prepare("INSERT INTO agent_session_store_meta VALUES ('background_sessions',?)")
      .run(bgRaw)
    expect(tabTableHasUnreadableEntries(loadAgentSessionStoreTabs(env.db)?.clone() ?? null)).toBe(
      true
    )
    const liveStore = env.openStore()
    await liveStore.setSessionTabVisibility(chatC, false, undefined, { background: true })
    const diskBg = env.db
      .prepare("SELECT value FROM agent_session_store_meta WHERE key = 'background_sessions'")
      .get()?.value
    expect([
      diskBg,
      agentSessionTabIndexMayHold(env.db, chatA),
      liveStore.isSessionExplicitlyClosed(chatA)
    ]).toEqual([bgRaw, true, false])
    await assertAllCleanupViewsUnverified(liveStore)
    const reopened = env.openStore()
    expect(reopened.isSessionExplicitlyClosed(chatA)).toBe(false)
    await assertAllCleanupViewsUnverified(reopened)
  } finally {
    env.close()
  }
})

it('Stage 1 R14 P2-2: malformed background_sessions_backfilled meta keys match loadAgentSessionStoreTabsWithStatus', async () => {
  const m = "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),"
  for (const [vals, bad] of R14_BACKFILL_CASES) {
    await withR14TabStore(
      `${m}${vals}`,
      async ({ db, store, chats: { a } }) => {
        const u = loadAgentSessionStoreTabsWithStatus(db).hasUnreadableEntries
        expect([agentSessionTabIndexMayHold(db, a), u, store.isSessionExplicitlyClosed(a)]).toEqual(
          [bad, bad, !bad]
        )
        if (bad) {
          await assertAllCleanupViewsUnverified(store)
        }
      },
      false
    )
  }
})
