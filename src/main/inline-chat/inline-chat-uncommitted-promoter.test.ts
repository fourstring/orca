import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  classifyInlineChatAnchorForCreate,
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile,
  type InlineChatPromoteUncommittedHook
} from './inline-chat-anchor-resolver'
import {
  computeInlineChatDedupKey,
  openInlineChatDatabase,
  type InlineChatDatabase
} from './inline-chat-database'
import {
  invalidateInlineChatRepoIdentityCache,
  resolveInlineChatRepoIdentity,
  type InlineChatGitRepoIdentity
} from './inline-chat-repo-identity'
import {
  createUncommittedInlineChatPromoter,
  promoteUncommittedInlineChatAnchors,
  type InlineChatAnchorPromotedEvent,
  type InlineChatUncommittedMutationEvent
} from './inline-chat-uncommitted-promoter'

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

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function makeDb(): InlineChatDatabase {
  const db = openInlineChatDatabase(':memory:')
  openDatabases.push(db)
  return db
}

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

function runGit(args: string[], cwd: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANGUAGE: 'en' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return execFileSync('git', [...GIT_CONFIG_ARGS, ...args], {
    cwd,
    encoding: 'utf8',
    env
  }).trim()
}

function writeRepoFile(repoDir: string, relPath: string, content: string | Buffer): void {
  const absPath = join(repoDir, ...relPath.split('/'))
  mkdirSync(join(absPath, '..'), { recursive: true })
  writeFileSync(absPath, content)
}

