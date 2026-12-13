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
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import {
  closeInlineChatDbStores,
  openInProcessInlineChatDatabase
} from './db-worker/inline-chat-db-worker.test-fixture'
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
const closeDatabases: (() => Promise<void>)[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

async function makeDb(): Promise<InlineChatDatabaseClient> {
  const { client, db } = await openInProcessInlineChatDatabase(':memory:')
  closeDatabases.push(() => db.close().finally(() => client.dispose()))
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
  db: InlineChatDatabaseClient,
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
  db: InlineChatDatabaseClient,
  workspaceRoot: string,
  filePath: string,
  headSha: string | null,
  extra?: Partial<Parameters<typeof resolveInlineChatAnchorsForFile>[0]>
) =>
  resolveInlineChatAnchorsForFile({
    db,
    workspaceRoot,
    filePath,
    viewTarget: { kind: 'working-tree', headSha },
    ...extra
  })

const wtClassifier =
  (
    repoIdentity: InlineChatGitRepoIdentity,
    headSha: string | null,
    ownerWorktreeKey = 'wt2:main'
  ) =>
  (
    filePath: string,
    range: ReturnType<typeof r>,
    selectedRawText: string,
    extra?: Partial<Parameters<typeof classifyInlineChatAnchorForCreate>[0]>
  ) =>
    classifyInlineChatAnchorForCreate({
      repoIdentity,
      filePath,
      viewTarget: { kind: 'working-tree', headSha },
      range,
      selectedRawText,
      ownerWorktreeKey,
      ...extra
    })

const classifyCommit = (
  repoIdentity: InlineChatGitRepoIdentity,
  filePath: string,
  commitSha: string,
  range: ReturnType<typeof r>,
  selectedRawText: string
) =>
  classifyInlineChatAnchorForCreate({
    repoIdentity,
    filePath,
    viewTarget: { kind: 'commit', commitSha },
    range,
    selectedRawText
  })

afterEach(async () => {
  await Promise.all(closeDatabases.splice(0).map((close) => close()))
  closeInlineChatDbStores()
  invalidateInlineChatRepoIdentityCache()
  invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
})

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
})

