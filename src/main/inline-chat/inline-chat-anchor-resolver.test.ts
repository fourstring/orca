import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { InlineChatUnanchoredReason } from '../../shared/inline-chat/inline-chat-types'
import {
  invalidateGitReadCaches,
  invalidateGitStatusReads
} from '../git/source-control/git-read-cache-invalidation'
import {
  classifyInlineChatAnchorForCreate,
  computeSelectedLinesFingerprint,
  invalidateInlineChatAnchorResolverCaches,
  isGitCommitAncestor,
  readCommitMetadata,
  registerInlineChatAnchorCacheInvalidationListener,
  resolveHostDiskFilePath,
  resolveInlineChatAnchorsForFile,
  type InlineChatAnchorResolverHooks
} from './inline-chat-anchor-resolver'
import { openInlineChatDatabase, type InlineChatDatabase } from './inline-chat-database'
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
  const repoDir = makeTempDir('orca-ic-resolver-')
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

const anchored = (sL: number, sC: number, eL: number, eC: number) => ({
  kind: 'anchored' as const,
  currentStartLine: sL,
  currentStartCol: sC,
  currentEndLine: eL,
  currentEndCol: eC
})

const unanchored = (reason: InlineChatUnanchoredReason) => ({
  kind: 'unanchored' as const,
  reason
})

let sessionCounter = 0

function makeThreadInput(worktreeKey = 'wt2:primary') {
  sessionCounter += 1
  return {
    sessionId: `session-${sessionCounter}`,
    forkKind: 'root' as const,
    originWorkspaceId: 'ws-1',
    originWorktreeIdentityKey: worktreeKey,
    title: `Thread ${sessionCounter}`
  }
}

const resolveAtCommit = (
  db: InlineChatDatabase,
  workspaceRoot: string,
  filePath: string,
  commitSha: string
) =>
  resolveInlineChatAnchorsForFile({
    db,
    workspaceRoot,
    filePath,
    viewTarget: { kind: 'commit', commitSha }
  })

const resolveAtWt = (
  db: InlineChatDatabase,
  workspaceRoot: string,
  filePath: string,
  headSha: string | null,
  currentWorktreeKey?: string
) =>
  resolveInlineChatAnchorsForFile({
    db,
    workspaceRoot,
    filePath,
    viewTarget: { kind: 'working-tree', headSha },
    ...(currentWorktreeKey ? { currentWorktreeKey } : {})
  })

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close()
  }
  invalidateInlineChatRepoIdentityCache()
  invalidateInlineChatAnchorResolverCaches()
})

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
})