function commitFiles(repoDir: string, files: Record<string, string | Buffer>, msg: string): string {
  for (const [relPath, content] of Object.entries(files)) {
    writeRepoFile(repoDir, relPath, content)
  }
  runGit(['add', '--', ...Object.keys(files)], repoDir)
  runGit(['commit', '-m', msg], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

function initRepo(
  files?: Record<string, string>,
  message = 'initial commit'
): { repoDir: string; headSha: string | null } {
  const repoDir = makeTempDir('orca-ic-promoter-')
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
  return { repoDir, headSha: files ? commitFiles(repoDir, files, message) : null }
}

async function resolveGitIdentity(
  repoDir: string,
  filePath: string
): Promise<InlineChatGitRepoIdentity> {
  const identity = await resolveInlineChatRepoIdentity(repoDir, filePath)
  if (identity.kind !== 'git') {
    throw new Error(`Expected git identity, got ${identity.kind}`)
  }
  return identity
}

const r = (startLine: number, startCol: number, endLine: number, endCol: number) => ({
  startLine,
  startCol,
  endLine,
  endCol
})

let sessionCounter = 0

function makeThreadInput(
  worktreeKey = 'wt2:main',
  extra?: { parentThreadId?: string | null; forkKind?: 'root' | 'native-fork' }
) {
  sessionCounter += 1
  return {
    sessionId: `promoter-session-${sessionCounter}`,
    forkKind: extra?.forkKind ?? ('root' as const),
    parentThreadId: extra?.parentThreadId ?? null,
    originWorkspaceId: 'ws-1',
    originWorktreeIdentityKey: worktreeKey,
    title: `Thread ${sessionCounter}`
  }
}

async function createUncommittedAnchor(params: {
  db: InlineChatDatabase
  repoDir: string
  filePath: string
  headSha: string | null
  range: ReturnType<typeof r>
  selectedRawText: string
  worktreeKey?: string
  source?: 'working-tree' | 'index'
  mdBlockStartLine?: number | null
  mdBlockEndLine?: number | null
}) {
  const identity = await resolveGitIdentity(params.repoDir, params.filePath)
  const worktreeKey = params.worktreeKey ?? 'wt2:main'
  const classified = await classifyInlineChatAnchorForCreate({
    repoIdentity: identity,
    filePath: params.filePath,
    viewTarget: { kind: params.source ?? 'working-tree', headSha: params.headSha },
    range: params.range,
    selectedRawText: params.selectedRawText,
    ownerWorktreeKey: worktreeKey,
    mdBlockStartLine: params.mdBlockStartLine ?? null,
    mdBlockEndLine: params.mdBlockEndLine ?? null
  })
  expect(classified.anchorKind).toBe('uncommitted')
  return params.db.createAnchorAndThread(classified, makeThreadInput(worktreeKey))
}

function resolveWithPromoter(
  db: InlineChatDatabase,
  repoDir: string,
  filePath: string,
  headSha: string | null,
  options: {
    worktreeKey?: string
    viewKind?: 'working-tree' | 'index'
    promoter?: InlineChatPromoteUncommittedHook
  } = {}
) {
  return resolveInlineChatAnchorsForFile({
    db,
    workspaceRoot: repoDir,
    filePath,
    viewTarget: { kind: options.viewKind ?? 'working-tree', headSha },
    currentWorktreeKey: options.worktreeKey ?? 'wt2:main',
    hooks: { promoteUncommitted: options.promoter ?? promoteUncommittedInlineChatAnchors }
  })
}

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

    // C1 touches unrelated file, C2 commits src/app.ts renamed -> src/renamed.ts with shift (high-similarity R), C3 shifts again.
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
    expect(resolved.anchored).toHaveLength(1)
    expect(resolved.anchored[0]).toMatchObject({
      anchorId: anchor.id,
      anchorKind: 'commit',
      originCommitSha: c2,
      isFromHistoricalCommit: true,
      resolution: {
        kind: 'anchored',
        currentStartLine: 6,
        currentStartCol: 7,
        currentEndLine: 6,
        currentEndCol: 17
      }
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
    expect(afterRoot.anchored[0]?.resolution).toEqual({
      kind: 'anchored',
      currentStartLine: 3,
      currentStartCol: 1,
      currentEndLine: 3,
      currentEndCol: 3
    })
  })

  it('promotes via HEAD reflog prevTip after switching branches, including sibling branch fast-forward', async () => {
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
    writeRepoFile(repoDir, 'src/feature.ts', 'l1\nl2\nconst onBranchA = true\nl3\nl4\n')
    const { anchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/feature.ts',
      headSha: a0,
      range: r(3, 1, 3, 23),
      selectedRawText: 'const onBranchA = true'
    })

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
      originCommitSubject: 'a1: commit feature',
      startLine: 3,
      endLine: 3
    })
    expect(promoted.map((e) => e.originCommitSha)).toEqual([a1])

    // Sibling branch from shared base main: commit on feat-c then switch to main and advance main.
    runGit(['checkout', 'main'], repoDir)
    runGit(['checkout', '-b', 'feat-c'], repoDir)
    writeRepoFile(repoDir, 'src/feature.ts', 'l1\nl2\nconst onFeatC = 99\nl3\nl4\n')
    const { anchor: siblingAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/feature.ts',
      headSha: baseMain,
      range: r(3, 1, 3, 19),
      selectedRawText: 'const onFeatC = 99'
    })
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
  })

  it('keeps anchor active (never falsely orphaned) when switching branches with no reflog promotion hit', async () => {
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

    // Case 1: Unrelated commit on branch A (anchor NOT committed), then switch to branch B with reflog intact.
    commitFiles(repoDir, { 'src/unrelated-a.ts': 'u\n' }, 'a1: unrelated')
    runGit(['checkout', '--', 'src/keep.ts'], repoDir)
    runGit(['checkout', 'branch-b'], repoDir)

    const mutations: InlineChatUncommittedMutationEvent[] = []
    await resolveWithPromoter(db, repoDir, 'src/keep.ts', b0, {
      promoter: createUncommittedInlineChatPromoter({
        onAnchorMutated: (event) => mutations.push(event)
      })
    })
    expect(db.getAnchorById(anchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: a0
    })
    expect(mutations).toEqual([])

    // Case 2: Reflog completely expired & deleted -> still stays active, never orphaned.
    runGit(['reflog', 'expire', '--expire=now', '--all'], repoDir)
    rmSync(join(repoDir, '.git', 'logs'), { recursive: true, force: true })
    await resolveWithPromoter(db, repoDir, 'src/keep.ts', b0)
    expect(db.getAnchorById(anchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: a0
    })

    // Case 3: HEAD unchanged (baseCommitSha === headSha) -> no-op even if disk temporarily changed.
    runGit(['checkout', a0], repoDir)
    await resolveWithPromoter(db, repoDir, 'src/keep.ts', a0)
    expect(db.getAnchorById(anchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'active',
      baseCommitSha: a0
    })
  })

  it('advances base_commit_sha with shifted coordinates and recomputed dedup_key on partial commits (incl. >32 commits)', async () => {
    const { repoDir, headSha: c0 } = initRepo(
      { 'src/partial.ts': 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n', 'src/counter.txt': '0\n' },
      'c0: base'
    )
    const db = makeDb()

    // Edit both top (hunk 1) and bottom (hunk 2); anchor lives in hunk 2.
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

    // Partially commit hunk 1 (expanded by 2 more lines so hunk 2 shifts from line 8 -> line 10), keeping hunk 2 on disk.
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
    expect(afterPartial.anchored[0]?.resolution).toEqual({
      kind: 'anchored',
      currentStartLine: 10,
      currentStartCol: 1,
      currentEndLine: 10,
      currentEndCol: 12
    })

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
      startLine: 10,
      endLine: 10
    })

    // Finally committing hunk 2 promotes it cleanly to the new commit.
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
      startLine: 10,
      endLine: 10
    })

    // Index-sourced anchor with staged `git mv` survives an unrelated partial commit and advances its path/base.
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
  })

  it('marks discarded changes orphaned (never zombie-promoting later) and refuses cross-block teleportation or binary matches', async () => {
    const repeatedBase =
      'if (alpha) {\n  return value\n}\ns1\ns2\nif (beta) {\n  return oldValue\n}\ns1\ns2\n'
    const { repoDir, headSha: c0 } = initRepo(
      { 'src/discard.ts': 'd1\nd2\nd3\n', 'src/blocks.ts': repeatedBase, 'src/misc.ts': 'm0\n' },
      'c0'
    )
    const db = makeDb()

    // 1) Discarded change -> orphaned -> re-introducing & committing identical lines MUST NOT zombie-promote.
    writeRepoFile(repoDir, 'src/discard.ts', 'd1\nd2-ephemeral\nd3\n')
    const { anchor: discardedAnchor } = await createUncommittedAnchor({
      db,
      repoDir,
      filePath: 'src/discard.ts',
      headSha: c0,
      range: r(2, 1, 2, 13),
      selectedRawText: 'd2-ephemeral'
    })

    // 2) Repeated-line anchor in beta; editing beta away while alpha keeps `return value` MUST NOT teleport onto alpha.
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

    // Discard src/discard.ts, edit beta away in src/blocks.ts, and advance HEAD on same branch.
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
    expect(db.getAnchorById(discardedAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'orphaned'
    })
    expect(db.getAnchorById(betaAnchor.id)).toMatchObject({
      anchorKind: 'uncommitted',
      uncommittedState: 'orphaned'
    })
    expect(mutations.map((m) => m.kind)).toEqual(['orphaned', 'orphaned'])

    // Re-add identical lines and commit C2 -> orphaned anchor MUST NEVER zombie-promote (via resolver OR direct call).
    const c2 = commitFiles(
      repoDir,
      { 'src/discard.ts': 'd1\nd2-ephemeral\nd3\n' },
      'c2: reintroduce identical lines'
    )
    const afterReadd = await resolveWithPromoter(db, repoDir, 'src/discard.ts', c2)
    expect(afterReadd.anchored).toHaveLength(0)
    expect(afterReadd.unanchored[0]).toMatchObject({
      anchorId: discardedAnchor.id,
      anchorKind: 'uncommitted',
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
      anchorKind: 'uncommitted',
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
    // Reanchor onto line 2 so reanchoredHistory has a real audit entry that must survive merge.
    writeRepoFile(repoDir, 'src/merge.ts', 'm1\nconst shared = 7\nm2\nm3\n')
    const line2Classified = await classifyInlineChatAnchorForCreate({
      repoIdentity: await resolveGitIdentity(repoDir, 'src/merge.ts'),
      filePath: 'src/merge.ts',
      viewTarget: { kind: 'working-tree', headSha: c0 },
      range: r(2, 1, 2, 17),
      selectedRawText: 'const shared = 7',
      ownerWorktreeKey: 'wt2:main'
    })
    const uncommittedAnchor = db.reanchorAnchor({
      anchorId: initialUncommitted.id,
      remoteKeys: line2Classified.remoteKeys,
      anchorKind: 'uncommitted',
      uncommittedSource: 'working-tree',
      baseCommitSha: c0,
      ownerWorktreeKey: 'wt2:main',
      anchorFilePath: 'src/merge.ts',
      startLine: 2,
      startCol: 1,
      endLine: 2,
      endCol: 17,
      selectedRawText: 'const shared = 7',
      selectedLinesSha256: line2Classified.selectedLinesSha256,
      contextBefore: line2Classified.contextBefore,
      contextAfter: line2Classified.contextAfter,
      updatedAt: 1_700_000_500
    })!.anchor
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

    // Pre-create an existing commit anchor at the exact target coordinate (C1, src/merge.ts, line 2).
    const identity = await resolveGitIdentity(repoDir, 'src/merge.ts')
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

    // Empty shell deleted; existing commit anchor owns all 3 threads with parent_thread_id & remotes preserved.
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
    expect(resolved.anchored).toHaveLength(1)
    expect(resolved.anchored[0]?.threads).toHaveLength(3)

    // Closed DB guard returns cleanly without throwing.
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
