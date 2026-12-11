import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { GitCommandTimeoutError } from '../../shared/git/commands/git-command-timeout'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { invalidateGitStatusReads } from '../git/source-control/git-read-cache-invalidation'
import {
  classifyInlineChatAnchorForCreate,
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-resolver'
import { openInlineChatDatabase, type InlineChatDatabase } from './inline-chat-database'
import { hasGitRenameLimitWarning, parseGitLogNameStatusZ } from './inline-chat-git-rename-parsing'
import {
  createInlineChatGitRenameTracker,
  discoverInlineChatRenamedPaths,
  invalidateInlineChatRenameTrackerCaches
} from './inline-chat-git-rename-tracker'
import {
  invalidateInlineChatRepoIdentityCache,
  resolveInlineChatRepoIdentity,
  type InlineChatGitRepoIdentity
} from './inline-chat-repo-identity'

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

function runGit(args: string[], cwd: string, input?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANGUAGE: 'en' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return execFileSync('git', [...GIT_CONFIG_ARGS, ...args], {
    cwd,
    encoding: 'utf8',
    env,
    ...(input !== undefined ? { input } : {})
  }).trim()
}

function writeRepoFile(repoDir: string, relPath: string, content: string): void {
  const absPath = join(repoDir, ...relPath.split('/'))
  mkdirSync(join(absPath, '..'), { recursive: true })
  writeFileSync(absPath, content, 'utf8')
}

function commitFiles(repoDir: string, files: Record<string, string>, msg: string): string {
  for (const [relPath, content] of Object.entries(files)) {
    writeRepoFile(repoDir, relPath, content)
  }
  runGit(['add', '--', ...Object.keys(files)], repoDir)
  runGit(['commit', '-m', msg], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

function mvCommit(repoDir: string, from: string, to: string, msg: string): string {
  runGit(['mv', '--', from, to], repoDir)
  runGit(['commit', '-m', msg], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

function mergeNoFf(repoDir: string, branch: string, msg: string): string {
  runGit(['merge', '--no-ff', branch, '-m', msg], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

function initRepo(
  files: Record<string, string>,
  message = 'initial commit'
): { repoDir: string; headSha: string } {
  const repoDir = makeTempDir('orca-ic-rename-')
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
  return { repoDir, headSha: commitFiles(repoDir, files, message) }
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

let sessionCounter = 0

function makeThreadInput(worktreeKey = 'wt2:primary') {
  sessionCounter += 1
  return {
    sessionId: `rename-session-${sessionCounter}`,
    forkKind: 'root' as const,
    originWorkspaceId: 'ws-1',
    originWorktreeIdentityKey: worktreeKey,
    title: `Thread ${sessionCounter}`
  }
}

async function createCommitAnchor(
  db: InlineChatDatabase,
  identity: InlineChatGitRepoIdentity,
  filePath: string,
  commitSha: string,
  line: number,
  selectedRawText: string
): Promise<string> {
  const classified = await classifyInlineChatAnchorForCreate({
    repoIdentity: identity,
    filePath,
    viewTarget: { kind: 'commit', commitSha },
    range: {
      startLine: line,
      startCol: 1,
      endLine: line,
      endCol: selectedRawText.length + 1
    },
    selectedRawText
  })
  return db.createAnchorAndThread(classified, makeThreadInput()).anchor.id
}

function resolveWithRenames(
  db: InlineChatDatabase,
  workspaceRoot: string,
  filePath: string,
  commitSha: string,
  extra?: Partial<Parameters<typeof resolveInlineChatAnchorsForFile>[0]>
) {
  return resolveInlineChatAnchorsForFile({
    db,
    workspaceRoot,
    filePath,
    viewTarget: { kind: 'commit', commitSha },
    hooks: { discoverRenamedPaths: discoverInlineChatRenamedPaths },
    ...extra
  })
}

async function resolveCapturingKnownPaths(
  db: InlineChatDatabase,
  workspaceRoot: string,
  filePath: string,
  commitSha: string
) {
  let knownPaths: ReadonlySet<string> = new Set()
  const result = await resolveWithRenames(db, workspaceRoot, filePath, commitSha, {
    hooks: {
      discoverRenamedPaths: async (ctx) => {
        const discovered = await discoverInlineChatRenamedPaths(ctx)
        knownPaths = discovered.knownPaths
        return discovered
      }
    }
  })
  return { result, knownPaths }
}

type ResolvedFile = Awaited<ReturnType<typeof resolveWithRenames>>

const anchoredIds = (result: ResolvedFile): string[] =>
  result.anchored.map((a) => a.anchorId).sort()

function expectOnlyAnchored(result: ResolvedFile, expectedIds: readonly string[]): void {
  expect(result.unanchored).toHaveLength(0)
  expect(anchoredIds(result)).toEqual([...expectedIds].sort())
}

function expectNoAnchors(result: ResolvedFile, checkHidden = false): void {
  expect(result.anchored).toHaveLength(0)
  expect(result.unanchored).toHaveLength(0)
  if (checkHidden) {
    expect(result.hasHiddenNonAncestorUnanchored).toBe(false)
  }
}

const anchoredLine = (line: number, textLen: number) => ({
  kind: 'anchored' as const,
  currentStartLine: line,
  currentStartCol: 1,
  currentEndLine: line,
  currentEndCol: textLen + 1
})

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close()
  }
  invalidateInlineChatRepoIdentityCache()
  invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
  invalidateInlineChatRenameTrackerCaches(null, { clearImmutable: true })
})

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
})

describeWithGit('Pass 1 multi-hop rename discovery & special filenames', () => {
  it('resolves multi-hop renames across spaces, leading dashes, colons, UTF-8, and diff.renames=false', async () => {
    const { repoDir, headSha: c1 } = initRepo(
      { 'a.ts': 'alpha\ntarget-anchor\ngamma\ndelta\n' },
      'c1: add a.ts'
    )
    runGit(['config', 'diff.renames', 'false'], repoDir)
    const identity = await resolveGitIdentity(repoDir, 'a.ts')
    const db = makeDb()
    const anchorId = await createCommitAnchor(db, identity, 'a.ts', c1, 2, 'target-anchor')

    mkdirSync(join(repoDir, 'dir with space'), { recursive: true })
    mvCommit(repoDir, 'a.ts', 'dir with space/sub b.ts', 'c2: rename to spaced path')
    commitFiles(
      repoDir,
      { 'dir with space/sub b.ts': 'h1\nh2\nalpha\ntarget-anchor\ngamma\ndelta\n' },
      'c3: shift +2'
    )
    mvCommit(
      repoDir,
      'dir with space/sub b.ts',
      'dir with space/-c 日本語.ts',
      'c4: rename to dash + utf8'
    )
    const c5 = commitFiles(
      repoDir,
      { 'dir with space/-c 日本語.ts': 'h0\nh1\nh2\nalpha\ntarget-anchor\ngamma\ndelta\n' },
      'c5: shift +1'
    )

    const resolved = await resolveWithRenames(db, repoDir, 'dir with space/-c 日本語.ts', c5)
    expect(resolved.renameLookupTimedOut).toBe(false)
    expect(resolved.renameLimitExceeded).toBe(false)
    expect(resolved.unanchored).toHaveLength(0)
    expect(resolved.anchored).toHaveLength(1)
    expect(resolved.anchored[0]).toMatchObject({
      anchorId,
      isFromHistoricalCommit: true,
      originCommitSubject: 'c1: add a.ts',
      resolution: anchoredLine(5, 'target-anchor'.length)
    })

    // Colon + leading-dash rename directly in Git object store (validates --literal-pathspecs on Windows NTFS too).
    const makeTreeCommit = (fileName: string, content: string, parent?: string) => {
      const blob = runGit(['hash-object', '-w', '--stdin'], repoDir, content)
      const subTree = runGit(['mktree', '-z'], repoDir, `100644 blob ${blob}\t${fileName}\0`)
      const rootTree = runGit(['mktree'], repoDir, `040000 tree ${subTree}\tdir\n`)
      return runGit(
        ['commit-tree', rootTree, ...(parent ? ['-p', parent] : []), '-m', `commit ${fileName}`],
        repoDir
      )
    }
    const colonC1 = makeTreeCommit(':old-name.ts', 'l1\ncolon-anchor\nl3\nl4\n')
    const colonC2 = makeTreeCommit('-new:name.ts', 'top\nl1\ncolon-anchor\nl3\nl4\n', colonC1)
    const colonAnchorId = await createCommitAnchor(
      db,
      identity,
      'dir/:old-name.ts',
      colonC1,
      2,
      'colon-anchor'
    )
    const colonResolved = await resolveWithRenames(db, repoDir, 'dir/-new:name.ts', colonC2)
    expect(colonResolved.anchored).toHaveLength(1)
    expect(colonResolved.anchored[0]).toMatchObject({
      anchorId: colonAnchorId,
      resolution: anchoredLine(3, 'colon-anchor'.length)
    })

    const sha = 'a'.repeat(40)
    const rawZ = `COMMIT:${sha}\0\nR095\0-old "q"\t:x.ts\0new 'u' 日本語.ts\0`
    expect(parseGitLogNameStatusZ(rawZ)).toEqual([
      {
        commitSha: sha,
        parentShas: [],
        changes: [
          {
            kind: 'rename',
            statusCode: 'R095',
            oldPath: '-old "q"\t:x.ts',
            newPath: "new 'u' 日本語.ts"
          }
        ]
      }
    ])
  })
})

describeWithGit('Pass 2 non-first-parent merge rename fallback', () => {
  it('discovers multi-hop side-branch merge renames via Pass 2b and deep (>20 commits) merges via Pass 2a', async () => {
    const { repoDir } = initRepo({ 'keep.ts': 'k1\n' }, 'init')
    const identity = await resolveGitIdentity(repoDir, 'keep.ts')
    const db = makeDb()
    const anchor = (file: string, sha: string, line: number, text: string) =>
      createCommitAnchor(db, identity, file, sha, line, text)

    // Branch 1: cumulative diff f1->m2 drops below 50% AND --follow --first-parent sees only `A merged.ts`.
    runGit(['checkout', '-b', 'feature-multihop'], repoDir)
    const block = (head: string, tail: string) =>
      `${[
        ...[1, 2, 3, 4].map((n) => `l${n}-${head}`),
        'l5-s',
        'keep-anchor-line',
        'l7-s',
        ...[8, 9, 10, 11].map((n) => `l${n}-${tail}`),
        'l12-s'
      ].join('\n')}\n`
    const f1 = commitFiles(repoDir, { 'old.ts': block('alpha', 'alpha') }, 'f1: add old.ts')
    const hopAnchorId = await anchor('old.ts', f1, 6, 'keep-anchor-line')

    runGit(['mv', 'old.ts', 'mid.ts'], repoDir)
    commitFiles(repoDir, { 'mid.ts': block('beta-changed', 'alpha') }, 'f2: mv old->mid + edit 33%')
    runGit(['mv', 'mid.ts', 'merged.ts'], repoDir)
    commitFiles(
      repoDir,
      { 'merged.ts': `top-inserted-line\n${block('beta-changed', 'gamma-changed')}` },
      'f3: mv mid->merged + edit 33%'
    )

    runGit(['checkout', 'main'], repoDir)
    commitFiles(repoDir, { 'keep.ts': 'k1\nk2\n' }, 'm1: advance main')
    const m2 = mergeNoFf(repoDir, 'feature-multihop', 'm2: merge feature-multihop')

    const mergedResolved = await resolveWithRenames(db, repoDir, 'merged.ts', m2)
    expect(mergedResolved.anchored).toHaveLength(1)
    expect(mergedResolved.anchored[0]).toMatchObject({
      anchorId: hopAnchorId,
      resolution: anchoredLine(7, 'keep-anchor-line'.length)
    })

    // Branch 2: >pass2MaxCommitCount commits after rename exercises runPass2CommitPairRenames and gitconfig isolation.
    runGit(['checkout', '-b', 'feature-deep'], repoDir)
    const d1 = commitFiles(repoDir, { 'deep-old.ts': 'd1\nd2\ndeep-anchor\nd4\nd5\n' }, 'd1: add')
    const deepAnchorId = await anchor('deep-old.ts', d1, 3, 'deep-anchor')
    runGit(['mv', 'deep-old.ts', 'deep-merged.ts'], repoDir)
    commitFiles(repoDir, { 'deep-merged.ts': 'pad\nd1\nd2\ndeep-anchor\nd4\nd5\n' }, 'd2: mv')
    for (let i = 0; i < 3; i += 1) {
      commitFiles(repoDir, { 'deep-side.ts': `side-${i}\n` }, `deep-side-${i}`)
    }
    runGit(['checkout', 'main'], repoDir)
    commitFiles(repoDir, { 'keep.ts': 'k1\nk2\nk3\n' }, 'm3: main commit')
    let deepHead = mergeNoFf(repoDir, 'feature-deep', 'm4: merge feature-deep')
    for (let i = 0; i < 4; i += 1) {
      deepHead = commitFiles(repoDir, { 'keep.ts': `k-${i}\n` }, `filler-${i}`)
    }

    const invokedCommands: string[][] = []
    const boundedTracker = createInlineChatGitRenameTracker({ pass2MaxCommitCount: 2 })
    try {
      const deepResolved = await resolveWithRenames(db, repoDir, 'deep-merged.ts', deepHead, {
        hooks: { discoverRenamedPaths: boundedTracker.discoverRenamedPaths },
        gitOptions: {
          useCache: false,
          gitExec: (args, options) => {
            invokedCommands.push(args)
            return gitExecFileAsync(args, options)
          }
        }
      })
      expect(deepResolved.anchored).toHaveLength(1)
      expect(deepResolved.anchored[0]).toMatchObject({
        anchorId: deepAnchorId,
        resolution: anchoredLine(4, 'deep-anchor'.length)
      })
      expect(
        invokedCommands.some((a) => a.includes('rev-list') && a.includes('--max-count=2'))
      ).toBe(true)
      expect(invokedCommands.some((a) => a.includes('log') && a.includes('--diff-filter=R'))).toBe(
        false
      )
      expect(
        invokedCommands.some(
          (a) =>
            a.includes('diff') &&
            a.includes('--diff-filter=R') &&
            a.includes(d1) &&
            a.includes(deepHead)
        )
      ).toBe(true)
      for (const args of invokedCommands) {
        if (args.includes('log')) {
          expect(args).toEqual(
            expect.arrayContaining(['--no-ext-diff', '--no-textconv', '--no-show-signature'])
          )
        }
        if (args.includes('diff-tree')) {
          expect(args).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv']))
        }
      }
    } finally {
      boundedTracker.dispose()
    }
  })

  it('preserves pre-merge anchors on routine 3-way merges (P0-1) and branch anchors after feature mv + --no-ff merge (P0-2)', async () => {
    const { repoDir } = initRepo({ 'other.ts': 'o0\n' }, 'c0: root')
    const identity = await resolveGitIdentity(repoDir, 'other.ts')
    const db = makeDb()
    const anchor = (file: string, sha: string, line: number, text: string) =>
      createCommitAnchor(db, identity, file, sha, line, text)

    const c1 = commitFiles(repoDir, { 'a.ts': 'l1\nl2\nmid-anchor\nl4\nl5\n' }, 'c1: add a.ts')
    const c1AnchorId = await anchor('a.ts', c1, 3, 'mid-anchor')
    runGit(['checkout', '-b', 'branch-3way'], repoDir)
    const b1 = commitFiles(repoDir, { 'a.ts': 'l1-branch\nl2\nmid-anchor\nl4\nl5\n' }, 'b1')
    const b1AnchorId = await anchor('a.ts', b1, 1, 'l1-branch')
    runGit(['checkout', 'main'], repoDir)
    const m1 = commitFiles(repoDir, { 'a.ts': 'l1\nl2\nmid-anchor\nl4\nl5-main\n' }, 'm1')
    const m1AnchorId = await anchor('a.ts', m1, 5, 'l5-main')
    const m2 = mergeNoFf(repoDir, 'branch-3way', 'm2: routine 3-way merge')

    expectOnlyAnchored(await resolveWithRenames(db, repoDir, 'a.ts', m2), [
      c1AnchorId,
      b1AnchorId,
      m1AnchorId
    ])

    // P0-2: feature branch does git mv a.ts -> b.ts, creates anchor on b.ts, then --no-ff merges into main.
    runGit(['checkout', '-b', 'feat-mv-b'], repoDir)
    mvCommit(repoDir, 'a.ts', 'b.ts', 'f1: mv a->b')
    const f2 = commitFiles(
      repoDir,
      { 'b.ts': 'l1-branch\nl2\nmid-anchor\nl4\nl5-main\nbranch-b-anchor\n' },
      'f2: edit b'
    )
    const f2AnchorId = await anchor('b.ts', f2, 6, 'branch-b-anchor')
    runGit(['checkout', 'main'], repoDir)
    commitFiles(repoDir, { 'other.ts': 'o1\n' }, 'm3: advance main')
    const m4 = mergeNoFf(repoDir, 'feat-mv-b', 'm4: merge feat-mv-b')

    expectOnlyAnchored(await resolveWithRenames(db, repoDir, 'b.ts', m4), [
      c1AnchorId,
      b1AnchorId,
      m1AnchorId,
      f2AnchorId
    ])
  })
})

describeWithGit('Recreated-filename deduplication & reverse leakage protection', () => {
  it('keeps git-mv anchor on b.ts, excludes it from recreated a.ts, keeps post-recreation anchors, and blocks reverse leakage onto b.ts', async () => {
    const { repoDir, headSha: c1 } = initRepo(
      { 'a.ts': 'old1\nold-anchor\nold3\nold4\n', 'other.ts': 'o1\n' },
      'c1: create a.ts'
    )
    const identity = await resolveGitIdentity(repoDir, 'a.ts')
    const db = makeDb()
    const anchor = (file: string, sha: string, line: number, text: string) =>
      createCommitAnchor(db, identity, file, sha, line, text)
    const oldAnchorId = await anchor('a.ts', c1, 2, 'old-anchor')

    mvCommit(repoDir, 'a.ts', 'b.ts', 'c2: git mv a.ts b.ts')
    const c3 = commitFiles(repoDir, { 'a.ts': 'brand-new-1\nnew-anchor-c3\nbrand-new-3\n' }, 'c3')
    const newC3AnchorId = await anchor('a.ts', c3, 2, 'new-anchor-c3')
    const c4 = commitFiles(
      repoDir,
      {
        'a.ts': 'top\nbrand-new-1\nnew-anchor-c3\nbrand-new-3\nnew-anchor-c4\n',
        'b.ts': 'btop\nold1\nold-anchor\nold3\nold4\n'
      },
      'c4: edit both'
    )
    const newC4AnchorId = await anchor('a.ts', c4, 5, 'new-anchor-c4')

    const bResolved = await resolveWithRenames(db, repoDir, 'b.ts', c4)
    expectOnlyAnchored(bResolved, [oldAnchorId])
    expect(bResolved.anchored[0]?.resolution).toEqual(anchoredLine(3, 'old-anchor'.length))

    const aResolved = await resolveWithRenames(db, repoDir, 'a.ts', c4)
    expectOnlyAnchored(aResolved, [newC3AnchorId, newC4AnchorId])
    expect(aResolved.anchored.find((a) => a.anchorId === newC3AnchorId)?.resolution).toEqual(
      anchoredLine(3, 'new-anchor-c3'.length)
    )
  })

  it('handles identical-content C100 recreate, git rm+revert/rewrite (P1-1), round-trip a->b->a, PR branch mv+recreate (P1-3), and squash-merge tracking (P1-4, P2-1)', async () => {
    const { repoDir } = initRepo({ 'base.ts': 'base\n' }, 'root')
    const identity = await resolveGitIdentity(repoDir, 'base.ts')
    const db = makeDb()
    const anchor = (file: string, sha: string, line: number, text: string) =>
      createCommitAnchor(db, identity, file, sha, line, text)

    // 1. Identical-content recreation after git mv (C100 z.ts -> y.ts).
    const y1 = commitFiles(repoDir, { 'y.ts': 'id1\nid-anchor\nid3\nid4\n' }, 'y1')
    const oldYAnchorId = await anchor('y.ts', y1, 2, 'id-anchor')
    mvCommit(repoDir, 'y.ts', 'z.ts', 'y2: mv y->z')
    const y3 = commitFiles(repoDir, { 'y.ts': 'id1\nid-anchor\nid3\nid4\n' }, 'y3: identical y')
    expectOnlyAnchored(await resolveWithRenames(db, repoDir, 'z.ts', y3), [oldYAnchorId])
    expectNoAnchors(await resolveWithRenames(db, repoDir, 'y.ts', y3))

    // 2. P1-1: git rm + git revert stays anchored; git rm + rewrite stays visible in unanchored.
    const rev1 = commitFiles(repoDir, { 'rev.ts': 'r1\nrev-anchor\nr3\n' }, 'rev1')
    const revAnchorId = await anchor('rev.ts', rev1, 2, 'rev-anchor')
    runGit(['rm', 'rev.ts'], repoDir)
    runGit(['commit', '-m', 'rev2: delete rev'], repoDir)
    runGit(['revert', '--no-edit', runGit(['rev-parse', 'HEAD'], repoDir)], repoDir)
    const rev3 = runGit(['rev-parse', 'HEAD'], repoDir)
    expect(anchoredIds(await resolveWithRenames(db, repoDir, 'rev.ts', rev3))).toEqual([
      revAnchorId
    ])

    const d1 = commitFiles(repoDir, { 'd.ts': 'd-old-1\nd-old-anchor\nd-old-3\n' }, 'd1')
    const oldDAnchorId = await anchor('d.ts', d1, 2, 'd-old-anchor')
    runGit(['checkout', '-b', 'sibling-d'], repoDir)
    const dSibling = commitFiles(repoDir, { 'd.ts': 'd-old-1\nd-sibling-anchor\nd-old-3\n' }, 'ds')
    const siblingDAnchorId = await anchor('d.ts', dSibling, 2, 'd-sibling-anchor')
    runGit(['checkout', 'main'], repoDir)
    runGit(['rm', 'd.ts'], repoDir)
    runGit(['commit', '-m', 'd2: delete d'], repoDir)
    const d3 = commitFiles(repoDir, { 'd.ts': 'd-fresh-1\nd-fresh-2\n' }, 'd3: rewrite d')

    const dDefault = await resolveWithRenames(db, repoDir, 'd.ts', d3)
    expect(dDefault.anchored).toHaveLength(0)
    expect(dDefault.unanchored.map((a) => a.anchorId)).toEqual([oldDAnchorId])
    expect(dDefault.hasHiddenNonAncestorUnanchored).toBe(true)
    const dWithSibling = await resolveWithRenames(db, repoDir, 'd.ts', d3, {
      includeNonAncestorUnanchored: true
    })
    expect(dWithSibling.unanchored.map((a) => a.anchorId).sort()).toEqual(
      [oldDAnchorId, siblingDAnchorId].sort()
    )

    // 3. Round-trip rename `rt.ts -> tmp.ts -> rt.ts`: original anchor stays anchored.
    const rt1 = commitFiles(repoDir, { 'rt.ts': 'r1\nrt-anchor\nr3\nr4\n' }, 'rt1')
    const rtAnchorId = await anchor('rt.ts', rt1, 2, 'rt-anchor')
    mvCommit(repoDir, 'rt.ts', 'tmp.ts', 'rt2')
    runGit(['mv', 'tmp.ts', 'rt.ts'], repoDir)
    const rt3 = commitFiles(repoDir, { 'rt.ts': 'pad\nr1\nrt-anchor\nr3\nr4\n' }, 'rt3: mv back')
    const rtResolved = await resolveWithRenames(db, repoDir, 'rt.ts', rt3)
    expect(anchoredIds(rtResolved)).toEqual([rtAnchorId])
    expect(rtResolved.anchored[0]?.resolution).toEqual(anchoredLine(3, 'rt-anchor'.length))

    // 4. P1-3: PR branch does git mv pr-a.ts -> pr-b.ts AND recreates pr-a.ts, merged via --no-ff.
    const prBase = commitFiles(repoDir, { 'pr-a.ts': 'p1\npr-old-anchor\np3\np4\n' }, 'pr0')
    const prOldAnchorId = await anchor('pr-a.ts', prBase, 2, 'pr-old-anchor')
    runGit(['checkout', '-b', 'pr-mv-recreate'], repoDir)
    mvCommit(repoDir, 'pr-a.ts', 'pr-b.ts', 'pr1')
    const prNewCommit = commitFiles(repoDir, { 'pr-a.ts': 'n1\npr-new-anchor\nn3\n' }, 'pr2')
    const prNewAnchorId = await anchor('pr-a.ts', prNewCommit, 2, 'pr-new-anchor')
    runGit(['checkout', 'main'], repoDir)
    commitFiles(repoDir, { 'base.ts': 'base2\n' }, 'main advance')
    const prMerged = mergeNoFf(repoDir, 'pr-mv-recreate', 'merge pr-mv-recreate')

    expectOnlyAnchored(await resolveWithRenames(db, repoDir, 'pr-b.ts', prMerged), [prOldAnchorId])
    expectOnlyAnchored(await resolveWithRenames(db, repoDir, 'pr-a.ts', prMerged), [prNewAnchorId])

    // 5. P1-4 & P2-1: squash-merged anchor with non-ancestor origin + main tracking (pre-mv, post-mv, and post-recreate rename).
    runGit(['checkout', '-b', 'feat-squash'], repoDir)
    const featSq = commitFiles(repoDir, { 'sq.ts': 's1\nsq-anchor\ns3\ns4\n' }, 'feat-sq')
    const sqAnchorId = await anchor('sq.ts', featSq, 2, 'sq-anchor')
    runGit(['checkout', 'main'], repoDir)
    const mainSq = commitFiles(repoDir, { 'sq.ts': 's1\nsq-anchor\ns3\ns4\n' }, 'squash-merge')
    const upsertMainTrack = (commitSha: string, filePath: string) =>
      db.upsertTrunkTracking(
        {
          anchorId: sqAnchorId,
          repoCommonDirKey: identity.repoCommonDirKey,
          branchRef: 'refs/heads/main',
          trackingCommitSha: commitSha,
          trackingFilePath: filePath,
          trackingStartLine: 2,
          trackingEndLine: 2
        },
        {
          headAncestorShas: new Set(),
          branchReachableShas: new Set(),
          evaluatedTrackingShas: new Map()
        }
      )
    upsertMainTrack(mainSq, 'sq.ts')
    const mainSqMoved = mvCommit(repoDir, 'sq.ts', 'sq-moved.ts', 'sq2: mv sq->sq-moved')
    const mainSqRecreated = commitFiles(repoDir, { 'sq.ts': 'fresh1\nfresh2\n' }, 'sq3: recreate')

    // Case A: tracking row at pre-mv (mainSq, sq.ts).
    expectOnlyAnchored(await resolveWithRenames(db, repoDir, 'sq-moved.ts', mainSqRecreated), [
      sqAnchorId
    ])
    expectNoAnchors(await resolveWithRenames(db, repoDir, 'sq.ts', mainSqRecreated), true)

    // Case B: tracking row at post-mv (mainSqMoved, sq-moved.ts).
    upsertMainTrack(mainSqMoved, 'sq-moved.ts')
    expectNoAnchors(await resolveWithRenames(db, repoDir, 'sq.ts', mainSqRecreated), true)

    // Case C (P2-1): recreated sq.ts is subsequently renamed sq.ts -> sq-recreated-renamed.ts.
    const newSqAnchorId = await anchor('sq.ts', mainSqRecreated, 2, 'fresh2')
    const mainSqRenamed = mvCommit(repoDir, 'sq.ts', 'sq-recreated-renamed.ts', 'sq4: rename new')
    const sqRenamed = await resolveWithRenames(
      db,
      repoDir,
      'sq-recreated-renamed.ts',
      mainSqRenamed
    )
    expectOnlyAnchored(sqRenamed, [newSqAnchorId])
    expect(sqRenamed.hasHiddenNonAncestorUnanchored).toBe(false)
    expectOnlyAnchored(await resolveWithRenames(db, repoDir, 'sq-moved.ts', mainSqRenamed), [
      sqAnchorId
    ])
  })

  it('excludes concurrent main anchor on --no-ff PR mv+recreate (P1-1), isolates log.follow=true (P1-2), and separates multi-parent merge renames (P2-2)', async () => {
    const db = makeDb()
    const makeAnchor = (id: InlineChatGitRepoIdentity) => (f: string, sha: string, text: string) =>
      createCommitAnchor(db, id, f, sha, 2, text)

    // 1. P1-1: C1 -> M1 (anchor on a) + PR F1 (mv a->b) + F2 (recreate a) + M2 (merge --no-ff).
    const { repoDir: concDir } = initRepo(
      { 'conc-a.ts': 'ca1\nconc-main-anchor\nca3\nca4\n', 'base.ts': 'b0\n' },
      'c1: add conc-a'
    )
    const concAnchor = makeAnchor(await resolveGitIdentity(concDir, 'conc-a.ts'))
    runGit(['checkout', '-b', 'pr-conc-mv'], concDir)
    mvCommit(concDir, 'conc-a.ts', 'conc-b.ts', 'f1: mv conc-a->conc-b')
    const concF2 = commitFiles(concDir, { 'conc-a.ts': 'fresh1\nconc-pr-anchor\nfresh3\n' }, 'f2')
    const concPrId = await concAnchor('conc-a.ts', concF2, 'conc-pr-anchor')
    runGit(['checkout', 'main'], concDir)
    const concM1 = commitFiles(concDir, { 'base.ts': 'b1\n' }, 'm1: advance main')
    const concMainId = await concAnchor('conc-a.ts', concM1, 'conc-main-anchor')
    const concM2 = mergeNoFf(concDir, 'pr-conc-mv', 'm2: merge pr-conc-mv')

    const concB = await resolveWithRenames(db, concDir, 'conc-b.ts', concM2)
    expectOnlyAnchored(concB, [concMainId])
    expect(concB.anchored[0]?.resolution).toEqual(anchoredLine(2, 'conc-main-anchor'.length))
    expectOnlyAnchored(await resolveWithRenames(db, concDir, 'conc-a.ts', concM2), [concPrId])

    // 2. P1-2: git config log.follow true MUST NOT break mv a->b + mv c->a or C100 recreate dedup.
    const { repoDir: followDir } = initRepo({ 'root.ts': 'r0\n' }, 'root')
    runGit(['config', 'log.follow', 'true'], followDir)
    const followAnchor = makeAnchor(await resolveGitIdentity(followDir, 'root.ts'))
    const fa1 = commitFiles(
      followDir,
      {
        'a.ts': 'alpha-1\nold-a-anchor\nalpha-3\nalpha-4\n',
        'c.ts': 'charlie-1\nold-c-anchor\ncharlie-3\ncharlie-4\n'
      },
      'fa1'
    )
    const oldAId = await followAnchor('a.ts', fa1, 'old-a-anchor')
    const oldCId = await followAnchor('c.ts', fa1, 'old-c-anchor')
    mvCommit(followDir, 'a.ts', 'b.ts', 'fa2: mv a->b')
    const fa3 = mvCommit(followDir, 'c.ts', 'a.ts', 'fa3: mv c->a')
    expectOnlyAnchored(await resolveWithRenames(db, followDir, 'b.ts', fa3), [oldAId])
    expectOnlyAnchored(await resolveWithRenames(db, followDir, 'a.ts', fa3), [oldCId])

    const fy1 = commitFiles(followDir, { 'y.ts': 'id1\nfollow-c100-anchor\nid3\nid4\n' }, 'fy1')
    const oldFollowYId = await followAnchor('y.ts', fy1, 'follow-c100-anchor')
    mvCommit(followDir, 'y.ts', 'z.ts', 'fy2: mv y->z')
    const fy3 = commitFiles(followDir, { 'y.ts': 'id1\nfollow-c100-anchor\nid3\nid4\n' }, 'fy3')
    expectOnlyAnchored(await resolveWithRenames(db, followDir, 'z.ts', fy3), [oldFollowYId])
    expectNoAnchors(await resolveWithRenames(db, followDir, 'y.ts', fy3))

    // 3. P2-2: multi-parent merge edges stay per-parent so parent-1 R a->b never leaks into parent-2 F2 (mv c->a).
    const { repoDir: mergeDir, headSha: mergeC1 } = initRepo(
      {
        'a.ts': 'alpha-1\nmerge-a-anchor\nalpha-3\nalpha-4\nalpha-5\n',
        'c.ts': 'charlie-1\nmerge-c-anchor\ncharlie-3\ncharlie-4\ncharlie-5\n',
        'keep.ts': 'k0\n'
      },
      'c1: add a and c'
    )
    const mergeAnchor = makeAnchor(await resolveGitIdentity(mergeDir, 'a.ts'))
    const mergeAId = await mergeAnchor('a.ts', mergeC1, 'merge-a-anchor')
    const mergeCId = await mergeAnchor('c.ts', mergeC1, 'merge-c-anchor')

    // Subcase A: F1 (mv a->b) + F2 (mv c->a) + F3 (mv a->d) so M1->M2 has R a->b on parent 1 and empty on parent 2.
    runGit(['checkout', '-b', 'pr-swap-chain'], mergeDir)
    mvCommit(mergeDir, 'a.ts', 'b.ts', 'f1: mv a->b')
    mvCommit(mergeDir, 'c.ts', 'a.ts', 'f2: mv c->a')
    mvCommit(mergeDir, 'a.ts', 'd.ts', 'f3: mv a->d')
    runGit(['checkout', 'main'], mergeDir)
    commitFiles(mergeDir, { 'keep.ts': 'k1\n' }, 'm1: advance main')
    const mergeM2 = mergeNoFf(mergeDir, 'pr-swap-chain', 'm2: merge pr-swap-chain')

    const swapChain = await resolveCapturingKnownPaths(db, mergeDir, 'b.ts', mergeM2)
    expect(swapChain.knownPaths.has('a.ts')).toBe(true)
    expect(swapChain.knownPaths.has('c.ts')).toBe(false)
    expectOnlyAnchored(swapChain.result, [mergeAId])
    expectOnlyAnchored(await resolveWithRenames(db, mergeDir, 'd.ts', mergeM2), [mergeCId])

    // Subcase B: direct 2-commit --no-ff PR doing F1 (mv p-a->p-b) + F2 (mv p-c->p-a).
    const pairBase = commitFiles(
      mergeDir,
      { 'p-a.ts': 'pa1\npair-a-anchor\npa3\npa4\n', 'p-c.ts': 'pc1\npair-c-anchor\npc3\npc4\n' },
      'p0'
    )
    const pairAId = await mergeAnchor('p-a.ts', pairBase, 'pair-a-anchor')
    const pairCId = await mergeAnchor('p-c.ts', pairBase, 'pair-c-anchor')
    runGit(['checkout', '-b', 'pr-swap-pair'], mergeDir)
    mvCommit(mergeDir, 'p-a.ts', 'p-b.ts', 'pf1: mv p-a->p-b')
    mvCommit(mergeDir, 'p-c.ts', 'p-a.ts', 'pf2: mv p-c->p-a')
    runGit(['checkout', 'main'], mergeDir)
    commitFiles(mergeDir, { 'keep.ts': 'k2\n' }, 'pm1: advance main')
    const pairM2 = mergeNoFf(mergeDir, 'pr-swap-pair', 'pm2: merge pr-swap-pair')

    const swapPair = await resolveCapturingKnownPaths(db, mergeDir, 'p-b.ts', pairM2)
    expect(swapPair.knownPaths.has('p-a.ts')).toBe(true)
    expect(swapPair.knownPaths.has('p-c.ts')).toBe(false)
    expectOnlyAnchored(swapPair.result, [pairAId])
    expectOnlyAnchored(await resolveWithRenames(db, mergeDir, 'p-a.ts', pairM2), [pairCId])
  })
})

describeWithGit('Timeout fail-open, rename-limit detection, and cache invalidation', () => {
  it('fails open on Pass 1 timeout/AbortError without caching, propagates caller aborts, detects real renameLimit stderr, and invalidates caches', async () => {
    const { repoDir, headSha: c1 } = initRepo(
      {
        'src.ts': 's1\nsrc-anchor\ns3\ns4\ns5\ns6\ns7\ns8\ns9\ns10\n',
        'f1.ts': 'alpha\n1\n2\n3\n4\n5\n6\n7\n8\n9\n',
        'f2.ts': 'beta\n1\n2\n3\n4\n5\n6\n7\n8\n9\n'
      },
      'c1: init'
    )
    const identity = await resolveGitIdentity(repoDir, 'src.ts')
    const db = makeDb()
    const oldSrcAnchorId = await createCommitAnchor(db, identity, 'src.ts', c1, 2, 'src-anchor')
    const f1AnchorId = await createCommitAnchor(db, identity, 'f1.ts', c1, 1, 'alpha')

    runGit(['mv', 'src.ts', 'dst.ts'], repoDir)
    const c2 = commitFiles(
      repoDir,
      { 'dst.ts': 's1\nsrc-anchor\ns3\ns4\ns5\ns6\ns7\ns8\ns9\ns10\ndst-anchor\n' },
      'c2: mv src->dst'
    )
    const dstAnchorId = await createCommitAnchor(db, identity, 'dst.ts', c2, 11, 'dst-anchor')

    const resolveDst = (gitOptions: InlineChatGitCommandOptions) =>
      resolveWithRenames(db, repoDir, 'dst.ts', c2, { gitOptions })
    const interceptGit = (
      match: (args: string[]) => boolean,
      onMatch: () => Promise<never> | void
    ) => ({
      useCache: true,
      gitExec: (args: string[], options: Parameters<typeof gitExecFileAsync>[1]) => {
        if (match(args)) {
          const maybeRejected = onMatch()
          if (maybeRejected) {
            return maybeRejected
          }
        }
        return gitExecFileAsync(args, options)
      }
    })

    // 1. Timeout fail-open: Pass 1 throws GitCommandTimeoutError/AbortError without caching, retry populates cache.
    const timedOutResult = await resolveDst(
      interceptGit(
        (args) => args.includes('--follow'),
        () => Promise.reject(new GitCommandTimeoutError(3000))
      )
    )
    expect(timedOutResult.renameLookupTimedOut).toBe(true)
    expect(anchoredIds(timedOutResult)).toEqual([dstAnchorId])

    const internalAbortError = Object.assign(new Error('budget exceeded'), { name: 'AbortError' })
    const abortedPass1 = await resolveDst(
      interceptGit(
        (args) => args.includes('--follow'),
        () => Promise.reject(internalAbortError)
      )
    )
    expect(abortedPass1.renameLookupTimedOut).toBe(true)
    expect(anchoredIds(abortedPass1)).toEqual([dstAnchorId])

    const healthyResult = await resolveDst({ useCache: true })
    expect(healthyResult.renameLookupTimedOut).toBe(false)
    expect(anchoredIds(healthyResult)).toEqual([oldSrcAnchorId, dstAnchorId].sort())

    const cachedResult = await resolveDst(
      interceptGit(
        (args) => args.includes('--follow'),
        () => Promise.reject(new Error('Expected Pass 1 cache hit'))
      )
    )
    expect(anchoredIds(cachedResult)).toEqual([oldSrcAnchorId, dstAnchorId].sort())

    invalidateGitStatusReads([repoDir])
    let followCallsAfterInvalidation = 0
    await resolveDst(
      interceptGit(
        (args) => args.includes('--follow'),
        () => {
          followCallsAfterInvalidation += 1
        }
      )
    )
    expect(followCallsAfterInvalidation).toBe(1)

    // Caller-aborted signal AND superseded canStart() === false MUST propagate AbortError.
    const callerAbort = new AbortController()
    callerAbort.abort()
    await expect(resolveDst({ signal: callerAbort.signal, useCache: false })).rejects.toThrow()
    await expect(resolveDst({ canStart: () => false, useCache: false })).rejects.toMatchObject({
      name: 'AbortError'
    })

    // Pass 2 helper (cat-file --batch-check) timeout fails open with renameLookupTimedOut=true.
    let failNextBatchCheck = true
    const pass2BatchTimeout = await resolveDst({
      ...interceptGit(
        (args) => {
          if (failNextBatchCheck && args.includes('cat-file')) {
            failNextBatchCheck = false
            return true
          }
          return false
        },
        () => Promise.reject(new GitCommandTimeoutError(3000))
      ),
      useCache: false
    })
    expect(pass2BatchTimeout.renameLookupTimedOut).toBe(true)
    expect(anchoredIds(pass2BatchTimeout)).toEqual([oldSrcAnchorId, dstAnchorId].sort())

    // 2. Real Git rename-limit warning under LC_ALL=C with renameLimit=1 (2 inexact renames).
    runGit(['rm', 'f1.ts', 'f2.ts'], repoDir)
    const c3 = commitFiles(
      repoDir,
      {
        'g1.ts': 'alpha\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n',
        'g2.ts': 'beta\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n'
      },
      'c3: two inexact renames'
    )
    const tightTracker = createInlineChatGitRenameTracker({ renameLimit: 1 })
    try {
      const limitResult = await resolveWithRenames(db, repoDir, 'g1.ts', c3, {
        hooks: { discoverRenamedPaths: tightTracker.discoverRenamedPaths }
      })
      expect(limitResult.renameLimitExceeded).toBe(true)
      expect(limitResult.renameLookupTimedOut).toBe(false)
      const normalResult = await resolveWithRenames(db, repoDir, 'g1.ts', c3)
      expect(normalResult.renameLimitExceeded).toBe(false)
      expect(anchoredIds(normalResult)).toEqual([f1AnchorId])
    } finally {
      tightTracker.dispose()
    }

    expect(
      hasGitRenameLimitWarning(
        'warning: inexact rename detection was skipped due to too many files.'
      )
    ).toBe(true)
    expect(
      hasGitRenameLimitWarning(
        'warning: exhaustive rename detection was skipped due to too many files.'
      )
    ).toBe(true)
    expect(hasGitRenameLimitWarning('warning: nothing to report')).toBe(false)
  })
})