describeWithGit(
  '§4.3 creation classification (commit, uncommitted, dirty, binary, index, unborn)',
  () => {
    it('classifies clean and shifted untouched dirty working-tree selections (full & hunks) as commit anchors mapped to HEAD', async () => {
      const { repoDir, headSha } = initRepo(
        { 'src/app.ts': 'line1\nline2\nline3\nline4\nline5\n' },
        'feat: initial app'
      )
      const identity = await resolveGitIdentity(repoDir, 'src/app.ts')

      const clean = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/app.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: r(2, 1, 3, 6),
        selectedRawText: 'line2\nline3',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(clean.anchorKind).toBe('commit')
      expect(clean.originCommitSha).toBe(headSha)
      expect(clean.originCommitSubject).toBe('feat: initial app')
      expect(clean.originCommitTimestamp).toBeGreaterThan(0)
      expect(clean.startLine).toBe(2)
      expect(clean.endLine).toBe(3)
      expect(clean.contextBefore).toBe('line1')
      expect(clean.contextAfter).toBe('line4\nline5')

      const dirtyFull = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/app.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: r(4, 2, 5, 6),
        selectedRawText: 'ine2\nline3',
        ownerWorktreeKey: 'wt2:main',
        dirtyBuffer: {
          kind: 'full',
          content: 'unsavedA\nunsavedB\nline1\nline2\nline3\nline4\nline5\n'
        }
      })
      expect(dirtyFull.anchorKind).toBe('commit')
      expect(dirtyFull.startLine).toBe(2)
      expect(dirtyFull.startCol).toBe(2)
      expect(dirtyFull.endLine).toBe(3)
      expect(dirtyFull.selectedLinesSha256).toBe(clean.selectedLinesSha256)

      writeRepoFile(repoDir, 'src/app.ts', 'diskTop\nline1\nline2\nline3\nline4\nline5\n')
      const dirtyHunks = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/app.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: r(5, 1, 6, 6),
        selectedRawText: 'line2\nline3',
        ownerWorktreeKey: 'wt2:main',
        dirtyBuffer: {
          kind: 'hunks',
          hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 }],
          selectedLines: ['line2', 'line3'],
          contextBefore: 'bufTop2\ndiskTop\nline1',
          contextAfter: 'line4\nline5'
        }
      })
      expect(dirtyHunks.anchorKind).toBe('commit')
      expect(dirtyHunks.startLine).toBe(2)
      expect(dirtyHunks.endLine).toBe(3)
      expect(dirtyHunks.selectedLinesSha256).toBe(clean.selectedLinesSha256)
    })

    it('classifies added/edited lines, literal U+FFFD, unborn/orphaned anchors, and rejects NUL/invalid-UTF-8 binary inputs', async () => {
      const { repoDir, headSha } = initRepo({ 'src/edit.ts': 'a\nb\nc\n' })
      const identity = await resolveGitIdentity(repoDir, 'src/edit.ts')

      writeRepoFile(repoDir, 'src/edit.ts', 'a\nb-modified\nc\n')
      const editedDisk = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/edit.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: r(2, 1, 2, 11),
        selectedRawText: 'b-modified',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(editedDisk.anchorKind).toBe('uncommitted')
      expect(editedDisk.uncommittedSource).toBe('working-tree')
      expect(editedDisk.baseCommitSha).toBe(headSha)

      const editedHunks = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/edit.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: r(1, 1, 1, 9),
        selectedRawText: 'brandNew',
        ownerWorktreeKey: 'wt2:main',
        dirtyBuffer: {
          kind: 'hunks',
          hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 1 }],
          selectedLines: ['brandNew'],
          contextBefore: '',
          contextAfter: 'a\nb-modified\nc'
        }
      })
      expect(editedHunks.anchorKind).toBe('uncommitted')

      // Valid UTF-8 containing literal U+FFFD -> conservatively uncommitted (and resolvable).
      const lossyDirty = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/edit.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: r(1, 1, 1, 2),
        selectedRawText: 'a',
        ownerWorktreeKey: 'wt2:main',
        dirtyBuffer: { kind: 'full', content: 'a\nb\nc\uFFFD\n' }
      })
      expect(lossyDirty.anchorKind).toBe('uncommitted')

      // NUL-bearing binary buffers & invalid UTF-8 buffers fail fast consistently across view targets.
      writeRepoFile(repoDir, 'bin/nul.dat', Buffer.from('a\0b\nc\n', 'utf8'))
      writeRepoFile(repoDir, 'bin/bad.dat', Buffer.from([0x61, 0x0a, 0xff, 0xfe, 0x0a]))
      const binaryCases = [
        ['bin/nul.dat', undefined],
        ['bin/bad.dat', undefined],
        ['src/edit.ts', { kind: 'full' as const, content: 'a\0b\n' }]
      ] as const
      await Promise.all(
        binaryCases.map(([filePath, dirtyBuffer]) =>
          expect(
            classifyInlineChatAnchorForCreate({
              repoIdentity: identity,
              filePath,
              viewTarget: { kind: 'working-tree', headSha },
              range: r(1, 1, 1, 2),
              selectedRawText: 'a',
              ...(dirtyBuffer ? { dirtyBuffer } : {})
            })
          ).rejects.toThrow(/binary|UTF-8|NUL/i)
        )
      )

      // Unborn repository (0 commits) -> uncommitted with baseCommitSha: null, resolves & honors orphaned.
      const unborn = initRepo()
      writeRepoFile(unborn.repoDir, 'fresh.ts', 'one\ntwo\nthree\n')
      const unbornIdentity = await resolveGitIdentity(unborn.repoDir, 'fresh.ts')
      const unbornClassified = await classifyInlineChatAnchorForCreate({
        repoIdentity: unbornIdentity,
        filePath: 'fresh.ts',
        viewTarget: { kind: 'working-tree', headSha: null },
        range: r(2, 1, 2, 4),
        selectedRawText: 'two',
        ownerWorktreeKey: 'wt2:unborn'
      })
      expect(unbornClassified.anchorKind).toBe('uncommitted')
      expect(unbornClassified.baseCommitSha).toBeNull()

      const db = makeDb()
      const { anchor: unbornAnchor } = db.createAnchorAndThread(
        unbornClassified,
        makeThreadInput('wt2:unborn')
      )
      writeRepoFile(unborn.repoDir, 'fresh.ts', 'zero\none\ntwo\nthree\n')
      const unbornResolved = await resolveAtWt(db, unborn.repoDir, 'fresh.ts', null, 'wt2:unborn')
      expect(unbornResolved.anchored[0]?.resolution).toEqual(anchored(3, 1, 3, 4))

      db.markUncommittedAnchorOrphaned(unbornAnchor.id)
      const orphanedResolved = await resolveAtWt(db, unborn.repoDir, 'fresh.ts', null, 'wt2:unborn')
      expect(orphanedResolved.anchored).toHaveLength(0)
      expect(orphanedResolved.unanchored[0]?.resolution).toEqual(unanchored('uncommitted-modified'))
    })

    it('distinguishes index (:0:<path>) vs working-tree during creation and resolution', async () => {
      const { repoDir, headSha } = initRepo({ 'src/staged.ts': 'l1\nl2\nl3\nl4\n' })
      const identity = await resolveGitIdentity(repoDir, 'src/staged.ts')

      writeRepoFile(repoDir, 'src/staged.ts', 'stagedTop\nl1\nl2\nl3-staged\nl4\n')
      runGit(['add', 'src/staged.ts'], repoDir)
      writeRepoFile(repoDir, 'src/staged.ts', 'stagedTop\nl1\nl2-wt\nl3-staged\nl4\n')

      const indexUntouched = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'index', headSha },
        range: r(3, 1, 3, 3),
        selectedRawText: 'l2',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(indexUntouched.anchorKind).toBe('commit')
      expect(indexUntouched.startLine).toBe(2)

      const indexEdited = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'index', headSha },
        range: r(4, 1, 4, 10),
        selectedRawText: 'l3-staged',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(indexEdited.anchorKind).toBe('uncommitted')
      expect(indexEdited.uncommittedSource).toBe('index')

      const wtEdited = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: r(3, 1, 3, 6),
        selectedRawText: 'l2-wt',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(wtEdited.anchorKind).toBe('uncommitted')
      expect(wtEdited.uncommittedSource).toBe('working-tree')

      const db = makeDb()
      db.createAnchorAndThread(indexUntouched, makeThreadInput('wt2:main'))
      db.createAnchorAndThread(indexEdited, makeThreadInput('wt2:main'))
      db.createAnchorAndThread(wtEdited, makeThreadInput('wt2:main'))

      const indexView = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'index', headSha },
        currentWorktreeKey: 'wt2:main'
      })
      expect(indexView.anchored).toHaveLength(2)
      expect(indexView.unanchored).toHaveLength(0)
      expect(indexView.anchored.find((a) => a.anchorKind === 'commit')?.resolution).toEqual(
        anchored(3, 1, 3, 3)
      )
      expect(
        indexView.anchored.find((a) => a.anchorKind === 'uncommitted')?.uncommittedSource
      ).toBe('index')

      const wtView = await resolveAtWt(db, repoDir, 'src/staged.ts', headSha, 'wt2:main')
      expect(wtView.anchored).toHaveLength(1)
      expect(wtView.anchored[0].uncommittedSource).toBe('working-tree')
      expect(wtView.unanchored[0]?.resolution).toEqual(unanchored('modified-in-working-tree'))
    })
  }
)

