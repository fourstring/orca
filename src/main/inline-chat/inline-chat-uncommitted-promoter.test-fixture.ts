import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import type { RuntimeStore } from '../runtime/construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { createBotUsageLimitHoldChecker } from '../workspaces/cleanup/workspace-cleanup-bot-usage-limit'
import { decideWorkspaceCleanups } from '../workspaces/cleanup/workspace-cleanup-removal-step'
import { buildCleanupHoldSuite } from './inline-chat-trunk-keep-alive.test-fixture'
import {
  classifyInlineChatAnchorForCreate,
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile,
  type InlineChatPromoteUncommittedHook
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
import { promoteUncommittedInlineChatAnchors } from './inline-chat-uncommitted-promoter'

export { GIT_AVAILABLE } from './inline-chat-trunk-keep-alive.test-fixture'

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
const openDatabases: { dispose: () => Promise<void> }[] = []
let sessionCounter = 0

export async function cleanupPromoterTestAfterEach(): Promise<void> {
  await Promise.all(openDatabases.splice(0).map((entry) => entry.dispose()))
  closeInlineChatDbStores()
  invalidateInlineChatRepoIdentityCache()
  invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
}

export function cleanupPromoterTestAfterAll(): void {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
}

export function runGit(args: string[], cwd: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANGUAGE: 'en' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return execFileSync('git', [...GIT_CONFIG_ARGS, ...args], { cwd, encoding: 'utf8', env }).trim()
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

export const r = (startLine: number, startCol: number, endLine: number, endCol: number) => ({
  startLine,
  startCol,
  endLine,
  endCol
})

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

export async function createPromoterTestRepo(
  files?: Record<string, string>,
  options: { message?: string; db?: InlineChatDatabaseClient; worktreeKey?: string } = {}
) {
  const repoDir = mkdtempSync(join(tmpdir(), 'orca-ic-promoter-'))
  tempRoots.push(repoDir)
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
  const headSha = files ? commitFiles(repoDir, files, options.message ?? 'initial commit') : null
  const db =
    options.db ??
    (await (async () => {
      const { client, db: created } = await openInProcessInlineChatDatabase(':memory:')
      openDatabases.push({
        dispose: async () => {
          await created.close()
          client.dispose()
        }
      })
      return created
    })())
  const defaultWt = options.worktreeKey ?? 'wt2:main'

  return {
    db,
    repoDir,
    headSha,
    git: (args: string[]) => runGit(args, repoDir),
    write: (relPath: string, content: string | Buffer) => writeRepoFile(repoDir, relPath, content),
    commit: (nextFiles: Record<string, string | Buffer>, msg: string) =>
      commitFiles(repoDir, nextFiles, msg),
    amend: (relPath: string, content: string, msg: string) => {
      writeRepoFile(repoDir, relPath, content)
      runGit(['add', relPath], repoDir)
      runGit(['commit', '--amend', '-m', msg], repoDir)
      return runGit(['rev-parse', 'HEAD'], repoDir)
    },
    identity: (filePath: string) => resolveGitIdentity(repoDir, filePath),
    draft: async (
      filePath: string,
      baseSha: string | null,
      line: number,
      text: string,
      extra: {
        startCol?: number
        worktreeKey?: string
        source?: 'working-tree' | 'index'
        mdBlockLine?: number
      } = {}
    ) => {
      const startCol = extra.startCol ?? 1
      const wt = extra.worktreeKey ?? defaultWt
      const classified = await classifyInlineChatAnchorForCreate({
        repoIdentity: await resolveGitIdentity(repoDir, filePath),
        filePath,
        viewTarget: { kind: extra.source ?? 'working-tree', headSha: baseSha },
        range: r(line, startCol, line, startCol + text.length),
        selectedRawText: text,
        ownerWorktreeKey: wt,
        mdBlockStartLine: extra.mdBlockLine ?? null,
        mdBlockEndLine: extra.mdBlockLine ?? null
      })
      expect(classified.anchorKind).toBe('uncommitted')
      return db.createAnchorAndThread(classified, makeThreadInput(wt))
    },
    reanchor: async (
      anchorId: string,
      filePath: string,
      baseSha: string | null,
      line: number,
      text: string,
      updatedAt?: number
    ) => {
      const classified = await classifyInlineChatAnchorForCreate({
        repoIdentity: await resolveGitIdentity(repoDir, filePath),
        filePath,
        viewTarget: { kind: 'working-tree', headSha: baseSha },
        range: r(line, 1, line, text.length + 1),
        selectedRawText: text,
        ownerWorktreeKey: defaultWt
      })
      const mutated = await db.reanchorAnchor({
        anchorId,
        remoteKeys: classified.remoteKeys,
        anchorKind: 'uncommitted',
        uncommittedSource: 'working-tree',
        baseCommitSha: baseSha,
        ownerWorktreeKey: defaultWt,
        anchorFilePath: filePath,
        startLine: line,
        startCol: 1,
        endLine: line,
        endCol: text.length + 1,
        selectedRawText: text,
        selectedLinesSha256: classified.selectedLinesSha256,
        contextBefore: classified.contextBefore,
        contextAfter: classified.contextAfter,
        ...(updatedAt !== undefined ? { updatedAt } : {})
      })
      return mutated!.anchor
    },
    resolve: (
      filePath: string,
      targetHeadSha: string | null,
      extra: {
        worktreeKey?: string
        viewKind?: 'working-tree' | 'index'
        promoter?: InlineChatPromoteUncommittedHook
      } = {}
    ) =>
      resolveInlineChatAnchorsForFile({
        db,
        workspaceRoot: repoDir,
        filePath,
        viewTarget: { kind: extra.viewKind ?? 'working-tree', headSha: targetHeadSha },
        currentWorktreeKey: extra.worktreeKey ?? defaultWt,
        hooks: { promoteUncommitted: extra.promoter ?? promoteUncommittedInlineChatAnchors }
      })
  }
}

export const assertAllCleanupViewsUnverified = (store: AgentSessionRecordStore) =>
  assertCleanupViews(store, 'unverified')

export async function assertCleanupViews(
  store: AgentSessionRecordStore,
  expected: 'waiting' | 'none' | 'unverified',
  change?: () => Promise<void>,
  includeUnscoped = false
) {
  const { repo, targets, candidates } =
    expected === 'unverified' && !includeUnscoped
      ? buildCleanupHoldSuite()
      : buildCleanupHoldSuite('c:\\repo\\x')
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal RuntimeStore for usage-limit checker.
  const runtimeStore = {
    getRepos: () => [repo],
    getSettings: () => ({}),
    getProjects: () => []
  } as unknown as RuntimeStore
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: idle runtime stub for decideWorkspaceCleanups.
  const runtime = {
    listTerminals: async () => ({ terminals: [], truncated: false }),
    getLocalProvider: () => ({ listProcesses: async () => [] })
  } as unknown as OrcaRuntimeService
  const base = {
    getRecord: store.getRecord,
    listVisibleSessionIds: store.listVisibleSessionIds,
    listBackgroundSessionIds: store.listBackgroundSessionIds,
    isSessionTabVisible: store.isSessionTabVisible,
    isSessionInBackground: store.isSessionInBackground,
    listWorkspaceSessions: store.listWorkspaceSessions,
    isSessionUnreadable: store.isSessionUnreadable,
    hasUnreadableOpenHoldForWorkspace: store.hasUnreadableOpenHoldForWorkspace
  }
  const subscribed = { ...base, onRecordsChanged: store.onRecordsChanged }
  const views = [subscribed, store, base]
  const unscoped = { ...base, hasUnreadableOpenHoldForWorkspace: undefined }
  const fallback = { ...unscoped, onRecordsChanged: store.onRecordsChanged }
  const keyed = { ...fallback, conversationsKeyedBy: store.conversationsKeyedBy }
  const extra = [unscoped, fallback, keyed]
  for (const view of includeUnscoped ? [...views, ...extra] : views) {
    const checker = createBotUsageLimitHoldChecker({
      store: runtimeStore,
      getHost: () => ({
        deps: { store: view },
        usageLimitContinue: { readCleanupUsageLimitWait: async () => 'waiting' }
      })
    })
    try {
      if (view === subscribed && change) {
        expect(await checker.checkWorkspace({ ...targets[0]!, repo })).toBe('none')
        await change()
      }
      const checks = await Promise.all(targets.map((t) => checker.checkWorkspace({ ...t, repo })))
      expect(checks).toEqual(targets.map(() => expected))
      const options = { store: runtimeStore, usageLimitChecker: checker }
      const res = await decideWorkspaceCleanups(runtime, candidates, 1e10, options)
      const cause = expected === 'waiting' ? 'bot-work-active' : 'bot-storage-unverified'
      const decision = expected === 'none' ? { action: 'delete' } : { action: 'keep', cause }
      expect(res).toEqual(targets.map(() => ({ ...decision, reason: 'merged' })))
    } finally {
      checker.dispose()
    }
  }
}
