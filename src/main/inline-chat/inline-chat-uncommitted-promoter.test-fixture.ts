import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import type Database from '../sqlite/sync-database'
import type { AgentSessionStoreCommand } from '../runtime/agent-session/records/agent-session-store-command'
import { JournalForkStages } from '../native-chat/agent-session-journal/journal-fork-stages'
import { JournalSqlBatch } from '../native-chat/agent-session-journal/journal-sql-batch'
import { JournalSqlCommand } from '../native-chat/agent-session-journal/journal-sql-command'
import { applyJournalSqlWriteRequest } from '../native-chat/agent-session-journal/journal-sql-write-request'
import type { AgentSessionRecordStore } from '../runtime/agent-session/records/agent-session-record-store'
import type { RuntimeStore } from '../runtime/construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { createBotUsageLimitHoldChecker } from '../workspaces/cleanup/workspace-cleanup-bot-usage-limit'
import { decideWorkspaceCleanups } from '../workspaces/cleanup/workspace-cleanup-removal-step'
import {
  buildCleanupHoldSuite,
  makeDb,
  makeTempDir,
  runGit
} from './inline-chat-trunk-keep-alive.test-fixture'
import {
  classifyInlineChatAnchorForCreate,
  resolveInlineChatAnchorsForFile,
  type InlineChatPromoteUncommittedHook
} from './inline-chat-anchor-resolver'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import { resolveInlineChatRepoIdentity } from './inline-chat-repo-identity'
import { promoteUncommittedInlineChatAnchors } from './inline-chat-uncommitted-promoter'

export {
  anchored as anchoredRange,
  GIT_AVAILABLE,
  cleanupKeepAliveTestCase as cleanupPromoterTestAfterEach,
  cleanupKeepAliveTempDirs as cleanupPromoterTestAfterAll,
  runGit
} from './inline-chat-trunk-keep-alive.test-fixture'
let sessionCounter = 0

export function writeRepoFile(repoDir: string, relPath: string, content: string | Buffer): void {
  const absPath = join(repoDir, ...relPath.split('/'))
  mkdirSync(join(absPath, '..'), { recursive: true })
  writeFileSync(absPath, content)
}

type RepoFiles = Record<string, string | Buffer>
export function commitFiles(repoDir: string, files: RepoFiles, msg: string): string {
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

export async function resolveGitIdentity(repoDir: string, filePath: string) {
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
  const repoDir = makeTempDir('orca-ic-promoter-')
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
  const headSha = files ? commitFiles(repoDir, files, options.message ?? 'initial commit') : null
  const db = options.db ?? (await makeDb())
  const defaultWt = options.worktreeKey ?? 'wt2:main'

  return {
    db,
    repoDir,
    headSha,
    git: (args: string[]) => runGit(args, repoDir),
    write: (relPath: string, content: string | Buffer) => writeRepoFile(repoDir, relPath, content),
    commit: (nextFiles: RepoFiles, msg: string) => commitFiles(repoDir, nextFiles, msg),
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
        ...r(line, 1, line, text.length + 1),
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

export function spySelectPlans(db: Database) {
  const rawPrepare = db.prepare.bind(db)
  const plans: string[] = []
  db.prepare = (sql) => {
    const stmt = rawPrepare(sql)
    if (!/^\s*SELECT\b/i.test(sql)) {
      return stmt
    }
    const inspect = (args: Parameters<typeof stmt.all>) => {
      const rows = rawPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args)
      plans.push(rows.map((row) => String(row.detail)).join(' | '))
    }
    return {
      get: (...args) => (inspect(args), stmt.get(...args)),
      all: (...args) => (inspect(args), stmt.all(...args)),
      run: (...args) => stmt.run(...args),
      iterate: (...args) => stmt.iterate(...args),
      setReadBigInts: (enabled) => stmt.setReadBigInts(enabled)
    }
  }
  return { rawPrepare, plans }
}

export async function runGuardedEffects(
  database: Database,
  groups: AgentSessionStoreCommand[][],
  afterApply?: (id: number) => void
) {
  const stateDirectory = '/state'
  const forks = new JournalForkStages(database, stateDirectory)
  const context = {
    database,
    forks,
    stateDirectory,
    executor: new JournalSqlCommand(database, stateDirectory, forks),
    legacyCustody: undefined,
    destinationCurrent: () => true
  }
  const requests = groups.map((commands, id) => {
    const effects = commands.map((command) => ({
      kind: 'store' as const,
      mutation: { input: { kind: 'command' as const, command } }
    }))
    return { id, command: { type: 'effects' as const, effects } }
  })
  const { outcomes } = await new JournalSqlBatch(database).run(requests, async (request) => {
    const result = await applyJournalSqlWriteRequest(context, request)
    afterApply?.(request.id)
    return result.type === 'effects' ? result.results : []
  })
  return outcomes.flatMap((outcome) => (outcome.committed ? outcome.value : [outcome.error]))
}

export async function assertCleanupViews(
  store: AgentSessionRecordStore,
  expected: 'waiting' | 'none' | 'unverified',
  change?: () => Promise<void>,
  includeUnscoped = false,
  initial: 'none' | 'unverified' = 'none'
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
  const checkers = (includeUnscoped ? [...views, ...extra] : views).map((view) =>
    createBotUsageLimitHoldChecker({
      store: runtimeStore,
      getHost: () => ({
        deps: { store: view },
        usageLimitContinue: { readCleanupUsageLimitWait: async () => 'waiting' }
      })
    })
  )
  try {
    if (change) {
      for (const checker of checkers) {
        expect(await checker.checkWorkspace({ ...targets[0]!, repo })).toBe(initial)
      }
      await change()
    }
    for (const checker of checkers) {
      const checks = await Promise.all(targets.map((t) => checker.checkWorkspace({ ...t, repo })))
      expect(checks).toEqual(targets.map(() => expected))
      const options = { store: runtimeStore, usageLimitChecker: checker }
      const res = await decideWorkspaceCleanups(runtime, candidates, 1e10, options)
      const cause = expected === 'waiting' ? 'bot-work-active' : 'bot-storage-unverified'
      const decision = expected === 'none' ? { action: 'delete' } : { action: 'keep', cause }
      expect(res).toEqual(targets.map(() => ({ ...decision, reason: 'merged' })))
    }
  } finally {
    checkers.forEach((checker) => checker.dispose())
  }
}