describeWithGit(
  'cross-commit resolution, git config isolation, special filenames, submodules, and hooks',
  () => {
    it('handles shift, modify, delete across commits plus zero-subprocess empty fast path', async () => {
      const { repoDir, headSha: c1 } = initRepo(
        { 'src/core.ts': 'alpha\nbeta\ngamma\ndelta\n' },
        'c1: base'
      )
      const db = makeDb()
      const identity = await resolveGitIdentity(repoDir, 'src/core.ts')

      let gitCalls = 0
      const emptyResult = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'src/core.ts',
        viewTarget: { kind: 'working-tree', headSha: c1 },
        repoIdentity: identity,
        gitOptions: {
          gitExec: () => {
            gitCalls += 1
            return Promise.reject(new Error('Should not run git when repo has 0 anchors'))
          }
        }
      })
      expect(emptyResult.anchored).toEqual([])
      expect(gitCalls).toBe(0)

      const created = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/core.ts',
        viewTarget: { kind: 'commit', commitSha: c1! },
        range: r(2, 1, 2, 5),
        selectedRawText: 'beta'
      })
      db.createAnchorAndThread(created, makeThreadInput())

      const c2 = commitFiles(
        repoDir,
        { 'src/core.ts': 'h1\nh2\nh3\nalpha\nbeta\ngamma\ndelta\n' },
        'c2: prepend header'
      )
      const atC2 = await resolveAtCommit(db, repoDir, 'src/core.ts', c2)
      expect(atC2.anchored[0]?.isFromHistoricalCommit).toBe(true)
      expect(atC2.anchored[0]?.originCommitSubject).toBe('c1: base')
      expect(atC2.anchored[0]?.resolution).toEqual(anchored(5, 1, 5, 5))

      const c3 = commitFiles(
        repoDir,
        { 'src/core.ts': 'h1\nh2\nh3\nalpha\nbeta-edited\ngamma\ndelta\n' },
        'c3: edit beta'
      )
      expect(
        (await resolveAtCommit(db, repoDir, 'src/core.ts', c3)).unanchored[0]?.resolution
      ).toEqual(unanchored('modified-in-commit'))

      runGit(['rm', 'src/core.ts'], repoDir)
      runGit(['commit', '-m', 'c4: delete core'], repoDir)
      const c4 = runGit(['rev-parse', 'HEAD'], repoDir)
      expect(
        (await resolveAtCommit(db, repoDir, 'src/core.ts', c4)).unanchored[0]?.resolution
      ).toEqual(unanchored('deleted-in-commit'))
    })

    it('isolates .gitattributes -diff, diff.interHunkContext, and log.showSignature', async () => {
      const { repoDir, headSha: c1 } = initRepo(
        {
          '.gitattributes': '*.txt -diff\n',
          'notes.txt': 'l1\nl2\nl3\ntarget-line\nl5\nl6\nl7\n'
        },
        'base notes'
      )
      runGit(['config', 'diff.interHunkContext', '10'], repoDir)
      runGit(['config', 'log.showSignature', 'true'], repoDir)

      const meta = await readCommitMetadata(repoDir, c1!)
      expect(meta?.subject).toBe('base notes')
      expect(meta?.timestamp).toBeGreaterThan(0)

      const identity = await resolveGitIdentity(repoDir, 'notes.txt')
      const db = makeDb()
      const created = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'notes.txt',
        viewTarget: { kind: 'commit', commitSha: c1! },
        range: r(4, 1, 4, 12),
        selectedRawText: 'target-line'
      })
      db.createAnchorAndThread(created, makeThreadInput())

      // Modify lines both above (l1) and below (l7) within interHunkContext=10 -> target-line stays anchored!
      const c2 = commitFiles(
        repoDir,
        { 'notes.txt': 'added\nl1-mod\nl2\nl3\ntarget-line\nl5\nl6\nl7-mod\n' },
        'surround edits'
      )
      const resolved = await resolveAtWt(db, repoDir, 'notes.txt', c2)
      expect(resolved.anchored).toHaveLength(1)
      expect(resolved.anchored[0].resolution).toEqual(anchored(5, 1, 5, 12))
    })

    it('handles leading-dash, double-dot (..), and colon filenames safely across commits', async () => {
      const { repoDir, headSha: c1 } = initRepo({
        '-dashed.ts': 'a\nb\nc\n',
        'dir/foo..bar.ts': 'm1\nm2\nm3\n'
      })
      const identity = await resolveGitIdentity(repoDir, '-dashed.ts')
      const db = makeDb()

      const specialCreated = await Promise.all(
        (
          [
            ['-dashed.ts', 'b'],
            ['dir/foo..bar.ts', 'm2']
          ] as const
        ).map(([filePath, selected]) =>
          classifyInlineChatAnchorForCreate({
            repoIdentity: identity,
            filePath,
            viewTarget: { kind: 'working-tree', headSha: c1 },
            range: r(2, 1, 2, selected.length + 1),
            selectedRawText: selected
          })
        )
      )
      for (const created of specialCreated) {
        db.createAnchorAndThread(created, makeThreadInput())
      }

      const c2 = commitFiles(
        repoDir,
        { '-dashed.ts': 'top\na\nb\nc\n', 'dir/foo..bar.ts': 'top1\ntop2\nm1\nm2\nm3\n' },
        'shift special files'
      )
      const [dashRes, dotDotRes] = await Promise.all([
        resolveAtWt(db, repoDir, '-dashed.ts', c2),
        resolveAtWt(db, repoDir, 'dir/foo..bar.ts', c2)
      ])
      expect(dashRes.anchored[0]?.resolution).toEqual(anchored(3, 1, 3, 2))
      expect(dotDotRes.anchored[0]?.resolution).toEqual(anchored(4, 1, 4, 3))

      // Colon filename in Git object store (runs on Windows NTFS too without checkout).
      const makeColonCommit = (content: string, parent?: string) => {
        const blob = runGit(['hash-object', '-w', '--stdin'], repoDir, content)
        const subTree = runGit(['mktree'], repoDir, `100644 blob ${blob}\tfoo:bar.ts\n`)
        const rootTree = runGit(['mktree'], repoDir, `040000 tree ${subTree}\tdir\n`)
        return runGit(
          ['commit-tree', rootTree, ...(parent ? ['-p', parent] : []), '-m', 'c'],
          repoDir
        )
      }
      const cc1 = makeColonCommit('p\nq\nr\n')
      const cc2 = makeColonCommit('x\ny\np\nq\nr\n', cc1)
      const colonCreated = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'dir/foo:bar.ts',
        viewTarget: { kind: 'commit', commitSha: cc1 },
        range: r(2, 1, 2, 2),
        selectedRawText: 'q'
      })
      db.createAnchorAndThread(colonCreated, makeThreadInput())
      expect(
        (await resolveAtCommit(db, repoDir, 'dir/foo:bar.ts', cc2)).anchored[0]?.resolution
      ).toEqual(anchored(4, 1, 4, 2))
    })

    it('scopes submodule paths & promoteUncommitted, falls back to origin, and excludes dropped threads from keepAlive', async () => {
      const { repoDir: superDir, headSha: superHead } = initRepo({ 'root.ts': 'r1\nr2\n' })
      const subDir = join(superDir, 'libs', 'sub')
      mkdirSync(subDir, { recursive: true })
      runGit(['init'], subDir)
      runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], subDir)
      const subHead = commitFiles(
        subDir,
        { 'src/foo.ts': 's1\ns2\ns3\n', 'src/other.ts': 'o1\n' },
        'sub init'
      )

      const db = makeDb()
      const [superIdentity, subIdentityOther] = await Promise.all([
        resolveGitIdentity(superDir, 'root.ts'),
        resolveGitIdentity(superDir, 'libs/sub/src/other.ts')
      ])

      // Create uncommitted anchor in superproject AND commit anchor in submodule via workspace-relative path.
      writeRepoFile(superDir, 'root.ts', 'r1\nr2-dirty\n')
      const superUncommitted = await classifyInlineChatAnchorForCreate({
        repoIdentity: superIdentity,
        workspaceRoot: superDir,
        filePath: 'root.ts',
        viewTarget: { kind: 'working-tree', headSha: superHead },
        range: r(2, 1, 2, 9),
        selectedRawText: 'r2-dirty',
        ownerWorktreeKey: 'wt2:shared'
      })
      db.createAnchorAndThread(superUncommitted, makeThreadInput('wt2:shared'))

      const subCreated = await classifyInlineChatAnchorForCreate({
        repoIdentity: subIdentityOther,
        workspaceRoot: superDir,
        filePath: 'libs/sub/src/foo.ts',
        viewTarget: { kind: 'working-tree', headSha: subHead },
        range: r(2, 1, 2, 3),
        selectedRawText: 's2',
        ownerWorktreeKey: 'wt2:shared'
      })
      expect(subCreated.anchorFilePath).toBe('src/foo.ts')
      const { anchor: subAnchor } = db.createAnchorAndThread(
        subCreated,
        makeThreadInput('wt2:shared')
      )

      // Dead tracking row -> MUST fall back to originCommitSha instead of reporting commit-missing.
      db.upsertTrunkTracking(
        {
          anchorId: subAnchor.id,
          repoCommonDirKey: subIdentityOther.repoCommonDirKey,
          branchRef: 'refs/heads/main',
          trackingCommitSha: 'deadbeef'.repeat(5),
          trackingFilePath: 'src/foo.ts',
          trackingStartLine: 2,
          trackingEndLine: 2
        },
        {
          headAncestorShas: new Set(),
          branchReachableShas: new Set(),
          evaluatedTrackingShas: new Map()
        }
      )

      let promotedCount = 0
      const callOrder: string[] = []
      const hooks: InlineChatAnchorResolverHooks = {
        promoteUncommitted: (ctx) => {
          promotedCount += ctx.activeUncommittedAnchors.length
          return Promise.resolve()
        },
        discoverRenamedPaths: (ctx) => {
          callOrder.push(`rename:${ctx.lookupPath}`)
          return Promise.resolve({
            knownPaths: ctx.initialKnownPaths,
            excludedAnchorIds: new Set(),
            renameLimitExceeded: true,
            renameLookupTimedOut: false
          })
        },
        keepAliveOnTrunk: (ctx) => {
          callOrder.push(`keepAlive:${ctx.candidates.length}:${ctx.currentBranchRef ?? 'none'}`)
          return Promise.resolve()
        }
      }

      // Passing pre-resolved identity from sibling file `libs/sub/src/other.ts` must resolve `libs/sub/src/foo.ts` -> `src/foo.ts`.
      const subResolved = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: superDir,
        filePath: 'libs/sub/src/foo.ts',
        viewTarget: { kind: 'working-tree', headSha: subHead },
        currentWorktreeKey: 'wt2:shared',
        repoIdentity: subIdentityOther,
        hooks
      })
      expect(promotedCount).toBe(0)
      expect(subResolved.anchored).toHaveLength(1)
      expect(subResolved.renameLimitExceeded).toBe(true)
      expect(callOrder).toEqual(['rename:src/foo.ts', 'keepAlive:1:refs/heads/main'])

      // Dropping all threads via projectThread must prevent dead anchors from reaching keepAliveOnTrunk.
      let deadKeepAliveCalled = 0
      const dropped = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: superDir,
        filePath: 'libs/sub/src/foo.ts',
        viewTarget: { kind: 'working-tree', headSha: subHead },
        repoIdentity: subIdentityOther,
        projectThread: () => null,
        hooks: {
          keepAliveOnTrunk: () => {
            deadKeepAliveCalled += 1
            return Promise.resolve()
          }
        }
      })
      expect(dropped.anchored).toHaveLength(0)
      expect(deadKeepAliveCalled).toBe(0)
    })
  }
)

