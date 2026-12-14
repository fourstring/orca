import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyInlineChatAnchorForCreate,
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile,
  type InlineChatKeepAliveOnTrunkHook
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
import { keepAliveInlineChatAnchorsOnTrunk } from './inline-chat-trunk-keep-alive'
import type { Repo } from '../../shared/repository/repo-types'
import { getDefaultWorkspaceCleanupRules } from '../../shared/workspace-cleanup/workspace-cleanup-policy'
import type { WorkspaceCleanupWorkspace } from '../workspaces/cleanup/workspace-cleanup-run-evidence'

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

export const EMPTY_PREDICATES = {
  headAncestorShas: new Set<string>(),
  branchReachableShas: new Set<string>(),
  evaluatedTrackingShas: new Map<string, string>()
}

const tempRoots: string[] = []
const openDatabases: { dispose: () => Promise<void> }[] = []
let sessionCounter = 0

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

export async function makeDb(now?: () => number): Promise<InlineChatDatabaseClient> {
  const { client, db } = await openInProcessInlineChatDatabase(':memory:', now ? { now } : {})
  openDatabases.push({
    dispose: async () => {
      await db.close()
      client.dispose()
    }
  })
  return db
}

export async function cleanupKeepAliveTestCase(): Promise<void> {
  await Promise.all(openDatabases.splice(0).map((entry) => entry.dispose()))
  closeInlineChatDbStores()
  invalidateInlineChatRepoIdentityCache()
  invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
}

export function cleanupKeepAliveTempDirs(): void {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
}

