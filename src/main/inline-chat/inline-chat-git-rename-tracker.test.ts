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
  resolveInlineChatAnchorsForFile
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
    runGit(['mv', '--', 'a.ts', 'dir with space/sub b.ts'], repoDir)
    runGit(['commit', '-m', 'c2: rename to spaced path'], repoDir)
    commitFiles(
      repoDir,
      { 'dir with space/sub b.ts': 'h1\nh2\nalpha\ntarget-anchor\ngamma\ndelta\n' },
      'c3: shift +2'
    )
    runGit(['mv', '--', 'dir with space/sub b.ts', 'dir with space/-c 日本語.ts'], repoDir)
    runGit(['commit', '-m', 'c4: rename to dash + utf8'], repoDir)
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

    // Verify NUL-delimited parser preserves quotes, tabs, colons, dashes, and UTF-8 verbatim.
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

    // Branch 1: file created + renamed in two edited hops on feature branch, merged via --no-ff.
    // Cumulative diff from f1->m2 drops below 50% similarity AND --follow --first-parent sees only `A merged.ts`.
    runGit(['checkout', '-b', 'feature-multihop'], repoDir)
    const f1Lines = [
      'line-01-alpha',
      'line-02-alpha',
      'line-03-alpha',
      'line-04-alpha',
      'line-05-shared',
      'keep-anchor-line',
      'line-07-shared',
      'line-08-alpha',
      'line-09-alpha',
      'line-10-alpha',
      'line-11-alpha',
      'line-12-shared'
    ]
    const f1 = commitFiles(repoDir, { 'old.ts': `${f1Lines.join('\n')}\n` }, 'f1: add old.ts')
    const hopAnchorId = await createCommitAnchor(db, identity, 'old.ts', f1, 6, 'keep-anchor-line')

    runGit(['mv', 'old.ts', 'mid.ts'], repoDir)
    const f2Lines = [
      'line-01-beta-changed',
      'line-02-beta-changed',
      'line-03-beta-changed',
      'line-04-beta-changed',
      'line-05-shared',
      'keep-anchor-line',
      'line-07-shared',
      'line-08-alpha',
      'line-09-alpha',
      'line-10-alpha',
      'line-11-alpha',
      'line-12-shared'
    ]
    commitFiles(repoDir, { 'mid.ts': `${f2Lines.join('\n')}\n` }, 'f2: mv old->mid + edit 33%')

    runGit(['mv', 'mid.ts', 'merged.ts'], repoDir)
    const f3Lines = [
      'top-inserted-line',
      'line-01-beta-changed',
      'line-02-beta-changed',
      'line-03-beta-changed',
      'line-04-beta-changed',
      'line-05-shared',
      'keep-anchor-line',
      'line-07-shared',
      'line-08-gamma-changed',
      'line-09-gamma-changed',
      'line-10-gamma-changed',
      'line-11-gamma-changed',
      'line-12-shared'
    ]
    commitFiles(
      repoDir,
      { 'merged.ts': `${f3Lines.join('\n')}\n` },
      'f3: mv mid->merged + edit 33%'
    )

    runGit(['checkout', 'main'], repoDir)
    commitFiles(repoDir, { 'keep.ts': 'k1\nk2\n' }, 'm1: advance main')
    runGit(['merge', '--no-ff', 'feature-multihop', '-m', 'm2: merge feature-multihop'], repoDir)
    const m2 = runGit(['rev-parse', 'HEAD'], repoDir)

    const mergedResolved = await resolveWithRenames(db, repoDir, 'merged.ts', m2)
    expect(mergedResolved.anchored).toHaveLength(1)
    expect(mergedResolved.anchored[0]).toMatchObject({
      anchorId: hopAnchorId,
      resolution: anchoredLine(7, 'keep-anchor-line'.length)
    })

    // Branch 2: created + renamed on feature branch, merged via --no-ff, then buried > 20 commits deep on main.
    runGit(['checkout', '-b', 'feature-deep'], repoDir)
    const d1 = commitFiles(
      repoDir,
      { 'deep-old.ts': 'd1\nd2\ndeep-anchor\nd4\nd5\n' },
      'd1: add deep-old'
    )
    const deepAnchorId = await createCommitAnchor(db, identity, 'deep-old.ts', d1, 3, 'deep-anchor')
    runGit(['mv', 'deep-old.ts', 'deep-merged.ts'], repoDir)
    commitFiles(
      repoDir,
      { 'deep-merged.ts': 'pad\nd1\nd2\ndeep-anchor\nd4\nd5\n' },
      'd2: mv deep-old->deep-merged'
    )
    runGit(['checkout', 'main'], repoDir)
    commitFiles(repoDir, { 'keep.ts': 'k1\nk2\nk3\n' }, 'm3: main commit')
    runGit(['merge', '--no-ff', 'feature-deep', '-m', 'm4: merge feature-deep'], repoDir)
    let deepHead = runGit(['rev-parse', 'HEAD'], repoDir)
    for (let index = 0; index < 22; index += 1) {
      deepHead = commitFiles(repoDir, { 'keep.ts': `k-${index}\n` }, `filler-${index}`)
    }

    const deepResolved = await resolveWithRenames(db, repoDir, 'deep-merged.ts', deepHead)
    expect(deepResolved.anchored).toHaveLength(1)
    expect(deepResolved.anchored[0]).toMatchObject({
      anchorId: deepAnchorId,
      resolution: anchoredLine(4, 'deep-anchor'.length)
    })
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
    const oldAnchorId = await createCommitAnchor(db, identity, 'a.ts', c1, 2, 'old-anchor')

    runGit(['mv', 'a.ts', 'b.ts'], repoDir)
    runGit(['commit', '-m', 'c2: git mv a.ts b.ts'], repoDir)

    const c3 = commitFiles(
      repoDir,
      { 'a.ts': 'brand-new-1\nnew-anchor-c3\nbrand-new-3\n' },
      'c3: recreate a.ts'
    )
    const newC3AnchorId = await createCommitAnchor(db, identity, 'a.ts', c3, 2, 'new-anchor-c3')

    const c4 = commitFiles(
      repoDir,
      {
        'a.ts': 'top\nbrand-new-1\nnew-anchor-c3\nbrand-new-3\nnew-anchor-c4\n',
        'b.ts': 'btop\nold1\nold-anchor\nold3\nold4\n'
      },
      'c4: edit both a.ts and b.ts'
    )
    const newC4AnchorId = await createCommitAnchor(db, identity, 'a.ts', c4, 5, 'new-anchor-c4')

    // Opening b.ts: oldAnchorId anchors cleanly (shifted to line 3), while new a.ts anchors MUST NOT leak onto b.ts!
    const bResolved = await resolveWithRenames(db, repoDir, 'b.ts', c4)
    expect(bResolved.unanchored).toHaveLength(0)
    expect(bResolved.anchored.map((a) => a.anchorId)).toEqual([oldAnchorId])
    expect(bResolved.anchored[0]?.resolution).toEqual(anchoredLine(3, 'old-anchor'.length))

    // Opening recreated a.ts: oldAnchorId is excluded (0 unanchored!), while C3 and C4 anchors remain anchored!
    const aResolved = await resolveWithRenames(db, repoDir, 'a.ts', c4)
    expect(aResolved.unanchored).toHaveLength(0)
    expect(aResolved.anchored.map((a) => a.anchorId).sort()).toEqual(
      [newC3AnchorId, newC4AnchorId].sort()
    )
    expect(aResolved.anchored.find((a) => a.anchorId === newC3AnchorId)?.resolution).toEqual(
      anchoredLine(3, 'new-anchor-c3'.length)
    )
  })

  it('handles identical-content recreate (C100), delete+recreate with sibling branch visibility, initial add, round-trip a->b->a, and merged recreate', async () => {
    const { repoDir } = initRepo({ 'base.ts': 'base\n' }, 'root')
    const identity = await resolveGitIdentity(repoDir, 'base.ts')
    const db = makeDb()

    // 1. Identical-content recreation after git mv (git log --follow emits C100 z.ts -> y.ts).
    const y1 = commitFiles(repoDir, { 'y.ts': 'id1\nid-anchor\nid3\nid4\n' }, 'y1: add y')
    const oldYAnchorId = await createCommitAnchor(db, identity, 'y.ts', y1, 2, 'id-anchor')
    runGit(['mv', 'y.ts', 'z.ts'], repoDir)
    runGit(['commit', '-m', 'y2: mv y->z'], repoDir)
    const y3 = commitFiles(repoDir, { 'y.ts': 'id1\nid-anchor\nid3\nid4\n' }, 'y3: identical new y')

    const zResolved = await resolveWithRenames(db, repoDir, 'z.ts', y3)
    expect(zResolved.anchored.map((a) => a.anchorId)).toEqual([oldYAnchorId])
    const newYResolved = await resolveWithRenames(db, repoDir, 'y.ts', y3)
    expect(newYResolved.anchored).toHaveLength(0)
    expect(newYResolved.unanchored).toHaveLength(0)

    // 2. Delete + recreate with non-ancestor sibling branch anchor preserved for cross-branch toggle.
    const d1 = commitFiles(repoDir, { 'd.ts': 'd-old-1\nd-old-anchor\nd-old-3\n' }, 'd1: add d')
    const oldDAnchorId = await createCommitAnchor(db, identity, 'd.ts', d1, 2, 'd-old-anchor')
    runGit(['checkout', '-b', 'sibling-d'], repoDir)
    const dSibling = commitFiles(
      repoDir,
      { 'd.ts': 'd-old-1\nd-sibling-anchor\nd-old-3\n' },
      'd-sib: edit d'
    )
    const siblingDAnchorId = await createCommitAnchor(
      db,
      identity,
      'd.ts',
      dSibling,
      2,
      'd-sibling-anchor'
    )
    runGit(['checkout', 'main'], repoDir)
    runGit(['rm', 'd.ts'], repoDir)
    runGit(['commit', '-m', 'd2: delete d'], repoDir)
    const d3 = commitFiles(repoDir, { 'd.ts': 'd-fresh-1\nd-fresh-2\n' }, 'd3: recreate d')

    const dDefault = await resolveWithRenames(db, repoDir, 'd.ts', d3)
    expect(dDefault.anchored).toHaveLength(0)
    expect(dDefault.unanchored).toHaveLength(0)
    expect(dDefault.hasHiddenNonAncestorUnanchored).toBe(true)

    const dWithSibling = await resolveWithRenames(db, repoDir, 'd.ts', d3, {
      includeNonAncestorUnanchored: true
    })
    expect(dWithSibling.unanchored.map((a) => a.anchorId)).toEqual([siblingDAnchorId])
    expect(dWithSibling.unanchored.map((a) => a.anchorId)).not.toContain(oldDAnchorId)

    // 3. Round-trip rename `rt.ts -> tmp.ts -> rt.ts`: original anchor MUST remain anchored!
    const rt1 = commitFiles(repoDir, { 'rt.ts': 'r1\nrt-anchor\nr3\nr4\n' }, 'rt1: add rt')
    const rtAnchorId = await createCommitAnchor(db, identity, 'rt.ts', rt1, 2, 'rt-anchor')
    runGit(['mv', 'rt.ts', 'tmp.ts'], repoDir)
    runGit(['commit', '-m', 'rt2: mv rt->tmp'], repoDir)
    runGit(['mv', 'tmp.ts', 'rt.ts'], repoDir)
    const rt3 = commitFiles(repoDir, { 'rt.ts': 'pad\nr1\nrt-anchor\nr3\nr4\n' }, 'rt3: mv back')
    const rtResolved = await resolveWithRenames(db, repoDir, 'rt.ts', rt3)
    expect(rtResolved.anchored.map((a) => a.anchorId)).toEqual([rtAnchorId])
    expect(rtResolved.anchored[0]?.resolution).toEqual(anchoredLine(3, 'rt-anchor'.length))

    // 4. Merged recreation: mv m.ts m-old.ts on main, recreate m.ts on feature branch with anchor at fAdd, merge into main.
    const m1 = commitFiles(repoDir, { 'm.ts': 'm1\nold-m\nm3\n' }, 'm1: add m')
    await createCommitAnchor(db, identity, 'm.ts', m1, 2, 'old-m')
    runGit(['mv', 'm.ts', 'm-old.ts'], repoDir)
    runGit(['commit', '-m', 'm2: mv m->m-old'], repoDir)
    runGit(['checkout', '-b', 'feat-recreate-m'], repoDir)
    const fAdd = commitFiles(repoDir, { 'm.ts': 'n1\nfeat-m\nn3\n' }, 'fAdd: recreate m on feat')
    const featMAnchorId = await createCommitAnchor(db, identity, 'm.ts', fAdd, 2, 'feat-m')
    runGit(['checkout', 'main'], repoDir)
    commitFiles(repoDir, { 'base.ts': 'base2\n' }, 'main advance')
    runGit(['merge', '--no-ff', 'feat-recreate-m', '-m', 'merge recreate m'], repoDir)
    const mMerged = runGit(['rev-parse', 'HEAD'], repoDir)

    const mergedMResolved = await resolveWithRenames(db, repoDir, 'm.ts', mMerged)
    expect(mergedMResolved.unanchored).toHaveLength(0)
    expect(mergedMResolved.anchored.map((a) => a.anchorId)).toEqual([featMAnchorId])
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

    // 1. Timeout fail-open: Pass 1 throws GitCommandTimeoutError -> does NOT throw, preserves direct dst.ts anchor, does NOT cache timeout.
    let timeoutInjected = true
    const timedOutResult = await resolveWithRenames(db, repoDir, 'dst.ts', c2, {
      gitOptions: {
        useCache: true,
        gitExec: (args, options) => {
          if (timeoutInjected && args.includes('--follow')) {
            return Promise.reject(new GitCommandTimeoutError(3000))
          }
          return gitExecFileAsync(args, options)
        }
      }
    })
    expect(timedOutResult.renameLookupTimedOut).toBe(true)
    expect(timedOutResult.anchored.map((a) => a.anchorId)).toEqual([dstAnchorId])

    // Also fail-open on internal AbortError when caller signal is NOT aborted.
    const internalAbortError = new Error('budget exceeded')
    internalAbortError.name = 'AbortError'
    const abortedPass1 = await resolveWithRenames(db, repoDir, 'dst.ts', c2, {
      gitOptions: {
        useCache: true,
        gitExec: (args, options) => {
          if (args.includes('--follow')) {
            return Promise.reject(internalAbortError)
          }
          return gitExecFileAsync(args, options)
        }
      }
    })
    expect(abortedPass1.renameLookupTimedOut).toBe(true)
    expect(abortedPass1.anchored.map((a) => a.anchorId)).toEqual([dstAnchorId])

    // Retry succeeds because timeouts were NOT cached, and populates the cache!
    timeoutInjected = false
    const healthyResult = await resolveWithRenames(db, repoDir, 'dst.ts', c2, {
      gitOptions: { useCache: true }
    })
    expect(healthyResult.renameLookupTimedOut).toBe(false)
    expect(healthyResult.anchored.map((a) => a.anchorId).sort()).toEqual(
      [oldSrcAnchorId, dstAnchorId].sort()
    )

    // Verify Pass 1 cache hit (rejecting --follow succeeds from cache), then invalidate via invalidateGitStatusReads!
    const cachedResult = await resolveWithRenames(db, repoDir, 'dst.ts', c2, {
      gitOptions: {
        useCache: true,
        gitExec: (args, options) => {
          if (args.includes('--follow')) {
            return Promise.reject(new Error('Expected Pass 1 cache hit'))
          }
          return gitExecFileAsync(args, options)
        }
      }
    })
    expect(cachedResult.anchored.map((a) => a.anchorId).sort()).toEqual(
      [oldSrcAnchorId, dstAnchorId].sort()
    )

    invalidateGitStatusReads([repoDir])
    let followCallsAfterInvalidation = 0
    await resolveWithRenames(db, repoDir, 'dst.ts', c2, {
      gitOptions: {
        useCache: true,
        gitExec: (args, options) => {
          if (args.includes('--follow')) {
            followCallsAfterInvalidation += 1
          }
          return gitExecFileAsync(args, options)
        }
      }
    })
    expect(followCallsAfterInvalidation).toBe(1)

    // Caller-aborted signal MUST still reject rather than silently failing open.
    const callerAbort = new AbortController()
    callerAbort.abort()
    await expect(
      resolveWithRenames(db, repoDir, 'dst.ts', c2, {
        gitOptions: { signal: callerAbort.signal, useCache: false }
      })
    ).rejects.toThrow()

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
      const limitResult = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'g1.ts',
        viewTarget: { kind: 'commit', commitSha: c3 },
        hooks: { discoverRenamedPaths: tightTracker.discoverRenamedPaths }
      })
      expect(limitResult.renameLimitExceeded).toBe(true)
      expect(limitResult.renameLookupTimedOut).toBe(false)
      // Verify normal tracker (default -l2000) resolves f1.ts -> g1.ts cleanly without hitting limit.
      const normalResult = await resolveWithRenames(db, repoDir, 'g1.ts', c3)
      expect(normalResult.renameLimitExceeded).toBe(false)
      expect(normalResult.anchored.map((a) => a.anchorId)).toEqual([f1AnchorId])
    } finally {
      tightTracker.dispose()
    }

    // Also verify Git 2.25 ("inexact") and Git 2.33+ ("exhaustive") stderr patterns directly.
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
