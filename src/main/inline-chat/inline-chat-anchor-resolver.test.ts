import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  invalidateGitReadCaches,
  invalidateGitStatusReads
} from '../git/source-control/git-read-cache-invalidation'
import {
  classifyInlineChatAnchorForCreate,
  computeSelectedLinesFingerprint,
  invalidateInlineChatAnchorResolverCaches,
  isGitCommitAncestor,
  resolveInlineChatAnchorsForFile,
  type InlineChatAnchorResolverHooks
} from './inline-chat-anchor-resolver'
import { openInlineChatDatabase, type InlineChatDatabase } from './inline-chat-database'
import {
  invalidateInlineChatRepoIdentityCache,
  resolveInlineChatRepoIdentity,
  type InlineChatFolderRepoIdentity,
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

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANGUAGE: 'en' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return env
}

function runGit(args: string[], cwd: string, input?: string): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test User',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.autocrlf=false',
      ...args
    ],
    { cwd, encoding: 'utf8', env: cleanGitEnv(), ...(input !== undefined ? { input } : {}) }
  ).trim()
}

function writeRepoFile(repoDir: string, relPath: string, content: string | Buffer): void {
  const absPath = join(repoDir, ...relPath.split('/'))
  mkdirSync(join(absPath, '..'), { recursive: true })
  if (typeof content === 'string') {
    writeFileSync(absPath, content, 'utf8')
  } else {
    writeFileSync(absPath, content)
  }
}

