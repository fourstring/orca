import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'
import {
  classifyInlineChatAnchorForCreate,
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile,
  type InlineChatPromoteUncommittedHook
} from './inline-chat-anchor-resolver'
import { openInlineChatDatabase, type InlineChatDatabase } from './inline-chat-database'
import {
  invalidateInlineChatRepoIdentityCache,
  resolveInlineChatRepoIdentity,
  type InlineChatGitRepoIdentity
} from './inline-chat-repo-identity'
import { promoteUncommittedInlineChatAnchors } from './inline-chat-uncommitted-promoter'

export const GIT_AVAILABLE = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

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

const tempRoots: string[] = []
const openDatabases: InlineChatDatabase[] = []
let sessionCounter = 0

export function cleanupPromoterTestAfterEach(): void {
  for (const db of openDatabases.splice(0)) {
    db.close()
  }
  invalidateInlineChatRepoIdentityCache()
  invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
}

export function cleanupPromoterTestAfterAll(): void {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
}

export function makeDb(): InlineChatDatabase {
  const db = openInlineChatDatabase(':memory:')
  openDatabases.push(db)
  return db
}

export function runGit(args: string[], cwd: string): string {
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

export function writeRepoFile(repoDir: string, relPath: string, content: string | Buffer): void {
  const absPath = join(repoDir, ...relPath.split('/'))
  mkdirSync(join(absPath, '..'), { recursive: true })
  writeFileSync(absPath, content)
}

export function commitFiles(
  repoDir: string,
  files: Record<string, string | Buffer>,
  msg: string
): string {
  for (const [relPath, content] of Object.entries(files)) {
    writeRepoFile(repoDir, relPath, content)
  }
  runGit(['add', '--', ...Object.keys(files)], repoDir)
  runGit(['commit', '-m', msg], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

export function amendFile(repoDir: string, relPath: string, content: string, msg: string): string {
  writeRepoFile(repoDir, relPath, content)
  runGit(['add', relPath], repoDir)
  runGit(['commit', '--amend', '-m', msg], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

export const anchoredRange = (
  currentStartLine: number,
  currentStartCol: number,
  currentEndLine: number,
  currentEndCol: number
) => ({
  kind: 'anchored' as const,
  currentStartLine,
  currentStartCol,
  currentEndLine,
  currentEndCol
})

export function initRepo(
  files?: Record<string, string>,
  message = 'initial commit'
): { repoDir: string; headSha: string | null } {
  const repoDir = mkdtempSync(join(tmpdir(), 'orca-ic-promoter-'))
  tempRoots.push(repoDir)
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
  return { repoDir, headSha: files ? commitFiles(repoDir, files, message) : null }
}

export async function resolveGitIdentity(
  repoDir: string,
  filePath: string
): Promise<InlineChatGitRepoIdentity> {
  const identity = await resolveInlineChatRepoIdentity(repoDir, filePath)
  if (identity.kind !== 'git') {
    throw new Error(`Expected git identity, got ${identity.kind}`)
  }
  return identity
}

export const r = (startLine: number, startCol: number, endLine: number, endCol: number) => ({
  startLine,
  startCol,
  endLine,
  endCol
})

export function makeThreadInput(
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

export async function createUncommittedAnchor(params: {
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

export async function reanchorUncommittedAt(params: {
  db: InlineChatDatabase
  repoDir: string
  anchorId: string
  filePath: string
  headSha: string | null
  range: ReturnType<typeof r>
  selectedRawText: string
  worktreeKey?: string
  updatedAt?: number
}) {
  const worktreeKey = params.worktreeKey ?? 'wt2:main'
  const identity = await resolveGitIdentity(params.repoDir, params.filePath)
  const classified = await classifyInlineChatAnchorForCreate({
    repoIdentity: identity,
    filePath: params.filePath,
    viewTarget: { kind: 'working-tree', headSha: params.headSha },
    range: params.range,
    selectedRawText: params.selectedRawText,
    ownerWorktreeKey: worktreeKey
  })
  return params.db.reanchorAnchor({
    anchorId: params.anchorId,
    remoteKeys: classified.remoteKeys,
    anchorKind: 'uncommitted',
    uncommittedSource: 'working-tree',
    baseCommitSha: params.headSha,
    ownerWorktreeKey: worktreeKey,
    anchorFilePath: params.filePath,
    startLine: params.range.startLine,
    startCol: params.range.startCol,
    endLine: params.range.endLine,
    endCol: params.range.endCol,
    selectedRawText: params.selectedRawText,
    selectedLinesSha256: classified.selectedLinesSha256,
    contextBefore: classified.contextBefore,
    contextAfter: classified.contextAfter,
    ...(params.updatedAt !== undefined ? { updatedAt: params.updatedAt } : {})
  })!.anchor
}

export function resolveWithPromoter(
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
