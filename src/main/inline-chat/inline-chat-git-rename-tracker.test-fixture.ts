import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect } from 'vitest'
import type { AiVaultSession } from '../../shared/ai-vault/contracts/ai-vault-types'
import { R14_TAB_FIXTURE } from '../ai-vault/scanner-fixtures/session-scanner-test-fixtures'
import { openRawJournalDomainStore } from '../runtime/agent-session/records/agent-session-record-store-test-harness'
import type SyncDatabase from '../sqlite/sync-database'
import { R14_TAB_CHATS, r14TabRows } from './inline-chat-trunk-keep-alive.test-fixture'
import type { RuntimeStore } from '../runtime/construction/runtime-store-contract'
import { sweepDeletedWorkspaceChatHistory } from '../workspaces/cleanup/chat-history/deleted-workspace-chat-history'
import { R4_CODEX_ID } from './inline-chat-lifecycle-maintenance.test-fixture'
import {
  classifyInlineChatAnchorForCreate,
  invalidateInlineChatAnchorResolverCaches,
  resolveInlineChatAnchorsForFile
} from './inline-chat-anchor-resolver'
import type { InlineChatDatabaseClient } from './db-worker/inline-chat-db-client-interface'
import {
  closeInlineChatDbStores,
  openInProcessInlineChatDatabase
} from './db-worker/inline-chat-db-worker.test-fixture'
import {
  discoverInlineChatRenamedPaths,
  invalidateInlineChatRenameTrackerCaches
} from './inline-chat-git-rename-tracker'
import {
  invalidateInlineChatRepoIdentityCache,
  resolveInlineChatRepoIdentity
} from './inline-chat-repo-identity'

export const GIT_AVAILABLE = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const tempRoots: string[] = []
const openDatabases: { dispose: () => Promise<void> }[] = []

export async function makeDb(): Promise<InlineChatDatabaseClient> {
  const { client, db } = await openInProcessInlineChatDatabase(':memory:')
  openDatabases.push({
    dispose: async () => {
      await db.close()
      client.dispose()
    }
  })
  return db
}

const GIT_CONFIG_ARGS = [
  'user.name=Test User',
  'user.email=test@example.com',
  'commit.gpgsign=false',
  'core.autocrlf=false'
].flatMap((entry) => ['-c', entry])

export function runGit(args: string[], cwd: string, input?: string): string {
  const { GIT_DIR: _d, GIT_WORK_TREE: _w, GIT_INDEX_FILE: _i, ...rest } = process.env
  return execFileSync('git', [...GIT_CONFIG_ARGS, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...rest, LC_ALL: 'C', LANGUAGE: 'en' },
    ...(input !== undefined ? { input } : {})
  }).trim()
}

export function commitFiles(repoDir: string, files: Record<string, string>, msg: string): string {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(repoDir, ...relPath.split('/'))
    mkdirSync(join(absPath, '..'), { recursive: true })
    writeFileSync(absPath, content, 'utf8')
  }
  runGit(['add', '--', ...Object.keys(files)], repoDir)
  runGit(['commit', '-m', msg], repoDir)
  return runGit(['rev-parse', 'HEAD'], repoDir)
}

let sessionCounter = 0

export type ResolvedFile = Awaited<ReturnType<typeof resolveInlineChatAnchorsForFile>>

export const anchoredIds = (result: ResolvedFile): string[] =>
  result.anchored.map((a) => a.anchorId).sort()

export function expectOnlyAnchored(result: ResolvedFile, expectedIds: readonly string[]): void {
  expect(result.unanchored).toHaveLength(0)
  expect(anchoredIds(result)).toEqual([...expectedIds].sort())
}

export function expectNoAnchors(result: ResolvedFile, checkHidden = false): void {
  expect(result.anchored).toHaveLength(0)
  expect(result.unanchored).toHaveLength(0)
  if (checkHidden) {
    expect(result.hasHiddenNonAncestorUnanchored).toBe(false)
  }
}