function initRepo(
  files?: Record<string, string>,
  message = 'initial commit'
): {
  repoDir: string
  headSha: string | null
} {
  const repoDir = makeTempDir('orca-ic-resolver-')
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
  if (!files) {
    return { repoDir, headSha: null }
  }
  for (const [relPath, content] of Object.entries(files)) {
    writeRepoFile(repoDir, relPath, content)
  }
  runGit(['add', '--', ...Object.keys(files)], repoDir)
  runGit(['commit', '-m', message], repoDir)
  return { repoDir, headSha: runGit(['rev-parse', 'HEAD'], repoDir) }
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

async function resolveFolderIdentity(
  folderDir: string,
  filePath: string
): Promise<InlineChatFolderRepoIdentity> {
  const identity = await resolveInlineChatRepoIdentity(folderDir, filePath)
  if (identity.kind !== 'folder') {
    throw new Error(`Expected folder identity, got ${identity.kind}`)
  }
  return identity
}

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
  '§4.3 creation classification (commit, uncommitted, dirty buffers, index, unborn)',
  () => {
    it('classifies clean and shifted untouched dirty working-tree selections (full & hunks) as commit anchors mapped to HEAD', async () => {
      const { repoDir, headSha } = initRepo(
        { 'src/app.ts': 'line1\nline2\nline3\nline4\nline5\n' },
        'feat: initial app'
      )
      const identity = await resolveGitIdentity(repoDir, 'src/app.ts')

      // Clean working-tree selection -> commit anchor at HEAD
      const clean = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/app.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: { startLine: 2, startCol: 1, endLine: 3, endCol: 6 },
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

      // Dirty buffer (kind: 'full') inserts 2 lines above -> untouched selection maps back to HEAD lines 2..3
      const dirtyFull = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/app.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: { startLine: 4, startCol: 2, endLine: 5, endCol: 6 },
        selectedRawText: 'ine2\nline3',
        ownerWorktreeKey: 'wt2:main',
        dirtyBuffer: {
          kind: 'full',
          content: 'unsavedA\nunsavedB\nline1\nline2\nline3\nline4\nline5\n'
        }
      })
      expect(dirtyFull.anchorKind).toBe('commit')
      expect(dirtyFull.originCommitSha).toBe(headSha)
      expect(dirtyFull.startLine).toBe(2)
      expect(dirtyFull.startCol).toBe(2)
      expect(dirtyFull.endLine).toBe(3)
      expect(dirtyFull.endCol).toBe(6)
      expect(dirtyFull.selectedLinesSha256).toBe(clean.selectedLinesSha256)

      // Disk shifts +1 line, unsaved buffer (kind: 'hunks') shifts +2 more lines -> reverse maps both stages back to HEAD lines 2..3
      writeRepoFile(repoDir, 'src/app.ts', 'diskTop\nline1\nline2\nline3\nline4\nline5\n')
      const dirtyHunks = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/app.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: { startLine: 5, startCol: 1, endLine: 6, endCol: 6 },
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
      expect(dirtyHunks.originCommitSha).toBe(headSha)
      expect(dirtyHunks.startLine).toBe(2)
      expect(dirtyHunks.endLine).toBe(3)
      expect(dirtyHunks.selectedLinesSha256).toBe(clean.selectedLinesSha256)
    })

    it('classifies added/edited lines, lossy U+FFFD inputs, and unborn repos as uncommitted', async () => {
      const { repoDir, headSha } = initRepo({ 'src/edit.ts': 'a\nb\nc\n' })
      const identity = await resolveGitIdentity(repoDir, 'src/edit.ts')

      // Edited line on disk -> uncommitted working-tree
      writeRepoFile(repoDir, 'src/edit.ts', 'a\nb-modified\nc\n')
      const editedDisk = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/edit.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 11 },
        selectedRawText: 'b-modified',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(editedDisk.anchorKind).toBe('uncommitted')
      expect(editedDisk.uncommittedSource).toBe('working-tree')
      expect(editedDisk.baseCommitSha).toBe(headSha)
      expect(editedDisk.originCommitSha).toBeNull()

      // Unsaved line added in dirtyBuffer hunks -> uncommitted working-tree
      const editedHunks = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/edit.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 9 },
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
      expect(editedHunks.uncommittedSource).toBe('working-tree')
      expect(editedHunks.baseCommitSha).toBe(headSha)

      // U+FFFD replacement character in dirty buffer -> conservatively uncommitted even on untouched line 1
      const lossyDirty = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/edit.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 2 },
        selectedRawText: 'a',
        ownerWorktreeKey: 'wt2:main',
        dirtyBuffer: { kind: 'full', content: 'a\nb\nc\uFFFD\n' }
      })
      expect(lossyDirty.anchorKind).toBe('uncommitted')
      expect(lossyDirty.baseCommitSha).toBe(headSha)

      // Unborn repository (0 commits) -> uncommitted with baseCommitSha: null and resolves cleanly
      const unborn = initRepo()
      writeRepoFile(unborn.repoDir, 'fresh.ts', 'one\ntwo\nthree\n')
      const unbornIdentity = await resolveGitIdentity(unborn.repoDir, 'fresh.ts')
      const unbornClassified = await classifyInlineChatAnchorForCreate({
        repoIdentity: unbornIdentity,
        filePath: 'fresh.ts',
        viewTarget: { kind: 'working-tree', headSha: null },
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 4 },
        selectedRawText: 'two',
        ownerWorktreeKey: 'wt2:unborn'
      })
      expect(unbornClassified.anchorKind).toBe('uncommitted')
      expect(unbornClassified.baseCommitSha).toBeNull()
      expect(unbornClassified.uncommittedSource).toBe('working-tree')

      const db = makeDb()
      const { anchor: unbornAnchor } = db.createAnchorAndThread(
        unbornClassified,
        makeThreadInput('wt2:unborn')
      )
      writeRepoFile(unborn.repoDir, 'fresh.ts', 'zero\none\ntwo\nthree\n')
      const unbornResolved = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: unborn.repoDir,
        filePath: 'fresh.ts',
        viewTarget: { kind: 'working-tree', headSha: null },
        currentWorktreeKey: 'wt2:unborn'
      })
      expect(unbornResolved.anchored[0]?.resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 3,
        currentStartCol: 1,
        currentEndLine: 3,
        currentEndCol: 4
      })

      db.markUncommittedAnchorOrphaned(unbornAnchor.id)
      const orphanedResolved = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: unborn.repoDir,
        filePath: 'fresh.ts',
        viewTarget: { kind: 'working-tree', headSha: null },
        currentWorktreeKey: 'wt2:unborn'
      })
      expect(orphanedResolved.anchored).toHaveLength(0)
      expect(orphanedResolved.unanchored[0]?.resolution).toEqual({
        kind: 'unanchored',
        reason: 'uncommitted-modified'
      })
    })

    it('distinguishes index (:0:<path>) vs working-tree during creation and resolution', async () => {
      const { repoDir, headSha } = initRepo({ 'src/staged.ts': 'l1\nl2\nl3\nl4\n' })
      const identity = await resolveGitIdentity(repoDir, 'src/staged.ts')

      // Stage an insertion at line 1 and an edit at line 3; then make a further unstaged edit on disk.
      writeRepoFile(repoDir, 'src/staged.ts', 'stagedTop\nl1\nl2\nl3-staged\nl4\n')
      runGit(['add', 'src/staged.ts'], repoDir)
      writeRepoFile(repoDir, 'src/staged.ts', 'stagedTop\nl1\nl2-wt\nl3-staged\nl4\n')

      // On Index view: line 3 is untouched 'l2' (shifted from HEAD line 2) -> commit anchor at HEAD line 2
      const indexUntouched = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'index', headSha },
        range: { startLine: 3, startCol: 1, endLine: 3, endCol: 3 },
        selectedRawText: 'l2',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(indexUntouched.anchorKind).toBe('commit')
      expect(indexUntouched.originCommitSha).toBe(headSha)
      expect(indexUntouched.startLine).toBe(2)

      // On Index view: line 4 is 'l3-staged' -> uncommitted(index)
      const indexEdited = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'index', headSha },
        range: { startLine: 4, startCol: 1, endLine: 4, endCol: 10 },
        selectedRawText: 'l3-staged',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(indexEdited.anchorKind).toBe('uncommitted')
      expect(indexEdited.uncommittedSource).toBe('index')

      // On Working-tree view: line 3 is 'l2-wt' -> uncommitted(working-tree)
      const wtEdited = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'working-tree', headSha },
        range: { startLine: 3, startCol: 1, endLine: 3, endCol: 6 },
        selectedRawText: 'l2-wt',
        ownerWorktreeKey: 'wt2:main'
      })
      expect(wtEdited.anchorKind).toBe('uncommitted')
      expect(wtEdited.uncommittedSource).toBe('working-tree')

      const db = makeDb()
      db.createAnchorAndThread(indexUntouched, makeThreadInput('wt2:main'))
      db.createAnchorAndThread(indexEdited, makeThreadInput('wt2:main'))
      db.createAnchorAndThread(wtEdited, makeThreadInput('wt2:main'))

      // Resolving Index view: commit anchor shifted to line 3 + index uncommitted anchor at line 4 (NO working-tree anchor)
      const indexView = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'index', headSha },
        currentWorktreeKey: 'wt2:main'
      })
      expect(indexView.anchored).toHaveLength(2)
      expect(indexView.unanchored).toHaveLength(0)
      expect(indexView.anchored.find((a) => a.anchorKind === 'commit')?.resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 3,
        currentStartCol: 1,
        currentEndLine: 3,
        currentEndCol: 3
      })
      expect(
        indexView.anchored.find((a) => a.anchorKind === 'uncommitted')?.uncommittedSource
      ).toBe('index')

      // Resolving Working-tree view: commit anchor unanchored ('modified-in-working-tree') + wt uncommitted anchor at line 3 (NO index anchor)
      const wtView = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'src/staged.ts',
        viewTarget: { kind: 'working-tree', headSha },
        currentWorktreeKey: 'wt2:main'
      })
      expect(wtView.anchored).toHaveLength(1)
      expect(wtView.anchored[0].uncommittedSource).toBe('working-tree')
      expect(wtView.unanchored).toHaveLength(1)
      expect(wtView.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'modified-in-working-tree'
      })
    })
  }
)