describeWithGit('commit-missing bucketing & cache invalidation listener', () => {
  it('buckets same-store vs cross-clone commit-missing and non-ancestor sibling unanchored anchors', async () => {
    const { repoDir, headSha } = initRepo({ 'shared.ts': 'x\ny\nz\n' })
    runGit(['remote', 'add', 'origin', 'https://github.com/org/shared-repo.git'], repoDir)
    runGit(['checkout', '-b', 'sibling'], repoDir)
    const siblingSha = commitFiles(repoDir, { 'shared.ts': 'x\ny-sibling\nz\n' }, 'sibling edit')
    runGit(['checkout', 'main'], repoDir)

    const identity = await resolveGitIdentity(repoDir, 'shared.ts')
    const db = makeDb()
    const fp = computeSelectedLinesFingerprint(['y'], 1, 1)!
    const baseMissingRow = {
      remoteKeys: identity.remoteKeys,
      anchorKind: 'commit' as const,
      originCommitTimestamp: 1_700_000_000,
      anchorFilePath: 'shared.ts',
      startLine: 2,
      startCol: 1,
      endLine: 2,
      endCol: 2,
      selectedRawText: 'y',
      selectedLinesSha256: fp.selectedLinesSha256,
      contextBefore: 'x',
      contextAfter: 'z'
    }

    const gcMissingSha = '1'.repeat(40)
    const otherCloneSha = '2'.repeat(40)
    db.createAnchorAndThread(
      {
        ...baseMissingRow,
        repoCommonDirKey: identity.repoCommonDirKey,
        originCommitSha: gcMissingSha,
        originCommitSubject: 'local pruned commit'
      },
      makeThreadInput()
    )
    db.createAnchorAndThread(
      {
        ...baseMissingRow,
        repoCommonDirKey: 'git:/other-clone/.git',
        originCommitSha: otherCloneSha,
        originCommitSubject: 'unpushed other clone commit'
      },
      makeThreadInput('wt2:other-clone')
    )
    const siblingCreated = await classifyInlineChatAnchorForCreate({
      repoIdentity: identity,
      filePath: 'shared.ts',
      viewTarget: { kind: 'commit', commitSha: siblingSha },
      range: r(2, 1, 2, 10),
      selectedRawText: 'y-sibling'
    })
    db.createAnchorAndThread(siblingCreated, makeThreadInput('wt2:sibling'))

    const defaultView = await resolveAtWt(db, repoDir, 'shared.ts', headSha)
    expect(defaultView.hasHiddenNonAncestorUnanchored).toBe(true)
    expect(defaultView.unanchored).toHaveLength(1)
    expect(defaultView.unanchored[0].originCommitSha).toBe(gcMissingSha)
    expect(defaultView.unanchored[0].resolution).toEqual(unanchored('commit-missing'))

    const revealed = await resolveInlineChatAnchorsForFile({
      db,
      workspaceRoot: repoDir,
      filePath: 'shared.ts',
      viewTarget: { kind: 'working-tree', headSha },
      includeNonAncestorUnanchored: true
    })
    expect(revealed.hasHiddenNonAncestorUnanchored).toBe(false)
    expect(revealed.unanchored.map((a) => a.originCommitSha).sort()).toEqual(
      [gcMissingSha, otherCloneSha, siblingSha].sort()
    )
  })

  it('clears cached ancestry results and notifies cache-invalidation listeners', async () => {
    const { repoDir, headSha: c1 } = initRepo({ 'a.ts': '1\n' })
    const c2 = commitFiles(repoDir, { 'a.ts': '2\n' }, 'c2')
    let execCount = 0
    const countingExec: NonNullable<Parameters<typeof isGitCommitAncestor>[3]>['gitExec'] = (
      args,
      opts
    ) => {
      execCount += 1
      return Promise.resolve({ stdout: runGit(args, opts.cwd), stderr: '' })
    }
    const listenerEvents: (readonly string[] | null | undefined)[] = []
    const unsubscribe = registerInlineChatAnchorCacheInvalidationListener((paths) => {
      listenerEvents.push(paths)
    })
    try {
      const opts = { repoCommonDirKey: `git:${repoDir}`, gitExec: countingExec, useCache: true }
      expect(await isGitCommitAncestor(repoDir, c1!, c2, opts)).toBe(true)
      expect(await isGitCommitAncestor(repoDir, c1!, c2, opts)).toBe(true)
      expect(execCount).toBe(1)
      invalidateGitStatusReads([repoDir])
      expect(await isGitCommitAncestor(repoDir, c1!, c2, opts)).toBe(true)
      invalidateGitReadCaches()
      expect(await isGitCommitAncestor(repoDir, c1!, c2, opts)).toBe(true)
      expect(execCount).toBe(3)
      expect(listenerEvents).toEqual([[repoDir], undefined])
    } finally {
      unsubscribe()
    }
  })
})