export async function setupRepo(
  files: Record<string, string>,
  message = 'initial commit',
  existingDb?: InlineChatDatabaseClient
) {
  const repoDir = mkdtempSync(join(tmpdir(), 'orca-ic-rename-'))
  tempRoots.push(repoDir)
  runGit(['init'], repoDir)
  runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
  const headSha = commitFiles(repoDir, files, message)
  const identity = await resolveInlineChatRepoIdentity(repoDir, Object.keys(files)[0])
  if (identity.kind !== 'git') {
    throw new Error(`Expected git identity, got ${identity.kind}`)
  }
  const db = existingDb ?? (await makeDb())
  const anchor = async (filePath: string, commitSha: string, line: number, text: string) => {
    const classified = await classifyInlineChatAnchorForCreate({
      repoIdentity: identity,
      filePath,
      viewTarget: { kind: 'commit', commitSha },
      range: { startLine: line, startCol: 1, endLine: line, endCol: text.length + 1 },
      selectedRawText: text
    })
    sessionCounter += 1
    return (
      await db.createAnchorAndThread(classified, {
        sessionId: `rename-session-${sessionCounter}`,
        forkKind: 'root' as const,
        originWorkspaceId: 'ws-1',
        originWorktreeIdentityKey: 'wt2:primary',
        title: `Thread ${sessionCounter}`
      })
    ).anchor.id
  }
  const resolve = (
    filePath: string,
    commitSha: string,
    extra?: Partial<Parameters<typeof resolveInlineChatAnchorsForFile>[0]>
  ) =>
    resolveInlineChatAnchorsForFile({
      db,
      workspaceRoot: repoDir,
      filePath,
      viewTarget: { kind: 'commit', commitSha },
      hooks: { discoverRenamedPaths: discoverInlineChatRenamedPaths },
      ...extra
    })
  const resolveWithPaths = async (file: string, sha: string) => {
    let knownPaths: ReadonlySet<string> = new Set()
    const result = await resolve(file, sha, {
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
  const upsertTrack = (anchorId: string, commitSha: string, filePath: string, line = 2) =>
    db.upsertTrunkTracking(
      {
        anchorId,
        repoCommonDirKey: identity.repoCommonDirKey,
        branchRef: 'refs/heads/main',
        trackingCommitSha: commitSha,
        trackingFilePath: filePath,
        trackingStartLine: line,
        trackingEndLine: line
      },
      {
        headAncestorShas: new Set(),
        branchReachableShas: new Set(),
        evaluatedTrackingShas: new Map()
      }
    )
  const commit = (nextFiles: Record<string, string>, msg = 'commit') =>
    commitFiles(repoDir, nextFiles, msg)
  const mv = (from: string, to: string, msg = `mv ${from}->${to}`) => {
    runGit(['mv', '--', from, to], repoDir)
    runGit(['commit', '-m', msg], repoDir)
    return runGit(['rev-parse', 'HEAD'], repoDir)
  }
  const merge = (branch: string, msg = `merge ${branch}`) => {
    runGit(['merge', '--no-ff', branch, '-m', msg], repoDir)
    return runGit(['rev-parse', 'HEAD'], repoDir)
  }
  const onBranch = async <T>(branch: string, fn: () => Promise<T> | T): Promise<T> => {
    runGit(['checkout', '-b', branch], repoDir)
    try {
      return await fn()
    } finally {
      runGit(['checkout', 'main'], repoDir)
    }
  }
  const commitAnchor = (file: string, content: string, text: string, line = 2) =>
    anchor(file, commit({ [file]: content }), line, text)
  return {
    repoDir,
    headSha,
    anchor,
    commitAnchor,
    resolve,
    resolveWithPaths,
    upsertTrack,
    commit,
    mv,
    merge,
    onBranch
  }
}

export const anchoredLine = (line: number, textLen: number) => ({
  kind: 'anchored' as const,
  currentStartLine: line,
  currentStartCol: 1,
  currentEndLine: line,
  currentEndCol: textLen + 1
})

export async function cleanupRenameTrackerAfterEach(): Promise<void> {
  await Promise.all(openDatabases.splice(0).map((entry) => entry.dispose()))
  closeInlineChatDbStores()
  invalidateInlineChatRepoIdentityCache()
  invalidateInlineChatAnchorResolverCaches(null, { clearImmutable: true })
  invalidateInlineChatRenameTrackerCaches(null, { clearImmutable: true })
}

export function cleanupRenameTrackerAfterAll(): void {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
}

export async function runRealCodexSweepShouldDelete(
  dir: string,
  domainDbPath: string,
  codexId = R4_CODEX_ID
): Promise<boolean | null> {
  const written = new Date('2026-01-01T10:00:00.000Z')
  const repoDir = join(dir, 'repos', 'app')
  const goneDir = join(dir, 'workspaces', 'app', 'gone')
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(join(dir, 'workspaces', 'app', 'live'), { recursive: true })
  const rolloutPath = join(
    dir,
    'codex',
    'sessions',
    '2026',
    '01',
    '01',
    `rollout-2026-01-01T10-00-00-${codexId}.jsonl`
  )
  mkdirSync(dirname(rolloutPath), { recursive: true })
  writeFileSync(
    rolloutPath,
    `${JSON.stringify({ type: 'session_meta', payload: { session_id: 's', id: codexId, timestamp: written.toISOString(), cwd: goneDir, originator: 'codex_cli_rs', cli_version: '0.172.0' } })}\n`
  )
  utimesSync(rolloutPath, written, written)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: sweep reads only these RuntimeStore methods.
  const store = {
    getSettings: () => ({
      workspaceDir: join(dir, 'workspaces'),
      nestWorkspaces: true,
      workspaceDirHistory: []
    }),
    getRepos: () => [{ id: 'app', path: repoDir, displayName: 'app', badgeColor: '', addedAt: 0 }],
    getAllWorktreeMeta: () => ({}),
    getFolderWorkspaces: () => []
  } as unknown as RuntimeStore
  let shouldDelete: boolean | null = null
  await sweepDeletedWorkspaceChatHistory({
    store,
    now: Date.parse('2026-01-02T12:00:00.000Z'),
    domainDbPath,
    isEnabled: () => true,
    listSessions: async () => [
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: synthetic listed Codex rollout for real sweep authorization check.
      {
        executionHostId: 'local',
        agent: 'codex',
        sessionId: rolloutPath,
        cwd: goneDir,
        filePath: rolloutPath,
        modifiedAt: written.toISOString()
      } as AiVaultSession
    ],
    deleteSessions: async (targets, checkShouldDelete) => {
      shouldDelete = await checkShouldDelete(targets[0]!)
      return { deleted: 0, failed: 0, freedBytes: 0 }
    }
  })
  return shouldDelete
}

export async function withR14TabStore(
  seed: string | ((db: SyncDatabase) => void) | undefined,
  run: (
    env: ReturnType<typeof openRawJournalDomainStore> &
      typeof R14_TAB_FIXTURE & { chats: typeof R14_TAB_CHATS }
  ) => Promise<void>,
  recorded = true
): Promise<void> {
  const env = openRawJournalDomainStore(r14TabRows(R14_TAB_FIXTURE.encodeHold), 'orca-r14-')
  try {
    const meta = recorded
      ? "INSERT INTO agent_session_store_meta VALUES ('session_tabs_recorded','1'),('background_sessions_backfilled','1')"
      : ''
    env.db.exec(meta)
    ;(typeof seed === 'string' ? () => env.db.exec(seed) : () => seed?.(env.db))()
    await run({ ...env, store: env.openStore(), ...R14_TAB_FIXTURE, chats: R14_TAB_CHATS })
  } finally {
    env.close()
  }
}