describeWithGit(
  'cross-commit resolution, .gitattributes -diff, special filenames, and hooks',
  () => {
    it('handles shift, modify, delete across commits plus zero-subprocess empty fast path', async () => {
      const { repoDir, headSha: c1 } = initRepo(
        { 'src/core.ts': 'alpha\nbeta\ngamma\ndelta\n' },
        'c1: base'
      )
      const db = makeDb()

      // Empty DB fast path: zero extra Git subprocesses after repo identity is resolved.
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
      expect(emptyResult.unanchored).toEqual([])
      expect(gitCalls).toBe(0)

      // Create anchor on line 2 ('beta') at c1
      const created = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'src/core.ts',
        viewTarget: { kind: 'commit', commitSha: c1! },
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 5 },
        selectedRawText: 'beta'
      })
      db.createAnchorAndThread(created, makeThreadInput())

      // c2 inserts 3 lines above -> shifts to line 5
      writeRepoFile(repoDir, 'src/core.ts', 'h1\nh2\nh3\nalpha\nbeta\ngamma\ndelta\n')
      runGit(['add', 'src/core.ts'], repoDir)
      runGit(['commit', '-m', 'c2: prepend header'], repoDir)
      const c2 = runGit(['rev-parse', 'HEAD'], repoDir)

      const atC2 = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'src/core.ts',
        viewTarget: { kind: 'commit', commitSha: c2 }
      })
      expect(atC2.anchored).toHaveLength(1)
      expect(atC2.anchored[0].isFromHistoricalCommit).toBe(true)
      expect(atC2.anchored[0].isAncestorCommit).toBe(true)
      expect(atC2.anchored[0].originCommitSha).toBe(c1)
      expect(atC2.anchored[0].originCommitSubject).toBe('c1: base')
      expect(atC2.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 5,
        currentStartCol: 1,
        currentEndLine: 5,
        currentEndCol: 5
      })

      // c3 modifies 'beta' -> modified-in-commit
      writeRepoFile(repoDir, 'src/core.ts', 'h1\nh2\nh3\nalpha\nbeta-edited\ngamma\ndelta\n')
      runGit(['add', 'src/core.ts'], repoDir)
      runGit(['commit', '-m', 'c3: edit beta'], repoDir)
      const c3 = runGit(['rev-parse', 'HEAD'], repoDir)

      const atC3 = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'src/core.ts',
        viewTarget: { kind: 'commit', commitSha: c3 }
      })
      expect(atC3.anchored).toHaveLength(0)
      expect(atC3.unanchored).toHaveLength(1)
      expect(atC3.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'modified-in-commit'
      })

      // c4 deletes src/core.ts -> deleted-in-commit
      runGit(['rm', 'src/core.ts'], repoDir)
      runGit(['commit', '-m', 'c4: delete core'], repoDir)
      const c4 = runGit(['rev-parse', 'HEAD'], repoDir)

      const atC4 = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'src/core.ts',
        viewTarget: { kind: 'commit', commitSha: c4 }
      })
      expect(atC4.anchored).toHaveLength(0)
      expect(atC4.unanchored).toHaveLength(1)
      expect(atC4.unanchored[0].resolution).toEqual({
        kind: 'unanchored',
        reason: 'deleted-in-commit'
      })
    })

    it('shifts accurately despite .gitattributes -diff via --text', async () => {
      const { repoDir, headSha: c1 } = initRepo({
        '.gitattributes': '*.txt -diff\n',
        'notes.txt': 'first\ntarget-line\nlast\n'
      })
      const identity = await resolveGitIdentity(repoDir, 'notes.txt')
      const db = makeDb()
      const created = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'notes.txt',
        viewTarget: { kind: 'commit', commitSha: c1! },
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 12 },
        selectedRawText: 'target-line'
      })
      db.createAnchorAndThread(created, makeThreadInput())

      writeRepoFile(repoDir, 'notes.txt', 'added1\nadded2\nfirst\ntarget-line\nlast\n')
      runGit(['add', 'notes.txt'], repoDir)
      runGit(['commit', '-m', 'shift notes'], repoDir)
      const c2 = runGit(['rev-parse', 'HEAD'], repoDir)

      const resolved = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'notes.txt',
        viewTarget: { kind: 'working-tree', headSha: c2 }
      })
      expect(resolved.anchored).toHaveLength(1)
      expect(resolved.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 4,
        currentStartCol: 1,
        currentEndLine: 4,
        currentEndCol: 12
      })
    })

    it('handles leading-dash and colon filenames safely across commits', async () => {
      const { repoDir, headSha: c1 } = initRepo({ '-dashed.ts': 'a\nb\nc\n' })
      const identity = await resolveGitIdentity(repoDir, '-dashed.ts')
      const db = makeDb()

      // Leading-dash file on real working tree across all OSes
      const dashCreated = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: '-dashed.ts',
        viewTarget: { kind: 'working-tree', headSha: c1 },
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 2 },
        selectedRawText: 'b'
      })
      db.createAnchorAndThread(dashCreated, makeThreadInput())

      writeRepoFile(repoDir, '-dashed.ts', 'top\na\nb\nc\n')
      runGit(['add', '--', '-dashed.ts'], repoDir)
      runGit(['commit', '-m', 'shift dashed'], repoDir)
      const c2 = runGit(['rev-parse', 'HEAD'], repoDir)

      const dashResolved = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: '-dashed.ts',
        viewTarget: { kind: 'working-tree', headSha: c2 }
      })
      expect(dashResolved.anchored).toHaveLength(1)
      expect(dashResolved.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 3,
        currentStartCol: 1,
        currentEndLine: 3,
        currentEndCol: 2
      })

      // Colon filename constructed in real Git object store (works on Windows NTFS too without checkout)
      const blob1 = runGit(['hash-object', '-w', '--stdin'], repoDir, 'p\nq\nr\n')
      const blob2 = runGit(['hash-object', '-w', '--stdin'], repoDir, 'x\ny\np\nq\nr\n')
      const subTree1 = runGit(['mktree'], repoDir, `100644 blob ${blob1}\tfoo:bar.ts\n`)
      const rootTree1 = runGit(['mktree'], repoDir, `040000 tree ${subTree1}\tdir\n`)
      const colonCommit1 = runGit(['commit-tree', rootTree1, '-m', 'colon c1'], repoDir)
      const subTree2 = runGit(['mktree'], repoDir, `100644 blob ${blob2}\tfoo:bar.ts\n`)
      const rootTree2 = runGit(['mktree'], repoDir, `040000 tree ${subTree2}\tdir\n`)
      const colonCommit2 = runGit(
        ['commit-tree', rootTree2, '-p', colonCommit1, '-m', 'colon c2'],
        repoDir
      )

      const colonCreated = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'dir/foo:bar.ts',
        viewTarget: { kind: 'commit', commitSha: colonCommit1 },
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 2 },
        selectedRawText: 'q'
      })
      db.createAnchorAndThread(colonCreated, makeThreadInput())

      const colonResolved = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'dir/foo:bar.ts',
        viewTarget: { kind: 'commit', commitSha: colonCommit2 }
      })
      expect(colonResolved.anchored).toHaveLength(1)
      expect(colonResolved.anchored[0].resolution).toEqual({
        kind: 'anchored',
        currentStartLine: 4,
        currentStartCol: 1,
        currentEndLine: 4,
        currentEndCol: 2
      })
    })

    it('falls back to origin when tracking commit is missing, and invokes G4 hooks in order', async () => {
      const { repoDir, headSha: c1 } = initRepo({ 'hooked.ts': 'a\nb\nc\n' })
      const identity = await resolveGitIdentity(repoDir, 'hooked.ts')
      const db = makeDb()
      const created = await classifyInlineChatAnchorForCreate({
        repoIdentity: identity,
        filePath: 'hooked.ts',
        viewTarget: { kind: 'commit', commitSha: c1! },
        range: { startLine: 2, startCol: 1, endLine: 2, endCol: 2 },
        selectedRawText: 'b'
      })
      const { anchor } = db.createAnchorAndThread(created, makeThreadInput())

      // Insert a dead tracking row pointing to a non-existent SHA; resolver MUST fall back to origin.
      const missingSha = 'deadbeef'.repeat(5)
      db.upsertTrunkTracking(
        {
          anchorId: anchor.id,
          repoCommonDirKey: identity.repoCommonDirKey,
          branchRef: 'refs/heads/main',
          trackingCommitSha: missingSha,
          trackingFilePath: 'hooked.ts',
          trackingStartLine: 2,
          trackingEndLine: 2
        },
        {
          headAncestorShas: new Set(),
          branchReachableShas: new Set(),
          evaluatedTrackingShas: new Map()
        }
      )

      const callOrder: string[] = []
      const hooks: InlineChatAnchorResolverHooks = {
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

      const result = await resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath: 'hooked.ts',
        viewTarget: { kind: 'working-tree', headSha: c1 },
        hooks
      })
      expect(result.anchored).toHaveLength(1)
      expect(result.renameLimitExceeded).toBe(true)
      expect(result.renameLookupTimedOut).toBe(false)
      expect(callOrder).toEqual(['rename:hooked.ts', 'keepAlive:1:refs/heads/main'])
    })
  }
)