describeWithGit(
  '§4.3 creation classification (commit, uncommitted, dirty, binary, index, unborn)',
  () => {
    it('rejects a stale selection when the working tree or index changes without a new HEAD', async () => {
      const { repoDir, headSha } = initRepo({ 'doc.md': '😀cached\ndocument\n' })
      const classify = wtClassifier(await resolveGitIdentity(repoDir, 'doc.md'), headSha)
      const selection = r(1, 3, 2, 4)
      const text = 'cached\r\ndoc'
      const index = { viewTarget: { kind: 'index' as const, headSha } }
      writeRepoFile(repoDir, 'doc.md', '😀newest\r\ndocument\r\n')
      await expect(classify('doc.md', selection, text)).rejects.toThrow(/selection/i)
      expect((await classify('doc.md', selection, text, index)).anchorKind).toBe('commit')
      await expect(classify('doc.md', r(1, 2, 2, 4), text, index)).rejects.toThrow(/selection/i)
      runGit(['add', 'doc.md'], repoDir)
      await expect(classify('doc.md', selection, text, index)).rejects.toThrow(/selection/i)
    })

    it('classifies clean and shifted untouched dirty working-tree selections (full & hunks) as commit anchors mapped to HEAD', async () => {
      const { repoDir, headSha } = initRepo(
        {
          'src/app.ts': 'line1\nline2\nline3\nline4\nline5\n',
          'src/blocks.ts': 'fn alpha() {\n  a()\n}\nfn beta() {\n  b()\n}\n'
        },
        'feat: initial app'
      )
      const identity = await resolveGitIdentity(repoDir, 'src/app.ts')
      const classify = wtClassifier(identity, headSha)

      const clean = await classify('src/app.ts', r(2, 1, 3, 6), 'line2\nline3')
      expect(clean).toMatchObject({
        anchorKind: 'commit',
        originCommitSha: headSha,
        originCommitSubject: 'feat: initial app',
        startLine: 2,
        endLine: 3,
        contextBefore: 'line1',
        contextAfter: 'line4\nline5'
      })
      expect(clean.originCommitTimestamp).toBeGreaterThan(0)

      const dirtyFull = await classify('src/app.ts', r(4, 2, 5, 6), 'ine2\nline3', {
        dirtyBuffer: {
          kind: 'full',
          content: 'unsavedA\nunsavedB\nline1\nline2\nline3\nline4\nline5\n'
        }
      })
      expect(dirtyFull).toMatchObject({
        anchorKind: 'commit',
        startLine: 2,
        startCol: 2,
        endLine: 3,
        selectedLinesSha256: clean.selectedLinesSha256
      })

      writeRepoFile(repoDir, 'src/app.ts', 'diskTop\nline1\nline2\nline3\nline4\nline5\n')
      const dirtyHunks = await classify('src/app.ts', r(5, 1, 6, 6), 'line2\nline3', {
        dirtyBuffer: {
          kind: 'hunks',
          hunks: [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 }],
          selectedLines: ['line2', 'line3'],
          contextBefore: 'bufTop2\ndiskTop\nline1',
          contextAfter: 'line4\nline5'
        }
      })
      expect(dirtyHunks).toMatchObject({
        anchorKind: 'commit',
        startLine: 2,
        endLine: 3,
        selectedLinesSha256: clean.selectedLinesSha256
      })

      // Stale-base oversized hunks on a repeated line (`}`) must fall back to uncommitted when disk context changed.
      writeRepoFile(repoDir, 'src/blocks.ts', 'fn beta() {\n  b()\n}\nfn alpha() {\n  a()\n}\n')
      const staleRepeatedHunks = await classify('src/blocks.ts', r(3, 1, 3, 2), '}', {
        dirtyBuffer: {
          kind: 'hunks',
          hunks: [],
          selectedLines: ['}'],
          contextBefore: 'fn alpha() {\n  a()',
          contextAfter: 'fn beta() {\n  b()\n}'
        }
      })
      expect(staleRepeatedHunks.anchorKind).toBe('uncommitted')
    })

    it('classifies added/edited lines, literal U+FFFD, unborn/orphaned anchors, and rejects NUL/invalid-UTF-8 binary inputs', async () => {
      const { repoDir, headSha } = initRepo({ 'src/edit.ts': 'a\nb\nc\n' })
      const identity = await resolveGitIdentity(repoDir, 'src/edit.ts')
      const classify = wtClassifier(identity, headSha)

      writeRepoFile(repoDir, 'src/edit.ts', 'a\nb-modified\nc\n')
      expect(await classify('src/edit.ts', r(2, 1, 2, 11), 'b-modified')).toMatchObject({
        anchorKind: 'uncommitted',
        uncommittedSource: 'working-tree',
        baseCommitSha: headSha
      })

      const editedHunks = await classify('src/edit.ts', r(1, 1, 1, 9), 'brandNew', {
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
      const lossyDirty = await classify('src/edit.ts', r(1, 1, 1, 2), 'a', {
        dirtyBuffer: { kind: 'full', content: 'a\nb\nc\uFFFD\n' }
      })
      expect(lossyDirty.anchorKind).toBe('uncommitted')

      // NUL-bearing binary buffers & invalid UTF-8 buffers fail fast consistently across view targets.
      writeRepoFile(repoDir, 'bin/nul.dat', Buffer.from('a\0b\nc\n', 'utf8'))
      writeRepoFile(repoDir, 'bin/bad.dat', Buffer.from([0x61, 0x0a, 0xff, 0xfe, 0x0a]))
      await Promise.all(
        (
          [
            ['bin/nul.dat', undefined],
            ['bin/bad.dat', undefined],
            ['src/edit.ts', { kind: 'full' as const, content: 'a\0b\n' }]
          ] as const
        ).map(([filePath, dirtyBuffer]) =>
          expect(
            classify(filePath, r(1, 1, 1, 2), 'a', dirtyBuffer ? { dirtyBuffer } : undefined)
          ).rejects.toThrow(/binary|UTF-8|NUL/i)
        )
      )

      // Unborn repository (0 commits) -> uncommitted with baseCommitSha: null, resolves & honors orphaned.
      const unborn = initRepo()
      writeRepoFile(unborn.repoDir, 'fresh.ts', 'one\ntwo\nthree\n')
      const unbornClassify = wtClassifier(
        await resolveGitIdentity(unborn.repoDir, 'fresh.ts'),
        null,
        'wt2:unborn'
      )
      const unbornClassified = await unbornClassify('fresh.ts', r(2, 1, 2, 4), 'two')
      expect(unbornClassified).toMatchObject({ anchorKind: 'uncommitted', baseCommitSha: null })

      const db = await makeDb()
      const { anchor: unbornAnchor } = await db.createAnchorAndThread(
        unbornClassified,
        makeThreadInput('wt2:unborn')
      )
      writeRepoFile(unborn.repoDir, 'fresh.ts', 'zero\none\ntwo\nthree\n')
      const wtOpt = { currentWorktreeKey: 'wt2:unborn' }
      expect(
        (await resolveAtWt(db, unborn.repoDir, 'fresh.ts', null, wtOpt)).anchored[0]?.resolution
      ).toEqual(anchored(3, 1, 3, 4))

      await db.markUncommittedAnchorOrphaned(unbornAnchor.id)
      const orphanedResolved = await resolveAtWt(db, unborn.repoDir, 'fresh.ts', null, wtOpt)
      expect(orphanedResolved.anchored).toHaveLength(0)
      expect(orphanedResolved.unanchored[0]?.resolution).toEqual(unanchored('uncommitted-modified'))
    })

    it('distinguishes index (:0:<path>) vs working-tree during creation and resolves cross-source uncommitted anchors', async () => {
      const { repoDir, headSha } = initRepo({ 'src/staged.ts': 'l1\nl2\nl3\nl4\n' })
      const classify = wtClassifier(await resolveGitIdentity(repoDir, 'src/staged.ts'), headSha)

      writeRepoFile(repoDir, 'src/staged.ts', 'stagedTop\nl1\nl2\nl3-staged\nl4\n')
      runGit(['add', 'src/staged.ts'], repoDir)

      const idxTarget = { viewTarget: { kind: 'index' as const, headSha } }
      const indexUntouched = await classify('src/staged.ts', r(3, 1, 3, 3), 'l2', idxTarget)
      expect(indexUntouched).toMatchObject({ anchorKind: 'commit', startLine: 2 })

      const indexEdited = await classify('src/staged.ts', r(4, 1, 4, 10), 'l3-staged', idxTarget)
      expect(indexEdited).toMatchObject({ anchorKind: 'uncommitted', uncommittedSource: 'index' })

      const db = await makeDb()
      await db.createAnchorAndThread(indexUntouched, makeThreadInput('wt2:main'))
      await db.createAnchorAndThread(indexEdited, makeThreadInput('wt2:main'))
      const wtOpt = { currentWorktreeKey: 'wt2:main' }

      // Identical disk content: index-sourced uncommitted anchor anchors cleanly in working-tree view.
      const wtMatching = await resolveAtWt(db, repoDir, 'src/staged.ts', headSha, wtOpt)
      expect(wtMatching.anchored).toHaveLength(2)
      expect(wtMatching.anchored.find((a) => a.uncommittedSource === 'index')?.resolution).toEqual(
        anchored(4, 1, 4, 10)
      )

      // Diverged disk content: index-sourced anchor surfaces in unanchored (never dropped), and wt-sourced in index view too.
      writeRepoFile(repoDir, 'src/staged.ts', 'stagedTop\nl1\nl2-wt\nl3-wt\nl4\n')
      const wtEdited = await classify('src/staged.ts', r(3, 1, 3, 6), 'l2-wt')
      expect(wtEdited).toMatchObject({
        anchorKind: 'uncommitted',
        uncommittedSource: 'working-tree'
      })
      await db.createAnchorAndThread(wtEdited, makeThreadInput('wt2:main'))

      const indexView = await resolveAtWt(db, repoDir, 'src/staged.ts', headSha, {
        ...wtOpt,
        ...idxTarget
      })
      expect(indexView.anchored).toHaveLength(2)
      expect(indexView.anchored.find((a) => a.anchorKind === 'commit')?.resolution).toEqual(
        anchored(3, 1, 3, 3)
      )
      expect(indexView.unanchored).toHaveLength(1)
      expect(indexView.unanchored[0]).toMatchObject({
        uncommittedSource: 'working-tree',
        resolution: unanchored('uncommitted-modified')
      })

      const wtDiverged = await resolveAtWt(db, repoDir, 'src/staged.ts', headSha, wtOpt)
      expect(wtDiverged.anchored).toHaveLength(1)
      expect(wtDiverged.anchored[0].uncommittedSource).toBe('working-tree')
      expect(wtDiverged.unanchored.find((a) => a.anchorKind === 'commit')?.resolution).toEqual(
        unanchored('modified-in-working-tree')
      )
      expect(
        wtDiverged.unanchored.find((a) => a.uncommittedSource === 'index')?.resolution
      ).toEqual(unanchored('uncommitted-modified'))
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
      const db = await makeDb()
      const identity = await resolveGitIdentity(repoDir, 'src/core.ts')

      const emptyResult = await resolveAtWt(db, repoDir, 'src/core.ts', c1, {
        repoIdentity: identity,
        gitOptions: {
          gitExec: () => Promise.reject(new Error('Should not run git when repo has 0 anchors'))
        }
      })
      expect(emptyResult.anchored).toEqual([])

      await db.createAnchorAndThread(
        await classifyCommit(identity, 'src/core.ts', c1!, r(2, 1, 2, 5), 'beta'),
        makeThreadInput()
      )

      const c2 = commitFiles(
        repoDir,
        { 'src/core.ts': 'h1\nh2\nh3\nalpha\nbeta\ngamma\ndelta\n' },
        'c2'
      )
      expect((await resolveAtCommit(db, repoDir, 'src/core.ts', c2)).anchored[0]).toMatchObject({
        isFromHistoricalCommit: true,
        originCommitSubject: 'c1: base',
        resolution: anchored(5, 1, 5, 5)
      })

      const c3 = commitFiles(
        repoDir,
        { 'src/core.ts': 'h1\nh2\nh3\nalpha\nbeta-edited\ngamma\ndelta\n' },
        'c3'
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
        { '.gitattributes': '*.txt -diff\n', 'notes.txt': 'l1\nl2\nl3\ntarget-line\nl5\nl6\nl7\n' },
        'base notes'
      )
      runGit(['config', 'diff.interHunkContext', '10'], repoDir)
      runGit(['config', 'log.showSignature', 'true'], repoDir)

      const meta = await readCommitMetadata(repoDir, c1!)
      expect(meta?.subject).toBe('base notes')
      expect(meta?.timestamp).toBeGreaterThan(0)

      const identity = await resolveGitIdentity(repoDir, 'notes.txt')
      const db = await makeDb()
      await db.createAnchorAndThread(
        await classifyCommit(identity, 'notes.txt', c1!, r(4, 1, 4, 12), 'target-line'),
        makeThreadInput()
      )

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
      const db = await makeDb()

      const classifySpecial = wtClassifier(identity, c1)
      const specialCreated = await Promise.all(
        (
          [
            ['-dashed.ts', 'b'],
            ['dir/foo..bar.ts', 'm2']
          ] as const
        ).map(([filePath, selected]) =>
          classifySpecial(filePath, r(2, 1, 2, selected.length + 1), selected)
        )
      )
      for (const created of specialCreated) {
        await db.createAnchorAndThread(created, makeThreadInput())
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
      await db.createAnchorAndThread(
        await classifyCommit(identity, 'dir/foo:bar.ts', cc1, r(2, 1, 2, 2), 'q'),
        makeThreadInput()
      )
      expect(
        (await resolveAtCommit(db, repoDir, 'dir/foo:bar.ts', cc2)).anchored[0]?.resolution
      ).toEqual(anchored(4, 1, 4, 2))
    })

    it('isolates same-remote submodule uncommitted anchors & paths, falls back to origin, and skips dropped keepAlive', async () => {
      const { repoDir: superDir, headSha: superHead } = initRepo({ 'README.md': 'r1\nr2\n' })
      runGit(['remote', 'add', 'origin', 'https://github.com/org/same-remote.git'], superDir)
      const subDir = join(superDir, 'libs', 'sub')
      mkdirSync(subDir, { recursive: true })
      runGit(['init'], subDir)
      runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], subDir)
      runGit(['remote', 'add', 'origin', 'https://github.com/org/same-remote.git'], subDir)
      const subHead = commitFiles(
        subDir,
        { 'README.md': 'r1\nr2\n', 'src/foo.ts': 's1\ns2\ns3\n', 'src/other.ts': 'o1\n' },
        'sub init'
      )

      const db = await makeDb()
      const [superIdentity, subIdentityOther] = await Promise.all([
        resolveGitIdentity(superDir, 'README.md'),
        resolveGitIdentity(superDir, 'libs/sub/src/other.ts')
      ])

      // Same remote + same worktreeKey + identical dirty README.md: superproject uncommitted anchor MUST NOT leak into submodule.
      writeRepoFile(superDir, 'README.md', 'r1\nr2-dirty\n')
      writeRepoFile(subDir, 'README.md', 'r1\nr2-dirty\n')
      const superUncommitted = await wtClassifier(superIdentity, superHead, 'wt2:shared')(
        'README.md',
        r(2, 1, 2, 9),
        'r2-dirty',
        { workspaceRoot: superDir }
      )
      const { anchor: superAnchor } = await db.createAnchorAndThread(
        superUncommitted,
        makeThreadInput('wt2:shared')
      )

      const subReadmeResolved = await resolveAtWt(db, superDir, 'libs/sub/README.md', subHead, {
        currentWorktreeKey: 'wt2:shared',
        hooks: {
          promoteUncommitted: async (ctx) => {
            for (const a of ctx.activeUncommittedAnchors) {
              await db.markUncommittedAnchorOrphaned(a.id)
            }
          }
        }
      })
      expect(subReadmeResolved.anchored).toHaveLength(0)
      expect(subReadmeResolved.unanchored).toHaveLength(0)
      expect(
        (await db.listActiveUncommittedAnchorsForWorktree('wt2:shared')).map((a) => a.id)
      ).toEqual([superAnchor.id])

      const subCreated = await wtClassifier(subIdentityOther, subHead, 'wt2:shared')(
        'libs/sub/src/foo.ts',
        r(2, 1, 2, 3),
        's2',
        { workspaceRoot: superDir }
      )
      expect(subCreated.anchorFilePath).toBe('src/foo.ts')
      const { anchor: subAnchor } = await db.createAnchorAndThread(
        subCreated,
        makeThreadInput('wt2:shared')
      )

      const trackingCtx = {
        headAncestorShas: new Set<string>(),
        branchReachableShas: new Set<string>(),
        evaluatedTrackingShas: new Map<string, string>()
      }
      const upsertSubTracking = (branchRef: string, sha: string, filePath: string, line: number) =>
        db.upsertTrunkTracking(
          {
            anchorId: subAnchor.id,
            repoCommonDirKey: subIdentityOther.repoCommonDirKey,
            branchRef,
            trackingCommitSha: sha,
            trackingFilePath: filePath,
            trackingStartLine: line,
            trackingEndLine: line
          },
          trackingCtx
        )
      // Dead tracking row -> MUST fall back to originCommitSha instead of reporting commit-missing.
      await upsertSubTracking('refs/heads/main', 'deadbeef'.repeat(5), 'src/foo.ts', 2)

      const keepAliveWithBranch =
        (overrideBranch?: string): InlineChatAnchorResolverHooks['keepAliveOnTrunk'] =>
        async (ctx) => {
          for (const c of ctx.candidates) {
            const ref = overrideBranch ?? ctx.currentBranchRef
            if (ref) {
              await upsertSubTracking(
                ref,
                ctx.targetCommitSha,
                c.resolvedFilePath,
                c.resolvedStartLine
              )
            }
          }
        }

      // Pre-resolved identity from sibling file `libs/sub/src/other.ts` must resolve `libs/sub/src/foo.ts` -> `src/foo.ts`.
      const subResolved = await resolveAtWt(db, superDir, 'libs/sub/src/foo.ts', subHead, {
        currentWorktreeKey: 'wt2:shared',
        repoIdentity: subIdentityOther,
        hooks: {
          discoverRenamedPaths: (ctx) =>
            Promise.resolve({
              knownPaths: ctx.initialKnownPaths,
              excludedAnchorIds: new Set(),
              renameLimitExceeded: true,
              renameLookupTimedOut: false
            }),
          keepAliveOnTrunk: keepAliveWithBranch()
        }
      })
      expect(subResolved).toMatchObject({ renameLimitExceeded: true })
      expect(subResolved.anchored).toHaveLength(1)
      expect(
        (await db.listTrunkTrackingForAnchor(subAnchor.id, subIdentityOther.repoCommonDirKey))[0]
          ?.trackingCommitSha
      ).toBe(subHead)

      // Dropping all threads via projectThread must prevent dead anchors from updating keepAlive tracking.
      const dropped = await resolveAtWt(db, superDir, 'libs/sub/src/foo.ts', subHead, {
        repoIdentity: subIdentityOther,
        projectThread: () => null,
        hooks: { keepAliveOnTrunk: keepAliveWithBranch('refs/heads/dropped-sentinel') }
      })
      expect(dropped.anchored).toHaveLength(0)
      expect(
        (await db.listTrunkTrackingForAnchor(subAnchor.id, subIdentityOther.repoCommonDirKey)).map(
          (t) => t.branchRef
        )
      ).toEqual(['refs/heads/main'])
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
    const db = await makeDb()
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
    await db.createAnchorAndThread(
      {
        ...baseMissingRow,
        repoCommonDirKey: identity.repoCommonDirKey,
        originCommitSha: gcMissingSha,
        originCommitSubject: 'local pruned'
      },
      makeThreadInput()
    )
    await db.createAnchorAndThread(
      {
        ...baseMissingRow,
        repoCommonDirKey: 'git:/other-clone/.git',
        originCommitSha: otherCloneSha,
        originCommitSubject: 'other clone'
      },
      makeThreadInput('wt2:other-clone')
    )
    await db.createAnchorAndThread(
      await classifyCommit(identity, 'shared.ts', siblingSha, r(2, 1, 2, 10), 'y-sibling'),
      makeThreadInput('wt2:sibling')
    )

    const defaultView = await resolveAtWt(db, repoDir, 'shared.ts', headSha)
    expect(defaultView.hasHiddenNonAncestorUnanchored).toBe(true)
    expect(defaultView.unanchored).toHaveLength(1)
    expect(defaultView.unanchored[0]).toMatchObject({
      originCommitSha: gcMissingSha,
      resolution: unanchored('commit-missing')
    })

    const revealed = await resolveAtWt(db, repoDir, 'shared.ts', headSha, {
      includeNonAncestorUnanchored: true
    })
    expect(revealed.hasHiddenNonAncestorUnanchored).toBe(false)
    expect(revealed.unanchored.map((a) => a.originCommitSha).sort()).toEqual(
      [gcMissingSha, otherCloneSha, siblingSha].sort()
    )
  })

  it('evicts mutable negative cache entries on git invalidation while preserving immutable positive facts', async () => {
    const { repoDir: upstreamDir, headSha: c1 } = initRepo({ 'a.ts': '1\n' }, 'c1')
    const cloneDir = makeTempDir('orca-ic-clone-')
    runGit(['clone', upstreamDir, cloneDir], cloneDir)
    const c2 = commitFiles(upstreamDir, { 'a.ts': '2\n' }, 'c2')

    const listenerEvents: (readonly string[] | null | undefined)[] = []
    const unsubscribe = registerInlineChatAnchorCacheInvalidationListener((paths) => {
      listenerEvents.push(paths)
    })
    try {
      const opts = { repoCommonDirKey: `git:${cloneDir}`, useCache: true }
      expect(await readCommitMetadata(cloneDir, c2, opts)).toBeNull()

      runGit(['fetch', 'origin'], cloneDir)
      invalidateGitStatusReads([cloneDir])
      expect((await readCommitMetadata(cloneDir, c2, opts))?.subject).toBe('c2')
      expect(await isGitCommitAncestor(cloneDir, c1!, c2, opts)).toBe(true)

      invalidateGitReadCaches()
      const rejectingOpts = {
        ...opts,
        gitExec: () => Promise.reject(new Error('Expected immutable cache hit'))
      }
      expect((await readCommitMetadata(cloneDir, c2, rejectingOpts))?.subject).toBe('c2')
      expect(await isGitCommitAncestor(cloneDir, c1!, c2, rejectingOpts)).toBe(true)
      expect(listenerEvents).toEqual([[cloneDir], undefined])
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
    const db = await makeDb()
    const selection = {
      repoIdentity: identity,
      filePath: 'doc.md',
      viewTarget: { kind: 'folder' as const },
      range: r(7, 3, 7, 15),
      selectedRawText: 'return value'
    }
    const classified = await classifyInlineChatAnchorForCreate(selection)
    expect(classified.anchorKind).toBe('folder')
    expect(classified.remoteKeys).toEqual([])
    expect(classified.contextBefore).toBe('sharedAfter1\nsharedAfter2\nif (beta) {')
    expect(classified.contextAfter).toBe('}\nsharedAfter1\nsharedAfter2')
    await db.createAnchorAndThread(classified, makeThreadInput('wt2:folder'))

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
    await expect(classifyInlineChatAnchorForCreate(selection)).rejects.toThrow(/selection/i)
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