describe('non-Git folder workspace anchors & cross-platform host path resolution', () => {
  it('relocates shifted folder anchors via 3-line context and never teleports across blocks sharing identical contextAfter', async () => {
    const folderDir = makeTempDir('orca-ic-folder-')
    const baseBody =
      'if (alpha) {\n  return value\n}\nsharedAfter1\nsharedAfter2\n' +
      'if (beta) {\n  return value\n}\nsharedAfter1\nsharedAfter2\n'
    writeRepoFile(folderDir, 'doc.md', baseBody)

    const identity = await resolveInlineChatRepoIdentity(folderDir, 'doc.md')
    if (identity.kind !== 'folder') {
      throw new Error(`Expected folder identity, got ${identity.kind}`)
    }
    const db = makeDb()
    const classified = await classifyInlineChatAnchorForCreate({
      repoIdentity: identity,
      filePath: 'doc.md',
      viewTarget: { kind: 'folder' },
      range: r(7, 3, 7, 15),
      selectedRawText: 'return value'
    })
    expect(classified.anchorKind).toBe('folder')
    expect(classified.remoteKeys).toEqual([])
    expect(classified.contextBefore).toBe('sharedAfter1\nsharedAfter2\nif (beta) {')
    expect(classified.contextAfter).toBe('}\nsharedAfter1\nsharedAfter2')
    db.createAnchorAndThread(classified, makeThreadInput('wt2:folder'))

    // Insert 3 lines at top -> shifts from line 7 to line 10 cleanly.
    const resolveDoc = () =>
      resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: folderDir,
        filePath: 'doc.md',
        viewTarget: { kind: 'folder' },
        currentWorktreeKey: 'wt2:folder'
      })
    writeRepoFile(folderDir, 'doc.md', `top1\ntop2\ntop3\n${baseBody}`)
    expect((await resolveDoc()).anchored[0]?.resolution).toEqual(anchored(10, 3, 10, 15))

    // Edit beta's target while alpha keeps identical contextAfter ('}\nsharedAfter1\nsharedAfter2') -> MUST NOT teleport!
    writeRepoFile(
      folderDir,
      'doc.md',
      `top1\ntop2\ntop3\nif (alpha) {\n  return value\n}\nsharedAfter1\nsharedAfter2\nif (beta) {\n  return updatedValue\n}\nsharedAfter1\nsharedAfter2\n`
    )
    const edited = await resolveDoc()
    expect(edited.anchored).toHaveLength(0)
    expect(edited.unanchored[0]?.resolution).toEqual(unanchored('folder-content-changed'))
  })

  it('resolves WSL POSIX roots on win32 and preserves literal backslashes on POSIX roots', () => {
    expect(
      resolveHostDiskFilePath('/home/user/repo', 'src/a.ts', {
        wslDistro: 'Ubuntu',
        platform: 'win32'
      })
    ).toBe('\\\\wsl.localhost\\Ubuntu\\home\\user\\repo\\src\\a.ts')

    expect(
      resolveHostDiskFilePath('/tmp/dir\\with\\backslash', 'src/a.ts', {
        platform: 'linux'
      })
    ).toBe('/tmp/dir\\with\\backslash/src/a.ts')
  })
})