describeWithGit('commit-missing bucketing (same-store vs cross-clone) & cache invalidation', () => {
  it('buckets same-store vs cross-clone commit-missing and non-ancestor sibling unanchored anchors', async () => {
    const { repoDir, headSha } = initRepo({ 'shared.ts': 'x\ny\nz\n' })
    runGit(['remote', 'add', 'origin', 'https://github.com/org/shared-repo.git'], repoDir)
    runGit(['checkout', '-b', 'sibling'], repoDir)
    writeRepoFile(repoDir, 'shared.ts', 'x\ny-sibling\nz\n')
    runGit(['add', 'shared.ts'], repoDir)
    runGit(['commit', '-m', 'sibling edit'], repoDir)
    const siblingSha = runGit(['rev-parse', 'HEAD'], repoDir)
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
      range: { startLine: 2, startCol: 1, endLine: 2, endCol: 10 },
      selectedRawText: 'y-sibling'
    })
    db.createAnchorAndThread(siblingCreated, makeThreadInput('wt2:sibling'))

    const defaultView = await resolveInlineChatAnchorsForFile({
      db,
      workspaceRoot: repoDir,
      filePath: 'shared.ts',
      viewTarget: { kind: 'working-tree', headSha }
    })
    expect(defaultView.anchored).toHaveLength(0)
    expect(defaultView.hasHiddenNonAncestorUnanchored).toBe(true)
    expect(defaultView.unanchored).toHaveLength(1)
    expect(defaultView.unanchored[0].originCommitSha).toBe(gcMissingSha)
    expect(defaultView.unanchored[0].isAncestorCommit).toBe(false)
    expect(defaultView.unanchored[0].resolution).toEqual({
      kind: 'unanchored',
      reason: 'commit-missing'
    })

    const withOtherBranches = await resolveInlineChatAnchorsForFile({
      db,
      workspaceRoot: repoDir,
      filePath: 'shared.ts',
      viewTarget: { kind: 'working-tree', headSha },
      includeNonAncestorUnanchored: true
    })
    expect(withOtherBranches.hasHiddenNonAncestorUnanchored).toBe(false)
    expect(withOtherBranches.unanchored).toHaveLength(3)
    expect(withOtherBranches.unanchored.map((a) => a.originCommitSha).sort()).toEqual(
      [gcMissingSha, otherCloneSha, siblingSha].sort()
    )
  })

  it('clears cached ancestry results through invalidateGitStatusReads and invalidateGitReadCaches', async () => {
    const { repoDir, headSha: c1 } = initRepo({ 'a.ts': '1\n' })
    writeRepoFile(repoDir, 'a.ts', '2\n')
    runGit(['add', 'a.ts'], repoDir)
    runGit(['commit', '-m', 'c2'], repoDir)
    const c2 = runGit(['rev-parse', 'HEAD'], repoDir)

    let execCount = 0
    const countingExec: NonNullable<Parameters<typeof isGitCommitAncestor>[3]>['gitExec'] = (
      args,
      opts
    ) => {
      execCount += 1
      return Promise.resolve({ stdout: runGit(args, opts.cwd), stderr: '' })
    }

    const opts = { repoCommonDirKey: `git:${repoDir}`, gitExec: countingExec, useCache: true }
    expect(await isGitCommitAncestor(repoDir, c1!, c2, opts)).toBe(true)
    expect(execCount).toBe(1)
    expect(await isGitCommitAncestor(repoDir, c1!, c2, opts)).toBe(true)
    expect(execCount).toBe(1)

    invalidateGitStatusReads([repoDir])
    expect(await isGitCommitAncestor(repoDir, c1!, c2, opts)).toBe(true)
    expect(execCount).toBe(2)

    invalidateGitReadCaches()
    expect(await isGitCommitAncestor(repoDir, c1!, c2, opts)).toBe(true)
    expect(execCount).toBe(3)
  })
})