export function runGit(args: string[], cwd: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANGUAGE: 'en' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return execFileSync('git', [...GIT_CONFIG_ARGS, ...args], {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

export function runGitAllowFailure(args: string[], cwd: string): boolean {
  try {
    runGit(args, cwd)
    return true
  } catch {
    return false
  }
}

export function commitFiles(
  repoDir: string,
  files: Record<string, string>,
  message: string
): string {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(repoDir, ...relPath.split('/'))
    mkdirSync(join(absPath, '..'), { recursive: true })
    writeFileSync(absPath, content)
  }
  runGit(['add', '--', ...Object.keys(files)], repoDir)
  runGit(['commit', '-m', message], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

export function initRepo(files: Record<string, string>, branch = 'main'): string {
  const repoDir = makeTempDir('orca-ic-keepalive-')
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], repoDir)
  commitFiles(repoDir, files, 'initial commit')
  return repoDir
}

export function pruneUnreachableObjects(repoDir: string): void {
  runGit(['reflog', 'expire', '--expire=now', '--all'], repoDir)
  runGit(['gc', '--prune=now'], repoDir)
}

export const commitExists = (repoDir: string, sha: string): boolean =>
  runGitAllowFailure(['cat-file', '-e', `${sha}^{commit}`], repoDir)

export async function resolveGitIdentity(
  repoDir: string,
  filePath: string
): Promise<InlineChatGitRepoIdentity> {
  const identity = await resolveInlineChatRepoIdentity(repoDir, filePath, { useCache: false })
  if (identity.kind !== 'git') {
    throw new Error(`Expected git identity, got ${identity.kind}`)
  }
  return identity
}

export async function createAnchor(
  db: InlineChatDatabaseClient,
  repoDir: string,
  filePath: string,
  range: [number, number, number, number],
  selectedRawText: string,
  worktreeKey = 'wt2:main'
): Promise<{ anchorId: string; originCommitSha: string; identity: InlineChatGitRepoIdentity }> {
  const headSha = runGit(['rev-parse', 'HEAD'], repoDir)
  const identity = await resolveGitIdentity(repoDir, filePath)
  const [startLine, startCol, endLine, endCol] = range
  const classified = await classifyInlineChatAnchorForCreate({
    repoIdentity: identity,
    filePath,
    viewTarget: { kind: 'working-tree', headSha },
    range: { startLine, startCol, endLine, endCol },
    selectedRawText,
    ownerWorktreeKey: worktreeKey
  })
  sessionCounter += 1
  const created = await db.createAnchorAndThread(classified, {
    sessionId: `session-ka-${sessionCounter}`,
    forkKind: 'root',
    originWorkspaceId: 'ws-ka',
    originWorktreeIdentityKey: worktreeKey,
    title: `Thread ${sessionCounter}`
  })
  return { anchorId: created.anchor.id, originCommitSha: headSha, identity }
}

export async function setupSquashMergedMain(
  db: InlineChatDatabaseClient,
  filePath: string,
  baseContent: string,
  featContent: string,
  range: [number, number, number, number],
  selectedRawText: string
) {
  const repoDir = initRepo({ [filePath]: baseContent })
  runGit(['checkout', '-b', 'feat-src'], repoDir)
  const featureSha = commitFiles(repoDir, { [filePath]: featContent }, 'feat-src')
  const anchor = await createAnchor(db, repoDir, filePath, range, selectedRawText)
  runGit(['checkout', 'main'], repoDir)
  runGit(['merge', '--squash', 'feat-src'], repoDir)
  runGit(['commit', '-m', 'squash feat-src'], repoDir)
  return {
    repoDir,
    featureSha,
    mainSha: runGit(['rev-parse', 'HEAD'], repoDir),
    anchor,
    repoKey: anchor.identity.repoCommonDirKey
  }
}

export const resolveWt = (
  db: InlineChatDatabaseClient,
  workspaceRoot: string,
  filePath: string,
  headSha: string | null,
  hook: InlineChatKeepAliveOnTrunkHook = keepAliveInlineChatAnchorsOnTrunk,
  extra?: Partial<Parameters<typeof resolveInlineChatAnchorsForFile>[0]>
) =>
  resolveInlineChatAnchorsForFile({
    db,
    workspaceRoot,
    filePath,
    viewTarget: { kind: 'working-tree', headSha },
    hooks: { keepAliveOnTrunk: hook },
    ...extra
  })

export async function seedTracking(
  db: InlineChatDatabaseClient,
  anchorId: string,
  repoCommonDirKey: string,
  branchRef: string,
  trackingCommitSha: string,
  trackingFilePath: string,
  lines: [number, number],
  updatedAt: number
): Promise<void> {
  await db.upsertTrunkTracking(
    {
      anchorId,
      repoCommonDirKey,
      branchRef,
      trackingCommitSha,
      trackingFilePath,
      trackingStartLine: lines[0],
      trackingEndLine: lines[1],
      updatedAt
    },
    EMPTY_PREDICATES
  )
}

export function createDanglingCommits(
  repoDir: string,
  baseSha: string,
  count: number,
  returnBranch: string,
  prefix = 'tmp-dangling'
): string[] {
  const shas: string[] = []
  for (let i = 1; i <= count; i += 1) {
    runGit(['checkout', '-b', `${prefix}-${i}`, baseSha], repoDir)
    shas.push(commitFiles(repoDir, { [`${prefix}-${i}.txt`]: `${i}\n` }, `${prefix} ${i}`))
  }
  runGit(['checkout', returnBranch], repoDir)
  for (let i = 1; i <= count; i += 1) {
    runGit(['branch', '-D', `${prefix}-${i}`], repoDir)
  }
  return shas
}

export const anchored = (sL: number, sC: number, eL: number, eC: number) => ({
  kind: 'anchored' as const,
  currentStartLine: sL,
  currentStartCol: sC,
  currentEndLine: eL,
  currentEndCol: eC
})

export const gitExitError = (code: number, message: string): Error & { code: number } =>
  Object.assign(new Error(message), { code })

export function buildCleanupHoldSuite(): {
  repo: Repo
  targets: { worktreeId: string; path: string }[]
  candidates: WorkspaceCleanupWorkspace[]
} {
  const repo: Repo = { id: 'repo', path: 'C:/Repo', displayName: 'r', badgeColor: '#0', addedAt: 0 }
  const targets = [
    '\\\\wsl$\\Ubuntu\\home\\user\\repo',
    '\\\\wsl.localhost\\Ubuntu\\home\\user\\repo',
    '//wsl.localhost/ubuntu/home/user/repo',
    '\\\\?\\UNC\\wsl$\\Ubuntu\\home\\user\\repo',
    '\\\\wsl$\\Debian\\home\\user\\repo',
    'C:/Repo/Other'
  ].map((path) => ({ worktreeId: `repo::${path}`, path }))
  const rules = { ...getDefaultWorkspaceCleanupRules(), merged: { enabled: true } }
  const candidates: WorkspaceCleanupWorkspace[] = targets.map((t) => ({
    ref: { ...t, repoId: 'repo', repoName: 'r', displayName: 'f', branch: 'f' },
    repo,
    policy: { source: 'global', inactiveActionSupported: false, rules },
    input: {
      reasons: ['merged'],
      blockers: [],
      lastActivityAt: 0,
      git: { clean: true, upstreamAhead: 0, upstreamBehind: 0, checkedAt: 1e10 }
    },
    paneAgentStates: new Map(),
    removing: false,
    identity: `id:${t.worktreeId}`,
    folderSiblings: [],
    localFolderKey: null,
    findPairedHeldFolders: async () => new Set(),
    readPairedFolderChildren: async () => ({ complete: true, children: [] })
  }))
  return { repo, targets, candidates }
}

const [r14A, r14C, r14D, r14E, r14F] = ['1', '3', '4', '5', '6'].map(
  (n) => `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`
)
export const R14_TAB_CHATS = { a: r14A, c: r14C, d: r14D, e: r14E, f: r14F }
export const r14TabRows = (
  enc: (id: string, ws: string, distro: string | null) => string
): [string, string][] => [
  [r14A, enc(r14A, 'repo::\\\\wsl$\\Ubuntu\\home\\user\\repo', 'Ubuntu')],
  [r14C, enc(r14C, 'repo::C:/Repo/Other', null)],
  [r14D, enc(r14D, 'repo::C:/Repo/Other', null)]
]