describe('non-Git folder workspace anchor creation and relocation', () => {
  it('creates folder anchors, relocates shifted lines using hash + 3-line context, and marks edits folder-content-changed', async () => {
    const folderDir = makeTempDir('orca-ic-folder-')
    const baseBody = `section A\nif (alpha) {\n  return value\n}\ndivider\nif (beta) {\n  return value\n}\n`
    writeRepoFile(folderDir, 'doc.md', baseBody)

    const identity = await resolveFolderIdentity(folderDir, 'doc.md')
    const db = makeDb()
    const classified = await classifyInlineChatAnchorForCreate({
      repoIdentity: identity,
      filePath: 'doc.md',
      viewTarget: { kind: 'folder' },
      range: { startLine: 7, startCol: 3, endLine: 7, endCol: 15 },
      selectedRawText: 'return value'
    })
    expect(classified.anchorKind).toBe('folder')
    expect(classified.remoteKeys).toEqual([])
    expect(classified.contextBefore).toBe('}\ndivider\nif (beta) {')
    expect(classified.contextAfter).toBe('}')
    db.createAnchorAndThread(classified, makeThreadInput('wt2:folder'))

    // Insert 3 lines at top: duplicate 'return value' lines shift to 6 and 10; 3-line context disambiguates to line 10.
    writeRepoFile(folderDir, 'doc.md', `top1\ntop2\ntop3\n${baseBody}`)
    const shifted = await resolveInlineChatAnchorsForFile({
      db,
      workspaceRoot: folderDir,
      filePath: 'doc.md',
      viewTarget: { kind: 'folder' },
      currentWorktreeKey: 'wt2:folder'
    })
    expect(shifted.anchored).toHaveLength(1)
    expect(shifted.unanchored).toHaveLength(0)
    expect(shifted.anchored[0].selectedLinesSha256).toBe(classified.selectedLinesSha256)
    expect(shifted.anchored[0].resolution).toEqual({
      kind: 'anchored',
      currentStartLine: 10,
      currentStartCol: 3,
      currentEndLine: 10,
      currentEndCol: 15
    })

    // Edit target under if(beta) while duplicate under if(alpha) remains -> must NOT teleport, returns folder-content-changed.
    writeRepoFile(
      folderDir,
      'doc.md',
      `top1\ntop2\ntop3\nsection A\nif (alpha) {\n  return value\n}\ndivider\nif (beta) {\n  return updatedValue\n}\n`
    )
    const edited = await resolveInlineChatAnchorsForFile({
      db,
      workspaceRoot: folderDir,
      filePath: 'doc.md',
      viewTarget: { kind: 'folder' },
      currentWorktreeKey: 'wt2:folder'
    })
    expect(edited.anchored).toHaveLength(0)
    expect(edited.unanchored).toHaveLength(1)
    expect(edited.unanchored[0].resolution).toEqual({
      kind: 'unanchored',
      reason: 'folder-content-changed'
    })
  })
})
